import { randomUUID } from "node:crypto";
import { check } from "./auth";
import { getBotCreationSnapshot, getBotPolicy, saveBotPolicy } from "./bot-policy";
import { schedulerLimits } from "./config";
import { externalMcpControls, updateExternalMcp } from "./external-mcp";
import { skillKind } from "./skills";
import { listUserCatalogModels } from "./user-config";
import { parseTokenBudgetPatch } from "./token-budget";
import { parsePrinciples, savePrincipleItems, workPrincipleDocument } from "./work-principles";
import { principleItems, type PrincipleItem } from "../../shared/work-principles";
import { DEFAULT_SLEEP_SCHEDULE, validateSleepSchedule } from "../../shared/sleep-schedule";
import { PIXEL_AVATAR_COLORS, PIXEL_AVATAR_ROLES, parsePixelAvatar } from "../../shared/employee-avatars";
import { normalizeTokenBudgetState, TOKEN_BUDGET_SETTING_KEY } from "../../shared/token-budget";
import { BOT_POLICY_MAX_GLOBAL, BOT_POLICY_MAX_PER_USER } from "../../shared/bot-policy";
import { resolveChatContextBudget } from "../../shared/context-rules";
import type { Area, ControlContext } from "./vega-control";
import type { Obj } from "./util";

type Value = string | number | boolean | string[];
export type Change = { key: string; value?: Value; id?: string; title?: string; content?: string; enabled?: boolean; position?: number };
type Diff = { label: string; before: string; after: string };
type Settings = {
  view: Obj;
  plan?: { version: unknown; diff: Diff[]; warning?: string; apply: () => Promise<unknown> };
};
type Field = { label: string; value: Value; options?: string; valid: (value: Value) => boolean };
const toggle = (label: string, value: boolean): Field => ({ label, value, valid: v => typeof v === "boolean" });
const integer = (label: string, value: number, min: number, max: number): Field => ({
  label, value, options: `${min}–${max}`, valid: v => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max,
});
const choice = (label: string, value: string, choices: string[]): Field => ({
  label, value, options: choices.join(" / "), valid: v => typeof v === "string" && choices.includes(v),
});
const limit = (label: string, value: number | null, max: number, cost = false): Field => ({
  label, value: value ?? "off", options: "正数，off 取消上限", valid: v => v === "off" ||
    typeof v === "number" && v > 0 && v <= max && (cost || Number.isSafeInteger(v)),
});
function display(value: Value, key: string) {
  if (key === "name") return String(value);
  if (key === "avatar") {
    const pixel = parsePixelAvatar(value);
    if (pixel) return PIXEL_AVATAR_ROLES.find(r => r.id === pixel.role)?.name + " · " + PIXEL_AVATAR_COLORS.find(c => c.id === pixel.color)?.name;
  }
  if (typeof value === "boolean") return value ? "开启" : "关闭";
  if (Array.isArray(value)) return value.join(" → ") || "自动回退";
  const labels = new Map([["inherit", "继承管理员配置"], ["off", "不限"], ["all_members", "所有成员"],
    ["admins_only", "仅管理员"], ["model", "主控模型"], ["codex", "Codex CLI"], ["antigravity", "Antigravity CLI"]]);
  return typeof value === "string" ? labels.get(value) || value : String(value);
}

// Only keys in the current user's projection can enter a patch. Never forward raw tool arguments.
function fields(spec: Record<string, Field>, changes: Change[] | undefined, apply: (patch: Obj) => Promise<unknown>,
  options: { info?: Obj; version?: unknown; warning?: string; validate?: (patch: Obj) => void } = {}): Settings {
  const view = { ...options.info, fields: Object.entries(spec).map(([key, { label, value, options }]) => ({ key, label, value, options })) };
  if (!changes) return { view };
  const diff: Diff[] = [], patch = Object.create(null);
  for (const change of changes) {
    const { key, value } = change;
    check(Object.keys(change).length === 2 && value !== undefined && Object.hasOwn(spec, key)
      && !Object.hasOwn(patch, key), 400, "只能按 read 返回的 key 和 value 提交，每项一次");
    const field = spec[key];
    check(field.valid(value), 400, field.label + "取值不正确 " + (field.options || ""));
    if (JSON.stringify(value) !== JSON.stringify(field.value))
      diff.push({ label: field.label, before: display(field.value, key), after: display(value, key) });
    patch[key] = value;
  }
  options.validate?.(patch);
  return { view, plan: { version: [view.fields, options.version], diff, warning: options.warning, apply: () => apply(patch) } };
}

const describe = (item: PrincipleItem, index: number) =>
  `第 ${index + 1} 条 · ${item.title}${item.enabled ? "" : "（停用）"}\n${item.content}`;

