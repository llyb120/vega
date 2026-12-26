<script setup vapor>
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import PrincipleEditor from "./PrincipleEditor.vue";
import { mergePrinciples, principleItems, principleIssue, samePrinciples } from "../../shared/work-principles";
import Icon from "./Icon.vue";
import EmployeeAvatarPicker from "./EmployeeAvatarPicker.vue";
import {
  DEFAULT_SLEEP_SCHEDULE,
  formatSleepScheduleRange,
  isValidClockHHMM,
  validateSleepSchedule,
} from "../../shared/sleep-schedule";
const props = defineProps({
  employee: Object,
  api: Function,
  saving: Boolean,
  rsiSaving: Boolean,
  sleepSaving: Boolean,
  sleepScheduleSaving: Boolean,
  deleting: Boolean,
  resetting: String,
});
const emit = defineEmits(["save", "toggle-rsi", "toggle-sleep", "save-sleep-schedule", "copy", "delete", "reset", "avatar", "cancel", "dirty"]);

const experimentalAlignment = ref(false);
const alignmentEnabled = (emp) => emp?.experimentalAlignment === true;
let lastSyncedAlignment = false;
const experimentalProgressiveQuery = ref(false);
const progressiveEnabled = (emp) => emp?.experimentalProgressiveQuery === true;
let lastSyncedProgressive = false;
const draftName = ref("");
let lastSyncedName = "";
const draftInstruction = ref([]), savedInstruction = ref([]);
const instructionDirty = computed(() => !samePrinciples(draftInstruction.value, savedInstruction.value));
function syncInstruction() {
  savedInstruction.value = principleItems(props.employee?.instruction, props.employee?.instructionItems);
  draftInstruction.value = savedInstruction.value;
}
const leaveConfirm = ref(false);
let savedRef = null;

const draftSleepEnabled = ref(DEFAULT_SLEEP_SCHEDULE.enabled);
const draftSleepStart = ref(DEFAULT_SLEEP_SCHEDULE.start);
const draftSleepEnd = ref(DEFAULT_SLEEP_SCHEDULE.end);
const nowTs = ref(Date.now());
let lastSyncedSchedule = { ...DEFAULT_SLEEP_SCHEDULE };
let savedScheduleRef = null;
let clockTimer = 0;

function normalizedSavedSchedule(emp) {
  const raw = emp?.sleepSchedule;
  return {
    enabled: Boolean(raw?.enabled),
    start: isValidClockHHMM(raw?.start) ? raw.start : DEFAULT_SLEEP_SCHEDULE.start,
    end: isValidClockHHMM(raw?.end) ? raw.end : DEFAULT_SLEEP_SCHEDULE.end,
  };
}

function isScheduleDraftModifiedFromSync() {
  if (draftSleepEnabled.value !== lastSyncedSchedule.enabled) return true;
  if (!draftSleepEnabled.value) return false;
  return draftSleepStart.value !== lastSyncedSchedule.start || draftSleepEnd.value !== lastSyncedSchedule.end;
}

function syncFromProp() {
  lastSyncedAlignment = alignmentEnabled(props.employee);
  experimentalAlignment.value = lastSyncedAlignment;
  lastSyncedProgressive = progressiveEnabled(props.employee);
  experimentalProgressiveQuery.value = lastSyncedProgressive;
  draftName.value = lastSyncedName = props.employee?.name ?? "";
  syncInstruction();
  leaveConfirm.value = false;
}

function syncSleepScheduleFromProp() {
  const saved = normalizedSavedSchedule(props.employee);
  lastSyncedSchedule = { ...saved };
  draftSleepEnabled.value = saved.enabled;
  draftSleepStart.value = saved.start;
  draftSleepEnd.value = saved.end;
}

const dirty = computed(() =>
  experimentalAlignment.value !== alignmentEnabled(props.employee) ||
  experimentalProgressiveQuery.value !== progressiveEnabled(props.employee) ||
  draftName.value !== (props.employee?.name ?? "") ||
  instructionDirty.value,
);

