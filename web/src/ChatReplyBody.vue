<script setup vapor>
import { computed, ref, watch } from "vue";
import MessageText from "./MessageText.vue";
import { taskReplyParts } from "./task-reply.js";

const props = defineProps({
  text: String, mode: Object, ordinary: Boolean, report: Boolean, streaming: Boolean,
  verificationMedia: Array, archiveBase: String, annotateImage: Function,
});
const expanded = ref(false);
watch(() => props.text, () => { expanded.value = false; });
const parts = computed(() => taskReplyParts(props.text || "", props.mode));
const clipped = computed(() => {
  if (parts.value.details) return false;
  if (props.ordinary) return parts.value.lead.length > 800;
  return (props.mode.resolved || props.mode.terminal && !props.mode.partial) && parts.value.lead.length > 480;
});
const foldable = computed(() => !!parts.value.details || clipped.value);
</script>

<template>
  <div class="chat-reply-fold" :class="{ collapsed: foldable && !expanded, clipped: clipped && !expanded }">
    <MessageText :text="parts.lead" :report="report" :streaming="streaming" :verification-media="verificationMedia" :archive-base="archiveBase" :annotate-image="annotateImage" />
    <div v-if="parts.details" v-show="expanded" class="chat-reply-details">
      <MessageText :text="parts.details" :report="report" :verification-media="verificationMedia" :archive-base="archiveBase" :annotate-image="annotateImage" />
    </div>
  </div>
  <button v-if="foldable" class="chat-bubble-link chat-report-toggle" type="button" :aria-expanded="expanded" @click="expanded = !expanded">
    {{ mode.waiting ? (expanded ? "收起详情" : "展开详情") : (expanded ? "收起正文" : "展开正文") }}
  </button>
  <MessageText v-if="parts.tail" :text="parts.tail" :report="report" :verification-media="verificationMedia" :archive-base="archiveBase" :annotate-image="annotateImage" />
</template>

<style scoped>
.chat-report-toggle { display: block; margin: 4px 0; padding: 2px 0; min-height: 24px; border: 0; background: none; color: var(--accent-text); font-size: 12px; font-weight: 500; cursor: pointer; }
.chat-report-toggle:hover { text-decoration: underline; }
.chat-reply-fold { min-width: 0; max-width: 100%; }
.chat-reply-details { margin-top: 8px; }
.chat-reply-fold.clipped { position: relative; max-height: 220px; overflow: hidden; }
.chat-reply-fold.clipped::after { content: ""; position: absolute; right: 0; bottom: 0; left: 0; height: 48px; background: linear-gradient(to bottom, transparent, var(--assistant-bubble-bg, var(--surface-2))); pointer-events: none; }
@media (max-width: 760px) { .chat-report-toggle { min-height: var(--mobile-control); } }
</style>
