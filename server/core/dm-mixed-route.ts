// A per-item source-bound continuation for a natural owner DM containing
// separately expressed immediate requests. The model proposes existing tools;
// the host confirms each exact clause, completed matter and current frame.
import {createHash} from "node:crypto";
import type {Message,Session,Store} from "./store";
import type {Task} from "./employee";
import {registeredMatter,matterPage,memberKey,scopeKey,type MatterMember} from "./matters";
import {discussionOnly,declinesNewTask,requestText} from "./dm-request-intent";
export type SourceSpan={start:number;end:number};
export type NamedBinding=SourceSpan&{source:number;target:string;matter:string;title:string;fence:string};
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
export const sameNamedBinding=(a:NamedBinding,b:NamedBinding)=>hash(a)===hash(b);
// Offsets refer to original source: a model cannot shorten its clause to
// conceal another operation or a qualification.
export function mixedClauses(text:string):SourceSpan[]{
 const out:SourceSpan[]=[];
 for(const part of text.matchAll(/[^；;。\n\r，,]+/gu)){
  const raw=part[0],trim=raw.trim(),start=part.index!+raw.indexOf(trim);
  if(trim)out.push({start,end:start+trim.length});
 }
 return out;
}
function explicitClause(text:string){
 return !!text&&requestText(text,true)===text.normalize("NFKC").trim()&&
  !/[?？]/.test(text)&&!/(?:吗|么|呢)\s*[)）】」』]*$/.test(text)&&!discussionOnly(text)&&!declinesNewTask(text)&&
  !/(?:暂(?:时)?不|先(?:不|别|不要|不用|不必)|别|不要|不用|无需|禁止)(?:再|真的|实际|立即|现在)?(?:执行|动手|开工|处理|修改|更新|调查|查|跟进|续办)|(?:稍后|晚点|明天|下周|等[^ ]*?后)(?:再|才)?(?:执行|更新|调查|处理|开工|做)/.test(text);
}
const continueMarker=/^(?:(?:请|麻烦|帮我)\s*)?(?:另外\s*)?(?:继续|接着|更新|修改|补充|复查|重新调查|重查|跟进|重做)\s*/u;
const newMarker=/^(?:(?:请|麻烦|帮我)\s*)?(?:另外再|另外|另行|再单独|独立|新开|另查|另做|新建|另开)\s*/u;
function exactName(text:string,label:string){
 const escaped=label.replace(/[.*+?^$\{\}()|[\]\\]/g,"\\$&");
 const left=/^[A-Za-z0-9_]/.test(label)?"(?:^|[^A-Za-z0-9_])":"",right=/[A-Za-z0-9_]$/.test(label)?"(?=$|[^A-Za-z0-9_])":"";
 return !!label&&new RegExp(left+escaped+right,"u").test(text);
}
export function mixedNewClause(text:string,titles:string[]){
 return explicitClause(text)&&newMarker.test(text)&&!titles.some(title=>exactName(text,title));
}
// Check *before* persisting the whole plan. “Also continue/update Beta”
// cannot be demoted to a brand-new matter by omitting its parent ID.
// The normally separate new enquiry has no extra lookup or model round.
export async function mixedNewScopeAllowed(store:Store,s:Session,src:Message&{seq:number;text:string;actorId:string},span:SourceSpan,titles:string[]){
 const text=src.text.slice(span.start,span.end);
 if(!mixedNewClause(text,titles))return false;
 if(!continueMarker.test(text.replace(newMarker,"").trim()))return true;
 const matches=await store.sameDialogMentionedMatterTitles(s.employeeId!,s.id,src.actorId,text);
 return matches.length<=32&&!matches.some(r=>typeof r.name==="string"&&exactName(text,r.name));
}
export function mixedInstructions(span:SourceSpan,source:string,target?:NamedBinding){
 const clause=source.slice(span.start,span.end);
 return target?`当前本项续办对象（名称仅作定位）：${JSON.stringify(target.title)}。\n本项用户原话：${clause}\n仅处理本项；其他事项独立交付。前序记录仅作历史参考，当前状态必须以本次新的证据确认。`:clause;
}
const ordinary=(t:Task)=>t.status==="done"&&!t.group&&!t.schedule&&!t.scheduleTemplateId&&!t.spawnedFromScheduleTemplateId&&!t.rsi&&!t.fromDuty&&!t.dutyId&&!t.novaTaken&&!t.novaVerify&&!t.owner?.token&&!t.execution?.localAgent&&!t.deviceOnly;
export async function resolveNamedBinding(store:Store,s:Session,src:Message&{seq:number;text:string;actorId:string},span:SourceSpan,targetId:string):Promise<NamedBinding|undefined>{
 if(!s.employeeId||!s.ownerId||s.botUserId||s.taskId||s.groupId||s.phaseRole||src.actorId!==s.ownerId||src.newTask)return;
 if(!mixedClauses(src.text).some(p=>p.start===span.start&&p.end===span.end))return;
 const clause=src.text.slice(span.start,span.end);
 if(!explicitClause(clause)||!continueMarker.test(clause))return;
 const row=await store.employeeTask(targetId),target=row?.employee===s.employeeId?row.task as Task:undefined;
 if(!target||!ordinary(target)||target.chatSource?.session!==s.id)return;
 const matter=await registeredMatter(store,s.employeeId,s.ownerId,target);
 if(!matter||matter.scope.kind!=="dm"||matter.scope.actorId!==src.actorId||matter.scope.dialogId!==s.id)return;
 const names=[target.title?.trim(),matter.title?.trim()].filter((x):x is string=>!!x);
 const title=names.find(n=>exactName(clause,n));
 if(!title)return;
 // Scoped titles and identities only; no hydration of other task/chain bodies.
 const matches=await store.sameDialogMentionedMatterTitles(s.employeeId,s.id,src.actorId,clause);
 if(matches.length>32)return;
 const exact=matches.filter(r=>typeof r.name==="string"&&exactName(clause,r.name));
 if(!exact.some(r=>r.name===title&&r.matter===matter.id)||exact.some(r=>r.matter!==matter.id))return;
 const matchingChild=(t:Task)=>t.chatSource?.session===s.id&&t.chatSource.seq===src.seq&&
  t.dmNamedTarget?.source===src.seq&&t.dmNamedTarget.target===target.id&&
  t.dmNamedTarget.start===span.start&&t.dmNamedTarget.end===span.end;
 // Never silently treat a stale delivery or already active execution as a
 // new follow-up. An exact already-enqueued child is just a receipt.
 const latest=await matterPage(store,s.employeeId,s.ownerId,target,{limit:2});
 if(latest.tasks.find(t=>!matchingChild(t))?.id!==target.id)return;
 const active=await matterPage(store,s.employeeId,s.ownerId,target,{activeOnly:true,limit:2});
 if(active.hasMore||active.tasks.some(t=>!matchingChild(t)))return;
 const member=await store.object<MatterMember>("matter-members:"+s.employeeId+":"+matter.id,memberKey(target));
 if(!member?.binding||member.taskId!==target.id||member.scopeKey!==scopeKey(matter.scope))return;
 const fence=hash([member.binding,target.createdAt,target.id,target.matterId,target.status,target.creatorId,target.chatSource,target.workSession,target.computerSession,
  target.revision||0,target.cycleBoundarySeq,target.finishedAt,target.text,title,target.requirementHistory?.at(-1),target.deliveryVersions?.map(v=>[v.id,v.number,v.status]),target.summary,target.result]);
 return {source:src.seq,start:span.start,end:span.end,target:target.id,matter:matter.id,title,fence};
}
