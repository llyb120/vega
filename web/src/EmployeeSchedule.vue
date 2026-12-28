<script setup vapor>
import { liveRead } from "./live-read.js";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import Icon from "./Icon.vue";
import MessageText from "./MessageText.vue";
import { filesArchiveBase } from "./markdown.js";
import {
  scheduleAuditActionLabel,
  scheduleAuditSourceLabel,
  shortTime,
  taskLabel,
  taskTone,
} from "./task-status";
import {
  SCHEDULE_DAY_FILTERS,
  SCHEDULE_DAY_SORTS,
  countScheduleDayFilters,
  filterScheduleDayItems,
  partitionScheduleDayItems,
  sortScheduleDayItems,
} from "./schedule-runs";
import {
  CALENDAR_WEEKDAYS,
  MAX_SCHEDULE_INTERVAL_MINUTES,
  MIN_SCHEDULE_INTERVAL_MINUTES,
  WEEKDAY_FULL,
  beijingDateKey,
  beijingTimeKey,
  beijingWeekdayOfDate,
  buildMonthGrid,
  formatRepeatLabel,
  parseDateKey,
  repeatWeekdays,
  shiftDateKey,
  shiftMonth,
} from "../../shared/schedule-calendar";

const DAY_BATCH_SIZE = 20;
const MAX_INTERVAL_HOURS = Math.floor(MAX_SCHEDULE_INTERVAL_MINUTES / 60);
const WORKDAYS = [1, 2, 3, 4, 5];
const WEEKENDS = [0, 6];
const WEEKDAY_CHOICES = [
  { value: 1, label: "周一" },
  { value: 2, label: "周二" },
  { value: 3, label: "周三" },
  { value: 4, label: "周四" },
  { value: 5, label: "周五" },
  { value: 6, label: "周六" },
  { value: 0, label: "周日" },
];
const REPEAT_MODES = [
  ["once", "仅一次"],
  ["daily", "每天"],
  ["weekly", "每周"],
  ["interval", "按间隔重复"],
];

const props = defineProps({
  api: Function,
  employeeId: String,
  canManage: Boolean,
  sleeping: Boolean,
  revision: Number,
  editTaskId: String,
});
const emit = defineEmits(["open-task", "inspect", "changed", "error", "notice", "edit-consumed"]);

const todayKey = ref(beijingDateKey(Date.now()));
const initialParsed = parseDateKey(todayKey.value) || { year: 2026, month: 1, day: 1 };
const viewYear = ref(initialParsed.year);
const viewMonth = ref(initialParsed.month);
const selectedDate = ref(todayKey.value);

const summary = ref({
  from: "",
  to: "",
  days: {},
  stats: { active: 0, paused: 0, repeating: 0, total: 0 },
  upcoming: [],
});
const summaryLoading = ref(false);

// 增量渲染缓存：仅在切换到对应日期时按需请求并渲染该日数据，不预渲染整月各日详情。
const dayCache = new Map();
const activeItems = ref([]);
const showSilentRuns = ref(false);
const searchQuery = ref("");
const filterMode = ref("all");
const sortBy = ref("time_asc");
const sortMenuOpen = ref(false);
const searchInputEl = ref(null);
const sortMenuWrap = ref(null);
const sortTriggerBtn = ref(null);
const dayLoading = ref(false);
const dayError = ref("");
const renderedLimit = ref(DAY_BATCH_SIZE);

const formEl = ref(null);
const titleInput = ref(null);
const formOpen = ref(false);
const editingTaskId = ref("");
const saving = ref(false);
const busyTaskId = ref("");
const formError = ref("");
const form = ref({
  title: "",
  text: "",
  date: todayKey.value,
  time: "09:00",
  repeatKind: "once",
  // 生效范围：forever(每天一直重复) | workdays(工作日) | weekends(周末) | custom_weekdays(自定义星期) | single_day(仅某一天内) | date_range(指定起止日期)
  scopeMode: "forever",
  weekdays: [1],
  startDate: "",
  endDate: "",
  intervalValue: 30,
  intervalUnit: "minutes",
  windowMode: "all_day",
  windowStart: "09:00",
  windowEnd: "18:00",
  enabled: true,
});

let disposed = false;
let summaryReq = 0;
let dayReq = 0;
let summaryController, dayController;
const REVISION_THROTTLE_MS = 1500;
let revisionTimer = 0;
let lastRevisionRefreshAt = 0;
let pendingRevisionWhileHidden = false;

const gridCells = computed(() => buildMonthGrid(viewYear.value, viewMonth.value));
const monthLabel = computed(() => `${viewYear.value}年${viewMonth.value}月`);
const searchHelpers = {
  repeatLabel: formatRepeatLabel,
  statusLabel: itemStatusLabel,
  kindLabel: itemKindLabel,
};
const hasActiveFilter = computed(() => Boolean(searchQuery.value.trim()) || filterMode.value !== "all");
const hasActiveControls = computed(() => hasActiveFilter.value || sortBy.value !== "time_asc");
const activeSortOption = computed(() => SCHEDULE_DAY_SORTS.find((opt) => opt.id === sortBy.value) || SCHEDULE_DAY_SORTS[0]);
const dayTotals = computed(() => countScheduleDayFilters(activeItems.value, "", searchHelpers));
const filterCounts = computed(() => countScheduleDayFilters(activeItems.value, searchQuery.value, searchHelpers));
const visibleFilterTabs = computed(() =>
  SCHEDULE_DAY_FILTERS.filter(
    (tab) => tab.id === "all" || tab.id === "rules" || filterMode.value === tab.id || dayTotals.value[tab.id] > 0,
  ),
);
const filteredItems = computed(() =>
  filterScheduleDayItems(activeItems.value, {
    query: searchQuery.value,
    filter: filterMode.value,
    ...searchHelpers,
  }),
);
const dayPartition = computed(() => partitionScheduleDayItems(filteredItems.value));
const displayedItems = computed(() =>
  sortScheduleDayItems(showSilentRuns.value ? filteredItems.value : dayPartition.value.primary, sortBy.value),
);
const visibleItems = computed(() => displayedItems.value.slice(0, renderedLimit.value));
const remainingCount = computed(() => Math.max(0, displayedItems.value.length - renderedLimit.value));

function resetControls() {
  searchQuery.value = "";
  filterMode.value = "all";
  sortBy.value = "time_asc";
  sortMenuOpen.value = false;
  renderedLimit.value = DAY_BATCH_SIZE;
}

function closeSortMenu({ focusTrigger = false } = {}) {
  if (!sortMenuOpen.value) return;
  sortMenuOpen.value = false;
  if (focusTrigger) void nextTick(() => sortTriggerBtn.value?.focus?.());
}

function openSortMenu({ focusSelected = false } = {}) {
  sortMenuOpen.value = true;
  if (focusSelected) {
    void nextTick(() => {
      const target =
        sortMenuWrap.value?.querySelector?.(`.sort-option[data-sort="${sortBy.value}"]`) ||
        sortMenuWrap.value?.querySelector?.(".sort-option");
      target?.focus?.();
    });
  }
}

function toggleSortMenu() {
  if (sortMenuOpen.value) closeSortMenu();
  else openSortMenu();
}

function chooseSort(id) {
  sortBy.value = id;
  closeSortMenu({ focusTrigger: true });
}

function onSortTriggerKeydown(event) {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    openSortMenu({ focusSelected: true });
  } else if (event.key === "Escape" && sortMenuOpen.value) {
    event.preventDefault();
    closeSortMenu({ focusTrigger: true });
  }
}

function onSortMenuKeydown(event) {
  const buttons = [...(sortMenuWrap.value?.querySelectorAll?.(".sort-option") || [])];
  if (!buttons.length) return;
  const idx = buttons.indexOf(document.activeElement);
  if (event.key === "ArrowDown") {
    event.preventDefault();
    buttons[(idx + 1 + buttons.length) % buttons.length]?.focus?.();
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    buttons[(idx - 1 + buttons.length) % buttons.length]?.focus?.();
  } else if (event.key === "Home") {
    event.preventDefault();
    buttons[0]?.focus?.();
  } else if (event.key === "End") {
    event.preventDefault();
    buttons[buttons.length - 1]?.focus?.();
  } else if (event.key === "Escape") {
    event.preventDefault();
    closeSortMenu({ focusTrigger: true });
  } else if (event.key === "Tab") {
    closeSortMenu();
  }
}

function onDocumentPointerDown(event) {
  if (sortMenuOpen.value && sortMenuWrap.value && !sortMenuWrap.value.contains(event.target)) {
    sortMenuOpen.value = false;
  }
}

const selectedDateTitle = computed(() => {
  const p = parseDateKey(selectedDate.value);
  if (!p) return selectedDate.value;
  const wd = WEEKDAY_FULL[beijingWeekdayOfDate(selectedDate.value)] || "";
  return `${p.year}年${p.month}月${p.day}日 · ${wd}`;
});

const previewRuleText = computed(() => {
  if (form.value.repeatKind === "once") {
    return form.value.date && form.value.time ? `单次执行：${form.value.date} ${form.value.time}` : "单次执行";
  }
  const rep = buildRepeatPayload();
  return rep ? `规则预览：${formatRepeatLabel(rep)}` : "";
});

function defaultFutureSlot(dateKey) {
  const now = Date.now();
  const today = beijingDateKey(now);
  todayKey.value = today;
  if (dateKey < today) {
    const next = now + 30 * 60_000;
    return { date: beijingDateKey(next), time: beijingTimeKey(next) };
  }
  if (dateKey === today) {
    const candidate = Math.ceil((now + 10 * 60_000) / (15 * 60_000)) * (15 * 60_000);
    return { date: beijingDateKey(candidate), time: beijingTimeKey(candidate) };
  }
  return { date: dateKey, time: "09:00" };
}

function scheduleBase() {
  return `/employees/${encodeURIComponent(props.employeeId)}/schedules`;
}

