import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { posix, win32 } from "node:path";
import { fileRefBucket, fileRefKey, safeFileName, type FileRef } from "./attachments";
import { parseTree, type Node, type ParseError } from "jsonc-parser";
import { taskDialogSource, getShare } from "./bot-sharing";
import { scopedFramePhase } from "./frame-evidence";
import { modelHistoryMessage, retiredContext, RETIRED_TASK_HISTORY } from "./retired-task-history";
import { containsSensitiveEnvelope } from "./review-evidence-store";
import { coverageObservation, receiptDigest, type CoverageAnchor } from "./coverage";
import { TASK_BRIEF_KIND, taskRequirementKind as kind, type Message, type Session, type Store } from "./store";
import type { Task, EmployeeProfile } from "./employee";
import { emptyHostRequirementCounts, type HostRequirementState, type HostRequirementSummary } from "../../shared/host-delivery-proof";

/** Fixed, host-owned acceptance denominator. A model's requirementHistory,
 * plan, task.text or self-described coverage is never proof of the universe. */
const sha=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)??"null").digest("hex");
const LIMIT=1024, MAX_INPUT=128*1024, MAX_RECEIPT=512*1024;
type Scalar={type:"string"|"number"|"boolean"|"null";value:string};
type SourceConstraint={tool:"read"|"browser_view"|"browser_eval"|"mcp";target:string};
type Binding={key:string;value:Scalar};
export type RequirementItemV1={id:string;label:string;object:Binding;field?:string;expected?:Scalar;unit?:Binding;source?:SourceConstraint;span:{start:number;end:number;digest:string}};
export type RequirementSetV1={version:1;taskId:string;revision:number;sourceScopeDigest:string;scope:"closed"|"registered"|"unknown";items:RequirementItemV1[];expectedCount?:number;frame:string;sourceDigest?:string;attachmentDigest?:string;attachmentFences?:AttachmentFence[];unavailable?:true};
type Parsed={scope:"closed"|"registered"|"unknown";items:RequirementItemV1[];expectedCount?:number;mode:"replace"|"add"};
export type AuthenticatedRequirementInput={employeeId:string;ownerId:string;actorId:string;text:string;kind:"direct"|"supplement";source?:{session:string;seq:number}};
type SourceFrame={session:string;seq:number};
type AttachmentFence={name:string;current:FileRef;previous:FileRef[];after:SourceFrame};
type Captured={identity:string;actor:string;sourceDigest:string;source?:{session:string;seq:number};sourceFrame?:SourceFrame;parsed:Parsed;kind:AuthenticatedRequirementInput["kind"]};
type Head={revision:number;frame:string;key:string};
type RequirementEvidenceSource={session:Session;rows:readonly Readonly<Message>[];allowedRefs:ReadonlySet<string>;invalidatedRefs?:ReadonlySet<string>};
const identity=(task:Task,employee:string,owner:string)=>sha([task.id,employee,owner,task.owner,task.group?.groupId,task.creatorId]);
const revisionOf=(task:Task)=>task.revision||0;
const sourceDigest=(text:string)=>sha(text.replace(/\r\n?/g,"\n").trim());
const safeName=(s:unknown)=>typeof s==="string"&&s.length>0&&s.length<=120&&/^[\p{L}\p{N}_.:-]+$/u.test(s);
const safeField=(s:unknown)=>safeName(s)&&!/(?:token|secret|password|passwd|credential|api.?key|cookie|authorization|private.?key)/i.test(String(s));
function safeValue(s:string){return s.length>0&&s.length<=320&&!/[\x00-\x1f\x7f]/.test(s)&&!containsSensitiveEnvelope(s)&&
  !/https?:\/\/[^\s]+[?&](?:token|secret|code|password|auth|signature|session|key)=/i.test(s)&&!/https?:\/\/[^\s/:@]+:[^\s/@]+@/.test(s);}
function targetUrl(s:string){
  try{const u=new URL(s);if(!/^https?:$/.test(u.protocol)||u.username||u.password||u.hash||u.search)return;return u.href;}catch{}
}
function strictTree(text:string){
  const errors:ParseError[]=[];let root:Node|undefined;
  try{root=parseTree(text,errors,{allowTrailingComma:false,disallowComments:true});}catch{return;}
  if(!root||errors.length)return;
  const valid=(n:Node,depth=0):boolean=>{
    if(depth>64)return false;
    if(n.type==="object"){const keys=new Set<string>();for(const p of n.children||[]){const [key,value]=p.children||[];if(!key||!value||keys.has(key.value))return false;keys.add(key.value);if(!valid(value,depth+1))return false;}return true;}
    return (n.children||[]).every(child=>valid(child,depth+1));
  };
  return valid(root)?root:undefined;
}
function prop(n:Node|undefined,key:string){return n?.type==="object"?n.children?.find(p=>p.children?.[0]?.value===key)?.children?.[1]:undefined;}
function keys(n:Node|undefined){return n?.type==="object"?(n.children||[]).map(p=>String(p.children?.[0]?.value)).sort():[];}
function allowed(n:Node|undefined,names:string[]){return n?.type==="object"&&keys(n).every(k=>names.includes(k));}
function scalar(n:Node|undefined,text:string):Scalar|undefined{
  if(!n)return;
  if(n.type==="string"&&typeof n.value==="string"&&safeValue(n.value))return {type:"string",value:n.value};
  if(n.type==="boolean")return {type:"boolean",value:String(n.value)};
  if(n.type==="null")return {type:"null",value:"null"};
  // Preserve exact numeric lexical identity. Never round a value to match a
  // different expected number, normalize -0, or turn underflow into zero.
  if(n.type==="number"&&n.length<=128)return {type:"number",value:text.slice(n.offset,n.offset+n.length)};
}
function parseBinding(node:Node|undefined,text:string):Binding|undefined{
  if(!allowed(node,["key","value"])||keys(node).length!==2)return;
  const key=prop(node,"key")?.value,value=scalar(prop(node,"value"),text);
  if(safeField(key)&&value)return {key,value};
}
const scalarEqual=(a:Scalar|undefined,b:Scalar|undefined)=>!!a&&!!b&&a.type===b.type&&a.value===b.value;
function itemFrom(object:Binding,span:{start:number;end:number;digest:string},extra:Pick<RequirementItemV1,"field"|"expected"|"unit"|"source">={}):RequirementItemV1{
  const id="R-"+sha([object,extra.field,extra.expected,extra.unit,extra.source]).slice(0,24);
  // This label is intentionally presentation-safe. No raw paths, auth
  // URLs, arbitrary quoted prose or secret fields enter shared task facts.
  const label=safeName(object.value.value)&&object.value.value.length<=32&&!object.value.value.includes(":")&&
    !/(?:token|secret|password|passwd|credential|api.?key|cookie)/i.test(object.key)?"核查："+object.value.value:"核查对象 "+id.slice(2,10);
  return {id,label,object,...extra,span};
}
const unknown=():Parsed=>({scope:"unknown",items:[],mode:"add"});
/** Only a complete explicit enumeration or explicit typed user contract may
 * establish a closed denominator. Natural-language interpretations remain open. */
