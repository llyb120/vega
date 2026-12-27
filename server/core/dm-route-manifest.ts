// Durable, host-owned plan for one narrow capability: ordinary local task
// creation from one plain, owner-authored DM. Never an external-tool journal.
import {createHash,randomBytes} from "node:crypto";
import {currentMatterReply} from "./matters";
import {dmDestination,requestText,separateDmTasks,discussionOnly,declinesNewTask} from "./dm-request-intent";
import {retiredContext} from "./retired-task-history";
import {dmActorId,dmDispatchReceipt} from "./task-routing";
import type {Call,Message,Session,Store} from "./store";
import {quoteSource,resolveQuoteDecision,sameQuoteBinding,type QuoteBinding,type QuoteDecision} from "./dm-quote-route";
import {mixedClauses,mixedInstructions,mixedNewClause,mixedNewScopeAllowed,resolveNamedBinding,sameNamedBinding,type NamedBinding} from "./dm-mixed-route";

const kind=(sid:string)=>"dm-route-manifest-v1:"+sid;
export const OPEN="dm-route-open-v1";
export const INTAKE="dm-route-intake-v1";
export class InvalidDmRouteGroup extends Error { constructor(message="未派出本组任务：每项需要在同一条消息中唯一、不重叠的原文和有效的独立派工参数。"){super(message);} }
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");

export type RouteBinding={sid:string; batch:number; call:string; item:string;mixed?:true};
type Item={intent:"create-new-matter"|"create-quoted-follow-up"|"create-named-follow-up"|"create-mixed-new";quote?:QuoteBinding;named?:NamedBinding;id:string;call:string;args:string;start:number;end:number;entered?:true;disposition?:"unverified"|"not-run";result?:{task:string;matter?:string}};
type Manifest={scope:"owner-dm/local-create";sid:string;batch:number;employee:string;owner:string;actor:string;source:number;digest:string;generation:string;items:Item[]};
type Profile={id:string;ownerId:string;chatSession?:string;rsiEnabled?:boolean;sleeping?:boolean};
const sourceFields=new Set(["role","text","seq","at","actorId","clientMessageId","clientMessageHash","newTask","webControl","taskTag","images","files"]);
function plain(s:Session,m:Message|undefined):m is Message&{seq:number;text:string;actorId:string} {
  return !!(m?.seq && m.role==="user" && m.text?.trim() && s.employeeId && !s.botUserId && dmActorId(s)===s.ownerId &&
    !m.images?.length && !m.files?.length && m.actorId && m.actorId===s.ownerId && Object.keys(m).every(k=>sourceFields.has(k)) &&
    !s.localAgent && !s.clientId && !s.localBrowser && !s.phaseRole && !s.novaChecks);
}
async function allowed(store:Store,s:Session){
  const p=await store.object<Profile>("employee",s.employeeId!);
  return !!(p&&p.id===s.employeeId&&p.ownerId===s.ownerId&&p.chatSession===s.id&&!p.sleeping&&!p.rsiEnabled &&
    await store.one("SELECT 1 AS ok FROM web_users WHERE id=? AND disabled=0 AND role IN ('operator','admin')",s.ownerId));
}
// Human requests accepted while the original dispatch is still open cannot
// live only in the in-memory steering queue. A narrow durable inbox preserves
// the normal message/receipt ordering and is never itself a tool receipt.
export type RouteIntake={id:string;batch:number;generation:string;sourceDigest:string;message:Message;seal:string};
export type RouteIntakeQueue={sid:string;employee:string;owner:string;actor:string;items:RouteIntake[];stopped?:true};
const intakeSeal=(q:Pick<RouteIntakeQueue,"sid"|"employee"|"owner"|"actor">,i:Omit<RouteIntake,"seal">)=>
  hash([q.sid,q.employee,q.owner,q.actor,i.id,i.batch,i.generation,i.sourceDigest,i.message]);