async function fetchSummary({ silent = false } = {}) {
  if (!props.employeeId) return null;
  const req = ++summaryReq;
  summaryController?.abort();
  summaryController = new AbortController();
  const cells = gridCells.value;
  const from = cells[0].dateKey;
  const to = cells[cells.length - 1].dateKey;
  if (!silent) summaryLoading.value = true;
  try {
    const data = await props.api(`${scheduleBase()}/summary?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, "GET", undefined, { signal: summaryController.signal });
    if (disposed || req !== summaryReq) return null;
    const next = data || { from, to, days: {}, stats: { active: 0, paused: 0, repeating: 0, total: 0 }, upcoming: [] };
    summary.value = next;
    return next;
  } catch (e) {
    if (!disposed && req === summaryReq && !e?.network) emit("error", e.message);
    return null;
  } finally {
    if (!disposed && req === summaryReq) summaryLoading.value = false;
  }
}

async function loadSelectedDay(dateKey, { force = false, silent = false } = {}) {
  if (!props.employeeId || !dateKey) return;
  const req = ++dayReq;
  dayController?.abort();
  dayError.value = "";
  renderedLimit.value = DAY_BATCH_SIZE;
  if (!force && dayCache.has(dateKey)) {
    activeItems.value = dayCache.get(dateKey);
    dayLoading.value = false;
    return;
  }
  if (!silent) {
    activeItems.value = [];
    dayLoading.value = true;
  }
  try {
    dayController = new AbortController();
    const data = await props.api(`${scheduleBase()}/day?date=${encodeURIComponent(dateKey)}`, "GET", undefined, { signal: dayController.signal });
    if (disposed || req !== dayReq || selectedDate.value !== dateKey) return;
    const items = Array.isArray(data?.items) ? data.items : [];
    dayCache.set(dateKey, items);
    activeItems.value = items;
  } catch (e) {
    if (!disposed && req === dayReq && selectedDate.value === dateKey) {
      dayError.value = e.message || "加载当日日程失败";
    }
  } finally {
    if (!disposed && req === dayReq) dayLoading.value = false;
  }
}

function selectDate(dateKey) {
  const parsed = parseDateKey(dateKey);
  if (!parsed) return;
  if (parsed.year !== viewYear.value || parsed.month !== viewMonth.value) {
    viewYear.value = parsed.year;
    viewMonth.value = parsed.month;
  }
  selectedDate.value = dateKey;
  if (formOpen.value && !editingTaskId.value) {
    form.value.date = dateKey;
    if (form.value.scopeMode === "single_day") {
      form.value.startDate = dateKey;
      form.value.endDate = dateKey;
    }
    const wd = beijingWeekdayOfDate(dateKey);
    if (form.value.repeatKind === "weekly" && wd >= 0 && form.value.weekdays.length <= 1) {
      form.value.weekdays = [wd];
    }
  }
}

function stepMonth(delta) {
  const next = shiftMonth(viewYear.value, viewMonth.value, delta);
  viewYear.value = next.year;
  viewMonth.value = next.month;
}

function stepDay(delta) {
  selectDate(shiftDateKey(selectedDate.value, delta));
}

function goToday() {
  const today = beijingDateKey(Date.now());
  todayKey.value = today;
  selectDate(today);
}

function refreshAll({ silent = false } = {}) {
  dayCache.clear();
  void fetchSummary({ silent });
  void loadSelectedDay(selectedDate.value, { force: true, silent });
}

function daySig(marker) {
  if (!marker) return "";
  return `${marker.total || 0}:${marker.active || 0}:${marker.executed || 0}:${marker.attention || 0}:${marker.paused || 0}`;
}

const scheduleReads = liveRead(passiveRevisionSync);
function refreshSchedule() {
  return scheduleReads(JSON.stringify([props.employeeId, viewYear.value, viewMonth.value, selectedDate.value]));
}
async function passiveRevisionSync() {
  if (disposed || !props.employeeId) return;
  lastRevisionRefreshAt = Date.now();
  const prevDays = summary.value?.days || {};
  const nextSummary = await fetchSummary({ silent: true });
  if (disposed || !nextSummary) return;
  const nextDays = nextSummary.days || {};
  const changedDates = new Set();
  for (const key of new Set([...Object.keys(prevDays), ...Object.keys(nextDays)])) {
    if (daySig(prevDays[key]) !== daySig(nextDays[key])) {
      changedDates.add(key);
      dayCache.delete(key);
    }
  }
  const hasLiveSelectedItem = activeItems.value.some((item) =>
    ["running", "recovering", "waiting", "approval", "deferred"].includes(item.status),
  );
  if (changedDates.has(selectedDate.value) || hasLiveSelectedItem) {
    dayCache.delete(selectedDate.value);
    await loadSelectedDay(selectedDate.value, { force: true, silent: true });
  }
}

function scheduleRevisionSync() {
  if (disposed) return;
  if (typeof document !== "undefined" && document.hidden) {
    pendingRevisionWhileHidden = true;
    return;
  }
  const elapsed = Date.now() - lastRevisionRefreshAt;
  if (elapsed >= REVISION_THROTTLE_MS && !revisionTimer) {
    void refreshSchedule();
    return;
  }
  if (!revisionTimer) {
    revisionTimer = setTimeout(() => {
      revisionTimer = 0;
      if (disposed) return;
      if (typeof document !== "undefined" && document.hidden) {
        pendingRevisionWhileHidden = true;
        return;
      }
      void refreshSchedule();
    }, Math.max(120, REVISION_THROTTLE_MS - elapsed));
  }
}

function focusFormSmooth() {
  void nextTick(() => {
    formEl.value?.scrollIntoView?.({ behavior: "smooth", block: window.matchMedia("(max-width: 959px)").matches ? "start" : "nearest" });
    titleInput.value?.focus?.({ preventScroll: true });
  });
}

function loadMoreItems() {
  renderedLimit.value += DAY_BATCH_SIZE;
}

function setRepeatKind(kind) {
  form.value.repeatKind = kind;
  if (kind === "daily") {
    if (form.value.scopeMode === "single_day") form.value.scopeMode = "forever";
  } else if (kind === "weekly") {
    if (!["forever", "date_range"].includes(form.value.scopeMode)) form.value.scopeMode = "forever";
    if (!form.value.weekdays.length) {
      const wd = beijingWeekdayOfDate(form.value.date || selectedDate.value);
      form.value.weekdays = [wd >= 0 ? wd : 1];
    }
  } else if (kind === "interval") {
    if (form.value.scopeMode === "weekends") form.value.scopeMode = "forever";
    if (form.value.scopeMode === "single_day" && !form.value.date) {
      form.value.date = selectedDate.value >= todayKey.value ? selectedDate.value : todayKey.value;
    }
    if (form.value.intervalUnit === "minutes" && Number(form.value.intervalValue) < MIN_SCHEDULE_INTERVAL_MINUTES) {
      form.value.intervalValue = MIN_SCHEDULE_INTERVAL_MINUTES;
    }
  }
}

function setIntervalUnit(unit) {
  const next = unit === "hours" ? "hours" : "minutes";
  form.value.intervalUnit = next;
  const cur = Math.round(Number(form.value.intervalValue) || 0);
  if (next === "minutes") {
    if (cur < MIN_SCHEDULE_INTERVAL_MINUTES) form.value.intervalValue = MIN_SCHEDULE_INTERVAL_MINUTES;
    else if (cur > MAX_SCHEDULE_INTERVAL_MINUTES) form.value.intervalValue = MAX_SCHEDULE_INTERVAL_MINUTES;
  } else {
    if (cur < 1) form.value.intervalValue = 1;
    else if (cur > MAX_INTERVAL_HOURS) form.value.intervalValue = MAX_INTERVAL_HOURS;
  }
}

function setScopeMode(mode) {
  form.value.scopeMode = mode;
  const fallbackDate = selectedDate.value >= todayKey.value ? selectedDate.value : todayKey.value;
  if (mode === "single_day") {
    const target = form.value.date && form.value.date >= todayKey.value ? form.value.date : fallbackDate;
    form.value.date = target;
    form.value.startDate = target;
    form.value.endDate = target;
  } else if (mode === "date_range") {
    if (!form.value.startDate) form.value.startDate = fallbackDate;
    if (!form.value.endDate || form.value.endDate < form.value.startDate) {
      form.value.endDate = shiftDateKey(form.value.startDate, 7);
    }
  } else if (mode === "custom_weekdays" && !form.value.weekdays.length) {
    form.value.weekdays = [...WORKDAYS];
  }
}

function toggleWeekday(day) {
  const current = form.value.weekdays || [];
  if (current.includes(day)) {
    if (current.length <= 1) return;
    form.value.weekdays = current.filter((d) => d !== day);
  } else {
    form.value.weekdays = [...current, day].sort((a, b) => a - b);
  }
}

function openCreateForm() {
  const slot = defaultFutureSlot(selectedDate.value);
  const wd = beijingWeekdayOfDate(slot.date);
  editingTaskId.value = "";
  formError.value = "";
  form.value = {
    title: "",
    text: "",
    date: slot.date,
    time: slot.time,
    repeatKind: "once",
    scopeMode: "forever",
    weekdays: [wd >= 0 ? wd : 1],
    startDate: "",
    endDate: "",
    intervalValue: 30,
    intervalUnit: "minutes",
    windowMode: "all_day",
    windowStart: "09:00",
    windowEnd: "18:00",
    enabled: true,
  };
  formOpen.value = true;
  focusFormSmooth();
}

function targetTemplateId(item) {
  return item?.templateTaskId || item?.taskId || "";
}

function isChildRunItem(item) {
  return item?.kind === "run" && Boolean(item?.templateTaskId);
}

function openEditForm(item) {
  const editId = targetTemplateId(item);
  const dueDate = item.dueAt ? beijingDateKey(item.dueAt) : selectedDate.value;
  const dueTime = item.dueAt ? beijingTimeKey(item.dueAt) : item.time || "09:00";
  const repeat = item.repeat;
  let repeatKind = "once";
  let scopeMode = "forever";
  let weekdays = [Math.max(0, beijingWeekdayOfDate(dueDate))];
  let startDate = repeat?.startDate || "";
  let endDate = repeat?.endDate || "";
  let intervalValue = 30;
  let intervalUnit = "minutes";
  let windowMode = "all_day";
  let windowStart = "09:00";
  let windowEnd = "18:00";

  if (repeat) {
    repeatKind = repeat.kind;
    const wds = repeatWeekdays(repeat);
    if (wds?.length) weekdays = [...wds];
    const singleDay = !!(startDate && endDate && startDate === endDate);
    if (repeat.kind === "weekly") {
      scopeMode = startDate || endDate ? "date_range" : "forever";
    } else if (singleDay && repeat.kind === "interval") {
      scopeMode = "single_day";
    } else if (startDate || endDate) {
      scopeMode = "date_range";
    } else if (wds?.join(",") === "1,2,3,4,5") {
      scopeMode = "workdays";
    } else if (wds?.join(",") === "0,6") {
      scopeMode = "weekends";
    } else if (wds?.length) {
      scopeMode = "custom_weekdays";
    } else {
      scopeMode = "forever";
    }
    if (repeat.kind === "interval") {
      if (repeat.everyMinutes >= 60 && repeat.everyMinutes % 60 === 0) {
        intervalValue = repeat.everyMinutes / 60;
        intervalUnit = "hours";
      } else {
        intervalValue = repeat.everyMinutes;
        intervalUnit = "minutes";
      }
      if (repeat.windowStart || repeat.windowEnd) {
        windowMode = "window";
        windowStart = repeat.windowStart || "09:00";
        windowEnd = repeat.windowEnd || "18:00";
      }
    }
  }

  editingTaskId.value = editId;
  formError.value = "";
  form.value = {
    title: item.title === item.text ? "" : item.title || "",
    text: item.text || "",
    date: startDate && endDate && startDate === endDate ? startDate : dueDate,
    time: repeat?.kind === "daily" || repeat?.kind === "weekly" ? repeat.time : dueTime,
    repeatKind,
    scopeMode,
    weekdays,
    startDate,
    endDate,
    intervalValue,
    intervalUnit,
    windowMode,
    windowStart,
    windowEnd,
    enabled: !item.paused,
  };
  formOpen.value = true;
  focusFormSmooth();
}

function closeForm() {
  formOpen.value = false;
  editingTaskId.value = "";
  formError.value = "";
}

function buildScopePayload() {
  const kind = form.value.repeatKind;
  const mode = form.value.scopeMode;
  const out = {};
  if (kind === "weekly") {
    const list = [...new Set((form.value.weekdays || []).map(Number))].sort((a, b) => a - b);
    if (list.length) out.weekdays = list;
    if (mode === "date_range") {
      if (form.value.startDate) out.startDate = form.value.startDate;
      if (form.value.endDate) out.endDate = form.value.endDate;
    }
    return out;
  }
  if (mode === "workdays") out.weekdays = [...WORKDAYS];
  else if (mode === "weekends") out.weekdays = [...WEEKENDS];
  else if (mode === "custom_weekdays") {
    const list = [...new Set((form.value.weekdays || []).map(Number))].sort((a, b) => a - b);
    if (list.length && list.length < 7) out.weekdays = list;
  } else if (mode === "single_day") {
    const target = form.value.date || selectedDate.value;
    if (target) {
      out.startDate = target;
      out.endDate = target;
    }
  } else if (mode === "date_range") {
    if (form.value.startDate) out.startDate = form.value.startDate;
    if (form.value.endDate) out.endDate = form.value.endDate;
  }
  return out;
}

function buildRepeatPayload() {
  const kind = form.value.repeatKind;
  if (kind === "once") return null;
  const scope = buildScopePayload();
  if (kind === "daily") {
    return { kind: "daily", time: form.value.time, ...scope };
  }
  if (kind === "weekly") {
    const list = scope.weekdays?.length ? scope.weekdays : [1];
    return {
      kind: "weekly",
      weekday: list[0],
      ...(list.length > 1 ? { weekdays: list } : {}),
      time: form.value.time,
      ...(scope.startDate ? { startDate: scope.startDate } : {}),
      ...(scope.endDate ? { endDate: scope.endDate } : {}),
    };
  }
  const raw = Math.round(Number(form.value.intervalValue) || 0);
  const everyMinutes = form.value.intervalUnit === "hours" ? raw * 60 : raw;
  return {
    kind: "interval",
    everyMinutes,
    ...scope,
    ...(form.value.windowMode === "window"
      ? { windowStart: form.value.windowStart, windowEnd: form.value.windowEnd }
      : {}),
  };
}

async function submitForm() {
  if (saving.value) return;
  formError.value = "";
  const text = form.value.text.trim();
  if (!text) {
    formError.value = "请输入定时会话的内容";
    return;
  }
  const repeat = buildRepeatPayload();
  if (repeat?.kind === "interval") {
    if (
      form.value.intervalUnit === "minutes" &&
      (!Number.isInteger(repeat.everyMinutes) || repeat.everyMinutes < MIN_SCHEDULE_INTERVAL_MINUTES)
    ) {
      formError.value = `使用分钟作为间隔时，最低不能低于 ${MIN_SCHEDULE_INTERVAL_MINUTES} 分钟`;
      return;
    }
    if (
      !Number.isInteger(repeat.everyMinutes) ||
      repeat.everyMinutes < MIN_SCHEDULE_INTERVAL_MINUTES ||
      repeat.everyMinutes > MAX_SCHEDULE_INTERVAL_MINUTES
    ) {
      formError.value = `间隔分钟数需在 ${MIN_SCHEDULE_INTERVAL_MINUTES}–${MAX_SCHEDULE_INTERVAL_MINUTES} 之间`;
      return;
    }
  }
  const payload = {
    title: form.value.title.trim(),
    text,
    ...(repeat ? {} : { date: form.value.date, time: form.value.time }),
    repeat,
    ...(editingTaskId.value ? { enabled: !!form.value.enabled } : {}),
  };
  saving.value = true;
  try {
    const result = editingTaskId.value
      ? await props.api(`${scheduleBase()}/${encodeURIComponent(editingTaskId.value)}/update`, "POST", payload)
      : await props.api(scheduleBase(), "POST", payload);
    if (disposed) return;
    const isEdit = !!editingTaskId.value;
    closeForm();
    dayCache.clear();
    const targetDate = result?.dateKey || form.value.date || selectedDate.value;
    const parsed = parseDateKey(targetDate);
    const monthChanged = !!(parsed && (parsed.year !== viewYear.value || parsed.month !== viewMonth.value));
    const dateChanged = selectedDate.value !== targetDate;
    if (monthChanged) {
      viewYear.value = parsed.year;
      viewMonth.value = parsed.month;
    }
    if (dateChanged) selectedDate.value = targetDate;
    await Promise.all([
      monthChanged ? Promise.resolve() : fetchSummary({ silent: true }),
      dateChanged ? Promise.resolve() : loadSelectedDay(targetDate, { force: true }),
    ]);
    emit("changed");
    emit("notice", isEdit ? "定时会话已更新" : "定时会话已设定");
  } catch (e) {
    if (!disposed) formError.value = e.message || "保存失败";
  } finally {
    if (!disposed) saving.value = false;
  }
}

async function openEditForTaskId(taskId) {
  if (!taskId || !props.canManage || !props.api || !props.employeeId) return;
  const localItem = activeItems.value.find((it) => targetTemplateId(it) === taskId && it.kind !== "run");
  if (localItem) {
    openEditForm(localItem);
    emit("edit-consumed");
    return;
  }
  try {
    const task = await props.api(`/employees/${encodeURIComponent(props.employeeId)}/tasks/${encodeURIComponent(taskId)}?stepSummaries=1`);
    if (disposed || !task?.schedule) {
      emit("edit-consumed");
      return;
    }
    const dueAt = Number(task.schedule.dueAt) || Date.now();
    const targetDate = beijingDateKey(dueAt);
    if (targetDate && targetDate !== selectedDate.value) selectDate(targetDate);
    openEditForm({
      taskId: task.id,
      templateTaskId: task.id,
      title: task.title || task.text || "",
      text: task.text || "",
      dueAt,
      time: beijingTimeKey(dueAt),
      repeat: task.schedule.repeat || null,
      paused: task.status === "stopped",
    });
  } catch (e) {
    if (!disposed && !e?.aborted) emit("error", e?.message || "读取定时规则失败");
  } finally {
    emit("edit-consumed");
  }
}

function patchTaskPausedLocal(taskId, nextPaused) {
  const applyList = (items) =>
    items.map((entry) => (targetTemplateId(entry) === taskId ? { ...entry, paused: nextPaused } : entry));
  activeItems.value = applyList(activeItems.value);
  for (const [dateKey, items] of dayCache.entries()) {
    if (items.some((entry) => targetTemplateId(entry) === taskId)) {
      dayCache.set(dateKey, applyList(items));
    }
  }
  if (summary.value?.upcoming?.length) {
    const nextUpcoming = summary.value.upcoming.map((u) =>
      u.taskId === taskId ? { ...u, paused: nextPaused } : u,
    );
    const delta = nextPaused ? 1 : -1;
    const stats = summary.value.stats || {};
    summary.value = {
      ...summary.value,
      upcoming: nextUpcoming,
      stats: {
        ...stats,
        paused: Math.max(0, (stats.paused || 0) + delta),
        active: Math.max(0, (stats.active || 0) - delta),
      },
    };
  }
}

async function toggleEnabled(item) {
  const id = targetTemplateId(item);
  if (!id || busyTaskId.value) return;
  const wasPaused = !!item.paused;
  const nextPaused = !wasPaused;
  busyTaskId.value = id;
  patchTaskPausedLocal(id, nextPaused);
  try {
    await props.api(`${scheduleBase()}/${encodeURIComponent(id)}/update`, "POST", {
      enabled: wasPaused,
    });
    if (disposed) return;
    void refreshSchedule();
    emit("changed");
    emit("notice", wasPaused ? "定时会话已重新启用" : "定时会话已暂停");
  } catch (e) {
    if (!disposed) {
      patchTaskPausedLocal(id, wasPaused);
      emit("error", e.message);
    }
  } finally {
    if (!disposed) busyTaskId.value = "";
  }
}

async function runNow(item) {
  const id = targetTemplateId(item);
  if (!id || busyTaskId.value) return;
  busyTaskId.value = id;
  try {
    await props.api(`${scheduleBase()}/${encodeURIComponent(id)}/run`, "POST", {});
    if (disposed) return;
    refreshAll({ silent: true });
    emit("changed");
    emit("notice", "已触发立即执行");
  } catch (e) {
    if (!disposed) emit("error", e.message);
  } finally {
    if (!disposed) busyTaskId.value = "";
  }
}

async function removeSchedule(item) {
  const id = targetTemplateId(item);
  if (!id || busyTaskId.value) return;
  if (!window.confirm(`删除定时会话「${item.title}」？此操作不可撤销。`)) return;
  busyTaskId.value = id;
  try {
    await props.api(`${scheduleBase()}/${encodeURIComponent(id)}/delete`, "POST", {});
    if (disposed) return;
    if (editingTaskId.value === id) closeForm();
    refreshAll({ silent: true });
    emit("changed");
    emit("notice", "定时会话已删除");
  } catch (e) {
    if (!disposed) emit("error", e.message);
  } finally {
    if (!disposed) busyTaskId.value = "";
  }
}

function itemStatusLabel(item) {
  if (item.kind === "projected") return "计划触发";
  if (item.kind === "run") {
    if (item.silent && item.status === "done") return "静默完成";
    if (item.delivered && item.status === "done") return "已交付";
    return taskLabel(item.status);
  }
  if (item.paused) return "已暂停";
  if (item.status === "deferred") return "待触发";
  return taskLabel(item.status);
}

function itemStatusTone(item) {
  if (item.kind === "projected") return "neutral";
  if (item.kind === "run") {
    if (item.silent && item.status === "done") return "neutral";
    return taskTone(item.status);
  }
  if (item.paused) return "neutral";
  if (item.status === "deferred") return "info";
  return taskTone(item.status);
}

function itemKindLabel(item) {
  if (item.kind === "run") return item.runSeq ? `第 #${item.runSeq} 次` : "执行记录";
  if (item.kind === "projected") return "周期计划";
  return item.paused ? "已暂停" : "已设定";
}

function intervalSampleText(item) {
  if (!item.occurrenceCount || item.occurrenceCount <= 1) return "";
  const slots = item.sampleTimes || [];
  if (slots.length <= 1) return `当日预计 ${item.occurrenceCount} 次`;
  if (item.occurrenceCount > 6) {
    return `当日预计 ${item.occurrenceCount} 次 · ${slots.slice(0, 6).join("、")} … ${slots.at(-1)}`;
  }
  return `当日预计 ${item.occurrenceCount} 次 · ${slots.join("、")}`;
}

function activeRunWaitText(item) {
  if (item?.kind !== "scheduled" || item.activeRunStatus !== "deferred") return "";
  const parts = ["本轮等待外部结果"];
  if (item.activeRunNextCheckAt) {
    const checkDate = beijingDateKey(item.activeRunNextCheckAt);
    const checkClock = beijingTimeKey(item.activeRunNextCheckAt);
    const timeStr = checkDate === selectedDate.value ? checkClock : `${checkDate} ${checkClock}`;
    parts.push(item.activeRunHandoffPending ? `预计 ${timeStr} 交接` : `预计 ${timeStr} 复查`);
  }
  if (item.activeRunWaitCount > 0) {
    parts.push(`第 ${item.activeRunWaitCount} 次等待`);
  }
  return `${parts.join(" · ")}（不影响模板周期）`;
}

function lastAuditHintText(item) {
  if (item?.kind !== "scheduled" || !item.lastAudit) return "";
  const a = item.lastAudit;
  const time = a.at ? shortTime(a.at) : "";
  const source = scheduleAuditSourceLabel(a.source);
  const action = scheduleAuditActionLabel(a.action);
  const actor = a.actorName || a.actorId || "";
  const who = actor ? `（${actor}）` : "";
  const note = a.note ? ` · ${a.note}` : "";
  return `最近变更：${[time, `${source}${who}`, action].filter(Boolean).join(" ")}${note}`;
}

function dayMarker(dateKey) {
  return summary.value.days?.[dateKey] || null;
}

function cellAriaLabel(cell) {
  const m = dayMarker(cell.dateKey);
  const base = `${cell.year}年${cell.month}月${cell.day}日`;
  if (!m) return `${base}，无定时会话`;
  return m.silentExecuted ? `${base}，${m.total} 项定时会话（含 ${m.silentExecuted} 次静默巡检）` : `${base}，${m.total} 项定时会话`;
}

watch(
  () => props.employeeId,
  () => {
    dayCache.clear();
    showSilentRuns.value = false;
    resetControls();
  },
);

watch([searchQuery, filterMode, sortBy], () => {
  renderedLimit.value = DAY_BATCH_SIZE;
});

watch(
  () => [props.employeeId, viewYear.value, viewMonth.value],
  () => { void fetchSummary(); },
  { immediate: true },
);

watch(
  () => [props.employeeId, selectedDate.value],
  ([id, dateKey]) => {
    showSilentRuns.value = false;
    if (id && dateKey) void loadSelectedDay(dateKey);
  },
  { immediate: true },
);

watch(
  () => [props.employeeId, props.editTaskId],
  ([id, editId]) => {
    if (id && editId) void openEditForTaskId(editId);
  },
  { immediate: true },
);

watch(
  () => props.revision,
  (next, prev) => {
    if (prev !== undefined && next !== prev) scheduleRevisionSync();
  },
);

function onWindowKeydown(event) {
  if (event.key === "Escape" && !event.defaultPrevented) {
    if (sortMenuOpen.value) {
      event.preventDefault();
      closeSortMenu({ focusTrigger: true });
      return;
    }
    if (formOpen.value) {
      event.preventDefault();
      closeForm();
    }
    return;
  }
  if (
    event.key === "/" &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.defaultPrevented &&
    !formOpen.value &&
    (activeItems.value.length > 0 || hasActiveControls.value)
  ) {
    const tag = event.target?.tagName;
    if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT" && !event.target?.isContentEditable) {
      event.preventDefault();
      searchInputEl.value?.focus?.();
    }
  }
}
function onVisibilityChange() {
  if (!disposed && !document.hidden && pendingRevisionWhileHidden) {
    pendingRevisionWhileHidden = false;
    scheduleRevisionSync();
  }
}

onMounted(() => {
  window.addEventListener("keydown", onWindowKeydown);
  document.addEventListener("pointerdown", onDocumentPointerDown);
  document.addEventListener("visibilitychange", onVisibilityChange);
});

onBeforeUnmount(() => {
  disposed = true;
  summaryController?.abort();
  dayController?.abort();
  scheduleReads.cancel();
  clearTimeout(revisionTimer);
  window.removeEventListener("keydown", onWindowKeydown);
  document.removeEventListener("pointerdown", onDocumentPointerDown);
  document.removeEventListener("visibilitychange", onVisibilityChange);
});
</script>

<template>
  <div class="schedule-layout">
    <aside class="calendar-pane" aria-label="定时会话日历">
      <div class="calendar-head">
        <div class="month-nav">
          <button type="button" class="icon sm" aria-label="上个月" title="上个月" @click="stepMonth(-1)">
            <Icon name="back" :size="15" />
          </button>
          <strong class="month-title">{{ monthLabel }}</strong>
          <button type="button" class="icon sm" aria-label="下个月" title="下个月" @click="stepMonth(1)">
            <Icon name="right" :size="15" />
          </button>
        </div>
        <button type="button" class="sm ghost" @click="goToday">今天</button>
      </div>

      <div class="calendar-body">
        <div class="calendar-weekdays" aria-hidden="true">
          <span v-for="wd in CALENDAR_WEEKDAYS" :key="wd">{{ wd }}</span>
        </div>

        <div class="calendar-grid" role="grid" :aria-label="monthLabel + ' 日历'" :aria-busy="summaryLoading">
          <button
            v-for="cell in gridCells"
            :key="cell.dateKey"
            type="button"
            class="day-cell"
            :data-date="cell.dateKey"
            :class="{
              outside: !cell.inMonth,
              today: cell.dateKey === todayKey,
              selected: cell.dateKey === selectedDate,
              'has-items': !!dayMarker(cell.dateKey),
            }"
            :aria-label="cellAriaLabel(cell)"
            :aria-pressed="cell.dateKey === selectedDate"
            :aria-current="cell.dateKey === selectedDate ? 'date' : undefined"
            @click="selectDate(cell.dateKey)"
          >
            <span class="day-num">{{ cell.day }}</span>
            <span v-if="dayMarker(cell.dateKey)" class="day-marks">
              <span v-if="dayMarker(cell.dateKey).attention" class="mark warn" title="待处理"></span>
              <span v-if="dayMarker(cell.dateKey).active" class="mark info" title="待触发 / 进行中"></span>
              <span v-if="dayMarker(cell.dateKey).executed" class="mark ok" title="已有执行记录"></span>
              <span v-if="dayMarker(cell.dateKey).paused" class="mark muted" title="已暂停"></span>
              <span v-if="dayMarker(cell.dateKey).total > 1" class="day-count">{{ dayMarker(cell.dateKey).total > 9 ? '9+' : dayMarker(cell.dateKey).total }}</span>
            </span>
          </button>
        </div>

        <div class="calendar-legend" aria-hidden="true">
          <span><i class="mark info"></i>待触发</span>
          <span><i class="mark ok"></i>已执行</span>
          <span><i class="mark warn"></i>需处理</span>
          <span><i class="mark muted"></i>已暂停</span>
        </div>

        <div class="schedule-stats">
          <div class="stat-pill"><strong>{{ summary.stats?.active || 0 }}</strong><span>生效中</span></div>
          <div class="stat-pill"><strong>{{ summary.stats?.repeating || 0 }}</strong><span>周期规则</span></div>
          <div class="stat-pill"><strong>{{ summary.stats?.paused || 0 }}</strong><span>已暂停</span></div>
        </div>

        <section v-if="summary.upcoming?.length" class="upcoming-box" aria-label="近期定时规则">
          <header class="upcoming-head">
            <h4>已设定时速览</h4>
            <span class="hint">点击跳到对应日期</span>
          </header>
          <ul class="upcoming-list">
            <li v-for="entry in summary.upcoming" :key="entry.taskId">
              <button
                type="button"
                class="upcoming-item"
                :class="{ selected: entry.dateKey === selectedDate, paused: entry.paused }"
                @click="selectDate(entry.dateKey)"
              >
                <span :class="['dot', entry.paused ? 'neutral' : 'info']" aria-hidden="true"></span>
                <span class="upcoming-main">
                  <strong class="truncate">{{ entry.title }}</strong>
                  <span class="upcoming-meta">
                    <span>{{ entry.dateKey }} {{ entry.time }}</span>
                    <span>{{ formatRepeatLabel(entry.repeat) }}</span>
                    <span v-if="entry.paused">已暂停</span>
                  </span>
                </span>
                <Icon name="right" :size="14" />
              </button>
            </li>
          </ul>
        </section>
      </div>
    </aside>

    <section class="day-pane" aria-label="当日定时会话">
      <p v-if="sleeping" class="sleep-notice" role="status">当前处于睡眠模式，所有定时任务在睡眠期间不会启动。</p>
      <header class="day-head">
        <div class="day-head-inner">
          <div class="day-title-group">
            <div class="day-steppers">
              <button type="button" class="icon sm" aria-label="前一天" title="前一天" @click="stepDay(-1)">
                <Icon name="back" :size="14" />
              </button>
              <button type="button" class="icon sm" aria-label="后一天" title="后一天" @click="stepDay(1)">
                <Icon name="right" :size="14" />
              </button>
            </div>
            <div class="day-title-text">
              <h3>
                <span>{{ selectedDateTitle }}</span>
                <span v-if="selectedDate === todayKey" class="badge info">今天</span>
              </h3>
              <p class="hint">
                <template v-if="dayLoading">正在按需加载当日定时会话…</template>
                <template v-else-if="activeItems.length && hasActiveFilter">
                  已筛选出 {{ filteredItems.length }} / {{ activeItems.length }} 项定时会话<template v-if="dayPartition.silentCount">（含 {{ dayPartition.silentCount }} 次静默巡检）</template>
                </template>
                <template v-else-if="activeItems.length">
                  共 {{ activeItems.length }} 项定时会话<template v-if="dayPartition.silentCount">（含 {{ dayPartition.silentCount }} 次静默巡检）</template>
                </template>
                <template v-else>当天暂无定时会话记录（北京时间）</template>
              </p>
            </div>
          </div>
          <div class="day-actions">
            <button type="button" class="sm" :disabled="dayLoading || summaryLoading" title="刷新日程" @click="refreshAll()">
              <Icon name="refresh" :size="14" />
              <span class="hide-mobile">刷新</span>
            </button>
            <button v-if="canManage" type="button" class="primary sm" @click="openCreateForm">
              <Icon name="plus" :size="14" />
              <span>设定定时会话</span>
            </button>
          </div>
        </div>
      </header>

      <div class="day-scroll">
        <div class="day-content">
          <form v-if="formOpen && canManage" ref="formEl" class="card schedule-form" @submit.prevent="submitForm">
            <div class="form-head">
              <h4>{{ editingTaskId ? "编辑定时会话" : "设定定时会话" }}</h4>
              <button type="button" class="icon sm" aria-label="关闭表单" @click="closeForm">
                <Icon name="close" :size="14" />
              </button>
            </div>

            <p v-if="formError" class="banner error" role="alert">{{ formError }}</p>

            <div class="sched-form-grid">
              <label class="sched-field span-2">
                <span>标题（可选）</span>
                <input ref="titleInput" v-model="form.title" maxlength="80" placeholder="例如：每日构建巡检、周报整理" />
              </label>

              <div class="sched-field span-2">
                <span class="field-label">重复方式</span>
                <div class="mode-segment" role="group" aria-label="重复方式">
                  <button
                    v-for="[id, label] in REPEAT_MODES"
                    :key="id"
                    type="button"
                    :class="{ selected: form.repeatKind === id }"
                    :aria-pressed="form.repeatKind === id"
                    @click="setRepeatKind(id)"
                  >{{ label }}</button>
                </div>
              </div>

              <!-- 仅一次：日期 + 时间 -->
              <template v-if="form.repeatKind === 'once'">
                <label class="sched-field">
                  <span>日期（北京时间）</span>
                  <input v-model="form.date" type="date" required />
                </label>
                <label class="sched-field">
                  <span>时间（北京时间）</span>
                  <input v-model="form.time" type="time" required />
                </label>
              </template>

              <!-- 每天：时间 + 生效范围 -->
              <template v-else-if="form.repeatKind === 'daily'">
                <label class="sched-field">
                  <span>触发时间（北京时间）</span>
                  <input v-model="form.time" type="time" required />
                </label>
                <label class="sched-field">
                  <span>生效范围</span>
                  <select :value="form.scopeMode" @change="setScopeMode($event.target.value)">
                    <option value="forever">每天一直重复</option>
                    <option value="workdays">仅工作日（周一至周五）</option>
                    <option value="weekends">仅周末（周六、周日）</option>
                    <option value="custom_weekdays">自定义星期</option>
                    <option value="date_range">指定起止日期</option>
                  </select>
                </label>
                <div v-if="form.scopeMode === 'custom_weekdays'" class="sched-field span-2">
                  <span class="field-label">生效星期（可多选）</span>
                  <div class="weekday-pills">
                    <button
                      v-for="wd in WEEKDAY_CHOICES"
                      :key="wd.value"
                      type="button"
                      class="weekday-pill"
                      :class="{ selected: form.weekdays.includes(wd.value) }"
                      :aria-pressed="form.weekdays.includes(wd.value)"
                      @click="toggleWeekday(wd.value)"
                    >{{ wd.label }}</button>
                  </div>
                </div>
                <template v-if="form.scopeMode === 'date_range'">
                  <label class="sched-field">
                    <span>开始日期（可选）</span>
                    <input v-model="form.startDate" type="date" />
                  </label>
                  <label class="sched-field">
                    <span>结束日期（留空表示一直重复）</span>
                    <input v-model="form.endDate" type="date" :min="form.startDate || undefined" />
                  </label>
                </template>
              </template>

              <!-- 每周：时间 + 有效期 + 多选星期 -->
              <template v-else-if="form.repeatKind === 'weekly'">
                <label class="sched-field">
                  <span>触发时间（北京时间）</span>
                  <input v-model="form.time" type="time" required />
                </label>
                <label class="sched-field">
                  <span>有效期</span>
                  <select :value="form.scopeMode" @change="setScopeMode($event.target.value)">
                    <option value="forever">一直重复</option>
                    <option value="date_range">指定起止日期</option>
                  </select>
                </label>
                <div class="sched-field span-2">
                  <span class="field-label">生效星期（可多选）</span>
                  <div class="weekday-pills">
                    <button
                      v-for="wd in WEEKDAY_CHOICES"
                      :key="wd.value"
                      type="button"
                      class="weekday-pill"
                      :class="{ selected: form.weekdays.includes(wd.value) }"
                      :aria-pressed="form.weekdays.includes(wd.value)"
                      @click="toggleWeekday(wd.value)"
                    >{{ wd.label }}</button>
                  </div>
                </div>
                <template v-if="form.scopeMode === 'date_range'">
                  <label class="sched-field">
                    <span>开始日期（可选）</span>
                    <input v-model="form.startDate" type="date" />
                  </label>
                  <label class="sched-field">
                    <span>结束日期（留空表示一直重复）</span>
                    <input v-model="form.endDate" type="date" :min="form.startDate || undefined" />
                  </label>
                </template>
              </template>

              <!-- 按间隔重复：间隔周期 + 生效范围 + 每日生效时段 -->
              <template v-else>
                <div class="sched-field">
                  <span class="field-label">间隔周期</span>
                  <div class="interval-row">
                    <input
                      v-model.number="form.intervalValue"
                      type="number"
                      :min="form.intervalUnit === 'hours' ? 1 : MIN_SCHEDULE_INTERVAL_MINUTES"
                      :max="form.intervalUnit === 'hours' ? MAX_INTERVAL_HOURS : MAX_SCHEDULE_INTERVAL_MINUTES"
                      step="1"
                      required
                    />
                    <select :value="form.intervalUnit" aria-label="间隔单位" @change="setIntervalUnit($event.target.value)">
                      <option value="minutes">分钟</option>
                      <option value="hours">小时</option>
                    </select>
                  </div>
                  <small v-if="form.intervalUnit === 'minutes'" class="field-hint">使用分钟间隔时，最低不能低于 {{ MIN_SCHEDULE_INTERVAL_MINUTES }} 分钟</small>
                </div>
                <label class="sched-field">
                  <span>生效范围</span>
                  <select :value="form.scopeMode" @change="setScopeMode($event.target.value)">
                    <option value="forever">每天一直重复</option>
                    <option value="workdays">仅工作日（周一至周五）</option>
                    <option value="custom_weekdays">自定义星期</option>
                    <option value="single_day">仅某一天内重复</option>
                    <option value="date_range">指定起止日期</option>
                  </select>
                </label>

                <div v-if="form.scopeMode === 'custom_weekdays'" class="sched-field span-2">
                  <span class="field-label">生效星期（可多选）</span>
                  <div class="weekday-pills">
                    <button
                      v-for="wd in WEEKDAY_CHOICES"
                      :key="wd.value"
                      type="button"
                      class="weekday-pill"
                      :class="{ selected: form.weekdays.includes(wd.value) }"
                      :aria-pressed="form.weekdays.includes(wd.value)"
                      @click="toggleWeekday(wd.value)"
                    >{{ wd.label }}</button>
                  </div>
                </div>

                <label v-if="form.scopeMode === 'single_day'" class="sched-field span-2">
                  <span>生效日期（仅在这一天内按间隔重复）</span>
                  <input v-model="form.date" type="date" required />
                </label>

                <template v-if="form.scopeMode === 'date_range'">
                  <label class="sched-field">
                    <span>开始日期（可选）</span>
                    <input v-model="form.startDate" type="date" />
                  </label>
                  <label class="sched-field">
                    <span>结束日期（留空表示一直重复）</span>
                    <input v-model="form.endDate" type="date" :min="form.startDate || undefined" />
                  </label>
                </template>

                <label class="sched-field" :class="{ 'span-2': form.windowMode === 'all_day' }">
                  <span>每日生效时段</span>
                  <select v-model="form.windowMode">
                    <option value="all_day">全天生效（00:00–24:00）</option>
                    <option value="window">指定每日时间段</option>
                  </select>
                </label>

                <div v-if="form.windowMode === 'window'" class="sched-field">
                  <span class="field-label">时间段（北京时间）</span>
                  <div class="window-row">
                    <input v-model="form.windowStart" type="time" required aria-label="开始时间" />
                    <span class="window-sep">至</span>
                    <input v-model="form.windowEnd" type="time" required aria-label="结束时间" />
                  </div>
                </div>
              </template>

              <label class="sched-field span-2">
                <span>定时会话内容</span>
                <textarea
                  v-model="form.text"
                  rows="3"
                  maxlength="8000"
                  required
                  placeholder="到点后要让这位热心市民执行什么？例如：检查今日线上告警并整理摘要发给我。"
                ></textarea>
              </label>

              <label v-if="editingTaskId" class="check span-2">
                <input v-model="form.enabled" type="checkbox" />
                <span>启用该定时会话（取消勾选则暂停触发）</span>
              </label>
            </div>

            <div class="form-footer">
              <span class="rule-preview">{{ previewRuleText }}</span>
              <div class="actions">
                <button type="button" class="ghost sm" @click="closeForm">取消</button>
                <button type="submit" class="primary sm" :disabled="saving">
                  <Icon name="check" :size="14" />
                  <span>{{ saving ? "保存中…" : editingTaskId ? "保存修改" : "保存定时会话" }}</span>
                </button>
              </div>
            </div>
          </form>

          <div
            v-if="activeItems.length || hasActiveControls"
            class="day-toolbar"
            :class="{ 'menu-open': sortMenuOpen }"
            role="search"
            aria-label="筛选与排序当日定时会话"
          >
            <div class="day-toolbar-top">
              <label class="day-search">
                <Icon name="search" :size="15" class="search-icon" />
                <input
                  ref="searchInputEl"
                  v-model="searchQuery"
                  type="search"
                  placeholder="搜索标题、内容、时间或周期规则…"
                  aria-label="搜索当日定时会话"
                  @keydown.escape.stop="searchQuery ? (searchQuery = '') : $event.target.blur()"
                />
                <kbd v-if="!searchQuery" class="search-kbd" aria-hidden="true">/</kbd>
                <button
                  v-else
                  type="button"
                  class="icon sm day-search-clear"
                  aria-label="清空搜索"
                  title="清空搜索"
                  @click="searchQuery = ''; searchInputEl?.focus?.()"
                >
                  <Icon name="close" :size="13" />
                </button>
              </label>

              <span class="toolbar-divider" aria-hidden="true"></span>

              <div ref="sortMenuWrap" class="sort-dropdown">
                <button
                  ref="sortTriggerBtn"
                  type="button"
                  class="sort-trigger"
                  :class="{ 'is-open': sortMenuOpen, 'is-custom': sortBy !== 'time_asc' }"
                  aria-haspopup="listbox"
                  :aria-expanded="sortMenuOpen"
                  aria-label="排序方式"
                  @click="toggleSortMenu"
                  @keydown="onSortTriggerKeydown"
                >
                  <Icon :name="activeSortOption.icon || 'sort'" :size="14" class="sort-lead" />
                  <span class="sort-prefix hide-mobile">排序</span>
                  <span class="sort-current">{{ activeSortOption.label }}</span>
                  <Icon name="down" :size="13" class="sort-chevron" />
                </button>

                <div
                  v-if="sortMenuOpen"
                  class="sort-menu"
                  role="listbox"
                  aria-label="选择排序方式"
                  @keydown="onSortMenuKeydown"
                >
                  <div class="sort-menu-head">排序方式</div>
                  <button
                    v-for="opt in SCHEDULE_DAY_SORTS"
                    :key="opt.id"
                    type="button"
                    role="option"
                    class="sort-option"
                    :data-sort="opt.id"
                    :aria-selected="sortBy === opt.id"
                    @click="chooseSort(opt.id)"
                  >
                    <span class="sort-option-icon" aria-hidden="true">
                      <Icon :name="opt.icon || 'sort'" :size="14" />
                    </span>
                    <span class="sort-option-text">
                      <strong>{{ opt.label }}</strong>
                      <small v-if="opt.desc">{{ opt.desc }}</small>
                    </span>
                    <Icon name="check" :size="14" class="sort-option-check" />
                  </button>
                </div>
              </div>
            </div>

            <div class="day-filter-rail">
              <div class="day-filter-chips" role="tablist" aria-label="按类型或状态筛选">
                <button
                  v-for="tab in visibleFilterTabs"
                  :key="tab.id"
                  type="button"
                  role="tab"
                  class="day-filter-chip"
                  :class="{ warn: tab.id === 'attention' && filterCounts[tab.id] > 0 }"
                  :aria-selected="filterMode === tab.id"
                  @click="filterMode = tab.id"
                >
                  <span v-if="tab.id === 'attention' && filterCounts[tab.id] > 0" class="chip-dot" aria-hidden="true"></span>
                  <span>{{ tab.label }}</span>
                  <span class="chip-count" :class="{ zero: filterCounts[tab.id] === 0 }">{{ filterCounts[tab.id] }}</span>
                </button>
              </div>

              <div v-if="hasActiveControls" class="day-filter-meta">
                <span v-if="hasActiveFilter" class="filter-match-count">匹配 {{ filteredItems.length }} / {{ activeItems.length }}</span>
                <button type="button" class="link day-reset-btn" @click="resetControls">重置</button>
              </div>
            </div>
          </div>

          <p v-if="dayError" class="banner error" role="alert">
            <span>{{ dayError }}</span>
            <button type="button" class="sm" @click="loadSelectedDay(selectedDate, { force: true })">重试</button>
          </p>

          <div v-if="dayLoading && !visibleItems.length && !dayPartition.silentCount" class="day-loading" role="status">
            <span class="spinner"></span>
            <span>正在渲染 {{ selectedDate }} 的定时会话…</span>
          </div>

          <div v-else-if="visibleItems.length || dayPartition.silentCount" :key="selectedDate" class="agenda-list" role="list">
            <div v-if="dayPartition.silentCount > 0" class="silent-day-bar" role="status">
              <Icon name="eye-off" :size="14" />
              <span>
                <template v-if="showSilentRuns">已展开{{ hasActiveFilter ? "当前筛选下" : "当日" }} {{ dayPartition.silentCount }} 次静默巡检<template v-if="dayPartition.silentTimeSpan">（{{ dayPartition.silentTimeSpan }}）</template></template>
                <template v-else>已折叠{{ hasActiveFilter ? "当前筛选下" : "当日" }} {{ dayPartition.silentCount }} 次无异常静默巡检<template v-if="dayPartition.silentTimeSpan">（{{ dayPartition.silentTimeSpan }}）</template></template>
              </span>
              <button type="button" class="sm ghost" @click="showSilentRuns = !showSilentRuns">
                <Icon :name="showSilentRuns ? 'down' : 'right'" :size="13" />
                <span>{{ showSilentRuns ? "收起静默" : "展开查看" }}</span>
              </button>
            </div>
            <article
              v-for="item in visibleItems"
              :key="item.id"
              role="listitem"
              class="agenda-card"
              :class="[item.kind, { paused: item.paused, silent: item.kind === 'run' && item.silent && item.status === 'done', attention: item.status === 'waiting' || item.status === 'approval' }]"
            >
              <div class="agenda-time">
                <time>{{ item.time }}</time>
                <span class="kind-tag">{{ itemKindLabel(item) }}</span>
              </div>

              <div class="agenda-body">
                <div class="agenda-top">
                  <strong class="agenda-title">{{ item.title }}</strong>
                  <div class="agenda-badges">
                    <span :class="['badge', itemStatusTone(item)]">
                      <span v-if="item.status === 'running'" class="dot info pulse" aria-hidden="true"></span>
                      {{ itemStatusLabel(item) }}
                    </span>
                    <span class="pill repeat-pill">
                      <Icon :name="item.repeat ? 'repeat' : 'clock'" :size="11" />
                      {{ formatRepeatLabel(item.repeat) }}
                    </span>
                  </div>
                </div>

                <p v-if="item.text && item.text !== item.title" class="agenda-text">{{ item.text }}</p>
                <p v-if="intervalSampleText(item)" class="agenda-slots">{{ intervalSampleText(item) }}</p>
                <div v-if="activeRunWaitText(item)" class="agenda-active-wait" role="status">
                  <div class="agenda-active-wait-row">
                    <Icon name="clock" :size="12" />
                    <span>{{ activeRunWaitText(item) }}</span>
                    <button v-if="item.activeRunId" type="button" class="link sm agenda-wait-link" @click="emit('open-task', item.activeRunId)">查看本轮</button>
                  </div>
                  <div v-if="item.activeRunCheckpoint" class="agenda-active-wait-cp">
                    <span class="agenda-active-wait-cp-label">恢复点：</span>
                    <MessageText class="agenda-active-wait-cp-body" :text="item.activeRunCheckpoint" :archive-base="filesArchiveBase(employeeId, item.activeRunId || item.taskId)" />
                  </div>
                </div>
                <p v-if="lastAuditHintText(item)" class="agenda-audit-hint" :class="{ blocked: item.lastAudit?.action === 'chat_overwrite_blocked' }">
                  <Icon name="file-text" :size="12" />
                  <span>{{ lastAuditHintText(item) }}</span>
                </p>
                <p v-if="item.attentionText" class="agenda-attention">{{ item.attentionText }}</p>
                <p v-if="item.result" class="agenda-result">{{ item.result }}</p>

                <div class="agenda-actions">
                  <button v-if="item.sessionId" type="button" class="sm" @click="emit('inspect', item.sessionId)">
                    <Icon name="chat" :size="13" />
                    <span>查看会话</span>
                  </button>
                  <button type="button" class="sm ghost" @click="emit('open-task', item.taskId)">
                    <Icon name="tasks" :size="13" />
                    <span>{{ isChildRunItem(item) ? "查看本次详情" : "查看任务" }}</span>
                  </button>
                  <button v-if="isChildRunItem(item)" type="button" class="sm ghost" @click="emit('open-task', item.templateTaskId)">
                    <Icon name="repeat" :size="13" />
                    <span>管理规则</span>
                  </button>
                  <template v-if="canManage && item.canEdit && !isChildRunItem(item)">
                    <button type="button" class="sm ghost" :disabled="busyTaskId === targetTemplateId(item) || (!item.repeat && item.taskStatus === 'running')" @click="openEditForm(item)">
                      <Icon name="edit" :size="13" />
                      <span>编辑</span>
                    </button>
                    <button
                      v-if="item.paused || !['done', 'cancelled', 'sealed'].includes(item.taskStatus)"
                      type="button"
                      class="sm ghost"
                      :disabled="busyTaskId === targetTemplateId(item)"
                      @click="toggleEnabled(item)"
                    >
                      <Icon :name="item.paused ? 'play' : 'pause'" :size="13" />
                      <span>{{ item.paused ? "启用" : "暂停" }}</span>
                    </button>
                    <button
                      v-if="item.taskStatus !== 'running' && item.taskStatus !== 'sealed'"
                      type="button"
                      class="sm ghost"
                      :disabled="busyTaskId === targetTemplateId(item) || sleeping"
                      :title="sleeping ? '热心市民正在睡眠中，暂不可触发' : undefined"
                      @click="runNow(item)"
                    >
                      <Icon name="zap" :size="13" />
                      <span>立即执行</span>
                    </button>
                    <button
                      v-if="item.taskStatus !== 'running'"
                      type="button"
                      class="sm danger-text"
                      :disabled="busyTaskId === targetTemplateId(item)"
                      @click="removeSchedule(item)"
                    >
                      <Icon name="trash" :size="13" />
                      <span>删除</span>
                    </button>
                  </template>
                </div>
              </div>
            </article>

            <div v-if="remainingCount > 0" class="load-more-row">
              <button type="button" class="sm" @click="loadMoreItems">
                显示更多（还有 {{ remainingCount }} 项）
              </button>
            </div>
          </div>

          <div v-else-if="!dayError && !formOpen && activeItems.length && hasActiveFilter" class="empty-state schedule-empty">
            <Icon name="search" :size="28" />
            <strong>没有找到匹配的定时会话</strong>
            <span>当前筛选条件下暂无结果（当日共有 {{ activeItems.length }} 项），可更换关键词或清空筛选。</span>
            <button type="button" class="sm" @click="resetControls">清空筛选条件</button>
          </div>

          <div v-else-if="!dayError && !formOpen" class="empty-state schedule-empty">
            <Icon name="calendar" :size="30" />
            <strong>{{ selectedDate }} 暂无定时会话</strong>
            <span>可以在此直接设定一次性或周期定时会话，也可以在对话里直接说（例如「每天 9 点汇报进度」）。</span>
            <button v-if="canManage" type="button" class="primary sm" @click="openCreateForm">
              <Icon name="plus" :size="14" />
              <span>在这一天设定定时</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.schedule-layout {
  display: grid;
  grid-template-columns: minmax(312px, 360px) minmax(0, 1fr);
  flex: 1;
  min-height: 0;
  min-width: 0;
  background: var(--surface);
}
.calendar-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 1px solid var(--border);
  background: var(--surface);
}
.calendar-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex: none;
  min-height: 58px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
}
.calendar-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px;
  scrollbar-width: thin;
}
.month-nav {
  display: flex;
  align-items: center;
  gap: 6px;
}
.month-title {
  min-width: 92px;
  text-align: center;
  font-size: 14px;
  font-variant-numeric: tabular-nums;
}
.calendar-weekdays {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  text-align: center;
  color: var(--muted);
  font-size: 11px;
  font-weight: 500;
}
.calendar-grid {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 4px;
}
.day-cell {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-start;
  gap: 3px;
  min-height: 44px;
  padding: 5px 2px 4px;
  border: 1px solid transparent;
  border-radius: var(--r-md);
  background: transparent;
  color: var(--text);
  font-weight: 400;
}
.day-cell:hover:not(:disabled) {
  background: var(--surface-2);
}
.day-cell.outside {
  color: var(--faint);
}
.day-cell.today .day-num {
  color: var(--accent);
  font-weight: 700;
}
.day-cell.selected {
  border-color: var(--accent);
  background: var(--accent-softer);
  color: var(--accent-text);
  font-weight: 600;
}
.day-cell.selected.today .day-num {
  color: var(--accent-text);
}
.day-num {
  font-size: 12.5px;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}