const sleepScheduleDirty = computed(() => {
  const saved = normalizedSavedSchedule(props.employee);
  if (draftSleepEnabled.value !== saved.enabled) return true;
  if (!draftSleepEnabled.value) return false;
  return draftSleepStart.value !== saved.start || draftSleepEnd.value !== saved.end;
});

const sleepBusy = computed(() => Boolean(props.sleepSaving || props.sleepScheduleSaving || props.deleting || props.resetting));

const savedScheduleRange = computed(() => formatSleepScheduleRange(props.employee?.sleepSchedule));

const isManuallyWokenThisWindow = computed(() => {
  const until = Number(props.employee?.sleepWakeUntil);
  return Boolean(
    !props.employee?.sleeping
    && props.employee?.sleepSchedule?.enabled
    && Number.isFinite(until)
    && until > nowTs.value,
  );
});

const sleepStatus = computed(() => {
  if (props.employee?.sleeping && props.employee?.sleepSource === "schedule") {
    const range = savedScheduleRange.value;
    return {
      tone: "is-sleeping",
      label: range ? `定时睡眠中 ${range}` : "定时睡眠中",
    };
  }
  if (props.employee?.sleeping) {
    return { tone: "is-sleeping", label: "睡眠中" };
  }
  if (isManuallyWokenThisWindow.value) {
    return { tone: "is-woken", label: "已手动叫醒 · 本时段不自动休眠" };
  }
  if (props.employee?.sleepSchedule?.enabled) {
    const range = savedScheduleRange.value;
    return {
      tone: "is-scheduled",
      label: range ? `已开启定时睡眠 · ${range}` : "已开启定时睡眠",
    };
  }
  return { tone: "is-working", label: "正常工作中" };
});

const effectiveDraftSchedule = computed(() => {
  const saved = normalizedSavedSchedule(props.employee);
  if (!draftSleepEnabled.value) {
    return {
      enabled: false,
      start: isValidClockHHMM(draftSleepStart.value) ? draftSleepStart.value : saved.start,
      end: isValidClockHHMM(draftSleepEnd.value) ? draftSleepEnd.value : saved.end,
    };
  }
  return {
    enabled: true,
    start: draftSleepStart.value,
    end: draftSleepEnd.value,
  };
});

const scheduleValidation = computed(() => validateSleepSchedule(effectiveDraftSchedule.value));

const isOvernightDraft = computed(() =>
  Boolean(
    draftSleepEnabled.value
    && scheduleValidation.value.ok
    && draftSleepStart.value > draftSleepEnd.value,
  ),
);

const draftRangeLabel = computed(() =>
  draftSleepEnabled.value && scheduleValidation.value.ok
    ? formatSleepScheduleRange(scheduleValidation.value.value)
    : "",
);

const schedulePreviewText = computed(() => {
  if (!draftSleepEnabled.value || !scheduleValidation.value.ok) return "";
  const { start, end } = scheduleValidation.value.value;
  const span = start > end ? `${start} 至次日 ${end}` : `${start} 至 ${end}`;
  return `每日 ${span} 自动进入睡眠；睡眠期间可随时点击「一键叫醒」手动关闭睡眠。`;
});

const canSaveSleepSchedule = computed(() =>
  Boolean(!sleepBusy.value && sleepScheduleDirty.value && scheduleValidation.value.ok),
);

watch(() => props.employee?.id, () => {
  savedRef = null;
  savedScheduleRef = null;
  nowTs.value = Date.now();
  syncFromProp();
  syncSleepScheduleFromProp();
}, { immediate: true });

watch(
  () => [props.employee, props.employee?.name, props.employee?.instruction, props.employee?.instructionItems, props.employee?.experimentalAlignment, props.employee?.experimentalProgressiveQuery],
  ([emp]) => {
    if ((savedRef && emp !== savedRef) || !dirty.value) {
      savedRef = null;
      syncFromProp();
      return;
    }
    if (draftName.value === lastSyncedName) draftName.value = emp?.name ?? "";
    lastSyncedName = emp?.name ?? "";
    if (!instructionDirty.value) syncInstruction();
    if (experimentalAlignment.value === lastSyncedAlignment) {
      experimentalAlignment.value = alignmentEnabled(emp);
    }
    lastSyncedAlignment = alignmentEnabled(emp);
    if (experimentalProgressiveQuery.value === lastSyncedProgressive) experimentalProgressiveQuery.value = progressiveEnabled(emp);
    lastSyncedProgressive = progressiveEnabled(emp);
  },
);

