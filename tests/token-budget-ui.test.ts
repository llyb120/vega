import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { computed, ref, watch, nextTick } from "vue";
import { parse, compileScript, compileTemplate, compileStyle } from "vue/compiler-sfc";
import { parseRoute, formatRoute } from "../web/src/router.js";
import { formatBeijing, beijingDateTime, beijingParts, beijingTimestamp } from "../shared/time";
import {
  TOKEN_BUDGET_MIN_DAILY,
  TOKEN_BUDGET_MAX_DAILY,
  MIN_DAILY_COST_LIMIT_USD,
  MAX_DAILY_COST_LIMIT_USD,
  computeTokenBudgetStatus,
  DEFAULT_TOKEN_BUDGET_STATE,
  formatTokenCountChinese,
  formatUsdAmount,
  usdToNanos,
  validateDailyTokenLimit,
  validateDailyCostLimitUsd,
} from "../shared/token-budget";

const settingsVue = readFileSync("web/src/SettingsView.vue", "utf8");
const budgetVue = readFileSync("web/src/TokenBudgetSettings.vue", "utf8");
const appVue = readFileSync("web/src/App.vue", "utf8");
const iconVue = readFileSync("web/src/Icon.vue", "utf8");
const employeeChatVue = readFileSync("web/src/EmployeeChat.vue", "utf8");
const groupChatVue = readFileSync("web/src/GroupChat.vue", "utf8");
const townDrawerVue = readFileSync("web/src/TownNpcDrawer.vue", "utf8");
const chatMessageVue = readFileSync("web/src/ChatMessage.vue", "utf8");
const tokenStatsVue = readFileSync("web/src/TokenStatsView.vue", "utf8");
const providerSettingsVue = readFileSync("web/src/ProviderSettings.vue", "utf8");

test("TokenBudgetSettings, TokenStatsView, ProviderSettings, SettingsView and App compile cleanly as Vue 3.6 Vapor SFCs", () => {
  const files: Array<[string, string]> = [
    ["TokenBudgetSettings.vue", budgetVue],
    ["TokenStatsView.vue", tokenStatsVue],
    ["ProviderSettings.vue", providerSettingsVue],
    ["SettingsView.vue", settingsVue],
    ["App.vue", appVue],
  ];
  for (const [filename, source] of files) {
    assert.match(source, /^<script setup vapor>/, `${filename} must use <script setup vapor>`);
    const { descriptor, errors } = parse(source, { filename });
    assert.deepEqual(errors, [], `${filename} should parse without SFC errors`);
    assert(descriptor.scriptSetup, `${filename} must use <script setup>`);
    assert(descriptor.template, `${filename} must have a <template>`);

    const compiledScript = compileScript(descriptor, { id: `test-${filename}` });
    assert(compiledScript.content.length > 0);

    const compiledTemplate = compileTemplate({
      source: descriptor.template.content,
      filename,
      id: `test-${filename}`,
      vapor: true,
      compilerOptions: { bindingMetadata: compiledScript.bindings },
    });
    assert.deepEqual(compiledTemplate.errors, [], `${filename} Vapor template must compile cleanly`);

    for (const style of descriptor.styles) {
      const compiledStyle = compileStyle({
        source: style.content,
        filename,
        id: `data-v-${filename}`,
        scoped: Boolean(style.scoped),
      });
      assert.deepEqual(compiledStyle.errors, [], `${filename} CSS must compile cleanly`);
    }
  }
});

