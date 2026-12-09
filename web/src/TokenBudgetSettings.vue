<script setup vapor>
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import Icon from "./Icon.vue";
import { formatBeijing } from "../../shared/time";
import {
  TOKEN_BUDGET_MAX_DAILY,
  TOKEN_BUDGET_MIN_DAILY,
  formatTokenCountChinese,
  validateDailyTokenLimit,
} from "../../shared/token-budget";

const props = defineProps({
  api: Function,
  summary: Object,
});
const emit = defineEmits(["updated", "error", "notice"]);

const PRESETS = [
  { label: "100 万", value: 1_000_000 },
  { label: "500 万", value: 5_000_000 },
  { label: "1,000 万", value: 10_000_000 },
  { label: "5,000 万", value: 50_000_000 },
];

const numbers = new Intl.NumberFormat("zh-CN");
const fmt = (n) => numbers.format(Math.max(0, Math.trunc(Number(n) || 0)));

const status = ref(null);
const loading = ref(false);
const saving = ref(false);
const resuming = ref(false);
const loadError = ref("");
const formError = ref("");
const unlimited = ref(true);
const limitInput = ref("5000000");
const dirty = ref(false);
const confirmResumeOpen = ref(false);

let disposed = false;
let latestLoad = 0;
let hydrated = false;

const tripped = computed(() => Boolean(status.value?.tripped));
const hasLimit = computed(() => status.value?.dailyLimit != null);

const progressPercent = computed(() => {
  const p = status.value?.percent;
  if (p == null || !Number.isFinite(p)) return 0;
  return Math.min(100, Math.max(0, Math.round(p * 10) / 10));
});

const progressTone = computed(() => {
  if (tripped.value || progressPercent.value >= 100) return "danger";
  if (progressPercent.value >= 80) return "warn";
  return "normal";
});

const parsedDraft = computed(() => {
  if (unlimited.value) return { ok: true, value: null };
  if (!String(limitInput.value ?? "").trim()) {
    return { ok: false, error: "请输入正整数 Token 预算上限，或勾选「不限制」" };
  }
  return validateDailyTokenLimit(limitInput.value);
});

const draftPreview = computed(() => {
  if (unlimited.value || !parsedDraft.value.ok || parsedDraft.value.value == null) return "";
  const n = parsedDraft.value.value;
  const zh = formatTokenCountChinese(n);
  return n >= 10000 ? `${fmt(n)} tokens（约 ${zh}）` : `${fmt(n)} tokens`;
});

const willTripOnSave = computed(() =>
  !tripped.value
  && !unlimited.value
  && parsedDraft.value.ok
  && parsedDraft.value.value != null
  && status.value != null
  && status.value.effectiveUsed >= parsedDraft.value.value,
);

const willResetBaselineOnResume = computed(() =>
  status.value != null
  && status.value.dailyLimit != null
  && status.value.todayTotal >= status.value.dailyLimit,
);

function syncDraftFromStatus(data, force = false) {
  if (!data) return;
  if (!force && dirty.value) return;
  if (data.dailyLimit == null) {
    unlimited.value = true;
  } else {
    unlimited.value = false;
    limitInput.value = String(data.dailyLimit);
  }
  formError.value = "";
  dirty.value = false;
}

async function load({ silent = false, forceSync = false } = {}) {
  if (!props.api) return;
  const reqId = ++latestLoad;
  if (!silent) {
    loading.value = true;
    loadError.value = "";
  }
  try {
    const data = await props.api("/token-budget");
    if (disposed || reqId !== latestLoad) return;
    status.value = data;
    emit("updated", data);
    syncDraftFromStatus(data, forceSync || !hydrated);
    hydrated = true;
  } catch (e) {
    if (disposed || reqId !== latestLoad) return;
    if (!silent) loadError.value = e?.message || "加载 Token 预算状态失败";
  } finally {
    if (!disposed && reqId === latestLoad && !silent) loading.value = false;
  }
}

function onToggleUnlimited() {
  dirty.value = true;
  formError.value = "";
  if (!unlimited.value && !String(limitInput.value ?? "").trim()) {
    limitInput.value = "5000000";
  }
}

function onInputChange() {
  dirty.value = true;
  formError.value = "";
}

function applyPreset(value) {
  unlimited.value = false;
  limitInput.value = String(value);
  dirty.value = true;
  formError.value = "";
}

