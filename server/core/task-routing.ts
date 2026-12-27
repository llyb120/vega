import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { canUseHistoryDialog } from "./bot-sharing";
import { isSuccessfulObservation } from "./agent-phase";
import { id } from "./util";
import { modelHistoryMessage, modelHistoryRows } from "./retired-task-history";
import type { Employee, EmployeeState, Task } from "./employee";
import { isTaskControlEcho, type Message, type Session, type Store } from "./store";
import { declinesNewTask, discussionOnly, requestText } from "./group-dispatch";

// The model and its tools must agree on the request even if a control echo
// was appended while the provider was running. Keep the common indexed read.
export async function latestUserInput(store: Store, key: string, retired: boolean) {
  if (!retired) {
    const last = await store.lastMessage(key, "user");
    if (!last || (!last.backgroundReceipt && !isTaskControlEcho(last))) return last;
  }
  const { rows } = await (retired ? modelHistoryRows(store, key) : store.sharedMessages(key));
  const input = rows.findLast(m => m.newSession || (m.role === "user" && !m.backgroundReceipt && !isTaskControlEcho(m)));
  return input?.newSession ? undefined : input;
}

function taskLinks(text: string) {
  const links = new Set<string>();
  for (const raw of text.match(/https?:\/\/[^\s<>"'`]+/gi) || []) {
    try {
      const url = new URL(raw.replace(/[),.;，。；）》\]}]+$/u, ""));
      const path = url.pathname.replace(/\/+$/, "") || "/";
      links.add(url.origin + path + url.search);
      // Entity IDs in a path stay the same when a site adds tracking/navigation query parameters.
      if (/\/(?:\d{6,}|[0-9a-f]{8}-[0-9a-f-]{27,}|[0-9a-f]{24,})$/i.test(path)) links.add(url.origin + path);
    } catch { /* Invalid links are not task identifiers. */ }
  }
  return links;
}

