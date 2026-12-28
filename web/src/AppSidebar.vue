<script setup vapor>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import Icon from "./Icon.vue";
import EmployeeAvatar from "./EmployeeAvatar.vue";
import GroupAvatar from "./GroupAvatar.vue";
import UserAvatar from "./UserAvatar.vue";
import ThemeSwitch from "./ThemeSwitch.vue";
import { notificationPermission, notificationsActive, notificationSupported, toggleBrowserNotifications } from "./notifications.js";
import { BUILD_TITLE, BUILD_VERSION } from "./build-info.js";
import {
  applySidebarOrder,
  emptySidebarOrder,
  loadSidebarOrder,
  reorderSidebarIds,
  resolveDropPosition,
  saveSidebarOrder,
  sidebarOrderUserKey,
} from "./sidebar-order.js";
const props = defineProps({
  user: Object,
  isAdmin: Boolean,
  canExecute: Boolean,
  canCreateBot: { type: Boolean, default: undefined },
  botCreation: Object,
  showTutorial: Boolean,
  groups: Array,
  chats: Array,
  legacyGroups: Boolean,
  selectedGroup: String,
  selectedEmployee: String,
  view: String,
  creating: Boolean,
  open: Boolean,
  clientReady: Boolean,
  clientStatus: String,
  clients: Array,
  sessions: Array,
  running: Object,
  currentRoot: String,
});
const emit = defineEmits(["choose", "open-tasks", "open-group", "create", "navigate", "logout", "close", "expand", "select-session", "remove-session", "notify-feedback", "tutorial"]);
const notifyLabel = computed(() => {
  if (!notificationSupported.value) return "当前环境不支持浏览器系统通知（需要 HTTPS 或 localhost）";
  if (notificationPermission.value === "denied") return "浏览器已屏蔽系统通知 · 请在地址栏网站权限中允许";
  return notificationsActive.value ? "系统通知已开启（任务完成 / 需要协助）· 点击关闭" : "开启浏览器系统通知（任务完成 / 需要协助）";
});
async function onToggleNotifications() {
  const res = await toggleBrowserNotifications();
  if (res?.message) emit("notify-feedback", res.message);
}
const clientOpen = ref(false);
const clientStatusRef = ref(null);
function onClientKeydown(event) {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    clientOpen.value = false;
  }
}
function onClientPointerDown(event) {
  if (clientStatusRef.value && !clientStatusRef.value.contains(event.target)) {
    clientOpen.value = false;
  }
}
function bindClientPopover(active) {
  if (typeof document === "undefined") return;
  document.removeEventListener("keydown", onClientKeydown, true);
  document.removeEventListener("pointerdown", onClientPointerDown, true);
  if (active) {
    document.addEventListener("keydown", onClientKeydown, true);
    document.addEventListener("pointerdown", onClientPointerDown, true);
  }
}
watch(clientOpen, (open) => bindClientPopover(open));
const currentUserKey = computed(() => sidebarOrderUserKey(props.user));
const savedOrder = ref(loadSidebarOrder(props.user));
const dragState = ref(null);
const dropTarget = ref(null);
let suppressClick = false;
let suppressClickTimer;
function clearSuppressClick() {
  suppressClick = false;
  clearTimeout(suppressClickTimer);
  suppressClickTimer = undefined;
}
function resetDragState() {
  dragState.value = null;
  dropTarget.value = null;
}
function sameIdList(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
const orderedEmployeeGroups = computed(() =>
  (props.groups || []).map((group) => ({
    ...group,
    entries: applySidebarOrder(group.entries || [], savedOrder.value.employees),
  })),
);
const orderedEmployees = computed(() =>
  orderedEmployeeGroups.value.flatMap((group) => group.entries),
);
const orderedGroups = computed(() =>
  applySidebarOrder(props.chats || [], savedOrder.value.groups),
);
watch(currentUserKey, (nextKey, prevKey) => {
  if (nextKey === prevKey) return;
  resetDragState();
  savedOrder.value = nextKey ? loadSidebarOrder(nextKey) : emptySidebarOrder();
});
watch([orderedEmployees, orderedGroups], () => {
  const active = dragState.value;
  if (!active) return;
  const exists =
    active.section === "employees"
      ? orderedEmployees.value.some((entry) => entry.id === active.id)
      : orderedGroups.value.some((chat) => chat.id === active.id);
  if (!exists) resetDragState();
});
function isDraggingItem(section, groupKey, id) {
  const active = dragState.value;
  return Boolean(active && active.section === section && active.groupKey === groupKey && active.id === id);
}
function isDropIndicator(section, groupKey, id, position) {
  const target = dropTarget.value;
  return Boolean(
    target &&
    target.section === section &&
    target.groupKey === groupKey &&
    target.id === id &&
    target.position === position,
  );
}
function onItemDragStart(event, section, groupKey, id) {
  if (!id) return;
  clearSuppressClick();
  dragState.value = { section, groupKey, id };
  dropTarget.value = null;
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
    try {
      event.dataTransfer.setData("application/x-vega-sidebar-item", JSON.stringify({ section, groupKey, id }));
    } catch {}
  }
}
function onItemDragOver(event, section, groupKey, targetId) {
  const active = dragState.value;
  if (!active || active.section !== section || active.groupKey !== groupKey) {
    if (dropTarget.value) dropTarget.value = null;
    return;
  }
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  if (active.id === targetId) {
    if (dropTarget.value) dropTarget.value = null;
    return;
  }
  const rect = event.currentTarget?.getBoundingClientRect?.();
  const position = resolveDropPosition(event.clientY, rect);
  const prev = dropTarget.value;
  if (
    !prev ||
    prev.section !== section ||
    prev.groupKey !== groupKey ||
    prev.id !== targetId ||
    prev.position !== position
  ) {
    dropTarget.value = { section, groupKey, id: targetId, position };
  }
}
function onItemDragLeave(event, section, groupKey, targetId) {
  const current = event.currentTarget;
  const related = event.relatedTarget;
  if (current && typeof Node !== "undefined" && related instanceof Node && current.contains(related)) return;
  const target = dropTarget.value;
  if (target && target.section === section && target.groupKey === groupKey && target.id === targetId) {
    dropTarget.value = null;
  }
}
function onItemDrop(event, section, groupKey, targetId) {
  const active = dragState.value;
  if (!active || active.section !== section || active.groupKey !== groupKey) {
    resetDragState();
    return;
  }
  event.preventDefault();
  if (active.id === targetId) {
    resetDragState();
    return;
  }
  const currentTarget = dropTarget.value;
  const position =
    currentTarget &&
    currentTarget.section === section &&
    currentTarget.groupKey === groupKey &&
    currentTarget.id === targetId
      ? currentTarget.position
      : resolveDropPosition(event.clientY, event.currentTarget?.getBoundingClientRect?.());

  if (section === "employees") {
    const group = orderedEmployeeGroups.value.find((g) => g.key === groupKey);
    if (group) {
      const visibleIds = group.entries.map((entry) => entry.id);
      const nextGroupIds = reorderSidebarIds(visibleIds, active.id, targetId, position);
      if (!sameIdList(visibleIds, nextGroupIds)) {
        const nextEmployees = orderedEmployeeGroups.value.flatMap((g) =>
          g.key === groupKey ? nextGroupIds : g.entries.map((entry) => entry.id),
        );
        const nextOrder = { employees: nextEmployees, groups: savedOrder.value.groups };
        savedOrder.value = nextOrder;
        saveSidebarOrder(props.user, nextOrder);
      }
    }
  } else if (section === "groups") {
    const visibleIds = orderedGroups.value.map((chat) => chat.id);
    const nextGroupIds = reorderSidebarIds(visibleIds, active.id, targetId, position);
    if (!sameIdList(visibleIds, nextGroupIds)) {
      const nextOrder = { employees: savedOrder.value.employees, groups: nextGroupIds };
      savedOrder.value = nextOrder;
      saveSidebarOrder(props.user, nextOrder);
    }
  }
  resetDragState();
}
function onItemDragEnd() {
  resetDragState();
  suppressClick = true;
  clearTimeout(suppressClickTimer);
  suppressClickTimer = setTimeout(() => {
    suppressClick = false;
    suppressClickTimer = undefined;
  }, 120);
}
function onEmployeeClick(id) {
  if (suppressClick) return;
  emit("choose", id);
}
function onGroupClick(id) {
  if (suppressClick) return;
  emit("open-group", id);
}
onBeforeUnmount(() => {
  bindClientPopover(false);
  clearSuppressClick();
  resetDragState();
});
const localClientSettings = typeof window !== "undefined" ? window.__VEGA_LOCAL_CLIENT__?.settingsUrl || "" : "";
function openLocalSettings() {
  if (!localClientSettings) return;
  try { window.chrome?.webview?.postMessage?.("vega-window:settings-open"); } catch {}
  window.location.assign(localClientSettings);
}
const roleLabel = { admin: "管理员", operator: "操作用户", viewer: "只读用户" };
const adminNav = [["debug", "调试会话", "调试", "code"]];
const runningOf = (entry) => entry.inProgressTasks ?? entry.runningTasks ?? 0;
// Aggregate waiting remains ordinary workload, not personal attention.
const waitingOf = (entry) => entry.waitingTasks == null ? Math.max(0, (entry.activeTasks || 0) - runningOf(entry)) : entry.waitingTasks + (entry.attentionTasks || 0);
function employeeTone(entry) { return entry.sleeping ? "idle" : entry.needsAttention ? "idle" : runningOf(entry) ? "info" : waitingOf(entry) ? "idle" : ""; }
function employeeLine(entry) {
  if (entry.sleeping) return "睡眠中";
  if (entry.needsAttention) return `${entry.needsAttention} 项需要关注`;
  if (runningOf(entry)) return `${runningOf(entry)} 项进行中`;
  if (waitingOf(entry)) return `${waitingOf(entry)} 项等待中`;
  return "空闲";
}
const unreadLabel = (n) => n > 99 ? "99+" : String(n);
const effectiveCanCreate = computed(() => {
  if (props.botCreation) return Boolean(props.botCreation.canCreate);
  if (props.canCreateBot !== undefined) return Boolean(props.canCreateBot);
  return Boolean(props.canExecute);
});
const createQuotaFull = computed(() =>
  props.botCreation?.reason === "user_quota_full" || props.botCreation?.reason === "global_quota_full",
);
const showCreateButton = computed(() =>
  Boolean(props.canExecute) && (effectiveCanCreate.value || createQuotaFull.value),
);
const createButtonTitle = computed(() => {
  const b = props.botCreation;
  if (b?.reason === "user_quota_full") return `热心市民数量已达上限（${b.used}/${b.limit}）`;
  if (b?.reason === "global_quota_full") return `全站热心市民数量已达上限（${b.globalUsed ?? 0}/${b.globalLimit ?? 0}）`;
  if (b?.limit != null) return `召唤热心市民（${b.used}/${b.limit}）`;
  return "召唤热心市民";
});
</script>
<template>
  <div class="sidebar-inner">
    <div class="sidebar-brand">
      <button type="button" class="icon rail-only" data-nav-trigger aria-label="展开导航" title="展开导航" @click="emit('expand')"><Icon name="menu" /></button>
      <span class="brand-mark" aria-hidden="true">V</span>
      <span class="brand-text nav-label">
        <strong class="truncate">Vega · 织女星计划</strong>
        <span v-if="BUILD_VERSION" class="brand-version" :title="BUILD_TITLE">{{ BUILD_VERSION }}</span>
      </span>
      <button type="button" class="icon close-navigation" aria-label="关闭导航" @click="emit('close')"><Icon name="close" /></button>
    </div>

    <div class="sidebar-scroll">
      <div class="sidebar-section-head">
        <span class="nav-label">热心市民</span>
        <button v-if="showCreateButton" type="button" class="icon sm add-employee" :class="{ active: creating }" :disabled="!effectiveCanCreate" :aria-label="createButtonTitle" :title="createButtonTitle" @click="effectiveCanCreate && emit('create')"><Icon name="plus" :size="16" /></button>
      </div>
      <template v-for="group in orderedEmployeeGroups" :key="group.key">
        <div v-if="group.label" class="sidebar-group nav-label">{{ group.label }}</div>
        <button
          v-for="entry in group.entries"
          :key="entry.id"
          type="button"
          draggable="true"
          data-sidebar-section="employees"
          :data-sidebar-id="entry.id"
          class="nav-item employee-item sortable-item"
          :class="{
            active: view === 'employee' && !creating && selectedEmployee === entry.id,
            'is-dragging': isDraggingItem('employees', group.key, entry.id),
            'drop-before': isDropIndicator('employees', group.key, entry.id, 'before'),
            'drop-after': isDropIndicator('employees', group.key, entry.id, 'after'),
          }"
          :aria-current="view === 'employee' && !creating && selectedEmployee === entry.id ? 'page' : undefined"
          :title="entry.name + ' · ' + employeeLine(entry)"
          @pointerdown="clearSuppressClick"
          @click="onEmployeeClick(entry.id)"
          @dragstart="onItemDragStart($event, 'employees', group.key, entry.id)"
          @dragenter="onItemDragOver($event, 'employees', group.key, entry.id)"
          @dragover="onItemDragOver($event, 'employees', group.key, entry.id)"
          @dragleave="onItemDragLeave($event, 'employees', group.key, entry.id)"
          @drop="onItemDrop($event, 'employees', group.key, entry.id)"
          @dragend="onItemDragEnd"
        >
          <span class="nav-avatar"><EmployeeAvatar :employee-id="entry.id" :name="entry.name" :avatar="entry.avatar" :animate="!entry.sleeping && !!entry.runningTasks" /><span v-if="employeeTone(entry)" :class="['avatar-dot', employeeTone(entry)]" aria-hidden="true"></span></span>
          <span class="nav-text nav-label"><strong class="truncate">{{ entry.name }}{{ entry.readOnly ? ' · 只读' : '' }}</strong><small :class="employeeTone(entry)">{{ employeeLine(entry) }}</small></span>
          <span
            v-if="entry.needsAttention"
            role="button"
            tabindex="0"
            class="count nav-label count-action"
            :title="entry.needsAttention + ' 项需要关注，打开事项'"
            :aria-label="'查看 ' + entry.name + ' 的 ' + entry.needsAttention + ' 项需要关注的事项'"
            @click.stop="emit('open-tasks', entry.id)"
            @keydown.enter.stop.prevent="emit('open-tasks', entry.id)"
            @keydown.space.stop.prevent="emit('open-tasks', entry.id)"
          >{{ entry.needsAttention }}</span>
          <span v-else-if="runningOf(entry)" class="count nav-label">{{ runningOf(entry) }}</span>
          <span v-else-if="waitingOf(entry)" class="count nav-label">{{ waitingOf(entry) }}</span>
          <span v-if="entry.unread" class="unread" :aria-label="entry.unread + ' 条未读消息'">{{ unreadLabel(entry.unread) }}</span>
        </button>
      </template>
      <p v-if="!orderedEmployeeGroups.length" class="sidebar-empty nav-label">还没有热心市民</p>

      <template v-if="legacyGroups">
        <div class="sidebar-section-head">
          <span class="nav-label">群聊</span>
          <button v-if="user?.role !== 'viewer'" type="button" class="icon sm add-employee" :class="{ active: view === 'group' && !selectedGroup }" aria-label="发起群聊" title="发起群聊" @click="emit('open-group', '')"><Icon name="plus" :size="16" /></button>
        </div>
        <button
          v-for="chat in orderedGroups"
          :key="chat.id"
          type="button"
          draggable="true"
          data-sidebar-section="groups"
          :data-sidebar-id="chat.id"
          class="nav-item employee-item sortable-item"
          :class="{
            active: view === 'group' && selectedGroup === chat.id,
            'is-dragging': isDraggingItem('groups', 'groups', chat.id),
            'drop-before': isDropIndicator('groups', 'groups', chat.id, 'before'),
            'drop-after': isDropIndicator('groups', 'groups', chat.id, 'after'),
          }"
          :aria-current="view === 'group' && selectedGroup === chat.id ? 'page' : undefined"
          :title="chat.name"
          @pointerdown="clearSuppressClick"
          @click="onGroupClick(chat.id)"
          @dragstart="onItemDragStart($event, 'groups', 'groups', chat.id)"
          @dragenter="onItemDragOver($event, 'groups', 'groups', chat.id)"
          @dragover="onItemDragOver($event, 'groups', 'groups', chat.id)"
          @dragleave="onItemDragLeave($event, 'groups', 'groups', chat.id)"
          @drop="onItemDrop($event, 'groups', 'groups', chat.id)"
          @dragend="onItemDragEnd"
        >
          <span class="nav-avatar group-nav-avatar"><GroupAvatar :group="chat" /><span v-if="chat.running?.length" class="avatar-dot info" aria-hidden="true"></span></span>
          <span class="nav-text nav-label"><strong class="truncate">{{ chat.name }}</strong><small class="truncate">{{ chat.running?.length ? '热心市民回复中…' : chat.lastText || `${chat.users.length} 位用户 · ${chat.employees.length} 位热心市民` }}</small></span>
          <span v-if="chat.unread" class="unread" :aria-label="chat.unread + ' 条未读消息'">{{ unreadLabel(chat.unread) }}</span>
        </button>
        <p v-if="!orderedGroups.length" class="sidebar-empty nav-label">与同事和热心市民一起协作</p>
      </template>

      <template v-if="view === 'chat' && sessions?.length">
        <div class="sidebar-section-head"><span class="nav-label">历史会话</span><span class="count nav-label">{{ sessions.length }}</span></div>
        <div v-for="s in sessions" :key="s.id" class="session-row" :class="{ active: currentRoot === s.id }">
          <button type="button" class="nav-item" :title="s.title" @click="emit('select-session', s)"><span :class="['dot', running?.[s.id] ? 'info pulse' : '']" aria-hidden="true"></span><span class="nav-label truncate">{{ s.title }}</span></button>
          <button v-if="!s.taskId && !running?.[s.id] && canExecute && s.ownerId === user?.id" type="button" class="icon sm nav-label" title="删除会话" aria-label="删除会话" @click="emit('remove-session', s)"><Icon name="trash" :size="14" /></button>
        </div>
      </template>
    </div>

    <nav class="sidebar-nav" aria-label="主导航">
      <button type="button" class="nav-item" :class="{ active: view === 'workspace' }" :aria-current="view === 'workspace' ? 'page' : undefined" title="文件管理" aria-label="文件管理" @click="emit('navigate', 'workspace')"><span class="nav-icon"><Icon name="folder" /></span><span class="nav-label">文件</span></button>
      <button type="button" class="nav-item" :class="{ active: view === 'resources' }" :aria-current="view === 'resources' ? 'page' : undefined" title="资源" aria-label="资源" @click="emit('navigate', 'resources')"><span class="nav-icon"><Icon name="laptop" /></span><span class="nav-label">资源</span></button>
      <button type="button" class="nav-item" :class="{ active: view === 'usage' }" :aria-current="view === 'usage' ? 'page' : undefined" title="Token 统计" aria-label="Token 统计" @click="emit('navigate', 'usage')"><span class="nav-icon"><Icon name="chart" /></span><span class="nav-label">统计</span></button>
      <button type="button" class="nav-item" :class="{ active: view === 'experiences' }" :aria-current="view === 'experiences' ? 'page' : undefined" title="经验图谱" aria-label="经验图谱" @click="emit('navigate', 'experiences')"><span class="nav-icon"><Icon name="graph" /></span><span class="nav-label">图谱</span></button>
      <button type="button" class="nav-item" :class="{ active: view === 'settings' }" :aria-current="view === 'settings' ? 'page' : undefined" title="设置" aria-label="设置" @click="emit('navigate', 'settings')"><span class="nav-icon"><Icon name="settings" /></span><span class="nav-label">设置</span></button>
      <template v-if="isAdmin">
        <button v-for="[id, label, shortLabel, icon] in adminNav" :key="id" type="button" class="nav-item" :class="{ active: view === id }" :aria-current="view === id ? 'page' : undefined" :title="label" :aria-label="label" @click="emit('navigate', id)"><span class="nav-icon"><Icon :name="icon" /></span><span class="nav-label">{{ shortLabel }}</span></button>
      </template>
    </nav>

    <footer class="sidebar-footer">
      <button v-if="showTutorial" type="button" class="nav-item" title="继续新手教学" aria-label="继续新手教学" @click="emit('tutorial')"><span class="nav-icon"><Icon name="sparkles" /></span><span class="nav-label">继续教学</span></button>
      <div ref="clientStatusRef" class="client-status">
        <button type="button" class="nav-item" :aria-expanded="clientOpen" :title="clientStatus" @click="clientOpen = !clientOpen">
          <span class="nav-icon"><Icon name="laptop" /><span :class="['avatar-dot', !clientReady ? '' : clients?.length ? 'ok' : 'idle']" aria-hidden="true"></span></span>
          <span class="nav-label client-text" role="status" :title="clientStatus + ' · 新会话可选择任意在线客户端，已有会话不会自动切换'">{{ clientStatus }}</span>
        </button>
        <div v-if="clientOpen" class="client-popover" role="dialog" aria-label="本机客户端">
          <strong>本机客户端</strong>
          <ul v-if="clients?.length"><li v-for="client in clients" :key="client.id"><span class="dot ok" aria-hidden="true"></span>{{ client.name }}<small>{{ client.platform }} · {{ client.id.slice(0, 6) }}</small></li></ul>
          <p v-else class="hint">没有在线客户端。首次启动客户端后，请在本站打开的授权页面确认。</p>
          <div class="actions"><button v-if="localClientSettings" type="button" class="sm" @click="openLocalSettings">本机设置</button><button type="button" class="sm ghost" @click="clientOpen = false">关闭</button></div>
        </div>
      </div>
      <div class="account-row">
        <button type="button" class="nav-item account-item" :class="{ active: view === 'account' }" title="账号与安全" @click="emit('navigate', 'account')">
          <span class="account-avatar" aria-hidden="true"><UserAvatar :user-id="user?.id" :name="user?.username" :avatar="user?.avatar" /></span>
          <span class="nav-label nav-text"><strong class="truncate">{{ user?.username }}</strong><small>{{ roleLabel[user?.role] }}<span class="account-hint"> · 账号与安全</span></small></span>
        </button>
        <button
          type="button"
          class="icon nav-label footer-notify-btn"
          :class="{ active: notificationsActive }"
          role="switch"
          :aria-checked="notificationsActive"
          :aria-label="notifyLabel"
          :title="notifyLabel"
          @click="onToggleNotifications"
        >
          <Icon :name="notificationsActive ? 'bell' : 'bellOff'" :size="16" />
        </button>
        <ThemeSwitch size="sm" class="footer-theme-btn" />
        <button type="button" class="icon nav-label" aria-label="退出登录" title="退出登录" @click="emit('logout')"><Icon name="logout" :size="17" /></button>
      </div>
    </footer>
  </div>
