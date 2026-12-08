<script setup vapor>
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import Icon from "./Icon.vue";
import PixelAvatar from "./PixelAvatar.vue";
import { theme } from "./theme.js";
import {
  CHRONICLE_KIND_META,
  formatChronicleWeather,
  formatShortTownDate,
  getPixelPropsForAvatar,
  getZoneLabel,
} from "./town-ui.js";

const props = defineProps({
  api: Function,
  groupId: String,
  groupName: String,
  latestChronicle: Object,
  employees: { type: Array, default: () => [] },
});

const emit = defineEmits(["close", "focus-story", "marked-read"]);

const issues = shallowRef(props.latestChronicle ? [props.latestChronicle] : []);
const activeIndex = ref(0);
const loading = ref(false);
const error = ref("");

const empMap = computed(() => new Map((props.employees || []).map((e) => [e.id, e])));
const activeIssue = computed(() => issues.value[activeIndex.value] || props.latestChronicle || null);

async function fetchChronicles() {
  if (!props.api || !props.groupId) return;
  loading.value = true;
  error.value = "";
  try {
    const list = await props.api(`/groups/${encodeURIComponent(props.groupId)}/town/chronicles?markRead=1`);
    if (Array.isArray(list)) {
      issues.value = list;
      activeIndex.value = 0;
      emit("marked-read");
    }
  } catch (e) {
    error.value = e?.message || "加载工作室晨报失败";
  } finally {
    loading.value = false;
  }
}

function storyActors(item) {
  return (item.involvedEmployeeIds || [])
    .map((id) => {
      const emp = empMap.value.get(id);
      if (!emp) return null;
      return { id, name: emp.name, ...getPixelPropsForAvatar(emp.avatar, emp.id) };
    })
    .filter(Boolean);
}

function kindInfo(kind) {
  return CHRONICLE_KIND_META[kind] || CHRONICLE_KIND_META.quirk;
}

function clickStory(item) {
  const leadId = item.involvedEmployeeIds?.find((id) => empMap.value.has(id)) || item.involvedEmployeeIds?.[0] || "";
  const draft = item.chatPromptHint || `刚在《工作室晨报》看到「${item.headline}」，来聊聊当时发生了什么！`;
  emit("focus-story", {
    employeeId: leadId,
    zone: item.zone,
    draft,
    headline: item.headline,
  });
}

function onKeydown(e) {
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    emit("close");
  }
}

onMounted(() => {
  window.addEventListener("keydown", onKeydown, true);
  void fetchChronicles();
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown, true);
});
</script>

