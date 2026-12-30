import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { scopedFramePhase } from "./frame-evidence";
import type { Message, Session } from "./store";
import type { Task } from "./employee";
import type { Proof } from "./delivery-review";

const hash = (value: object) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Source = { session: Session; rows: readonly Readonly<Message>[]; after: number };
type Check = { ref: string };
type Issued = { seq: number; name: string; arguments: Record<string, any>; run: number };
type State = "observed_at" | "invalidated" | "failure" | "unknown";
export type ReceiptState = {state: State; selfProduced?: true};
const passive = new Set(["read", "glob", "grep", "ls", "list_files", "polaris", "workspace_probe", "browser_view"]);
const bookkeeping = new Set(["task_progress", "task_brief", "task_complete", "task_ask_user", "task_wait", "context_budget", "acp_status", "memory_search", "coverage"]);
const excluded = (r: Readonly<Message>) => !!(r.retiredContextReceipt || r.historicalRead || r.privateResultRef || r.skillReplayHash || r.codingGate);
const sameFrame = (root: Session, s: Session, task: Task, after: number) =>
  s.taskId === task.id && (s.id === root.id ? s.id === task.workSession : scopedFramePhase(root, s, true) &&
    ((s.phaseRuns || []).some(run => run.seq > after) || (s.phaseSeq || 0) > after));
const frameRun = (s: Session, seq: number) => s.phaseRuns?.length ? (s.phaseRuns.findLast(r => (r.startMsgSeq || 1) <= seq)?.seq ?? -1) : (s.phaseSeq || 0);

