import { randomUUID } from "node:crypto";
import { check } from "./auth";
import { ended } from "./employee";
import { schedulerLimits } from "./config";
import { externalMcpControls } from "./external-mcp";
import { skillKind } from "./skills";
import { listUserCatalogModels } from "./user-config";
import { parsePrinciples, revisionOf, versionHeads, savePrincipleItems, workPrincipleDocument } from "./work-principles";
import { mergePrinciples, principleItems, samePrinciples, type PrincipleItem } from "../../shared/work-principles";
import { DEFAULT_SLEEP_SCHEDULE } from "../../shared/sleep-schedule";
import { alignmentEnabled } from "../../shared/requirement-alignment";
import { PIXEL_AVATAR_COLORS, PIXEL_AVATAR_ROLES, parsePixelAvatar } from "../../shared/employee-avatars";
import { normalizeTokenBudgetState, TOKEN_BUDGET_SETTING_KEY } from "../../shared/token-budget";
import { MIN_CHAT_CONTEXT_BUDGET, resolveChatContextBudget } from "../../shared/context-rules";
import type { Area, ControlContext } from "./vega-control";
import type { Obj } from "./util";

type Value = string | number | boolean | string[];
export type Change = { key: string; value?: Value; id?: string; title?: string; content?: string; enabled?: boolean; position?: number };
type Diff = { label: string; before: string; after: string };
// Server-only restore data. Never put snapshots of unrelated settings in a chat message.
export type Snapshot = { items: PrincipleItem[]; revision?: number; activeVersions?: [string,number][] } | { values: Change[] };
type Settings = {
  view: Obj;
  plan?: { before: Snapshot; after: Snapshot; diff: Diff[]; apply: () => Promise<unknown> };
};
// A field without a validator is display-only, including for administrators.
type Field = { label: string; value: Value; options?: string; valid?: (value: Value) => boolean };
const toggle = (label: string, value: boolean): Field => ({ label, value, valid: v => typeof v === "boolean" });
function display(value: Value, key: string) {
  if (key === "avatar") {
    const pixel = parsePixelAvatar(value);
    if (pixel) return PIXEL_AVATAR_ROLES.find(r => r.id === pixel.role)?.name + " · " + PIXEL_AVATAR_COLORS.find(c => c.id === pixel.color)?.name;
  }
  if (typeof value === "boolean") return value ? "开启" : "关闭";
  if (Array.isArray(value)) return value.join(" → ");
  if (key === "chatContextBudget" && value === "inherit") return "继承管理员配置";
  return String(value);
}

function fields(spec: Record<string, Field>, changes: Change[] | undefined, apply: (patch: Obj) => Promise<unknown>, info: Obj): Settings {
  const view = { ...info, fields: Object.entries(spec).map(([key, { label, value, options, valid }]) =>
    ({ key, label, value, options, writable: !!valid })) };
  if (!changes) return { view };
  const diff: Diff[] = [], patch = Object.create(null);
  const before: Change[] = [], after: Change[] = [];
  const seen = new Set<string>();
  for (const change of changes) {
    const { key, value } = change;
    check(Object.keys(change).length === 2 && value !== undefined && Object.hasOwn(spec, key)
      && !seen.has(key), 400, "只能按 read 返回的 key 和 value 提交，每项一次");
    seen.add(key);
    const field = spec[key];
    check(field.valid, 403, "该项仅供查看，请在设置页手动处理");
    check(field.valid(value), 400, field.label + "取值不正确 " + (field.options || ""));
    if (JSON.stringify(field.value) === JSON.stringify(value)) continue;
    diff.push({ label: field.label, before: display(field.value, key), after: display(value, key) });
    before.push({ key, value: field.value });
    after.push({ key, value });
    patch[key] = value;
  }
  return { view, plan: { before: { values: before }, after: { values: after }, diff, apply: () => apply(patch) } };
}

