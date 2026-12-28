import { createHash } from "node:crypto";
import { buildCodeCheckpointLedger, findDirtyUiObservationSeqs } from "./agent-phase";
import { coverageAnchors, type Coverage } from "./coverage";
import { indexedReceipt } from "./frame-receipt-index";
import { citedSources, isSource, reviewFiles, type CitationField } from "./delivery-evidence";
import { auditCriterion, isSandboxObservation, pageObservation, fileReview, missingFileNote, checkInventory,
  receipts, priorCoverage, type Proof, type HostDeliveryProposal, type ScopeGap } from "./delivery-review";
import { phaseReceiptAliases, requestedMainRefs, type PhaseReceiptAlias } from "./phase-receipt-aliases";
import { framePinnedCommits, scopedFramePhase } from "./frame-evidence";
import { currentCodingDesign, hasCodingDesign, PLAN_DOC_EXT_RE } from "./coding-adviser-gate";
import { designEvidence } from "./coding-design";
import { filterRetiredRows, retiredContext, RETIRED_SESSION_CONTEXT, RETIRED_TASK_HISTORY } from "./retired-task-history";
import { assignmentClosureCurrent, coverageCycle, loadTaskBrief } from "./phase-context";
import { replyBody, replyLengthIssue, replyTarget } from "./review-input";
import { versionText } from "./delivery-versions";
import { partialDigest } from "./partial-delivery";
import { buildCausalLedger } from "./task-causal-chain";
import { checkTaskRequirements } from "./task-requirements";
import { normalizeCompletionCoverage } from "./coverage-submission";
import { buildHostProofSummary, hostProofCurrent, type HostProofSource, type HostProofSummaryV1 } from "./host-proof";
import type { Task } from "./employee";
import { TASK_BRIEF_KIND, type Message, type Session, type Store } from "./store";
import { clip, type Redactor } from "./util";

const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** Repair suggestions are rejection diagnostics, not aliases or proof. */
type CitationRepair={invalid:{ref:string;fields:CitationField[]}[];existingPairs:{id:string;refs:string[];kinds:Record<string,string>}[]};
type ScopeFields={phaseReceiptAliases?:PhaseReceiptAlias[];receiptScopeCurrent?:()=>Promise<boolean>;hostProof?:HostProofSummaryV1};
export type HostGateResult=({hostChecked:true;receiptScopeCurrent:()=>Promise<boolean>;hostProof?:HostProofSummaryV1}&ScopeFields)|
  ({passed:false;basis:"receipts"|"answer";refs:string[];missing:string[];replyLength?:{count:number;limit:number};repeatScope?:string|readonly string[];partialAllowed?:true;citationCandidates?:string[];citationRepair?:CitationRepair}&ScopeFields);

/** Deterministic host validation. It has no model/provider/request interface. */
export class HostDeliveryGate {
  constructor(private store:Store, private session:Session, private signal:AbortSignal, private redact:Redactor) {}
  files(files:Parameters<typeof reviewFiles>[0]) { return reviewFiles(files,this.redact); }
  assertActive(){this.signal.throwIfAborted();}
  /** Before the existing writer, not instead of any live acceptance guard. */
  async awaitPublicationAdmission(){await this.store.beforeDeliveryPublication(this.signal);}
  /** A failed proposal is not authority to republish private or retired bytes. */
  assertRepairBody(task:Task, seq:number, body:string) {
    const s=this.session;
    if(!s.explicitReportBodyV1 || !s.asyncCoordinator || s.phaseRole || s.phaseParent || s.relayComputer || s.novaChecks ||
        s.id!==task.workSession || s.taskId!==task.id || s.employeeId!==task.employeeId ||
        seq<=Math.max(s.checkpointSeq||0,task.cycleBoundarySeq||0) || this.redact.text(body)!==body)
      throw Error("保存的正文已不适用于当前任务或含受保护内容，请另交不含凭据的当前正文。");
  }
  // Archived bytes and structured limits are not exempt from the live
  // credential fence merely because the previous proposal stored them.
  assertRepairMaterial(files:readonly {name:string;data:Buffer}[],caveats?:readonly string[]) {
    this.assertActive();
    if(caveats?.some(s=>this.redact.text(s)!==s)||files.some(f=>this.redact.text(f.name)!==f.name||
        [...this.redact.values].some(secret=>secret&&f.data.includes(Buffer.from(secret)))))
      throw Error("原稿归档附件或限制含有本轮凭据，请明确提交不含凭据的当前材料。");
  }
  preflight(task:Task,rows:readonly Readonly<Message>[],delivery:HostDeliveryProposal,renderedReply?:string){
    return this.check(task,rows,delivery,renderedReply);
  }
  async codingPreflight(task: Task) {
    if (!hasCodingDesign(this.session) || task.workSession !== this.session.id) return;
    const boundary = Math.max(task.cycleBoundarySeq || 0, this.session.checkpointSeq || 0);
    const rows = (await this.store.sharedMessages(this.session.id)).rows.filter(r => (r.seq || 0) > boundary);
    if (!rows.some(r => r.name === "write" || r.name === "edit") ||
        buildCodeCheckpointLedger(rows, this.redact, true).passedChecks.length) return;
    const missing = fileReview(rows, this.session, [], receipts(rows, "main", boundary, new Map(), []))
      .filter(f => !f.use);
    if (missing.length) return missingFileNote(missing, this.redact);
  }

