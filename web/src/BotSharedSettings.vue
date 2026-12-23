<script setup vapor>
import { computed, reactive, ref, watch } from "vue";
import Icon from "./Icon.vue";

const props = defineProps({ employee: Object, api: Function });
const emit = defineEmits(["changed"]);
const allowBasic = computed(() => props.employee?.canEditSettings !== false);
const allowPrinciples = computed(() => props.employee?.canEditPrinciples !== false);
const fields = () => ({
  name: props.employee.name || "",
  instruction: props.employee.instruction || "",
  sleeping: !!props.employee.sleeping,
});
const draft = reactive(fields());
const busy = ref(false), saved = ref(false), error = ref("");
// Keep unsaved edits when a background update arrives. Only send changed fields
// so a name change won't undo someone else's updated instructions or sleep mode.
watch(fields, (next, previous) => {
  for (const key of Object.keys(next)) {
    if (draft[key] === previous[key]) draft[key] = next[key];
  }
});
watch(draft, () => { saved.value = false; error.value = ""; }, { flush: "sync" });
const changes = computed(() => {
  const current = fields();
  const next = {};
  if (allowBasic.value) {
    next.name = draft.name.trim();
    next.sleeping = draft.sleeping;
  }
  if (allowPrinciples.value) {
    next.instruction = draft.instruction.trim();
  }
  return Object.fromEntries(Object.entries(next).filter(([key, value]) => value !== current[key]));
});
const dirty = computed(() => Object.keys(changes.value).length > 0);

async function save() {
  if (busy.value || !dirty.value || (allowBasic.value && !draft.name.trim())) return;
  busy.value = true;
  error.value = "";
  const id = props.employee.id, patch = { ...changes.value };
  try {
    const result = await props.api("/employees/" + id + "/control", "POST", { action: "settings", ...patch });
    Object.assign(draft, patch);
    if ("sleeping" in patch) {
      const { sleeping, sleepSchedule, sleepSource, sleepWakeUntil } = result;
      Object.assign(patch, { sleeping, sleepSchedule, sleepSource, sleepWakeUntil });
    }
    emit("changed", id, patch);
    saved.value = true;
  } catch (e) { error.value = e.message; }
  finally { busy.value = false; }
}
</script>

<template>
  <form class="card shared-settings" @submit.prevent="save">
    <div class="section-heading">
      <h3>共享设置</h3>
      <span v-if="dirty" class="badge">未保存</span>
    </div>
    <div class="form-grid">
      <label v-if="allowBasic">名称<input v-model="draft.name" maxlength="80" :disabled="busy" required /></label>
      <label v-if="allowPrinciples">
        <span>工作原则</span>
        <textarea
          v-model="draft.instruction"
          rows="8"
          maxlength="8000"
          :disabled="busy"
          placeholder="专属工作原则仅适用于这位热心市民，会补充在其归属用户的公共工作原则之后。"
        ></textarea>
      </label>
    </div>
    <div v-if="allowBasic" class="sleep">
      <span><Icon name="moon" :size="16" />睡眠模式</span>
      <button type="button" class="ghost execution-switch" role="switch" aria-label="睡眠模式"
        :aria-checked="draft.sleeping" :disabled="busy" @click="draft.sleeping = !draft.sleeping">
        <span class="execution-track"></span>
      </button>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <div class="actions end">
      <span v-if="saved" class="saved" role="status"><Icon name="check" :size="15" />已保存</span>
      <button type="submit" class="primary" :disabled="busy || !dirty || (allowBasic && !draft.name.trim())">{{ busy ? '正在保存…' : '保存设置' }}</button>
    </div>
  </form>
</template>

<style scoped>
.shared-settings { max-width: var(--read-w); margin: auto; }
.section-heading { min-height: 24px; margin-bottom: 16px; }
.sleep, .sleep > span, .saved { display: flex; align-items: center; gap: 6px; }
.sleep { justify-content: space-between; padding-block: 10px; border-block: 1px solid var(--border); margin-block: 16px; }
.error { margin-bottom: 12px; color: var(--danger); overflow-wrap: anywhere; }
.saved { color: var(--ok); margin-right: auto; }
</style>
