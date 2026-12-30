import { QUERY_REASONS } from "./progressive-query";
import { normalizeCompletionCoverage, FINAL_COVERAGE_LIMIT, FINAL_COVERAGE_EXCERPT_LIMIT, FINAL_COVERAGE_CLAIM_LIMIT, FINAL_PREMISE_LIMIT } from "./coverage-submission";
import browserTools from "../../shared/browser-tools.json";
import {
  ASSIST_KINDS,
  ASSIST_SETTINGS_ROUTES,
  CREDENTIAL_FIELD_TYPES,
  CREDENTIAL_FORMATS,
  CREDENTIAL_VAULT_TYPES,
} from "../../shared/task-assist";
import type { Tool } from "./provider";
import type { Obj } from "./util";
import { omittable } from "./tool-args";
import { MEMORY_CLAIM_MAX } from "./memory";
import { deliveryAnswer, DELIVERY_SUMMARY_MAX, DELIVERY_NEXT_ACTION_MAX } from "../../shared/task-delivery.js";

const revisionSpec = () => obj({
  base: str("由 readReport/readStepOutput 返回的当前精确基线", {minLength:1,maxLength:128}),
  edits: {type:"array",maxItems:32,items:obj({old:str("旧稿中唯一出现的原文片段",{minLength:1,maxLength:64000}),new:str("替换后的文字，空串表示删除",{maxLength:64000})},["old","new"])},
  dropFiles: {type:"array",maxItems:16,items:str("确认删除的旧附件名",{minLength:1,maxLength:240})},
  dropPreview: {type:"boolean",description:"明确移除旧静态预览"},
  reason: str("有意删图、删章、缩短正文、移除附件或整体重写的原因",{minLength:1,maxLength:1200}),
},["base"],"修订单份产物：优先精确编辑 old/new，其余正文及归档附件仍保留。整体替换允许说明删减理由后提交。");
const revisionReadSpec = () => obj({base:str("分页时沿用首次返回的精确基线",{minLength:1,maxLength:128}),offset:int("Unicode 字符偏移",{minimum:0})},[]);
export const TASK_QUESTION_RULE = "第一句直接问需要用户决定或补充什么，单独成段。选项、推荐和方案差异只放 options，多个问题放 fields。用户还问了原因、进展等时，必须在 question 中逐一答全，不能只提问。问句后空一行，用 Markdown 短列表，每项一行短句，不重复选项。手机首屏通常够放一个问句和两条要点。保留关键风险、上线范围与未知项。只加粗关键短语。代码、接口、版本号等技术证据留在任务记录里。示例：\n要现在切换模板吗？\n\n- 旧模板已过期。\n- 新模板通过了测试，**尚未上线**。\n";
export const TASK_SUMMARY_RULE = "第一句直接回答用户最关心的一问，单独成段。简单查询一句话就够。还有其他问题时，空一行后用 Markdown 短列表，每项一行回答一问。按手机聊天写，通常 1 至 3 句，每句约 30 字。结论只说一次，限制紧跟对应结果。只加粗关键短语或数字，不整段加粗。用日常用语，不复述排查过程。核查依据、构建号、提交哈希、字段名和代码路径只放正文或 evidence。用户明确要求的内容、格式和必交的分支名优先。示例：\n导出失败是因为**模板已过期**。\n\n- 新模板已通过测试，**尚未上线**。\n- 已导出的文件不受影响。\n";
export const STEP_OUTPUT_RULE = "只有已有可独立使用的成果，或用户明确要求单独导出、或工作原则/任务明确要求产出步骤产物时，才填写 stepOutput；一旦某步骤明确要求产出阶段性成果（如调研报告、方案、测试用例等），须在该步骤完成时立即通过 stepOutput 输出（Markdown 图文报告填 stepOutput.text，勿仅落盘成 .md 等到 task_complete 才交；代码改动方案/改动计划作为阶段产物时，若当前会话启用了规划器 consult，须先取得规划器参与的有效方案后再输出，纯调研报告与纯测试用例不因此要求规划）。同一步骤需交付多份独立产物时，每份分别调用一次 task_progress 并填写各自的 stepOutput.label；更新已有产物时，沿用该产物的 stepOutput.label，先用 readStepOutput 取精确旧稿基线并优先传 revision.edits，只改动有变化内容（系统按独立时间轴保留历史版本），勿将多份独立产物或新旧版本拼接到同一份正文中。验证类产物须有具体结论和可核对的证据（交互验收优先提供关键操作视频，静态核对可用截图、实测数据或测试输出），不只说‘已验证’。续做记录、处理范围、分支状态和排查进度等过程信息默认只写 message，省略 stepOutput；无产物要求的步骤不逐步凑数。";

/**
 * Model-facing tools are narrow, per-purpose schemas. Each one maps onto the existing internal
 * chrome / employee executors (the employee executor also owns each employee's vault), so runtime behaviour (observations, receipts, permissions,
 * suspension) stays in one place. Arguments are validated against the visible schema before any
 * side effect; the only leniency is that an optional field holding null, or an empty value that its
 * own declared lower bound rejects (0 for minimum ≥ 1, "" for minLength ≥ 1, [] for minItems ≥ 1),
 * counts as omitted.
 */
export class ArgumentError extends Error {}
const fail = (message: string): never => { throw new ArgumentError(message); };
const plain = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const typeMatches = (type: string, v: unknown) =>
  type === "integer" ? Number.isInteger(v)
  : type === "number" ? typeof v === "number" && Number.isFinite(v)
  : type === "array" ? Array.isArray(v)
  : type === "object" ? plain(v)
  : type === "null" ? v === null
  : typeof v === type;
const discriminator = (branches: Obj[]) =>
  Object.keys(branches[0]?.properties || {}).find((key) => branches.every((b) => b.properties?.[key]?.enum && b.required?.includes(key)));

export function checkArgs(schema: Obj, value: unknown, path = "参数"): any {
  if (schema.anyOf) {
    const errors: ArgumentError[] = [];
    for (const branch of schema.anyOf as Obj[])
      try { return checkArgs(branch, value, path); } catch (error) { if (!(error instanceof ArgumentError)) throw error; errors.push(error); }
    const key = discriminator(schema.anyOf);
    const choices = key ? (schema.anyOf as Obj[]).flatMap((b) => b.properties[key].enum) : [];
    if (key && plain(value)) {
      const index = (schema.anyOf as Obj[]).findIndex((b) => b.properties[key].enum.includes(value[key]));
      if (index < 0) fail(`${path}.${key} 只能是 ${choices.map((v) => JSON.stringify(v)).join(" / ")}`);
      const branch = schema.anyOf[index];
      const optional = Object.keys(branch.properties).filter((k) => !branch.required.includes(k));
      fail(`${errors[index].message}（${key}=${JSON.stringify(value[key])} 的结构：必填 ${branch.required.join("、")}${optional.length ? "；可选 " + optional.join("、") : ""}）`);
    }
    return fail(`${path} 不符合任何允许的结构${key ? `，${key} 只能是 ${choices.map((v) => JSON.stringify(v)).join(" / ")}` : ""}`);
  }
  const types: string[] = schema.type === undefined ? [] : [].concat(schema.type);
  if (types.length && !types.some((t) => typeMatches(t, value))) fail(`${path} 应为 ${types.join(" 或 ")}，收到 ${JSON.stringify(value)}`);
  if (schema.enum && !schema.enum.some((v: unknown) => v === value))
    fail(`${path} 只能是 ${schema.enum.map((v: unknown) => JSON.stringify(v)).join(" / ")}，收到 ${JSON.stringify(value)}`);
  if (typeof value === "string") {
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) fail(`${path} 至少 ${schema.minLength} 个字符`);
    if (schema.maxLength !== undefined && length > schema.maxLength) fail(`${path} 最多 ${schema.maxLength} 个字符，收到 ${length}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) fail(`${path} 格式不对：${schema.description || schema.pattern}`);
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) fail(`${path} 不能小于 ${schema.minimum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) fail(`${path} 必须大于 ${schema.exclusiveMinimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) fail(`${path} 不能大于 ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) fail(`${path} 至少 ${schema.minItems} 项`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) fail(`${path} 最多 ${schema.maxItems} 项`);
    return schema.items ? value.map((item, i) => checkArgs(schema.items, item, `${path}[${i}]`)) : value;
  }
  if (plain(value) && (schema.properties || schema.additionalProperties === false)) {
    const properties: Obj = schema.properties || {}, required: string[] = schema.required || [];
    const unknown = Object.keys(value).filter((k) => !(k in properties));
    if (unknown.length && schema.additionalProperties === false)
      fail(`${path} 不接受字段 ${unknown.join("、")}；允许：${Object.keys(properties).join("、") || "无"}`);
    const out: Obj = {};
    for (const [k, v] of Object.entries(value)) {
      if (!(k in properties)) { out[k] = v; continue; }
      if (!required.includes(k) && omittable(properties[k], v)) continue;
      out[k] = checkArgs(properties[k], v, `${path}.${k}`);
    }
    const missing = required.filter((k) => !(k in out));
    if (missing.length) fail(`${path} 缺少必填字段 ${missing.join("、")}`);
    return out;
  }
  return value;
}

