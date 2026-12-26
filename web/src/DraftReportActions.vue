<script setup vapor>
import {reportReadingModel,staticReading} from "./report-reading.js";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { deliveryVersionKindLabel, deliveryVersionStatusLabel, displayDeliveryVersionStatusLabel, isFinalDeliveryVersionStatus } from "../../shared/delivery-version-history";
import { canPreviewHtml, deliveryVersionPath, exportTitleOf } from "./export-meta.js";
import { filesArchiveBase } from "./markdown.js";
import { previewHtml } from "./html-preview.js";
import { exportResult } from "./export-result.js";
import { formatChunkLoadError } from "./chunk-recovery.js";
import Icon from "./Icon.vue";

const props = defineProps({
  employeeId: String, taskId: String, groupId: String, csrf: String, title: String,
  api: Function, version: Object, draft: Object, draftId: String,
});
const formats = ["html", "pdf", "docx", "xlsx"];
const expanded = ref(false), busy = ref(false), error = ref("");
const label = computed(() => {
  const v = props.version;
  if (!v) return props.draft?.version ? "阶段稿 · 待确认" : "草稿 · 未验收";
  const name = "V" + v.number + " " + deliveryVersionKindLabel(v.number, v.status);
  const state = v.hostAcceptance || v.status === "reviewing"
    ? displayDeliveryVersionStatusLabel(v) : deliveryVersionStatusLabel(v.status);
  const semantic = v.hostAcceptance?.semantic === "not_performed" && !state.includes("未进行语义复核") ? " · 未进行语义复核" : "";
  return name + " · " + state + semantic +
    (isFinalDeliveryVersionStatus(v.status) || state.includes("未验收") ? "" : " · 未验收");
});
let pending;
function reset() {
  pending?.abort();
  pending = undefined;
  expanded.value = busy.value = false;
  error.value = "";
}
watch([() => props.taskId, () => props.employeeId, () => props.groupId, () => props.version?.id,
  () => props.version?.status, () => props.draftId, () => props.draft?.text], reset, { flush:"sync" });
onBeforeUnmount(reset);

// History cards never substitute the latest result or the chat summary.
async function readDraft(signal) {
  const version = props.version?.id;
  if (version) {
    const row = await props.api(deliveryVersionPath(props, version), "GET", undefined, { signal });
    if (row?.id === version) return row;
  } else if (props.draftId) {
    const employee = encodeURIComponent(props.employeeId), id = encodeURIComponent(props.taskId);
    const path = props.groupId ? "/groups/" + encodeURIComponent(props.groupId) + "/tasks/" + employee + "/" + id
      : "/employees/" + employee + "/tasks/" + id + "?stepSummaries=1";
    const task = await props.api(path, "GET", undefined, { signal });
    if (task?.id === props.taskId && task.partialReport?.unverifiedVersion === props.draftId) return task.partialReport;
  }
  throw Error("草稿已变化，请重新打开对应版本。");
}

async function run(format) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  expanded.value = false;
  const controller = pending = new AbortController();
  const { signal } = controller;
  let tab;
  try {
    // Reserve a tab in the original gesture when the body still needs fetching.
    if (format === "preview" && !props.draft) {
      tab = window.open("", "_blank");
      if (!tab) throw Error("请允许弹出窗口后重试");
      tab.opener = null;
      tab.document.title = "正在加载草稿…";
      signal.addEventListener("abort", () => tab.close(), { once:true });
    }
    const draft = props.draft || await readDraft(signal);
    if (signal.aborted) return;
    if (!canPreviewHtml(draft?.text) || (props.version && draft.id !== props.version.id))
      throw Error("当前版本没有可用的报告正文。");
    const text = draft.text.trim(), lead = draft.summary?.trim();
    const limits = draft.caveats?.filter(line => !text.includes(line)) || [];
    const markdown = ["> **" + label.value + "**", lead && !text.startsWith(lead) ? lead : "", text,
      limits.length ? "### 注意事项与未验证项\n\n" + limits.map(line => "- " + line).join("\n") : ""].filter(Boolean).join("\n\n");
    const reading=props.version && staticReading(reportReadingModel(draft,props.version.id),markdown);
    const params = { reading, title: label.value + " · " + exportTitleOf(props.title, "任务报告"), markdown,
      notice: [label.value, ...limits].join("\n"), archiveBase: filesArchiveBase(props.employeeId, props.taskId) };
    if (format === "preview") {
      await previewHtml({ ...params, employeeId:props.employeeId, taskId:props.taskId,
        groupId:props.groupId, csrf:props.csrf || undefined }, tab ? { open: () => tab } : undefined);
    } else await exportResult(format, params);
  } catch (e) {
    tab?.close();
    if (!signal.aborted) error.value = formatChunkLoadError(e);
  } finally {
    if (pending === controller) { pending = undefined; busy.value = false; }
  }
}
</script>

<template>
  <div class="draft-actions" role="group" :aria-label="label" @keydown.esc="expanded = false">
    <button type="button" class="ghost sm" :disabled="busy" title="在新窗口打开 HTML 预览" @click="run('preview')"><Icon name="external" :size="14" />HTML 预览</button>
    <button type="button" class="ghost sm" :disabled="busy" :aria-expanded="expanded" @click="expanded = !expanded"><Icon name="download" :size="14" />导出</button>
    <span v-if="busy" role="status">正在准备…</span>
    <div v-if="expanded" class="draft-formats" role="group" aria-label="导出格式">
      <button v-for="f in formats" :key="f" type="button" class="sm ghost" @click="run(f)">{{ f.toUpperCase() }}</button>
    </div>
    <span v-if="error" class="draft-error" role="alert">{{ error }}</span>
  </div>
</template>

<style scoped>
.draft-actions, .draft-formats { display:flex; flex-wrap:wrap; align-items:center; gap:4px; min-width:0; max-width:100%; }
.draft-actions { color:var(--muted); font-size:12px; margin-block:4px; }
.draft-actions button { display:inline-flex; gap:5px; align-items:center; min-height:32px; }
.draft-formats { padding:3px; background:var(--accent-softer); border-radius:var(--r-md); }
.draft-error { flex-basis:100%; color:var(--danger); overflow-wrap:anywhere; }
</style>
