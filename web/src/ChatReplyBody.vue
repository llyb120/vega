<script setup vapor>
import { computed, ref, watch } from "vue";
import MessageText from "./MessageText.vue";
import { formatTaskLead, taskReplyParts } from "./task-reply.js";
import { renderMarkdown } from "./markdown.js";

const props = defineProps({
  text: String, mode: Object, ordinary: Boolean, report: Boolean, streaming: Boolean,
  verificationMedia: Array, archiveBase: String, annotateImage: Function, decisionTables: Boolean,
});
const expanded = ref(false);
watch(() => props.text, () => { expanded.value = false; });
// Keep the original comparison visible before a choice; ordinary long replies
// and other decisions continue using the normal compact presentation.
const comparison = computed(() => props.decisionTables && renderMarkdown(props.text || "", { decisionTables: true }).html.includes('class="markdown-table"'));
// Keep the current recovery's original error and pending steps beside
// its host-projected decision. Historical and ordinary long replies still fold.
const preserveRecoveryQuestion = computed(() => props.mode?.preserveRecoveryQuestion === true);
const parts = computed(() => taskReplyParts(props.text || "", { ...props.mode, decisionTables: props.decisionTables,
  preserveComparison: comparison.value || preserveRecoveryQuestion.value }));
const taskAnswer = computed(() => props.mode.terminal || props.mode.resolved || props.mode.hasChoices);
const lead = computed(() => taskAnswer.value ? formatTaskLead(parts.value.lead) : parts.value.lead);
const highlight = computed(() => taskAnswer.value && /^[^\n]{1,64}(?:\n\n|$)/.test(lead.value));
const clipped = computed(() => {
  if (comparison.value || preserveRecoveryQuestion.value || parts.value.details) return false;
  if (props.ordinary) return parts.value.lead.length > 800;
  return (props.mode.resolved || props.mode.terminal && !props.mode.partial) && parts.value.lead.length > 480;
});
const foldable = computed(() => !!parts.value.details || clipped.value);
</script>

<template>
  <div class="chat-reply-fold" :class="{ 'task-answer': taskAnswer, partial: mode.partial, highlight, collapsed: foldable && !expanded, clipped: clipped && !expanded }">
    <MessageText :text="lead" :report="report" :decision-tables="decisionTables" :streaming="streaming" :verification-media="verificationMedia" :archive-base="archiveBase" :annotate-image="annotateImage" />
    <div v-if="parts.details" v-show="expanded" class="chat-reply-details">
      <MessageText :text="mode.hasChoices ? formatTaskLead(parts.details) : parts.details" :report="report" :decision-tables="decisionTables" :verification-media="verificationMedia" :archive-base="archiveBase" :annotate-image="annotateImage" />
    </div>
  </div>
  <button v-if="foldable" class="chat-bubble-link chat-report-toggle" type="button" :aria-expanded="expanded" @click="expanded = !expanded">
    {{ mode.waiting ? (expanded ? "收起详情" : "展开详情") : (expanded ? "收起正文" : "展开正文") }}
  </button>
  <div v-if="parts.tail" class="chat-reply-tail">
    <MessageText :text="parts.tail" :report="report" :decision-tables="decisionTables" :verification-media="verificationMedia" :archive-base="archiveBase" :annotate-image="annotateImage" />
  </div>
</template>

<style scoped>
.chat-report-toggle { display: block; margin: 4px 0; padding: 2px 0; min-height: 24px; border: 0; background: none; color: var(--accent-text); font-size: 12px; font-weight: 500; cursor: pointer; }
.chat-report-toggle:hover { text-decoration: underline; }
.chat-reply-fold { min-width: 0; max-width: 100%; }
/* Give the opening answer a clear reading order without styling the full report. */
.chat-reply-fold.task-answer > :deep(.markdown .markdown-body) {
  line-height: 1.65;
  text-wrap: pretty;
  & > :is(p, ul, ol):not(:last-child) { margin-bottom: .55em; }
  & > :is(ul, ol) > li + li { margin-top: .35em; }
  & :is(p, li) > strong:not([class]) { color: var(--text); }
}
.task-answer.highlight > :deep(.markdown .markdown-body > p:first-child:not(:has(strong, code))) {
  font-weight: 600;
}
.task-answer.partial > :deep(.markdown .markdown-body > ul + ul) {
  border-top: 1px solid var(--border);
  padding-top: .6em;
  color: var(--text-2);
  font-size: .94em;
  & > li::marker { color: var(--muted); }
}
.chat-reply-tail, .chat-reply-details { margin-top: 8px; }
.chat-report-toggle + .chat-reply-tail { margin-top: 0; }
.chat-reply-fold.clipped { position: relative; max-height: 220px; overflow: hidden; }
.chat-reply-fold.clipped::after { content: ""; position: absolute; right: 0; bottom: 0; left: 0; height: 48px; background: linear-gradient(to bottom, transparent, var(--assistant-bubble-bg, var(--surface-2))); pointer-events: none; }
@media (max-width: 760px) { .chat-report-toggle { min-height: var(--mobile-control); } }
</style>
