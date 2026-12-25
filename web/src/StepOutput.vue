<script setup vapor>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import Icon from "./Icon.vue";
import FileCard from "./FileCard.vue";
import PreviewCard from "./PreviewCard.vue";
import MessageText from "./MessageText.vue";
import { diffDeliveryText } from "./delivery-diff.js";
import { shortTime } from "./task-status.js";
import { formatBeijing } from "../../shared/time";
import { stepOutputTitle } from "../../shared/step-output.js";
import { canPreviewHtml, exportTitleOf } from "./export-meta.js";
import { previewHtml } from "./html-preview.js";
import { exportResult } from "./export-result.js";
import { formatChunkLoadError } from "./chunk-recovery.js";

const props = defineProps({
  output: Object,
  title: String,
  number: Number,
  previous: Object,
  canDiff: Boolean,
  timeline: Boolean,
  archiveBase: String,
  employeeId: String,
  taskId: String,
  groupId: String,
  csrf: String,
  initiallyOpen: Boolean,
  readonly: Boolean,
  canAnnotate: Boolean,
  noteCount: Number,
});
const emit = defineEmits(["annotate"]);
const annotateImage = computed(() => (!props.readonly && props.canAnnotate ? (image) => emit("annotate", image) : undefined));
const displayTitle = computed(() => props.title || stepOutputTitle(props.output));
const charCount = computed(() => (props.output?.text ? [...props.output.text].length : 0));
const exportOpen = ref(false), exporting = ref(false), contentOpen = ref(Boolean(props.initiallyOpen)), error = ref(""), exportWrap = ref(null);
const panelMode = ref(props.initiallyOpen ? "body" : "");
const pageSize = 120, visibleLines = ref(pageSize);
const canPreview = computed(() => canPreviewHtml(props.output?.text));
const ariaLabel = computed(() => {
  if (props.timeline && props.number) {
    return props.output?.step ? `产物 ${props.number} · 第 ${props.output.step} 步` : `产物 ${props.number}`;
  }
  return props.output?.step ? `第 ${props.output.step} 步产物` : "步骤产物";
});
const diffResult = computed(() => {
  if (!props.timeline || panelMode.value !== "diff" || !props.canDiff) return null;
  const prevText = props.previous?.output?.text;
  const currText = props.output?.text;
  if (!prevText || !currText) return null;
  return diffDeliveryText(prevText, currText);
});

function toggleMode(mode) {
  visibleLines.value = pageSize;
  panelMode.value = panelMode.value === mode ? "" : mode;
}

watch(
  () => props.canDiff,
  (ok) => {
    if (!ok && panelMode.value === "diff") panelMode.value = "";
  },
);

function onExportOutside(event) {
  if (exportOpen.value && exportWrap.value && !exportWrap.value.contains(event.target)) {
    exportOpen.value = false;
  }
}
function onExportEscape(event) {
  if (event.key === "Escape" && exportOpen.value) {
    event.preventDefault();
    exportOpen.value = false;
  }
}
function detachExportListeners() {
  document.removeEventListener("pointerdown", onExportOutside, true);
  window.removeEventListener("keydown", onExportEscape, true);
}
watch(exportOpen, (open) => {
  if (open) {
    document.addEventListener("pointerdown", onExportOutside, true);
    window.addEventListener("keydown", onExportEscape, true);
  } else {
    detachExportListeners();
  }
});
onBeforeUnmount(detachExportListeners);

