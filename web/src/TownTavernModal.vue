<script setup vapor>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import Icon from "./Icon.vue";
import ChatMessage from "./ChatMessage.vue";
import { theme } from "./theme.js";
import { foldDeliveryVersionMessages } from "../../shared/delivery-version-history";

const props = defineProps({
  api: Function,
  groupId: String,
  groupName: String,
  employees: { type: Array, default: () => [] },
  messages: { type: Array, default: () => [] },
  avatars: Object,
  viewerId: String,
  taskStatus: Object,
  workTaskLookup: Object,
  readonly: Boolean,
});

const emit = defineEmits([
  "close",
  "send-group-message",
  "open-classic",
  "open-task",
  "open-employee",
]);

const error = ref("");
const logDraft = ref("");
const sendingLog = ref(false);
const logScroll = ref(null);

const empMap = computed(() => new Map((props.employees || []).map((e) => [e.id, e])));
const recentMessages = computed(() => foldDeliveryVersionMessages((props.messages || []).slice(-80), {
  taskById: props.workTaskLookup,
  taskStatus: props.taskStatus,
}));

function scrollToBottom() {
  void nextTick(() => {
    if (logScroll.value) logScroll.value.scrollTop = logScroll.value.scrollHeight;
  });
}

async function submitLogMessage() {
  const text = logDraft.value.trim();
  if (props.readonly || sendingLog.value || !text) return;
  sendingLog.value = true;
  error.value = "";
  try {
    await props.api(`/groups/${encodeURIComponent(props.groupId)}/messages`, "POST", { text });
    logDraft.value = "";
    emit("send-group-message", text);
    scrollToBottom();
  } catch (e) {
    error.value = e?.message || "群消息发送失败";
  } finally {
    sendingLog.value = false;
  }
}

const isCoarsePointer =
  typeof window !== "undefined"
  && typeof window.matchMedia === "function"
  && window.matchMedia("(pointer: coarse)").matches;
const logPlaceholder = isCoarsePointer
  ? "在群聊中发言（支持 @ 同事）…"
  : "在群聊中发言（支持 @ 同事，Enter 发送，Shift+Enter 换行）…";

