// A narrow host-bound continuation from an explicitly selected ordinal of a
// genuine multi-card private receipt. The quote supplies identity, never facts
// or new authority by itself. Unsupported shapes may still be read, not routed.
import {createHash} from "node:crypto";
import type {Message,Session,Store} from "./store";
import {quoteOrderDigest} from "./store";
import type {Task} from "./employee";
import {registeredMatter,matterPage,memberKey,scopeKey,type MatterMember} from "./matters";
import {modelHistoryMessage} from "./retired-task-history";
import {compatibleQuoteOrder,mentionsQuoteLabel,quoteOrdinalNumber} from "./dm-quote-order";

export type QuoteBinding={source:number;quote:number;quoteDigest:string;ordinal:number;start:number;end:number;target:string;matter:string;title:string;fence:string};
export type QuoteDecision={kind:"selected";binding:QuoteBinding}|{kind:"unresolved";source:number;reason:string};
const sourceFields=new Set(["role","text","seq","at","actorId","clientMessageId","clientMessageHash","newTask","webControl","taskTag","images","files","quote"]);
export function quoteSource(s:Session,m:Readonly<Message>|undefined):m is Message&{seq:number;text:string;actorId:string;quote:NonNullable<Message["quote"]>} {
  return !!(m?.seq&&m.role==="user"&&m.text?.trim()&&m.quote&&m.actorId&&m.actorId===s.ownerId&&s.employeeId&&!s.botUserId&&!s.groupId&&!s.taskId&&
    !m.newTask&&!m.images?.length&&!m.files?.length&&Object.keys(m).every(k=>sourceFields.has(k))&&
    !s.localAgent&&!s.clientId&&!s.localBrowser&&!s.phaseRole&&!s.novaChecks);
}
const ordinalPattern="第\\s*([0-9０-９一二三四五六七八九十]+)\\s*(?:项|条|个)";
// Deliberately classify only one exclusive affirmative ordinal. Do not infer
// a target from an ambiguous noun, an old price, a question, or quoted prose.
export function exclusiveOrdinal(text:string){
  if(/[?？]/.test(text))return;
  const parts=text.split(/[，,。；;！!\n]/).map(s=>s.trim()).filter(Boolean);
  const positive=new RegExp("^(?:请|麻烦)?\\s*(?:只|仅)(?:需|要)?\\s*(?:更新|修改|补充|重查|重新(?:查询|调查)|复查|核对|继续|跟进|重做)\\s*("+ordinalPattern+")(.*)$","u");
  const picked=positive.exec(parts[0]||"");if(!picked||new RegExp(ordinalPattern,"u").test(picked[3])||/另外|另(?:开|建|新增|查|调查|处理|做)|也(?:要|查|更新)|新(?:的)?(?:任务|事项|项目|目标)/.test(picked[3]))return;
  // Only the affirmative clause is examined here: “第一项别动” is an
  // allowed exclusion, while “暂不执行” applied to the selected item is not.
  const tail=picked[3].normalize("NFKC");
  // A conjunction immediately following the ordinal joins objects, whereas
  // “第二项的现价和折扣” joins fields of the already selected object. A clear
  // same-object pronoun (e.g. “及其折扣”) remains in that one scope.
  const joined=/^(?:以及|还有|和|与|跟|及|或)\s*/.exec(tail.trim());
  if(joined&&!/^(?:其(?!余|他|它)|它的|该项的|本项的)/.test(tail.trim().slice(joined[0].length)))return;
  if(/(?:吗|么|呢)\s*[)】」』]*$/.test(tail)||/(?:是否|能否|可否|会不会|能不能|是不是)(?:可以|可行|需要执行|合适|影响|执行)/.test(tail)||
    /(?:暂(?:时)?不|先(?:别|不要|不用|不必|无需)|不要|不用|无需|不必|禁止|别|不)(?:再|真的|实际|马上|立即|立刻|现在)?(?:执行|动手|开工|派单|建任务|创建任务|实施|实际做|实际改)/.test(tail)||
    /(?:稍后|之后|一会(?:儿)?|过会(?:儿)?|晚点|明(?:天|早|晚)|今(?:早|晚)|周末|下(?:周|月)|到时|等[^)）]*?后)(?:再|才|开始)?(?:执行|更新|修改|查询|核对|处理|派单|动手|开工)|(?:只|仅|只是)(?:讨论|确认|问一下|看一下|作为方案|供参考)|(?:等|待)(?:我|用户)?(?:确认|批准|通知|同意)(?:后|再|才|[)）]|$)/.test(tail))return;
  const ordinal=quoteOrdinalNumber(picked[2]);if(!ordinal)return;
  const negative=new RegExp("^"+ordinalPattern+"\\s*(?:别|不要|不用|无需|不必)(?:再)?(?:动|改|修改|更新|处理|查|调查|继续)?$","u");
  for(const part of parts.slice(1)){
    if(/^(?:其他|其余)(?:项|条)?(?:别动|不要动|不变|保持不变)$/.test(part))continue;
    const omitted=negative.exec(part);if(!omitted||!quoteOrdinalNumber(omitted[1])||quoteOrdinalNumber(omitted[1])===ordinal)return;
  }
  const start=text.indexOf(picked[1]);if(start<0||text.indexOf(picked[1],start+1)>=0)return;
  return {ordinal,start,end:start+picked[1].length};
}
const ordinary=(t:Task)=>t.status==="done"&&!t.group&&!t.schedule&&!t.scheduleTemplateId&&!t.spawnedFromScheduleTemplateId&&!t.rsi&&!t.fromDuty&&!t.dutyId&&!t.novaTaken&&!t.novaVerify&&!t.owner?.token&&!t.execution?.localAgent&&!t.deviceOnly;
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
export async function resolveQuoteDecision(store:Store,s:Session,source:Readonly<Message>|undefined):Promise<QuoteDecision|undefined>{
  if(!source?.seq||source.role!=="user"||!source.quote||source.newTask||source.actorId!==(s.botUserId||s.ownerId)||s.taskId||s.groupId||s.phaseRole||!s.employeeId)return;
  const raw=await store.message(s.id,source.quote.seq);
  // A pinned multi-card quote that disappeared must not become an ordinary
  // uncited request. Old normal/single-card quotes retain their own path.
  if(!raw?.tasks||raw.tasks.length<2){if(!source.quote.routeDigest)return;}
  const unresolved=(reason:string):QuoteDecision=>({kind:"unresolved",source:source.seq!,reason});
  if(!quoteSource(s,source))return unresolved("这条引用包含多项，本轮尚不能安全确定本次独立续办的授权范围。");
  if(!raw||raw.role!=="assistant"||source.quote.seq>=source.seq||!source.quote.routeDigest||quoteOrderDigest(raw)!==source.quote.routeDigest)
    return unresolved("原引用内容或项目顺序已变化，请仅确认本次要继续的具体项。");
  const cards=raw.tasks||[];
  if(cards.length<2||cards.some(c=>!c||typeof c.id!=="string"||!c.id||typeof c.title!=="string"||!c.title.trim())||new Set(cards.map(c=>c.id)).size!==cards.length||raw.topicTaskId&&raw.topicTaskId!==cards[0].id)
    return unresolved("原引用项目对应或展示顺序不唯一。");
  // If the receipt also numbers its prose, that visible list must agree with
  // the card order. Do not silently treat text order and card order as equal.
  if(!compatibleQuoteOrder(String(raw.displayText||raw.text||""),cards.map(c=>c.title)))
    return unresolved("原引用正文的编号与事项卡片顺序无法唯一对应，请确认本次目标。");
  const pick=exclusiveOrdinal(source.text), card=pick&&cards[pick.ordinal-1];
  if(!pick||!card)return unresolved("原引用包含多项，本轮未唯一确定要修改的项目；不要按最近任务猜测。");
  // An explicitly named sibling in the affirmative clause is another target,
  // unlike several requested fields of this one target. Do not drop that work.
  const affirmativeTail=source.text.slice(pick.end).split(/[，,。；;！!\n]/)[0];
  if(cards.some((c,i)=>i!==pick.ordinal-1&&(mentionsQuoteLabel(affirmativeTail,c.title)||mentionsQuoteLabel(affirmativeTail,c.id))))
    return unresolved("本轮明确涉及不止一个引用项目，不能只派出其中一项。");
  // Never renumber a partial historical view after retirement or ACL filtering.
  const visible=await modelHistoryMessage(store,s.id,source.quote.seq);
  if(visible?.tasks?.length!==cards.length||!visible.tasks.every((c,i)=>c.id===cards[i].id))
    return unresolved("原引用项目清单已变化，不能按变化后的序号猜测续办对象。");
  const row=await store.employeeTask(card.id),target=row?.employee===s.employeeId?row.task as Task:undefined;
  if(!target||!ordinary(target)||target.chatSource?.session!==s.id)return unresolved("选中的项目不属于当前可安全续办的已交付事项。");
  const matter=await registeredMatter(store,s.employeeId!,s.ownerId!,target);
  if(!matter||matter.scope.kind!=="dm"||matter.scope.actorId!==source.actorId||matter.scope.dialogId!==s.id)return unresolved("选中的事项授权或归属已变化。");
  // This initial capability is a new follow-up from a completed frame, not
  // active-session resume. Do not fork another current execution behind an old
  // receipt. The exact already-enqueued same-source child is only a receipt.
  const active=await matterPage(store,s.employeeId!,s.ownerId!,target,{activeOnly:true,limit:2});
  if(active.hasMore||active.tasks.some(t=>t.chatSource?.session!==s.id||t.chatSource.seq!==source.seq||
    t.dmQuotedTarget?.source!==source.seq||t.dmQuotedTarget.quote!==source.quote.seq||t.dmQuotedTarget.target!==target.id))
    return unresolved("这个事项已有其他进行中的执行，当前不能在旧交付上重复派出续办。");
  const member=await store.object<MatterMember>("matter-members:"+s.employeeId+":"+matter.id,memberKey(target));
  if(!member?.binding||member.taskId!==target.id||member.scopeKey!==scopeKey(matter.scope))return unresolved("选中的事项成员身份不可确认。");
  const title=String(target.title||card.title||target.text||"").replace(/\s+/g," ").trim().slice(0,160);
  if(!title)return unresolved("选中的事项没有可核对的名称。");
  const fence=hash([member.binding,target.createdAt,target.id,target.matterId,target.status,target.creatorId,target.chatSource,target.workSession,target.computerSession,
    target.revision||0,target.cycleBoundarySeq,target.finishedAt,target.text,title,target.requirementHistory?.at(-1),target.deliveryVersions?.map(v=>[v.id,v.number,v.status]),target.summary,target.result]);
  return {kind:"selected",binding:{source:source.seq,quote:source.quote.seq,quoteDigest:source.quote.routeDigest,...pick,target:target.id,matter:matter.id,title,fence}};
}
export const sameQuoteBinding=(a:QuoteBinding,b:QuoteBinding)=>hash(a)===hash(b);
export function quoteTaskInstructions(binding:QuoteBinding,currentText:string){
  return `当前唯一续办对象（名称仅作定位）：${JSON.stringify(binding.title)}（原引用第 ${binding.ordinal} 项）。\n用户本次原话：${currentText.trim()}\n仅处理这项，不能变更引用中的其他事项。引用旧消息仅用于定位，不是新事实或授权；涉及现价、当前状态等时必须取得本次新的证据，不能直接采用历史数值。`;
}
export function quoteDecisionHint(decision:QuoteDecision){
  if(decision.kind==="unresolved")return `[本轮多项引用未绑定] ${decision.reason} 只询问当前不明确项，不得挂到其他事项，也不要新建替代任务。`;
  const b=decision.binding;
  return `[本轮唯一引用续办对象] 原消息 #${b.quote} 第 ${b.ordinal} 项（名称仅作定位）：${JSON.stringify(b.title)}；taskId=${b.target}，matterId=${b.matter}。本轮若需执行，仅单独调用 employee_task_create(parentTaskId="${b.target}", relation="follow_up") 开启该事项的新执行，不处理其他任务。旧引用仅用于定位对象，不能采信旧数值作为本次结果；现状必须重新取证。`;
}
export function quoteDecisionSource(d:QuoteDecision){return d.kind==="selected"?d.binding.source:d.source;}