export function parseAuthenticatedRequirements(input:string):Parsed{
  const text=input.replace(/\r\n?/g,"\n").trim();
  if(!text||text.length>MAX_INPUT||containsSensitiveEnvelope(text))return unknown();
  const envelope=/^VEGA_REQUIREMENTS_V1\s+/.exec(text);
  if(envelope){
    const body=text.slice(envelope[0].length),tree=strictTree(body);
    if(!allowed(tree,["items","mode"]))return unknown();
    const mode=prop(tree,"mode")?.value??"replace",list=prop(tree,"items");
    if(!["replace","add"].includes(mode)||list?.type!=="array"||!list.children?.length||list.children.length>LIMIT)return unknown();
    const items:RequirementItemV1[]=[];
    for(const node of list.children){
      if(!allowed(node,["object","field","expected","unit","source"]))return unknown();
      const object=parseBinding(prop(node,"object"),body),field=prop(node,"field")?.value;
      const expectedNode=prop(node,"expected"),expected=scalar(expectedNode,body),unitNode=prop(node,"unit"),unit=parseBinding(unitNode,body);
      const sourceNode=prop(node,"source");
      let source:SourceConstraint|undefined;
      if(sourceNode){
        if(!allowed(sourceNode,["tool","target"])||keys(sourceNode).length!==2)return unknown();
        const tool=prop(sourceNode,"tool")?.value,target=prop(sourceNode,"target")?.value;
        if(!["read","browser_view","browser_eval","mcp"].includes(tool)||typeof target!=="string"||!safeValue(target))return unknown();
        if((tool==="browser_view"||tool==="browser_eval")&&!targetUrl(target))return unknown();
        source={tool,target:targetUrl(target)||target};
      }
      if(!object||(field!==undefined||expectedNode||unitNode)&&(!safeField(field)||!expected||!source||unitNode&&!unit))return unknown();
      const start=envelope[0].length+node.offset,end=start+node.length;
      items.push(itemFrom(object,{start,end,digest:sha(text.slice(start,end))},{...(field&&{field,expected}),...(unit&&{unit}),...(source&&{source})}));
    }
    if(new Set(items.map(i=>i.id)).size!==items.length)return unknown();
    return {scope:"closed",items,mode};
  }
  // Positive, explicit list grammar only. Do not guess at bullets inside an
  // ordinary prose request, code, a list of examples, or an open investigation.
  const newline=text.indexOf("\n");
  if(newline<0)return unknown();
  const header=text.slice(0,newline);
  const h=/^(?:(?:本次)?改为[：:]?\s*|(?:请\s*)?)(?:逐项|逐个|全部|完整)?(?:核查|检查|查看|访问|观察)以下\s*(?:(\d{1,4})\s*(?:个|项)\s*)?(?:对象|页面|条目|项目|项)?\s*[：:]\s*$/u.exec(header);
  if(!h)return unknown();
  const lines=text.slice(newline+1).split("\n");
  if(!lines.length||lines.length>LIMIT)return unknown();
  const items:RequirementItemV1[]=[];let start=newline+1;
  for(const [idx,line] of lines.entries()){
    const match=/^\s*(?:(\d+)[.、)]|[-*])\s*(\S+)\s*$/u.exec(line);
    if(!match||match[1]&&Number(match[1])!==idx+1)return unknown();
    const value=match[2],url=targetUrl(value);
    if(!url&&!safeName(value))return unknown();
    const object:Binding={key:url?"url":"id",value:{type:"string",value:url||value}};
    items.push(itemFrom(object,{start,end:start+line.length,digest:sha(line)}));
    start+=line.length+1;
  }
  const expected=h[1]?Number(h[1]):items.length;
  if(!expected||expected>LIMIT||expected<items.length||new Set(items.map(i=>i.id)).size!==items.length)return unknown();
  return {scope:expected===items.length?"closed":"registered",items,expectedCount:expected,
    mode:header.startsWith("改为")||header.startsWith("本次改为")?"replace":"add"};
}
function profileIdentity(p:EmployeeProfile|undefined,employee:string,owner:string){return !!p&&p.ownerId===owner&&(p.id===undefined||p.id===employee);}
async function profile(store:Store,employee:string){return employee==="default"?store.get<EmployeeProfile|undefined>("employee",undefined):store.object<EmployeeProfile>("employee",employee);}
async function actorAllowed(store:Store,task:Task,p:EmployeeProfile,actor:string){
  if(!actor||!p.ownerId)return false;
  if(task.group){
    const group=await store.object<import("./groups").Group>("group",task.group.groupId);
    if(!group||!group.users.includes(actor)||!group.employees.some(e=>e.id===p.id&&e.ownerId===p.ownerId))return false;
    return actor===p.ownerId||task.group.requester.kind==="user"&&actor===task.group.requester.id;
  }
  if(actor===p.ownerId)return true;
  return actor===task.creatorId&&!!(await getShare(store,p))?.members.some(m=>m.userId===actor&&m.access==="use");
}
async function sourceCurrent(store:Store,ref:{session:string;seq:number},actor:string,digest:string){
  const row=await modelHistoryMessage(store,ref.session,ref.seq);
  return !!row&&row.role==="user"&&(!row.actorId||row.actorId===actor)&&(!row.author||row.author.kind==="user"&&row.author.id===actor)&&
    !row.privateResultRef&&!row.retiredContextReceipt&&typeof row.text==="string"&&sourceDigest(row.text)===digest;
}
async function sourceBound(store:Store,task:Task,p:EmployeeProfile,ref:{session:string;seq:number}){
  if(task.group){const group=await store.object<import("./groups").Group>("group",task.group.groupId);return group?.session===ref.session;}
  const dialog=await taskDialogSource(store,p,task);
  return dialog?.session===ref.session;
}
const attachmentFiles=(task:Task)=>task.attachments?.files||[];
const attachmentDigest=(task:Task)=>sha(attachmentFiles(task));
function attachmentGroups(files:readonly FileRef[]){
  const groups=new Map<string,FileRef[]>();
  for(const file of files){
    if(!fileRefKey(file))continue;
    const name=safeFileName(file.name),key=name.toLowerCase();
    const group=groups.get(key)||[];
    if(!group.some(f=>fileRefKey(f)===fileRefKey(file)))group.push(file);
    groups.set(key,group);
  }
  return groups;
}
function replacementKey(name:string,group:FileRef[]){return "attachment:"+sha([name,group.map(f=>fileRefKey(f))]);}
async function requirementSourceFrame(store:Store,task:Task,employeeId:string,ownerId:string):Promise<SourceFrame|undefined>{
  if(!task.workSession)return;
  const root=await store.session(task.workSession).catch(()=>undefined);
  if(!root||root.taskId!==task.id||root.employeeId!==employeeId||root.ownerId!==ownerId||
    root.phaseRole||root.phaseParent||root.stageSource||!root.asyncCoordinator||(await retiredContext(store,root.id))?.whole)return;
  return {session:root.id,seq:await store.lastSeq(root.id)};
}
/** Trusted task writer only. The attachment list is cumulative history;
 * replacing a named upload changes its active source, not its old bytes.
 * Persist the command watermark in the same transaction as the new refs. */
