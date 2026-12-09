<script setup vapor>
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import Icon from "./Icon.vue";
import EmployeeAvatar from "./EmployeeAvatar.vue";
import { theme } from "./theme.js";
import {
  TOWN_TROPHY_ICONS,
  TOWN_TROPHY_ICON_LABELS,
  formatShortTownDate,
  loadTownAtlas,
  trophySpriteStyle,
} from "./town-ui.js";
import { taskDisplayTitle } from "./conversation.js";

const props = defineProps({
  api: Function,
  groupId: String,
  trophies: { type: Array, default: () => [] },
  employees: { type: Array, default: () => [] },
  workMembers: { type: Array, default: () => [] },
  atlasData: Object,
  readonly: Boolean,
});

const emit = defineEmits(["close", "open-task", "claimed", "notice"]);

const localAtlas = ref(props.atlasData || null);
const claimOpen = ref(false);
const selectedTaskKey = ref("");
const customTitle = ref("");
const customSubtitle = ref("");
const selectedIcon = ref("");
const claiming = ref(false);
const error = ref("");
const filterSource = ref("all"); // all | real_task

const empMap = computed(() => new Map((props.employees || []).map((e) => [e.id, e])));
const claimedTaskIds = computed(() => new Set((props.trophies || []).map((t) => t.taskId).filter(Boolean)));

const completedTasks = computed(() => {
  const list = [];
  for (const member of props.workMembers || []) {
    for (const task of member.tasks || []) {
      if (task.status === "done" || task.status === "sealed") {
        list.push({
          key: `${member.id}:${task.id}`,
          taskId: task.id,
          employeeId: member.id,
          employeeName: member.name || empMap.value.get(member.id)?.name || "成员",
          title: taskDisplayTitle(task),
          finishedAt: task.finishedAt || task.updatedAt || task.createdAt || 0,
          claimed: claimedTaskIds.value.has(task.id),
        });
      }
    }
  }
  return list.sort((a, b) => b.finishedAt - a.finishedAt);
});

const claimableTasks = computed(() => completedTasks.value.filter((t) => !t.claimed));

const filteredTrophies = computed(() => {
  const rows = [...(props.trophies || [])].sort((a, b) => (b.earnedAt || 0) - (a.earnedAt || 0));
  if (filterSource.value === "all") return rows;
  return rows.filter((t) => t.source === filterSource.value);
});

function spriteStyle(icon) {
  return trophySpriteStyle(props.atlasData || localAtlas.value, icon, 48);
}

function smallSpriteStyle(icon) {
  return trophySpriteStyle(props.atlasData || localAtlas.value, icon, 28);
}

function sourceLabel(source) {
  if (source === "real_task") return "真实交付";
  if (source === "side_quest") return "团队纪念";
  return "工作室纪念";
}

function openTrophy(trophy) {
  if (trophy.source === "real_task" && trophy.taskId) {
    const memberId = trophy.employeeIds?.[0]
      || completedTasks.value.find((t) => t.taskId === trophy.taskId)?.employeeId
      || (props.workMembers || []).find((m) => (m.tasks || []).some((t) => t.id === trophy.taskId))?.id;
    if (memberId) {
      emit("open-task", { employeeId: memberId, taskId: trophy.taskId, title: trophy.subtitle || trophy.title });
    }
  }
}

async function claimSelectedTask() {
  if (props.readonly || claiming.value) return;
  const chosen = claimableTasks.value.find((t) => t.key === selectedTaskKey.value);
  if (!chosen && !customTitle.value.trim()) {
    error.value = "请选择一项已完成任务，或输入纪念物名称";
    return;
  }
  claiming.value = true;
  error.value = "";
  try {
    const payload = chosen
      ? {
          taskId: chosen.taskId,
          ...(customTitle.value.trim() ? { title: customTitle.value.trim() } : {}),
          ...(customSubtitle.value.trim() ? { subtitle: customSubtitle.value.trim() } : {}),
          ...(selectedIcon.value ? { icon: selectedIcon.value } : {}),
        }
      : {
          title: customTitle.value.trim(),
          subtitle: customSubtitle.value.trim() || "凝结着团队并肩协作的高光回忆",
          icon: selectedIcon.value || "golden_scroll",
        };
    const trophy = await props.api(`/groups/${encodeURIComponent(props.groupId)}/town/trophies`, "POST", payload);
    customTitle.value = "";
    customSubtitle.value = "";
    selectedTaskKey.value = "";
    selectedIcon.value = "";
    claimOpen.value = false;
    emit("claimed", trophy);
    emit("notice", `已将「${trophy.title}」摆上工作室纪念架`);
  } catch (e) {
    error.value = e?.message || "留念摆件保存失败";
  } finally {
    claiming.value = false;
  }
}

