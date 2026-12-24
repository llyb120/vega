<script setup vapor>
import { computed, ref, watch } from "vue";
import { groupToolSteps, processLiveLines, processSummary, toolCaption, toolExecutionTarget, toolKind } from "./conversation";
import { formatToolText, formatToolValue } from "./tool-format";
import { openImageFromEvent } from "./image-lightbox.js";
import { archiveURL } from "./markdown.js";

const props = defineProps({
  items: { type: Array, default: () => [] },
  active: { type: Array, default: () => [] },
  live: { type: Boolean, default: false },
  expandAll: { type: Boolean, default: undefined },
  expandVersion: { type: Number, default: 0 },
  focusSeq: { type: Number, default: 0 },
  focusVersion: { type: Number, default: 0 },
  errorsOnly: { type: Boolean, default: false },
  debug: { type: Boolean, default: false },
});

const expanded = ref(!!props.expandAll);
const stepsDefaultOpen = ref(!!props.expandAll);
const stepOverrides = ref({});
const openArgs = ref({});

watch(
  () => [props.expandAll, props.expandVersion],
  ([next]) => {
    if (next === undefined) return;
    expanded.value = !!next;
    stepsDefaultOpen.value = !!next;
    stepOverrides.value = {};
    if (!next) openArgs.value = {};
  },
);

const allItems = computed(() => [
  ...props.items.map((item) => {
    const liveTool = item.pending ? props.active.find((tool) => tool.id === item.id) : null;
    if (!liveTool) return item;
    return {
      ...item,
      active: true,
      ...(liveTool.batchSize > (item.batchSize || 0) ? { batchSize: liveTool.batchSize } : {}),
      ...(!item.batchId && liveTool.batchId ? { batchId: liveTool.batchId } : {}),
    };
  }),
  ...props.active.filter((tool) => !props.items.some((item) => (item.callId || item.id) === tool.id)).map((item) => ({ ...item, role: "tool", active: true })),
]);
const summary = computed(() => processSummary(allItems.value));
const lines = computed(() => processLiveLines(allItems.value));
const icons = { read: "⌕", edit: "±", delete: "−", search: "⌕", execute: "$", think: "●", fetch: "↗", tool: "⚙" };

const hasArguments = (args) => {
  if (args == null) return false;
  if (typeof args === "string") return args.trim().length > 0;
  if (typeof args === "object") return Object.keys(args).length > 0;
  return true;
};

// Precompute target / caption / icon once per expanded tool step (eliminates 3x targetOf(m) JSON.parse in template).
const groups = computed(() => {
  if (!expanded.value) return [];
  const visible = props.errorsOnly ? allItems.value.filter((item) => item.error) : allItems.value;
  return groupToolSteps(visible).map((group) => ({
    ...group,
    items: group.items.map((m, i) => {
      const key = `${m.role}-${m.callId || m.id || m.seq || i}`;
      const isThought = m.role === "thought";
      const hasArgs = !isThought && hasArguments(m.arguments);
      return {
        ...m,
        _key: key,
        _icon: isThought ? icons.think : (icons[toolKind(m.name)] || icons.tool),
        _caption: isThought ? "思考过程" : toolCaption(m),
        _target: isThought ? null : toolExecutionTarget(m),
        _hasArgs: hasArgs,
        _hasBody: !!(m.text || m.images?.length || hasArgs),
      };
    }),
  }));
});

