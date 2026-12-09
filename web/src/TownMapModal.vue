<script setup vapor>
import { computed, defineVaporAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from "vue";
import Icon from "./Icon.vue";
import { theme } from "./theme.js";
import { taskDisplayTitle } from "./conversation.js";

const GroupTerritoryMap = defineVaporAsyncComponent(() => import("./GroupTerritoryMap.vue"));
const GroupStarMap = defineVaporAsyncComponent(() => import("./GroupStarMap.vue"));
const TaskSearchModal = defineVaporAsyncComponent(() => import("./TaskSearchModal.vue"));

const props = defineProps({
  api: Function,
  group: Object,
  groupId: String,
  members: { type: Array, default: () => [] },
  loading: Boolean,
  initialKind: { type: String, default: "territory" }, // "territory" | "star"
  focusedBotId: { type: String, default: "" },
  suspended: { type: Boolean, default: false },
});

const emit = defineEmits(["close", "select-task", "select-bot", "refresh-work"]);

const kind = ref(props.initialKind === "star" ? "star" : "territory");
const territoryMounted = ref(kind.value === "territory");
const starMounted = ref(kind.value === "star");
const territoryRef = ref(null);
const starRef = ref(null);
const fullscreen = ref(false);
const searchOpen = ref(false);

watch(() => props.initialKind, (next) => {
  if (next === "star" || next === "territory") {
    kind.value = next;
  }
});

watch(kind, (next) => {
  if (next === "star") starMounted.value = true;
  else territoryMounted.value = true;
}, { immediate: true });

watch(
  [kind, () => props.suspended, territoryRef, starRef],
  ([activeKind, suspended, territoryComp, starComp]) => {
    if (suspended) {
      territoryComp?.pause?.();
      starComp?.pause?.();
      return;
    }
    if (activeKind === "territory") {
      starComp?.pause?.();
      territoryComp?.resume?.();
    } else {
      territoryComp?.pause?.();
      starComp?.resume?.();
    }
  },
  { flush: "post" },
);

const headerTitle = computed(() =>
  kind.value === "star" ? "✨ 磨砂白板 · 群星星图" : "🗺️ 玻璃战略室 · 疆域图",
);
const headerIcon = computed(() => (kind.value === "star" ? "✨" : "🗺️"));
const headerPrefix = computed(() => (kind.value === "star" ? "磨砂白板 · " : "玻璃战略室 · "));
const headerShortTitle = computed(() => (kind.value === "star" ? "星图" : "疆域图"));

const searchEntries = computed(() =>
  (props.members || []).flatMap((member) =>
    (member.tasks || []).map((task) => ({ task, memberId: member.id, memberName: member.name })),
  ),
);
const searchMembers = computed(() =>
  (props.members || []).map((member) => ({ id: member.id, name: member.name })),
);

async function renameChain({ employeeId, taskId, chainTitle }) {
  if (!props.api || !props.groupId || !employeeId || !taskId) return false;
  await props.api(
    `/groups/${encodeURIComponent(props.groupId)}/tasks/${encodeURIComponent(employeeId)}/${encodeURIComponent(taskId)}`,
    "POST",
    { action: "rename_chain", chainTitle },
  );
  emit("refresh-work");
  return true;
}

async function searchRemote(q, status, memberId) {
  if (!props.api || !props.groupId) return null;
  const params = new URLSearchParams({ q, status: status || "all" });
  if (memberId) params.set("memberId", memberId);
  return await props.api(`/groups/${encodeURIComponent(props.groupId)}/tasks/search?${params.toString()}`);
}

function selectFromSearch(hit) {
  searchOpen.value = false;
  const memberId =
    hit.memberId ||
    (props.members || []).find((m) => (m.tasks || []).some((t) => t.id === hit.taskId))?.id ||
    props.members?.[0]?.id;
  if (!memberId || !hit.taskId) return;
  emit("select-task", {
    employeeId: memberId,
    taskId: hit.taskId,
    title: taskDisplayTitle(hit.task || { id: hit.taskId, title: hit.title }),
  });
}

function onKeydown(event) {
  if (props.suspended) return;
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
    event.preventDefault();
    searchOpen.value = !searchOpen.value;
    return;
  }
  if (event.key !== "Escape") return;
  if (searchOpen.value) return;
  if (typeof document !== "undefined") {
    if (document.querySelector(".town-task-backdrop, .vega-lightbox, .rename-chain-card")) return;
    const tag = event.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || event.target?.isContentEditable) return;
  }
  event.preventDefault();
  event.stopPropagation();
  emit("close");
}

onMounted(() => window.addEventListener("keydown", onKeydown));
onBeforeUnmount(() => window.removeEventListener("keydown", onKeydown));
</script>