// ---------- definitions ----------
const str = (description: string, extra: Obj = {}) => ({ type: "string", ...extra, ...(description ? { description } : {}) });
const int = (description: string, extra: Obj = {}) => ({ type: "integer", ...extra, ...(description ? { description } : {}) });
const obj = (properties: Obj, required: string[] = [], description?: string) => ({ type: "object", properties, required, additionalProperties: false, ...(description ? { description } : {}) });
const one = (value: string) => ({ type: "string", enum: [value] });
const tool = (name: string, description: string, properties: Obj = {}, required: string[] = []): Tool => ({ name, description, parameters: obj(properties, required) });
const beijing = (description: string) => str(description + "，北京时间 YYYY-MM-DD HH:MM，须晚于现在", { minLength: 16, maxLength: 16, pattern: "^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$" });
const taskId = str("任务 ID（employee_status 的 tasks[].id）", { minLength: 1 });
const memoryId = str("记忆 ID（memory_search 返回的 id）", { minLength: 1 });
const credentialId = str("密码本条目 ID（vault_list 返回的 id）", { minLength: 1 });
const instructions = (what: string) => str(what + "，1–8000 字", { minLength: 1, maxLength: 8000 });
const delayMinutes = (what: string) => int(`${what}，从现在起多少分钟，1–10080`, { minimum: 1, maximum: 10080 });
const previewSpec = (description: string) => obj({
  dir: str("当前执行端工作区（或云端用户个人目录）内的静态前端产物目录绝对路径", { minLength: 1, maxLength: 4096 }),
  entry: str("可选：入口 HTML 相对路径，默认 index.html", { minLength: 1, maxLength: 256 }),
  title: str("可选：预览卡片显示标题，1–120 字", { minLength: 1, maxLength: 120 }),
}, ["dir"], description);
const profile = str("开局场景偏好：lightweight（默认）或 coding，推荐用英文值；也接受中文别名 轻量化（= lightweight）、编码（= coding）。主控负责实现和验证，按配置调用外部编码 CLI", { enum: ["lightweight", "coding", "轻量化", "编码"] });
const vaultUrl = str("可选：当前页面或服务地址，辅助核对使用条件；通常自动参考当前浏览器观察", { minLength: 1, maxLength: 2048 });

/** Branches of a request union, filtered to the commands visible in this context. */
function request(branches: Obj[], allowed?: string[]) {
  const visible = branches
    .map((b) => (allowed ? { ...b, properties: { ...b.properties, command: { ...b.properties.command, enum: b.properties.command.enum.filter((c: string) => allowed.includes(c)) } } } : b))
    .filter((b) => b.properties.command.enum.length);
  return { anyOf: visible };
}
const commands = (allowed: string[] | undefined, phrases: [string, string][]) =>
  phrases.filter(([command]) => !allowed || allowed.includes(command)).map(([command, text]) => `${command} ${text}`).join("；");

export const TASK_COMMANDS = ["update", "set_instructions", "set_profile", "reschedule", "cancel", "resume", "answer", "stop"];
export const MEMORY_COMMANDS = ["confirm", "merge", "keep", "archive", "restore", "feedback", "pin", "unpin", "forget"];

export type ToolContext = {
  rsiChat?: boolean;
  rsiScan?: boolean;
  /** normal: user session; chat: employee chat; task: employee task (main or computer side). */
  kind: "normal" | "chat" | "task";
  asyncCoordinator?: boolean;
  explicitReportBodyV1?: boolean;
  alignmentV1?: boolean;
  progressiveQueryV1?: boolean;
  /** Nova handoff checks are an isolated verification, not a user-facing task continuation. */
  novaVerification?: boolean;
  computer?: boolean;
  /** Group chat turn asked by someone other than the employee's owner (tasks only). */
  member?: boolean;
  /** A turn in a group chat (the bulletin decides who does the work). */
  group?: boolean;
  /** Task session: the current task's id (target of task_reschedule). */
  taskId?: string;
  /** Task session executing a recurring schedule run (Option B child or legacy recurring task). */
  recurringRun?: boolean;
  /** Task session spawned from a recurring schedule run (`spawnedFromScheduleTemplateId`). */
  recurringSpawn?: boolean;
};

