<script setup vapor>
import { computed, ref, watch } from "vue";
import MessageText from "./MessageText.vue";
import UserMessage from "./UserMessage.vue";
import TurnProcess from "./TurnProcess.vue";
import ToolSteps from "./ToolSteps.vue";
import { agentPhases } from './agent-phases.js';
import AgentPhaseDetails from './AgentPhaseDetails.vue';
import FileCard from "./FileCard.vue";
import { conversationTurns, toolCaption } from "./conversation";
import { openImageFromEvent } from "./image-lightbox.js";
import { archiveURL } from "./markdown.js";
import { formatBeijing } from "../../shared/time";
import { formatSessionConclusionMarkdown } from "./task-result-format.js";

const props = defineProps({
  messages: { type: Array, default: () => [] },
  running: Boolean,
  live: { type: String, default: "" },
  thinking: { type: String, default: "" },
  activeTools: { type: Array, default: () => [] },
  name: { type: String, default: "Vega" },
  model: String,
  newFrom: { type: Number, default: 0 },
  archiveBase: String,
  expandAll: { type: Boolean, default: undefined },
  expandVersion: { type: Number, default: 0 },
  focusSeq: { type: Number, default: 0 },
  focusVersion: { type: Number, default: 0 },
  errorsOnly: { type: Boolean, default: false },
  debug: { type: Boolean, default: false },
});
const emit = defineEmits(["open"]);

// Split settled history turns (depends strictly on props.messages) from the active tail liveOverlay
// so 60Hz streaming live/thinking deltas never recompute historical turns, phasesByTurn, or TurnProcess/ToolSteps.
const turns = computed(() => {
  const settled = settledTurns.value;
  if (!props.running) return settled;
  const overlay = liveOverlay.value;
  if (!settled.length) return overlay ? [overlay] : [];
  return [...settled.slice(0, -1), overlay];
});
const settledTurns = computed((previous) => conversationTurns(props.messages, { running: false }, previous));
let prevLiveTurn;
const liveOverlay = computed(() => {
  if (!props.running) {
    prevLiveTurn = undefined;
    return null;
  }
  const settled = settledTurns.value;
  const last = settled.at(-1);
  const lastMessages = last ? (last.user ? [last.user, ...last.body] : last.body) : [];
  const prevList = [
    ...(last ? [last] : []),
    ...(prevLiveTurn ? [prevLiveTurn] : []),
  ];
  const [active] = conversationTurns(
    lastMessages,
    { running: true, live: props.live, thinking: props.thinking, model: props.model },
    prevList,
  );
  prevLiveTurn = active;
  return active;
});

// Attach each phase to the turn containing its first loaded row, including pages starting mid-phase and concurrent phases on the same seq.
// Depends only on props.messages & settledTurns so 60Hz streaming never re-runs agentPhases().
const phasesByTurn = computed(() => {
  const bySeq = new Map();
  for (const p of agentPhases(props.messages)) {
    const seq = p.rows[0].seq;
    const list = bySeq.get(seq) || [];
    list.push(p);
    bySeq.set(seq, list);
  }
  const byKey = new Map();
  for (const turn of settledTurns.value) {
    byKey.set(turn.key, turn.body.flatMap(m => bySeq.get(m.seq) || []));
  }
  return byKey;
});
const phasesFor = (turn) => phasesByTurn.value.get(turn.key) || [];
const hasPhaseError = (phase) => phase.status === "error" || phase.status === "blocked" || !!phase.evidence?.errors?.length;
const displayedTurns = computed(() => {
  if (!props.errorsOnly) return turns.value;
  return turns.value.filter((turn) =>
    turn.body.some((m) => m.error)
    || phasesFor(turn).some(hasPhaseError),
  );
});
const showProcessEntry = (entry) => {
  if (!props.errorsOnly) return true;
  if (entry.kind === "process") return entry.items.some((m) => m.error);
  if (entry.kind === "message") return !!entry.message?.error;
  return false;
};
const turnHasProcess = (turn) => (
  props.errorsOnly ? turn.process.some(showProcessEntry) : turn.process.length > 0
);

// 「新」分界：进来时上次看到的位置之后的第一轮（内容可能是旧用户消息加新回复）；来了新消息就收起。
const markGone = ref(false);
const newAt = computed(() => props.newFrom > 0
  ? settledTurns.value.findIndex((turn) => [turn.user, ...turn.body].some((message) => (message?.seq ?? 0) > props.newFrom))
  : -1);
let baseSeq = 0;
watch(() => props.messages.at(-1)?.seq || 0, (seq) => {
  if (!baseSeq) baseSeq = seq;
  else if (seq > baseSeq) markGone.value = true;
}, { immediate: true });

function formatConclusionText(message) {
  const raw = message?.displayText || message?.text || "";
  return message?.role === "assistant" && !message?.error ? formatSessionConclusionMarkdown(raw) : raw;
}

