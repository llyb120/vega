<script setup vapor>
import { computed, inject, onBeforeUnmount, ref, watch } from "vue";
import { mentionSignature, renderMarkdown, splitStreamingMarkdown } from "./markdown";
import { useStreamingText } from "./streaming-text.js";
import { openImageFromEvent } from "./image-lightbox.js";
import { verificationAssetSignature } from "./verification-media.js";

const props = defineProps({ text: String, streaming: Boolean, report: Boolean, decisionTables:Boolean, archiveBase: String, debug: Boolean, annotateImage: Function, verificationMedia:Array, readingMarks:Map });
const emit=defineEmits(["reading-note"]);
const text = useStreamingText(() => props.text || "", () => props.streaming, 120, onBeforeUnmount);
// @名称 of people the reader knows are highlighted; employees the reader can open become links.
const mentions = inject("mentions", null);

// Stabilize mentions reference by signature so background employee/group refreshes with identical names skip re-parsing.
const stableMentions = computed((previous) => {
  const list = mentions?.people.value;
  const sig = mentionSignature(list);
  if (previous && previous.sig === sig) return previous;
  return { sig, list };
});

// Enter incremental block mode once streaming starts and stay in it until content resets, preserving selection and open <details>.
const blockMode = ref(!!props.streaming);
watch(() => props.streaming, (live) => {
  if (live) blockMode.value = true;
});

const rendered = computed(() => {
  if (blockMode.value) return { html: "", codes: [] };
  const { sig, list } = stableMentions.value;
  return renderMarkdown(text.value, { mentions: list, mentionSig: sig, archiveBase: props.archiveBase, debug: props.debug, report: props.report, decisionTables:props.decisionTables, verificationMedia:props.verificationMedia, readingMarks:props.readingMarks });
});

let cachedContextKey = "";
let cachedSettled = [];

const streamBlocks = computed(() => {
  if (!blockMode.value) return { settled: [], tailHtml: "", tailCodes: [] };
  const { sig, list } = stableMentions.value;
  const base = props.archiveBase || "";
  const debug = Boolean(props.debug);
  const report = props.report, decisionTables=props.decisionTables;
  const mediaSig=verificationAssetSignature(props.verificationMedia);
  const ctxKey = `${report ? "1" : "0"}|${debug ? "1" : "0"}|${decisionTables ? (props.streaming?"live-decision":"decision") : "ordinary"}|${sig.length}:${sig}|${base}|${mediaSig}`;
  if (ctxKey !== cachedContextKey) {
    cachedContextKey = ctxKey;
    cachedSettled = [];
  }

  const { settled, tail } = splitStreamingMarkdown(text.value,decisionTables);
  const nextSettled = new Array(settled.length);
  let reusePrefix = true;
  for (let i = 0; i < settled.length; i++) {
    const raw = settled[i];
    if (reusePrefix && i < cachedSettled.length && cachedSettled[i].raw === raw) {
      nextSettled[i] = cachedSettled[i];
    } else {
      reusePrefix = false;
      const out = renderMarkdown(raw, { mentions: list, mentionSig: sig, archiveBase: base, report, debug, decisionTables, streaming:decisionTables&&props.streaming, verificationMedia:props.verificationMedia });
      nextSettled[i] = { id: i, raw, html: out.html, codes: out.codes };
    }
  }
  cachedSettled = nextSettled;

  const tailOut = tail
    ? renderMarkdown(tail, { mentions: list, mentionSig: sig, archiveBase: base, report, debug, decisionTables, streaming: props.streaming, verificationMedia:props.verificationMedia })
    : { html: "", codes: [] };
  return { settled: nextSettled, tailHtml: tailOut.html, tailCodes: tailOut.codes };
});

async function copy(event) {
  const note = event.target.closest?.("button[data-report-note]");
  if(note && props.readingMarks?.size){emit("reading-note",Number(note.dataset.reportNote),note);return;}
  const mention = event.target.closest?.("a.mention[data-employee]");
  if (mention && mentions && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.button === 0) {
    event.preventDefault();
    mentions.open(mention.dataset.employee);
    return;
  }
  const button = event.target.closest?.(".code-copy");
  if (button) {
    const codeIndex = Number(button.dataset.code);
    const blockEl = button.closest?.("[data-block]");
    let code;
    if (blockMode.value && blockEl) {
      const blockId = blockEl.dataset.block;
      code = blockId === "tail"
        ? streamBlocks.value.tailCodes[codeIndex]
        : streamBlocks.value.settled[Number(blockId)]?.codes[codeIndex];
    } else {
      code = rendered.value.codes[codeIndex];
    }
    try {
      await navigator.clipboard.writeText(code ?? "");
      button.textContent = "已复制";
    } catch {
      button.textContent = "复制失败";
    }
    setTimeout(() => {
      button.textContent = "复制";
    }, 1500);
    return;
  }
  if (!event.ctrlKey && !event.metaKey && !event.shiftKey && openImageFromEvent(event, event.currentTarget, props.annotateImage)) {
    event.preventDefault();
  }
}
</script>
<template>
  <div class="markdown" :class="{'decision-markdown':decisionTables}" @click="copy">
    <div v-if="!blockMode" class="markdown-body" v-html="rendered.html"></div>
    <div v-else class="markdown-body markdown-streaming">
      <div
        v-for="block in streamBlocks.settled"
        :key="block.id"
        class="md-block"
        :data-block="block.id"
        v-html="block.html"
      ></div>
      <div
        v-if="streamBlocks.tailHtml"
        class="md-block md-tail"
        data-block="tail"
        v-html="streamBlocks.tailHtml"
      ></div>
    </div>
    <span v-if="streaming" class="cursor">▍</span>
  </div>
</template>
<style scoped>
.decision-markdown,.decision-markdown .markdown-body{min-width:0;max-width:100%}
.decision-markdown :deep(.markdown-table){min-width:0;max-width:100%;overscroll-behavior-x:contain}
.markdown-body :deep(.mention) {
  color: var(--accent, #4f46e5);
  font-weight: 500;
  text-decoration: none;
}
.markdown-body :deep(a.mention:hover) {
  text-decoration: underline;
}
.markdown-body :deep(img) {
  max-width: 100%;
  height: auto;
  cursor: zoom-in;
}
.markdown-body :deep(a img) {
  cursor: pointer;
}
.markdown-streaming > .md-block:first-child > :deep(:first-child) {
  margin-top: 0;
}
.markdown-streaming > .md-block:last-child > :deep(:last-child) {
  margin-bottom: 0;
}
</style>
