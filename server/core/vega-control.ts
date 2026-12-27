import { createHash, randomUUID } from "node:crypto";
import { check, type User } from "./auth";
import { botAccess, getShare } from "./bot-sharing";
import type { Engine } from "./engine";
import type { Session, Message } from "./store";
import type { Tool } from "./provider";
import type { Obj } from "./util";
import { canPropose, controlSettings, type Change, type Snapshot } from "./vega-settings";

const areas = {
  bot: "名称、头像、睡眠、接管、RSI 和实验功能",
  privatePrinciples: "私有工作原则",
  principles: "公共工作原则",
  scenes: "场景模型、备用顺序、编码工具和上下文预算",
  providers: "模型服务商与可用模型",
  scheduler: "任务调度并发",
  budget: "预算与熔断",
  triggers: "触发器",
  externalMcp: "对外 MCP",
  mcp: "当前热心市民的 MCP",
  skills: "技能",
  vault: "密码本",
  sharing: "共享权限",
  memories: "记忆",
  schedule: "日程表",
  browser: "浏览器",
  tasks: "任务",
  experience: "经历",
  appearance: "界面主题",
  notifications: "浏览器通知",
  account: "账户与安全",
  workspace: "文件管理",
  resources: "设备与资源",
  usage: "用量统计",
  tutorial: "新手教学",
} as const;
export type Area = keyof typeof areas;
export type Request = { action: "list" | "read" | "propose" | "open"; area: Area; changes?: Change[]; more?: boolean };
export type ControlCard = {
  actor: string; session: string; area: Area; label: string; scope: string;
  status: "open" | "pending" | "applied" | "cancelled" | "undone";
  receipt?: string;
  expires?: number; changes?: Change[]; base?: string;
  diff?: { label: string; before: string; after: string }[];
};

export function controlTool(): Tool {
  return {
    name: "vega_control",
    description: "在私聊中查看或调整 Vega。list 列出权限范围，read 查询当前值。仅按本轮用户明确要求 propose 可逆设置，用户点击确认后生效，可在原卡片撤回。未指明原则范围先问是公共还是私有。删除、清空只告知手动入口，严禁改成停用、覆盖或拆分提交。危险操作不得用其他工具或派任务代办。全站、授权、费用、RSI 开关、睡眠、接管、外发、MCP 只能查或用 open 打开设置页。热心市民的新建、复制、重置、删除及清空数据仅说明手动操作，不调用工具。不得传密钥。",
    parameters: { type: "object", additionalProperties: false, required: ["action"], properties: {
      action: { type: "string", enum: ["list", "read", "propose", "open"] },
      area: { type: "string", enum: Object.keys(areas), description: "除 list 外必填。principles 为本人公共原则，privatePrinciples 只影响当前热心市民。" },
      more: { type: "boolean", description: "仅 propose。同一消息还有其他要求没处理完时传 true，继续处理。否则确认卡直接作为回复，不需要再解释。" },
      changes: { type: "array", minItems: 1, maxItems: 20, description: "仅 propose。只可改 read 中 writable=true 的 key/value。原则用 key=add/update/move，新增传 title 和 content，编辑传 id 和改变的字段，明确要暂停单条且还有其他启用条目才用 enabled=false，移动传 id 和 position（从 1 起）。不能删除或清空。", items: {
        type: "object", additionalProperties: false, required: ["key"], properties: {
          key: { type: "string", minLength: 1, maxLength: 120 },
          value: { anyOf: [{ type: "boolean" }, { type: "number" }, { type: "string", maxLength: 200 }, { type: "array", maxItems: 30, items: { type: "string", maxLength: 512 } }] },
          id: { type: "string", maxLength: 64 }, title: { type: "string", maxLength: 80 },
          content: { type: "string", maxLength: 8000 }, enabled: { type: "boolean" }, position: { type: "integer", minimum: 1 },
        },
      } },
    } },
  };
}