.day-marks {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  min-height: 11px;
}
.mark {
  display: inline-block;
  width: 5px;
  height: 5px;
  border-radius: 50%;
}
.mark.info { background: var(--accent); }
.mark.ok { background: var(--ok); }
.mark.warn { background: var(--warn); }
.mark.muted { background: var(--faint); }
.day-count {
  font-size: 10px;
  line-height: 1;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.calendar-legend {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 4px;
  padding: 2px 0;
  color: var(--muted);
  font-size: 11px;
}
.calendar-legend span {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
}
.schedule-stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}
.stat-pill {
  display: grid;
  justify-items: center;
  gap: 2px;
  padding: 8px 6px;
  border-radius: var(--r-md);
  background: var(--surface-2);
}
.stat-pill strong {
  font-size: 15px;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}
.stat-pill span {
  color: var(--muted);
  font-size: 11px;
}
.upcoming-box {
  display: grid;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}
.upcoming-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.upcoming-head h4 {
  font-size: 12.5px;
  color: var(--text-2);
}
.upcoming-list {
  display: grid;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.upcoming-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: auto;
  padding: 7px 8px;
  border: 1px solid transparent;
  border-radius: var(--r-md);
  background: var(--surface-2);
  text-align: left;
  font-weight: 400;
}
.upcoming-item:hover:not(:disabled) {
  background: var(--surface-3);
}
.upcoming-item.selected {
  border-color: color-mix(in srgb, var(--accent) 34%, var(--border));
  background: var(--accent-softer);
}
.upcoming-item.paused {
  opacity: 0.72;
}
.upcoming-main {
  display: grid;
  flex: 1;
  min-width: 0;
  gap: 2px;
}
.upcoming-main strong {
  font-size: 12.5px;
  font-weight: 500;
}
.upcoming-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 0;
  color: var(--muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.upcoming-meta > span + span::before {
  content: "·";
  margin: 0 5px;
  color: var(--faint);
}
.upcoming-item > .icon-svg {
  color: var(--muted);
}

.day-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--bg);
}
.sleep-notice {
  flex: none;
  padding: 8px 16px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text-2);
  font-size: 12px;
}
.day-head {
  flex: none;
  min-height: 58px;
  padding: 10px 20px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
  display: flex;
  align-items: center;
}
.day-head-inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  max-width: 920px;
  margin: 0 auto;
}
.day-title-group {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.day-steppers {
  display: inline-flex;
  gap: 2px;
}
.day-title-text {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.day-title-text h3 {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 15px;
  line-height: 1.3;
}
.day-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.day-toolbar {
  position: sticky;
  top: 0;
  z-index: 15;
  display: grid;
  border: 1px solid var(--card-border, var(--border));
  border-radius: var(--r-lg);
  background: var(--surface);
  box-shadow: var(--sh-xs), var(--inset-hi, 0 0 0 transparent);
  transition: border-color .16s ease, box-shadow .16s ease;
}
.day-toolbar:has(.day-search:focus-within) {
  border-color: color-mix(in srgb, var(--accent) 46%, var(--border-strong));
  box-shadow: var(--sh-sm), 0 0 0 3px var(--accent-ring), var(--inset-hi, 0 0 0 transparent);
}
.day-toolbar.menu-open {
  z-index: 30;
}
.day-toolbar-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 44px;
  padding: 5px 6px 5px 12px;
  border-radius: calc(var(--r-lg) - 1px) calc(var(--r-lg) - 1px) 0 0;
}
.day-search {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 200px;
  min-width: 0;
  height: 32px;
  color: var(--muted);
  cursor: text;
}
.day-search .search-icon {
  flex: none;
  transition: color .14s ease;
}
.day-search:focus-within .search-icon {
  color: var(--accent);
}
.day-search input {
  flex: 1;
  min-width: 0;
  height: 100%;
  min-height: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  font-size: 13px;
  color: var(--text);
}
.day-search input:focus,
.day-search input:focus-visible {
  box-shadow: none;
  outline: none;
}
.day-search input::-webkit-search-cancel-button {
  -webkit-appearance: none;
  appearance: none;
}
.search-kbd {
  display: inline-grid;
  place-items: center;
  min-width: 20px;
  height: 20px;
  padding: 0 5px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--surface-2);
  color: var(--faint);
  font-size: 11px;
  line-height: 1;
  pointer-events: none;
  transition: opacity .12s ease;
}
.day-search:focus-within .search-kbd {
  opacity: 0;
}
.day-search-clear {
  width: 24px;
  min-height: 24px;
  border-radius: var(--r-sm);
  color: var(--muted);
}
.toolbar-divider {
  width: 1px;
  height: 20px;
  flex: none;
  background: var(--border);
}
.sort-dropdown {
  position: relative;
  flex: none;
}
.sort-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  min-height: 32px;
  padding: 0 9px 0 10px;
  border: 1px solid transparent;
  border-radius: var(--r-md);
  background: transparent;
  color: var(--text-2);
  font-size: 12.5px;
  font-weight: 500;
  transition: background-color .14s ease, border-color .14s ease, color .14s ease;
}
.sort-trigger:hover:not(:disabled) {
  background: var(--btn-hover-bg, var(--surface-2));
  border-color: var(--border);
  color: var(--text);
}
.sort-trigger.is-custom,
.sort-trigger.is-open {
  border-color: color-mix(in srgb, var(--accent) 30%, var(--border));
  background: var(--accent-softer);
  color: var(--accent-text);
}
.sort-lead {
  color: var(--muted);
  transition: color .14s ease;
}
.sort-trigger:hover .sort-lead,
.sort-trigger.is-custom .sort-lead,
.sort-trigger.is-open .sort-lead {
  color: var(--accent-text);
}
.sort-prefix {
  color: var(--muted);
  font-size: 11.5px;
  font-weight: 400;
}
.sort-current {
  color: var(--text);
  font-weight: 500;
}
.sort-trigger.is-custom .sort-current,
.sort-trigger.is-open .sort-current {
  color: var(--accent-text);
}
.sort-chevron {
  color: var(--muted);
  transition: transform .2s cubic-bezier(0.22, 1, 0.36, 1), color .14s ease;
}
.sort-trigger.is-open .sort-chevron {
  transform: rotate(180deg);
  color: var(--accent-text);
}
.sort-menu {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  z-index: 40;
  display: grid;
  gap: 2px;
  width: 256px;
  padding: 6px;
  border: 1px solid var(--border-light, var(--border));
  border-radius: var(--r-lg);
  background: var(--bg-float, var(--surface));
  box-shadow: var(--sh-lg), var(--inset-hi, 0 0 0 transparent);
  transform-origin: top right;
  animation: sort-menu-in .16s cubic-bezier(0.22, 1, 0.36, 1);
}
@keyframes sort-menu-in {
  from {
    opacity: 0;
    transform: translateY(-4px) scale(0.98);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.sort-menu-head {
  padding: 4px 8px 6px;
  margin-bottom: 2px;
  border-bottom: 1px solid var(--border);
  color: var(--muted);
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.02em;
}
.sort-option {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  height: auto;
  min-height: 44px;
  padding: 7px 8px;
  border: 1px solid transparent;
  border-radius: var(--r-md);
  background: transparent;
  text-align: left;
  white-space: normal;
  font-weight: 400;
  transition: background-color .12s ease, border-color .12s ease;
}
.sort-option:hover:not(:disabled) {
  background: var(--btn-hover-bg, var(--surface-2));
  border-color: transparent;
}
.sort-option:focus-visible {
  outline: none;
  border-color: var(--accent);
  background: var(--btn-hover-bg, var(--surface-2));
}
.sort-option[aria-selected="true"] {
  border-color: color-mix(in srgb, var(--accent) 24%, transparent);
  background: var(--bg-active, var(--accent-softer));
}
.sort-option-icon {
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 28px;
  height: 28px;
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  background: var(--surface-3);
  color: var(--text-2);
  transition: background-color .12s ease, border-color .12s ease, color .12s ease;
}
.sort-option:hover .sort-option-icon {
  border-color: var(--border-strong);
  color: var(--text);
}
.sort-option[aria-selected="true"] .sort-option-icon {
  border-color: color-mix(in srgb, var(--accent) 32%, transparent);
  background: var(--accent-soft);
  color: var(--accent-text);
}
.sort-option-text {
  display: grid;
  flex: 1;
  min-width: 0;
  gap: 1px;
}
.sort-option-text strong {
  color: var(--text);
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.3;
}
.sort-option[aria-selected="true"] .sort-option-text strong {
  color: var(--accent-text);
  font-weight: 600;
}
.sort-option-text small {
  color: var(--muted);
  font-size: 11px;
  line-height: 1.3;
}
.sort-option-check {
  flex: none;
  color: var(--accent);
  opacity: 0;
  transform: scale(0.8);
  transition: opacity .12s ease, transform .14s ease;
}
.sort-option[aria-selected="true"] .sort-option-check {
  opacity: 1;
  transform: scale(1);
}
.day-filter-rail {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 6px 10px;
  border-top: 1px solid var(--border);
  border-radius: 0 0 calc(var(--r-lg) - 1px) calc(var(--r-lg) - 1px);
  background: var(--bg-input, color-mix(in srgb, var(--surface-2) 60%, var(--surface)));
}
.day-filter-chips {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-wrap: wrap;
}
.day-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 26px;
  padding: 0 9px;
  border: 1px solid transparent;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  font-weight: 500;
  transition: background-color .12s ease, border-color .12s ease, color .12s ease, box-shadow .12s ease;
}
.day-filter-chip:hover:not(:disabled) {
  border-color: transparent;
  background: var(--btn-hover-bg, var(--surface-3));
  color: var(--text);
}
.day-filter-chip[aria-selected="true"] {
  border-color: var(--border-light, var(--border));
  background: var(--surface);
  color: var(--accent-text);
  box-shadow: var(--sh-xs), var(--inset-hi, 0 0 0 transparent);
}
.day-filter-chip .chip-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--warn);
  flex: none;
}
.day-filter-chip .chip-count {
  font-size: 11px;
  color: var(--muted);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.day-filter-chip[aria-selected="true"] .chip-count {
  color: var(--accent-text);
  opacity: .88;
}
.day-filter-chip .chip-count.zero {
  opacity: .48;
}
.day-filter-chip.warn .chip-count {
  color: var(--warn);
  font-weight: 600;
}
.day-filter-chip[aria-selected="true"].warn {
  border-color: var(--warn-border);
  color: var(--warn);
}
.day-filter-meta {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  margin-left: auto;
  font-size: 11.5px;
}
.filter-match-count {
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.day-reset-btn {
  font-size: 11.5px;
  color: var(--accent-text);
}
.day-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 18px 20px 36px;
  scrollbar-width: thin;
}
.day-content {
  display: grid;
  align-content: start;
  gap: 14px;
  width: 100%;
  max-width: 920px;
  margin: 0 auto;
}
.schedule-form {
  display: grid;
  gap: 14px;
  width: 100%;
  padding: 16px 18px;
  border: 1px solid var(--border-strong);
  border-radius: var(--r-lg);
  background: var(--surface);
  box-shadow: var(--sh-xs);
}
.form-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.form-head h4 {
  font-size: 14px;
}
.sched-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px 14px;
  align-items: start;
}
.sched-form-grid .span-2 {
  grid-column: 1 / -1;
}
.sched-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.sched-field > span,
.field-label {
  color: var(--text-2);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.3;
}
.field-hint {
  color: var(--muted);
  font-size: 11px;
  line-height: 1.35;
}
.sched-field input:not([type="checkbox"]),
.sched-field select {
  width: 100%;
  height: 36px;
  min-height: 36px;
  padding: 0 10px;
}
.sched-field select {
  padding-right: 28px;
}
.sched-field textarea {
  width: 100%;
  padding: 8px 10px;
}
.mode-segment {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 4px;
  padding: 3px;
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--surface-2);
}
.mode-segment button {
  height: 30px;
  min-height: 30px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text-2);
  font-size: 12.5px;
  font-weight: 500;
}
.mode-segment button:hover:not(:disabled) {
  color: var(--text);
  background: rgb(255 255 255 / 60%);
}
.mode-segment button.selected {
  border-color: var(--border);
  background: var(--surface);
  color: var(--accent-text);
  box-shadow: var(--sh-xs);
}
.weekday-pills {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 6px;
}
.weekday-pill {
  height: 34px;
  min-height: 34px;
  padding: 0 4px;
  border: 1px solid var(--border-strong);
  border-radius: var(--r-md);
  background: var(--surface);
  color: var(--text-2);
  font-size: 12px;
  font-weight: 500;
}
.weekday-pill.selected {
  border-color: var(--accent);
  background: var(--accent-softer);
  color: var(--accent-text);
}
.interval-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 96px;
  gap: 8px;
  align-items: center;
}
.window-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  gap: 8px;
  align-items: center;
}
.window-sep {
  color: var(--muted);
  font-size: 12px;
}
.form-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}
.rule-preview {
  color: var(--muted);
  font-size: 12px;
  line-height: 1.4;
}
.day-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 36px 16px;
  color: var(--muted);
  font-size: 13px;
}
.agenda-list {
  display: grid;
  gap: 10px;
  width: 100%;
}
.agenda-card {
  display: grid;
  grid-template-columns: 76px minmax(0, 1fr);
  gap: 16px;
  padding: 14px 16px;
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  background: var(--surface);
  box-shadow: var(--sh-xs);
  transition: border-color .14s ease, box-shadow .14s ease;
}
.agenda-card:hover {
  border-color: var(--border-strong);
}
.agenda-card.projected {
  border-style: dashed;
}
.agenda-card.paused {
  opacity: 0.78;
}
.agenda-card.attention {
  border-color: var(--warn-border);
}
.agenda-time {
  display: grid;
  align-content: start;
  justify-items: start;
  gap: 4px;
  padding-right: 12px;
  border-right: 1px solid var(--border);
}
.agenda-time time {
  font-size: 16px;
  font-weight: 600;
  line-height: 1.2;
  color: var(--text);
  font-variant-numeric: tabular-nums;
}
.kind-tag {
  font-size: 11px;
  color: var(--muted);
}
.agenda-body {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.agenda-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.agenda-title {
  display: -webkit-box;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.45;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow-wrap: anywhere;
}
.agenda-badges {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-wrap: wrap;
  flex: none;
  max-width: 48%;
}
.repeat-pill {
  gap: 4px;
}
.agenda-text {
  display: -webkit-box;
  overflow: hidden;
  color: var(--text-2);
  font-size: 12.5px;
  line-height: 1.55;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow-wrap: anywhere;
}
.agenda-slots {
  color: var(--accent-text);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.agenda-active-wait {
  display: grid;
  gap: 2px;
  padding: 6px 9px;
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  background: var(--surface-2);
  color: var(--text-2);
  font-size: 11.5px;
  line-height: 1.45;
  font-variant-numeric: tabular-nums;
}
.agenda-active-wait-row {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.agenda-wait-link {
  margin-left: auto;
  font-size: 11.5px;
}
.agenda-active-wait-cp {
  display: flex;
  align-items: baseline;
  gap: 4px;
  min-width: 0;
  color: var(--muted);
  font-size: 11px;
  line-height: 1.45;
}
.agenda-active-wait-cp-label {
  flex: none;
  color: var(--muted);
}
.agenda-active-wait-cp-body {
  min-width: 0;
  flex: 1;
  color: var(--text-2);
  font-size: inherit;
  line-height: inherit;
}
.agenda-active-wait-cp-body :deep(.markdown-body) {
  overflow-wrap: anywhere;
}
.agenda-active-wait-cp-body :deep(.markdown-body p) {
  margin: 0 0 3px;
}
.agenda-active-wait-cp-body :deep(.markdown-body > :last-child) {
  margin-bottom: 0;
}
.agenda-active-wait-cp-body :deep(.markdown-body ul),
.agenda-active-wait-cp-body :deep(.markdown-body ol) {
  margin: 0 0 3px;
  padding-left: 16px;
}
.agenda-audit-hint {
  display: flex;
  align-items: center;
  gap: 5px;
  margin: 0;
  color: var(--muted);
  font-size: 11px;
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
}
.agenda-audit-hint.blocked {
  color: var(--warn);
}
.agenda-audit-hint span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agenda-attention {
  padding: 6px 10px;
  border-radius: var(--r-sm);
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 12px;
  line-height: 1.5;
}
.agenda-result {
  display: -webkit-box;
  overflow: hidden;
  padding: 6px 10px;
  border-radius: var(--r-sm);
  background: var(--surface-2);
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.5;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow-wrap: anywhere;
}
.agenda-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  margin-top: 2px;
}
.silent-day-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border: 1px dashed var(--border-strong);
  border-radius: var(--r-md);
  background: var(--surface-2);
  color: var(--text-2);
  font-size: 12px;
}
.silent-day-bar > button {
  margin-left: auto;
}
.agenda-card.silent {
  opacity: 0.78;
  background: var(--surface-2);
}
.load-more-row {
  display: flex;
  justify-content: center;
  padding: 4px 0;
}
.schedule-empty {
  max-width: 520px;
  margin: 28px auto;
}
.banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px;
  border-radius: var(--r-md);
}
.banner.error {
  border: 1px solid var(--danger-border);
  background: var(--danger-soft);
  color: var(--danger);
}