<template>
  <div class="town-modal-backdrop" :data-town-theme="theme === 'ink-dark' ? 'dark' : 'light'" role="presentation" @click.self="emit('close')">
    <section class="gazette-modal" role="dialog" aria-modal="true" aria-label="工作室晨报">
      <header class="gazette-masthead">
        <div class="masthead-top">
          <div class="masthead-brand">
            <span class="edition-badge">📰 工作室晨报</span>
            <span class="edition-meta" v-if="activeIssue">
              第 {{ activeIssue.issueNumber }} 期 · 第 {{ activeIssue.townDay }} 日
              <template v-if="activeIssue.offlineHours"> · 离屏 {{ activeIssue.offlineHours }}h 精选</template>
            </span>
          </div>
          <button type="button" class="glass-close-btn" aria-label="关闭晨报" title="关闭 (Esc)" @click="emit('close')">
            <Icon name="close" :size="15" />
          </button>
        </div>

        <div class="masthead-title">
          <h1>{{ groupName || "织星工作室" }} · 晨报简讯</h1>
          <span v-if="activeIssue" class="weather-pill">{{ formatChronicleWeather(activeIssue.weatherSummary) }}</span>
        </div>

        <p v-if="activeIssue" class="masthead-sub">
          {{ activeIssue.subtitle || "团队交付进展、茶水间趣闻与工作室日常精选" }}
        </p>
      </header>

      <nav v-if="issues.length > 1" class="issue-rail" aria-label="往期晨报">
        <button
          v-for="(issue, idx) in issues"
          :key="issue.id"
          type="button"
          class="issue-tab"
          :class="{ active: idx === activeIndex }"
          @click="activeIndex = idx"
        >
          第 {{ issue.issueNumber }} 期 · 第 {{ issue.townDay }} 日
        </button>
      </nav>

      <div class="gazette-body">
        <p v-if="error" class="gazette-error" role="alert">{{ error }}</p>

        <div v-if="loading && !activeIssue" class="gazette-empty">
          <span class="spinner" aria-hidden="true"></span>
          <span>正在整理最新一期工作室晨报…</span>
        </div>

        <div v-else-if="!activeIssue" class="gazette-empty">
          <span class="empty-stamp">📰</span>
          <strong>今日晨报尚未发布</strong>
          <p>团队成员正在积累最新进展与茶水间趣闻。离屏一段时间返回或度过一个完整周期后，内勤阿羽会自动送上精选简报。</p>
        </div>

        <div v-else class="stories-layout">
          <div class="headline-banner">
            <span class="headline-kicker">头条导读</span>
            <h2>{{ activeIssue.title }}</h2>
            <time>{{ formatShortTownDate(activeIssue.createdAt) }}</time>
          </div>

          <div class="stories-grid">
            <article
              v-for="item in activeIssue.items || []"
              :key="item.id"
              class="story-card"
              tabindex="0"
              @click="clickStory(item)"
              @keydown.enter="clickStory(item)"
            >
              <div class="story-top">
                <span class="story-kind" :class="'tone-' + kindInfo(item.kind).tone">
                  {{ kindInfo(item.kind).icon }} {{ kindInfo(item.kind).label }}
                </span>
                <span class="story-zone">📍 {{ getZoneLabel(item.zone) }}</span>
              </div>

              <h3 class="story-headline">{{ item.headline }}</h3>
              <p class="story-body">{{ item.body }}</p>

              <footer class="story-foot">
                <div class="story-portraits">
                  <div v-for="actor in storyActors(item)" :key="actor.id" class="portrait-pill">
                    <span class="mini-pixel">
                      <PixelAvatar :role="actor.role" :hex="actor.hex" />
                    </span>
                    <span>{{ actor.name }}</span>
                  </div>
                </div>
                <span class="chat-link-cta">
                  去聊当事人
                  <Icon name="right" :size="12" />
                </span>
              </footer>
            </article>
          </div>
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
.gazette-modal {
  display: flex;
  flex-direction: column;
  width: min(840px, 100%);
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
.gazette-masthead {
  flex: none;
  min-width: 0;
  padding: 16px 20px 14px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.08);
  background: rgba(248, 250, 252, 0.84);
}
.masthead-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  margin-bottom: 10px;
}
.masthead-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  flex-wrap: wrap;
  min-width: 0;
}
.edition-badge {
  flex: none;
  padding: 2px 9px;
  border: 1px solid rgba(40, 96, 225, 0.24);
  border-radius: 999px;
  background: rgba(40, 96, 225, 0.09);
  color: #1c4cbc;
  font-size: 11px;
  font-weight: 600;
}
.edition-meta {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  font-size: 11.5px;
  font-weight: 500;
  color: #64748b;
}
.glass-close-btn {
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
.glass-close-btn:hover {
  background: #ffffff;
  color: #15181e;
}
.masthead-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  min-width: 0;
}
.masthead-title h1 {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: 19px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: #15181e;
}
.weather-pill {
  flex: none;
  max-width: 100%;
  overflow-wrap: anywhere;
  padding: 3px 10px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.85);
  font-size: 11.5px;
  font-weight: 500;
  color: #475569;
}
.masthead-sub {
  margin: 6px 0 0;
  overflow-wrap: anywhere;
  font-size: 12.5px;
  color: #64748b;
}
.issue-rail {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
  min-width: 0;
  padding: 8px 20px;
  overflow-x: auto;
  border-bottom: 1px solid rgba(15, 23, 42, 0.07);
  background: rgba(248, 250, 252, 0.65);
}
.issue-tab {
  flex: none;
  min-height: 27px;
  padding: 0 11px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.8);
  color: #475569;
  font-size: 11.5px;
  font-weight: 500;
}
.issue-tab.active {
  border-color: rgba(40, 96, 225, 0.36);
  background: #2860e1;
  color: #ffffff;
  font-weight: 600;
}
.gazette-body {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 16px 20px 22px;
}
.gazette-error {
  margin: 0 0 12px;
  padding: 9px 12px;
  border: 1px solid rgba(220, 38, 38, 0.3);
  border-radius: 10px;
  background: rgba(254, 242, 242, 0.9);
  color: #b91c1c;
  font-size: 12px;
  overflow-wrap: anywhere;
}
.gazette-empty {
  display: grid;
  justify-items: center;
  gap: 8px;
  min-width: 0;
  overflow-wrap: anywhere;
  padding: 40px 20px;
  text-align: center;
  color: #64748b;
}
.empty-stamp {
  font-size: 32px;
}
.gazette-empty strong {
  font-size: 14.5px;
  color: #15181e;
}
.gazette-empty p {
  max-width: 420px;
  font-size: 12.5px;
  line-height: 1.6;
}
.stories-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
  min-width: 0;
}
.headline-banner {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  min-width: 0;
  padding: 12px 15px;
  border: 1px solid rgba(40, 96, 225, 0.18);
  border-radius: 13px;
  background: linear-gradient(135deg, rgba(235, 241, 255, 0.72) 0%, rgba(248, 250, 252, 0.92) 100%);
}
.headline-kicker {
  flex: none;
  white-space: nowrap;
  padding: 2px 8px;
  border-radius: 999px;
  background: #2860e1;
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
}
.headline-banner h2 {
  flex: 1;
  min-width: 0;
  margin: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
  font-size: 15px;
  font-weight: 700;
  color: #15181e;
}
.headline-banner time {
  flex: none;
  white-space: nowrap;
  font-family: var(--mono);
  font-size: 11px;
  color: #64748b;
}
.stories-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(290px, 100%), 1fr));
  gap: 12px;
  min-width: 0;
}
.story-card {
  display: flex;
  flex-direction: column;
  gap: 9px;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  padding: 14px 15px;
  border: 1px solid rgba(15, 23, 42, 0.09);
  border-radius: 13px;
  background: #ffffff;
  box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);
  cursor: pointer;
  transition: transform 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
}
.story-card:hover,
.story-card:focus-visible {
  transform: translateY(-2px);
  border-color: rgba(40, 96, 225, 0.34);
  box-shadow: 0 10px 26px rgba(15, 23, 42, 0.09);
  outline: none;
}
.story-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}
.story-kind {
  flex: none;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}
