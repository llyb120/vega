<script setup vapor>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import Icon from "./Icon.vue";
import { formatBeijing } from "../../shared/time";
import {
  HORIZONTAL_THRESHOLD,
  buildStageList,
  computeStageTooltipTop,
  expandPhaseRuns,
  filterStages,
  formatStageTime,
  hitTestStageNode,
  layoutStageFlow,
} from "./stage-flow.js";

const props = defineProps({
  stages: { type: Array, default: () => [] },
  truncatedCalls: Boolean,
  open: { type: Boolean, default: true },
  overlay: { type: Boolean, default: false },
  selectedRunId: { type: String, default: "" },
});
const emit = defineEmits(["open", "close"]);

const asideEl = ref(null);
const canvasEl = ref(null);
const viewportEl = ref(null);
const listWrapEl = ref(null);
const tooltipEl = ref(null);

const panelWidth = ref(0); // 0 = adaptive default width from CSS / available container space
const viewWidth = ref(304);
const viewHeight = ref(480);

// View & navigation state (100% static rendering, zero animations)
const viewMode = ref("flow"); // 'flow' | 'list'
const directionMode = ref("auto"); // 'auto' | 'horizontal' | 'vertical'
const compactOverride = ref(null); // null = auto compact when many stages, boolean = user override
const newestFirst = ref(true); // list view defaults to newest-first so latest/running stages appear at top
const collapseHistory = ref(true); // auto-fold older historical waves into clickable buckets
const expandedChunks = ref(new Set());

// Real filtering & search state
const searchQuery = ref("");
const filterKind = ref(""); // '' | 'browser_agent' | 'code_agent' | 'ui_polish_agent'
const onlyParallel = ref(false);
const onlyRunning = ref(false);
const onlyResumed = ref(false);
const hoveredListSessionId = ref("");

// Canvas viewport state
const zoom = ref(1);
const scrollY = ref(0);
const scrollX = ref(0);
const hovered = ref(null);
const tooltipTop = ref(0);
const tooltipPlacement = ref("above");
const tooltipMeasured = ref(false);
const dragging = ref(false);
const resizing = ref(false);

const callRoles = ["planner", "verifier", "precheck", "audit"];
const selectedCall = ref("");
const callDetail = computed(() => props.stages.find(s => s.flowCall && s.id === selectedCall.value));
const ROLE_META = {
  planner: { label: "规划器", accent: "#2563eb", soft: "#eff6ff", border: "#bfdbfe" },
  verifier: { label: "验证器", accent: "#0f766e", soft: "#f0fdfa", border: "#99f6e4" },
  precheck: { label: "预审", accent: "#a16207", soft: "#fefce8", border: "#fde68a" },
  audit: { label: "交付审计", accent: "#7e22ce", soft: "#faf5ff", border: "#e9d5ff" },
  main: { label: "主控", accent: "#4f46e5", soft: "#eef2ff", border: "#c7d2fe" },
  browser_agent: { label: "浏览器", accent: "#0284c7", soft: "#e0f2fe", border: "#bae6fd" },
  code_agent: { label: "编码", accent: "#059669", soft: "#ecfdf5", border: "#a7f3d0" },
  ui_polish_agent: { label: "UI 精调", accent: "#db2777", soft: "#fdf2f8", border: "#fbcfe8" },
  collapsed: { label: "已折叠", accent: "#64748b", soft: "#f1f5f9", border: "#cbd5e1" },
};
const roleOf = (kind) => ROLE_META[kind] || ROLE_META.main;

const PHASE_STATUS_META = {
  done: { label: "已完成", tone: "ok" },
  completed: { label: "已完成", tone: "ok" },
  blocked: { label: "受阻", tone: "warn" },
  failed: { label: "失败", tone: "err" },
  error: { label: "失败", tone: "err" },
  queued: { label: "排队中", tone: "muted" },
  interrupted: { label: "已中断", tone: "warn" },
};
const phaseStatusLabel = (status) => PHASE_STATUS_META[status]?.label || "";
const targetSideOf = (stage) => (stage?.executionTarget === "client" || stage?.executionTarget === "cloud" ? stage.executionTarget : "");
const targetBadgeText = (stage, verbose = false) => {
  const side = targetSideOf(stage);
  if (!side) return "";
  if (side === "client") return verbose && stage?.clientName ? `本机 · ${stage.clientName}` : "本机";
  return "云端";
};

const expandedStages = computed(() => expandPhaseRuns(props.stages, { selectedRunId: props.selectedRunId }));
const rootStage = computed(() => expandedStages.value.find((s) => s.kind === "main") || expandedStages.value[0] || null);
const rootId = computed(() => rootStage.value?.id || "");
const currentStageId = computed(() => expandedStages.value.find((s) => s.current)?.id || rootId.value);
const currentSessionId = computed(() => expandedStages.value.find((s) => s.current)?.sessionId || rootId.value);
const totalChildCount = computed(() => Math.max(0, expandedStages.value.length - (rootStage.value ? 1 : 0)));

const counts = computed(() => {
  const c = { browser_agent: 0, code_agent: 0, ui_polish_agent: 0, running: 0, parallelWaves: 0, resumed: 0 };
  const list = expandedStages.value || [];
  const root = rootStage.value;
  const seqCounts = new Map();
  for (const s of list) {
    if (s.flowCall || s.kind === "planner" || s.kind === "verifier") c[s.kind] = (c[s.kind] || 0) + 1;
    else if (s.kind === "browser_agent") c.browser_agent++;
    else if (s.kind === "code_agent") c.code_agent++;
    else if (s.kind === "ui_polish_agent") c.ui_polish_agent++;
    if (s.status === "running" || s.status === "working" || s.running) c.running++;
    if (s.resumed) c.resumed++;
    if (root && s.id !== root.id && Number.isFinite(s.phaseSeq)) {
      seqCounts.set(s.phaseSeq, (seqCounts.get(s.phaseSeq) || 0) + 1);
    }
  }
  for (const n of seqCounts.values()) {
    if (n > 1) c.parallelWaves++;
  }
  return c;
});

const hasActiveFilter = computed(
  () => Boolean(searchQuery.value.trim() || filterKind.value || onlyParallel.value || onlyRunning.value || onlyResumed.value),
);

const filteredStages = computed(() =>
  filterStages(expandedStages.value, {
    kind: filterKind.value,
    query: searchQuery.value,
    onlyParallel: onlyParallel.value,
    onlyRunning: onlyRunning.value,
    onlyResumed: onlyResumed.value,
  }),
);

const matchedChildCount = computed(() => {
  const root = rootStage.value;
  if (!root) return filteredStages.value.length;
  return filteredStages.value.filter((s) => s.id !== root.id).length;
});

const effectiveCompact = computed(() =>
  compactOverride.value !== null ? compactOverride.value : filteredStages.value.length >= 16,
);

const effectiveCollapse = computed(() => collapseHistory.value && !hasActiveFilter.value);

const layout = computed(() =>
  layoutStageFlow(filteredStages.value, {
    width: Math.max(264, viewWidth.value),
    height: Math.max(180, viewHeight.value),
    direction: directionMode.value,
    collapseHistory: effectiveCollapse.value,
    expandedChunks: expandedChunks.value,
    compact: effectiveCompact.value,
  }),
);

const stageList = computed(() =>
  buildStageList(filteredStages.value, {
    newestFirst: newestFirst.value,
    collapseHistory: effectiveCollapse.value,
    expandedChunks: expandedChunks.value,
  }),
);

const foldableWaveCount = computed(() =>
  viewMode.value === "list" ? stageList.value.foldableWaveCount : layout.value.foldableWaveCount,
);
const collapsedStageCount = computed(() =>
  viewMode.value === "list" ? stageList.value.collapsedStageCount : layout.value.collapsedStageCount,
);

const effectiveDirection = computed(() => layout.value.direction);
const directionLabel = computed(() =>
  directionMode.value === "auto"
    ? (effectiveDirection.value === "horizontal" ? "横排" : "竖排")
    : directionMode.value === "horizontal" ? "横排 →" : "竖排 ↓",
);

const asideStyle = computed(() => {
  if (props.overlay || !panelWidth.value) return undefined;
  return { width: panelWidth.value + "px" };
});

function formatChunkMeta(chunk) {
  const parts = [];
  if (chunk.seqStart !== null && chunk.seqEnd !== null) {
    parts.push(chunk.seqStart === chunk.seqEnd ? `#${chunk.seqStart}` : `#${chunk.seqStart}–#${chunk.seqEnd}`);
  }
  const kinds = chunk.kinds || {};
  if (kinds.browser_agent) parts.push(`浏览器 ${kinds.browser_agent}`);
  if (kinds.code_agent) parts.push(`编码 ${kinds.code_agent}`);
  if (kinds.ui_polish_agent) parts.push(`UI 精调 ${kinds.ui_polish_agent}`);
  for (const role of callRoles) if (kinds[role]) parts.push(roleOf(role).label + " " + kinds[role]);
  if (chunk.parallelWaves) parts.push(`含 ${chunk.parallelWaves} 组并发`);
  const t1 = formatStageTime(chunk.timeStart);
  const t2 = formatStageTime(chunk.timeEnd);
  if (t1 && t2) parts.push(t1 === t2 ? t1 : `${t1}–${t2}`);
  return parts.join(" · ");
}

function expandChunk(chunkKey) {
  if (!chunkKey) return;
  const next = new Set(expandedChunks.value);
  next.add(chunkKey);
  expandedChunks.value = next;
  hovered.value = null;
}

function toggleHistoryFold() {
  if (collapsedStageCount.value > 0) {
    collapseHistory.value = false;
  } else {
    expandedChunks.value = new Set();
    collapseHistory.value = true;
  }
  hovered.value = null;
  nextTick(() => {
    clampScroll();
    scheduleDraw();
  });
}

function resumeBadgeText(item, short = false) {
  if (!item || !item.runCount || item.runCount <= 1) {
    if (item?.resumed) return short ? "↻续" : "↻ 续做";
    return "";
  }
  if (item.resumed) {
    if (short) return `↻${item.runIndex}/${item.runCount}`;
    return item.resumedFromSeq !== null && item.resumedFromSeq !== undefined
      ? `↻ 续 #${item.resumedFromSeq}`
      : `↻ ${item.runIndex}/${item.runCount}`;
  }
  return short ? `1/${item.runCount}` : `第1/${item.runCount}轮`;
}

function resumeChainText(item) {
  if (!item?.runSeqs || item.runSeqs.length <= 1) return "";
  return item.runSeqs.map((s) => `#${s}`).join(" → ");
}

