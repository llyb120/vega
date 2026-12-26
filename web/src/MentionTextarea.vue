<script setup vapor>
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import {
  DEFAULT_SLASH_COMMANDS,
  caretOffset,
  clampMenuLeft,
  filterCommands,
  filterMembers,
  filterTasks,
  hasActionModifier,
  insertCommand,
  insertMention,
  isImeEvent,
  mentionQuery,
  moveActive,
  removeRange,
  slashCommandQuery,
  taskHashQuery,
} from "./mention.js";
import { withMention } from "./long-press.js";
import { shortTime, taskLabel, taskTone } from "./task-status.js";
import { taskDisplayTitle } from "./conversation.js";
// A textarea with an @member picker, #task reference picker, and /command picker.
// Keys the active picker does not use are re-emitted as `keydown` (e.g. plain Enter to send).
const props = defineProps({
  modelValue: String,
  members: { type: Array, default: () => [] },
  tasks: { type: Array, default: () => [] },
  commands: { type: [Array, Boolean], default: undefined },
  rows: [Number, String],
  maxlength: [Number, String],
  placeholder: String,
  disabled: Boolean,
  autoGrow: { type: Boolean, default: false },
  ariaLabel: String,
});
const emit = defineEmits(["update:modelValue", "keydown", "pick-task", "pick-command"]);
const wrapEl = ref(null), box = ref(null), menuEl = ref(null);
const trigger = ref(null), active = ref(0), position = ref({ top: 0, left: 0 }), menuLeft = ref(0);

const supportsFieldSizing = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");
const effectiveCommands = computed(() => {
  if (props.commands === false) return [];
  if (Array.isArray(props.commands)) return props.commands;
  return DEFAULT_SLASH_COMMANDS;
});
const items = computed(() => {
  if (!trigger.value) return [];
  if (trigger.value.kind === "task") return filterTasks(props.tasks, trigger.value.query);
  if (trigger.value.kind === "command") return filterCommands(effectiveCommands.value, trigger.value.query);
  return filterMembers(props.members, trigger.value.query);
});
const open = computed(() => !!trigger.value);
const listId = "mention-" + Math.random().toString(36).slice(2);

let growFrame = 0;
function applyGrow() {
  growFrame = 0;
  const el = box.value;
  if (!el || !props.autoGrow || supportsFieldSizing) return;
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 200) + "px";
}
function scheduleGrow() {
  if (!props.autoGrow || supportsFieldSizing) return;
  if (growFrame) return;
  if (typeof requestAnimationFrame === "function") growFrame = requestAnimationFrame(applyGrow);
  else void nextTick(applyGrow);
}
watch(() => props.modelValue, () => {
  if (!supportsFieldSizing && props.autoGrow) scheduleGrow();
}, { immediate: true });

function updateMenuLeft() {
  const containerWidth = wrapEl.value?.clientWidth || box.value?.clientWidth || 0;
  const menuWidth = menuEl.value?.offsetWidth || (trigger.value?.kind === "task" ? 280 : 220);
  menuLeft.value = clampMenuLeft(position.value.left, containerWidth, menuWidth);
}

watch(open, (isOpen) => {
  if (isOpen) {
    document.addEventListener("pointerdown", onOutsidePointerDown, true);
    void nextTick(updateMenuLeft);
  } else {
    document.removeEventListener("pointerdown", onOutsidePointerDown, true);
  }
});

watch(items, (list) => {
  if (!list.length) active.value = -1;
  else if (active.value < 0 || active.value >= list.length) active.value = 0;
  if (open.value) void nextTick(updateMenuLeft);
});

function scrollActiveIntoView() {
  if (!open.value || active.value < 0) return;
  void nextTick(() => {
    const row = menuEl.value?.querySelector(`[data-option-index="${active.value}"]`);
    row?.scrollIntoView?.({ block: "nearest" });
  });
}

let composing = false;
let compositionGuardUntil = 0;
const COMPOSITION_GUARD_MS = 50;

function onCompositionStart() {
  composing = true;
}
function onCompositionEnd() {
  composing = false;
  compositionGuardUntil = Date.now() + COMPOSITION_GUARD_MS;
  refresh();
}