// Exact assigned endpoint and absolute requested path only. Lexical identity
// does not prove inode identity, unchanged bytes, or that a write caused a read.
function fileTarget(s: Session, a: Record<string, any>) {
  const side = s.localAgent ? "client" : "cloud";
  if ((a.target !== undefined && a.target !== side) ||
      (a.clientId !== undefined && a.clientId !== s.clientId) ||
      (a.cwd !== undefined && a.cwd !== s.cwd) || typeof a.path !== "string" || !s.cwd ||
      /[\x00-\x1f]/.test(a.path)) return;
  const windows = s.localPlatform === "windows" || s.localPlatform === "win32" || /^[A-Za-z]:[\\/]/.test(s.cwd);
  const api = windows ? win32 : posix;
  if (!api.isAbsolute(a.path) || a.path.split(windows ? /[/\\]/ : /\//).some((p: string) => p === "..") ||
      api.normalize(a.path) !== a.path) return;
  return a.path;
}
const tabsList = (name:string,args?:Record<string,any>) => name==="browser_tabs"&&!!args&&(args.action===undefined||args.action==="list");
function browserReceipt(row:Readonly<Message>){
  if(!row.text||row.text.length>128*1024)return;
  try{return JSON.parse(row.text);}catch{return;}
}
function humanChanged(row:Readonly<Message>) {
  const receipt=browserReceipt(row);
  return receipt?.pausedByHuman===true||typeof receipt?.humanOperatedNotice==="string";
}
function actualTabsList(row:Readonly<Message>,issue?:Issued) {
  const receipt=issue&&tabsList(issue.name,issue.arguments)&&browserReceipt(row);
  return !!receipt&&Array.isArray(receipt.tabs)&&!row.error&&!receipt.error&&!receipt.viewError&&
    receipt.ok!==false&&!humanChanged(row);
}
function browserObserved(row: Readonly<Message>, issue: Issued) {
  if (!row.text || row.text.length > 128 * 1024) return;
  try {
    const p = JSON.parse(row.text);
    if (!p || typeof p.tab !== "string" || !p.tab || p.viewError || p.error || p.loadingHint ||
        typeof p.snapshotId !== "string" || !p.snapshotId || typeof p.url !== "string" || !/^https?:\/\//i.test(p.url)) return;
    if (issue.name === "browser_act") {
      if (p.ok !== true || p.executed === false || !Array.isArray(issue.arguments.steps) ||
          !issue.arguments.steps.length || p.completed !== issue.arguments.steps.length ||
          !Array.isArray(p.actions)) return;
    }
    return true;
  } catch { return; }
}

/** Compute freshness and provenance once from the current, authorized tool history.
 * An observed receipt alone never proves that a requirement was satisfied. */
export function receiptStates(root: Session, task: Task, boundary: number,
    sources: readonly Source[], proofs: readonly Proof[], checks: readonly Check[] = []) {
  const states = new Map<string, ReceiptState>();
  if (root.id !== task.workSession || root.taskId !== task.id) return states;
  const byRef = new Map(proofs.map(p => [p.ref, p]));
  const currentChecks = new Set(checks.map(c => c.ref));
  for (const { session, rows, after } of sources) {
    if (!sameFrame(root, session, task, boundary)) continue;
    const prefix = session.id === root.id ? "main" : session.id;
    const floor = Math.max(after, session.checkpointSeq || 0, prefix === "main" ? boundary : 0);
    const ordered = rows.filter(r => Number.isSafeInteger(r.seq) && r.seq! > floor).sort((a,b) => a.seq! - b.seq!);
    const calls = new Map<string, Issued | undefined>(), returns = new Map<string, number>();
    const launchIdentities = new Map<string, number>();
    // A repeated ID is ambiguous, not evidence of a second exact call.
    for (const r of ordered) {
      if (excluded(r)) continue;
      if (r.role === "assistant") for (const c of r.calls || []) {
        if (!c.id) continue;
        calls.set(c.id, calls.has(c.id) ? undefined : {seq:r.seq!,name:c.name,arguments:c.arguments,run:frameRun(session,r.seq!)});
      }
      if (r.role === "tool" && r.callId) {
        returns.set(r.callId, (returns.get(r.callId)||0)+1);
        const m=r.commandReceipt;
        if(r.name==="bash"&&m?.running&&typeof m.identity==="string"&&m.identity)
          launchIdentities.set(m.identity,(launchIdentities.get(m.identity)||0)+1);
      }
    }
    let activeState: ReceiptState[] = [];
    // Source-local outstanding tool executions, tracked at their issue and
    // actual terminal row (not by looking ahead at eventual return counts).
    const pending = new Set<string>(), overlapped = new Set<string>(), runningJobs = new Set<string>();
    // Known self-written request paths survive unrelated state barriers. A
    // later readback is still not an independent source even when exact
    // continuous causality cannot be established.
    const writtenTargets=new Set<string>();
    let unboundRunning = false;
    const potentialMutation=(name:string,args?:Record<string,any>)=>!passive.has(name)&&!bookkeeping.has(name)&&!tabsList(name,args);
    const jobs = new Map<string, { job:number; scope:string; seq:number }>();
    let run = -1;
    const invalidate = () => {
      for (const observation of activeState) observation.state = "invalidated";
      activeState = [];
    };
    for (const r of ordered) {
      if (excluded(r)) {
        // No private/retired payload becomes evidence. An uninspectable current
        // effect can still invalidate a state relation; never bridge across it.
        if(r.role==="assistant")for(const c of r.calls||[])if(potentialMutation(c.name,c.arguments))pending.add(c.id);
        if(r.role==="tool" && !bookkeeping.has(r.name||"") ||
            r.role==="assistant" && r.calls?.some(c=>!bookkeeping.has(c.name)))invalidate();
        if(r.commandReceipt?.running)unboundRunning=true;
        continue;
      }
      const seq = r.seq!, ref = prefix + "#" + seq, actualRun = frameRun(session, seq);
      if (actualRun !== run) { invalidate(); jobs.clear(); pending.clear(); overlapped.clear(); runningJobs.clear();unboundRunning=false;run = actualRun; }
      if (r.role === "assistant") {
        const batch=r.calls||[],mutators=batch.filter(c=>potentialMutation(c.name,c.arguments));
        for(const c of batch) {
          const ownJob=c.name==="bash_poll" ? [...jobs].filter(([identity,j])=>runningJobs.has(identity)&&
            j.job===(c.arguments.job_id??c.arguments.jobId)) : [];
          // A poll of exactly one known running job is not an independent
          // concurrent process. Its actual receipt must still match identity.
          const otherJobs=runningJobs.size-(ownJob.length===1?1:0);
          if(pending.size||otherJobs>0||unboundRunning||mutators.some(other=>other!==c))overlapped.add(c.id);
        }
        for(const c of mutators)pending.add(c.id);
        if(mutators.some(c=>!calls.get(c.id)||returns.get(c.id)!==1))invalidate();
      }
      if (r.role === "user" && (r.phaseWork && !r.phaseWork.readOnly || r.taskInput?.answer)) invalidate();
      if (r.role !== "tool" && !(r.role === "user" && r.backgroundJobs?.length)) continue;
      const p = byRef.get(ref);
      const issue = r.role === "tool" && r.callId && returns.get(r.callId) === 1 ? calls.get(r.callId) : undefined;
      const exact = issue && actualRun>=0 && issue.seq < seq && issue.run === actualRun && issue.name === r.name ? issue : undefined;
      const a = exact?.arguments;
      if(exact&&r.callId)pending.delete(r.callId);
      // Exact typed completion may end its own background process, but never
      // another process merely sharing a job number.
      const meta=r.commandReceipt;
      if(exact&&r.name==="bash_poll"&&meta?.identity&&!meta.running&&Number.isInteger(meta.exit)) {
        const known=jobs.get(meta.identity);
        // pollBash authenticates job.session at execution; its terminal receipt
        // has the host boot/job identity and exit, but may omit shell scope.
        // Settlement is not proof of the workspace, check, or causal relation.
        if(known&&known.job===meta.job&&exact.seq>known.seq&&(a?.job_id??a?.jobId)===known.job) {
          const matchedScope=!!meta.scope?.assigned&&known.scope===hash(meta.scope);
          if(meta.scope===undefined||matchedScope) {
            runningJobs.delete(meta.identity);
            jobs.delete(meta.identity);
          }
        }
      }
      if(r.role==="user")for(const outcome of r.backgroundJobs||[]) {
        const known=jobs.get(outcome.identity);
        if(known&&known.job===outcome.id&&Number.isInteger(outcome.exit))runningJobs.delete(outcome.identity);
      }
      const overlaps=!!(r.callId&&overlapped.has(r.callId))||pending.size>0||runningJobs.size>0||unboundRunning;
      if(overlaps)invalidate();
      const proofAllowed = !!p && !p.temporaryStylePatch && !p.offlineSandbox;
      const good = proofAllowed && p.ok && !r.error && !p.navigationError;
      const tool = r.name || (r.backgroundJobs?.length ? "background_result" : "unknown");
      const changedByHuman=tool.startsWith("browser_")&&humanChanged(r),readonlyList=tool==="browser_tabs"&&actualTabsList(r,exact);

      // A later action, even with a failed receipt, may have partially changed
      // state. Unknown tools and concurrent stages cannot establish continuity.
      if (changedByHuman||(!passive.has(tool) && !bookkeeping.has(tool)&&!readonlyList) || !exact && r.role === "tool" && !bookkeeping.has(tool))
        invalidate();
      if (!proofAllowed) {if(meta?.running)unboundRunning=true;continue;}
      const observation: ReceiptState = {state: good ? "unknown" : "failure"};
      states.set(ref, observation);
      if(meta?.running&&(!meta.identity||!Number.isSafeInteger(meta.job)||!meta.scope?.assigned))unboundRunning=true;
      // An in-progress launch is not a failed test. It can be linked to a
      // typed terminal receipt only by its host job identity.
      if (exact && tool==="bash" && !r.error && meta?.running && typeof meta.identity==="string" && Number.isSafeInteger(meta.job) && meta.scope?.assigned) {
        observation.state="unknown";
        if(meta.identity&&launchIdentities.get(meta.identity)===1) {
          jobs.set(meta.identity,{job:meta.job!,scope:hash(meta.scope),seq});
          runningJobs.add(meta.identity);
        } else unboundRunning=true;
        continue;
      }
      if (!good || !exact) continue;
      if (tool === "write" || tool === "edit" || tool === "read") {
        const key = fileTarget(session, exact.arguments);
        if (tool === "read") {
          if (key && writtenTargets.has(key)) observation.selfProduced = true;
        } else {
          if (!key) continue;
          writtenTargets.add(key);
        }
      } else if (tool === "browser_act" || tool === "browser_view" || tool === "browser_tabs") {
        if (!readonlyList && !browserObserved(r, exact)) continue;
      } else if ((tool === "bash" || tool === "bash_poll") && meta && !meta.running && Number.isInteger(meta.exit)) {
        if (meta.exit !== 0) { observation.state = "failure"; continue; }
        if (!currentChecks.has(ref) || !meta.scope?.assigned || overlaps) continue;
      } else continue;
      observation.state = "observed_at";
      activeState.push(observation);
    }
  }
  return states;
}