@media (max-width: 959px) {
  /* Stack both panes at their natural heights in a single scroll area. */
  .schedule-layout {
    display: block;
    overflow-y: auto;
  }
  .calendar-pane {
    border-right: 0;
    border-bottom: 1px solid var(--border);
  }
  .calendar-body, .day-scroll {
    flex: none;
    overflow: visible;
  }
  .day-pane {
    overflow: visible;
  }
  .day-scroll {
    padding: 12px 12px max(28px, env(safe-area-inset-bottom, 0px));
  }
  .day-head {
    padding: 10px 12px;
  }
  .day-toolbar {
    position: static;
  }
}
@media (max-width: 767px) {
  .calendar-head { padding: 4px var(--mobile-gutter); min-height: 46px; }
  .calendar-head button, .day-head button { min-height: var(--mobile-control); }
  .calendar-head .icon, .day-steppers .icon { width: var(--mobile-control); }
  .calendar-body { padding: 8px var(--mobile-gutter); gap: 6px; }
  .calendar-grid { gap: 2px; }
  .day-cell { min-height: var(--mobile-control); padding: 4px 0 2px; gap: 1px; }
  .day-marks { gap: 1px; }
  .schedule-stats { gap: 6px; padding-top: 6px; }
  .stat-pill { display: flex; align-items: center; justify-content: center; gap: 4px; padding: 6px 2px; flex-wrap: wrap; }
  .stat-pill strong { font-size: 13px; }
  .day-head { padding: 8px var(--mobile-gutter); }
  .day-title-text h3 { font-size: 14px; gap: 6px; }
  .schedule-empty { margin-block: 0; }
  .schedule-form { padding: var(--mobile-gutter); gap: 10px; scroll-margin-top: 8px; }
  .sched-field :is(input, select, textarea) { min-width: 0; font-size: 16px; }
  .weekday-pills { gap: 3px; }
  .weekday-pill { padding-inline: 0; }
  .mode-segment button { min-height: var(--mobile-segment); }
  .mode-segment button.selected:hover:not(:disabled) { background: var(--surface); color: var(--accent-text); }
  .window-row { gap: 4px; }
  .window-row input[type="time"] { padding-inline: 4px; }
  .rule-preview { min-width: 0; overflow-wrap: anywhere; }
  .form-footer .actions { margin-left: auto; }
}
@media (max-width: 639px) {
  .day-head-inner { display: grid; grid-template-columns: 1fr auto; gap: 6px; }
  .day-title-group { display: contents; }
  .day-title-text { grid-column: 1 / -1; grid-row: 1; }
  .day-steppers, .day-actions { grid-row: 2; }
  .day-toolbar-top {
    flex-wrap: wrap;
    padding: 6px 8px;
  }
  .toolbar-divider,
  .search-kbd {
    display: none;
  }
  .sort-dropdown {
    margin-left: auto;
  }
  .sort-menu {
    width: min(260px, calc(100vw - 32px));
  }
  .sched-form-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .mode-segment {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .agenda-top {
    flex-direction: column;
    gap: 6px;
  }
  .agenda-badges {
    justify-content: flex-start;
    max-width: 100%;
  }
  .agenda-card {
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
  }
  .agenda-time {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding-right: 0;
    padding-bottom: 6px;
    border-right: 0;
    border-bottom: 1px solid var(--border);
  }
}
@media (prefers-reduced-motion: reduce) {
  .sort-menu,
  .sort-chevron,
  .sort-option,
  .sort-option-check {
    animation: none;
    transition: none;
  }
}

/* The desktop tool may occupy a narrow, adjustable right pane. */
@container employee-auxiliary (max-width: 959px) {
  /* Stack both panes at their natural heights in a single scroll area. */
  .schedule-layout {
    display: block;
    overflow-y: auto;
  }
  .calendar-pane {
    border-right: 0;
    border-bottom: 1px solid var(--border);
  }
  .calendar-body, .day-scroll {
    flex: none;
    overflow: visible;
  }
  .day-pane {
    overflow: visible;
  }
  .day-scroll {
    padding: 12px 12px max(28px, env(safe-area-inset-bottom, 0px));
  }
  .day-head {
    padding: 10px 12px;
  }
  .day-toolbar {
    position: static;
  }
}
@container employee-auxiliary (max-width: 767px) {
  .calendar-head { padding: 4px var(--mobile-gutter); min-height: 46px; }
  .calendar-head button, .day-head button { min-height: var(--mobile-control); }
  .calendar-head .icon, .day-steppers .icon { width: var(--mobile-control); }
  .calendar-body { padding: 8px var(--mobile-gutter); gap: 6px; }
  .calendar-grid { gap: 2px; }
  .day-cell { min-height: var(--mobile-control); padding: 4px 0 2px; gap: 1px; }
  .day-marks { gap: 1px; }
  .schedule-stats { gap: 6px; padding-top: 6px; }
  .stat-pill { display: flex; align-items: center; justify-content: center; gap: 4px; padding: 6px 2px; flex-wrap: wrap; }
  .stat-pill strong { font-size: 13px; }
  .day-head { padding: 8px var(--mobile-gutter); }
  .day-title-text h3 { font-size: 14px; gap: 6px; }
  .schedule-empty { margin-block: 0; }
  .schedule-form { padding: var(--mobile-gutter); gap: 10px; scroll-margin-top: 8px; }
  .sched-field :is(input, select, textarea) { min-width: 0; font-size: 16px; }
  .weekday-pills { gap: 3px; }
  .weekday-pill { padding-inline: 0; }
  .mode-segment button { min-height: var(--mobile-segment); }
  .mode-segment button.selected:hover:not(:disabled) { background: var(--surface); color: var(--accent-text); }
  .window-row { gap: 4px; }
  .window-row input[type="time"] { padding-inline: 4px; }
  .rule-preview { min-width: 0; overflow-wrap: anywhere; }
  .form-footer .actions { margin-left: auto; }
}
@container employee-auxiliary (max-width: 639px) {
  .day-head-inner { display: grid; grid-template-columns: 1fr auto; gap: 6px; }
  .day-title-group { display: contents; }
  .day-title-text { grid-column: 1 / -1; grid-row: 1; }
  .day-steppers, .day-actions { grid-row: 2; }
  .day-toolbar-top {
    flex-wrap: wrap;
    padding: 6px 8px;
  }
  .toolbar-divider,
  .search-kbd {
    display: none;
  }
  .sort-dropdown {
    margin-left: auto;
  }
  .sort-menu {
    width: min(260px, calc(100vw - 32px));
  }
  .sched-form-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .mode-segment {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .agenda-top {
    flex-direction: column;
    gap: 6px;
  }
  .agenda-badges {
    justify-content: flex-start;
    max-width: 100%;
  }
  .agenda-card {
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
  }
  .agenda-time {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding-right: 0;
    padding-bottom: 6px;
    border-right: 0;
    border-bottom: 1px solid var(--border);
  }
}
</style>