function refresh() {
  const el = box.value;
  if (!el) return;
  if (el.selectionStart !== el.selectionEnd) { trigger.value = null; return; }
  const caret = el.selectionStart;
  const at = props.members.length ? mentionQuery(el.value, caret) : null;
  const hash = props.tasks.length ? taskHashQuery(el.value, caret) : null;
  const slash = effectiveCommands.value.length ? slashCommandQuery(el.value, caret) : null;
  const candidates = [];
  if (at) candidates.push({ kind: "mention", ...at });
  if (hash) candidates.push({ kind: "task", ...hash });
  if (slash) candidates.push({ kind: "command", ...slash });
  if (!candidates.length) { trigger.value = null; return; }
  candidates.sort((a, b) => b.start - a.start);
  const next = candidates[0];
  const prev = trigger.value;
  const anchorChanged = !prev || prev.kind !== next.kind || prev.start !== next.start;
  trigger.value = next;
  active.value = items.value.length ? 0 : -1;
  if (anchorChanged) {
    position.value = caretOffset(el, next.start);
    updateMenuLeft();
    void nextTick(updateMenuLeft);
  }
}
function input(event) {
  emit("update:modelValue", event.target.value);
  if (composing || event.isComposing) return;
  refresh();
}
function pick(item) {
  if (!item || !trigger.value) return;
  const el = box.value;
  if (trigger.value.kind === "task") {
    const next = removeRange(el.value, trigger.value.start, el.selectionStart);
    emit("update:modelValue", next.text);
    emit("pick-task", item);
    trigger.value = null;
    void nextTick(() => { el.value = next.text; el.focus(); el.setSelectionRange(next.caret, next.caret); });
    return;
  }
  if (trigger.value.kind === "command") {
    const next = item.runOnly
      ? removeRange(el.value, trigger.value.start, el.selectionStart)
      : insertCommand(el.value, trigger.value.start, el.selectionStart, item);
    emit("update:modelValue", next.text);
    emit("pick-command", item);
    trigger.value = null;
    void nextTick(() => { el.value = next.text; el.focus(); el.setSelectionRange(next.caret, next.caret); });
    return;
  }
  const next = insertMention(el.value, trigger.value.start, el.selectionStart, item.name);
  emit("update:modelValue", next.text);
  trigger.value = null;
  void nextTick(() => { el.value = next.text; el.focus(); el.setSelectionRange(next.caret, next.caret); });
}
function keydown(event) {
  if (composing || isImeEvent(event, compositionGuardUntil)) return;
  const hasModifier = hasActionModifier(event);
  if (!open.value || hasModifier) {
    if (event.key === "Enter" && hasModifier) return;
    emit("keydown", event);
    return;
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    if (!items.value.length) return;
    event.preventDefault();
    active.value = moveActive(items.value.length, active.value, event.key === "ArrowDown" ? 1 : -1);
    scrollActiveIntoView();
  } else if ((event.key === "Enter" || event.key === "Tab") && items.value.length && active.value >= 0) {
    event.preventDefault();
    pick(items.value[active.value]);
  } else if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    trigger.value = null;
  } else {
    if (event.key === "Enter" && !items.value.length) trigger.value = null;
    emit("keydown", event);
  }
}

// Pointer interaction handling: prevents touch-scrolling inside the popup from closing it prematurely.
let interactingMenu = false;
let menuPointerTimer = null;
let touchStartY = 0;
let touchStartIndex = -1;

function markMenuInteracting() {
  interactingMenu = true;
  clearTimeout(menuPointerTimer);
  menuPointerTimer = setTimeout(() => { interactingMenu = false; }, 400);
}
function onMenuPointerDown() {
  markMenuInteracting();
}
function onOptionPointerDown(event, item, index) {
  markMenuInteracting();
  if (event.pointerType === "touch") {
    touchStartY = event.clientY;
    touchStartIndex = index;
    return;
  }
  if (event.button !== 0) return;
  event.preventDefault();
  pick(item);
}
function onOptionPointerUp(event, item, index) {
  if (event.pointerType !== "touch") return;
  const moved = Math.abs(event.clientY - touchStartY);
  const same = touchStartIndex === index;
  touchStartIndex = -1;
  if (same && moved < 10) {
    event.preventDefault();
    pick(item);
  }
}
function onBlur() {
  if (interactingMenu) return;
  trigger.value = null;
}
function onOutsidePointerDown(event) {
  if (!open.value) return;
  if (wrapEl.value && wrapEl.value.contains(event.target)) return;
  interactingMenu = false;
  trigger.value = null;
}

/** Insert "@name " at the caret (when the box has focus) or at the end, then focus it. */
function mentionMember(name) {
  const el = box.value;
  if (!el) return;
  const focused = document.activeElement === el;
  const next = withMention(el.value, name, focused ? el.selectionStart : el.value.length, focused ? el.selectionEnd : el.value.length);
  emit("update:modelValue", next.text);
  void nextTick(() => { el.value = next.text; el.focus(); el.setSelectionRange(next.caret, next.caret); });
}

onBeforeUnmount(() => {
  if (growFrame && typeof cancelAnimationFrame === "function") cancelAnimationFrame(growFrame);
  clearTimeout(menuPointerTimer);
  document.removeEventListener("pointerdown", onOutsidePointerDown, true);
});