export async function recordRequirementAttachmentChange(store:Store,task:Task,before:readonly FileRef[]){
  if(!store.db.inTransaction||task.owner.token)return;
  const record=await store.employeeTask(task.id);
  if(!record||record.task.workSession!==task.workSession||
    await store.object(RETIRED_TASK_HISTORY,task.id))return;
  const p=await profile(store,record.employee);
  if(!p?.ownerId||!profileIdentity(p,record.employee,p.ownerId))return;
  const after=await requirementSourceFrame(store,task,record.employee,p.ownerId)||(!task.workSession?{session:"",seq:0}:undefined);
  if(!after)return;
  const previous=attachmentGroups(before);
  for(const [name,group] of attachmentGroups(attachmentFiles(task))){
    if(group.length<2||!previous.get(name)?.length||fileRefKey(group.at(-1))===fileRefKey(previous.get(name)?.at(-1)))continue;
    const key=replacementKey(name,group);
    if(!await store.object(kind(task.id),key))
      await store.run("INSERT OR IGNORE INTO objects(kind,id,data) VALUES(?,?,?)",kind(task.id),key,JSON.stringify(after));
  }
}
/** Only an actual later replacement changes the historical partial-fence
 * format. Co-uploaded/unchanged attachment files keep existing offers valid. */
export async function requirementAttachmentFenceDigest(store:Store,task:Task){
  for(const [name,group] of attachmentGroups(attachmentFiles(task)))
    if(group.length>=2&&await store.object<SourceFrame>(kind(task.id),replacementKey(name,group)))return attachmentDigest(task);
}
/** Link the actual authenticated current upload before delivering a supplement
 * to a runner or admitting a new revision. The ordinary taskLink is still
 * idempotent, and handles other files/images as before. */
export async function bindRequirementAttachmentInput(store:Store,task:Task,employeeId:string,ownerId:string,actor:string,source:{session:string;seq:number}){
  if(!store.db.inTransaction||task.owner.token)return;
  const p=await profile(store,employeeId);
  if(!profileIdentity(p,employeeId,ownerId)||!await actorAllowed(store,task,p!,actor))return;
  const firstOwnerDialog=!task.group&&!task.chatSource&&actor===ownerId&&p!.chatSession===source.session;
  if(!firstOwnerDialog&&!await sourceBound(store,task,p!,source))return;
  const row=await modelHistoryMessage(store,source.session,source.seq);
  if(!row||row.role!=="user"||row.privateResultRef||row.retiredContextReceipt||
    row.actorId&&row.actorId!==actor||row.author&&(row.author.kind!=="user"||row.author.id!==actor))return;
  const before=attachmentFiles(task);
  const known=new Set(before.map(fileRefKey).filter(Boolean));
  const files=(row.files||[]).filter(f=>fileRefKey(f)&&!known.has(fileRefKey(f)));
  if(!files.length)return;
  task.attachments={images:task.attachments?.images||[],files:[...before,...files]};
  await recordRequirementAttachmentChange(store,task,before);
}
/** Called exclusively at the already-authenticated user input boundary, not
 * by any model tool or by an inferred task description. Insert once/revision. */
