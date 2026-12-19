import type { Message } from "./store";
import { parseExplicitSchedule } from "./work-intake";
import { nameKey, parseMentions } from "./names";

type Member = { id: string; name: string };
export type GroupDispatch = {
  targetId: string;
  /** Original human group message, even when the immediate requester is an employee. */
  requestSeq: number;
  route: "mention" | "automatic" | "delegation" | "notification";
  mode: "read" | "answer" | "manage" | "work";
  taskId?: string;
  canDelegate?: boolean;
};

/** Only the new text counts. In particular Markdown excerpts, links, code and quoted instructions are data. */
export function requestText(text: string, keepLinks = false) {
  const plain = text.normalize("NFKC")
    .replace(/^\s*>.*$/gm, " ")
    .replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|「[^」]*」|“[^”]*”|"[^"\n]*"/g, " ")
    .trim();
  return keepLinks ? plain : plain.replace(/https?:\/\/\S+/g, " ").trim();
}

export function declinesNewTask(request: string) {
  return /(?:不要|不用|不必|无需|别|暂不)(?:再)?(?:派单|开任务|建任务|新建任务|创建任务)/.test(request);
}

/** Explicitly conversational requests stay readable even if a model tries to dispatch work.
 * The caller passes the unquoted, currently addressed request, never the proposed task. */
export function discussionOnly(request: string) {
  return /(?:^|[，,。!！?？、\s]|请|我)(?:只|仅)(?:想|是|要|需)?(?:讨论|聊聊|谈谈|听听建议|提建议|给建议)/.test(request) ||
    /^(?:请|能否|能不能|可以)?(?:给我|给|提)(?:一)?(?:点|个|些)(?:意见|建议)(?:吗|吧|呢)?[。!?\s]*$/.test(request) ||
    /(?:不要|不用|不必|无需|别|暂不)(?:再|实际|真的)?(?:执行|动手|开工)(?:了|任务)?(?:$|[，,。!！?？、\s])/.test(request);
}

export function groupIntent(message: Message) {
  if (message.role !== "user" || message.author?.kind !== "user" || !message.actorId ||
      message.author.id !== message.actorId || message.notice || message.delivery || message.progress ||
      message.stepOutput || message.tasks?.length || message.error) return "notice";
  const body = requestText(message.text || "").replace(/@(?:\{[^}]+\}|[^\s,。!?、:;]+)/g, " ").replace(/^[\s,。!?、:;]+/, "").trim();
  if (message.newTask && !body && (message.images?.length || message.files?.length)) return "work";
  if (!message.newTask && discussionOnly(body)) return "notice";
  if (!body || /^(?:公告|群公告|通知|转发|抄送|引用|进展同步|进度同步|部分交付|审批回执|建议|FYI|CC)(?:[:\s]|$)/i.test(body) ||
      /(?:仅|只是?|纯)(?:做)?(?:通知|同步|提醒|讨论|转发|分享|供参考|告知|抄送|知会|供知悉)|(?:请|供)(?:大家)?(?:知悉|知晓|参考|了解|留意|关注一下|注意查收)|^(?:建议|请(?:注意|知会|转告|转发|通知|抄送))|(?:供参考|周知|阅悉|无需回复)/.test(body) ||
      /(?:不用|无需|禁止|暂不|不要|别|不可|不必)(?:再|自动)?(?:派单|开工|执行|建单|开单|处理|行动|动手|做任务|创建任务)|(?:已完成|已交付|已提交|已处理|正在处理|进行中)[。!\s]*$/.test(body)) return "notice";
  if (/^(?:请审批|请确认收到|请问进度|请解释|解释一下|为什么|能否解释|请说明一下)|(?:测试|核验|检查|验收|任务|开发)(?:中|已结束|已通过|完成了|通过了|环境正常|一切正常)[。!\s]*$/.test(body)) return "status";
  if (/(?:进度|进展|状态|结果|东西|产物|报告|交付物|任务)(?:到底|现在)?(?:怎么样|怎样|如何|在哪[里儿]?|出来了?|好了?|到哪了?|完成了?|是什么|还有多久|呢|吗|么|[?])/.test(body) ||
      /(?:好|完[成了]?|做完|交付|搞定|弄完|结束|查到|有结果|有进展)了?(?:吗|没|没有)|(?:到哪[里儿]?了|怎么样了|还要多久|什么情况)|\b(?:status|any updates?)\b/i.test(body) ||
      /(?:问下|问一下|查下|查一下|看下|看看|查询|同步一下|汇报).{0,12}(?:进度|进展|状态|已有结果)/.test(body)) return "status";
  if (message.newTask) return "work";
  if (/(?:继续|接着|续做|恢复|补充|追加|再补|一并|接上|暂停|停止|停下|取消|接续|重试|重做|重跑|重启原|\bresume\b)/i.test(body)) return "manage";
  if (declinesNewTask(body)) return "notice";
  if (parseExplicitSchedule(body, message.at || Date.now())) return "work";
  // Require an actual request. Neither the narrator's reason nor a model's proposed instructions qualify.
  if (/(?:请(?!问)|麻烦|帮我|帮忙|负责|安排|分工|委派|交给|派给|派单|劳烦|查一下|看看|看下|跑一下|处理一下|做个|做一下)/.test(body) ||
      /(?:^|[\s,:;。]|只读|只做|只需|一起|再|给.{1,15})(?:核验|验收|核对|检查|排查|调研|调查|分析|整理|汇总|验证|修复|实现|设计|生成|编写|拆分|制作|只出|出一份|写个|写一|开发|测试|执行|创建|导出|修改|更新)/.test(body) ||
      /\b(?:please|check|build|implement|fix|create|investigate|verify|run|review|generate)\b/i.test(body)) return "work";
  return "chat";
}

