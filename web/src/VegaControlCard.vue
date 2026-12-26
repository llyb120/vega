<script setup vapor>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import Icon from "./Icon.vue";
import { notificationsActive, toggleBrowserNotifications } from "./notifications.js";
import { theme, setTheme } from "./theme.js";
const props = defineProps({ api: Function, employeeId: String, message: Object, readonly: Boolean });
const emit = defineEmits(["open", "changed"]);
const card = computed(() => props.message.vegaControl);
const busy = ref(false), error = ref(""), resolved = ref(""), expired = ref(false);
const created = ref(""), feedback = ref("");
const createdBot = computed(() => created.value || card.value.createdBot);
const openLabel = computed(() => {
  if (createdBot.value) return "与新热心市民对话";
  if (card.value.area === "tutorial") return "重新观看教学";
  if (card.value.area === "newBot") return "手动新建";
  return card.value.status === "open" ? "前往" + card.value.label : "打开设置";
});
async function toggleNotifications() {
  if (busy.value) return;
  busy.value = true;
  try { feedback.value = (await toggleBrowserNotifications()).message; }
  catch (e) { error.value = e.message; }
  finally { busy.value = false; }
}
const status = computed(() => resolved.value || card.value.status);
const pending = computed(() => status.value === "pending" && !expired.value);
let timer;
watch(() => card.value.expires, expires => {
  clearTimeout(timer);
  expired.value = !!expires && expires <= Date.now();
  if (expires && !expired.value) timer = setTimeout(() => { expired.value = true; }, expires - Date.now());
}, { immediate: true });
onBeforeUnmount(() => clearTimeout(timer));
async function decide(decision) {
  if (props.readonly || busy.value || !pending.value) return;
  busy.value = true;
  error.value = "";
  try {
    const result = await props.api("/employees/" + encodeURIComponent(props.employeeId) + "/vega-control", "POST", {
      seq: props.message.seq, session: card.value.session, decision,
    });
    resolved.value = result.status;
    created.value = result.createdBot || "";
    emit("changed", card.value.area);
  } catch (e) {
    error.value = e.message;
    if (e.status === 409) emit("changed", card.value.area);
  } finally { busy.value = false; }
}
</script>
<template>
  <section class="control-card" :data-message-seq="message.seq" :aria-label="card.label">
    <div class="control-head">
      <Icon name="settings" :size="17" />
      <strong>{{ card.label }}</strong>
      <span v-if="status !== 'open'" role="status" :class="{ success: status === 'applied' }">{{ status === 'applied' ? '已应用' : status === 'cancelled' ? '已取消' : expired ? '已过期' : '待确认' }}</span>
    </div>
    <p class="hint">{{ card.scope }}</p>
    <div v-if="card.diff?.length" class="control-diff">
      <div v-for="(row, i) in card.diff" :key="i" class="control-field">
        <strong>{{ row.label }}</strong>
        <div class="diff-values"><span>{{ row.before }}</span><Icon name="right" :size="14" /><b>{{ row.after }}</b></div>
      </div>
    </div>
    <p v-if="card.warning && pending" class="warning">{{ card.warning }}</p>
    <p v-if="feedback" class="hint" role="status">{{ feedback }}</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <div v-if="!readonly" class="actions">
      <template v-if="card.area === 'appearance'">
        <button type="button" :aria-pressed="theme === 'ink-light'" @click="setTheme('ink-light')">浅色</button>
        <button type="button" :aria-pressed="theme === 'ink-dark'" @click="setTheme('ink-dark')">深色</button>
      </template>
      <button v-else-if="card.area === 'notifications'" type="button" :disabled="busy" @click="toggleNotifications">{{ notificationsActive ? '关闭通知' : '开启通知' }}</button>
      <button v-else type="button" class="link sm" :disabled="busy" @click="emit('open', createdBot ? { createdBot } : card.area)">{{ openLabel }}<Icon name="right" :size="14" /></button>
      <template v-if="pending">
        <button type="button" class="ghost sm" :disabled="busy" @click="decide('cancel')">取消</button>
        <button type="button" class="primary sm" :disabled="busy" @click="decide('apply')">{{ busy ? '处理中…' : '确认应用' }}</button>
      </template>
    </div>
  </section>
</template>
<style scoped>
.control-card { margin: 8px auto; width: min(100%, 480px); box-sizing: border-box; border: 1px solid var(--border); border-radius: var(--r-lg, 14px); padding: 14px; background: var(--surface); box-shadow: var(--sh-sm); font-size: 13px; line-height: 1.55; overflow-wrap: anywhere; color: var(--text); }
.control-head, .diff-values { display: flex; align-items: center; gap: 8px; }
.control-head .icon-svg { color: var(--accent); }
.control-head span { flex: none; margin-left: auto; font-size: 12px; color: var(--muted); }
.control-head span.success { color: var(--ok); }
.control-card .hint { margin: 3px 0 0 25px; }
.control-diff { margin-top: 12px; max-height: min(42vh, 360px); overflow-y: auto; padding: 0 10px; border-radius: var(--r-md); background: var(--surface-2); }
.control-field { padding: 8px 0; }
.control-field + .control-field { border-top: 1px solid var(--border); }
.control-field strong { font-size: 12px; color: var(--text-2); }
.diff-values { align-items: flex-start; margin-top: 3px; white-space: pre-wrap; }
.diff-values .icon-svg { flex: none; margin-top: 3px; color: var(--muted); }
.diff-values span { color: var(--muted); }
.diff-values b { color: var(--accent-text); font-weight: 550; }
.actions { display: flex; flex-wrap: wrap; margin-top: 12px; align-items: center; gap: 6px; }
.actions button { min-height: 36px; }
.actions .link { margin-right: auto; padding-inline: 0; }
.actions button[aria-pressed=true] { color: var(--accent-text); border-color: var(--accent); }
.warning, .error { margin-top: 10px; color: var(--warn); font-size: 12px; }
.error { color: var(--danger); }
@media (max-width: 520px) {
  .control-card { padding: 12px; }
  .diff-values { flex-wrap: wrap; gap: 3px; }
  .diff-values span { width: 100%; }
  .diff-values b { min-width: 0; flex: 1; }
}
</style>
