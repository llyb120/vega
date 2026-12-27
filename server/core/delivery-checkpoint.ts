import type { Task } from "./employee";
import { isTaskControlEcho, type Message, type Session, type Store } from "./store";
import { dmDestination } from "./dm-request-intent";
import { deliveryOwnerBinding, modelHistoryRows, RETIRED_TASK_HISTORY, type RetiredTask } from "./retired-task-history";

// The model has one timeline. Every delivery owns a separate append-only segment.
// A segment reference grants *context* only. It is never a source for tools,
// approvals, work receipts, inspection, background delivery or the verifier.
export type DeliveryCheckpoint = { task: string; session: string; through: number };

function privateExecution(s: Session) {
  return s.asyncCoordinator && s.taskId && s.employeeId && s.ownerId && !s.groupId &&
    !s.taskGroupId && !s.scheduleTemplateId && !s.phaseRole && !s.phaseParent &&
    !s.relayComputer && !s.readOnly && !s.stageSource && !s.readerIds?.length;
}

function sameScope(a: Session, b: Session) {
  return privateExecution(a) && privateExecution(b) && a.employeeId === b.employeeId &&
    a.ownerId === b.ownerId && a.cwd === b.cwd && !!a.localAgent === !!b.localAgent &&
    !!a.localBrowser === !!b.localBrowser && a.clientId === b.clientId &&
    a.browserClientId === b.browserClientId && a.localPlatform === b.localPlatform &&
    a.preferredClientId === b.preferredClientId && a.scene === b.scene;
}

// A private execution transcript belongs to the BOT owner, not everyone
// sharing the same execution account. Legacy owner jobs have no DM binding.
export function ownerHistoryScope(task: Task, owner: string|undefined, ownerDialog?:string) {
  const dialog=task.chatSource?.session;
  if(!owner || task.group || task.creatorId && task.creatorId!==owner || dialog && dialog!==ownerDialog) return;
  return JSON.stringify([owner, dialog===ownerDialog ? null : dialog || null]);
}
async function canonicalOwnerDialog(store:Store, target:Session) {
  const key=target.employeeId!, owner=target.ownerId;
  const profile=key==="default" ? await store.get<{ownerId?:string;chatSession?:string}>("employee",{}) :
    await store.object<{ownerId?:string;chatSession?:string}>("employee",key);
  return profile && profile.ownerId===owner ? profile.chatSession : undefined;
}
export function samePrivateHistory(task: Task, source: Task, owner: string|undefined, ownerDialog?:string) {
  const scope=ownerHistoryScope(task,owner,ownerDialog);
  return !!scope && ownerHistoryScope(source,owner,ownerDialog)===scope;
}

function delivered(parent: Task, child: Task) {
  return child.edgeKind === "follow_up" && child.parentId === parent.id &&
    !!child.chainId && parent.chainId === child.chainId && parent.status === "done" &&
    !parent.group && !child.group && !parent.schedule && !parent.scheduleTemplateId &&
    !child.schedule && !child.scheduleTemplateId && !child.spawnedFromScheduleTemplateId &&
    !parent.spawnedFromScheduleTemplateId && !parent.computerSession &&
    !parent.backgroundWait && parent.owner?.token === child.owner?.token;
}

// Don't replay a secret or re-materialize attachments in a different execution.
// The normal summary path still handles these cases, including explicit grants.
function replayable(m: Readonly<Message>) {
  return !m.privateResultRef && !m.files?.length && !m.quote && !m.newSession;
}

export async function checkpointFor(store: Store, target: Session, task: Task, parent: Task, ownerDialog?:string) {
  const through = parent.deliveredThroughSeq;
  if (!parent.continuousDelivery || !through || !privateExecution(target) || target.taskId !== task.id ||
      !parent.workSession || !delivered(parent, task)) return;
  if(!samePrivateHistory(task,parent,target.ownerId,ownerDialog) &&
    (ownerDialog!==undefined || !samePrivateHistory(task,parent,target.ownerId,await canonicalOwnerDialog(store,target))))return;
  const source = await store.session(parent.workSession).catch(() => undefined);
  if (!source || source.turnInProgress || source.taskId !== parent.id || source.id === target.id ||
      source.model !== target.model || !sameScope(source, target)) return;
  const rows = (await store.sharedMessages(source.id)).rows.filter(m => m.seq! <= through);
  if (rows.at(-1)?.seq !== through || !rows.every(replayable) || !rows.some(m => m.role === "user")) return;
  return { source, through };
}

