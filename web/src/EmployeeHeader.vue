<script setup vapor>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import Icon from "./Icon.vue";
import TabCount from "./TabCount.vue";
import EmployeeAvatar from "./EmployeeAvatar.vue";
const props = defineProps({
  employee: Object,
  active: { type: Boolean, default: true },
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
const sheet = ref(null);
// Keep chat, tasks and matter intent within reach on mobile. A fourth
// slot follows another active workspace; legacy callers without intent keep the old layout.
const shortcuts = computed(() => {
  const ids = props.tabs.map(([id]) => id);
  if (ids.length <= 3) return ids;
  if (ids.includes("intent")) {
    const pinned = ids.filter(id => ["chat", "tasks", "intent"].includes(id));
    return ids.includes(props.tab) && !pinned.includes(props.tab) ? [...pinned, props.tab] : pinned;
  }
  const pinned = ids.slice(0, 2);
  return [...pinned, ids.includes(props.tab) && !pinned.includes(props.tab) ? props.tab : ids[2]];
});
const extraTabs = computed(() => props.tabs.filter(([id]) => !["chat","tasks","intent"].includes(id)));
function openSheet() {
  if (sheet.value?.open) return;
  sheet.value?.showModal();
}
function closeSheet() {
  if (sheet.value?.open) sheet.value.close();
}
// The workspace stays mounted when navigating away. A hidden modal would leave the page inert.
watch([() => props.active, () => props.employee.id, () => props.tab], resetMenus);

const nav = ref(null);
// Owner tabs can appear after the profile loads, beyond the right edge on phones.
watch([nav, () => props.tab, () => props.tabs?.length], () => {
  const bar = nav.value, active = bar?.querySelector('[aria-current="page"]');
  if (!active || bar.scrollWidth <= bar.clientWidth) return;
  const tab = active.getBoundingClientRect(), frame = bar.getBoundingClientRect();
  if (tab.left < frame.left || tab.right > frame.right)
    bar.scrollLeft += tab.left - frame.left - (frame.width - tab.width) / 2;
}, { flush: "post" });
const icons = { chat: "chat", tasks: "tasks", intent: "layers", schedule: "calendar", browser: "globe", memories: "memory", capabilities: "zap", settings: "settings", experience: "clock", sharing: "users" };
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
const phone = window.matchMedia("(max-width: 767px)");
function resetMenus() {
  closeSheet();
  close(menu);
}
phone.addEventListener("change", resetMenus);
onBeforeUnmount(() => {
  phone.removeEventListener("change", resetMenus);
  detachMenuListeners();
});
</script>
<template>
  <header class="employee-header" :class="{'matter-mode':tab==='intent'}">
    <div class="identity">
      <button type="button" class="icon header-menu" data-nav-trigger aria-label="打开导航" @click="emit('menu')"><Icon name="menu" /></button>
      <span class="identity-avatar" aria-hidden="true"><EmployeeAvatar :employee-id="employee.id" :name="employee.name" :avatar="employee.avatar" :animate="working" /></span>
      <div class="identity-text">
        <h2 class="truncate">{{ employee.name || "加载中…" }}</h2>
        <span :class="['identity-status', tone]" :title="employee.instruction || '把目标交给我，任务由我安排。'"><span class="dot" :class="[tone, { pulse: tone === 'info' }]" aria-hidden="true"></span>{{ status }}</span>
      </div>
    </div>
    <nav ref="nav" class="employee-tabs" aria-label="热心市民工作区">
      <button v-for="[id, label] in tabs" :key="id" type="button" :class="{ selected: tab === id, secondary: !shortcuts.includes(id) }" :aria-current="tab === id ? 'page' : undefined" @click="emit('tab', id)">
        <Icon :name="icons[id]" :size="16" /><span class="tab-name">{{ label }}</span><TabCount v-if="counts?.[id]" :value="counts[id]" :class="['count', id === 'tasks' && counts.attention ? 'warn' : '']" />
      </button>
      <button v-if="tabs.length > 3 || employee.canManage" type="button" class="more-tabs" aria-haspopup="dialog" aria-label="更多工作区和操作" @click="openSheet">
        <span>更多</span><Icon name="down" :size="14" />
      </button>
    </nav>
    <div class="header-actions">
      <button v-if="showWork" type="button" class="ghost work-toggle" :aria-pressed="workOpen" :aria-label="workOpen ? '收起工作面板' : '展开工作面板'" :title="workOpen ? '收起工作面板' : '展开工作面板'" @click="emit('toggle-work')"><Icon name="panel" :size="16" /><span class="work-label">工作面板</span><span v-if="workCount" class="count warn">{{ workCount }}</span></button>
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
    <dialog ref="sheet" class="workspace-sheet" aria-label="更多工作区和操作" @click.self="closeSheet" @keydown.esc.stop>
      <div class="sheet-inner">
        <div class="sheet-head">
          <h3 class="truncate">{{ employee.name }}的工作区</h3>
          <button type="button" class="icon" aria-label="关闭更多工作区" @click="closeSheet"><Icon name="close" /></button>
        </div>
        <div class="sheet-grid">
          <button v-for="[id, label] in extraTabs" :key="id" type="button" :aria-current="tab === id ? 'page' : undefined" @click="closeSheet(); emit('tab', id)">
            <Icon :name="icons[id]" :size="18" />
            <span>{{ label }}</span>
            <TabCount v-if="counts?.[id]" :value="counts[id]" class="count" />
          </button>
        </div>
        <div v-if="employee.canManage" class="sheet-actions">
          <p class="popover-meta-text">{{ employee.instruction || '把目标交给我，任务由我安排。' }}</p>
          <button type="button" class="ghost" @click="closeSheet(); emit('copy')"><Icon name="copy" :size="17" />复制给他人</button>
          <button type="button" class="ghost danger-item" :disabled="deleting" @click="closeSheet(); emit('delete')"><Icon name="trash" :size="17" />{{ deleting ? '正在删除…' : '删除热心市民' }}</button>
        </div>
      </div>
    </dialog>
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
.employee-tabs .more-tabs { display: none; }
/* Matter owns a centered identity. Keep the navigation, not a second profile. */
.matter-mode .identity-avatar,.matter-mode .identity-text{display:none}
.workspace-sheet { position: fixed; inset: auto 0 0; width: min(100%, 540px); max-width: 100%; max-height: min(90dvh, calc(var(--app-height, 100dvh) - 16px)); margin: 0 auto; padding: 0; border: 0; border-radius: 20px 20px 0 0; background: var(--bg-float, var(--surface)); color: var(--text); box-shadow: var(--sh-lg); overscroll-behavior: contain; }
.workspace-sheet::backdrop { background: rgb(12 20 38 / 38%); }
.sheet-inner { padding: 4px 16px max(12px, env(safe-area-inset-bottom, 0px)); }
.sheet-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 48px; }
.sheet-head h3 { font-size: 15px; }
.sheet-head .icon { flex: none; width: 44px; min-height: 44px; margin-right: -8px; }
.sheet-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
.sheet-grid button { justify-content: flex-start; gap: 8px; min-height: 46px; padding: 0 10px; border: 0; border-radius: var(--mobile-radius); background: var(--surface-2); font-size: 13px; }
.sheet-grid .icon-svg { color: var(--accent-text); }
.sheet-grid button:last-child:nth-child(odd) { grid-column: 1 / -1; }
.sheet-grid .count { margin-left: auto; }
.sheet-grid [aria-current] { color: var(--accent-text); background: var(--accent-soft); box-shadow: inset 0 0 0 1px var(--accent); }
.sheet-actions { display: grid; margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--border); }
.sheet-actions .popover-meta-text { margin: 0 4px 8px; }
.sheet-actions button { justify-content: flex-start; gap: 8px; min-height: 42px; padding: 0 4px; font-size: 13px; }
@media (max-width: 1099px) {
  .employee-header { display: grid; grid-template-columns: minmax(0, 1fr) auto; padding: 8px 12px 0; }
  .identity { max-width: none; }
  .employee-tabs { grid-column: 1 / -1; grid-row: 2; height: 40px; margin: 0 -4px; }
  .employee-header.matter-mode{grid-template-columns:minmax(0,1fr) auto;padding-top:0}
  .matter-mode .identity{display:none}
  .matter-mode .employee-tabs{grid-column:1;grid-row:1}
  .matter-mode .header-actions{grid-column:2;grid-row:1}
}
@media (max-width: 767px) {
  .employee-header { min-height: 0; gap: 0 6px; padding: 2px var(--mobile-gutter) 0; }
  .header-menu { display: inline-flex; flex: none; width: 40px; min-height: 44px; margin-left: -8px; }
  .identity { gap: 6px; }
  .identity-avatar { width: 32px; height: 32px; border-radius: var(--mobile-radius); }
  .identity-text { grid-template-columns: minmax(0, 1fr); }
  .identity-status { gap: 4px; font-size: 11px; line-height: 1.35; }
  .identity-status .dot { width: 6px; height: 6px; }
  .header-actions .popover, .work-toggle .count, .employee-tabs .secondary { display: none; }
  .work-toggle { min-height: 44px; gap: 4px; padding: 0 8px; border-block: 6px solid transparent; border-inline: 0; border-radius: 10px / 14px; background-clip: padding-box; font-size: 12px; }
  .work-toggle:hover:not(:disabled), .work-toggle[aria-pressed="true"] { background-clip: padding-box; }
  .employee-tabs { height: var(--mobile-control); margin: 0 -6px; padding: 0; gap: 0; }
  .employee-tabs button { min-width: 0; flex: 1 1 0; gap: 3px; padding: 0 2px; font-size: 13px; }
  .employee-tabs .count, .sheet-grid .count { height: 16px; min-width: 16px; padding-inline: 4px; font-size: 10px; font-variant-numeric: tabular-nums; }
  .employee-tabs button:has(.tab-name):nth-child(n+3) { flex-grow: 1.25; }
  .employee-tabs button .icon-svg { display: none; }
  .employee-tabs button .tab-name { overflow: hidden; text-overflow: ellipsis; }
  .employee-tabs button.selected { font-weight: 650; color: var(--accent-text); }
  .employee-tabs button.selected::after { bottom: 0; left: 50%; transform: translateX(-50%); width: 32px; height: 2px; border-radius: 2px; }
  .employee-tabs .more-tabs { display: inline-flex; flex-grow: .8; }
  .employee-tabs .more-tabs .icon-svg { display: block; color: currentColor; }
  .employee-header.matter-mode{grid-template-columns:34px minmax(0,1fr);gap:0;padding:0 var(--mobile-gutter)}
  .matter-mode .identity{display:flex}
  .matter-mode .employee-tabs{grid-column:2;grid-row:1;margin:0;min-width:0}
  .matter-mode .header-actions{display:none}
}
</style>