const describe = (item: PrincipleItem, index: number) =>
  `第 ${index + 1} 条 · ${item.title}${item.enabled ? "" : "（停用）"}\n${item.content}`;

function editPrinciples(current: PrincipleItem[], changes: Change[]) {
  let items = [...current];
  const diff: Diff[] = [];
  for (const { key, id, value, position, title, content, enabled } of changes) {
    check(value === undefined && ["add", "update", "move"].includes(key), 400, "只支持新增、编辑、暂停或移动。删除和清空必须由用户手动操作。");
    const index = items.findIndex(item => item.id === id);
    const before = items[index];
    check(key === "add" ? !id : !!before, 400, "请先读取当前原则并使用对应 id，新建时无需 id");
    const editing = title !== undefined || content !== undefined || enabled !== undefined;
    check(key === "add" || (key === "update" && editing && position === undefined) ||
      (key === "move" && !editing && position !== undefined), 400, "原则操作参数不匹配");
    if (before) items.splice(index, 1);
    const at = position !== undefined ? position - 1 : before ? index : items.length;
    check(Number.isInteger(at) && at >= 0 && at <= items.length, 400, "原则位置超出范围");
    items.splice(at, 0, {
      id: before?.id || randomUUID(), title: title ?? before?.title ?? "",
      content: content ?? before?.content ?? "", enabled: enabled ?? before?.enabled ?? true,
    });
    items = parsePrinciples(items);
    const oldText = before ? describe(before, index) : "无";
    const nextText = describe(items[at], at);
    if (oldText !== nextText) diff.push({ label: ({ add: "新建", move: "移动", update: "编辑" } as Obj)[key] + "原则",
      before: oldText, after: nextText });
  }
  const active = current.filter(item => item.enabled);
  const stillActive = new Set(items.filter(item => item.enabled).map(item => item.id));
  const paused = active.filter(item => !stillActive.has(item.id)).length;
  check(!paused || (paused === 1 && active.length > 1), 403, "批量停用或停用最后一条原则只能在设置页手动操作，不能拆分或变相清空");
  return { items, diff };
}

async function saveBot(ctx: ControlContext, patch: Obj) {
  return ctx.employee.control({ action: "settings", ...patch }, undefined, true, undefined,
    { source: "ui_control", actorId: ctx.user.id, actorName: ctx.user.username });
}

function bot(ctx: ControlContext, changes?: Change[]) {
  const p = ctx.profile, schedule = p.sleepSchedule || DEFAULT_SLEEP_SCHEDULE;
  const avatar = parsePixelAvatar(p.avatar);
  const spec: Record<string, Field> = {
    name: { label: "名称", value: p.name, options: "1–80 字", valid: v => typeof v === "string" && !!v.trim() && v.trim() === v && v.length <= 80 && !/[\r\n]/.test(v) },
    avatar: { label: "头像", value: avatar ? p.avatar! : "自定义头像", options: "pixel:角色ID:颜色ID",
      valid: avatar ? v => !!parsePixelAvatar(v) : undefined },
    sleeping: { label: "正在睡眠", value: !!p.sleeping },
    sleepEnabled: { label: "定时睡眠", value: schedule.enabled },
    sleepStart: { label: "睡眠开始（北京时间）", value: schedule.start },
    sleepEnd: { label: "睡眠结束（北京时间）", value: schedule.end },
    idleMinutes: { label: "空闲时间（分钟）", value: p.idleMinutes },
    takeoverSeconds: { label: "接管时间（秒）", value: p.takeoverSeconds },
  };
  if (ctx.access.mine) {
    spec.rsiEnabled = { label: "RSI 持续工作模式", value: !!p.rsiEnabled };
    spec.experimentalAlignment = toggle("渐进式需求对齐", alignmentEnabled(p));
  }
  return fields(spec, changes, patch => saveBot(ctx, patch), {
    hint: "睡眠可能中断任务，睡眠和接管设置请用户手动操作。只能修改 writable=true 的字段。",
    roles: PIXEL_AVATAR_ROLES.map(({ id, name }) => ({ id, name })), colors: PIXEL_AVATAR_COLORS.map(({ id, name }) => ({ id, name })),
  });
}