// Load only for model projection. The upper bound is fixed before launch so
// even a late host notification cannot become part of an existing checkpoint.
export async function authorizedCheckpointSources(store: Store, target: Session, history: DeliveryCheckpoint[]) {
  if (!privateExecution(target) || !target.taskId || !history.length) return;
  const [tasks, sessions, retired] = await Promise.all([
    store.employeeTasksByIds([...history.map(h => h.task), target.taskId]),
    store.sessionsByIds(history.map(h => h.session)),
    store.objectsByIds<RetiredTask>(RETIRED_TASK_HISTORY, history.map(h => h.task)),
  ]);
  const targetTask = tasks.get(target.taskId);
  if (!targetTask?.task.continuousDelivery || targetTask.employee !== target.employeeId || targetTask.task.workSession !== target.id) return;
  const ownerDialog=[...tasks.values()].some(entry=>entry.task.chatSource) || retired.size ? await canonicalOwnerDialog(store,target) : undefined;
  const scope=ownerHistoryScope(targetTask.task,target.ownerId,ownerDialog);
  if(!scope)return;
  const live = new Map<string, Task>();
  let child: Task | RetiredTask = targetTask.task;
  let childRetired = false, upper = Infinity;
  for (let i = history.length - 1; i >= 0; --i) {
    const h = history[i], entry = tasks.get(h.task), removed = retired.get(h.task), source = sessions.get(h.session);
    const parent = removed ?? entry?.task;
    if (!parent || (removed ? removed.employee !== target.employeeId || !removed.delivered
      : entry?.employee !== target.employeeId || !entry.task.continuousDelivery || entry.task.status !== "done" ||
        entry.task.group || entry.task.schedule || entry.task.scheduleTemplateId || entry.task.spawnedFromScheduleTemplateId ||
        entry.task.computerSession || entry.task.backgroundWait) ||
      parent.workSession !== h.session || parent.deliveredThroughSeq !== h.through || !source || !sameScope(source, target) ||
      source.taskId !== h.task || !Number.isSafeInteger(h.through) || h.through < 1 || h.through >= upper ||
      child.edgeKind !== "follow_up" || child.parentId !== parent.id || !child.chainId || child.chainId !== parent.chainId) return;
    // A retired node is never imported. Its frozen lineage + existing validated
    // checkpoint edge only bridges adjacent surviving original segments.
    const parentOwner = removed?.ownerBinding ?? deliveryOwnerBinding((parent as Task).owner?.token);
    const childOwner = childRetired ? (child as RetiredTask).ownerBinding : deliveryOwnerBinding((child as Task).owner?.token);
    if (parentOwner !== childOwner || (!childRetired && ((child as Task).group || (child as Task).schedule ||
      (child as Task).scheduleTemplateId || (child as Task).spawnedFromScheduleTemplateId))) return;
    if ((removed ? removed.historyScope : entry && ownerHistoryScope(entry.task,target.ownerId,ownerDialog))!==scope) return;
    if (!removed && !childRetired && !delivered(parent as Task, child as Task)) return;
    if (!removed && entry) live.set(h.task, entry.task);
    child = parent; childRetired = !!removed; upper = h.through;
  }

  return live;
}

export async function checkpointRows(store: Store, target: Session, history: DeliveryCheckpoint[]) {
  const sources = await authorizedCheckpointSources(store, target, history);
  if (!sources) return [];
  const rows: Readonly<Message>[] = [];
  for (let i = 0; i < history.length; i += 8) {
    const batch = await Promise.all(history.slice(i, i + 8).map(async (h, j) => {
      if (!sources.has(h.task)) return null;
      const lower = history[i + j - 1]?.through || 0;
      // Check the immutable original window, never infer a different boundary
      // just because a known projection removed the first or last visible row.
      const original = (await store.sharedMessages(h.session)).rows.filter(m => m.seq! <= h.through);
      if (original.length !== h.through - lower ||
          !original.every((m, idx) => m.seq === lower + 1 + idx && replayable(m))) return undefined;
      const { rows } = await modelHistoryRows(store, h.session);
      return rows.filter(m => m.seq! > lower && m.seq! <= h.through);
    }));
    if (batch.some(segment => segment === undefined)) return [];
    for (const segment of batch) if (segment) for (const row of segment) rows.push(row);
  }
  return rows;
}