</template>
<style scoped>
.unread { flex: none; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px; background: var(--danger); color: #fff; font-size: 11px; font-weight: 600; line-height: 18px; text-align: center; }
.employee-item .count { flex: none; }
.employee-item .count:has(+ .unread) { margin-right: -4px; }
.count-action { background:var(--warn-soft);color:var(--warn);cursor: pointer; transition: transform .12s ease, filter .12s ease; }
.count-action:hover { filter: brightness(1.08); transform: scale(1.06); }
.count-action:focus-visible { outline: 2px solid var(--warn); outline-offset: 2px; }
.sidebar-inner { display: flex; flex-direction: column; height: 100%; min-height: 0; }
.sidebar-brand { display: flex; align-items: center; gap: 8px; flex: none; height: 52px; padding: 0 10px 0 12px; }
.sidebar-brand .brand-mark { width: 26px; height: 26px; border-radius: 8px; font-size: 13px; }
.brand-text { display: grid; flex: 1; min-width: 0; gap: 1px; }
.sidebar-brand strong { font-size: 14.5px; line-height: 1.2; }
.brand-version { width: fit-content; color: var(--faint); font-family: var(--mono); font-size: 10px; font-weight: 400; line-height: 1.1; letter-spacing: .04em; font-variant-numeric: tabular-nums; opacity: .72; transition: opacity .15s ease; }
.brand-version:hover { opacity: 1; }
.close-navigation { margin-left: auto; display: none; }
.rail-only { display: none; }
.sidebar-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 6px 8px; scrollbar-width: thin; }
.sidebar-section-head { display: flex; align-items: center; justify-content: space-between; height: 30px; padding: 0 4px 0 8px; margin-top: 6px; color: var(--muted); font-size: 11px; font-weight: 600; letter-spacing: .04em; }
.sidebar-section-head:first-child { margin-top: 0; }
.sidebar-group { padding: 6px 8px 2px; color: var(--muted); font-size: 11px; font-weight: 600; }
.add-employee { color: var(--muted); }
.add-employee.active { background: var(--accent-soft); color: var(--accent); }
.nav-item { position: relative; display: flex; align-items: center; justify-content: flex-start; gap: 10px; width: 100%; min-height: 36px; height: auto; padding: 6px 8px; border: 0; border-radius: var(--r-md); background: transparent; color: var(--text-2); font-weight: 500; text-align: left; }
.nav-item:hover:not(:disabled) { background: var(--surface-3); color: var(--text); }
.nav-item.active { background: var(--nav-active-bg, var(--surface)); color: var(--text); box-shadow: var(--nav-active-shadow, var(--sh-sm)); }
.nav-item.active::after { content: ""; position: absolute; left: 3px; top: 8px; bottom: 8px; width: 3px; border-radius: 999px; background: var(--nav-bar-bg, var(--accent)); box-shadow: 0 0 8px color-mix(in srgb, var(--accent) 52%, transparent); opacity: var(--nav-bar-on, 0); pointer-events: none; }
.employee-item { min-height: 44px; padding-block: 4px; gap: 8px; }
.sortable-item { cursor: grab; user-select: none; transition: background .12s, border-color .12s, color .12s, box-shadow .12s, opacity .14s ease; }
.sortable-item:active:not(:disabled), .sortable-item.is-dragging { cursor: grabbing; }
.sortable-item.is-dragging { opacity: .42; }
.sortable-item :deep(img) { pointer-events: none; -webkit-user-drag: none; user-select: none; }
.sortable-item.drop-before::before,
.sortable-item.drop-after::before {
  content: "";
  position: absolute;
  left: 8px;
  right: 8px;
  height: 2px;
  border-radius: 999px;
  background: var(--accent);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 20%, transparent), 0 0 8px color-mix(in srgb, var(--accent) 45%, transparent);
  pointer-events: none;
  z-index: 2;
}
.sortable-item.drop-before::before { top: -1px; }
.sortable-item.drop-after::before { bottom: -1px; }
.nav-avatar, .nav-icon { position: relative; display: grid; place-items: center; flex: none; width: 28px; height: 28px; border-radius: 8px; }
.nav-avatar { background: var(--accent-soft); color: var(--accent-text); font-size: 12px; font-weight: 600; }
.nav-avatar:not(.group-nav-avatar) { width: 36px; height: 36px; border-radius: 10px; }
.nav-icon { color: var(--muted); }
.group-nav-avatar { font-size: 7px; }
.account-avatar { overflow: hidden; }
.nav-item.active .nav-icon { color: var(--accent); }
.avatar-dot { position: absolute; right: -2px; bottom: -2px; width: 10px; height: 10px; border: 2px solid var(--sidebar); border-radius: 50%; background: var(--faint); }
.avatar-dot.info { background: var(--info); }
.avatar-dot.warn { background: var(--warn); }
.avatar-dot.ok { background: var(--ok); }
.avatar-dot.idle { background: var(--border-strong); }
.nav-text { display: grid; flex: 1; min-width: 0; gap: 1px; }
.nav-text strong { font-size: 13px; font-weight: 600; color: var(--text); }
.nav-text small { overflow: hidden; color: var(--muted); font-size: 11px; font-weight: 400; text-overflow: ellipsis; white-space: nowrap; }
.nav-text small.warn { color: var(--warn); }
.nav-text small.info { color: var(--accent-text); }
.sidebar-empty { padding: 8px; color: var(--muted); font-size: 12px; }
.session-row { display: flex; align-items: center; gap: 2px; }
.session-row .nav-item { min-height: 32px; font-weight: 400; }
.session-row.active .nav-item { background: var(--nav-active-bg, var(--surface)); color: var(--text); box-shadow: var(--nav-active-shadow, none); }
.sidebar-nav {
  flex: none;
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 1px;
  padding: 6px 4px;
  border-top: 1px solid var(--border);
}
.sidebar-nav .nav-item { flex-direction: column; justify-content: center; gap: 4px; min-width: 0; min-height: 46px; padding: 4px 0; font-size: 12px; }
.sidebar-nav .nav-icon { width: 18px; height: 18px; }
.sidebar-nav .nav-item.active { background: var(--accent-soft); color: var(--accent-text); box-shadow: none; }
.sidebar-nav .nav-item.active::after { display: none; }
.sidebar-footer { flex: none; padding: 6px 6px max(10px, env(safe-area-inset-bottom, 0px)); border-top: 1px solid var(--border); }
.client-status { position: relative; }
.client-status .nav-item { min-height: 32px; }
.client-status .nav-icon { height: 20px; }
.client-text { flex: 1; min-width: 0; overflow: hidden; color: var(--text-2); font-size: 12px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
.client-popover { position: absolute; bottom: calc(100% + 6px); left: 0; z-index: 50; display: grid; gap: 8px; width: min(280px, calc(100vw - 24px)); padding: 12px; border: 1px solid var(--border-light, var(--border)); border-radius: var(--r-lg); background: var(--bg-float, var(--surface)); box-shadow: var(--sh-lg), var(--inset-hi, 0 0 0 transparent); animation: rise-in .15s ease; }
.client-popover ul { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.client-popover li { display: flex; align-items: center; gap: 8px; font-size: 12px; }
.client-popover li small { margin-left: auto; color: var(--muted); }
.client-popover .pairing { padding-top: 6px; border-top: 1px solid var(--border); }
.account-row { display: flex; align-items: center; gap: 4px; margin-top: 2px; }
.account-item { flex: 1; min-width: 0; container-type: inline-size; gap: 6px; padding-right: 2px; }
@container (max-width: 155px) {
  .account-hint { display: none; }
}
.footer-notify-btn.active { color: var(--accent); }
.account-avatar { display: grid; place-items: center; flex: none; width: 28px; height: 28px; border-radius: 50%; background: var(--accent-2, var(--text)); color: #fff; font-size: 12px; font-weight: 600; }
@media (max-height: 540px) {
  .sidebar-brand { height: 44px; }
  .sidebar-scroll { flex: 1 0 80px; }
}
@media (max-height: 320px) {
  .sidebar-inner {
    overflow-y: auto;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
    scrollbar-width: none;
  }
  .sidebar-inner::-webkit-scrollbar { display: none; }
}
</style>