function onLogKeydown(e) {
  if (e.isComposing || e.keyCode === 229) return;
  const coarse =
    typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(pointer: coarse)").matches;
  if (e.key === "Enter" && !e.shiftKey && !coarse) {
    e.preventDefault();
    void submitLogMessage();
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

watch(
  () => recentMessages.value.length,
  (len, prev) => {
    if (len > (prev || 0) && logScroll.value) {
      const el = logScroll.value;
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
      if (nearBottom) scrollToBottom();
    }
  },
);

onMounted(() => {
  window.addEventListener("keydown", onKeydown, true);
  scrollToBottom();
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown, true);
});
</script>

<template>
  <div class="town-modal-backdrop" :data-town-theme="theme === 'ink-dark' ? 'dark' : 'light'" role="presentation" @click.self="emit('close')">
    <section class="tavern-modal" role="dialog" aria-modal="true" aria-label="茶水间 · 群聊记录">
      <header class="tavern-head">
        <div class="tavern-title">
          <span class="tavern-emblem" aria-hidden="true">☕</span>
          <div>
            <h2>茶水间 · 群聊记录</h2>
            <p>{{ groupName ? `${groupName} · ` : "" }}共 {{ messages.length }} 条消息，可直接浏览上下文或 @ 同事发言。</p>
          </div>
        </div>
        <div class="head-actions">
          <button type="button" class="classic-jump-btn" @click="emit('open-classic')">
            切至分栏群聊
          </button>
          <button type="button" class="glass-close-btn" aria-label="关闭群聊记录" title="关闭 (Esc)" @click="emit('close')">
            <Icon name="close" :size="15" />
          </button>
        </div>
      </header>

      <p v-if="error" class="tavern-error" role="alert">{{ error }}</p>

      <div class="tavern-log-pane">
        <div ref="logScroll" class="log-scroll">
          <div v-if="!recentMessages.length" class="tavern-empty">
            <span class="empty-mug" aria-hidden="true">☕</span>
            <strong>群聊记录还是空的</strong>
            <p>发第一句消息打个招呼，或直接 @ 同事安排协作吧。</p>
          </div>
          <div v-for="msg in recentMessages" :key="msg.clientMessageId || msg.seq" class="log-row">
            <p v-if="msg.notice" class="log-notice">{{ msg.text }}</p>
            <ChatMessage
              v-else
              :message="msg"
              :hide-delivery-versions="readonly && !empMap.get(msg.author?.id)?.mine"
              :avatars="avatars"
              :viewer-id="viewerId"
              :group-id="groupId"
              :report-api="readonly ? undefined : api"
              :employee-id="msg.author?.id"
              :task-status="taskStatus"
              :task-by-id="workTaskLookup"
              :open-author="msg.author?.kind === 'employee' && empMap.has(msg.author.id)"
              @author="emit('open-employee', $event)"
              @task="(id, target) => emit('open-task', { message: msg, taskId: id, ...(target?.view ? { target } : {}) })"
            />
          </div>
        </div>
        <form v-if="!readonly" class="log-composer" @submit.prevent="submitLogMessage">
          <textarea
            v-model="logDraft"
            rows="2"
            maxlength="20000"
            :placeholder="logPlaceholder"
            @keydown="onLogKeydown"
          ></textarea>
          <button type="submit" class="start-btn" :disabled="sendingLog || !logDraft.trim()">
            {{ sendingLog ? "发送中…" : "发送" }}
          </button>
        </form>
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
.tavern-modal {
  display: flex;
  flex-direction: column;
  width: min(880px, 100%);
  max-width: 100%;
  min-width: 0;
  height: min(84vh, 780px);
  overflow: hidden;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 18px;
  background: rgba(255, 255, 255, 0.95);
  color: #15181e;
  box-shadow: 0 24px 68px rgba(15, 23, 42, 0.2), 0 4px 16px rgba(15, 23, 42, 0.06);
  backdrop-filter: blur(14px) saturate(140%);
}
.tavern-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
  padding: 14px 20px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.08);
  background: rgba(248, 250, 252, 0.88);
  flex: none;
}
.tavern-title {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 1;
  min-width: 0;
}
.tavern-title > div {
  flex: 1;
  min-width: 0;
}
.tavern-emblem {
  display: grid;
  place-items: center;
  width: 38px;
  height: 38px;
  border: 1px solid rgba(217, 119, 6, 0.2);
  border-radius: 11px;
  background: linear-gradient(135deg, rgba(254, 243, 199, 0.88) 0%, rgba(255, 247, 237, 0.96) 100%);
  font-size: 19px;
  flex: none;
}
.tavern-head h2 {
  margin: 0;
  overflow-wrap: anywhere;
  font-size: 16px;
  font-weight: 700;
  letter-spacing: -0.01em;
  color: #15181e;
}
.tavern-head p {
  margin: 2px 0 0;
  overflow-wrap: anywhere;
  font-size: 12px;
  color: #64748b;
}
.head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.classic-jump-btn {
  flex: none;
  white-space: nowrap;
  min-height: 30px;
  padding: 0 11px;
  border: 1px solid rgba(15, 23, 42, 0.12);
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.86);
  color: #334155;
  font-size: 12px;
  font-weight: 500;
}
.classic-jump-btn:hover {
  background: #ffffff;
  border-color: rgba(40, 96, 225, 0.3);
  color: #1c4cbc;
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
.tavern-error {
  flex: none;
  overflow-wrap: anywhere;
  margin: 10px 18px 0;
  padding: 8px 12px;
  border: 1px solid rgba(220, 38, 38, 0.3);
  border-radius: 10px;
  background: rgba(254, 242, 242, 0.92);
  color: #b91c1c;
  font-size: 12px;
  font-weight: 500;
}
.tavern-log-pane {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  min-width: 0;
  background: var(--surface, #ffffff);
}
.log-scroll {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 16px 20px;
}
.log-row {
  min-width: 0;
  max-width: 100%;
}
.tavern-empty {
  display: grid;
  justify-items: center;
  gap: 6px;
  min-width: 0;
  overflow-wrap: anywhere;
  padding: 48px 16px;
  border: 1px dashed rgba(15, 23, 42, 0.14);
  border-radius: 14px;
  background: rgba(248, 250, 252, 0.72);
  text-align: center;
}
.empty-mug {
  font-size: 28px;
}
.tavern-empty strong {
  font-size: 14px;
  color: #15181e;
}
.tavern-empty p {
  margin: 0;
  font-size: 12px;
  color: #64748b;
}
.log-notice {
  margin: 8px auto;
  overflow-wrap: anywhere;
  text-align: center;
  font-size: 11px;
  color: var(--muted);
}
.log-composer {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  min-width: 0;
  padding: 12px 16px;
  border-top: 1px solid rgba(15, 23, 42, 0.08);
  background: rgba(248, 250, 252, 0.88);
  flex: none;
}
.log-composer textarea {
  flex: 1;
  min-width: 0;
  max-width: 100%;
  border: 1px solid rgba(15, 23, 42, 0.14);
  border-radius: 10px;
  background: #ffffff;
  color: #15181e;
  resize: none;
  font-size: 13px;
}
.start-btn {
  min-height: 36px;
  padding: 0 16px;
  border: 1px solid #2860e1;
  border-radius: 10px;
  background: #2860e1;
  color: #ffffff;
  font-weight: 600;
  flex: none;
  white-space: nowrap;
}
.start-btn:hover:not(:disabled) {
  background: #1f51c4;
  border-color: #1f51c4;
}

/* Dark Glass Theme (ink-dark) */
[data-town-theme="dark"] .tavern-modal {
  background: rgba(18, 24, 41, 0.95);
  color: #eef2ff;
  border-color: rgba(148, 174, 240, 0.18);
  box-shadow: 0 28px 72px rgba(2, 5, 14, 0.68), inset 0 1px 0 rgba(255, 255, 255, 0.05);
}
[data-town-theme="dark"] .tavern-head {
  background: rgba(14, 19, 34, 0.9);
  border-bottom-color: rgba(148, 174, 240, 0.13);
}
[data-town-theme="dark"] .tavern-emblem {
  border-color: rgba(245, 196, 105, 0.28);
  background: rgba(245, 196, 105, 0.14);
}
[data-town-theme="dark"] .tavern-head h2,
[data-town-theme="dark"] .tavern-empty strong {
  color: #eef2ff;
}
[data-town-theme="dark"] .tavern-head p,
[data-town-theme="dark"] .tavern-empty p {
  color: #94a3c4;
}
[data-town-theme="dark"] .classic-jump-btn,
[data-town-theme="dark"] .glass-close-btn {
  background: rgba(255, 255, 255, 0.05);
  border-color: rgba(148, 174, 240, 0.18);
  color: #cbd5f0;
}
[data-town-theme="dark"] .classic-jump-btn:hover,
[data-town-theme="dark"] .glass-close-btn:hover {
  background: rgba(148, 174, 240, 0.14);
  color: #ffffff;
}
[data-town-theme="dark"] .tavern-empty {
  background: rgba(26, 34, 56, 0.72);
  border-color: rgba(148, 174, 240, 0.16);
}
[data-town-theme="dark"] .log-composer {
  background: rgba(14, 19, 34, 0.86);
  border-top-color: rgba(148, 174, 240, 0.14);
}
[data-town-theme="dark"] .log-composer textarea {
  background: rgba(14, 19, 34, 0.92);
  border-color: rgba(148, 174, 240, 0.18);
  color: #eef2ff;
}

@media (max-width: 767px) {
  .town-modal-backdrop {
    padding: 0;
  }
  .tavern-modal {
    width: 100%;
    height: var(--app-height, 100dvh);
    border: 0;
    border-radius: 0;
  }
  .tavern-head {
    padding: max(12px, env(safe-area-inset-top, 0px)) max(12px, env(safe-area-inset-right, 0px)) 12px max(14px, env(safe-area-inset-left, 0px));
  }
  .log-scroll {
    padding: 12px max(12px, env(safe-area-inset-right, 0px)) 12px max(12px, env(safe-area-inset-left, 0px));
  }
  .log-composer {
    padding: 10px max(12px, env(safe-area-inset-right, 0px)) max(10px, env(safe-area-inset-bottom, 0px)) max(12px, env(safe-area-inset-left, 0px));
  }
  .log-composer textarea {
    font-size: 16px;
  }
  .glass-close-btn {
    width: 40px;
    height: 40px;
    min-height: 40px;
  }
  .classic-jump-btn,
  .start-btn {
    min-height: 40px;
  }
}

@media (pointer: coarse) {
  .glass-close-btn {
    width: 40px;
    height: 40px;
    min-height: 40px;
  }
  .classic-jump-btn,
  .start-btn {
    min-height: 40px;
  }
  .log-composer textarea {
    font-size: 16px;
  }
}
</style>
