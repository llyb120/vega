<script setup vapor>
import { computed, onMounted, onBeforeUnmount, ref } from "vue";
const props = defineProps({ label: String, allLabel: String, options: Array, modelValue: Array, disabled: Boolean });
const emit = defineEmits(["update:modelValue"]);
const root = ref(null), summary = ref(null), search = ref("");
const selected = computed(() => new Set(props.modelValue || []));
const choices = computed(() => {
  const known = new Map((props.options || []).map(x => [x.id, x]));
  for (const id of selected.value) if (!known.has(id)) known.set(id, { id, label: id });
  return [...known.values()];
});
const visible = computed(() => {
  const q = search.value.trim().toLocaleLowerCase();
  return q ? choices.value.filter(x => (x.label || x.id).toLocaleLowerCase().includes(q)) : choices.value;
});
const description = computed(() => selected.value.size === 0 ? props.allLabel : selected.value.size === 1
  ? choices.value.find(x => selected.value.has(x.id))?.label || "已选 1 项" : `已选 ${selected.value.size} 项`);
function toggle(id) {
  if (props.disabled) return;
  const next = new Set(selected.value);
  if (next.has(id)) next.delete(id);
  else if (next.size < 128) next.add(id);
  emit("update:modelValue", [...next]);
}
function clear() { if (!props.disabled) emit("update:modelValue", []); }
function close(focus = false) { if (root.value?.open) { root.value.open = false; search.value = ""; if (focus) summary.value?.focus(); } }
function outside(e) { if (root.value?.open && !root.value.contains(e.target)) close(); }
onMounted(() => document.addEventListener("pointerdown", outside));
onBeforeUnmount(() => document.removeEventListener("pointerdown", outside));
</script>
<template>
  <details ref="root" class="usage-multi-filter" @keydown.esc.stop.prevent="close(true)">
    <summary ref="summary" :aria-label="label + '：' + description" :aria-disabled="disabled || undefined" @click="disabled && $event.preventDefault()">
      <span class="filter-name">{{ label }}</span><span class="selected-text" :title="description">{{ description }}</span><span class="caret" aria-hidden="true">⌄</span>
    </summary>
    <div class="filter-options" role="group" :aria-label="label + '多选'">
      <input v-if="choices.length > 8" v-model="search" class="filter-search" type="search" :aria-label="'搜索' + label" :placeholder="'搜索' + label" />
      <button type="button" class="reset-option" :aria-pressed="selected.size===0" :disabled="disabled" @click="clear">{{ allLabel }}（不限）</button>
      <div class="option-list">
        <label v-for="item in visible" :key="item.id" class="usage-option">
          <input type="checkbox" :checked="selected.has(item.id)" :disabled="disabled || (!selected.has(item.id) && selected.size>=128)" @change="toggle(item.id)" />
          <span>{{ item.label || item.id }}</span>
        </label>
        <span v-if="!visible.length" class="empty-options">无匹配项</span>
      </div>
      <small v-if="selected.size>=128" class="empty-options">最多选择 128 项</small>
    </div>
  </details>
</template>
<style scoped>
.usage-multi-filter { position:relative; flex:1 1 154px; min-width:128px; max-width:235px; }
summary { display:flex; align-items:center; gap:6px; min-height:34px; box-sizing:border-box; padding:7px 9px; border:1px solid var(--border); border-radius:var(--r-sm,6px); background:var(--surface); cursor:pointer; list-style:none; font-size:12px; }
summary::-webkit-details-marker { display:none; }
summary:focus-visible,.reset-option:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
.filter-name,.caret { color:var(--muted); flex:none; }.selected-text { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.filter-options { position:absolute; z-index:8; inset-inline:0; top:calc(100% + 4px); padding:6px; min-width:0; border:1px solid var(--border); border-radius:var(--r-md,8px); background:var(--surface); box-shadow:0 5px 16px rgba(0,0,0,.14); }
.filter-search { width:100%; box-sizing:border-box; min-width:0; margin-bottom:4px; }
.reset-option { width:100%; text-align:start; white-space:normal; font-size:12px; padding:5px; }
.reset-option[aria-pressed=true] { color:var(--accent); }
.option-list { max-height:min(280px,45vh); overflow:auto; }.usage-option { display:flex; align-items:flex-start; gap:8px; padding:7px 4px; font-size:12px; cursor:pointer; overflow-wrap:anywhere; }.usage-option input { flex:none; margin-top:2px; }.empty-options { display:block; color:var(--muted); padding:6px; font-size:12px; }
@media(max-width:600px){.usage-multi-filter{flex-basis:calc(50% - 12px); max-width:none; min-width:0;} summary { min-height:38px; }.usage-option { min-height:30px; }}
</style>