async function save() {
  if (saving.value || loading.value || !props.api) return;
  const check = parsedDraft.value;
  if (!check.ok) {
    formError.value = check.error;
    return;
  }
  const wasTripped = tripped.value;
  latestLoad++;
  saving.value = true;
  formError.value = "";
  try {
    const saved = await props.api("/token-budget", "POST", { dailyLimit: check.value });
    if (disposed) return;
    latestLoad++;
    status.value = saved;
    syncDraftFromStatus(saved, true);
    emit("updated", saved);
    if (saved.tripped && !wasTripped) {
      emit("notice", "每日 Token 预算已保存，因当前本轮用量已达上限，系统已立即进入熔断状态");
    } else if (saved.dailyLimit == null) {
      emit(
        "notice",
        saved.tripped
          ? "预算上限已设为不限制；当前仍处于熔断状态，请点击「手动启动」恢复大模型调用"
          : "每日 Token 预算上限已关闭（不限制）",
      );
    } else {
      emit(
        "notice",
        saved.tripped
          ? `每日 Token 预算已保存为 ${fmt(saved.dailyLimit)} tokens；当前仍处于熔断状态，请点击「手动启动」恢复调用`
          : `每日 Token 预算上限已保存为 ${fmt(saved.dailyLimit)} tokens`,
      );
    }
  } catch (e) {
    if (!disposed) {
      formError.value = e?.message || "保存失败";
      emit("error", e?.message || "保存 Token 预算失败");
    }
  } finally {
    if (!disposed) saving.value = false;
  }
}

function openResumeConfirm() {
  if (resuming.value || loading.value || !tripped.value) return;
  confirmResumeOpen.value = true;
}

function closeResumeConfirm() {
  if (resuming.value) return;
  confirmResumeOpen.value = false;
}

async function confirmResume() {
  if (resuming.value || loading.value || !props.api) return;
  latestLoad++;
  resuming.value = true;
  try {
    const result = await props.api("/token-budget/resume", "POST", {});
    if (disposed) return;
    latestLoad++;
    status.value = result;
    syncDraftFromStatus(result, false);
    confirmResumeOpen.value = false;
    emit("updated", result);
    emit(
      "notice",
      result?.baselineReset
        ? "已手动启动大模型调用，并从当前累计位置重新开启今日新一轮预算额度"
        : "已手动启动，大模型调用已恢复正常",
    );
  } catch (e) {
    if (!disposed) emit("error", e?.message || "手动启动失败");
  } finally {
    if (!disposed) resuming.value = false;
  }
}

function onModalKeydown(event) {
  if (event.key === "Escape" && confirmResumeOpen.value) {
    event.preventDefault();
    event.stopPropagation();
    closeResumeConfirm();
  }
}

watch(
  () => [
    props.summary?.tripped,
    props.summary?.trippedAt,
    props.summary?.dailyLimit,
    props.summary?.todayTotal,
    props.summary?.effectiveUsed,
  ],
  ([nextTripped, nextTrippedAt, nextLimit, nextToday, nextEffective]) => {
    if (!hydrated || !status.value || saving.value || resuming.value) return;
    const cur = status.value;
    const changed =
      (nextTripped !== undefined && Boolean(nextTripped) !== Boolean(cur.tripped))
      || (nextTrippedAt !== undefined && nextTrippedAt !== cur.trippedAt)
      || (nextLimit !== undefined && nextLimit !== cur.dailyLimit)
      || (nextToday !== undefined && nextToday !== cur.todayTotal)
      || (nextEffective !== undefined && nextEffective !== cur.effectiveUsed);
    if (changed) void load({ silent: true });
  },
);

onMounted(() => {
  window.addEventListener("keydown", onModalKeydown);
  void load();
});

onBeforeUnmount(() => {
  disposed = true;
  window.removeEventListener("keydown", onModalKeydown);
});
</script>

