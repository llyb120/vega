<script setup vapor>
import { computed, onMounted, ref } from "vue";
import PageHeader from "./PageHeader.vue";
import Icon from "./Icon.vue";
import { beijingDateTime, beijingParts, beijingTimestamp, formatBeijing } from "../../shared/time";
import { formatUsdAmount } from "../../shared/token-budget";
import { isSystemUsageTask, systemUsageTaskLabel } from "../../shared/usage-tasks";
const props = defineProps({ api: Function, admin: Boolean, selfId: String, tokenBudget: Object });
const emit = defineEmits(["open-budget"]);

// Presets count natural days in Beijing time: 今天 is one day, the rest run back from today's midnight.
const RANGES = [
  { id: "today", label: "今天", days: 1 },
  { id: "7d", label: "近 7 天", days: 7 },
  { id: "30d", label: "近 30 天", days: 30 },
  { id: "90d", label: "近 90 天", days: 90 },
  { id: "all", label: "全部", days: 0 },
  { id: "custom", label: "自定义" },
];
const DIMENSIONS = [
  { id: "task", label: "按任务", col: "任务", hint: "同一定时任务的各次执行已合并，系统后台作业与普通会话单独标示。" },
  { id: "employee", label: "按 Bot", col: "Bot（热心市民）", hint: "按热心市民汇总模型请求、Token 消耗、缓存命中率与费用；可点右侧「筛选」继续按任务/模型钻取。" },
  { id: "user", label: "按人", col: "用户", hint: "按账号汇总用量与费用；系统级后台作业归入「系统」。" },
  { id: "group", label: "按群", col: "群聊", hint: "汇总群聊回复、群旁白、工作室剧场及群内派发任务的 Token 与费用；非群聊归入「非群聊」。" },
  { id: "model", label: "按模型", col: "模型", hint: "按实际调用的模型与配置来源汇总用量、缓存命中率与费用。" },
  { id: "scene", label: "按场景", col: "场景", hint: "按调用场景（沟通起步、代码工程、视觉精调、代码探索、后台审计等）汇总用量与费用。" },
];
const TREND_METRICS = [
  { id: "total", label: "Tokens" },
  { id: "cost", label: "费用 (USD)" },
  { id: "n", label: "请求数" },
];

const emptyCost = { reportedUsd: null, estimatedUsd: null, unknown: 0, missingPrice: 0, missingUsage: 0 };
const empty = { n: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, users: [], cost: emptyCost, byProviderScope: null };
const emptyFacets = { employees: [], groups: [], models: [], scenes: [] };

const stats = ref({ ...empty }), busy = ref(false), exporting = ref(false), error = ref("");
const page = ref({ tasks: [], total: 0, page: 1, pageSize: 20 });
const breakdown = ref({ rows: [], total: 0, page: 1, pageSize: 20 });
const trend = ref({ granularity: "day", points: [] });
const facets = ref({ ...emptyFacets });

const dimension = ref("task");
const sort = ref("created");
const pageSize = ref(20);
const trendMetric = ref("total");
const showTrend = ref(true);

const userId = ref("");
const employeeId = ref("");
const groupId = ref("");
const modelFilter = ref("");
const sceneFilter = ref("");
const providerScope = ref("all");
const range = ref("7d");
const isAdmin = ref(!!props.admin);
const displayedRange = ref("近 7 天");
let latestRequest = 0;

// Custom range: two Beijing calendar days (inclusive), as yyyy-mm-dd from the date inputs.
const custom = ref({ from: "", to: "" });
const rangeLabel = computed(() => range.value === "custom"
  ? custom.value.from || custom.value.to ? `${custom.value.from || "最早"} 至 ${custom.value.to || "现在"}` : "自定义时间"
  : RANGES.find((item) => item.id === range.value)?.label || "");

const activeDimMeta = computed(() => DIMENSIONS.find((d) => d.id === dimension.value) || DIMENSIONS[0]);
const visibleDimensions = computed(() => isAdmin.value ? DIMENSIONS : DIMENSIONS.filter((d) => d.id !== "user"));
const sortOptions = computed(() => {
  const base = [
    { id: "total", label: "按合计 Tokens" },
    { id: "cost", label: "按费用（USD）" },
    { id: "n", label: "按请求次数" },
    { id: "cacheRate", label: "按缓存命中率" },
    { id: "last", label: "按最近活跃" },
  ];
  return dimension.value === "task" ? [{ id: "created", label: "按任务创建时间" }, ...base] : base;
});

const activePageState = computed(() => dimension.value === "task" ? page.value : breakdown.value);
const pageCount = computed(() => Math.max(1, Math.ceil((activePageState.value.total || 0) / (activePageState.value.pageSize || 20))));