test("SettingsView exposes token-budget strictly to admins and keeps ADMIN_SECTIONS single-line", () => {
  const adminLine = settingsVue.split("\n").find((line) => line.includes("const ADMIN_SECTIONS")) || "";
  const operatorLine = settingsVue.split("\n").find((line) => line.includes("const OPERATOR_SECTIONS")) || "";
  const viewerLine = settingsVue.split("\n").find((line) => line.includes("const VIEWER_SECTIONS")) || "";

  assert.match(adminLine, /\["token-budget", "预算与熔断", "shield", "每日 Token 与金额（USD）预算上限与熔断保护"\]/);
  assert.match(adminLine, /对外 MCP/, "ADMIN_SECTIONS must stay single-line so existing tests still match");
  assert.match(adminLine, /\bPRINCIPLES\b/, "ADMIN_SECTIONS must stay single-line");
  assert.doesNotMatch(operatorLine, /token-budget|Token 预算|预算与熔断/);
  assert.doesNotMatch(viewerLine, /token-budget|Token 预算|预算与熔断/);

  const adminOnlyStart = settingsVue.indexOf('<template v-if="admin">');
  assert(adminOnlyStart > 0);
  const adminOnly = settingsVue.slice(adminOnlyStart, settingsVue.indexOf("</template>", adminOnlyStart));
  assert.match(adminOnly, /<TokenBudgetSettings\b/);
  assert.match(settingsVue, /defineVaporAsyncComponent\(\(\) => import\("\.\/TokenBudgetSettings\.vue"\)\)/);
  assert.match(iconVue, /\bshield:\s*"M12 /);

  assert.deepEqual(parseRoute("/settings/token-budget"), { view: "settings", sub: "token-budget" });
  assert.equal(formatRoute({ view: "settings", sub: "token-budget" }), "/settings/token-budget");
});

test("TokenBudgetSettings UI covers dual Token + USD cost metrics, unknown-cost note, presets, validation and resume modal", () => {
  assert.match(budgetVue, /props\.api\("\/token-budget"\)/);
  assert.match(
    budgetVue,
    /props\.api\("\/token-budget", "POST", \{\s*dailyLimit: tokenCheck\.value,\s*dailyCostLimitUsd: costCheck\.value,\s*\}\)/,
  );
  assert.match(budgetVue, /props\.api\("\/token-budget\/resume", "POST", \{\}\)/);

  // Live status badges & dual Token + USD metrics
  assert.match(budgetVue, /正常 · 运行中/);
  assert.match(budgetVue, /已熔断 · 已停止调用大模型/);
  assert.match(budgetVue, /Token 用量/);
  assert.match(budgetVue, /金额消费（USD）/);
  assert.match(budgetVue, /今日累计消耗/);
  assert.match(budgetVue, /今日累计费用/);
  assert.match(budgetVue, /本轮计入预算/);
  assert.match(budgetVue, /每日预算上限/);
  assert.match(budgetVue, /每日金额上限/);
  assert.match(budgetVue, /本轮剩余可用/);
  assert.match(budgetVue, /role="progressbar"/);
  assert.match(budgetVue, /本轮 Token 预算进度/);
  assert.match(budgetVue, /本轮金额预算进度/);

  // Explicit disclosure notes for missing usage and unknown cost
  assert.match(budgetVue, /status\.todayMissingUsage > 0/);
  assert.match(budgetVue, /status\.todayUnknownCost > 0/);
  assert.match(budgetVue, /无法核算费用（未匹配模型定价或缺少用量），未计入上述金额/);

  // Sticky-latch warning, cost/token tripped headlines & manual resume confirmation dialog
  assert.match(budgetVue, /每日费用预算已触发熔断/);
  assert.match(budgetVue, /每日 Token 预算已触发熔断/);
  assert.match(budgetVue, /每日 Token 与费用预算已触发熔断/);
  assert.match(budgetVue, /进入熔断后跨日也不会自动恢复/);
  assert.match(budgetVue, /手动启动（恢复调用大模型）/);
  assert.match(budgetVue, /role="dialog"[\s\S]*aria-modal="true"/);
  assert.match(budgetVue, /event\.key === "Escape"/);
  assert.match(budgetVue, /重新开启一轮/);
  assert.match(budgetVue, /formatBeijing/);

  // Dual budget configuration form, presets, validation & helper callout
  assert.match(budgetVue, /每日预算上限设置/);
  assert.match(budgetVue, /<form class="budget-form" novalidate @submit\.prevent="save">/);
  assert.match(budgetVue, /name="daily-token-limit"/);
  assert.match(budgetVue, /name="daily-cost-limit-usd"/);
  assert.match(budgetVue, /step="1"/);
  assert.match(budgetVue, /step="0\.5"/);
  assert.doesNotMatch(budgetVue, /step="1000"/);
  assert.match(budgetVue, /不限制（关闭每日 Token 预算熔断）/);
  assert.match(budgetVue, /不限制（关闭每日金额预算熔断）/);
  assert.match(budgetVue, /Token 上限与金额上限可单独或同时开启，任一达到上限即触发全站熔断/);
  assert.match(budgetVue, /formatTokenCountChinese/);
  assert.match(budgetVue, /formatUsdAmount/);
  assert.match(budgetVue, /validateDailyTokenLimit/);
  assert.match(budgetVue, /validateDailyCostLimitUsd/);
  assert.match(budgetVue, /100 万/);
  assert.match(budgetVue, /500 万/);
  assert.match(budgetVue, /1,000 万/);
  assert.match(budgetVue, /5,000 万/);
  assert.match(budgetVue, /"\$1"/);
  assert.match(budgetVue, /"\$5"/);
  assert.match(budgetVue, /"\$10"/);
  assert.match(budgetVue, /"\$50"/);
  assert.match(budgetVue, /"\$100"/);
  assert.match(budgetVue, /修改预算上限不会自动解除已触发的熔断/);
  assert.match(budgetVue, /请输入正整数 Token 预算上限，或勾选「不限制」/);
  assert.match(budgetVue, /请输入大于 0 的每日金额上限（USD），或勾选「不限制」/);

  // Shared validators sanity check aligned with UI bounds
  assert.deepEqual(validateDailyTokenLimit(null), { ok: true, value: null });
  assert.deepEqual(validateDailyTokenLimit(TOKEN_BUDGET_MIN_DAILY), { ok: true, value: TOKEN_BUDGET_MIN_DAILY });
  assert.deepEqual(validateDailyTokenLimit(TOKEN_BUDGET_MAX_DAILY), { ok: true, value: TOKEN_BUDGET_MAX_DAILY });
  assert.equal(validateDailyTokenLimit(0).ok, false);
  assert.equal(validateDailyTokenLimit(-10).ok, false);
  assert.equal(validateDailyTokenLimit(1.5).ok, false);
  assert.equal(formatTokenCountChinese(5_000_000), "500 万");

  assert.deepEqual(validateDailyCostLimitUsd(null), { ok: true, value: null });
  assert.deepEqual(validateDailyCostLimitUsd("0.5"), { ok: true, value: 0.5 });
  assert.deepEqual(validateDailyCostLimitUsd("25.5"), { ok: true, value: 25.5 });
  assert.deepEqual(validateDailyCostLimitUsd(MIN_DAILY_COST_LIMIT_USD), { ok: true, value: MIN_DAILY_COST_LIMIT_USD });
  assert.deepEqual(validateDailyCostLimitUsd(MAX_DAILY_COST_LIMIT_USD), { ok: true, value: MAX_DAILY_COST_LIMIT_USD });
  assert.equal(validateDailyCostLimitUsd(0).ok, false);
  assert.equal(validateDailyCostLimitUsd(-5).ok, false);
  assert.equal(validateDailyCostLimitUsd(MAX_DAILY_COST_LIMIT_USD + 1).ok, false);
  assert.equal(formatUsdAmount(12.34), "$12.34");
});

test("App.vue hydrates tokenBudget, reacts to token_budget_changed SSE, and renders metric-aware tripped banner", () => {
  assert.match(appVue, /tokenBudget = ref\(null\)/);
  assert.match(appVue, /b\.tokenBudget !== undefined/);
  assert.match(appVue, /if \(typeof tokenBudget !== "undefined"\) tokenBudget\.value = null;/);
  assert.match(appVue, /if \(event\.type === "token_budget_changed"\)/);
  assert.match(appVue, /class="circuit-breaker-banner" role="alert"/);
  assert.match(appVue, /circuitBreakerBannerText/);
  assert.match(appVue, /tokenBudget\.value\?\.trippedMetric === "cost"/);
  assert.match(appVue, /今日费用预算已达上限，全站大模型调用已熔断/);
  assert.match(appVue, /今日 Token 预算已达上限，全站大模型调用已熔断/);
  assert.match(appVue, /系统每日预算已达上限，大模型调用已暂停，请联系管理员手动恢复。/);
  assert.match(appVue, /前往设置 · 手动启动/);
  assert.match(appVue, /if \(sub === "token-budget" && !isAdmin\.value\)/);
  assert.match(appVue, /<SettingsView\b[^>]*:token-budget="tokenBudget"[^>]*@budget-updated="onTokenBudgetUpdated"/);
  assert.match(appVue, /<TokenStatsView\b[^>]*:token-budget="tokenBudget"[^>]*@open-budget="openAssistSettings\('token-budget'\)"/);
});

test("Chat outbox hooks, ChatMessage, and TokenStatsView budget chip (cost, token, dual, and tripped)", () => {
  const empOutbox = employeeChatVue.slice(
    employeeChatVue.indexOf("const outboxCtrl = useOutbox("),
    employeeChatVue.indexOf("const outbox = outboxCtrl.items;"),
  );
  assert.match(empOutbox, /\bonError:\s*\(/, "EmployeeChat useOutbox must wire onError");
  assert.match(empOutbox, /error\.value\s*=/);

  const grpOutbox = groupChatVue.slice(
    groupChatVue.indexOf("const outboxCtrl = useOutbox("),
    groupChatVue.indexOf("const outbox = outboxCtrl.items;"),
  );
  assert.match(grpOutbox, /\bonError:\s*\(/, "GroupChat useOutbox must wire onError");
  assert.match(grpOutbox, /error\.value\s*=/);

  const drawerOutbox = townDrawerVue.slice(
    townDrawerVue.indexOf("const outboxCtrl = useOutbox("),
    townDrawerVue.indexOf("const outbox = outboxCtrl.items;"),
  );
  assert.match(drawerOutbox, /\bonError:\s*\(/, "TownNpcDrawer useOutbox must wire onError");
  assert.match(drawerOutbox, /errorMsg\.value\s*=/);

  assert.match(chatMessageVue, /class="chat-send-error"/);
  assert.match(chatMessageVue, /message\.sendError/);
  assert.match(chatMessageVue, /:role="message\.sendStatus === 'failed' \? 'alert' : 'status'"/);

  assert.match(tokenStatsVue, /tokenBudget: Object/);
  assert.match(tokenStatsVue, /emit\('open-budget'\)/);
  assert.match(tokenStatsVue, /formatUsdAmount/);

  // Runtime check of TokenStatsView budget chip labels across all budget combinations
  const { descriptor } = parse(tokenStatsVue, { filename: "TokenStatsView.vue" });
  const rawScript = descriptor.scriptSetup!.content;
  const body = rawScript
    .replace(/^import[\s\S]*?;\r?\n/gm, "")
    .replace(/const props = defineProps\([\s\S]*?\);/, "")
    .replace(/const emit = defineEmits\([\s\S]*?\);/, "");

  const tokenBudgetRef = ref<any>(null);
  const reactiveProps = new Proxy(
    { admin: true, selfId: "u1", api: async () => ({}) },
    {
      get(target, prop) {
        if (prop === "tokenBudget") return tokenBudgetRef.value;
        return (target as any)[prop];
      },
    },
  );
  const exposed = vm.runInNewContext(
    `${body}\n({ hasBudgetChip, trippedBudgetChipLabel, activeBudgetChipLabel })`,
    {
      props: reactiveProps,
      emit: () => {},
      computed,
      ref,
      onMounted: () => {},
      beijingDateTime,
      beijingParts,
      beijingTimestamp,
      formatBeijing,
      formatUsdAmount,
      Intl,
      Number,
      Math,
      String,
      Boolean,
      Date,
      URLSearchParams,
    },
  );

  // Unlimited -> no chip
  tokenBudgetRef.value = { tripped: false, dailyLimit: null, dailyCostLimitUsd: null };
  assert.equal(exposed.hasBudgetChip.value, false);

  // Cost-only budget -> shows $X.XX / $Y.YY
  tokenBudgetRef.value = {
    tripped: false,
    dailyLimit: null,
    dailyCostLimitUsd: 20,
    effectiveCostUsd: 3.45,
    todayCostUsd: 3.45,
  };
  assert.equal(exposed.hasBudgetChip.value, true);
  assert.equal(exposed.activeBudgetChipLabel.value, "今日费用 $3.45 / $20.00 · 预算设置");

  // Token-only budget
  tokenBudgetRef.value = {
    tripped: false,
    dailyLimit: 10_000_000,
    dailyCostLimitUsd: null,
  };
  assert.equal(exposed.hasBudgetChip.value, true);
  assert.equal(exposed.activeBudgetChipLabel.value, "每日上限 10,000,000 tokens · 预算设置");

  // Dual Token + Cost budget
  tokenBudgetRef.value = {
    tripped: false,
    dailyLimit: 10_000_000,
    dailyCostLimitUsd: 20,
    effectiveCostUsd: 3.45,
    todayCostUsd: 3.45,
  };
  assert.equal(exposed.hasBudgetChip.value, true);
  assert.equal(exposed.activeBudgetChipLabel.value, "每日上限 10,000,000 tokens · 费用 $3.45 / $20.00 · 预算设置");

  // Cost-tripped chip
  tokenBudgetRef.value = { tripped: true, trippedMetric: "cost" };
  assert.equal(exposed.hasBudgetChip.value, true);
  assert.equal(exposed.trippedBudgetChipLabel.value, "每日费用预算已熔断 · 前往手动启动");

  // Token-tripped chip
  tokenBudgetRef.value = { tripped: true, trippedMetric: "tokens" };
  assert.equal(exposed.trippedBudgetChipLabel.value, "每日 Token 预算已熔断 · 前往手动启动");
});

test("TokenBudgetSettings runtime flow: dual Token + USD cost budgets, validation, willTripOnSave, cost resume & SSE sync", async () => {
  const { descriptor } = parse(budgetVue, { filename: "TokenBudgetSettings.vue" });
  const rawScript = descriptor.scriptSetup!.content;
  const body = rawScript
    .replace(/^import[\s\S]*?;\r?\n/gm, "")
    .replace(/const props = defineProps\([\s\S]*?\);/, "")
    .replace(/const emit = defineEmits\([\s\S]*?\);/, "");

  const events: Array<{ type: string; payload: any }> = [];
  const apiCalls: Array<{ path: string; method: string; data: any }> = [];
  const listeners = new Map<string, Set<Function>>();
  let mountedCb: Function | null = null;
  let unmountCb: Function | null = null;

  let costTotals = {
    reportedNanos: usdToNanos(12.5),
    estimatedNanos: usdToNanos(3.0),
    totalCostNanos: usdToNanos(15.5),
    unknownCost: 4,
  };

  let serverStatus = computeTokenBudgetStatus(
    {
      ...DEFAULT_TOKEN_BUDGET_STATE,
      dailyLimit: 10_000_000,
      dailyCostLimitUsd: 15,
      tripped: true,
      trippedAt: 1_760_000_000_000,
      trippedDay: "2026-10-10",
      trippedMetric: "cost",
      trippedReason: "今日费用消费已达到每日金额预算上限",
      trippedUsedCostUsd: 15.5,
      trippedLimitCostUsd: 15,
    },
    2_500_000,
    1,
    1_760_000_000_000,
    costTotals,
  );

  const props = {
    summary: ref<any>({
      tripped: true,
      trippedAt: 1_760_000_000_000,
      trippedMetric: "cost",
      dailyLimit: 10_000_000,
      todayTotal: 2_500_000,
      effectiveUsed: 2_500_000,
      dailyCostLimitUsd: 15,
      todayCostUsd: 15.5,
      effectiveCostUsd: 15.5,
    }),
    api: async (path: string, method = "GET", data?: any) => {
      apiCalls.push({ path, method, data });
      if (path === "/token-budget" && method === "GET") return structuredClone(serverStatus);
      if (path === "/token-budget" && method === "POST") {
        const nextLimit = Object.hasOwn(data, "dailyLimit") ? data.dailyLimit : serverStatus.dailyLimit;
        const nextCostLimit = Object.hasOwn(data, "dailyCostLimitUsd")
          ? data.dailyCostLimitUsd
          : serverStatus.dailyCostLimitUsd;
        const nextPreview = computeTokenBudgetStatus(
          { ...serverStatus, dailyLimit: nextLimit, dailyCostLimitUsd: nextCostLimit },
          serverStatus.todayTotal,
          serverStatus.todayMissingUsage,
          1_760_000_000_000,
          costTotals,
        );
        let tripped = serverStatus.tripped;
        let trippedMetric = serverStatus.trippedMetric;
        if (!tripped) {
          if (nextCostLimit !== null && usdToNanos(nextPreview.effectiveCostUsd) >= usdToNanos(nextCostLimit)) {
            tripped = true;
            trippedMetric = "cost";
          } else if (nextLimit !== null && nextPreview.effectiveUsed >= nextLimit) {
            tripped = true;
            trippedMetric = "tokens";
          }
        }
        serverStatus = computeTokenBudgetStatus(
          { ...serverStatus, dailyLimit: nextLimit, dailyCostLimitUsd: nextCostLimit, tripped, trippedMetric },
          serverStatus.todayTotal,
          serverStatus.todayMissingUsage,
          1_760_000_000_000,
          costTotals,
        );
        return structuredClone(serverStatus);
      }
      if (path === "/token-budget/resume" && method === "POST") {
        const tokenBaselineReset = serverStatus.dailyLimit !== null && serverStatus.todayTotal >= serverStatus.dailyLimit;
        const costBaselineReset =
          serverStatus.dailyCostLimitUsd !== null
          && costTotals.totalCostNanos >= usdToNanos(serverStatus.dailyCostLimitUsd);
        const baselineReset = tokenBaselineReset || costBaselineReset;
        serverStatus = computeTokenBudgetStatus(
          {
            ...serverStatus,
            tripped: false,
            trippedAt: null,
            trippedDay: null,
            trippedMetric: null,
            trippedReason: null,
            trippedUsedTokens: null,
            trippedLimitTokens: null,
            trippedUsedCostUsd: null,
            trippedLimitCostUsd: null,
            resumeDay: baselineReset ? serverStatus.dayKey : null,
            resumeOffset: tokenBaselineReset ? serverStatus.todayTotal : 0,
            resumeCostOffsetNanos: costBaselineReset ? costTotals.totalCostNanos : 0,
            resumedAt: 1_760_000_100_000,
            resumedBy: "admin",
          },
          serverStatus.todayTotal,
          serverStatus.todayMissingUsage,
          1_760_000_100_000,
          costTotals,
        );
        return { ...structuredClone(serverStatus), baselineReset, tokenBaselineReset, costBaselineReset };
      }
      throw Error(`unexpected api call: ${method} ${path}`);
    },
  };

  const reactiveProps = new Proxy(props, {
    get(target, prop) {
      if (prop === "summary") return target.summary.value;
      return (target as any)[prop];
    },
  });

  const ctx: any = {
    props: reactiveProps,
    emit: (type: string, payload: any) => events.push({ type, payload }),
    computed,
    ref,
    watch,
    onMounted: (fn: Function) => { mountedCb = fn; },
    onBeforeUnmount: (fn: Function) => { unmountCb = fn; },
    formatBeijing,
    TOKEN_BUDGET_MIN_DAILY,
    TOKEN_BUDGET_MAX_DAILY,
    MIN_DAILY_COST_LIMIT_USD,
    MAX_DAILY_COST_LIMIT_USD,
    formatTokenCountChinese,
    formatUsdAmount,
    usdToNanos,
    validateDailyTokenLimit,
    validateDailyCostLimitUsd,
    Intl,
    Number,
    Math,
    String,
    Boolean,
    window: {
      addEventListener: (ev: string, fn: Function) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: Function) => {
        listeners.get(ev)?.delete(fn);
      },
    },
  };

  const exposed = vm.runInNewContext(
    `${body}\n({ status, unlimited, limitInput, costUnlimited, costLimitInput, dirty, formError, tripped, trippedHeadline, costBreakdownHint, confirmResumeOpen, willTripOnSave, willTripTokenOnSave, willTripCostOnSave, willTripWarningText, willResetBaselineOnResume, willResetTokenBaselineOnResume, willResetCostBaselineOnResume, draftPreview, costDraftPreview, load, save, applyPreset, applyCostPreset, openResumeConfirm, closeResumeConfirm, confirmResume, onToggleUnlimited, onToggleCostUnlimited, onModalKeydown })`,
    ctx,
  );

  // Initial mount loads live state from GET /token-budget (cost-tripped while token is still under limit)
  mountedCb!();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(apiCalls[0].path, "/token-budget");
  assert.equal(apiCalls[0].method, "GET");
  assert.equal(exposed.tripped.value, true);
  assert.equal(exposed.trippedHeadline.value, "每日费用预算已触发熔断");
  assert.equal(exposed.unlimited.value, false);
  assert.equal(exposed.limitInput.value, "10000000");
  assert.equal(exposed.costUnlimited.value, false);
  assert.equal(exposed.costLimitInput.value, "15");
  assert.equal(exposed.willResetTokenBaselineOnResume.value, false);
  assert.equal(exposed.willResetCostBaselineOnResume.value, true);
  assert.equal(exposed.willResetBaselineOnResume.value, true);
  assert.match(exposed.draftPreview.value, /1,000 万|1000 万/);
  assert.equal(exposed.costDraftPreview.value, "$15.00 USD / 日");
  assert.equal(exposed.costBreakdownHint.value, "回报 $12.50 · 估算 $3.00");
  assert.equal(exposed.status.value.todayUnknownCost, 4);

  // Clearing token input while unlimited=false must reject without calling POST
  exposed.limitInput.value = "   ";
  await exposed.save();
  assert.match(exposed.formError.value, /正整数/);
  assert.equal(apiCalls.length, 1);

  // Restoring token input and clearing USD input while costUnlimited=false must reject without calling POST
  exposed.limitInput.value = "10000000";
  exposed.costLimitInput.value = "  ";
  await exposed.save();
  assert.match(exposed.formError.value, /大于 0 的每日金额上限/);
  assert.equal(apiCalls.length, 1);

  // Invalid negative USD limit must reject without calling POST
  exposed.costLimitInput.value = "-2";
  await exposed.save();
  assert.match(exposed.formError.value, /每日金额预算上限/);
  assert.equal(apiCalls.length, 1);

  // Applying both presets & saving sends { dailyLimit, dailyCostLimitUsd } and keeps tripped sticky
  exposed.applyPreset(50_000_000);
  exposed.applyCostPreset(50);
  await exposed.save();
  assert.equal(apiCalls.at(-1)!.path, "/token-budget");
  assert.equal(apiCalls.at(-1)!.method, "POST");
  assert.deepEqual(JSON.parse(JSON.stringify(apiCalls.at(-1)!.data)), {
    dailyLimit: 50_000_000,
    dailyCostLimitUsd: 50,
  });
  assert.equal(exposed.tripped.value, true, "raising limits alone must not auto-resume");
  assert.match(events.at(-1)!.payload, /手动启动/);

  // Escape dismisses confirmation modal
  exposed.openResumeConfirm();
  assert.equal(exposed.confirmResumeOpen.value, true);
  exposed.onModalKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(exposed.confirmResumeOpen.value, false);

  // Lower cost limit back to 10 (still tripped) so resume triggers costBaselineReset while tokenBaselineReset=false
  exposed.applyCostPreset(10);
  await exposed.save();
  assert.equal(exposed.willResetCostBaselineOnResume.value, true);
  assert.equal(exposed.willResetTokenBaselineOnResume.value, false);

  // Confirming manual resume clears tripped state and reports cost baseline reset
  exposed.openResumeConfirm();
  await exposed.confirmResume();
  assert.equal(apiCalls.at(-1)!.path, "/token-budget/resume");
  assert.equal(apiCalls.at(-1)!.method, "POST");
  assert.equal(exposed.tripped.value, false);
  assert.equal(exposed.confirmResumeOpen.value, false);
  assert.match(events.at(-1)!.payload, /金额预算额度/);

  // After resume, effectiveCostUsd is 0; simulate $6.50 more spend in the new round
  costTotals = {
    reportedNanos: usdToNanos(19.0),
    estimatedNanos: usdToNanos(3.0),
    totalCostNanos: usdToNanos(22.0),
    unknownCost: 4,
  };
  serverStatus = computeTokenBudgetStatus(
    serverStatus,
    serverStatus.todayTotal,
    serverStatus.todayMissingUsage,
    1_760_000_150_000,
    costTotals,
  );
  // SSE summary update with updated effectiveCostUsd triggers quiet refresh
  const callsBeforeSse = apiCalls.length;
  props.summary.value = {
    ...props.summary.value,
    tripped: false,
    trippedAt: null,
    trippedMetric: null,
    dailyLimit: 50_000_000,
    dailyCostLimitUsd: 10,
    todayCostUsd: 22.0,
    effectiveCostUsd: 6.5,
  };
  await nextTick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(apiCalls.length, callsBeforeSse + 1, "SSE cost change must trigger quiet refresh");
  assert.equal(exposed.status.value.effectiveCostUsd, 6.5);

  // Live willTripOnSave warning when lowering USD limit <= effectiveCostUsd ($6.50)
  assert.equal(exposed.willTripOnSave.value, false);
  exposed.applyCostPreset(5);
  assert.equal(exposed.willTripCostOnSave.value, true);
  assert.equal(exposed.willTripTokenOnSave.value, false);
  assert.equal(exposed.willTripOnSave.value, true);
  assert.match(exposed.willTripWarningText.value, /\$6\.50.*金额上限.*立即进入熔断/);

  // Saving the lower USD limit trips immediately with cost notice
  await exposed.save();
  assert.equal(exposed.tripped.value, true);
  assert.equal(exposed.trippedHeadline.value, "每日费用预算已触发熔断");
  assert.match(events.at(-1)!.payload, /金额上限.*立即进入熔断/);

  // Stale in-flight silent load() must NOT overwrite fresh save() or confirmResume() results
  let releaseStaleLoad!: (val: any) => void;
  const staleSnapshot = structuredClone(serverStatus);
  const baseApi = props.api;
  props.api = async (path: string, method = "GET", data?: any) => {
    if (path === "/token-budget" && method === "GET") {
      apiCalls.push({ path, method, data });
      return await new Promise((resolve) => { releaseStaleLoad = resolve; });
    }
    return await baseApi(path, method, data);
  };
  const inflightLoad = exposed.load({ silent: true });
  exposed.applyCostPreset(100);
  await exposed.save();
  assert.equal(exposed.status.value.dailyCostLimitUsd, 100);
  releaseStaleLoad(staleSnapshot);
  await inflightLoad;
  assert.equal(exposed.status.value.dailyCostLimitUsd, 100, "stale silent load must not overwrite saved dailyCostLimitUsd");

  const inflightLoadBeforeResume = exposed.load({ silent: true });
  exposed.openResumeConfirm();
  await exposed.confirmResume();
  assert.equal(exposed.tripped.value, false);
  releaseStaleLoad(staleSnapshot);
  await inflightLoadBeforeResume;
  assert.equal(exposed.tripped.value, false, "stale silent load must not overwrite resumed state");
  props.api = baseApi;

  unmountCb!();
  assert.equal(listeners.get("keydown")?.size ?? 0, 0);
});