<template>
  <div class="token-budget-settings">
    <section class="card status-card" :class="{ 'is-tripped': tripped }">
      <div class="card-head row">
        <div>
          <h3 class="status-title">
            <span>熔断状态与今日用量</span>
            <span v-if="status" :class="['badge', tripped ? 'danger' : 'ok']">
              <span :class="['dot', tripped ? 'danger pulse' : 'ok']" aria-hidden="true"></span>
              {{ tripped ? "已熔断 · 已停止调用大模型" : "正常 · 运行中" }}
            </span>
          </h3>
          <p class="hint">实时监控全站每日 Token 消耗。触发熔断后全站立即停止调用大模型，直至管理员手动启动。</p>
        </div>
        <button type="button" class="sm" :disabled="loading || saving || resuming" @click="load()">
          <Icon name="refresh" :size="14" />{{ loading ? "刷新中…" : "刷新" }}
        </button>
      </div>

      <p v-if="loadError" class="banner error inline-banner" role="alert">
        <span>{{ loadError }}</span>
        <button type="button" class="sm" :disabled="loading" @click="load()">重试</button>
      </p>

      <div v-if="status && tripped" class="tripped-alert" role="alert">
        <div class="tripped-alert-main">
          <div class="tripped-alert-head">
            <Icon name="alert" :size="16" />
            <strong>大模型调用已熔断</strong>
          </div>
          <p class="tripped-alert-desc">
            进入熔断后跨日也不会自动恢复，必须由管理员手动启动后才会继续调用大模型。
          </p>
          <ul class="tripped-meta">
            <li v-if="status.trippedAt">触发时间：{{ formatBeijing(status.trippedAt) }}</li>
            <li v-if="status.trippedUsedTokens != null && status.trippedLimitTokens != null">
              触发时用量：{{ fmt(status.trippedUsedTokens) }} / {{ fmt(status.trippedLimitTokens) }} tokens
            </li>
            <li v-if="status.trippedReason">触发原因：{{ status.trippedReason }}</li>
          </ul>
        </div>
        <div class="tripped-alert-actions">
          <button
            type="button"
            class="primary resume-btn"
            :disabled="resuming || loading"
            @click="openResumeConfirm"
          >
            <Icon name="play" :size="14" />
            <span>{{ resuming ? "正在启动…" : "手动启动（恢复调用大模型）" }}</span>
          </button>
        </div>
      </div>

      <p v-if="loading && !status" class="context-note" role="status">
        <span class="spinner" aria-hidden="true"></span>正在读取今日 Token 用量与熔断状态…
      </p>

      <template v-if="status">
        <div class="usage-grid" aria-label="今日 Token 预算指标">
          <article class="stat">
            <span class="hint">今日累计消耗</span>
            <strong>{{ fmt(status.todayTotal) }}</strong>
            <small class="hint">北京时间 {{ status.dayKey }}</small>
          </article>
          <article class="stat">
            <span class="hint">本轮计入预算</span>
            <strong>{{ fmt(status.effectiveUsed) }}</strong>
            <small class="hint">
              {{ status.activeResumeOffset > 0 ? `已扣减今日启动基线 ${fmt(status.activeResumeOffset)}` : "与今日累计一致" }}
            </small>
          </article>
          <article class="stat">
            <span class="hint">每日预算上限</span>
            <strong>{{ hasLimit ? fmt(status.dailyLimit) : "不限制" }}</strong>
            <small class="hint">
              {{ hasLimit ? `约 ${formatTokenCountChinese(status.dailyLimit)} tokens` : "未启用熔断上限" }}
            </small>
          </article>
          <article class="stat">
            <span class="hint">本轮剩余可用</span>
            <strong :class="{ 'stat-danger': tripped || (hasLimit && status.remaining === 0) }">
              {{ status.remaining != null ? fmt(status.remaining) : "不限制" }}
            </strong>
            <small class="hint">{{ hasLimit ? `本轮已用 ${progressPercent}%` : "—" }}</small>
          </article>
        </div>

        <div v-if="hasLimit" class="progress-block">
          <div class="progress-head">
            <span>本轮预算使用进度</span>
            <span class="progress-nums">
              {{ fmt(status.effectiveUsed) }} / {{ fmt(status.dailyLimit) }} tokens（{{ progressPercent }}%）
            </span>
          </div>
          <div
            class="budget-bar"
            role="progressbar"
            :aria-valuenow="Math.round(progressPercent)"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-label="`本轮 Token 预算进度 ${progressPercent}%`"
          >
            <span :class="['budget-bar-fill', progressTone]" :style="{ width: Math.min(100, progressPercent) + '%' }"></span>
          </div>
        </div>

        <div class="status-notes">
          <p class="hint">
            按北京时间 00:00 按日统计（下次自然日清零：{{ formatBeijing(status.nextResetAt) }}）；若已进入熔断状态，跨日不会自动解除。
          </p>
          <p v-if="status.todayMissingUsage > 0" class="hint">
            注：今日另有 {{ fmt(status.todayMissingUsage) }} 次模型调用未返回上游 Token 用量，未计入上述数值。
          </p>
          <p v-if="status.resumedAt" class="hint">
            上次手动启动：{{ formatBeijing(status.resumedAt) }}{{ status.resumedBy ? `（${status.resumedBy}）` : "" }}
          </p>
        </div>
      </template>
    </section>

    <section class="card config-card">
      <div class="card-head row">
        <div>
          <h3>每日 Token 预算上限</h3>
          <p class="hint">设置全站每日允许消耗的 Token 总量上限；达到或超过上限后立即熔断并停止所有大模型调用。</p>
        </div>
        <button type="button" class="primary sm" :disabled="saving || loading" @click="save">
          {{ saving ? "保存中…" : "保存设置" }}
        </button>
      </div>

      <form class="budget-form" novalidate @submit.prevent="save">
        <label class="check unlimited-toggle">
          <input v-model="unlimited" type="checkbox" :disabled="saving" @change="onToggleUnlimited" />
          <span>不限制（关闭每日 Token 预算熔断）</span>
        </label>

        <p v-if="unlimited" class="unlimited-hint">
          当前不限制每日 Token 用量，系统不会因 Token 消耗自动进入熔断状态。
        </p>

        <template v-else>
          <label class="budget-input-field">
            <span>每日预算上限（tokens）</span>
            <div class="input-with-unit">
              <input
                v-model="limitInput"
                name="daily-token-limit"
                type="number"
                :min="TOKEN_BUDGET_MIN_DAILY"
                :max="TOKEN_BUDGET_MAX_DAILY"
                step="1"
                inputmode="numeric"
                placeholder="例如：5000000"
                :disabled="saving"
                @input="onInputChange"
              />
              <span class="unit-tag">tokens</span>
            </div>
          </label>

          <p v-if="draftPreview" class="preview-line">
            换算预览：<strong>{{ draftPreview }}</strong>
          </p>

          <div class="preset-row" role="group" aria-label="快捷预设">
            <span class="hint">快捷填入：</span>
            <button
              v-for="preset in PRESETS"
              :key="preset.value"
              type="button"
              class="sm"
              :class="{ active: String(limitInput).trim() === String(preset.value) }"
              :disabled="saving"
              @click="applyPreset(preset.value)"
            >
              {{ preset.label }}
            </button>
          </div>

          <p v-if="willTripOnSave" class="callout" role="status">
            <Icon name="alert" :size="14" />
            <span>当前本轮已消耗 {{ fmt(status.effectiveUsed) }} tokens，已达到或超过所设上限，保存后将立即进入熔断状态。</span>
          </p>
        </template>

        <p v-if="formError" class="error" role="alert">{{ formError }}</p>

        <p class="callout info">
          <Icon name="alert" :size="14" />
          <span>修改预算上限不会自动解除已触发的熔断，需在上方点击「手动启动」。若将上限调低至当前本轮已消耗量以下，保存后将立即触发熔断。</span>
        </p>
      </form>
    </section>

    <div
      v-if="confirmResumeOpen"
      class="resume-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="确认手动启动大模型调用"
      @click.self="closeResumeConfirm"
    >
      <div class="resume-modal">
        <header class="resume-modal-head">
          <h3><Icon name="play" :size="16" /><span>确认手动启动大模型调用</span></h3>
          <button type="button" class="icon sm" aria-label="关闭确认弹窗" :disabled="resuming" @click="closeResumeConfirm">
            <Icon name="close" :size="15" />
          </button>
        </header>
        <div class="resume-modal-body">
          <div class="resume-summary">
            <div class="resume-summary-row">
              <span class="hint">今日累计消耗</span>
              <strong>{{ fmt(status?.todayTotal) }} tokens</strong>
            </div>
            <div class="resume-summary-row">
              <span class="hint">当前每日预算上限</span>
              <strong>{{ hasLimit ? `${fmt(status?.dailyLimit)} tokens` : "不限制" }}</strong>
            </div>
          </div>

          <p v-if="willResetBaselineOnResume" class="callout">
            <Icon name="alert" :size="14" />
            <span>
              今日累计消耗已达到或超过当前每日上限。手动启动后将解除熔断并恢复大模型调用，同时以当前累计用量作为今日新基线，重新开启一轮
              <strong>{{ fmt(status.dailyLimit) }} tokens</strong>
              额度（历史 Token 统计数据保持不变）。
            </span>
          </p>
          <p v-else class="callout info">
            <Icon name="check" :size="14" />
            <span>手动启动后将立即解除熔断状态，恢复全站大模型调用以及已暂停的后台任务调度。</span>
          </p>
        </div>
        <footer class="resume-modal-foot">
          <button type="button" class="ghost" :disabled="resuming" @click="closeResumeConfirm">取消</button>
          <button type="button" class="primary" :disabled="resuming" @click="confirmResume">
            <span v-if="resuming" class="spinner" aria-hidden="true"></span>
            <Icon v-else name="play" :size="14" />
            <span>{{ resuming ? "正在启动…" : "确认手动启动" }}</span>
          </button>
        </footer>
      </div>
    </div>
  </div>