export function employeeTools(ctx: ToolContext): Tool[] {
  const out: Tool[] = [];
  const task = ctx.kind === "task";
  const directReply = ctx.kind === "chat" && !ctx.group
    ? { replyOnSuccess: str("单项普通派单或 resume、answer 被接收后直接发给用户的简短回复。只写将做什么，不宣称执行结果。还有其他操作或问题时省略。", {maxLength: 500}) }
    : {};
  if (ctx.group && !task) out.push(tool("employee_task_delegate",
    "用户明确要求分工时，委派一项工作给其他群成员，仅限本条请求范围。普通 @ 只通知。不得用来替代失败的续做。",
    { targetEmployeeId: str("群成员 ID", { minLength: 1 }), instructions: instructions("分工、交付物和原始约束"),
      taskId: str("仅补充自己曾委派的任务时，必填原任务 ID", { minLength: 1, maxLength: 128 }) },
    ["targetEmployeeId", "instructions"]));
  out.push(tool("employee_status",
    "查看当前热心市民的总览：现在时间（北京时间）、工作原则、任务摘要（每条 id、status、dedupeKey、内容和结果节选、创建/计划/结束时间，最近 50 条，taskCount 是匹配总数；默认过滤已结束的周期定时子任务，保留定时模板及其 scheduleStats 和进行中子任务）、最近运行、记忆计数、可用场景。传 templateId 可列出指定定时模板的历史执行子任务。沟通会话系统提示已含活跃与近期已完成任务摘要，全新独立需求派单不必先调本工具；要查看某条任务的完整交付正文、步骤产物、共享账本、阶段结论或执行过程以直接回答用户追问时，优先用 employee_task_inspect(taskId=...)。续做、停止或修改前可用本工具核对 taskId。派单不必先查重：带 dedupeKey 的 employee_task_create 会自动去重。查记忆细节用 memory_search。",
    { taskId: str("只看这条任务的完整记录（任务 ID）；省略返回总览", { minLength: 1 }),
      templateId: str("只列该定时任务模板的历史执行子任务（传入模板的 taskId）", { minLength: 1 }),
      includeSilent: { type: "boolean", description: "仅传 templateId 时有效：true 包含静默无异常的巡检子任务，默认 false 只列有交付/失败/进行中的执行" },
      dedupeKey: str("只列这个 dedupeKey 的任务", { minLength: 1, maxLength: 200 }),
      status: str("任务过滤：all（默认）全部、active 未收尾、ended 已收尾（完成、失败、停止、取消、封存）", { enum: ["all", "active", "ended"] }),
      memoryQuery: str("私聊中可选。按关键词返回至多 4 条活跃记忆，省略不返回记忆内容", { maxLength: 2000 }) }));
  if (ctx.kind === "chat" || (task && !ctx.computer)) {
    out.push(tool("employee_task_inspect",
      "只读查看指定任务的完整交付正文、验证证据、步骤产物、任务共享账本（task_brief）、阶段专家结论（code_agent/browser_agent/ui_polish_agent）与执行会话记录；若传入定时模板 ID，自动展示定时规则、执行统计、近期子任务索引与最近一次交付正文（也可传入具体子任务 ID 查单次执行的隔离记录）。用户追问前序任务的结果、原因、细节、改动文件、报错原文或要求基于已有产物做总结/提炼/改写/对比时，先调用本工具只读查证并直接回答，不要新建任务；只有确认原任务未覆盖或需要新操作/新现场数据时，才调用 employee_task_create。",
      {
        taskId,
        section: str(
          "查看板块：annotations（分页读取最新用户批注和对应原文，复用已批注产物前必须核对）、overview（默认，返回目标、完整/首段交付正文、验证证据、步骤产物目录、共享账本与阶段专家摘要）、deliverable（按 offset/limit 分段续读完整交付正文）、evidence（完整验证证据与大纲复核）、step_output（读指定 step 或全部步骤产物全文）、brief（读任务共享账本 task_brief 全文）、phases（列出全部阶段专家结论与改文件/校验/页面证据，传 phaseSession 读单阶段详情）、search（按 query 在交付物、步骤产物、共享账本、执行会话和阶段会话中全文检索）、transcript（按 positions 或 offset/limit 读执行会话消息原文）",
          { enum: ["overview", "annotations", "deliverable", "evidence", "step_output", "brief", "phases", "search", "transcript"] },
        ),
        region: str("仅 section=annotations 可用。按图片批注给出的选区编号重读框内图像，过期时先重查批注。", { maxLength: 64 }),
        step: int("仅 section=step_output 时可选：指定步骤序号（从 1 开始）", { minimum: 1, maximum: 50 }),
        phaseSession: str("仅 section=phases 时可选：指定阶段会话 ID，读取该阶段完整结论或证据", { minLength: 1, maxLength: 200 }),
        phaseView: str("仅 section=phases 且传 phaseSession 时可选：result（默认，完整结论）或 evidence（改文件/校验/URL/截图证据）", { enum: ["result", "evidence"] }),
        query: str("仅 section=search 时必填：检索关键词（如文件名、接口名、报错词、字段名）", { minLength: 1, maxLength: 500 }),
        positions: { type: "array", minItems: 1, maxItems: 12, items: int("执行会话消息序号", { minimum: 1 }), description: "仅 section=transcript 时可选：读取指定消息序号原文（可从 search 或 overview 关键回执获取）" },
        publicationVersion: str("仅 section=deliverable：读取当前精确公开交付版本，沿用上次返回的 version；发生更新需重新定位。", {minLength:1,maxLength:200}),
        publicationCursor: str("仅 section=deliverable：沿用已发布正文分页返回的 publicationCursor；和公开版本、当前授权绑定。", {minLength:1,maxLength:320}),
        tail: {type:"boolean",description:"仅 section=deliverable 的公开版本读取：直接取最后 limit 个字符；勿与 offset 或 publicationCursor 同用。"},
        offset: int("可选：分页起始位置（annotations/deliverable/evidence/step_output/brief/phases 按字符从 0 起；transcript 按消息序号从 1 起）。公开正文以返回的 totalChars/nextOffset 为准。", { minimum: 0 }),
        limit: int("可选：分页大小（字符数上限 9500；transcript 消息条数上限 30）", { minimum: 1, maximum: 9500 }),
      },
      ["taskId"]));
  }
  {
    const createProps: Record<string, any> = {
      ...directReply,
      instructions: instructions("任务目标、范围、明确约束和可感知的交付效果，保留用户原话；不写工具名/动作名，也不擅自预设未要求的底层实现或自起服务方案"),
      title: str("可选：简短明确的任务标题（1–80 字），例如「PC&Console 指标筛选埋点 (#1120427644140165979)」，便于任务列表和 # 引用快速区分；省略时自动从指令提取", { minLength: 1, maxLength: 80 }),
      chainTitle: str("可选：整条任务链统一的需求名称（1–80 字），例如「PC情报详情页筛选器」「Compare 游戏对比改造」；建链或传入后会整体同步到该任务链所有节点，用于疆域图缩小全览显示", { minLength: 1, maxLength: 80 }),
      parentTaskId: str("可选：前置或来源任务 ID。对已完成任务做后续修改（follow_up）、对已取消/失败/停止或取消后封存的任务重做（retry）或分叉探索（fork）时传入，将新任务纳入同一任务链", { minLength: 1 }),
      relation: str("可选：与 parentTaskId 的关系：follow_up 基于已完成交付继续、retry 重做（自动挂到其父节点下作兄弟分支）、fork 分叉探索；省略时按来源状态自动推断", { enum: ["follow_up", "retry", "fork"] }),
      branchLabel: str("可选：分支短标签（1–80 字），如“改用方案B”“取消后重做”", { minLength: 1, maxLength: 80 }),
      dedupeKey: str(
        "业务唯一标识，≤200 字；同 key 已有活跃任务时不新建，已有已结束任务且未传 parentTaskId 时也不新建。传 parentTaskId 建链时可沿用原 key，仅全新重做已完成的事时用新 key",
        { minLength: 1, maxLength: 200 },
      ),
      runAt: beijing("开始时间；省略立即排队"), delayMinutes: delayMinutes("多久后开始"),
      profile,
      workKind: str("按本次最终交付目标填写（与 profile 模型无关）：实际开发/修复/构建测试/工程验收/代码审查用 coding；简单查文件、业务数据调研、撰写报告、纯 UI 视觉精调/样式微调或仅调研产出代码改动方案而不实施用 general（后者产出改动方案时仍由规划器参与，不触发代码实现验收；UI 视觉精调在阶段内自闭合）。", { enum: ["coding", "general"] }),
    };
    if (ctx.rsiScan) createProps.objective = {
      type:"object", additionalProperties:false, required:["reason","acceptance"],
      description:"目标差距、可验证效果和调度条件。只在本持续委托内有效。",
      properties:{
        reason:str("依据和价值",{minLength:1,maxLength:200}),
        acceptance:str("具体可验收结果",{minLength:1,maxLength:400}),
        priority:{type:"integer",minimum:1,maximum:3,description:"1 优先，默认 2"},
        lane:str("互斥写入的资源名称，相同名称串行",{minLength:1,maxLength:100}),
        dependsOn:{type:"array",maxItems:5,items:{type:"string",maxLength:100},description:"须先完整验收的同委托工作 id"}
      }
    };
    if (ctx.rsiScan) createProps.sharedStep = {
      type: "object", additionalProperties: false, required: ["key", "costSeconds", "etaSeconds"],
      description: "多项可共用同一昂贵操作时必填。共用完全相同的 key，分别估计各项何时就绪。仅登记意向，不会触发构建。",
      properties: {
        key: str("项目/环境/基线/操作共同标识", { minLength: 1, maxLength: 200 }),
        costSeconds: { type: "integer", minimum: 1, maximum: 86400, description: "单独执行公共操作预计耗时（秒）" },
        etaSeconds: { type: "integer", minimum: 1, maximum: 86400, description: "本项预计还需多少秒可就绪" },
      },
    };
    if (ctx.rsiChat) createProps.continuous = {
      type: "boolean", description: "仅当归属者明确委托持续找活、反复处理新事项时设为 true。以本条用户原文为范围，系统管理节奏。单次请求、讨论、指定时刻或周期的定时任务不传。",
    };
    if (ctx.kind === "chat" && !ctx.group) createProps.requestItem = str(
      "用户一条消息涉及多项时，逐项调用。只新建不同事项时填本项唯一原文短语或单号；既有事项续办与其他事项并行时，各项填用户原文中完整且唯一的独立分句，原样保留在 instructions 中，续办项传准确 parentTaskId 和 follow_up，其他新事项不传 parentTaskId；不能把同一需求的步骤或跨仓工作拆单。重试沿用。",
      { minLength: 1, maxLength: 200 },
    );
    out.push(tool("employee_task_create",
      "给当前热心市民派独立任务。instructions 写目标、授权边界和交付效果，不要照抄历史任务或旧记录里的工具名、动作名；平台已内置报告导出、文件下载与静态预览，不要把自起本地端口服务写成交付要求。追问已有结果先 employee_task_inspect，不另派单。已完成或封存任务不 resume；后续执行传 parentTaskId 和 relation 建链。dedupeKey 标识业务，派单前不必先查重。用户指定的重复周期由定时模板管理，不手动重复建单" +
        (task ? "；本任务自己的步骤写进 task_progress，不要拆成新任务。" : "。"),
      createProps, ["instructions"]));
  }
  if (!task) {
    const allowed = ctx.kind === "chat" ? TASK_COMMANDS : ["update", "set_instructions", "set_profile", "reschedule", "cancel"];
    out.push(tool("employee_task_manage",
      "管理一条指定任务（taskId），request.command 选一种：" + commands(allowed, [
        ["update", "一次改多项：instructions、title、chainTitle、profile、runAt 或 delayMinutes 中至少给一项，一起生效（任一项不合法则全部不改；内容和场景只能改尚未开始的任务；仅改 chainTitle 可整体统一任意任务链的需求名称；周期定时模板请勿用 update/reschedule 改周期或内容，修改周期请在「日程表」编辑，补充长期说明用 resume）"],
        ["set_instructions", "改尚未开始的任务内容（不适用于周期定时模板）"],
        ["set_profile", "改尚未开始的任务的开局场景偏好（不适用于周期定时模板）"],
        ["reschedule", "改普通任务或一次性定时任务的执行时间，runAt 或 delayMinutes 二选一（不可用于周期定时模板或其单次执行子任务，修改周期规则请引导用户在「日程表」编辑）"],
        ["cancel", "取消普通任务或一次性定时任务并保留记录，不交付（运行中的先 stop；暂停周期定时模板请用 stop）"],
        ["resume", "仅用于未完成任务（排队/执行/恢复/等待）的补充调整，或失败（failed）任务的断点继续（除非用户明确要求开新任务/分支）；对定时模板调用 resume 会记录长期补充（供后续周期继承）并在暂停时重新启用，同时转发给当前进行中的子任务。已完成（done）、已停止（stopped）和已取消（cancelled）的非模板任务严禁使用 resume，应改用 employee_task_create(parentTaskId=...) 建任务链。正在执行的任务把补充记在原任务上，当前工具或模型输出结束后进入同一轮，不必等整步结束。审批和封存仍受原权限约束"],
        ["answer", "回答正在等待信息的任务；审批只能用户在界面点击，不能用 answer 批准"],
        ["stop", "真正停止执行：对定时模板调用会暂停后续定时并停止当前进行中的子任务；对单次定时子任务调用仅停止本次执行、不影响模板后续定时。回执 executionStopped=true 才算已停，false 表示停止请求已发出、正在收尾"],
      ]) + "。",
      { ...directReply, taskId, request: request([
        obj({ command: one("update"), instructions: instructions("新的任务内容"), title: str("可选：新的简短任务标题（1–80 字）", { minLength: 1, maxLength: 80 }), chainTitle: str("可选：整条任务链统一的需求名称（1–80 字），会整体同步到该链全部节点", { minLength: 1, maxLength: 80 }), profile, runAt: beijing("新的执行时间"), delayMinutes: delayMinutes("多久后执行") }, ["command"]),
        obj({ command: one("set_instructions"), instructions: instructions("新的任务内容") }, ["command", "instructions"]),
        obj({ command: one("set_profile"), profile }, ["command", "profile"]),
        obj({ command: one("reschedule"), runAt: beijing("新的执行时间"), delayMinutes: delayMinutes("多久后执行") }, ["command"]),
        obj({ command: one("resume"), supplement: str("要追加给任务的补充要求，1–8000 字", { minLength: 1, maxLength: 8000 }) }, ["command"]),
        obj({ command: one("answer"), answer: str("给等待中任务的回答，1–8000 字", { minLength: 1, maxLength: 8000 }) }, ["command", "answer"]),
        obj({ command: { type: "string", enum: ["cancel", "stop"] } }, ["command"]),
      ], allowed) },
      ["taskId", "request"]));
  }
  if (task) {
    const alignment = ctx.asyncCoordinator && ctx.alignmentV1 && !ctx.computer ? {
      alignment: obj({
        goal: str("具体要改变的行为与范围，不写执行步骤", { minLength: 1, maxLength: 240 }),
        finding: str("有值得用户核对的新判断才填。用一两句说清已知现象和它对需求的含义。材料未读、仅复述或无变化时省略，不发聊天卡。", { minLength: 1, maxLength: 200 }),
        constraints: str("用户明确提出的限制和必须保留的行为", { minLength: 1, maxLength: 400 }),
        assumptions: str("尚未确认、可逆的假设，不作为硬条件", { minLength: 1, maxLength: 240 }),
        counterexample: str("一个表面通过但用户问题依然存在的具体反例", { minLength: 1, maxLength: 240 }),
        acceptance: str("写清在什么情况下应该看到什么结果。多项用 Markdown 短列表，每项用 **短标题** 标明对象，合计最多 2000 字", { minLength: 1, maxLength: 2000 }),
        preview: str("高成本任务最早可供判断方向的样本或预览，用 stepOutput 发出", { minLength: 1, maxLength: 160 }),
        change: str("修订时仅写选择带来的行为或范围变化，不抄用户答复。首次和无实质变化时省略", { minLength: 1, maxLength: 240 }),
      }, ["goal", "counterexample", "acceptance"], "可先登记计划，读到关键材料后再提交完整理解。只向原受众展示有新增判断的差异。不得含隐私、凭据或内部推理。"),
    } : {};
    out.push(tool("task_progress",
      "保存当前任务进度与计划（message ≤400 字；plan 1–50 步，总计 ≤8000 字，整体替换旧计划）。完整替换当前任务计划；推进时保留步骤原文、只更新状态。明确的外部等待或确认用 gate 和 dependsOn 建模。stepOutput 仅用于需要单独导出的成果。不结束本轮；回执 outlineReviewRequired=true 时交付前逐项复核 changedSteps。",
      { ...alignment, ...(ctx.progressiveQueryV1 && ctx.asyncCoordinator && !ctx.computer ? {
        queryEffort: obj({
          effort: str("本帧核查深度；默认 auto，充分时可直接完成，不必登记 quick", { enum: ["quick", "deep"] }),
          reason: str("深查原因：用户明确要求、必达证据缺口、来源冲突、真实依赖、决策风险；quick 为 sufficient", { enum: [...QUERY_REASONS] }),
          detail: str("具体必要范围或证据缺口，不添加用户未要求的验收项", {minLength:1,maxLength:240}),
        }, ["effort","reason","detail"], "仅随当前进度记录核查深度，不改变授权、工作类型、复核或计划门禁。"),
      } : {}), ...(ctx.asyncCoordinator && !ctx.computer ? {
        association: obj({
          taskId: str("同一业务需求的前序任务 ID", {minLength:1,maxLength:128}),
          detach: {type:"boolean",description:"现场证明归属有误时传 true 解除关联并省略 taskId"},
          observation: int("当前帧的实查回执消息序号", {minimum:1}),
          reason: str("现场如何证实同一需求，仅相同链接不够", {minLength:1,maxLength:240}),
        }, ["observation","reason"], "确认同一需求时才传 taskId 关联，允许重新选择。仅调整分组，不切换执行环境或继承授权。"),
      } : {}), message: str("当前进度，1–400 字", { minLength: 1, maxLength: 400 }),
        title: str("可选：简短明确的任务标题（1–80 字），如在读取需求单/文档真实标题后补充或更新，方便任务列表与 # 引用区分", { minLength: 1, maxLength: 80 }),
        chainTitle: str("可选：整条任务链统一的需求名称（1–80 字），例如「PC情报详情页筛选器」；执行任一任务链节点时均可整体调整并同步到该链全部节点，便于地图全览展示", { minLength: 1, maxLength: 80 }),
        plan: { type: "array", minItems: 1, maxItems: 50, description: "完整计划，包括未来步骤", items: obj({
          content: str("步骤描述，1–500 字", { minLength: 1, maxLength: 500 }),
          status: str("", { enum: ["pending", "in_progress", "completed", "failed", "blocked", "cancelled"] }),
          dependsOn: { type: "array", minItems: 1, maxItems: 50, items: int("依赖的前置步骤序号（从 1 开始）", { minimum: 1, maximum: 50 }), description: "可选：本步骤依赖的前置步骤 1-based 序号列表（须无环）；前置步骤全部 completed 或 cancelled 前，本步骤不可推进为 in_progress 或 completed" },
          gate: str("可选：门禁类型；external_wait 表示需等待外部异步回应/作业结果，user_confirm 表示需用户确认/审批。存在未关闭门禁且有下游依赖步骤时，系统会拦截仓库/分支写入直至门禁满足或取消", { enum: ["external_wait", "user_confirm"] }),
        }, ["content", "status"]) },
        tellUser: { type: "boolean", description: "兼容旧请求。普通进度只更新任务，不发聊天消息。可独立使用的阶段结果用 stepOutput；需要协助或审批时按对应流程提出。" },
        readReport: revisionReadSpec(),
        readStepOutput: obj({step:int("当前计划中的步骤序号",{minimum:1,maximum:50}),label:str("已有产物名称",{minLength:1,maxLength:120}),base:str("分页时指定基线",{minLength:1,maxLength:128}),offset:int("Unicode 字符偏移",{minimum:0})},["step","label"],"只读当前任务帧的产物原稿，不能作为新证据"),
        stepOutput: obj({
          revision: revisionSpec(),
          step: int("当前完整计划中的步骤序号，从 1 开始，不是数组下标或消息编号", { minimum: 1, maximum: 50 }),
          label: str("可选：该独立产物的简短名称（1–120 字，如「详版调研报告」「详版测试用例」；写产物本身名称，不附带版本号，省略时默认取当前计划步骤描述；同一步骤有多份独立产物或后续更新同一产物时应填写并沿用同一名称）", { minLength: 1, maxLength: 120 }),
          text: str("可选：产物的完整 Markdown 正文（含站内截图的阶段报告优先用此字段，界面可直接看图并支持带图导出 HTML/PDF），不写进对话正文", { minLength: 1, maxLength: 64000 }),
          ref: int("可选：已写出的产物正文消息编号，或包含 textRef 的工具回执编号；与 text 二选一", { minimum: 1 }),
          paths: { type: "array", minItems: 1, maxItems: 16, items: str("产物文件绝对路径或当前任务 browser_video 返回的 video.url", { minLength: 1, maxLength: 4096 }), description: "可选：本步骤生成的文件（如 .zip、.xlsx、.pdf、构建包等二进制/非 Markdown 报告文件），系统读取并保存快照供用户下载；接受当前执行端工作区或云端用户 home/tmp 内的普通文件，单个不超过 25MiB、合计不超过 64MiB。含站内截图（/api/files/、/api/blobs/ 或截图文件名）的 Markdown 报告勿写成 .md 附件，改用 stepOutput.text；不要包含凭据。" },
          preview: previewSpec("可选：阶段性的纯前端静态网页产物目录（含入口 HTML 与相对路径静态资源），系统快照托管为鉴权沙盒预览地址供已登录用户新窗口打开；仅作中间产物，最终主交付须在 task_complete.preview 提交，勿用无登录态浏览器猜测域名访问"),
        }, ["step"], `${STEP_OUTPUT_RULE} 明确填写 text、paths、preview 或正文 ref；系统单独展示并允许导出/下载/预览。已交付的产物不重复发送，已有最终报告覆盖的内容除非明确要求单独导出，否则省略。每任务最多 50 条。草稿、未执行或未验证项须如实说明。`) },
      ["message"]));
    out.push(tool("task_reschedule",
        "把当前任务整体改到以后再继续（例如用户要求晚点或明天再处理、要等的时间点还没到）：runAt 或 delayMinutes 二选一。任务转为延后并立即结束本轮，到时在原会话续做。只改本任务自己（仅用于普通任务或一次性定时任务，不改动模板周期）；在等已提交的外部作业结果、需要记下恢复点时用 task_wait。",
        { runAt: beijing("续做时间"), delayMinutes: delayMinutes("多久后续做") }));
    out.push(tool("task_request_approval",
      "请用户审批一项需要先确认、尚未授权或超出授权范围的不可逆或高危操作（支付、删除、未授权的对外发送、生产发布、强推/分支基线重置/删分支等高危 Git 操作、提交审批等）：request 写清是什么操作；若由运行时安全拦截（如 git_approval_required）返回了 actionId，务必一并传入 actionId 精确绑定该操作。任务挂起并立即结束本轮；批准后在原会话继续获批事项；若绑定了 actionId 被驳回，仅拒绝该高危操作并恢复原任务（改用安全替代方案，不取消整条任务），普通任务级审批被驳回则任务取消。常规开发分支的提交和普通推送，以及当前工作原则或归属用户任务/定时说明中已明确长期授权且免确认的指定发送/推送不需要审批（但常规授权绝不涵盖强推、改写分支历史/基线或删分支），不要反复调用本工具；缺信息用 task_ask_user。必须单独调用。",
      {
        request: str("先用一句话问是否批准具体操作，写清对象、范围、关键参数、风险和不可逆后果。保留知情审批所需信息，省去排查流水账。", { minLength: 1, maxLength: 8000 }),
        actionId: str("可选：运行时安全拦截（如 git_approval_required）返回的 actionId，用于精确绑定本次待审批的高危操作，1–64 字", { minLength: 1, maxLength: 64 }),
      }, ["request"]));
    out.push(tool("task_ask_user",
      "用户明确要求先问、等其选择后再继续时，即使排查已结束也用本工具提问并挂起，单个决策用 kind=choice 和 options。也用于缺凭据、OTP、扫码等必须由用户处理的阻碍。若密码本无适用凭据且需要用户提供账号密码、API 密钥/多字段应用凭据或 SSH 私钥，优先使用 kind=\"credential\" 并填写 credential（按实际所需声明单字段或多字段，系统会弹出专用加密录入框自动存入用户密码本并让你通过 vault_get 取用，切勿让用户在普通回复框粘贴明文密码）。审批用 task_request_approval；等已提交作业或澄清用 task_wait 自动休眠并定时复查，不要仅因接口回执不含下游通知送达或已读证明，或复查数次尚无回复/作业仍在进行中，就中断等待。可附选项、表单、专用凭据录入、截图或设置入口。必须单独调用。",
      {
        ...alignment,
        question: str(TASK_QUESTION_RULE, { minLength: 1, maxLength: 8000 }),
        kind: str("可选：协助类型，默认 general；需要用户录入尚未配置的账号/密钥/SSH 私钥时传 credential", { enum: [...ASSIST_KINDS] }),
        title: str("可选：协助卡片标题，1–80 字", { minLength: 1, maxLength: 80 }),
        hint: str("可选：额外操作提示或时效提醒，1–400 字", { minLength: 1, maxLength: 400 }),
        options: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          description: "可选：每项用短标签，description 只写关键差异和影响。推荐项设置 recommended=true，界面自动标注，勿在 label 重复写推荐。",
          items: obj({
            label: str("选项标题，1–120 字", { minLength: 1, maxLength: 120 }),
            value: str("可选：回传值，省略时使用 label，1–200 字", { minLength: 1, maxLength: 200 }),
            description: str("可选：选项说明，1–240 字", { minLength: 1, maxLength: 240 }),
            recommended: { type: "boolean", description: "true 表示推荐该项" },
            tone: str("可选样式", { enum: ["default", "primary", "danger"] }),
            needsDetail: { type: "boolean", description: "true 表示选此项时需补充说明" },
            partialDelivery: { type: "boolean", description: "true 表示选中此单选选项即授权按当前已有成果部分交付（放弃展示的未完成步骤），用户选中后无需再次弹确认卡；不能与 multiSelect 或 needsDetail 同用" },
            waiveSteps: { type: "array", minItems: 1, maxItems: 50, items: str("要放弃的计划步骤或大纲要求原文，1–500 字", { minLength: 1, maxLength: 500 }), description: "可选：仅在 partialDelivery=true 且需显式指定放弃哪些步骤原文时填写；省略时自动采用当前计划中的未完成步骤" },
          }, ["label"]),
        },
        multiSelect: { type: "boolean", description: "可选：options 是否允许复选，默认 false（单选）" },
        allowCustom: { type: "boolean", description: "可选：有 options/fields 时是否允许附加自由输入，默认 true" },
        fields: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          description: "可选：结构化输入表单项",
          items: obj({
            key: str("字段键，1–60 字", { minLength: 1, maxLength: 60 }),
            label: str("字段标签，1–80 字", { minLength: 1, maxLength: 80 }),
            type: str("字段类型：text/textarea/code/select/checkbox", { enum: ["text", "textarea", "code", "select", "checkbox"] }),
            placeholder: str("输入提示，1–120 字", { minLength: 1, maxLength: 120 }),
            description: str("字段说明，1–200 字", { minLength: 1, maxLength: 200 }),
            required: { type: "boolean" },
            defaultValue: { type: ["string", "boolean"] },
            options: { type: "array", minItems: 1, maxItems: 20, items: str("下拉选项", { minLength: 1, maxLength: 120 }) },
          }, ["key", "label"]),
        },
        credential: obj({
          vaultType: str("凭据类型：login（账号密码）、token（API 密钥/令牌）、ssh_key（SSH 私钥）、general（万能/多字段组合）", { enum: [...CREDENTIAL_VAULT_TYPES] }),
          name: str("建议存入密码本的凭据名称（不含密钥内容），1–100 字，例如「GitHub PAT」「OA 登录账号」", { minLength: 1, maxLength: 100 }),
          condition: str("建议的允许使用条件（写明适用系统/域名/用途与登录方式，便于后续 vault_get 自动核验通过），1–500 字", { minLength: 1, maxLength: 500 }),
          format: str("可选：多字段序列化格式，默认 auto（login 为「字段名：值」，全大写环境变量键为 POSIX KEY=VALUE，单字段 token 为原文）", { enum: [...CREDENTIAL_FORMATS] }),
          fields: {
            type: "array",
            minItems: 1,
            maxItems: 8,
            description: "可选：按实际需要动态声明 1–8 个输入字段（省略时按 vaultType 自动提供默认字段，如 login 默认账号+密码；需要额外字段如租户/企业号/AppID+AppSecret/Endpoint 时显式列出）",
            items: obj({
              key: str("字段键（CLI 环境变量形态可用大写下划线如 GITHUB_TOKEN），1–60 字", { minLength: 1, maxLength: 60 }),
              label: str("字段显示名称，1–80 字", { minLength: 1, maxLength: 80 }),
              type: str("输入控件类型：text（普通文本）、password（掩码密码/密钥）、textarea（多行文本/私钥）、select（下拉）", { enum: [...CREDENTIAL_FIELD_TYPES] }),
              placeholder: str("输入提示，1–120 字", { minLength: 1, maxLength: 120 }),
              description: str("字段说明，1–200 字", { minLength: 1, maxLength: 200 }),
              required: { type: "boolean", description: "是否必填，默认 true" },
              secret: { type: "boolean", description: "是否敏感字段（密码/密钥等）；省略时按类型与名称自动推断" },
              defaultValue: str("可选：预填非敏感默认值（如服务器地址、区域、环境），1–500 字", { minLength: 1, maxLength: 500 }),
              options: { type: "array", minItems: 1, maxItems: 20, items: str("下拉选项", { minLength: 1, maxLength: 120 }) },
            }, ["key", "label"]),
          },
        }, [], "可选：专用加密凭据录入配置（提交后自动加密写入归属用户密码本，不进入聊天记录，随后由热心市民通过 vault_get 取用）"),
        images: {
          type: "array",
          minItems: 1,
          maxItems: 4,
          description: "可选：展示给用户的二维码或页面截图（填浏览器工具返回的纯净图 url 或文件名）",
          items: obj({
            url: str("图片地址或当前任务截图文件名，1–500 字", { minLength: 1, maxLength: 500 }),
            caption: str("可选：图片说明，1–120 字", { minLength: 1, maxLength: 120 }),
            volatile: { type: "boolean", description: "true 表示有时效性（如二维码/动态验证码）" },
          }, ["url"]),
        },
        browser: obj({
          tabTag: str("标签页 tabTag，1–200 字", { minLength: 1, maxLength: 200 }),
          url: str("页面 URL，1–2048 字", { minLength: 1, maxLength: 2048 }),
          title: str("页面标题，1–200 字", { minLength: 1, maxLength: 200 }),
        }, [], "可选：关联的浏览器标签页信息，便于用户一键跳转操作"),
        quickActions: {
          type: "array",
          minItems: 1,
          maxItems: 4,
          description: "可选：一键快捷回复按钮（如「我已扫码完成」「重新截图」）",
          items: obj({
            label: str("按钮文字，1–60 字", { minLength: 1, maxLength: 60 }),
            reply: str("点击后提交的回复文本，1–500 字", { minLength: 1, maxLength: 500 }),
            tone: str("可选样式", { enum: ["primary", "default", "danger"] }),
          }, ["label", "reply"]),
        },
        externalUrl: obj({
          url: str("外部 HTTP(S) 链接，1–2048 字", { minLength: 1, maxLength: 2048 }),
          label: str("可选：按钮文案，1–80 字", { minLength: 1, maxLength: 80 }),
        }, ["url"], "可选：引导用户打开的外部授权/操作链接"),
        settingsRoute: str("可选：引导用户前往应用内设置页", { enum: [...ASSIST_SETTINGS_ROUTES] }),
        settingsLabel: str("可选：设置跳转按钮文案，1–80 字", { minLength: 1, maxLength: 80 }),
      }, ["question"]));
    out.push(tool("task_wait",
      "已提交的外部作业（构建、发布、导出等）或已发出的澄清/审批/协作请求需要等待结果时挂起当前任务：checkpoint 写作业编号或请求链接、已做的操作与回执、当前状态与检查方式（不含凭据；除非用户或工作原则明确约定了超时/截止升级条件，否则不要自行在 checkpoint 编造“复查 N 次或等待短时间无回复即升级问用户”等提前打断规则）。常规等待请省略时间参数，系统自动按阶梯退避定时复查（1→3→4→10→15→30→60 分钟，上限 60 分钟；连续无结果逐步拉长，取得进展或人工介入后重置；即使传入 delayMinutes 也会按系统退避阶梯执行）；仅在明确约定具体未来时间点（如业务截止时间或对方约定时间）时传 resumeAt（与 delayMinutes 最多填一个）。立即结束本轮并释放执行名额，到时在原会话续做，只检查原作业或回复，同一请求不要重发；复查仍无回复或外部作业仍在进行中属于正常等待态，应直接继续调用本工具沿退避阶梯自动复查，有部分回复先判断可独立继续的工作；若需向用户同步可独立使用的中间产物，用 task_progress(stepOutput) 非阻塞告知后继续等待。按渠道或接口规范（含对应的对象/通知参数）提交成功并拿到回执或读回已落库，即视为已发出，应直接用本工具休眠等待定时复查，不得仅因回执未返回“对方已收到提醒/已读”等下游送达证明，或复查数次尚无回复/作业仍在运行，就改调 task_ask_user 中断自动等待；仅当发送报错、提交结果不明或已有明确证据表明该渠道无法触达/无法触发真实提醒，或出现作业失败/被驳回、收到需交代人决策或补充的新反馈、已触及用户/工作原则明确约定的截止或升级条件时，才交由用户处理。有新疑点可发新一轮澄清并保存新回执。定时重复任务若本轮无新告警/无需交付且无需等外部异步结果，直接结束本轮即可（系统自动按周期安排下次触发），切勿调用本工具等待下一周期。" +
        "普通任务不限自动退避复查次数（达到 60 分钟上限后持续每 60 分钟复查）；没有外部结果、只是把本任务改到以后做用 task_reschedule。必须单独调用。",
      { checkpoint: str("恢复点，1–8000 字", { minLength: 1, maxLength: 8000 }), resumeAt: beijing("可选：明确约定的北京时间；常规等待请省略以使用系统退避"), delayMinutes: int("可选/兼容参数：省略或传入均由系统按 1→3→4→10→15→30→60 分钟退避安排", { minimum: 1, maximum: 10080 }), forStep: int("可选：对应的计划步骤序号（1-based，须指向 gate=\"external_wait\" 步骤）；省略且仅有一个活跃 external_wait 门禁时自动绑定", { minimum: 1, maximum: 50 }) },
      ["checkpoint"]));
    if (!ctx.computer) {
      // Browser work uses browser_agent; isolated task_relay_computer is retired.
      out.push(tool("task_complete",
        "交付并结束当前任务。若用户要求先选方案再继续，尚未收到答复时必须用 task_ask_user 挂起，不能把提问写成 summary 或 nextAction 结束任务。核对实做回执和最新要求，有计划时须先核验计划。" +
        "仅可单独调用或跟在 task_progress / memory_propose 后同拍收尾。计划重写或有 cancelled 时必填 outlineReview；outline_review_incomplete 带 outlineReviewRetry 时只补缺项。evidence 写实际结果与验证证据；summary 是发到聊天的简短结论，详细报告另写正文。" +
        (ctx.novaVerification ? "" : "正文若有实际下一步，在 nextAction 单列最关键的后续行动；没有则省略。需要用户选择才能继续当前任务时调用 task_ask_user，需授权时走 task_request_approval，不能靠交付代替。") +
        "若有交付的代码分支，最终报告正文与 summary 均须明确写明交付分支名（多仓按仓库分别列出）。步骤产物不会自动算作最终正文；deliverableRefs 可省略（自动选用尚未作为步骤产物交出的最新较长正文，含本条正文），或填正文 assistant seq（工具回执取 textRef 值）；确实无单独正文时传 []（若已有未交出正文会退回确认一次）。已有报告改稿先 task_progress.readReport 分页读取，优先 revision.edits 修改局部；如需整体重新写正文则用 deliverableRefs 指向完整新版，检查删减是否符合用户要求。成功后立即结束本轮。",
        { evidence: str("完整提交必填：实际结果与验证证据，1–8000 字。每个核查结论单列一行，写明对象、范围、实际结果，并在该行标注支持它的本轮原始回执（如 main#42）；区分预演和实做、样本和全量，不重复正文或粘贴日志。补交缺项时省略", { minLength: 1, maxLength: 8000 }),
          outlineReview: { type: "array", minItems: 1, maxItems: 100, description: "计划重写或有 cancelled 步骤时必填：逐项对照原始任务、工作原则和最新要求，并复核 task_progress/回执中的 changedSteps。每项必须二选一填写 changedStep 或 requirement（不可都省、不可同填）；若本拍刚改计划且未知 changedSteps 序号，先等 task_progress 返回或直接填 requirement 原文。带 outlineReviewRetry 补交时只填该回执缺项。", items: obj({
            requirement: str("一项用户要求、工作原则或 changedSteps 原文（与 changedStep 二选一，不可都省、不可同填）", { minLength: 1, maxLength: 500 }),
            changedStep: int("可选：引用最近回执 changedSteps 中的序号（从 1 开始，与 requirement 二选一，不可都省、不可同填），首次交付与补交均可用", { minimum: 1, maximum: 100 }),
            status: str("met 已满足 / not_applicable 条件不适用 / unmet 尚未满足", { enum: ["met", "not_applicable", "unmet"] }),
            evidence: str("实际回执、验证证据或不适用/未完成的原因", { minLength: 1, maxLength: 2000 }),
          }, ["status", "evidence"]) },
          outlineReviewRetry: str("仅补交缺项时复制最近一次 outline_review_incomplete 的同名字段；只传此字段及缺项 outlineReview，不传 evidence、summary 或 deliverableRefs", { minLength: 1, maxLength: 100 }),
          summary: str(TASK_SUMMARY_RULE + "不为字数反复改稿，无单独正文时保留完整答案。有交付的代码分支须写明分支名。" + (ctx.novaVerification ? "" : "实际下一步单列 nextAction，不重复过程和正文。"), { minLength: 1, maxLength: DELIVERY_SUMMARY_MAX }),
          ...(ctx.asyncCoordinator && !ctx.novaVerification && {coverage:{type:"array",maxItems:FINAL_COVERAGE_LIMIT,
            description:"可选：随本次交付关联已登记事项的实际报告结论和本帧已有原始回执；claim 从本次 summary 或正文逐字复制可读结论，ref/evidence 只填实际取得的成对原始编号和原文。尚无可核对来源可只填 claim。无需另开调用、不重复取证、不强制登记；宿主仅核对引用是否真实存在，不判定语义通过。",
            items:obj({id:str("核查项稳定 ID",{minLength:1,maxLength:120}),claim:str("可选：本次 summary 或正文中实际交付的完整短结论，逐字引用；未验证也可记录，不添写内容",{minLength:1,maxLength:FINAL_COVERAGE_CLAIM_LIMIT}),ref:str("可选：同本项证据原文配对的当前原始回执编号",{minLength:1,maxLength:96}),
              basedOn:{type:"array",minItems:1,maxItems:FINAL_PREMISE_LIMIT,items:str("本次其他结论的逐字完整 claim",{minLength:1,maxLength:FINAL_COVERAGE_CLAIM_LIMIT}),description:"可选：推导本条结论所用、各有直接来源的其他 claim；仅在已有材料足够时填写。"},
              evidence:str("可选：该回执的连续真实原文；与 ref 配对（短引）",{minLength:1,maxLength:FINAL_COVERAGE_EXCERPT_LIMIT}),
              requirementQuote:str("可选：新登记项对应实际派单/用户任务的原文短引；只登记已知范围，不是用户原话证明",{minLength:1,maxLength:1000}),
              outcome:str("可选：如已查仍不能确认或来源明确未披露，给出对应原文；不是判定",{enum:["observed","unconfirmed","not_disclosed"]})},["id"])}}),
          ...(!ctx.novaVerification && { nextAction: str("可选：只写一条交付后可执行的建议，不重复 summary，不在这里等用户做选择。正文已有实际行动建议时须填入：谁做什么、推荐哪种做法及关键前提；无需后续则省略，不填“无”或泛泛的继续关注。除非用户明确要求查看内部过程，否则程序检查、覆盖率和证据过程不是用户的下一步；没有真实业务行动就省略。与本轮结论和正文一致，不虚构已安排执行的动作、承诺、选择、授权或凭据。需决定才能继续当前工作时先 task_ask_user，需授权时先 task_request_approval。不含固定标题；宿主会单列加粗下一步，不因普通篇幅截断或拒绝。", { minLength: 1, maxLength: DELIVERY_NEXT_ACTION_MAX }) }),
          chainTitle: str("可选：整条任务链统一的需求名称（1–80 字），交付时可整体设定或微调并同步到该链全部节点", { minLength: 1, maxLength: 80 }),
          revision: revisionSpec(),
          ...(ctx.explicitReportBodyV1 && ctx.asyncCoordinator && !ctx.novaVerification && {reportBody:str("可选：需要独立报告时直接在本次提交完整的 Markdown 正文，无需另发消息或凑长度。与 deliverableRefs、revision.edits、outlineReviewRetry 互斥；不将核查说明当正文。",{minLength:1})}),
          deliverableRefs: { type: "array", maxItems: 20, items: { type: "integer", minimum: 1 }, description: "可选；正文 assistant 消息编号（用回执 textRef 的值）；省略则选用尚未作为步骤产物交出的最新较长正文；仅无单独最终正文时传 []" },
          files: { type: "array", minItems: 1, maxItems: 16, items: str("交付文件绝对路径或当前任务 browser_video 返回的 video.url", { minLength: 1, maxLength: 4096 }), description: "可选：最终交付给用户下载的文件列表（如压缩包、表格、PDF/DOCX、构建包等二进制/非 Markdown 报告文件），系统保存快照并在聊天和任务详情提供下载；含站内截图的 Markdown 报告应直接写进最终回复正文或阶段 stepOutput.text，勿写成 .md 附件导致下载后裂图；接受工作区或云端个人目录/临时目录内普通文件，单个 ≤25MiB、合计 ≤64MiB，勿含凭据" },
          caveats: { type: "array", minItems: 1, maxItems: 12, items: str("未验证、受限或延后项说明，1–240 字", { minLength: 1, maxLength: 240 }), description: "可选：精简列出本次交付中未验证、受环境限制或延后处理的注意事项（非空时系统将标注本次交付为部分交付）" },
          preview: previewSpec("纯前端静态网页/应用产物目录（含入口 HTML 与相对路径资源）：系统快照托管为鉴权沙盒预览并在聊天与任务详情提供「新窗口打开」。未指定外部目标主机/平台时，直接用此字段交付或发布静态网页，勿在执行环境自起常驻服务替代") }));
    }
  }
  {
    out.push(tool("memory_search",
      "按主题查询历史线索，最多 12 条。默认 active，只在管理时明确选 all、draft、conflict、archived 或 pending（草稿和冲突）。核实场景、范围与新旧，不据此推翻本轮要求。",
      { query: str("检索词；省略按相关度列出", { maxLength: 2000 }),
        status: str("", { enum: ["all", "active", "draft", "conflict", "archived", "pending"] }),
        memoryScene: str("适用场景过滤", { enum: ["chat", "coding", "computer", "any"] }) }));
    out.push(tool("memory_propose",
      `写入一条跨任务仍成立的稳定事实：claim 1–${MEMORY_CLAIM_MAX} 字符（含英文与路径计数，建议精炼；具体文件路径、分支/提交号与案例细节放 evidence 或 scope），一条一事；同场景同范围下重复内容去重。模型记录默认仅供检索，用户确认或独立核实后才按相关性提示。带 memoryId 仅能修改未确认记录。依据返回状态说明适用方式；临时进度、验证码、一次性链接和凭据不进记忆。确认、合并、归档、钉选或删除用 memory_manage。`,
      { claim: str(`稳定主张，1–${MEMORY_CLAIM_MAX} 字符（按字符含英文/路径计数；具体路径、分支/提交号等细节放 evidence/scope）`, { minLength: 1, maxLength: MEMORY_CLAIM_MAX }),
        memoryKind: str("preference 偏好、convention 约定、procedure 流程、environment 环境、person_org 人事、correction 纠错；省略时按主张内容自动推断（改写时保留原类型）", { enum: ["preference", "convention", "procedure", "environment", "person_org", "correction"] }),
        scope: str("作用域：global、项目路径或站点 host；省略时任务中为工作目录，否则 global", { maxLength: 500 }),
        memoryScene: str("适用场景。默认沿用原场景，新建时任务按当前场景，私聊原话记住用 any，其余私聊用 chat", { enum: ["chat", "coding", "computer", "any"] }),
        evidence: str("简短核实依据", { maxLength: 500 }),
        tags: { type: "array", maxItems: 8, items: str("标签，不超过 40 字", { maxLength: 40 }), description: "可选自由标签（项目、技术栈、站点等），也参与检索；也可直接写在 claim 里如 #vue，两条路径等价" },
        memoryId: str("要改写的记忆 ID；省略为新写入", { minLength: 1 }),
        pinned: { type: "boolean", description: "钉选由用户在记忆面板设置，模型写入时无效" } },
      ["claim"]));
    out.push(tool("memory_manage",
      "仅可管理未确认记忆。确认、钉选、恢复由归属用户在面板操作。request.command 说明：confirm 把草稿或冲突确认为生效（可同时改写 claim，与它冲突的其它条归档）；merge 合并 memoryIds（≥2 条，保留 keepId 或最有用的一条，其余归档）；keep 设为生效并钉选（冲突时保留双方）；archive 归档；restore 恢复为生效；feedback 记录使用反馈 signal（signal=correction 时另建一条纠错记忆，claim 写纠正后的主张，省略为“不再沿用原主张”）；pin / unpin 钉选或取消；forget 删除这一条。写入新内容用 memory_propose。",
      { request: request([
        obj({ command: one("confirm"), memoryId, claim: str(`确认时改写的主张，1–${MEMORY_CLAIM_MAX} 字符`, { minLength: 1, maxLength: MEMORY_CLAIM_MAX }) }, ["command", "memoryId"]),
        obj({ command: one("merge"), memoryIds: { type: "array", minItems: 2, maxItems: 20, items: str("", { minLength: 1 }), description: "要合并的记忆 ID" }, keepId: str("保留的主 ID", { minLength: 1 }) }, ["command", "memoryIds"]),
        obj({ command: one("feedback"), memoryId, signal: str("", { enum: ["success", "correction", "unused", "helpful", "unhelpful", "edited"] }), claim: str(`仅 signal=correction：纠正后的主张，1–${MEMORY_CLAIM_MAX} 字符`, { minLength: 1, maxLength: MEMORY_CLAIM_MAX }) }, ["command", "memoryId", "signal"]),
        obj({ command: { type: "string", enum: ["keep", "archive", "restore", "pin", "unpin", "forget"] }, memoryId }, ["command", "memoryId"]),
      ]) },
      ["request"]));
  }
  return out;
}