export function relatedTasks(tasks: Task[], text: string, separateItems = false) {
  const tokens = new Set(text.match(/[A-Za-z0-9_:-]+/g) || []), links = taskLinks(text);
  // A different item can be a bare ticket number alongside a link. Never
  // match numbers taken from a URL against unrelated tickets.
  const ids = links.size ? (separateItems ? requestText(text).match(/\b\d{6,}\b/g) || [] : [])
    : [...tokens].filter((token) => /^\d{6,}$/.test(token));
  return tasks.filter((task) => {
    const key = typeof task.key === "string" ? task.key : "", suffix = key.includes(":") ? key.split(":").at(-1)! : "";
    if (tokens.has(task.id) || (key && tokens.has(key)) || (!links.size && suffix.length >= 6 && tokens.has(suffix))) return true;
    if (ids.length) {
      const taskTokens = new Set(task.text.match(/[A-Za-z0-9_:-]+/g) || []);
      if (ids.some((id) => taskTokens.has(id))) return true;
    }
    return links.size > 0 && [...taskLinks(task.text)].some((link) => links.has(link));
  });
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

export function dmDispatchReceipt(text: string, split?: boolean, itemKey?: string): NonNullable<Task["dmDispatch"]> {
  const digest = (s: string) => createHash("sha256").update(s.trim().replace(/\s+/g, " ")).digest("hex");
  return { body: digest(text), ...(split && { split: true, itemKey: itemKey?.trim() ? digest(itemKey) : undefined }) };
}

export function dmSourceSeq(task: Task) {
  return task.chatSourceSeqs?.[0] ?? task.chatSource?.seq;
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
  if (m.newTask || independentIntent(m.text || "") || separateDmTasks(m.text || "", "")) return { independent:true } as const;
  const refs = [...new Set(m.taskRefs?.map(r=>r.id).filter(Boolean))];
  if (m.taskRefUnavailable || m.quote?.taskId && !quoteTarget || refs.length === 1 && quoteTarget && refs[0] !== quoteTarget) return { conflict:true } as const;
  if (refs.length>1) return {multiple:true} as const;
  const explicit = refs[0] || quoteTarget;
  return { id: explicit || m.topicTaskId, explicit:!!explicit } as const;
}

// Natural continuation + an actual human-selected predecessor + the same
// resource can resume. A bare "之前", a matching URL or a new objective can't.
export function specificallyContinues(text:string) {
  const intent=requestText(text);
  return /^(?:请|麻烦)?(?:继续|接着|沿用)(?:刚才的?|上次的?|原来?的?|之前的?|这个|该)(?:任务|事项|工作|排查|调查|修改|实现|方案|报告)/.test(intent) &&
    !/(?:另[一外开]|换[个项]|新(?:的)?(?:目标|任务|事项)|这次(?:改|换|只|要))/u.test(intent);
}
export function resourceContinuation(text:string, anchor:Task|undefined) {
  return !!anchor?.continuousDelivery && specificallyContinues(text) && relatedTasks([anchor],text).length===1;
}

export function ambiguousRequest(m: Readonly<Message>) {
  if (m.newTask || m.quote || m.taskRefs?.length || m.topicTaskId || m.group) return false;
  const text = requestText(m.text || "");
  return !!(taskLinks(m.text || "").size || m.files?.length || m.images?.length || /\b\d{6,}\b/.test(text));
}

// Execution belongs to the BOT owner. Only the participant in this DM can
// supply a new request, correct it or replace a pending dispatch.
export function dmActorId(session: Session) {
  if (!session.employeeId || session.taskId || session.groupId || session.phaseRole) return;
  return session.botUserId || session.ownerId;
}

function ownInput(row: Readonly<Message>, actor: string) {
  return row.role === "user" && row.actorId === actor && !row.group && !row.backgroundReceipt &&
    !row.notice && !row.taskInput && !row.phaseWork && !row.privateResultRef && !row.delivery && !row.tasks?.length &&
    (!row.runtime || row.runtime === "steer");
}

/** A current user-authored task-panel request is a binding only when the
 * user explicitly continues that task; a sticky panel alone is not consent. */
export function continuesSelectedTopic(session:Session,message:Readonly<Message>) {
  const actor=dmActorId(session);
  return !!actor&&ownInput(message,actor)&&!!message.topicTaskId&&!!message.seq&&
    !message.progress&&!message.taskNoticeId&&specificallyContinues(message.text||"");
}

/** Only an authenticated human's affirmative continuation without a new
 * explicit target may bind to their actual previous human-selected frame. */
export function continuesPreviousConversation(session:Session,message:Readonly<Message>) {
  const actor=dmActorId(session);
  return !!actor&&ownInput(message,actor)&&!!message.seq&&!message.newTask&&!message.topicTaskId&&!message.quote&&
    !message.taskRefs?.length&&!message.taskRefUnavailable&&!message.chatClientId&&!message.progress&&!message.taskNoticeId&&
    specificallyContinues(message.text||"");
}

// A correction reuses only the user's own previous request. Never re-inject
// a retired task's instructions, its reply, an approval or quoted content.
export async function originalDmRequest(store: Store, session: Session, message: Readonly<Message>) {
  const seq = message.independentRequestSeq;
  const actor = dmActorId(session);
  if (!actor || !seq || !message.newTask || message.actorId !== actor || !message.seq || seq >= message.seq) return;
  const row = await store.message(session.id, seq);
  return row && ownInput(row, actor) && !row.quote && !row.taskRefs?.length ? row : undefined;
}

export async function prepareDmInput(store: Store, session: Session, message: Message): Promise<Message> {
  const actor = dmActorId(session);
  if (!actor || !ownInput(message, actor)) return message;
  const intent = independentIntent(message.text || "");
  if (!intent && !message.newTask) return message;
  const clean = {...message, newTask:true, topicTaskId:undefined, independentRequestSeq:undefined};
  if (intent !== "correction" || message.quote || message.taskRefs?.length || message.files?.length || message.images?.length) return clean;
  const {messages} = await store.messagePage(session.id, {limit: 48});
  for (const prior of messages.reverse()) {
    if (prior.newSession || prior.notice && prior.newTask || prior.group) break;
    if (prior.role !== "user" || prior.backgroundReceipt || isTaskControlEcho(prior)) continue;
    if (!ownInput(prior, actor) || prior.quote || prior.taskRefs?.length || !prior.seq || prior.error) break;
    if (independentIntent(prior.text || "") === "correction") continue;
    const request = requestText(prior.text || "", true);
    if ((!request && !prior.files?.length && !prior.images?.length) || discussionOnly(request) || declinesNewTask(request) ||
        /^(?:已批准执行|同意|批准|拒绝|停止|取消|重试复核|继续|确认|好的?|谢谢|你好)\s*[。！!]*$/.test(request) ||
        /^(?:为什么|怎么回事|是否|请问)|[?？]$/.test(request)) break;
    return {...clean, independentRequestSeq:prior.seq, chatClientId:message.chatClientId || prior.chatClientId,
      senderClientId:message.senderClientId || prior.senderClientId};
  }
  return clean;
}

export const deletedTasks = (employee: string) => "deleted-task:" + employee;

// The live indexes never return archived records. Preserve the record and its
// runs atomically; retiring the model view does not erase human chat messages.
export async function archiveTasks(store: Store, employee: string, state: EmployeeState, tasks: Task[]) {
  const deletedAt = Date.now();
  const runs = new Map<string, EmployeeState["runs"]>();
  for (const task of tasks) runs.set(task.id, []);
  state.runs = state.runs.filter(run => {
    const list = runs.get(run.taskId);
    if (!list) return true;
    list.push(run);
    return false;
  });
  for (const task of tasks) await store.save(deletedTasks(employee), task.id, {deletedAt, task, runs:runs.get(task.id)});
}

export function privateFrame(task: Task) {
  return !task.group && !task.schedule && !task.scheduleTemplateId && !task.spawnedFromScheduleTemplateId &&
    !task.fromDuty && !task.dutyId && !task.novaTaken && !task.novaVerify && !task.owner?.token;
}

export function inPrivateDialog(task: Task, session: Session) {
  return privateFrame(task) && task.chatSource?.session === session.id &&
    (!task.creatorId || task.creatorId === dmActorId(session));
}

function unlink(tasks: Task[], task: Task) {
  if (!task.businessParentId) return;
  assert(!tasks.some(t => [t.parentId, t.retryOf, t.businessParentId].includes(task.id)), "已有后续帧，不能移动历史分支");
  delete task.businessParentId;
  delete task.chainId;
  delete task.chainSeq;
  delete task.chainTitle;
}

export function keepIndependent(tasks: Task[], task: Task) {
  assert(task.routing && !task.parentId && !task.retryOf && privateFrame(task), "不能改写执行帧");
  unlink(tasks, task);
  task.routing = {locked:true};
}

// Apply the correction even if the chat model replies without a tool call.
// Only a unique, host-recorded request can change a live task in place.
export async function correctAssignment(employee: Employee, session: Session, message: Message) {
  if (!message.newTask || !message.independentRequestSeq || !message.actorId || message.actorId !== dmActorId(session)) return;
  const running = await employee.update(async state => {
    // This path can modify a task without going through the model tool guard.
    if (session.botUserId) assert(await canUseHistoryDialog(employee.store, employee.employeeId, session.botUserId, session.id), "共享权限已变更");
    const matches = state.tasks.filter(t => inPrivateDialog(t, session) &&
      dmSourceSeq(t) === message.independentRequestSeq);
    const task = matches.length === 1 ? matches[0] : undefined;
    if (!task?.routing || task.routing.locked || task.parentId || task.retryOf ||
        state.tasks.some(t => [t.parentId, t.retryOf, t.businessParentId].includes(task.id))) return;
    const linked = task.businessParentId;
    keepIndependent(state.tasks,task);
    if (linked && task.status === "running") return task.id;
  });
  if (running) {
    // Reuse the ordinary steer/revision machinery so a pending plan cannot
    // commit against the old scope. A correction never resumes a held task.
    await employee.control({action:"resume", id:running, runningOnly:true,
      text:"用户已明确这是独立任务。仅按本帧原始请求处理，重新核对目标和已有变更，不带入前序假设或重复外部操作。"},
      undefined, false, session.id + ":" + message.seq, {source:"model_chat", actorId:message.actorId});
  }
}

// A projection in the task list only. No execution parent, cwd, cache key,
// work session, approval, plan or evidence crosses this edge.
export async function updateBusinessLink(store: Store, tasks: Task[], task: Task,
  link: { taskId?: string; detach?: boolean; observation: number; reason: string }, sessionId?: string) {
  assert(task.routing && !task.routing.locked && !task.parentId && !task.retryOf && privateFrame(task) &&
    sessionId && task.workSession === sessionId && task.status === "running", "本帧不允许自动调整归属");
  const session = await store.session(sessionId);
  assert(session.asyncCoordinator && session.taskId === task.id && !session.phaseRole && !session.taskGroupId &&
    session.employeeId === task.employeeId && session.ownerId === task.execution?.ownerId, "只能在自己的主控会话中调整归属");
  const base = tasks.find(t => t.id === link.taskId);
  assert(link.reason?.trim() && Number.isSafeInteger(link.observation) &&
    link.observation > Math.max(task.cycleBoundarySeq || 0, session.checkpointSeq || 0), "请指出本帧确认同一需求的依据");
  const row = await modelHistoryMessage(store, sessionId, link.observation);
  let completed = false;
  if (row?.role === "user" && row.phaseWork?.stage && row.phaseObservation && row.text) {
    try {
      const event = JSON.parse(row.text.slice(row.text.indexOf("{")));
      completed = event.status === "completed" && !!event.result && event.phaseSession === row.phaseWork.stage;
    } catch { /* A malformed receipt cannot qualify. */ }
  }
  assert(row && !row.error && !row.historicalRead && !row.codingGate && !row.privateResultRef && !row.retiredContextReceipt &&
    ((row.role === "tool" && ["read","mcp","polaris","bash","bash_poll"].includes(row.name || "") &&
      !row.commandReceipt?.running && !row.commandReceipt?.exit && row.text?.trim() && isSuccessfulObservation(row, true)) ||
     completed), "不能依据历史记录或无效回执确认归属");
  if (link.detach) {
    assert(!link.taskId && task.businessParentId, "解除关联时应省略 taskId，且本帧应已关联");
    unlink(tasks,task);
    task.routing = {...task.routing, confirmedBy:row.seq, reason:link.reason};
    return;
  }
  assert(base && base !== task && base.createdAt < task.createdAt && privateFrame(base) &&
    base.employeeId === task.employeeId && base.execution?.ownerId === session.ownerId &&
    base.chatSource?.session && base.chatSource.session === task.chatSource?.session, "只能关联本对话可访问的前序任务");
  assert(!task.dmDispatch?.split || dmSourceSeq(base) !== dmSourceSeq(task), "同一消息中分别派发的独立任务不能互挂为前序");
  if (task.businessParentId === base.id) return;
  assert(!task.chainId || task.businessParentId, "已有执行链的任务不能迁移");
  unlink(tasks, task);
  base.chainId ||= id("ch");
  base.chainSeq ||= 1;
  task.chainId = base.chainId;
  task.chainSeq = 1 + tasks.reduce((max, t) => t.chainId === base.chainId ? Math.max(max, t.chainSeq || 0) : max, 0);
  task.businessParentId = base.id;
  task.chainTitle = base.chainTitle || base.title;
  task.routing = {...task.routing, confirmedBy:row.seq, reason:link.reason};
}