function uniqueChildren(tasks: Task[]) {
  const next = new Map<string, Task | null>();
  for (const task of tasks) {
    if (task.parentId) next.set(task.parentId, next.has(task.parentId) ? null : task);
  }
  return next;
}

// Compact only the automatic DM digest. Matching, user references, triage,
// artifact annotations and inspection continue to use the full task set.
export function conversationIndex(tasks: Task[], sameAudience:(parent:Task,child:Task)=>boolean=()=>true) {
  const next = uniqueChildren(tasks);
  return tasks.filter(task => {
    const child = next.get(task.id);
    return !task.continuousDelivery || !child?.continuousDelivery || !sameAudience(task,child) || !task.deliveredThroughSeq || !child.deliveredThroughSeq ||
      child.status !== "done" || !delivered(task, child) || task.deliveryQuality === "partial" ||
      task.artifactReviews?.some(r => r.notes.length);
  });
}

// The conversation UI can stay open on the first delivery. Follow only an
// unambiguous line; an explicit reference, retry or fork always wins.
export function conversationTip(anchor: Task, tasks: Task[], mayContinue: (task:Task,parent?:Task)=>boolean=()=>true) {
  if (!mayContinue(anchor) || !anchor.continuousDelivery || !anchor.chainId || anchor.group || anchor.schedule || anchor.scheduleTemplateId) return anchor;
  const next = uniqueChildren(tasks);
  let tip = anchor;
  const visited = new Set<string>();
  while (tip.status === "done") {
    if (visited.has(tip.id)) return anchor;
    visited.add(tip.id);
    const child = next.get(tip.id);
    if (!child?.continuousDelivery || !mayContinue(child,tip) || !delivered(tip, child) || child.schedule || child.scheduleTemplateId || child.status === "sealed") break;
    tip = child;
  }
  return tip;
}

// Scope the automatic conversation, not the BOT's execution account. Old
// owner-only jobs with no DM provenance can retain their legacy soft hint;
// a known-dialog frame cannot advance to a successor with missing provenance.
export function inConversationDialog(t:Task,actor:string|undefined,dialog:string|undefined,owner:string|undefined) {
  if(!actor||!dialog||!owner||t.group)return false;
  return actor===owner
    ? (!t.creatorId||t.creatorId===actor)&&(!t.chatSource||t.chatSource.session===dialog)
    : t.creatorId===actor&&t.chatSource?.session===dialog;
}
export function sameDialogContinuation(parent:Task,child:Task,actor:string|undefined,dialog:string|undefined,owner:string|undefined) {
  return inConversationDialog(parent,actor,dialog,owner)&&inConversationDialog(child,actor,dialog,owner)&&
    !(parent.chatSource&&!child.chatSource);
}
// A topic may explicitly select any authorized task, but walking from that
// selection or a remembered human focus never crosses actor/dialog boundaries.
export function topicConversationTip(anchor:Task,tasks:Task[],actor:string|undefined,dialog:string,owner:string|undefined) {
  return conversationTip(anchor,tasks,(t,parent)=>parent
    ?sameDialogContinuation(parent,t,actor,dialog,owner):inConversationDialog(t,actor,dialog,owner));
}