// Normalize once at the public task_complete boundary. The accepted snapshot,
// reviewer, partial-offer fence, version history, retry and chat all consume the
// same summary, rather than trusting text extracted from an arbitrary report.
export function completionSummary(args: Obj): string | undefined {
  if (args.nextAction == null || args.nextAction === "") return args.summary;
  if (args.outlineReviewRetry != null && args.outlineReviewRetry !== "")
    return fail("复核补交只传 outlineReviewRetry 和缺项 outlineReview；修改下一步须完整重新提交。");
  if (typeof args.nextAction !== "string" || !args.nextAction.trim() ||
      [...args.nextAction].length > DELIVERY_NEXT_ACTION_MAX || /[\x00-\x1f\x7f]/.test(args.nextAction))
    return fail("nextAction 须为非空单段文字（安全上限 " + DELIVERY_NEXT_ACTION_MAX + " 字）。");
  const action = args.nextAction.trim();
  // Providers sometimes populate optional fields with a placeholder despite the
  // description. A clear absence of follow-up is not an action.
  if (/^(?:无|无后续|不适用|无需后续(?:行动)?|n\/?a|none|no further action)[。.!！]?$/i.test(action))
    return args.summary;
  if (typeof args.summary !== "string")
    return fail("填写 nextAction 时 summary 须先直接回答问题（不能只写交付状态或表格）。");
  const paragraph = "**下一步**：" + action;
  const tail = "\n\n" + paragraph;
  const submitted = args.summary.trim();
  // Idempotency applies only to the exact same canonical suffix. Validate the
  // remaining answer; a status-only receipt followed by an action is not a lead.
  const lead = submitted.endsWith(tail) ? submitted.slice(0, -tail.length).trimEnd() : submitted;
  // Do not keep an alternate, possibly contradictory action block in the lead.
  // Only recognize an explicit line-leading label, not "下一步" in ordinary prose.
  if (/^[ \t]*(?:#{1,6}[ \t]+|[-+*][ \t]+)?(?:\*\*)?下一步(?:怎么做|行动|建议)?(?:\*\*)?[ \t]*(?:[：:]|$)/m.test(lead))
    return fail("summary 已有单独的下一步栏目；请只保留真实结论和关键限制，将唯一的后续行动放在 nextAction，避免重复或冲突。");
  if (!deliveryAnswer({ summary: lead }).answer)
    return fail("填写 nextAction 时 summary 须先直接回答问题（不能只写交付状态或表格）。");
  const summary = lead + tail;
  if ([...summary].length > DELIVERY_SUMMARY_MAX)
    return fail("summary 与 nextAction 合并后异常过长（安全上限 " + DELIVERY_SUMMARY_MAX + " 字）。完整报告放正文，保留关键答案和行动，不要重写或截断已存正文。");
  return summary;
}

// Validate the public payload before asking a planner or a verifier. The actual
// execution still checks the live tool definition and task permissions.
export function completionInputError(args: Obj): string | undefined {
  const ctx: ToolContext = { kind: "task", asyncCoordinator: true, explicitReportBodyV1: true };
  const { _after, _workKind, ...input } = args;
  const coverage=normalizeCompletionCoverage(input.coverage);
  if(coverage)input.coverage=coverage;else delete input.coverage;
  const schema = employeeTools(ctx).find(t => t.name === "task_complete")!.parameters;
  const issues: string[] = [];
  try {
    toInternal("task_complete", checkArgs(schema, input), ctx);
  } catch (err) {
    if (!(err instanceof ArgumentError)) throw err;
    issues.push(err.message);
  }
  // Report all missing rows in one turn, even when an earlier field was invalid.
  if (Array.isArray(input.outlineReview)) {
    const missing: number[] = [], ambiguous: number[] = [];
    for (const [index, item] of input.outlineReview.slice(0, 100).entries()) {
      if (typeof item?.evidence !== "string" || !item.evidence.trim()) missing.push(index);
      if ((typeof item?.requirement === "string" && !!item.requirement.trim()) === !!item?.changedStep) ambiguous.push(index);
    }
    if (missing.length) issues.push("outlineReview 缺少 evidence 的下标为 " + missing.join("、"));
    if (ambiguous.length) issues.push("outlineReview 须在 requirement 和 changedStep 中二选一，下标为 " + ambiguous.join("、"));
  }
  return issues.length ? issues.join("。") : undefined;
}

export function vaultTools(ctx: ToolContext): Tool[] {
  // Each employee reads its owner's book, limited to the entries that apply to it; a plain session has no employee and no book.
  if (ctx.kind === "normal") return [];
  return [
    tool("vault_list", "列出创建者密码本里适用于当前热心市民的条目 id、类型（login 账号密码 / token API 密钥或令牌 / ssh_key SSH 私钥 / general 万能）、名称和使用条件（不含凭据内容）。取用前先看 condition，选出唯一适用的条目。增删改由本人在「设置 → 密码本」里操作。"),
    tool("vault_get",
      "按 credentialId 取一条凭据供本轮使用：purpose 写清本次用途及为什么符合该条 condition；系统结合当前页面核对条件，不符则拒绝且不取出。凭据内容不进入对话记录，只用于当前授权操作，严禁写进回复、记忆、计划、交接或 compress 压缩摘要，也严禁在命令中拆段拼接（如 printf '%s%s'）绕过脱敏。用于命令行脚本的 API 密钥/令牌/Webhook 优先传 delivery=\"file\"，由系统在当前执行位置写入本轮专用 0600 临时文件并返回 secretFile（及检测到的 envKeys），明文不进入上下文且本轮结束自动删除。ssh_key 类型始终不返回私钥原文：系统在当前执行位置（服务端或所选客户端）写入本轮临时私钥文件，返回 keyFile 和可直接用于 git 的 GIT_SSH_COMMAND，本轮结束自动删除。",
      {
        credentialId,
        purpose: str("本次用途及为什么符合使用条件，1–8000 字", { minLength: 1, maxLength: 8000 }),
        url: vaultUrl,
        delivery: str("可选：inline（默认，仅本轮可用、不写入历史）或 file（写入本轮专用 0600 临时文件并返回 secretFile 与 envKeys，明文不进入上下文，本轮结束自动删除；命令行脚本/API 令牌/Webhook 优先用 file）", { enum: ["inline", "file"] }),
      },
      ["credentialId", "purpose"]),
  ];
}

export const BROWSER_TOOL_DEFINITIONS = browserTools as Tool[];
export const BROWSER_TOOLS = new Set(BROWSER_TOOL_DEFINITIONS.map((t) => t.name));
export const CHROME_TOOL_DEFINITIONS = BROWSER_TOOL_DEFINITIONS;
export const CHROME_TOOLS = BROWSER_TOOLS;
export const LEGACY_CHROME_TOOLS = new Set([
  "chrome_tabs", "chrome_navigate", "chrome_tab_control", "chrome_inspect",
  "chrome_screenshot", "chrome_act", "chrome_evaluate", "chrome_run",
  "chrome_connection", "chrome_downloads", "chrome_devtools",
  "chrome_experience_search", "chrome_experience_save", "chrome_experience_feedback",
]);
export const EMPLOYEE_TOOLS = new Set([
  "employee_status", "employee_task_inspect", "employee_task_create", "employee_task_manage", "employee_task_delegate",
  "task_progress", "task_reschedule", "task_request_approval", "task_ask_user", "task_wait", "task_relay_computer", "task_complete",
  "memory_search", "memory_propose", "memory_manage",
]);
export const VAULT_TOOLS = new Set(["vault_list", "vault_get"]);
/** Calls that suspend, hand off or end the turn: they must be the only call in a batch. */
export const STANDALONE_TOOLS = new Set(["rsi_propose", "rsi_checkpoint", "rsi_batch", "rsi_watch", "ask_parent", "task_request_approval", "task_ask_user", "task_wait", "task_reschedule", "task_relay_computer", "task_complete"]);

export type Internal = { tool: "chrome" | "employee"; args: Obj; target?: "task" };

/** runAt / delayMinutes → the old nextAt / nextCheckInMinutes; exactly one unless optional. */
function when(a: Obj, path: string, required = true): Obj {
  const both = a.runAt !== undefined && a.delayMinutes !== undefined, none = a.runAt === undefined && a.delayMinutes === undefined;
  if (both || (required && none)) throw new ArgumentError(`参数${path}.runAt 和 参数${path}.delayMinutes ${required ? "必须恰好填一个" : "最多填一个"}`);
  return Object.fromEntries(Object.entries({ nextAt: a.runAt, nextCheckInMinutes: a.delayMinutes }).filter(([, v]) => v !== undefined));
}

/** Map a validated public call onto the existing internal executor arguments. Fixed values cannot be overridden. */
export function toInternal(name: string, a: Obj, ctx: ToolContext): Internal {
  const chrome = (args: Obj): Internal => ({ tool: "chrome", args });
  const employee = (args: Obj, target?: Internal["target"]): Internal => ({ tool: "employee", args, ...(target ? { target } : {}) });
  const defined = (o: Obj) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
  if (ctx.member && (name.startsWith("memory_") || (name === "employee_task_manage" && !["resume", "answer", "stop"].includes(a.request?.command))))
    throw new ArgumentError("本轮非归属用户只能派单、查询、补充、续做和停止任务；长期记忆仅归属用户可用");
  if (BROWSER_TOOLS.has(name)) {
    return chrome({ operation: name, ...a });
  }
  switch (name) {

    case "employee_status": return employee(defined({ action: "list", id: a.taskId, templateId: a.templateId, includeSilent: a.includeSilent, key: a.dedupeKey, status: a.status === "all" ? undefined : a.status, query: a.memoryQuery }));
    case "employee_task_inspect":
      return employee(defined({ action: "inspect", id: a.taskId, section: a.section, region: a.region, step: a.step, phaseSession: a.phaseSession, phaseView: a.phaseView, query: a.query, positions: a.positions, offset: a.offset, limit: a.limit,publicationVersion:a.publicationVersion,publicationCursor:a.publicationCursor,tail:a.tail }), "task");
    case "employee_task_delegate":
      if (!ctx.group || ctx.kind !== "chat") throw new ArgumentError("仅群聊中可委派");
      return employee(defined({ action: "delegate", targetId: a.targetEmployeeId, text: a.instructions, id: a.taskId }));
    case "employee_task_create":
      if (ctx.recurringSpawn) throw new ArgumentError("由周期定时巡检派生的任务不能再继续派发新任务");
      if (ctx.recurringRun) {
        if (a.runAt !== undefined || a.delayMinutes !== undefined)
          throw new ArgumentError("周期定时执行中派发独立任务不允许传 runAt 或 delayMinutes；定时节奏由模板系统调度控制");
        if (typeof a.dedupeKey !== "string" || !a.dedupeKey.trim())
          throw new ArgumentError("周期定时执行中派发独立任务必须提供业务唯一 dedupeKey");
      }
      return employee(defined({ action: "add", kind: "todo", text: a.instructions, continuous: a.continuous, objective: ctx.rsiScan ? a.objective : undefined, sharedStep: ctx.rsiScan ? a.sharedStep : undefined, title: a.title, chainTitle: a.chainTitle, key: a.dedupeKey, requestItem: a.requestItem, parentTaskId: a.parentTaskId, relation: a.relation, branchLabel: a.branchLabel, ...when(a, "", false), profile: a.profile, workKind: a.workKind }));
    case "employee_task_manage": {
      const r = a.request, id = a.taskId;
      switch (r.command) {
        case "update": {
          const at = r.runAt !== undefined || r.delayMinutes !== undefined ? when(r, ".request") : {};
          const fields = defined({ text: r.instructions, title: r.title, chainTitle: r.chainTitle, profile: r.profile, ...at });
          if (!Object.keys(fields).length) throw new ArgumentError("参数.request 的 update 至少要改一项：instructions、title、chainTitle、profile、runAt 或 delayMinutes");
          return employee({ action: "update", id, ...fields }, "task");
        }
        case "set_instructions": return employee({ action: "update", id, text: r.instructions }, "task");
        case "set_profile": return employee({ action: "update", id, profile: r.profile }, "task");
        case "reschedule": return employee({ action: "update", id, ...when(r, ".request") }, "task");
        case "cancel": return employee({ action: "done", id }, "task");
        case "resume": return employee(defined({ action: "resume", id, text: r.supplement }), "task");
        case "answer": return employee({ action: "answer", id, text: r.answer }, "task");
        default: return employee({ action: "stop", id }, "task");
      }
    }
    case "task_progress": return employee(defined({ action: "progress", text: a.message, association:a.association, title: a.title, chainTitle: a.chainTitle, plan: a.plan, tellUser: a.tellUser, stepOutput: a.stepOutput, readReport:a.readReport, readStepOutput:a.readStepOutput, alignment: a.alignment, queryEffort: a.queryEffort }));
    case "task_reschedule":
      if (!ctx.taskId) throw new ArgumentError("task_reschedule 只能在任务会话中使用");
      if (ctx.recurringRun || ctx.recurringSpawn)
        throw new ArgumentError("周期定时执行及其派生任务不支持 task_reschedule；模板触发周期由系统调度，等待已提交外部作业请用 task_wait");
      return employee({ action: "update", id: ctx.taskId, ...when(a, "") });
    case "task_request_approval": return employee(defined({ action: "ask", text: a.request, actionId: a.actionId }));
    case "task_ask_user": {
      const assist = defined({
        kind: a.kind,
        title: a.title,
        hint: a.hint,
        options: a.options,
        multiSelect: a.multiSelect,
        allowCustom: a.allowCustom,
        fields: a.fields,
        credential: a.credential,
        images: a.images,
        browser: a.browser,
        quickActions: a.quickActions,
        externalUrl: a.externalUrl,
        settingsRoute: a.settingsRoute,
        settingsLabel: a.settingsLabel,
      });
      return employee(defined({ action: "help", text: a.question, alignment: a.alignment, ...(Object.keys(assist).length ? { assist } : {}) }));
    }
    case "task_wait": {
      if (a.resumeAt !== undefined && a.delayMinutes !== undefined) throw new ArgumentError("参数.resumeAt 和 参数.delayMinutes 最多填一个");
      return employee(defined({ action: "defer", text: a.checkpoint, nextAt: a.resumeAt, nextCheckInMinutes: a.delayMinutes, forStep: a.forStep }));
    }
    case "task_relay_computer": return employee({ action: "relay", scene: "computer", text: a.handoff });
    case "task_complete": {
      if (a.evidence === undefined && a.outlineReviewRetry === undefined) throw new ArgumentError("参数 缺少必填字段 evidence（仅补交复核缺项时可省略）");
      if (a.reportBody !== undefined && (typeof a.reportBody !== "string" || !a.reportBody.trim() || a.deliverableRefs !== undefined || a.revision?.edits !== undefined || a.outlineReviewRetry !== undefined))
        throw new ArgumentError("完整 reportBody 不能与 deliverableRefs、revision.edits 或 outlineReviewRetry 同时提交，且不能为空。");
      return employee(defined({ action: "complete", ...(a.reportBody !== undefined && {reportBody:a.reportBody}), text: a.evidence, summary: completionSummary(a), chainTitle: a.chainTitle, deliverableRef: a.deliverableRefs, outlineReview: a.outlineReview, outlineReviewRetry: a.outlineReviewRetry, revision: a.revision, files: a.files, caveats: a.caveats, preview: a.preview,
        ...(ctx.asyncCoordinator&&!ctx.novaVerification&&!a.outlineReviewRetry&&{coverage:normalizeCompletionCoverage(a.coverage)}) }));
    }
    case "memory_search": return employee(defined({ action: "memory_search", query: a.query, status: a.status, memoryScene: a.memoryScene }));
    case "memory_propose": return employee(defined({ action: "memory_propose", claim: a.claim, memoryKind: a.memoryKind, scope: a.scope, tags: a.tags, memoryScene: a.memoryScene, evidence: a.evidence, id: a.memoryId, pinned: a.pinned }));
    case "memory_manage": {
      const r = a.request;
      if (r.command === "pin" || r.command === "unpin") return employee({ action: "memory_pin", id: r.memoryId, pinned: r.command === "pin" });
      if (r.command === "forget") return employee({ action: "memory_resolve", resolveAction: "drop", id: r.memoryId });
      if (r.command === "merge") return employee(defined({ action: "memory_resolve", resolveAction: "merge", ids: r.memoryIds, keepId: r.keepId }));
      return employee(defined({ action: "memory_resolve", resolveAction: r.command, id: r.memoryId, claim: r.claim, signal: r.signal }));
    }
    case "vault_list": return employee({ action: "vault_list" });
    case "vault_get": return employee(defined({ action: "vault_get", id: a.credentialId, text: a.purpose, url: a.url, delivery: a.delivery }));
  }
  throw new ArgumentError("Unknown tool " + name);
}