const isStepOpen = (key) => (key in stepOverrides.value ? stepOverrides.value[key] : stepsDefaultOpen.value);
watch(
  () => [props.focusSeq, props.focusVersion],
  ([seq]) => {
    if (!(seq > 0)) return;
    if (!allItems.value.some((m) => Number(m?.seq) === seq)) return;
    expanded.value = true;
    const nextOverrides = { ...stepOverrides.value };
    for (const group of groups.value) {
      for (const m of group.items) {
        if (Number(m?.seq) === seq) nextOverrides[m._key] = true;
      }
    }
    stepOverrides.value = nextOverrides;
  },
  { immediate: true },
);
function onStepToggle(key, isOpen) {
  if (isStepOpen(key) === isOpen) return;
  stepOverrides.value = { ...stepOverrides.value, [key]: isOpen };
}
const isArgsOpen = (key) => !!openArgs.value[key];
function onArgsToggle(key, isOpen) {
  if (!!openArgs.value[key] === isOpen) return;
  openArgs.value = { ...openArgs.value, [key]: isOpen };
}
function onImageClick(event) {
  if (event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (openImageFromEvent(event, event.currentTarget?.closest?.(".tool-steps-body"))) {
    event.preventDefault();
  }
}
</script>
<template>
  <section class="tool-steps" :class="{ open: expanded }">
    <button
      type="button"
      class="tool-steps-summary"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      <span v-if="!live" class="steps-summary-line" :title="summary">
        <span class="steps-summary-text">{{ summary }}</span>
        <span class="steps-chevron" aria-hidden="true">{{ expanded ? "▾" : "▸" }}</span>
      </span>
      <span v-else class="steps-live-preview" :title="lines.join('\n')">
        <span class="steps-live-lines">
          <span v-for="(line, i) in lines" :key="i" class="steps-live-line">
            {{ line }}<span v-if="i === lines.length - 1" class="steps-live-chevron" aria-hidden="true">{{ expanded ? "▾" : "▸" }}</span>
          </span>
        </span>
      </span>
    </button>
    <div v-if="expanded" class="tool-steps-body">
      <div
        v-for="group in groups"
        :key="group.key"
        :class="group.parallel ? ['tool-parallel-group', { active: group.active }] : 'tool-step-single'"
      >
        <div v-if="group.parallel" class="tool-parallel-head" :title="`同轮并发 ${group.batchSize} 项`">
          <span class="tool-parallel-badge">
            <svg class="tool-parallel-icon" viewBox="0 0 12 12" aria-hidden="true">
              <path d="M1.5 3.75h8.5M7.5 1.75 10 3.75 7.5 5.75M1.5 8.25h8.5M7.5 6.25 10 8.25 7.5 10.25" />
            </svg>
            并发 ×{{ group.batchSize }}
          </span>
        </div>
        <template v-for="m in group.items" :key="m._key">
          <details
            v-if="m.role === 'thought'"
            class="reasoning tool-thought"
            :data-msg-seq="m.seq || undefined"
            :open="isStepOpen(m._key)"
            @toggle="onStepToggle(m._key, $event.target.open)"
          >
            <summary>思考过程</summary>
            <pre v-if="isStepOpen(m._key)">{{ m.text }}</pre>
          </details>
          <div v-else-if="m.active || m.pending" class="tool-step" :class="{ active: m.active, pending: m.pending && !m.active }" :data-msg-seq="m.seq || undefined">
            <span class="step-icon" aria-hidden="true">{{ m._icon }}</span>
            <span v-if="m._target" class="step-target" :class="m._target.side">{{ m._target.label }}</span>
            <span class="step-name" :title="m._caption">{{ m._caption }}</span>
            <span v-if="m.active" class="spinner" role="status" aria-label="进行中"></span>
            <span v-else class="hint">结果未确认</span>
          </div>
          <details
            v-else
            class="tool-step"
            :class="{ failed: m.error }"
            :data-msg-seq="m.seq || undefined"
            :open="isStepOpen(m._key)"
            @toggle="onStepToggle(m._key, $event.target.open)"
          >
            <summary>
              <span class="step-icon" aria-hidden="true">{{ m._icon }}</span>
              <span v-if="m._target" class="step-target" :class="m._target.side">{{ m._target.label }}</span>
              <span class="step-name" :title="m._caption">{{ m._caption }}</span>
              <span v-if="m.error" class="step-failed" role="img" aria-label="失败"></span>
              <span v-if="m._hasBody" class="step-chevron" aria-hidden="true">▸</span>
            </summary>
            <template v-if="isStepOpen(m._key)">
              <details
                v-if="m._hasArgs"
                class="tool-args"
                :open="isArgsOpen(m._key)"
                @toggle="onArgsToggle(m._key, $event.target.open)"
              >
                <summary>调用参数</summary>
                <pre v-if="isArgsOpen(m._key)">{{ formatToolValue(m.arguments) }}</pre>
              </details>
              <pre v-if="m.text">{{ formatToolText(m.text) }}</pre>
              <img
                v-for="(image, n) in m.images || []"
                :key="n"
                :src="archiveURL(image.url || (image.blobId ? `/api/blobs/${image.blobId}` : `data:${image.mime};base64,${image.data}`), debug)"
                alt="工具返回的图片"
                title="点击查看大图"
                loading="lazy"
                decoding="async"
                @click="onImageClick"
              />
            </template>
          </details>
        </template>
      </div>
    </div>
  </section>
</template>
<style scoped>
.tool-args { margin: 2px 0 4px 20px; color: var(--muted); font-size: 11.5px; }
.tool-args summary { display: inline-flex; align-items: center; gap: 4px; min-height: 22px; padding: 1px 6px; border-radius: var(--r-sm); font-family: var(--font); list-style: none; }
.tool-args summary::-webkit-details-marker { display: none; }
.tool-args summary::before { content: "▸"; font-size: 10px; color: var(--faint); }
.tool-args[open] > summary::before { content: "▾"; }
.tool-args pre { margin: 2px 0 4px; }
.tool-step img { cursor: zoom-in; }
</style>
