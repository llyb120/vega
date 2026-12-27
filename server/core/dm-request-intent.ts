import { strict as assert } from "node:assert";
import type { Message } from "./store";

// Pure request classification. Checkpoints need the same destination rules as live
// dispatch, without loading the runtime, provider, or public tool catalog.
/** RFC 3986 ASCII URL characters: stops before Chinese text or full-width punctuation glued after a URL. */
const URL_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/g;

/** Only the new unquoted text counts for mention extraction, schedules and DM refusal guards. */
export function requestText(text: string, keepLinks = false) {
  return (keepLinks ? text : text.replace(URL_RE, " "))
    .normalize("NFKC")
    .replace(/^\s*>.*$/gm, " ")
    .replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|「[^」]*」|“[^”]*”|"[^"\n]*"/g, " ")
    .trim();
}

/** Private DM refusal guards (only used in non-group DM turns). */
export function declinesNewTask(request: string) {
  return /(?:不要|不用|不必|无需|别|暂不)(?:再)?(?:派单|开任务|建任务|新建任务|创建任务)/.test(request);
}

export function discussionOnly(request: string) {
  return /(?:^|[，,。!！?？、\s]|请|我)(?:只|仅)(?:想|是|要|需)?(?:讨论|聊聊|谈谈|听听建议|提建议|给建议)/.test(request) ||
    /^(?:请|能否|能不能|可以)?(?:给我|给|提)(?:一)?(?:点|个|些)(?:意见|建议)(?:吗|吧|呢)?[。!?\s]*$/.test(request) ||
    /(?:不要|不用|不必|无需|别|暂不)(?:再|实际|真的)?(?:执行|动手|开工)(?:了|任务)?(?:$|[，,。!！?？、\s])/.test(request);
}

// Only a statement from the human can override a previous assignment. Ignore
// examples, questions, quoted text, other actors, scheduled jobs and approvals.
const independent = /^(?:请|麻烦)?(?:这(?:次|个|条|项)?(?:是|算|作为|当作|属于|要|用)?|用|按|作为|当作|算|开|另开|新开|单独开|重新开)?(?:一?[个条项])?(?:独立的?|全新(?:的)?|新(?:的)?|独立新)任务(?:处理|执行|修改|改|做|来做|来改|重做|来处理|来执行|吧)?$/i;
const standalone = /^(?:请|麻烦)?(?:另开|新开|单独开|开新|新建)(?:一?个)?(?:新)?任务[。！!]*$/;
// Strict affirmative shorthand for opening fresh tasks. Do not treat a
// quoted example, a discussion or a plural noun alone as a /new command.
const pluralNew = /(?:^|[,。!;:\n])(?:请|麻烦|帮我|请帮我)?(?:同时|分别|并行)?(?:开|新开|另开|创建|新建)(?:[2-9]|[1-9]\d+|[两二三四五六七八九十多几]+)[个条项]?(?:全?新的?)?(?:独立的?)?新?任务(?=$|[,。!;:\n])/;

// requestItem is a reference to the current request, not an authorization
// or a new global business key. Older calls can still use explicit wording.
export function separateDmTasks(text: string, instructions: string, item?: string) {
  const raw = requestText(text, true);
  if (!raw || discussionOnly(raw) || declinesNewTask(raw) || /(?:不要|不用|无需|别|禁止)(?:再)?(?:分开|分别|拆|分成)/.test(raw)) return false;
  if (item) {
    assert(raw.includes(item.normalize("NFKC")) && instructions.includes(item),
      "requestItem 请引用本条用户原文和本项 instructions 都有的对象名或单号。单个任务请省略。");
    return true;
  }
  const compact = requestText(text).replace(/[ \t]/g, "");
  return pluralNew.test(compact) || /(?:分别|各自|分开|各)(?:独立)?(?:开单|建单|派单|交付|[开建](?:一?个)?新?任务)/.test(compact);
}

export function independentIntent(text: string) {
  const raw = requestText(text);
  if (!raw || /[?？]/.test(raw) || discussionOnly(raw) || declinesNewTask(raw)) return;
  if (pluralNew.test(raw.replace(/[ \t]/g, ""))) return "new";
  const parts = raw.split(/[\n，,。！!；;：:]+/).map(p=>p.replace(/\s+/g,"")).filter(Boolean);
  if (parts.some(p=>standalone.test(p))) return "new";
  if (!parts.some(p=>independent.test(p))) return;
  if (/^(?:请)?新任务[。！!]*$/.test(raw)) return "new";
  return !/https?:\/\//i.test(text) && parts.every(p=>independent.test(p) || /^(?:不要|别|不用)(?:再)?(?:挂|关联|接着|继续|续做)/.test(p)) ? "correction" : "new";
}

// Only structured, current-turn references can name a target. A URL is a
// resource; a quote may instead be material for an explicitly separate job.
export function dmDestination(m: Readonly<Message>, quoteTarget = m.quote?.taskId) {
  if(m.matterReply){const refs=[...new Set(m.taskRefs?.map(r=>r.id).filter(Boolean))];
    if(m.newTask||m.taskRefUnavailable||m.quote||m.topicTaskId||refs.length!==1||refs[0]!==m.matterReply.anchorTaskId||independentIntent(m.text||"")||separateDmTasks(m.text||"",""))return {conflict:true} as const;
    return {id:m.matterReply.anchorTaskId,explicit:true} as const;
  }
  if (m.newTask || independentIntent(m.text || "") || separateDmTasks(m.text || "", "")) return { independent:true } as const;
  const refs = [...new Set(m.taskRefs?.map(r=>r.id).filter(Boolean))];
  if (m.taskRefUnavailable || m.quote?.taskId && !quoteTarget || refs.length === 1 && quoteTarget && refs[0] !== quoteTarget) return { conflict:true } as const;
  if (refs.length>1) return {multiple:true} as const;
  const explicit = refs[0] || quoteTarget;
  return { id: explicit || m.topicTaskId, explicit:!!explicit } as const;
}
