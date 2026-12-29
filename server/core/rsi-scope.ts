/** A reference can select authority, never create it. A one-off direction
 * requires a real, displayed owner confirmation before it becomes recurring. */
import type {Message,Store} from "./store";
import type {Task} from "./employee";
import {rsiDirection,explicitRsiRequest,contextualRsiCadence,type Rsi} from "./rsi";
import {rsiNaturalDigest,rsiNaturalSource,RSI_NATURAL_DECISION,type RsiNaturalStoredDecision} from "./rsi-natural-control";
import {modelHistoryMessage} from "./retired-task-history";
export type ScopeOrigin=NonNullable<Rsi["handoff"]>&{context:{scopeText:string;scopeMode:"prior"|"confirm"}};
export const RSI_SCOPE_TURN="rsi-owner-scope-turn";
export type ScopeProposal={kind:"prior"|"confirm";origin:ScopeOrigin;source:string};
const reference="(?:(?:这个|这项|这件|原来(?:的)?|原|当前|本)(?:事项|任务|委托|范围)(?:的|内)?|原计划|原范围)";
const scopeControl=new RegExp("^(?:(?:请|麻烦|帮我|给我)\\s*)?(?:(?:在|对|按|沿用|针对)?"+reference+"[，,：:\\s]*)?(?:(?:继续|接着)?持续(?:改进|优化|跟进|推进)|(?:请|给我)?(?:开(?:启|通|一下)?|打开|启用|启动)(?:这个|该|原)?(?:事项的)?(?:自动循环|持续改进模式|持续工作模式|RSI)(?:模式)?|(?:自动循环|持续工作模式|RSI)(?:模式)?(?:给我)?(?:打开|开启|启用))(?:一下|吧)?$","iu");
const loop="(?:自动循环|持续委托|持续改进模式|RSI(?:模式)?)";
const blocked="(?:(?:还(?:是)?|一直|仍(?:然)?|又|还没能|没有|没|未(?:能)?|不(?:给|能)?|没(?:有)?给|被系统|被|没能)\\s*){0,3}(?:开(?:启|通|起来|得了)?|打开|启动|生效|启用|拦(?:截|住)?|拒绝)(?:成(?:功)?|了)?";
const why="(?:为什么|为何|怎么(?:回事|还)?)";
const howMany="(?:\\s*\\((?:系统)?第[一二三四五六七八九十两0-9]+次(?:拦|栏|挡|拒绝)(?:截)?了?\\)\\s*)?";
const statusQuestion=new RegExp("^(?:请问\\s*)?(?:"+why+"\\s*(?:这个|我的)?"+loop+"\\s*"+blocked+"|"+loop+"\\s*"+blocked+howMany+"[，, ]*"+why+"(?:\\s*"+blocked+")?|"+loop+"\\s*(?:开了没(?:有)?|有没有开|启用了吗|生效了吗))(?:呢|吗)?[?？]?$","iu");
export function rsiScopeTurn(input:string):"ensure"|"continue"|"why"|undefined{
 if(!input||input.length>512)return;
 const s=input.trim().normalize("NFKC").replace(/[。.!！]+$/u,"").trim();
 // A template ellipsis means the owner omitted a scope, even in a selected tab.
 if(!/…|[.。]{2,}/u.test(input)&&scopeControl.test(s))return "ensure";
 // Continuing a named reference is only a status/readback fast path if a
 // standing grant already exists. Ordinary task continuation is left alone.
 if(/^(?:请|帮我)?(?:(?:继续|接着)(?:原来(?:的)?|原|当前|这个)(?:事项|任务)(?:继续做|往下做|做)?|(?:原|当前|这个)(?:事项|任务)(?:继续|接着做))$/u.test(s))return "continue";
 // Consume the entire question: an additional instruction belongs to normal DM routing.
 if(statusQuestion.test(s))return "why";
}
export function cleanScopeHuman(m:Message,owner:string){return !!m.seq&&m.role==="user"&&m.actorId===owner&&!m.group&&!m.newTask&&!m.newSession&&!m.notice&&!m.runtime&&!m.backgroundReceipt&&!m.chatClientId&&!m.taskInput&&!m.taskRefUnavailable&&!m.taskControlEcho&&!m.files?.length&&!m.images?.length&&!m.assistChoice&&!m.privateResultRef&&!m.phaseWork&&!m.delivery&&!m.tasks?.length&&!m.progress&&!m.decisionSeq&&!m.retiredContextReceipt&&!m.quote;}
export function scopeMode(text:string):ScopeOrigin["context"]["scopeMode"]|undefined{
 if(!text||text.length>8000||/…|[.。]{2,}/u.test(text))return;
 if(explicitRsiRequest(text))return "prior";
 // Only classify a single named scope; the stored original is never rewritten.
 if(rsiDirection("持续"+text))return "confirm";
 const inquiry=/^(?:调研|调查|梳理|研究|排查|分析|盘点)\s*([^，,；;。！？!?\n]{1,120}?)\s*(?:仓库|项目)?\s*(?:有哪些|有什么|哪些|什么)(?:可(?:以)?|能|值得)?(?:改动|改进|优化)(?:\/可改进)?的?(?:内容|地方|问题|点)?[？?]?$/u.exec(text);
 if(inquiry&&rsiDirection("持续检查 "+inquiry[1]))return "confirm";
}
export function scopeDecisionKey(e:string,owner:string,dialog:string,seq:number,p:ScopeProposal){
 const h=p.origin;return rsiNaturalDigest([RSI_SCOPE_TURN,e,owner,dialog,seq,p.kind,p.source,h.matterId,h.anchorTaskId,h.proof,h.session,h.sourceSeq,h.context.scopeText,h.context.scopeMode]);
}
/** Dispatch and presentation independently read back both owner utterances.
 * Expiry cancels an unanswered card, not an already committed grant. */