<template>
  <div
    class="town-map-backdrop"
    :class="{ fullscreen }"
    :data-town-theme="theme === 'ink-dark' ? 'dark' : 'light'"
    role="presentation"
    @click.self="emit('close')"
  >
    <section
      class="town-map-modal"
      :class="{ fullscreen, 'is-star': kind === 'star' }"
      role="dialog"
      aria-modal="true"
      :aria-label="headerTitle"
    >
      <header class="map-modal-head">
        <div class="map-modal-title">
          <h2 class="truncate">
            <span aria-hidden="true">{{ headerIcon }}</span>
            <span class="hide-sm">{{ headerPrefix }}</span>
            <span>{{ headerShortTitle }}</span>
          </h2>
          <span class="map-modal-hint hide-sm">点击任务节点查看详情 · 点击团队成员返回工作室对话</span>
        </div>

        <div class="map-modal-controls">
          <div class="kind-switch" role="tablist" aria-label="战略视图切换">
            <button
              type="button"
              role="tab"
              class="kind-pill"
              :class="{ active: kind === 'territory' }"
              :aria-selected="kind === 'territory'"
              @click="kind = 'territory'"
            >
              🗺️ 疆域<span class="hide-sm">图</span>
            </button>
            <button
              type="button"
              role="tab"
              class="kind-pill"
              :class="{ active: kind === 'star' }"
              :aria-selected="kind === 'star'"
              @click="kind = 'star'"
            >
              ✨ <span class="hide-sm">群星</span>星图
            </button>
          </div>

          <button
            type="button"
            class="head-btn"
            title="搜索任务与内容 (Ctrl+K)"
            aria-label="搜索任务"
            @click="searchOpen = true"
          >
            <Icon name="search" :size="14" />
          </button>

          <button
            type="button"
            class="head-btn hide-sm"
            :title="fullscreen ? '退出全屏' : '全屏展开'"
            :aria-label="fullscreen ? '退出全屏' : '全屏展开'"
            @click="fullscreen = !fullscreen"
          >
            <Icon name="maximize" :size="14" />
            <span class="hide-sm">{{ fullscreen ? "还原" : "全屏" }}</span>
          </button>

          <button
            type="button"
            class="head-btn close-btn"
            aria-label="返回工作室"
            title="返回工作室 (Esc)"
            @click="emit('close')"
          >
            <Icon name="close" :size="15" />
          </button>
        </div>
      </header>

      <div class="map-modal-stage">
        <div class="map-loading-veil" :class="{ 'is-star': kind === 'star' }" role="status" aria-live="polite">
          <span class="spinner" aria-hidden="true"></span>
          <span>{{ kind === "star" ? "正在绘制磨砂白板 · 群星星图…" : "正在展开玻璃战略室 · 疆域图…" }}</span>
        </div>

        <template v-if="territoryMounted">
          <div v-show="kind === 'territory'" class="map-pane">
            <GroupTerritoryMap
              ref="territoryRef"
              :group="group"
              :members="members"
              :loading="loading"
              :focused-bot-id="focusedBotId"
              :fullscreen="fullscreen"
              :active="kind === 'territory' && !suspended"
              :rename-chain="renameChain"
              @select-task="emit('select-task', $event)"
              @select-bot="emit('select-bot', $event)"
              @toggle-fullscreen="fullscreen = !fullscreen"
              @open-search="searchOpen = true"
              @close="emit('close')"
            />
          </div>
        </template>

        <template v-if="starMounted">
          <div v-show="kind === 'star'" class="map-pane">
            <GroupStarMap
              ref="starRef"
              :group="group"
              :members="members"
              :loading="loading"
              :focused-bot-id="focusedBotId"
              :fullscreen="fullscreen"
              :active="kind === 'star' && !suspended"
              :rename-chain="renameChain"
              @select-task="emit('select-task', $event)"
              @select-bot="emit('select-bot', $event)"
              @toggle-fullscreen="fullscreen = !fullscreen"
              @open-search="searchOpen = true"
              @close="emit('close')"
            />
          </div>
        </template>
      </div>
    </section>

    <TaskSearchModal
      v-if="searchOpen"
      :open="searchOpen"
      :entries="searchEntries"
      :members="searchMembers"
      :search-remote="api && groupId ? searchRemote : undefined"
      initial-filter="all"
      @close="searchOpen = false"
      @select="selectFromSearch"
    />
  </div>
</template>

