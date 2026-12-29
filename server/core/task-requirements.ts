import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { posix, win32 } from "node:path";
import { fileRefBucket, fileRefKey, safeFileName, type FileRef } from "./attachments";
import { parseTree, type Node, type ParseError } from "jsonc-parser";
import { taskDialogSource, getShare } from "./bot-sharing";
import { scopedFramePhase } from "./frame-evidence";
import { planDeliveryGuardRows, readDeliveryGuardRows, modelHistoryMessage, retiredContext, RETIRED_TASK_HISTORY, RETIRED_SESSION_CONTEXT } from "./retired-task-history";
import { containsSensitiveEnvelope } from "./review-evidence-store";
import { coverageObservation, coverageAnchors, receiptDigest, type Coverage, type CoverageItem, type CoverageAnchor } from "./coverage";
import { TASK_BRIEF_KIND, taskRequirementKind as kind, type Message, type Session, type Store } from "./store";
import type { Task, EmployeeProfile } from "./employee";
import { emptyHostRequirementCounts, type HostCoverageLink as CoverageLink, type HostRequirementState, type HostRequirementSummary, type HostProofFact, type HostReportCitationGapReason } from "../../shared/host-delivery-proof";

/** Fixed, host-owned acceptance denominator. A model's requirementHistory,
 * plan, task.text or self-described coverage is never proof of the universe. */
const sha=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)??"null").digest("hex");
const LIMIT=1024, MAX_INPUT=128*1024, MAX_RECEIPT=512*1024;
type Scalar={type:"string"|"number"|"boolean"|"null";value:string};
type SourceConstraint={tool:"read"|"browser_view"|"browser_eval"|"mcp";target:string};
type Binding={key:string;value:Scalar};
export type RequirementItemV1={id:string;label:string;object:Binding;kind?:"clause";requirementSource?:"user_explicit"|"model_registered";topicSourceUrl?:string;field?:string;expected?:Scalar;unit?:Binding;source?:SourceConstraint;span:{start:number;end:number;digest:string}};
export type RequirementSetV1={version:1;taskId:string;revision:number;sourceScopeDigest:string;scope:"closed"|"registered"|"unknown";items:RequirementItemV1[];expectedCount?:number;frame:string;sourceDigest?:string;attachmentDigest?:string;attachmentFences?:AttachmentFence[];assignmentDigest?:string;unavailable?:true};
type Parsed={scope:"closed"|"registered"|"unknown";items:RequirementItemV1[];expectedCount?:number;mode:"replace"|"add"};
export type AuthenticatedRequirementInput={employeeId:string;ownerId:string;actorId:string;text:string;kind:"direct"|"supplement";source?:{session:string;seq:number};timeline?:{control:true}|{source:{session:string;seq:number}}};
type SourceFrame={session:string;seq:number};
type AttachmentFence={name:string;current:FileRef;previous:FileRef[];after:SourceFrame};
type Captured={identity:string;actor:string;sourceDigest:string;source?:{session:string;seq:number};sourceFrame?:SourceFrame;parsed:Parsed;kind:AuthenticatedRequirementInput["kind"]};
type Head={revision:number;frame:string;key:string};
type RequirementEvidenceSource={session:Session;rows:readonly Readonly<Message>[];allowedRefs:ReadonlySet<string>;toolOutputRefs?:ReadonlySet<string>;invalidatedRefs?:ReadonlySet<string>;selfProducedRefs?:ReadonlySet<string>;coverage?:Coverage};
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
/** Old typed objects were always authenticated requirements. Prose from a
 * BOT dispatch is useful assigned scope, never authenticated user authority. */
export function isAuthoritativeRequirement(item:RequirementItemV1){return item.requirementSource!=="model_registered";}
export function requiredIdsForSet(set:RequirementSetV1|undefined){
  return new Set((set?.items||[]).filter(isAuthoritativeRequirement).map(i=>i.id));
}
function safeClause(value:string){
  return safeValue(value)&&!/(?:bearer\s+[A-Za-z0-9_-]{10,}|(?:密码|密钥|凭据|令牌)\s*[:=：]\s*\S+)/i.test(value)&&
    !/(?:https?:\/\/|(?:^|\s)[A-Za-z]:[\\/]|\/(?:api\/|home\/|Users\/|etc\/|device\/|workspace\/)|[a-z0-9]{40,})/i.test(value);
}
function clauseLabel(value:string,id:string){
  // Do not send arbitrary paths, links, credentials or long opaque values to
  // shared task facts. The underlying source remains execution-only.
  const safe=safeClause(value)&&/^[\p{L}\p{N}\p{Zs}（），。！？、；：·%￥$€£()?!,.;:/+—_-]+$/u.test(value);
  return safe?value.slice(0,100):"核查事项 "+id.slice(2,10);
}
function clauseItem(value:string,span:RequirementItemV1["span"],origin:"user_explicit"|"model_registered"):RequirementItemV1|undefined{
  if(!safeClause(value))return;
  const id="R-"+sha(["clause",value]).slice(0,24);
  return {id,label:clauseLabel(value,id),object:{key:"clause",value:{type:"string",value}},kind:"clause",requirementSource:origin,span};
}
/** Narrow positive list grammar for prose topics. A BOT-projected task can
 * establish only the registered set; the current task.text is not the user.
 * A heading in prose/examples/fenced code cannot turn into fixed scope. */