export async function validRsiContext(store:Store,employee:string,owner:string,plan:Task){
 const h=plan.rsi?.handoff,c=h?.context;if(!h||!c)return false;
 const old=await modelHistoryMessage(store,h.session,h.sourceSeq);
 if(!old||old.role!=="user"||old.actorId!==owner||old.text?.trim()!==c.scopeText)return false;
 if(!c.scopeMode)return c.intervalMinutes!==undefined&&contextualRsiCadence(plan.text)?.intervalMinutes===c.intervalMinutes;
 if(c.intervalMinutes!==undefined||!cleanScopeHuman(old,owner)||old.matterReply||old.topicTaskId||old.taskRefs?.length||scopeMode(c.scopeText)!==c.scopeMode||
    rsiScopeTurn(plan.text)!=="ensure"||plan.chatSource?.session!==h.session||plan.chatSource.seq<=h.sourceSeq)return false;
 const antecedent=await store.employeeTask(h.anchorTaskId);
 if(!antecedent||antecedent.employee!==employee||antecedent.task.matterId!==h.matterId||antecedent.task.chatSource?.session!==h.session||
    antecedent.task.chatSource.seq!==h.sourceSeq||antecedent.task.creatorId!==owner||antecedent.task.rsi||antecedent.task.schedule||antecedent.task.dmDispatch?.split)return false;
 const source=await modelHistoryMessage(store,h.session,plan.chatSource.seq);
 if(!source||!cleanScopeHuman(source,owner)||source.text?.trim()!==plan.text)return false;
 if(c.scopeMode==="prior")return true;
 const key=scopeDecisionKey(employee,owner,h.session,plan.chatSource.seq,{kind:"confirm",source:rsiNaturalSource(source),origin:h as ScopeOrigin});
 const decision=await store.object<RsiNaturalStoredDecision>(RSI_NATURAL_DECISION,key);
 return decision?.scope?.source===rsiNaturalSource(source)&&decision.selected?.token===rsiNaturalDigest([key,"authorize"])&&decision.owner===owner&&decision.dialog===h.session&&decision.seq===source.seq;
}