const scenes = { lightweight: "沟通与任务起步", computer: "浏览器操作", ui_polish: "UI 视觉精调",
  scheduler_main: "主执行模型", planner: "规划器", verifier: "验证器" };
async function sceneSettings(ctx: ControlContext, changes?: Change[]): Promise<Settings> {
  const { engine, user, admin } = ctx;
  const system = admin ? await engine.systemConfig() : undefined;
  const personal = !admin ? await engine.userConfigView(user.id) : undefined;
  const custom = personal && !personal.reuseAdmin;
  const spec: Record<string, Field> = {};
  if (personal) {
    spec.reuseAdmin = { label: "全部复用管理员配置", value: personal.reuseAdmin };
    spec.inheritCodingExecutor = { label: "允许使用管理员的编码工具", value: !!personal.inheritCodingExecutor };
  } else spec.codingExecutor = { label: "编码工具", value: system?.codingExecutor || "model" };
  spec.chatContextBudget = { label: "对话压缩预算（Token）",
    value: personal ? personal.chatContextBudget ?? "inherit" : resolveChatContextBudget(system),
    options: "至少 " + MIN_CHAT_CONTEXT_BUDGET + (personal ? " 或 inherit" : ""),
    valid: custom ? v => v === "inherit" || typeof v === "number" && Number.isSafeInteger(v) && v >= MIN_CHAT_CONTEXT_BUDGET : undefined };
  for (const [key, label] of Object.entries(scenes)) {
    const own = personal?.scenes[key as keyof typeof scenes];
    const rows = system?.scenes?.[key] || own?.models || [];
    const models = rows.map(row => typeof row === "string" ? row : row.model);
    const reorder = custom && own?.mode === "override" && models.length > 1;
    spec[key] = { label, value: personal && own?.mode !== "override" ? "inherit" : models,
      options: reorder ? "只能调整当前列表内模型的主备顺序，传完整 ID 数组" : undefined,
      valid: reorder ? v => Array.isArray(v) && new Set(v).size === v.length && v.length === models.length &&
        v.every(id => models.includes(id)) : undefined };
  }
  return fields(spec, changes, async patch => {
    const selected: Obj = {};
    for (const key of Object.keys(scenes)) if (key in patch) selected[key] = { mode: "override", models: patch[key] };
    return engine.saveUserConfig(user.id, { scenes: selected,
      chatContextBudget: patch.chatContextBudget === "inherit" ? null : patch.chatContextBudget });
  }, { hint: "仅个人自定义配置可调已有主备顺序和压缩预算。全站、切换服务商、编码工具和授权请用 open。" });
}

export function canPropose(area: Area, admin: boolean) {
  return area === "bot" || area === "privatePrinciples" || area === "principles" || (area === "scenes" && !admin);
}

