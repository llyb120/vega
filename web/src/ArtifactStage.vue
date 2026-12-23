<script setup vapor>
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { taskLabel } from "./task-status";
import { filesArchiveBase } from "./markdown.js";
import { taskExportMarkdown } from "./task-result-format.js";
import MessageText from "./MessageText.vue";
import FileCard from "./FileCard.vue";
import DeliveryVersions from "./DeliveryVersions.vue";
import PreviewCard from "./PreviewCard.vue";

const props = defineProps({ stage: Object, current: Boolean, api: Function, employeeId: String });
defineEmits(["source"]);
const archive = computed(() => filesArchiveBase(props.employeeId, props.stage.id));
const detail = shallowRef(null), busy = ref(false), error = ref("");
let request;
function reset() {
  request?.abort();
  busy.value = false;
  detail.value = null;
  error.value = "";
}
onBeforeUnmount(reset);
watch(() => props.stage, () => {
  const opened = busy.value || detail.value;
  reset();
  if (opened) void read();
});
// Download the full report and step markdown once, only when expanded.
// Use the originating task for both the request and relative markdown links.
async function read() {
  if (detail.value || busy.value) return;
  const control = request = new AbortController();
  const id = props.stage.id;
  busy.value = true;
  error.value = "";
  try {
    const path = `/employees/${encodeURIComponent(props.employeeId)}/tasks/${encodeURIComponent(id)}`;
    const task = await props.api(path, "GET", undefined, { signal: control.signal });
    if (control.signal.aborted) return;
    if (task?.id !== id || task.status !== props.stage.status) throw Error("阶段已更新，请刷新产物目录");
    detail.value = task;
  } catch (e) {
    if (!control.signal.aborted) error.value = e.message || "读取失败，请重试";
  } finally {
    if (!control.signal.aborted) busy.value = false;
  }
}
const report = computed(() => detail.value && (taskExportMarkdown(detail.value) || detail.value.summary));
function stepText(step) {
  const source = detail.value?.stepOutputs?.[step.index];
  return source && source.step === step.step && source.label === step.label ? source.text : "";
}
</script>

<template>
  <article class="artifact-stage" :class="{ current }">
    <header>
      <span class="stage-number">{{ stage.number ? '阶段 ' + stage.number : '阶段' }}</span>
      <span v-if="current">当前</span>
      <span :class="{ partial: stage.partial }">{{ stage.partial ? '部分交付' : taskLabel(stage.status) }}</span>
      <button type="button" class="link" @click="$emit('source')">查看原任务</button>
    </header>
    <strong class="stage-title">{{ stage.title }}</strong>
    <DeliveryVersions v-if="stage.deliveryVersions?.length" :versions="stage.deliveryVersions"
      :task-id="stage.id" :title="stage.title" :employee-id="employeeId" :api="api" />
    <div v-if="stage.report || stage.preview || stage.files.length" class="publication">
      <span class="kind">阶段交付</span>
      <details v-if="stage.report" @toggle="$event.target.open && read()">
        <summary>结论报告</summary>
        <MessageText v-if="report" :text="report" report :archive-base="archive" />
        <p v-else-if="detail">报告内容已更新，请查看原任务。</p>
      </details>
      <PreviewCard v-if="stage.preview" :preview="stage.preview" />
      <FileCard v-for="file in stage.files" :key="file.blobId || file.url" :file="file" />
    </div>
    <div v-for="step in stage.steps" :key="step.index" class="publication">
      <span class="kind">{{ step.step ? '第 ' + step.step + ' 步' : '步骤产物' }}</span>
      <strong v-if="step.label">{{ step.label }}</strong>
      <details v-if="step.body" @toggle="$event.target.open && read()">
        <summary>查看步骤正文</summary>
        <MessageText v-if="stepText(step)" :text="stepText(step)" report :archive-base="archive" />
        <p v-else-if="detail">步骤内容已更新，请查看原任务。</p>
      </details>
      <PreviewCard v-if="step.preview" :preview="step.preview" />
      <FileCard v-for="file in step.files" :key="file.blobId || file.url" :file="file" />
    </div>
    <p v-if="!stage.report && !stage.preview && !stage.files.length && !stage.steps.length && !stage.deliveryVersions?.length">此阶段暂无产物</p>
    <p v-if="busy" role="status">正在加载正文…</p>
    <p v-if="error" role="alert">{{ error }} <button class="link" type="button" @click="read">重试</button></p>
  </article>
</template>

<style scoped>
.artifact-stage { min-width: 0; overflow-wrap: anywhere; border: 1px solid var(--border); border-radius: var(--r-lg); padding: 12px; font-size: 13px; line-height: 1.6; }
.artifact-stage.current { border-color: var(--accent); }
header { display: flex; flex-wrap: wrap; gap: 4px 9px; align-items: center; color: var(--muted); font-size: 12px; }
header .link { margin-left: auto; }
.stage-number { color: var(--accent-text); font-weight: 650; }
.stage-title { display: block; margin-top: 5px; font-size: 14px; }
.partial { color: var(--warning, #a05a0e); }
.publication { margin-top: 10px; padding-top: 9px; border-top: 1px solid var(--border); }
.kind { font-size: 12px; color: var(--text-2); margin-right: 8px; }
summary { cursor: pointer; color: var(--accent-text); margin-top: 4px; }
p { color: var(--text-2); margin: 6px 0 0; }
</style>