  async check(task: Task, rows: readonly Readonly<Message>[], delivery: HostDeliveryProposal, renderedReply?: string): Promise<HostGateResult> {
    // A model projection can include previous deliveries. Never let those
    // rows back an audit, even if a caller supplies the entire timeline.
    const through = this.session.checkpointSeq;
    const cut = await retiredContext(this.store, this.session.id);
    if (cut?.whole) return { passed: false, basis: "receipts" as const, refs: [], missing: ["当前任务上下文已清理，不能验收旧证据。"] };
    this.signal.throwIfAborted();
    // Local format failures never enter the receipt refusal cache. Once the
    // text fits, the same full evidence and cross-section gate still runs.
    const issue = replyLengthIssue(task, () => renderedReply ?? versionText(delivery.summary,
      replyBody(task, delivery.summary, delivery.body, delivery.evidence), delivery.caveats));
    if (issue) return {
      passed: false, basis: "answer", refs: [], replyLength: issue, repeatScope: "reply-length:" + issue.limit,
      missing: ["回复共 " + issue.count + " 字，超过 " + issue.limit + " 字上限。请将摘要、正文和限制合计压到 " +
        replyTarget(issue.limit) + " 字以内，保留必要事实和限制。仅改回复，不重复查询、推送、写入或更新游标。"],
    };
    const active = filterRetiredRows(rows, cut);
    return await this.evaluate(task, through ? active.filter(m => (m.seq || 0) > through) : active, delivery, cut?.generation);
  }

