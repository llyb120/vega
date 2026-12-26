<script setup vapor>
import { computed, reactive, ref, watch } from "vue";
import PrincipleEditor from "./PrincipleEditor.vue";
import { mergePrinciples, principleItems, principleIssue, samePrinciples } from "../../shared/work-principles";
import Icon from "./Icon.vue";

const props = defineProps({ employee: Object, api: Function, leaving: Boolean });
const emit = defineEmits(["changed", "leave"]);
const allowBasic = computed(() => props.employee?.canEditSettings === true);
const allowPrinciples = computed(() => props.employee?.canEditPrinciples === true);
const canEdit = computed(() => allowBasic.value || allowPrinciples.value);
const fields = () => ({
  name: props.employee.name || "",

  sleeping: !!props.employee.sleeping,
});
const draft = reactive(fields());
const currentItems = computed(() => principleItems(props.employee.instruction, props.employee.instructionItems));
const items = ref(currentItems.value), base = ref(items.value);
watch(currentItems, next => {
  if (samePrinciples(items.value, base.value)) items.value = base.value = next;
});
watch(items, () => { saved.value = false; error.value = ""; }, { flush: "sync" });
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
  const patch = Object.fromEntries(Object.entries(next).filter(([key, value]) => value !== current[key]));
  if (allowPrinciples.value && !samePrinciples(items.value, base.value)) {
    patch.instruction = mergePrinciples(items.value);
    patch.instructionItems = items.value;
    patch.expectedInstructionItems = base.value;
  }
  return patch;
});
const dirty = computed(() => Object.keys(changes.value).length > 0);

async function save() {
  if (busy.value || props.leaving || !dirty.value || (allowPrinciples.value && principleIssue(items.value)) || (allowBasic.value && !draft.name.trim())) return;
  busy.value = true;
  error.value = "";
  const id = props.employee.id, patch = { ...changes.value };
  try {
    const result = await props.api("/employees/" + id + "/control", "POST", { action: "settings", ...patch });
    if (patch.instructionItems) {
      base.value = patch.instructionItems;
      delete patch.expectedInstructionItems;
    }
    for (const key of Object.keys(draft)) if (key in patch) draft[key] = patch[key];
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
  <div class="shared-settings">
    <form v-if="canEdit" class="card" @submit.prevent="save">
      <div class="section-heading">
        <h3>共享设置</h3>
        <span v-if="dirty" class="badge">未保存</span>
      </div>
      <div class="form-grid">
        <label v-if="allowBasic">名称<input v-model="draft.name" maxlength="80" :disabled="busy || leaving" required /></label>
        <div v-if="allowPrinciples">
          <h3>私有工作原则</h3>
          <PrincipleEditor v-model="items" :disabled="busy || leaving" />
        </div>
      </div>
      <div v-if="allowBasic" class="sleep">
        <span><Icon name="moon" :size="16" />睡眠模式</span>
        <button type="button" class="ghost execution-switch" role="switch" aria-label="睡眠模式"
          :aria-checked="draft.sleeping" :disabled="busy || leaving" @click="draft.sleeping = !draft.sleeping">
          <span class="execution-track"></span>
        </button>
      </div>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div class="actions end">
        <span v-if="saved" class="saved" role="status"><Icon name="check" :size="15" />已保存</span>
        <button type="submit" class="primary" :disabled="busy || leaving || !dirty || (allowPrinciples && !!principleIssue(items)) || (allowBasic && !draft.name.trim())">{{ busy ? '正在保存…' : '保存设置' }}</button>
      </div>
    </form>

    <section class="card danger-zone">
      <div class="section-heading">
        <h3>退回共享</h3>
      </div>
      <p class="hint">退回后，你将无法再访问这位热心市民，需由原主人重新共享才能恢复访问。此操作不会删除热心市民，也不影响原主人和其他成员。</p>
      <div class="actions end leave-actions">
        <button type="button" class="danger" :disabled="busy || leaving" @click="emit('leave', employee.id, employee.name)">
          <Icon name="logout" :size="15" />{{ leaving ? '正在退回…' : '退回共享' }}
        </button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.shared-settings { display: grid; gap: 12px; max-width: var(--read-w); margin: 0 auto; }
.shared-settings > .card + .card { margin-top: 0; }
.section-heading { min-height: 24px; margin-bottom: 12px; }
.sleep, .sleep > span, .saved { display: flex; align-items: center; gap: 6px; }
.sleep { justify-content: space-between; padding-block: 10px; border-block: 1px solid var(--border); margin-block: 16px; }
.error { margin-bottom: 12px; color: var(--danger); overflow-wrap: anywhere; }
.saved { color: var(--ok); margin-right: auto; }
.danger-zone { border-color: var(--danger-border); }
.danger-zone h3 { color: var(--danger); }
.danger-zone .hint { line-height: 1.6; }
.leave-actions { margin-top: 14px; }
</style>
