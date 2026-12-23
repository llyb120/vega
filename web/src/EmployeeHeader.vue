<script setup vapor>
import { onBeforeUnmount, ref, watch } from "vue";
import Icon from "./Icon.vue";
import EmployeeAvatar from "./EmployeeAvatar.vue";
const props = defineProps({
  employee: Object,
  status: String,
  tone: String,
  tabs: Array,
  tab: String,
  counts: Object,
  deleting: Boolean,
  /** Some task is running right now: the avatar plays its working animation. */
  working: Boolean,
  showWork: Boolean,
  workOpen: Boolean,
  workCount: Number,
});
const emit = defineEmits(["tab", "copy", "delete", "toggle-work", "menu"]);
const menu = ref(null);
const nav = ref(null);
// Owner tabs can appear after the profile loads, beyond the right edge on phones.
watch([nav, () => props.tab, () => props.tabs?.length], () => {
  const bar = nav.value, active = bar?.querySelector('[aria-current="page"]');
  if (!active || bar.scrollWidth <= bar.clientWidth) return;
  const tab = active.getBoundingClientRect(), frame = bar.getBoundingClientRect();
  if (tab.left < frame.left || tab.right > frame.right)
    bar.scrollLeft += tab.left - frame.left - (frame.width - tab.width) / 2;
}, { flush: "post" });
const icons = { chat: "chat", tasks: "tasks", schedule: "calendar", browser: "globe", memories: "memory", capabilities: "zap", settings: "settings", experience: "clock", sharing: "users" };
function close(target) { if (target?.value) target.value.open = false; }
function onDocPointerDown(event) {
  if (menu.value?.open && !menu.value.contains(event.target)) {
    menu.value.open = false;
  }
}
function onDocKeydown(event) {
  if (event.key === "Escape" && menu.value?.open) {
    event.preventDefault();
    menu.value.open = false;
    menu.value.querySelector("summary")?.focus?.();
  }
}
function detachMenuListeners() {
  document.removeEventListener("pointerdown", onDocPointerDown, true);
  window.removeEventListener("keydown", onDocKeydown, true);
}
function onMenuToggle(event) {
  if (event.target?.open) {
    document.addEventListener("pointerdown", onDocPointerDown, true);
    window.addEventListener("keydown", onDocKeydown, true);
  } else {
    detachMenuListeners();
  }
}
onBeforeUnmount(detachMenuListeners);
</script>
<template>
  <header class="employee-header">
    <div class="identity">
      <button type="button" class="icon header-menu" data-nav-trigger aria-label="打开导航" @click="emit('menu')"><Icon name="menu" /></button>
      <span class="identity-avatar" aria-hidden="true"><EmployeeAvatar :employee-id="employee.id" :name="employee.name" :avatar="employee.avatar" :animate="working" /></span>
      <div class="identity-text">
        <h2 class="truncate">{{ employee.name || "加载中…" }}</h2>
        <span :class="['identity-status', tone]" :title="employee.instruction || '把目标交给我，任务由我安排。'"><span class="dot" :class="[tone, { pulse: tone === 'info' }]" aria-hidden="true"></span>{{ status }}</span>
      </div>
    </div>
    <nav ref="nav" class="employee-tabs" aria-label="热心市民工作区">
      <button v-for="[id, label] in tabs" :key="id" type="button" :class="{ selected: tab === id }" :aria-current="tab === id ? 'page' : undefined" @click="emit('tab', id)">
        <Icon :name="icons[id]" :size="16" /><span>{{ label }}</span><span v-if="counts?.[id]" :class="['count', id === 'tasks' && counts.attention ? 'warn' : '']">{{ counts[id] }}</span>
      </button>
    </nav>
    <div class="header-actions">
      <button v-if="showWork" type="button" class="ghost work-toggle" :aria-pressed="workOpen" :title="workOpen ? '收起工作面板' : '展开工作面板'" @click="emit('toggle-work')"><Icon name="panel" :size="16" /><span class="work-label">工作面板</span><span v-if="workCount" class="count warn">{{ workCount }}</span></button>
      <details v-if="employee.canManage" ref="menu" class="popover" @toggle="onMenuToggle" @keydown.escape.prevent="close(menu)">
        <summary class="icon-summary" aria-label="热心市民的更多操作" title="更多"><Icon name="more" /></summary>
        <div class="popover-panel" role="menu">
          <div class="popover-meta" :title="employee.instruction || '把目标交给我，任务由我安排。'">
            <p class="popover-meta-text">{{ employee.instruction || '把目标交给我，任务由我安排。' }}</p>
          </div>
          <button type="button" role="menuitem" @click="close(menu); emit('copy')"><Icon name="copy" :size="16" /><span>复制给他人</span></button>
          <button type="button" role="menuitem" @click="close(menu); emit('tab', 'settings')"><Icon name="settings" :size="16" /><span>热心市民设置</span></button>
          <button type="button" role="menuitem" class="danger-item" :disabled="deleting" @click="close(menu); emit('delete')"><Icon name="trash" :size="16" /><span>{{ deleting ? '正在删除…' : '删除热心市民' }}</span></button>
        </div>
      </details>
    </div>
  </header>