function dayStart(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || "");
  return match ? beijingTimestamp(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0) : undefined;
}
function bounds() {
  if (range.value === "custom") {
    let from = dayStart(custom.value.from), to = dayStart(custom.value.to);
    if (from !== undefined && to !== undefined && from > to) [from, to] = [to, from];
    return { from, to: to === undefined ? undefined : to + 86400000 - 1 };
  }
  const days = RANGES.find((item) => item.id === range.value)?.days || 0;
  if (!days) return {};
  const p = beijingParts(Date.now());
  return { from: beijingTimestamp(p.year, p.month, p.day, 0, 0) - (days - 1) * 86400000 };
}
function buildQuery(number, customPageSize, customTrend) {
  const query = new URLSearchParams({
    page: String(number),
    pageSize: String(customPageSize || pageSize.value),
    dimension: dimension.value,
    sort: sort.value,
  });
  if (isAdmin.value && userId.value) query.set("userId", userId.value);
  if (employeeId.value) query.set("employeeId", employeeId.value);
  if (groupId.value) query.set("groupId", groupId.value);
  if (modelFilter.value) query.set("model", modelFilter.value);
  if (sceneFilter.value) query.set("scene", sceneFilter.value);
  if (isAdmin.value && providerScope.value !== "all") query.set("providerScope", providerScope.value);
  const { from, to } = bounds();
  if (from !== undefined) query.set("from", String(from));
  if (to !== undefined) query.set("to", String(to));
  if (customTrend) query.set("trend", customTrend);
  else if (range.value === "today") query.set("trend", "hour");
  else if (range.value === "custom" && from !== undefined && to !== undefined && to - from <= 86400000) query.set("trend", "hour");
  else query.set("trend", "day");
  return query;
}
async function load(number = 1) {
  const requestId = ++latestRequest, label = rangeLabel.value;
  busy.value = true;
  error.value = "";
  try {
    const query = buildQuery(number);
    const result = await props.api("/usage?" + query.toString());
    if (requestId !== latestRequest) return;
    displayedRange.value = label;
    stats.value = {
      ...empty,
      ...result,
      cost: result.cost ? { ...emptyCost, ...result.cost } : emptyCost,
      users: result.users || [],
      byProviderScope: result.byProviderScope || null,
    };
    isAdmin.value = !!result.admin;
    page.value = result.taskPage || { tasks: [], total: 0, page: 1, pageSize: pageSize.value };
    breakdown.value = result.breakdown || { rows: [], total: 0, page: 1, pageSize: pageSize.value };
    trend.value = result.trend || { granularity: "day", points: [] };
    facets.value = result.facets ? { ...emptyFacets, ...result.facets } : { ...emptyFacets };
    const current = dimension.value === "task" ? page.value : breakdown.value;
    const items = dimension.value === "task" ? current.tasks : current.rows;
    const maxPages = Math.max(1, Math.ceil((current.total || 0) / (current.pageSize || pageSize.value)));
    if (!items.length && current.page > maxPages) return await load(maxPages);
  } catch (e) {
    if (requestId === latestRequest) error.value = e.message;
  } finally {
    if (requestId === latestRequest) busy.value = false;
  }
}
function setRange(id) {
  range.value = id;
  // First click on 自定义 starts from today so the result is never an accidental “everything” query.
  if (id === "custom" && !custom.value.from && !custom.value.to) {
    const today = beijingDateTime(Date.now()).slice(0, 10);
    custom.value = { from: today, to: today };
  }
  load(1);
}
function setDimension(id) {
  if (dimension.value === id) return;
  dimension.value = id;
  if (id !== "task" && sort.value === "created") sort.value = "total";
  if (id === "task" && sort.value === "total") sort.value = "created";
  load(1);
}
function drillBy(dim, key) {
  const val = key || "__none__";
  if (dim === "employee") {
    employeeId.value = employeeId.value === val ? "" : val;
    if (employeeId.value && dimension.value === "employee") {
      dimension.value = "task";
      sort.value = "total";
    }
  } else if (dim === "user" && isAdmin.value) {
    userId.value = userId.value === val ? "" : val;
    if (userId.value && dimension.value === "user") {
      dimension.value = "task";
      sort.value = "total";
    }
  } else if (dim === "group") {
    groupId.value = groupId.value === val ? "" : val;
    if (groupId.value && dimension.value === "group") {
      dimension.value = "task";
      sort.value = "total";
    }
  } else if (dim === "model") {
    modelFilter.value = modelFilter.value === val ? "" : val;
    if (modelFilter.value && dimension.value === "model") {
      dimension.value = "task";
      sort.value = "total";
    }
  } else if (dim === "scene") {
    sceneFilter.value = sceneFilter.value === val ? "" : val;
    if (sceneFilter.value && dimension.value === "scene") {
      dimension.value = "task";
      sort.value = "total";
    }
  }
  load(1);
}
function isDrilled(dim, key) {
  const val = key || "__none__";
  if (dim === "employee") return employeeId.value === val;
  if (dim === "user") return userId.value === val;
  if (dim === "group") return groupId.value === val;
  if (dim === "model") return modelFilter.value === val;
  if (dim === "scene") return sceneFilter.value === val;
  return false;
}
function clearAllFilters() {
  userId.value = "";
  employeeId.value = "";
  groupId.value = "";
  modelFilter.value = "";
  sceneFilter.value = "";
  providerScope.value = "all";
  load(1);
}
function removeFilter(kind) {
  if (kind === "user") userId.value = "";
  else if (kind === "employee") employeeId.value = "";
  else if (kind === "group") groupId.value = "";
  else if (kind === "model") modelFilter.value = "";
  else if (kind === "scene") sceneFilter.value = "";
  else if (kind === "scope") providerScope.value = "all";
  load(1);
}

const activeFilters = computed(() => {
  const chips = [];
  if (isAdmin.value && userId.value) {
    const found = stats.value.users.find((u) => u.id === userId.value);
    chips.push({ kind: "user", label: "用户：" + (found?.name || userId.value) });
  }
  if (employeeId.value) {
    const found = facets.value.employees.find((e) => e.id === employeeId.value);
    chips.push({ kind: "employee", label: "Bot：" + (found?.name || (employeeId.value === "__none__" ? "无归属热心市民" : employeeId.value)) });
  }
  if (groupId.value) {
    const found = facets.value.groups.find((g) => g.id === groupId.value);
    chips.push({ kind: "group", label: "群聊：" + (found?.name || (groupId.value === "__none__" ? "非群聊" : groupId.value)) });
  }
  if (modelFilter.value) {
    const found = facets.value.models.find((m) => m.id === modelFilter.value);
    chips.push({ kind: "model", label: "模型：" + (found?.label || modelFilter.value) });
  }
  if (sceneFilter.value) {
    const found = facets.value.scenes.find((s) => s.id === sceneFilter.value);
    chips.push({ kind: "scene", label: "场景：" + (found?.label || sceneFilter.value) });
  }
  if (isAdmin.value && providerScope.value !== "all") {
    chips.push({ kind: "scope", label: "配置：" + (providerScope.value === "system" ? "管理员配置" : "个人配置") });
  }
  return chips;
});