async function caller(engine: Engine, session: Session, actor: string) {
  check(actor && session.employeeId && !session.taskId && !session.groupId && !session.phaseRole && !session.readOnly &&
    actor === (session.botUserId || session.ownerId), 403, "仅支持本人私聊中的操作");
  const user = await engine.store.one("SELECT id,username,role,disabled,createdAt,lastLogin FROM web_users WHERE id=?", actor) as User | undefined;
  check(user && !user.disabled && (user.role === "admin" || user.role === "operator"), 403, "账号无操作权限");
  const employee = await engine.employee.for(session.employeeId);
  const profile = await employee.profile();
  const access = botAccess(profile, await getShare(engine.store, profile), user);
  check(access.writable && !employee.deleting && !employee.resetting && session.ownerId === profile.ownerId &&
    (access.mine ? profile.chatSession : access.member?.session) === session.id, 403, "当前私聊或共享权限已变化");
  const admin = access.mine && user.role === "admin";
  const allowed: Record<Area, boolean> = {
    bot: access.settings, privatePrinciples: access.principles, principles: access.mine,
    scenes: access.mine, providers: access.mine, scheduler: admin, budget: admin,
    triggers: access.mine, externalMcp: access.mine, mcp: access.mcp, skills: access.skills,
    vault: access.mine, sharing: access.mine, memories: access.mine, schedule: access.mine,
    account: access.mine, workspace: access.mine, resources: access.mine, usage: access.mine, notifications: true,
    browser: access.browser, tasks: true, experience: true, appearance: true, tutorial: true,
  };
  return { engine, employee, profile, user, access, admin, allowed };
}
export type ControlContext = Awaited<ReturnType<typeof caller>>;
function scope(ctx: ControlContext, area: Area) {
  if (["scheduler", "budget"].includes(area) || (ctx.admin && ["providers", "scenes"].includes(area))) return "全站 · 所有用户";
  if (area === "principles") return "我的全部热心市民";
  if (["providers", "scenes", "vault", "triggers", "externalMcp", "tutorial", "account", "workspace", "resources", "usage"].includes(area)) return "我的账号";
  if (area === "appearance" || area === "notifications") return "当前设备";
  return "热心市民 · " + ctx.profile.name;
}

function cardInfo(ctx: ControlContext, area: Area) {
  const label = area === "bot" ? "热心市民设置" : area === "scenes" ? "场景模型" : areas[area];
  return { area, label, scope: scope(ctx, area) };
}

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Approval cards issued before per-rule versions existed fingerprinted only the list. Honor those
// exact cards while an account has never advanced its revision; never accept the old shape after ABA.
function snapshotMatches(snapshot: Snapshot, expected: string | undefined, digest: (value: Snapshot) => string) {
  return digest(snapshot)===expected || ("items" in snapshot && snapshot.revision===0 && digest({items:snapshot.items})===expected);
}

export async function runVegaControl(engine: Engine, session: Session, request: Request) {
  const source = await engine.store.lastMessage(session.id, "user");
  check(source?.webControl && source.actorId && !source.group && !source.taskInput, 403, "请在 Vega 私聊中发起设置请求");
  const ctx = await caller(engine, session, source.actorId);
  const { action, area, changes } = request;
  check(action === "propose" ? changes?.length : !changes, 400, "仅 propose 需要 changes");
  check(action === "propose" || request.more === undefined, 400, "more 只用于 propose");
  if (action === "list") {
    return { value: { areas: Object.fromEntries(Object.entries(areas).filter(([key]) => ctx.allowed[key as Area])),
      editable: Object.keys(areas).filter(key => ctx.allowed[key as Area] && canPropose(key as Area, ctx.admin)),
      guidance: "仅 editable 支持提议，先 read 查看具体字段。其他设置只查询或手动修改。用户点击确认后可从同一张卡片撤回，不能代点。" } };
  }
  check(Object.hasOwn(areas, area) && ctx.allowed[area], 403, "未获授权或设置项不存在，请用 list 查看可用范围");
  const common = cardInfo(ctx, area);
  const card = { ...common, actor: ctx.user.id, session: session.id };
  if (action === "open") return { value: { ...common, status: "已在对话中提供入口" },
    vegaControl: { ...card, status: "open" } as ControlCard, topicTaskId: source.topicTaskId };
  const settings = await controlSettings(ctx, area, changes);
  if (action === "read") return { value: { ...common, canPropose: canPropose(area, ctx.admin), ...settings.view } };
  check(settings.plan, 400, "此项请用 open 在对应页面完成");
  const { diff, before } = settings.plan;
  check(diff.length, 400, "与当前设置一致，无需修改");
  return {
    value: { ...common, status: "pending", message: "已显示确认卡，尚未生效。请用户核对后点击应用，不要再次提交。" },
    vegaControl: { ...card, status: "pending", receipt: randomUUID(), expires: Date.now() + 15 * 60_000, changes, diff,
      base: fingerprint([common, before, diff]) } as ControlCard,
    topicTaskId: source.topicTaskId,
  };
}