export async function captureTaskRequirementInput(store:Store,task:Task,input:AuthenticatedRequirementInput){
  const {employeeId,ownerId,actorId}=input;
  if(task.dmDispatch?.split&&input.kind==="direct"&&input.source)return;
  if(task.owner.token||!input.text)return;
  // Authoritative direct creation and supplements are captured inside the
  // caller's writer transaction, before the new task/revision is saved.
  // Outside that transaction a missing/deleted row is never a creation grant.
  const inCallerTransaction=store.db.inTransaction,revision=revisionOf(task),
    expectedIdentity=identity(task,employeeId,ownerId),session=task.workSession;
  const preCreate=inCallerTransaction&&input.kind==="direct"&&revision===0&&task.status==="queued"&&!session;
  const digest=sourceDigest(input.text);
  const value:Captured={identity:expectedIdentity,actor:actorId,sourceDigest:digest,
    ...(input.source&&{source:input.source}),parsed:parseAuthenticatedRequirements(input.text),kind:input.kind};
  await store.transaction(async()=>{
    if(revisionOf(task)!==revision||identity(task,employeeId,ownerId)!==expectedIdentity||
       task.workSession!==session||task.owner.token||await store.object(RETIRED_TASK_HISTORY,task.id))return;
    const p=await profile(store,employeeId);
    if(!profileIdentity(p,employeeId,ownerId)||!await actorAllowed(store,task,p!,actorId))return;
    const record=await store.employeeTask(task.id);
    if(!record){if(!preCreate)return;}
    else {
      const priorRevision=revisionOf(record.task);
      if(record.employee!==employeeId||identity(record.task,employeeId,ownerId)!==expectedIdentity||record.task.workSession!==session||
          priorRevision!==revision&&!(inCallerTransaction&&input.kind==="supplement"&&priorRevision+1===revision))return;
    }
    if(input.source&&(!await sourceBound(store,task,p!,input.source)||!await sourceCurrent(store,input.source,actorId,digest)))return;
    const id="input:"+revision;
    const old=await store.object<Captured>(kind(task.id),id);
    if(!old){
      value.sourceFrame=await requirementSourceFrame(store,task,employeeId,ownerId);
      await store.run("INSERT OR IGNORE INTO objects(kind,id,data) VALUES(?,?,?)",kind(task.id),id,JSON.stringify(value));
    }
  });
}
async function initialInput(store:Store,task:Task,p:EmployeeProfile,employee:string):Promise<Captured|undefined>{
  // Do not reinterpret a split dispatch or later amendment as the full
  // initial request. Old sessions without an inspectable source stay unknown.
  if(task.dmDispatch?.split||revisionOf(task)>0||task.owner.token||task.lastSupplement||task.supplementPending)return;
  let actor:string|undefined,ref:{session:string;seq:number}|undefined;
  if(task.group){
    const group=await store.object<import("./groups").Group>("group",task.group.groupId),seq=task.group.dispatch?.requestSeq;
    if(group&&seq&&task.group.requester.kind==="user"){actor=task.group.requester.id;ref={session:group.session,seq};}
  }else{
    const dialog=await taskDialogSource(store,p,task),seq=task.chatSourceSeqs?.[0]||task.chatSource?.seq;
    if(dialog&&seq){actor=dialog.userId;ref={session:dialog.session,seq};}
  }
  if(!actor||!ref||!await actorAllowed(store,task,p,actor))return;
  const row=await modelHistoryMessage(store,ref.session,ref.seq);
  if(!row||row.role!=="user"||typeof row.text!=="string"||row.privateResultRef||row.retiredContextReceipt||
    row.actorId&&row.actorId!==actor||row.author&&(row.author.kind!=="user"||row.author.id!==actor))return;
  return {identity:identity(task,employee,p.ownerId!),actor,source:ref,sourceDigest:sourceDigest(row.text),
    parsed:parseAuthenticatedRequirements(row.text),kind:"direct"};
}
async function frameIdentity(store:Store,root:Session,task:Task){
  if(!root.employeeId||!root.ownerId||root.id!==task.workSession||root.taskId!==task.id||root.phaseRole||root.phaseParent||root.stageSource||
    !root.asyncCoordinator||await store.object(RETIRED_TASK_HISTORY,task.id))return;
  const live=await store.session(root.id).catch(()=>undefined),record=await store.employeeTask(task.id),cut=await retiredContext(store,root.id);
  if(!live||!record||record.employee!==root.employeeId||cut?.whole||live.taskId!==root.taskId||live.ownerId!==root.ownerId||
    live.employeeId!==root.employeeId||live.groupId!==root.groupId||live.taskGroupId!==root.taskGroupId||live.botUserId!==root.botUserId||
    live.checkpointSeq!==root.checkpointSeq||record.task.workSession!==root.id||
    revisionOf(record.task)!==revisionOf(task)||record.task.runSeq!==task.runSeq||record.task.cycleBoundarySeq!==task.cycleBoundarySeq||
    record.task.planRevision!==task.planRevision||record.task.status!==task.status||record.task.supplementPending!==task.supplementPending||
    !isDeepStrictEqual(record.task.owner,task.owner)||!isDeepStrictEqual(record.task.group,task.group)||
    attachmentDigest(record.task)!==attachmentDigest(task))return;
  const p=await profile(store,root.employeeId);
  if(!profileIdentity(p,root.employeeId,root.ownerId))return;
  const frame=sha([identity(task,root.employeeId,root.ownerId),root.id,root.botUserId,root.taskGroupId,root.groupId,
    task.runSeq,task.cycleBoundarySeq]);
  // A compaction / checkpoint invalidates proof, not a genuine user requirement.
  return {p:p!,frame,evidenceFrame:sha([frame,root.checkpointSeq,cut?.generation,task.planRevision,attachmentDigest(task)]),cut:cut?.generation};
}
async function capturedCurrent(store:Store,task:Task,p:EmployeeProfile,cap:Captured|undefined,employee:string){
  return !!cap&&cap.identity===identity(task,employee,p.ownerId!)&&await actorAllowed(store,task,p,cap.actor)&&
    (!cap.source||await sourceBound(store,task,p,cap.source)&&await sourceCurrent(store,cap.source,cap.actor,cap.sourceDigest));
}
type SavedSet=RequirementSetV1&{authority?:Captured[]};
export async function ensureTaskRequirementSet(store:Store,root:Session,task:Task):Promise<RequirementSetV1|undefined>{
  const context=await frameIdentity(store,root,task);if(!context)return;
  const revision=revisionOf(task),frame=context.frame,attachments=attachmentDigest(task),
    key="set:"+revision+":"+frame+(attachmentFiles(task).length?":"+attachments:""),k=kind(task.id);
  const revalidate=async(saved:SavedSet)=>{
    for(const cap of saved.authority||[])if(!await capturedCurrent(store,task,context.p,cap,root.employeeId!))
      return {...saved,items:[],expectedCount:undefined,scope:"unknown" as const,...(saved.items.length&&{unavailable:true as const})};
    return saved;
  };
  const visible=(saved:SavedSet):RequirementSetV1=>{const {authority,...rest}=saved;return rest;};
  const existing=await store.object<SavedSet>(k,key);
  if(existing)return visible(await revalidate(existing));
  // Immutable per-revision sources; no ability for task_progress or a model
  // to replace an established denominator. Revision advances preserve prior
  // exact items on an unknown/ordinary amendment, never infer deletion.
  const captured=await store.object<Captured>(k,"input:"+revision)||await initialInput(store,task,context.p,root.employeeId!);
  const cap=await capturedCurrent(store,task,context.p,captured,root.employeeId!)?captured:undefined;
  return store.transaction(async()=>{
    const now=await frameIdentity(store,root,task);if(!now||now.evidenceFrame!==context.evidenceFrame)return;
    const already=await store.object<SavedSet>(k,key);if(already)return visible(await revalidate(already));
    const head=await store.object<Head>(k,"head");
    if(head&&head.revision>revision)return;
    const prior=head&&head.revision<=revision?await store.object<SavedSet>(k,head.key):undefined;
    // A new execution session/checkpoint is a new evidence frame, not a
    // new user decision. Carry only the still-authorized source identities;
    // never carry their observations into this frame.
    const safePrior=prior&&await revalidate(prior);
    const repeated=!!safePrior&&safePrior.revision===revision&&safePrior.sourceDigest===cap?.sourceDigest&&!safePrior.unavailable;
    const replace=!repeated&&cap?.parsed.mode==="replace"&&cap.parsed.scope!=="unknown";
    const previousItems=replace?[]:safePrior?.items||[];
    const newItems=repeated?[]:cap?.parsed.items||[];
    const items=[...new Map([...previousItems,...newItems].map(item=>[item.id,item])).values()];
    // A later authenticated but unstructured amendment does not magically
    // confirm the prior universe remains exhaustive.
    const scope=repeated?safePrior!.scope:cap?.parsed.scope==="closed"&&(replace||!previousItems.length)||prior?.scope==="closed"&&cap?.parsed.scope==="closed"?
      "closed":items.length?"registered":"unknown";
    const missingPrior=replace?0:Math.max(0,(safePrior?.expectedCount||0)-(safePrior?.items.length||0));
    const missingNew=repeated?0:Math.max(0,(cap?.parsed.expectedCount||0)-newItems.length);
    const expectedCount=items.length+missingPrior+missingNew||undefined;
    const authority=[...new Map([...(replace?[]:safePrior?.authority||[]),...(cap?[cap]:[])].map(x=>[x.sourceDigest,x])).values()];
    const attachmentFences:AttachmentFence[]=[];
    for(const [name,group] of attachmentGroups(attachmentFiles(task))){
      if(group.length<2)continue;
      const previous=group.slice(0,-1),current=group.at(-1)!;
      const priorFence=safePrior?.attachmentFences?.find(f=>f.name===name&&isDeepStrictEqual(f.current,current)&&isDeepStrictEqual(f.previous,previous));
      const after=await store.object<SourceFrame>(k,replacementKey(name,group))||priorFence?.after;
      // Two identically named files can be uploaded together for comparison;
      // only a genuine subsequent host link is a replacement.
      if(after)attachmentFences.push({name,current,previous,after});
    }
    const saved:SavedSet={version:1,taskId:task.id,revision,frame,scope,items:items.slice(0,LIMIT),
      ...(attachmentFiles(task).length&&{attachmentDigest:attachments}),...(attachmentFences.length&&{attachmentFences}),
      ...(expectedCount&&{expectedCount}),sourceScopeDigest:sha([frame,revision,authority.map(x=>[x.actor,x.sourceDigest,x.source]),attachments,attachmentFences]),
      ...(cap&&{sourceDigest:cap.sourceDigest}),...(authority.length&&{authority}),...((captured&&!cap&&captured.parsed.items.length||safePrior?.unavailable)&&{unavailable:true as const})};
    await store.run("INSERT OR IGNORE INTO objects(kind,id,data) VALUES(?,?,?)",k,key,JSON.stringify(saved));
    await store.save(k,"head",{revision,frame,key} satisfies Head);
    return visible(saved);
  });
}
/** Authorized execution-only projection. A bounded first page carries the
 * real fixed IDs rather than making a summarized dispatch rediscover them at
 * task_complete. The existing task_brief pagination can obtain later rows. */