const numbers = new Intl.NumberFormat("zh-CN");
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });
const formatTokens = (n) => numbers.format(n || 0);
// 汇总大字用 k/M/B 缩写，小字明细再给完整数字
const formatCompactTokens = (n) => {
  const v = n || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(1) + "B";
  if (v >= 1e6) return (v / 1e6).toFixed(1) + "M";
  if (v >= 1e3) return (v / 1e3).toFixed(1) + "k";
  return String(v);
};
const formatCost = (n) => n == null ? "—" : money.format(n);
const formatBudgetUsd = (n) => formatUsdAmount(Number.isFinite(Number(n)) ? Math.max(0, Number(n)) : 0);
const missingPriceOf = (cost) => cost?.missingPrice ?? Math.max(0, (cost?.unknown || 0) - (cost?.missingUsage || 0));
const totalCostOf = (cost) => {
  if (!cost) return null;
  if (cost.reportedUsd == null && cost.estimatedUsd == null) return null;
  return (cost.reportedUsd || 0) + (cost.estimatedUsd || 0);
};
const cacheRateOf = (row) => {
  const denom = (row?.input || 0) + (row?.cacheRead || 0) + (row?.cacheWrite || 0);
  if (denom <= 0) return null;
  return (row.cacheRead || 0) / denom;
};
const formatPercent = (rate) => rate == null ? "—" : (rate * 100).toFixed(1) + "%";
const cacheRateTone = (rate) => rate == null ? "" : rate >= 0.6 ? "good" : rate < 0.2 ? "warn" : "";
const sharePercent = (part, whole) => {
  if (!whole || whole <= 0 || !part || part <= 0) return 0;
  return Math.min(100, (part / whole) * 100);
};
const summaryTotalCost = computed(() => totalCostOf(stats.value.cost));
const summaryCacheRate = computed(() => cacheRateOf(stats.value));
const avgTokensPerReq = computed(() => stats.value.n > 0 ? Math.round((stats.value.total || 0) / stats.value.n) : 0);

const trendBars = computed(() => {
  const pts = trend.value.points || [];
  if (!pts.length) return [];
  const gran = trend.value.granularity;
  const values = pts.map((pt) => {
    if (trendMetric.value === "cost") return totalCostOf(pt.cost) || 0;
    if (trendMetric.value === "n") return pt.n || 0;
    return pt.total || 0;
  });
  let maxVal = 0;
  for (const v of values) if (v > maxVal) maxVal = v;
  const stride = pts.length > 36 ? Math.ceil(pts.length / 12) : pts.length > 16 ? Math.ceil(pts.length / 10) : 1;
  return pts.map((pt, idx) => {
    const p = beijingParts(pt.at);
    const pad = (x) => String(x).padStart(2, "0");
    const shortLabel = gran === "hour"
      ? `${pad(p.hour)}时`
      : `${pad(p.month + 1)}-${pad(p.day)}`;
    const fullLabel = gran === "hour"
      ? `${p.year}-${pad(p.month + 1)}-${pad(p.day)} ${pad(p.hour)}:00`
      : `${p.year}-${pad(p.month + 1)}-${pad(p.day)}`;
    const val = values[idx];
    const pct = maxVal > 0 ? Math.max(val > 0 ? 4 : 0, Math.round((val / maxVal) * 100)) : 0;
    const costVal = totalCostOf(pt.cost);
    const hitRate = cacheRateOf(pt);
    const title = `${fullLabel}\n请求：${formatTokens(pt.n)} 次\n合计：${formatTokens(pt.total)} tokens（缓存命中率 ${formatPercent(hitRate)}）\n费用：${formatCost(costVal)}`;
    const showLabel = idx === 0 || idx === pts.length - 1 || idx % stride === 0;
    return { at: pt.at, shortLabel, showLabel, pct, title, val };
  });
});
const trendPeakText = computed(() => {
  const bars = trendBars.value;
  if (!bars.length) return "";
  let peak = bars[0];
  for (const b of bars) if (b.val > peak.val) peak = b;
  if (trendMetric.value === "cost") return `峰值 ${peak.shortLabel}（${formatCost(peak.val)}）`;
  if (trendMetric.value === "n") return `峰值 ${peak.shortLabel}（${formatTokens(peak.val)} 次）`;
  return `峰值 ${peak.shortLabel}（${formatTokens(peak.val)} tokens）`;
});

const hasBudgetChip = computed(() =>
  Boolean(
    props.tokenBudget
    && (props.tokenBudget.tripped || props.tokenBudget.dailyLimit != null || props.tokenBudget.dailyCostLimitUsd != null),
  ),
);
const trippedBudgetChipLabel = computed(() => {
  if (props.tokenBudget?.trippedMetric === "cost") return "每日费用预算已熔断 · 前往手动启动";
  if (props.tokenBudget?.trippedMetric === "tokens") return "每日 Token 预算已熔断 · 前往手动启动";
  return "每日预算已熔断 · 前往手动启动";
});
const activeBudgetChipLabel = computed(() => {
  const b = props.tokenBudget;
  if (!b) return "";
  const hasToken = b.dailyLimit != null;
  const hasCost = b.dailyCostLimitUsd != null;
  const effectiveCost = b.effectiveCostUsd ?? b.todayCostUsd ?? 0;
  if (hasToken && hasCost) {
    return `每日上限 ${formatTokens(b.dailyLimit)} tokens · 费用 ${formatBudgetUsd(effectiveCost)} / ${formatBudgetUsd(b.dailyCostLimitUsd)} · 预算设置`;
  }
  if (hasCost) {
    return `今日费用 ${formatBudgetUsd(effectiveCost)} / ${formatBudgetUsd(b.dailyCostLimitUsd)} · 预算设置`;
  }
  if (hasToken) {
    return `每日上限 ${formatTokens(b.dailyLimit)} tokens · 预算设置`;
  }
  return "";
});
const taskLabel = (row) => {
  if (row.text) return row.text;
  const sys = systemUsageTaskLabel(row.task);
  if (sys) return sys;
  if (row.isSchedule) return "定时任务已删除";
  return row.task ? "任务记录已删除" : "普通会话";
};

