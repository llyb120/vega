<script setup vapor>
import { flowCallStages } from "./stage-flow.js";
import { liveRead } from "./live-read.js";
import { computed, defineVaporAsyncComponent, nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import ConversationTimeline from "./ConversationTimeline.vue";
import FlowCallDetailView from "./FlowCallDetailView.vue";
import { executionErrorSummary, executionMessage } from "./conversation.js";
import PageHeader from "./PageHeader.vue";
import Icon from "./Icon.vue";
import { CHAT_PAGE_SIZE, mergeMessages } from "./chat-history.js";
import { archiveURL, filesArchiveBase } from "./markdown.js";
import { formatToolText, formatToolValue } from "./tool-format.js";
import { openImageFromEvent } from "./image-lightbox.js";

const StageFlowTree = defineVaporAsyncComponent(() => import("./StageFlowTree.vue"));

const props = defineProps({
  api: Function,
  sessionId: String,
  employeeId: String,
  taskId: String,
  backLabel: String,
  revision: Number,
  debug: Boolean,
  admin: Boolean,
  model: String,
});
const emit = defineEmits(["back", "open"]);
const makeShallowRef = typeof shallowRef === "function" ? shallowRef : ref;
const sessionPath = () => (props.debug ? "/debug/sessions/" : "/sessions/") + encodeURIComponent(props.sessionId);
const recordKey = () => JSON.stringify([sessionPath(), props.employeeId || "", props.taskId || ""]);
const unavailableRecord = "这条执行记录暂时无法查看，可能已失效或没有查看权限。请返回事项后重新打开，或重试原记录。";
const deniedRecord = e => [401,403,404,410].includes(e?.status);
const scopeError = () => Object.assign(Error(unavailableRecord), {status:404});
const canExport = () => !!(props.debug || props.admin) && !session.value?.sharedDialog && !props.sessionId?.startsWith("shared-");

// The generic raw-session endpoint deliberately checks the viewer's access,
// not the Bot named in the page URL. An authorized session from another
// Bot is not a record of this workspace. Some old sessions omitted the Bot
// field: use only an exact, still-authorized task link in that exceptional
// case, never a title match, latest-record fallback or debug elevation.
async function verifyRecord(result, id, employee, taskId, signal) {
  const s = result?.session;
  if (!s || s.id !== id || (!s.taskId && !s.phaseRole && !(props.debug && (s.employeeId || s.groupId)))) throw scopeError();
  if (props.debug) return;
  if (taskId && s.taskId !== taskId) throw scopeError();
  if (!employee || s.employeeId === employee) return;
  if (s.employeeId || !s.taskId) throw scopeError();
  const linked = await props.api("/employees/" + encodeURIComponent(employee) + "/tasks/" + encodeURIComponent(s.taskId),
    "GET", undefined, {signal, priority:"high"});
  if (linked?.id !== s.taskId) throw scopeError();
  const ids = [linked.workSession, linked.legacyWorkSession, linked.computerSession,
    ...(Array.isArray(linked.previousSessions) ? linked.previousSessions : [])].filter(Boolean);
  if (!ids.includes(id) && !(s.phaseRole && ids.includes(s.phaseParent || s.stageSource))) throw scopeError();
}
const exportUrl = (sessionId = props.sessionId) => "/api/debug/sessions/" + encodeURIComponent(sessionId) + "/export";
const safeExportName = (sessionId = props.sessionId) => "vega-session-" + String(sessionId || "session").replace(/[^a-zA-Z0-9._-]/g, "_") + ".json";
const raw = ref(false);
const expandAll = ref(false);
const expandVersion = ref(0);
const errorsOnly = ref(false);
const rawOpened = ref({});
const record = makeShallowRef(null);
const session = makeShallowRef(null),
  messages = makeShallowRef([]),
  running = ref(false),
  hasMore = ref(false),
  busy = ref(false),
  exporting = ref(false),
  loadingOlder = ref(false),
  error = ref("");
const transcript = ref(null);
const selectedRunId = ref("");
const selectedFlowCallId = ref("");
const flowCallDetail = makeShallowRef(null);
const flowCallBusy = ref(false);
const flowCallError = ref("");
const flowCallDenied = ref(false);
const focusedSeq = ref(0);
const focusVersion = ref(0);
let version = 0, refreshVersion = 0, activeSession = "", ready = false;
let flowDetailAbort = null, flowDetailReq = 0;
let pendingJumpSession = "", pendingJumpSeq = 0;
const OLDER_THRESHOLD = 600;
const MAX_FILL_PAGES = 10;
const nearBottom = () => !transcript.value || transcript.value.scrollHeight - transcript.value.scrollTop - transcript.value.clientHeight < 80;
const executionMessages = computed(() => {
  const historical = !!session.value?.asyncCoordinator && !session.value.frozenBashYieldSecs;
  return messages.value.map(m => executionMessage(m, historical));
});
const errorCount = computed(() => executionMessages.value.reduce((count, m) => count + (m?.error ? 1 : 0), 0));
const errorSummary = computed(() => session.value?.asyncCoordinator ? executionErrorSummary(executionMessages.value) : "");
const reviewOutcomes = {
  received: "已收到回执", reused: "已复用本段复核结果", failed: "请求失败", cancelled: "已取消", first_output: "首个输出超时",
  idle: "输出中断超时", total: "总时长超限", handoff: "已切换至备用模型", upstream_timeout: "上游超时",
};
const reviewFailure = {
  length: "输出额度耗尽", silent_thinking: "只有推理输出", empty: "无正文", invalid: "格式或引用无效",
  read_limit: "补读重复、超限或材料无效",
  read_duplicate: "重复补读", read_target: "页号或回执编号不可用", read_offset: "补读偏移量越界", read_format: "补读指令格式错误",
  read_count: "补读轮次用尽", read_size: "补读字符数超限",
  invalid_json: "无法读取 JSON 判定", invalid_shape: "判定字段缺失或矛盾",
  invalid_refs: "引用未提供或无效的回执", invalid_scope: "缺少范围变更原文或补查回执",
  truncated: "响应流中断", repetitive: "重复输出", byte_limit: "响应超限", thinking_limit: "推理超限",
  context: "上下文不足", http: "上游请求错误", upstream: "上游异常",
};
const precheckResults = { checked: "已核实", gaps: "发现缺口", superseded: "结果已过期", unsupported: "缺少回执依据" };
const formatActions = { normalized: "已整理判定格式", discarded: "已忽略无效辅助记录", correcting: "请求判定纠错", stopped: "判定纠错停止" };
const formatReasons = { end: "缺少结束标记", control: "非法控制字符", count: "记录数超限", fields: "字段格式错误",
  duplicate: "记录重复", conflict: "判定与记录冲突", missing: "缺少必要字段", pair: "记录不配对", changed: "原判定或依据被改写" };
function reviewTiming(a) {
  const issue = a.formatIssue;
  if (a.outcome === "reused") return "第 " + a.section + " 段 · " + reviewOutcomes.reused;
  const seconds = ms => ms == null ? "无" : (ms / 1000).toFixed(2) + " 秒";
  return [
    (a.precheck ? "预审第 " + a.section + " 批" : "第 " + a.section + " 段") + (a.retry ? "重试" : ""),
    a.backup ? "备用模型" : !a.precheck && "主模型", a.model, reviewOutcomes[a.outcome],
    issue && formatActions[issue.action] + " · 第 " + issue.line + " 行 " + issue.field + " " + formatReasons[issue.reason],
    a.formatRound ? "第 " + a.formatRound + " 轮判定纠错" : a.readCorrection ? "补读纠错 · " + reviewFailure[a.readCorrection] : a.read && "第 " + a.read + " 次补读",
    a.referenceRepair && "引用修复", a.finishReason && "上游结束原因 " + a.finishReason,
    a.failure && a.failure === a.readCorrection ? "连续三次补读无效，已暂停" : reviewFailure[a.failure], a.httpStatus && "HTTP " + a.httpStatus,
    (a.emptyRecovery || a.reducedThinking) && "空结论恢复", a.verdict === "passed" && "本段通过", a.verdict === "gaps" && "本段缺证",
    precheckResults[a.precheckResult], a.verifiedReceipts && "核实回执 " + a.verifiedReceipts + " 条",
    a.outputBudget && "输出上限 " + a.outputBudget + " tokens", a.outputTokens != null ? "实际输出 " + a.outputTokens + " tokens" : "上游未报告输出量",
    a.reusedReceipts && "复用预审回执 " + a.reusedReceipts + " 条",
    "输入 " + a.inputChars + " 字符", "首个输出 " + seconds(a.firstOutputMs), "首段正文 " + seconds(a.firstTextMs),
    "推理 " + seconds(a.thinkingMs), "耗时 " + seconds(a.elapsedMs),
  ].filter(Boolean).join(" · ");
}
const displayedRawMessages = computed(() => (errorsOnly.value ? executionMessages.value.filter((m) => m?.error) : executionMessages.value));
const isRawOpen = (key) => (key in rawOpened.value ? rawOpened.value[key] : expandAll.value);
function onRawToggle(key, isOpen) {
  if (isRawOpen(key) === isOpen) return;
  rawOpened.value = { ...rawOpened.value, [key]: isOpen };
}
function toggleExpandAll() {
  expandAll.value = !expandAll.value;
  expandVersion.value++;
  rawOpened.value = {};
}
function onRawImageClick(event) {
  if (event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (openImageFromEvent(event, event.currentTarget?.closest?.(".employee-session"))) {
    event.preventDefault();
  }
}
async function jumpToMessageSeq(targetSeq, reqVersion = version) {
  if (!Number.isFinite(targetSeq) || targetSeq <= 0) return;
  let pages = 0;
  while (
    reqVersion === version
    && hasMore.value
    && pages < 20
    && (messages.value[0]?.seq ?? Infinity) > targetSeq
  ) {
    const first = messages.value[0]?.seq;
    await loadOlder();
    pages++;
    if (messages.value[0]?.seq === first) break;
  }
  focusedSeq.value = targetSeq;
  focusVersion.value++;
  await nextTick();
  await nextTick();
  if (reqVersion !== version || !transcript.value) return;
  const el = transcript.value;
  if (typeof el.querySelectorAll !== "function") return;
  const msgNodes = Array.from(el.querySelectorAll("[data-msg-seq]"));
  let target = null;
  for (const node of msgNodes) {
    const seq = Number(node.getAttribute("data-msg-seq") || 0);
    if (seq >= targetSeq) {
      target = node;
      break;
    }
    if (seq > 0) target = node;
  }
  if (!target) {
    const turnNodes = Array.from(el.querySelectorAll("[data-start-seq]"));
    for (const node of turnNodes) {
      const seq = Number(node.getAttribute("data-start-seq") || 0);
      if (seq >= targetSeq) {
        target = node;
        break;
      }
      if (seq > 0) target = node;
    }
  }
  if (target && typeof target.scrollIntoView === "function") {
    target.scrollIntoView({ block: "start", behavior: "auto" });
  }
}
async function loadFlowCallDetail(flowCallId = selectedFlowCallId.value, { silent = false } = {}) {
  const normalized = String(flowCallId || "").trim();
  const rawCallId = normalized.replace(/^flow:/, "");
  if (!rawCallId || !props.sessionId || activeSession !== recordKey()) return;
  flowDetailAbort?.abort();
  const ctrl = new AbortController();
  flowDetailAbort = ctrl;
  const reqId = ++flowDetailReq, requested = recordKey();
  let current = version;
  const valid = () => !ctrl.signal.aborted && reqId === flowDetailReq && selectedFlowCallId.value === normalized
    && requested === recordKey() && current === version;
  if (!silent) flowCallBusy.value = true;
  flowCallError.value = "";
  try {
    const detail = await props.api(
      sessionPath() + "?flowCall=" + encodeURIComponent(rawCallId),
      "GET",
      undefined,
      { signal: ctrl.signal, priority: "high" },
    );
    if (!valid()) return;
    if (flowCallDenied.value && !record.value) {
      // A later detail-only retry must also re-establish its exact parent
      // scope if the previous parent recheck could not finish.
      await sessionReads(requested);
      if (!valid()) return;
      if (!record.value) {
        flowCallError.value = "原执行记录暂时无法确认，请重试。";
        error.value = flowCallError.value;
        return;
      }
    }
    flowCallDenied.value = false;
    flowCallDetail.value = detail;
  } catch (e) {
    if (!valid()) return;
    if (deniedRecord(e)) {
      // A denied call read is not proof the parent itself disappeared.
      // Drop all cached content while checking that exact parent again;
      // never keep the previous detail, title, archive or fallback visible.
      flowCallDetail.value = null;
      flowCallDenied.value = true;
      flowCallBusy.value = true;
      flowCallError.value = "这条调用记录暂时无法查看，正在重新确认原执行记录。";
      clearRecordData();
      current = version;
      await sessionReads(requested);
      if (!valid()) return; // Parent denial or navigation already cleared it.
      if (record.value) {
        flowCallError.value = "这条调用记录暂时无法查看。你仍可返回执行记录或重试。";
      } else {
        flowCallError.value = "原执行记录暂时无法确认，请重试。";
        error.value = flowCallError.value;
      }
    } else if (!silent || !e?.network) {
      flowCallError.value = e?.message || "读取交付审计详情失败";
    }
  } finally {
    if (reqId === flowDetailReq) flowCallBusy.value = false;
  }
}
async function loadAuditInputArchive({ rootSessionId, callId, component, page, signal }) {
  if (!canExport() || !rootSessionId || !callId) throw Error("需要诊断权限");
  const qs = new URLSearchParams({ flowCall: callId, auditInput: component === undefined ? "manifest" : "chunk" });
  if (component !== undefined) { qs.set("component", String(component)); qs.set("page", String(page)); }
  return await props.api("/debug/sessions/" + encodeURIComponent(rootSessionId) + "?" + qs,
    "GET", undefined, { signal, priority: "high" });
}
function openFlowCall(flowCallId) {
  const id = String(flowCallId || "").trim();
  if (!id) return;
  if (selectedFlowCallId.value !== id) {
    selectedFlowCallId.value = id;
    flowCallDetail.value = null;
    flowCallDenied.value = false;
    flowCallError.value = "";
    if (transcript.value) transcript.value.scrollTop = 0;
  }
  if (typeof window !== "undefined" && window.innerWidth <= 960) {
    flowOpen.value = false;
  }
  void loadFlowCallDetail(id);
}
function closeFlowCallView() {
  flowDetailAbort?.abort();
  flowDetailAbort = null;
  flowDetailReq++;
  selectedFlowCallId.value = "";
  flowCallDenied.value = false;
  flowCallDetail.value = null;
  flowCallBusy.value = false;
  flowCallError.value = "";
}
function backToMainFromFlowCall() {
  const rootId = flowCallDetail.value?.rootSessionId || record.value?.parentSession?.id || session.value?.id || props.sessionId;
  closeFlowCallView();
  if (rootId && rootId !== props.sessionId) {
    emit("open", rootId);
  }
}
function onHeaderBack() {
  if (selectedFlowCallId.value) {
    closeFlowCallView();
    return;
  }
  emit("back");
}
function onRefreshClick() {
  if (selectedFlowCallId.value) {
    void loadFlowCallDetail(selectedFlowCallId.value);
  }
  void sessionReads(recordKey());
}
function onOpenStage(sessionId, meta) {
  if (meta?.flowCallId) {
    openFlowCall(meta.flowCallId);
    return;
  }
  closeFlowCallView();
  const targetSession = sessionId || meta?.sessionId;
  if (!targetSession) return;
  if (typeof window !== "undefined" && window.innerWidth <= 960) {
    flowOpen.value = false;
  }
  selectedRunId.value = meta?.runId || "";
  const seq = Number.isFinite(meta?.startMsgSeq) && meta.startMsgSeq > 0 ? meta.startMsgSeq : 0;
  if (targetSession === props.sessionId) {
    pendingJumpSession = "";
    pendingJumpSeq = 0;
    if (seq > 0) void jumpToMessageSeq(seq, version);
    return;
  }
  pendingJumpSession = targetSession;
  pendingJumpSeq = seq;
  emit("open", targetSession);
}
const sessionReads = liveRead(refresh);
function clearRecordData() {
  // Invalidate prior authorized reads along with all cached content.
  record.value = null;
  session.value = null;
  messages.value = [];
  rawOpened.value = {};
  focusedSeq.value = 0;
  selectedRunId.value = "";
  pendingJumpSession = "";
  pendingJumpSeq = 0;
  hasMore.value = false;
  running.value = false;
  ready = false;
  version++;
  loadingOlder.value = false;
  busy.value = false;
}
function clearDeniedRead() {
  closeFlowCallView();
  clearRecordData();
  error.value = unavailableRecord;
}
async function refresh(signal) {
  const requested = recordKey(), id = props.sessionId, employee = props.employeeId, task = props.taskId, path = sessionPath();
  if (activeSession !== requested) {
    activeSession = requested;
    closeFlowCallView();
    focusedSeq.value = 0;
    if (pendingJumpSession !== props.sessionId) {
      selectedRunId.value = "";
      pendingJumpSession = "";
      pendingJumpSeq = 0;
    }
    version++;
    ready = false;
    loadingOlder.value = false;
    expandAll.value = false;
    expandVersion.value = 0;
    errorsOnly.value = false;
    rawOpened.value = {};
    record.value = null;
    session.value = null;
    messages.value = [];
    running.value = false;
    hasMore.value = false;
  }
  const current = version, request = ++refreshVersion;
  const valid = () => !signal?.aborted && current === version && request === refreshVersion && requested === recordKey();
  const initial = !record.value, last = messages.value.at(-1)?.seq ?? 0, atBottom = nearBottom();
  busy.value = true;
  error.value = "";
  try {
    const result = await props.api(
      path + (initial ? "?limit=" + CHAT_PAGE_SIZE : "?after=" + last), "GET", undefined, { signal, priority: "high" },
    );
    if (!valid()) return;
    await verifyRecord(result,id,employee,task,signal);
    if (!valid()) return;
    if (!initial && Number.isSafeInteger(result.lastSeq) && result.lastSeq < last) {
      record.value = null;
      messages.value = [];
      hasMore.value = false;
      running.value = false;
      ready = false;
      version++;
      loadingOlder.value = false;
      return refresh(signal);
    }
    const follow = initial || (atBottom && nearBottom());
    record.value = result;
    session.value = result.session;
    messages.value = initial ? result.messages || [] : mergeMessages(messages.value, result.messages || []);
    if (initial) hasMore.value = !!result.hasMore;
    running.value = !!result.running;
    await nextTick();
    if (!valid()) return;
    if (initial && pendingJumpSession === props.sessionId && pendingJumpSeq > 0) {
      const targetSeq = pendingJumpSeq;
      pendingJumpSession = "";
      pendingJumpSeq = 0;
      await jumpToMessageSeq(targetSeq, current);
    } else {
      if (follow && transcript.value) transcript.value.scrollTop = transcript.value.scrollHeight;
      if (initial) await fillViewport(current);
    }
    if (current === version) ready = true;
  } catch (e) {
    if (valid()) {
      if (deniedRecord(e)) clearDeniedRead();
      else if (initial || !e.network) error.value = e.message;
    }
  } finally {
    if (valid()) busy.value = false;
  }
}
async function loadOlder() {
  const first = messages.value[0]?.seq;
  if (loadingOlder.value || !hasMore.value || !first) return;
  const request = version, requested = recordKey(), id = props.sessionId, employee = props.employeeId, task = props.taskId;
  const valid = () => request === version && requested === recordKey();
  loadingOlder.value = true;
  const el = transcript.value;
  try {
    const result = await props.api(
      sessionPath() + "?before=" + first + "&limit=" + CHAT_PAGE_SIZE,
    );
    if (!valid() || messages.value[0]?.seq !== first) return;
    await verifyRecord(result,id,employee,task);
    if (!valid() || messages.value[0]?.seq !== first) return;
    const height = el?.scrollHeight ?? 0, top = el?.scrollTop ?? 0;
    messages.value = mergeMessages(result.messages || [], messages.value);
    hasMore.value = !!result.hasMore;
    await nextTick();
    if (valid() && el) el.scrollTop = top + (el.scrollHeight - height);
  } catch (e) {
    if (valid()) {
      if (deniedRecord(e)) clearDeniedRead();
      else if (!e.network) error.value = e.message;
    }
  } finally {
    if (valid()) loadingOlder.value = false;
  }
}
async function fillViewport(current = version) {
  // A raw page can collapse into one tool summary; page all roles until the reader can scroll (bounded by MAX_FILL_PAGES).
  let pages = 0;
  while (current === version && hasMore.value && transcript.value && pages < MAX_FILL_PAGES) {
    const el = transcript.value;
    if (el.scrollHeight > el.clientHeight + OLDER_THRESHOLD) break;
    const first = messages.value[0]?.seq;
    await loadOlder();
    pages++;
    if (messages.value[0]?.seq === first) break;
  }
}
function onScroll() {
  const el = transcript.value;
  if (!ready || !el || loadingOlder.value || !hasMore.value || el.scrollTop >= OLDER_THRESHOLD) return;
  const current = version, first = messages.value[0]?.seq;
  void loadOlder().then(() => { if (current === version && messages.value[0]?.seq !== first) onScroll(); });
}
async function exportSession() {
  if (!canExport() || exporting.value || !record.value) return;
  const sessionId = props.sessionId;
  if (!sessionId || record.value.session?.id !== sessionId) return;
  error.value = "";
  exporting.value = true;
  const link = document.createElement("a");
  try {
    const url = exportUrl(sessionId) + "?diagnostics=include";
    // Lightweight GET pre-check validates auth & session existence without buffering or timing out the stream.
    const check = await fetch(url + "&check=1", { method: "GET", credentials: "same-origin" });
    if (!check.ok) {
      const reason =
        check.status === 401 ? "登录状态已失效，请重新登录"
          : check.status === 403 ? "需要管理员权限"
            : check.status === 404 ? "未找到该会话记录"
              : check.statusText || ("HTTP " + check.status);
      throw Error(reason);
    }
    if (sessionId !== props.sessionId || !canExport() || record.value?.session?.id !== sessionId) return;
    link.href = url;
    link.download = safeExportName(sessionId);
    document.body.append(link);
    link.click();
  } catch (e) {
    error.value = "导出失败：" + (e?.message || "网络暂时不可用，请稍后重试");
  } finally {
    link.remove();
    exporting.value = false;
  }
}

const archiveBase = computed(() => filesArchiveBase(session.value?.employeeId, session.value?.taskId));
const flowOpen = ref(true);
const stages = computed(() => {
  const rec = record.value;
  if (!rec?.session) return [];
  const current = rec.session;
  const parent = rec.parentSession;
  const phases = rec.agentSessions || [];
  const callTaskById = new Map();
  const callTaskBySeq = new Map();
  for (const m of messages.value || []) {
    if (m?.role === "assistant" && Array.isArray(m.calls)) {
      for (const c of m.calls) {
        if ((c?.name === "code_agent" || c?.name === "browser_agent" || c?.name === "ui_polish_agent") && typeof c.arguments?.task === "string") {
          const summary = c.arguments.task.replace(/\s+/g, " ").trim().slice(0, 160);
          if (!summary) continue;
          if (c.id) callTaskById.set(c.id, summary);
          if (Number.isFinite(m.seq) && !callTaskBySeq.has(`${c.name}:${m.seq}`)) {
            callTaskBySeq.set(`${c.name}:${m.seq}`, summary);
          }
        }
      }
    }
  }
  const items = [];
  const main = parent || (current.phaseRole ? null : current);
  if (main) {
    items.push({
      id: main.id,
      title: main.title || "主会话",
      fullTitle: main.title || "主会话",
      kind: "main",
      executionTarget: main.executionTarget || (main.localAgent ? "client" : "cloud"),
      ...(main.clientName ? { clientName: main.clientName } : {}),
      phaseSeq: null,
      status: main.id === current.id ? (running.value ? "running" : "idle") : main.status,
      updated: main.createdAt || main.updated || 0,
      current: !selectedFlowCallId.value && main.id === current.id,
    });
  }
  const phaseRoleLabel = (role) =>
    role === "code_agent"
      ? "编码"
      : role === "ui_polish_agent"
        ? "UI 精调"
        : role === "planner"
          ? "规划器"
          : role === "verifier"
            ? "验证器"
            : "浏览器";
  for (const phase of phases) {
    if (!phase.phaseRole || items.some((item) => item.id === phase.id)) continue;
    const role = phase.phaseRole;
    const roleLabel = phaseRoleLabel(role);
    const label = Number.isFinite(phase.phaseSeq) ? `${roleLabel} #${phase.phaseSeq}` : roleLabel;
    const taskSummary = phase.taskSummary
      || (phase.phaseCallId ? callTaskById.get(phase.phaseCallId) : "")
      || (Number.isFinite(phase.phaseSeq) ? callTaskBySeq.get(`${role}:${phase.phaseSeq}`) : "")
      || "";
    const phaseRuns = Array.isArray(phase.phaseRuns) && phase.phaseRuns.length
      ? phase.phaseRuns.map((run) => ({
          ...run,
          taskSummary: run.taskSummary
            || (run.callId ? callTaskById.get(run.callId) : "")
            || (Number.isFinite(run.seq) ? callTaskBySeq.get(`${run.role || role}:${run.seq}`) : "")
            || "",
        }))
      : undefined;
    items.push({
      id: phase.id,
      title: label,
      fullTitle: phase.title || label,
      taskSummary,
      resultSummary: phase.resultSummary || "",
      phaseStatus: phase.phaseStatus || "",
      executionTarget: phase.executionTarget || (phase.localAgent ? "client" : "cloud"),
      ...(phase.clientName ? { clientName: phase.clientName } : {}),
      ...(phaseRuns ? { phaseRuns } : {}),
      kind: role,
      phaseSeq: Number.isFinite(phase.phaseSeq) ? phase.phaseSeq : null,
      status: phase.id === current.id ? (running.value ? "running" : phase.status) : phase.status,
      updated: phase.updated || phase.createdAt || 0,
      current: !selectedFlowCallId.value && phase.id === current.id,
    });
  }
  if (current.phaseRole && !items.some((item) => item.id === current.id)) {
    const currentRoleLabel = phaseRoleLabel(current.phaseRole);
    const label = Number.isFinite(current.phaseSeq) ? `${currentRoleLabel} #${current.phaseSeq}` : currentRoleLabel;
    items.push({
      id: current.id,
      title: label,
      fullTitle: current.title || label,
      taskSummary: current.phaseTask || "",
      executionTarget: current.localAgent ? "client" : "cloud",
      ...(current.clientName ? { clientName: current.clientName } : {}),
      ...(Array.isArray(current.phaseRuns) && current.phaseRuns.length ? { phaseRuns: current.phaseRuns } : {}),
      kind: current.phaseRole,
      phaseSeq: Number.isFinite(current.phaseSeq) ? current.phaseSeq : null,
      status: running.value ? "running" : "idle",
      updated: current.createdAt || 0,
      current: !selectedFlowCallId.value,
    });
  }
  const childSessionIds = new Set(items.filter((item) => item.kind !== "main").map((item) => item.id));
  const adviceByRole = [];
  for (const m of messages.value || []) {
    if (m?.codingAdvice?.role && Number.isFinite(m.seq)) {
      adviceByRole.push({ seq: m.seq, role: m.codingAdvice.role, text: String(m.text || "").replace(/\s+/g, " ").trim() });
    }
  }
  const extraCalls = flowCallStages(rec.flow)
    .filter((fc) => !(fc.sessionId && childSessionIds.has(fc.sessionId)))
    .map((fc) => {
      let enriched = fc;
      if (!fc.preview && (fc.kind === "planner" || fc.kind === "verifier") && Number.isFinite(fc.anchor)) {
        const hit = adviceByRole.find((a) => a.role === fc.kind && a.seq >= fc.anchor && a.seq <= fc.anchor + 4);
        if (hit) {
          enriched = { ...fc, jumpSeq: hit.seq, preview: hit.text.slice(0, 260) };
        }
      }
      return {
        ...enriched,
        current: selectedFlowCallId.value === fc.id || fc.reviewMembers?.some(m => m.id === selectedFlowCallId.value),
      };
    });
  return items.concat(extraCalls);
});
const selectedFlowCallStage = computed(() =>
  selectedFlowCallId.value && !flowCallDenied.value ? stages.value.find((s) => s.flowCall && (s.id === selectedFlowCallId.value || s.reviewMembers?.some(m => m.id === selectedFlowCallId.value))) || null : null,
);
const headerTitle = computed(() => selectedFlowCallStage.value ? `${selectedFlowCallStage.value.title}详情` : (session.value?.title || "热心市民会话记录"));
const headerBack = computed(() => selectedFlowCallId.value ? "返回会话记录" : (props.backLabel || (props.debug ? "调试会话" : "返回工作区")));
watch(
  () => [recordKey(), props.revision],
  () => {
    void sessionReads(recordKey());
    if (
      selectedFlowCallId.value && !flowCallDenied.value &&
      (selectedFlowCallStage.value?.status === "running" ||
        flowCallDetail.value?.call?.status === "running" ||
        !flowCallDetail.value?.submission?.resultSeq)
    ) {
      void loadFlowCallDetail(selectedFlowCallId.value, { silent: true });
    }
  },
  { immediate: true },
);
watch(() => props.model, async (model) => {
  const el = transcript.value;
  if (!model || !running.value || !el || !nearBottom()) return;
  await nextTick();
  if (el === transcript.value && model === props.model) el.scrollTop = el.scrollHeight;
});
onBeforeUnmount(() => { sessionReads.cancel(); flowDetailAbort?.abort(); version++; });
</script>
<template>
  <PageHeader
    class="record-header"
    :class="{ 'record-debug': debug && !selectedFlowCallId }"
    :title="headerTitle"
    :subtitle="selectedFlowCallStage ? (session?.title || '只读审计记录') : (debug ? '调试会话' : (session?.phaseRole ? '阶段子记录' : '只读执行记录'))"
    :back="headerBack"
    @back="onHeaderBack"
  >
    <template #back-label><span class="record-wide-label">{{ headerBack }}</span><span class="record-mobile-label">返回</span></template>
    <template #title><span class="record-title-text" :title="headerTitle">{{ headerTitle }}</span></template>
    <template #title-extra><span :class="['badge', 'record-status', (selectedFlowCallStage ? selectedFlowCallStage.status === 'running' : running) ? 'info' : '']"><span v-if="selectedFlowCallStage ? selectedFlowCallStage.status === 'running' : running" class="dot info pulse"></span>{{ (selectedFlowCallStage ? selectedFlowCallStage.status === "running" : running) ? "执行中" : (selectedFlowCallStage ? "调用详情" : "执行记录") }}</span></template>
    <div class="record-filters" role="group" aria-label="执行记录视图选项">
      <button v-if="selectedFlowCallId || messages.length" type="button" class="sm" :aria-pressed="expandAll" :aria-label="expandAll ? '全部收起' : '全部展开'" :title="expandAll ? '收起全部过程与工具步骤' : '展开全部过程与工具步骤'" @click="toggleExpandAll"><span class="record-expand-label" :data-short="expandAll ? '全收起' : '全展开'"><span>{{ expandAll ? "全部收起" : "全部展开" }}</span></span></button>
      <button v-if="!selectedFlowCallId && messages.length" type="button" class="sm" :class="{ active: errorsOnly }" :aria-pressed="errorsOnly" :aria-label="errorCount ? `仅看错误（${errorCount}）` : '仅看错误'" :title="errorSummary || '仅显示失败/报错项'" @click="errorsOnly = !errorsOnly"><span class="record-wide-label">仅看错误</span><span class="record-mobile-label">错误</span><span v-if="errorCount" class="stage-badge err">{{ errorCount }}</span></button>
      <button v-if="stages.length > 1" type="button" class="sm" :aria-pressed="flowOpen" title="切换右侧执行流程树" aria-label="切换执行流程树" @click="flowOpen = !flowOpen"><Icon name="graph" :size="14" class="record-detail-icon" /><span class="record-wide-label">流程树</span><span class="record-mobile-label">流程</span><span class="stage-badge">{{ stages.length }}</span></button>
      <button v-if="debug && !session?.sharedDialog && !selectedFlowCallId" type="button" class="sm" :aria-pressed="raw" :aria-label="raw ? '整理视图' : '原始消息'" @click="raw = !raw"><Icon name="code" :size="14" class="record-detail-icon" /><span class="record-raw-label" :data-short="raw ? '整理' : '原始'"><span>{{ raw ? '整理视图' : '原始消息' }}</span></span></button>
    </div>
    <div class="record-utilities" role="group" aria-label="执行记录操作">
      <template v-if="!session?.sharedDialog && !sessionId?.startsWith('shared-')">
        <button v-if="debug || admin" type="button" class="sm" :disabled="exporting || !record" :aria-busy="exporting" title="导出会话（JSON）；根会话含专家诊断，分享前请检查" aria-label="导出会话（JSON）" @click="exportSession"><Icon name="download" :size="14" :class="{ 'record-exporting-icon': exporting }" /><span v-if="exporting" class="spinner record-export-spinner" aria-hidden="true"></span><span class="record-wide-label">{{ exporting ? '导出中…' : '导出会话' }}</span><span class="record-mobile-label">导出</span></button>
      </template>
      <button type="button" class="sm" :disabled="busy || flowCallBusy" title="刷新记录" aria-label="刷新记录" @click="onRefreshClick"><Icon name="refresh" :size="14" /><span class="record-wide-label">刷新记录</span><span class="record-debug-refresh">刷新</span></button>
    </div>
  </PageHeader>
  <div class="session-body">
    <section
      ref="transcript"
      class="transcript employee-session"
      aria-label="热心市民会话记录"
      :aria-busy="busy || loadingOlder"
      @scroll.passive="onScroll"
    >
    <div class="session-inner">
    <FlowCallDetailView
      v-if="selectedFlowCallId"
      :detail="flowCallDetail"
      :fallback-stage="selectedFlowCallStage"
      :selected-call-id="selectedFlowCallId"
      :busy="flowCallBusy"
      :error="flowCallError"
      :archive-base="archiveBase"
      :expand-all="expandAll"
      :expand-version="expandVersion"
      :debug="debug"
      :format-attempt="reviewTiming"
      :load-input-archive="canExport() ? loadAuditInputArchive : null"
      @back-to-main="backToMainFromFlowCall"
      @jump-to-seq="(sid, seq) => onOpenStage(sid, { runId: sid, sessionId: sid, startMsgSeq: seq })"
      @select-call="openFlowCall"
      @retry="loadFlowCallDetail(selectedFlowCallId)"
    />
    <template v-else>
    <p v-if="errorsOnly && errorSummary" class="callout info session-note" role="status">已加载记录中有{{ errorSummary }}</p>
    <p v-if="session?.sharedDialog" class="callout info session-note"><Icon name="lock" :size="14" /><span>共享沟通 · {{ session.speakerName }} · 只读，仅显示对话和报错，不含原始工具参数。</span></p>
    <p v-else class="callout info session-note"><Icon name="lock" :size="14" /><span>只读执行记录；如需补充、审批或续做，请返回这位热心市民的工作区。这里不能输入或重放操作。<template v-if="debug || admin">导出含原始消息、工具参数与本地路径，图片仅保留引用。根会话还包含脱敏的专家诊断；文件仍可能含业务内容，分享前请检查。</template></span></p>
    <dl v-if="debug && session && !session.sharedDialog" class="debug-metadata"><dt>Session ID</dt><dd>{{ session.id }}</dd><dt>热心市民 / 任务</dt><dd>{{ session.employeeId }} / {{ session.taskId || '沟通会话' }}</dd><dt>会话场景</dt><dd>{{ session.scene || 'lightweight' }}</dd><dt>执行位置</dt><dd>{{ session.localAgent ? (session.clientName || session.clientId) : '服务端' }} · {{ session.cwd }}</dd></dl>
    <div v-if="error" class="banner error" role="alert">
      <span>{{ error }}</span>
      <button type="button" class="sm ghost" :disabled="busy" @click="onRefreshClick">重试</button>
    </div>
    <p v-if="busy && !messages.length" class="context-note" role="status"><span class="spinner"></span>正在加载记录…</p>
    <div v-if="hasMore" class="load-older" :aria-busy="loadingOlder">
      <span v-if="loadingOlder" class="spinner" role="status" aria-label="正在加载更早的记录"></span>
      <button v-else type="button" class="sm ghost" @click="loadOlder">上滑查看更早的记录</button>
    </div>
    <ConversationTimeline
      v-if="!raw"
      :key="sessionId"
      :messages="executionMessages"
      :running="running"
      :model="model"
      :archive-base="archiveBase"
      :expand-all="expandAll"
      :expand-version="expandVersion"
      :focus-seq="focusedSeq"
      :focus-version="focusVersion"
      :errors-only="errorsOnly"
      :debug="debug"
      @open="emit('open', $event)"
    />
    <template v-else>
      <article
        v-for="(message, i) in displayedRawMessages"
        :key="sessionId + '-' + (message.seq || i)"
        :class="['message', message.role]"
        :data-msg-seq="message.seq || 0"
      >
        <details
          v-if="message.role === 'tool'"
          class="tool-block"
          :open="isRawOpen('tool-' + (message.seq || i))"
          @toggle="onRawToggle('tool-' + (message.seq || i), $event.target.open)"
        >
          <summary v-if="message.planHold">{{ message.planHold }} · {{ message.name }} 未执行</summary>
          <summary v-else>{{ message.error ? "⚠" : "✓" }} {{ message.name }}</summary>
          <template v-if="isRawOpen('tool-' + (message.seq || i))">
            <pre>{{ formatToolText(message.text) }}</pre>
            <p v-if="message.diagnostics?.asyncPrecheck?.batches || message.diagnostics?.asyncPrecheck?.restoredReceipts" class="session-note">
              异步预审 · 本轮已发起 {{ message.diagnostics.asyncPrecheck.batches }} 批
              <span v-if="message.diagnostics.asyncPrecheck.restoredReceipts"> · 恢复待匹配回执 {{ message.diagnostics.asyncPrecheck.restoredReceipts }} 条</span>
              <span v-if="message.diagnostics.asyncPrecheck.invalidatedReceipts"> · 失效 {{ message.diagnostics.asyncPrecheck.invalidatedReceipts }} 条</span>
            </p>
            <p v-for="(attempt, index) in message.diagnostics?.deliveryReview" :key="index" class="session-note">{{ reviewTiming(attempt) }}</p>
            <img
              v-for="(image, n) in message.images || []"
              :key="n"
              :src="
                archiveURL(image.url ||
                (image.blobId
                  ? '/api/blobs/' + image.blobId
                  : 'data:' + image.mime + ';base64,' + image.data), debug)
              "
              alt="工具返回的图片"
              title="点击查看大图"
              loading="lazy"
              decoding="async"
              @click="onRawImageClick"
            />
          </template>
        </details>
        <template v-else
          ><div class="message-meta">
            <span>{{ message.role === "user" ? "任务输入" : "Vega" }}</span
            ><span>{{ message.model || "" }}</span>
          </div>
          <details
            v-if="message.thinking"
            class="reasoning"
            :open="isRawOpen('think-' + (message.seq || i))"
            @toggle="onRawToggle('think-' + (message.seq || i), $event.target.open)"
          >
            <summary>思考过程</summary>
            <pre v-if="isRawOpen('think-' + (message.seq || i))">{{ message.thinking }}</pre>
          </details>
          <div class="message-text">
            {{ debug ? message.text : message.displayText || message.text }}
          </div>
          <details
            v-if="debug && message.calls?.length"
            class="tool-block"
            :open="isRawOpen('calls-' + (message.seq || i))"
            @toggle="onRawToggle('calls-' + (message.seq || i), $event.target.open)"
          >
            <summary>原始工具参数</summary>
            <pre v-if="isRawOpen('calls-' + (message.seq || i))">{{ formatToolValue(message.calls) }}</pre>
          </details>
          <div v-else-if="message.calls?.length" class="calls">
            <span v-for="call in message.calls" :key="call.id"
              >↳ {{ call.name }}</span
            >
          </div>
          <img
            v-for="(image, n) in message.images || []"
            :key="n"
            :src="
              archiveURL(image.url ||
              (image.blobId
                ? '/api/blobs/' + image.blobId
                : 'data:' + image.mime + ';base64,' + image.data), debug)
            "
            alt="任务附图"
            title="点击查看大图"
            loading="lazy"
            decoding="async"
            @click="onRawImageClick"
        /></template>
      </article>
      <p v-if="errorsOnly && messages.length && !displayedRawMessages.length" class="empty-card">当前已加载记录中没有错误项</p>
    </template>
    <p v-if="!busy && !messages.length && !error" class="empty-card">
      还没有执行记录
    </p>
    </template>
    </div>
    </section>
    <StageFlowTree
      v-if="stages.length > 1"
      :stages="stages"
      :truncated-calls="!!record?.flow?.truncated"
      :open="flowOpen"
      :selected-run-id="selectedRunId"
      @open="onOpenStage"
      @close="flowOpen = false"
    />
  </div>
</template>
<style scoped>
/* Preserve the desktop action row and intrinsic title spacing. A shrinking
   title span makes long text ellipsis independently of its status badge. */
.record-filters, .record-utilities { display: contents; }
.record-title-text {
  display: block; flex: 0 1 auto; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.record-mobile-label, .record-debug-refresh, .record-export-spinner { display: none; }
.session-body { position: relative; display: flex; flex: 1; min-width: 0; min-height: 0; overflow: hidden; }
.employee-session { flex: 1; min-width: 0; padding: 20px 24px; background: var(--surface); overflow-anchor: none; }
.session-inner { max-width: var(--read-w, 760px); width: 100%; margin: 0 auto; }
.stage-badge { padding: 0 5px; border-radius: 999px; background: var(--surface-2); color: var(--muted); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }
.stage-badge.err { background: var(--danger-soft); color: var(--danger); }
button.sm.active { border-color: var(--danger-border); background: var(--danger-soft); color: var(--danger); }
.session-note { margin: 0 0 12px; }
.load-older { display: flex; align-items: center; justify-content: center; height: 32px; margin: 0 auto 12px; color: var(--muted); }
.debug-metadata { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px 14px; margin: 0 0 16px; padding: 12px 14px; border: 1px solid var(--border); border-radius: var(--r-lg); background: var(--surface-2); font-size: 12px; }
.debug-metadata dt { color: var(--muted); }
.debug-metadata dd { margin: 0; overflow-wrap: anywhere; font-family: var(--mono); }
.employee-session img { cursor: zoom-in; }
@media (max-width: 960px) {
  .session-body :deep(.stage-flow-aside) {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 25;
    width: min(360px, 92vw);
    box-shadow: var(--sh-lg, 0 12px 32px rgba(15, 23, 42, 0.16));
  }
}
@media (max-width: 767px) {
  .employee-session { padding: 12px; }
  .record-header :deep(.actions) { flex: 1 0 100%; }
}
@media (max-width: 767px), (max-width: 1023px) and (max-height: 500px) {
  .record-header { flex-wrap: wrap; gap: 3px 6px; }
  .record-header :deep(.page-back) {
    margin-left: 0; padding-inline: 4px; gap: 3px; min-height: 36px;
  }
  .record-header :deep(.page-title) { flex: 1 1 0; min-width: 0; }
  .record-header :deep(.page-title h2) { gap: 4px; }
  .record-title-text { flex: 1 1 auto; }
  /* The subtitle already identifies the record kind. Only live status needs
     a second badge beside the constrained title. */
  .record-status:not(.info) { display: none; }
  .record-wide-label, .record-detail-icon, .record-exporting-icon { display: none; }
  .record-mobile-label { display: inline; }
  /* Retain the original command text and explicit aria-label, shortening
     only its visual presentation. */
  .record-raw-label > span { display: none; }
  .record-raw-label::after { content: attr(data-short); }
  /* Keep the narrow toolbar's width stable while the export precheck runs. */
  .record-export-spinner { display: inline-block; width: 14px; height: 14px; flex: none; }
  /* All view controls participate in one wrapping row instead of competing
     with fixed actions inside a clipped horizontal scroller. Keep the
     adjacent export/refresh pair together, even if debug actions wrap. */
  .record-header :deep(.actions) {
    flex-wrap: wrap; min-width: 0; max-width: 100%; gap: 4px;
  }
  .record-utilities {
    display: flex; align-items: center; flex: none; gap: 4px; margin-left: auto;
  }
  .record-filters > button, .record-utilities > button {
    flex: none; min-width: 36px; min-height: 36px; height: 36px;
    padding-inline: 6px; gap: 4px;
  }
  @media (pointer: coarse) {
    .record-filters > button, .record-utilities > button { min-width: 40px; min-height: 40px; height: 40px; }
  }
}
@media (max-width: 359px) {
  .record-expand-label > span { display: none; }
  .record-expand-label::after { content: attr(data-short); }
  /* Six debug actions need two touch-target rows on the smallest phones.
     Balance them rather than leaving a lone utility group on an empty row. */
  .record-header.record-debug :deep(.actions) { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); align-items: stretch; }
  .record-header.record-debug .record-utilities { display: contents; }
  .record-header.record-debug .record-filters > button,
  .record-header.record-debug .record-utilities > button { width: 100%; }
  .record-header.record-debug .record-debug-refresh { display: inline; }
}
@media (max-width: 600px) { .debug-metadata { grid-template-columns: 1fr; gap: 5px; } }
</style>
