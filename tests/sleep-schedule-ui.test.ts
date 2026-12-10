import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { computed, ref, watch, nextTick } from "vue";
import { parse, compileScript, compileTemplate, compileStyle } from "vue/compiler-sfc";
import {
  DEFAULT_SLEEP_SCHEDULE,
  evaluateSleepWindow,
  formatSleepScheduleRange,
  isValidClockHHMM,
  validateSleepSchedule,
} from "../shared/sleep-schedule";
import {
  formatNpcRestBadge,
  formatNpcSleepPill,
  formatNpcSleepStatus,
} from "../web/src/town-ui.js";

const employeeSettingsVue = readFileSync("web/src/EmployeeSettings.vue", "utf8");
const townNpcDrawerVue = readFileSync("web/src/TownNpcDrawer.vue", "utf8");
const employeeChatVue = readFileSync("web/src/EmployeeChat.vue", "utf8");
const appVue = readFileSync("web/src/App.vue", "utf8");

test("EmployeeSettings, TownNpcDrawer, EmployeeChat, and App compile cleanly as Vue 3.6 Vapor SFCs", () => {
  const files: Array<[string, string]> = [
    ["EmployeeSettings.vue", employeeSettingsVue],
    ["TownNpcDrawer.vue", townNpcDrawerVue],
    ["EmployeeChat.vue", employeeChatVue],
    ["App.vue", appVue],
  ];
  for (const [filename, source] of files) {
    assert.match(source, /^<script setup vapor>/m, `${filename} must use <script setup vapor>`);
    const { descriptor, errors } = parse(source, { filename });
    assert.deepEqual(errors, [], `${filename} should parse without SFC errors`);
    assert(descriptor.scriptSetup, `${filename} must have <script setup>`);
    assert(descriptor.template, `${filename} must have <template>`);

    const compiledScript = compileScript(descriptor, { id: `sleep-ui-${filename}` });
    assert(compiledScript.content.length > 0);

    const compiledTemplate = compileTemplate({
      source: descriptor.template.content,
      filename,
      id: `sleep-ui-${filename}`,
      vapor: true,
      compilerOptions: { bindingMetadata: compiledScript.bindings },
    });
    assert.deepEqual(compiledTemplate.errors, [], `${filename} Vapor template must compile cleanly`);

    for (const style of descriptor.styles) {
      const compiledStyle = compileStyle({
        source: style.content,
        filename,
        id: `data-v-sleep-${filename}`,
        scoped: Boolean(style.scoped),
      });
      assert.deepEqual(compiledStyle.errors, [], `${filename} CSS must compile cleanly`);
    }
  }
});

test("shared sleep schedule validation and overnight/same-day range formatting align with UI", () => {
  assert.deepEqual(DEFAULT_SLEEP_SCHEDULE, { enabled: false, start: "23:00", end: "08:00" });

  const overnight = validateSleepSchedule({ enabled: true, start: "23:00", end: "08:00" });
  assert.equal(overnight.ok, true);
  if (overnight.ok) {
    assert.equal(formatSleepScheduleRange(overnight.value), "23:00–次日 08:00");
  }

  const sameDay = validateSleepSchedule({ enabled: true, start: "13:00", end: "15:00" });
  assert.equal(sameDay.ok, true);
  if (sameDay.ok) {
    assert.equal(formatSleepScheduleRange(sameDay.value), "13:00–15:00");
  }

  const equalTimes = validateSleepSchedule({ enabled: true, start: "22:30", end: "22:30" });
  assert.equal(equalTimes.ok, false);
  if (!equalTimes.ok) {
    assert.equal(equalTimes.error, "睡眠开始时间和结束时间不能相同");
  }

  const invalidTime = validateSleepSchedule({ enabled: true, start: "25:00", end: "08:00" });
  assert.equal(invalidTime.ok, false);

  const disabled = validateSleepSchedule({ enabled: false, start: "23:00", end: "08:00" });
  assert.equal(disabled.ok, true);

  const win = evaluateSleepWindow({ enabled: true, start: "23:00", end: "08:00" }, Date.UTC(2026, 0, 1, 16, 0)); // 00:00 Beijing
  assert.equal(win.enabled, true);
  assert.equal(win.inWindow, true);
});