watch(
  () => [
    props.employee,
    props.employee?.sleeping,
    props.employee?.sleepSource,
    props.employee?.sleepWakeUntil,
    props.employee?.sleepSchedule?.enabled,
    props.employee?.sleepSchedule?.start,
    props.employee?.sleepSchedule?.end,
  ],
  ([emp]) => {
    nowTs.value = Date.now();
    if ((savedScheduleRef && emp !== savedScheduleRef) || !isScheduleDraftModifiedFromSync() || !sleepScheduleDirty.value) {
      savedScheduleRef = null;
      syncSleepScheduleFromProp();
    }
  },
);

// Failed saves must not cause a later unrelated refresh to replace the user's draft.
watch(() => props.saving, saving => { if (!saving) savedRef = null; }, { flush: "post" });
watch(dirty, (val) => {
  if (!val) leaveConfirm.value = false;
  emit("dirty", val);
}, { immediate: true });

function onSave() {
  if (props.saving || principleIssue(draftInstruction.value)) return;
  leaveConfirm.value = false;
  const payload = { name: draftName.value };
  if (instructionDirty.value) Object.assign(payload, {
    instruction: mergePrinciples(draftInstruction.value), instructionItems: draftInstruction.value,
    expectedInstructionItems: savedInstruction.value,
  });
  if (experimentalAlignment.value !== alignmentEnabled(props.employee))
    payload.experimentalAlignment = experimentalAlignment.value;
  if (experimentalProgressiveQuery.value !== progressiveEnabled(props.employee))
    payload.experimentalProgressiveQuery = experimentalProgressiveQuery.value;
  savedRef = props.employee;
  emit("save", payload);
}

function onSaveSleepSchedule() {
  if (!canSaveSleepSchedule.value || !scheduleValidation.value.ok) return;
  savedScheduleRef = props.employee;
  emit("save-sleep-schedule", { ...scheduleValidation.value.value });
}

function onCancel() {
  if (dirty.value) {
    leaveConfirm.value = true;
    return;
  }
  emit("cancel");
}

function confirmLeave() {
  syncFromProp();
  emit("cancel");
}

function onBeforeUnload(event) {
  if (!dirty.value) return;
  event.preventDefault();
  event.returnValue = "";
}

function onKeydown(event) {
  if (event.key === "Escape" && leaveConfirm.value) {
    event.preventDefault();
    leaveConfirm.value = false;
  }
}

onMounted(() => {
  window.addEventListener("beforeunload", onBeforeUnload);
  window.addEventListener("keydown", onKeydown);
  clockTimer = window.setInterval(() => {
    nowTs.value = Date.now();
  }, 30_000);
});
onBeforeUnmount(() => {
  window.removeEventListener("beforeunload", onBeforeUnload);
  window.removeEventListener("keydown", onKeydown);
  clearInterval(clockTimer);
});

