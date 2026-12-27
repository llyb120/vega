<script setup vapor>
import { computed, nextTick, ref, watch } from "vue";
import { MAX_PRINCIPLE_ITEMS, mergePrinciples, principleIssue, principleLength } from "../../shared/work-principles";
import Icon from "./Icon.vue";

const props = defineProps({ modelValue: { type: Array, required: true }, disabled: Boolean, versions: Array, historyDisabled: Boolean });
const emit = defineEmits(["update:modelValue", "history"]);
const root = ref(null), preview = ref(false);
const expanded = ref(props.modelValue.length === 1 ? props.modelValue[0].id : "");
const removed = ref(null);
watch(() => props.disabled, disabled => { if (disabled) removed.value = null; });
const merged = computed(() => mergePrinciples(props.modelValue));
const length = computed(() => principleLength(props.modelValue));
const issue = computed(() => principleIssue(props.modelValue));
const active = computed(() => props.modelValue.filter(item => item.enabled).length);
function replace(rows) {
  if (!props.disabled) emit("update:modelValue", rows);
}
function field(key) {
  return computed({
    get: () => props.modelValue.find(item => item.id === expanded.value)?.[key] ?? "",
    set: value => edit(props.modelValue.findIndex(item => item.id === expanded.value), { [key]: value }),
  });
}
const title = field("title"), content = field("content");
function edit(index, patch) {
  replace(props.modelValue.map((item, i) => i === index ? { ...item, ...patch } : item));
}
async function add() {
  if (props.disabled || props.modelValue.length >= MAX_PRINCIPLE_ITEMS) return;
  const unfinished = props.modelValue.find(item => !item.title.trim() || !item.content.trim());
  if (unfinished) {
    preview.value = false;
    expanded.value = unfinished.id;
    await nextTick();
    root.value?.querySelector(unfinished.title.trim() ? ".rule-fields textarea" : ".principle-title")?.focus();
    return;
  }
  const id = "rule_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  preview.value = false;
  expanded.value = id;
  replace([...props.modelValue, { id, title: "", content: "", enabled: true }]);
  await nextTick();
  root.value?.querySelector(".principle-title")?.focus();
}
async function move(i, delta) {
  const next = [...props.modelValue], j = i + delta;
  if (!next[j]) return;
  [next[i], next[j]] = [next[j], next[i]];
  replace(next);
  await nextTick();
  root.value?.querySelector(".is-open")?.scrollIntoView({ block: "nearest" });
}
function remove(i) {
  const rows = [...props.modelValue];
  const [item] = rows.splice(i, 1);
  removed.value = { item, i };
  expanded.value = "";
  replace(rows);
}
function undo() {
  const { item, i } = removed.value;
  const rows = [...props.modelValue];
  rows.splice(i, 0, item);
  expanded.value = item.id;
  removed.value = null;
  replace(rows);
}
</script>

<template>
  <div ref="root" class="principle-editor">
    <div class="rule-tools">
      <span class="hint">{{ active }} 条启用 · {{ length }} / 8000 字</span>
      <button v-if="modelValue.length" type="button" class="ghost sm" :aria-pressed="preview" @click="preview = !preview">
        <Icon :name="preview ? 'list' : 'eye'" :size="15" />{{ preview ? '返回编辑' : '合并预览' }}
      </button>
      <button type="button" class="sm add-rule" :disabled="disabled || modelValue.length >= MAX_PRINCIPLE_ITEMS" @click="add">
        <Icon name="plus" :size="15" />新建原则
      </button>
    </div>
    <p v-if="removed && !modelValue.some(item => item.id === removed.item.id) && modelValue.length < MAX_PRINCIPLE_ITEMS" class="undo" role="status">
      <span>已移除「{{ removed.item.title || '未命名原则' }}」</span>
      <button type="button" class="link sm" :disabled="disabled" @click="undo">撤销</button>
    </p>
    <div v-if="!modelValue.length" class="rule-empty">
      <Icon name="scroll" :size="21" /><div>还没有工作原则<p>可以按「沟通方式」「交付要求」等主题分别添加。</p></div>
    </div>
    <div v-else-if="preview" class="rule-preview">
      <span class="hint">实际生效的正文 · {{ merged.length }} 字</span>
      <p>{{ merged || '当前没有启用的正文' }}</p>
    </div>
    <div v-else class="rule-list">
      <section v-for="(item, i) in modelValue" :key="item.id" class="rule-row" :class="{ 'is-open': expanded === item.id }">
        <div class="rule-heading">
          <button type="button" class="ghost rule-summary" :aria-expanded="expanded === item.id" @click="expanded = expanded === item.id ? '' : item.id">
            <span class="rule-index">{{ String(i + 1).padStart(2, '0') }}</span>
            <span class="rule-copy">
              <strong>{{ item.title.trim() || '未命名原则' }}</strong>
              <span v-if="expanded !== item.id">{{ item.content.trim() || '待填写正文' }}</span>
            </span>
            <Icon :name="expanded === item.id ? 'down' : 'right'" :size="16" />
          </button>
          <button type="button" role="switch" :aria-checked="item.enabled" :aria-label="'启用第 ' + (i + 1) + ' 条原则'" class="ghost toggle-rule" :disabled="disabled" @click="edit(i, { enabled: !item.enabled })">
            <span>{{ item.enabled ? '启用' : '停用' }}</span><i></i>
          </button>
        </div>
        <div v-if="expanded === item.id" class="rule-fields">
          <label>标题<input v-model="title" class="principle-title" @keydown.enter.prevent="!$event.isComposing && root?.querySelector('.rule-fields textarea')?.focus()" maxlength="80" :disabled="disabled" placeholder="例如，交付要求" /></label>
          <label>内容<textarea v-model="content" maxlength="8000" rows="4" :disabled="disabled" placeholder="例如，完成后说明改动范围、验证结果和仍需确认的事项。"></textarea></label>
          <div class="row-actions">
            <button v-if="versions?.some(v => v.id === item.id)" type="button" class="ghost sm" :disabled="disabled || historyDisabled" @click="emit('history', item.id)">版本历史 · v{{ versions.find(v => v.id === item.id)?.active }}</button>
            <button type="button" class="ghost sm" :disabled="disabled || !i" @click="move(i, -1)"><Icon name="arrow-up" :size="14" />上移</button>
            <button type="button" class="ghost sm" :disabled="disabled || i === modelValue.length - 1" @click="move(i, 1)"><Icon name="arrow-up" class="down-arrow" :size="14" />下移</button>
            <button type="button" class="ghost sm remove" :disabled="disabled" @click="remove(i)"><Icon name="trash" :size="14" />删除</button>
          </div>
        </div>
      </section>
      <p class="hint">标题仅用于管理。启用的正文按列表顺序合并，条目之间空一行。</p>
    </div>
    <p v-if="issue" class="issue" role="status">{{ issue }}</p>
  </div>