.story-kind.tone-blue,
.story-kind.tone-gold { background: rgba(40, 96, 225, 0.1); color: #1c4cbc; }
.story-kind.tone-rose { background: rgba(225, 29, 72, 0.1); color: #be123c; }
.story-kind.tone-amber { background: rgba(217, 119, 6, 0.12); color: #b45309; }
.story-kind.tone-teal { background: rgba(14, 116, 144, 0.1); color: #0e7490; }
.story-kind.tone-sage { background: rgba(22, 131, 74, 0.11); color: #15803d; }
.story-zone {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 500;
  color: #64748b;
}
.story-headline {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
  font-size: 14px;
  font-weight: 700;
  color: #15181e;
  line-height: 1.4;
}
.story-body {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
  font-size: 12.5px;
  color: #475569;
  line-height: 1.62;
  flex: 1;
}
.story-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
  padding-top: 9px;
  border-top: 1px solid rgba(15, 23, 42, 0.06);
}
.story-portraits {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  min-width: 0;
}
.portrait-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
  padding: 2px 8px 2px 3px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 999px;
  background: rgba(248, 250, 252, 0.9);
  font-size: 11px;
  font-weight: 600;
  color: #334155;
}
.portrait-pill > span:last-child {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mini-pixel {
  display: inline-grid;
  flex: none;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  overflow: hidden;
}
.chat-link-cta {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: none;
  margin-left: auto;
  font-size: 11.5px;
  font-weight: 600;
  color: #2860e1;
  white-space: nowrap;
}

/* Dark Glass Theme (ink-dark) */
[data-town-theme="dark"] .gazette-modal {
  background: rgba(18, 24, 41, 0.94);
  color: #eef2ff;
  border-color: rgba(148, 174, 240, 0.18);
  box-shadow: 0 28px 72px rgba(2, 5, 14, 0.68), inset 0 1px 0 rgba(255, 255, 255, 0.05);
}
[data-town-theme="dark"] .gazette-masthead {
  background: rgba(14, 19, 34, 0.88);
  border-bottom-color: rgba(148, 174, 240, 0.13);
}
[data-town-theme="dark"] .edition-badge {
  border-color: rgba(122, 162, 255, 0.34);
  background: rgba(122, 162, 255, 0.16);
  color: #a9c4ff;
}
[data-town-theme="dark"] .masthead-title h1,
[data-town-theme="dark"] .headline-banner h2,
[data-town-theme="dark"] .story-headline,
[data-town-theme="dark"] .gazette-empty strong {
  color: #eef2ff;
}
[data-town-theme="dark"] .edition-meta,
[data-town-theme="dark"] .masthead-sub,
[data-town-theme="dark"] .headline-banner time,
[data-town-theme="dark"] .story-zone,
[data-town-theme="dark"] .gazette-empty p {
  color: #94a3c4;
}
[data-town-theme="dark"] .weather-pill,
[data-town-theme="dark"] .glass-close-btn {
  background: rgba(255, 255, 255, 0.05);
  border-color: rgba(148, 174, 240, 0.16);
  color: #cbd5f0;
}
[data-town-theme="dark"] .issue-rail {
  background: rgba(14, 19, 34, 0.65);
  border-bottom-color: rgba(148, 174, 240, 0.12);
}
[data-town-theme="dark"] .issue-tab {
  background: rgba(255, 255, 255, 0.04);
  border-color: rgba(148, 174, 240, 0.16);
  color: #cbd5f0;
}
[data-town-theme="dark"] .issue-tab.active {
  background: #3b6ef5;
  border-color: rgba(122, 162, 255, 0.45);
  color: #ffffff;
}
[data-town-theme="dark"] .headline-banner {
  border-color: rgba(122, 162, 255, 0.24);
  background: linear-gradient(135deg, rgba(40, 62, 114, 0.34) 0%, rgba(24, 32, 54, 0.72) 100%);
}
[data-town-theme="dark"] .story-card {
  background: rgba(26, 34, 56, 0.78);
  border-color: rgba(148, 174, 240, 0.14);
  box-shadow: 0 4px 16px rgba(2, 5, 14, 0.3);
}
[data-town-theme="dark"] .story-card:hover {
  border-color: rgba(122, 162, 255, 0.44);
}
[data-town-theme="dark"] .story-body {
  color: #b7c4e0;
}
[data-town-theme="dark"] .story-foot {
  border-top-color: rgba(148, 174, 240, 0.12);
}
[data-town-theme="dark"] .portrait-pill {
  background: rgba(14, 19, 34, 0.75);
  border-color: rgba(148, 174, 240, 0.16);
  color: #dce5fa;
}
[data-town-theme="dark"] .story-kind.tone-blue,
[data-town-theme="dark"] .story-kind.tone-gold { background: rgba(122, 162, 255, 0.18); color: #a9c4ff; }
[data-town-theme="dark"] .story-kind.tone-rose { background: rgba(251, 113, 133, 0.18); color: #fda4af; }
[data-town-theme="dark"] .story-kind.tone-amber { background: rgba(251, 191, 36, 0.18); color: #fde68a; }
[data-town-theme="dark"] .story-kind.tone-teal { background: rgba(56, 189, 248, 0.18); color: #7dd3fc; }
[data-town-theme="dark"] .story-kind.tone-sage { background: rgba(74, 222, 128, 0.16); color: #86efac; }
[data-town-theme="dark"] .chat-link-cta {
  color: #7aa2ff;
}
</style>