export function requirementView(set:RequirementSetV1|undefined,offset=0,limit=32){
  if(!set||!set.items.length&&!set.unavailable&&!set.expectedCount)return undefined;
  const start=Number.isSafeInteger(offset)&&offset>=0?offset:0;
  const width=Math.max(1,Math.min(64,Number.isSafeInteger(limit)?limit:32));
  const items=[];
  let chars=0;
  for(const i of set.items.slice(start,start+width)){
    const item={id:i.id,object:i.object,...(i.field&&{field:i.field,expected:i.expected}),...(i.unit&&{unit:i.unit}),
      ...(i.source&&{source:i.source}),label:i.label};
    const length=JSON.stringify(item).length;
    if(chars+length>8000)break;
    items.push(item);chars+=length;
  }
  const more=start+items.length<set.items.length;
  return {scope:set.scope,revision:set.revision,expectedCount:set.expectedCount??set.items.length,
    total:set.items.length,offset:start,items,more,...(more&&{next:start+items.length}),...(set.unavailable&&{unavailable:true})};
}
function canonicalRef(root:Session,s:Session,seq:number){return (s.id===root.id?"main":s.id)+"#"+seq;}
function completeReceipt(row:Readonly<Message>,text:string){
  return !row.reviewEvidence?.partial&&!/\[truncated \d+ bytes\]|\[Output truncated at|\[Showing lines |elided tool result/i.test(text)&&
    !containsSensitiveEnvelope(text);
}
function sourceJSON(row:Readonly<Message>){
  if(!row.text||row.text.length>MAX_RECEIPT||!completeReceipt(row,row.text))return;
  let raw=row.text;
  if(row.name==="read"){
    const lines=raw.split("\n");if(!lines.every((line,i)=>line.startsWith((i+1)+"|")))return;
    raw=lines.map((line,i)=>line.slice(String(i+1).length+1)).join("\n");
  }
  const tree=strictTree(raw);if(!tree)return;
  for(const k of ["truncated","previewTruncated","inlineTruncated","dryRun","dry_run","partial"])
    if(prop(tree,k)?.value===true)return;
  if(prop(tree,"ok")?.value===false||prop(tree,"success")?.value===false||prop(tree,"viewError")||prop(tree,"error"))return;
  const records:Node[]=[];
  // browser_view's actual host format is a snapshot envelope (chrome.ts
  // formatView), not a model-authored structured extraction. Only the
  // top-level snapshot metadata may participate in a fixed-field check;
  // never interpret nested page text or arbitrary value/result/data records.
  if(row.name==="browser_view"){
    const tab=prop(tree,"tab")?.value,snapshot=prop(tree,"snapshotId")?.value;
    if(tree.type!=="object"||typeof tab!=="string"||!tab||typeof snapshot!=="string"||!snapshot||
      typeof prop(tree,"url")?.value!=="string"||prop(tree,"loadingHint"))return;
    return {raw,tree,records:[tree]};
  }
  const payload=prop(tree,"value")||prop(tree,"result")||prop(tree,"data")||tree;
  const array=payload.type==="array"?payload:prop(payload,"items")||prop(payload,"rows")||prop(payload,"objects");
  if(array?.type==="array"){for(const rec of array.children||[])if(rec.type==="object")records.push(rec);}
  else if(payload.type==="object")records.push(payload);
  if(tree!==payload&&tree.type==="object")records.push(tree);
  if(records.length>4096)return;
  return {raw,tree,records};
}
function callOrigin(row:Readonly<Message>,rows:readonly Readonly<Message>[]){
  if(!row.callId||!row.seq)return;
  const calls=rows.flatMap(r=>r.role==="assistant"&&r.seq&&!r.error&&!r.privateResultRef&&
    !r.retiredContextReceipt&&!r.historicalRead&&!r.runtime?(r.calls||[]).filter(c=>c.id===row.callId).map(call=>({row:r,call})):[]);
  const returns=rows.filter(r=>r.role==="tool"&&r.callId===row.callId);
  return calls.length===1&&calls[0].row.seq!<row.seq&&calls[0].call.name===row.name&&returns.length===1?calls[0]:undefined;
}
function sourceMatches(item:RequirementItemV1,row:Readonly<Message>,rows:readonly Readonly<Message>[],json:ReturnType<typeof sourceJSON>,known?:ReturnType<typeof callOrigin>){
  const origin=known||callOrigin(row,rows);if(!origin)return false;
  if(!item.source)return true;
  if(row.name!==item.source.tool)return false;
  if(item.source.tool==="read")return origin.call.arguments?.path===item.source.target;
  if(item.source.tool==="mcp")return origin.call.arguments?.tool===item.source.target;
  const url=prop(json?.tree,"url")?.value;
  return typeof url==="string"&&targetUrl(url)===item.source.target;
}
/** This is an exact observation/field check, not independent semantic
 * verification of the returned data's external truth. */
type PreparedReceipt=ReturnType<typeof sourceJSON>;
function observationFromParsed(item:RequirementItemV1,row:Readonly<Message>,rows:readonly Readonly<Message>[],json:PreparedReceipt,origin?:ReturnType<typeof callOrigin>):HostRequirementState|undefined{
  if(!json||!sourceMatches(item,row,rows,json,origin))return;
  const matches=json.records.filter(n=>{
    const direct=scalar(prop(n,item.object.key),json.raw);
    if(scalarEqual(direct,item.object.value))return true;
    if(item.object.key==="url"&&direct?.type==="string"&&targetUrl(direct.value)===item.object.value.value)return true;
    // An explicit bare object ID may be carried by an exact record key or
    // name. Never match arbitrary body text or a coincidental title.
    if(!item.field&&item.object.key==="id"&&!direct)return ["key","name"].some(k=>scalarEqual(scalar(prop(n,k),json.raw),item.object.value));
    return false;
  });
  if(!matches.length)return;
  // The host executes model-supplied JavaScript in browser_eval. The result
  // has no independently verified provenance, even when a real page URL is
  // attached. A literal return, a DOM mutation followed by a read, or an
  // arbitrary computed object can look identical to genuine extraction.
  // Preserve that result as an ordinary observation/candidate, but it must
  // not discharge a fixed requirement (including a bare object ID).
  if(row.name==="browser_eval")return "unknown";
  // The trusted browser_view host only produces page URL/title metadata
  // directly. Do not infer structured facts from rendered page text or claim
  // an arbitrary field in an opaque/snapshot-shaped payload was extracted.
  if(row.name==="browser_view"&&(!["url","title"].includes(item.object.key)||
    item.field&&!["url","title"].includes(item.field)||item.unit))return "unknown";
  if(!item.field||!item.expected)return "observed";
  const states=matches.map(n=>{
    const value=scalar(prop(n,item.field!),json.raw),unit=item.unit&&scalar(prop(n,item.unit.key),json.raw);
    if(!value||item.unit&&!unit)return "unknown";
    return scalarEqual(value,item.expected)&&(!item.unit||scalarEqual(unit,item.unit.value))?"condition_met":"failed";
  });
  return new Set(states).size===1?states[0] as HostRequirementState:"unknown";
}
export function requirementObservation(item:RequirementItemV1,row:Readonly<Message>,rows:readonly Readonly<Message>[]):HostRequirementState|undefined{
  if(!["browser_view","browser_eval","read","mcp"].includes(row.name||"")||!coverageObservation(row,0,true))return;
  return observationFromParsed(item,row,rows,sourceJSON(row));
}
function readPaths(store:Store,session:Session,path:string){
  // This is lexical identity only. Never probe a filesystem, follow a link
  // or grant access. Existing read authorization remains mandatory.
  const keys=new Set<string>([path]);
  const parse=(value:string)=>{try{return store.files.parseUrl(value)?.path;}catch{return undefined;}};
  if(path.startsWith("/api/files/")){const parsed=parse(path);if(parsed)keys.add(parsed);}
  const windows=/^[a-z]:[\\/]/i.test(session.cwd||"")||/^[a-z]:[\\/]/i.test(path);
  for(const raw of [...keys])if(!raw.startsWith("/api/")&&!raw.startsWith("sqlite:")){
    const style=windows?win32:posix;
    const normalized=style.isAbsolute(raw)?style.normalize(raw):
      session.cwd&&style.isAbsolute(session.cwd)?style.resolve(session.cwd,raw):undefined;
    if(normalized)keys.add(windows?normalized.toLowerCase():normalized);
  }
  return keys;
}
function attachmentPaths(store:Store,session:Session,file:FileRef){
  const bucket=fileRefBucket(file),name=safeFileName(file.name),relative=".vega-attachments/"+bucket+"/"+name;
  const raw=[file.path,file.url,file.blobId&&"sqlite:blob/"+file.blobId,file.blobId&&"/api/blobs/"+file.blobId,
    relative,posix.join(store.files.dir(session),"attachments",bucket,name)].filter((v):v is string=>!!v);
  return new Set(raw.flatMap(path=>[...readPaths(store,session,path)]));
}
function attachmentReadAllowed(set:RequirementSetV1|undefined,store:Store|undefined,session:Session|undefined,row:Readonly<Message>,origin:ReturnType<typeof callOrigin>){
  if(!set?.attachmentFences?.length||row.name!=="read")return "unrelated" as const;
  if(!store||!session||!origin||typeof origin.call.arguments?.path!=="string")return false;
  const path=origin.call.arguments.path,paths=readPaths(store,session,path);
  const basenames=new Set([...paths].map(value=>safeFileName(value.split(/[?#]/)[0]).toLowerCase()));
  let current=false;
  for(const fence of set.attachmentFences){
    const matches=(file:FileRef)=>[...attachmentPaths(store,session,file)].some(v=>paths.has(v));
    // An old archived/blob/materialized identity remains old even if it was
    // just read again. A same-name ambiguous path is not a positive source.
    if(fence.previous.some(matches))return false;
    if(!matches(fence.current)){if(basenames.has(fence.name))return false;continue;}
    current=true;
    const {session:source,seq}=fence.after;
    if(session.id===source){if(origin.row.seq!<=seq)return false;}
    else if(session.phaseParent===source){
      const first=session.phaseRuns?.find(run=>run.seq>seq);
      if(first){if(origin.row.seq!<(first.startMsgSeq||1))return false;}
      else if(session.phaseRuns?.length||!session.phaseSeq||session.phaseSeq<=seq)return false;
    }
  }
  return current?"current" as const:"unrelated" as const;
}
export function requirementAnchorValid(set:RequirementSetV1|undefined,id:string,anchors:readonly CoverageAnchor[],source:(anchor:CoverageAnchor)=>{row:Readonly<Message>;rows:readonly Readonly<Message>[];session?:Session} | undefined,store?:Store){
  const item=set?.items.find(i=>i.id===id);if(!item)return undefined;
  return anchors.some(a=>{const candidate=source(a);if(!candidate||!attachmentReadAllowed(set,store,candidate.session,candidate.row,callOrigin(candidate.row,candidate.rows)))return false;
    const state=requirementObservation(item,candidate.row,candidate.rows);
    return state===(item.field?"condition_met":"observed");});
}
function summarize(scope:HostRequirementSummary["scope"],revision:number,set?:RequirementSetV1,states?:Map<string,HostRequirementState>):HostRequirementSummary{
  const facts=(set?.items||[]).map(i=>({id:i.id,label:i.label,state:states?.get(i.id)||"pending" as HostRequirementState,requirementId:i.id}));
  const counts=emptyHostRequirementCounts();
  for(const f of facts)counts[f.state]++;
  const requiredCount=Math.max(facts.length,set?.expectedCount||0);
  counts.unknown+=requiredCount-facts.length;
  const result={scope,requiredCount,counts,facts,revision};
  return {...result,digest:sha([result,set?.sourceScopeDigest])};
}
export async function checkTaskRequirements(store:Store,root:Session,task:Task,sources:readonly RequirementEvidenceSource[]){
  const set=await ensureTaskRequirementSet(store,root,task);
  const context=await frameIdentity(store,root,task),states=new Map<string,HostRequirementState>(),gaps:string[]=[];
  const requirementEvidence:Record<string,readonly string[]>={};
  const snapshots:{session:Session;cut?:string;last:number;rows:Readonly<Message>[];phaseEntry?:unknown}[]=[];
  const boundary=Math.max(task.cycleBoundarySeq||0,root.checkpointSeq||0);
  const eligible:{source:RequirementEvidenceSource;rows:{row:Readonly<Message>;parsed:PreparedReceipt;origin:NonNullable<ReturnType<typeof callOrigin>>;replacementRead:boolean}[]}[]=[];
  const brief=context?await store.object<{coverage?:{cycle:string;items:{id:string;status:string;optional?:true}[]};phases?:{phaseSession:string;seq:number;callId?:string;status:string;checkpointed?:boolean;verificationStatus?:string}[]}>(TASK_BRIEF_KIND,root.id):undefined;
  if(context&&set?.items.length)for(const source of sources){
    const s=source.session;
    if(s.id!==root.id&&!scopedFramePhase(root,s,true)||s.taskId!==task.id)continue;
    const entry=s.id!==root.id?brief?.phases?.find(p=>p.phaseSession===s.id):undefined;
    if(s.id!==root.id){
      if(s.turnInProgress||s.phaseSeq===undefined||s.phaseSeq<=boundary||entry?.seq!==s.phaseSeq||
        entry.callId!==s.phaseCallId||entry.status!=="completed"||entry.checkpointed||entry.verificationStatus==="unverified")continue;
    }
    const cut=await retiredContext(store,s.id);if(cut?.whole)continue;
    const lastBefore=await store.lastSeq(s.id);
    const first=s.phaseRuns?.find(run=>run.seq>boundary);
    if(s.id!==root.id&&s.phaseRuns?.length&&!first)continue;
    const floor=s.id===root.id?boundary:Math.max(s.checkpointSeq||0,(first?.startMsgSeq||1)-1);
    const candidates=source.rows.filter(r=>r.seq&&r.seq>floor&&source.allowedRefs.has(canonicalRef(root,s,r.seq))&&coverageObservation(r,floor,true));
    const rows:Readonly<Message>[]=[];
    for(let i=0;i<candidates.length;i+=256){const group=candidates.slice(i,i+256),actual=new Map((await store.messagesBySeqs(s.id,group.map(r=>r.seq!))).map(r=>[r.seq,r]));
      rows.push(...group.filter(r=>isDeepStrictEqual(actual.get(r.seq),r)));}
    const prepared=rows.filter(row=>["browser_view","browser_eval","read","mcp"].includes(row.name||""))
      .flatMap(row=>{
        const origin=callOrigin(row,source.rows),parsed=sourceJSON(row);
        const attachment=attachmentReadAllowed(set,store,s,row,origin);
        return origin&&origin.row.seq!>floor&&parsed&&attachment?[{row,parsed,origin,replacementRead:attachment==="current"}]:[];
      });
    const authors=new Map(prepared.map(r=>[r.origin.row.seq!,r.origin.row]));
    const validAuthors=new Set<number>();
    const authorSeqs=[...authors.keys()];
    for(let i=0;i<authorSeqs.length;i+=256){const batch=authorSeqs.slice(i,i+256),actual=await store.messagesBySeqs(s.id,batch);
      for(const a of actual)if(isDeepStrictEqual(a,authors.get(a.seq!)))validAuthors.add(a.seq!);}
    if(lastBefore!==await store.lastSeq(s.id)){gaps.push("核查来源在读取期间变化，请刷新当前观察。");continue;}
    const actualPrepared=prepared.filter(r=>validAuthors.has(r.origin.row.seq!));
    if(actualPrepared.length){eligible.push({source,rows:actualPrepared});
      snapshots.push({session:s,cut:cut?.generation,last:lastBefore,phaseEntry:entry,rows:[...new Map(actualPrepared.flatMap(x=>[[x.row.seq!,x.row] as const,[x.origin.row.seq!,x.origin.row] as const])).values()]});}
  }
  const used=new Set<string>();
  for(const item of set?.items||[]){
    const results:{state:HostRequirementState;ref:string;authorRef:string}[]=[];
    for(const {source,rows} of eligible){
      // Strictly within one source/run: use its last matching observation;
      // differing independent stages cannot be temporally ordered here.
      for(const {row,parsed,origin,replacementRead} of rows.slice().reverse()){
        const state=observationFromParsed(item,row,source.rows,parsed,origin);
        if(!state)continue;
        const ref=canonicalRef(root,source.session,row.seq!);
        results.push({ref,authorRef:canonicalRef(root,source.session,origin.row.seq!),state:(item.field||replacementRead)&&source.invalidatedRefs?.has(ref)?"unknown":state});break;
      }
    }
    const state=!results.length?"pending":new Set(results.map(x=>x.state)).size!==1?"unknown":results[0].state;
    states.set(item.id,state);
    if(results.length){
      if(state==="observed"||state==="condition_met")requirementEvidence[item.id]=results.map(r=>r.ref);
      for(const r of results){used.add(r.ref);used.add(r.authorRef);}
    }
    if(state!==(item.field?"condition_met":"observed"))gaps.push(item.id+" "+item.label+"："+(state==="pending"?"缺少同一对象的原始观察":state==="failed"?"原始字段与明确条件不一致":"证据不能确定该项或状态已变化"));
  }
  if(set?.unavailable)gaps.push("本轮已固定需求来源已不可核实，不能宣称完整交付。");
  if(set&&(set.expectedCount||0)>set.items.length)gaps.push("用户明确要求 "+set.expectedCount+" 项，但目前只确定 "+set.items.length+" 个对象，需补齐实际范围。");
  const hasRegistered=brief?.coverage?.cycle===JSON.stringify([task.id,task.runSeq,task.cycleBoundarySeq??0])&&!!brief.coverage.items.length;
  const scope=set?.scope==="unknown"&&hasRegistered?"registered":set?.scope||"unknown";
  let summary=summarize(scope,revisionOf(task),set,states);
  if(scope==="registered"&&!set?.items.length&&hasRegistered){
    // Existing model-registered coverage is useful progress, but does not
    // prove the denominator or semantic condition. Its existing hard gate
    // still independently rechecks registered anchors before delivery.
    const facts=brief!.coverage!.items.filter(i=>!i.optional).map((item,index)=>({
      id:"registered-"+sha(item.id).slice(0,20),label:"已登记核查项 "+(index+1),
      state:(item.status==="verified"?"observed":item.status==="pending"?"pending":"unknown") as HostRequirementState,
    }));
    const counts=emptyHostRequirementCounts();for(const fact of facts)counts[fact.state]++;
    const fields={scope:"registered" as const,revision:revisionOf(task),requiredCount:facts.length,counts,facts};
    summary={...fields,digest:sha(fields)};
  }
  const expectedSet=sha(set),registeredDigest=scope==="registered"&&!set?.items.length&&hasRegistered?sha(brief?.coverage):undefined;
  return {requirements:set,summary,gaps,requirementEvidence,current:async()=>{
    const freshContext=await frameIdentity(store,root,task);
    if(!context||!freshContext||freshContext.evidenceFrame!==context.evidenceFrame||sha(await ensureTaskRequirementSet(store,root,task))!==expectedSet){
      // Detached legacy fixtures without scope remain compatible, but a live
      // task whose attachments changed cannot accept an outdated denominator.
      const liveTask=(await store.employeeTask(task.id))?.task;
      return !set&&!context&&!freshContext&&(!liveTask||attachmentDigest(liveTask)===attachmentDigest(task));
    }
    if(registeredDigest&&sha((await store.object<{coverage?:unknown}>(TASK_BRIEF_KIND,root.id))?.coverage)!==registeredDigest)return false;
    const liveBrief=await store.object<{phases?:{phaseSession:string}[]}>(TASK_BRIEF_KIND,root.id);
    for(const snapshot of snapshots){
      const s=snapshot.session,live=await store.session(s.id).catch(()=>undefined),cut=await retiredContext(store,s.id);
      if(!live||live.ownerId!==s.ownerId||live.employeeId!==s.employeeId||live.taskId!==s.taskId||
        live.groupId!==s.groupId||live.taskGroupId!==s.taskGroupId||live.botUserId!==s.botUserId||
        live.phaseSeq!==s.phaseSeq||live.phaseCallId!==s.phaseCallId||live.checkpointSeq!==s.checkpointSeq||
        !isDeepStrictEqual(live.phaseRuns,s.phaseRuns)||s.id!==root.id&&(!scopedFramePhase(root,live,true)||live.turnInProgress)||
        cut?.whole||cut?.generation!==snapshot.cut||await store.lastSeq(s.id)!==snapshot.last||
        s.id!==root.id&&!isDeepStrictEqual(liveBrief?.phases?.find(p=>p.phaseSession===s.id),snapshot.phaseEntry))return false;
      const rows=snapshot.rows.filter(r=>used.has(canonicalRef(root,s,r.seq!)));
      for(let i=0;i<rows.length;i+=256){const batch=rows.slice(i,i+256),actual=new Map((await store.messagesBySeqs(s.id,batch.map(r=>r.seq!))).map(r=>[r.seq,r]));
        if(batch.some(r=>!isDeepStrictEqual(actual.get(r.seq),r)))return false;}
    }
    return true;
  }};
}