</template>
<style scoped>
.principle-editor, .rule-list, .rule-fields { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; min-width: 0; }
.rule-tools, .rule-heading, .row-actions, .undo, .rule-empty { display: flex; align-items: center; gap: 6px; }
.rule-tools { flex-wrap: wrap; }
.rule-tools .hint { margin-right: auto; font-variant-numeric: tabular-nums; }
.add-rule { color: var(--accent-text); background: var(--accent-soft); border-color: transparent; }
.rule-row, .rule-preview, .rule-empty { border: 1px solid var(--border); border-radius: var(--r-md, 10px); background: var(--surface); }
.rule-row.is-open { border-color: color-mix(in srgb, var(--accent) 48%, var(--border)); }
.rule-heading { padding: 3px 6px 3px 3px; gap: 2px; }
.rule-summary { min-width: 0; flex: 1; padding: 8px; gap: 10px; min-height: 44px; height: auto; text-align: left; justify-content: flex-start; }
.rule-index { flex: none; color: var(--muted); font-weight: 500; font-size: 12px; font-variant-numeric: tabular-nums; }
.rule-copy { flex: 1; display: grid; gap: 3px; min-width: 0; line-height: 1.5; }
.rule-copy > * { text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
.rule-copy strong, .rule-empty { font-size: 13px; font-weight: 600; color: var(--text); }
.rule-copy span, .toggle-rule, .rule-empty p { font-weight: 400; font-size: 12px; color: var(--muted); }
.toggle-rule { min-height: 38px; padding-inline: 7px; flex: none; }
.toggle-rule i { display: flex; border-radius: 12px; padding: 3px; width: 30px; background: var(--border-strong, var(--muted)); }
.toggle-rule i::before { content: ""; background: white; width: 12px; height: 12px; border-radius: 50%; }
.toggle-rule[aria-checked=true] i { justify-content: flex-end; background: var(--accent); }
.rule-fields { padding: 2px 14px 10px; }
.rule-fields label { font-size: 12px; display: grid; gap: 5px; color: var(--text-2); }
.rule-fields input, .rule-fields textarea { width: 100%; min-width: 0; font: inherit; font-size: 14px; font-weight: 400; background: var(--input-bg, var(--surface)); border: 1px solid var(--input-border, var(--border)); border-radius: 7px; padding: 8px 10px; color: var(--text); }
.rule-fields textarea { min-height: 104px; resize: vertical; line-height: 1.65; }
.row-actions { flex-wrap: wrap; }
.row-actions button { min-height: 34px; padding-inline: 6px; }
.down-arrow { transform: rotate(180deg); }
.row-actions .remove, .issue { color: var(--danger); }
.remove { margin-left: auto; }
.issue, .undo { font-size: 12px; }
.undo { justify-content: space-between; color: var(--text-2); overflow-wrap: anywhere; }
.rule-empty, .rule-preview { background: var(--surface-2); padding: 18px; }
.rule-empty { gap: 12px; border-style: dashed; line-height: 1.7; }
.rule-empty .icon-svg { color: var(--accent); }
.rule-preview p { margin-top: 10px; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; line-height: 1.75; }
@media (max-width: 600px) {
  .rule-tools .hint { flex-basis: 100%; }
  .rule-tools button, .row-actions button { min-height: 38px; }
  .rule-fields { padding-inline: 10px; }
  .rule-fields input, .rule-fields textarea { font-size: 16px; }
}
</style>
