/**
 * Pure adaptive execution-flow tree layout and filtering/list helpers.
 * - Supports `"auto"` (switches to left-to-right when width >= HORIZONTAL_THRESHOLD and landscape),
 *   `"horizontal"` (LR), and `"vertical"` (TB).
 * - Represents concurrent stages (sharing the same `phaseSeq`) as explicit fork/merge parallel groups
 *   (side-by-side in TB mode, stacked vertically in LR mode) with dashed group bounds.
 * - Supports real stage filtering/search, compact density, and collapsible historical wave buckets
 *   so large sessions with dozens/hundreds of stages stay easy to navigate without endless scrolling.
 */

export const NODE_H = 44;
export const COMPACT_NODE_H = 38;
export const COLLAPSED_NODE_H = 32;
export const ROOT_H = 50;
export const COMPACT_ROOT_H = 44;
export const PAD_X = 16;
export const PAD_Y = 16;
export const WAVE_GAP = 22;
export const COMPACT_WAVE_GAP = 10;
export const FORK_GAP = 10;
export const MERGE_DROP = 18;
export const COMPACT_MERGE_DROP = 12;
export const SPINE_X = 24;
export const HORIZONTAL_THRESHOLD = 520;
export const DEFAULT_KEEP_TAIL = 8;
export const DEFAULT_FOLD_CHUNK = 20;

// Horizontal (LR) metrics
const H_NODE_W = 158;
const H_ROOT_W = 176;
const H_NODE_H = 46;
const H_WAVE_GAP = 36;
const H_FORK_LEAD = 22;
const H_MERGE_TRAIL = 22;
const H_ROW_GAP = 12;

const ROLE_SEARCH_LABELS = {
  main: "主控",
  planner: "规划器", verifier: "验证器", precheck: "预审", audit: "交付审计",
  browser_agent: "浏览器",
  code_agent: "编码",
  ui_polish_agent: "UI 精调",
};

const CALL_STATE = { running: "调用中", returned: "已返回", failed: "调用失败", stopped: "已中断",
  no_result: "无结束记录", planned: "方案已返回", reviewed: "验证已返回", gaps: "发现缺口" };

// These nodes are observations, not child sessions. Labels are chosen locally from fixed codes.
export function flowCallStages(flow) {
  const summaries = flow?.summaries && typeof flow.summaries === "object" ? flow.summaries : null;
  const calls = (flow?.calls || []).flatMap(c => {
    if (!["planner","verifier","precheck","audit"].includes(c?.role) || !Object.hasOwn(CALL_STATE,c.status)) return [];
    const summary = summaries?.[c.id] || null;
    const displayStatus = ["audit","precheck"].includes(c.role) && c.status === "running" ? "no_result" : c.status;
    const label = ROLE_SEARCH_LABELS[c.role], state = CALL_STATE[displayStatus], started = formatStageTime(c.at);
    const ms = c.endedAt - c.at;
    const elapsed = ms >= 0 ? (ms < 1000 ? ms + " 毫秒" : (ms / 1000).toFixed(1) + " 秒") : "";
    const secNum = summary?.section || c.section;
    const secLabel = secNum
      ? (summary?.totalSections && summary.totalSections > 1 ? `第 ${secNum}/${summary.totalSections} 段` : `第 ${secNum} 段`)
      : "";
    const details = [c.receipt ? "回执 " + started + "（无开始时间）" : "开始 " + started,
      c.endedAt && "结束 " + formatStageTime(c.endedAt), elapsed, secLabel,
      c.retry && "重试", state].filter(Boolean).join(" · ");
    const preview = typeof summary?.preview === "string" && summary.preview.trim() ? summary.preview.trim() : "";
    const reviewGroupId = c.role === "audit" ? c.reviewGroupId || summary?.reviewGroupId : undefined;
    return [{ id: "flow:" + c.id, callId: c.id, kind: c.role,
      ...(typeof reviewGroupId === "string" && reviewGroupId && { reviewGroupId, reviewGroupKind: c.reviewGroupKind || "delivery",
        ...(!c.reviewGroupId && summary?.reviewGroupVerdict && { legacyGroupVerdict: summary.reviewGroupVerdict }) }),
      startedAt: Number.isFinite(c.at) ? c.at : undefined, endedAt: Number.isFinite(c.endedAt) ? c.endedAt : undefined,
      receipt: !!c.receipt, retry: !!c.retry, backup: !!summary?.backup, reviewMode: summary?.mode,
      section: secNum, readStep: summary?.readStep, title: label, fullTitle: label, flowCall: true, callStatus: displayStatus,
      anchor: Number.isFinite(c.anchor) ? c.anchor : null,
      ...(Number.isFinite(summary?.jumpSeq) ? { jumpSeq: summary.jumpSeq } : {}),
      ...(preview ? { preview } : {}),
      ...(summary?.verdict ? { callVerdict: summary.verdict } : {}),
      ...(c.sessionId ? { sessionId: c.sessionId } : {}),
      ...(Number.isFinite(c.startMsgSeq) ? { startMsgSeq: c.startMsgSeq } : {}),
      ...(c.runId ? { runId: c.runId } : {}),
      taskSummary: preview
        ? [c.retry && !preview.includes("重试") && "重试", preview, elapsed].filter(Boolean).join(" · ")
        : [c.retry && "重试", state, elapsed].filter(Boolean).join(" · "),
      resultSummary: details, updated: c.at, status: displayStatus === "running" ? "running" : "idle",
      // Cursor position only; do not fabricate a parallel dispatch wave or a child session.
      flowOrder: c.anchor + (c.receipt ? 0 : 0.5), phaseSeq: null }];
  });
  // Only host attempt IDs or exact legacy receipt bindings may merge audit
  // nodes. Time, label, parent-sequence proximity and parsed replies are not identity.
  const groups = new Map();
  for (const item of calls) {
    if (!item.reviewGroupId) continue;
    const key = item.reviewGroupKind + "\0" + item.reviewGroupId;
    const list = groups.get(key) || [];
    list.push(item);
    groups.set(key, list);
  }
  const emitted = new Set();
  return calls.flatMap(item => {
    if (!item.reviewGroupId) return [item];
    const key = item.reviewGroupKind + "\0" + item.reviewGroupId;
    if (emitted.has(key)) return [];
    emitted.add(key);
    const members = groups.get(key);
    // Preserve the exact link for a completed historical one-call receipt.
    if (members.length === 1 && item.reviewGroupId.startsWith("legacy-review-")) return members;
    const first = members[0], last = members[members.length - 1];
    const representative = members.findLast(m => m.callStatus === "running") || last;
    const saved = flow?.reviewGroups?.[item.reviewGroupId];
    const meta = saved?.id === item.reviewGroupId && saved.kind === item.reviewGroupKind ? saved : null;
    // These are historical independent review groups; no model review can remain live.
    const live = false;
    const incomplete = members.some(m => m.callStatus === "no_result");
    const status = meta?.status === "running" ? "no_result" : meta?.status || (incomplete ? "no_result" : "returned");
    const legacyOutcome = item.reviewGroupId.startsWith("legacy-review-") && members.every(m =>
      m.legacyGroupVerdict === first.legacyGroupVerdict) ? first.legacyGroupVerdict : undefined;
    const explicit = meta?.status === "running" ? undefined : (meta?.verdict || legacyOutcome);
    const note = live ? "复核进行中"
      : status === "no_result" ? "无结束记录"
      : status === "stopped" ? "已中断"
      : status === "failed" || explicit === "unavailable" ? "复核未完成"
      : explicit === "passed" ? "宿主复核判定通过"
      : explicit === "gaps" ? "宿主判定存在缺口"
      : item.reviewGroupKind === "preview" ? "阶段摘录复核结束 · 非交付验收"
      : "调用已记录 · 无确切整体判定";
    const start = Number.isFinite(meta?.at) ? meta.at : !members.some(m => m.receipt) ? first.startedAt : undefined;
    const end = Number.isFinite(meta?.endedAt) ? meta.endedAt :
      !live && members.every(m => Number.isFinite(m.endedAt)) ? Math.max(...members.map(m => m.endedAt)) : undefined;
    const ms = end - start;
    const duration = ms >= 0 ? (ms < 1000 ? ms + " 毫秒" : (ms / 1000).toFixed(1) + " 秒") : "";
    const failed = members.filter(m => ["failed","stopped","no_result"].includes(m.callStatus) || m.callVerdict === "unavailable").length;
    const backup = members.filter(m => m.backup).length;
    const count = members.length + " 次" + (flow?.truncated ? "已索引调用" : "内部调用");
    const title = item.reviewGroupKind === "preview" ? "阶段摘录复核" : "交付审计";
    return [{ ...first, id: "flow-review:" + encodeURIComponent(item.reviewGroupKind) + ":" + item.reviewGroupId,
      callId: representative.callId, reviewGroup: true, reviewMembers: members,
      title, fullTitle: title, callStatus: status, callVerdict: live ? "running" : explicit || "unknown",
      running: live, status: live ? "running" : "idle",
      taskSummary: [note, count, duration].filter(Boolean).join(" · "),
      preview: note, resultSummary: [count, backup && "备用 " + backup + " 次", failed && "异常 " + failed + " 次",
        duration, flow?.truncated && "原始调用索引可能截断"].filter(Boolean).join(" · "),
      ...(start !== undefined ? { startedAt: start, updated: start } : {}),
      endedAt: end, jumpSeq: representative.jumpSeq ?? first.jumpSeq,
    }];
  });
}