test("EmployeeSettings.vue runtime state: status badges, overnight preview, start===end validation, dirty sync, and emits", async () => {
  const { descriptor } = parse(employeeSettingsVue, { filename: "EmployeeSettings.vue" });
  const rawScript = descriptor.scriptSetup!.content;
  const body = rawScript
    .replace(/^import[\s\S]*?;\r?\n/gm, "")
    .replace(/const props = defineProps\([\s\S]*?\);/, "")
    .replace(/const emit = defineEmits\([\s\S]*?\);/, "")
    .replace(/defineExpose\([\s\S]*?\);/, "");

  const employeeRef = ref<any>({
    id: "emp-1",
    name: "小周",
    instruction: "认真工作",
    sleeping: true,
    sleepSource: "schedule",
    sleepSchedule: { enabled: true, start: "23:00", end: "08:00" },
    sleepWakeUntil: undefined,
  });
  const sleepSavingRef = ref(false);
  const sleepScheduleSavingRef = ref(false);
  const emitted: Array<[string, any]> = [];

  const reactiveProps = new Proxy(
    { saving: false, deleting: false, resetting: "" },
    {
      get(target, prop) {
        if (prop === "employee") return employeeRef.value;
        if (prop === "sleepSaving") return sleepSavingRef.value;
        if (prop === "sleepScheduleSaving") return sleepScheduleSavingRef.value;
        return (target as any)[prop];
      },
    },
  );

  const vmState = vm.runInNewContext(
    `${body}\n({
      draftSleepEnabled,
      draftSleepStart,
      draftSleepEnd,
      sleepScheduleDirty,
      sleepStatus,
      isManuallyWokenThisWindow,
      scheduleValidation,
      isOvernightDraft,
      draftRangeLabel,
      schedulePreviewText,
      canSaveSleepSchedule,
      onSaveSleepSchedule,
      syncSleepScheduleFromProp,
    })`,
    {
      props: reactiveProps,
      emit: (name: string, payload?: any) => emitted.push([name, payload]),
      computed,
      ref,
      watch,
      onMounted: () => {},
      onBeforeUnmount: () => {},
      window: {
        addEventListener: () => {},
        removeEventListener: () => {},
        setInterval: () => 0,
      },
      clearInterval: () => {},
      DEFAULT_SLEEP_SCHEDULE,
      formatSleepScheduleRange,
      isValidClockHHMM,
      validateSleepSchedule,
      Date,
      Number,
      Boolean,
    },
  );

  // 1. Scheduled sleep active badge + overnight preview
  assert.equal(vmState.sleepStatus.value.label, "定时睡眠中 23:00–次日 08:00");
  assert.equal(vmState.sleepStatus.value.tone, "is-sleeping");
  assert.equal(vmState.draftSleepEnabled.value, true);
  assert.equal(vmState.isOvernightDraft.value, true);
  assert.equal(vmState.draftRangeLabel.value, "23:00–次日 08:00");
  assert.equal(
    vmState.schedulePreviewText.value,
    "每日 23:00 至次日 08:00 自动进入睡眠，在群里会直接回卧室睡觉；睡眠期间可随时点击「一键叫醒」手动关闭睡眠。",
  );
  assert.equal(vmState.sleepScheduleDirty.value, false);
  assert.equal(vmState.canSaveSleepSchedule.value, false);

  // 2. Manual wake override status badge
  employeeRef.value = {
    ...employeeRef.value,
    sleeping: false,
    sleepSource: undefined,
    sleepWakeUntil: Date.now() + 60 * 60_000,
  };
  await nextTick();
  assert.equal(vmState.isManuallyWokenThisWindow.value, true);
  assert.equal(vmState.sleepStatus.value.label, "已手动叫醒 · 本时段不自动休眠");
  assert.equal(vmState.sleepStatus.value.tone, "is-woken");

  // 3. Enabled schedule while awake (no active override)
  employeeRef.value = { ...employeeRef.value, sleepWakeUntil: undefined };
  await nextTick();
  assert.equal(vmState.sleepStatus.value.label, "已开启定时睡眠 · 23:00–次日 08:00");

  // 4. Manual sleep status badge
  employeeRef.value = { ...employeeRef.value, sleeping: true, sleepSource: "manual" };
  await nextTick();
  assert.equal(vmState.sleepStatus.value.label, "睡眠中");

  // 5. Normal working status badge when disabled
  employeeRef.value = {
    ...employeeRef.value,
    sleeping: false,
    sleepSource: undefined,
    sleepSchedule: { enabled: false, start: "23:00", end: "08:00" },
  };
  await nextTick();
  assert.equal(vmState.sleepStatus.value.label, "正常工作中");
  assert.equal(vmState.draftSleepEnabled.value, false);

  // 6. User configures custom overnight schedule & tests start === end validation
  vmState.draftSleepEnabled.value = true;
  vmState.draftSleepStart.value = "22:00";
  vmState.draftSleepEnd.value = "22:00";
  await nextTick();
  assert.equal(vmState.sleepScheduleDirty.value, true);
  assert.equal(vmState.scheduleValidation.value.ok, false);
  assert.equal(vmState.scheduleValidation.value.error, "睡眠开始时间和结束时间不能相同");
  assert.equal(vmState.canSaveSleepSchedule.value, false);
  vmState.onSaveSleepSchedule();
  assert.equal(emitted.filter(([n]) => n === "save-sleep-schedule").length, 0);

  // 7. Dirty draft is NOT clobbered by unrelated SSE update on same employee
  employeeRef.value = { ...employeeRef.value, sleeping: true, sleepSource: "manual" };
  await nextTick();
  assert.equal(vmState.draftSleepStart.value, "22:00");
  assert.equal(vmState.draftSleepEnd.value, "22:00");

  // 8. Valid custom same-day schedule emits save-sleep-schedule cleanly
  vmState.draftSleepStart.value = "13:00";
  vmState.draftSleepEnd.value = "15:00";
  await nextTick();
  assert.equal(vmState.isOvernightDraft.value, false);
  assert.equal(
    vmState.schedulePreviewText.value,
    "每日 13:00 至 15:00 自动进入睡眠，在群里会直接回卧室睡觉；睡眠期间可随时点击「一键叫醒」手动关闭睡眠。",
  );
  assert.equal(vmState.canSaveSleepSchedule.value, true);
  vmState.onSaveSleepSchedule();
  const savedEvents = emitted.filter(([n]) => n === "save-sleep-schedule");
  assert.equal(savedEvents.length, 1);
  assert.deepEqual({ ...savedEvents[0][1] }, { enabled: true, start: "13:00", end: "15:00" });

  // 8b. Server response replacing employee object clears dirty state cleanly
  employeeRef.value = {
    ...employeeRef.value,
    sleeping: false,
    sleepSchedule: { enabled: true, start: "13:00", end: "15:00" },
  };
  await nextTick();
  assert.equal(vmState.sleepScheduleDirty.value, false);

  // 9. Switching employee resets draft cleanly
  employeeRef.value = {
    id: "emp-2",
    name: "阿林",
    instruction: "",
    sleeping: false,
    sleepSchedule: { enabled: true, start: "23:30", end: "07:30" },
  };
  await nextTick();
  assert.equal(vmState.draftSleepEnabled.value, true);
  assert.equal(vmState.draftSleepStart.value, "23:30");
  assert.equal(vmState.draftSleepEnd.value, "07:30");
  assert.equal(vmState.sleepScheduleDirty.value, false);
});