function editPrinciples(current: PrincipleItem[], changes: Change[]) {
  let items = [...current];
  const diff: Diff[] = [];
  for (const { key, id, value, position, title, content, enabled } of changes) {
    check(value === undefined && ["add", "update", "move", "remove"].includes(key), 400, "原则操作须为 add / update / move / remove");
    const index = items.findIndex(item => item.id === id);
    const before = items[index];
    check(key === "add" ? !id : !!before, 400, "请先读取当前原则并使用对应 id，新建时无需 id");
    const editing = title !== undefined || content !== undefined || enabled !== undefined;
    check(key === "add" || (key === "update" && editing && position === undefined) ||
      (!editing && (key === "move" ? position !== undefined : key === "remove" && position === undefined)), 400, "原则操作参数不匹配");
    if (before) items.splice(index, 1);
    const at = position !== undefined ? position - 1 : before ? index : items.length;
    check(Number.isInteger(at) && at >= 0 && at <= items.length, 400, "原则位置超出范围");
    if (key !== "remove") {
      items.splice(at, 0, {
        id: before?.id || randomUUID(), title: title ?? before?.title ?? "",
        content: content ?? before?.content ?? "", enabled: enabled ?? before?.enabled ?? true,
      });
    }
    items = parsePrinciples(items);
    const oldText = before ? describe(before, index) : "无";
    const nextText = key === "remove" ? "移除" : describe(items[at], at);
    if (oldText !== nextText) diff.push({ label: ({ add: "新建", move: "移动", remove: "删除", update: "编辑" } as Obj)[key] + "原则",
      before: oldText, after: nextText });
  }
  return { items, diff };
}

async function saveBot(ctx: ControlContext, patch: Obj) {
  return ctx.employee.control({ action: "settings", ...patch }, undefined, true, undefined,
    { source: "ui_control", actorId: ctx.user.id, actorName: ctx.user.username });
}

const validName = (v: Value) => typeof v === "string" && !!v.trim() && v.trim() === v && v.length <= 80 && !/[\r\n]/.test(v);

function bot(ctx: ControlContext, changes?: Change[]) {
  const p = ctx.profile, schedule = p.sleepSchedule || DEFAULT_SLEEP_SCHEDULE;
  const clock = (label: string, value: string): Field => ({ label, value, options: "北京时间 HH:MM",
    valid: v => typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) });
  const spec: Record<string, Field> = {
    name: { label: "名称", value: p.name, options: "1–80 字", valid: validName },
    avatar: { label: "头像", value: parsePixelAvatar(p.avatar) ? p.avatar! : "当前头像",
      options: "pixel:角色ID:颜色ID", valid: v => !!parsePixelAvatar(v) },
    sleeping: toggle("立即睡眠", !!p.sleeping),
    sleepEnabled: toggle("定时睡眠", schedule.enabled),
    sleepStart: clock("睡眠开始（北京时间）", schedule.start),
    sleepEnd: clock("睡眠结束（北京时间）", schedule.end),
    idleMinutes: integer("空闲时间（分钟）", p.idleMinutes, 0, 120),
    takeoverSeconds: integer("接管时间（秒）", p.takeoverSeconds, 1, 120),
  };
  if (ctx.access.mine) {
    spec.experimentalAlignment = toggle("渐进式需求对齐", !!p.experimentalAlignment);
    spec.experimentalProgressiveQuery = toggle("渐进式查询执行", !!p.experimentalProgressiveQuery);
  }
  return fields(spec, changes, patch => saveBot(ctx, patch), {
    version: p.avatar,
    info: { roles: PIXEL_AVATAR_ROLES.map(({ id, name }) => ({ id, name })), colors: PIXEL_AVATAR_COLORS.map(({ id, name }) => ({ id, name })) },
    validate: patch => {
      if (["sleepStart", "sleepEnd", "sleepEnabled"].some(key => key in patch)) {
        const result = validateSleepSchedule({ enabled: patch.sleepEnabled ?? schedule.enabled,
          start: patch.sleepStart ?? schedule.start, end: patch.sleepEnd ?? schedule.end });
        check(result.ok, 400, result.ok ? "" : result.error);
        patch.sleepSchedule = result.value;
        delete patch.sleepStart;
        delete patch.sleepEnd;
        delete patch.sleepEnabled;
      }
    },
    warning: changes?.some(c => c.key.startsWith("sleep")) ? "睡眠期间不会自动回复，可从对话页随时叫醒。" : undefined,
  });
}

const scenes = { lightweight: "沟通与任务起步", computer: "浏览器操作", ui_polish: "UI 视觉精调",
  scheduler_main: "主执行模型", planner: "规划器", verifier: "验证器" };