function onImageClick(event) {
  if (event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (openImageFromEvent(event, event.currentTarget?.closest?.(".conversation-turn"))) {
    event.preventDefault();
  }
}
</script>
<template>
  <section v-for="(turn, index) in displayedTurns" :key="turn.key" class="conversation-turn" :data-start-seq="turn.user?.seq || turn.body[0]?.seq || 0">
    <p v-if="!errorsOnly && newAt > 0 && index === newAt" :class="markGone ? 'chat-new gone' : 'chat-new'" role="separator" aria-label="新消息"><span>新</span></p>
    <article v-if="turn.user" class="message user" :data-msg-seq="turn.user.seq || undefined">
      <UserMessage v-if="turn.user.text" :text="turn.user.displayText || turn.user.text" />
      <img v-for="(image, n) in turn.user.images || []" :key="n" :src="archiveURL(image.url || (image.blobId ? `/api/blobs/${image.blobId}` : `data:${image.mime};base64,${image.data}`), debug)" alt="用户附图" title="点击查看大图" loading="lazy" decoding="async" @click="onImageClick" />
      <FileCard v-for="(file, n) in turn.user.files || []" :key="'f' + n" :file="file" :debug="debug" />
    </article>
    <div v-if="turn.body.length || turn.running" class="message-meta"><span>{{ name }}</span></div>
    <AgentPhaseDetails
      v-for="phase in (errorsOnly ? phasesFor(turn).filter(hasPhaseError) : phasesFor(turn))"
      :key="phase.callId ? `${phase.seq}:${phase.callId}` : phase.seq"
      :phase="phase"
      :archive-base="archiveBase"
      :expand-all="expandAll"
      :expand-version="expandVersion"
      :debug="debug"
      @open="emit('open', $event)"
    />
    <TurnProcess
      v-if="turnHasProcess(turn)"
      :messages="turn.body"
      :started-at="turn.user?.at"
      :running="turn.running"
      :expand-all="expandAll"
      :expand-version="expandVersion"
      :focus-seq="focusSeq"
      :focus-version="focusVersion"
    >
      <template v-for="(entry, i) in turn.process" :key="entry.key">
        <template v-if="showProcessEntry(entry)">
          <p v-if="entry.kind === 'model'" class="turn-model">当前模型 · <code>{{ entry.model }}</code></p>
          <ToolSteps
            v-else-if="entry.kind === 'process'"
            :items="entry.items"
            :active="turn.running && i === turn.lastProcessIndex ? activeTools : []"
            :live="turn.running && (i === turn.process.length - 1 || (activeTools.length && i === turn.lastProcessIndex))"
            :expand-all="expandAll"
            :expand-version="expandVersion"
            :focus-seq="focusSeq"
            :focus-version="focusVersion"
            :errors-only="errorsOnly"
            :debug="debug"
          />
          <article v-else :class="['message', entry.message.role, { continuation: entry.continuation }]" :data-msg-seq="entry.message.seq || undefined">
            <MessageText v-if="entry.message.text" :text="entry.message.displayText || entry.message.text" :streaming="entry.message.streaming" :archive-base="archiveBase" :debug="debug" />
            <img v-for="(image, n) in entry.message.images || []" :key="n" :src="archiveURL(image.url || (image.blobId ? `/api/blobs/${image.blobId}` : `data:${image.mime};base64,${image.data}`), debug)" alt="助手附图" title="点击查看大图" loading="lazy" decoding="async" @click="onImageClick" />
            <div v-if="entry.message.calls?.length && turn.process[i + 1]?.kind !== 'process'" class="calls"><span v-for="call in entry.message.calls" :key="call.id" :title="toolCaption(call)">↳ {{ toolCaption(call) }}</span></div>
          </article>
        </template>
      </template>
    </TurnProcess>
    <template v-for="entry in turn.conclusion" :key="entry.key">
      <template v-if="!errorsOnly || entry.message?.error">
        <p v-if="entry.kind === 'model'" class="turn-model">当前模型 · <code>{{ entry.model }}</code></p>
        <article v-else :class="['message', entry.message.role, { continuation: entry.continuation, error: !!entry.message.error }]" :data-msg-seq="entry.message.seq || undefined" :role="entry.message.error ? 'alert' : undefined">
          <time v-if="debug && entry.message.error && entry.message.at" class="debug-error-at">{{ formatBeijing(entry.message.at) }}</time>
          <MessageText v-if="entry.message.text" :text="formatConclusionText(entry.message)" :archive-base="archiveBase" :debug="debug" />
          <img v-for="(image, n) in entry.message.images || []" :key="n" :src="archiveURL(image.url || (image.blobId ? `/api/blobs/${image.blobId}` : `data:${image.mime};base64,${image.data}`), debug)" alt="助手附图" title="点击查看大图" loading="lazy" decoding="async" @click="onImageClick" />
        </article>
      </template>
    </template>
    <ToolSteps v-if="!errorsOnly && turn.running && activeTools.length && turn.lastProcessIndex < 0" :active="activeTools" live :expand-all="expandAll" :expand-version="expandVersion" :debug="debug" />
  </section>
  <p v-if="errorsOnly && turns.length && !displayedTurns.length" class="empty-card">当前已加载记录中没有错误项</p>
</template>
<style scoped>
.debug-error-at { display: block; font-size: 11px; margin-bottom: 4px; font-variant-numeric: tabular-nums; }
.turn-model { margin: 4px 0; color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
.message img { max-width: 100%; max-height: 360px; object-fit: contain; cursor: zoom-in; }
</style>