test("EmployeeSettings.vue, App.vue, and EmployeeChat.vue wire save-sleep-schedule, 一键叫醒, and live SSE sync", () => {
  // EmployeeSettings template & controls
  assert.match(employeeSettingsVue, /睡眠模式与定时睡眠/);
  assert.match(employeeSettingsVue, /一键叫醒/);
  assert.match(employeeSettingsVue, /@click="emit\('toggle-sleep', false\)"/);
  assert.match(employeeSettingsVue, /role="switch"/);
  assert.match(employeeSettingsVue, /开启定时自动睡眠（北京时间）/);
  assert.match(employeeSettingsVue, /<span>开始时间<\/span>\s*<input v-model="draftSleepStart" type="time"/);
  assert.match(employeeSettingsVue, /<span>结束时间<\/span>\s*<input v-model="draftSleepEnd" type="time"/);
  assert.match(employeeSettingsVue, /保存睡眠时段/);
  assert.match(employeeSettingsVue, /emit\("save-sleep-schedule"/);

  // App.vue wiring
  assert.match(appVue, /@save-sleep-schedule="saveEmployeeSleepSchedule"/);
  assert.match(appVue, /:sleep-schedule-saving="employeeSleepScheduleSaving"/);
  assert.match(appVue, /async function saveEmployeeSleepSchedule\(/);
  assert.match(appVue, /action:\s*"settings",\s*sleepSchedule/);
  assert.match(appVue, /已保存睡眠时段，热心市民已自动进入睡眠/);
  assert.match(appVue, /已叫醒热心市民，本时段内不再自动休眠/);
  assert.match(appVue, /已叫醒热心市民/);
  assert.match(appVue, /"sleepSchedule" in event\.data/);
  assert.match(appVue, /"sleepSource" in event\.data/);
  assert.match(appVue, /"sleepWakeUntil" in event\.data/);
  assert.match(appVue, /employee\.value\.sleepSchedule = data\.sleepSchedule/);
  assert.match(appVue, /:sleep-source="employee\.sleepSource"/);
  assert.match(appVue, /:sleep-schedule="employee\.sleepSchedule"/);

  // EmployeeChat.vue banner & one-click wake
  assert.match(employeeChatVue, /formatSleepScheduleRange/);
  assert.match(employeeChatVue, /sleepSource:\s*String/);
  assert.match(employeeChatVue, /sleepSchedule:\s*Object/);
  assert.match(employeeChatVue, /当前处于定时睡眠模式（\$\{range\}）/);
  assert.match(employeeChatVue, /当前处于睡眠模式，发送消息不会回复，定时任务已暂停。/);
  assert.match(employeeChatVue, /一键叫醒/);
  assert.match(employeeChatVue, /@click="wakeEmployee"/);
});

test("App.vue toggleEmployeeSleep and saveEmployeeSleepSchedule send exact control payloads and toasts", async () => {
  const startIdx = appVue.indexOf("function syncEmployeeSleepToList(");
  const endIdx = appVue.indexOf("function openPaletteTask(");
  assert.ok(startIdx > 0 && endIdx > startIdx, "App.vue must contain sleep handler functions");
  const snippet = appVue.slice(startIdx, endIdx);

  const employee = ref<any>({ id: "emp-1", sleeping: false, sleepSchedule: { enabled: false, start: "23:00", end: "08:00" } });
  const employees = ref<any[]>([{ id: "emp-1", name: "小周", sleeping: false }]);
  const employeeSleepSaving = ref(false);
  const employeeSleepScheduleSaving = ref(false);
  const employeeDeleting = ref(false);
  const controlCalls: any[] = [];
  const toasts: string[] = [];
  let nextEmployeeState: any = null;

  const handlers = vm.runInNewContext(
    `${snippet}\n({ toggleEmployeeSleep, saveEmployeeSleepSchedule })`,
    {
      employee,
      employees,
      employeeSleepSaving,
      employeeSleepScheduleSaving,
      employeeDeleting,
      shallowReactive: (x: any) => x,
      attempt: async (fn: any) => await fn(),
      control: async (payload: any, opts: any) => {
        controlCalls.push({ payload: JSON.parse(JSON.stringify(payload)), opts: JSON.parse(JSON.stringify(opts)) });
        if (nextEmployeeState) employee.value = nextEmployeeState;
        return true;
      },
      toast: (msg: string) => toasts.push(msg),
      Date,
      Number,
    },
  );

  // Saving schedule that enters sleep immediately
  nextEmployeeState = {
    id: "emp-1",
    sleeping: true,
    sleepSource: "schedule",
    sleepSchedule: { enabled: true, start: "23:00", end: "08:00" },
  };
  await handlers.saveEmployeeSleepSchedule({ enabled: true, start: "23:00", end: "08:00" });
  assert.deepEqual(controlCalls.at(-1).payload, {
    action: "settings",
    sleepSchedule: { enabled: true, start: "23:00", end: "08:00" },
  });
  assert.equal(toasts.at(-1), "已保存睡眠时段，热心市民已自动进入睡眠");
  assert.equal(employees.value[0].sleeping, true);
  assert.equal(employees.value[0].sleepSource, "schedule");

  // One-click wake inside active schedule window -> sleepWakeUntil set
  nextEmployeeState = {
    id: "emp-1",
    sleeping: false,
    sleepSource: undefined,
    sleepSchedule: { enabled: true, start: "23:00", end: "08:00" },
    sleepWakeUntil: Date.now() + 3600_000,
  };
  await handlers.toggleEmployeeSleep(false);
  assert.deepEqual(controlCalls.at(-1).payload, { action: "settings", sleeping: false });
  assert.equal(toasts.at(-1), "已叫醒热心市民，本时段内不再自动休眠");
  assert.equal(employees.value[0].sleeping, false);
  assert.ok(employees.value[0].sleepWakeUntil > Date.now());

  // One-click wake from manual sleep (no sleepWakeUntil)
  employee.value = { id: "emp-1", sleeping: true, sleepSource: "manual" };
  nextEmployeeState = { id: "emp-1", sleeping: false, sleepSource: undefined, sleepWakeUntil: undefined };
  await handlers.toggleEmployeeSleep(false);
  assert.equal(toasts.at(-1), "已叫醒热心市民");
});

test("town-ui.js and TownNpcDrawer.vue render bedroom-sleep copy, schedule range, single banner, and owner 一键叫醒", () => {
  // town-ui.js pure helpers
  assert.equal(formatNpcSleepStatus({ sleeping: false }), "");
  assert.equal(formatNpcSleepStatus({ sleeping: true }), "🌙 正在卧室安睡");
  assert.equal(formatNpcSleepStatus({ sleeping: true, zone: "bedroom", bedId: "bed_2" }), "🌙 正在卧室安睡（2号床）");
  assert.equal(formatNpcSleepStatus({ sleeping: true, zone: "residence", bedId: null }), "🌙 正在休闲区安睡");
  assert.equal(
    formatNpcSleepStatus({
      sleeping: true,
      zone: "bedroom",
      bedId: "bed_1",
      sleepSource: "schedule",
      sleepSchedule: { enabled: true, start: "23:00", end: "08:00" },
    }),
    "🌙 正在卧室安睡（1号床） · 定时睡眠 23:00–次日 08:00",
  );
  assert.equal(
    formatNpcSleepPill({
      sleeping: true,
      sleepSource: "schedule",
      sleepSchedule: { enabled: true, start: "23:00", end: "08:00" },
    }),
    "定时睡眠 23:00–次日 08:00",
  );
  assert.equal(formatNpcSleepPill({ sleeping: true, sleepSource: "manual" }), "睡眠中");
  assert.equal(formatNpcRestBadge({ sleeping: true, restState: "sleep", bedId: "bed_1" }), "");

  // TownNpcDrawer.vue mutually exclusive single sleep banner + owner 一键叫醒
  assert.match(townNpcDrawerVue, /formatNpcSleepStatus/);
  assert.match(townNpcDrawerVue, /formatNpcSleepPill/);
  assert.match(townNpcDrawerVue, /<div v-if="isSleeping" class="drawer-sleep-strip" role="status">/);
  assert.match(townNpcDrawerVue, /<div v-else-if="isScheduledResting" class="rest-status-bar" role="status">/);
  assert.match(townNpcDrawerVue, /v-if="isMine && !readonly"[\s\S]*?@click="toggleSleep\(false\)"[\s\S]*?一键叫醒/);
  assert.match(townNpcDrawerVue, /!props\.readonly && !isSleeping\.value && isScheduledResting\.value/);
  assert.doesNotMatch(townNpcDrawerVue, /EmployeeSettings/);
});