async function sceneSettings(ctx: ControlContext, changes?: Change[]): Promise<Settings> {
  const { engine, user, admin } = ctx;
  const system = admin ? await engine.systemConfig() : undefined;
  const personal = !admin ? await engine.userConfigView(user.id) : undefined;
  const spec: Record<string, Field> = {};
  if (personal) {
    spec.reuseAdmin = toggle("全部复用管理员配置", personal.reuseAdmin);
    spec.inheritCodingExecutor = toggle("允许使用管理员的编码工具", !!personal.inheritCodingExecutor);
  } else spec.codingExecutor = choice("编码工具", system?.codingExecutor || "model", ["model", "codex", "antigravity"]);
  spec.chatContextBudget = { label: "对话压缩预算（Token）",
    value: personal ? personal.chatContextBudget ?? "inherit" : resolveChatContextBudget(system),
    options: "至少 16000" + (personal ? " 或 inherit" : ""),
    valid: v => (!!personal && v === "inherit") || typeof v === "number" && Number.isSafeInteger(v) && v >= 16000 };
  for (const [key, label] of Object.entries(scenes)) {
    const own = personal?.scenes[key as keyof typeof scenes];
    const rows = system?.scenes?.[key] || own?.models || [];
    spec[key] = { label, value: personal && own?.mode !== "override" ? "inherit" :
      rows.map(row => typeof row === "string" ? row : row.model),
      options: "模型 ID 数组，按主用、备用顺序" + (personal ? " 或 inherit" : ""),
      valid: v => (!!personal && v === "inherit") || (Array.isArray(v) && new Set(v).size === v.length &&
        (v.length > 0 || !["computer", "lightweight"].includes(key)) &&
        v.every(id => typeof id === "string" && !!id.trim() && id === id.trim() && (admin ? !id.startsWith("user:") : id.startsWith("user:")))),
    };
  }
  return fields(spec, changes, async patch => {
    const selected: Obj = {};
    for (const key of Object.keys(scenes)) if (key in patch) {
      const models = patch[key];
      selected[key] = system ? models : models === "inherit" ? { mode: "inherit", models: [] } : { mode: "override", models };
    }
    if (system) return engine.saveConfig({ ...system, scenes: { ...system.scenes, ...selected },
      codingExecutor: patch.codingExecutor ?? system.codingExecutor,
      chatContextBudget: patch.chatContextBudget ?? system.chatContextBudget });
    return engine.saveUserConfig(user.id, { scenes: selected, reuseAdmin: patch.reuseAdmin,
      inheritCodingExecutor: patch.inheritCodingExecutor, chatContextBudget: patch.chatContextBudget === "inherit" ? null : patch.chatContextBudget });
  }, { info: { hint: "read providers 查看可用模型 ID。开启全部复用时，个人配置不会生效。" },
    validate: patch => {
      if (personal && (patch.reuseAdmin ?? personal.reuseAdmin))
        check(Object.keys(patch).every(k => k === "reuseAdmin"), 400, "请同时提交 reuseAdmin=false 才能启用个人配置");
    } });
}