defineExpose({ focus: () => box.value?.focus(), mention: mentionMember });
</script>
<template>
  <div ref="wrapEl" class="mention-wrap">
    <textarea ref="box" class="chat-draft" :class="{ 'auto-grow': autoGrow }" :value="modelValue" :rows="rows" :maxlength="maxlength" :placeholder="placeholder" :disabled="disabled" :aria-label="ariaLabel"
      role="combobox" aria-autocomplete="list" :aria-expanded="open" :aria-controls="listId" :aria-activedescendant="open && items.length && active >= 0 ? listId + '-' + active : undefined"
      @input="input" @compositionstart="onCompositionStart" @compositionend="onCompositionEnd" @keydown="keydown" @click="refresh" @blur="onBlur"></textarea>
    <ul v-if="open" :id="listId" ref="menuEl" class="mention-menu" :class="{ 'task-menu': trigger?.kind === 'task', 'command-menu': trigger?.kind === 'command' }" role="listbox" :style="{ bottom: 'calc(100% + 4px)', left: menuLeft + 'px' }" @pointerdown.stop="onMenuPointerDown">
      <li v-if="!items.length" class="mention-empty" role="status" aria-live="polite">无匹配项</li>
      <template v-else-if="trigger?.kind === 'task'">
        <li v-for="(t, index) in items" :id="listId + '-' + index" :key="t.id" :data-option-index="index" role="option" :aria-selected="index === active"
          :class="{ active: index === active }" :title="t.text" @pointerdown="onOptionPointerDown($event, t, index)" @pointerup="onOptionPointerUp($event, t, index)" @mouseenter="active = index">
          <div class="task-option-head">
            <span :class="['dot', taskTone(t.status)]" aria-hidden="true"></span>
            <span v-if="t.chainSeq" class="seq-tag">#{{ t.chainSeq }}</span>
            <strong class="truncate">{{ taskDisplayTitle(t) || t.id }}</strong>
          </div>
          <span v-if="t.progress?.length" class="task-option-note truncate">{{ t.progress.at(-1).text }}</span>
          <small>{{ taskLabel(t.status) }}<template v-if="t.employeeName"> · {{ t.employeeName }}</template><template v-if="t.createdAt"> · {{ shortTime(t.createdAt) }}</template></small>
        </li>
      </template>
      <template v-else-if="trigger?.kind === 'command'">
        <li v-for="(cmd, index) in items" :id="listId + '-' + index" :key="cmd.id || cmd.command || cmd.name" :data-option-index="index" role="option" :aria-selected="index === active"
          :class="{ active: index === active }" @pointerdown="onOptionPointerDown($event, cmd, index)" @pointerup="onOptionPointerUp($event, cmd, index)" @mouseenter="active = index">
          <div class="cmd-option-head">
            <strong class="mono">{{ cmd.label || cmd.command || ('/' + cmd.name) }}</strong>
            <span v-if="cmd.badge" class="seq-tag">{{ cmd.badge }}</span>
          </div>
          <small v-if="cmd.description || cmd.hint">{{ cmd.description || cmd.hint }}</small>
        </li>
      </template>
      <template v-else>
        <li v-for="(m, index) in items" :id="listId + '-' + index" :key="m.id" :data-option-index="index" role="option" :aria-selected="index === active"
          :class="{ active: index === active }" @pointerdown="onOptionPointerDown($event, m, index)" @pointerup="onOptionPointerUp($event, m, index)" @mouseenter="active = index">
          <strong>@{{ m.name }}</strong>
          <small v-if="m.hint">{{ m.hint }}</small>
        </li>
      </template>
    </ul>
  </div>
</template>
<style scoped>
.mention-wrap { position: relative; display: grid; }
.chat-draft.auto-grow { field-sizing: content; max-height: min(200px, 30dvh); overflow-y: auto; }
.mention-menu { position: absolute; z-index: 30; min-width: 200px; max-width: min(340px, 100%); max-height: 280px; overflow-y: auto; overscroll-behavior: contain; margin: 0; padding: 4px; list-style: none; background: var(--bg-float, var(--surface, #fff)); border: 1px solid var(--border-light, var(--border)); border-radius: var(--menu-radius, 8px); box-shadow: var(--card-shadow, 0 6px 20px rgba(0, 0, 0, .12)); }
.mention-menu.task-menu { min-width: 260px; max-width: min(420px, 85vw, 100%); }
.mention-menu.command-menu { min-width: 240px; max-width: min(360px, 85vw, 100%); }
.mention-menu li { display: grid; gap: 2px; padding: 6px 8px; border-radius: 6px; cursor: pointer; }
.mention-menu li.active { background: var(--accent-softer); }
.mention-menu li.mention-empty { padding: 8px 10px; color: var(--muted); font-size: 12px; cursor: default; text-align: center; }
.mention-menu strong { font-weight: 500; font-size: 13px; }
.mention-menu small { color: var(--muted); font-size: 11px; font-weight: 400; }
.task-option-head, .cmd-option-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
.task-option-note { color: var(--text-2); font-size: 11.5px; line-height: 1.4; }
.seq-tag { flex: none; padding: 0 5px; border-radius: 999px; background: var(--surface-2); color: var(--text-2); font-size: 10.5px; font-weight: 600; font-variant-numeric: tabular-nums; }
@media (max-width: 767px) {
  .mention-wrap .mention-menu { width: 100%; min-width: 0; max-width: 100%; max-height: min(260px, calc(var(--app-height, 100dvh) * .42)); }
  .mention-menu li { min-height: 44px; align-content: center; grid-template-columns: minmax(0, 1fr); overflow-wrap: anywhere; }
  .mention-menu strong { font-size: 14px; }
  .mention-menu small { font-size: 12px; }
}
</style>