defineExpose({ dirty, sleepScheduleDirty, reset: syncFromProp, resetSleepSchedule: syncSleepScheduleFromProp });
</script>
<template>
  <div class="page-scroll settings-page">
    <div class="settings-grid">
      <div class="main-col">
        <form class="card profile" @submit.prevent="onSave">
          <div class="card-head"><h3>热心市民资料 <span v-if="dirty" class="dirty-badge">未保存</span></h3><p class="hint">专属工作原则仅适用于这位热心市民，会补充在公共工作原则之后，不会替换或隐藏公共内容。保存后，续做、重新派发和新任务均使用当前原则。</p></div>
          <div class="form-grid">
            <label>姓名<input v-model="draftName" maxlength="80" required /></label>
            <div>
              <h3>私有工作原则</h3>
              <p v-if="employee.rsiEnabled" class="hint">RSI 已开启。修改生效正文并保存后，旧原则对应的持续工作会停止，后续按新正文执行。只改标题不会影响任务。</p>
              <PrincipleEditor v-model="draftInstruction" :disabled="saving" />
            </div>
          </div>
          <div class="alignment-choice">
            <label><input type="checkbox" v-model="experimentalAlignment" :disabled="saving" /> 渐进式需求对齐 <span>实验功能</span></label>
            <p class="hint">复杂任务会先说明目标和验收方式，遇到关键分歧再提问。可在任务详情查看各版理解，随时纠正方向。</p>
            <p class="hint">开启后适用于新建的普通任务。关闭后，从下一轮起停用，已发送的消息会保留。</p>
          </div>
          <div class="alignment-choice progressive-query-choice">
            <label><input type="checkbox" v-model="experimentalProgressiveQuery" :disabled="saving" /> 渐进式查询执行 <span>实验功能</span></label>
            <p class="hint">默认关闭。能用可靠的必要证据直接回答时尽快交付；遇到明确深查需求、关键缺口或风险时在原任务中深入，不把可选建议当作硬要求。保留编码规划验证、授权及宿主事实检查。</p>
            <p class="hint">开启后适用于新建、非定时的普通任务。关闭后从下一轮起停止实验，不改变已有历史。</p>
          </div>
          <div v-if="leaveConfirm" class="unsaved-bar" role="alert">
            <span>你有未保存的修改，确定放弃并返回对话？</span>
            <div class="unsaved-actions">
              <button type="button" class="sm ghost" @click="leaveConfirm = false">继续编辑</button>
              <button type="button" class="sm danger-text" @click="confirmLeave">放弃并返回</button>
            </div>
          </div>
          <div class="actions end form-actions" :class="{ sticky: instructionDirty }">
            <button type="button" class="ghost" @click="onCancel">返回对话</button>
            <button v-if="dirty" type="button" class="ghost" :disabled="saving" @click="syncFromProp">重置</button>
            <button class="primary" :disabled="saving || !dirty || !!principleIssue(draftInstruction)">{{ saving ? '保存中…' : '保存修改' }}</button>
          </div>
        </form>
        <section v-if="employee.canManage" class="card rsi-row">
          <h3>RSI 模式</h3>
          <p id="rsi-hint" class="hint">按专属工作原则或私聊中的委托持续找活，自动安排时间。关闭后暂停 RSI 任务，保留进度。</p>
          <button
            type="button"
            role="switch"
            class="sleep-switch"
            aria-label="RSI 模式"
            aria-describedby="rsi-hint"
            :aria-checked="employee.rsiEnabled === true"
            :disabled="rsiSaving || saving || sleepBusy"
            @click="emit('toggle-rsi', !employee.rsiEnabled)"
          >
            <span class="switch-track" :class="{ on: employee.rsiEnabled }" aria-hidden="true"><span class="switch-thumb"></span></span>
            <span>{{ rsiSaving ? '切换中…' : employee.rsiEnabled ? '已开启' : '已关闭' }}</span>
          </button>
        </section>
        <section class="card sleep-card" :class="{ active: !!employee.sleeping }">
          <div class="sleep-row">
            <div class="card-head sleep-head">
              <h3>
                <span>睡眠模式与定时睡眠</span>
                <span class="sleep-badge" :class="sleepStatus.tone">{{ sleepStatus.label }}</span>
              </h3>
              <p class="hint">开启后，这位热心市民进入完全休眠：发送私聊或群聊消息不会触发回复，定时任务与待办任务不会启动，并在群里直接回卧室睡觉。关闭后立即唤醒。</p>
            </div>
            <button
              type="button"
              role="switch"
              class="sleep-switch"
              :aria-checked="!!employee.sleeping"
              :aria-label="employee.sleeping ? '关闭睡眠模式' : '开启睡眠模式'"
              :disabled="sleepBusy"
              @click="emit('toggle-sleep', !employee.sleeping)"
            >
              <span class="switch-track" :class="{ on: !!employee.sleeping }" aria-hidden="true"><span class="switch-thumb"></span></span>
              <span>{{ sleepSaving ? '切换中…' : employee.sleeping ? '已开启' : '已关闭' }}</span>
            </button>
          </div>

          <div v-if="employee.sleeping" class="sleep-wake-callout" role="status">
            <div class="sleep-wake-copy">
              <Icon name="moon" :size="16" />
              <span v-if="employee.sleepSource === 'schedule'">
                当前处于定时睡眠时段{{ savedScheduleRange ? `（${savedScheduleRange}）` : '' }}，热心市民正在卧室安睡。点击一键叫醒将立即恢复工作，且本时段内不再自动休眠。
              </span>
              <span v-else>
                当前处于手动睡眠中，热心市民正在卧室安睡。点击一键叫醒即可立即关闭睡眠模式并恢复工作。
              </span>
            </div>
            <button
              type="button"
              class="primary wake-now-btn"
              :disabled="sleepBusy"
              @click="emit('toggle-sleep', false)"
            >
              <Icon name="sun" :size="15" />
              <span>{{ sleepSaving ? '正在叫醒…' : '一键叫醒' }}</span>
            </button>
          </div>

          <div v-else-if="isManuallyWokenThisWindow" class="sleep-woken-banner" role="status">
            <Icon name="sun" :size="14" />
            <span>已手动叫醒，当前定时睡眠时段内不会再次自动休眠；下一睡眠时段到达时将恢复自动睡眠。</span>
          </div>

          <form class="sleep-schedule-box" @submit.prevent="onSaveSleepSchedule">
            <div class="sleep-schedule-head">
              <label class="check sleep-schedule-toggle">
                <input v-model="draftSleepEnabled" type="checkbox" :disabled="sleepBusy" />
                <span>开启定时自动睡眠（北京时间）</span>
              </label>
              <span v-if="sleepScheduleDirty" class="dirty-badge">未保存</span>
            </div>

            <div v-if="draftSleepEnabled" class="sleep-schedule-body">
              <div class="sleep-time-row">
                <label class="sleep-time-field">
                  <span>开始时间</span>
                  <input v-model="draftSleepStart" type="time" required :disabled="sleepBusy" />
                </label>
                <span class="sleep-time-sep" aria-hidden="true">至</span>
                <label class="sleep-time-field">
                  <span>结束时间</span>
                  <input v-model="draftSleepEnd" type="time" required :disabled="sleepBusy" />
                </label>
                <span v-if="draftRangeLabel" class="sleep-range-pill" :class="{ overnight: isOvernightDraft }">
                  <Icon name="clock" :size="12" />
                  <span>{{ draftRangeLabel }}</span>
                </span>
              </div>

              <p v-if="!scheduleValidation.ok" class="sleep-validation-error" role="alert">
                <Icon name="alert" :size="14" />
                <span>{{ scheduleValidation.error }}</span>
              </p>
              <p v-else class="sleep-preview-text">
                {{ schedulePreviewText }}
              </p>
            </div>
            <p v-else class="hint sleep-disabled-hint">
              关闭后不会按固定时段自动进入睡眠，仍可随时使用上方开关手动切换睡眠状态。
            </p>

            <div class="actions end sleep-schedule-actions">
              <button v-if="sleepScheduleDirty" type="button" class="ghost sm" :disabled="sleepBusy" @click="syncSleepScheduleFromProp">重置</button>
              <button type="submit" class="primary sm" :disabled="!canSaveSleepSchedule">
                {{ sleepScheduleSaving ? '保存中…' : '保存睡眠时段' }}
              </button>
            </div>
          </form>
        </section>
      </div>
      <div class="side">
        <EmployeeAvatarPicker :key="employee.id" :api="api" :employee-id="employee.id" :name="employee.name" :avatar="employee.avatar" @change="emit('avatar', $event)" />
        <section class="card copy-card">
          <div class="card-head">
            <h3>复制热心市民</h3>
            <p class="hint">将这位热心市民的人设、头像、技能、MCP 配置与记忆一键复制给其他成员（或自己）。密码本、OAuth 个人授权与聊天/任务记录不会被复制。</p>
          </div>
          <button type="button" class="sm" :disabled="deleting || !!resetting" @click="emit('copy')"><Icon name="copy" :size="14" />复制给他人</button>
        </section>
        <section class="card danger-zone">
          <div class="card-head"><h3>危险操作</h3><p class="hint">清空聊天只删除对话记录。重置会停止并清空所有会话和任务，保留记忆、工作原则、热心市民设置、密码本和浏览器登录。删除会彻底清理定时任务、任务、会话、记忆、技能/MCP 与仅授权给这位热心市民的密码本条目，保留 Token 统计记录。项目文件不会删除。</p></div>
          <div class="danger-actions">
            <button type="button" class="danger" :disabled="!!resetting || deleting" @click="emit('reset', 'chat')"><Icon name="trash" :size="15" />{{ resetting === 'chat' ? '正在清空…' : '清空聊天记录' }}</button>
            <button type="button" class="danger" :disabled="!!resetting || deleting" @click="emit('reset', 'all')"><Icon name="trash" :size="15" />{{ resetting === 'all' ? '正在重置…' : '重置热心市民' }}</button>
            <button type="button" class="danger" :disabled="deleting || !!resetting" @click="emit('delete')"><Icon name="trash" :size="15" />{{ deleting ? '正在删除…' : '永久删除热心市民' }}</button>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>
