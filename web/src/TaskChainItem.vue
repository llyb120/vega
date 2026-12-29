<script setup vapor>
import { computed } from "vue";
import Icon from "./Icon.vue";
import { taskDisplayTitle } from "./conversation.js";
import { taskActivityTime } from "./task-activity.js";
import { isEnded, isPartialDelivery, shortTime, taskDisplayStatus, taskLabel, taskTone } from "./task-status.js";

const props = defineProps({ task: { type: Object, required: true }, current: Boolean, activity: Object, statusHeading: Boolean, hideTime: Boolean, selectable: {type:Boolean,default:true} });
const emit = defineEmits(["select"]);
const name = computed(() => taskDisplayTitle(props.task));
const status = computed(() => taskDisplayStatus(props.task));
const tone = computed(() => taskTone(props.task));
const label = computed(() => (props.activity?.partial||isPartialDelivery(props.task)) && status.value === "done" ? "部分交付" : taskLabel(props.task));
const at = computed(() => props.activity ? (props.activity.at?{value:props.activity.at,label:({finished:"结束",progress:"进展",created:"创建"})[props.activity.when]}:null) : taskActivityTime(props.task));
// Use only the audience-facing fields already present in this task's list
// projection. Never treat old summaries as proof of a currently running turn.
const note = computed(() => {
  if(props.activity)return props.activity.note?{kind:props.activity.noteKind==="result"?"结果":"进展",text:props.activity.note}:null;
  const task = props.task;
  const compact = value => {
    if (typeof value !== "string") return "";
    const text = value.slice(0, 2048).replace(/\s+/g, " ").trim();
    return text && value.length > 2048 ? text + "…" : text;
  };
  let text = "", kind = "";
  if (status.value === "done") {
    text = compact(task.summary) || compact(task.result);
    kind = "结果";
  } else if (status.value === "waiting" || status.value === "review_paused" || status.value === "approval") {
    text = compact(status.value === "approval" ? task.approval : task.waiting);
    kind = "待处理";
  } else if (!isEnded(task) && status.value !== "review_pending") {
    text = compact(task.progress?.at(-1)?.text) || compact(task.queueReason);
    kind = "进展";
  }
  if (!text) return null;
  // A list preview is not a new summary. The original task still contains the
  // full text; this cap is display-only, not an input/verification restriction.
  const chars = Array.from(text);
  return { kind, text: chars.length > 320 ? chars.slice(0, 320).join("") + "…" : text };
});
</script>

<template>
  <button type="button" class="chain-item" :class="{ current:current||activity&&tone==='info', static:!selectable }" :disabled="!selectable" :data-chain-task-id="task.id" :aria-current="current ? 'true' : undefined" :title="name" @click="emit('select', task.id)">
    <span :class="['chain-status-icon', tone]" aria-hidden="true">
      <Icon v-if="status === 'done' || status === 'completed'" name="check" :size="12" />
      <Icon v-else-if="status === 'failed'" name="close" :size="12" />
      <Icon v-else-if="tone === 'warn'" name="alert" :size="12" />
      <Icon v-else-if="status === 'stopped' || status === 'cancelled' || status === 'sealed'" name="stop" :size="10" />
      <span v-else class="status-core"></span>
    </span>
    <span class="chain-item-content">
      <span class="title" :class="statusHeading?['state',tone]:[]">{{ statusHeading ? label : name }} <small v-if="activity?.tag" class="row-tag">#{{activity.tag}}</small></span>
      <span v-if="note" class="chain-item-note" :title="note.kind + '：' + note.text"><span>{{ note.kind }}：</span>{{ note.text }}</span>
      <span v-if="!statusHeading||current||at&&!hideTime" class="chain-item-meta">
        <span v-if="!statusHeading" :class="['state', tone]">{{ label }}</span>
        <span v-if="current" class="current-label">当前查看</span>
        <time v-if="at&&!hideTime" :datetime="new Date(at.value).toISOString()">{{ at.label }} {{ shortTime(at.value) }}</time>
      </span>
    </span>
    <Icon v-if="selectable" name="right" :size="13" class="chain-item-chevron" />
  </button>
</template>

<style scoped>
.chain-item { display: grid; grid-template-columns: 18px minmax(0, 1fr) 13px; align-items: start; column-gap: 9px; width: 100%; min-width: 0; min-height: 40px; height: auto; padding: 8px 7px; border: 1px solid transparent; border-radius: 8px; background: transparent; color: var(--text); text-align: left; white-space: normal; font-weight: 400; line-height: 1.4; }
.chain-item:hover:not(:disabled) { background: var(--surface-2); border-color: var(--border); }
.chain-item.current { border-color: color-mix(in srgb, var(--accent) 30%, var(--border)); background: var(--accent-softer, var(--accent-soft)); }
.chain-item:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.chain-status-icon { display: grid; place-items: center; width: 17px; height: 17px; margin-top: 1px; border: 1px solid var(--border-strong); border-radius: 50%; color: var(--muted); background: var(--surface-2); }
.chain-status-icon.ok { color: var(--ok); background: var(--ok-soft); border-color: color-mix(in srgb, var(--ok) 24%, var(--border)); }
.chain-status-icon.info { color: var(--accent-text); background: var(--accent-soft); border-color: color-mix(in srgb, var(--accent) 40%, var(--border)); }
.chain-status-icon.warn { color: var(--warn); background: var(--warn-soft); border-color: color-mix(in srgb, var(--warn) 26%, var(--border)); }
.chain-status-icon.danger { color: var(--danger); background: var(--danger-soft, var(--surface-2)); border-color: color-mix(in srgb, var(--danger) 26%, var(--border)); }
.status-core { width: 5px; height: 5px; background: currentColor; border-radius: 50%; }
.chain-item-content { display: grid; min-width: 0; gap: 3px; }
.title { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; min-width: 0; overflow-wrap: anywhere; color: var(--text); font-weight: 500; font-size: 13px; }
.chain-item.current .title { font-weight: 600; }
.chain-item.static { opacity:1;cursor:default; }
.chain-item.static:disabled { opacity:1; color:var(--text); }
.row-tag {font-size:11px;font-weight:400;color:var(--accent-text)}
.chain-item-note { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: anywhere; color: var(--text-2); font-size: 12px; line-height: 1.42; }
.chain-item-note > span { color: var(--muted); }
.chain-item-meta { display: flex; flex-wrap: wrap; align-items: baseline; min-width: 0; gap: 2px 8px; color: var(--muted); font-size: 11px; line-height: 1.4; font-variant-numeric: tabular-nums; }
.chain-item-meta > * { min-width: 0; overflow-wrap: anywhere; }
.state { font-weight: 500; color: var(--text-2); }
.state.ok { color: var(--ok); }
.state.info, .current-label { color: var(--accent-text); }
.state.warn { color: var(--warn); }
.state.danger { color: var(--danger); }
.chain-item-chevron { align-self: center; color: var(--faint); }
@container task-chain (max-width: 460px) {
  .chain-item { grid-template-columns: 16px minmax(0, 1fr) 11px; column-gap: 7px; padding: 7px 6px; }
  .chain-status-icon { width: 16px; height: 16px; }
  .title { font-size: 13px; }
}
</style>