</template>
<style scoped>
.employee-header { display: flex; align-items: center; gap: 4px 16px; flex: none; min-height: 56px; padding: 0 12px 0 16px; border-bottom: 1px solid var(--border); background: var(--titlebar-bg, var(--surface)); }
.identity { display: flex; align-items: center; gap: 10px; flex: 0 1 auto; min-width: 0; max-width: 420px; }
.header-menu { display: none; margin-left: -6px; }
.identity-avatar { display: grid; place-items: center; flex: none; width: 36px; height: 36px; overflow: hidden; border-radius: 10px; background: var(--accent-soft); color: var(--accent-text); font-size: 15px; font-weight: 600; }
.identity-text { display: grid; min-width: 0; }
.identity-text h2 { font-size: 15px; line-height: 1.3; }
.identity-status { display: flex; align-items: center; gap: 6px; overflow: hidden; color: var(--muted); font-size: 12px; white-space: nowrap; text-overflow: ellipsis; }
.identity-status.warn { color: var(--warn); }
.identity-status.info { color: var(--accent-text); }
.employee-tabs { display: flex; align-self: stretch; flex: 1; min-width: 0; gap: 2px; overflow-x: auto; scrollbar-width: none; }
.employee-tabs::-webkit-scrollbar { display: none; }
.employee-tabs button { position: relative; gap: 6px; height: auto; min-height: 0; padding: 0 10px; border: 0; border-radius: 0; background: transparent; color: var(--text-2); font-weight: 500; }
.employee-tabs button:hover:not(:disabled) { background: transparent; color: var(--text); }
.employee-tabs button .icon-svg { color: var(--muted); }
.employee-tabs button.selected { color: var(--text); }
.employee-tabs button.selected .icon-svg { color: var(--accent); }
.employee-tabs button.selected::after { content: ""; position: absolute; left: 8px; right: 8px; bottom: -1px; height: 2px; border-radius: 2px 2px 0 0; background: var(--accent); box-shadow: var(--tab-glow, none); }
.header-actions { display: flex; align-items: center; gap: 4px; flex: none; }
.popover { position: relative; }
.popover[open] > summary { background: var(--surface-3); }
.icon-summary { display: grid; place-items: center; width: 32px; height: 32px; border-radius: var(--r-md); color: var(--text-2); list-style: none; }
.icon-summary::-webkit-details-marker { display: none; }
.icon-summary:hover { background: var(--surface-3); }
.popover-panel { position: absolute; top: calc(100% + 6px); right: 0; z-index: 30; display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; width: 280px; max-height: calc(100vh - 80px); overflow-y: auto; padding: 6px; box-sizing: border-box; border: 1px solid var(--border-light, var(--border)); border-radius: var(--r-lg); background: var(--bg-float, var(--surface)); box-shadow: var(--sh-lg), var(--inset-hi, 0 0 0 transparent); animation: rise-in .14s ease; }
.popover-meta { min-width: 0; padding: 6px 8px 8px; margin-bottom: 2px; border-bottom: 1px solid var(--border); }
.popover-meta-text { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; line-clamp: 4; overflow: hidden; margin: 0; color: var(--text-2); font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; word-break: break-word; }
.popover-panel button { justify-content: flex-start; gap: 10px; width: 100%; height: auto; min-height: 36px; padding: 6px 8px; border: 0; background: transparent; font-weight: 400; text-align: left; white-space: normal; }
.popover-panel button:hover:not(:disabled) { background: var(--surface-2); }
.popover-panel button > span { display: grid; flex: 1; }
.popover-panel button small { color: var(--muted); font-size: 11px; }
.popover-panel .icon-svg { color: var(--muted); }
.danger-item, .danger-item .icon-svg { color: var(--danger) !important; }
.danger-item:hover:not(:disabled) { background: var(--danger-soft) !important; }
.work-toggle { gap: 6px; padding: 0 8px; color: var(--text-2); }
.work-toggle[aria-pressed="true"] { background: var(--accent-soft); color: var(--accent-text); }
@media (max-width: 1099px) {
  .employee-header { display: grid; grid-template-columns: minmax(0, 1fr) auto; padding: 8px 12px 0; }
  .identity { max-width: none; }
  .employee-tabs { grid-column: 1 / -1; grid-row: 2; height: 40px; margin: 0 -4px; }
}
@media (max-width: 767px) {
  .employee-header { gap: 0 8px; padding: 6px 8px 0 12px; }
  .header-menu { display: inline-flex; }
  .identity-avatar { width: 32px; height: 32px; border-radius: 9px; }
  .work-toggle { display: none; }
  .employee-tabs { height: 44px; margin: 0 -8px 0 -12px; padding: 0 4px; }
  .employee-tabs button { padding: 0 10px; }
  .employee-tabs button .icon-svg { display: none; }
  .popover-panel { width: min(300px, calc(100vw - 24px)); }
  .icon-summary { width: 40px; height: 40px; }
}
</style>