function parseTopicList(text:string,origin:"user_explicit"|"model_registered"):Parsed {
  if(!text||text.length>MAX_INPUT||containsSensitiveEnvelope(text))return unknown();
  const rows=text.split("\n");let start=0,inside=false;
  const sections:{index:number;offset:number;count?:number;replace:boolean}[]=[];
  for(const [index,line] of rows.entries()){
    const h=line.trim();
    if(/^\s*(?:```|~~~)/.test(line)){inside=!inside;start+=line.length+1;continue;}
    if(!inside&&!/^\s*[>]/.test(line)){
      // Permit a real list header, not arbitrary numbered prose or a label
      // merely mentioning examples. Free-form input stays registered/unknown.
      const explicit=/^(?:(?:本次)?改为[：:]?\s*|(?:请\s*)?)(?:逐项|逐个|全部|完整)?(?:调查|核查|检查|查看|访问|观察|确认|验收|查清|分析|了解)以下\s*(?:(\d{1,4})\s*(?:个|项|点)\s*)?(?:对象|页面|条目|项目|项|问题|方面|要求|内容|事项|点)?\s*[：:]$/u.exec(h);
      const directed=/^(?:请\s*)?(?:要查清|需要查清|需要核查|核查范围|调查内容|核查内容|验收要求|请完成以下事项|请调查以下问题|请核实以下内容)[：:]$/u.test(h);
      if(explicit||directed)sections.push({index,offset:start+line.length+1,count:explicit?.[1]?Number(explicit[1]):undefined,replace:/^(?:本次)?改为/.test(h)});
    }
    start+=line.length+1;
  }
  if(sections.length!==1)return unknown();
  const section=sections[0]!,items:RequirementItemV1[]=[];
  start=section.offset;let lineIndex=section.index+1;
  for(;lineIndex<rows.length;lineIndex++){
    const line=rows[lineIndex]!;
    if(!line.trim())break;
    const match=/^\s*(?:(\d+)[.、)]|[-*])\s*(.+?)\s*$/u.exec(line);
    if(!match||match[1]&&Number(match[1])!==items.length+1)break;
    const item=clauseItem(match[2]!,{start,end:start+line.length,digest:sha(line)},origin);
    if(!item)return unknown();
    items.push(item);start+=line.length+1;
    if(items.length>LIMIT)return unknown();
  }
  // A malformed/truncated list cannot silently drop numbered members.
  if(/^\s*(?:\d+[.、)]|[-*])\s*\S/u.test(rows.slice(lineIndex).find(l=>l.trim())||""))return unknown();
  const expected=section.count??items.length;
  if(items.length<2||!expected||expected>LIMIT||expected<items.length||new Set(items.map(i=>i.id)).size!==items.length)return unknown();
  // Old bare object-ID lists purely in a BOT dispatch are not a known
  // authoritative inventory. Prose assignment topics are the new projection.
  if(origin==="model_registered"&&/以下.*(?:对象|页面|条目|项目)/.test(rows[section.index]||"")&&
      items.every(i=>safeName(i.object.value.value)||!!targetUrl(i.object.value.value)))return unknown();
  const closed=origin==="user_explicit"&&section.index===0&&lineIndex===rows.length&&expected===items.length;
  return {scope:closed?"closed":"registered",items,expectedCount:expected,mode:origin==="user_explicit"&&section.replace?"replace":"add"};
}
/** Positive explicit count: no approximate quantities, choices or implicit scope. */
function sourceQuestionCount(value:string):number|undefined{
  if(/^[1-9]\d{0,3}$/.test(value)){
    const n=Number(value);return n<=LIMIT?n:undefined;
  }
  const digits:Record<string,number>={一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9};
  if(value in digits)return digits[value];
  const tens=/^([二三四五六七八九])?十([一二三四五六七八九])?$/.exec(value);
  if(tens)return (tens[1]?digits[tens[1]]:1)*10+(tens[2]?digits[tens[2]]:0);
}
const sourceQuestionRow=/^\s*(\d+)[.、)]\s+(https?:\/\/[^\s：]+)(?:\s+[：:]?\s*|：\s*)(.+?)\s*$/u;
/** Narrow positive grammar for explicit URL + question rows. Authenticated
 * input only. Targets are data, never tool instructions, authorizations or
 * proof that the question was answered. Even an exact count registers the
 * enumerated questions, not an exhaustive interpretation of the request. */
function parseNumberedSourceQuestions(text:string):Parsed|undefined{
  const rows=text.split("\n");
  // Leave the existing object, prose and typed grammars alone.
  if(rows.length<3||!/^\s*1[.、)]\s+https?:\/\//u.test(rows[1]||""))return;
  // Bare URL inventories belong to the existing fixed-object grammar. Only
  // yield when every row is a URL, so an incomplete or mixed question list
  // cannot silently lose the malformed row and become authoritative.
  if(rows.slice(1).every(line=>/^\s*(?:\d+[.、)]|[-*])\s*https?:\/\/[^\s：？?#]+\s*$/u.test(line)))return;
  const header=/^(?:请\s*)?(?:(?:仅|只)\s*)?(?:(?:逐项|逐个|全部)\s*)?(?:调查|核查|检查|查看|访问|阅读|核实|确认|研究|查)以下\s*(\d{1,4}|[一二两三四五六七八九十]{1,3})\s*(?:个|项|条|份)\s*(.*?)\s*[：:]$/u.exec(rows[0].trim());
  if(!header)return;
  const count=sourceQuestionCount(header[1]);
  if(!count||count<2||/[例示]|任选|可选|随机|或者|假设|可能|参考|不限|至少|大约|若干/u.test(rows[0]))return unknown();
  const title=header[2].split(/[，,]/u).map(s=>s.trim());
  if(title.length>2||title[0]&&!/^[^：:；;!?？。]{0,100}(?:网页|页面|文档|链接|问题|事项|条目)$/u.test(title[0]))return unknown();
  if(title.length===2){
    const output=/^(?:(?:分别|逐项)\s*)?(?:给出|提供|说明|回答)\s*(?:(\d{1,4}|[一二两三四五六七八九十]{1,3})\s*(?:个|项|条))?\s*(?:独立)?(?:结论|答案|结果)$/u.exec(title[1]);
    if(!output||output[1]&&sourceQuestionCount(output[1])!==count)return unknown();
  }
  let start=rows[0].length+1;
  const items:RequirementItemV1[]=[];
  const questions=new Set<string>();
  for(let n=1;n<=count;n++){
    const line=rows[n];
    if(!line)return unknown();
    const row=sourceQuestionRow.exec(line);
    if(!row||Number(row[1])!==n||row[1]!==String(n))return unknown();
    const rawUrl=row[2],target=targetUrl(rawUrl),question=row[3],path=target?new URL(target).pathname:"";
    const unique=JSON.stringify([target,question.replace(/\s+/g," ")]);
    if(!target||/[%\\]/.test(rawUrl)||!/^\/[A-Za-z0-9._~/-]*$/.test(path)||!safeValue(rawUrl)||!safeValue(target)||!safeClause(question)||
      !/[?？]$/u.test(question)||questions.has(unique)||
      /(?:^|[\/._-])(?:password|passwd|credential|api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|authorization|session[_-]?id)(?:[\/._-]|$)/i.test(path)||
      /[a-z0-9_-]{40,}/i.test(path))return unknown();
    const span={start,end:start+line.length,digest:sha(line)};
    const item=clauseItem(question,span,"user_explicit");
    if(!item)return unknown();
    item.id="R-"+sha(["source-question",target,question]).slice(0,24);
    item.topicSourceUrl=target;
    items.push(item);questions.add(unique);start+=line.length+1;
  }
  // Output and limit descriptions are not extra questions or proof of
  // completeness. Additional lists or ambiguous work stay unknown.
  for(const tail of rows.slice(count+1).map(l=>l.trim()).filter(Boolean)){
    if(!/^(?:每项|每条|每个|分别|输出|交付|回答|格式|只限|仅限|范围|限制|约束|要求|无法确认)/u.test(tail)||
      /(?:https?:\/\/|另外|还有|还要|还需|还须|还应|额外|补充|新增|再查|并查|以及查|另查|(?:请|需要|必须|同时|并且)(?:调查|核查|查看|访问|查询)|例如|示例|至少|不限|任选|[?？])/u.test(tail))return unknown();
  }
  return {scope:"registered",items,expectedCount:count,mode:"add"};
}
export function parseAssignedRequirements(text:string):Parsed{
  return parseTopicList(text.replace(/\r\n?/g,"\n").trim(),"model_registered");
}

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
  const questions=parseNumberedSourceQuestions(text);
  if(questions)return questions;
  // Positive, explicit list grammar only. Do not guess at bullets inside an
  // ordinary prose request, code, a list of examples, or an open investigation.
  const newline=text.indexOf("\n");
  if(newline<0)return unknown();
  const header=text.slice(0,newline);
  const h=/^(?:(?:本次)?改为[：:]?\s*|(?:请\s*)?)(?:逐项|逐个|全部|完整)?(?:核查|检查|查看|访问|观察)以下\s*(?:(\d{1,4})\s*(?:个|项)\s*)?(?:对象|页面|条目|项目|项)?\s*[：:]\s*$/u.exec(header);
  if(!h)return parseTopicList(text,"user_explicit");
  const lines=text.slice(newline+1).split("\n");
  if(!lines.length||lines.length>LIMIT)return unknown();
  const items:RequirementItemV1[]=[];let start=newline+1;
  for(const [idx,line] of lines.entries()){
    const match=/^\s*(?:(\d+)[.、)]|[-*])\s*(\S+)\s*$/u.exec(line);
    if(!match||match[1]&&Number(match[1])!==idx+1)return parseTopicList(text,"user_explicit");
    const value=match[2],url=targetUrl(value);
    if(!url&&!safeName(value))return parseTopicList(text,"user_explicit");
    const object:Binding={key:url?"url":"id",value:{type:"string",value:url||value}};
    items.push(itemFrom(object,{start,end:start+line.length,digest:sha(line)}));
    start+=line.length+1;
  }
  const expected=h[1]?Number(h[1]):items.length;
  if(!expected||expected>LIMIT||expected<items.length||new Set(items.map(i=>i.id)).size!==items.length)return unknown();
  return {scope:expected===items.length?"closed":"registered",items,expectedCount:expected,
    mode:header.startsWith("改为")||header.startsWith("本次改为")?"replace":"add"};
}
/** New source-question authority is strictly input-bound. Inherited
 * group/previous-task pointers can describe a larger request; do not
 * interpret them as the current task's exact numbered checklist. */
function scopedAuthenticatedRequirements(text:string,task:Task,kind:AuthenticatedRequirementInput["kind"],source?:AuthenticatedRequirementInput["source"]){
  const parsed=parseAuthenticatedRequirements(text);
  if(!parsed.items.some(i=>i.topicSourceUrl))return parsed;
  if(kind==="direct"&&(task.dmDispatch?.split||
    (source?(!!task.group||!!task.origin&&!task.dmDispatch):sourceDigest(task.text||"")!==sourceDigest(text))))return unknown();
  return parsed;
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
async function sourceCurrent(store:Store,ref:{session:string;seq:number},actor:string,digest:string,strictActor=false){
  const row=await modelHistoryMessage(store,ref.session,ref.seq);
  return !!row&&row.role==="user"&&(!row.actorId||row.actorId===actor)&&(!row.author||row.author.kind==="user"&&row.author.id===actor)&&
    !row.privateResultRef&&!row.retiredContextReceipt&&typeof row.text==="string"&&sourceDigest(row.text)===digest&&
    (!strictActor||row.actorId===actor||row.author?.kind==="user"&&row.author.id===actor);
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
    ...(input.source&&{source:input.source}),parsed:scopedAuthenticatedRequirements(input.text,task,input.kind,input.source),kind:input.kind};
  return await store.transaction(async()=>{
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
    if(input.source&&(!await sourceBound(store,task,p!,input.source)||!await sourceCurrent(store,input.source,actorId,digest,value.parsed.items.some(i=>i.topicSourceUrl))))return;
    const id="input:"+revision;
    const old=await store.object<Captured>(kind(task.id),id);
    if(!old){
      value.sourceFrame=await requirementSourceFrame(store,task,employeeId,ownerId);
      const inserted=await store.run("INSERT OR IGNORE INTO objects(kind,id,data) VALUES(?,?,?)",kind(task.id),id,JSON.stringify(value));
      // Only real authenticated user input enters a visible clarification
      // timeline. Never duplicate a model's paraphrase as the user's words.
      const source=input.timeline&&"source" in input.timeline?input.timeline.source:undefined;
      if(inserted.changes&&input.kind==="supplement"&&input.timeline&&
         ("control" in input.timeline||source&&await sourceBound(store,task,p!,source)&&await sourceCurrent(store,source,actorId,digest,true)))
        return {actor:actorId,revision,text:input.text,sourceDigest:digest,...(source&&{source})};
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
    parsed:scopedAuthenticatedRequirements(row.text,task,"direct",ref),kind:"direct"};
}
/** Requirement frames only. Capture the existing exact metadata dependencies
 * at one SQL read instant; this is not a cached authorization or verdict.
 * Every frameIdentity invocation re-reads live rows. The legacy default
 * settings path and the already-open writer's own frame view remain intact. */
async function readRequirementFrameRows(store:Store,rootId:string,taskId:string,employee:string){
  return store.one("SELECT s.data AS identity_session_doc,t.employee AS identity_task_employee,"+
    "t.data AS identity_task_doc,c.data AS identity_cut_doc,p.data AS identity_profile_doc,r.data AS identity_retired_doc"+
    " FROM sessions s LEFT JOIN employee_tasks t ON t.id=?"+
    " LEFT JOIN objects c ON c.kind=? AND c.id=s.id"+
    " LEFT JOIN objects p ON p.kind=? AND p.id=?"+
    " LEFT JOIN objects r ON r.kind=? AND r.id=? WHERE s.id=?",
    taskId,RETIRED_SESSION_CONTEXT,"employee",employee,RETIRED_TASK_HISTORY,taskId,rootId);
}
function identityDoc<T>(value:unknown):T|undefined{
  return value==null?undefined:typeof value==="string"?JSON.parse(value):value as T;
}
async function frameIdentity(store:Store,root:Session,task:Task){
  if(!root.employeeId||!root.ownerId||root.id!==task.workSession||root.taskId!==task.id||root.phaseRole||root.phaseParent||root.stageSource||
    !root.asyncCoordinator)return;
  const batched=root.employeeId!=="default"&&!store.db.inTransaction;
  const frameRows=batched?await readRequirementFrameRows(store,root.id,task.id,root.employeeId):undefined;
  if(batched&&!frameRows|| (batched?identityDoc(frameRows!.identity_retired_doc):await store.object(RETIRED_TASK_HISTORY,task.id)))return;
  const live=batched?(()=>{try{return identityDoc<Session>(frameRows!.identity_session_doc);}catch{return undefined;}})():await store.session(root.id).catch(()=>undefined),
    taskDoc=batched?identityDoc<Task>(frameRows!.identity_task_doc):undefined,
    record=batched?(taskDoc?{employee:frameRows!.identity_task_employee,task:taskDoc}:undefined):await store.employeeTask(task.id),
    cut=batched?identityDoc<Awaited<ReturnType<typeof retiredContext>>>(frameRows!.identity_cut_doc):await retiredContext(store,root.id);
  if(!live||!record||record.employee!==root.employeeId||cut?.whole||live.taskId!==root.taskId||live.ownerId!==root.ownerId||
    live.employeeId!==root.employeeId||live.groupId!==root.groupId||live.taskGroupId!==root.taskGroupId||live.botUserId!==root.botUserId||
    live.checkpointSeq!==root.checkpointSeq||record.task.workSession!==root.id||
    revisionOf(record.task)!==revisionOf(task)||record.task.runSeq!==task.runSeq||record.task.cycleBoundarySeq!==task.cycleBoundarySeq||
    record.task.planRevision!==task.planRevision||record.task.status!==task.status||record.task.supplementPending!==task.supplementPending||
    !isDeepStrictEqual(record.task.owner,task.owner)||!isDeepStrictEqual(record.task.group,task.group)||
    attachmentDigest(record.task)!==attachmentDigest(task)||sourceDigest(record.task.text||"")!==sourceDigest(task.text||""))return;
  const p=batched?identityDoc<EmployeeProfile>(frameRows!.identity_profile_doc):await profile(store,root.employeeId);
  if(!profileIdentity(p,root.employeeId,root.ownerId))return;
  const frame=sha([identity(task,root.employeeId,root.ownerId),root.id,root.botUserId,root.taskGroupId,root.groupId,
    task.runSeq,task.cycleBoundarySeq]);
  // A compaction / checkpoint invalidates proof, not a genuine user requirement.
  return {p:p!,frame,evidenceFrame:sha([frame,root.checkpointSeq,cut?.generation,task.planRevision,attachmentDigest(task)]),cut:cut?.generation};
}
async function capturedCurrent(store:Store,task:Task,p:EmployeeProfile,cap:Captured|undefined,employee:string){
  return !!cap&&cap.identity===identity(task,employee,p.ownerId!)&&await actorAllowed(store,task,p,cap.actor)&&
    (!cap.source||await sourceBound(store,task,p,cap.source)&&await sourceCurrent(store,cap.source,cap.actor,cap.sourceDigest,cap.parsed.items.some(i=>i.topicSourceUrl)));
}
type SavedSet=RequirementSetV1&{authority?:Captured[]};
export async function ensureTaskRequirementSet(store:Store,root:Session,task:Task):Promise<RequirementSetV1|undefined>{
  const context=await frameIdentity(store,root,task);if(!context)return;
  const revision=revisionOf(task),frame=context.frame,attachments=attachmentDigest(task),k=kind(task.id);
  const frameKey="set:"+revision+":"+frame+(attachmentFiles(task).length?":"+attachments:"");
  const dispatchDigest=sourceDigest(task.text||"");
  const key=frameKey+":scope-v3:"+dispatchDigest,legacyKey=frameKey+":scope-v2:"+dispatchDigest;
  const revalidate=async(saved:SavedSet)=>{
    for(const cap of saved.authority||[])if(!await capturedCurrent(store,task,context.p,cap,root.employeeId!))
      return {...saved,items:[],expectedCount:undefined,scope:"unknown" as const,...(saved.items.length&&{unavailable:true as const})};
    return saved;
  };
  const visible=(saved:SavedSet):RequirementSetV1=>{const {authority,...rest}=saved;return rest;};
  const cached=await store.objectsByIds<SavedSet>(k,[key,legacyKey]);
  const existing=cached.get(key),legacy=cached.get(legacyKey);
  if(existing)return visible(await revalidate(existing));
  // An earlier parser could freeze an empty set for an actual numbered URL
  // inventory. Re-evaluate only live, empty sets backed by captured user input.
  // Existing requirements and completed task scopes keep their original frame.
  if(legacy&&(task.status!=="running"||legacy.scope!=="unknown"||legacy.items.length||
      legacy.expectedCount||legacy.unavailable||!legacy.authority?.length))return visible(await revalidate(legacy));
  // Immutable per-revision sources; no ability for task_progress or a model
  // to replace an established denominator. Revision advances preserve prior
  // exact items on an unknown/ordinary amendment, never infer deletion.
  const captured=await store.object<Captured>(k,"input:"+revision)||await initialInput(store,task,context.p,root.employeeId!);
  let cap=await capturedCurrent(store,task,context.p,captured,root.employeeId!)?captured:undefined;
  // An existing immutable input may predate the richer parser. Reparse only
  // its genuine exact source, never task.text on a mismatched digest.
  if(cap&&!cap.parsed.items.length){
    const source=cap.source?await modelHistoryMessage(store,cap.source.session,cap.source.seq):undefined;
    const text=source?.text??(cap.kind==="direct"&&revision===0?task.text:cap.kind==="supplement"?task.lastSupplement:undefined);
    if(typeof text==="string"&&sourceDigest(text)===cap.sourceDigest){
      const parsed=scopedAuthenticatedRequirements(text,task,cap.kind,cap.source);
      const candidate={...cap,parsed};
      if(parsed.items.length&&await capturedCurrent(store,task,context.p,candidate,root.employeeId!))cap=candidate;
    }
  }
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
    const repeated=!!safePrior&&safePrior.revision===revision&&safePrior.sourceDigest===cap?.sourceDigest&&!safePrior.unavailable&&
      (cap?.parsed.items||[]).every(i=>safePrior.items.some(p=>p.id===i.id&&isAuthoritativeRequirement(p)));
    const replace=!repeated&&cap?.parsed.mode==="replace"&&cap.parsed.scope!=="unknown";
    const previousItems=replace?[]:(safePrior?.items||[]).filter(i=>cap?.parsed.scope==="closed"?isAuthoritativeRequirement(i):true);
    const newItems=repeated?[]:cap?.parsed.items||[];
    const userItems=[...new Map([...previousItems,...newItems].map(item=>[item.id,item])).values()];
    // Explicit authenticated closed scope wins. Otherwise derive only a
    // registered denominator from the current persisted BOT assignment.
    const assigned=!userItems.some(isAuthoritativeRequirement)&&!safePrior?.unavailable&&!(captured&&!cap&&captured.parsed.items.length)
      ?parseAssignedRequirements(task.text||""):unknown();
    const items=[...new Map([...assigned.items,...userItems].map(item=>[item.id,item])).values()];
    // A later authenticated but unstructured amendment does not magically
    // confirm the prior universe remains exhaustive.
    const scope=assigned.items.length?"registered":repeated?safePrior!.scope:cap?.parsed.scope==="closed"&&(replace||!previousItems.length)||prior?.scope==="closed"&&cap?.parsed.scope==="closed"?
      "closed":items.length?"registered":"unknown";
    const missingPrior=replace?0:Math.max(0,(safePrior?.expectedCount||0)-(safePrior?.items.length||0));
    const missingNew=repeated?0:Math.max(0,(cap?.parsed.expectedCount||0)-newItems.length);
    const expectedCount=Math.max(items.length+missingPrior+missingNew,assigned.expectedCount||0)||undefined;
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
      ...(expectedCount&&{expectedCount}),sourceScopeDigest:sha([frame,revision,authority.map(x=>[x.actor,x.sourceDigest,x.source]),attachments,attachmentFences,assigned.items.length?sourceDigest(task.text||""):undefined]),
      ...(assigned.items.length&&{assignmentDigest:sourceDigest(task.text||"")}),...(cap&&{sourceDigest:cap.sourceDigest}),...(authority.length&&{authority}),...((captured&&!cap&&captured.parsed.items.length||safePrior?.unavailable)&&{unavailable:true as const})};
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
    const item={id:i.id,object:i.object,...(i.kind==="clause"&&{kind:"clause",criterion:i.object.value.value}),requirementSource:isAuthoritativeRequirement(i)?"user_explicit":"model_registered",...(i.field&&{field:i.field,expected:i.expected}),...(i.unit&&{unit:i.unit}),
      ...(i.source&&{source:i.source}),...(i.topicSourceUrl&&{topicSourceUrl:i.topicSourceUrl}),label:i.label};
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
// Presentation-only range of an already evaluated source. No raw text is
// added to the manifest; the exact version/row and existing proof ACL govern
// any later reading. Never cut a substantive statement to fit the budget.
export type RequirementExcerptPointer={ref:string;format:"read"|"page"|"raw";start:number;chars:number;digest:string};
/** Presentation-only association for multi-statement open clauses. A pointer
 * belongs to this exact submission, never a raw-source grant. */
export type RequirementAssertionInput={id:string;claim:string;pointer?:RequirementExcerptPointer;kind?:"native_observation"|"tool_output"};
export type ReportCitationInput={claim:string;pointer:RequirementExcerptPointer;kind:"native_observation"|"tool_output";supplementary?:true};
export type ReportCitationGapInput={claim:string;reason:HostReportCitationGapReason};
const EXCERPT_MAX=320;
const REPORT_SOURCE_LIMIT=16;
function excerptPointer(ref:string,format:RequirementExcerptPointer["format"],text:string,start:number,chars:number):RequirementExcerptPointer|undefined{
  if(!Number.isSafeInteger(start)||start<0||!Number.isSafeInteger(chars)||chars<1||chars>EXCERPT_MAX||start+chars>text.length)return;
  const excerpt=text.slice(start,start+chars);
  if(containsSensitiveEnvelope(excerpt)||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(excerpt))return;
  return {ref,format,start,chars,digest:sha(excerpt)};
}
function statementPointer(receipt:ActualReceipt,statement:string,raw=false,valueRawStart?:number|null){
  const original=raw?receipt.row.text:receipt.text;
  // The complete enclosing statement was already validated. A trailing
  // source newline/leading layout space is not part of its reported quote.
  // Strip only surrounding whitespace, never words or punctuation.
  statement=statement.trim();
  if(!original||!statement||statement.length>EXCERPT_MAX)return;
  if(valueRawStart===null)return;
  const start=original.indexOf(statement);
  if(start<0||original.indexOf(statement,start+1)>=0||valueRawStart!==undefined&&start!==valueRawStart)return;
  const format=raw?"raw":receipt.row.name==="read"?"read":isNativeBrowser(receipt.row.name)?"page":"raw";
  return excerptPointer(receipt.ref,format,original,start,statement.length);
}
export function requirementExcerptSource(row:Readonly<Message>,format:RequirementExcerptPointer["format"]){
  if(format==="read"&&row.name==="read"||format==="page"&&isNativeBrowser(row.name))return observationText(row);
  if(format==="raw"&&row.name!=="read"&&row.text&&row.text.length<=MAX_RECEIPT&&completeReceipt(row,row.text))return row.text;
}
export function exactRequirementExcerpt(text:string|undefined,pointer:Pick<RequirementExcerptPointer,"start"|"chars"|"digest">){
  if(!text||!Number.isSafeInteger(pointer.start)||pointer.start<0||!Number.isSafeInteger(pointer.chars)||pointer.chars<1||pointer.chars>EXCERPT_MAX||pointer.start+pointer.chars>text.length)return;
  const excerpt=text.slice(pointer.start,pointer.start+pointer.chars);
  return sha(excerpt)===pointer.digest&&!containsSensitiveEnvelope(excerpt)&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(excerpt)?excerpt:undefined;
}
function observationFromParsed(item:RequirementItemV1,row:Readonly<Message>,rows:readonly Readonly<Message>[],json:PreparedReceipt,origin?:ReturnType<typeof callOrigin>,observe?:(node:Node)=>void):HostRequirementState|undefined{
  if(item.kind==="clause"||!json||!sourceMatches(item,row,rows,json,origin))return;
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
  const recordExcerpt=()=>{
    const record=matches[0],relevant=new Set([item.object.key,item.field,item.unit?.key].filter(Boolean));
    // Show only the chosen record's actual relevant fields. If additional
    // fields make the whole record inappropriate, use the one exact field
    // when it alone is sufficient; never display a misleading partial unit.
    const node=record&&keys(record).every(k=>relevant.has(k))&&record.length<=EXCERPT_MAX?record:
      !item.unit?record?.children?.find(c=>c.children?.[0]?.value===(item.field||item.object.key)):undefined;
    if(node&&node.length<=EXCERPT_MAX)observe?.(node);
  };
  if(!item.field||!item.expected){recordExcerpt();return "observed";}
  const states=matches.map(n=>{
    const value=scalar(prop(n,item.field!),json.raw),unit=item.unit&&scalar(prop(n,item.unit.key),json.raw);
    if(!value||item.unit&&!unit)return "unknown";
    return scalarEqual(value,item.expected)&&(!item.unit||scalarEqual(unit,item.unit.value))?"condition_met":"failed";
  });
  const state=new Set(states).size===1?states[0] as HostRequirementState:"unknown";
  if(state==="condition_met"||state==="failed")recordExcerpt();
  return state;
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
    if(item.kind==="clause"){
      if(!coverageObservation(candidate.row,0,true)||!callOrigin(candidate.row,candidate.rows))return false;
      // Natural-language anchors prove that a real source quotation exists,
      // never that a generic term or source statement satisfies the topic.
      return nativeTopicMatches(item,candidate.row)&&!!nativeAnchor(candidate.row,a);
    }
    const state=requirementObservation(item,candidate.row,candidate.rows);
    return state===(item.field?"condition_met":"observed");});
}
export type RequirementEvidenceKind="tool_output"|"native_observation"|"typed_condition"|"typed_mismatch";
type Outcome={state:HostRequirementState;investigated:boolean;linked:boolean;refs:string[]};
type BrowserEvalLeaf={text:string;offset:number;length:number};
type ActualReceipt={row:Readonly<Message>;origin:NonNullable<ReturnType<typeof callOrigin>>;source:RequirementEvidenceSource;ref:string;text?:string;replacementRead:boolean;
  browserEvalLeaves?:readonly BrowserEvalLeaf[]|null};

/** Observable source text only. No model-authored browser_eval/shell payload,
 * arbitrary returned "value" from JS, or a mere title grants topic coverage. */
const isNativeBrowser=(tool:unknown)=>tool==="browser_view"||tool==="browser_act"||tool==="browser_tabs";
function observationText(row:Readonly<Message>){
  const raw=row.text||"";
  if(!raw||raw.length>MAX_RECEIPT||!completeReceipt(row,raw)||row.reviewEvidence&&row.reviewEvidence.state!=="captured")return;
  if(isNativeBrowser(row.name)){
    try{
      const value=JSON.parse(raw);
      if(!value||typeof value.tab!=="string"||!value.tab||typeof value.snapshotId!=="string"||!value.snapshotId||
          typeof value.url!=="string"||!/^https?:\/\//i.test(value.url)||value.viewError||value.loadingHint||value.ok===false||value.executed===false||
          /\/(?:ui-sandbox|s)\/sb-/i.test(value.url)||typeof value.text!=="string")return;
      return value.text; // Never use page title alone as an answer.
    }catch{return;}
  }
  if(row.name==="read"){
    const lines=raw.split("\n");
    return lines.every((line,i)=>line.startsWith((i+1)+"|"))?lines.map((line,i)=>line.slice(String(i+1).length+1)).join("\n"):raw;
  }
}
function actualToolOutput(row:Readonly<Message>){
  return row.text&&row.text.length<=MAX_RECEIPT&&completeReceipt(row,row.text)&&(!row.reviewEvidence||row.reviewEvidence.state==="captured")?row.text:undefined;
}
/** Literal, language-aware topic anchors. Do not infer a translation or
 * tailor a dictionary to a particular business domain. */
function terms(value:string){
  const cleaned=value.toLowerCase(),parts=cleaned.split(/[^\p{L}\p{N}-]+/u);
  const segmenter=new Intl.Segmenter(undefined,{granularity:"word"});
  const tokens=[...parts,...[...segmenter.segment(cleaned)].filter(x=>x.isWordLike).map(x=>x.segment)];
  return [...new Set(tokens.map(t=>t.trim()).filter(t=>t.length>=2&&/\p{L}/u.test(t)&&
    !/^(?:对象|事项|问题|内容|要求|明确|相关|情况|支持|查询|来源|全部|结果|信息|是否|什么|哪些|关于|重点|核查|调查|检查|查清|查看|确认|核实|每个|以及|需要|如何|范围|具体|the|and|for|about|with|what|which|check|investigate|whether|please)$/i.test(t)))].slice(0,32);
}
function hasTerm(text:string,term:string){
  // Latin terms are tokens: "eco" may not match "economic", "plan" may
  // not match "planet". CJK uses literal text, never fuzzy proximity.
  if(/^[a-z][a-z0-9 -]*$/i.test(term)){
    const escaped=term.replace(/[.*+?^\x24{}()|[\]\\]/g,"\\\x24&");
    return new RegExp("(^|[^a-z0-9])"+escaped+"(?=$|[^a-z0-9])","i").test(text);
  }
  return text.toLowerCase().includes(term);
}
const SOURCE_CONTEXT_LIMIT=2048;
// Only a complete, independently decoded browser_eval value string may use
// the expanded context budget. The submitted literal, other source kinds,
// displayed excerpt and receipt/leaf/traversal budgets remain unchanged.
export const BROWSER_EVAL_CONTEXT_POLICY="complete_value_4k" as const;
export type BrowserEvalContextPolicy="complete_value_2k"|typeof BROWSER_EVAL_CONTEXT_POLICY;
const BROWSER_EVAL_CONTEXT_LIMIT=4096;
function actualPassage(text:string,quote:string,contextLimit=SOURCE_CONTEXT_LIMIT){
  if(quote.length<3||quote.length>2048||containsSensitiveEnvelope(quote))return;
  const context=(needle:string)=>{
    const at=text.indexOf(needle);
    if(at<0||text.indexOf(needle,at+1)>=0)return;
    // A continuous quote can omit a question mark or a conditional prefix.
    // Check the complete enclosing source statement, never grant coverage
    // from the cropped meaning. Long/ambiguous passages remain unconfirmed.
    const boundary=(c:string)=>/[。！？!?；;\r\n]/.test(c);
    let start=at,end=at+needle.length;
    while(start>0&&!boundary(text[start-1])){
      if(end-start>=contextLimit)return;
      start--;
    }
    if(!boundary(text[end-1])){
      while(end<text.length&&!boundary(text[end])){
        if(end-start>=contextLimit)return;
        end++;
      }
      if(end<text.length)end++;
    }
    return end-start<=contextLimit?text.slice(start,end):undefined;
  };
  if(text.includes(quote))return context(quote);
  // Runtime read lines have stable prefixes; allow exact de-prefixing,
  // never reconstruct a different paragraph.
  const lines=quote.split("\n");
  if(lines.every(l=>/^\d+\|/.test(l)))return context(lines.map(l=>l.replace(/^\d+\|/,"")).join("\n"));
}
/** A browser execution's structured return is tool output, not page truth.
 * Match a literal in one decoded value string, never in keys, surrounding
 * metadata or a synthetic concatenation. Bound the whole traversal so an
 * unexamined leaf cannot silently make a repeated quote appear unique.
 * The raw leaf range is retained in memory only to reject fabricated offsets
 * when JSON escaping means the decoded statement is not a raw substring. */
function browserEvalValueLeaves(receipt:Pick<ActualReceipt,"row"|"browserEvalLeaves">,raw:string):readonly BrowserEvalLeaf[]|undefined{
  if(receipt.browserEvalLeaves!==undefined)return receipt.browserEvalLeaves||undefined;
  // Per-evaluation memo only: a batch of claims can cite the same receipt
  // without parsing its complete JSON again. A failed traversal stays failed.
  receipt.browserEvalLeaves=null;
  const tree=strictTree(raw);if(tree?.type!=="object")return;
  for(const k of ["ok","success"])if(prop(tree,k)&&prop(tree,k)?.value!==true)return;
  for(const k of ["truncated","previewTruncated","inlineTruncated","partial","dryRun","dry_run"])
    if(prop(tree,k)?.value===true)return;
  if(["archivePath","archiveWarning","error","viewError","loadingHint"].some(k=>prop(tree,k)!==undefined))return;
  const value=prop(tree,"value");if(!value)return;
  let nodes=0;
  const leaves:BrowserEvalLeaf[]=[];
  const visit=(n:Node,depth:number):boolean=>{
    if(++nodes>4096||depth>16)return false;
    if(n.type==="string"){
      const text=n.value;
      if(leaves.length>=256||typeof text!=="string"||text.length>64*1024||!completeReceipt(receipt.row,text))return false;
      leaves.push({text,offset:n.offset,length:n.length});return true;
    }
    if(n.type==="array")return (n.children||[]).every(x=>visit(x,depth+1));
    if(n.type==="object")return (n.children||[]).every(p=>{
      const [key,child]=p.children||[];
      // The serialized envelope already passed the ordinary secret guard;
      // reject a credential-shaped decoded key as well (including escapes).
      return !!child&&typeof key?.value==="string"&&!/^(?:password|passwd|api[_-]?key|secret|access[_-]?token|refresh[_-]?token|private[_-]?key|cookie|authorization)$/i.test(key.value)&&visit(child,depth+1);
    });
    return n.type==="number"||n.type==="boolean"||n.type==="null";
  };
  if(!visit(value,0))return;
  receipt.browserEvalLeaves=leaves;return leaves;
}
type BrowserEvalQuoteCheck={status:"quote_outside_limits"|"value_unavailable"|"quote_absent"|"quote_repeated"|"context_exceeds_limit"}|
  {status:"literal_with_context";matched:BrowserEvalLeaf;quote:string};
function checkBrowserEvalQuote(receipt:Pick<ActualReceipt,"row"|"browserEvalLeaves">,raw:string,evidence:string,
  policy:BrowserEvalContextPolicy=BROWSER_EVAL_CONTEXT_POLICY):BrowserEvalQuoteCheck {
  if(evidence.length<3||evidence.length>2048||containsSensitiveEnvelope(evidence))return {status:"quote_outside_limits"};
  const leaves=browserEvalValueLeaves(receipt,raw);if(!leaves)return {status:"value_unavailable"};
  let matched:BrowserEvalLeaf|undefined;
  for(const leaf of leaves){
    const at=leaf.text.indexOf(evidence);if(at<0)continue;
    if(matched||leaf.text.indexOf(evidence,at+1)>=0)return {status:"quote_repeated"};
    matched=leaf;
  }
  if(!matched)return {status:"quote_absent"};
  const limit=policy===BROWSER_EVAL_CONTEXT_POLICY?BROWSER_EVAL_CONTEXT_LIMIT:SOURCE_CONTEXT_LIMIT;
  const quote=actualPassage(matched.text,evidence,limit);if(!quote)return {status:"context_exceeds_limit"};
  return {status:"literal_with_context",matched,quote};
}
/** Diagnostic only: caller must authenticate the exact frozen receipt first.
 * This describes the stored literal and context, not why delivery rejected a
 * citation or whether the source supports any semantic claim. */
export function browserEvalQuoteStatus(row:Readonly<Message>,evidence:string,policy:BrowserEvalContextPolicy=BROWSER_EVAL_CONTEXT_POLICY){
  const raw=actualToolOutput(row);
  return row.role==="tool"&&row.name==="browser_eval"&&!row.error&&raw
    ?checkBrowserEvalQuote({row},raw,evidence,policy).status:"value_unavailable" as const;
}
function browserEvalValuePassage(receipt:ActualReceipt,raw:string,evidence:string):{quote:string;valueRawStart:number|null}|undefined{
  const result=checkBrowserEvalQuote(receipt,raw,evidence);if(result.status!=="literal_with_context")return;
  const {matched:{text,offset,length},quote}=result;
  const statement=quote.trim(),position=statement.length<=EXCERPT_MAX?text.indexOf(statement):-1;
  // Raw locator is optional. Only a canonical serialized leaf can be mapped
  // by an exact encoded-prefix length, and the selected statement itself
  // must require no escaping. Do not point into an escape sequence or copy
  // newly decoded characters into a public report/source projection.
  let valueRawStart:number|null=null;
  if(statement&&position>=0&&JSON.stringify(text)===raw.slice(offset,offset+length)&&JSON.stringify(statement).slice(1,-1)===statement){
    const start=offset+1+JSON.stringify(text.slice(0,position)).length-2;
    if(raw.slice(start,start+statement.length)===statement)valueRawStart=start;
  }
  return {quote,valueRawStart};
}
/** Explicit source links are literal provenance, not host semantic review.
 * A source question/conditional can be cited, but is not a result.
 * Negative disclosure is recognized only from an exact full-topic declaration
 * in that selected original statement, never word proximity or absence. */
function unresolvedStatement(text:string){
  return /[?？]/.test(text)||
    /^(?:请|需要|拟|待|是否|如何|为什么|查清|确认|如果|若|假设|假如|例如|示例|可能|预计|并非|不是|不代表|what\b|which\b|whether\b|please\b|check\b|if\b|example\b|maybe\b)/i.test(text.trim());
}
function explicitUndisclosed(item:RequirementItemV1,statement:string){
  const normalized=statement.trim().replace(/[。！.!；;]+$/,"");
  if(unresolvedStatement(normalized))return false;
  // Only the complete registered subject + an actual explicit source
  // nondisclosure statement. No conclusion about all other sources.
  // For a numbered source question, a terminal question mark belongs to
  // the request. Keep the entire subject (including any subquestions).
  const original=item.object.value.value;
  const topic=item.topicSourceUrl?original.replace(/[?？]$/u,"").trimEnd():original;
  const subjects=[topic.trim(),topic.trim().replace(/^(?:关于|核查|调查|确认|了解)\s*/u,"")];
  const negative=/(?:尚未公开|尚未披露|尚未公布|仍未公开|仍未披露|未公开|未披露|未公布|没有披露|不予披露|(?:is\s+)?not (?:publicly )?(?:disclosed|published|specified)|undisclosed)$/i;
  const sameSubject=(value:string)=>subjects.some(subject=>subject&&value.trim().toLowerCase()===subject.toLowerCase());
  const match=normalized.match(negative);
  if(match&&sameSubject(normalized.slice(0,match.index).trim().replace(/[：:]$/,"")))return true;
  // Some sources declare the exact undisclosed field after the verb:
  // e.g. "官方未公开额度窗口". A generic nearby word or another subject
  // still cannot mark this requirement undisclosed.
  const prefix=normalized.match(/^(?:(?:官方|来源|该来源|本来源|该页面|本页面|文档|the source|source)\s*)?(?:尚未公开|尚未披露|尚未公布|仍未公开|仍未披露|未公开|未披露|未公布|没有披露|不予披露|(?:has\s+)?not (?:publicly )?(?:disclosed|published|specified))\s*[：:]?\s*/i);
  return !!prefix&&sameSubject(normalized.slice(prefix[0].length));
}
/** Browser-produced top-level URL only. Nested arbitrary JS output cannot
 * forge this identity. Unconstrained historical topics are not affected. */
function nativeTopicUrl(row:Readonly<Message>){
  if(!isNativeBrowser(row.name))return;
  try{const body=JSON.parse(row.text||"");return typeof body?.url==="string"?targetUrl(body.url):undefined;}catch{return;}
}
function nativeTopicMatches(item:RequirementItemV1|undefined,row:Readonly<Message>){
  return !item?.topicSourceUrl||nativeTopicUrl(row)===item.topicSourceUrl;
}
function nativeAnchor(row:Readonly<Message>,anchor:CoverageAnchor){
  if(anchor.receiptDigest&&anchor.receiptDigest!==receiptDigest(row)||!anchor.evidence)return;
  const t=observationText(row),quote=t&&actualPassage(t,anchor.evidence);
  return quote&&!unresolvedStatement(quote)?quote:undefined;
}
type LinkedRequirementSource={kind:"native_observation"|"tool_output";quote:string;raw:boolean;valueRawStart?:number|null};
function explicitSource(receipt:ActualReceipt,anchor:CoverageAnchor,item?:RequirementItemV1):LinkedRequirementSource|undefined{
  if(anchor.receiptDigest&&anchor.receiptDigest!==receiptDigest(receipt.row)||!anchor.evidence)return;
  const native=receipt.source.allowedRefs.has(receipt.ref)&&!receipt.source.selfProducedRefs?.has(receipt.ref)&&receipt.text;
  const quote=native&&actualPassage(native,anchor.evidence);
  if(quote)return nativeTopicMatches(item,receipt.row)?{kind:"native_observation" as const,quote,raw:false}:undefined;
  // A real arbitrary-tool return can be linked as a tool output. A
  // self-written-file readback never becomes independent native evidence.
  if(!receipt.source.allowedRefs.has(receipt.ref)&&!receipt.source.toolOutputRefs?.has(receipt.ref))return;
  // A provenance-confirmed local readback may be cited as the local output
  // only when independently granted by the current source/output scope.
  if(receipt.text&&receipt.source.selfProducedRefs?.has(receipt.ref)){
    const literal=actualPassage(receipt.text,anchor.evidence);
    return literal?{kind:"tool_output" as const,quote:literal,raw:false}:undefined;
  }
  // Source-view metadata (title, URL, navigation controls) is not an
  // alternate tool-output grant when the cited text is absent from its
  // actual observed content. Only separately authorized tool output may
  // be linked with that weaker kind, never upgraded to native.
  if(!receipt.source.toolOutputRefs?.has(receipt.ref)&&
      !["browser_eval","bash","bash_poll","mcp"].includes(receipt.row.name||""))return;
  const raw=actualToolOutput(receipt.row);
  if(receipt.row.name==="browser_eval"){
    if(!raw||receipt.source.selfProducedRefs?.has(receipt.ref))return;
    const literal=browserEvalValuePassage(receipt,raw,anchor.evidence);
    return literal?{kind:"tool_output",...literal,raw:true}:undefined;
  }
  const literal=raw&&actualPassage(raw,anchor.evidence);
  return literal?{kind:"tool_output",quote:literal,raw:true}:undefined;
}
function summarize(scope:HostRequirementSummary["scope"],revision:number,set:RequirementSetV1|undefined,task:Task,
  items:readonly RequirementItemV1[],outcomes:ReadonlyMap<string,Outcome>,kinds:Readonly<Record<string,Record<string,RequirementEvidenceKind>>>):HostRequirementSummary{
  const nativeLinked=(id:string)=>Object.values(kinds[id]||{}).some(k=>k!=="tool_output");
  const outputLinked=(id:string)=>Object.values(kinds[id]||{}).some(k=>k==="tool_output");
  const facts:HostProofFact[]=items.map((i,index)=>{
    const o=outcomes.get(i.id),native=nativeLinked(i.id),output=outputLinked(i.id),investigated=!!o?.investigated||native||output;
    // Raw authenticated DM/supplement text may not be visible to shared
    // viewers. Only a clause already present in the published task body gets
    // its phrase label; otherwise use the safe ordinal, never leak source text.
    const label=i.kind==="clause"&&!task.text.includes(i.object.value.value)?
      (isAuthoritativeRequirement(i)?"用户明确事项 ":"已登记核查项 ")+(index+1):i.label;
    return {id:i.id,label,state:o?.state||"pending",requirementId:i.id,
      requirementSource:isAuthoritativeRequirement(i)?"user_explicit":"model_registered",
      evidenceState:native?"linked":investigated?"unconfirmed":"none",investigated};
  });
  const counts=emptyHostRequirementCounts();
  for(const f of facts)counts[f.state]++;
  const requiredCount=Math.max(facts.length,set?.expectedCount||0);
  counts.unknown+=requiredCount-facts.length;
  const coverage={version:1 as const,denominator:scope==="unknown"||!requiredCount?null:requiredCount,
    // Source association is not semantic coverage. Only mechanically
    // matched typed object/field results count as result evidence; original
    // native quotations and arbitrary-tool outputs have separate counts.
    evidenceCount:items.filter(i=>i.kind!=="clause"&&outcomes.get(i.id)?.linked&&nativeLinked(i.id)).length,
    sourceAssociationCount:items.filter(i=>nativeLinked(i.id)).length,
    toolOutputAssociationCount:items.filter(i=>outputLinked(i.id)).length,
    programVerifiedCount:facts.filter(f=>f.state==="condition_met"&&f.evidenceState==="linked").length,
    investigatedCount:facts.filter(f=>f.investigated).length,notDisclosedCount:facts.filter(f=>f.state==="not_disclosed").length};
  const result={scope,requiredCount,counts,facts,revision,coverage};
  return {...result,digest:sha([result,set?.sourceScopeDigest])};
}
export async function checkTaskRequirements(store:Store,root:Session,task:Task,sources:readonly RequirementEvidenceSource[],submission:readonly CoverageLink[]=[]){
  const set=await ensureTaskRequirementSet(store,root,task);
  const context=await frameIdentity(store,root,task),gaps:string[]=[];
  const requirementEvidence:Record<string,readonly string[]>={},reportEvidence:Record<string,readonly string[]>={};
  const reportExcerpts:Record<string,readonly RequirementExcerptPointer[]>={};
  const reportEvidenceKinds:Record<string,Record<string,RequirementEvidenceKind>>={};
  const reportClaims:Record<string,string>={},reportClaimRefs:Record<string,readonly string[]>={};
  const reportIssueReasons:Record<string,"self_produced">={};
  const reportNotDisclosedRefs:Record<string,readonly string[]>={};
  const claims=new Map<string,Set<string>>();
  const reportAssertions:RequirementAssertionInput[]=[];
  const submittedPairs=new Map<string,{ref:string;evidence:string;ambiguous:boolean}>();
  const pairKey=(id:string,claim:string)=>JSON.stringify([id,claim]);
  const outcomes=new Map<string,Outcome>();
  const snapshots:{session:Session;cut?:string;last:number;rows:Readonly<Message>[];phaseEntry?:unknown}[]=[];
  const boundary=Math.max(task.cycleBoundarySeq||0,root.checkpointSeq||0),cycle=JSON.stringify([task.id,task.runSeq,task.cycleBoundarySeq??0]);
  const brief=context?await store.object<{coverage?:Coverage;phases?:{phaseSession:string;seq:number;callId?:string;status:string;checkpointed?:boolean;verificationStatus?:string}[]}>(TASK_BRIEF_KIND,root.id):undefined;
  const selected:{source:RequirementEvidenceSource;floor:number;cut?:string;entry?:unknown;last:number;coverage?:Coverage}[]=[];
  const items=[...(set?.items||[])],ids=new Map(items.map(i=>[i.id,i]));
  const aliases=new Map<string,string>(),anchors=new Map<string,{ref:string;anchor:CoverageAnchor;outcome?:CoverageLink["outcome"];claim?:string}[]>();
  const mainCoverage=brief?.coverage?.cycle===cycle?brief.coverage:undefined;
  const explicitScope=items.length>0||!!set?.expectedCount;
  function registration(id:string,value:string,namespace:string,span?:RequirementItemV1["span"]){
    if(explicitScope||items.length>=LIMIT||!safeClause(value))return;
    // Stable registered ID is local to its actual source, not a guessed
    // cross-expert merge. No model text creates a user-explicit contract.
    const derived=clauseItem(value,span||{start:0,end:value.length,digest:sha(value)},"model_registered");
    if(!derived)return;
    derived.id="registered-"+sha([namespace,id,value]).slice(0,20);
    if(!ids.has(derived.id)){ids.set(derived.id,derived);items.push(derived);}
    return derived.id;
  }
  function associate(id:string,lookup:string|undefined,namespace:string,quote?:string){
    if(ids.has(id))return id;
    const same=items.filter(i=>i.kind==="clause"&&(i.object.value.value===id||i.object.value.value===lookup||i.object.value.value===quote));
    if(same.length===1)return same[0].id;
    // Free-form final links can name a uniquely present original clause from
    // the current saved dispatch, but never invent an authoritative user item.
    if(quote&&!explicitScope){
      const normalized=task.text.replace(/\r\n?/g,"\n").trim(),at=normalized.indexOf(quote);
      if(at>=0&&normalized.lastIndexOf(quote)===at&&quote.length>=4)
        return registration(id,quote,"assignment",{start:at,end:at+quote.length,digest:sha(quote)});
    }
    return;
  }
  function addAnchor(id:string,ref:string,anchor:CoverageAnchor,outcome?:CoverageLink["outcome"],claim?:string,fromSubmission=false){
    if(!/^.+#[1-9]\d*$/.test(ref)||!Number.isSafeInteger(Number(ref.slice(ref.lastIndexOf("#")+1))))return;
    const group=anchors.get(id)||[];
    // Saved coverage and the bounded final submission have independent
    // budgets. A full saved inventory must not hide an explicit final pair.
    if(!fromSubmission&&group.length>=64)return;
    group.push({ref,anchor,outcome,claim});anchors.set(id,group);
  }
  function registerCoverage(c:Coverage,prefix:string){
    for(const i of c.items){
      const id=associate(i.id,i.lookup,prefix)||(!i.optional?registration(i.id,i.lookup||i.id,prefix):undefined);
      if(!id)continue;
      // Alias a main-local registration only; unrelated expert same-named
      // entries cannot silently merge into the coordinator's denominator.
      if(prefix==="main")aliases.set(i.id,id);
      if(i.status==="verified"||i.status==="unconfirmed")
        for(const a of coverageAnchors(i))addAnchor(id,a.ref||prefix+"#"+a.seq,a,i.status==="unconfirmed"?"unconfirmed":undefined);
    }
  }
  if(mainCoverage)registerCoverage(mainCoverage,"main");
  if(context)for(const source of sources){
    const s=source.session;
    if(s.id!==root.id&&!scopedFramePhase(root,s,true)||s.taskId!==task.id||s.phaseRole==="planner"||s.phaseRole==="verifier")continue;
    const entry=s.id!==root.id?brief?.phases?.find(p=>p.phaseSession===s.id):undefined;
    if(s.id!==root.id&&(s.turnInProgress||s.phaseSeq===undefined||s.phaseSeq<=boundary||entry?.seq!==s.phaseSeq||
        entry.callId!==s.phaseCallId||entry.status!=="completed"||entry.checkpointed||entry.verificationStatus==="unverified"))continue;
    const cut=await retiredContext(store,s.id);if(cut?.whole)continue;
    const first=s.phaseRuns?.find(run=>run.seq>boundary);
    if(s.id!==root.id&&s.phaseRuns?.length&&!first)continue;
    const floor=s.id===root.id?boundary:Math.max(s.checkpointSeq||0,(first?.startMsgSeq||1)-1);
    const saved=s.id===root.id?mainCoverage:(await store.object<{coverage?:Coverage}>(TASK_BRIEF_KIND,s.id))?.coverage;
    const coverage=saved?.cycle===cycle&&(!source.coverage||isDeepStrictEqual(source.coverage,saved))?saved:undefined;
    if(s.id!==root.id&&coverage)registerCoverage(coverage,s.id);
    selected.push({source,floor,cut:cut?.generation,entry,last:await store.lastSeq(s.id),coverage});
  }
  const pendingTopics:{id:string;ref:string;evidence:string;claim:string;outcome?:CoverageLink["outcome"]}[]=[];
  // Optional presentation only. A named requirement, including an obsolete
  // explicit ID or failed quote, never falls back to a report-only link.
  const finalRows=submission.slice(0,64),freeLinks:CoverageLink[]=[],supplementaryIds=new Set<string>(),supplementaryDeclared:CoverageLink[]=[];
  const reserved=new Set([mainCoverage,...selected.map(s=>s.coverage)].flatMap(c=>(c?.items||[]).flatMap(i=>[i.id,i.lookup])));
  for(const link of finalRows){
    if(!link||typeof link.id!=="string")continue;
    const paired=typeof link.ref==="string"&&typeof link.evidence==="string";
    if(!paired&&(link.ref!==undefined||link.evidence!==undefined))continue;
    const claim=typeof link.claim==="string"&&link.claim.trim()&&link.claim.length<=2048&&!containsSensitiveEnvelope(link.claim)?link.claim:undefined;
    if(!paired&&!claim)continue;
    // An explicit report-only namespace is never a registration, alias,
    // requirement quote, or coverage anchor. Reject conflicting declarations.
    if(/^report:/i.test(link.id)){
      if(/^report:[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(link.id)&&set&&!set.unavailable&&claim&&
        link.requirementQuote===undefined&&!ids.has(link.id)&&!aliases.has(link.id)&&!reserved.has(link.id)&&
        !items.some(i=>i.kind==="clause"&&i.object.value.value===link.id)){
        supplementaryDeclared.push(link);
        if(paired&&!link.basedOn?.length&&(!link.outcome||link.outcome==="observed")&&finalRows.filter(other=>other?.id===link.id).length===1){
          supplementaryIds.add(link.id);freeLinks.push(link);
        }
      }
      continue;
    }
    const id=ids.has(link.id)?link.id:aliases.get(link.id)||associate(link.id,undefined,"assignment",link.requirementQuote);
    if(!id){
      if(set?.scope==="unknown"&&!set.unavailable&&!explicitScope&&paired&&claim&&link.id.trim()&&
        link.requirementQuote===undefined&&!/^(?:R-|registered-)/i.test(link.id)&&!reserved.has(link.id)&&
        (!link.outcome||link.outcome==="observed"))freeLinks.push(link);
      if(mainCoverage&&paired&&claim&&!link.requirementQuote&&!link.id.startsWith("R-")&&items.some(i=>i.topicSourceUrl))
        pendingTopics.push({id:link.id,ref:link.ref!,evidence:link.evidence!,claim,outcome:link.outcome});
      continue;
    }
    if(claim){const group=claims.get(id)||new Set<string>();group.add(claim);claims.set(id,group);}
    if(claim&&paired){
      const key=pairKey(id,claim),prior=submittedPairs.get(key);
      if(!prior)submittedPairs.set(key,{ref:link.ref!,evidence:link.evidence!,ambiguous:false});
      else if(prior.ref!==link.ref||prior.evidence!==link.evidence)prior.ambiguous=true;
    }
    if(paired){
      const ref=link.ref!,seq=Number(ref.slice(ref.lastIndexOf("#")+1));
      addAnchor(id,ref,{ref,seq,evidence:link.evidence!},link.outcome,claim,true);
    }
  }
  const typedItems=items.filter(i=>i.kind!=="clause"),clauses=items.filter(i=>i.kind==="clause");
  // Presentation locators are bounded to exactly the displayed requirement facts.
  const excerptIds=new Set(items.slice(0,48).map(i=>i.id));
  const anchorRefs=new Set([...anchors.values()].flatMap(a=>a.map(x=>x.ref))),actualByRef=new Map<string,ActualReceipt>();
  const freePairs=freeLinks.filter(link=>(supplementaryIds.has(link.id)||!items.length)&&!link.basedOn?.length&&finalRows.filter(other=>other?.claim===link.claim).length===1);
  for(const link of freePairs)anchorRefs.add(link.ref!); // source lookup, never a coverage anchor
  const eligible:{source:RequirementEvidenceSource;rows:{row:Readonly<Message>;parsed:PreparedReceipt;origin:NonNullable<ReturnType<typeof callOrigin>>;replacementRead:boolean}[]}[]=[];
  for(const selection of selected){
    const {source:snapshotSource,floor,cut,entry,last,coverage}=selection,s=snapshotSource.session;
    const candidates=snapshotSource.rows.filter(r=>{
      if(!r.seq||r.seq<=floor||!coverageObservation(r,floor,true))return false;
      const ref=canonicalRef(root,s,r.seq);
      // A self-produced read is excluded by the existing isSource gate.
      // Retain it solely as a clause diagnosis/attempt (never typed proof).
      if(!snapshotSource.allowedRefs.has(ref))return !!clauses.length&&snapshotSource.selfProducedRefs?.has(ref)===true||
        anchorRefs.has(ref)&&snapshotSource.toolOutputRefs?.has(ref)===true;
      return typedItems.length&&["browser_view","browser_eval","read","mcp"].includes(r.name||"")||
        clauses.length&&(isNativeBrowser(r.name)||r.name==="read")||anchorRefs.has(ref);
    });
    const rows:Readonly<Message>[]=[];
    for(let i=0;i<candidates.length;i+=256){const group=candidates.slice(i,i+256),actual=new Map((await store.messagesBySeqs(s.id,group.map(r=>r.seq!))).map(r=>[r.seq,r]));
      rows.push(...group.filter(r=>isDeepStrictEqual(actual.get(r.seq),r)));}
    const prepared=rows.flatMap(row=>{
      const origin=callOrigin(row,snapshotSource.rows),attachment=attachmentReadAllowed(set,store,s,row,origin);
      if(!origin||origin.row.seq!<=floor||!attachment)return [];
      const ref=canonicalRef(root,s,row.seq!);
      return [{row,origin,source:snapshotSource,ref,replacementRead:attachment==="current",
        parsed:typedItems.length?sourceJSON(row):undefined,text:clauses.length||anchorRefs.has(ref)?observationText(row):undefined}];
    });
    const authors=new Map(prepared.map(r=>[r.origin.row.seq!,r.origin.row])),valid=new Set<number>();
    const authorSeqs=[...authors.keys()];
    for(let i=0;i<authorSeqs.length;i+=256){const batch=authorSeqs.slice(i,i+256),actual=await store.messagesBySeqs(s.id,batch);
      for(const a of actual)if(isDeepStrictEqual(a,authors.get(a.seq!)))valid.add(a.seq!);}
    if(last!==await store.lastSeq(s.id)){
      if(typedItems.some(isAuthoritativeRequirement))gaps.push("核查来源在读取期间变化，请刷新当前观察。");
      continue;
    }
    const validPrepared=prepared.filter(r=>valid.has(r.origin.row.seq!));
    for(const p of validPrepared)actualByRef.set(p.ref,p);
    const typedPrepared=validPrepared.filter(p=>snapshotSource.allowedRefs.has(p.ref)&&p.parsed&&["browser_view","browser_eval","read","mcp"].includes(p.row.name||""));
    if(typedPrepared.length)eligible.push({source:snapshotSource,rows:typedPrepared});
    if(typedPrepared.length)snapshots.push({session:s,cut,last,phaseEntry:entry,
      rows:[...new Map(typedPrepared.flatMap(x=>[[x.row.seq!,x.row] as const,[x.origin.row.seq!,x.origin.row] as const])).values()]});
  }
  // A coordinator may track an explicit URL question with a local checklist
  // ID. Resolve only a saved, authenticated observation of the same original
  // passage. Never guess from ID spelling, item order, title or page visit.
  const resolvedTopics=new Map<string,{link:typeof pendingTopics[number];saved:CoverageAnchor}|null>();
  for(const link of pendingTopics){
    const local=mainCoverage!.items.find(i=>i.id===link.id);
    if(!local||local.optional||local.status!=="verified")continue;
    const [saved,extra]=coverageAnchors(local),receipt=actualByRef.get(link.ref);
    if(!receipt?.text||!saved?.receiptDigest||!saved.evidence||extra||
        (saved.ref||"main#"+saved.seq)!==link.ref||saved.receiptDigest!==receiptDigest(receipt.row)||
        !receipt.source.allowedRefs.has(link.ref)||receipt.source.selfProducedRefs?.has(link.ref))continue;
    const url=nativeTopicUrl(receipt.row);
    if(!url)continue;
    const [item,other]=clauses.filter(i=>i.topicSourceUrl===url);
    if(!item||other||item.requirementSource!=="user_explicit"||claims.has(item.id))continue;
    const quote=actualPassage(receipt.text,link.evidence);
    if(!quote||quote!==actualPassage(receipt.text,saved.evidence))continue;
    resolvedTopics.set(item.id,resolvedTopics.has(item.id)?null:{link,saved});
  }
  for(const [id,match] of resolvedTopics){
    if(!match)continue;
    const {link,saved}=match;
    claims.set(id,new Set([link.claim]));
    addAnchor(id,link.ref,{...saved,evidence:link.evidence},link.outcome,link.claim,true);
  }
  const reportCitations:ReportCitationInput[]=[];
  const reportCitationGapCandidates=new Map<string,ReportCitationGapInput>();
  for(const link of supplementaryDeclared){
    const claim=link.claim!;
    // An explicit declaration, not a guessed requirement or a scan of prose.
    // Only safe reason categories survive; never retain a rejected source ID.
    const reason:HostReportCitationGapReason=finalRows.filter(other=>other?.id===link.id).length>1||
      finalRows.filter(other=>other?.claim===claim).length>1?"ambiguous":
      link.outcome==="unconfirmed"||link.outcome==="not_disclosed"?"not_confirmed":
      !link.ref||!link.evidence?"no_source":"unmatched";
    if(!reportCitationGapCandidates.has(claim))reportCitationGapCandidates.set(claim,{claim,reason});
  }
  const reportCitationGaps=[...reportCitationGapCandidates.values()];
  for(const link of freePairs){
    const receipt=actualByRef.get(link.ref!);
    if(!receipt||receipt.source.invalidatedRefs?.has(receipt.ref)||receipt.source.selfProducedRefs?.has(receipt.ref))continue;
    const linked=explicitSource(receipt,{seq:receipt.row.seq!,ref:receipt.ref,evidence:link.evidence!});
    const pointer=linked&&statementPointer(receipt,linked.quote,linked.raw,linked.valueRawStart);
    if(linked&&pointer)reportCitations.push({claim:link.claim!,kind:linked.kind,pointer,...(supplementaryIds.has(link.id)&&{supplementary:true as const})});
  }
  const used=new Set<string>();
  for(const item of typedItems){
    const results:{state:HostRequirementState;ref:string;authorRef:string;valid:boolean;excerpt?:RequirementExcerptPointer}[]=[];
    for(const {source,rows} of eligible){
      for(const {row,parsed,origin,replacementRead} of rows.slice().reverse()){
        const ref=canonicalRef(root,source.session,row.seq!),invalid=source.invalidatedRefs?.has(ref)===true;
        let excerpt:RequirementExcerptPointer|undefined;
        const state=observationFromParsed(item,row,source.rows,parsed,origin,node=>{
          if(parsed&&!invalid&&excerptIds.has(item.id))excerpt=excerptPointer(ref,row.name==="read"?"read":"raw",parsed.raw,node.offset,node.length);
        });
        if(!state)continue;
        results.push({ref,authorRef:canonicalRef(root,source.session,origin.row.seq!),state:(item.field||replacementRead)&&invalid?"unknown":state,valid:!invalid,excerpt});break;
      }
    }
    const state=!results.length?"pending":new Set(results.map(x=>x.state)).size!==1?"unknown":results[0].state;
    const refs=results.map(r=>r.ref),linked=results.some(r=>r.valid)&&(state==="observed"||state==="condition_met"||state==="failed");
    outcomes.set(item.id,{state,investigated:results.length>0,linked,refs});
    if(results.length){
      if(state==="observed"||state==="condition_met")requirementEvidence[item.id]=refs;
      if(state!=="pending")reportEvidence[item.id]=refs;
      if(linked){
        // Keep the usual display page and any exact record needed to check
        // the bounded final submission, even for a large typed inventory.
        const explicit=new Set((anchors.get(item.id)||[]).filter(a=>a.claim).map(a=>a.ref));
        const pointers:RequirementExcerptPointer[]=[];
        for(const r of results)if(r.valid&&r.state===state&&r.excerpt&&
            (pointers.length<REPORT_SOURCE_LIMIT||explicit.has(r.ref)))pointers.push(r.excerpt);
        reportExcerpts[item.id]=pointers;
      }
      for(const r of results){
        if(r.valid&&r.state===state&&["condition_met","failed","observed"].includes(state)){
          (reportEvidenceKinds[item.id]??={})[r.ref]=state==="condition_met"?"typed_condition":state==="failed"?"typed_mismatch":"native_observation";
        }
        used.add(r.ref);used.add(r.authorRef);
      }
    }
    // A real explicit command/JS return may explain an unresolved typed
    // item, but cannot discharge it or widen the mechanical source gate.
    for(const a of anchors.get(item.id)||[]){
      const receipt=actualByRef.get(a.ref),source=receipt&&explicitSource(receipt,a.anchor,item);
      if(!receipt||source?.kind!=="tool_output"||reportEvidenceKinds[item.id]?.[a.ref])continue;
      const refs=reportEvidence[item.id]||[];
      (reportEvidenceKinds[item.id]??={})[a.ref]="tool_output";
      if(!refs.includes(a.ref)&&refs.length>=REPORT_SOURCE_LIMIT)continue;
      reportEvidence[item.id]=[...new Set([...refs,a.ref])];
      const excerpt=excerptIds.has(item.id)&&statementPointer(receipt,source.quote,source.raw,source.valueRawStart);
      if(excerpt)reportExcerpts[item.id]=[...(reportExcerpts[item.id]||[]),excerpt];
    }
    if(isAuthoritativeRequirement(item)&&state!==(item.field?"condition_met":"observed"))
      gaps.push(item.id+" "+item.label+"："+(state==="pending"?"缺少同一对象的原始观察":state==="failed"?"原始字段与明确条件不一致":"证据不能确定该项或状态已变化"));
  }
  // Literal topic matching is ONLY a retrieval/diagnosis hint. Neither a
  // generic word, number, topical-looking heading nor an apparent predicate
  // can manufacture a requirement's source association or increase coverage.
  const vocabulary=new Map(clauses.map(i=>[i.id,terms(i.object.value.value)]));
  const automatic:ActualReceipt[]=[];
  let characters=0;
  for(const value of [...actualByRef.values()].reverse())if(value.text&&characters+value.text.length<=512*1024){
    automatic.push(value);characters+=value.text.length;
  }
  // One bounded, frame-local index only when URL-bound questions exist;
  // never reparse all receipts independently for every enumerated question.
  const automaticByUrl=new Map<string,ActualReceipt[]>();
  if(clauses.some(item=>item.topicSourceUrl))for(const receipt of automatic){
    const url=nativeTopicUrl(receipt.row);if(!url)continue;
    const group=automaticByUrl.get(url)||[];group.push(receipt);automaticByUrl.set(url,group);
  }
  for(const item of clauses){
    const words=vocabulary.get(item.id)||[];
    const results:{receipt:ActualReceipt;state:HostRequirementState;kind:RequirementEvidenceKind;excerpt?:RequirementExcerptPointer}[]=[];
    const assertionPointers=new Map<string,{pointer:RequirementExcerptPointer;kind:"native_observation"|"tool_output"}>();
    let selfProduced=false;
    for(const a of anchors.get(item.id)||[]){
      const receipt=actualByRef.get(a.ref);
      // An exact, genuinely seen local readback may diagnose why an
      // external topic is unresolved without granting access to its bytes.
      if(receipt?.source.selfProducedRefs?.has(receipt.ref)&&receipt.text&&a.anchor.evidence&&
          (!a.anchor.receiptDigest||a.anchor.receiptDigest===receiptDigest(receipt.row))&&
          actualPassage(receipt.text,a.anchor.evidence))selfProduced=true;
      const linked=receipt&&explicitSource(receipt,a.anchor,item);
      if(!receipt||!linked)continue;
      // A native receipt is a real point-in-time observation even after a
      // subsequent navigation/state mutation. Its current freshness remains
      // invalidated in the causal ledger and in the typed checks above.
      const state:HostRequirementState=linked.kind==="tool_output"||a.outcome==="unconfirmed"||unresolvedStatement(linked.quote)?"unknown":
        a.outcome==="not_disclosed"?(explicitUndisclosed(item,linked.quote)?"not_disclosed":"unknown"):"observed";
      const excerpt=excerptIds.has(item.id)?statementPointer(receipt,linked.quote,linked.raw,linked.valueRawStart):undefined;
      results.push({receipt,state,kind:linked.kind,excerpt});
      if(a.claim&&excerpt&&(linked.kind==="native_observation"||linked.kind==="tool_output"))
        assertionPointers.set(a.claim,{pointer:excerpt,kind:linked.kind});
    }
    // A generic keyword on another page is not even an investigation
    // of this explicitly source-bound question. Arbitrary tool output keeps
    // its weaker association and never supplies a native source identity.
    const topicAutomatic=item.topicSourceUrl?automaticByUrl.get(item.topicSourceUrl)||[]:automatic;
    const candidate=words.length>0&&clauses.length<=64&&topicAutomatic.some(receipt=>words.some(word=>hasTerm(receipt.text!,word)));
    // Do not discard contrary sources or suggest a claim was checked simply
    // because a model produced one. Candidate sources have no proof grant.
    const effective=results.filter(r=>r.state==="observed"||r.state==="not_disclosed"),states=new Set(effective.map(r=>r.state));
    const state:HostRequirementState=states.size===1?effective[0]!.state:
      results.length||candidate||selfProduced||claims.has(item.id)||topicAutomatic.length?"unknown":"pending";
    const linked=state==="observed"||state==="not_disclosed";
    // The default displayed source should support the recorded state even
    // when earlier tool outputs were only inconclusive attempts.
    const orderedResults=linked?[...effective,...results.filter(r=>r.state!==state)]:results;
    const refs=[...new Set(orderedResults.map(r=>r.receipt.ref))].slice(0,REPORT_SOURCE_LIMIT);
    // An explicit real tool output is an attempt, never an observation of
    // the declared URL or proof of the question. Keep the existing attempt
    // count and weaker tool_output label.
    outcomes.set(item.id,{state,investigated:results.length>0||candidate||selfProduced,linked,refs});
    if(selfProduced&&!results.some(r=>r.kind==="native_observation"))reportIssueReasons[item.id]="self_produced";
    if(refs.length){
      reportEvidence[item.id]=refs;
      const kinds=reportEvidenceKinds[item.id]??={};
      // Count and disambiguate all validated associations before limiting
      // presentation. This set is bounded by saved and final anchor budgets.
      for(const result of results)if(kinds[result.receipt.ref]!=="native_observation")kinds[result.receipt.ref]=result.kind;
      reportExcerpts[item.id]=orderedResults.flatMap(r=>kinds[r.receipt.ref]===r.kind&&r.excerpt?[r.excerpt]:[]);
      if(state==="not_disclosed"){
        // A fact-wide state cannot qualify a different source, or another
        // statement from the same receipt. Ambiguous refs stay unattributed.
        const negatives=new Set(effective.map(r=>r.receipt.ref));
        for(const r of results)if(r.state!=="not_disclosed")negatives.delete(r.receipt.ref);
        if(negatives.size)reportNotDisclosedRefs[item.id]=[...negatives];
      }
    }
    const group=claims.get(item.id);
    if(group&&group.size>1)for(const claim of group){
      const binding=assertionPointers.get(claim),pairs=submittedPairs.get(pairKey(item.id,claim));
      reportAssertions.push({id:item.id,claim,...(binding&&pairs&&!pairs.ambiguous&&
        reportEvidenceKinds[item.id]?.[binding.pointer.ref]===binding.kind&&binding)});
    }
  }
  // Same exact claim and valid paired source only. A conflicting second
  // authored claim is not arbitrarily selected; a claim without a validated
  // paired ref is preserved as the author's claim, not cited evidence.
  for(const [id,group] of claims)if(group.size===1){
    const claim=[...group][0];reportClaims[id]=claim;
    const item=ids.get(id),preferred=new Map<string,RequirementExcerptPointer|undefined>();
    for(const a of anchors.get(id)||[]){
      const kind=reportEvidenceKinds[id]?.[a.ref],receipt=actualByRef.get(a.ref);
      if(a.claim!==claim||!kind||!receipt||!a.anchor.evidence||preferred.has(a.ref))continue;
      if(item?.kind!=="clause"&&kind!=="tool_output"){
        // A mechanical condition can be associated with the same exact
        // selected result record, not an unrelated field from the row.
        const ptr=reportExcerpts[id]?.find(p=>p.ref===a.ref&&
          !!actualPassage(exactRequirementExcerpt(requirementExcerptSource(receipt.row,p.format),p)||"",a.anchor.evidence!));
        if(ptr)preferred.set(a.ref,ptr);
        continue;
      }
      const linked=explicitSource(receipt,a.anchor,item);
      if(!linked||linked.kind!==kind)continue;
      preferred.set(a.ref,excerptIds.has(id)?statementPointer(receipt,linked.quote,linked.raw,linked.valueRawStart):undefined);
    }
    if(preferred.size){
      const pairedRefs=[...preferred.keys()];
      reportClaimRefs[id]=pairedRefs.slice(0,REPORT_SOURCE_LIMIT);
      // Only an unambiguous final pair can select a different displayed
      // receipt. Keep all original mandatory typed sources independently.
      if(pairedRefs.length===1&&!reportEvidence[id]?.includes(pairedRefs[0])){
        const prior=reportEvidence[id]||[];
        const typedCount=item?.kind==="clause"?0:(outcomes.get(id)?.refs.length||0);
        const keep=Math.max(REPORT_SOURCE_LIMIT-1,typedCount);
        reportEvidence[id]=[...prior.slice(0,keep),pairedRefs[0]];
      }
      // When several real statements share a receipt, show the exact
      // paired claim's statement, never an unrelated earlier quotation.
      reportExcerpts[id]=[...[...preferred.values()].filter((p):p is RequirementExcerptPointer=>!!p),
        ...(reportExcerpts[id]||[]).filter(p=>!preferred.has(p.ref))];
    }
  }
  // Store at most one locator per retained receipt. The first locator for
  // each ref is the final-paired statement, or its default supporting quote.
  for(const [id,pointers] of Object.entries(reportExcerpts)){
    const retained=new Set(reportEvidence[id]),seen=new Set<string>();
    reportExcerpts[id]=pointers.filter(p=>{
      if(!retained.has(p.ref)||seen.has(p.ref))return false;
      seen.add(p.ref);return true;
    }).slice(0,REPORT_SOURCE_LIMIT);
  }
  if(set?.unavailable)gaps.push("本轮已固定需求来源已不可核实，不能宣称完整交付。");
  if(set&&typedItems.some(isAuthoritativeRequirement)&&(set.expectedCount||0)>set.items.length)
    gaps.push("用户明确要求 "+set.expectedCount+" 项，但目前只确定 "+set.items.length+" 个对象，需补齐实际范围。");
  const scope=set?.scope==="closed"?"closed":items.length||set?.expectedCount?"registered":"unknown";
  const summary=summarize(scope,revisionOf(task),set,task,items,outcomes,reportEvidenceKinds),expectedSet=sha(set),
    registeredDigest=mainCoverage?.items.length&&!typedItems.some(isAuthoritativeRequirement)?sha(mainCoverage):undefined;
  return {requirements:set,summary,gaps,requirementEvidence,reportEvidence,reportExcerpts,reportEvidenceKinds,reportClaims,reportClaimRefs,reportAssertions,...(reportCitations.length&&{reportCitations}),...(reportCitationGaps.length&&{reportCitationGaps}),reportIssueReasons,reportNotDisclosedRefs,current:async()=>{
    const freshContext=await frameIdentity(store,root,task);
    if(!context||!freshContext||freshContext.evidenceFrame!==context.evidenceFrame||sha(await ensureTaskRequirementSet(store,root,task))!==expectedSet){
      const liveTask=(await store.employeeTask(task.id))?.task;
      return !set&&!context&&!freshContext&&(!liveTask||attachmentDigest(liveTask)===attachmentDigest(task));
    }
    const liveBrief=await store.object<{coverage?:Coverage;phases?:{phaseSession:string}[]}>(TASK_BRIEF_KIND,root.id);
    if(registeredDigest&&sha(liveBrief?.coverage?.cycle===cycle?liveBrief.coverage:undefined)!==registeredDigest)return false;
    const guardInputs=snapshots.map(snapshot=>({snapshot,rows:snapshot.rows.filter(r=>used.has(canonicalRef(root,snapshot.session,r.seq!)))}));
    // The writer's existing frame view already serves metadata. For the
    // common single empty source its only original query is MAX(seq); do
    // not transfer a full frame again merely to use the batch path.
    const trivialWriter=store.db.inTransaction&&guardInputs.length===1&&!guardInputs[0]!.rows.length;
    const plan=trivialWriter?undefined:planDeliveryGuardRows(guardInputs.map(({snapshot,rows})=>({session:snapshot.session.id,seqs:rows.map(r=>r.seq!)})));
    const batch=plan?await readDeliveryGuardRows(store,plan):undefined;
    for(const {snapshot,rows} of guardInputs){
      const s=snapshot.session,frame=batch?.get(s.id),
        live=batch?frame?.source:await store.session(s.id).catch(()=>undefined),
        cut=batch?frame?.cut:await retiredContext(store,s.id);
      if(!live||live.ownerId!==s.ownerId||live.employeeId!==s.employeeId||live.taskId!==s.taskId||
        live.groupId!==s.groupId||live.taskGroupId!==s.taskGroupId||live.botUserId!==s.botUserId||
        live.phaseSeq!==s.phaseSeq||live.phaseCallId!==s.phaseCallId||live.checkpointSeq!==s.checkpointSeq||
        !isDeepStrictEqual(live.phaseRuns,s.phaseRuns)||s.id!==root.id&&(!scopedFramePhase(root,live,true)||live.turnInProgress)||
        cut?.whole||cut?.generation!==snapshot.cut||(batch?frame?.last:await store.lastSeq(s.id))!==snapshot.last||
        s.id!==root.id&&!isDeepStrictEqual(liveBrief?.phases?.find(p=>p.phaseSession===s.id),snapshot.phaseEntry))return false;
      if(batch){
        if(rows.some(r=>!isDeepStrictEqual(frame?.rows.get(r.seq!),r)))return false;
      }else for(let i=0;i<rows.length;i+=256){const part=rows.slice(i,i+256),actual=new Map((await store.messagesBySeqs(s.id,part.map(r=>r.seq!))).map(r=>[r.seq,r]));
        if(part.some(r=>!isDeepStrictEqual(actual.get(r.seq),r)))return false;}
    }
    return true;
  }};
}