<style scoped>
.town-map-backdrop {
  position: fixed;
  inset: 0;
  z-index: 54;
  display: grid;
  place-items: center;
  padding: 20px;
  background: rgba(15, 23, 42, 0.36);
  backdrop-filter: blur(10px);
}
.town-map-backdrop[data-town-theme="dark"] {
  background: rgba(5, 8, 18, 0.64);
}
.town-map-backdrop.fullscreen {
  padding: 0;
}
.town-map-modal {
  display: flex;
  flex-direction: column;
  width: min(1340px, 100%);
  height: min(88vh, 860px);
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 18px;
  background: rgba(255, 255, 255, 0.94);
  color: #15181e;
  box-shadow: 0 24px 68px rgba(15, 23, 42, 0.22), 0 4px 16px rgba(15, 23, 42, 0.06);
  backdrop-filter: blur(14px) saturate(140%);
}
[data-town-theme="dark"] .town-map-modal {
  border-color: rgba(148, 174, 240, 0.18);
  background: rgba(18, 24, 41, 0.94);
  color: #eef2ff;
  box-shadow: 0 28px 72px rgba(2, 5, 14, 0.68), inset 0 1px 0 rgba(255, 255, 255, 0.05);
}
.town-map-modal.fullscreen {
  width: 100%;
  height: 100%;
  border: 0;
  border-radius: 0;
}
.town-map-modal.is-star {
  background: #070b16;
  border-color: rgba(130, 162, 224, 0.22);
}
.map-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex: none;
  min-height: 48px;
  padding: 6px 14px 6px 18px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.08);
  background: rgba(248, 250, 252, 0.86);
  color: #15181e;
}
.town-map-modal.is-star .map-modal-head,
[data-town-theme="dark"] .map-modal-head {
  background: rgba(14, 19, 34, 0.9);
  border-bottom-color: rgba(148, 174, 240, 0.14);
  color: #eef2ff;
}
.map-modal-title {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}
.map-modal-title h2 {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  letter-spacing: -0.01em;
}
.map-modal-hint {
  font-size: 11.5px;
  color: #64748b;
  white-space: nowrap;
}
.town-map-modal.is-star .map-modal-hint,
[data-town-theme="dark"] .map-modal-hint {
  color: #94a3c4;
}
.map-modal-controls {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.kind-switch {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 1px solid rgba(15, 23, 42, 0.09);
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.05);
}
.town-map-modal.is-star .kind-switch,
[data-town-theme="dark"] .kind-switch {
  border-color: rgba(148, 174, 240, 0.16);
  background: rgba(255, 255, 255, 0.05);
}
.kind-pill {
  min-height: 26px;
  padding: 0 11px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: inherit;
  font-size: 12px;
  font-weight: 600;
  opacity: 0.74;
  transition: background 0.15s ease, opacity 0.15s ease, color 0.15s ease;
}
.kind-pill:hover {
  opacity: 1;
}
.kind-pill.active {
  opacity: 1;
  background: #ffffff;
  color: #1c4cbc;
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.12);
}
.town-map-modal.is-star .kind-pill.active,
[data-town-theme="dark"] .kind-pill.active {
  background: rgba(122, 162, 255, 0.2);
  color: #dce7ff;
  box-shadow: inset 0 0 0 1px rgba(122, 162, 255, 0.34);
}
.head-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 30px;
  height: 30px;
  min-height: 30px;
  padding: 0 9px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.8);
  color: #334155;
  font-size: 12px;
  font-weight: 500;
}
.head-btn:hover {
  background: #ffffff;
  border-color: rgba(40, 96, 225, 0.3);
  color: #15181e;
}
.town-map-modal.is-star .head-btn,
[data-town-theme="dark"] .head-btn {
  border-color: rgba(148, 174, 240, 0.18);
  background: rgba(255, 255, 255, 0.05);
  color: #cbd5f0;
}
.town-map-modal.is-star .head-btn:hover,
[data-town-theme="dark"] .head-btn:hover {
  background: rgba(148, 174, 240, 0.14);
  color: #ffffff;
}
.close-btn {
  padding: 0;
  width: 30px;
}
.map-modal-stage {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  background: #edf1f7;
}
[data-town-theme="dark"] .map-modal-stage {
  background: #0e1424;
}
.town-map-modal.is-star .map-modal-stage {
  background: #070b16;
}
.map-loading-veil {
  position: absolute;
  inset: 0;
  z-index: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: #525b6d;
  font-size: 13px;
  font-weight: 500;
  pointer-events: none;
}
[data-town-theme="dark"] .map-loading-veil,
.map-loading-veil.is-star {
  color: #9aa6c4;
}
.map-pane {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
}
/* Deduplicate inner map search/fullscreen/close buttons already hosted in the modal glass header */
.map-pane :deep(.hud-actions),
.map-pane :deep(.star-hud-actions) {
  display: none !important;
}
@media (max-width: 767px) {
  .town-map-backdrop {
    padding: 0;
  }
  .town-map-modal {
    width: 100%;
    height: var(--app-height, 100dvh);
    border: 0;
    border-radius: 0;
  }
  .map-modal-head {
    min-height: 52px;
    gap: 8px;
    padding: max(6px, env(safe-area-inset-top, 0px)) max(10px, env(safe-area-inset-right, 0px)) 6px max(12px, env(safe-area-inset-left, 0px));
  }
  .map-modal-stage {
    padding-bottom: env(safe-area-inset-bottom, 0px);
  }
  .head-btn {
    min-width: 40px;
    height: 40px;
    min-height: 40px;
  }
  .close-btn {
    width: 40px;
  }
  .kind-pill {
    min-height: 36px;
    padding: 0 10px;
  }
  .hide-sm {
    display: none;
  }
}

@media (pointer: coarse) {
  .head-btn {
    min-width: 40px;
    height: 40px;
    min-height: 40px;
  }
  .close-btn {
    width: 40px;
  }
  .kind-pill {
    min-height: 36px;
  }
}
</style>
