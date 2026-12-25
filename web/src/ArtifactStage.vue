<script setup vapor>
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { shortTime, taskLabel } from "./task-status";
import { formatBeijing } from "../../shared/time";
import { filesArchiveBase } from "./markdown.js";
import { taskExportMarkdown } from "./task-result-format.js";
import MessageText from "./MessageText.vue";
import { fileVerificationAssets, verificationAnchored } from "./verification-media.js";
import FileCard from "./FileCard.vue";
import DeliveryVersions from "./DeliveryVersions.vue";
import PreviewCard from "./PreviewCard.vue";
import ArtifactRevisionTag from "./ArtifactRevisionTag.vue";
import RevisionAssets from "./RevisionAssets.vue";
import StepRevisionDiff from "./StepRevisionDiff.vue";
import {stepOutputTimeline} from "../../shared/step-output.js";

const props = defineProps({ stage: Object, current: Boolean, api: Function, employeeId: String });
defineEmits(["source"]);
const archive = computed(() => filesArchiveBase(props.employeeId, props.stage.id));
const detail = shallowRef(null), busy = ref(false), error = ref(""), diffIndex=ref(-1);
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
  diffIndex.value=-1;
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
const orderedSteps = computed(() => stepOutputTimeline(props.stage.steps || [],props.stage.id));
const historical = row=>row.revision>0&&row.revision<row.latestRevision;
function canDiff(row){return row.output.body&&row.previous?.output?.body;}
async function toggleDiff(row){
  diffIndex.value=diffIndex.value===row.output.index?-1:row.output.index;
  if(diffIndex.value!==-1)await read();
}
function prior(row){const step=row.previous.output;return {number:step.index+1,output:{text:stepText(step)}};}
function stepSource(step) {
  const source = detail.value?.stepOutputs?.[step.index];
  return source && source.step === step.step && source.label === step.label && (!step.at || source.at===step.at) && (!step.revisionFamily||source.revisionFamily===step.revisionFamily) ? source : undefined;
}
const stepText=step=>stepSource(step)?.text||"";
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
        <MessageText v-if="report" :text="report" report :archive-base="archive" :verification-media="fileVerificationAssets(detail.deliverableFiles,archive)" />
        <p v-else-if="detail">报告内容已更新，请查看原任务。</p>
      </details>
      <PreviewCard v-if="stage.preview" :preview="stage.preview" />
      <FileCard v-for="file in stage.files" :key="file.blobId || file.url" :file="file" :download-only="verificationAnchored(file,report)" />
    </div>
    <div v-if="orderedSteps.length" class="publication stage-steps">
      <div class="stage-steps-head">
        <span class="kind">步骤产物</span>
        <span class="stage-steps-count">共 {{ orderedSteps.length }} 项</span>
      </div>
      <ol class="version-list">
        <li v-for="row in orderedSteps" :key="row.key" class="version-entry" :class="{historical:historical(row),current:!historical(row)}">
          <div class="step-row-head">
            <span class="step-number">产物 {{ (row.output.index ?? 0) + 1 }}</span>
            <ArtifactRevisionTag :revision="row.revision" :latest-revision="row.latestRevision" />
            <span v-if="row.output.step" class="kind">第 {{ row.output.step }} 步</span>
            <strong v-if="row.output.title || row.output.label">{{ row.output.title || row.output.label }}</strong>
            <time v-if="row.output.at" class="step-time" :title="formatBeijing(row.output.at)">{{ shortTime(row.output.at) }}</time>
            <small v-if="Number.isSafeInteger(row.output.bodyChars)" class="step-chars">正文 {{ row.output.bodyChars.toLocaleString() }} 字符</small>
          </div>
          <details v-if="row.output.body" @toggle="$event.target.open && read()">
            <summary>查看步骤正文</summary>
            <MessageText v-if="stepText(row.output)" :text="stepText(row.output)" report :archive-base="archive" :verification-media="fileVerificationAssets(stepSource(row.output)?.files,archive)" />
            <p v-else-if="detail">步骤内容已更新，请查看原任务。</p>
          </details>
          <button v-if="canDiff(row)" type="button" class="sm ghost" :aria-expanded="diffIndex===row.output.index" @click="toggleDiff(row)">{{diffIndex===row.output.index?'收起对比':'与上一版对比'}}</button>
          <StepRevisionDiff v-if="diffIndex===row.output.index && detail && stepText(row.output)&&prior(row).output.text" :previous="prior(row)" :number="row.output.index+1" :text="stepText(row.output)" />
          <p v-else-if="diffIndex===row.output.index&&detail">对应版本已更新，请查看原任务。</p>
          <RevisionAssets :files="row.output.files" :body="stepText(row.output)" :preview="row.output.preview" :historical="historical(row)" />
        </li>
      </ol>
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
.stage-steps-head, .step-row-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.stage-steps-head { margin-bottom: 8px; }
.stage-steps-head .kind, .step-row-head .kind { margin-right: 0; }
.stage-steps-count, .step-time { margin-left: auto; font-size: 11px; color: var(--text-2); font-variant-numeric: tabular-nums; }
.version-list { margin: 0; padding: 0; list-style: none; }
.version-entry { position: relative; margin-left: 4px; padding: 0 0 11px 14px; border-left: 1px solid var(--border-strong); min-width: 0; }
.version-entry:last-child { border-left-color: transparent; padding-bottom: 0; }
.version-entry::before { content: ""; position: absolute; top: 7px; left: -4px; width: 7px; height: 7px; border: 1px solid var(--border-strong); border-radius: 50%; background: var(--surface); }
.version-entry.current::before { border-color: var(--accent); background: var(--accent); }
.version-entry.historical { padding-bottom:8px; }
.version-entry.historical .step-row-head :is(.step-number,strong){color:var(--text-2);font-weight:500;}
.step-chars { font-size:11px;color:var(--text-2); }
.step-number { color: var(--accent-text); font: 600 12px var(--mono); }
summary { cursor: pointer; color: var(--accent-text); margin-top: 4px; }
p { color: var(--text-2); margin: 6px 0 0; }
</style>
