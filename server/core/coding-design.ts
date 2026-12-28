import { renderModelText } from "./model-protocol.js";
import { createHash } from "node:crypto";
import type { Message, Session, Store } from "./store";
import type { Redactor } from "./util";
import { checkLabel, passiveInspection, shellLocation, scopeKey, type ShellScope } from "./coding-receipt-scope";

export const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export type Criterion = { id: string; decision: string; acceptance: string; basis: "implementation"|"verification"|"browser"|"artifact"; commit?: string };
export type Design = { revision: number; approach: string; criteria: Criterion[]; format?: "text" };
export type PlannerReconNeeded = { status: "needs_recon"; missing: string; nextRecon: string };
export type ParsedPlannerOutput = { kind: "design"; design: Design } | { kind: "needs_recon"; recon: PlannerReconNeeded };
export type Proof = { ref: string; kind: "implementation"|"verification"|"observation"|"artifact"; scope?: string; subject: string; detail: string; fingerprint: string; pinnedCommit?: string };
type EditHint = { path: string; ref: string; lines: number[]; removed?: string; added?: string };
export type DesignEvidence = { revision: string; implementationKey?: string; proofs: Proof[]; changedPaths?: string[];
  editHints?: EditHint[]; incompletePaths?: true };
export type VerifierAnswer = string | { text: string; extraProofs?: Proof[] };
export type Finding = { id: string; status: "aligned"|"deviation"|"unverified"; note: string; detail?: string; refs: string[]; explicitUnverified?: true };
export type DesignReview = { key: string; planKey: string; findings: Finding[]; implementation: string; implementationKey?: string };

export class PlannerFormatError extends Error {
  constructor(message: string, readonly needsConfirmation = false) { super(message); }
}
function field(v: unknown, label: string) {
  if (typeof v !== "string" || !v.trim()) throw new PlannerFormatError(label + "缺少有效文本");
  return v.trim();
}
const json = (answer: string) => JSON.parse(answer.trim().replace(/^\x60\x60\x60(?:json)?\s*/i,"").replace(/\s*\x60\x60\x60$/,""));
export const PLAN_REQUEST = [
  "作为只读规划器，结合本轮需求、约束和项目实际情况，给主控写一份实现方案。主控负责实现、测试和修复。追问时沿用已查明的事实，说明调整，并给出完整修订版。",
  "按需用 phase_context、task_brief 查看原始需求，用 workspace_probe、polaris、read 核实已有实现。缺少必要仓库或需求原文时，首行写「待探查」，说明缺口与取得信息的方法。新建项目不要求已有仓库。",
  "优先指出可复用或直接修改的实现，选择满足当前需求的最简单完整方案。区分真实输入边界与已验证的内部契约。新增抽象、兼容分支或兜底时，说明具体需求或现有调用依据。只把确有必要的设计限制写成验收约束。",
  "准备好时以「实现方案」为标题，用正文说明具体机制、边界、风险与可观察的验收标准。自由组织内容，可用 Markdown，无需 JSON 或逐项编号。",
  "需要独立审计的检查请单列，用「命令验收：」「浏览器验收：」或「提交验收：」开头，后接检查内容。仅当用户明确指定历史对象时才列提交验收并写出完整 SHA。不要改文件或扩大授权。",
].join("\n");

