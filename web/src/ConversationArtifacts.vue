<script setup vapor>
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import ArtifactStage from "./ArtifactStage.vue";

const props = defineProps({ task: Object, chainTasks: Array, employeeId: String, api: Function });
const emit = defineEmits(["source"]);
const index = shallowRef(null), error = ref(""), loading = ref(false);
const base = computed(() => "/employees/" + encodeURIComponent(props.employeeId) + "/tasks/");
const direction = ref("");
function choose(id) {
  direction.value = id;
  void refresh();
}
let request;
async function refresh() {
  request?.abort();
  const control = request = new AbortController();
  error.value = "";
  loading.value = true;
  try {
    const path = base.value + encodeURIComponent(direction.value || props.task.id) + "/artifacts";
    const response = await props.api(path, "GET", undefined, { signal: control.signal });
    if (!control.signal.aborted) index.value = response;
  } catch (e) {
    if (!control.signal.aborted) {
      index.value = null;
      error.value = e.message || "无法读取阶段产物";
    }
  } finally {
    if (!control.signal.aborted) loading.value = false;
  }
}
watch(() => JSON.stringify([props.employeeId, props.task.id,
  [...props.chainTasks, props.task].map(t => [t.id, t.status, t.stepOutputs?.length, t.finishedAt, t.deliveryVersions?.at(-1)])]), refresh, { immediate: true });
onBeforeUnmount(() => request?.abort());
const total = computed(() => index.value?.stages.reduce((sum, s) =>
  sum + Number(s.report) + s.files.length + Number(!!s.preview) + s.steps.length + (s.deliveryVersions?.length || 0), 0));
</script>

<template>
  <div class="stage-history">
    <div class="stage-bar">
      <span v-if="index">{{ index.stages.length }} 个阶段 · {{ total }} 项产物</span>
      <span v-else-if="loading" role="status">正在读取阶段产物…</span>
      <span v-else role="alert">{{ error }}</span>
      <button v-if="direction" type="button" class="link" @click="choose('')">返回分叉处</button>
      <button type="button" class="link" :disabled="loading" @click="refresh">{{ error ? '重试' : '刷新' }}</button>
    </div>
    <template v-if="index">
      <p v-if="index.incomplete" class="detail-note">仅汇总可追溯的新版阶段，早期交付请在原任务中查看。</p>
      <ArtifactStage v-for="stage in index.stages" :key="stage.id" :stage="stage" :current="stage.id === task.id"
        :employee-id="employeeId" :api="api" @source="emit('source', stage.id)" />
      <nav v-if="index.choices.length" aria-label="后续方向">
        <strong>选择后续方向查看对应产物</strong>
        <button v-for="choice in index.choices" :key="choice.id" type="button" class="link" @click="choose(choice.id)">
          {{ choice.number ? '阶段 ' + choice.number + ' · ' : '' }}{{ choice.title }}
        </button>
      </nav>
    </template>
  </div>
</template>

<style scoped>
.stage-history, nav { display: grid; gap: 12px; min-width: 0; grid-template-columns: minmax(0, 1fr); }
.stage-bar { display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between; gap: 6px; color: var(--text-2); font-size: 12px; }
nav button { text-align: left; white-space: normal; overflow-wrap: anywhere; }
</style>
