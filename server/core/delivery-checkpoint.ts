import type { Task } from "./employee";
import type { Message, Session, Store } from "./store";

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

export async function checkpointFor(store: Store, target: Session, task: Task, parent: Task) {
  const through = parent.deliveredThroughSeq;
  if (!parent.continuousDelivery || !through || !privateExecution(target) || target.taskId !== task.id ||
      !parent.workSession || !delivered(parent, task)) return;
  const source = await store.session(parent.workSession).catch(() => undefined);
  if (!source || source.turnInProgress || source.taskId !== parent.id || source.id === target.id ||
      source.model !== target.model || !sameScope(source, target)) return;
  const rows = (await store.sharedMessages(source.id)).rows.filter(m => m.seq! <= through);
  if (rows.at(-1)?.seq !== through || !rows.every(replayable) || !rows.some(m => m.role === "user")) return;
  return { source, through };
}

// Load only for model projection. The upper bound is fixed before launch so
// even a late host notification cannot become part of an existing checkpoint.
export async function checkpointRows(store: Store, target: Session, history: DeliveryCheckpoint[]) {
  if (!privateExecution(target) || !target.taskId || !history.length) return [];
  const [tasks, sessions] = await Promise.all([
    store.employeeTasksByIds([...history.map(h => h.task), target.taskId]),
    store.sessionsByIds(history.map(h => h.session)),
  ]);
  let child = tasks.get(target.taskId);
  if (!child?.task.continuousDelivery || child.employee !== target.employeeId || child.task.workSession !== target.id) return [];
  let upper = Infinity;
  for (let i = history.length - 1; i >= 0; --i) {
    const h = history[i], parent = tasks.get(h.task), source = sessions.get(h.session);
    if (!parent?.task.continuousDelivery || parent.employee !== target.employeeId || !delivered(parent.task, child.task) ||
        parent.task.workSession !== h.session || parent.task.deliveredThroughSeq !== h.through ||
        !source || !sameScope(source, target) ||
        source.taskId !== h.task || h.through >= upper) return [];
    child = parent;
    upper = h.through;
  }
  const rows: Readonly<Message>[] = [];
  for (let i = 0; i < history.length; i += 8) {
    const batch = await Promise.all(history.slice(i, i + 8).map(async h => {
      const { rows } = await store.sharedMessages(h.session);
      return rows.filter(m => m.seq! <= h.through);
    }));
    for (const [j, segment] of batch.entries()) {
      if (segment.at(-1)?.seq !== history[i + j]?.through || !segment.every(replayable) ||
          segment[0]?.seq !== (rows.at(-1)?.seq || 0) + 1) return [];
      for (const row of segment) rows.push(row);
    }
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
export function conversationIndex(tasks: Task[]) {
  const next = uniqueChildren(tasks);
  return tasks.filter(task => {
    const child = next.get(task.id);
    return !task.continuousDelivery || !child?.continuousDelivery || !task.deliveredThroughSeq || !child.deliveredThroughSeq ||
      child.status !== "done" || !delivered(task, child) || task.deliveryQuality === "partial" ||
      task.artifactReviews?.some(r => r.notes.length);
  });
}

// The conversation UI can stay open on the first delivery. Follow only an
// unambiguous line; an explicit reference, retry or fork always wins.
export function conversationTip(anchor: Task, tasks: Task[]) {
  if (!anchor.continuousDelivery || !anchor.chainId || anchor.group || anchor.schedule || anchor.scheduleTemplateId) return anchor;
  const next = uniqueChildren(tasks);
  let tip = anchor;
  const visited = new Set<string>();
  while (tip.status === "done") {
    if (visited.has(tip.id)) return anchor;
    visited.add(tip.id);
    const child = next.get(tip.id);
    if (!child?.continuousDelivery || !delivered(tip, child) || child.schedule || child.scheduleTemplateId || child.status === "sealed") break;
    tip = child;
  }
  return tip;
}

// Hints are attached to the new DM turn, never to the cached system or tool
// prefix. Matching an old turn does not grant permission to execute anything.
export function conversationHint(rows: readonly Message[], tasks: Task[], latest: Message) {
  if (latest.newSession || latest.newTask || latest.quote || latest.taskRefs?.length || latest.topicTaskId) return "";
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row.seq || row.seq >= latest.seq! || row.runtime) continue;
    if (row.newTask || row.newSession || row.group || (row.tasks?.length || 0) > 1) break;
    const id = row.tasks?.[0]?.id || row.topicTaskId;
    if (!id) continue;
    const task = tasks.find(t => t.id === id);
    if (!task?.continuousDelivery || task.group || task.schedule || task.scheduleTemplateId || task.silent) break;
    const tip = conversationTip(task, tasks);
    if (tip.status === "done" && tasks.some(t => t.parentId === tip.id)) break;
    const action = tip.status === "done"
      ? '仅在需要继续执行时用 employee_task_create(parentTaskId="' + tip.id + '", relation="follow_up")'
      : ["running", "queued", "recovering"].includes(tip.status)
        ? '补充正在做的要求用 employee_task_manage(action="resume", id="' + tip.id + '")'
        : "";
    if (!action) break;
    return "\n[连续对话] 上次工作 " + tip.id + "。仅当用户接着此事说时，" + action +
      "。追问已有结论可直接解释。新的独立目标另开，歧义时先澄清，不要求用户选择任务链或节点。";
  }
  return "";
}