</template>

<style scoped>
.token-budget-settings { display: grid; gap: 14px; }
.token-budget-settings > .card + .card { margin-top: 0; }
.status-card.is-tripped { border-color: var(--danger-border); }
.status-title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.inline-banner { margin: 0 0 12px; }
.tripped-alert {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  margin-bottom: 14px;
  padding: 14px 16px;
  border: 1px solid var(--danger-border);
  border-radius: var(--r-md);
  background: var(--danger-soft);
  color: var(--danger);
}
.tripped-alert-main { display: grid; gap: 6px; flex: 1 1 320px; min-width: 0; }
.tripped-alert-head { display: flex; align-items: center; gap: 6px; font-size: 14px; }
.tripped-alert-desc { font-size: 12.5px; line-height: 1.55; color: var(--text); }
.tripped-meta { margin: 0; padding-left: 16px; display: grid; gap: 2px; font-size: 12px; color: var(--text-2); }
.tripped-alert-actions { flex: none; display: flex; align-items: center; }
.resume-btn { min-height: 36px; padding: 0 14px; font-weight: 600; }

.usage-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
.stat { display: grid; gap: 4px; padding: 12px 14px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface-2); }
.stat strong { font-size: 18px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; color: var(--text); }
.stat strong.stat-danger { color: var(--danger); }