function isPeerSession(item) {
  if (!item || item.current || !item.runCount || item.runCount <= 1) return false;
  const focus = hoveredListSessionId.value || currentSessionId.value;
  return Boolean(focus && item.sessionId === focus);
}

function stageItemTitle(item) {
  const parts = [];
  const base = item.summary || item.fullTitle || item.label;
  if (base) parts.push(base);
  const chain = resumeChainText(item);
  if (chain) parts.push(`同会话调度：${chain}（第 ${item.runIndex}/${item.runCount} 轮）`);
  return parts.join("\n");
}

function clearFilters() {
  searchQuery.value = "";
  filterKind.value = "";
  onlyParallel.value = false;
  onlyRunning.value = false;
  onlyResumed.value = false;
  hovered.value = null;
}

function toggleFilter(kind) {
  filterKind.value = filterKind.value === kind ? "" : kind;
}

function toggleCompact() {
  compactOverride.value = !effectiveCompact.value;
}

function setViewMode(mode) {
  if (viewMode.value === mode) return;
  viewMode.value = mode;
  hovered.value = null;
  if (mode === "flow") {
    nextTick(() => {
      syncViewportSize();
      centerOnCurrent();
      scheduleDraw();
    });
  } else {
    nextTick(() => scrollListToCurrent());
  }
}

function cycleDirection() {
  const order = ["auto", "horizontal", "vertical"];
  const next = order[(order.indexOf(directionMode.value) + 1) % order.length];
  directionMode.value = next;
  if (next === "horizontal" && !props.overlay && viewWidth.value < HORIZONTAL_THRESHOLD) {
    const parentW = asideEl.value?.parentElement?.getBoundingClientRect()?.width || 0;
    if (parentW >= 1040) {
      panelWidth.value = Math.min(Math.round(parentW * 0.48), Math.max(HORIZONTAL_THRESHOLD + 40, 560));
    }
  }
  nextTick(() => {
    syncViewportSize();
    centerOnCurrent();
  });
}

function onSearchEnter() {
  const q = searchQuery.value.trim();
  if (!q) return;
  const root = rootStage.value;
  const candidates = filteredStages.value.filter((s) => !root || s.id !== root.id);
  if (!candidates.length) return;
  const seqMatch = /^#?(\d+)$/.exec(q);
  const seqNum = seqMatch ? Number(seqMatch[1]) : null;
  const target = (seqNum !== null ? candidates.find((s) => s.phaseSeq === seqNum) : null) || candidates[0];
  if (!target) return;
  if (target.current) {
    centerOnCurrent();
  } else {
    openStage(target);
  }
}

function openStage(stage) {
  if (!stage || stage.current) return;
  const raw = stage.stage || stage;
  if (raw.flowCall) {
    if (raw.sessionId && raw.sessionId !== raw.id) {
      selectedCall.value = "";
      emit("open", raw.sessionId, {
        runId: raw.runId || raw.sessionId,
        sessionId: raw.sessionId,
        startMsgSeq: Number.isFinite(raw.startMsgSeq) ? raw.startMsgSeq : null,
      });
      return;
    }
    selectedCall.value = stage.id;
    const seq = Number.isFinite(raw.jumpSeq) && raw.jumpSeq > 0
      ? raw.jumpSeq
      : (Number.isFinite(raw.anchor) && raw.anchor > 0 ? raw.anchor : null);
    emit("open", rootId.value || stage.id, {
      flowCallId: raw.reviewGroup ? "flow:" + raw.callId : stage.id,
      callId: raw.callId || String(stage.id).replace(/^flow:/, ""),
      kind: raw.kind,
      anchor: Number.isFinite(raw.anchor) ? raw.anchor : null,
      startMsgSeq: seq,
    });
    return;
  }
  selectedCall.value = "";
  const sid = stage.sessionId || stage.id;
  emit("open", sid, {
    runId: stage.id,
    sessionId: sid,
    startMsgSeq: Number.isFinite(stage.startMsgSeq) ? stage.startMsgSeq : null,
  });
}

function jumpToCallDetail(detail) {
  if (!detail || !rootId.value) return;
  selectedCall.value = "";
  const seq = Number.isFinite(detail.jumpSeq) && detail.jumpSeq > 0
    ? detail.jumpSeq
    : (Number.isFinite(detail.anchor) && detail.anchor > 0 ? detail.anchor : null);
  emit("open", rootId.value, { runId: rootId.value, sessionId: rootId.value, startMsgSeq: seq });
}

function closeCallDetail() {
  const closing = callDetail.value;
  selectedCall.value = "";
  if (closing?.current && rootId.value) {
    emit("open", rootId.value, { runId: rootId.value, sessionId: rootId.value });
  }
}

function clampScroll() {
  const z = zoom.value;
  const maxY = Math.max(0, layout.value.height * z - viewHeight.value);
  const maxX = Math.max(0, layout.value.width * z - viewWidth.value);
  scrollY.value = Math.max(0, Math.min(maxY, scrollY.value));
  scrollX.value = Math.max(0, Math.min(maxX, scrollX.value));
}

function centerOnNode(node) {
  if (!node) return;
  const z = zoom.value;
  const maxX = Math.max(0, layout.value.width * z - viewWidth.value);
  const maxY = Math.max(0, layout.value.height * z - viewHeight.value);
  scrollX.value = Math.max(0, Math.min(maxX, (node.x + node.w / 2) * z - viewWidth.value * 0.45));
  scrollY.value = Math.max(0, Math.min(maxY, (node.y + node.h / 2) * z - viewHeight.value * 0.45));
  clampScroll();
  scheduleDraw();
}

function scrollListToCurrent() {
  const el = listWrapEl.value;
  if (!el) return;
  const activeEl = el.querySelector("[data-current='true']");
  if (activeEl && typeof activeEl.scrollIntoView === "function") {
    activeEl.scrollIntoView({ block: "nearest", behavior: "auto" });
  }
}

function centerOnCurrent() {
  if (viewMode.value === "list") {
    scrollListToCurrent();
    return;
  }
  centerOnNode(layout.value.currentNode);
}

function jumpToLatest() {
  if (viewMode.value === "list") {
    const el = listWrapEl.value;
    if (!el) return;
    el.scrollTop = newestFirst.value ? 0 : el.scrollHeight;
    return;
  }
  const nodes = layout.value.nodes || [];
  let target = null;
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (nodes[i].running) {
      target = nodes[i];
      break;
    }
  }
  if (!target) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      if (nodes[i].kind !== "collapsed") {
        target = nodes[i];
        break;
      }
    }
  }
  centerOnNode(target || nodes[nodes.length - 1]);
}

function jumpToRoot() {
  const root = rootStage.value;
  if (!root) return;
  if (!root.current) {
    selectedCall.value = "";
    emit("open", root.id);
    return;
  }
  if (viewMode.value === "list") {
    if (listWrapEl.value) listWrapEl.value.scrollTop = 0;
  } else {
    centerOnNode(layout.value.nodes?.[0]);
  }
}

function setZoom(next) {
  const prev = zoom.value;
  const clamped = Math.max(0.6, Math.min(1.45, Math.round(next * 100) / 100));
  if (clamped === prev) return;
  const midX = (scrollX.value + viewWidth.value / 2) / prev;
  const midY = (scrollY.value + viewHeight.value / 2) / prev;
  zoom.value = clamped;
  scrollX.value = midX * clamped - viewWidth.value / 2;
  scrollY.value = midY * clamped - viewHeight.value / 2;
  clampScroll();
  scheduleDraw();
}

function resetView() {
  zoom.value = 1;
  centerOnCurrent();
}

// ---------- Resize handle (drag left edge to widen into horizontal LR flow) ----------
let resizeState = null;

function onResizeDown(e) {
  if (props.overlay || e.button !== 0) return;
  e.preventDefault();
  const rect = asideEl.value?.getBoundingClientRect();
  if (!rect) return;
  resizing.value = true;
  resizeState = { id: e.pointerId, startX: e.clientX, startW: rect.width };
  e.currentTarget?.setPointerCapture?.(e.pointerId);
}

function onResizeMove(e) {
  if (!resizeState || resizeState.id !== e.pointerId) return;
  const parentW = asideEl.value?.parentElement?.getBoundingClientRect()?.width || window.innerWidth;
  const maxW = Math.max(320, Math.min(780, Math.floor(parentW * 0.62)));
  const next = Math.max(268, Math.min(maxW, Math.round(resizeState.startW + (resizeState.startX - e.clientX))));
  panelWidth.value = next;
}

function onResizeUp(e) {
  if (!resizeState || resizeState.id !== e.pointerId) return;
  resizeState = null;
  resizing.value = false;
  e.currentTarget?.releasePointerCapture?.(e.pointerId);
}

