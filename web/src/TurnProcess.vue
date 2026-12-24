<script setup vapor>
import { computed, ref, watch } from "vue";
import { formatDuration, formatTokens, turnStats } from "./conversation";
const props = defineProps({
  messages: { type: Array, default: () => [] },
  startedAt: { type: Number, default: 0 },
  running: { type: Boolean, default: false },
  expandAll: { type: Boolean, default: undefined },
  expandVersion: { type: Number, default: 0 },
  focusSeq: { type: Number, default: 0 },
  focusVersion: { type: Number, default: 0 },
});
const expanded = ref(!!props.expandAll);
watch(
  () => [props.expandAll, props.expandVersion],
  ([next]) => {
    if (next !== undefined) expanded.value = !!next;
  },
);
watch(
  () => [props.focusSeq, props.focusVersion],
  ([seq]) => {
    if (seq > 0 && props.messages.some((m) => Number(m?.seq) === seq)) {
      expanded.value = true;
    }
  },
  { immediate: true },
);
const stats = computed(() => turnStats(props.messages, props.startedAt));
const rate = computed(() => {
  const { outputTokens, durationMs } = stats.value;
  return outputTokens > 0 && durationMs >= 1000
    ? Math.round(outputTokens / (durationMs / 1000))
    : null;
});
const label = computed(() =>
  [
    "已处理",
    formatDuration(stats.value.durationMs),
    stats.value.totalTokens ? `· ${formatTokens(stats.value.totalTokens)} tokens` : "",
    rate.value != null ? `· 平均输出 ${formatTokens(rate.value)} tok/s` : "",
  ].filter(Boolean).join(" "),
);
const tokenTitle = computed(() => {
  const s = stats.value;
  if (!s.totalTokens) return undefined;
  const input = Math.max(0, s.inputTokens);
  const parts = [`输入 ${formatTokens(input)}`, `输出 ${formatTokens(s.outputTokens)}`];
  if (s.cacheReadTokens) parts.push(`缓存输入 ${formatTokens(s.cacheReadTokens)}`);
  if (s.cacheWriteTokens) parts.push(`缓存写入 ${formatTokens(s.cacheWriteTokens)}`);
  return `${parts.join(" / ")} tokens`;
});
</script>
<template>
  <button
    v-if="!running && messages.length"
    type="button"
    class="turn-fold"
    :title="tokenTitle"
    :aria-expanded="expanded"
    @click="expanded = !expanded"
  >
    <span>{{ label }}</span>
    <span class="turn-fold-chevron" aria-hidden="true">{{ expanded ? "▾" : "▸" }}</span>
  </button>
  <div
    v-if="(messages.length || running) && (running || expanded)"
    :class="['turn-process', { folded: !running }]"
  >
    <slot></slot>
  </div>
</template>