// Only route explicit headings. A refusal, a question or a broken JSON reply
// must never open the write gate just because the provider returned text.
function heading(line: string) {
  return line.trim().replace(/^#{1,6}\s+|^[-*+]\s+/, "").replace(/[*\x60]/g, "").trim();
}
function textPlan(text: string, revision: number): ParsedPlannerOutput {
  const [first, ...lines] = text.split(/\r?\n/);
  const title = heading(first);
  const missing = /^(?:待探查|needs_recon|\[BLOCKED\])(?:[：:\s]+|(?=[（(])|$)/i.exec(title);
  if (missing) {
    return { kind: "needs_recon", recon: {
      status: "needs_recon",
      missing: field([title.slice(missing[0].length), ...lines].join("\n"), "前置条件缺口"),
      nextRecon: "由主控补齐缺失信息，再在本会话继续规划。",
    }};
  }
  const ready = /^(?:实现方案|实施方案|方案|(?:implementation )?plan)(?:[：:\s（(。—-]+|$)/i.exec(title);
  if (!ready) throw new PlannerFormatError("需要确认上轮回复是否为完整可执行的实现方案", true);
  const body = [first], criteria: Criterion[] = [{
    id: "D1", basis: "implementation", decision: "核对完整实现方案中的机制与边界", acceptance: "实际实现符合方案约束",
  }];
  let fence = "";
  for (const line of lines) {
    const delimiter = /^\s*(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (delimiter) fence = !fence ? delimiter : delimiter === fence ? "" : fence;
    // Preserve the payload verbatim, including wildcards and inline code.
    const check = !fence && /^\s*(?:[-*+]\s+)?(?:\*\*)?(命令|浏览器|提交)验收(?:\*\*)?\s*[：:](?:\*\*)?\s*(.+)$/.exec(line);
    if (!check) { body.push(line); continue; }
    const basis = check[1] === "命令" ? "verification" : check[1] === "浏览器" ? "browser" : "artifact";
    const acceptance = field(check[2],check[1]+"验收");
    const commits = basis === "artifact" ? acceptance.match(/\b(?:[a-f0-9]{40}|[a-f0-9]{64})\b/ig) : [undefined];
    if (!commits) throw new PlannerFormatError("历史对象验收只接受完整提交 SHA");
    for (const commit of commits) criteria.push({
      id: "D" + (criteria.length + 1), basis, decision: check[1] + "验收", acceptance,
      ...(commit && {commit:commit.toLowerCase()}),
    });
  }
  field([title.slice(ready[0].length), ...body.slice(1)].join("\n"), "实现方案");
  return { kind:"design", design:{revision, format:"text", approach:body.join("\n").trim(), criteria} };
}

// Existing sessions can finish a structured reply in flight, including a
// deferred plan. Never interpret incomplete structured data as free text.
function plannerJSON(answer: string) {
  try { return json(answer); }
  catch { throw new PlannerFormatError("回复不是有效的方案 JSON"); }
}
function readDesign(v: any, revision: number): Design {
  const approach = field(v?.approach, "方案说明");
  if (!Array.isArray(v.criteria) || !v.criteria.length) throw new PlannerFormatError("请提供设计与验收依据");
  return {revision,approach,criteria:v.criteria.map((c:any,i:number)=>{
    const basis = c?.basis==="artifact" ? "artifact" : c?.basis==="verification" ? "verification" : c?.basis==="browser" ? "browser" : "implementation";
    const commit = typeof c?.commit==="string" ? c.commit.trim().toLowerCase() : "";
    if (basis==="artifact" && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new PlannerFormatError("历史对象验收只接受完整提交 SHA");
    const id = "D"+(i+1);
    return {id,decision:field(c?.decision,id+" 设计决定"),acceptance:field(c?.acceptance,id+" 验收依据"),basis,...(basis==="artifact" && {commit})};
  })};
}
export function parseDesign(answer: string, revision: number): Design {
  return readDesign(plannerJSON(answer), revision);
}
export function parsePlannerOutput(answer: string, revision: number, pending?: string): ParsedPlannerOutput {
  const text = field(answer, "规划结果");
  if (/^采用上份方案/.test(heading(text))) {
    // A confirmation only attests the previous candidate from this adviser thread.
    // Never promote a two-word release request, an earlier confirmation or a blocker.
    // Ambiguous prose can still be resubmitted with the ordinary full plan title.
    const canonical = (s:string) => heading(s).replace(/[。.!！]$/, "").trim();
    const ack = /^采用上份方案(?:[，,]\s*即[：:]?\s*(.+))?$/.exec(canonical(text));
    if (!pending || !ack || /^(?:待探查|needs_recon|\[BLOCKED\]|采用上份方案)/i.test(heading(pending)) ||
        !/^\s*(?:[-*+]\s+)?(?:\*\*)?(?:命令|浏览器|提交)验收(?:\*\*)?\s*[：:]\s*\S/m.test(pending) ||
        (ack[1] && !canonical(pending).includes(ack[1])))
      throw new PlannerFormatError("尚无可确认的同帧完整方案；请明确给出实现方案或待探查项");
    return textPlan("实现方案\n" + pending, revision);
  }
  if (!/^(?:[\[{]|\x60\x60\x60)/.test(text) || text.startsWith("[BLOCKED]")) return textPlan(text, revision);
  const v = plannerJSON(text);
  if (v && typeof v === "object" && v.status === "needs_recon") {
    return {
      kind: "needs_recon",
      recon: {
        status: "needs_recon",
        missing: field(v.missing, "前置条件缺口"),
        nextRecon: field(v.nextRecon ?? v.next_recon, "下一步探查"),
      },
    };
  }
  return { kind: "design", design: readDesign(v, revision) };
}
export function reconNotice(r: PlannerReconNeeded) {
  return "规划暂缓（前置条件未就位，尚未生成实现方案，不新增授权）\n缺口：" + r.missing + "\n请先完成探查：" + r.nextRecon;
}
export function designNotice(d: Design) {
  if (d.format === "text") return ["实现方案 v" + d.revision + "（不新增授权）", d.approach,
    ...d.criteria.filter(c => c.basis !== "implementation").map(c => c.decision + "：" + c.acceptance)].join("\n");
  return "实现方案 v"+d.revision+"（设计约束，不是步骤，不新增授权）\n"+d.approach+"\n"+d.criteria.map(c=>c.id+" "+c.decision+"；验收："+c.acceptance).join("\n");
}

// The verifier gets no extra filesystem, shell or MCP access. Project only the structure
// of bounded code which an authorized public tool actually read or changed. No raw
// file bodies, credentials, logs, private tool results or machine paths cross models.
function codePath(path: unknown, cwd?: string) {
  if (typeof path !== "string" || !path || path.length > 600) return;
  const p=path.replaceAll("\\","/"), base=cwd?.replaceAll("\\","/").replace(/\/$/,"");
  const rel=(base && p.startsWith(base+"/") ? p.slice(base.length+1) : p).replace(/^\.\//,"");
  if (!/^[\p{L}\p{N}_ ./+@-]+$/u.test(rel) || rel.startsWith("/") || rel.split("/").some(x=>x===".."||x.startsWith(".")||x==="node_modules")
      || /(?:secret|credential|private[-_]?key|token[-_.]?store)/i.test(rel) || !/\.(?:[cm]?[jt]sx?|vue|svelte|rs|go|py|java|kt|cs|[ch](?:pp|xx)?|php|rb|swift|css|scss|html|sql|sh|ya?ml|toml|json)$/i.test(rel)) return;
  return rel;
}
function sketch(raw: string, redact: Redactor) {
  // Positive projection: only declarations/call edges and control keywords. Never
  // send comments, literals, environment values, arbitrarily long tokens or raw lines.
  const s=redact.text(raw.slice(0,24000)).replace(/"([A-Za-z_][\w-]{0,38})"\s*:/g,"$1:").replace(/\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|#[^\n]*|'(?:\\.|[^'\\])*(?:'|$)|"(?:\\.|[^"\\])*(?:"|$)|\x60(?:\\.|[^\x60\\])*(?:\x60|$)/g," ");
  const edges:string[]=[];
  for (const match of s.matchAll(/\b(?:if|while|switch|match)\s*\(\s*!?[a-zA-Z_][\w.]{0,36}(?:\s*(?:===?|!==?|[<>]=?)\s*(?:[a-zA-Z_][\w.]{0,36}|-?\d{1,5}))?\s*\)|\b(?:class|function|fn|def|interface|struct|trait|const|let|var|type|func|impl|import|from|export)\s+[a-zA-Z_$][\w$]{0,62}\b|\b(?:[a-zA-Z_$][\w$]{0,62}\.){0,3}[a-zA-Z_$][\w$]{0,62}(?=\s*\()|\b(?:return|throw|await|if|else|match|yield|transaction|true|false|null)\b|\b[a-zA-Z_][\w]{0,40}\s*[:=<>]+\s*(?:-?\d{1,5}|true|false|null)\b|<[a-zA-Z][\w-]{0,40}(?=[\s/>])/g)) {
    const token=match[0];
    if (!/[A-Za-z0-9_-]{29,}|credential|password|api[_-]?key|secret|bearer|access[_-]?token/i.test(token)) edges.push(token+(/^\s*\(/.test(s.slice(match.index!+token.length))?"()":""));
    if (edges.length>=34) break;
  }
  return edges.join(" ").slice(0,440);
}

const sourceTools = new Set(["write","edit","read"]);
function isCodeStage(row: Readonly<Message>, call?: { name: string; arguments: Record<string, any> }) {
  if (row.role === "user") return row.phaseWork?.phase.name === "code_agent" && !!row.agentPhase;
  if (row.role !== "tool") return false;
  if (row.name === "code_agent") return true;
  return row.name === "delegate" && (row.phaseWork?.phase.name === "code_agent" || call?.arguments?.scene === "coding");
}
function isUiPolishCompletion(row: Readonly<Message>) {
  return (row.role === "user" && row.phaseWork?.phase.name === "ui_polish_agent" && Boolean(row.agentPhase || row.phaseWork.stage)) ||
    (row.role === "tool" && row.name === "ui_polish_agent");
}
type EvidenceWork = {lastMutation: number; changedPaths: Set<string>; sources: Map<string, Map<string,Proof>>; checks: Proof[]; context: Proof[]; artifacts: Map<string,Proof>; boundary: string; unknown: number;
  lines: Map<string,Map<number,string>>; hints: Map<string,EditHint>; incompletePaths?: true };
function evidenceWork(): EvidenceWork {
  return {lastMutation:0,changedPaths:new Set(),sources:new Map(),checks:[],context:[],artifacts:new Map(),boundary:"",unknown:0,lines:new Map(),hints:new Map()};
}
function invalidateChecks(w:EvidenceWork) {
  // Preserve the fact of execution for diagnosis, never its authority over
  // a later revision. Keep the current check list separate from bounded context.
  for(const p of w.checks) w.context.push({...p,kind:"observation",subject:"prior check: "+p.subject,
    fingerprint:hash(["prior",p.fingerprint])});
  w.checks=[];
}
function reset(w:EvidenceWork, ref:string) {w.sources.clear();w.lines.clear();invalidateChecks(w);w.boundary=ref;w.unknown++;}

// A first or wider read adds evidence, not a new implementation. Compare
// overlapping numbered lines locally to detect out-of-band edits. Never
// persist this scratch map or include source text in the verifier request.
function observeLines(w:EvidenceWork, locus:string, tool:string, body:string, raw:string) {
  const lines=w.lines.get(locus) ?? new Map<number,string>();
  let changed=false;
  const rows=(tool==="write"?body:raw).split("\n",1000);
  for (const [i,row] of rows.entries()) {
    const match=tool==="write" ? undefined : row.match(tool==="read" ? /^(\d+)\|(.*)$/ : /^\+\s*(\d+) (.*)$/);
    if (!match && tool!=="write") continue;
    const n=match ? Number(match[1]) : i+1, text=match ? match[2] : row;
    if (tool==="read" && lines.has(n) && lines.get(n)!==text) changed=true;
    lines.set(n,text);
  }
  w.lines.set(locus,lines);
  return changed;
}
function project(w:EvidenceWork,rows:readonly Readonly<Message>[],root:Session,prefix:string,redact:Redactor,stages?:Map<number,()=>void>) {
  const side=root.localAgent?"client":"cloud";
  const binding={side,clientId:root.clientId,cwd:root.cwd||"",windows:root.localPlatform==="windows" || /^[A-Za-z]:[\\/]/.test(root.cwd||"")};
  const workspace=scopeKey(binding,binding.cwd);
  const calls=new Map<string,{name:string;arguments:Record<string,any>}>();
  type Job={id:number; label?:string; scope:ShellScope; generation:number; mutating:boolean};
  const jobs=new Map<string,Job>();
  let generation=0;
  const note=(ref:string,kind:Proof["kind"],subject:string,detail:string,scope:string,extra?:unknown):Proof=>
    ({ref,kind,subject,detail,scope,fingerprint:hash([ref,kind,subject,detail,scope,extra])});
  const finish=(ref:string,job:Job,exit:number|null,err:boolean,identity?:string)=>{
    const detail=(identity?"job "+job.id+" ":"")+"exit="+(exit??"unavailable")+(err?" (error)":"");
    const valid=job.label && Number.isInteger(exit) && job.generation===generation && job.scope.assigned;
    const p=note(ref,valid?"verification":"observation",job.label||"shell process",detail,job.scope.cwd,identity);
    (valid?w.checks:w.context).push(p);
  };
  for (const r of rows) {
    if (!r.seq || r.privateResultRef || r.skillReplayHash || r.codingGate || r.historicalRead) continue;
    if (r.role==="assistant") { for (const c of r.calls||[]) calls.set(c.id,c); continue; }
    const ref=prefix+"#"+r.seq, c=r.callId ? calls.get(r.callId) : undefined;
    if (isCodeStage(r, c)) {
      // A fresh specialist may have modified the same workspace; never reuse previous
      // source proofs across an opaque handoff. Native child receipts can repopulate it.
      if (r.role==="user" ? !r.phaseWork?.readOnly : !(c?.arguments?.readOnly)) {reset(w,ref);generation++;}
      stages?.get(r.seq)?.();
      if (r.role==="user" ? !r.phaseWork?.readOnly : !c?.arguments?.readOnly) w.lastMutation=Math.max(w.lastMutation,r.at||0);
      continue;
    }
    if (isUiPolishCompletion(r)) {
      const stageMutation = stages?.get(r.seq);
      if (stageMutation) {
        stageMutation();
        generation++;
      }
      continue;
    }
    if (r.role==="user" && r.backgroundJobs?.length) {
      for (const j of r.backgroundJobs) {
        const job=jobs.get(j.identity); if (!job || job.id!==j.id) continue;
        if(job.mutating){reset(w,ref);w.lastMutation=Math.max(w.lastMutation,r.at||0);}
        finish(ref+"/job"+j.id,job,j.exit,false,j.identity);jobs.delete(j.identity);
        if (job.mutating) generation++;
      }
      continue;
    }
    if (r.role!=="tool" || !c || c.name!==r.name) continue;
    const a=c.arguments,tool=c.name,raw=r.text||"";
    if (sourceTools.has(tool)) {
      const path=codePath(a.path,root.cwd), write=tool!=="read";
      const assigned=(!a.target || a.target===side) && (!a.clientId || a.clientId===root.clientId) && (!a.cwd || a.cwd===root.cwd);
      const endpoint=workspace;
      const locus=endpoint+":"+path;
      if (write) {
        if (!assigned || !path || r.error || !raw) w.incompletePaths = true;
        w.lastMutation=Math.max(w.lastMutation,r.at||0);
        if(path) { w.sources.delete(locus); w.lines.delete(locus); w.boundary=ref;invalidateChecks(w); }
        else reset(w,ref);
        generation++;
      }
      if (!assigned || !path || r.error || !raw) continue;
      // A later shell command can invalidate the snapshot. Keep only the safe
      // relative path as a hint for a fresh read, never as proof of its contents.
      if (write) {
        w.changedPaths.add(path);
        // Keep edit locations even if later shell work invalidates the source
        // proof. Only project structure from the host's actual diff receipt.
        const rows = tool === "edit" ? raw.split("\n", 1000) : [];
        const ranges: number[] = [];
        let last = -1;
        for (const row of rows) {
          const n = Number(/^[+-]\s*(\d+) /.exec(row)?.[1]);
          if (!Number.isSafeInteger(n) || n < 1) continue;
          if ((n > last + 1 || n < last) && !ranges.includes(n)) ranges.push(n);
          last = n;
          if (ranges.length === 12) break;
        }
        const shape = (sign: string) => sketch(rows.filter(l => l.startsWith(sign) && /^[+-]\s*\d+ /.test(l))
          .map(l => l.replace(/^[+-]\s*\d+ /,"")).join("\n"),redact).slice(0,220) || undefined;
        w.hints.set(path, {path,ref,lines:ranges,removed:shape("-"),added:shape("+")});
      }
      const body=tool==="write" && /^(?:已写入|Successfully wrote)/.test(raw) && typeof a.content==="string" ? a.content
        : tool==="read" ? raw.split("\n",1000).filter(l=>/^\d+\|/.test(l)).map(l=>l.replace(/^\d+\|/,"")).join("\n")
        : tool==="edit" ? raw.split("\n",1000).filter(l=>/^\+\s*\d+ /.test(l)).join("\n") : "";
      if (observeLines(w,locus,tool,body,raw)) {
        w.sources.delete(locus);
        w.boundary=ref;
        w.lastMutation=Math.max(w.lastMutation,r.at||0);
        invalidateChecks(w);
        generation++;
      }
      if (!body) continue;
      const shape=sketch(body,redact); if (!shape) continue;
      const parts=w.sources.get(locus) || new Map<string,Proof>();
      // Re-reading another range in the same file should not erase earlier evidence.
      const key=hash([path,tool==="read"?[a.offset||1,a.limit,a.ranges]:"mutation"]);
      parts.set(key,{ref,kind:"implementation",scope:workspace,subject:locus,detail:shape,fingerprint:hash([ref,locus,body])});
      w.sources.set(locus,parts); continue;
    }
    if (tool==="bash" || tool==="bash_poll") {
      const cmd=typeof a.command==="string"?a.command:"";
      const meta=r.commandReceipt, identity=meta?.identity;
      if(tool==="bash_poll"){
        const job=identity && jobs.get(identity);
        if(!job || job.id!==meta?.job || job.id!==(a.job_id??a.jobId) || meta?.running) continue;
        if(job.mutating){reset(w,ref);w.lastMutation=Math.max(w.lastMutation,r.at||0);}
        finish(ref,job,Number.isInteger(meta?.exit)?meta!.exit!:null,!!r.error,identity||undefined);
        jobs.delete(identity!);if(job.mutating)generation++;
        continue;
      }
      const loc=shellLocation(cmd,binding), scope=meta?.scope || loc.scope;
      // A different side / client / worktree is useful telemetry, never an
      // implicit check of the assigned code. Old rows have no resolved endpoint.
      const matches=scope.workspace===loc.scope.workspace && scope.cwd===loc.scope.cwd && scope.assigned && loc.scope.assigned
        && (a.target===undefined || a.target===side) && (!a.clientId || a.clientId===root.clientId) && (!a.cwd || a.cwd===root.cwd);
      const label=matches?checkLabel(loc.inner):undefined;
      const mutating=!passiveInspection(loc.inner,scope.windows);
      if (mutating) {
        w.lastMutation=Math.max(w.lastMutation,r.at||0);reset(w,ref);generation++;
      }
      const job:Job={id:meta?.job??0,label,scope,generation,mutating};
      if (meta?.running && identity && Number.isSafeInteger(meta.job) && !r.error) jobs.set(identity,job);
      if (!meta?.running && Number.isInteger(meta?.exit)) {
        // Read-only process completion adds nothing by itself. Keep a typed
        // local Git identity separately; neither can satisfy a source criterion.
        if(label || mutating) finish(ref,job,meta!.exit!,!!r.error);
        const obj=meta?.git;
        if (obj && !r.error && /^[a-f0-9]{24}$/.test(obj.workspace) &&
            /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(obj.commit) && obj.commit.length===obj.tree.length && /^[a-f0-9]+$/.test(obj.tree)) {
          const p=note(ref+"/git","artifact",obj.pinned ? "Git pinned commit/tree" : "Git commit/tree",
            "commit="+obj.commit+" tree="+obj.tree,obj.workspace);
          if (obj.pinned) {
            // A pinned object is not a change of HEAD/checkout. Treat it as
            // independent, immutable observation, scoped to this actual repo.
            if (matches && obj.workspace===workspace && meta!.exit===0)
              w.artifacts.set("pin:"+obj.commit,{...p,pinnedCommit:obj.commit});
            continue;
          }
          const previous=w.artifacts.get(obj.workspace);
          if(previous && previous.detail!==p.detail && obj.workspace===workspace) {
            // A passive read can reveal that something outside this transcript
            // changed the assigned checkout. Never bless old reads/tests for it.
            reset(w,ref);generation++;w.lastMutation=Math.max(w.lastMutation,r.at||0);
          }
          w.artifacts.delete(obj.workspace);w.artifacts.set(obj.workspace,p);
        }
      }
      continue;
    }
    if (tool==="mcp") { w.lastMutation=Math.max(w.lastMutation,r.at||0); reset(w,ref);generation++; }
  }
}
function hasUiWorkspaceMutation(rows: readonly Readonly<Message>[], stage: Session): boolean {
  const side = stage.localAgent ? "client" : "cloud";
  const binding = {
    side,
    clientId: stage.clientId,
    cwd: stage.cwd || "",
    windows: stage.localPlatform === "windows" || /^[A-Za-z]:[\\/]/.test(stage.cwd || ""),
  };
  const calls = new Map<string, { name: string; arguments: Record<string, any> }>();
  const mutatingJobs = new Map<string, number>();
  for (const r of rows) {
    if (!r.seq || r.privateResultRef || r.skillReplayHash || r.codingGate || r.historicalRead) continue;
    if (r.role === "assistant") {
      for (const c of r.calls || []) calls.set(c.id, c);
      continue;
    }
    if (r.role === "user" && r.backgroundJobs?.length) {
      for (const j of r.backgroundJobs) {
        if (mutatingJobs.get(j.identity) === j.id) return true;
      }
      continue;
    }
    if (r.role !== "tool" || !r.callId) continue;
    const c = calls.get(r.callId);
    if (!c || c.name !== r.name) continue;
    if ((c.name === "write" || c.name === "edit") && !r.error) return true;
    if (c.name === "bash") {
      const cmd = typeof c.arguments.command === "string" ? c.arguments.command : "";
      const loc = shellLocation(cmd, binding);
      const scope = r.commandReceipt?.scope || loc.scope;
      const mutating = !passiveInspection(loc.inner, scope.windows);
      if (mutating) {
        if (r.commandReceipt?.running && r.commandReceipt.identity && Number.isSafeInteger(r.commandReceipt.job) && !r.error) {
          mutatingJobs.set(r.commandReceipt.identity, r.commandReceipt.job!);
        }
        return true;
      }
    }
    if (c.name === "bash_poll" && r.commandReceipt?.identity && mutatingJobs.get(r.commandReceipt.identity) === r.commandReceipt.job) {
      return true;
    }
  }
  return false;
}

export async function designEvidence(
  store: Store,
  root: Session,
  rows: readonly Readonly<Message>[],
  redact: Redactor,
  pins: ReadonlySet<string> = new Set(),
  opts?: { includeUiMutations?: boolean },
): Promise<DesignEvidence> {
  const w=evidenceWork();
  const stages=new Map<number,()=>void>();
  const callMap=new Map<string,{name:string;arguments:Record<string,any>}>();
  for (const r of rows) if (r.role==="assistant") for (const c of r.calls||[]) callMap.set(c.id,c);
  const codeCandidates=rows.filter(r=>!r.privateResultRef && !r.codingGate && r.seq &&
    isCodeStage(r, r.callId ? callMap.get(r.callId) : undefined)).slice(-4);
  const uiCandidates=opts?.includeUiMutations
    ? rows.filter(r=>!r.privateResultRef && !r.codingGate && r.seq && isUiPolishCompletion(r))
    : [];
  const candidates=[...codeCandidates, ...uiCandidates];
  await Promise.all(candidates.map(async r=>{
    let id=r.phaseWork?.stage;
    if (!id && r.text && r.role==="tool") { try { id=JSON.parse(r.text).phaseSession; } catch { return; } }
    if (!id || !/^[\w-]{1,120}$/.test(id)) return;
    const child=await store.session(id).catch(()=>undefined);
    const allowedRoles = opts?.includeUiMutations ? ["code_agent","ui_polish_agent"] : ["code_agent"];
    if (!child || child.phaseParent!==root.id || child.taskId!==root.taskId || child.ownerId!==root.ownerId || child.employeeId!==root.employeeId || !allowedRoles.includes(child.phaseRole||"")) return;
    const sessionScope=(s:Session)=>scopeKey({side:s.localAgent?"client":"cloud",clientId:s.clientId,cwd:s.cwd||"",
      windows:s.localPlatform==="windows" || /^[A-Za-z]:[\\/]/.test(s.cwd||"")},s.cwd||"");
    if (sessionScope(child)!==sessionScope(root)) return;
    const targetSeq=r.agentPhase?.seq??r.phaseWork?.phase.seq??child.phaseSeq;
    const run=child.phaseRuns?.findLast(x=>x.seq===targetSeq && (!r.callId || !x.callId || x.callId===r.callId));
    if (!run) return;
    const end=child.phaseRuns?.find(x=>x.seq>run.seq)?.startMsgSeq;
    const childRows=(await store.sharedMessages(id)).rows.filter(m=>(m.seq||0)>=(run.startMsgSeq||1) && (!end || (m.seq||0)<end));
    if (child.phaseRole === "ui_polish_agent") {
      // Only invalidate older main checks when UI polish genuinely mutated workspace files/shell
      // (pure UI/MCP forensic reads must not wipe main's passed checks); never cap by .slice(-4)
      // and never skip invalidation on interleaved main+UI mutations.
      if (!hasUiWorkspaceMutation(childRows, child)) return;
      const uiProbe=evidenceWork();
      project(uiProbe,childRows,child,id,redact);
      stages.set(r.seq!,()=>{
        const nonOverlapping = run.startedAt >= w.lastMutation;
        invalidateChecks(w);
        w.boundary=id+"#"+r.seq;
        w.unknown++;
        w.lastMutation=Math.max(w.lastMutation, uiProbe.lastMutation, r.at||0);
        if (nonOverlapping) {
          for (const chk of uiProbe.checks) w.checks.push(chk);
        }
      });
      return;
    }
    stages.set(r.seq!,()=>{
      // Never restore an old child read over a later main/sibling mutation when
      // overlapping native stages finish out of order. Ask for a fresh read instead.
      if (run.startedAt >= w.lastMutation) project(w,childRows,child,id,redact);
    });
  }));
  project(w,rows,root,"main",redact,stages);
  const sources=[...w.sources.values()].flatMap(x=>[...x.values()]);
  // Fingerprint even omitted material so the bounded packet can't hide a changed revision.
  const scope=[root.ownerId,root.taskId,root.id,root.cwd,root.clientId,root.localAgent,root.checkpointSeq,w.boundary,w.unknown];
  const implementationKey=hash(["implementation-v1",...scope]);
  const revision=hash(["scoped-evidence-v2",...scope,sources.map(x=>x.fingerprint)]);
  const artifacts=[...w.artifacts.values()];
  return {revision,implementationKey,changedPaths:[...w.changedPaths].slice(-10),
    ...(w.hints.size && {editHints:[...w.hints.values()].slice(-10).map(h =>
      sources.some(p => p.ref === h.ref) ? h : {path:h.path,ref:h.ref,lines:h.lines})}),
    ...((w.incompletePaths || w.changedPaths.size > 10) && {incompletePaths:true as const}),
    proofs:[...sources.slice(-10),...w.checks.slice(-8),...w.context.slice(-4),
    ...artifacts.filter(p=>!p.pinnedCommit).slice(-3),
    ...artifacts.filter(p=>p.pinnedCommit && pins.has(p.pinnedCommit)).slice(-8)]};
}

export async function verifierRunProofs(store:Store,root:Session,stageId:string,startSeq:number,redact:Redactor):Promise<Proof[]> {
  if (!stageId || !/^[\w-]{1,120}$/.test(stageId)) return [];
  const child=await store.session(stageId).catch(()=>undefined);
  if (!child || child.phaseParent!==root.id || child.taskId!==root.taskId || child.ownerId!==root.ownerId ||
      child.employeeId!==root.employeeId || !child.readOnly ||
      (child.phaseRole!=="planner" && child.phaseRole!=="verifier")) return [];
  const sessionScope=(s:Session)=>scopeKey({side:s.localAgent?"client":"cloud",clientId:s.clientId,cwd:s.cwd||"",
    windows:s.localPlatform==="windows" || /^[A-Za-z]:[\\/]/.test(s.cwd||"")},s.cwd||"");
  if (sessionScope(child)!==sessionScope(root)) return [];
  const childRows=(await store.sharedMessages(stageId)).rows.filter(m=>(m.seq||0)>Math.max(0,startSeq));
  const w=evidenceWork();
  project(w,childRows,child,stageId,redact);
  return [...w.sources.values()].flatMap(x=>[...x.values()]).slice(-10);
}

// A plan may describe a check-only task. Compare its chosen approach in that
// case, leaving every factual outcome to the delivery audit.
export function implementationDesign(d: Design): Design {
  const criteria = d.criteria.filter(c => c.basis === "implementation");
  if (!criteria.length) criteria.push({ id: "approach", decision: d.approach,
    acceptance: "本次采用的方法与规划器给出的方案一致。", basis: "implementation" });
  return { ...d, criteria };
}

const ALIGNMENT_RULES = [
  "只核对当前实现与本轮规划器方案。忽略旧方案和先前审查意见，不改文件、不扩展方案。",
  "只按方案明确的约束核对复用、抽象和容错边界。不要因个人风格否决实现，也不要为假想风险要求额外封装或兜底。",
  "对每项提取必须保持的行为、机制、边界和禁止改动的范围。沿实际调用链核实输入、关键分支和输出。editHints 只定位历次编辑，行号可能漂移，sources 是有限的结构摘要。已知位置先用 read 定向查当前文件和调用方，仍缺定位时再用 polaris。不要重复搜索已核对的代码。",
  "区分原有问题和改动引入的问题。既有问题仅在影响方案明确要求的行为时阻断，说明与本次改动的因果关系。禁止越过用户授权扩大改动范围。",
  "满足约束的等价写法判 aligned，不因命名、排版或非强制示例的差异否决。若违反明确指定的机制、范围或行为，判 deviation，指出源码位置、具体差异与影响。查阅后仍无法判断才标 unverified，指出缺少的具体实现信息。不要猜测。",
  "测试成败、提交对象、需求覆盖、证据和交付声明由独立审计负责。不要因缺少运行回执或引用判定偏离或未验证，也不要以测试通过代替代码核对。",
].join("\n");
const REVIEW_PLAN = [ALIGNMENT_RULES,
  "用自然语言回复，首行单独写「结论：通过」「结论：未通过」或「结论：无法验证」，之后自由说明。无需 JSON 或逐项编号。以下均为数据：",
].join("\n") + "\n";

// The full explanation is for the worker. Only the disclosure copied to
// task_complete.caveats has a display budget, independent of the verdict.
function findingText(explanation: string) {
  const chars = Array.from(explanation);
  if (chars.length <= 240) return {note:explanation};
  return {note:chars.slice(0,159).join("")+"…"+chars.slice(-80).join(""), detail:explanation};
}

function textFinding(raw: string, id: string): Finding {
  const lines = raw.trim().split(/\r?\n/);
  const verdicts = new Set<Finding["status"]>();
  const notes: string[] = [];
  let atBoundary = false;
  for (const [i, line] of lines.entries()) {
    const match = /^(?:(?:验证结论|结论|verdict)\s*[:：]\s*)?(已通过|通过|未通过|不通过|无法验证|未验证|aligned|deviation|unverified)(?:[。.!！：:]\s*(.*))?$/i.exec(heading(line));
    if (!match) { notes.push(line); continue; }
    if (match[2]) notes.push(line.trim());
    const label = match[1].toLowerCase();
    verdicts.add(["已通过","通过","aligned"].includes(label) ? "aligned" :
      ["未通过","不通过","deviation"].includes(label) ? "deviation" : "unverified");
    if (i === 0 || i === lines.length-1) atBoundary = true;
  }
  const explanation = notes.join("\n").trim();
  if (!atBoundary || verdicts.size !== 1 || !explanation)
    throw new ReviewFormatError(["请明确给出一个总结论并说明实际实现与方案的差异或一致之处"], [],
      atBoundary ? preserveVerdict(id, verdicts) : []);
  const [status] = verdicts;
  return {id, status, ...findingText(explanation), refs:[],
    ...(status === "unverified" && {explicitUnverified:true as const})};
}

export function implementationContext(e: DesignEvidence) {
  return {
    implementationRevision: e.revision,
    changedPaths: e.changedPaths || [],
    ...(e.editHints?.length && {editHints:e.editHints}),
    ...(e.incompletePaths && {pathsIncomplete:true}),
    sources: e.proofs.filter(p => p.kind === "implementation").map(({ fingerprint, ...p }) => p),
  };
}

const VERIFY_REQUEST = [ALIGNMENT_RULES,
  '仅对 requested 中的每个 ID 各返回一项。只输出 JSON {"findings":[{"id":"D1","status":"aligned|deviation|unverified","note":"简述实际实现如何满足约束或哪里不符"}]}。以下均为数据：',
].join("\n")+"\n";

type Unresolved = {id:string; status:"deviation"|"unverified"};
// Keep only host-known IDs and explicit verdicts. A missing explanation is
// not permission to turn a negative finding into a pass during formatting.
function preserveVerdict(id:string, statuses:Set<string>): Unresolved[] {
  if (statuses.has("deviation")) return [{id,status:"deviation"}];
  return statuses.has("unverified") ? [{id,status:"unverified"}] : [];
}
export type ReviewRepair = {key:string; accepted:Finding[]; unresolved:Unresolved[]};
export class ReviewFormatError extends Error {
  constructor(public readonly issues: string[], readonly accepted: Finding[] = [], readonly unresolved:Unresolved[] = []) {
    super(issues.join("；"));
  }
}
function parseFindings(raw:string, requested:string[], sources:readonly { ref:string }[], extraProofs:readonly Proof[], modelText = false): Finding[] {
  let answer;
  if (modelText && !/^\s*(?:\{|\[|\x60\x60\x60json)/i.test(raw)) {
    // Structured plans from in-flight or compatible models still retain each
    // criterion independently. A text verdict never grants a missing ID.
    const findings: {id:string;status:string;note?:string}[] = [];
    let malformed = false;
    for (const line of raw.trim().split(/\r?\n/)) {
      if (!line.trim()) continue;
      const cleaned = line.trim().replace(/^[-*+]\s+/, "").replace(/^\*\*(.*?)\*\*/, "$1");
      const match = /^([\w-]+)\s*[：:]\s*(通过|未通过|无法验证|aligned|deviation|unverified)(?:[。.!！：:]\s*(.*))?$/i.exec(cleaned);
      if (!match) {
        malformed = true;
        const negative = /^([\w-]+)\s*[：:]\s*(未通过|无法验证|deviation|unverified)/i.exec(cleaned);
        if (negative) findings.push({id:negative[1],status:["未通过","deviation"].includes(negative[2].toLowerCase()) ? "deviation" : "unverified"});
        continue;
      }
      const verdict = match[2].toLowerCase();
      findings.push({id:match[1],status:verdict === "通过" ? "aligned" : verdict === "未通过" ? "deviation" : verdict === "无法验证" ? "unverified" : verdict,note:match[3]});
    }
    if (malformed) throw new ReviewFormatError(["回复不是有效的逐项判断，不能确认 "+requested.join("、")+" 的结论"], [],
      requested.flatMap(id => preserveVerdict(id,new Set(findings.filter(f=>f.id===id).map(f=>f.status)))));
    answer = {findings};
  } else try { answer=json(raw); } catch { throw new ReviewFormatError(["回复不是有效 JSON，不能确认 "+requested.join("、")+" 的结论"]); }
  if (!Array.isArray(answer?.findings)) throw new ReviewFormatError(["回复缺少验收项目列表，不能确认 "+requested.join("、")+" 的结论"]);
  const norm=(v:unknown)=>typeof v==="string"?v.trim():"";
  const reads = extraProofs.filter(p => p.kind === "implementation").map(p => p.ref);
  const known = new Set([...sources.map(p => p.ref), ...reads]);
  const issues:string[]=[];
  const foreign = answer.findings.some((f:any)=>!requested.includes(norm(f?.id)));
  if (foreign) issues.push("返回了不属于本次方案的验收项");
  const parsed:Finding[]=[], unresolved:Unresolved[]=[];
  for (const id of requested) {
    const label=id+"（实现约束）";
    const matches=answer.findings.filter((x:any)=>norm(x?.id)===id);
    unresolved.push(...preserveVerdict(id,new Set<string>(matches.map((f:any)=>norm(f.status)))));
    if (matches.length!==1) { issues.push(label+(matches.length?"重复出现":"没有返回结论")); continue; }
    const f=matches[0], status=norm(f.status);
    if (!["aligned","deviation","unverified"].includes(status)) {issues.push(label+"没有有效的对齐判断");continue;}
    const explanation = norm(f.note);
    if (!explanation) {issues.push(label+"缺少有效说明");continue;}
    // Older sessions can still supply source links. Keep real links for display
    // only. A missing or unknown link never changes a design judgment.
    const refs = new Set<string>();
    if (Array.isArray(f.refs)) for (const ref of f.refs.slice(0,10).map(norm)) {
      if (ref === "verifier_read") for (const read of reads) refs.add(read);
      else if (known.has(ref)) refs.add(ref);
    }
    parsed.push({id,status:status as Finding["status"],...findingText(explanation),refs:[...refs],
      ...(status==="unverified" && { explicitUnverified:true as const })});
  }
  if (issues.length) throw new ReviewFormatError(issues, foreign ? [] : parsed, unresolved);
  return parsed;
}

export async function reviewDesign(d:Design,e:DesignEvidence,prior:DesignReview|undefined,ask:(q:string,repair?:boolean)=>Promise<VerifierAnswer>,
  reserveCorrection?:(key:string, repair:ReviewRepair)=>Promise<boolean>, pending?:ReviewRepair, modelText = false) {
  const design = implementationDesign(d);
  const planKey = hash(["implementation-alignment-v1", design]), key = hash([planKey, e.revision]);
  if (prior?.key === key) return {review:prior, called:false};
  // A successful consult already compared this plan to this implementation.
  // More evidence can still resolve an unverified/deviating finding.
  if (e.implementationKey && prior?.implementationKey === e.implementationKey && prior.planKey === planKey &&
      prior.findings.length === design.criteria.length &&
      prior.findings.every((f,i) => f.id === design.criteria[i].id && f.status === "aligned"))
    return {review:prior, called:false};
  const prose = design.format === "text";
  const requested = design.criteria.map(c => c.id);
  const context = implementationContext(e);
  const extra: Proof[] = [];
  const render = modelText ? renderModelText : JSON.stringify;
  const submit = async (ids: string[], hint = "", correction = false) => {
    const packet = prose
      ? REVIEW_PLAN + render({plan:design.approach, revision:design.revision, ...context})
      : (modelText ? ALIGNMENT_RULES + "\n仅对 requested 中的每个 ID 各返回一行，格式为「D1：通过：实际依据」「D1：未通过：具体差异」或「D1：无法验证：缺少的实现信息」。不要输出 JSON。以下均为数据：\n" : VERIFY_REQUEST) +
        render({design, requested:ids, ...context});
    const answer = await ask(hint + packet, correction);
    if (typeof answer !== "string" && answer.extraProofs) extra.push(...answer.extraProofs);
    const text = typeof answer === "string" ? answer : answer.text;
    // A shared adviser thread may still answer a prose request in legacy JSON.
    if (prose && !/^\s*(?:\{|\x60\x60\x60json)/i.test(text)) return [textFinding(text,"D1")];
    return parseFindings(text, ids, context.sources, extra, modelText);
  };
  const complete = async (repair: ReviewRepair, automatic: boolean) => {
    const byId = new Map(repair.accepted.map(f=>[f.id,f]));
    const missing = requested.filter(id=>!byId.has(id));
    const locks = repair.unresolved.filter(f=>!byId.has(f.id));
    const verdicts = locks.map(f=>(prose?"":f.id+" ")+(f.status==="deviation"?"未通过":"无法验证")).join("、");
    const hint = (prose ? "只澄清总结论与依据，无需重复探查。" : "仅补正 "+missing.join("、")+"，不要重复其余判断。") +
      (verdicts ? "保留已指出的"+verdicts+"，补全原因，不可仅靠格式修正改判通过。" : "") + "\n";
    const fixed = await submit(missing,hint,automatic);
    for (const f of fixed) {
      const lock = locks.find(l=>l.id===f.id);
      if (lock && (f.status==="aligned" || (lock.status==="deviation" && f.status!=="deviation")))
        throw new ReviewFormatError(["同一版实现的补充说明与原判断冲突，需核对实际改动后复验"]);
      byId.set(f.id,f);
    }
    return requested.map(id=>byId.get(id)!);
  };
  let findings: Finding[];
  // A paused review may be resumed in another process. Preserve accepted
  // findings only for this exact plan and implementation evidence snapshot.
  if (pending?.key === key) findings = await complete(pending,false);
  else try { findings = await submit(requested); }
  catch (err) {
    if (!(err instanceof ReviewFormatError) || !reserveCorrection) throw err;
    const repair = {key,accepted:err.accepted,unresolved:err.unresolved};
    if (!await reserveCorrection(key,repair)) throw err;
    findings = await complete(repair,true);
  }
  return {review:{key, planKey, implementation:e.revision, implementationKey:e.implementationKey, findings}, called:true};
}