function csvEscape(value) {
  const s = value == null ? "" : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
async function exportCsv() {
  if (exporting.value) return;
  exporting.value = true;
  error.value = "";
  try {
    const query = buildQuery(1, 500, "none");
    const result = await props.api("/usage?" + query.toString());
    const dim = dimension.value;
    const isTask = dim === "task";
    const rows = isTask ? (result.taskPage?.tasks || []) : (result.breakdown?.rows || []);
    const header = isTask
      ? ["任务", "用户", "Bot（热心市民）", "请求次数", "合计 Tokens", "输入", "输出", "缓存命中", "缓存写入", "缓存命中率", "回报费用(USD)", "估算费用(USD)", "合计费用(USD)", "缺价笔数", "未取得用量笔数", "最近时间"]
      : [activeDimMeta.value.col, "说明", "请求次数", "合计 Tokens", "占比", "输入", "输出", "缓存命中", "缓存写入", "缓存命中率", "关联任务数", "回报费用(USD)", "估算费用(USD)", "合计费用(USD)", "缺价笔数", "未取得用量笔数", "最近时间"];
    const totalTokensAll = result.total || stats.value.total || 0;
    const lines = [header.map(csvEscape).join(",")];
    for (const row of rows) {
      const rate = cacheRateOf(row);
      const tCost = totalCostOf(row.cost);
      const mp = missingPriceOf(row.cost);
      const mu = row.cost?.missingUsage || 0;
      const cells = isTask
        ? [
            taskLabel(row),
            row.userName || row.user || "",
            row.employeeName || (row.employee ? "热心市民已删除" : ""),
            row.n,
            row.total,
            row.input,
            row.output,
            row.cacheRead,
            row.cacheWrite,
            rate == null ? "" : (rate * 100).toFixed(2) + "%",
            row.cost?.reportedUsd ?? "",
            row.cost?.estimatedUsd ?? "",
            tCost ?? "",
            mp,
            mu,
            row.last ? formatBeijing(row.last) : "",
          ]
        : [
            row.label || row.key || "",
            row.sublabel || "",
            row.n,
            row.total,
            totalTokensAll > 0 ? sharePercent(row.total, totalTokensAll).toFixed(2) + "%" : "",
            row.input,
            row.output,
            row.cacheRead,
            row.cacheWrite,
            rate == null ? "" : (rate * 100).toFixed(2) + "%",
            row.distinctTasks ?? "",
            row.cost?.reportedUsd ?? "",
            row.cost?.estimatedUsd ?? "",
            tCost ?? "",
            mp,
            mu,
            row.last ? formatBeijing(row.last) : "",
          ];
      lines.push(cells.map(csvEscape).join(","));
    }
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const stamp = beijingDateTime(Date.now()).replace(/[: ]/g, "-").slice(0, 16);
    const a = document.createElement("a");
    a.href = url;
    a.download = `vega-token-report-${dim}-${stamp}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (e) {
    error.value = "导出失败：" + (e?.message || String(e));
  } finally {
    exporting.value = false;
  }
}

onMounted(() => load(1));
</script>
<template>
  <PageHeader title="Token 统计" subtitle="按任务、Bot、用户、群聊、模型与场景多维度统计模型用量、缓存命中率与费用" />
  <div class="page-scroll settings">
    <p v-if="error" class="callout warn" role="alert"><Icon name="alert" :size="14" /><span>{{ error }}</span></p>

    <section class="card">
      <div class="card-head row">
        <div>
          <h3>用量汇总</h3>
          <p class="hint">{{ displayedRange }} 共 {{ formatTokens(stats.n) }} 次模型请求（含失败、重试和中断）。{{ isAdmin ? "管理员默认看到全部用户。" : "仅显示你自己的记录。" }}</p>
        </div>
        <div class="actions">
          <button type="button" class="sm" :disabled="busy || exporting" @click="exportCsv">{{ exporting ? "导出中…" : "导出 CSV" }}</button>
          <button type="button" class="sm" :disabled="busy" @click="load(activePageState.page)"><Icon name="refresh" :size="14" />刷新</button>
        </div>
      </div>

      <div class="segmented ranges" role="group" aria-label="时间范围">
        <button v-for="item in RANGES" :key="item.id" type="button" :aria-pressed="range === item.id" :disabled="busy" @click="setRange(item.id)">{{ item.label }}</button>
      </div>
      <div v-if="range === 'custom'" class="custom-range">
        <label>从 <input v-model="custom.from" type="date" :max="custom.to || undefined" :disabled="busy" @change="load(1)" /></label>
        <label>到 <input v-model="custom.to" type="date" :min="custom.from || undefined" :disabled="busy" @change="load(1)" /></label>
        <span class="hint">按北京时间日期，包含起止两天；只填一端也可以。</span>
      </div>

      <div class="filter-bar" aria-label="多维筛选">
        <label v-if="isAdmin" class="user-filter">用户
          <select v-model="userId" :disabled="busy" @change="load(1)">
            <option value="">全部用户</option>
            <option v-for="item in stats.users" :key="item.id" :value="item.id">{{ item.name + (item.id === selfId ? "（我）" : "") }}</option>
          </select>
        </label>
        <label class="user-filter">Bot
          <select v-model="employeeId" :disabled="busy" @change="load(1)">
            <option value="">全部 Bot</option>
            <option v-for="item in facets.employees" :key="item.id" :value="item.id">{{ item.name }}</option>
          </select>
        </label>
        <label class="user-filter">群聊
          <select v-model="groupId" :disabled="busy" @change="load(1)">
            <option value="">全部群聊</option>
            <option v-for="item in facets.groups" :key="item.id" :value="item.id">{{ item.name }}</option>
          </select>
        </label>
        <label class="user-filter">模型
          <select v-model="modelFilter" :disabled="busy" @change="load(1)">
            <option value="">全部模型</option>
            <option v-for="item in facets.models" :key="item.id" :value="item.id">{{ item.label }}</option>
          </select>
        </label>
        <label class="user-filter">场景
          <select v-model="sceneFilter" :disabled="busy" @change="load(1)">
            <option value="">全部场景</option>
            <option v-for="item in facets.scenes" :key="item.id" :value="item.id">{{ item.label }}</option>
          </select>
        </label>
        <label v-if="isAdmin" class="user-filter">配置来源
          <select v-model="providerScope" :disabled="busy" @change="load(1)">
            <option value="all">全部</option>
            <option value="system">管理员配置</option>
            <option value="user">个人配置</option>
          </select>
        </label>
      </div>

      <div v-if="activeFilters.length" class="active-filters" aria-label="已生效筛选">
        <span class="hint">当前筛选：</span>
        <button v-for="chip in activeFilters" :key="chip.kind" type="button" class="filter-chip" :disabled="busy" @click="removeFilter(chip.kind)">
          <span>{{ chip.label }}</span><span class="chip-x" aria-hidden="true">×</span>
        </button>
        <button type="button" class="sm ghost" :disabled="busy" @click="clearAllFilters">清空筛选</button>
      </div>

      <div class="usage-grid" aria-label="费用（美元）">
        <article class="stat emphasis"><span class="hint">合计费用（USD）</span><strong>{{ formatCost(summaryTotalCost) }}</strong></article>
        <article class="stat"><span class="hint">上游回报费用（USD）</span><strong>{{ formatCost(stats.cost?.reportedUsd) }}</strong></article>
        <article class="stat"><span class="hint">按用量估算（USD）</span><strong>{{ formatCost(stats.cost?.estimatedUsd) }}</strong></article>
        <article class="stat"><span class="hint">缺价未计费</span><strong>{{ formatTokens(missingPriceOf(stats.cost)) }} 笔</strong></article>
        <article class="stat"><span class="hint">未取得完整用量</span><strong>{{ formatTokens(stats.cost?.missingUsage) }} 笔</strong></article>
      </div>

      <div v-if="isAdmin && (stats.byProviderScope || hasBudgetChip)" class="scope-summary">
        <template v-if="stats.byProviderScope">
          <span class="badge">管理员配置：{{ formatTokens(stats.byProviderScope.system?.total) }} tokens（{{ formatTokens(stats.byProviderScope.system?.n) }} 次）</span>
          <span class="badge info">个人配置：{{ formatTokens(stats.byProviderScope.user?.total) }} tokens（{{ formatTokens(stats.byProviderScope.user?.n) }} 次）</span>
        </template>
        <button
          v-if="tokenBudget?.tripped"
          type="button"
          class="sm danger budget-chip"
          @click="emit('open-budget')"
        >
          <span class="dot danger pulse" aria-hidden="true"></span>{{ trippedBudgetChipLabel }}
        </button>
        <button
          v-else-if="hasBudgetChip"
          type="button"
          class="sm budget-chip"
          @click="emit('open-budget')"
        >
          <Icon name="shield" :size="12" />{{ activeBudgetChipLabel }}
        </button>
      </div>

      <p class="hint cost-note"><template v-if="missingPriceOf(stats.cost)">有 {{ formatTokens(missingPriceOf(stats.cost)) }} 笔完整请求因历史无账单或缺少模型单价未计费（可在服务商模型设置中补充手动单价）。 </template><template v-if="stats.cost?.missingUsage">另有 {{ formatTokens(stats.cost?.missingUsage) }} 笔因失败、限流或中断未取得完整 Token 用量（不计入费用）。 </template><template v-if="!isAdmin">复用管理员配置产生的费用不向个人展示（显示为 —）。 </template>上游回报不与同笔估算重复计入；估算基于模型目录或手动单价，不等于账单。</p>

      <div class="usage-grid">
        <article class="stat"><span class="hint">合计 Tokens</span><strong>{{ formatCompactTokens(stats.total) }}</strong><small v-if="stats.total >= 1000" class="hint">{{ formatTokens(stats.total) }}</small><small class="hint">均 {{ formatTokens(avgTokensPerReq) }} / 次</small></article>
        <article class="stat"><span class="hint">输入</span><strong>{{ formatCompactTokens(stats.input) }}</strong><small v-if="stats.input >= 1000" class="hint">{{ formatTokens(stats.input) }}</small></article>
        <article class="stat"><span class="hint">输出</span><strong>{{ formatCompactTokens(stats.output) }}</strong><small v-if="stats.output >= 1000" class="hint">{{ formatTokens(stats.output) }}</small></article>
        <article class="stat"><span class="hint">缓存命中</span><strong>{{ formatCompactTokens(stats.cacheRead) }}</strong><small v-if="stats.cacheRead >= 1000" class="hint">{{ formatTokens(stats.cacheRead) }}</small></article>
        <article class="stat"><span class="hint">缓存写入</span><strong>{{ formatCompactTokens(stats.cacheWrite) }}</strong><small v-if="stats.cacheWrite >= 1000" class="hint">{{ formatTokens(stats.cacheWrite) }}</small></article>
        <article class="stat"><span class="hint">缓存命中率</span><strong :class="cacheRateTone(summaryCacheRate)">{{ formatPercent(summaryCacheRate) }}</strong></article>
      </div>
    </section>

    <section v-if="trendBars.length" class="card trend-card">
      <div class="card-head row">
        <div>
          <h3>{{ trend.granularity === "hour" ? "分时趋势（北京时间）" : "按日趋势（北京时间）" }}</h3>
          <p class="hint">共 {{ trendBars.length }} 个时段<template v-if="trendPeakText"> · {{ trendPeakText }}</template>（悬停柱条查看该时段明细）</p>
        </div>
        <div class="actions">
          <div class="segmented" role="group" aria-label="趋势指标">
            <button v-for="m in TREND_METRICS" :key="m.id" type="button" :aria-pressed="trendMetric === m.id" @click="trendMetric = m.id">{{ m.label }}</button>
          </div>
          <button type="button" class="sm ghost" @click="showTrend = !showTrend">{{ showTrend ? "收起" : "展开" }}</button>
        </div>
      </div>
      <div v-if="showTrend" class="trend-chart" role="img" :aria-label="trend.granularity === 'hour' ? '分时用量趋势图' : '按日用量趋势图'">
        <div v-for="bar in trendBars" :key="bar.at" class="trend-col" :title="bar.title">
          <div class="trend-bar-track">
            <div class="trend-bar" :style="{ height: bar.pct + '%' }"></div>
          </div>
          <span class="trend-label">{{ bar.showLabel ? bar.shortLabel : "" }}</span>
        </div>
      </div>
    </section>

    <section class="card">
      <div class="card-head row">
        <div>
          <h3>多维统计报表</h3>
          <p class="hint">{{ displayedRange }} · {{ activeDimMeta.label }}共 {{ formatTokens(activePageState.total) }} 项。{{ activeDimMeta.hint }}</p>
        </div>
        <div class="actions">
          <label class="user-filter">排序
            <select v-model="sort" :disabled="busy" @change="load(1)">
              <option v-for="opt in sortOptions" :key="opt.id" :value="opt.id">{{ opt.label }}</option>
            </select>
          </label>
          <label class="user-filter">每页
            <select v-model.number="pageSize" :disabled="busy" @change="load(1)">
              <option :value="20">20</option>
              <option :value="50">50</option>
              <option :value="100">100</option>
            </select>
          </label>
        </div>
      </div>

      <div class="segmented dim-tabs" role="tablist" aria-label="统计维度">
        <button
          v-for="tab in visibleDimensions"
          :key="tab.id"
          type="button"
          role="tab"
          :aria-selected="dimension === tab.id"
          :aria-pressed="dimension === tab.id"
          :disabled="busy"
          @click="setDimension(tab.id)"
        >{{ tab.label }}</button>
      </div>

      <div v-if="dimension === 'task'" class="task-table" role="table" aria-label="按任务统计的用量">
        <div class="task-row task-header" :class="{ admin: isAdmin }" role="row">
          <span role="columnheader">任务</span>
          <span v-if="isAdmin" role="columnheader">用户</span>
          <span role="columnheader">热心市民</span>
          <span class="num" role="columnheader">请求</span>
          <span class="num" role="columnheader">合计</span>
          <span class="num optional" role="columnheader">输入</span>
          <span class="num optional" role="columnheader">输出</span>
          <span class="num optional" role="columnheader">缓存</span>
          <span class="num optional" role="columnheader">命中率</span>
          <span class="time optional" role="columnheader">最近</span>
        </div>
        <div v-for="row in page.tasks" :key="row.task + row.user + row.employee + row.last" class="task-row" :class="{ admin: isAdmin }" role="row">
          <span class="task-cell" role="cell">
            <span class="task-title-line">
              <span v-if="row.isSchedule" class="task-kind-badge schedule">{{ row.scheduleRuns ? `定时 · ${row.scheduleRuns} 次` : "定时" }}</span>
              <span v-else-if="row.systemTask || isSystemUsageTask(row.task)" class="task-kind-badge system">系统</span>
              <span class="truncate" :title="taskLabel(row)">{{ taskLabel(row) }}</span>
            </span>
            <div v-if="stats.total > 0" class="share-track" :title="`占当前汇总 ${sharePercent(row.total, stats.total).toFixed(1)}%`">
              <div class="share-fill" :style="{ width: sharePercent(row.total, stats.total) + '%' }"></div>
            </div>
            <small v-if="row.cost" class="hint task-cost">
              <span v-if="row.cost.reportedUsd != null">回报 {{ formatCost(row.cost.reportedUsd) }}</span>
              <span v-if="row.cost.estimatedUsd != null">估算 {{ formatCost(row.cost.estimatedUsd) }}</span>
              <span v-if="row.cost.reportedUsd == null && row.cost.estimatedUsd == null && !missingPriceOf(row.cost) && !row.cost.missingUsage">费用 —</span>
              <span v-if="missingPriceOf(row.cost)">{{ formatTokens(missingPriceOf(row.cost)) }} 笔缺价</span>
              <span v-if="row.cost.missingUsage">{{ formatTokens(row.cost.missingUsage) }} 笔未取得用量</span>
            </small>
            <small v-else class="hint task-cost"><span>费用 —</span></small>
          </span>
          <span v-if="isAdmin" class="truncate" role="cell">
            <button type="button" class="link-cell truncate" :title="`筛选用户：${row.userName}`" @click="drillBy('user', row.user)">{{ row.userName }}</button>
          </span>
          <span class="truncate" role="cell">
            <button v-if="row.employee" type="button" class="link-cell truncate" :title="`筛选 Bot：${row.employeeName || '热心市民已删除'}`" @click="drillBy('employee', row.employee)">{{ row.employeeName || "热心市民已删除" }}</button>
            <span v-else>—</span>
          </span>
          <span class="num" role="cell">{{ formatTokens(row.n) }}</span>
          <span class="num strong" role="cell">{{ formatTokens(row.total) }}</span>
          <span class="num optional" role="cell">{{ formatTokens(row.input) }}</span>
          <span class="num optional" role="cell">{{ formatTokens(row.output) }}</span>
          <span class="num optional" role="cell">{{ formatTokens(row.cacheRead) }}</span>
          <span class="num optional" :class="cacheRateTone(cacheRateOf(row))" role="cell">{{ formatPercent(cacheRateOf(row)) }}</span>
          <span class="time optional" role="cell">{{ formatBeijing(row.last) }}</span>
        </div>
        <p v-if="!page.tasks.length" class="hint empty">{{ busy ? "正在统计…" : "这个筛选条件下还没有记录。" }}</p>
      </div>

      <div v-else class="task-table" role="table" :aria-label="activeDimMeta.label + '统计的用量'">
        <div class="dim-row task-header" role="row">
          <span role="columnheader">{{ activeDimMeta.col }}</span>
          <span class="num" role="columnheader">请求</span>
          <span class="num" role="columnheader">合计</span>
          <span class="num optional" role="columnheader">输入</span>
          <span class="num optional" role="columnheader">输出</span>
          <span class="num optional" role="columnheader">缓存</span>
          <span class="num optional" role="columnheader">命中率</span>
          <span class="time optional" role="columnheader">最近</span>
          <span class="action-col" role="columnheader">钻取</span>
        </div>
        <div v-for="row in breakdown.rows" :key="dimension + ':' + row.key + ':' + (row.provider || '') + ':' + (row.providerScope || '')" class="dim-row" role="row">
          <span class="task-cell" role="cell">
            <span class="task-title-line">
              <span v-if="dimension === 'model' && row.providerScope" class="task-kind-badge" :class="row.providerScope === 'user' ? 'schedule' : 'system'">{{ row.providerScope === "user" ? "个人" : "管理员" }}</span>
              <span v-if="row.deleted" class="task-kind-badge system">已删除</span>
              <strong class="truncate" :title="row.label">{{ row.label }}</strong>
              <span v-if="stats.total > 0" class="share-pct">{{ sharePercent(row.total, stats.total).toFixed(1) }}%</span>
            </span>
            <small v-if="row.sublabel || row.distinctTasks || (dimension === 'group' && row.distinctEmployees)" class="hint dim-sub">
              <span v-if="row.sublabel">{{ row.sublabel }}</span>
              <span v-if="row.distinctTasks">{{ formatTokens(row.distinctTasks) }} 个任务</span>
              <span v-if="(dimension === 'user' || dimension === 'group') && row.distinctEmployees">{{ formatTokens(row.distinctEmployees) }} 个 Bot</span>
            </small>
            <div v-if="stats.total > 0" class="share-track" :title="`占当前汇总 ${sharePercent(row.total, stats.total).toFixed(1)}%`">
              <div class="share-fill" :style="{ width: sharePercent(row.total, stats.total) + '%' }"></div>
            </div>
            <small v-if="row.cost" class="hint task-cost">
              <span v-if="totalCostOf(row.cost) != null">合计 {{ formatCost(totalCostOf(row.cost)) }}</span>
              <span v-if="row.cost.reportedUsd != null">回报 {{ formatCost(row.cost.reportedUsd) }}</span>
              <span v-if="row.cost.estimatedUsd != null">估算 {{ formatCost(row.cost.estimatedUsd) }}</span>
              <span v-if="totalCostOf(row.cost) == null && !missingPriceOf(row.cost) && !row.cost.missingUsage">费用 —</span>
              <span v-if="missingPriceOf(row.cost)">{{ formatTokens(missingPriceOf(row.cost)) }} 笔缺价</span>
              <span v-if="row.cost.missingUsage">{{ formatTokens(row.cost.missingUsage) }} 笔未取得用量</span>
            </small>
          </span>
          <span class="num" role="cell">{{ formatTokens(row.n) }}</span>
          <span class="num strong" role="cell">{{ formatTokens(row.total) }}</span>
          <span class="num optional" role="cell">{{ formatTokens(row.input) }}</span>
          <span class="num optional" role="cell">{{ formatTokens(row.output) }}</span>
          <span class="num optional" role="cell">{{ formatTokens(row.cacheRead) }}</span>
          <span class="num optional" :class="cacheRateTone(cacheRateOf(row))" role="cell">{{ formatPercent(cacheRateOf(row)) }}</span>
          <span class="time optional" role="cell">{{ row.last ? formatBeijing(row.last) : "—" }}</span>
          <span class="action-col" role="cell">
            <button
              type="button"
              class="sm"
              :class="isDrilled(dimension, row.key) ? 'primary' : 'ghost'"
              :disabled="busy"
              @click="drillBy(dimension, row.key)"
            >{{ isDrilled(dimension, row.key) ? "取消" : "筛选" }}</button>
          </span>
        </div>
        <p v-if="!breakdown.rows.length" class="hint empty">{{ busy ? "正在统计…" : "这个筛选条件下还没有记录。" }}</p>
      </div>

      <div class="pager">
        <span class="hint">第 {{ activePageState.page }} / {{ pageCount }} 页 · 共 {{ formatTokens(activePageState.total) }} 项</span>
        <button type="button" class="sm" :disabled="busy || activePageState.page <= 1" @click="load(activePageState.page - 1)">上一页</button>
        <button type="button" class="sm" :disabled="busy || activePageState.page >= pageCount" @click="load(activePageState.page + 1)">下一页<Icon name="right" :size="14" /></button>
      </div>
    </section>
  </div>
</template>
<style scoped>
.card-head.row { align-items: flex-start; gap: 12px; }
.actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.user-filter { display: flex; align-items: center; gap: 6px; color: var(--muted); font-size: 12px; }
.user-filter select { max-width: 190px; }
.ranges { margin-top: 12px; flex-wrap: wrap; }
.dim-tabs { margin: 12px 0; flex-wrap: wrap; }
.custom-range { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
.custom-range > label { display: flex; align-items: center; gap: 6px; color: var(--muted); font-size: 12px; }
.custom-range > label > input { width: auto; min-height: 32px; padding: 0 8px; }
.filter-bar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; margin-top: 12px; padding: 10px 12px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface-2); }
.active-filters { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.filter-chip { display: inline-flex; align-items: center; gap: 6px; min-height: 26px; padding: 0 10px; border: 1px solid var(--accent); border-radius: 999px; background: var(--accent-soft); color: var(--accent-text); font-size: 12px; }
.chip-x { font-weight: 700; opacity: 0.75; }
.usage-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 12px; margin-top: 12px; }
.stat { display: grid; align-content: start; gap: 4px; padding: 12px 14px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface-2); }
.stat.emphasis { border-color: var(--accent); background: var(--accent-soft); }
.stat strong { font-size: 18px; overflow-wrap: anywhere; }
.stat strong.good, .num.good { color: var(--ok, #1a7f37); }
.stat strong.warn, .num.warn { color: var(--warn, #9a6700); }
.scope-summary { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
.budget-chip { min-height: 24px; padding: 0 9px; font-size: 11.5px; border-radius: 999px; }
.cost-note { margin-top: 8px; }
.trend-chart { display: flex; align-items: flex-end; gap: 4px; height: 132px; margin-top: 12px; padding: 8px 6px 4px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface-2); overflow-x: auto; }
.trend-col { flex: 1 1 0; min-width: 12px; display: flex; flex-direction: column; align-items: center; gap: 4px; height: 100%; }
.trend-bar-track { flex: 1; width: 100%; display: flex; align-items: flex-end; justify-content: center; }
.trend-bar { width: 100%; max-width: 28px; border-radius: 4px 4px 0 0; background: var(--accent); opacity: 0.85; transition: opacity 0.15s ease; }
.trend-col:hover .trend-bar { opacity: 1; }
.trend-label { font-size: 10px; color: var(--muted); white-space: nowrap; height: 14px; line-height: 14px; }
.task-cell { display: grid; min-width: 0; gap: 3px; }
.task-title-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
.dim-sub { display: flex; flex-wrap: wrap; gap: 8px; }
.share-pct { flex: none; font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
.share-track { width: 100%; max-width: 220px; height: 4px; border-radius: 999px; background: var(--surface-3); overflow: hidden; }
.share-fill { height: 100%; border-radius: 999px; background: var(--accent); opacity: 0.75; }
.task-kind-badge { flex: none; padding: 1px 6px; border-radius: 999px; font-size: 10.5px; font-weight: 600; line-height: 1.5; white-space: nowrap; }
.task-kind-badge.schedule { background: var(--accent-soft); color: var(--accent-text); }
.task-kind-badge.system { background: var(--surface-3); color: var(--muted); }
.task-cost { display: flex; flex-wrap: wrap; column-gap: 8px; overflow-wrap: anywhere; }
.link-cell { padding: 0; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.link-cell:hover { color: var(--accent-text); text-decoration: underline; }
.task-table { display: grid; border: 1px solid var(--border); border-radius: var(--r-md); overflow: hidden; }
.task-row { display: grid; grid-template-columns: minmax(0, 2.3fr) minmax(0, 0.95fr) repeat(6, minmax(0, 0.75fr)) minmax(0, 1.05fr); align-items: center; gap: 10px; min-height: 46px; padding: 8px 12px; border-top: 1px solid var(--border); font-size: 12px; }
.task-row.admin { grid-template-columns: minmax(0, 2.1fr) minmax(0, 0.85fr) minmax(0, 0.85fr) repeat(6, minmax(0, 0.7fr)) minmax(0, 1.05fr); }
.dim-row { display: grid; grid-template-columns: minmax(0, 2.6fr) repeat(6, minmax(0, 0.75fr)) minmax(0, 1.05fr) 64px; align-items: center; gap: 10px; min-height: 50px; padding: 8px 12px; border-top: 1px solid var(--border); font-size: 12px; }
.task-row:first-child, .dim-row:first-child { border-top: 0; }
.task-header { min-height: 34px; background: var(--surface-2); color: var(--muted); font-size: 11px; font-weight: 600; }
.task-row .num, .dim-row .num { text-align: right; font-variant-numeric: tabular-nums; }
.task-row .strong, .dim-row .strong { font-weight: 600; }
.task-row .time, .dim-row .time { text-align: right; color: var(--muted); font-variant-numeric: tabular-nums; }
.action-col { display: flex; justify-content: flex-end; }
.empty { padding: 20px; text-align: center; }
.pager { display: flex; align-items: center; gap: 8px; justify-content: flex-end; margin-top: 12px; }
.pager > .hint { margin-right: auto; }
@media (max-width: 900px) {
  .optional { display: none; }
  .task-row, .task-row.admin { grid-template-columns: minmax(0, 1.8fr) minmax(0, 0.9fr) minmax(0, 0.6fr) minmax(0, 0.8fr); }
  .dim-row { grid-template-columns: minmax(0, 2fr) minmax(0, 0.65fr) minmax(0, 0.85fr) 60px; }
}
</style>