async function runExport(format) {
  if (exporting.value) return;
  exporting.value = true;
  error.value = "";
  try {
    await exportResult(format, { title: exportTitleOf(displayTitle.value, "步骤产物"), markdown: props.output.text, archiveBase: props.archiveBase });
    exportOpen.value = false;
  } catch (e) {
    error.value = formatChunkLoadError(e);
  } finally {
    exporting.value = false;
  }
}
async function runPreview() {
  if (exporting.value || !canPreview.value) return;
  exporting.value = true;
  error.value = "";
  try {
    await previewHtml({
      title: exportTitleOf(displayTitle.value, "步骤产物"),
      markdown: props.output.text,
      archiveBase: props.archiveBase,
      employeeId: props.employeeId,
      taskId: props.taskId,
      groupId: props.groupId,
      csrf: props.csrf || undefined,
    });
    exportOpen.value = false;
  } catch (e) {
    error.value = e.message || String(e);
  } finally {
    exporting.value = false;
  }
}
</script>

<template>
  <article v-if="timeline" class="step-output in-timeline" :aria-label="ariaLabel">
    <div class="entry-header">
      <div class="version-identity">
        <span v-if="number" class="version-number">产物 {{ number }}</span>
        <span v-if="output.step" class="step-badge">第 {{ output.step }} 步</span>
        <strong class="step-output-title">{{ displayTitle }}</strong>
      </div>
      <div v-if="output.at || charCount" class="version-meta">
        <time v-if="output.at" :title="formatBeijing(output.at)">{{ shortTime(output.at) }}</time>
        <span v-if="charCount">{{ charCount.toLocaleString() }} 字符</span>
      </div>
    </div>
    <PreviewCard v-if="output.preview" :preview="output.preview" />
    <div v-if="output.files?.length" class="step-output-files">
      <FileCard v-for="(file, index) in output.files" :key="file.url || file.blobId || index" :file="file" :annotate-image="annotateImage" />
    </div>
    <div v-if="output.text || canDiff || (!readonly && (canAnnotate || noteCount))" class="version-actions">
      <button v-if="output.text" type="button" class="sm step-toggle-body" :aria-expanded="panelMode === 'body'" @click="toggleMode('body')">
        {{ panelMode === "body" ? "收起内容" : "查看内容" }}
      </button>
      <button v-if="canDiff" type="button" class="sm ghost step-toggle-diff" :aria-expanded="panelMode === 'diff'" @click="toggleMode('diff')">
        {{ panelMode === "diff" ? "收起对比" : "与上一版对比" }}
      </button>
      <div v-if="!readonly && (output.text || canAnnotate || noteCount)" ref="exportWrap" class="step-output-export">
        <button v-if="canAnnotate || noteCount" type="button" class="ghost sm annotate" @click="emit('annotate')">
          <Icon name="edit" :size="14" />批注{{ noteCount ? " · " + noteCount : "" }}
        </button>
        <template v-if="output.text">
          <button type="button" class="ghost sm" :aria-expanded="exportOpen" :disabled="exporting" @click="exportOpen = !exportOpen">
            <Icon name="download" :size="14" />单独导出
          </button>
          <button v-if="canPreview" type="button" class="ghost sm step-output-preview" :disabled="exporting" title="在新窗口打开 HTML 预览" @click="runPreview">
            <Icon name="external" :size="14" />HTML 预览
          </button>
          <div v-if="exportOpen" class="step-output-menu" role="menu">
            <button type="button" role="menuitem" :disabled="exporting" @click="runExport('html')">HTML</button>
            <button type="button" role="menuitem" :disabled="exporting" @click="runExport('pdf')">PDF</button>
            <button type="button" role="menuitem" :disabled="exporting" @click="runExport('docx')">DOCX</button>
            <button type="button" role="menuitem" :disabled="exporting" @click="runExport('xlsx')">XLSX</button>
            <button type="button" role="menuitem" :disabled="exporting" @click="runExport('md')">Markdown</button>
            <p class="step-output-note">Markdown 和 DOCX 的图片保留链接；XLSX 有表格时只导出表格。</p>
          </div>
        </template>
      </div>
      <p v-if="error" class="step-output-error" role="alert">{{ error }}</p>
    </div>
    <div v-if="panelMode === 'body' && output.text" class="version-panel step-output-body-panel">
      <div class="draft-body draft-preview">
        <MessageText :annotate-image="annotateImage" :text="output.text" report :archive-base="archiveBase" />
      </div>
    </div>
    <div v-else-if="panelMode === 'diff' && diffResult && previous" class="version-panel step-output-diff-panel">
      <div class="diff-summary">
        <strong>产物 {{ previous.number }} → 产物 {{ number }}</strong>
        <template v-if="diffResult.changed">
          <span class="add-count">新增 {{ diffResult.added }} 行</span>
          <span class="remove-count">删去 {{ diffResult.removed }} 行</span>
        </template>
        <span v-else>内容无变化</span>
      </div>
      <div v-if="diffResult.changed" class="diff-body">
        <template v-for="(line, i) in diffResult.rows.slice(0, visibleLines)" :key="i">
          <div v-if="line.type === 'skip'" class="diff-skip">省略 {{ line.count }} 行相同内容</div>
          <div v-else :class="['diff-line', line.type]">
            <span class="line-number" aria-hidden="true">{{ line.oldLine }}</span>
            <span class="line-number" aria-hidden="true">{{ line.newLine }}</span>
            <span class="line-sign">{{ line.type === "add" ? "+" : line.type === "remove" ? "−" : "" }}</span>
            <span class="line-text">
              <span v-for="(part, j) in line.parts" :key="j" :class="{ changed: part.changed }">{{ part.text }}</span>
            </span>
          </div>
        </template>
      </div>
      <button v-if="diffResult.rows.length > visibleLines" type="button" class="sm ghost show-more" @click="visibleLines += pageSize">
        显示更多变动（还剩 {{ diffResult.rows.length - visibleLines }} 行）
      </button>
    </div>
  </article>

  <article v-else class="step-output" :aria-label="ariaLabel">
    <div class="step-output-head"><Icon name="file" :size="16" /><span>步骤产物<template v-if="output.step"> · 第 {{ output.step }} 步</template></span></div>
    <strong class="step-output-title">{{ displayTitle }}</strong>
    <details v-if="output.text" class="step-output-content" :open="initiallyOpen" @toggle="contentOpen = $event.target.open">
      <summary>查看内容</summary>
      <MessageText v-if="contentOpen" :annotate-image="annotateImage" :text="output.text" report :archive-base="archiveBase" />
    </details>
    <PreviewCard v-if="output.preview" :preview="output.preview" />
    <div v-if="output.files?.length" class="step-output-files"><FileCard v-for="(file, index) in output.files" :key="file.url || file.blobId || index" :file="file" :annotate-image="annotateImage" /></div>
    <div v-if="!readonly && (output.text || canAnnotate || noteCount)" ref="exportWrap" class="step-output-export">
      <button v-if="canAnnotate || noteCount" type="button" class="ghost sm annotate" @click="emit('annotate')"><Icon name="edit" :size="14" />批注{{ noteCount ? " · " + noteCount : "" }}</button>
      <template v-if="output.text">
        <button type="button" class="ghost sm" :aria-expanded="exportOpen" :disabled="exporting" @click="exportOpen = !exportOpen"><Icon name="download" :size="14" />单独导出</button>
        <button v-if="canPreview" type="button" class="ghost sm step-output-preview" :disabled="exporting" title="在新窗口打开 HTML 预览" @click="runPreview"><Icon name="external" :size="14" />HTML 预览</button>
        <div v-if="exportOpen" class="step-output-menu" role="menu">
          <button type="button" role="menuitem" :disabled="exporting" @click="runExport('html')">HTML</button>
          <button type="button" role="menuitem" :disabled="exporting" @click="runExport('pdf')">PDF</button>
          <button type="button" role="menuitem" :disabled="exporting" @click="runExport('docx')">DOCX</button>
          <button type="button" role="menuitem" :disabled="exporting" @click="runExport('xlsx')">XLSX</button>
          <button type="button" role="menuitem" :disabled="exporting" @click="runExport('md')">Markdown</button>
          <p class="step-output-note">Markdown 和 DOCX 的图片保留链接；XLSX 有表格时只导出表格。</p>
        </div>
      </template>
      <p v-if="error" class="step-output-error" role="alert">{{ error }}</p>
    </div>
  </article>