export async function controlSettings(ctx: ControlContext, area: Area, changes?: Change[], restore?: Snapshot): Promise<Settings> {
  const { engine, profile, user } = ctx;
  const store = engine.store;
  const rules = area === "principles" || area === "privatePrinciples";
  if (changes || restore) check(canPropose(area, ctx.admin), 403, "此项仅供查看，请用 open 提供设置入口，由用户手动操作");
  if (restore) {
    check(("items" in restore) === rules, 409, "无法撤回这次变动");
    if ("values" in restore) changes = restore.values;
  }
  switch (area) {
    case "bot": return bot(ctx, changes);
    case "principles":
    case "privatePrinciples": {
      const account = area === "principles";
      const doc = account ? await workPrincipleDocument(store, user.id) : undefined;
      const current = doc ? doc.items : principleItems(profile.instruction, profile.instructionItems);
      const view = { items: current, ...(!account && profile.rsiEnabled && { notice: "私有正文驱动持续任务，只能手动改动。标题可编辑。" }), hint: "标题仅用于管理，按顺序合并已启用的正文，先公共后私有。编辑使用 id，移动使用 position。禁止代删、清空或将其替换成停用。不能停用最后一条、批量停用或拆分操作。" };
      if (!changes && !restore) return { view };
      const { items, diff } = restore && "items" in restore
        ? { items: parsePrinciples(restore.items), diff: [] } : editPrinciples(current, changes!);
      // A body change can stop an existing RSI plan (even while paused) or start a new one.
      // Recheck on approval and on undo. A title change does not change the effective instruction.
      if (!account && mergePrinciples(items) !== profile.instruction) {
        check(!profile.rsiEnabled && !(await ctx.employee.state({ runs: false })).tasks.some(task => task.rsi && !ended(task.status)),
          403, "私有工作原则关联了 RSI 持续工作，变更可能启动或停止任务，请在设置页手动调整");
      }
      if (account && changes && samePrinciples(current,items)) diff.length=0;
      const heads=new Map(doc?versionHeads(doc).map(v=>[v.id,v]):[]);
      const beforeVersions=current.map(r=>[r.id,heads.get(r.id)?.active??1] as [string,number]);
      const restoreVersions=restore && "items" in restore && restore.activeVersions ? new Map(restore.activeVersions) : undefined;
      const afterVersions=items.map(r=>{
        const head=heads.get(r.id), prev=current.find(v=>v.id===r.id);
        return [r.id,restoreVersions?.get(r.id) ?? (head && prev ? (prev.title===r.title && prev.content===r.content ? head.active : head.latest+1) : 1)] as [string,number];
      });
      return { view, plan: { before: { items: current, ...(doc && {revision:revisionOf(doc),activeVersions:beforeVersions}) },
        after: { items, ...(doc && {revision:revisionOf(doc)+1,activeVersions:afterVersions}) }, diff, apply: async () => {
        if (!account) return saveBot(ctx, { instructionItems: items, expectedInstructionItems: current });
        await savePrincipleItems(store, user.id, items, current, doc && revisionOf(doc), restoreVersions);
        if (mergePrinciples(items)!==mergePrinciples(current)) store.afterCommit(() => engine.memoryAuditor.scheduleOwnerAudit(user.id, { principlesChanged: true }));
      } } };
    }
    case "scenes": return sceneSettings(ctx, changes);
    case "scheduler": return { view: schedulerLimits(await engine.systemConfig()) };
    case "budget": {
      const { dailyLimit, dailyCostLimitUsd, tripped } = normalizeTokenBudgetState(await store.get(TOKEN_BUDGET_SETTING_KEY, {}));
      return { view: { dailyLimit, dailyCostLimitUsd, tripped } };
    }
    case "providers": {
      const models = ctx.admin ? await engine.catalog.list(await engine.systemConfig()) : await listUserCatalogModels(store, engine.catalog, user.id);
      return { view: { models: models.filter(m => m.available && m.id).map(({ id, name, variants, supportsImages }) =>
        ({ id, name, variants, supportsImages })), hint: "新增服务商、调整接口或密钥请用 open。" } };
    }
    case "triggers": return { view: { triggers: await engine.triggers.controls(user.id) } };
    case "externalMcp": return { view: { configs: await externalMcpControls(store, user.id) } };
    case "mcp": {
      const config = await store.object<Obj>("employee-capabilities", profile.id);
      return { view: { servers: Object.entries<Obj>(config?.mcp || {}).map(([name, entry]) => ({ name, enabled: entry.enabled !== false })) } };
    }
    case "skills": return { view: { skills: (await store.objects<Obj>(skillKind(profile.id))).map(s => s.name) } };
    default: return { view: { hint: "用 open 在对话中提供入口。敏感信息、授权和文件在对应页面处理。" } };
  }
}