// Hints are attached to the new DM turn, never to the cached system or tool
// prefix. Matching an old turn does not grant permission to execute anything.
export function humanConversationAnchor(rows: readonly Message[], tasks: Task[], latest: Message, sessionId?: string,ownerId?:string,allowLegacy=true) {
  if (!latest.actorId || !latest.seq || latest.newSession || latest.newTask || latest.quote || latest.taskRefs?.length || latest.topicTaskId) return;
  // Only an answer to this participant's own last message can establish
  // focus; unsolicited delivery/progress isn't a reply even if it has cards.
  const replies = new Map<number,Set<string>>();
  const inScope=(t:Task)=>!t.group&&!t.schedule&&!t.scheduleTemplateId&&!t.silent&&
    (ownerId&&sessionId?inConversationDialog(t,latest.actorId,sessionId,ownerId):
      (!t.creatorId||t.creatorId===latest.actorId)&&(!sessionId||!t.chatSource||t.chatSource.session===sessionId));
  for(let i=rows.length-1;i>=0;i--){
    const r=rows[i];
    if(!r.seq || r.seq>=latest.seq || r.runtime==="dynamic") continue;
    if(r.newSession || r.notice && r.newTask) return;
    if(r.backgroundReceipt || r.progress || r.delivery || r.stepOutput || r.notice || r.taskNoticeId || r.tagCommand ||
       r.phaseWork || r.privateResultRef || r.retiredContextReceipt || isTaskControlEcho(r)) continue;
    if(r.role==="assistant" && r.replyToSeq && !r.error){
      const ids=replies.get(r.replyToSeq) || new Set<string>();
      for(const id of [r.topicTaskId,...(r.tasks||[]).map(t=>t.id)]) if(id) ids.add(id);
      replies.set(r.replyToSeq,ids); continue;
    }
    if(r.role!=="user" || r.runtime && r.runtime!=="steer" || r.taskInput) continue;
    if(r.actorId!==latest.actorId || r.group) return;
    const scope=tasks.filter(inScope);
    const selection=dmDestination(r);
    if(selection.conflict || selection.multiple) return;
    if(selection.id) return scope.find(t=>t.id===selection.id);
    // A hard write binding needs a real human selection or the host's task
    // source record. An assistant-only topic hint remains a soft suggestion.
    const ids=new Set<string>(allowLegacy?replies.get(r.seq):undefined);
    for(const t of scope) if(sessionId && t.chatSource?.session===sessionId &&
      (t.chatSource?.seq===r.seq || t.chatSourceSeqs?.includes(r.seq))) ids.add(t.id);
    return ids.size===1 ? scope.find(t=>ids.has(t.id)) : undefined;
  }
  // Legacy/non-chat-created work: with exactly ONE linear conversation there
  // is no competing item. Don't infer a focus from chronological delivery.
  if(!allowLegacy)return;
  const visible=tasks.filter(inScope);
  if(visible.length && new Set(visible.map(t=>t.chainId||t.id)).size===1){
    const roots=visible.filter(t=>!t.parentId);
    if(roots.length===1 && (!visible.some(t=>t.parentId===roots[0].id) || (ownerId&&sessionId
      ?topicConversationTip(roots[0],tasks,latest.actorId,sessionId,ownerId):conversationTip(roots[0],visible))!==roots[0]))return roots[0];
  }
}
export function conversationHint(rows: readonly Message[], tasks: Task[], latest: Message, sessionId?:string, anchor?:Task,ownerId?:string) {
    const task=anchor||humanConversationAnchor(rows,tasks,latest,sessionId,ownerId);
    if(!task?.continuousDelivery) return "";
    const scoped=!!(sessionId&&ownerId);
    const tip=scoped?topicConversationTip(task,tasks,latest.actorId,sessionId!,ownerId):conversationTip(task,tasks);
    if (tip.status === "done" && tasks.some(t => t.parentId===tip.id&&(!scoped||sameDialogContinuation(tip,t,latest.actorId,sessionId,ownerId)))) return "";
    const action = tip.status === "done"
      ? '仅在需要继续执行时用 employee_task_create(parentTaskId="' + tip.id + '", relation="follow_up")'
      : ["running", "queued", "recovering"].includes(tip.status)
        ? '补充正在做的要求用 employee_task_manage(action="resume", id="' + tip.id + '")'
        : "";
    if (!action) return "";
    return "\n[连续对话] 上次工作 " + tip.id + "。仅当用户接着此事说时，" + action +
      "。追问已有结论可直接解释。新的独立目标另开，歧义时先澄清，不要求用户选择任务链或节点。";
}