function onKeydown(e) {
  if (e.key === "Escape") {
    if (typeof document !== "undefined" && document.querySelector(".town-task-backdrop, .vega-lightbox")) return;
    e.preventDefault();
    e.stopPropagation();
    emit("close");
  }
}

onMounted(() => {
  window.addEventListener("keydown", onKeydown, true);
  if (!localAtlas.value) {
    void loadTownAtlas().then((res) => { if (res?.data) localAtlas.value = res.data; });
  }
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown, true);
});
</script>

<template>
  <div class="town-modal-backdrop" :data-town-theme="theme === 'ink-dark' ? 'dark' : 'light'" role="presentation" @click.self="emit('close')">
    <section class="town-modal trophy-modal" role="dialog" aria-modal="true" aria-label="工作室纪念陈列架">
      <header class="trophy-head">
        <div class="trophy-title-wrap">
          <span class="trophy-emblem" aria-hidden="true">🏆</span>
          <div>
            <h2>工作室荣誉架</h2>
            <p>每一项关键交付都会凝结成永久摆件陈列于工作室展架；点击真实交付摆件可一键复盘产物。</p>
          </div>
        </div>
        <button type="button" class="glass-icon-btn" aria-label="关闭荣誉架" title="关闭 (Esc)" @click="emit('close')">
          <Icon name="close" :size="15" />
        </button>
      </header>

      <div class="trophy-toolbar">
        <div class="filter-pills" role="tablist" aria-label="纪念物筛选">
          <button type="button" class="pill-btn" :class="{ active: filterSource === 'all' }" @click="filterSource = 'all'">
            全部 ({{ trophies.length }})
          </button>
          <button type="button" class="pill-btn" :class="{ active: filterSource === 'real_task' }" @click="filterSource = 'real_task'">
            📋 真实交付 ({{ trophies.filter((t) => t.source === 'real_task').length }})
          </button>
        </div>
        <button
          v-if="!readonly"
          type="button"
          class="claim-toggle-btn"
          :class="{ open: claimOpen }"
          @click="claimOpen = !claimOpen"
        >
          <Icon :name="claimOpen ? 'close' : 'plus'" :size="14" />
          <span>{{ claimOpen ? "收起留念表单" : "新增留念入架" }}</span>
        </button>
      </div>

      <p v-if="error" class="glass-error" role="alert">{{ error }}</p>

      <form v-if="claimOpen && !readonly" class="claim-panel" @submit.prevent="claimSelectedTask">
        <div class="claim-grid">
          <label class="claim-field">
            <span>选择已完成的真实任务（自动匹配纪念物样式与复盘锚点）</span>
            <select v-model="selectedTaskKey">
              <option value="">— 手动创建自由纪念物，或从下方选一项真实任务 —</option>
              <option v-for="t in claimableTasks" :key="t.key" :value="t.key">
                [{{ t.employeeName }}] {{ t.title }}
              </option>
            </select>
          </label>
          <div class="claim-row-2">
            <label class="claim-field">
              <span>摆件铭牌（选填，留空自动命名）</span>
              <input v-model="customTitle" maxlength="28" placeholder="例如：通宵攻关台灯、502 捉虫瓶" />
            </label>
            <label class="claim-field">
              <span>简短题记（选填）</span>
              <input v-model="customSubtitle" maxlength="64" placeholder="记录那一刻的高光回忆…" />
            </label>
          </div>
          <div class="icon-picker">
            <span class="picker-label">摆件样式（留空按任务类型自动挑选）</span>
            <div class="icon-picker-grid">
              <button
                type="button"
                class="icon-opt"
                :class="{ active: selectedIcon === '' }"
                @click="selectedIcon = ''"
              >
                <span class="auto-badge">✨</span>
                <small>自动</small>
              </button>
              <button
                v-for="iconId in TOWN_TROPHY_ICONS"
                :key="iconId"
                type="button"
                class="icon-opt"
                :class="{ active: selectedIcon === iconId }"
                :title="TOWN_TROPHY_ICON_LABELS[iconId]"
                @click="selectedIcon = iconId"
              >
                <span v-if="smallSpriteStyle(iconId)" class="pixel-sprite" :style="smallSpriteStyle(iconId)"></span>
                <span v-else class="auto-badge">🏅</span>
                <small>{{ TOWN_TROPHY_ICON_LABELS[iconId] }}</small>
              </button>
            </div>
          </div>
        </div>
        <div class="claim-actions">
          <button type="button" class="glass-ghost-btn" @click="claimOpen = false">取消</button>
          <button type="submit" class="glass-primary-btn" :disabled="claiming">
            {{ claiming ? "正在镌刻上架…" : "🏆 摆上纪念架" }}
          </button>
        </div>
      </form>

      <div class="shelf-scroll">
        <div v-if="!filteredTrophies.length" class="shelf-empty">
          <div class="empty-plaque">
            <span class="empty-icon">🏆</span>
            <strong>陈列架还是空的</strong>
            <p>完成一项团队真实任务并点击「留念入架」，即可把高光成果永久陈列在这里！</p>
          </div>
        </div>

        <div v-else class="shelf-grid">
          <article
            v-for="trophy in filteredTrophies"
            :key="trophy.id"
            class="trophy-card"
            :class="{ clickable: trophy.source === 'real_task' && !!trophy.taskId }"
            :tabindex="trophy.source === 'real_task' && trophy.taskId ? 0 : undefined"
            @click="openTrophy(trophy)"
            @keydown.enter="openTrophy(trophy)"
          >
            <div class="pedestal">
              <div class="pedestal-glow" aria-hidden="true"></div>
              <span
                v-if="spriteStyle(trophy.icon)"
                class="trophy-sprite"
                :style="spriteStyle(trophy.icon)"
                role="img"
                :aria-label="TOWN_TROPHY_ICON_LABELS[trophy.icon] || trophy.title"
              ></span>
              <span v-else class="trophy-sprite-fallback" aria-hidden="true">🏆</span>
              <div class="pedestal-base" aria-hidden="true"></div>
            </div>

            <div class="trophy-meta">
              <div class="trophy-badges">
                <span class="source-tag" :class="'src-' + trophy.source">{{ sourceLabel(trophy.source) }}</span>
                <span v-if="trophy.flavorTag" class="flavor-tag">{{ trophy.flavorTag }}</span>
              </div>
              <h3 class="trophy-name" :title="trophy.title">{{ trophy.title }}</h3>
              <p class="trophy-sub" :title="trophy.subtitle">{{ trophy.subtitle }}</p>
              <div class="trophy-foot">
                <div class="trophy-actors">
                  <span
                    v-for="eid in (trophy.employeeIds || []).slice(0, 4)"
                    :key="eid"
                    class="actor-chip"
                    :title="empMap.get(eid)?.name || '成员'"
                  >
                    <span class="actor-ava">
                      <EmployeeAvatar :employee-id="eid" :name="empMap.get(eid)?.name || ''" :avatar="empMap.get(eid)?.avatar || ''" />
                    </span>
                    <span>{{ empMap.get(eid)?.name || "成员" }}</span>
                  </span>
                </div>
                <time class="trophy-date">{{ formatShortTownDate(trophy.earnedAt) }}</time>
              </div>
              <div v-if="trophy.source === 'real_task' && trophy.taskId" class="review-cue">
                <span>点击直达历史任务复盘</span>
                <Icon name="right" :size="12" />
              </div>
            </div>
          </article>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.town-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  place-items: center;
  padding: 18px;
  background: rgba(15, 23, 42, 0.36);
  backdrop-filter: blur(10px);
}
.town-modal-backdrop[data-town-theme="dark"] {
  background: rgba(5, 8, 18, 0.64);
}
.trophy-modal {
  display: flex;
  flex-direction: column;
  width: min(860px, 100%);
  max-width: 100%;
  min-width: 0;
  max-height: min(86vh, 760px);
  overflow: hidden;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 18px;
  background: rgba(255, 255, 255, 0.94);
  color: #15181e;
  box-shadow: 0 24px 68px rgba(15, 23, 42, 0.2), 0 4px 16px rgba(15, 23, 42, 0.06);
  backdrop-filter: blur(14px) saturate(140%);
}
.trophy-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex: none;
  min-width: 0;
  padding: 16px 20px 14px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.08);
  background: rgba(248, 250, 252, 0.86);
}
.trophy-title-wrap {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 1;
  min-width: 0;
}
.trophy-title-wrap > div {
  flex: 1;
  min-width: 0;
}
.trophy-emblem {
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  border: 1px solid rgba(217, 119, 6, 0.22);
  border-radius: 12px;
  background: linear-gradient(135deg, rgba(254, 243, 199, 0.92) 0%, rgba(255, 251, 235, 0.96) 100%);
  font-size: 20px;
  flex: none;
}
.trophy-head h2 {
  margin: 0;
  font-size: 16.5px;
  font-weight: 700;
  letter-spacing: -0.01em;
  color: #15181e;
}
.trophy-head p {
  margin: 3px 0 0;
  font-size: 12px;
  color: #64748b;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.glass-icon-btn {
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 30px;
  height: 30px;
  min-height: 30px;
  padding: 0;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.82);
  color: #475569;
}
.glass-icon-btn:hover {
  background: #ffffff;
  color: #15181e;
}
.trophy-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  flex: none;
  min-width: 0;
  padding: 10px 18px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.07);
  background: rgba(248, 250, 252, 0.65);
}
.filter-pills {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}
.pill-btn {
  min-height: 28px;
  padding: 0 11px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.85);
  color: #475569;
  font-size: 12px;
  font-weight: 500;
}
.pill-btn.active {
  border-color: rgba(40, 96, 225, 0.36);
  background: #2860e1;
  color: #ffffff;
  font-weight: 600;
}
.claim-toggle-btn {
  flex: none;
  white-space: nowrap;
  min-height: 30px;
  padding: 0 12px;
  border: 1px solid rgba(40, 96, 225, 0.28);
  border-radius: 9px;
  background: rgba(235, 241, 255, 0.88);
  color: #1c4cbc;
  font-size: 12px;
  font-weight: 600;
}
.claim-toggle-btn:hover {
  background: rgba(219, 232, 255, 0.96);
}
.glass-error {
  flex: none;
  margin: 10px 18px 0;
  padding: 8px 12px;
  border: 1px solid rgba(220, 38, 38, 0.3);
  border-radius: 10px;
  background: rgba(254, 242, 242, 0.92);
  color: #b91c1c;
  font-size: 12px;
  font-weight: 500;
  overflow-wrap: anywhere;
}
.claim-panel {
  flex: none;
  min-width: 0;
  max-width: 100%;
  overflow-x: hidden;
  margin: 12px 18px 0;
  padding: 14px;
  border: 1px solid rgba(15, 23, 42, 0.09);
  border-radius: 13px;
  background: rgba(248, 250, 252, 0.85);
}
.claim-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  min-width: 0;
}
.claim-row-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  min-width: 0;
}
.claim-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  color: #475569;
  font-size: 12px;
  font-weight: 600;
}
.claim-field input,
.claim-field select {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  border: 1px solid rgba(15, 23, 42, 0.14);
  border-radius: 9px;
  background: #ffffff;
  color: #15181e;
}
.icon-picker {
  min-width: 0;
}
.picker-label {
  display: block;
  margin-bottom: 6px;
  color: #475569;
  font-size: 12px;
  font-weight: 600;
}
.icon-picker-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(76px, 100%), 1fr));
  gap: 6px;
  min-width: 0;
}
.icon-opt {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  min-width: 0;
  overflow: hidden;
  padding: 7px 4px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 10px;
  background: #ffffff;
  color: #475569;
}
.icon-opt.active {
  border-color: rgba(40, 96, 225, 0.45);
  background: rgba(235, 241, 255, 0.88);
  color: #1c4cbc;
}
.icon-opt small {
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}
.auto-badge {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  font-size: 16px;
}
.pixel-sprite {
  display: inline-block;
  image-rendering: pixelated;
}
.claim-actions {
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
  margin-top: 12px;
}
.glass-ghost-btn {
  flex: none;
  white-space: nowrap;
  min-height: 32px;
  padding: 0 12px;
  border: 1px solid rgba(15, 23, 42, 0.12);
  border-radius: 9px;
  background: #ffffff;
  color: #475569;
  font-weight: 500;
}
.glass-primary-btn {
  flex: none;
  white-space: nowrap;
  min-height: 32px;
  padding: 0 14px;
  border: 1px solid #2860e1;
  border-radius: 9px;
  background: #2860e1;
  color: #ffffff;
  font-weight: 600;
}
.glass-primary-btn:hover:not(:disabled) {
  background: #1f51c4;
  border-color: #1f51c4;
  color: #ffffff;
}
.shelf-scroll {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 16px 18px 20px;
}
.shelf-empty {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  place-items: center;
  min-width: 0;
  padding: 36px 16px;
}
.empty-plaque {
  display: grid;
  justify-items: center;
  gap: 6px;
  width: min(380px, 100%);
  max-width: 100%;
  min-width: 0;
  overflow-wrap: anywhere;
  padding: 24px;
  border: 1px dashed rgba(15, 23, 42, 0.16);
  border-radius: 14px;
  background: rgba(248, 250, 252, 0.72);
  text-align: center;
}
.empty-icon {
  font-size: 30px;
}
.empty-plaque strong {
  font-size: 14px;
  color: #15181e;
}
.empty-plaque p {
  font-size: 12px;
  color: #64748b;
  line-height: 1.55;
}
.shelf-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(248px, 100%), 1fr));
  gap: 14px;
  min-width: 0;
}
.trophy-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  padding: 14px;
  border: 1px solid rgba(15, 23, 42, 0.09);
  border-radius: 14px;
  background: #ffffff;
  box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);
  transition: transform 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
}
.trophy-card.clickable {
  cursor: pointer;
}
.trophy-card.clickable:hover {
  transform: translateY(-2px);
  border-color: rgba(40, 96, 225, 0.34);
  box-shadow: 0 10px 26px rgba(15, 23, 42, 0.09);
}
.pedestal {
  position: relative;
  display: grid;
  place-items: center;
  height: 84px;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 11px;
  background: radial-gradient(circle at 50% 42%, #ffffff 0%, #f1f5f9 68%, #e2e8f0 100%);
  overflow: hidden;
}
.pedestal-glow {
  position: absolute;
  width: 60px;
  height: 60px;
  border-radius: 50%;
  background: radial-gradient(circle, rgba(250, 204, 21, 0.36) 0%, transparent 72%);
}
.trophy-sprite {
  position: relative;
  z-index: 2;
  display: block;
  filter: drop-shadow(0 4px 6px rgba(15, 23, 42, 0.18));
}
.trophy-sprite-fallback {
  position: relative;
  z-index: 2;
  font-size: 34px;
}
.pedestal-base {
  position: absolute;
  bottom: 7px;
  width: 64px;
  height: 7px;
  border-radius: 999px;
  background: linear-gradient(180deg, rgba(148, 163, 184, 0.42) 0%, rgba(100, 116, 139, 0.56) 100%);
}
.trophy-meta {
  display: flex;
  flex-direction: column;
  gap: 5px;
  flex: 1;
  min-width: 0;
}
.trophy-badges {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  min-width: 0;
}
.source-tag {
  max-width: 100%;
  min-width: 0;
  overflow-wrap: anywhere;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
}
.source-tag.src-real_task {
  background: rgba(217, 119, 6, 0.12);
  color: #b45309;
}
.source-tag.src-side_quest {
  background: rgba(22, 131, 74, 0.12);
  color: #15803d;
}
.source-tag.src-world_event {
  background: rgba(124, 92, 230, 0.12);
  color: #6d28d9;
}
.flavor-tag {
  max-width: 100%;
  min-width: 0;
  overflow-wrap: anywhere;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.05);
  color: #64748b;
  font-size: 10.5px;
  font-weight: 500;
}
.trophy-name {
  margin: 0;
  min-width: 0;
  font-size: 14px;
  font-weight: 700;
  color: #15181e;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.trophy-sub {
  margin: 0;
  min-width: 0;
  font-size: 12px;
  color: #475569;
  line-height: 1.5;
  overflow-wrap: anywhere;
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.trophy-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
  margin-top: auto;
  padding-top: 7px;
  border-top: 1px solid rgba(15, 23, 42, 0.06);
}
.trophy-actors {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  min-width: 0;
}
.actor-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
  padding: 1px 7px 1px 2px;
  border-radius: 999px;
  background: rgba(248, 250, 252, 0.9);
  border: 1px solid rgba(15, 23, 42, 0.08);
  font-size: 11px;
  color: #334155;
}
.actor-chip > span:last-child {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.actor-ava {
  display: inline-grid;
  flex: none;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  overflow: hidden;
}
.trophy-date {
  flex: none;
  font-family: var(--mono);
  font-size: 10.5px;
  color: #64748b;
  white-space: nowrap;
}
.review-cue {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 3px;
  font-size: 11.5px;
  font-weight: 600;
  color: #2860e1;
}

/* Dark Glass Theme (ink-dark) */
[data-town-theme="dark"] .trophy-modal {
  background: rgba(18, 24, 41, 0.94);
  color: #eef2ff;
  border-color: rgba(148, 174, 240, 0.18);
  box-shadow: 0 28px 72px rgba(2, 5, 14, 0.68), inset 0 1px 0 rgba(255, 255, 255, 0.05);
}
[data-town-theme="dark"] .trophy-head {
  background: rgba(14, 19, 34, 0.88);
  border-bottom-color: rgba(148, 174, 240, 0.13);
}
[data-town-theme="dark"] .trophy-emblem {
  border-color: rgba(245, 196, 105, 0.3);
  background: rgba(245, 196, 105, 0.14);
}
[data-town-theme="dark"] .trophy-head h2,
[data-town-theme="dark"] .trophy-name,
[data-town-theme="dark"] .empty-plaque strong {
  color: #eef2ff;
}
[data-town-theme="dark"] .trophy-head p,
[data-town-theme="dark"] .trophy-sub,
[data-town-theme="dark"] .trophy-date,
[data-town-theme="dark"] .empty-plaque p {
  color: #94a3c4;
}
[data-town-theme="dark"] .glass-icon-btn,
[data-town-theme="dark"] .glass-ghost-btn {
  background: rgba(255, 255, 255, 0.05);
  border-color: rgba(148, 174, 240, 0.16);
  color: #cbd5f0;
}
[data-town-theme="dark"] .trophy-toolbar {
  background: rgba(14, 19, 34, 0.64);
  border-bottom-color: rgba(148, 174, 240, 0.12);
}
[data-town-theme="dark"] .pill-btn {
  background: rgba(255, 255, 255, 0.04);
  border-color: rgba(148, 174, 240, 0.16);
  color: #cbd5f0;
}
[data-town-theme="dark"] .pill-btn.active {
  background: #3b6ef5;
  border-color: rgba(122, 162, 255, 0.45);
  color: #ffffff;
}
[data-town-theme="dark"] .claim-toggle-btn {
  background: rgba(122, 162, 255, 0.16);
  border-color: rgba(122, 162, 255, 0.36);
  color: #c7d9ff;
}
[data-town-theme="dark"] .claim-panel {
  background: rgba(24, 32, 54, 0.8);
  border-color: rgba(148, 174, 240, 0.16);
}
[data-town-theme="dark"] .claim-field,
[data-town-theme="dark"] .picker-label {
  color: #cbd5f0;
}
[data-town-theme="dark"] .claim-field input,
[data-town-theme="dark"] .claim-field select,
[data-town-theme="dark"] .icon-opt {
  background: rgba(14, 19, 34, 0.86);
  border-color: rgba(148, 174, 240, 0.18);
  color: #eef2ff;
}
[data-town-theme="dark"] .icon-opt.active {
  background: rgba(122, 162, 255, 0.22);
  border-color: rgba(122, 162, 255, 0.48);
  color: #dce7ff;
}
[data-town-theme="dark"] .empty-plaque {
  background: rgba(24, 32, 54, 0.62);
  border-color: rgba(148, 174, 240, 0.18);
}
[data-town-theme="dark"] .trophy-card {
  background: rgba(26, 34, 56, 0.78);
  border-color: rgba(148, 174, 240, 0.14);
  box-shadow: 0 4px 16px rgba(2, 5, 14, 0.3);
}
[data-town-theme="dark"] .trophy-card.clickable:hover {
  border-color: rgba(122, 162, 255, 0.44);
}
[data-town-theme="dark"] .pedestal {
  background: radial-gradient(circle at 50% 42%, rgba(56, 72, 114, 0.65) 0%, rgba(22, 29, 48, 0.92) 72%, rgba(14, 19, 34, 0.96) 100%);
  border-color: rgba(148, 174, 240, 0.14);
}
[data-town-theme="dark"] .trophy-foot {
  border-top-color: rgba(148, 174, 240, 0.12);
}
[data-town-theme="dark"] .actor-chip {
  background: rgba(14, 19, 34, 0.75);
  border-color: rgba(148, 174, 240, 0.16);
  color: #dce5fa;
}
[data-town-theme="dark"] .source-tag.src-real_task { background: rgba(245, 196, 105, 0.18); color: #fde68a; }
[data-town-theme="dark"] .source-tag.src-side_quest { background: rgba(74, 222, 128, 0.16); color: #86efac; }
[data-town-theme="dark"] .source-tag.src-world_event { background: rgba(167, 139, 250, 0.18); color: #ddd6fe; }
[data-town-theme="dark"] .flavor-tag {
  background: rgba(148, 174, 240, 0.12);
  color: #b7c4e0;
}
[data-town-theme="dark"] .review-cue {
  color: #7aa2ff;
}

@media (max-width: 767px) {
  .town-modal-backdrop {
    padding: 0;
  }
  .trophy-modal {
    width: 100%;
    max-height: var(--app-height, 100dvh);
    height: var(--app-height, 100dvh);
    border: 0;
    border-radius: 0;
  }
  .trophy-head {
    padding: max(12px, env(safe-area-inset-top, 0px)) max(14px, env(safe-area-inset-right, 0px)) 12px max(14px, env(safe-area-inset-left, 0px));
  }
  .trophy-toolbar {
    padding: 10px max(14px, env(safe-area-inset-right, 0px)) 10px max(14px, env(safe-area-inset-left, 0px));
  }
  .shelf-scroll {
    padding: 14px max(14px, env(safe-area-inset-right, 0px)) max(18px, env(safe-area-inset-bottom, 0px)) max(14px, env(safe-area-inset-left, 0px));
  }
  .glass-icon-btn {
    width: 40px;
    height: 40px;
    min-height: 40px;
  }
  .pill-btn,
  .claim-toggle-btn,
  .glass-ghost-btn,
  .glass-primary-btn {
    min-height: 40px;
  }
  .claim-field input,
  .claim-field select {
    font-size: 16px;
    min-height: 40px;
  }
}

@media (max-width: 640px) {
  .claim-row-2 {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (pointer: coarse) {
  .glass-icon-btn {
    width: 40px;
    height: 40px;
    min-height: 40px;
  }
  .pill-btn,
  .claim-toggle-btn,
  .glass-ghost-btn,
  .glass-primary-btn {
    min-height: 40px;
  }
  .claim-field input,
  .claim-field select {
    font-size: 16px;
    min-height: 40px;
  }
}
</style>