function isRunning(stage) {
  return stage?.status === "running" || stage?.status === "working" || stage?.running === true;
}

function stageKind(stage) {
  return stage?.kind || stage?.phaseRole || "";
}

function shortTitle(stage) {
  const raw = String(stage.title || "").trim();
  const kind = stageKind(stage);
  if (kind === "main") return raw || "主控会话";
  return raw || ROLE_SEARCH_LABELS[kind] || "阶段";
}

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

/** Format a timestamp as Beijing HH:MM:SS reliably without locale padding quirks. */
export function formatStageTime(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "";
  return new Date(n + BEIJING_OFFSET_MS).toISOString().slice(11, 19);
}

/** Extract meaningful task caption from a stage, preferring explicit `taskSummary` and stripping redundant prefixes. */
export function stageSummaryText(stage, rootTitle = "") {
  const explicit = String(stage?.taskSummary || "").replace(/\s+/g, " ").trim();
  if (explicit) return explicit;
  const full = String(stage?.fullTitle || stage?.title || "").replace(/\s+/g, " ").trim();
  const cleaned = full.replace(/^\[(?:浏览器|编码|UI\s*精调)阶段\]\s*/, "").trim();
  if (!cleaned) return "";
  if (/^(?:浏览器|编码|UI\s*精调)(?:阶段)?(?:\s*#?\d+)?$/.test(cleaned)) return "";
  if (rootTitle && cleaned === String(rootTitle).replace(/\s+/g, " ").trim()) return "";
  return cleaned;
}

function orderCompare(a, b) {
  const aSeq = a.flowOrder ?? (Number.isFinite(a.phaseSeq) ? a.phaseSeq : null);
  const bSeq = b.flowOrder ?? (Number.isFinite(b.phaseSeq) ? b.phaseSeq : null);
  if (aSeq !== null && bSeq !== null && aSeq !== bSeq) return aSeq - bSeq;
  const aTime = Number(a.updated || 0);
  const bTime = Number(b.updated || 0);
  if (aTime && bTime && aTime !== bTime) return aTime - bTime;
  return a._index - b._index;
}

/**
 * @param {number} width
 * @param {number} [height]
 * @param {'auto' | 'horizontal' | 'vertical'} [requested]
 */
export function resolveFlowDirection(width, height = 0, requested = "auto") {
  if (requested === "horizontal" || requested === "vertical") return requested;
  // Switch to left-to-right only when the panel is both wide enough and landscape-proportioned;
  // tall right-hand sidebars stay top-to-bottom so the flow fills vertical space cleanly.
  if (height > 0) {
    return Number(width) >= HORIZONTAL_THRESHOLD && Number(width) >= height * 0.85
      ? "horizontal"
      : "vertical";
  }
  return Number(width) >= HORIZONTAL_THRESHOLD ? "horizontal" : "vertical";
}

/**
 * Expand stages that have multi-run `phaseRuns` history into chronological dispatch run items,
 * preserving each run's own `phaseSeq`, `taskSummary`, `startedAt`, `startMsgSeq`, and resume lineage.
 * Already-expanded items (carrying `runIndex` / `runCount`) or single-run stages pass through normalized.
 * @param {Array<object>} rawStages
 * @param {{ selectedRunId?: string }} [opts]
 */
export function expandPhaseRuns(rawStages, opts = {}) {
  const selectedRunId = String(opts.selectedRunId || "");
  const out = [];
  for (const s of rawStages || []) {
    if (!s) continue;
    const sessionId = s.sessionId || s.id;
    // Already expanded by caller
    if (Number.isFinite(s.runCount) && s.runCount >= 1 && Number.isFinite(s.runIndex)) {
      out.push({
        ...s,
        sessionId,
        resumed: Boolean(s.resumed || s.runIndex > 1),
        resumedFromSeq: Number.isFinite(s.resumedFromSeq) ? s.resumedFromSeq : null,
        firstSeq: Number.isFinite(s.firstSeq) ? s.firstSeq : (Number.isFinite(s.phaseSeq) ? s.phaseSeq : null),
        runSeqs: Array.isArray(s.runSeqs) ? s.runSeqs : (Number.isFinite(s.phaseSeq) ? [s.phaseSeq] : []),
        startMsgSeq: Number.isFinite(s.startMsgSeq) ? s.startMsgSeq : null,
        sameSession: Boolean(s.sameSession || s.current),
      });
      continue;
    }

    const runs = Array.isArray(s.phaseRuns) && s.phaseRuns.length ? s.phaseRuns : null;
    if (!runs || runs.length <= 1) {
      const onlyRun = runs?.[0];
      const seq = Number.isFinite(onlyRun?.seq) ? onlyRun.seq : (Number.isFinite(s.phaseSeq) ? s.phaseSeq : null);
      const runKind = onlyRun?.role || stageKind(s);
      const runLabel = ROLE_SEARCH_LABELS[runKind] || "阶段";
      out.push({
        ...s,
        kind: runKind,
        sessionId,
        title: (runKind === "planner" || runKind === "verifier")
          ? (seq !== null ? `${runLabel} #${seq}` : runLabel)
          : s.title,
        phaseSeq: seq,
        taskSummary: onlyRun?.taskSummary || s.taskSummary || "",
        resultSummary: onlyRun?.resultSummary || s.resultSummary || "",
        phaseStatus: onlyRun?.status || s.phaseStatus || "",
        executionTarget: onlyRun?.executionTarget || s.executionTarget || "",
        clientName: onlyRun?.clientName || s.clientName || "",
        updated: Number(onlyRun?.startedAt) || Number(s.updated) || 0,
        runIndex: 1,
        runCount: 1,
        resumed: Boolean(onlyRun?.resumed),
        resumedFromSeq: null,
        firstSeq: seq,
        runSeqs: seq !== null ? [seq] : [],
        startMsgSeq: Number.isFinite(onlyRun?.startMsgSeq) ? onlyRun.startMsgSeq : null,
        sameSession: Boolean(s.current || s.sameSession),
      });
      continue;
    }

    const runSeqs = runs.map((r) => r?.seq).filter((n) => Number.isFinite(n));
    const firstSeq = runSeqs.length ? runSeqs[0] : null;
    const isSessionCurrent = Boolean(s.current);
    const isSessionRunning = isRunning(s);
    const kind = stageKind(s);
    const rolePrefix = ROLE_SEARCH_LABELS[kind] || "阶段";
    const runIds = runs.map((_, idx) => (idx === 0 ? sessionId : `${sessionId}::run:${idx}`));
    const hasExplicitSelected = isSessionCurrent && selectedRunId && runIds.includes(selectedRunId);

    for (let idx = 0; idx < runs.length; idx++) {
      const run = runs[idx] || {};
      const isLast = idx === runs.length - 1;
      const runId = runIds[idx];
      const runKind = run.role || kind;
      const runPrefix = ROLE_SEARCH_LABELS[runKind] || rolePrefix;
      const seq = Number.isFinite(run.seq) ? run.seq : (isLast && Number.isFinite(s.phaseSeq) ? s.phaseSeq : null);
      const prevSeq = idx > 0 && Number.isFinite(runs[idx - 1]?.seq) ? runs[idx - 1].seq : null;
      const runCurrent = isSessionCurrent
        ? (hasExplicitSelected ? runId === selectedRunId : isLast)
        : false;
      const runRunning = isLast ? isSessionRunning : false;
      out.push({
        ...s,
        id: runId,
        kind: runKind,
        sessionId,
        title: seq !== null && (runKind === "code_agent" || runKind === "browser_agent" || runKind === "ui_polish_agent" || runKind === "planner" || runKind === "verifier")
          ? `${runPrefix} #${seq}`
          : (runKind === "planner" || runKind === "verifier" ? runPrefix : s.title),
        phaseSeq: seq,
        phaseCallId: run.callId || (isLast ? s.phaseCallId : undefined),
        executionTarget: run.executionTarget || s.executionTarget || "",
        clientName: run.clientName || s.clientName || "",
        taskSummary: run.taskSummary || (isLast ? s.taskSummary : "") || "",
        resultSummary: run.resultSummary || (isLast ? (s.resultSummary || "") : ""),
        phaseStatus: run.status || (isLast ? (s.phaseStatus || "") : "done"),
        status: runRunning ? "running" : "idle",
        running: runRunning,
        updated: Number(run.startedAt) || Number(s.updated) || 0,
        current: runCurrent,
        sameSession: isSessionCurrent || Boolean(s.sameSession),
        runIndex: idx + 1,
        runCount: runs.length,
        resumed: idx > 0 || Boolean(run.resumed),
        resumedFromSeq: prevSeq,
        firstSeq,
        runSeqs,
        startMsgSeq: Number.isFinite(run.startMsgSeq) ? run.startMsgSeq : (idx === 0 ? 1 : null),
      });
    }
  }
  return out;
}

/**
 * Filter stages by role kind, running state, parallel wave membership, resume lineage, and text/#seq query.
 * Always keeps the root (`main`) stage.
 * @param {Array<object>} rawStages
 * @param {{ kind?: string, query?: string, onlyParallel?: boolean, onlyRunning?: boolean, onlyResumed?: boolean }} [criteria]
 */
export function filterStages(rawStages, criteria = {}) {
  const list = expandPhaseRuns(rawStages || []);
  if (!list.length) return [];
  const kind = String(criteria.kind || "").trim();
  const query = String(criteria.query || "").trim().toLowerCase();
  const onlyParallel = Boolean(criteria.onlyParallel);
  const onlyRunning = Boolean(criteria.onlyRunning);
  const onlyResumed = Boolean(criteria.onlyResumed);
  if (!kind && !query && !onlyParallel && !onlyRunning && !onlyResumed) return list;

  const root = list.find((s) => stageKind(s) === "main") || list[0];

  // Detect parallel phaseSeqs among phase stages
  const seqCounts = new Map();
  const resumedSessionIds = new Set();
  for (const s of list) {
    if (s.id === root.id) continue;
    if (s.resumed || (Number.isFinite(s.runCount) && s.runCount > 1)) {
      resumedSessionIds.add(s.sessionId || s.id);
    }
    if (Number.isFinite(s.phaseSeq)) {
      seqCounts.set(s.phaseSeq, (seqCounts.get(s.phaseSeq) || 0) + 1);
    }
  }
  const parallelSeqs = new Set([...seqCounts.entries()].filter(([, n]) => n > 1).map(([seq]) => seq));

  const querySeqMatch = /^#?(\d+)$/.exec(query);
  const queryNum = querySeqMatch ? Number(querySeqMatch[1]) : null;

  const matchesStage = (s) => {
    const k = stageKind(s);
    if (kind && k !== kind) return false;
    if (onlyRunning && !isRunning(s)) return false;
    if (onlyParallel) {
      if (!Number.isFinite(s.phaseSeq) || !parallelSeqs.has(s.phaseSeq)) return false;
    }
    if (onlyResumed) {
      if (!resumedSessionIds.has(s.sessionId || s.id)) return false;
    }
    if (query) {
      const seqStr = Number.isFinite(s.phaseSeq) ? String(s.phaseSeq) : "";
      if (queryNum !== null) {
        if (Number.isFinite(s.phaseSeq) && (s.phaseSeq === queryNum || seqStr.includes(String(queryNum)))) return true;
        return false;
      }
      const haystack = [
        s.title,
        s.fullTitle,
        s.taskSummary,
        s.resultSummary,
        ...(s.reviewMembers || []).flatMap(m => [m.callId, m.taskSummary, m.resultSummary]),
        ROLE_SEARCH_LABELS[k] || "",
        seqStr ? `#${seqStr}` : "",
        seqStr,
        s.resumed ? "续做 resume" : "",
        Number.isFinite(s.resumedFromSeq) ? `续 #${s.resumedFromSeq} 续#${s.resumedFromSeq}` : "",
        formatStageTime(s.updated),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  };

  return list.filter((s) => s.id === root.id || matchesStage(s));
}

function buildWaves(rawStages) {
  const expanded = expandPhaseRuns(rawStages || []);
  const stages = expanded.map((s, i) => ({
    ...s,
    _index: i,
    sessionId: s.sessionId || s.id,
    kind: stageKind(s),
    running: isRunning(s),
    current: Boolean(s.current),
    sameSession: Boolean(s.sameSession || s.current),
    runIndex: Number.isFinite(s.runIndex) ? s.runIndex : 1,
    runCount: Number.isFinite(s.runCount) ? s.runCount : 1,
    resumed: Boolean(s.resumed),
    resumedFromSeq: Number.isFinite(s.resumedFromSeq) ? s.resumedFromSeq : null,
    firstSeq: Number.isFinite(s.firstSeq) ? s.firstSeq : (Number.isFinite(s.phaseSeq) ? s.phaseSeq : null),
    runSeqs: Array.isArray(s.runSeqs) ? s.runSeqs : (Number.isFinite(s.phaseSeq) ? [s.phaseSeq] : []),
    startMsgSeq: Number.isFinite(s.startMsgSeq) ? s.startMsgSeq : null,
    label: shortTitle(s),
    fullTitle: String(s.fullTitle || s.title || "").trim(),
  }));

  if (!stages.length) return null;

  const rootStage = stages.find((s) => s.kind === "main") || stages[0];
  const children = stages.filter((s) => s.id !== rootStage.id);
  children.sort(orderCompare);

  const waves = [];
  for (const item of children) {
    const seq = Number.isFinite(item.phaseSeq) ? item.phaseSeq : null;
    const prev = waves.at(-1);
    if (seq !== null && prev && prev.seq === seq) {
      prev.items.push(item);
    } else {
      waves.push({ seq, items: [item] });
    }
  }

  const currentId = stages.find((s) => s.current)?.id || rootStage.id;
  const isCurrent = (item) => item.id === currentId;
  const isItemRunning = (item) => item.running;

  let activeWaveIndex = -1;
  for (let wi = 0; wi < waves.length; wi++) {
    if (waves[wi].items.some(isCurrent)) {
      activeWaveIndex = wi;
      break;
    }
  }

  return { stages, rootStage, waves, currentId, activeWaveIndex, isCurrent, isItemRunning };
}

function collectKinds(item, tally) {
  if (item.kind === "browser_agent") tally.browser_agent++;
  else if (item.kind === "code_agent") tally.code_agent++;
  else if (item.kind === "ui_polish_agent") tally.ui_polish_agent++;
  else if (item.kind === "planner" || item.kind === "verifier" || item.flowCall) tally[item.kind] = (tally[item.kind] || 0) + 1;
}

/**
 * Partition waves into expanded waves and collapsible historical chunks when `collapseHistory` is enabled.
 */
function foldHistoricalWaves(built, opts) {
  const { waves, activeWaveIndex, isItemRunning } = built;
  const collapseHistory = Boolean(opts.collapseHistory);
  const keepTail = Math.max(2, Number(opts.keepTail) || DEFAULT_KEEP_TAIL);
  const chunkSize = Math.max(5, Number(opts.chunkSize) || DEFAULT_FOLD_CHUNK);
  const expandedSet = opts.expandedChunks instanceof Set
    ? opts.expandedChunks
    : new Set(Array.isArray(opts.expandedChunks) ? opts.expandedChunks : []);

  // Determine which wave indices can be folded (outside tail, not running, not adjacent to current wave)
  const foldableFlags = waves.map((wave, wi) => {
    if (wi >= waves.length - keepTail) return false;
    if (wave.items.some(isItemRunning)) return false;
    if (activeWaveIndex >= 0 && Math.abs(wi - activeWaveIndex) <= 1) return false;
    return true;
  });

  // Count how many waves belong to runs of >= 3 foldable waves
  let foldableWaveCount = 0;
  let runStart = -1;
  const foldableRuns = [];
  for (let wi = 0; wi <= waves.length; wi++) {
    if (wi < waves.length && foldableFlags[wi]) {
      if (runStart < 0) runStart = wi;
    } else if (runStart >= 0) {
      const len = wi - runStart;
      if (len >= 3) {
        foldableWaveCount += len;
        foldableRuns.push([runStart, wi]);
      }
      runStart = -1;
    }
  }

  if (!collapseHistory || !foldableRuns.length) {
    return {
      entries: waves.map((wave, wi) => ({ collapsed: false, wave, origIndex: wi })),
      foldableWaveCount,
      collapsedStageCount: 0,
      collapsedChunks: [],
    };
  }

  const runByStart = new Map(foldableRuns.map(([start, end]) => [start, end]));
  const entries = [];
  const collapsedChunks = [];
  let collapsedStageCount = 0;

  let wi = 0;
  while (wi < waves.length) {
    const runEnd = runByStart.get(wi);
    if (runEnd == null) {
      entries.push({ collapsed: false, wave: waves[wi], origIndex: wi });
      wi++;
      continue;
    }

    for (let cStart = wi; cStart < runEnd; ) {
      const remaining = runEnd - cStart;
      const cEnd = remaining <= chunkSize + 3 ? runEnd : cStart + chunkSize;
      const slice = waves.slice(cStart, cEnd);
      const firstItem = slice[0].items[0];
      const lastWave = slice[slice.length - 1];
      const lastItem = lastWave.items[lastWave.items.length - 1];
      const chunkKey = `${firstItem.id}:${lastItem.id}`;

      if (expandedSet.has(chunkKey)) {
        for (let k = cStart; k < cEnd; k++) {
          entries.push({ collapsed: false, wave: waves[k], origIndex: k });
        }
        cStart = cEnd;
        continue;
      }

      let stageCount = 0;
      let seqStart = null;
      let seqEnd = null;
      let timeStart = 0;
      let timeEnd = 0;
      let parallelWaves = 0;
      const kinds = { browser_agent: 0, code_agent: 0, ui_polish_agent: 0 };
      for (const w of slice) {
        if (w.items.length > 1) parallelWaves++;
        for (const item of w.items) {
          stageCount += 1;
          collectKinds(item, kinds);
          if (Number.isFinite(item.phaseSeq)) {
            if (seqStart === null || item.phaseSeq < seqStart) seqStart = item.phaseSeq;
            if (seqEnd === null || item.phaseSeq > seqEnd) seqEnd = item.phaseSeq;
          }
          const ts = Number(item.updated || 0);
          if (ts > 0) {
            if (!timeStart || ts < timeStart) timeStart = ts;
            if (!timeEnd || ts > timeEnd) timeEnd = ts;
          }
        }
      }

      collapsedStageCount += stageCount;
      const chunkInfo = {
        collapsed: true,
        chunkKey,
        id: `fold-${chunkKey}`,
        origStart: cStart,
        origEnd: cEnd - 1,
        waveCount: slice.length,
        stageCount,
        seqStart,
        seqEnd,
        timeStart,
        timeEnd,
        parallelWaves,
        kinds,
      };
      entries.push(chunkInfo);
      collapsedChunks.push(chunkInfo);
      cStart = cEnd;
    }

    wi = runEnd;
  }

  return { entries, foldableWaveCount, collapsedStageCount, collapsedChunks };
}

/**
 * Structured wave list for compact directory/list view (mirrors flow wave grouping & optional history folding).
 * @param {Array<object>} rawStages
 * @param {{ newestFirst?: boolean, collapseHistory?: boolean, keepTail?: number, chunkSize?: number, expandedChunks?: Set<string> | string[] }} [opts]
 */
export function buildStageList(rawStages, opts = {}) {
  const built = buildWaves(rawStages);
  if (!built) return { root: null, waves: [], foldableWaveCount: 0, collapsedStageCount: 0 };
  const { rootStage, isCurrent, isItemRunning } = built;
  const { entries, foldableWaveCount, collapsedStageCount } = foldHistoricalWaves(built, opts);

  const toListItem = (item) => ({
    ...item,
    summary: stageSummaryText(item, rootStage.fullTitle),
  });

  const listWaves = entries.map((entry) => {
    if (entry.collapsed) {
      return {
        ...entry,
        key: entry.id,
      };
    }
    const { wave, origIndex } = entry;
    const items = wave.items.map(toListItem);
    return {
      collapsed: false,
      key: `wave-${wave.seq ?? origIndex}-${items[0]?.id || origIndex}`,
      seq: wave.seq,
      parallel: items.length > 1,
      running: wave.items.some(isItemRunning),
      hasCurrent: wave.items.some(isCurrent),
      items,
    };
  });

  if (opts.newestFirst) listWaves.reverse();

  return {
    root: {
      ...rootStage,
      summary: stageSummaryText(rootStage),
    },
    waves: listWaves,
    foldableWaveCount,
    collapsedStageCount,
  };
}

function resumeFields(item) {
  return {
    sessionId: item.sessionId || item.id,
    sameSession: Boolean(item.sameSession || item.current),
    runIndex: Number.isFinite(item.runIndex) ? item.runIndex : 1,
    runCount: Number.isFinite(item.runCount) ? item.runCount : 1,
    resumed: Boolean(item.resumed),
    resumedFromSeq: Number.isFinite(item.resumedFromSeq) ? item.resumedFromSeq : null,
    firstSeq: Number.isFinite(item.firstSeq) ? item.firstSeq : null,
    runSeqs: Array.isArray(item.runSeqs) ? item.runSeqs : [],
    startMsgSeq: Number.isFinite(item.startMsgSeq) ? item.startMsgSeq : null,
  };
}

function layoutVertical(built, viewportWidth, opts = {}) {
  const { rootStage, currentId, activeWaveIndex, isCurrent } = built;
  const { entries, foldableWaveCount, collapsedStageCount, collapsedChunks } = foldHistoricalWaves(built, opts);

  const compact = Boolean(opts.compact);
  const nodeH = compact ? COMPACT_NODE_H : NODE_H;
  const rootH = compact ? COMPACT_ROOT_H : ROOT_H;
  const waveGap = compact ? COMPACT_WAVE_GAP : WAVE_GAP;
  const mergeDrop = compact ? COMPACT_MERGE_DROP : MERGE_DROP;

  const nodes = [];
  const edges = [];
  const junctions = [];
  const parallelGroups = [];
  const nodeById = new Map();

  const contentLeft = SPINE_X + 22;
  const maxCardW = Math.max(180, viewportWidth - contentLeft - PAD_X);
  const rootW = Math.max(210, viewportWidth - PAD_X * 2);

  const rootNode = {
    id: rootStage.id,
    stage: rootStage,
    kind: rootStage.kind,
    label: rootStage.label,
    fullTitle: rootStage.fullTitle,
    summary: stageSummaryText(rootStage),
    seq: null,
    running: rootStage.running,
    current: rootStage.current,
    ...resumeFields(rootStage),
    x: PAD_X,
    y: PAD_Y,
    w: rootW,
    h: rootH,
    depth: 0,
    parallel: false,
  };
  nodes.push(rootNode);
  nodeById.set(rootNode.id, rootNode);

  let cursorY = rootNode.y + rootNode.h + waveGap;
  let lastSpineY = rootNode.y + rootNode.h;
  let maxX = rootNode.x + rootNode.w + PAD_X;

  for (let ei = 0; ei < entries.length; ei++) {
    const entry = entries[ei];

    if (entry.collapsed) {
      const onActivePath = activeWaveIndex >= 0 && entry.origEnd <= activeWaveIndex;
      const y = cursorY;
      const node = {
        id: entry.id,
        stage: entry,
        kind: "collapsed",
        chunkKey: entry.chunkKey,
        waveCount: entry.waveCount,
        stageCount: entry.stageCount,
        seqStart: entry.seqStart,
        seqEnd: entry.seqEnd,
        timeStart: entry.timeStart,
        timeEnd: entry.timeEnd,
        parallelWaves: entry.parallelWaves,
        kinds: entry.kinds,
        label: `已折叠 ${entry.stageCount} 个较早阶段`,
        fullTitle: entry.seqStart !== null
          ? `展开较早的 ${entry.stageCount} 个阶段（#${entry.seqStart} ~ #${entry.seqEnd}）`
          : `展开较早的 ${entry.stageCount} 个阶段`,
        summary: "",
        seq: entry.seqStart,
        running: false,
        current: false,
        x: contentLeft,
        y,
        w: maxCardW,
        h: COLLAPSED_NODE_H,
        depth: 1,
        parallel: false,
      };
      nodes.push(node);
      nodeById.set(node.id, node);
      maxX = Math.max(maxX, node.x + node.w + PAD_X);

      const midY = node.y + node.h / 2;
      edges.push({
        kind: "main",
        type: "spine-faint",
        active: onActivePath,
        running: false,
        from: { x: SPINE_X, y: lastSpineY },
        c1: { x: SPINE_X, y: (lastSpineY + midY) / 2 },
        c2: { x: SPINE_X, y: (lastSpineY + midY) / 2 },
        to: { x: SPINE_X, y: midY },
      });
      edges.push({
        kind: "collapsed",
        type: "branch",
        active: false,
        running: false,
        from: { x: SPINE_X, y: midY },
        c1: { x: SPINE_X + 8, y: midY },
        c2: { x: node.x - 8, y: midY },
        to: { x: node.x, y: midY },
      });
      junctions.push({
        x: SPINE_X,
        y: midY,
        kind: "main",
        active: onActivePath,
        running: false,
        fork: false,
        seq: null,
      });

      lastSpineY = midY;
      cursorY = node.y + node.h + waveGap;
      continue;
    }

    const wave = entry.wave;
    const wi = entry.origIndex;
    const onActivePath = activeWaveIndex >= 0 && wi <= activeWaveIndex;
    const isParallel = wave.items.length > 1;
    const waveHasRunning = wave.items.some((i) => i.running);

    if (!isParallel) {
      const item = wave.items[0];
      const y = cursorY;
      const node = {
        id: item.id,
        stage: item,
        kind: item.kind,
        label: item.label,
        fullTitle: item.fullTitle,
        summary: stageSummaryText(item, rootStage.fullTitle),
        seq: Number.isFinite(item.phaseSeq) ? item.phaseSeq : null,
        running: item.running,
        current: item.current,
        ...resumeFields(item),
        x: contentLeft,
        y,
        w: maxCardW,
        h: nodeH,
        depth: 1,
        parallel: false,
      };
      nodes.push(node);
      nodeById.set(node.id, node);
      maxX = Math.max(maxX, node.x + node.w + PAD_X);

      const midY = node.y + node.h / 2;
      edges.push({
        kind: "main",
        type: "spine",
        active: onActivePath,
        running: waveHasRunning && ei === entries.length - 1,
        from: { x: SPINE_X, y: lastSpineY },
        c1: { x: SPINE_X, y: (lastSpineY + midY) / 2 },
        c2: { x: SPINE_X, y: (lastSpineY + midY) / 2 },
        to: { x: SPINE_X, y: midY },
      });

      edges.push({
        kind: item.kind,
        type: "branch",
        active: isCurrent(item),
        running: node.running,
        from: { x: SPINE_X, y: Math.max(lastSpineY, midY - 12) },
        c1: { x: SPINE_X, y: midY },
        c2: { x: SPINE_X + 10, y: midY },
        to: { x: node.x, y: midY },
      });

      junctions.push({
        x: SPINE_X,
        y: midY,
        kind: item.kind,
        active: node.current || onActivePath,
        running: node.running,
        fork: false,
        seq: node.seq,
      });

      lastSpineY = midY;
      cursorY = node.y + node.h + waveGap;
    } else {
      const forkY = cursorY - 2;
      edges.push({
        kind: "main",
        type: "spine",
        active: onActivePath,
        running: false,
        from: { x: SPINE_X, y: lastSpineY },
        c1: { x: SPINE_X, y: (lastSpineY + forkY) / 2 },
        c2: { x: SPINE_X, y: (lastSpineY + forkY) / 2 },
        to: { x: SPINE_X, y: forkY },
      });
      junctions.push({
        x: SPINE_X,
        y: forkY,
        kind: "fork",
        active: onActivePath,
        running: waveHasRunning,
        fork: true,
        seq: wave.seq,
      });

      const cols = Math.min(2, wave.items.length);
      const groupPadX = 8;
      const groupPadTop = 22;
      const groupPadBottom = 8;
      const innerW = Math.max(180, maxCardW - groupPadX * 2);
      const colW = Math.max(88, Math.floor((innerW - FORK_GAP * (cols - 1)) / cols));
      const groupTop = forkY + 10;
      const rowTop = groupTop + groupPadTop;
      const placedInWave = [];

      for (let idx = 0; idx < wave.items.length; idx++) {
        const item = wave.items[idx];
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const x = contentLeft + groupPadX + col * (colW + FORK_GAP);
        const y = rowTop + row * (nodeH + 8);
        const node = {
          id: item.id,
          stage: item,
          kind: item.kind,
          label: item.label,
          fullTitle: item.fullTitle,
          summary: stageSummaryText(item, rootStage.fullTitle),
          seq: Number.isFinite(item.phaseSeq) ? item.phaseSeq : null,
          running: item.running,
          current: item.current,
          ...resumeFields(item),
          x,
          y,
          w: colW,
          h: nodeH,
          depth: 1,
          parallel: true,
        };
        nodes.push(node);
        nodeById.set(node.id, node);
        placedInWave.push(node);
        maxX = Math.max(maxX, node.x + node.w + groupPadX + PAD_X);

        const toX = node.x + node.w / 2;
        const toY = node.y;
        edges.push({
          kind: item.kind,
          type: "fork",
          active: isCurrent(item),
          running: node.running,
          from: { x: SPINE_X, y: forkY },
          c1: { x: SPINE_X + (toX - SPINE_X) * 0.48, y: forkY },
          c2: { x: toX, y: forkY + (toY - forkY) * 0.42 },
          to: { x: toX, y: toY },
        });
      }

      const waveBottom = Math.max(...placedInWave.map((n) => n.y + n.h));
      const groupBottom = waveBottom + groupPadBottom;
      const groupW = Math.max(maxCardW, cols * colW + (cols - 1) * FORK_GAP + groupPadX * 2);
      parallelGroups.push({
        x: contentLeft,
        y: groupTop,
        w: groupW,
        h: groupBottom - groupTop,
        count: wave.items.length,
        seq: wave.seq,
        running: waveHasRunning,
        active: wave.items.some(isCurrent),
      });

      const mergeY = groupBottom + mergeDrop;
      for (const node of placedInWave) {
        const fromX = node.x + node.w / 2;
        const fromY = node.y + node.h;
        edges.push({
          kind: node.kind,
          type: "merge",
          active: node.current || activeWaveIndex > wi,
          running: false,
          from: { x: fromX, y: fromY },
          c1: { x: fromX, y: mergeY - 4 },
          c2: { x: SPINE_X + (fromX - SPINE_X) * 0.48, y: mergeY },
          to: { x: SPINE_X, y: mergeY },
        });
      }

      edges.push({
        kind: "main",
        type: "spine-faint",
        active: activeWaveIndex > wi,
        running: false,
        from: { x: SPINE_X, y: forkY },
        c1: { x: SPINE_X, y: (forkY + mergeY) / 2 },
        c2: { x: SPINE_X, y: (forkY + mergeY) / 2 },
        to: { x: SPINE_X, y: mergeY },
      });

      junctions.push({
        x: SPINE_X,
        y: mergeY,
        kind: "merge",
        active: activeWaveIndex > wi,
        running: false,
        fork: false,
        seq: null,
      });

      lastSpineY = mergeY;
      cursorY = mergeY + waveGap;
    }
  }

  return {
    direction: "vertical",
    width: Math.max(viewportWidth, maxX),
    height: Math.max(140, cursorY + PAD_Y),
    nodes,
    edges,
    junctions,
    parallelGroups,
    currentNode: nodeById.get(currentId) || rootNode,
    hasRunning: nodes.some((n) => n.running),
    foldableWaveCount,
    collapsedStageCount,
    collapsedChunks,
  };
}

function layoutHorizontal(built, viewportWidth, viewportHeight, opts = {}) {
  const { rootStage, currentId, activeWaveIndex, isCurrent } = built;
  const { entries, foldableWaveCount, collapsedStageCount, collapsedChunks } = foldHistoricalWaves(built, opts);
  const compact = Boolean(opts.compact);
  const hNodeW = compact ? 142 : H_NODE_W;
  const hWaveGap = compact ? 22 : H_WAVE_GAP;

  const nodes = [];
  const edges = [];
  const junctions = [];
  const parallelGroups = [];
  const nodeById = new Map();

  // Compute maximum lane height across expanded waves so the center spine sits nicely inside the viewport.
  let maxStackH = ROOT_H;
  for (const entry of entries) {
    if (!entry.collapsed && entry.wave.items.length > 1) {
      const h = entry.wave.items.length * H_NODE_H + (entry.wave.items.length - 1) * H_ROW_GAP + 34;
      if (h > maxStackH) maxStackH = h;
    }
  }
  const canvasH = Math.max(viewportHeight, maxStackH + PAD_Y * 2 + 24);
  const spineY = Math.round(canvasH / 2);

  const rootNode = {
    id: rootStage.id,
    stage: rootStage,
    kind: rootStage.kind,
    label: rootStage.label,
    fullTitle: rootStage.fullTitle,
    summary: stageSummaryText(rootStage),
    seq: null,
    running: rootStage.running,
    current: rootStage.current,
    ...resumeFields(rootStage),
    x: PAD_X,
    y: Math.round(spineY - ROOT_H / 2),
    w: H_ROOT_W,
    h: ROOT_H,
    depth: 0,
    parallel: false,
  };
  nodes.push(rootNode);
  nodeById.set(rootNode.id, rootNode);

  let cursorX = rootNode.x + rootNode.w;
  let maxY = rootNode.y + rootNode.h + PAD_Y;

  for (let ei = 0; ei < entries.length; ei++) {
    const entry = entries[ei];

    if (entry.collapsed) {
      const onActivePath = activeWaveIndex >= 0 && entry.origEnd <= activeWaveIndex;
      const x = cursorX + hWaveGap;
      const y = Math.round(spineY - COLLAPSED_NODE_H / 2);
      const node = {
        id: entry.id,
        stage: entry,
        kind: "collapsed",
        chunkKey: entry.chunkKey,
        waveCount: entry.waveCount,
        stageCount: entry.stageCount,
        seqStart: entry.seqStart,
        seqEnd: entry.seqEnd,
        timeStart: entry.timeStart,
        timeEnd: entry.timeEnd,
        parallelWaves: entry.parallelWaves,
        kinds: entry.kinds,
        label: `已折叠 ${entry.stageCount} 阶段`,
        fullTitle: entry.seqStart !== null
          ? `展开较早的 ${entry.stageCount} 个阶段（#${entry.seqStart} ~ #${entry.seqEnd}）`
          : `展开较早的 ${entry.stageCount} 个阶段`,
        summary: "",
        seq: entry.seqStart,
        running: false,
        current: false,
        x,
        y,
        w: hNodeW,
        h: COLLAPSED_NODE_H,
        depth: 1,
        parallel: false,
      };
      nodes.push(node);
      nodeById.set(node.id, node);

      const midX = (cursorX + x) / 2;
      edges.push({
        kind: "main",
        type: "spine-faint",
        active: onActivePath,
        running: false,
        from: { x: cursorX, y: spineY },
        c1: { x: midX, y: spineY },
        c2: { x: midX, y: spineY },
        to: { x: node.x, y: spineY },
      });

      cursorX = node.x + node.w;
      maxY = Math.max(maxY, node.y + node.h + PAD_Y);
      continue;
    }

    const wave = entry.wave;
    const wi = entry.origIndex;
    const onActivePath = activeWaveIndex >= 0 && wi <= activeWaveIndex;
    const isParallel = wave.items.length > 1;
    const waveHasRunning = wave.items.some((i) => i.running);

    if (!isParallel) {
      const item = wave.items[0];
      const x = cursorX + hWaveGap;
      const y = Math.round(spineY - H_NODE_H / 2);
      const node = {
        id: item.id,
        stage: item,
        kind: item.kind,
        label: item.label,
        fullTitle: item.fullTitle,
        summary: stageSummaryText(item, rootStage.fullTitle),
        seq: Number.isFinite(item.phaseSeq) ? item.phaseSeq : null,
        running: item.running,
        current: item.current,
        ...resumeFields(item),
        x,
        y,
        w: hNodeW,
        h: H_NODE_H,
        depth: 1,
        parallel: false,
      };
      nodes.push(node);
      nodeById.set(node.id, node);

      const midX = (cursorX + x) / 2;
      edges.push({
        kind: item.kind,
        type: "spine",
        active: onActivePath,
        running: node.running,
        from: { x: cursorX, y: spineY },
        c1: { x: midX, y: spineY },
        c2: { x: midX, y: spineY },
        to: { x: node.x, y: spineY },
      });

      junctions.push({
        x: node.x,
        y: spineY,
        kind: item.kind,
        active: node.current || onActivePath,
        running: node.running,
        fork: false,
        seq: node.seq,
      });

      cursorX = node.x + node.w;
      maxY = Math.max(maxY, node.y + node.h + PAD_Y);
    } else {
      // Horizontal parallel diamond: fork junction -> vertically stacked concurrent lanes -> merge junction
      const forkX = cursorX + H_FORK_LEAD;
      edges.push({
        kind: "main",
        type: "spine",
        active: onActivePath,
        running: false,
        from: { x: cursorX, y: spineY },
        c1: { x: (cursorX + forkX) / 2, y: spineY },
        c2: { x: (cursorX + forkX) / 2, y: spineY },
        to: { x: forkX, y: spineY },
      });
      junctions.push({
        x: forkX,
        y: spineY,
        kind: "fork",
        active: onActivePath,
        running: waveHasRunning,
        fork: true,
        seq: wave.seq,
      });

      const groupPadX = 10;
      const groupPadTop = 24;
      const groupPadBottom = 10;
      const totalCardsH = wave.items.length * H_NODE_H + (wave.items.length - 1) * H_ROW_GAP;
      const groupH = totalCardsH + groupPadTop + groupPadBottom;
      const groupX = forkX + 24;
      const groupY = Math.max(PAD_Y, Math.round(spineY - groupH / 2));
      const cardX = groupX + groupPadX;
      const cardW = hNodeW;
      const placedInWave = [];

      for (let idx = 0; idx < wave.items.length; idx++) {
        const item = wave.items[idx];
        const y = groupY + groupPadTop + idx * (H_NODE_H + H_ROW_GAP);
        const node = {
          id: item.id,
          stage: item,
          kind: item.kind,
          label: item.label,
          fullTitle: item.fullTitle,
          summary: stageSummaryText(item, rootStage.fullTitle),
          seq: Number.isFinite(item.phaseSeq) ? item.phaseSeq : null,
          running: item.running,
          current: item.current,
          ...resumeFields(item),
          x: cardX,
          y,
          w: cardW,
          h: H_NODE_H,
          depth: 1,
          parallel: true,
        };
        nodes.push(node);
        nodeById.set(node.id, node);
        placedInWave.push(node);
        maxY = Math.max(maxY, node.y + node.h + groupPadBottom + PAD_Y);

        const toY = node.y + node.h / 2;
        edges.push({
          kind: item.kind,
          type: "fork",
          active: isCurrent(item),
          running: node.running,
          from: { x: forkX, y: spineY },
          c1: { x: forkX + (cardX - forkX) * 0.55, y: spineY },
          c2: { x: forkX + (cardX - forkX) * 0.45, y: toY },
          to: { x: cardX, y: toY },
        });
      }

      const groupW = cardW + groupPadX * 2;
      parallelGroups.push({
        x: groupX,
        y: groupY,
        w: groupW,
        h: groupH,
        count: wave.items.length,
        seq: wave.seq,
        running: waveHasRunning,
        active: wave.items.some(isCurrent),
      });

      const mergeX = groupX + groupW + H_MERGE_TRAIL;
      for (const node of placedInWave) {
        const fromX = node.x + node.w;
        const fromY = node.y + node.h / 2;
        edges.push({
          kind: node.kind,
          type: "merge",
          active: node.current || activeWaveIndex > wi,
          running: false,
          from: { x: fromX, y: fromY },
          c1: { x: fromX + (mergeX - fromX) * 0.55, y: fromY },
          c2: { x: fromX + (mergeX - fromX) * 0.45, y: spineY },
          to: { x: mergeX, y: spineY },
        });
      }

      junctions.push({
        x: mergeX,
        y: spineY,
        kind: "merge",
        active: activeWaveIndex > wi,
        running: false,
        fork: false,
        seq: null,
      });

      cursorX = mergeX;
    }
  }

  return {
    direction: "horizontal",
    width: Math.max(viewportWidth, cursorX + PAD_X * 2),
    height: Math.max(canvasH, maxY),
    nodes,
    edges,
    junctions,
    parallelGroups,
    currentNode: nodeById.get(currentId) || rootNode,
    hasRunning: nodes.some((n) => n.running),
    foldableWaveCount,
    collapsedStageCount,
    collapsedChunks,
  };
}

/**
 * Compute adaptive layout nodes, Bezier edges, parallel groups, and junction dots.
 * @param {Array<object>} rawStages
 * @param {{
 *   width?: number,
 *   height?: number,
 *   direction?: 'auto' | 'horizontal' | 'vertical',
 *   collapseHistory?: boolean,
 *   keepTail?: number,
 *   chunkSize?: number,
 *   expandedChunks?: Set<string> | string[],
 *   compact?: boolean,
 * }} [opts]
 */
export function layoutStageFlow(rawStages, opts = {}) {
  const viewportWidth = Math.max(260, Number(opts.width) || 308);
  const viewportHeight = Math.max(180, Number(opts.height) || 420);
  const direction = resolveFlowDirection(viewportWidth, viewportHeight, opts.direction || "auto");
  const built = buildWaves(rawStages);
  if (!built) {
    return {
      direction,
      width: viewportWidth,
      height: Math.max(120, viewportHeight),
      nodes: [],
      edges: [],
      junctions: [],
      parallelGroups: [],
      currentNode: null,
      hasRunning: false,
      foldableWaveCount: 0,
      collapsedStageCount: 0,
    };
  }
  return direction === "horizontal"
    ? layoutHorizontal(built, viewportWidth, viewportHeight, opts)
    : layoutVertical(built, viewportWidth, opts);
}

/**
 * Hit-test a point in graph coordinates against rendered nodes (topmost first).
 */
export function hitTestStageNode(layout, x, y) {
  if (!layout?.nodes?.length) return null;
  for (let i = layout.nodes.length - 1; i >= 0; i--) {
    const n = layout.nodes[i];
    if (x >= n.x && x <= n.x + n.w && y >= n.y && y <= n.y + n.h) return n;
  }
  return null;
}

/**
 * Compute vertical placement for the floating stage tooltip inside the flow aside panel.
 * Prefers staying inside the canvas viewport (above the hovered node first, flipping below
 * when near the top edge), and falls back to the full aside panel bounds when the canvas
 * is too short so the tooltip is never clipped by the toolbar or canvas overflow.
 *
 * @param {{
 *   nodeTop: number,
 *   nodeBottom: number,
 *   canvasTop?: number,
 *   canvasHeight: number,
 *   containerHeight?: number,
 *   tooltipHeight: number,
 *   gap?: number,
 *   pad?: number,
 * }} params
 * @returns {{ top: number, placement: 'above' | 'below' }}
 */
export function computeStageTooltipTop(params) {
  const cTop = Math.max(0, Number(params?.canvasTop) || 0);
  const cH = Math.max(0, Number(params?.canvasHeight) || 0);
  const totalH = Math.max(cTop + cH, Number(params?.containerHeight) || 0);
  const ttH = Math.max(0, Number(params?.tooltipHeight) || 0);
  const gap = Number.isFinite(params?.gap) ? params.gap : 8;
  const pad = Number.isFinite(params?.pad) ? params.pad : 8;

  const visTop = Math.max(0, Math.min(cH, Number(params?.nodeTop) || 0));
  const visBottom = Math.max(visTop, Math.min(cH, Number(params?.nodeBottom) || 0));

  const canvasMinY = cTop + pad;
  const canvasMaxY = cTop + cH - pad;
  const panelMinY = pad;
  const panelMaxY = Math.max(pad, totalH - pad);

  const aboveTop = cTop + visTop - gap - ttH;
  const belowTop = cTop + visBottom + gap;

  const fitsCanvas = (top) => top >= canvasMinY && top + ttH <= canvasMaxY;
  const fitsPanel = (top) => top >= panelMinY && top + ttH <= panelMaxY;

  if (fitsCanvas(aboveTop)) return { top: Math.round(aboveTop), placement: "above" };
  if (fitsCanvas(belowTop)) return { top: Math.round(belowTop), placement: "below" };
  if (fitsPanel(aboveTop)) return { top: Math.round(aboveTop), placement: "above" };
  if (fitsPanel(belowTop)) return { top: Math.round(belowTop), placement: "below" };

  const spaceAbove = cTop + visTop - panelMinY;
  const spaceBelow = panelMaxY - (cTop + visBottom);
  const placement = spaceBelow >= spaceAbove ? "below" : "above";
  const preferredTop = placement === "below" ? belowTop : aboveTop;
  const maxTop = Math.max(panelMinY, panelMaxY - ttH);
  const clampedTop = Math.max(panelMinY, Math.min(maxTop, preferredTop));
  return { top: Math.round(clampedTop), placement };
}
