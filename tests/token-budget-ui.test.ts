import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { computed, ref, watch, nextTick } from "vue";
import { parse, compileScript, compileStyle } from "vue/compiler-sfc";
import { parseRoute, formatRoute } from "../web/src/router.js";
import { formatBeijing } from "../shared/time";
import {
  TOKEN_BUDGET_MIN_DAILY,
  TOKEN_BUDGET_MAX_DAILY,
  computeTokenBudgetStatus,
  DEFAULT_TOKEN_BUDGET_STATE,
  formatTokenCountChinese,
  validateDailyTokenLimit,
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

test("TokenBudgetSettings.vue compiles cleanly as a Vue 3.6 Vapor SFC", () => {
  assert.match(budgetVue, /^<script setup vapor>/);
  const { descriptor, errors } = parse(budgetVue, { filename: "TokenBudgetSettings.vue" });
  assert.deepEqual(errors, [], "TokenBudgetSettings.vue should parse without SFC errors");
  assert(descriptor.scriptSetup, "TokenBudgetSettings.vue must use <script setup>");
  assert(descriptor.template, "TokenBudgetSettings.vue must have a <template>");
  assert.equal(descriptor.styles.length, 1, "TokenBudgetSettings.vue must have one scoped <style>");

  const compiledScript = compileScript(descriptor, { id: "token-budget-test" });
  assert(compiledScript.content.length > 0);

  const compiledStyle = compileStyle({
    source: descriptor.styles[0].content,
    filename: "TokenBudgetSettings.vue",
    id: "data-v-token-budget",
    scoped: true,
  });
  assert.deepEqual(compiledStyle.errors, [], "TokenBudgetSettings.vue scoped CSS must compile cleanly");
});

test("SettingsView exposes token-budget strictly to admins and keeps ADMIN_SECTIONS single-line", () => {
  const adminLine = settingsVue.split("\n").find((line) => line.includes("const ADMIN_SECTIONS")) || "";
  const operatorLine = settingsVue.split("\n").find((line) => line.includes("const OPERATOR_SECTIONS")) || "";
  const viewerLine = settingsVue.split("\n").find((line) => line.includes("const VIEWER_SECTIONS")) || "";

  assert.match(adminLine, /\["token-budget", "Token 预算", "shield"/);
  assert.match(adminLine, /对外 MCP/, "ADMIN_SECTIONS must stay single-line so existing tests still match");
  assert.match(adminLine, /\bPRINCIPLES\b/, "ADMIN_SECTIONS must stay single-line");
  assert.doesNotMatch(operatorLine, /token-budget|Token 预算/);
  assert.doesNotMatch(viewerLine, /token-budget|Token 预算/);

  const adminOnlyStart = settingsVue.indexOf('<template v-if="admin">');
  assert(adminOnlyStart > 0);
  const adminOnly = settingsVue.slice(adminOnlyStart, settingsVue.indexOf("</template>", adminOnlyStart));
  assert.match(adminOnly, /<TokenBudgetSettings\b/);
  assert.match(settingsVue, /defineVaporAsyncComponent\(\(\) => import\("\.\/TokenBudgetSettings\.vue"\)\)/);
  assert.match(iconVue, /\bshield:\s*"M12 /);

  assert.deepEqual(parseRoute("/settings/token-budget"), { view: "settings", sub: "token-budget" });
  assert.equal(formatRoute({ view: "settings", sub: "token-budget" }), "/settings/token-budget");
});

test("TokenBudgetSettings UI covers status, tripped alert, manual-start confirmation modal, progress bar and budget form", () => {
  assert.match(budgetVue, /props\.api\("\/token-budget"\)/);
  assert.match(budgetVue, /props\.api\("\/token-budget", "POST", \{ dailyLimit: check\.value \}\)/);
  assert.match(budgetVue, /props\.api\("\/token-budget\/resume", "POST", \{\}\)/);

  // Live status badges & metrics
  assert.match(budgetVue, /正常 · 运行中/);
  assert.match(budgetVue, /已熔断 · 已停止调用大模型/);
  assert.match(budgetVue, /今日累计消耗/);
  assert.match(budgetVue, /本轮计入预算/);
  assert.match(budgetVue, /每日预算上限/);
  assert.match(budgetVue, /本轮剩余可用/);
  assert.match(budgetVue, /role="progressbar"/);
  assert.match(budgetVue, /:aria-valuenow=/);

  // Sticky-latch warning & manual resume confirmation dialog
  assert.match(budgetVue, /进入熔断后跨日也不会自动恢复/);
  assert.match(budgetVue, /手动启动（恢复调用大模型）/);
  assert.match(budgetVue, /role="dialog"[\s\S]*aria-modal="true"/);
  assert.match(budgetVue, /event\.key === "Escape"/);
  assert.match(budgetVue, /重新开启一轮/);
  assert.match(budgetVue, /formatBeijing/);

  // Budget configuration form, presets, validation & helper warnings
  assert.match(budgetVue, /<form class="budget-form" novalidate @submit\.prevent="save">/);
  assert.match(budgetVue, /step="1"/);
  assert.doesNotMatch(budgetVue, /step="1000"/);
  assert.match(budgetVue, /不限制（关闭每日 Token 预算熔断）/);
  assert.match(budgetVue, /formatTokenCountChinese/);
  assert.match(budgetVue, /validateDailyTokenLimit/);
  assert.match(budgetVue, /100 万/);
  assert.match(budgetVue, /500 万/);
  assert.match(budgetVue, /1,000 万/);
  assert.match(budgetVue, /5,000 万/);
  assert.match(budgetVue, /修改预算上限不会自动解除已触发的熔断/);
  assert.match(budgetVue, /请输入正整数 Token 预算上限，或勾选「不限制」/);

  // Shared validator sanity check aligned with UI bounds
  assert.deepEqual(validateDailyTokenLimit(null), { ok: true, value: null });
  assert.deepEqual(validateDailyTokenLimit(TOKEN_BUDGET_MIN_DAILY), { ok: true, value: TOKEN_BUDGET_MIN_DAILY });
  assert.deepEqual(validateDailyTokenLimit(TOKEN_BUDGET_MAX_DAILY), { ok: true, value: TOKEN_BUDGET_MAX_DAILY });
  assert.equal(validateDailyTokenLimit(0).ok, false);
  assert.equal(validateDailyTokenLimit(-10).ok, false);
  assert.equal(validateDailyTokenLimit(1.5).ok, false);
  assert.equal(formatTokenCountChinese(5_000_000), "500 万");
});

test("App.vue hydrates tokenBudget, reacts to token_budget_changed SSE, and renders global tripped banner", () => {
  assert.match(appVue, /tokenBudget = ref\(null\)/);
  assert.match(appVue, /b\.tokenBudget !== undefined/);
  assert.match(appVue, /if \(typeof tokenBudget !== "undefined"\) tokenBudget\.value = null;/);
  assert.match(appVue, /if \(event\.type === "token_budget_changed"\)/);
  assert.match(appVue, /class="circuit-breaker-banner" role="alert"/);
  assert.match(appVue, /Token 预算已触发熔断，全站大模型调用已暂停。/);
  assert.match(appVue, /系统每日 Token 预算已达上限，大模型调用已暂停，请联系管理员手动恢复。/);
  assert.match(appVue, /前往设置 · 手动启动/);
  assert.match(appVue, /if \(sub === "token-budget" && !isAdmin\.value\)/);
  assert.match(appVue, /<SettingsView\b[^>]*:token-budget="tokenBudget"[^>]*@budget-updated="onTokenBudgetUpdated"/);
  assert.match(appVue, /<TokenStatsView\b[^>]*:token-budget="tokenBudget"[^>]*@open-budget="openAssistSettings\('token-budget'\)"/);
});

test("Chat outbox hooks and ChatMessage surface synchronous HTTP errors (e.g. HTTP 503 circuit-breaker rejection)", () => {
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
});

test("TokenBudgetSettings runtime flow: load, empty-input rejection, save limit, SSE live sync, and manual resume confirmation", async () => {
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

  let serverStatus = computeTokenBudgetStatus(
    {
      ...DEFAULT_TOKEN_BUDGET_STATE,
      dailyLimit: 5_000_000,
      tripped: true,
      trippedAt: 1_760_000_000_000,
      trippedDay: "2026-10-10",
      trippedReason: "已达到每日预算上限",
      trippedUsedTokens: 5_100_000,
      trippedLimitTokens: 5_000_000,
    },
    5_100_000,
    2,
    1_760_000_000_000,
  );

  const props = {
    summary: ref<any>({ tripped: true, trippedAt: 1_760_000_000_000, dailyLimit: 5_000_000, todayTotal: 5_100_000, effectiveUsed: 5_100_000 }),
    api: async (path: string, method = "GET", data?: any) => {
      apiCalls.push({ path, method, data });
      if (path === "/token-budget" && method === "GET") return structuredClone(serverStatus);
      if (path === "/token-budget" && method === "POST") {
        serverStatus = computeTokenBudgetStatus(
          { ...serverStatus, dailyLimit: data.dailyLimit },
          serverStatus.todayTotal,
          serverStatus.todayMissingUsage,
          1_760_000_000_000,
        );
        return structuredClone(serverStatus);
      }
      if (path === "/token-budget/resume" && method === "POST") {
        const baselineReset = serverStatus.dailyLimit !== null && serverStatus.todayTotal >= serverStatus.dailyLimit;
        serverStatus = computeTokenBudgetStatus(
          {
            ...serverStatus,
            tripped: false,
            trippedAt: null,
            trippedDay: null,
            trippedReason: null,
            trippedUsedTokens: null,
            trippedLimitTokens: null,
            resumeDay: baselineReset ? serverStatus.dayKey : null,
            resumeOffset: baselineReset ? serverStatus.todayTotal : 0,
            resumedAt: 1_760_000_100_000,
            resumedBy: "admin",
          },
          serverStatus.todayTotal,
          serverStatus.todayMissingUsage,
          1_760_000_100_000,
        );
        return { ...structuredClone(serverStatus), baselineReset };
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
    formatTokenCountChinese,
    validateDailyTokenLimit,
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
    `${body}\n({ status, unlimited, limitInput, dirty, formError, tripped, confirmResumeOpen, willResetBaselineOnResume, draftPreview, load, save, applyPreset, openResumeConfirm, closeResumeConfirm, confirmResume, onToggleUnlimited, onModalKeydown })`,
    ctx,
  );

  // Initial mount loads live state from GET /token-budget
  mountedCb!();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(apiCalls[0].path, "/token-budget");
  assert.equal(apiCalls[0].method, "GET");
  assert.equal(exposed.tripped.value, true);
  assert.equal(exposed.unlimited.value, false);
  assert.equal(exposed.limitInput.value, "5000000");
  assert.equal(exposed.willResetBaselineOnResume.value, true);
  assert.match(exposed.draftPreview.value, /500 万/);

  // Clearing numeric input while unlimited=false must reject instead of silently saving null
  exposed.limitInput.value = "   ";
  await exposed.save();
  assert.match(exposed.formError.value, /正整数/);
  assert.equal(apiCalls.length, 1, "invalid empty draft must not call POST /token-budget");

  // Preset + save calls POST /token-budget and keeps tripped sticky
  exposed.applyPreset(10_000_000);
  await exposed.save();
  assert.equal(apiCalls.at(-1)!.path, "/token-budget");
  assert.equal(apiCalls.at(-1)!.method, "POST");
  assert.deepEqual(JSON.parse(JSON.stringify(apiCalls.at(-1)!.data)), { dailyLimit: 10_000_000 });
  assert.equal(exposed.tripped.value, true, "raising limit alone must not auto-resume");
  assert.match(events.at(-1)!.payload, /手动启动/);

  // Escape dismisses confirmation modal
  exposed.openResumeConfirm();
  assert.equal(exposed.confirmResumeOpen.value, true);
  exposed.onModalKeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(exposed.confirmResumeOpen.value, false);

  // Confirming manual resume calls POST /token-budget/resume and clears tripped state
  exposed.openResumeConfirm();
  await exposed.confirmResume();
  assert.equal(apiCalls.at(-1)!.path, "/token-budget/resume");
  assert.equal(apiCalls.at(-1)!.method, "POST");
  assert.equal(exposed.tripped.value, false);
  assert.equal(exposed.confirmResumeOpen.value, false);

  // SSE summary update while not dirty triggers quiet refresh
  const callsBeforeSse = apiCalls.length;
  serverStatus = computeTokenBudgetStatus({ ...serverStatus, tripped: true, trippedAt: 1_760_000_200_000 }, 11_000_000, 0, 1_760_000_200_000);
  props.summary.value = { tripped: true, trippedAt: 1_760_000_200_000, dailyLimit: 10_000_000, todayTotal: 11_000_000, effectiveUsed: 11_000_000 };
  await nextTick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(apiCalls.length, callsBeforeSse + 1);
  assert.equal(exposed.tripped.value, true);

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
  exposed.applyPreset(50_000_000);
  await exposed.save();
  assert.equal(exposed.status.value.dailyLimit, 50_000_000);
  releaseStaleLoad(staleSnapshot);
  await inflightLoad;
  assert.equal(exposed.status.value.dailyLimit, 50_000_000, "stale silent load must not overwrite saved dailyLimit");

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