.progress-block { display: grid; gap: 6px; margin-top: 14px; }
.progress-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; font-size: 12px; color: var(--text-2); }
.progress-nums { font-variant-numeric: tabular-nums; font-weight: 500; }
.budget-bar { height: 8px; border-radius: 999px; background: var(--surface-3); overflow: hidden; }
.budget-bar-fill { display: block; height: 100%; border-radius: inherit; background: var(--accent); transition: width .2s ease, background-color .2s ease; }
.budget-bar-fill.warn { background: var(--warn); }
.budget-bar-fill.danger { background: var(--danger); }

.status-notes { display: grid; gap: 4px; margin-top: 12px; }

.budget-form { display: grid; gap: 12px; }
.unlimited-toggle { font-size: 13px; font-weight: 500; }
.unlimited-hint {
  display: flex;
  align-items: center;
  min-height: 38px;
  padding: 8px 12px;
  border: 1px dashed var(--border-strong);
  border-radius: var(--r-md);
  background: var(--surface-2);
  color: var(--muted);
  font-size: 12.5px;
}
.budget-input-field { display: grid; gap: 6px; font-size: 13px; color: var(--text-2); }
.input-with-unit { display: flex; align-items: center; gap: 8px; max-width: 360px; }
.input-with-unit input { flex: 1; min-height: 36px; font-variant-numeric: tabular-nums; }
.unit-tag { flex: none; color: var(--muted); font-size: 12.5px; font-family: var(--mono); }
.preview-line { font-size: 12px; color: var(--text-2); }
.preview-line strong { color: var(--text); font-variant-numeric: tabular-nums; }
.preset-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.preset-row button.active { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-text); }

.resume-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px 16px;
  background: var(--backdrop, rgb(15 20 30 / 48%));
  backdrop-filter: blur(2px);
  animation: fade-in .12s ease;
}
.resume-modal {
  display: flex;
  flex-direction: column;
  width: min(480px, 100%);
  border: 1px solid var(--border-light, var(--border));
  border-radius: 14px;
  background: var(--bg-float, var(--surface));
  box-shadow: var(--sh-lg);
  overflow: hidden;
  animation: rise-in .14s ease;
}
.resume-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--border);
}
.resume-modal-head h3 { display: flex; align-items: center; gap: 8px; font-size: 15px; color: var(--text); }
.resume-modal-body { display: grid; gap: 12px; padding: 16px; }
.resume-summary {
  display: grid;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--surface-2);
}
.resume-summary-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; font-size: 12.5px; }
.resume-summary-row strong { font-variant-numeric: tabular-nums; color: var(--text); }
.resume-modal-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--border);
}

@media (max-width: 639px) {
  .tripped-alert { flex-direction: column; align-items: stretch; }
  .resume-btn { width: 100%; }
  .input-with-unit { max-width: none; }
}
</style>