// ---------- Static Canvas drawing helpers ----------
function roundedRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function drawRoleGlyph(ctx, kind, cx, cy, color) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1.45;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (kind === "browser_agent") {
    ctx.beginPath();
    ctx.arc(cx, cy, 5, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - 4.8, cy);
    ctx.lineTo(cx + 4.8, cy);
    ctx.stroke();
    ctx.beginPath();
    ctx.ellipse(cx, cy, 2.3, 5, 0, 0, Math.PI * 2);
    ctx.stroke();
  } else if (kind === "code_agent") {
    ctx.beginPath();
    ctx.moveTo(cx - 2.2, cy - 3.4);
    ctx.lineTo(cx - 5, cy);
    ctx.lineTo(cx - 2.2, cy + 3.4);
    ctx.moveTo(cx + 2.2, cy - 3.4);
    ctx.lineTo(cx + 5, cy);
    ctx.lineTo(cx + 2.2, cy + 3.4);
    ctx.moveTo(cx + 0.8, cy - 4);
    ctx.lineTo(cx - 0.8, cy + 4);
    ctx.stroke();
  } else if (kind === "ui_polish_agent") {
    ctx.beginPath();
    ctx.moveTo(cx, cy - 5);
    ctx.quadraticCurveTo(cx, cy, cx + 5, cy);
    ctx.quadraticCurveTo(cx, cy, cx, cy + 5);
    ctx.quadraticCurveTo(cx, cy, cx - 5, cy);
    ctx.quadraticCurveTo(cx, cy, cx, cy - 5);
    ctx.closePath();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, 1.2, 0, Math.PI * 2);
    ctx.fill();
  } else if (kind === "planner") {
    ctx.beginPath();
    ctx.rect(cx - 4.2, cy - 4.8, 8.4, 9.6);
    ctx.moveTo(cx - 2.2, cy - 1.6);
    ctx.lineTo(cx + 2.2, cy - 1.6);
    ctx.moveTo(cx - 2.2, cy + 1.2);
    ctx.lineTo(cx + 2.2, cy + 1.2);
    ctx.stroke();
  } else if (kind === "verifier") {
    ctx.beginPath();
    ctx.arc(cx, cy, 4.8, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - 2.2, cy + 0.1);
    ctx.lineTo(cx - 0.5, cy + 1.9);
    ctx.lineTo(cx + 2.6, cy - 1.8);
    ctx.stroke();
  } else if (kind === "audit" || kind === "precheck") {
    ctx.beginPath();
    ctx.moveTo(cx, cy - 5.1);
    ctx.lineTo(cx + 4.4, cy - 3.3);
    ctx.lineTo(cx + 4.4, cy + 0.5);
    ctx.quadraticCurveTo(cx + 4.2, cy + 3.8, cx, cy + 5.2);
    ctx.quadraticCurveTo(cx - 4.2, cy + 3.8, cx - 4.4, cy + 0.5);
    ctx.lineTo(cx - 4.4, cy - 3.3);
    ctx.closePath();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - 1.9, cy + 0.2);
    ctx.lineTo(cx - 0.4, cy + 1.7);
    ctx.lineTo(cx + 2.2, cy - 1.3);
    ctx.stroke();
  } else if (kind === "collapsed") {
    ctx.beginPath();
    ctx.moveTo(cx - 3.6, cy);
    ctx.lineTo(cx + 3.6, cy);
    ctx.moveTo(cx, cy - 3.6);
    ctx.lineTo(cx, cy + 3.6);
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.arc(cx, cy, 4.6, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, 1.9, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function clipText(ctx, text, maxWidth) {
  if (!text || maxWidth <= 8) return "";
  if (ctx.measureText(text).width <= maxWidth) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(text.slice(0, mid) + "…").width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? text.slice(0, lo) + "…" : "…";
}

function readTheme() {
  const el = viewportEl.value || document.documentElement;
  const cs = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
  const pick = (name, fallback) => cs?.getPropertyValue(name)?.trim() || fallback;
  return {
    bg: pick("--bg", "#f8fafc"),
    surface: pick("--surface", "#ffffff"),
    surface2: pick("--surface-2", "#f1f5f9"),
    border: pick("--border", "#e2e8f0"),
    borderStrong: pick("--border-strong", "#cbd5e1"),
    text: pick("--text", "#0f172a"),
    text2: pick("--text-2", "#334155"),
    muted: pick("--muted", "#64748b"),
    faint: pick("--faint", "#94a3b8"),
    accent: pick("--accent", "#3b82f6"),
    ok: pick("--ok", "#10b981"),
  };
}

function getScrollMetrics() {
  const W = Math.max(1, Math.floor(viewWidth.value));
  const H = Math.max(1, Math.floor(viewHeight.value));
  const z = zoom.value;
  const contentW = layout.value.width * z;
  const contentH = layout.value.height * z;
  const hasV = contentH > H + 2;
  const hasH = contentW > W + 2;
  const pad = 6;
  const vTrack = H - pad * 2 - (hasH ? 10 : 0);
  const vThumb = hasV ? Math.max(28, (H / contentH) * vTrack) : 0;
  const vMax = Math.max(1, contentH - H);
  const vY = pad + (scrollY.value / vMax) * Math.max(0, vTrack - vThumb);

  const hTrack = W - pad * 2 - (hasV ? 10 : 0);
  const hThumb = hasH ? Math.max(28, (W / contentW) * hTrack) : 0;
  const hMax = Math.max(1, contentW - W);
  const hX = pad + (scrollX.value / hMax) * Math.max(0, hTrack - hThumb);

  return { W, H, hasV, hasH, pad, vTrack, vThumb, vMax, vY, hTrack, hThumb, hMax, hX };
}

let drawFrameId = 0;

function draw() {
  drawFrameId = 0;
  if (viewMode.value !== "flow") return;
  const canvas = canvasEl.value;
  if (!canvas) return;
  const W = Math.max(1, Math.floor(viewWidth.value));
  const H = Math.max(1, Math.floor(viewHeight.value));
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const targetW = Math.round(W * dpr);
  const targetH = Math.round(H * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const theme = readTheme();
  const z = zoom.value;
  const sx = scrollX.value;
  const sy = scrollY.value;
  const graph = layout.value;
  const hoverId = hovered.value?.id || "";
  const focusSessionId = hovered.value && hovered.value.kind !== "collapsed" && hovered.value.runCount > 1
    ? hovered.value.sessionId
    : (graph.currentNode && graph.currentNode.runCount > 1 ? graph.currentNode.sessionId : "");

  ctx.save();
  ctx.scale(dpr, dpr);

  // Subtle dot-grid canvas backdrop
  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, W, H);
  const step = 18 * z;
  if (step >= 10) {
    ctx.fillStyle = theme.border;
    const ox = ((-sx % step) + step) % step;
    const oy = ((-sy % step) + step) % step;
    for (let x = ox; x < W; x += step) {
      for (let y = oy; y < H; y += step) {
        ctx.fillRect(x - 0.6, y - 0.6, 1.3, 1.3);
      }
    }
  }

  ctx.save();
  ctx.translate(-sx, -sy);
  ctx.scale(z, z);

  // 0) Concurrent / parallel group containers
  for (const grp of graph.parallelGroups || []) {
    ctx.save();
    roundedRect(ctx, grp.x, grp.y, grp.w, grp.h, 11);
    ctx.fillStyle = grp.running
      ? "rgba(79, 70, 229, 0.065)"
      : grp.active
        ? "rgba(79, 70, 229, 0.05)"
        : "rgba(99, 102, 241, 0.03)";
    ctx.fill();
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = grp.running || grp.active ? "#818cf8" : theme.borderStrong;
    ctx.lineWidth = grp.running ? 1.4 : 1.1;
    ctx.stroke();
    ctx.setLineDash([]);

    const badge = `并发 ×${grp.count}${grp.seq !== null ? " · #" + grp.seq : ""}`;
    ctx.font = "600 9.5px ui-monospace, SFMono-Regular, Menlo, monospace";
    const bw = Math.ceil(ctx.measureText(badge).width) + 12;
    roundedRect(ctx, grp.x + 8, grp.y + 4, bw, 15, 7.5);
    ctx.fillStyle = grp.running || grp.active ? "#eef2ff" : theme.surface;
    ctx.fill();
    ctx.strokeStyle = grp.running || grp.active ? "#a5b4fc" : theme.border;
    ctx.lineWidth = 0.8;
    ctx.stroke();
    ctx.fillStyle = grp.running || grp.active ? "#4f46e5" : theme.muted;
    ctx.textBaseline = "middle";
    ctx.fillText(badge, grp.x + 14, grp.y + 11.8);
    ctx.restore();
  }

  // 1) Static edges (inactive first, active/running on top — no animated particles)
  const sortedEdges = [...graph.edges].sort((a, b) => Number(a.active || a.running) - Number(b.active || b.running));
  for (const edge of sortedEdges) {
    const meta = roleOf(edge.kind);
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(edge.from.x, edge.from.y);
    ctx.bezierCurveTo(edge.c1.x, edge.c1.y, edge.c2.x, edge.c2.y, edge.to.x, edge.to.y);

    if (edge.type === "spine-faint" || edge.kind === "collapsed") {
      ctx.setLineDash([3, 4]);
      ctx.strokeStyle = edge.active ? meta.accent : theme.borderStrong;
      ctx.globalAlpha = edge.active ? 0.55 : 0.6;
      ctx.lineWidth = 1.25;
      ctx.stroke();
    } else if (edge.running) {
      ctx.strokeStyle = meta.accent;
      ctx.globalAlpha = 0.2;
      ctx.lineWidth = 4.5;
      ctx.stroke();
      ctx.globalAlpha = 0.92;
      ctx.lineWidth = 1.9;
      ctx.stroke();
    } else if (edge.active) {
      ctx.strokeStyle = edge.kind === "main" ? theme.accent : meta.accent;
      ctx.globalAlpha = 0.18;
      ctx.lineWidth = 4;
      ctx.stroke();
      ctx.globalAlpha = 0.88;
      ctx.lineWidth = 1.8;
      ctx.stroke();
    } else {
      ctx.strokeStyle = theme.borderStrong;
      ctx.globalAlpha = 0.85;
      ctx.lineWidth = 1.3;
      ctx.stroke();
    }
    ctx.restore();
  }

  // 2) Spine junction dots / fork diamonds
  for (const j of graph.junctions) {
    const meta = j.kind === "fork" || j.kind === "merge" ? ROLE_META.main : roleOf(j.kind);
    ctx.save();
    if (j.fork) {
      ctx.translate(j.x, j.y);
      ctx.rotate(Math.PI / 4);
      ctx.fillStyle = j.active || j.running ? meta.accent : theme.surface;
      ctx.strokeStyle = j.active || j.running ? meta.accent : theme.borderStrong;
      ctx.lineWidth = 1.5;
      ctx.fillRect(-3.6, -3.6, 7.2, 7.2);
      ctx.strokeRect(-3.6, -3.6, 7.2, 7.2);
    } else {
      ctx.beginPath();
      ctx.arc(j.x, j.y, j.active ? 3.6 : 2.7, 0, Math.PI * 2);
      ctx.fillStyle = j.active || j.running ? meta.accent : theme.surface;
      ctx.strokeStyle = j.active || j.running ? meta.accent : theme.borderStrong;
      ctx.lineWidth = 1.5;
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  // 3) Stage nodes (including collapsible history buckets)
  for (const node of graph.nodes) {
    const isHover = node.id === hoverId;

    if (node.kind === "collapsed") {
      ctx.save();
      roundedRect(ctx, node.x, node.y, node.w, node.h, 8);
      ctx.fillStyle = isHover ? theme.surface : theme.surface2;
      ctx.fill();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = isHover ? theme.accent : theme.borderStrong;
      ctx.lineWidth = isHover ? 1.35 : 1.1;
      ctx.stroke();
      ctx.setLineDash([]);

      const iconSize = 18;
      const iconX = node.x + 8;
      const iconY = node.y + (node.h - iconSize) / 2;
      roundedRect(ctx, iconX, iconY, iconSize, iconSize, 5);
      ctx.fillStyle = isHover ? "#eef2ff" : theme.surface;
      ctx.fill();
      drawRoleGlyph(ctx, "collapsed", iconX + iconSize / 2, iconY + iconSize / 2, isHover ? theme.accent : theme.muted);

      const textX = iconX + iconSize + 7;
      const rangeText = node.seqStart !== null && node.seqEnd !== null
        ? (node.seqStart === node.seqEnd ? `#${node.seqStart}` : `#${node.seqStart}–#${node.seqEnd}`)
        : "展开";
      ctx.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
      const pillW = Math.ceil(ctx.measureText(rangeText).width) + 12;
      const availW = Math.max(36, node.x + node.w - textX - pillW - 14);

      ctx.font = "500 11px system-ui, -apple-system, 'Segoe UI', sans-serif";
      ctx.fillStyle = isHover ? theme.text : theme.text2;
      ctx.textBaseline = "middle";
      ctx.fillText(clipText(ctx, node.label, availW), textX, node.y + node.h / 2 + 0.5);

      const px = node.x + node.w - pillW - 8;
      const py = node.y + (node.h - 17) / 2;
      roundedRect(ctx, px, py, pillW, 17, 8.5);
      ctx.fillStyle = theme.surface;
      ctx.fill();
      ctx.font = "600 9.5px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillStyle = isHover ? theme.accent : theme.muted;
      ctx.textAlign = "center";
      ctx.fillText(rangeText, px + pillW / 2, py + 9);
      ctx.textAlign = "left";
      ctx.restore();
      continue;
    }

    const meta = roleOf(node.kind);
    const isActive = node.current;
    const isPeer = !isActive && Boolean(focusSessionId && node.sessionId === focusSessionId);

    ctx.save();
    if (isActive || isHover || isPeer) {
      ctx.shadowColor = isActive ? meta.accent + "30" : isPeer ? meta.accent + "22" : "rgba(15, 23, 42, 0.1)";
      ctx.shadowBlur = isActive ? 10 : 7;
      ctx.shadowOffsetY = isActive ? 2 : 1;
    } else {
      ctx.shadowColor = "rgba(15, 23, 42, 0.04)";
      ctx.shadowBlur = 3;
      ctx.shadowOffsetY = 1;
    }

    roundedRect(ctx, node.x, node.y, node.w, node.h, 9);
    ctx.fillStyle = isActive ? meta.soft : isPeer ? meta.soft : theme.surface;
    if (isPeer) ctx.globalAlpha = 0.72;
    ctx.fill();
    ctx.globalAlpha = 1;

    ctx.shadowColor = "transparent";
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    if (isPeer && !isHover) ctx.setLineDash([4, 2.5]);
    ctx.strokeStyle = isActive || isHover || isPeer ? meta.accent : theme.border;
    ctx.lineWidth = isActive ? 1.7 : isHover || isPeer ? 1.35 : 1;
    ctx.stroke();
    ctx.setLineDash([]);

    // Left colored accent strip
    ctx.save();
    roundedRect(ctx, node.x, node.y, node.w, node.h, 9);
    ctx.clip();
    ctx.fillStyle = meta.accent;
    ctx.globalAlpha = isActive ? 1 : 0.72;
    ctx.fillRect(node.x, node.y, 3.5, node.h);
    ctx.restore();

    const narrow = node.w < 165;
    const dense = node.h <= 38;
    const iconBgX = node.x + (narrow ? 9 : 11);
    const iconSize = narrow || dense ? 20 : 23;
    const iconBgY = node.y + (node.h - iconSize) / 2;
    roundedRect(ctx, iconBgX, iconBgY, iconSize, iconSize, 6.5);
    ctx.fillStyle = isActive ? theme.surface : meta.soft;
    ctx.fill();
    drawRoleGlyph(ctx, node.kind, iconBgX + iconSize / 2, iconBgY + iconSize / 2, meta.accent);

    const textX = iconBgX + iconSize + (narrow ? 6 : 8);
    const rightReserve = node.running ? 17 : 8;
    const availW = node.x + node.w - textX - rightReserve;

    if (node.kind === "main") {
      ctx.font = "600 12px system-ui, -apple-system, 'Segoe UI', sans-serif";
      ctx.fillStyle = theme.text;
      ctx.textBaseline = "middle";
      ctx.fillText(clipText(ctx, node.label, availW), textX, node.y + node.h * 0.37);

      ctx.font = "500 10.5px system-ui, -apple-system, 'Segoe UI', sans-serif";
      ctx.fillStyle = meta.accent;
      const sub = node.running
        ? `主控 · 执行中 · ${totalChildCount.value} 阶段`
        : hasActiveFilter.value
          ? `主控 · 命中 ${matchedChildCount.value}/${totalChildCount.value} 阶段`
          : `主控 · ${totalChildCount.value} 阶段`;
      ctx.fillText(clipText(ctx, sub, availW), textX, node.y + node.h * 0.71);
    } else if (narrow) {
      ctx.font = "600 11px system-ui, -apple-system, 'Segoe UI', sans-serif";
      ctx.fillStyle = isActive ? meta.accent : theme.text;
      ctx.textBaseline = "middle";
      const rBadge = resumeBadgeText(node, true);
      const baseTitle = node.seq !== null ? `${meta.label} #${node.seq}` : node.label;
      const titleText = rBadge ? `${baseTitle} ${rBadge}` : baseTitle;
      ctx.fillText(clipText(ctx, titleText, availW), textX, node.y + node.h * 0.36);

      ctx.font = "400 10px system-ui, -apple-system, 'Segoe UI', sans-serif";
      ctx.fillStyle = theme.muted;
      const timeStr = formatStageTime(node.stage.updated);
      const sub = node.summary || (node.running ? "运行中" : timeStr || (node.parallel ? "并发分支" : meta.label));
      ctx.fillText(clipText(ctx, sub, availW), textX, node.y + node.h * 0.72);
    } else {
      ctx.font = dense
        ? "600 11.5px system-ui, -apple-system, 'Segoe UI', sans-serif"
        : "600 12px system-ui, -apple-system, 'Segoe UI', sans-serif";
      ctx.fillStyle = isActive ? meta.accent : theme.text;
      ctx.textBaseline = "middle";
      const seqLabel = node.seq !== null ? `#${node.seq}` : "";
      let seqPillW = 0;
      if (seqLabel) {
        ctx.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
        seqPillW = Math.ceil(ctx.measureText(seqLabel).width) + 12;
      }
      const rBadge = resumeBadgeText(node, false);
      let resumePillW = 0;
      if (rBadge) {
        ctx.font = "600 9.5px system-ui, -apple-system, 'Segoe UI', sans-serif";
        resumePillW = Math.ceil(ctx.measureText(rBadge).width) + 10;
      }
      ctx.font = dense
        ? "600 11.5px system-ui, -apple-system, 'Segoe UI', sans-serif"
        : "600 12px system-ui, -apple-system, 'Segoe UI', sans-serif";
      const primaryLine = node.stage.flowCall && !node.stage.reviewGroup ? `${meta.label}调用` : `${node.stage.reviewGroup ? node.stage.title : meta.label}阶段`;
      const topRightUsed = seqPillW + (resumePillW ? resumePillW + 4 : 0);
      const clippedPrimary = clipText(ctx, primaryLine, Math.max(40, availW - topRightUsed - 6));
      ctx.fillText(clippedPrimary, textX, node.y + node.h * 0.36);

      if (rBadge) {
        const primaryW = Math.ceil(ctx.measureText(clippedPrimary).width);
        const rx = textX + primaryW + 5;
        const maxRx = node.x + node.w - rightReserve - seqPillW - resumePillW - 4;
        if (rx <= maxRx + 2) {
          const ry = node.y + node.h * 0.36 - 7.5;
          roundedRect(ctx, rx, ry, resumePillW, 15, 7.5);
          ctx.fillStyle = node.resumed ? "#fffbeb" : theme.surface2;
          ctx.fill();
          ctx.strokeStyle = node.resumed ? "#f59e0b" : theme.borderStrong;
          ctx.lineWidth = 0.75;
          ctx.stroke();
          ctx.font = "600 9.5px system-ui, -apple-system, 'Segoe UI', sans-serif";
          ctx.fillStyle = node.resumed ? "#b45309" : theme.muted;
          ctx.textAlign = "center";
          ctx.fillText(rBadge, rx + resumePillW / 2, ry + 8);
          ctx.textAlign = "left";
        }
      }

      ctx.font = "400 10.5px system-ui, -apple-system, 'Segoe UI', sans-serif";
      ctx.fillStyle = theme.muted;
      const timeStr = formatStageTime(node.stage.updated);
      const targetTag = targetBadgeText(node.stage);
      const prefixParts = [];
      if (targetTag) prefixParts.push(`[${targetTag}]`);
      if (node.running) prefixParts.push("执行中");
      else if (timeStr) prefixParts.push(timeStr);
      const prefix = prefixParts.join(" ");
      const subText = node.summary
        ? (prefix ? `${prefix} · ${node.summary}` : node.summary)
        : (node.running ? `${prefix}${timeStr ? " · " + timeStr : ""}` : (prefix || node.label));
      ctx.fillText(clipText(ctx, subText, Math.max(40, availW - seqPillW - 6)), textX, node.y + node.h * 0.72);

      if (seqLabel) {
        const px = node.x + node.w - rightReserve - seqPillW;
        const py = node.y + (node.h - 17) / 2;
        roundedRect(ctx, px, py, seqPillW, 17, 8.5);
        ctx.fillStyle = isActive ? theme.surface : theme.surface2;
        ctx.fill();
        ctx.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx.fillStyle = isActive ? meta.accent : theme.muted;
        ctx.textAlign = "center";
        ctx.fillText(seqLabel, px + seqPillW / 2, py + 9);
        ctx.textAlign = "left";
      }
    }

    // Static running indicator dot (no pulsing animation)
    if (node.running) {
      const dx = node.x + node.w - 10;
      const dy = node.y + node.h / 2;
      ctx.beginPath();
      ctx.arc(dx, dy, 5.2, 0, Math.PI * 2);
      ctx.fillStyle = meta.accent;
      ctx.globalAlpha = 0.2;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(dx, dy, 3, 0, Math.PI * 2);
      ctx.globalAlpha = 1;
      ctx.fill();
    }

    ctx.restore();
  }

  // 3.5) Static dashed resume-chain arc connecting visible runs of the hovered or active multi-run session
  if (focusSessionId) {
    const chainNodes = graph.nodes.filter((n) => n.kind !== "collapsed" && n.sessionId === focusSessionId);
    if (chainNodes.length >= 2) {
      const meta = roleOf(chainNodes[0].kind);
      ctx.save();
      ctx.strokeStyle = meta.accent;
      ctx.fillStyle = meta.accent;
      ctx.globalAlpha = 0.85;
      ctx.lineWidth = 1.4;
      ctx.setLineDash([4, 3]);
      for (let i = 0; i < chainNodes.length - 1; i++) {
        const a = chainNodes[i];
        const b = chainNodes[i + 1];
        if (graph.direction === "horizontal") {
          const x1 = a.x + a.w / 2;
          const y1 = a.y + a.h;
          const x2 = b.x + b.w / 2;
          const y2 = b.y + b.h;
          const bendY = Math.max(y1, y2) + 22;
          ctx.beginPath();
          ctx.moveTo(x1, y1 + 1);
          ctx.bezierCurveTo(x1, bendY, x2, bendY, x2, y2 + 3);
          ctx.stroke();
          // Static arrowhead pointing up into target card
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(x2, y2 + 1);
          ctx.lineTo(x2 - 3.2, y2 + 6.5);
          ctx.lineTo(x2 + 3.2, y2 + 6.5);
          ctx.closePath();
          ctx.fill();
          ctx.setLineDash([4, 3]);
        } else {
          const x1 = a.x + a.w;
          const y1 = a.y + a.h / 2;
          const x2 = b.x + b.w;
          const y2 = b.y + b.h / 2;
          const bendX = Math.max(x1, x2) + 11;
          ctx.beginPath();
          ctx.moveTo(x1 + 1, y1);
          ctx.bezierCurveTo(bendX, y1, bendX, y2, x2 + 3, y2);
          ctx.stroke();
          // Static arrowhead pointing left into resumed card
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(x2 + 1, y2);
          ctx.lineTo(x2 + 6.5, y2 - 3.2);
          ctx.lineTo(x2 + 6.5, y2 + 3.2);
          ctx.closePath();
          ctx.fill();
          ctx.setLineDash([4, 3]);
        }
      }
      ctx.restore();
    }
  }

  ctx.restore();

  // 4) Interactive static scrollbar indicators
  const sm = getScrollMetrics();
  if (sm.hasV) {
    roundedRect(ctx, W - 8, sm.vY, 5, sm.vThumb, 2.5);
    ctx.fillStyle = theme.faint;
    ctx.globalAlpha = dragging.value ? 0.7 : 0.42;
    ctx.fill();
  }
  if (sm.hasH) {
    roundedRect(ctx, sm.hX, H - 8, sm.hThumb, 5, 2.5);
    ctx.fillStyle = theme.faint;
    ctx.globalAlpha = dragging.value ? 0.7 : 0.42;
    ctx.fill();
  }

  ctx.restore();
}

function scheduleDraw() {
  if (drawFrameId || viewMode.value !== "flow") return;
  drawFrameId = requestAnimationFrame(draw);
}

// ---------- Pointer & wheel interaction (canvas pan + direct scrollbar scrub) ----------
let pointerState = null;

function eventToGraph(e) {
  const rect = canvasEl.value?.getBoundingClientRect();
  if (!rect) return { gx: 0, gy: 0, lx: 0, ly: 0 };
  const lx = e.clientX - rect.left;
  const ly = e.clientY - rect.top;
  return {
    lx,
    ly,
    gx: (lx + scrollX.value) / zoom.value,
    gy: (ly + scrollY.value) / zoom.value,
  };
}

function onPointerDown(e) {
  if (e.button !== 0) return;
  const { lx, ly } = eventToGraph(e);
  const sm = getScrollMetrics();

  // Direct vertical scrollbar click / drag
  if (sm.hasV && lx >= sm.W - 14 && ly >= sm.pad && ly <= sm.pad + sm.vTrack) {
    const insideThumb = ly >= sm.vY && ly <= sm.vY + sm.vThumb;
    const ratio = Math.max(0, Math.min(1, (ly - sm.pad - sm.vThumb / 2) / Math.max(1, sm.vTrack - sm.vThumb)));
    if (!insideThumb) {
      scrollY.value = ratio * sm.vMax;
      clampScroll();
      scheduleDraw();
    }
    dragging.value = true;
    hovered.value = null;
    pointerState = {
      id: e.pointerId,
      mode: "vscroll",
      startY: e.clientY,
      startScrollY: scrollY.value,
      trackSpan: Math.max(1, sm.vTrack - sm.vThumb),
      maxScroll: sm.vMax,
      moved: true,
    };
    canvasEl.value?.setPointerCapture?.(e.pointerId);
    return;
  }

  // Direct horizontal scrollbar click / drag
  if (sm.hasH && ly >= sm.H - 14 && lx >= sm.pad && lx <= sm.pad + sm.hTrack) {
    const insideThumb = lx >= sm.hX && lx <= sm.hX + sm.hThumb;
    const ratio = Math.max(0, Math.min(1, (lx - sm.pad - sm.hThumb / 2) / Math.max(1, sm.hTrack - sm.hThumb)));
    if (!insideThumb) {
      scrollX.value = ratio * sm.hMax;
      clampScroll();
      scheduleDraw();
    }
    dragging.value = true;
    hovered.value = null;
    pointerState = {
      id: e.pointerId,
      mode: "hscroll",
      startX: e.clientX,
      startScrollX: scrollX.value,
      trackSpan: Math.max(1, sm.hTrack - sm.hThumb),
      maxScroll: sm.hMax,
      moved: true,
    };
    canvasEl.value?.setPointerCapture?.(e.pointerId);
    return;
  }

  pointerState = {
    id: e.pointerId,
    mode: "pan",
    startX: e.clientX,
    startY: e.clientY,
    startScrollX: scrollX.value,
    startScrollY: scrollY.value,
    moved: false,
  };
  canvasEl.value?.setPointerCapture?.(e.pointerId);
}

function syncTooltipPosition() {
  const node = hovered.value;
  const ttEl = tooltipEl.value;
  const aside = asideEl.value;
  const vp = viewportEl.value;
  if (viewMode.value !== "flow" || !node || !ttEl || !aside || !vp) return;
  const asideRect = aside.getBoundingClientRect();
  const vpRect = vp.getBoundingClientRect();
  const ttHeight = ttEl.getBoundingClientRect().height || ttEl.offsetHeight || 0;
  const z = zoom.value;
  const pos = computeStageTooltipTop({
    nodeTop: node.y * z - scrollY.value,
    nodeBottom: (node.y + node.h) * z - scrollY.value,
    canvasTop: vpRect.top - asideRect.top - (aside.clientTop || 0),
    canvasHeight: vpRect.height || viewHeight.value,
    containerHeight: aside.clientHeight || asideRect.height,
    tooltipHeight: ttHeight,
  });
  tooltipTop.value = pos.top;
  tooltipPlacement.value = pos.placement;
  tooltipMeasured.value = true;
}

function updateHoverFromEvent(e) {
  const { gx, gy } = eventToGraph(e);
  const hit = hitTestStageNode(layout.value, gx, gy);
  if (hit?.id !== hovered.value?.id) {
    hovered.value = hit;
    scheduleDraw();
  } else if (hit) {
    syncTooltipPosition();
  }
}

function onPointerMove(e) {
  if (pointerState && pointerState.id === e.pointerId) {
    if (pointerState.mode === "vscroll") {
      const dy = e.clientY - pointerState.startY;
      scrollY.value = pointerState.startScrollY + (dy / pointerState.trackSpan) * pointerState.maxScroll;
      clampScroll();
      scheduleDraw();
      return;
    }
    if (pointerState.mode === "hscroll") {
      const dx = e.clientX - pointerState.startX;
      scrollX.value = pointerState.startScrollX + (dx / pointerState.trackSpan) * pointerState.maxScroll;
      clampScroll();
      scheduleDraw();
      return;
    }
    const dx = e.clientX - pointerState.startX;
    const dy = e.clientY - pointerState.startY;
    if (!pointerState.moved && Math.hypot(dx, dy) > 4) {
      pointerState.moved = true;
      dragging.value = true;
      hovered.value = null;
    }
    if (pointerState.moved) {
      scrollX.value = pointerState.startScrollX - dx;
      scrollY.value = pointerState.startScrollY - dy;
      clampScroll();
      scheduleDraw();
      return;
    }
  }
  const { gx, gy } = eventToGraph(e);
  const hit = hitTestStageNode(layout.value, gx, gy);
  if (hit?.id !== hovered.value?.id) {
    hovered.value = hit;
    scheduleDraw();
  }
}

function onPointerUp(e) {
  if (!pointerState || pointerState.id !== e.pointerId) return;
  const moved = pointerState.moved;
  const mode = pointerState.mode;
  pointerState = null;
  dragging.value = false;
  canvasEl.value?.releasePointerCapture?.(e.pointerId);
  if (mode === "pan" && !moved) {
    const { gx, gy } = eventToGraph(e);
    const hit = hitTestStageNode(layout.value, gx, gy);
    if (hit) {
      if (hit.kind === "collapsed") {
        expandChunk(hit.chunkKey);
      } else if (!hit.current) {
        openStage(hit);
      }
    }
  }
  scheduleDraw();
}

function onPointerLeave() {
  if (hovered.value) {
    hovered.value = null;
    scheduleDraw();
  }
}

function onWheel(e) {
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    setZoom(zoom.value + (e.deltaY < 0 ? 0.1 : -0.1));
    updateHoverFromEvent(e);
    return;
  }
  e.preventDefault();
  const z = zoom.value;
  const canScrollX = layout.value.width * z > viewWidth.value + 2;
  const canScrollY = layout.value.height * z > viewHeight.value + 2;
  if (effectiveDirection.value === "horizontal" && canScrollX && !e.shiftKey && Math.abs(e.deltaX) < Math.abs(e.deltaY) && !canScrollY) {
    scrollX.value += e.deltaY;
  } else if (effectiveDirection.value === "horizontal" && e.shiftKey) {
    scrollX.value += e.deltaY;
  } else if (effectiveDirection.value === "horizontal" && canScrollX && Math.abs(e.deltaX) === 0) {
    scrollX.value += e.deltaY;
  } else {
    scrollY.value += e.deltaY;
    scrollX.value += e.deltaX;
  }
  clampScroll();
  updateHoverFromEvent(e);
  scheduleDraw();
}

function syncViewportSize() {
  const el = viewportEl.value;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) {
    const prevDir = effectiveDirection.value;
    viewWidth.value = rect.width;
    viewHeight.value = rect.height;
    clampScroll();
    if (effectiveDirection.value !== prevDir) centerOnCurrent();
    if (hovered.value) nextTick(() => syncTooltipPosition());
    scheduleDraw();
  }
}

let ro;
onMounted(() => {
  const el = viewportEl.value;
  if (el) {
    syncViewportSize();
    if (typeof ResizeObserver === "function") {
      ro = new ResizeObserver(syncViewportSize);
      ro.observe(el);
    }
  }
  centerOnCurrent();
  scheduleDraw();
});

onBeforeUnmount(() => {
  ro?.disconnect();
  if (drawFrameId) cancelAnimationFrame(drawFrameId);
  drawFrameId = 0;
});

watch(rootId, (next, prev) => {
  if (prev && next !== prev) {
    clearFilters();
    expandedChunks.value = new Set();
    collapseHistory.value = true;
  }
});

watch(currentStageId, (id) => {
  const cur = props.stages.find((s) => s.id === id);
  if (cur?.flowCall) selectedCall.value = id;
  else if (selectedCall.value && id && id !== selectedCall.value) selectedCall.value = "";
  nextTick(() => {
    clampScroll();
    centerOnCurrent();
  });
}, { immediate: true });

watch(hovered, (node) => {
  if (!node) {
    tooltipMeasured.value = false;
    return;
  }
  nextTick(() => syncTooltipPosition());
});

watch(layout, (nextLayout) => {
  clampScroll();
  if (hovered.value) {
    const fresh = nextLayout.nodes?.find((n) => n.id === hovered.value.id) || null;
    hovered.value = fresh;
    if (fresh) nextTick(() => syncTooltipPosition());
  }
  scheduleDraw();
});

watch(() => props.open, (isOpen) => {
  if (isOpen) {
    setTimeout(() => {
      syncViewportSize();
      centerOnCurrent();
      scheduleDraw();
    }, 0);
  } else {
    hovered.value = null;
  }
});
</script>

<template>
  <aside
    v-if="open"
    ref="asideEl"
    class="stage-flow-aside"
    :class="{ overlay, resizing }"
    :style="asideStyle"
    aria-label="执行流程树"
  >
    <div
      v-if="!overlay"
      class="flow-resizer"
      title="拖动调整宽度（拉宽自动切换为从左到右横排）"
      aria-hidden="true"
      @pointerdown="onResizeDown"
      @pointermove="onResizeMove"
      @pointerup="onResizeUp"
      @pointercancel="onResizeUp"
    ></div>

    <header class="flow-head">
      <div class="flow-title">
        <Icon name="graph" :size="15" />
        <strong>执行流程</strong>
        <span class="flow-count">{{ hasActiveFilter ? `${matchedChildCount}/${totalChildCount}` : expandedStages.length }}</span>
      </div>
      <div class="flow-actions">
        <div class="mode-seg" role="tablist" aria-label="视图模式">
          <button
            type="button"
            role="tab"
            :aria-selected="viewMode === 'list'"
            :class="{ active: viewMode === 'list' }"
            title="紧凑目录列表（支持最新在前与快速筛选）"
            @click="setViewMode('list')"
          >列表</button>
          <button
            type="button"
            role="tab"
            :aria-selected="viewMode === 'flow'"
            :class="{ active: viewMode === 'flow' }"
            title="可视化执行流程树（支持并发分叉视图）"
            @click="setViewMode('flow')"
          >树图</button>
        </div>
        <button type="button" class="icon sm" title="收起流程面板" aria-label="收起流程面板" @click="emit('close')"><Icon name="close" :size="14" /></button>
      </div>
    </header>

    <div class="flow-search-bar">
      <label class="search-box">
        <Icon name="search" :size="13" />
        <input
          v-model="searchQuery"
          type="search"
          aria-label="搜索阶段或序号"
          placeholder="搜任务摘要或 #序号，回车直达…"
          autocomplete="off"
          @keydown.enter.prevent="onSearchEnter"
        />
        <button
          v-if="searchQuery"
          type="button"
          class="search-clear"
          title="清空搜索"
          aria-label="清空搜索"
          @click="searchQuery = ''"
        ><Icon name="close" :size="11" /></button>
      </label>
    </div>

    <div class="flow-legend">
      <template v-for="role in callRoles" :key="role">
        <button v-if="counts[role]" type="button" class="legend-pill" :class="{ active: filterKind === role }"
          :aria-pressed="filterKind === role" :title="'仅看' + roleOf(role).label + '调用'" @click="toggleFilter(role)"
        ><i aria-hidden="true" :style="{ background: roleOf(role).accent }"></i>{{ roleOf(role).label }} {{ counts[role] }}</button>
      </template>
      <button
        v-if="counts.browser_agent"
        type="button"
        class="legend-pill browser"
        :class="{ active: filterKind === 'browser_agent' }"
        title="仅看浏览器阶段"
        @click="toggleFilter('browser_agent')"
      ><i aria-hidden="true"></i>浏览器 {{ counts.browser_agent }}</button>
      <button
        v-if="counts.code_agent"
        type="button"
        class="legend-pill code"
        :class="{ active: filterKind === 'code_agent' }"
        title="仅看编码阶段"
        @click="toggleFilter('code_agent')"
      ><i aria-hidden="true"></i>编码 {{ counts.code_agent }}</button>
      <button
        v-if="counts.ui_polish_agent"
        type="button"
        class="legend-pill ui-polish"
        :class="{ active: filterKind === 'ui_polish_agent' }"
        title="仅看 UI 精调阶段"
        @click="toggleFilter('ui_polish_agent')"
      ><i aria-hidden="true"></i>UI 精调 {{ counts.ui_polish_agent }}</button>
      <button
        v-if="counts.parallelWaves"
        type="button"
        class="legend-pill parallel"
        :class="{ active: onlyParallel }"
        title="仅看同一序号并发执行的阶段"
        @click="onlyParallel = !onlyParallel"
      >并发 {{ counts.parallelWaves }}</button>
      <button
        v-if="counts.resumed"
        type="button"
        class="legend-pill resumed"
        :class="{ active: onlyResumed }"
        title="仅看含续做（resume）的阶段调度链"
        @click="onlyResumed = !onlyResumed"
      >↻ 续做 {{ counts.resumed }}</button>
      <button
        v-if="counts.running"
        type="button"
        class="legend-pill live"
        :class="{ active: onlyRunning }"
        title="仅看正在执行中的阶段"
        @click="onlyRunning = !onlyRunning"
      ><i aria-hidden="true"></i>执行中 {{ counts.running }}</button>
      <button
        v-if="hasActiveFilter"
        type="button"
        class="filter-reset"
        @click="clearFilters"
      >清空</button>
    </div>

    <small v-if="truncatedCalls" class="flow-note">仅显示最近 512 条顾问和审计调用记录</small>
    <div v-if="callDetail" class="flow-call-detail" role="status">
      <div class="flow-call-detail-body">
        <div><strong>{{ roleOf(callDetail.kind).label }}</strong> · {{ callDetail.resultSummary }}</div>
        <small v-if="callDetail.preview" class="flow-call-preview">{{ callDetail.preview }}</small>
        <small v-else-if="callDetail.reviewGroup">展开复核阶段可查看每一次实际调用、补读和原始诊断。</small>
        <small v-else-if="callDetail.callStatus === 'returned'">已返回表示收到响应，不代表验收通过。</small>
        <button
          v-if="rootId && (Number.isFinite(callDetail.jumpSeq) || Number.isFinite(callDetail.anchor))"
          type="button"
          class="tool-chip flow-call-jump"
          @click="jumpToCallDetail(callDetail)"
        >定位到主控记录</button>
      </div>
      <button type="button" class="icon sm" aria-label="关闭调用详情" @click="closeCallDetail"><Icon name="close" :size="14" /></button>
    </div>
    <div class="flow-subbar">
      <div class="subbar-group">
        <button type="button" class="tool-chip" title="回到主控会话" @click="jumpToRoot">主控</button>
        <button type="button" class="tool-chip" title="定位到当前查看的阶段" @click="centerOnCurrent">当前</button>
        <button type="button" class="tool-chip" title="定位到最新阶段" @click="jumpToLatest">最新</button>
        <button
          v-if="foldableWaveCount > 0 && !hasActiveFilter"
          type="button"
          class="tool-chip"
          :class="{ highlight: collapsedStageCount > 0 }"
          :title="collapsedStageCount > 0 ? '展开所有已折叠的历史阶段' : '折叠较早的历史阶段，仅保留最近阶段与当前上下文'"
          @click="toggleHistoryFold"
        >{{ collapsedStageCount > 0 ? `展开 +${collapsedStageCount}` : "折叠历史" }}</button>
      </div>

      <div v-if="viewMode === 'flow'" class="subbar-group right">
        <button
          type="button"
          class="tool-chip"
          :class="{ active: effectiveCompact }"
          title="切换紧凑/标准卡片间距"
          @click="toggleCompact"
        >紧凑</button>
        <button
          type="button"
          class="tool-chip"
          :title="directionMode === 'auto' ? '自适应方向（宽屏横排，窄栏竖排）；点击切换' : '点击切换方向（自动 / 横排 / 竖排）'"
          @click="cycleDirection"
        >{{ directionLabel }}</button>
        <span class="zoom-controls">
          <button type="button" class="zoom-btn" title="缩小" aria-label="缩小" @click="setZoom(zoom - 0.15)">−</button>
          <button type="button" class="zoom-reset" title="重置缩放" @click="resetView">{{ Math.round(zoom * 100) }}%</button>
          <button type="button" class="zoom-btn" title="放大" aria-label="放大" @click="setZoom(zoom + 0.15)">+</button>
        </span>
      </div>

      <div v-else class="subbar-group right">
        <button
          type="button"
          class="tool-chip"
          :class="{ active: newestFirst }"
          title="切换列表排序（最新在前 / 时间正序）"
          @click="newestFirst = !newestFirst"
        >{{ newestFirst ? "最新在前 ↓" : "时间正序 ↑" }}</button>
      </div>
    </div>

    <!-- Flow Canvas View (Static, Zero Animation) -->
    <div
      v-show="viewMode === 'flow'"
      ref="viewportEl"
      class="flow-canvas-wrap"
      :class="{ dragging, hovering: !!hovered && (hovered.kind === 'collapsed' || !hovered.current) }"
    >
      <canvas
        ref="canvasEl"
        class="flow-canvas"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
        @pointerleave="onPointerLeave"
        @wheel="onWheel"
      ></canvas>

      <div v-if="hasActiveFilter && matchedChildCount === 0" class="flow-empty-overlay">
        <p>没有匹配的阶段</p>
        <button type="button" class="tool-chip" @click="clearFilters">清空筛选</button>
      </div>
    </div>

    <div
      v-if="viewMode === 'flow' && hovered"
      ref="tooltipEl"
      class="flow-tooltip"
      :class="{ 'is-below': tooltipPlacement === 'below', 'is-measuring': !tooltipMeasured }"
      :style="{ top: tooltipTop + 'px' }"
      role="tooltip"
    >
      <template v-if="hovered.kind === 'collapsed'">
        <div class="tooltip-head">
          <span class="tooltip-role">历史分组</span>
          <span class="tooltip-cur">点击展开</span>
        </div>
        <p class="tooltip-title">{{ hovered.fullTitle || hovered.label }}</p>
        <p class="tooltip-sub">{{ formatChunkMeta(hovered) }}</p>
      </template>
      <template v-else>
        <div class="tooltip-head">
          <span class="tooltip-role" :style="{ color: roleOf(hovered.kind).accent }">{{ roleOf(hovered.kind).label }}</span>
          <span v-if="targetBadgeText(hovered.stage, true)" class="tooltip-target" :class="targetSideOf(hovered.stage)">{{ targetBadgeText(hovered.stage, true) }}</span>
          <span v-if="hovered.seq !== null" class="tooltip-seq">#{{ hovered.seq }}</span>
          <span v-if="hovered.parallel" class="tooltip-par">并发</span>
          <span v-if="resumeBadgeText(hovered)" class="tooltip-resume" :class="{ resumed: hovered.resumed }">{{ resumeBadgeText(hovered) }}</span>
          <span v-if="hovered.running" class="tooltip-live">执行中</span>
          <span v-else-if="hovered.current" class="tooltip-cur">当前查看</span>
          <span v-else-if="phaseStatusLabel(hovered.stage.phaseStatus)" class="tooltip-status">{{ phaseStatusLabel(hovered.stage.phaseStatus) }}</span>
        </div>
        <p class="tooltip-title">{{ hovered.summary || hovered.fullTitle || hovered.label }}</p>
        <p v-if="resumeChainText(hovered)" class="tooltip-chain">同会话调度：{{ resumeChainText(hovered) }}（第 {{ hovered.runIndex }}/{{ hovered.runCount }} 轮）</p>
        <p v-if="hovered.stage.resultSummary" class="tooltip-result">{{ hovered.stage.resultSummary }}</p>
        <time v-if="hovered.stage.updated" class="tooltip-time">{{ formatBeijing(hovered.stage.updated) }}</time>
      </template>
    </div>

    <!-- Compact Directory / List View -->
    <div v-show="viewMode === 'list'" ref="listWrapEl" class="flow-list-wrap">
      <button
        v-if="stageList.root"
        type="button"
        class="list-root-card"
        :class="{ current: stageList.root.current }"
        :data-current="stageList.root.current ? 'true' : undefined"
        :title="stageList.root.fullTitle"
        @click="openStage(stageList.root)"
      >
        <span class="list-role-dot main" aria-hidden="true"></span>
        <div class="list-root-body">
          <div class="list-row-top">
            <strong class="list-root-title">{{ stageList.root.label }}</strong>
            <span v-if="stageList.root.running" class="list-state live">执行中</span>
            <span v-else-if="stageList.root.current" class="list-state cur">当前</span>
          </div>
          <span class="list-root-meta">主控会话 · 共 {{ totalChildCount }} 个阶段</span>
        </div>
      </button>

      <div v-if="hasActiveFilter && stageList.waves.length === 0" class="list-empty">
        <p>没有匹配的阶段</p>
        <button type="button" class="tool-chip" @click="clearFilters">清空筛选</button>
      </div>

      <div v-else class="list-waves">
        <template v-for="wave in stageList.waves" :key="wave.key">
          <button
            v-if="wave.collapsed"
            type="button"
            class="list-fold-btn"
            :title="`点击展开这 ${wave.stageCount} 个较早阶段`"
            @click="expandChunk(wave.chunkKey)"
          >
            <span class="fold-plus" aria-hidden="true">+</span>
            <span class="fold-body">
              <strong>展开更早的 {{ wave.stageCount }} 个阶段</strong>
              <small>{{ formatChunkMeta(wave) }}</small>
            </span>
          </button>

          <div
            v-else-if="wave.parallel"
            class="list-parallel-group"
            :class="{ running: wave.running, active: wave.hasCurrent }"
          >
            <div class="list-parallel-head">
              <span>并发 ×{{ wave.items.length }}</span>
              <span v-if="wave.seq !== null" class="list-seq">#{{ wave.seq }}</span>
            </div>
            <div class="list-parallel-items">
              <template v-for="item in wave.items" :key="item.id">
                <button
                  type="button"
                  class="list-stage-btn"
                  :class="[item.kind, { current: item.current, running: item.running, 'same-session': isPeerSession(item) }]"
                  :data-current="item.current ? 'true' : undefined"
                  :title="stageItemTitle(item)"
                  @mouseenter="hoveredListSessionId = item.runCount > 1 ? item.sessionId : ''"
                  @mouseleave="hoveredListSessionId = ''"
                  @click="openStage(item)"
                >
                  <span class="list-accent" :style="{ background: roleOf(item.kind).accent }" aria-hidden="true"></span>
                  <div class="list-stage-body">
                    <div class="list-row-top">
                      <span class="list-role-tag" :style="{ color: roleOf(item.kind).accent }">{{ roleOf(item.kind).label }}</span>
                      <span v-if="targetBadgeText(item)" class="list-target-tag" :class="targetSideOf(item)" :title="targetBadgeText(item, true)">{{ targetBadgeText(item) }}</span>
                      <span v-if="resumeBadgeText(item)" class="list-resume-tag" :class="{ resumed: item.resumed }">{{ resumeBadgeText(item) }}</span>
                      <span v-if="item.running" class="list-state live">执行中</span>
                      <span v-else-if="item.current" class="list-state cur">当前</span>
                      <span v-else-if="phaseStatusLabel(item.phaseStatus)" class="list-state muted">{{ phaseStatusLabel(item.phaseStatus) }}</span>
                      <time v-if="item.updated" class="list-time">{{ formatStageTime(item.updated) }}</time>
                    </div>
                    <p v-if="item.summary" class="list-summary">{{ item.summary }}</p>
                  </div>
                </button>
              </template>
            </div>
          </div>

          <div v-else class="list-single-wave">
            <template v-for="item in wave.items" :key="item.id">
              <button
                type="button"
                class="list-stage-btn"
                :class="[item.kind, { current: item.current, running: item.running, 'same-session': isPeerSession(item) }]"
                :data-current="item.current ? 'true' : undefined"
                :title="stageItemTitle(item)"
                @mouseenter="hoveredListSessionId = item.runCount > 1 ? item.sessionId : ''"
                @mouseleave="hoveredListSessionId = ''"
                @click="openStage(item)"
              >
                <span class="list-accent" :style="{ background: roleOf(item.kind).accent }" aria-hidden="true"></span>
                <div class="list-stage-body">
                  <div class="list-row-top">
                    <span class="list-role-tag" :style="{ color: roleOf(item.kind).accent }">{{ roleOf(item.kind).label }}</span>
                    <span v-if="item.phaseSeq !== null && item.phaseSeq !== undefined" class="list-seq">#{{ item.phaseSeq }}</span>
                    <span v-if="targetBadgeText(item)" class="list-target-tag" :class="targetSideOf(item)" :title="targetBadgeText(item, true)">{{ targetBadgeText(item) }}</span>
                    <span v-if="resumeBadgeText(item)" class="list-resume-tag" :class="{ resumed: item.resumed }">{{ resumeBadgeText(item) }}</span>
                    <span v-if="item.running" class="list-state live">执行中</span>
                    <span v-else-if="item.current" class="list-state cur">当前</span>
                    <span v-else-if="phaseStatusLabel(item.phaseStatus)" class="list-state muted">{{ phaseStatusLabel(item.phaseStatus) }}</span>
                    <time v-if="item.updated" class="list-time">{{ formatStageTime(item.updated) }}</time>
                  </div>
                  <p v-if="item.summary" class="list-summary">{{ item.summary }}</p>
                </div>
              </button>
            </template>
          </div>
        </template>
      </div>
    </div>

    <nav class="sr-only" aria-label="会话与阶段">
      <button
        v-for="item in expandedStages"
        :key="item.id"
        type="button"
        :aria-current="item.current ? 'page' : undefined"
        :disabled="item.current"
        @click="openStage(item)"
      >{{ item.title }}</button>
    </nav>
  </aside>
</template>

<style scoped>
.flow-call-detail small { display: block; }
.flow-call-detail-body { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.flow-call-preview { color: var(--text-2, var(--text)); overflow-wrap: anywhere; }
.flow-call-jump { align-self: flex-start; }
.flow-note, .flow-call-detail { padding: 6px 12px; font-size: 12px; color: var(--muted); }
.flow-call-detail { display: flex; justify-content: space-between; align-items: center; gap: 8px; background: var(--surface-2); }
.stage-flow-aside {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: none;
  width: clamp(304px, 25%, 376px);
  min-width: 276px;
  min-height: 0;
  border-left: 1px solid var(--border);
  background: var(--bg);
}
.stage-flow-aside.resizing { user-select: none; }
.stage-flow-aside.overlay {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 25;
  width: min(372px, 92vw);
  box-shadow: var(--sh-lg, 0 12px 32px rgba(15, 23, 42, 0.16));
}
.flow-resizer {
  position: absolute;
  top: 0;
  bottom: 0;
  left: -3px;
  z-index: 10;
  width: 6px;
  cursor: col-resize;
}
.flow-resizer:hover, .stage-flow-aside.resizing .flow-resizer { background: color-mix(in srgb, var(--accent) 45%, transparent); }

.flow-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex: none;
  height: 42px;
  padding: 0 8px 0 12px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}
.flow-title {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--text);
  font-size: 13px;
}
.flow-title > .icon-svg { color: var(--accent); flex: none; }
.flow-count {
  padding: 0 6px;
  border-radius: 999px;
  background: var(--surface-2);
  color: var(--muted);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.flow-actions { display: flex; align-items: center; gap: 4px; flex: none; }
.mode-seg {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface-2);
}
.mode-seg button {
  height: 22px;
  min-height: 22px;
  padding: 0 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--muted);
  font-size: 11px;
  font-weight: 500;
}
.mode-seg button:hover { color: var(--text); }
.mode-seg button.active {
  background: var(--surface);
  color: var(--text);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
}