export const asksForTeam = (text: string) =>
  !/(?:禁止|不要|不用|无需|不许|不得|不可).{0,6}(?:分工|协作|转交|委派|分派|指派|派单)/.test(text) &&
  /分工|分别|各自|协作|协同|配合|并行|委派|转交|指派|分派|找.+(?:一起|帮忙)|\b(?:delegate|collaborate)\b/i.test(requestText(text));

/** A closed set of legacy bulletin directives. Resolve complete names at edit time. The explicit ID setting
 * works with any prose and survives renames. Never substring-match one employee inside another name. */
export function bulletinManualOnly(bulletin: string, employees: Member[]) {
  const ids = new Set<string>();
  for (const sentence of bulletin.normalize("NFKC").split(/[\n,。;!]/)) {
    const clause = sentence.trim().replace(/^[-*•]\s*/, "");
    const prefix = /^(?:请)?(?:旁白|系统)?(?:严禁|禁止|不得|不要|不允许|不准|不可|不能)(?:旁白|系统)?自动(?:派单|派发任务|分派任务|分配任务|指派任务|分配|指派|派)(?:给|到|至)?\s*:?\s*(.+)$/u.exec(clause);
    const suffix = /^(.+?)\s*:?\s*(?:(?:严禁|禁止|不得|不要|不允许|不准|不可|不能|不参与|不接受)自动(?:派单|分配|指派|派发)|仅(?:限|允许)?(?:用户|人工)(?:明确)?(?:点名|@))(?:任务)?$/u.exec(clause);
    for (const value of (prefix?.[1] || suffix?.[1] || "").split("、")) {
      const name = value.trim().replace(/^@/, "");
      const match = employees.filter(m => name === m.id || name === "{" + m.id + "}" || nameKey(name) === nameKey(m.name));
      if (match.length === 1) ids.add(match[0].id);
    }
  }
  return [...ids];
}

/** Evaluate only the addressed clause when a message mixes separate requests and CCs. */
export function memberIntent(message: Message, people: Member[], employeeId: string) {
  const text = requestText(message.text || "");
  const mentions = parseMentions(text, people);
  const index = mentions.findIndex(m => m.id === employeeId);
  if (index < 0) return groupIntent(message);
  const hit = mentions[index];
  if (/(?:抄送|知会|通知|提醒|同步给|FYI|CC)\s*:?\s*$/i.test(text.slice(0, hit.index))) return "notice";
  const clause = text.slice(hit.index + hit.length, mentions[index + 1]?.index).trim();
  if (/^(?:公告|群公告|仅通知|抄送|转发|通知|FYI|CC)[:\s]/i.test(text)) return "notice";
  const local = groupIntent({ ...message, text: clause });
  if (mentions.length > 1 && clause && /[\p{L}\p{N}]/u.test(clause)) return local;
  return groupIntent({ ...message, text: text.slice(0, hit.index) + " " + text.slice(hit.index + hit.length) });
}