export async function controlSettings(ctx: ControlContext, area: Area, changes?: Change[]): Promise<Settings> {
  const { engine, profile, user } = ctx;
  const store = engine.store;
  switch (area) {
    case "bot": return bot(ctx, changes);
    case "newBot": {
      const { canCreate, reason, used, limit } = await getBotCreationSnapshot(store, user);
      const view = { canCreate, reason, used, limit, hint: "提供一项 key=name、value 为新名称，可另附多项 key=add、title、content 设置私有工作原则。" };
      if (!changes) return { view };
      check(canCreate, 403, "当前没有创建权限或数量已达上限");
      const names = changes.filter(c => c.key === "name"), rules = changes.filter(c => c.key === "add");
      const name = names[0]?.value;
      check(names.length === 1 && rules.length + 1 === changes.length && Object.keys(names[0]).length === 2 &&
        typeof name === "string" && validName(name), 400, view.hint);
      const { items, diff } = editPrinciples([], rules);
      diff.unshift({ label: "名称", before: "无", after: name });
      return { view, plan: { version: [used, limit], diff, warning: "新建后会使用你的公共工作原则和默认场景模型。",
        apply: async () => {
          const created = await engine.employee.create({ name, instructionItems: items }, user.id, { actor: user, mode: "create" });
          store.afterCommit(() => engine.emit({ type: "bot_policy_changed", targetUser: user.id }));
          return { id: created.id };
        } } };
    }
    case "principles":
    case "privatePrinciples": {
      const account = area === "principles";
      const current = account ? (await workPrincipleDocument(store, user.id)).items : principleItems(profile.instruction, profile.instructionItems);
      const view = { items: current, hint: "标题仅用于管理，按顺序合并已启用的正文，先公共后私有。修改或删除须按 id，移动使用 position。" };
      if (!changes) return { view };
      const { items, diff } = editPrinciples(current, changes);
      return { view, plan: { version: current, diff, apply: async () => {
        if (!account) return saveBot(ctx, { instructionItems: items, expectedInstructionItems: current });
        await savePrincipleItems(store, user.id, items, current);
        store.afterCommit(() => engine.memoryAuditor.scheduleOwnerAudit(user.id, { principlesChanged: true }));
      } } };
    }
    case "scheduler": {
      const cfg = await engine.systemConfig(), limits = schedulerLimits(cfg);
      return fields({ globalSlots: integer("全站并发上限", limits.global, 1, 64),
        perEmployeeSlots: integer("每位热心市民并发上限", limits.perEmployee, 1, 64) }, changes,
      patch => engine.saveConfig({ ...cfg, scheduler: { ...cfg.scheduler, ...patch } }));
    }
    case "budget": {
      const b = normalizeTokenBudgetState(await store.get(TOKEN_BUDGET_SETTING_KEY, {}));
      return fields({ dailyLimit: limit("每日 Token 上限", b.dailyLimit, Number.MAX_SAFE_INTEGER),
        dailyCostLimitUsd: limit("每日费用上限（美元）", b.dailyCostLimitUsd, Number.MAX_SAFE_INTEGER, true) },
      changes, async () => { /* Committed by TokenBudgetGuard.saveLimit around the receipt transaction. */ },
      { info: { tripped: b.tripped }, warning: "降低上限可能立即熔断。修改上限不会自动恢复运行。",
        validate: patch => { parseTokenBudgetPatch(Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, v === "off" ? null : v]))); } });
    }
    case "creation": {
      const policy = await getBotPolicy(store);
      return fields({ botCreatePolicy: choice("允许创建", policy.botCreatePolicy, ["all_members", "admins_only"]),
        defaultMaxBotsPerUser: limit("每人默认上限", policy.defaultMaxBotsPerUser, BOT_POLICY_MAX_PER_USER),
        globalMaxBots: limit("全站上限", policy.globalMaxBots, BOT_POLICY_MAX_GLOBAL),
        autoCreateDefaultBot: toggle("自动创建默认热心市民", policy.autoCreateDefaultBot) }, changes,
      async patch => {
        await saveBotPolicy(store, Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, v === "off" ? null : v])));
        store.afterCommit(() => engine.emit({ type: "bot_policy_changed" }));
      });
    }
    case "scenes": return sceneSettings(ctx, changes);
    case "providers": {
      const models = ctx.admin ? await engine.catalog.list(await engine.systemConfig()) : await listUserCatalogModels(store, engine.catalog, user.id);
      return { view: { models: models.filter(m => m.available && m.id).map(({ id, name, variants, supportsImages }) =>
        ({ id, name, variants, supportsImages })), hint: "在 scenes 中选择模型。新增服务商、调整接口或密钥请用 open。" } };
    }
    case "triggers":
    case "externalMcp": {
      const triggers = area === "triggers";
      const rows = triggers ? await engine.triggers.controls(user.id) :
        await externalMcpControls(store, user.id);
      return fields(Object.fromEntries(rows.map(row => [row.id, toggle(row.name, row.enabled)])), changes, async patch => {
        for (const [id, enabled] of Object.entries(patch)) {
          if (triggers) await engine.triggers.setEnabled(user.id, id, enabled);
          else await updateExternalMcp(engine, user, id, { enabled });
        }
      }, { version: rows.map(row => row.updatedAt), warning: triggers ? "启用后会按已配置的条件对外发送数据。" : "启用后，持有原令牌的客户端可再次访问已绑定的对话。" });
    }
    case "mcp": {
      const config = await store.object<Obj>("employee-capabilities", profile.id) || {};
      const mcp = config.mcp || {};
      return fields(Object.fromEntries(Object.keys(mcp).map(name => [name, toggle(name, mcp[name].enabled !== false)])), changes, async patch => {
        const next = { ...mcp };
        for (const [name, enabled] of Object.entries(patch)) next[name] = { ...next[name], enabled };
        await store.save("employee-capabilities", profile.id, { ...config, mcp: next });
        store.afterCommit(() => engine.invalidateEmployeeMcp(profile.id));
      }, { version: mcp, warning: "启用后可使用已配置的 MCP 服务及其授权。" });
    }
    case "skills": return { view: { skills: (await store.objects<Obj>(skillKind(profile.id))).map(s => s.name), hint: "用 open 进入技能管理。" } };
    default: return { view: { hint: "用 open 在对话中提供入口。敏感信息、授权和文件在对应页面处理。" } };
  }
}