function validIntake(q:RouteIntakeQueue,i:RouteIntake){
  return !!i&&i.message?.role==="user"&&i.message.actorId===q.actor&&intakeSeal(q,i)===i.seal;
}
function sameIntakeScope(q:RouteIntakeQueue,s:Session){
  return q.sid===s.id&&q.employee===s.employeeId&&q.owner===s.ownerId&&q.actor===s.ownerId&&
    !s.botUserId&&!s.taskId&&!s.groupId&&!s.phaseRole;
}
export async function pendingRouteClientInput(store:Store,sid:string,actor:string,client:string){
  const q=await store.object<RouteIntakeQueue>(INTAKE,sid);
  return q?.actor===actor&&q.items.find(i=>validIntake(q,i)&&i.message.clientMessageId===client)?.message||undefined;
}
export async function acceptRouteIntake(store:Store,sid:string,message:Message){
  return await store.transaction(async()=>{
    const open=await store.object<{sid:string;batch:number}>(OPEN,sid);
    if(!open)return;
    const m=await store.object<Manifest>(kind(sid),String(open.batch)),s=await store.session(sid);
    if(!m||m.sid!==sid||m.scope!=="owner-dm/local-create"||m.employee!==s.employeeId||m.owner!==s.ownerId||
      m.actor!==message.actorId||s.botUserId||s.taskId||s.groupId||s.phaseRole||message.role!=="user"||message.group||message.taskInput)return;
    // Never turn a stale/unauthenticated sender into an intake grant.
    const live=await store.object<Profile>("employee",m.employee);
    if(!live||live.ownerId!==m.owner||live.chatSession!==sid||!await store.one("SELECT 1 AS ok FROM web_users WHERE id=? AND disabled=0 AND role IN ('operator','admin')",m.actor))
      throw Error("当前消息授权已变化，未接收。");
    const q=await store.object<RouteIntakeQueue>(INTAKE,sid)||{sid,employee:m.employee,owner:m.owner,actor:m.actor,items:[]};
    if(!sameIntakeScope(q,s)||q.stopped)throw Error("当前对话的待处理消息已变化，请刷新后再发送。");
    if(message.clientMessageId){
      const existing=await store.clientMessage(sid,m.actor,message.clientMessageId)||
        q.items.find(i=>validIntake(q,i)&&i.message.clientMessageId===message.clientMessageId)?.message;
      if(existing){
        if(existing.clientMessageHash!==message.clientMessageHash)throw Error("Message ID already used for different content");
        return {duplicate:true as const};
      }
    }
    if(q.items.length>=16)throw Error("待处理消息已满，请稍后发送。");
    const base={id:randomBytes(16).toString("hex"),batch:m.batch,generation:(await retiredContext(store,sid))?.generation||"",
      sourceDigest:m.digest,message};
    const item={...base,seal:intakeSeal(q,base)};
    q.items.push(item);await store.save(INTAKE,sid,q);
    return {duplicate:false as const,item};
  });
}
async function intakeCurrent(store:Store,s:Session,q:RouteIntakeQueue,i:RouteIntake){
  if(!sameIntakeScope(q,s)||!validIntake(q,i)||q.stopped||
    (await retiredContext(store,s.id))?.generation!==(i.generation||undefined)||!await allowed(store,s))return false;
  const m=i.message;
  return !m.matterReply||await currentMatterReply(store,q.employee,q.owner,q.actor,q.sid,m.matterReply);
}
async function removeIntake(store:Store,q:RouteIntakeQueue,id:string){
  q.items=q.items.filter(i=>i.id!==id);
  if(q.items.length)await store.save(INTAKE,q.sid,q);
  else await store.remove(INTAKE,q.sid);
}
// Consumption and the normal chat append share one writer transaction.
// If a current grant is gone, retain the accepted text in the same private
// dialog with an honest notice, but do not turn it into another model request.
export async function consumeRouteIntake(store:Store,sid:string,entry:RouteIntake,append:()=>Promise<Message>,historyOnly=false){
  return await store.transaction(async()=>{
    const q=await store.object<RouteIntakeQueue>(INTAKE,sid),actual=q?.items.find(i=>i.id===entry.id&&i.seal===entry.seal);
    if(!q||!actual||!validIntake(q,actual))return;
    const s=await store.session(sid).catch(()=>undefined),profile=await store.object<Profile>("employee",q.employee);
    if(!s||!sameIntakeScope(q,s)||profile?.ownerId!==q.owner||profile.chatSession!==sid){
      await removeIntake(store,q,actual.id);return;
    }
    const input=actual.message,prior=input.clientMessageId&&await store.clientMessage(sid,q.actor,input.clientMessageId);
    if(prior){await removeIntake(store,q,actual.id);return;}
    if(historyOnly||!await intakeCurrent(store,s,q,actual)){
      const row=await store.append(sid,{...input,runtime:"steer"});
      await store.append(sid,{role:"assistant",text:"已保留您之前发送的消息；原对话范围或执行条件已变化，本次未自动执行。",replyToSeq:row.seq});
      await removeIntake(store,q,actual.id);return;
    }
    const row=await append();await removeIntake(store,q,actual.id);return row;
  });
}
export async function canResumeRouteIntake(store:Store,q:RouteIntakeQueue,i:RouteIntake){
  const s=await store.session(q.sid).catch(()=>undefined),m=i.message;
  // On restart only replay an intact, ordinary cloud-text input. Keep local
  // device, attachment and old quote requests in history, not new execution.
  return !!s&&await intakeCurrent(store,s,q,i)&&!!m.text?.trim()&&!m.chatClientId&&!m.senderClientId&&
    !m.images?.length&&!m.files?.length&&!m.quote&&!m.newTask&&!m.topicTaskId&&!m.taskRefUnavailable&&
    (!m.taskRefs?.length||!!m.matterReply&&m.taskRefs.length===1&&m.taskRefs[0]?.id===m.matterReply.anchorTaskId);
}
// Disjoint recovery is an optimization, not a natural-language authorization
// classifier. A different selection alone is insufficient. Prove only a
// small affirmative, single-object continuation shape against its actual
// current title and, if a field is stated, the original same-dialog request.
const oneInquiry=(raw:string)=>{
  const normalized=raw.normalize("NFKC").trim(),clean=requestText(raw,true);
  if(!clean||clean!==normalized||mixedClauses(normalized).length!==1||/[?？]/.test(normalized))return;
  const body=normalized.replace(/[。.!！]+$/u,"").trim();
  if(!body||/[。.!！?？；;，,\n\r]/.test(body))return;
  const prefix=/^(?:(?:请|麻烦|帮我)\s*)?(?:(?:继续|接着)(?:\s*(?:核对|查询|调查|查|跟进|更新))?|核对|查询|调查|查|跟进|更新)\s*/u.exec(body);
  return prefix&&body.slice(prefix[0].length).trim();
};
const inquiryField=(raw:string)=>{
  // These prefixes are grammatical/temporal decoration, not a catalogue of
  // subject fields. The remaining literal must be the same short field in
  // the actual old request; no free text, join or other task ordinal.
  const v=raw.normalize("NFKC").trim().replace(/^的\s*/u,"").replace(/^官网\s*/u,"")
    .replace(/^(?:最新|当前|本次|现有|实时)\s*/u,"").trim().toLowerCase();
  return v&&Array.from(v).length<=16&&/^\p{L}+(?: \p{L}+)*$/u.test(v)&&!/[第并与和及另]/u.test(v)?v:undefined;
};
function afterTitle(rest:string,title:string){
  if(!rest.toLowerCase().startsWith(title.toLowerCase()))return;
  const tail=rest.slice(title.length);
  // No abbreviation that borrows the start of a different identifier.
  if(/[A-Za-z0-9_]$/.test(title)&&/^[A-Za-z0-9_]/.test(tail))return;
  return tail;
}
async function singleScopedIntake(store:Store,q:RouteIntakeQueue,a:Message){
  const ref=a.matterReply,rest=a.text&&oneInquiry(a.text);
  if(!ref||!rest)return false;
  const found=await store.employeeTask(ref.anchorTaskId),task=found?.task;
  if(!task||found?.employee!==q.employee||task.matterId!==ref.matterId||typeof task.title!=="string")return false;
  const title=task.title.normalize("NFKC").trim();
  if(!title||title.length>96)return false;
  const tail=afterTitle(rest,title);
  if(tail===undefined)return false;
  if(!tail.trim())return true; // explicit single current object
  if(!/^(?:\s|的)/u.test(tail))return false;
  const field=inquiryField(tail);
  const source=task.chatSource;
  if(!field||source?.session!==q.sid||!source.seq)return false;
  const original=await store.message(q.sid,source.seq);
  if(!original||original.role!=="user"||original.actorId!==q.actor||!original.text||original.quote||original.taskRefs?.length||
    original.files?.length||original.images?.length||original.text.length>512)return false;
  const old=oneInquiry(original.text),oldTail=old&&afterTitle(old,title);
  return !!oldTail&&inquiryField(oldTail)===field;
}
async function intakePermitsRoute(store:Store,s:Session,m:Manifest,i:Item){
  const q=await store.object<RouteIntakeQueue>(INTAKE,s.id);
  if(!q)return true;
  if(!sameIntakeScope(q,s)||q.stopped)return false;
  const related=q.items.filter(e=>e.batch===m.batch);
  if(related.length!==q.items.length)return false;
  if(!related.length)return true;
  const target=i.named||i.quote;
  if(!target)return false; // An as-yet unbound new matter cannot prove disjointness.
  for(const e of related){
    const a=e.message,r=a.matterReply,route=dmDestination(a),text=requestText(a.text||"",true);
    if(!validIntake(q,e)||e.sourceDigest!==m.digest||e.generation!==m.generation||
      !route.explicit||route.id!==r?.anchorTaskId||route.conflict||
      !r||r.matterId===target.matter||!await currentMatterReply(store,q.employee,q.owner,q.actor,q.sid,r)||
      a.taskRefs?.length!==1||a.taskRefs[0]?.id!==r.anchorTaskId||a.quote||a.topicTaskId||a.taskRefUnavailable||
      a.newTask||a.chatClientId||a.senderClientId||a.images?.length||a.files?.length||
      // An explicit correction/stop cannot bypass a pending item merely by
      // attaching a different visible selection. Unknown scope stays blocked.
      !text||text!==a.text?.normalize("NFKC").trim()||discussionOnly(text)||declinesNewTask(text)||
      text.toLowerCase().includes(target.title.normalize("NFKC").toLowerCase())||
      !await singleScopedIntake(store,q,a))
      return false;
  }
  return true;
}
const digest=(s:Session,m:Message)=>hash([s.employeeId,s.ownerId,m.actorId,s.id,m.seq,m.at,m.text,m.taskTag,m.newTask,m.clientMessageId,m.clientMessageHash,...(m.quote?[m.quote.seq,m.quote.routeDigest]:[])]);
const argsHash=(c:Call)=>hash([c.name,c.id,Object.keys(c.arguments).sort().map(k=>[k,c.arguments[k]])]);
// Identify the proposed ensemble before any validation or legacy-mode choice.
// Only a genuine mixed/non-create or entirely unreferenced batch bypasses it.
const argsObject=(a:unknown):a is Call["arguments"]=>!!a&&typeof a==="object"&&!Array.isArray(a);
export function candidateBatch(calls:Call[]|undefined) {
  return !!(calls && calls.length>1 && calls.every(c=>c.name==="employee_task_create") &&
    calls.some(c=>argsObject(c.arguments)&&Object.hasOwn(c.arguments,"requestItem")));
}
export async function captureRoute(store:Store,s:Session,userSeq:number,author:Message,live:Call[],
  validate:(call:Call,index:number)=>Call["arguments"],generation?:string,quotation?:QuoteDecision) {
  if((!quotation&&!candidateBatch(live))||!userSeq)return;
  if(quotation?.kind==="unresolved")throw new InvalidDmRouteGroup(quotation.reason);
  const src=await store.lastMessage(s.id,"user");
  if(quotation?.kind==="selected"){
    if(!quoteSource(s,src)||src.seq!==userSeq||!await allowed(store,s))throw new InvalidDmRouteGroup("原引用的当前请求或授权已变化，未派出任务。");
  }else if(!plain(s,src)||src.seq!==userSeq||!await allowed(store,s))return;
  if(!src||!src.seq||!src.text||!src.actorId)throw new InvalidDmRouteGroup();
  const validIdentity=(c:Call)=>typeof c.id==="string"&&!!c.id&&argsObject(c.arguments);
  if(!author.seq||author.replyToSeq!==userSeq||!author.calls||live.length!==author.calls.length||
    new Set(live.map(c=>c.id)).size!==live.length||!live.every(validIdentity)||!author.calls.every(validIdentity)||
    !live.every((c,i)=>argsHash(c)===argsHash(author.calls![i])))throw new InvalidDmRouteGroup();
  // Check the exact offered public schema and its existing argument mapping for
  // EVERY sibling, including optional fields and mutually exclusive options.
  // Only successfully normalized fields can select the older extended mode.
  const validated=live.map((call,index)=>{
    try{return validate(call,index);}catch(error){
      throw new InvalidDmRouteGroup("未派出本组任务：第 "+(index+1)+" 项参数无效。"+(error instanceof Error?error.message:"请核对当前工具定义。"));
    }
  });
  const items:Item[]=[];
  if(quotation?.kind==="selected"){
    const b=quotation.binding,current=await resolveQuoteDecision(store,s,src),a=validated[0],c=author.calls[0];
    if(current?.kind!=="selected"||!sameQuoteBinding(b,current.binding)||live.length!==1||c?.name!=="employee_task_create"||
      !a||a.parentTaskId!==b.target||(a.relation!==undefined&&a.relation!=="follow_up")||
      (a.requestItem!==undefined&&a.requestItem!==src.text.slice(b.start,b.end))||
      Object.keys(a).some(k=>!["instructions","parentTaskId","relation","requestItem","title","profile","workKind"].includes(k)))
      throw new InvalidDmRouteGroup("本轮仅能按原引用的唯一指定项目发起一次续办；依据已变化或派工目标/参数不符，未派出任务。");
    items.push({intent:"create-quoted-follow-up",quote:b,id:hash([s.id,userSeq,digest(s,src),b.start,b.end,b.target,b.matter,"create-quoted-follow-up"]),call:c.id,args:argsHash(c),start:b.start,end:b.end});
  }else if(validated.some(a=>a.parentTaskId)&&validated.every(a=>(!a.relation||a.relation==="follow_up")&&
    Object.keys(a).every(k=>["instructions","requestItem","parentTaskId","relation","title","profile","workKind"].includes(k)))){
    // Pure immediate, referenced create ensemble. Legal schedule/fork/retry,
    // mixed management calls and unreferenced legacy calls keep their paths.
    const spans=mixedClauses(src.text),used=new Set<number>();
    if(src.newTask||spans.length!==live.length)throw new InvalidDmRouteGroup("本轮多个事项尚无法唯一对应到各项独立原文，未派出任务。");
    for(const [index,c] of author.calls.entries()){
      const a=validated[index],item=a.requestItem;
      const span=typeof item==="string"?spans.find(p=>src.text!.slice(p.start,p.end)===item):undefined;
      if(!span||used.has(span.start)||src.text.indexOf(String(item))!==span.start||src.text.indexOf(String(item),span.start+1)>=0||
        typeof a.instructions!=="string"||!a.instructions.includes(String(item)))throw new InvalidDmRouteGroup("本轮每项都须对应当前完整、唯一的原文分句，未派出任务。");
      const named=a.parentTaskId?await resolveNamedBinding(store,s,src as Message&{seq:number;text:string;actorId:string},span,String(a.parentTaskId)):undefined;
      if(a.parentTaskId&&!named||named&&items.some(i=>i.named?.matter===named.matter)||
        !a.parentTaskId&&a.relation)throw new InvalidDmRouteGroup("本轮续办对象、事项范围或当前交付版本未能唯一确认，未派出任务。");
      used.add(span.start);
      items.push({intent:named?"create-named-follow-up":"create-mixed-new",...(named&&{named}),id:hash([s.id,userSeq,digest(s,src),span.start,span.end,named?.target,named?.matter,named?"named-follow-up":"mixed-new"]),
        call:c.id,args:argsHash(c),...span});
    }
    const titles=items.flatMap(i=>i.named?[i.named.title]:[]),keys=new Set<string>(),bodies=new Set<string>();
    for(const i of items){
      if(i.intent==="create-mixed-new"&&!await mixedNewScopeAllowed(store,s,src as Message&{seq:number;text:string;actorId:string},i,titles))throw new InvalidDmRouteGroup("本轮新事项与旧事项的界限尚不能确认，未派出任务。");
      const receipt=dmDispatchReceipt(mixedInstructions(i,src.text,i.named),true,src.text.slice(i.start,i.end));
      if(!receipt.itemKey||keys.has(receipt.itemKey)||bodies.has(receipt.body))throw new InvalidDmRouteGroup();
      keys.add(receipt.itemKey);bodies.add(receipt.body);
    }
  }else{
    if(validated.some(a=>Object.keys(a).some(k=>k!=="instructions"&&k!=="requestItem")) ||
      !validated.some(a=>a.requestItem!==undefined))return;
    const instructions=new Set<string>(), itemKeys=new Set<string>();
    for(const [index,c] of author.calls.entries()){
    const a=validated[index], quote=a.requestItem;
    if(typeof quote!=="string"||typeof a.instructions!=="string")throw new InvalidDmRouteGroup();
    const at=src.text.indexOf(quote);
    if(!quote.trim()||quote!==quote.trim()||at<0||src.text.indexOf(quote,at+1)>=0||!a.instructions.includes(quote)||
      items.some(i=>i.call===c.id||i.start<at+quote.length&&at<i.end))throw new InvalidDmRouteGroup();
    try{if(!separateDmTasks(src.text,a.instructions,quote))throw new InvalidDmRouteGroup();}catch{throw new InvalidDmRouteGroup();}
    const receipt=dmDispatchReceipt(a.instructions,true,quote);
    if(instructions.has(receipt.body)||!receipt.itemKey||itemKeys.has(receipt.itemKey))
      throw new InvalidDmRouteGroup("未派出本组任务：现有派工去重规则无法区分这些引用或指令，请使用不同的完整原文短语与对应指令。");
    instructions.add(receipt.body);itemKeys.add(receipt.itemKey);
      items.push({intent:"create-new-matter",id:hash([s.id,userSeq,digest(s,src),at,at+quote.length,"create-independent"]),call:c.id,args:argsHash(c),start:at,end:at+quote.length});
    }
  }
  if(await store.object(OPEN,s.id))throw new InvalidDmRouteGroup("该对话有一批尚未结清的派工，未开始新的重复派工。");
  const m:Manifest={scope:"owner-dm/local-create",sid:s.id,batch:author.seq,employee:s.employeeId!,owner:s.ownerId!,actor:src.actorId,source:userSeq,
    digest:digest(s,src),generation:generation||"",items};
  await store.save(kind(s.id),String(m.batch),m);
  await store.save(OPEN,s.id,{sid:s.id,batch:m.batch});
  return new Map(m.items.map(i=>[i.call,{sid:s.id,batch:m.batch,call:i.call,item:i.id,...(i.intent==="create-named-follow-up"||i.intent==="create-mixed-new"?{mixed:true as const}:{})}]));
}
export async function checkRoute(store:Store,b:RouteBinding,c?:Call) {
  const m=await store.object<Manifest>(kind(b.sid),String(b.batch)), open=await store.object<{sid:string;batch:number}>(OPEN,b.sid);
  const i=m?.items.find(i=>i.id===b.item&&i.call===b.call);
  if(!m||!i||m.scope!=="owner-dm/local-create"||!(["create-new-matter","create-quoted-follow-up","create-named-follow-up","create-mixed-new"].includes(i.intent))||m.sid!==b.sid||open?.sid!==b.sid||open.batch!==b.batch||c&&argsHash(c)!==i.args)throw Error("原消息派工依据已变化，未重派。");
  const s=await store.session(b.sid), src=await store.lastMessage(b.sid,"user");
  const author=await store.message(b.sid,b.batch);
  if(author?.role!=="assistant"||author.replyToSeq!==m.source||author.calls?.length!==m.items.length||
    !author.calls?.every((c,j)=>c.id===m.items[j].call&&argsHash(c)===m.items[j].args))throw Error("整组派工提议已经变化，未重派。");
  const sourceOk=i.intent==="create-quoted-follow-up"?quoteSource(s,src):plain(s,src);
  if(!sourceOk||!src||!src.text||s.employeeId!==m.employee||s.ownerId!==m.owner||src.actorId!==m.actor||src.seq!==m.source||
    digest(s,src)!==m.digest||!await allowed(store,s)||(await retiredContext(store,b.sid))?.generation!== (m.generation||undefined)||
    await store.invalidDmRouteSuffix(b.sid,m.source,m.batch))throw Error("原消息、授权或历史版本已变化，未重派。");
  // Already-committed enqueue receipts are not replayed. The new intake
  // fences only a pending effect, while the original current authorization
  // checks above still protect every read and every receipt.
  if(!i.result&&!await intakePermitsRoute(store,s,m,i))throw Error("收到可能改变本项范围的新消息，未派出原任务。");
  if(i.intent==="create-quoted-follow-up"){
    const selected=await resolveQuoteDecision(store,s,src);
    if(!i.quote||selected?.kind!=="selected"||!sameQuoteBinding(i.quote,selected.binding))throw Error("原引用选中事项或当前版本已变化，未重派。");
  }else if(i.intent==="create-named-follow-up"){
    const selected=i.named&&await resolveNamedBinding(store,s,src as Message&{seq:number;text:string;actorId:string},i,i.named.target);
    if(i.quote||!i.named||!selected||!sameNamedBinding(i.named,selected))throw Error("原名称续办事项或当前版本已变化，未重派。");
  }else if(i.quote||i.named)throw Error("原派工类型已经变化，未重派。");
  if(i.intent==="create-mixed-new"&&!mixedNewClause(src.text.slice(i.start,i.end),m.items.flatMap(item=>item.named?[item.named.title]:[])))
    throw Error("原独立事项范围已变化，未重派。");
  return {m,i,s,src:src as Message&{seq:number;text:string;actorId:string},call:author.calls.find(c=>c.id===i.call)!};
}
// Called inside the authoritative employee/task DB transaction, never by an API.
export async function enterRoute(store:Store,b:RouteBinding,c:Call) {
  await store.transaction(async()=>{
    const {m,i}=await checkRoute(store,b,c);
    if(i.entered || i.result || i.disposition)throw Error("本项已有执行记录，不能重放。");
    i.entered=true;
    await store.save(kind(b.sid),String(b.batch),m);
  });
}
export async function commitRoute(store:Store,b:RouteBinding,task:string,matter?:string) {
  const {m,i}=await checkRoute(store,b);
  if(!i.entered||i.result||i.disposition)throw Error("本项已有派工结果。");
  const target=i.quote||i.named;
  if(target&&matter!==target.matter)throw Error("续办结果未归入原授权事项。");
  i.result={task,...(matter&&{matter})};await store.save(kind(b.sid),String(b.batch),m);
}
export async function routeForRecovery(store:Store,sid:string,seq:number,c:Call){
  const m=await store.object<Manifest>(kind(sid),String(seq)),i=m?.items.find(i=>i.call===c.id&&i.args===argsHash(c));
  return i?{sid,batch:seq,call:c.id,item:i.id,...(i.intent==="create-named-follow-up"||i.intent==="create-mixed-new"?{mixed:true as const}:{})}:undefined;
}
export async function closeRoute(store:Store,sid:string,batch:number,stopped=false){
  const open=await store.object<{batch:number}>(OPEN,sid);
  if(open?.batch!==batch)return;
  const m=await store.object<Manifest>(kind(sid),String(batch));
  if(m){
    for(const i of m.items)if(!i.result)i.disposition=i.entered?"unverified":"not-run";
    await store.save(kind(sid),String(batch),m);
  }
  if(stopped){const q=await store.object<RouteIntakeQueue>(INTAKE,sid);if(q){q.stopped=true;await store.save(INTAKE,sid,q);}}
  await store.remove(OPEN,sid);
}
