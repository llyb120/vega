<script setup vapor>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import Icon from "./Icon.vue";
import FileCard from "./FileCard.vue";
import PreviewCard from "./PreviewCard.vue";
import MessageText from "./MessageText.vue";
import { canPreviewHtml, exportTitleOf } from "./export-meta.js";
import { previewHtml } from "./html-preview.js";
import { exportResult } from "./export-result.js";
import { formatChunkLoadError } from "./chunk-recovery.js";

const props = defineProps({ output: Object, archiveBase: String, employeeId: String, taskId: String, groupId: String, initiallyOpen: Boolean, readonly: Boolean, canAnnotate: Boolean, noteCount: Number });
const emit = defineEmits(["annotate"]);
const annotateImage = computed(() => !props.readonly && props.canAnnotate ? image => emit("annotate", image) : undefined);
const exportOpen = ref(false), exporting = ref(false), contentOpen = ref(props.initiallyOpen), error = ref(""), exportWrap = ref(null);
const canPreview = computed(() => canPreviewHtml(props.output?.text));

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
    await exportResult(format, { title: exportTitleOf(props.output.label, "步骤产物"), markdown: props.output.text, archiveBase: props.archiveBase });
    exportOpen.value = false;
  } catch (e) { error.value = formatChunkLoadError(e); }
  finally { exporting.value = false; }
}
async function runPreview() {
  if (exporting.value || !canPreview.value) return;
  exporting.value = true;
  error.value = "";
  try {
    await previewHtml({
      title: exportTitleOf(props.output.label, "步骤产物"),
      markdown: props.output.text,
      archiveBase: props.archiveBase,
      employeeId: props.employeeId,
      taskId: props.taskId,
      groupId: props.groupId,
    });
    exportOpen.value = false;
  } catch (e) { error.value = e.message || String(e); }
  finally { exporting.value = false; }
}
</script>
<template>
  <article class="step-output" :aria-label="output.step ? `第 ${output.step} 步产物` : '步骤产物'">
    <div class="step-output-head"><Icon name="file" :size="16" /><span>步骤产物<template v-if="output.step"> · 第 {{ output.step }} 步</template></span></div>
    <strong class="step-output-title">{{ output.label }}</strong>
    <details v-if="output.text" class="step-output-content" :open="initiallyOpen" @toggle="contentOpen = $event.target.open">
      <summary>查看内容</summary>
      <MessageText v-if="contentOpen" :annotate-image="annotateImage" :text="output.text" report :archive-base="archiveBase" />
    </details>
    <PreviewCard v-if="output.preview" :preview="output.preview" />
    <div v-if="output.files?.length" class="step-output-files"><FileCard v-for="(file, index) in output.files" :key="file.url || file.blobId || index" :file="file" :annotate-image="annotateImage" /></div>
    <div v-if="!readonly && (output.text || canAnnotate || noteCount)" ref="exportWrap" class="step-output-export">
      <button v-if="canAnnotate || noteCount" type="button" class="ghost sm annotate" @click="emit('annotate')"><Icon name="edit" :size="14" />批注{{ noteCount ? ' · ' + noteCount : '' }}</button>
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
.step-output-head { display: flex; align-items: center; gap: 6px; color: var(--accent-text); font-size: 12px; font-weight: 600; }
.step-output-title { font-size: 13px; font-weight: 600; }
.step-output-content { min-width: 0; }
.step-output-content summary { color: var(--muted); font-size: 12px; cursor: pointer; }
.step-output-content .markdown { margin-top: 8px; overflow-x: auto; }
.step-output-content :deep(.markdown-table) { max-width: 100%; }
.step-output-files { min-width: 0; }
.step-output-export, .step-output-menu { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.step-output-menu button { min-height: 28px; padding: 0 10px; font-size: 12px; }
.step-output-note { flex-basis: 100%; margin: 2px 0 0; color: var(--muted); font-size: 11px; }
.step-output-error { flex-basis: 100%; margin: 0; color: var(--danger); font-size: 12px; }
</style>
