<script setup vapor>
import Icon from "./Icon.vue";
import { ref, watch, onMounted, onBeforeUnmount } from "vue";
const props = defineProps({ api: Function, config: Object, active: { type: Boolean, default: true } });
const emit = defineEmits(["saved", "error", "notice"]);
const busy = ref(false);
const globalSlots = ref(3);
const perEmployeeSlots = ref(3);
watch(
  () => props.config,
  () => {
    globalSlots.value = props.config?.scheduler?.globalSlots ?? 3;
    perEmployeeSlots.value = props.config?.scheduler?.perEmployeeSlots ?? 3;
  },
  { immediate: true },
);
async function save() {
  busy.value = true;
  try {
    const next = JSON.parse(JSON.stringify(props.config || {}));
    delete next.model;
    next.scheduler = {
      globalSlots: Number(globalSlots.value),
      perEmployeeSlots: Number(perEmployeeSlots.value),
    };
    emit("saved", await props.api("/config", "POST", next));
    emit("notice", "调度并发已保存");
  } catch (e) {
    emit("error", e.message);
  } finally {
    busy.value = false;
  }
}
const capacity = ref(null);
const capacityDraft = ref("");
const capacityBusy = ref(false);
let disposed = false;
let refreshWanted = false;
function capacityText(status) {
  return status?.configuredLimit == null ? "" : String(status.configuredLimit);
}
function applyCapacity(status, keepDraft = false) {
  const dirty = capacity.value && String(capacityDraft.value ?? "") !== capacityText(capacity.value);
  capacity.value = status;
  if (!keepDraft || !dirty) capacityDraft.value = capacityText(status);
}
function finishCapacityRequest() {
  if (disposed) return;
  capacityBusy.value = false;
  if (refreshWanted) {
    refreshWanted = false;
    if (props.active) void loadCapacity();
  }
}
async function loadCapacity() {
  // Returning to a visited settings section is a new request for live
  // status, even if an earlier read/write has not returned yet. Coalesce
  // multiple such visits into one follow-up; no polling or draft reset.
  if (capacityBusy.value) { refreshWanted = true; return; }
  capacityBusy.value = true;
  try {
    const status = await props.api("/admin/server-tab-capacity");
    if (!disposed && !refreshWanted) applyCapacity(status, true);
  } catch (e) {
    if (!disposed && !refreshWanted) emit("error", e.message);
  } finally {
    finishCapacityRequest();
  }
}
async function saveCapacity() {
  if (capacityBusy.value || !capacity.value) return;
  const raw = String(capacityDraft.value ?? "").trim();
  const limit = raw === "" ? null : Number(raw);
  if (limit !== null && (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(limit) || limit < 1 || limit > 10000)) {
    emit("error", "请输入 1–10000 的整数，留空则沿用部署默认");
    return;
  }
  capacityBusy.value = true;
  try {
    const status = await props.api("/admin/server-tab-capacity", "POST", { limit });
    if (disposed) return;
    applyCapacity(status);
    emit("notice", status.pendingRestart ? "容量配置已保存，下次服务器重启生效" : "容量配置已保存");
  } catch (e) {
    if (!disposed) emit("error", e.message);
  } finally {
    finishCapacityRequest();
  }
}
onMounted(() => { if (props.active) void loadCapacity(); });
watch(() => props.active, active => { if (active) void loadCapacity(); });
onBeforeUnmount(() => { disposed = true; });
</script>
<template>
  <section class="card">
    <div class="card-head row">
      <div>
        <h3>任务调度并发</h3>
        <p class="hint">限制同时执行的任务数。全站上限和每位热心市民的上限同时生效，默认均为 3。</p>
      </div>
      <button class="primary sm" :disabled="busy" @click="save">保存</button>
    </div>
    <div class="slot-grid">
      <label class="slot-field">
        <span>全站同时执行上限</span>
        <input type="number" min="1" max="64" step="1" v-model.number="globalSlots" />
        <span class="hint">任意时刻全站最多这么多任务在跑</span>
      </label>
      <label class="slot-field">
        <span>每位热心市民的并发任务上限</span>
        <input type="number" min="1" max="64" step="1" v-model.number="perEmployeeSlots" />
        <span class="hint">每位热心市民可同时执行的任务数，电脑任务仍限 1 个。</span>
      </label>
    </div>
    <p class="callout info"><Icon name="alert" :size="14" /><span>改大可减少「排队像调度慢」；过大可能把模型和浏览器打满。电脑任务仍受桌面空闲/接管规则约束。</span></p>
  </section>
  <section class="card server-tab-capacity">
    <div class="card-head row">
      <div>
        <h3>服务器标签资源池</h3>
        <p class="hint">多个账号与会话共享容量，浏览器数据仍相互隔离。资源满时等待，不自动关闭已有标签。</p>
      </div>
      <div class="capacity-actions">
        <button class="sm" :disabled="capacityBusy" @click="loadCapacity">{{ capacityBusy ? "读取中…" : "刷新状态" }}</button>
        <button v-if="capacity" class="primary sm" :disabled="capacityBusy" @click="saveCapacity">保存容量</button>
      </div>
    </div>
    <div v-if="capacity" class="capacity-status" role="status">
      <div><span>当前生效</span><strong>{{ capacity.runningLimit == null ? "未启用" : capacity.runningLimit + " 个标签" }}</strong></div>
      <div><span>部署默认</span><strong>{{ capacity.deploymentLimit == null ? "未启用" : capacity.deploymentLimit + " 个标签" }}</strong></div>
      <div><span>已保存容量</span><strong>{{ capacity.configuredLimit == null ? "沿用部署默认" : capacity.configuredLimit + " 个标签" }}</strong></div>
      <div><span>任务工具统一调度</span><strong>{{ capacity.runtimeAdmissionActive ? "已启用" : "未启用" }}</strong></div>
    </div>
    <label v-if="capacity" class="slot-field capacity-input">
      <span>服务器标签容量上限</span>
      <input type="number" min="1" max="10000" step="1" v-model="capacityDraft" :disabled="capacityBusy" aria-label="服务器标签容量上限" placeholder="留空＝沿用部署默认" />
      <span class="hint">留空使用部署默认值。此设置不会自行开启服务器资源池。</span>
    </label>
    <p v-if="capacity?.pendingRestart" class="callout info"><Icon name="alert" :size="14" /><span>服务器下次重启后将采用 {{ capacity.nextRestartLimit }} 个标签。已有标签及未确认占用仍计入容量。</span></p>
    <p v-if="capacity && !capacity.deploymentOptIn" class="callout info"><Icon name="alert" :size="14" /><span>资源池由部署开关启用；可先保存容量，当前不会生效。</span></p>
    <p v-else-if="capacity && !capacity.runtimeAdmissionGate" class="callout info"><Icon name="alert" :size="14" /><span>当前仅限制已受管的服务器预览标签；任务工具统一调度未开启。</span></p>
    <p v-else-if="capacity" class="callout info"><Icon name="alert" :size="14" /><span>当前适用于已接入调度的服务器私有浏览器。旧版全局浏览器、本地浏览器不受此设置限制，弹窗等非受管网页行为也不属于硬上限。</span></p>
  </section>
</template>
<style scoped>
.slot-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; margin-bottom: 14px; }
.slot-field { display: grid; gap: 6px; font-size: 13px; font-weight: 500; }
.slot-field input { width: 100%; min-height: 36px; padding: 0 10px; border: 1px solid var(--input-border, var(--border)); border-radius: 8px; background-color: var(--input-bg, var(--surface)); color: var(--text); font: inherit; }
.capacity-actions { display: flex; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
.capacity-actions button { white-space: nowrap; }
.capacity-status { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 8px 12px; margin-bottom: 14px; }
.capacity-status > div { display: grid; gap: 3px; min-width: 0; font-size: 13px; }
.capacity-status span { color: var(--muted, #6b7280); }
.capacity-status strong { overflow-wrap: anywhere; font-size: 14px; }
.capacity-input { max-width: 440px; margin-bottom: 12px; }
@media (max-width: 699px) { .slot-grid { grid-template-columns: minmax(0, 1fr); } .server-tab-capacity .card-head { align-items: flex-start; flex-wrap: wrap; } .capacity-actions { justify-content: flex-start; } }
</style>
