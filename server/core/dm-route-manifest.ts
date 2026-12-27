// Durable, host-owned plan for one narrow capability: ordinary local task
// creation from one plain, owner-authored DM. Never an external-tool journal.
import {createHash} from "node:crypto";
import {separateDmTasks} from "./dm-request-intent";
import {retiredContext} from "./retired-task-history";
import {dmActorId,dmDispatchReceipt} from "./task-routing";
import type {Call,Message,Session,Store} from "./store";

const kind=(sid:string)=>"dm-route-manifest-v1:"+sid;
export const OPEN="dm-route-open-v1";
export class InvalidDmRouteGroup extends Error { constructor(message="未派出本组任务：每项需要在同一条消息中唯一、不重叠的原文和有效的独立派工参数。"){super(message);} }
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");

export type RouteBinding={sid:string; batch:number; call:string; item:string};
type Item={intent:"create-new-matter";id:string;call:string;args:string;start:number;end:number;entered?:true;disposition?:"unverified"|"not-run";result?:{task:string;matter?:string}};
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
const digest=(s:Session,m:Message)=>hash([s.employeeId,s.ownerId,m.actorId,s.id,m.seq,m.at,m.text,m.taskTag,m.newTask,m.clientMessageId,m.clientMessageHash]);
const argsHash=(c:Call)=>hash([c.name,c.id,Object.keys(c.arguments).sort().map(k=>[k,c.arguments[k]])]);
// Identify the proposed ensemble before any validation or legacy-mode choice.
// Only a genuine mixed/non-create or entirely unreferenced batch bypasses it.
const argsObject=(a:unknown):a is Call["arguments"]=>!!a&&typeof a==="object"&&!Array.isArray(a);
export function candidateBatch(calls:Call[]|undefined) {
  return !!(calls && calls.length>1 && calls.every(c=>c.name==="employee_task_create") &&
    calls.some(c=>argsObject(c.arguments)&&Object.hasOwn(c.arguments,"requestItem")));
}
export async function captureRoute(store:Store,s:Session,userSeq:number,author:Message,live:Call[],
  validate:(call:Call,index:number)=>Call["arguments"],generation?:string) {
  if(!candidateBatch(live)||!userSeq)return;
  const src=await store.lastMessage(s.id,"user");
  if(!plain(s,src)||src.seq!==userSeq||!await allowed(store,s))return;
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
  if(validated.some(a=>Object.keys(a).some(k=>k!=="instructions"&&k!=="requestItem")) ||
    !validated.some(a=>a.requestItem!==undefined))return;
  const items:Item[]=[];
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
  if(await store.object(OPEN,s.id))throw new InvalidDmRouteGroup("该对话有一批尚未结清的派工，未开始新的重复派工。");
  const m:Manifest={scope:"owner-dm/local-create",sid:s.id,batch:author.seq,employee:s.employeeId!,owner:s.ownerId!,actor:src.actorId,source:userSeq,
    digest:digest(s,src),generation:generation||"",items};
  await store.save(kind(s.id),String(m.batch),m);
  await store.save(OPEN,s.id,{sid:s.id,batch:m.batch});
  return new Map(m.items.map(i=>[i.call,{sid:s.id,batch:m.batch,call:i.call,item:i.id}]));
}
export async function checkRoute(store:Store,b:RouteBinding,c?:Call) {
  const m=await store.object<Manifest>(kind(b.sid),String(b.batch)), open=await store.object<{sid:string;batch:number}>(OPEN,b.sid);
  const i=m?.items.find(i=>i.id===b.item&&i.call===b.call);
  if(!m||!i||m.scope!=="owner-dm/local-create"||i.intent!=="create-new-matter"||m.sid!==b.sid||open?.sid!==b.sid||open.batch!==b.batch||c&&argsHash(c)!==i.args)throw Error("原消息派工依据已变化，未重派。");
  const s=await store.session(b.sid), src=await store.lastMessage(b.sid,"user");
  const author=await store.message(b.sid,b.batch);
  if(author?.role!=="assistant"||author.replyToSeq!==m.source||author.calls?.length!==m.items.length||
    !author.calls?.every((c,j)=>c.id===m.items[j].call&&argsHash(c)===m.items[j].args))throw Error("整组派工提议已经变化，未重派。");
  if(!plain(s,src)||s.employeeId!==m.employee||s.ownerId!==m.owner||src.actorId!==m.actor||src.seq!==m.source||
    digest(s,src)!==m.digest||!await allowed(store,s)||(await retiredContext(store,b.sid))?.generation!== (m.generation||undefined)||
    await store.invalidDmRouteSuffix(b.sid,m.source,m.batch))throw Error("原消息、授权或历史版本已变化，未重派。");
  return {m,i,s,src,call:author.calls.find(c=>c.id===i.call)!};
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
  i.result={task,...(matter&&{matter})};await store.save(kind(b.sid),String(b.batch),m);
}
export async function routeForRecovery(store:Store,sid:string,seq:number,c:Call){
  const m=await store.object<Manifest>(kind(sid),String(seq)),i=m?.items.find(i=>i.call===c.id&&i.args===argsHash(c));
  return i?{sid,batch:seq,call:c.id,item:i.id}:undefined;
}
export async function closeRoute(store:Store,sid:string,batch:number){
  const open=await store.object<{batch:number}>(OPEN,sid);
  if(open?.batch!==batch)return;
  const m=await store.object<Manifest>(kind(sid),String(batch));
  if(m){
    for(const i of m.items)if(!i.result)i.disposition=i.entered?"unverified":"not-run";
    await store.save(kind(sid),String(batch),m);
  }
  await store.remove(OPEN,sid);
}