</template>

<style scoped>
.step-output { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; min-width: 0; padding: 12px 14px; border: 1px solid var(--border); border-radius: var(--r-lg); background: var(--surface); overflow-wrap: anywhere; }
.step-output.in-timeline { padding: 0; border: 0; border-radius: 0; background: transparent; gap: 6px; }
.step-output.in-timeline.targeted { border-radius: var(--r-md); padding: 6px 8px; margin: -6px -8px; background: color-mix(in srgb, var(--accent-soft, #eef4ff) 45%, transparent); outline: 1px solid var(--accent); }
.step-output-head { display: flex; align-items: center; gap: 6px; color: var(--accent-text); font-size: 12px; font-weight: 600; }
.step-output-title { font-size: 13px; font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
.entry-header, .version-identity, .version-meta, .version-actions, .diff-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.entry-header { justify-content: space-between; align-items: flex-start; }
.version-identity { gap: 5px 8px; font-size: 13px; min-width: 0; flex: 1 1 200px; }
.version-number { color: var(--accent-text); font: 600 12px var(--mono); flex: none; }
.step-badge { padding: 1px 6px; border-radius: var(--r-sm); background: var(--surface-2); color: var(--text-2); font-size: 11px; flex: none; }
.version-meta { gap: 3px 8px; color: var(--text-2); font-size: 11px; font-variant-numeric: tabular-nums; flex: none; }
.version-meta time + span::before { content: "·"; margin-right: 8px; }
.version-actions { gap: 4px; }
.version-actions button[aria-expanded="true"].step-toggle-body,
.version-actions button[aria-expanded="true"].step-toggle-diff { color: var(--accent-text); border-color: var(--accent); background: var(--accent-softer); }
.version-panel { margin-top: 2px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface); overflow: hidden; min-width: 0; }
.draft-body, .diff-body { max-height: min(55vh, 36rem); overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; }
.draft-preview { padding: 12px 14px; overflow-wrap: anywhere; }
.draft-preview :deep(.markdown) { font-size: 13px; line-height: 1.65; overflow-x: auto; }
.draft-preview :deep(.markdown-table) { max-width: 100%; }
.draft-preview :deep(.code-block pre) { font-size: 12px; }
.diff-summary { padding: 8px 10px; color: var(--text-2); font-size: 12px; }
.add-count { color: var(--ok); }
.remove-count { color: var(--danger); }
.diff-body { border-top: 1px solid var(--border); font: 12px/1.65 var(--mono); }
.diff-line { display: grid; grid-template-columns: 3ch 3ch 1ch minmax(0, 1fr); gap: 6px; padding: 1px 8px; }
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
.step-output-content { min-width: 0; }
.step-output-content summary { color: var(--muted); font-size: 12px; cursor: pointer; }
.step-output-content .markdown { margin-top: 8px; overflow-x: auto; }
.step-output-content :deep(.markdown-table) { max-width: 100%; }
.step-output-files { min-width: 0; }
.step-output-export, .step-output-menu { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.step-output-menu button { min-height: 28px; padding: 0 10px; font-size: 12px; }
.step-output-note { flex-basis: 100%; margin: 2px 0 0; color: var(--muted); font-size: 11px; }
.step-output-error { flex-basis: 100%; margin: 0; color: var(--danger); font-size: 12px; }
@media (max-width: 540px) {
  .entry-header { gap: 2px 8px; }
  .version-actions button { min-height: 32px; }
  .diff-line { gap: 3px; padding-inline: 4px; }
}
</style>