<style scoped>
.alignment-choice { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--line); }
.alignment-choice label { display:flex; align-items:center; gap:8px; cursor:pointer; font-weight:600; }
.alignment-choice input { width:16px; height:16px; margin:0; }
.alignment-choice p { margin:6px 0 0; line-height:1.6; }
.alignment-choice:not(.delivery-review-choice) label span { font-size:11px; font-weight:500; color:var(--accent); border:1px solid currentColor; border-radius:5px; padding:1px 5px; }
.settings-page { container-type: inline-size; }
.settings-grid { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(300px, 1fr); gap: 16px; align-items: start; max-width: 1100px; }
.main-col, .side { min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
.main-col > .card + .card, .side > .card + .card { margin-top: 0; }
.card-head { display: grid; gap: 2px; margin-bottom: 14px; }
.card-head h3 { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 14px; }
.dirty-badge { padding: 1px 7px; border-radius: 999px; background: var(--warn-soft); color: var(--warn); font-size: 11px; font-weight: 500; }
.unsaved-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-top: 12px; padding: 8px 12px; border: 1px solid var(--warn-border); border-radius: var(--r-md); background: var(--warn-soft); color: var(--warn); font-size: 12px; }
.unsaved-actions { display: flex; align-items: center; gap: 6px; }
.form-actions.sticky { position: sticky; bottom: 0; z-index: 1; background: var(--surface); padding-block: 10px; margin-bottom: -10px; }
.form-actions { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--border); }
.rsi-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 4px 14px; }
.rsi-row h3 { font-size: 14px; }
.rsi-row .hint { grid-column: 1 / -1; margin: 0; line-height: 1.55; }
.rsi-row .sleep-switch { grid-column: 2; grid-row: 1; min-height: 40px; }
.sleep-card { display: grid; gap: 14px; }
.sleep-card.active { border-color: var(--accent); background: color-mix(in srgb, var(--accent-soft) 35%, var(--surface)); }
.sleep-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.sleep-head { margin-bottom: 0; }
.sleep-badge { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 500; line-height: 1.4; }
.sleep-badge.is-sleeping { background: var(--accent-soft); color: var(--accent-text); }
.sleep-badge.is-woken { background: var(--warn-soft); color: var(--warn); }
.sleep-badge.is-scheduled { background: var(--accent-softer); color: var(--accent-text); }
.sleep-badge.is-working { background: var(--ok-soft); color: var(--ok); }
.sleep-switch { display: inline-flex; align-items: center; gap: 8px; flex: none; padding: 6px 10px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface); color: var(--text-2); font-size: 12px; font-weight: 500; }
.sleep-switch:hover:not(:disabled) { border-color: var(--border-strong); color: var(--text); }
.switch-track { position: relative; display: inline-flex; align-items: center; width: 32px; height: 18px; padding: 2px; border-radius: 999px; background: var(--border-strong); transition: background .16s ease; }
.switch-track.on { background: var(--accent); }
.switch-thumb { width: 14px; height: 14px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgb(15 23 42 / 22%); transition: transform .16s ease; }
.switch-track.on .switch-thumb { transform: translateX(14px); }
.sleep-wake-callout { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; padding: 12px 14px; border: 1px solid color-mix(in srgb, var(--accent) 32%, var(--border)); border-radius: var(--r-md); background: var(--surface); }
.sleep-wake-copy { display: flex; align-items: flex-start; gap: 8px; flex: 1 1 260px; min-width: 0; color: var(--text-2); font-size: 12px; line-height: 1.55; }
.sleep-wake-copy .icon-svg { margin-top: 2px; color: var(--accent); }
.wake-now-btn { flex: none; min-height: 34px; padding: 0 16px; font-weight: 600; }
.sleep-woken-banner { display: flex; align-items: center; gap: 8px; padding: 9px 12px; border: 1px solid var(--warn-border); border-radius: var(--r-md); background: var(--warn-soft); color: var(--warn); font-size: 12px; line-height: 1.5; }
.sleep-schedule-box { display: grid; gap: 12px; padding-top: 14px; border-top: 1px solid var(--border); }
.sleep-schedule-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.sleep-schedule-toggle { font-size: 13px; font-weight: 500; }
.sleep-schedule-body { display: grid; gap: 10px; padding: 12px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface-2); }
.sleep-time-row { display: flex; align-items: flex-end; gap: 10px; flex-wrap: wrap; }
.sleep-time-field { display: flex; flex-direction: column; gap: 5px; flex: 0 1 150px; min-width: 128px; }
.sleep-time-field input[type="time"] { font-variant-numeric: tabular-nums; }
.sleep-time-sep { display: inline-flex; align-items: center; height: var(--control-h); color: var(--muted); font-size: 12px; }
.sleep-range-pill { display: inline-flex; align-items: center; gap: 5px; height: var(--control-h); padding: 0 10px; border: 1px solid var(--border); border-radius: 999px; background: var(--surface); color: var(--text-2); font-size: 12px; font-weight: 500; font-variant-numeric: tabular-nums; }
.sleep-range-pill.overnight { border-color: color-mix(in srgb, var(--accent) 30%, var(--border)); background: var(--accent-softer); color: var(--accent-text); }
.sleep-validation-error { display: flex; align-items: center; gap: 6px; padding: 8px 10px; border: 1px solid var(--danger-border); border-radius: var(--r-sm); background: var(--danger-soft); color: var(--danger); font-size: 12px; }
.sleep-preview-text { color: var(--text-2); font-size: 12px; line-height: 1.55; }
.sleep-disabled-hint { margin: 0; }
.sleep-schedule-actions { padding-top: 2px; }
.danger-zone { border-color: var(--danger-border); }
.danger-zone h3 { color: var(--danger); }
.danger-actions { display: grid; gap: 8px; }
@container (max-width: 720px) {
  .settings-grid { grid-template-columns: minmax(0, 1fr); }
  .profile, .form-grid { min-width: 0; }
  .form-actions, .sleep-row, .card-head { flex-wrap: wrap; }
}
@media (max-width: 1023px) { .settings-grid { grid-template-columns: minmax(0, 1fr); } }
@media (max-width: 639px) {
  .sleep-row { flex-direction: column; align-items: flex-start; }
  .sleep-wake-callout { align-items: stretch; }
  .wake-now-btn { width: 100%; }
  .sleep-time-field { flex: 1 1 120px; }
}
</style>
