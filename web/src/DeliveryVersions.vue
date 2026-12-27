<script setup vapor>
import { deliveryReviewLabel, deliveryReviewReasonText } from "../../shared/delivery-review-mode";
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useId, watch } from "vue";
import { diffDeliveryText } from "./delivery-diff.js";
import { deliveryRevisionRows, deliveryRevisionSize, deliveryVersionKindLabel } from "../../shared/delivery-version-history";
import { shortTime } from "./task-status.js";
import { formatBytes } from "./workspace-files.js";
import Icon from "./Icon.vue";
import DraftReportActions from "./DraftReportActions.vue";
import { deliveryVersionPath } from "./export-meta.js";
import { filesArchiveBase } from "./markdown.js";
import ReportReading from "./ReportReading.vue";
import HostAcceptancePanel from "./HostAcceptancePanel.vue";
import { displayDeliveryReviewReason, displayDeliveryReviewLabel } from "../../shared/delivery-review-mode";
import { displayDeliveryVersionStatusLabel } from "../../shared/delivery-version-history";
import { versionVerificationAssets } from "./verification-media.js";

const VIEW_PREF_KEY = "vega:delivery-version-view";
const MAX_VIEW_PREFS = 200;

function readViewPrefs() {
  try {
    const raw = globalThis.localStorage?.getItem(VIEW_PREF_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeViewPrefs(map) {
  try {
    const keys = Object.keys(map);
    if (!keys.length) {
      globalThis.localStorage?.removeItem(VIEW_PREF_KEY);
      return;
    }
    const trimmed = keys.length > MAX_VIEW_PREFS
      ? Object.fromEntries(keys.slice(-MAX_VIEW_PREFS).map(k => [k, map[k]]))
      : map;
    globalThis.localStorage?.setItem(VIEW_PREF_KEY, JSON.stringify(trimmed));
  } catch {}
}

const props = defineProps({
  taskId: String, title: String, csrf: String, employeeId: String, groupId: String, api: Function, versions: Array, targetVersion: String, targetTick: Number, inline: Boolean,
});
const statusLabels = {
  reviewing: "历史复核已停用 · 原稿未验收", draft: "待交付", preview: "已核实的编码阶段摘录", gaps: "复核未通过 · 待补证", unavailable: "复核未完成", partial: "阶段稿待确认",
  program_validated: "程序校验 · 未调用 AI 复核", skipped_low_risk: "低风险 · 未进行 AI 复核",
  skipped_by_setting: "已交付·未复核", accepted: "已部分交付", unverified: "已部分交付 · 未复核",
};
const versionStatusLabel = version => {
  if (version.hostAcceptance || ["host_checked","host_partial","reviewing"].includes(version.status)) return displayDeliveryVersionStatusLabel(version);
  if (deliveryReviewReasonText(version.deliveryReviewReason)) {
    if (version.status === "unavailable") return deliveryReviewLabel("review_unavailable");
    if (version.status === "gaps") return deliveryReviewLabel("review_gaps");
    if (version.status === "reviewing" && version.deliveryReviewReason.includes("private_provisional")) return displayDeliveryReviewLabel("pending_review");
  }
  return statusLabels[version.status] || "历史状态未知";
};
const rows = computed(() => deliveryRevisionRows(props.versions || []));
const panelId = useId(), section = ref(null);
const selection = shallowRef(null), result = shallowRef(null), error = ref("");
const bodyModes = ref(readViewPrefs());
const pageSize = 120, visibleLines = ref(pageSize);
let request;

function bodyModeKey(id) {
  return JSON.stringify([props.groupId || "", props.employeeId || "", props.taskId || "", id]);
}
function bodyMode(id) {
  const key = bodyModeKey(id);
  return Object.prototype.hasOwnProperty.call(bodyModes.value, key) && bodyModes.value[key] === "raw" ? "raw" : "preview";
}
function setBodyMode(id, mode) {
  const key = bodyModeKey(id);
  const next = { ...bodyModes.value };
  delete next[key];
  if (mode === "raw") next[key] = "raw";
  bodyModes.value = next;
  writeViewPrefs(next);
}

function close() {
  request?.abort();
  selection.value = null;
  result.value = null;
  error.value = "";
}
watch([() => props.taskId, () => props.employeeId, () => props.groupId], close, { flush: "sync" });
watch(rows, (entries, previous) => {
  if (!selection.value) return;
  const active = entries.find(row => row.version.id === selection.value.id);
  if (!active || (selection.value.mode === "diff" && active.previous?.id !== selection.value.previousId)) close();
  else if (selection.value.mode === "body" && previous.some(row => row.version.id===active.version.id && (row.version.status!==active.version.status||row.version.hostAcceptance?.digest!==active.version.hostAcceptance?.digest)))
    void load(active, "body");
});
onBeforeUnmount(close);

function expanded(id, mode) {
  return selection.value?.id === id && selection.value.mode === mode;
}
const versionPath = id => deliveryVersionPath(props, id);
async function read(id, signal) {
  const detail = await props.api(versionPath(id), "GET", undefined, { signal });
  if (signal.aborted) return;
  if (detail?.id !== id || typeof detail.text !== "string") throw Error("版本内容已更新，请刷新产物目录。");
  return detail;
}
async function load(row, mode) {
  close();
  request = new AbortController();
  const { signal } = request;
  selection.value = { id: row.version.id, mode, previousId: row.previous?.id };
  visibleLines.value = pageSize;
  try {
    if (mode === "diff") {
      const [previous, current] = await Promise.all([read(row.previous.id, signal), read(row.version.id, signal)]);
      if (!signal.aborted) result.value = { diff: diffDeliveryText(previous.text, current.text) };
    } else {
      const detail = await read(row.version.id, signal);
      if (!signal.aborted && row.version.hostAcceptance?.digest && row.version.hostAcceptance.digest!==detail?.hostAcceptance?.digest)
        throw Error("版本依据已更新，请重新打开。");
      if (!signal.aborted) result.value = detail;
    }
  } catch (e) {
    if (!signal.aborted) error.value = e?.message || "读取版本失败，请重试。";
  }
}
function toggle(row, mode) {
  if (expanded(row.version.id, mode)) close();
  else void load(row, mode);
}
const target = computed(() => rows.value.find(row => row.version.id === props.targetVersion));
watch([() => target.value?.version.id, () => props.targetTick, () => props.taskId, () => props.employeeId, () => props.groupId], async ([id]) => {
  if (!id) return;
  void load(target.value, "body");
  await nextTick();
  if (!props.inline && expanded(id, "body")) section.value?.querySelector(".version-panel")?.closest("li")?.scrollIntoView({ block: "nearest" });
}, { immediate: true, flush: "post" });
</script>

<template>
  <section v-if="rows.length" ref="section" class="delivery-versions" aria-label="交付版本">
    <header class="versions-heading">
      <Icon name="layers" :size="16" /><h3>交付版本</h3><span>共 {{ rows.length }} 版</span>
    </header>
    <ol class="version-list">
      <li v-for="row in rows" :key="row.version.id" class="version-entry" :class="row.historical ? 'revision-history' : 'revision-primary'">
        <div class="entry-header">
          <div class="version-identity">
            <span class="version-number">V{{ row.version.number }}</span>
            <span class="revision-tag">{{ row.label }}</span>
            <strong>{{ deliveryVersionKindLabel(row.version.number, row.version.status) }}</strong>
            <span v-if="row.version.status !== 'final'" :class="['version-status', row.version.status]">{{ versionStatusLabel(row.version) }}</span>
          </div>
          <div class="version-meta"><time v-if="row.version.at">{{ shortTime(row.version.at) }}</time><span v-if="deliveryRevisionSize(row.version)">{{ deliveryRevisionSize(row.version) }}</span></div>
        </div>
        <p v-if="displayDeliveryReviewReason(row.version.deliveryReviewReason)" class="version-review-reason">{{ displayDeliveryReviewReason(row.version.deliveryReviewReason) }}</p>
        <div class="version-actions">
          <button type="button" class="sm" :aria-expanded="expanded(row.version.id, 'body')" :aria-controls="expanded(row.version.id, 'body') ? panelId : undefined" @click="toggle(row, 'body')">
            {{ expanded(row.version.id, 'body') ? '收起正文' : '查看正文' }}
          </button>
          <button type="button" class="sm ghost" :disabled="!row.previous" :aria-expanded="expanded(row.version.id, 'diff')" :aria-controls="expanded(row.version.id, 'diff') ? panelId : undefined" @click="toggle(row, 'diff')">
            {{ !row.previous ? (row.version.number === 1 ? '首版无上一版' : '上一版不可用') : expanded(row.version.id, 'diff') ? '收起对比' : '与上一版对比' }}
          </button>
          <DraftReportActions v-if="api && (rows.length === 1 || (expanded(row.version.id, 'body') && result?.text))"
            :version="row.version" :draft="expanded(row.version.id, 'body') && result?.text ? result : undefined"
            :employee-id="employeeId" :task-id="taskId" :group-id="groupId" :title="title" :csrf="csrf" :api="api" />
          <div v-if="expanded(row.version.id, 'body') && result?.text" class="segmented body-view-toggle" role="group" aria-label="正文视图">
            <button type="button" :aria-pressed="bodyMode(row.version.id) === 'preview'" @click="setBodyMode(row.version.id, 'preview')">预览</button>
            <button type="button" :aria-pressed="bodyMode(row.version.id) === 'raw'" @click="setBodyMode(row.version.id, 'raw')">原文</button>
          </div>
        </div>
        <div v-if="selection?.id === row.version.id" :id="panelId" class="version-panel">
          <p v-if="error" class="notice error" role="alert">{{ error }} <button class="link" type="button" @click="load(row, selection.mode)">重试</button></p>
          <p v-else-if="!result" class="notice" role="status">正在读取版本…</p>
          <template v-else-if="selection.mode === 'body'">
            <div v-if="result.text && bodyMode(row.version.id) === 'preview'" class="draft-body draft-preview">
              <ReportReading :text="result.text" :detail="result" :version-id="row.version.id" :api="api" :employee-id="employeeId" :task-id="taskId" :group-id="groupId" :archive-base="filesArchiveBase(employeeId, taskId)" :verification-media="versionVerificationAssets(row.version,{employeeId,taskId,groupId},result.files)" />
            </div>
            <pre v-else-if="result.text" class="draft-body draft-raw">{{ result.text }}</pre>
            <p v-else class="notice">本版正文为空。</p>
            <HostAcceptancePanel compact :acceptance="result.hostAcceptance" :causal-index="result.hostCausalIndex" :coverage-issues="result.hostCoverageIssues" :requirement-sources="result.hostRequirementSources" :requirement-claims="result.hostRequirementClaims" :requirement-assertions="result.hostRequirementAssertions" :report-citations="result.hostReportCitations" :report-citation-gaps="result.hostReportCitationGaps" version-detail :version-id="row.version.id" :employee-id="employeeId" :task-id="taskId" :group-id="groupId" :api="api" />
            <details v-if="result.missing?.length" class="review-gaps" open>
              <summary>待核查 {{ result.missing.length }} 项</summary>
              <ol><li v-for="(gap, i) in result.missing" :key="i">{{ gap }}</li></ol>
            </details>
            <details v-if="result.phaseReceiptAliases?.length" class="review-gaps">
              <summary>原始专家证据映射 · {{ result.phaseReceiptAliases.length }} 条</summary>
              <p class="file-caution">保留本版原文；以下为宿主校验的对应关系，不代表该条结论已经复核通过。</p>
              <ul><li v-for="a in result.phaseReceiptAliases" :key="a.projection"><code>{{ a.projection }}</code> → <code class="break-ref">{{ a.ref }}</code></li></ul>
            </details>
            <div v-if="result.files?.length" class="draft-files">
              <h4>版本附件</h4>
              <p v-if="['reviewing', 'gaps', 'unavailable', 'unverified', 'program_validated', 'skipped_low_risk', 'skipped_by_setting', 'host_checked', 'host_partial'].includes(row.version.status) || row.version.hostAcceptance?.semantic === 'not_performed'" class="file-caution">本版未完成独立语义复核，使用附件前请核对内容。</p>
              <a v-for="(file, index) in result.files" :key="index" :href="'/api' + versionPath(row.version.id) + '/files/' + index" :download="file.name">
                <Icon name="download" :size="14" /><span>{{ file.name }}</span><small>{{ formatBytes(file.size) }}</small>
              </a>
            </div>
          </template>
          <template v-else-if="result.diff && row.previous">
            <div class="diff-summary">
              <strong>V{{ row.previous.number }} → V{{ row.version.number }}</strong>
              <template v-if="result.diff.changed"><span class="add-count">新增 {{ result.diff.added }} 行</span><span class="remove-count">删去 {{ result.diff.removed }} 行</span></template>
              <span v-else>正文无变化</span>
            </div>
            <div v-if="result.diff.changed" class="diff-body">
              <template v-for="(line, i) in result.diff.rows.slice(0, visibleLines)" :key="i">
                <div v-if="line.type === 'skip'" class="diff-skip">省略 {{ line.count }} 行相同内容</div>
                <div v-else :class="['diff-line', line.type]">
                  <span class="line-number" aria-hidden="true">{{ line.oldLine }}</span><span class="line-number" aria-hidden="true">{{ line.newLine }}</span>
                  <span class="line-sign">{{ line.type === 'add' ? '+' : line.type === 'remove' ? '−' : '' }}</span>
                  <span class="line-text"><span v-for="(part, j) in line.parts" :key="j" :class="{ changed: part.changed }">{{ part.text }}</span></span>
                </div>
              </template>
            </div>
            <button v-if="result.diff.rows.length > visibleLines" type="button" class="sm ghost show-more" @click="visibleLines += pageSize">显示更多变动（还剩 {{ result.diff.rows.length - visibleLines }} 行）</button>
          </template>
        </div>
      </li>
    </ol>
  </section>
</template>

<style scoped>
.break-ref { overflow-wrap: anywhere; }
.delivery-versions { min-width: 0; margin-top: 12px; color: var(--text); }
.versions-heading, .entry-header, .version-identity, .version-meta, .version-actions, .diff-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.versions-heading { gap: 6px; margin-bottom: 10px; }
.versions-heading > svg { color: var(--accent-text); }
.versions-heading h3 { font-size: 14px; }
.versions-heading > span { margin-left: auto; color: var(--text-2); font-size: 12px; }
.version-list { margin: 0; padding: 0; list-style: none; }
.version-entry { position: relative; margin-left: 4px; padding: 0 0 13px 15px; border-left: 1px solid var(--border-strong); }
.version-entry:last-child { border-left-color: transparent; padding-bottom: 0; }
.version-entry::before { content: ''; position: absolute; top: 7px; left: -4px; width: 7px; height: 7px; border: 1px solid var(--border-strong); border-radius: 50%; background: var(--surface); }
.version-entry.revision-primary::before { border-color: var(--accent); background: var(--accent); }
.version-entry.revision-history { padding-bottom:9px; }
.revision-primary .revision-tag { color:var(--accent-text); font-size:11px; font-weight:650; border:1px solid var(--accent); background:var(--accent-softer); border-radius:5px;padding:1px 6px; }
.revision-history .revision-tag { color:var(--text-2); font-size:11px; background:var(--surface-2); border:1px solid var(--border); border-radius:5px;padding:1px 6px; }
.revision-history .version-identity :is(.version-number,strong) { color:var(--text-2);font-weight:500; }
.revision-history .version-actions { margin-top:3px; }
.revision-history .version-status { background:var(--surface-2); color:var(--text-2); }
.revision-history .version-panel { color:var(--text); }
.entry-header { justify-content: space-between; }
.version-identity { gap: 5px 8px; font-size: 13px; }
.version-number { color: var(--accent-text); font: 600 12px var(--mono); }
.version-status { padding: 1px 6px; border-radius: var(--r-sm); background: var(--surface-2); color: var(--text-2); font-size: 11px; }
.version-status.gaps { background: var(--danger-soft); color: var(--danger); }
.review-gaps { color: var(--text); overflow-wrap: anywhere; margin: 8px 0 12px; }
.review-gaps summary { color: var(--warn); font-weight: 600; cursor: pointer; }
.review-gaps li { margin: 5px 0; line-height: 1.6; }
.version-review-reason { margin:4px 0; font-size:12px; line-height:1.5; color:var(--text-2); overflow-wrap:anywhere; }
.version-status.program_validated { background:var(--info-soft); color:var(--info); }
.version-status.skipped_low_risk, .version-status.skipped_by_setting, .version-status.unavailable, .version-status.unverified, .version-status.partial, .version-status.accepted { background: var(--warn-soft); color: var(--warn); }
.version-meta { gap: 3px 8px; color: var(--text-2); font-size: 11px; font-variant-numeric: tabular-nums; }
.version-meta time + span::before { content: '·'; margin-right: 8px; }
.version-actions { margin-top: 6px; gap: 4px; }
.version-actions button[aria-expanded='true'] { color: var(--accent-text); border-color: var(--accent); background: var(--accent-softer); }
.body-view-toggle { margin-left: auto; }
.body-view-toggle > button { min-height: 22px; padding: 0 8px; }
.version-panel { margin-top: 8px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface); overflow: hidden; }
.notice, .diff-summary { padding: 8px 10px; color: var(--text-2); font-size: 12px; }
.notice.error, .remove-count { color: var(--danger); }
.add-count { color: var(--ok); }
.draft-body, .diff-body { max-height: min(55vh, 36rem); overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; }
.draft-body { margin: 0; }
.draft-raw { padding: 10px 12px; font: 12.5px/1.65 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.draft-preview { padding: 12px 14px; overflow-wrap: anywhere; }
.draft-preview :deep(.markdown) { font-size: 13px; line-height: 1.65; }
.draft-preview :deep(.code-block pre) { font-size: 12px; }
.draft-files { display: grid; gap: 5px; padding: 8px 12px; border-top: 1px solid var(--border); font-size: 12px; }
.draft-files h4 { font-size: inherit; }
.file-caution { color: var(--warn); }
.draft-files a { display: flex; align-items: center; gap: 6px; width: fit-content; max-width: 100%; min-height: 28px; color: var(--accent-text); }
.draft-files a span { overflow-wrap: anywhere; }
.draft-files small { flex: none; color: var(--text-2); }
.diff-body { border-top: 1px solid var(--border); font: 12px/1.65 var(--mono); }
.diff-line { display: grid; grid-template-columns: 3ch 3ch 1ch minmax(0,1fr); gap: 6px; padding: 1px 8px; }
.diff-line.add { background: var(--ok-soft); }
.diff-line.remove { background: var(--danger-soft); }
.line-number, .line-sign { color: var(--text-2); text-align: right; user-select: none; }
.add .line-sign { color: var(--ok); }
.remove .line-sign { color: var(--danger); }
.line-text { white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 4; }
.add .changed { background: color-mix(in srgb, var(--ok) 22%, transparent); }
.remove .changed { background: color-mix(in srgb, var(--danger) 20%, transparent); }
.diff-skip { padding: 2px 8px; color: var(--text-2); background: var(--surface-2); font: 11px/1.6 var(--font); }
.show-more { width: 100%; }
@media (max-width: 540px) {
  .entry-header { align-items: flex-start; gap: 2px 8px; }
  .version-actions button { min-height: 32px; }
  .body-view-toggle { margin-left: 0; }
  .version-actions .body-view-toggle > button { min-height: 28px; }
  .diff-line { gap: 3px; padding-inline: 4px; }
}
</style>
