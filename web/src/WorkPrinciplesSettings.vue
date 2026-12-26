<script setup vapor>
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { principleItems, principleIssue, samePrinciples } from "../../shared/work-principles";
import PrincipleEditor from "./PrincipleEditor.vue";
const props = defineProps({ api: Function });
const emit = defineEmits(["error", "notice"]);
const busy = ref(false), loaded = ref(false), saved = ref([]), items = ref([]), conflict = ref(false);
const dirty = computed(() => !samePrinciples(items.value, saved.value));
async function sync(save = false) {
  if (busy.value || (save && (!loaded.value || !dirty.value || principleIssue(items.value)))) return;
  busy.value = true;
  try {
    const result = save
      ? await props.api("/me/work-principles", "POST", { items: items.value, expectedItems: saved.value })
      : await props.api("/me/work-principles");
    saved.value = principleItems(result.workPrinciples, result.items);
    items.value = saved.value;
    loaded.value = true;
    conflict.value = false;
    if (save) emit("notice", "公共工作原则已保存");
  } catch (e) {
    conflict.value = e.status === 409 || e.message.includes("重新加载");
    emit("error", e.message);
  } finally { busy.value = false; }
}
function beforeUnload(event) {
  if (dirty.value) { event.preventDefault(); event.returnValue = ""; }
}
onMounted(() => { void sync(); window.addEventListener("beforeunload", beforeUnload); });
onBeforeUnmount(() => window.removeEventListener("beforeunload", beforeUnload));
</script>
<template>
  <section class="card">
    <div class="card-head">
      <h3>公共工作原则</h3>
      <p class="hint">仅对你名下的热心市民生效。私有原则会接在后面，后续对话和任务均使用保存后的内容。</p>
    </div>
    <template v-if="loaded">
      <PrincipleEditor v-model="items" :disabled="busy" />
      <div class="actions end save-bar" :class="{ sticky: dirty }">
        <span v-if="dirty" class="hint" role="status">未保存</span>
        <button v-if="conflict" type="button" class="ghost" :disabled="busy" @click="sync()">放弃草稿并重新加载</button>
        <button v-else-if="dirty" type="button" class="ghost" :disabled="busy" @click="items = saved">还原</button>
        <button type="button" class="primary" :disabled="busy || !dirty || !!principleIssue(items)" @click="sync(true)">{{ busy ? '保存中…' : '保存修改' }}</button>
      </div>
    </template>
    <button v-else type="button" class="sm" :disabled="busy" @click="sync()">{{ busy ? '加载中…' : '重新加载' }}</button>
  </section>
</template>
<style scoped>
.save-bar.sticky { position: sticky; bottom: 0; z-index: 1; background: var(--surface); padding-block: 10px; margin-bottom: -10px; }
.save-bar { margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--border); flex-wrap: wrap; }
.save-bar span { margin-right: auto; color: var(--warn); }
</style>
