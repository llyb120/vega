import { hasDsmlLeak } from "./dsml";

// A lexical recognition boundary, never a tool parser or an authority.
// Printed calls require a complete envelope. DSML may leak only a fragment.
export type ProtocolOnly = { kind: "printed_calls" | "misplaced_reasoning" | "dsml"; printedCalls: number };
const opener = /^(?:<thinking>|<think>)/i;
const marker = /^\[Called tool [A-Za-z_][\w.:/-]{0,255}\s+(?:with\s+)?/i;

function endThinking(text: string): number | undefined {
  const first = opener.exec(text);
  if (!first) return;
  const stack = [first[0].slice(1,-1).toLowerCase()];
  const tags = /<(\/?)(thinking|think)>/gi;
  tags.lastIndex = first[0].length;
  for (let m; (m = tags.exec(text));) {
    const name = m[2].toLowerCase();
    if (!m[1]) stack.push(name);
    else {
      if (stack.pop() !== name) return;
      if (!stack.length) return tags.lastIndex;
    }
  }
}

function endObject(text: string, start: number): number | undefined {
  if (text[start] !== "{") return;
  const stack = ["}"];
  let quoted = false, escaped = false;
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{" || c === "[") stack.push(c === "{" ? "}" : "]");
    else if (c === "}" || c === "]") {
      if (stack.pop() !== c) return;
      if (!stack.length) {
        // Validate syntax only. Never return the object, name, or arguments.
        try { JSON.parse(text.slice(start,i+1)); return i+1; }
        catch { return; }
      }
    }
  }
}

// A balanced control envelope at the beginning of a worker reply is the only
// tag shape we remove. Quoted/code-fenced/embedded literals and unbalanced
// ambiguous markup stay exactly as received. Retain the answer after the tag.
export function leadingReasoningBody(raw: string): string | undefined {
  let text = raw.trimStart(), consumed = false;
  while (opener.test(text.trimStart())) {
    const candidate = text.trimStart();
    const end = endThinking(candidate);
    if (!end) return;
    consumed = true;
    text = candidate.slice(end);
  }
  return consumed ? text : undefined;
}

export function protocolOnly(raw: string): ProtocolOnly | undefined {
  if (hasDsmlLeak(raw)) return {kind:"dsml",printedCalls:0};
  const body = leadingReasoningBody(raw);
  let text = (body === undefined ? raw : body).trim();
  if (!text) return body !== undefined ? {kind:"misplaced_reasoning",printedCalls:0} : undefined;
  let printedCalls = 0;
  while (text) {
    const next = marker.exec(text);
    if (!next) return;
    const end = endObject(text,next[0].length);
    if (!end) return;
    text = text.slice(end).trimStart();
    if (!text.startsWith("]")) return;
    text = text.slice(1).trimStart();
    printedCalls++;
  }
  return printedCalls ? {kind:"printed_calls",printedCalls} : undefined;
}

// Hold leading envelopes as before. DSML can also begin mid-answer, so keep
// a possible split opener and defer its suffix until the final literal check.
export class ProtocolTextGate {
  private state: "undecided" | "candidate" | "plain" = "undecided";
  private pending = "";
  private emitted = 0;
  constructor(private dsmlOnly = false) {}
  push(all: string, delta: string): string {
    if (this.state === "candidate") return "";
    if (this.state === "undecided" && !this.dsmlOnly) {
      const prefix = all.trimStart().toLowerCase();
      const tokens = ["<thinking>", "<think>", "[called tool "];
      if (tokens.some(token => prefix.startsWith(token))) {
        this.state = "candidate";
        return "";
      }
      if (tokens.some(token => token.startsWith(prefix))) return "";
      delta = all;
    }
    this.state = "plain";
    const chunk = this.pending + delta;
    const at = chunk.search(/<\/?[｜|]/);
    if (at >= 0) this.state = "candidate";
    this.pending = at < 0 ? chunk.match(/<\/?$/)?.[0] || "" : "";
    const visible = chunk.slice(0, at >= 0 ? at : chunk.length - this.pending.length);
    this.emitted += visible.length;
    return visible;
  }
  withheld() { return this.state !== "plain" || !!this.pending; }
  remaining(text: string) { return text.slice(this.emitted); }
}

export const PROTOCOL_REPAIR_HINT = "[PROTOCOL_OUTPUT_REPAIR] 上一轮输出夹带工具协议或错置的思考标签，本批调用均未执行。请通过原生工具通道返回工具名和完整 JSON 参数，不要在正文或参数中输出 DSML 标签。请沿用原授权、原会话和已保存的真实回执，直接发出尚未执行的正式工具调用；不得重放已成功或结果不明的操作。如果是在展示协议/代码示例，请明确以行内代码或代码块保留原文，不要声称执行。遇到真正阻塞如实说明，不降低交付或授权要求。";
export const PROTOCOL_BLOCKER = "模型未返回可执行的正式工具调用，任务尚未完成。已执行的真实操作仍保留。";



// A retry is allowed to produce genuinely new formal work, not replay a
// previous proposal by ID (even an interrupted one), or reissue identical
// uncertain/effectful arguments with a new ID. Known pure reads may legitimately
// be repeated with fresh IDs. This is exact identity, not semantic command dedup.
import { createHash } from "node:crypto";
import type { Call, Message, Session } from "./store";
import type { Task } from "./employee";
const pureRead = new Set(["read", "grep", "polaris", "workspace_probe"]);
function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable((v as Record<string,unknown>)[k])]));
  return v;
}
const digest = (v:unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const callKey = (c: Call) => digest([c.name, stable(c.arguments)]);
export type ProtocolExecution = {session:string;task?:string;revision:number;cycle:number;boundary:number;generation?:string;binding:string};
export type ProtocolRepeatGrant = {task:string;session:string;revision:number;cycle:number;binding:string;generation?:string;actor:string;audience:string;priorSeq:number;priorCallId:string;operation:string};

export function protocolExecution(session:Session, task:Task|undefined, generation?:string, chatTurn?:number): ProtocolExecution|undefined {
  if (session.taskId) {
    if (!task || task.id !== session.taskId) return;
    const roots=[task.workSession,task.computerSession].filter(Boolean);
    if (!roots.includes(session.id) && !(session.phaseRole && roots.includes(session.stageSource) && session.phaseParent===session.stageSource)) return;
  } else if (!session.phaseRole && !chatTurn) return;
  const cycle=Number(task?.cycleBoundarySeq||0), revision=Number(task?.revision ?? chatTurn ?? 0);
  // An inherited predecessor's context is never this execution's effect log.
  // Phase sessions have their own sequence space, not the parent's cycle seq.
  const boundary=Math.max(session.checkpointSeq||0,session.phaseRole?0:cycle);
  return {session:session.id,task:session.taskId,revision,cycle,boundary,generation,
    binding:digest([session.id,session.ownerId,session.employeeId,session.taskId,session.stageSource,session.phaseParent,
      session.localAgent,session.localBrowser,session.clientId,session.browserClientId,session.cwd,task?.creatorId,task?.group?.groupId])};
}
const sameLineage=(a:ProtocolExecution,b:ProtocolExecution)=>a.task===b.task&&a.session===b.session&&a.cycle===b.cycle;
const sameBinding=(a:ProtocolExecution,b:ProtocolExecution)=>sameLineage(a,b)&&a.binding===b.binding&&a.generation===b.generation;
export const PROTOCOL_REPAIR_BUDGET_KIND="protocol-repair-budget-v1";
export function sameProtocolGoal(a:ProtocolExecution|undefined,b:ProtocolExecution|undefined){
  return !!a&&!!b&&sameBinding(a,b)&&a.revision===b.revision;
}
export function sameProtocolExecution(a:ProtocolExecution|undefined,b:ProtocolExecution|undefined){
  return sameProtocolGoal(a,b)&&a!.boundary===b!.boundary;
}
const REDACTED="[credential redacted]";
function redactedArgument(value:unknown):boolean {
  return typeof value==="string"?value.includes(REDACTED):Array.isArray(value)?value.some(redactedArgument):!!value&&typeof value==="object"&&Object.values(value).some(redactedArgument);
}
// Redactor preserves argument shape and all non-secret literal portions.
// Treat each replacement as an unknown wildcard, not a digest of the secret.
// Only a genuinely different non-secret argument can disprove equality.
function possiblySameRedacted(before:unknown,after:unknown):boolean {
  if(typeof before==="string"&&typeof after==="string"&&before.includes(REDACTED)){
    const parts=before.split(REDACTED),first=parts.shift()!,last=parts.pop()!;
    if(!after.startsWith(first)||!after.endsWith(last)||first.length+last.length>after.length)return false;
    let at=first.length;const end=after.length-last.length;
    for(const part of parts){const found=after.indexOf(part,at);if(found<0||found+part.length>end)return false;at=found+part.length;}
    return true;
  }
  if(Array.isArray(before)&&Array.isArray(after))return before.length===after.length&&before.every((v,i)=>possiblySameRedacted(v,after[i]));
  if(before&&after&&typeof before==="object"&&typeof after==="object"&&!Array.isArray(before)&&!Array.isArray(after)){
    const a=before as Record<string,unknown>,b=after as Record<string,unknown>,keys=Object.keys(a);
    return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&possiblySameRedacted(a[k],b[k]));
  }
  return before===after;
}
function confirmedCommand(rows:readonly Message[],author:Message,call:Call) {
  if(call.name!=="bash")return false;
  const receipts=rows.filter(r=>(r.seq||0)>(author.seq||0)&&r.role==="tool"&&r.callId===call.id&&r.name==="bash");
  const receipt=receipts.length===1?receipts[0]:undefined;
  return !!receipt&&!receipt.error&&!receipt.retiredContextReceipt&&!receipt.historicalRead&&!receipt.codingGate&&
    !receipt.commandReceipt?.running&&(receipt.protocolCommandExit===0||receipt.commandReceipt?.exit===0);
}
// Do not infer authorization from a new revision alone, model prose, a
// generated resume message, or an approval unrelated to repeating an effect.
// This small affirmative grammar refers to the last *confirmed command*;
// broader/ambiguous requests must be resolved by the normal user flow.
export function explicitLastCommandRepeat(text:string) {
  const v=text.trim();
  return /^(?:please\s+)?(?:run|execute|repeat)\s+(?:the\s+)?(?:last|previous)\s+(?:confirmed\s+)?command\s+(?:again|once more)[.!]?$/i.test(v)
    || /^(?:请)?(?:再执行|重新执行|再运行|重新运行)(?:刚才|上一条|上一个)(?:已完成的|已确认的)?命令(?:一次)?[。！!]?$/.test(v);
}
export function repeatGrant(task:Task, session:Session, rows:readonly Message[], actor:string, text:string, generation:string|undefined, audience:string): ProtocolRepeatGrant|undefined {
  if(!explicitLastCommandRepeat(text)||!actor||task.workSession!==session.id)return;
  const current=protocolExecution(session,task,generation);
  if(!current)return;
  // Find the last confirmed, frame-bound bash invocation, not a printed
  // pseudo-call or a guessed command from the output text.
  for(let i=rows.length-1;i>=0;i--){
    const m=rows[i],prior=m.protocolExecution;
    if((m.seq||0)<=current.boundary)break;
    if(m.role!=="assistant"||!prior||!sameBinding(prior,current)||prior.revision>=current.revision)continue;
    const matches=(m.calls||[]).filter(c=>confirmedCommand(rows,m,c));
    if(matches.length!==1){if(matches.length) return;continue;}
    const c=matches[0];
    if(redactedArgument(c.arguments))return;
    return {task:task.id,session:session.id,revision:current.revision,cycle:current.cycle,binding:current.binding,generation:current.generation,
      actor,audience:digest(audience),priorSeq:m.seq!,priorCallId:c.id,operation:callKey(c)};
  }
}
export function protocolRepeatAudienceMatches(grant:ProtocolRepeatGrant, audience:string|undefined) {
  return !!audience&&grant.audience===digest(audience);
}
// Only the exact active execution lineage may contribute previous formal
// calls. Reject both a confirmed duplicate and an unconfirmed possible
// effect; a new ID does not make a write safe. Read-only rechecks may use a
// new ID. A real authenticated repeat grant is tied to one prior receipt and
// one new operation, consumed by the durable current-revision call proposal.
export function repairReplaysCall(calls: readonly Call[], rows: readonly Message[], scope:ProtocolExecution|undefined, grant?:ProtocolRepeatGrant): boolean {
  if(!scope)return calls.some(c=>!pureRead.has(c.name))||calls.some(c=>rows.some(m=>m.calls?.some(p=>p.id===c.id)));
  const history: {m:Message;c:Call}[]=[];
  for(const m of rows) if((m.seq||0)>scope.boundary&&m.role==="assistant"&&(!m.protocolExecution||sameLineage(m.protocolExecution,scope))) {
    for(const c of m.calls||[])history.push({m,c});
  }
  let repeatUsed=false;
  for(const call of calls){
    if(history.some(({c})=>c.id===call.id))return true;
    if(pureRead.has(call.name))continue;
    if(history.some(({c})=>c.name===call.name&&redactedArgument(c.arguments)&&possiblySameRedacted(c.arguments,call.arguments)))return true;
    const operation=callKey(call),matches=history.filter(({c})=>callKey(c)===operation);
    if(!matches.length)continue;
    // Unknown/legacy provenance, changed endpoint or an invocation under
    // this authorization remains unsafe to replay.
    if(matches.some(({m})=>!m.protocolExecution||!sameBinding(m.protocolExecution,scope)||m.protocolExecution.revision>=scope.revision))return true;
    const latest=matches.at(-1)!;
    if(repeatUsed||!grant||grant.task!==scope.task||grant.session!==scope.session||grant.revision!==scope.revision||
      grant.cycle!==scope.cycle||grant.binding!==scope.binding||grant.generation!==scope.generation||grant.operation!==operation||
      grant.priorSeq!==latest.m.seq||grant.priorCallId!==latest.c.id||!confirmedCommand(rows,latest.m,latest.c))return true;
    repeatUsed=true;
  }
  return false;
}
