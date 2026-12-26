<script setup vapor>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import Icon from "./Icon.vue";
import { notificationsActive, notificationPermission, syncNotificationState, toggleBrowserNotifications } from "./notifications.js";
import { theme, setTheme } from "./theme.js";
const props = defineProps({ api: Function, employeeId: String, message: Object, readonly: Boolean });
const emit = defineEmits(["open", "changed"]);
const card = computed(() => props.message.vegaControl);
const busy = ref(false), error = ref(""), resolved = ref(""), expired = ref(false);
const feedback = ref("");
const openLabel = computed(() => card.value.area === "tutorial" ? "前往设置页顶部的教学入口" :
  card.value.status === "open" ? "前往" + card.value.label : "打开设置");
const status = computed(() => resolved.value || card.value.status);
watch(() => card.value.status, () => { resolved.value = ""; error.value = ""; });
const pending = computed(() => status.value === "pending" && !expired.value);
const statusLabel = computed(() => ({ applied: "已应用", cancelled: "已取消", undone: "已撤回" })[status.value] ||
  (expired.value ? "已过期" : "待确认"));

// These two controls are operated by the user on this device. No device state goes to the model.
const localKey = "vega:control:" + card.value.actor + ":" + card.value.session + ":" + props.message.seq + ":" + card.value.area;
const device = ref(null);
if (["appearance", "notifications"].includes(card.value.area)) {
  try { device.value = JSON.parse(sessionStorage.getItem(localKey) || "null"); } catch {}
}
function rememberDevice(change) {
  device.value = change;
  try {
    if (change) sessionStorage.setItem(localKey, JSON.stringify(change));
    else sessionStorage.removeItem(localKey);
  } catch {}
}
async function changeDevice(next, undo = false) {
  if (props.readonly || busy.value) return;
  error.value = feedback.value = "";
  const appearance = card.value.area === "appearance";
  if (!appearance) syncNotificationState();
  const current = appearance ? theme.value : notificationsActive.value;
  if (undo && device.value?.after !== current) {
    error.value = "设备设置已变化，未覆盖新内容。";
    rememberDevice(null);
    return;
  }
  if (next === current) return;
  busy.value = true;
  try {
    if (appearance) {
      if (!["ink-light", "ink-dark"].includes(next)) return;
      setTheme(next);
      feedback.value = next === "ink-light" ? "已切换到浅色" : "已切换到深色";
    } else {
      if (notificationPermission.value !== "granted") {
        error.value = "请先在侧栏的通知按钮中手动授权。";
        return;
      }
      const result = await toggleBrowserNotifications();
      feedback.value = result.message;
      if (result.active !== next) return;
    }
    rememberDevice(undo ? null : { before: current, after: next });
    if (undo) feedback.value = "已撤回";
  } catch (e) { error.value = e.message; }
  finally { busy.value = false; }
}
let timer;
watch(() => card.value.expires, expires => {
  clearTimeout(timer);
  expired.value = !!expires && expires <= Date.now();
  if (expires && !expired.value) timer = setTimeout(() => { expired.value = true; }, expires - Date.now());
}, { immediate: true });
onBeforeUnmount(() => clearTimeout(timer));
async function decide(decision) {
  if (props.readonly || busy.value || (decision === "undo" ? status.value !== "applied" : !pending.value)) return;
  busy.value = true;
  error.value = "";
  try {
    const result = await props.api("/employees/" + encodeURIComponent(props.employeeId) + "/vega-control", "POST", {
      seq: props.message.seq, session: card.value.session, receipt: card.value.receipt, decision,
    });
    resolved.value = result.status;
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
      <span v-if="status !== 'open'" role="status" :class="{ success: status === 'applied' }">{{ statusLabel }}</span>
    </div>
    <p class="hint">{{ card.scope }}</p>
    <div v-if="card.diff?.length" class="control-diff">
      <div v-for="(row, i) in card.diff" :key="i" class="control-field">
        <strong>{{ row.label }}</strong>
        <div class="diff-values"><span>{{ row.before }}</span><Icon name="right" :size="14" /><b>{{ row.after }}</b></div>
      </div>
    </div>
    <p v-if="feedback" class="hint" role="status">{{ feedback }}</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <div v-if="!readonly" class="actions">
      <template v-if="card.area === 'appearance'">
        <button type="button" :aria-pressed="theme === 'ink-light'" @click="changeDevice('ink-light')">浅色</button>
        <button type="button" :aria-pressed="theme === 'ink-dark'" @click="changeDevice('ink-dark')">深色</button>
      </template>
      <button v-else-if="card.area === 'notifications'" type="button" :disabled="busy" @click="changeDevice(!notificationsActive)">{{ notificationsActive ? '关闭通知' : '开启通知' }}</button>
      <button v-else type="button" class="link sm" :disabled="busy" @click="emit('open', card.area)">{{ openLabel }}<Icon name="right" :size="14" /></button>
      <button v-if="device" type="button" class="sm" :disabled="busy" @click="changeDevice(device.before, true)">撤回变动</button>
      <button v-if="status === 'applied' && card.receipt" type="button" class="sm" :disabled="busy" @click="decide('undo')">{{ busy ? '撤回中…' : '撤回变动' }}</button>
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
.error { margin-top: 10px; font-size: 12px; color: var(--danger); }
@media (max-width: 520px) {
  .control-card { padding: 12px; }
  .diff-values { flex-wrap: wrap; gap: 3px; }
  .diff-values span { width: 100%; }
  .diff-values b { min-width: 0; flex: 1; }
}
</style>