type UndoRecord = {
  actor: string; employee: string; area: Area; receipt: string;
  before: Snapshot; expected: string;
};

/** Web-only. The caller supplies the receipt identity and decision, never the payload to commit. */
export async function decideVegaControl(engine: Engine, employeeId: string, actor: string, input: Obj) {
  const { session: key, seq, receipt, decision } = input;
  check(typeof key === "string" && Number.isSafeInteger(seq) && seq > 0 && typeof receipt === "string" &&
    !!receipt && ["apply", "cancel", "undo"].includes(decision), 400, "设置确认参数无效");
  const store = engine.store;
  const kind = "vega-control-undo:" + key;
  const status = decision === "apply" ? "applied" : decision === "undo" ? "undone" : "cancelled";
  await store.transaction(async () => {
    const session = await store.session(key);
    check(session.employeeId === employeeId, 403, "对话已切换");
    const ctx = await caller(engine, session, actor);
    const message = await store.message(key, seq);
    const card = message?.vegaControl;
    check(message?.role === "tool" && message.name === "vega_control" && !message.error && card &&
      card.actor === actor && card.session === key && card.receipt === receipt, 404, "找不到这项设置请求");
    check(Object.hasOwn(areas, card.area) && ctx.allowed[card.area] && canPropose(card.area, ctx.admin), 403, "当前没有修改权限");
    if (decision === "undo") {
      check(card.status === "applied", 409, "只有已生效且尚未撤回的变动才能撤回");
      const undo = await store.object<UndoRecord>(kind, String(seq));
      check(undo && undo.actor === actor && undo.area === card.area && undo.employee === employeeId &&
        undo.receipt === receipt, 409, "撤回记录不可用");
      const { plan } = await controlSettings(ctx, card.area, undefined, undo.before);
      check(plan && snapshotMatches(plan.before,undo.expected,fingerprint), 409, "这项设置后来又被修改过，未覆盖新内容。请前往设置查看。");
      await plan.apply();
      await store.remove(kind, String(seq));
    } else {
      check(card.status === "pending" && card.changes?.length, 409, "这项设置请求已处理");
      if (decision === "apply") {
        check(card.expires && card.expires > Date.now(), 409, "请求已过期，请重新发起");
        const { plan } = await controlSettings(ctx, card.area, card.changes);
        const common = cardInfo(ctx, card.area);
        check(plan && snapshotMatches(plan.before,card.base,s=>fingerprint([common,s,plan.diff])), 409, "设置已变化，请重新发起");
        await plan.apply();
        const undo: UndoRecord = { actor, employee: employeeId, area: card.area, receipt,
          before: plan.before, expected: fingerprint(plan.after) };
        await store.save(kind, String(seq), undo);
      }
    }
    const updated: Message = { ...message, vegaControl: { ...card, changes: undefined, base: undefined, status } };
    await store.updateControlReceipt(key, updated);
  });
  engine.emit({ type: "employee_changed", data: { employeeId } });
  return { status };
}
