import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { scopedFramePhase } from "./frame-evidence";
import { scopeKey } from "./coding-receipt-scope";
import { receiptDigest } from "./coverage";
import type { Message, Session } from "./store";
import type { Task } from "./employee";
import type { Proof } from "./delivery-review";

export const CAUSAL_CHAIN_VERSION = "causal-index-v1";
const hash = (value: object) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Source = { session: Session; rows: readonly Readonly<Message>[]; after: number; retirement?: string };
type Check = { ref: string; subject: string; detail: string };
type Issued = { seq: number; name: string; arguments: Record<string, any>; run: number };
type State = "observed_at" | "invalidated" | "failure" | "unknown";
type Event = {
  ref: string; tool: string; kind: "action" | "observation" | "process" | "action_observation" | "unknown";
  state: State; rowHash: string; run: number; issued?: number; target?: string;
  result?: string; initial?: "unknown" | "local_edit_diff"; after?: string; relation?: "read_after_write" | "same_tab_observed_later" | "job_completed" | "check_launched_after_edit";
  invalidatedBy?: string; coverage?: string[]; selfProduced?: true;
};
type Candidate = { node: Event; seq: number; workspace?: string };
type CausalCatalogue = {canQuery(p:Proof):boolean;describe(p:Proof):{completeness:string}};
type Ledger = { frame: { revision: number; boundary: number; planRevision: number; checkpoint: number; scope: string; proposal: string };
  events: Event[]; byRef: Map<string, Proof>; catalog: CausalCatalogue };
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
  return hash([s.id, side, s.clientId, s.cwd, a.path]);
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
function browserTarget(s: Session, row: Readonly<Message>, issue: Issued) {
  if (!row.text || row.text.length > 128 * 1024) return;
  try {
    const p = JSON.parse(row.text);
    if (!p || typeof p.tab !== "string" || !p.tab || p.viewError || p.error || p.loadingHint ||
        typeof p.snapshotId !== "string" || !p.snapshotId || typeof p.url !== "string" || !/^https?:\/\//i.test(p.url)) return;
    if (issue.name === "browser_act") {
      if (p.ok !== true || p.executed === false || !Array.isArray(issue.arguments.steps) ||
          !issue.arguments.steps.length || p.completed !== issue.arguments.steps.length ||
          !Array.isArray(p.actions)) return;
      return { key: hash([s.id, p.tab]), sameReceipt: true, exactTab: issue.arguments.tab === p.tab };
    }
    return { key: hash([s.id, p.tab]), sameReceipt: issue.name==="browser_tabs"&&!tabsList(issue.name,issue.arguments), exactTab: issue.arguments.tab === p.tab };
  } catch { return; }
}

/** Pure read-only reconstruction from already durable, frame-filtered host rows.
 * It performs no tool invocation, file read, evidence capture, or acceptance. */
export function buildCausalLedger(root: Session, task: Task, boundary: number, proposal: string, retirement: string | undefined,
    sources: readonly Source[], proofs: readonly Proof[], catalog: CausalCatalogue, checks: readonly Check[]): Ledger {
  const byRef = new Map(proofs.map(p => [p.ref, p]));
  const frame = { revision: task.revision || 0, boundary, planRevision: task.planRevision || 0, checkpoint: root.checkpointSeq || 0,
    scope: hash([CAUSAL_CHAIN_VERSION, root.id, root.taskId, root.employeeId, root.ownerId, root.groupId, root.taskGroupId,
      root.botUserId, root.checkpointSeq, boundary, task.id, task.revision, task.planRevision, retirement,
      sources.map(x=>[x.session.id,x.session.phaseSeq,x.session.phaseCallId,x.after,x.retirement])]), proposal };
  const events: Event[] = [];
  if (root.id !== task.workSession || root.taskId !== task.id) return { frame, events, byRef, catalog };
  const currentChecks = new Map(checks.map(c => [c.ref, c]));
  for (const { session, rows, after } of sources) {
    if (!sameFrame(root, session, task, boundary)) continue;
    const prefix = session.id === root.id ? "main" : session.id;
    const floor = Math.max(after, session.checkpointSeq || 0, prefix === "main" ? boundary : 0);
    const ordered = rows.filter(r => Number.isSafeInteger(r.seq) && r.seq! > floor).slice().sort((a,b) => a.seq! - b.seq!);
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
    let file: Candidate | undefined, tab: Candidate | undefined;
    let activeState: Event[] = [];
    // Source-local outstanding tool executions, tracked at their issue and
    // actual terminal row (not by looking ahead at eventual return counts).
    const pending = new Set<string>(), overlapped = new Set<string>(), runningJobs = new Set<string>();
    // Known self-written request paths survive unrelated state barriers. A
    // later readback is still not an independent source even when exact
    // continuous causality cannot be established.
    const writtenTargets=new Set<string>();
    let unboundRunning = false;
    const potentialMutation=(name:string,args?:Record<string,any>)=>!passive.has(name)&&!bookkeeping.has(name)&&!tabsList(name,args);
    const jobs = new Map<string, { ref:string; job:number; scope:string; seq:number; run:number }>();
    const side=session.localAgent?"client":"cloud";
    const workspace=scopeKey({side,clientId:session.clientId,cwd:session.cwd||"",windows:session.localPlatform==="windows"||session.localPlatform==="win32"||/^[A-Za-z]:[\\/]/.test(session.cwd||"")},session.cwd||"");
    let run = -1, barrier = 0;
    const invalidate = (ref?: string) => {
      file = undefined; tab = undefined;
      for (const event of activeState) if (event.state === "observed_at") {
        event.state = "invalidated"; if (ref) event.invalidatedBy = ref;
      }
      activeState = []; barrier++;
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
      if (r.role === "user" && (r.phaseWork && !r.phaseWork.readOnly || r.taskInput?.answer)) invalidate(byRef.has(ref) ? ref : undefined);
      if (r.role !== "tool" && !(r.role === "user" && r.backgroundJobs?.length)) continue;
      const p = byRef.get(ref);
      const issue = r.role === "tool" && r.callId && returns.get(r.callId) === 1 ? calls.get(r.callId) : undefined;
      const exact = issue && actualRun>=0 && issue.seq < seq && issue.run === actualRun && issue.name === r.name ? issue : undefined;
      const a = exact?.arguments;
      if(exact&&r.callId)pending.delete(r.callId);
      // Exact typed completion may end its own background process, but never
      // another process merely sharing a job number.
      const meta=r.commandReceipt;
      let settledPoll: {job: NonNullable<ReturnType<typeof jobs.get>>; matchedScope:boolean}|undefined;
      if(exact&&r.name==="bash_poll"&&meta?.identity&&!meta.running&&Number.isInteger(meta.exit)) {
        const known=jobs.get(meta.identity);
        // pollBash authenticates job.session at execution; its terminal receipt
        // has the host boot/job identity and exit, but may omit shell scope.
        // Settlement is not proof of the workspace, check, or causal relation.
        if(known&&known.job===meta.job&&exact.seq>known.seq&&(a?.job_id??a?.jobId)===known.job) {
          const matchedScope=!!meta.scope?.assigned&&known.scope===hash(meta.scope);
          if(meta.scope===undefined||matchedScope) {
            settledPoll={job:known,matchedScope};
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
      const proofAllowed = !!p && catalog.canQuery(p) && !p.temporaryStylePatch && !p.offlineSandbox;
      const good = proofAllowed && p!.ok && !r.error && !p!.navigationError;
      const tool = r.name || (r.backgroundJobs?.length ? "background_result" : "unknown");
      const wasFile = file, wasTab = tab;
      const changedByHuman=tool.startsWith("browser_")&&humanChanged(r),readonlyList=tool==="browser_tabs"&&actualTabsList(r,exact);

      const fileWasObserved = wasFile?.node.state==="observed_at";
      const tabWasObserved = wasTab?.node.state==="observed_at";
      // A later action, even with a failed receipt, may have partially changed
      // state. Unknown tools and concurrent stages cannot establish continuity.
      if (changedByHuman||(!passive.has(tool) && !bookkeeping.has(tool)&&!readonlyList) || !exact && r.role === "tool" && !bookkeeping.has(tool))
        invalidate(proofAllowed ? ref : undefined);
      if (!proofAllowed) {if(meta?.running)unboundRunning=true;continue;}
      const event: Event = { ref, tool: p!.tool, kind: "unknown", state: good ? "unknown" : "failure",
        rowHash: hash([frame.scope,ref,receiptDigest(r),r.commandReceipt,r.reviewEvidence,r.backgroundJobs,exact && hash(exact)]),
        run: actualRun, ...(exact && {issued:exact.seq}), ...(p!.covers?.length && {coverage:[...new Set(p!.covers.map(x=>x.id))].slice(0,4)}) };
      events.push(event);
      if(meta?.running&&(!meta.identity||!Number.isSafeInteger(meta.job)||!meta.scope?.assigned))unboundRunning=true;
      // An in-progress launch is not a failed test. It can be linked to a
      // typed terminal receipt only by its host job identity.
      if (exact && tool==="bash" && !r.error && meta?.running && typeof meta.identity==="string" && Number.isSafeInteger(meta.job) && meta.scope?.assigned) {
        event.kind="process"; event.state="unknown";event.result="job_running";
        if(meta.identity&&launchIdentities.get(meta.identity)===1) {
          jobs.set(meta.identity,{ref,job:meta.job!,scope:hash(meta.scope),seq,run:barrier});
          runningJobs.add(meta.identity);
        } else unboundRunning=true;
        continue;
      }
      // Negative receipts are never discarded by a successful retry.
      if (!good && !(exact && meta && !meta.running && Number.isInteger(meta.exit)) &&
          !(r.role==="user" && r.backgroundJobs?.length===1)) { event.result = "failed_or_incomplete"; continue; }
      if (good && a && (tool === "write" || tool === "edit")) {
        event.kind = "action"; event.result = "tool_returned";event.initial="unknown";
        if(tool==="edit" && r.text && /^-\s*\d+ /m.test(r.text) && /^\+\s*\d+ /m.test(r.text) &&
            r.reviewEvidence?.state==="captured" && !r.reviewEvidence.partial &&
            createHash("sha256").update(r.text).digest("hex")===r.reviewEvidence.digest)event.initial="local_edit_diff";
        const key = fileTarget(session, a);
        if (key) { writtenTargets.add(key);event.target = key; event.state = "observed_at"; if(!overlaps)file={node:event,seq,workspace}; activeState.push(event); }
        continue;
      }
      if (a && tool === "read") {
        event.kind = "observation"; event.state = "observed_at"; event.result = "point_in_time";
        const key = fileTarget(session,a);
        if (key) {event.target=key;if(writtenTargets.has(key))event.selfProduced=true;}
        if (!overlaps && key && wasFile && wasFile.node.target===key && fileWasObserved &&
            exact!.seq > wasFile.seq && /^\d+\|/.test(r.text || "")) {
          event.after=wasFile.node.ref; event.relation="read_after_write";
        }
        activeState.push(event); continue;
      }
      if (exact && (tool === "browser_act" || tool === "browser_view" || tool==="browser_tabs")) {
        const observed = browserTarget(session,r,exact);
        event.kind = tool === "browser_act" || tool==="browser_tabs"&&!readonlyList ? "action" : "observation";
        if (observed) {
          event.target=observed.key; event.state="observed_at";
          if(observed.sameReceipt) {
            event.kind="action_observation";event.initial="unknown";event.result="post_action_view_initial_and_effect_unknown";
            if(observed.exactTab&&!overlaps&&!changedByHuman) tab={node:event,seq};
          } else {
            event.result="point_in_time";
            if(!overlaps && !changedByHuman && observed.exactTab && wasTab && wasTab.node.target===observed.key &&
                tabWasObserved && exact.seq>wasTab.seq) {
              event.after=wasTab.node.ref;event.relation="same_tab_observed_later";
            }
          }
          activeState.push(event);
        } else if(readonlyList){
          event.state="observed_at";event.result="point_in_time_tab_list";activeState.push(event);
        }else event.result="no_confirmed_observation";
        continue;
      }
      if (exact && (tool==="bash"||tool==="bash_poll") && meta && !meta.running && Number.isInteger(meta.exit)) {
        event.kind="process"; event.result="exit="+meta.exit;
        if(!good||meta.exit!==0)event.state="failure";
        // This is the *existing* current-workspace check extraction, not an
        // independent proof of test coverage or a new verifier verdict.
        if(good&&meta.exit===0&&currentChecks.has(ref)&&meta.scope?.assigned&&!overlaps) {
          event.state="observed_at";event.result="current_workspace_process_exit=0";
          if(tool==="bash"&&wasFile&&fileWasObserved&&exact.seq>wasFile.seq&&
              wasFile.workspace===meta.scope.workspace&&meta.scope.cwd===meta.scope.workspace) {
            event.after=wasFile.node.ref;event.relation="check_launched_after_edit";
          }
          activeState.push(event);
        }
        if(tool==="bash_poll"&&settledPoll?.matchedScope&&settledPoll.job.run===barrier-1) {
          event.after=settledPoll.job.ref;event.relation="job_completed";
        }
        continue;
      }
      if(r.role==="user"&&r.backgroundJobs?.length===1) {
        const result=r.backgroundJobs[0]!, job=jobs.get(result.identity);
        if(job&&result.id===job.job&&job.seq<seq&&job.run===barrier-1&&Number.isInteger(result.exit)) {
          event.kind="process";event.result="exit="+result.exit;if(result.exit!==0||!good)event.state="failure";event.after=job.ref;event.relation="job_completed";
          jobs.delete(result.identity);
        }
        continue;
      }
      if(exact) event.result="tool_returned_effect_unknown";
    }
  }
  return {frame,events,byRef,catalog};
}

/** Short section-local index. A listed ref is never added to the valid citation
 * set here. Complete observations still use the original #159 READ/FIND path. */
export function causalSection(ledger: Ledger, group: readonly Proof[], preferred: ReadonlySet<string>, criteria: readonly {id:string}[], conclusionDigest: string) {
  const allowed = new Set(group.map(p=>p.ref));
  const entries=ledger.events.filter(e=>allowed.has(e.ref));
  const ranks=(e:Event)=> (preferred.has(e.ref)?8:0)+(e.state==="failure"?5:0)+(e.relation?4:0)+(e.coverage?.length?3:0);
  const chosen=entries.slice().reverse().sort((a,b)=>ranks(b)-ranks(a));
  // Explicitly retain a limited number of counterexamples in the packet.
  // The total negative count discloses any omitted by the advisory size cap.
  const negative=chosen.filter(e=>e.state==="failure").slice(0,3);
  const prioritized=[...new Set([...negative,...chosen])];
  const events: Record<string,unknown>[]=[];
  let chars=0;
  for(const event of prioritized) {
    if(events.length>=12)break;
    const p=ledger.byRef.get(event.ref)!;
    const {after,invalidatedBy,...other}=event;
    const evidence=ledger.catalog.describe(p).completeness;
    const compact={...other,...(after&&allowed.has(after)?{after}:{relation:undefined}),
      ...(invalidatedBy&&allowed.has(invalidatedBy)&&{invalidatedBy}),
      evidence, queryable:p.ok&&!p.navigationError&&["captured","captured_partial","inline"].includes(evidence)};
    const length=JSON.stringify(compact).length;
    if(chars+length>3500)break;
    events.push(compact);chars+=length;
  }
  const report = {version:CAUSAL_CHAIN_VERSION,frame:ledger.frame,
    requirements:criteria.slice(0,12).map(c=>c.id), omittedRequirements:Math.max(0,criteria.length-12),
    total:entries.length,shown:events.length,omitted:entries.length-events.length,
    failures:entries.filter(e=>e.state==="failure").length, frameFailures:ledger.events.filter(e=>e.state==="failure").length, shownFailures:events.filter(e=>e.state==="failure").length,
    proposedConclusion:{digest:conclusionDigest, state:"pending_review", authorRefs:[...preferred].filter(ref=>allowed.has(ref)).slice(0,12),
      omittedAuthorRefs:Math.max(0,[...preferred].filter(ref=>allowed.has(ref)).length-12), relation:"author_citation_not_verified"},
    events,
    instruction:"宿主时序索引，frame 是本次送审范围与版本，不代表所有观察发生于同一需求修订。frameFailures 包括本帧其他段/增量前的负面回执，仅作查漏线索；observed_at 是当时观察，不代表当前状态或验收。invalidated 表示后续动作可能改变状态，仅限制当前状态断言，不抹去当时真实观察、无需重取历史事实；unknown 保留不确定性，后续成功不抹去旧失败；若最新证据已解决旧缺口，不要以历史失败重复要求已完成的工作。issued 为工具调用所在消息序号，不是证据编号；同批无因果先后，未知未返回操作或运行中的后台进程可能改变状态，不建立连续状态关联，专家之间不推断顺序。read_after_write 仅相同请求路径的先后，证明不了文件身份或外部事实；local_edit_diff 仅局部前后差异；check_launched_after_edit 只代表检查发起时间在该修改后。初态或关联不详时应标未确认。同标签页观察及进程退出码不能证明业务效果。proposedConclusion 只是待审原文的作者引用，不是结论已核实。coverage/requirements 只为定位，不证明覆盖。按原始回执 READ/FIND 核对语义、条件、矛盾和全局范围；不得将索引或失败记录作为通过依据。"};
  while (report.events.length && JSON.stringify(report).length>5200) {
    report.events.pop();
    report.shown=report.events.length;report.omitted=report.total-report.shown;
    report.shownFailures=report.events.filter(e=>e.state==="failure").length;
  }
  return report;
}