.flow-search-bar {
  flex: none;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}
.search-box {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg);
  color: var(--muted);
}
.search-box:focus-within { border-color: var(--accent); background: var(--surface); }
.search-box input {
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  outline: none;
}
.search-box input::placeholder { color: var(--faint); }
.search-clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  min-height: 18px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: var(--surface-2);
  color: var(--muted);
}
.search-clear:hover { color: var(--text); background: var(--border); }

.flow-legend {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  flex: none;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}
.legend-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  min-height: 22px;
  padding: 0 7px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--text-2);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.legend-pill:hover { border-color: var(--border-strong, var(--border)); color: var(--text); }
.legend-pill i { width: 6px; height: 6px; border-radius: 50%; }
.legend-pill.browser i { background: #0284c7; }
.legend-pill.code i { background: #059669; }
.legend-pill.ui-polish i { background: #db2777; }
.legend-pill.live i { background: #10b981; }
.legend-pill.parallel { border-style: dashed; }
.legend-pill.resumed { border-color: var(--warn-border); color: var(--warn); }
.legend-pill.active.browser { border-color: #38bdf8; background: color-mix(in srgb, #0284c7 16%, var(--surface)); color: #38bdf8; }
.legend-pill.active.code { border-color: #34d399; background: color-mix(in srgb, #059669 16%, var(--surface)); color: #34d399; }
.legend-pill.active.ui-polish { border-color: #f472b6; background: color-mix(in srgb, #db2777 16%, var(--surface)); color: #f472b6; }
.legend-pill.active.parallel { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-text); border-style: solid; }
.legend-pill.active.resumed { border-color: var(--warn-border); background: var(--warn-soft); color: var(--warn); }
.legend-pill.active.live { border-color: var(--ok); background: var(--ok-soft); color: var(--ok); }
.filter-reset {
  margin-left: auto;
  height: 20px;
  min-height: 20px;
  padding: 0 6px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--accent);
  font-size: 11px;
  font-weight: 500;
}
.filter-reset:hover { background: var(--surface-2); }

.flow-subbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px;
  flex: none;
  padding: 5px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
}
.subbar-group {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}
.subbar-group.right { margin-left: auto; }
.tool-chip {
  height: 22px;
  min-height: 22px;
  padding: 0 7px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text-2);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.tool-chip:hover { border-color: var(--border-strong, var(--border)); color: var(--text); }
.tool-chip.active { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 10%, var(--surface)); color: var(--accent); }
.tool-chip.highlight { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-text); }

.zoom-controls {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  overflow: hidden;
}
.zoom-btn, .zoom-reset {
  min-height: 20px;
  height: 20px;
  padding: 0 5px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.zoom-btn:hover, .zoom-reset:hover { background: var(--surface-2); color: var(--text); }

/* Flow Canvas */
.flow-canvas-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  user-select: none;
  touch-action: none;
  cursor: grab;
}
.flow-canvas-wrap.dragging { cursor: grabbing; }
.flow-canvas-wrap.hovering { cursor: pointer; }
.flow-canvas { display: block; width: 100%; height: 100%; }

.flow-empty-overlay {
  position: absolute;
  inset: 76px 16px auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 16px;
  border: 1px dashed var(--border-strong, var(--border));
  border-radius: 10px;
  background: var(--surface);
  color: var(--muted);
  font-size: 12px;
}
.flow-empty-overlay p { margin: 0; }

.flow-tooltip {
  position: absolute;
  left: 10px;
  right: 10px;
  z-index: 15;
  max-height: calc(100% - 16px);
  overflow: hidden;
  pointer-events: none;
  padding: 8px 10px;
  border: 1px solid var(--border-strong, var(--border));
  border-radius: 9px;
  background: color-mix(in srgb, var(--surface) 96%, transparent);
  box-shadow: 0 6px 20px rgba(15, 23, 42, 0.12);
}
.flow-tooltip.is-measuring {
  visibility: hidden;
}
.tooltip-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 3px;
  font-size: 11px;
  font-weight: 600;
}
.tooltip-seq { color: var(--muted); font-family: var(--mono); }
.tooltip-par { padding: 0 5px; border-radius: 4px; background: var(--accent-soft); color: var(--accent-text); font-size: 10px; }
.tooltip-resume { padding: 0 5px; border-radius: 4px; background: var(--surface-2); color: var(--muted); font-size: 10px; }
.tooltip-resume.resumed { background: var(--warn-soft); color: var(--warn); border: 1px solid var(--warn-border); }
.tooltip-target { padding: 0 5px; border-radius: 4px; background: var(--surface-2); color: var(--muted); font-size: 10px; font-weight: 600; }
.tooltip-target.client { background: color-mix(in srgb, #0284c7 14%, var(--surface)); color: #0284c7; }
.tooltip-target.cloud { background: var(--surface-2); color: var(--muted); }
.tooltip-live { margin-left: auto; color: var(--ok); }
.tooltip-cur { margin-left: auto; color: var(--accent); }
.tooltip-status { margin-left: auto; color: var(--muted); font-weight: 500; }
.tooltip-chain {
  margin: 4px 0 0;
  color: var(--warn);
  font-size: 10.5px;
  font-family: var(--mono);
  line-height: 1.35;
}
.tooltip-title {
  margin: 0;
  color: var(--text);
  font-size: 11.5px;
  line-height: 1.45;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.tooltip-sub {
  margin: 3px 0 0;
  color: var(--muted);
  font-size: 10.5px;
  line-height: 1.4;
}
.tooltip-result {
  margin: 4px 0 0;
  padding-top: 4px;
  border-top: 1px dashed var(--border);
  color: var(--text-2);
  font-size: 10.5px;
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.tooltip-time { display: block; margin-top: 4px; color: var(--muted); font-size: 10.5px; font-variant-numeric: tabular-nums; }

/* Compact Directory / List View */
.flow-list-wrap {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.list-root-card {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--surface);
  text-align: left;
  flex: none;
}
.list-root-card:hover { border-color: #818cf8; }
.list-root-card.current { border-color: var(--accent); background: var(--accent-softer); }
.list-role-dot.main {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #4f46e5;
  flex: none;
}
.list-root-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.list-root-title { font-size: 12px; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.list-root-meta { font-size: 10.5px; color: var(--muted); }

.list-waves { display: flex; flex-direction: column; gap: 5px; }
.list-single-wave { display: flex; flex-direction: column; gap: 4px; }

.list-fold-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border: 1px dashed var(--border-strong, var(--border));
  border-radius: 8px;
  background: var(--surface-2);
  color: var(--text-2);
  text-align: left;
}
.list-fold-btn:hover { border-color: var(--accent); background: var(--surface); color: var(--text); }
.fold-plus {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 6px;
  background: var(--surface);
  color: var(--muted);
  font-weight: 700;
  font-size: 13px;
  flex: none;
}
.fold-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.fold-body strong { font-size: 11.5px; font-weight: 600; }
.fold-body small { font-size: 10.5px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.list-parallel-group {
  padding: 6px;
  border: 1px dashed var(--border-strong, var(--border));
  border-radius: 9px;
  background: rgba(99, 102, 241, 0.035);
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.list-parallel-group.running,
.list-parallel-group.active { border-color: #818cf8; background: rgba(79, 70, 229, 0.055); }
.list-parallel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 3px;
  font-size: 10.5px;
  font-weight: 600;
  color: #4f46e5;
}
.list-parallel-items { display: flex; flex-direction: column; gap: 4px; }

.list-stage-btn {
  position: relative;
  display: flex;
  align-items: stretch;
  width: 100%;
  padding: 6px 9px 6px 11px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text);
  text-align: left;
  overflow: hidden;
}
.list-stage-btn:hover { border-color: var(--border-strong, var(--border)); }
.list-stage-btn.current { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 8%, var(--surface)); }
.list-stage-btn.browser_agent.current { border-color: #0284c7; background: color-mix(in srgb, #0284c7 14%, var(--surface)); }
.list-stage-btn.code_agent.current { border-color: #059669; background: color-mix(in srgb, #059669 14%, var(--surface)); }
.list-stage-btn.ui_polish_agent.current { border-color: #db2777; background: color-mix(in srgb, #db2777 14%, var(--surface)); }
.list-stage-btn.planner.current { border-color: #2563eb; background: color-mix(in srgb, #2563eb 14%, var(--surface)); }
.list-stage-btn.verifier.current { border-color: #0f766e; background: color-mix(in srgb, #0f766e 14%, var(--surface)); }
.list-stage-btn.audit.current { border-color: #7e22ce; background: color-mix(in srgb, #7e22ce 14%, var(--surface)); }
.list-stage-btn.precheck.current { border-color: #a16207; background: color-mix(in srgb, #a16207 14%, var(--surface)); }
.list-stage-btn.same-session { border-style: dashed; border-color: var(--accent); background: color-mix(in srgb, var(--accent) 6%, var(--surface)); }
.list-stage-btn.browser_agent.same-session { border-color: #0284c7; background: color-mix(in srgb, #0284c7 8%, var(--surface)); }
.list-stage-btn.code_agent.same-session { border-color: #059669; background: color-mix(in srgb, #059669 8%, var(--surface)); }
.list-stage-btn.ui_polish_agent.same-session { border-color: #db2777; background: color-mix(in srgb, #db2777 8%, var(--surface)); }
.list-stage-btn.planner.same-session { border-color: #2563eb; background: color-mix(in srgb, #2563eb 8%, var(--surface)); }
.list-stage-btn.verifier.same-session { border-color: #0f766e; background: color-mix(in srgb, #0f766e 8%, var(--surface)); }
.list-accent {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 3px;
}
.list-stage-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.list-row-top { display: flex; align-items: center; gap: 5px; min-width: 0; }
.list-role-tag { font-size: 11.5px; font-weight: 600; white-space: nowrap; }
.list-seq {
  padding: 0 5px;
  border-radius: 999px;
  background: var(--surface-2);
  color: var(--muted);
  font-size: 10px;
  font-weight: 600;
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
}
.list-resume-tag {
  padding: 0 5px;
  border-radius: 999px;
  background: var(--surface-2);
  color: var(--muted);
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
}
.list-resume-tag.resumed {
  background: var(--warn-soft);
  border: 1px solid var(--warn-border);
  color: var(--warn);
}
.list-target-tag {
  padding: 0 5px;
  border-radius: 999px;
  background: var(--surface-2);
  color: var(--muted);
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
}
.list-target-tag.client {
  background: color-mix(in srgb, #0284c7 14%, var(--surface));
  color: #0284c7;
}
.list-state {
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
}
.list-state.live { background: var(--ok-soft); color: var(--ok); }
.list-state.cur { background: var(--surface); color: var(--accent); border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent); }
.list-state.muted { background: var(--surface-2); color: var(--muted); font-weight: 500; }
.list-time {
  margin-left: auto;
  color: var(--muted);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.list-summary {
  margin: 0;
  color: var(--text-2);
  font-size: 11px;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.list-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 24px 12px;
  border: 1px dashed var(--border);
  border-radius: 9px;
  color: var(--muted);
  font-size: 12px;
}
.list-empty p { margin: 0; }
</style>
