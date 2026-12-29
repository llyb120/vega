import {createHash} from "node:crypto";
import type {ScopeProposal} from "./rsi-scope";
import type {Message} from "./store";

/** This classifier recognizes only complete owner-control utterances. Terms
 * inside normal questions, a new scope, or a conditional instruction never
 * authorize the positive action. Bare verbs require a previously bound
 * grant; they must not swallow ordinary task continuation. */
export type RsiNaturalAction="pause"|"resume"|"stop";
export type RsiTurnDecision={kind:"ordinary"}|{kind:"control";action:RsiNaturalAction;bare:boolean}|{kind:"reject"};
const ordinary={kind:"ordinary"} as const;
const rejected={kind:"reject"} as const;
const prefix=/^(?:(?:请|麻烦|帮我|好的?[，,\s]|收到[，,\s])\s*)+/u;
const ref="(?:(?:这(?:个|件|项)?(?:事项|任务|事)?|该(?:事项|任务)?|原(?:来)?(?:的)?|当前(?:事项|任务)?)(?:的)?)?";
const unit="(?:持续(?:改进|跟进|工作|检查|委托|核查)|持续委托|原委托|跟进|复扫|复查|RSI)";
const target=ref+unit,tail="(?:一下|吧|了|就行)?";
// Match complete pre- and post-object instructions; "停一下" is a
// temporary pause, not revocation, when it names a continuing activity.
const object="(?:把|将)"+target;
const scoped=[
 ["pause",new RegExp("^(?:先|暂时|暂且)?(?:暂停|停一下|先别继续|先不要继续|暂时不要继续|先别|先不要)"+target+tail+"$","iu")],
 ["pause",new RegExp("^(?:先|暂时|暂且)?"+object+"(?:先)?(?:暂停|停一下)"+tail+"$","iu")],
 ["resume",new RegExp("^"+object+"(?:恢复|继续|恢复执行)"+tail+"$","iu")],
 ["stop",new RegExp("^"+object+"(?:停止|终止|取消|永久停止)"+tail+"$","iu")],
 ["resume",new RegExp("^(?:恢复|继续|接着做|继续执行|恢复执行)"+target+tail+"$","iu")],
 ["stop",new RegExp("^(?:停止|终止|取消|以后不要再|以后别再|不再|永久停止)"+target+tail+"$","iu")],
] as const;
const bare=[
 ["pause",/^(?:先|暂时)?(?:暂停|先别做|先停一下)(?:一下|吧|了)?$/u],
 ["resume",/^(?:继续|继续做|恢复|接着做)(?:一下|吧|了)?$/u],
 ["stop",/^(?:停止|终止|取消)(?:一下|吧|了)?$/u],
] as const;
function exact(text:string){
 const flat=text.trim().replace(prefix,"").replace(/[。.!！]+$/u,"").trim();
 if(!flat)return ordinary;
 for(const [action,re] of scoped)if(re.test(flat))return {kind:"control",action,bare:false} as const;
 for(const [action,re] of bare)if(re.test(flat))return {kind:"control",action,bare:true} as const;
 return ordinary;
}
export function rsiTurnDecision(input:string):RsiTurnDecision{
 if(!input||input.length>8000)return ordinary;
 const text=input.trim().normalize("NFKC").replace(prefix,"").trim();
 const found=exact(text);if(found.kind==="control")return found;
 // A negated object instruction is not approval of its positive action.
 const negative=text.match(/^(?:不要|别|不用|请勿)(.+)$/u);
 if(negative){const opposite=exact(negative[1]);if(opposite.kind==="control"&&!opposite.bare)return rejected;}
 // An action explicitly mentioned with an extra scope, condition, or question
 // is a bounded non-action. A status query ("现在暂停了吗") stays ordinary.
 const parts=text.split(/[，,。；;!?？：:\n]/u).map(x=>x.trim()).filter(Boolean);
 if(parts.some(p=>{const x=exact(p);return x.kind==="control"&&!x.bare;}))return rejected;
 if(/(?:持续(?:改进|跟进|委托|工作)|RSI)/iu.test(text)&&
   /^(?:(?:你能|能否|可以|可不可以|请问|是否)?(?:暂停|恢复|停止|终止|取消)|(?:如果|假如|等.+再).*(?:暂停|停一下|恢复|停止|终止|取消|先别|不要再))/u.test(text))return rejected;
 return ordinary;
}
export type RsiNaturalTarget={plan:string;matter:string;anchor:string;token:string;label:string;paused:boolean;active:boolean;available:boolean};
export type RsiNaturalOption={token:string;label:string};
export type RsiNaturalChoice={id:string;owner:string;options:RsiNaturalOption[];resolved?:true};
export type RsiNaturalPreview={source:string;action:RsiNaturalAction;kind:"control"|"clarify"|"reject";targets:RsiNaturalTarget[]};
export type RsiNaturalReceipt={source:string;action:RsiNaturalAction;planId?:string;decisionId?:string;text:string;acted?:true;choice?:RsiNaturalChoice};
export type RsiNaturalStoredDecision={owner:string;dialog:string;seq:number;source:string;action:RsiNaturalAction|"scope"|"goal";scope?:ScopeProposal;alternatives?:ScopeProposal[];expires:number;
 options:(RsiNaturalOption&{target?:RsiNaturalTarget})[];selected?:{token:string;text:string;planId?:string}};
export const RSI_NATURAL_TURN="rsi-natural-control-turn",RSI_NATURAL_DECISION="rsi-natural-control-decision";
export function rsiNaturalDigest(value:unknown){return createHash("sha256").update(JSON.stringify(value)).digest("hex");}
export function rsiNaturalSource(m:Message){
 return rsiNaturalDigest([m.seq,m.role,m.actorId,m.text,m.matterReply??null,m.topicTaskId??null,m.taskRefs??null,m.quote??null]);
}
export function rsiNaturalTurnKey(e:string,owner:string,dialog:string,seq:number){return rsiNaturalDigest([e,owner,dialog,seq]);}