  private async evaluate(task: Task, rows: readonly Readonly<Message>[], delivery: HostDeliveryProposal, retirement?: string): Promise<HostGateResult> {
    this.signal.throwIfAborted();
    if (task.id !== this.session.taskId || task.workSession !== this.session.id) throw Error("交付上下文已变化");
    const boundary = Math.max(task.cycleBoundarySeq || 0, this.session.checkpointSeq || 0);
    const recent = rows.filter(row => (row.seq ?? 0) > boundary);
    const callPaths = new Map<string, { path: string; readOnly: boolean }>();
    for (const row of recent) {
      if (row.role !== "assistant") continue;
      for (const c of row.calls || []) {
        callPaths.set(c.id, {
          path: typeof c.arguments?.path === "string" ? c.arguments.path.trim() : "",
          readOnly: c.arguments?.readOnly === true,
        });
      }
    }
    const hasSourceMutation = recent.some(m => {
      if (m.error || m.codingGate) return false;
      if (m.phaseWork?.phase.name === "code_agent") return !m.phaseWork.readOnly;
      const meta = m.callId ? callPaths.get(m.callId) : undefined;
      if (m.name === "code_agent") return !meta?.readOnly;
      if (m.name === "write" || m.name === "edit") return !!meta?.path && !PLAN_DOC_EXT_RE.test(meta.path);
      return false;
    });
    const design = hasCodingDesign(this.session)
      ? await currentCodingDesign(this.store, this.session, task, { implementationOnly: true, hasSourceMutation })
      : undefined;
    const plannedChecks = design?.criteria.filter(c => c.basis !== "implementation").map(auditCriterion) || [];
    const browserChecks = plannedChecks.filter(c => c.basis === "browser");
    const requireChecks = !delivery.waived.length && !delivery.caveats?.length;
    const requirePage = requireChecks && browserChecks.length > 0;
    // Review the host observations independently of the verifier's findings.
    // Only checks on the current workspace revision can substantiate a result.
    const coding = !!design || task.workKind === "coding";
    const checkResults = coding
      ? (await designEvidence(this.store, this.session, recent, this.redact, undefined, { includeUiMutations: true })).proofs
          .filter(p => p.kind === "verification").map(({ref, subject, detail}) => ({ref, subject, detail}))
      : [];
    const brief = await loadTaskBrief(this.store, this.session.id);
    const raw = new Map<Proof, string>();
    const proofs = receipts(rows, "main", boundary, raw, delivery.files, framePinnedCommits(task));
    const gaps: string[] = [];
    const prior = priorCoverage(task, rows);
    const scope: (ScopeGap & { source: string; phaseSeq: number; quotes: string[] })[] = [];
    const scopedSources = new Set<string>();
    const mainUpdate = rows.findLast(row => row.role === "tool" && row.name === "task_brief" && !row.error &&
      (row.seq || 0) > boundary && row.coverageRecorded)?.seq;
    const gapFor = (id: string, reason: string, inventory?: Coverage) => {
      const workId = id === "main" && prior.seq && mainUpdate && mainUpdate < prior.seq ? "main" : prior.stages.get(id);
      const phaseSeq = id === "main" ? (mainUpdate || 0) : (prior.stageSeqs.get(id) ?? 0);
      const quotes = prior.supplements.filter(s => s.seq > phaseSeq).map(s => s.text);
      const pending = inventory?.items.filter(x => x.status !== "verified").map(x => x.id);
      // Keep large uninspectable lists and all current/new work fail-closed.
      if (!workId || !quotes.length || (pending && pending.length > 64)) gaps.push(reason);
      else {
        scopedSources.add(id);
        scope.push({ id: workId, reason, items: pending, source: id, phaseSeq, quotes });
      }
    };
    const mainInventory = brief.coverage?.cycle === coverageCycle(task.id, task) ? brief.coverage : undefined;
    const mainIssues: string[] = [];
    if (!mainInventory && mainUpdate)
      gaps.push("缺少主会话本轮核查清单，需核对原始回执");
    if (requireChecks) {
      if (plannedChecks.some(c => c.basis === "verification") &&
          !checkResults.some(r => /^(?:job \d+ )?exit=0$/.test(r.detail)))
        gaps.push("方案中的检查项缺少当前工作区的成功回执。请执行相关检查或如实披露未通过、未核实的部分。");
      for (const c of plannedChecks) {
        if (c.basis === "artifact" && !proofs.some(p => p.ok && p.pinnedGit?.commit === c.commit))
          gaps.push(c.id + " 缺少本轮指定提交 " + c.commit + " 的精确 Git 对象回执。请核实该提交或明确披露缺口。");
      }
    }
    const ledger = buildCodeCheckpointLedger(recent, this.redact, true);
    const readbacks = new Map<string, Proof>();
    const edited = recent.some(m => m.name === "write" || m.name === "edit");
    const pending = edited && (coding || !ledger.passedChecks.length)
      ? fileReview(recent, this.session, delivery.files, proofs, coding ? readbacks : undefined) : [];
    const unverified = ledger.passedChecks.length ? [] : pending;
    const helpers = unverified.filter(f => f.use).slice(-6);
    const scratchUses = new Set(helpers.map(f => f.use!));
    const missingFiles = unverified.filter(f => !helpers.includes(f));
    if (missingFiles.length) gaps.push(missingFileNote(missingFiles, this.redact));
    // A lost or evicted inventory must not silently turn a scoped investigation into an ordinary read.
    const inventories = new Map<string, string>();
    for (const { role, phaseWork: work } of rows) {
      if (role === "user" && work?.stage && work.coverage && work.phase.name !== "ui_polish_agent" &&
          work.phase.seq > boundary && !delivery.waivedStages?.includes(work.stage))
        inventories.set(work.stage, work.id);
    }
    let needsProof = proofs.some(p => p.ok) || ((!!design || proofs.length > 0) && !delivery.waived.length);
    // Fetch independent evidence in parallel, then process it in ledger order for deterministic prompts.
    const relevant = brief.phases.filter(phase => {
      if (phase.seq <= boundary) return false;
      // External CLI calls have a main-session receipt and no child session.
      // A synthetic ledger id alone never counts as proof.
      if (phase.role !== "code_agent" || !this.session.codingCli || !phase.callId ||
          phase.phaseSession !== "cli:" + this.session.codingCli + ":" + phase.callId) return true;
      const issued = rows.some(m => m.seq === phase.seq && m.role === "assistant" &&
        m.calls?.some(c => c.id === phase.callId && c.name === phase.role));
      const result = rows.find(m => m.agentPhase?.seq === phase.seq && m.agentPhase.name === phase.role &&
        m.callId === phase.callId && m.role === "tool" && m.name === phase.role && (m.seq || 0) > phase.seq);
      if (!issued || !result || !proofs.some(p => p.ref === "main#" + result.seq && (phase.status !== "completed" || p.ok)))
        gaps.push("外部编码 CLI 缺少可核实的本轮调用或结果回执。请核对工作区，不得重复提交。");
      return false;
    });
    const entries = await Promise.all(relevant.map(async phase => {
      const stage = await this.store.session(phase.phaseSession).catch(() => undefined);
      if (!stage || !scopedFramePhase(this.session,stage,true) || stage.taskId !== task.id || stage.phaseRole !== phase.role) return;
      const firstRun = stage.phaseRuns?.find(run => run.seq > boundary);
      if (boundary && !firstRun && (stage.phaseSeq || 0) <= boundary) return;
      // Filter and fence against the same history generation. Re-read the
      // generation before calling the model and again before using its verdict.
      const [cut, messages, saved] = await Promise.all([retiredContext(this.store, stage.id),
        this.store.sharedMessages(stage.id), loadTaskBrief(this.store, stage.id)]);
      if (cut?.whole) return;
      const stageRows = filterRetiredRows(messages.rows, cut);
      const stageProofs = receipts(stageRows, stage.id, Math.max((firstRun?.startMsgSeq || 1) - 1, stage.checkpointSeq || 0), raw, delivery.files, undefined);
      const coverage = saved.coverage?.cycle === coverageCycle(stage.taskId, task) ? saved.coverage : undefined;
      return { stage, phase, stageProofs, coverage, stageRows, sourceCut: cut?.generation };
    }));
    const imported = new Set(mainInventory?.items.flatMap(i => coverageAnchors(i).flatMap(a=>a.ref?[a.ref]:[])));
    const shared = new Map<string, Readonly<Message>>();
    const dirtyUiPatchRefs = new Set<string>();
    const sandboxUiRefs = new Set<string>();
    const assignmentClosures: {stage:Session;phase:(typeof brief.phases)[number];coverage:Coverage}[]=[];
    for (const [index, entry] of entries.entries()) {
      if (!entry) {
        const rel = relevant[index];
        if (rel.role !== "ui_polish_agent" && !delivery.waivedStages?.includes(rel.phaseSession))
          gaps.push(rel.phaseSession + " 缺少可核实的本轮专家会话");
        continue;
      }
      const { stage, phase, stageProofs, coverage } = entry;
      const waived = delivery.waivedStages?.includes(phase.phaseSession);
      const { dirtyPatchSeqs, sandboxSeqs } = findDirtyUiObservationSeqs(entry.stageRows);
      for (const seq of dirtyPatchSeqs) dirtyUiPatchRefs.add(stage.id + "#" + seq);
      for (const seq of sandboxSeqs) sandboxUiRefs.add(stage.id + "#" + seq);

      if (phase.role === "ui_polish_agent") {
        // UI polish closes its own internal loop: import its clean live observations and raw proofs
        // for whole-task audit without enforcing phase-level verificationStatus/unmetChecks/coverage gates.
        if (imported.size && !waived && !stage.turnInProgress &&
            stage.phaseSeq === phase.seq && stage.phaseCallId === phase.callId) {
          for (const row of entry.stageRows) {
            if (!row.seq || dirtyPatchSeqs.has(row.seq) || sandboxSeqs.has(row.seq) || !indexedReceipt(row)) continue;
            const ref = stage.id + "#" + row.seq;
            if (imported.has(ref)) shared.set(ref, row);
          }
        }
        inventories.delete(stage.id);
        if (!waived) proofs.push(...stageProofs);
        continue;
      }

      if (imported.size && !waived && phase.role === "browser_agent" && phase.status === "completed" &&
          !phase.checkpointed && phase.verificationStatus !== "unverified" && !stage.turnInProgress &&
          stage.phaseSeq === phase.seq && stage.phaseCallId === phase.callId) {
        for (const row of entry.stageRows) {
          if (row.seq && (dirtyPatchSeqs.has(row.seq) || sandboxSeqs.has(row.seq))) continue;
          const ref = stage.id + "#" + row.seq;
          if (imported.has(ref)) shared.set(ref, row);
        }
      }
      const issues: string[] = [];
      if (!waived) {
        needsProof = true;
        if (phase.status === "completed" && !stageProofs.some(p => p.ok))
          issues.push(stage.id + " 缺少本轮成功执行回执，不能仅凭专家自述交付");
        if (prior.stages.has(stage.id) && (phase.status !== "completed" || phase.checkpointed || phase.verificationStatus === "unverified"))
          issues.push(clip(phase.taskSummary, 180) + " " + phase.status + " " + (phase.unmetChecks || []).join("、"));
      }
      if (coverage) inventories.delete(stage.id);
      const assignmentSettled = !!coverage && !waived &&
        await assignmentClosureCurrent(this.store,this.session,task,stage,phase,coverage,mainInventory);
      if(assignmentSettled&&coverage)assignmentClosures.push({stage,phase,coverage});
      const summary = coverage && checkInventory(coverage, stage.id, clip(phase.taskSummary, 80), stageProofs, waived ? [] : issues,
        entry.stageRows,undefined,assignmentSettled?true:undefined);
      if (!waived && issues.length && !inventories.has(stage.id)) gapFor(stage.id, issues.join("；"), coverage);
      proofs.push(...stageProofs);

    }
    if(!coding) for(const row of recent) {
      const ref="main#"+row.seq;
      if(imported.has(ref) && indexedReceipt(row)) shared.set(ref,row);
    }
    const mainCoverage = mainInventory && checkInventory(mainInventory, "main", "主会话", proofs, mainIssues, rows, shared);
    if (mainIssues.length) gapFor("main", mainIssues.join("；"), mainInventory);
    // An inconclusive search never becomes a positive fact. Its source, scope,
    // optionality and disclosure need independent review against the actual goal.
    const limits = (source: string, coverage?: Coverage) => (coverage?.items || []).flatMap(i =>
      i.status === "unconfirmed" ? [{ id: i.id, ref: i.ref || source + "#" + i.seq, quote: i.evidence, reason: i.reason }] : []);
    const unresolved = [...limits("main", mainInventory), ...entries.flatMap(e =>
      e && e.phase.role !== "ui_polish_agent" && !delivery.waivedStages?.includes(e.stage.id) ? limits(e.stage.id, e.coverage) : [])]
      .map((item, i) => ({ ...item, key: "U" + (i + 1) }));
    if (unresolved.length && (design || task.workKind === "coding" || !this.session.asyncCoordinator))
      gaps.push("编码和完整验收不能以扩展调查未确认代替");
    const limitRefs = new Set(unresolved.map(u => u.ref));
    for (const [id, workId] of inventories) {
      const work = rows.find(m => m.phaseWork?.stage === id)?.phaseWork;
      gapFor(id, workId + " " + (work?.scope || "") + " 中断或缺少本轮核查清单，需核对原始回执");
    }
    const excludedPageRefs = new Set<string>([...dirtyUiPatchRefs, ...sandboxUiRefs]);
    for (const proof of proofs) {
      if (dirtyUiPatchRefs.has(proof.ref)) proof.temporaryStylePatch = true;
      if (sandboxUiRefs.has(proof.ref) || /^(?:browser_|ui_)/.test(proof.tool) && isSandboxObservation(proof, raw)) proof.offlineSandbox = true;
    }
    const pageRefs = new Set<string>();
    const lastEdit = (messages: readonly Readonly<Message>[]) => messages.findLast(r =>
      r.role === "tool" && (r.name === "edit" || r.name === "write") && !r.error && !r.codingGate)?.seq || 0;
    const mainLastEdit = lastEdit(recent);
    const stageEditInfo = new Map<string, { childEditSeq: number; launchSeq: number; completionSeq: number }>();
    for (const entry of entries) {
      if (!entry || delivery.waivedStages?.includes(entry.stage.id)) continue;
      const childEditSeq = lastEdit(entry.stageRows);
      if (!childEditSeq) continue;
      const editRun = entry.stage.phaseRuns?.findLast(run => (run.startMsgSeq ?? 1) <= childEditSeq);
      const launchSeq = editRun?.seq ?? entry.stage.phaseSeq ?? entry.phase.seq;
      if (launchSeq <= boundary) continue;
      const completionSeq = recent.findLast(m =>
        (m.role === "user" && m.phaseWork?.stage === entry.stage.id && m.phaseWork.phase.seq === launchSeq) ||
        (m.role === "tool" && m.agentPhase?.seq === launchSeq && m.name === entry.phase.role)
      )?.seq ?? launchSeq;
      stageEditInfo.set(entry.stage.id, { childEditSeq, launchSeq, completionSeq });
    }
    const maxStageCompletionSeq = Math.max(0, ...[...stageEditInfo.values()].map(v => v.completionSeq));
    const changedAt = browserChecks.length ? Math.max(boundary, mainLastEdit, maxStageCompletionSeq) : 0;
    const collectPages = (items: Proof[], after: number) => {
      for (const p of items) if (Number(p.ref.split("#")[1]) > after && pageObservation(p, raw, excludedPageRefs)) pageRefs.add(p.ref);
    };
    if (browserChecks.length) collectPages(proofs.filter(p => p.ref.startsWith("main#")), changedAt);
    for (const entry of entries) {
      if (!entry) continue;
      const completed = entry.phase.status === "completed" && !entry.phase.checkpointed && entry.phase.verificationStatus !== "unverified";
      const pageEligible = entry.phase.role === "ui_polish_agent"
        ? !entry.stage.turnInProgress
        : entry.phase.role === "browser_agent" && completed;
      if (!browserChecks.length || !pageEligible || delivery.waivedStages?.includes(entry.stage.id)) continue;
      // Causal barrier: a child observation is only provably post-edit when its run started
      // strictly after all main edits AND strictly after all OTHER mutating child stages finished,
      // and the observation seq is strictly after this child stage's own latest edit.
      const otherStagesCompletion = Math.max(
        0,
        ...[...stageEditInfo.entries()].filter(([id]) => id !== entry.stage.id).map(([, info]) => info.completionSeq),
      );
      const externalBarrier = Math.max(boundary, mainLastEdit, otherStagesCompletion);
      const runs = entry.stage.phaseRuns;
      const first = runs?.find(run => run.seq > externalBarrier);
      if (runs?.length ? !first : (entry.stage.phaseSeq ?? entry.phase.seq) <= externalBarrier) continue;
      collectPages(entry.stageProofs, Math.max((first?.startMsgSeq ?? 1) - 1, lastEdit(entry.stageRows)));
    }
    if (requirePage && !pageRefs.size)
      gaps.push(browserChecks.map(c=>c.id).join("、")+" 缺少本轮改动后的浏览器实测回执。请在目标页面核对实际结果，或如实披露未核实项。");
    if (scope.length) needsProof = true;
    // No verdict can meet the receipt requirement in this state. Preserve
    // answer-only tasks, explicit waivers and scope adjudication.
    if (needsProof && !scope.length && !delivery.waived.length && !delivery.waivedStages?.length &&
        !delivery.prospectivePartial && proofs.length && !proofs.some(p => p.ok)) {
      const refs = proofs.slice(-4).map(p => p.ref + " (" + p.tool + ")").join("、");
      gaps.push("本轮没有可引用的成功执行回执。请核对失败或未完成的操作并补充有效结果：" + refs);
    }
    const taskFence = (t: Task) => digest([t.id,t.workSession,t.status,t.revision,t.planRevision,t.runSeq,t.cycleBoundarySeq,
      t.supplementPending,t.lastSupplement,t.text,t.answer,t.owner,t.group,t.approvedPartial,t.approvedActions,t.attachments?.files]);
    const expectedTask = taskFence(task);
    const persistedTask = await this.store.employeeTask(task.id);
    // Independent evidence checks may inspect a detached task projection. Its
    // local fence and the durable task fence are distinct snapshots; neither
    // may change while the review is in flight.
    const expectedPersisted = persistedTask && taskFence(persistedTask.task);
    const authoredMainRefs = requestedMainRefs([delivery.evidence, delivery.body, delivery.summary,
      ...delivery.files.flatMap(f => f.report || f.text ? [f.report || f.text!] : []), ...(delivery.caveats || [])]);
    const phaseRefs = await phaseReceiptAliases(this.store,this.session,boundary,recent,entries,
      proofs.filter(p=>!scopedSources.has(p.ref.split("#")[0])),raw,authoredMainRefs,delivery.waivedStages);
    const aliasMetadata = phaseRefs.mappings.length ? {phaseReceiptAliases:phaseRefs.mappings} : {};
    // Ordinary successful main receipts and completed job links keep their
    // original strict meaning. A phase projection never becomes a receipt.
    const mainSources = new Set(proofs.filter(isSource).flatMap(p=>[p.ref,...(p.completedFor||[])]));
    const invalidMain = [...authoredMainRefs].filter(n=>!mainSources.has("main#"+n)&&!phaseRefs.aliases.has("main#"+n));
    // The existing current-frame selection is the full authority. No model
    // session, READ/FIND, review cache or prior PASS participates.
    const allowedProofs = proofs.filter(p=>!scopedSources.has(p.ref.split("#")[0]) &&
      !delivery.waivedStages?.includes(p.ref.split("#")[0])&&!p.temporaryStylePatch&&!p.offlineSandbox);
    const sources:(HostProofSource & {coverage?:Coverage})[] = [{session:this.session,rows:recent,after:boundary,retirement,coverage:mainInventory}];
    for(const entry of entries) {
      if(!entry || scopedSources.has(entry.stage.id) || delivery.waivedStages?.includes(entry.stage.id)) continue;
      const first=entry.stage.phaseRuns?.find(run=>run.seq>boundary);
      sources.push({session:entry.stage,rows:entry.stageRows,after:Math.max((first?.startMsgSeq||1)-1,entry.stage.checkpointSeq||0),retirement:entry.sourceCut,coverage:entry.coverage});
    }
    const eligibleRefs = new Set(allowedProofs.filter(p=>isSource(p)&&!p.navigationError).map(p=>p.ref));
    const causal=buildCausalLedger(this.session,task,boundary,partialDigest(delivery.body),retirement,sources,allowedProofs,
      {canQuery:p=>allowedProofs.includes(p),describe:()=>({completeness:"inline"})},checkResults);
    const invalidatedRefs=new Set(causal.events.filter(event=>event.state==="invalidated").map(event=>event.ref));
    // A read of an explicitly linked self-written file is an actual local
    // observation, not an independent source for a research-topic result.
    // Use the already computed exact relation; never infer from a path name.
    const selfProducedRefs=new Set(causal.events.filter(event=>event.relation==="read_after_write"||event.selfProduced===true).map(event=>event.ref));
    // Successful model-authored JS/shell/tool outputs are real execution
    // records, but cannot be promoted into native source truth or typed proof.
    const outputRefs=new Set(allowedProofs.filter(p=>eligibleRefs.has(p.ref)&&["browser_eval","bash","bash_poll","mcp"].includes(p.tool)).map(p=>p.ref));
    const submission=normalizeCompletionCoverage(delivery.coverage,value=>this.redact.text(value))?.map(link=>{
      // Reuse only a projection already authenticated from this delivery's
      // explicit report/evidence citations. Do not add coverage refs to the
      // alias search or hard gate, infer a source, or replace the quotation.
      const ref=link.ref&&phaseRefs.aliases.get(link.ref);
      const canonical=ref?{...link,ref}:link;
      return canonical===link||this.redact.text(JSON.stringify(canonical))===JSON.stringify(canonical)?canonical:link;
    });
    const requirement = await checkTaskRequirements(this.store,this.session,task,sources.map(source=>({...source,
      invalidatedRefs,selfProducedRefs,toolOutputRefs:new Set([...outputRefs].filter(ref=>ref.startsWith((source.session.id===this.session.id?"main":source.session.id)+"#"))),
      allowedRefs:new Set([...eligibleRefs].filter(ref=>ref.startsWith((source.session.id===this.session.id?"main":source.session.id)+"#")))})),
      submission);
    let hostProof:HostProofSummaryV1|undefined;
    const readCurrentSources = async () => {
      this.signal.throwIfAborted();
      if (taskFence(task) !== expectedTask || !await phaseRefs.current() || !await requirement.current() ||
          (hostProof && !await hostProofCurrent(this.store,hostProof,task,this.redact,this.signal))) return false;
      const record = await this.store.employeeTask(task.id);
      if (record?.employee !== persistedTask?.employee ||
          (record && taskFence(record.task)) !== expectedPersisted) return false;
      const cuts = await Promise.all([retiredContext(this.store, this.session.id),
        ...entries.map(entry => entry && retiredContext(this.store, entry.stage.id))]);
      if(cuts[0]?.generation !== retirement || !entries.every((entry,i)=>!entry || cuts[i+1]?.generation===entry.sourceCut)) return false;
      const live=await this.store.session(this.session.id).catch(()=>undefined);
      if(!live || live.taskId!==this.session.taskId || live.ownerId!==this.session.ownerId || live.employeeId!==this.session.employeeId ||
        live.groupId!==this.session.groupId || live.taskGroupId!==this.session.taskGroupId || live.botUserId!==this.session.botUserId) return false;
      const current=await Promise.all(entries.map(entry=>entry&&this.store.session(entry.stage.id).catch(()=>undefined)));
      if(!entries.every((entry,i)=>!entry || !!current[i] && scopedFramePhase(live,current[i]!,true) &&
        current[i]!.phaseRole===entry.stage.phaseRole && current[i]!.phaseSeq===entry.stage.phaseSeq &&
        current[i]!.phaseCallId===entry.stage.phaseCallId))return false;
      for(const closed of assignmentClosures)if(!await assignmentClosureCurrent(this.store,this.session,task,
        closed.stage,closed.phase,closed.coverage,mainInventory))return false;
      this.signal.throwIfAborted();
      return true;
    };
    // Each check remains live. Only the existing final writer transaction
    // may service repeated exact frame metadata from one read instant.
    // Other authorization, requirement, receipt and archive queries are
    // unchanged. No preflight success is reused as the commit decision.
    const sessionIds=[this.session.id,...entries.flatMap(e=>e?[e.stage.id]:[])];
    const currentSources=()=>this.store.withDeliveryCommitFrameRead({
      sessions:sessionIds,taskId:task.id,objects:[
        {kind:RETIRED_TASK_HISTORY,id:task.id},
        ...(this.session.employeeId?[{kind:"employee",id:this.session.employeeId}]:[]),
        ...sessionIds.flatMap(id=>[{kind:RETIRED_SESSION_CONTEXT,id},{kind:TASK_BRIEF_KIND,id}])
      ]
    },readCurrentSources);
    const changedContext = () => ({ passed: false as const, basis: "receipts" as const, refs: [], receiptScopeCurrent: currentSources,
      missing: ["当前任务上下文已变化，请从本帧重新验收。"] });
    if (!(await currentSources())) return changedContext();
    // A candidate is not itself a failed requirement, and must not be
    // counted as a second gap. The broad fallback remains a read-only hint.
    const citationCandidates=invalidMain.length?allowedProofs.filter(p=>isSource(p)&&!p.navigationError).slice(-8).map(p=>p.ref):[];
    const preCitationGaps=gaps.length;
    const legacyMainGaps=invalidMain.slice(0,12).map(n=>"无效或不属于本帧原始证据的回执：main#"+n+"（m"+String(n).padStart(5,"0")+"）");
    if(invalidMain.length>12)legacyMainGaps.push("另有 "+(invalidMain.length-12)+" 个无效主会话引用。");
    if(citationCandidates.length)legacyMainGaps.push("可查核原始回执候选："+citationCandidates.join("、")+"。先核对内容，不能直接当作替代证据；勿重跑已有操作。");
    // Incomplete scope, unresolved observations and bad citations cannot be
    // converted to acceptance by report prose or a disabled legacy setting.
    gaps.push(...scope.map(g=>g.reason),...unresolved.map(u=>u.id+"："+u.reason));
    if(needsProof&&!allowedProofs.some(p=>p.ok)&&!delivery.prospectivePartial&&!delivery.waived.length)
      gaps.push("当前任务帧没有成功执行的回执。");
    const nonCitationGaps=gaps.length;
    const invalid=new Set<string>(),invalidFields=new Map<string,Set<CitationField>>();
    const citationValidation={summary:delivery.summary,invalid,invalidFields,invalidOverflow:false};
    citedSources(allowedProofs,delivery.evidence,
      [delivery.body,...delivery.files.flatMap(f=>f.report||f.text?[f.report||f.text!]:[]),...(delivery.caveats||[])].join("\n"),
      citationValidation,phaseRefs.aliases);
    // Preserve the previous failure-scope identity exactly, independent of
    // displayed deduplication and moved candidate hints: a new genuine
    // source resets the existing repeat streak, just as before. Merely
    // changing wording/formatting here does not reset it.
    const repeatScope=invalid.size||invalidMain.length?[...new Set([
      ...gaps.slice(0,preCitationGaps),...legacyMainGaps,...gaps.slice(preCitationGaps),
      ...[...invalid].map(ref=>"无效或不属于本帧的回执："+ref),...requirement.gaps])]:undefined;
    // The two existing validators may describe the exact same explicit main
    // citation. Preserve their union, coalescing only that known identity;
    // grouped/ambiguous references still receive their own rejection.
    const diagnosedMain=new Set<number>();
    for(const ref of invalid){
      const n=[...requestedMainRefs([ref])];
      if(n.length===1&&invalidMain.includes(n[0])){
        if(!diagnosedMain.has(n[0]))gaps.push("无效或不属于本帧原始证据的回执：main#"+n[0]+"（m"+String(n[0]).padStart(5,"0")+"）");
        diagnosedMain.add(n[0]);
      }else gaps.push("无效或不属于本帧的回执："+ref);
    }
    for(const n of invalidMain.slice(0,12))if(!diagnosedMain.has(n))
      gaps.push("无效或不属于本帧原始证据的回执：main#"+n+"（m"+String(n).padStart(5,"0")+"）");
    if(invalidMain.length>12)gaps.push("另有 "+(invalidMain.length-12)+" 个无效主会话引用。");
    if(citationValidation.invalidOverflow)gaps.push("还有未逐一显示的无效引用（最多显示12条），请核对全部引用。");
    // These are *already validated* same-claim original associations from
    // this very proposal, not guesses from a neighbouring tool receipt.
    // Keep actual non-citation gaps on the ordinary retry path.
    const pureCitation=!nonCitationGaps&&!requirement.gaps.length&&invalid.size>0&&!citationValidation.invalidOverflow;
    const existingPairs=pureCitation?Object.entries(requirement.reportClaimRefs).slice(0,16).flatMap(([id,refs])=>{
      const kinds=requirement.reportEvidenceKinds[id]||{};
      // A genuine native point-in-time observation remains an observed
      // original even after navigation (the evaluator already distinguishes
      // fresh typed checks). Do not imply present state or semantic truth.
      const safe=refs.filter(ref=>eligibleRefs.has(ref)&&!selfProducedRefs.has(ref)&&!!kinds[ref]&&kinds[ref]!=="typed_mismatch"&&
        (!invalidatedRefs.has(ref)||kinds[ref]==="native_observation")).slice(0,4);
      return safe.length&&id.length<=120&&this.redact.text(id)===id?[{id,refs:safe,kinds:Object.fromEntries(safe.map(ref=>[ref,kinds[ref]]))}]:[];
    }):[];
    const citationRepair:CitationRepair|undefined=pureCitation&&
      invalidMain.length<=12&&invalidMain.every(n=>diagnosedMain.has(n))&&existingPairs.length&&
      [...invalid].every(ref=>invalidFields.get(ref)?.size&&this.redact.text(ref)===ref&&
        /^(?:m[0-9]{5,10}|main#[0-9]{1,10}|main[ \t]+m[0-9]{1,10}|[a-fA-F0-9]{32}(?:#[0-9]{1,10}|[ \t]+m[0-9]{1,10}))$/.test(ref))
      ? {invalid:[...invalidFields].map(([ref,fields])=>({ref,fields:[...fields]})),existingPairs}:undefined;
    const oldObjection=task.deliveryObjection;
    const requiresAcceptance=!!(oldObjection&&oldObjection.session===task.workSession&&oldObjection.revision===(task.revision||0)&&oldObjection.cycle===(task.cycleBoundarySeq||0));
    // Fixed user-authored missing requirements may be *offered* as an exact
    // incomplete report, never silently waived. Other hard failures cannot
    // become acceptance capabilities. An actual retained observation is required.
    const partialAllowed=delivery.allowFixedPartial===true&&!gaps.length&&!!requirement.gaps.length&&
      !!(requirement.summary.counts.condition_met+requirement.summary.counts.observed)&&eligibleRefs.size>0;
    gaps.push(...requirement.gaps);
    const disposition=partialAllowed?"host_partial":gaps.length?"host_gaps":delivery.prospectivePartial||delivery.waived.length||delivery.caveats?.length||
      task.hadApprovedPartial||task.approvedPartial||requiresAcceptance?"host_partial":"host_checked";
    // The old independent Nova acceptance and silent/recurring template paths
    // intentionally cannot create public report snapshots. Their host gates
    // still run; do not manufacture a report or proof link for them.
    const noSnapshot=task.novaVerify||task.silent||task.schedule?.repeat;
    if(!noSnapshot){
      hostProof=await buildHostProofSummary(this.store,this.session,task,{disposition,bodyDigest:partialDigest(delivery.body),
        reportSubmission:submission,reportCitations:requirement.reportCitations,reportCitationGaps:requirement.reportCitationGaps,requirements:requirement.summary,requirementEvidence:requirement.requirementEvidence,reportEvidence:requirement.reportEvidence,reportExcerpts:requirement.reportExcerpts,reportClaims:requirement.reportClaims,reportAssertions:requirement.reportAssertions,reportClaimRefs:requirement.reportClaimRefs,reportEvidenceKinds:requirement.reportEvidenceKinds,reportIssueReasons:requirement.reportIssueReasons,reportNotDisclosedRefs:requirement.reportNotDisclosedRefs,reportBody:delivery.body,reportSummary:delivery.summary,sources,proofs:allowedProofs,checks:checkResults},this.redact,this.signal);
      if(!hostProof)return changedContext();
    }
    if(!await currentSources()) return changedContext();
    if(gaps.length)return {passed:false,basis:"receipts",refs:[],missing:[...new Set(gaps)],receiptScopeCurrent:currentSources,hostProof,...(repeatScope&&{repeatScope}),...(partialAllowed&&{partialAllowed:true as const}),...(citationRepair?{citationRepair}:citationCandidates.length?{citationCandidates}:{}),...aliasMetadata};
    return {hostChecked:true,receiptScopeCurrent:currentSources,hostProof,...aliasMetadata};
  }
}
