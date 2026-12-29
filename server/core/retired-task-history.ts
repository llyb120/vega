import { BOT_SHARE, type BotShare } from "./bot-sharing";
import { createHash } from "node:crypto";
import type { Task } from "./employee";
import { ownerHistoryScope, authorizedCheckpointSources, type DeliveryCheckpoint } from "./delivery-checkpoint";
import { TASK_BRIEF_KIND, type Message, type Session, type Store, type TaskInputProjection } from "./store";
import { id } from "./util";

export const RETIRED_TASK_HISTORY = "retired-task-history";
export const RETIRED_SESSION_CONTEXT = "retired-session-context";
const TASK_TOOLS = new Set(["employee_task_create", "employee_task_manage", "employee_task_inspect", "employee_task_delegate", "employee_status", "employee"]);
export type RetiredTask = {
  id: string; employee: string; workSession?: string; deliveredThroughSeq?: number;
  chainId?: string; parentId?: string; edgeKind?: string; delivered: boolean; ownerBinding: string; historyScope?: string;
};
type SessionCut = { generation: string; whole?: boolean; sharedThrough?: number; ids: string[]; sources: number[]; retainedSources?: number[]; groupSources?: number[]; omitDerived?: number[]; launches?: Record<number, { remove?: number[]; legacyText?: string }> };
export function retiredContext(store: Store, session: string) {
  return store.object<SessionCut>(RETIRED_SESSION_CONTEXT, session);
}

/** Internal only. Exact same-session receipt ids, frame and retirement cut
 * at one database read instant. No shared cache, write transaction or
 * expansion through history. Missing requested rows stay absent; callers
 * must validate each exact binding (optional observations may be omitted).
 * Keep this separate from public history readers. */
export async function currentReceiptSnapshot(store:Store,session:string,seqs:readonly number[]) {
  const unique=[...new Set(seqs)];
  if(!unique.length||unique.length>64||unique.some(seq=>!Number.isSafeInteger(seq)||seq<1))return;
  const data=await store.all(
    "SELECT 'frame' AS snapshot_kind,0 AS seq,data FROM sessions WHERE id=? "+
    "UNION ALL SELECT 'cut' AS snapshot_kind,0 AS seq,data FROM objects WHERE kind=? AND id=? "+
    "UNION ALL SELECT 'receipt' AS snapshot_kind,seq,data FROM messages WHERE session=? AND seq IN ("+
      unique.map(()=>"?").join(",")+")",
    session,RETIRED_SESSION_CONTEXT,session,session,...unique);
  let source:Session|undefined,cut:SessionCut|undefined;
  const rows=new Map<number,Message>();
  for(const r of data){
    if(r.snapshot_kind==="frame"){if(source)return;source=JSON.parse(r.data);}
    else if(r.snapshot_kind==="cut"){if(cut)return;cut=JSON.parse(r.data);}
    else if(r.snapshot_kind==="receipt"){
      const seq=Number(r.seq);
      if(rows.has(seq))return;
      rows.set(seq,{...JSON.parse(r.data),seq});
    }else return;
  }
  if(!source||source.id!==session)return;
  return {source,cut,rows};
}
/** One exact bounded guard input, not a permission or verdict. Each invocation
 * captures fresh rows at one database read instant. No cross-invocation
 * reuse, including after asynchronous external archive/credential checks. */
export function planDeliveryGuardRows(requests:readonly {session:string;seqs:readonly number[]}[]){
  const keys=new Map<string,Set<number>>();
  for(const {session,seqs} of requests){
    if(!session||seqs.some(n=>!Number.isSafeInteger(n)||n<1))return;
    let set=keys.get(session);if(!set){set=new Set();keys.set(session,set);}
    for(const seq of seqs)set.add(seq);
  }
  if(!keys.size||keys.size>32||[...keys.values()].reduce((n,v)=>n+v.size,0)>256)return;
  return keys;
}
export async function readDeliveryGuardRows(store:Store,plan:NonNullable<ReturnType<typeof planDeliveryGuardRows>>,aliasFrames?:readonly string[]){
  const sessions=[...plan.keys()],receipts=[...plan].filter(([,seqs])=>seqs.size);
  // Alias provenance had no root/cut/MAX dependency of its own: read its
  // child frames and exact author/receipt rows only. Requirement current()
  // separately requests the whole frame/cut/MAX snapshot as before.
  const frames=aliasFrames?[...new Set(aliasFrames)]:sessions;
  if(!frames.length||frames.some(id=>!plan.has(id)))throw Error("Invalid delivery guard frame scope");
  const expected=new Set(receipts.flatMap(([session,seqs])=>[...seqs].map(seq=>JSON.stringify([session,seq]))));
  const query=await store.all("SELECT 'frame' AS guard_kind,s.id AS guard_session,0 AS seq,s.data,"+
    (aliasFrames?"0":"(SELECT COALESCE(MAX(m.seq),0) FROM messages m WHERE m.session=s.id)")+
    " AS last_seq FROM sessions s WHERE s.id IN ("+frames.map(()=>"?").join(",")+")"+
    (aliasFrames?"":" UNION ALL SELECT 'cut' AS guard_kind,id AS guard_session,0 AS seq,data,0 AS last_seq FROM objects WHERE kind=? AND id IN ("+
      sessions.map(()=>"?").join(",")+")")+
    (receipts.length?" UNION ALL SELECT 'receipt' AS guard_kind,session AS guard_session,seq,data,0 AS last_seq FROM messages WHERE "+
      receipts.map(([,seqs])=>"(session=? AND seq IN ("+[...seqs].map(()=>"?").join(",")+"))").join(" OR "):""),
    ...frames,...(aliasFrames?[]:[RETIRED_SESSION_CONTEXT,...sessions]),...receipts.flatMap(([session,seqs])=>[session,...seqs]));
  type Guard={source?:Session;cut?:SessionCut;last?:number;rows:Map<number,Message>};
  const out=new Map<string,Guard>(sessions.map(id=>[id,{rows:new Map()}]));
  const seen=new Set<string>();
  for(const row of query){
    const target=out.get(row.guard_session),seq=Number(row.seq),key=JSON.stringify([row.guard_kind,row.guard_session,seq]);
    if(!target||seen.has(key)||typeof row.data!=="string")throw Error("Invalid delivery guard row snapshot");
    seen.add(key);
    if(row.guard_kind==="frame"){
      const value=JSON.parse(row.data) as Session,n=Number(row.last_seq);
      if(value.id!==row.guard_session||!Number.isSafeInteger(n)||n<0)throw Error("Invalid delivery guard frame");
      target.source=value;if(!aliasFrames)target.last=n;
    }else if(row.guard_kind==="cut")target.cut=JSON.parse(row.data);
    else if(row.guard_kind==="receipt"){
      if(!expected.has(JSON.stringify([row.guard_session,seq])))throw Error("Unexpected delivery guard receipt");
      target.rows.set(seq,{...JSON.parse(row.data),seq});
    }else throw Error("Invalid delivery guard kind");
  }
  return out;
}
export function deliveryOwnerBinding(token: string | undefined) {
  return createHash("sha256").update(JSON.stringify(["vega-delivery-owner", token ?? null])).digest("hex");
}
function references(value: any, ids: Set<string>) {
  return [value?.taskId, value?.id, value?.parentTaskId, value?.task?.id].some(v => typeof v === "string" && ids.has(v));
}
function payload(row: Readonly<Message>) {
  if (!TASK_TOOLS.has(row.name || "") || row.error || !row.text?.startsWith("{")) return;
  try { return JSON.parse(row.text); } catch { return; }
}
function receipt(row: Readonly<Message>, ids: Set<string>) { return references(payload(row), ids); }
function narrowStatus(row: Readonly<Message>, ids: Set<string>) {
  if (row.name !== "employee_status" && row.name !== "employee") return;
  const data = payload(row);
  if (!data || references(data, ids)) return;
  const typed = ["tasks", "recentRuns", "recentChildRuns"] as const;
  const touched = typed.some(key => Array.isArray(data[key]) && data[key].some((item: any) => references(item, ids)));
  if (!touched && !data.archivePath) return;
  // Oversized status contains only a stale preview plus a raw archive pointer.
  // For bounded mixed lists keep the structured surviving summary entries.
  const next = Object.fromEntries(typed.filter(key => Array.isArray(data[key])).map(key => [key, data[key].filter((item: any) => !references(item, ids))]));
  return { seq: row.seq, role: "tool", name: row.name, callId: row.callId, at: row.at, text: JSON.stringify(next) } satisfies Message;
}

/** Strip only identified host spans and maintain offsets for later retirements. */
function stripLaunch(row: Readonly<Message>, remove: ReadonlySet<number>): Message {
  const projections = row.taskInput?.projections || [];
  if (!remove.size || !row.text) return row;
  let text = "", offset = 0;
  const remaining: TaskInputProjection[] = [];
  const versions = { ...row.taskInput?.artifactVersions };
  let quoteSeq = row.taskInput?.quoteSeq;
  for (const [index, part] of projections.entries()) {
    if (!Number.isSafeInteger(part.start) || !Number.isSafeInteger(part.end) ||
        part.start < offset || part.end < part.start || part.end > row.text.length) continue;
    text += row.text.slice(offset, part.start);
    if (remove.has(index)) {
      for (const id of part.taskIds || []) delete versions[id];
      if (part.quote) quoteSeq = undefined;
    } else {
      remaining.push({ ...part, start: text.length, end: text.length + part.end - part.start });
      text += row.text.slice(part.start, part.end);
    }
    offset = part.end;
  }
  text += row.text.slice(offset);
  return { ...row, text, taskInput: { ...row.taskInput, artifactVersions: versions, quoteSeq,
    projections: remaining.length ? remaining : undefined } };
}

/** Serialize launch projection validation with the writer that appends this input. */
export async function fenceTaskInput(store: Store, input: Readonly<Message>): Promise<Message> {
  const remove = new Set<number>();
  for (const [index, part] of (input.taskInput?.projections || []).entries()) {
    for (const id of part.taskIds || []) {
      if (await store.object(RETIRED_TASK_HISTORY, id)) { remove.add(index); break; }
    }
    if (part.quote && ((await retiredContext(store, part.quote.session))?.generation || "") !== part.quote.generation)
      remove.add(index);
  }
  return stripLaunch(input, remove);
}

/** Logical retirement: raw user history and sequence numbers are never rewritten.
 * References in authenticated host tool envelopes only suppress, never grant. */
export function filterRetiredRows(rows: readonly Readonly<Message>[], cut?: SessionCut): readonly Readonly<Message>[] {
  if (!cut) return rows;
  if (cut.whole) return [];
  const ids = new Set(cut.ids), held = new Set(cut.retainedSources || []), groupSources = new Set(cut.groupSources || []);
  if (!ids.size && !cut.sources.length && !cut.sharedThrough && !groupSources.size && !cut.omitDerived?.length && !cut.launches && !rows.some(row => row.retiredContextReceipt))
    return rows;
  const excluded = new Set([...cut.sources.filter(seq => !held.has(seq)), ...(cut.omitDerived || [])]);
  const calls = new Map<number, Set<string>>();
  const narrowedStatus = new Map<number, Message>(), modelReplySource = new Map<number, number>(), statusTurns = new Set<number>();
  const launchReplies = new Set<number>(), lateTurnCut = new Map<number, number>();
  const fromLateReceipt = (source: number, seq: number) =>
    lateTurnCut.set(source, Math.min(lateTurnCut.get(source) ?? Infinity, seq));
  const launchJobs = new Set<string>(), pendingLaunchJobs = new Set<string>();
  const batches: { caller: Readonly<Message>; bad: Set<string>; late: Set<string>; exposed: boolean; results: Readonly<Message>[] }[] = [];
  let batch: (typeof batches)[number] | undefined, groupDerivative = false, launchDerivative = false, exposed = false, activeUser: number | undefined;
  const isExcluded = (seq?: number) => seq !== undefined && excluded.has(seq);
  for (const row of rows) {
    if (row.role === "user") {
      if (!row.backgroundReceipt) {
        activeUser = row.seq;
        exposed = false;
        launchDerivative = row.seq !== undefined && !!cut.launches?.[row.seq];
      }
      batch = undefined;
      groupDerivative = false;
      if (row.group && groupSources.size) {
        const host = row.group.sourceSeqs;
        // Historical group frames were rendered with explicit, stable #seq anchors.
        // Never derive an arbitrary range or treat pasted user prose as provenance.
        const legacy = !host && row.text?.startsWith("[群聊「")
          ? [...row.text.matchAll(/^(?:【本条回复引用的历史消息，仅供参考】)?#(\d+) /gm)].map(m => Number(m[1])) : undefined;
        groupDerivative = groupSources.has(row.group.seq) || !!(host ?? legacy)?.some(seq => groupSources.has(seq)) ||
          !!(legacy && !legacy.length); // malformed opaque old host frame: fail closed
        if (groupDerivative && row.seq !== undefined && !held.has(row.seq)) excluded.add(row.seq);
      }
    }
    // This entire model turn started from a known contaminated host launch;
    // retain its raw receipts for audit, but do not replay them into a new turn.
    const command = row.commandReceipt;
    const job = command?.identity;
    const exposedTool = row.role === "tool" && batch?.exposed;
    if (job && (launchDerivative || row.retiredContextReceipt || exposedTool)) {
      launchJobs.add(job);
      if (command.running) pendingLaunchJobs.add(job);
    }
    const tracedJob = !!job && launchJobs.has(job);
    const tracedBackground = row.backgroundJobs?.some(outcome => launchJobs.has(outcome.identity));
    // Some older workers emitted an opaque shell batch while a tainted job
    // was still in flight. Omit that derived batch, never other user messages.
    const unknownBatch = row.backgroundReceipt && !row.backgroundJobs?.length && pendingLaunchJobs.size &&
      /^(?:\[后台命令交付\]|\[后台结果\])/.test(row.text || "");
    // A response launched after the contaminated result can echo it into
    // unrelated tools, so omit that derived batch too. Preserve independent
    // sibling results from a batch whose call was created before exposure.
    const derivedResponse = (row.role === "assistant" && exposed) || exposedTool;
    if (row.seq !== undefined && ((row.role !== "user" || row.backgroundReceipt) && launchDerivative || tracedJob || tracedBackground || unknownBatch || derivedResponse)) {
      launchReplies.add(row.seq);
      if (!launchDerivative && activeUser !== undefined) fromLateReceipt(activeUser, row.seq);
    }
    if (row.role !== "assistant" && (tracedJob || tracedBackground || unknownBatch)) exposed = true;
    if (job && !command?.running) pendingLaunchJobs.delete(job);
    for (const outcome of row.backgroundJobs || []) pendingLaunchJobs.delete(outcome.identity);
    const tagged = ids.has(row.topicTaskId || "") || ids.has(row.group?.topicTaskId || "");
    const removedCards = row.tasks?.filter(t => ids.has(t.id)) || [];
    const survivorCard = row.tasks?.some(t => !ids.has(t.id));
    if (row.seq !== undefined && !(row.role === "user" && held.has(row.seq)) &&
        (tagged || (removedCards.length && !survivorCard) || (groupDerivative && row.role !== "user"))) excluded.add(row.seq);
    if (row.role === "assistant" && row.seq !== undefined) {
      const source = row.replyToSeq ?? activeUser;
      if (source !== undefined) modelReplySource.set(row.seq, source);
    }
    if (row.role === "assistant" && row.calls?.length) {
      batch = { caller: row, results: [], exposed, late: new Set(), bad: new Set(row.calls.filter(c => TASK_TOOLS.has(c.name) && references(c.arguments, ids)).map(c => c.id)) };
      batches.push(batch);
    }
    if (row.role === "tool" && batch && batch.caller.calls?.some(c => c.id === row.callId)) {
      batch.results.push(row);
      if (row.callId) {
        if (row.retiredContextReceipt || receipt(row, ids)) batch.bad.add(row.callId);
        else if (row.seq !== undefined && launchReplies.has(row.seq)) {
          batch.bad.add(row.callId);
          batch.late.add(row.callId);
        }
      }
    } else if (row.role === "tool" && receipt(row, ids) && row.seq !== undefined) excluded.add(row.seq);
    if (row.role === "tool" && row.seq !== undefined) {
      const structured = narrowStatus(row, ids);
      if (structured && !isExcluded(row.seq)) {
        narrowedStatus.set(row.seq, structured);
        const origin = batch?.caller.seq === undefined ? activeUser : modelReplySource.get(batch.caller.seq);
        if (origin !== undefined) statusTurns.add(origin);
      }
    }
  }
  for (const row of rows) if (row.seq !== undefined && row.role !== "user" && isExcluded(row.replyToSeq)) excluded.add(row.seq);
  for (const b of batches) {
    const seq = b.caller.seq;
    if (seq === undefined) continue;
    const pairedIds = new Set(b.results.map(r => r.callId));
    if (isExcluded(seq) && !b.bad.size) {
      for (const row of b.results) if (row.seq !== undefined) excluded.add(row.seq);
      continue;
    }
    if (!b.bad.size) continue;
    const source = modelReplySource.get(seq);
    if (source !== undefined) {
      if ([...b.bad].some(id => !b.late.has(id))) statusTurns.add(source);
      else fromLateReceipt(source, seq);
    }
    // Preserve only complete same-batch pairs that are not the retired action.
    const kept = new Set(b.caller.calls!.filter(c => !b.bad.has(c.id) && pairedIds.has(c.id)).map(c => c.id));
    if (kept.size) { calls.set(seq, kept); excluded.delete(seq); }
    else excluded.add(seq);
    for (const row of b.results) if (row.seq !== undefined && (!row.callId || !kept.has(row.callId))) excluded.add(row.seq);
  }
  return rows.flatMap(row => {
    if (row.seq !== undefined && launchReplies.has(row.seq)) return [];
    const kept = row.seq === undefined ? undefined : calls.get(row.seq);
    const cards = row.tasks?.filter(task => !ids.has(task.id));
    if (kept?.size || (cards?.length && cards.length !== row.tasks?.length)) {
      // Shared cards/assistant commentary are not independently attributable.
      // Keep the surviving structured cards and complete tool pairs, not old text.
      return [{ seq: row.seq, at: row.at, role: row.role,
        ...(cards?.length && { tasks: cards, text: cards.map(card => card.title).join("\n") }),
        ...(kept?.size && { calls: row.calls!.filter(c => kept.has(c.id)) }),
      }];
    }
    if (row.retiredContextReceipt || isExcluded(row.seq) || (cut.sharedThrough && row.seq !== undefined && row.seq <= cut.sharedThrough && !row.topicTaskId && !row.tasks?.length && !row.group?.topicTaskId)) return [];
    const launch = row.seq === undefined ? undefined : cut.launches?.[row.seq];
    if (launch && row.role === "user" && row.taskInput) {
      if (launch.legacyText !== undefined) return [{ ...row, text: launch.legacyText + (row.taskInput.answer ? "\n" + row.taskInput.answer : ""),
        displayText: undefined, taskInput: { answer: row.taskInput.answer } }];
      return [stripLaunch(row, new Set(launch.remove))];
    }
    const status = row.seq === undefined ? undefined : narrowedStatus.get(row.seq);
    if (status) return [status];
    const origin = row.seq === undefined ? 0 : modelReplySource.get(row.seq) || 0;
    if (row.role === "assistant" && row.seq !== undefined && (statusTurns.has(origin) || row.seq >= (lateTurnCut.get(origin) ?? Infinity))) {
      // The old natural-language answer can paraphrase the full stale list.
      // Keep any tool pairing and typed surviving cards, but not its prose/images.
      if (!row.calls?.length && !cards?.length) return [];
      return [{ seq: row.seq, at: row.at, role: "assistant", calls: row.calls, ...(cards?.length && { tasks: cards, text: cards.map(card => card.title).join("\n") }) }];
    }
    const stripQuote = !!row.quote && (ids.has(row.quote.taskId || "") || isExcluded(row.quote.seq));
    const refs = row.taskRefs?.filter(ref => !ids.has(ref.id));
    const stripTopic = ids.has(row.topicTaskId || ""), stripGroupTopic = ids.has(row.group?.topicTaskId || "");
    if (!stripQuote && !stripTopic && !stripGroupTopic && refs?.length === row.taskRefs?.length) return [row];
    return [{ ...row, ...(stripQuote ? { quote: undefined } : {}), ...(refs ? { taskRefs: refs } : {}),
      ...(stripTopic && { topicTaskId: undefined }), ...(stripGroupTopic && row.group && { group: { ...row.group, topicTaskId: undefined } }),
    }];
  });
}

export async function modelHistoryRows(store: Store, session: string) {
  const cut = await retiredContext(store, session);
  const raw = await store.sharedMessages(session);
  return { rows: filterRetiredRows(raw.rows, cut), generation: cut?.generation, revision: raw.revision + ":" + (cut?.generation || "") };
}

export async function modelHistoryMessage(store: Store, session: string, seq: number) {
  const cut = await retiredContext(store, session);
  if (!cut) return store.message(session, seq);
  return filterRetiredRows((await store.sharedMessages(session)).rows, cut).find(row => row.seq === seq);
}

export const inheritedNoteIdentity = (n: any) => JSON.stringify([n?.key, n?.source, n?.updatedAt, n?.content]);
function addSeq(destination: Set<number>, n: unknown) {
  if (typeof n === "number" && Number.isSafeInteger(n) && n > 0) destination.add(n);
}
type ContextPointer = { history?: DeliveryCheckpoint[]; generation?: number; nextId?: number };

/** Called in the same writer transaction as task removal. */
export async function retireTaskHistory(store: Store, employee: string, tasks: readonly Task[], chatSession?: string, surviving: readonly Task[] = []) {
  const cuts = new Map<string, { whole?: boolean; sharedThrough?: number; ids: Set<string>; sources: Set<number>; retainedSources: Set<number>; groupSources: Set<number>; launches?: NonNullable<SessionCut["launches"]> }>();
  const groupCuts = new Map<string, { session: string; employeeSessions: string[]; narrator?: string }>();
  const dialogs = (await store.object<BotShare>(BOT_SHARE, employee))?.members.flatMap(m => m.session ? [m.session] : []) || [];
  const deletedIds = new Set(tasks.map(t => t.id));
  const shared = new Set(surviving.flatMap(t => [t.workSession, t.legacyWorkSession, t.computerSession]).filter(Boolean));
  const notesFromRetired = new Set<string>(), retired = new Set<string>();
  const scope = (sid: string) => {
    let found = cuts.get(sid);
    if (!found) cuts.set(sid, found = { ids: new Set(), sources: new Set(), retainedSources: new Set(), groupSources: new Set() });
    return found;
  };
  for (const t of tasks) {
    const work = t.workSession ? await store.session(t.workSession).catch(() => undefined) : undefined;
    if (!t.continuousDelivery && !(work?.asyncCoordinator && work.taskId === t.id && work.employeeId === employee)) continue;
    retired.add(t.id);
    await store.save(RETIRED_TASK_HISTORY, t.id, {
      id: t.id, employee, workSession: t.workSession, deliveredThroughSeq: t.deliveredThroughSeq,
      chainId: t.chainId, parentId: t.parentId, edgeKind: t.edgeKind,
      delivered: !!t.continuousDelivery && t.status === "done" && !t.group && !t.schedule && !t.scheduleTemplateId &&
        !t.spawnedFromScheduleTemplateId && !t.computerSession && !t.backgroundWait,
      ownerBinding: deliveryOwnerBinding(t.owner?.token), historyScope: work?.ownerId ? ownerHistoryScope(t,work.ownerId,chatSession) : undefined,
    } satisfies RetiredTask);
    const belongs = (s?: {taskId?: string; employeeId?: string}) => s?.taskId === t.id && s?.employeeId === employee;
    const retireExecution = async (sid: string) => {
      const s = scope(sid);
      if (!shared.has(sid)) s.whole = true;
      else { s.sharedThrough = await store.lastSeq(sid); s.ids.add(t.id); }
    };
    for (const session of await store.sessionsBy("task", t.id)) if (belongs(session)) await retireExecution(session.id);
    if (work && belongs(work)) {
      await retireExecution(work.id);
      for (const phase of await store.sessionsByStageSource(work.id))
        if (!shared.has(work.id) && phase.phaseParent === work.id && phase.phaseRole && !phase.taskId && phase.employeeId === employee) scope(phase.id).whole = true;
      const brief = await store.object<{ notes?: any[] }>(TASK_BRIEF_KIND, work.id);
      for (const n of brief?.notes || []) {
        if (!n?.inheritedFromTask || n.inheritedFromTask === t.id) notesFromRetired.add(inheritedNoteIdentity(n));
      }
    }
    if (chatSession) {
      const s = scope(chatSession);
      s.ids.add(t.id);
      if (!t.chatSource || t.chatSource.session === chatSession) for (const seq of t.chatSourceSeqs || []) addSeq(s.sources, seq);
    }
    for (const dialog of dialogs) scope(dialog).ids.add(t.id);
    if (t.chatSource?.session) {
      const source = await store.session(t.chatSource.session).catch(() => undefined);
      if (source?.employeeId === employee && !source.taskId) {
        const s = scope(source.id);
        s.ids.add(t.id);
        addSeq(s.sources, t.chatSource.seq);
        for (const seq of t.chatSourceSeqs || []) addSeq(s.sources, seq);
      }
    }
    if (t.group?.groupId) {
      const group = await store.object<{ session?: string; memberSessions?: Record<string,string>; narrator?: { session?: string } }>("group", t.group.groupId);
      if (group?.session) {
        const s = scope(group.session);
        s.ids.add(t.id);
        for (const seq of t.group.sourceSeqs || []) addSeq(s.sources, seq);
        groupCuts.set(t.group.groupId, { session: group.session, employeeSessions: Object.values(group.memberSessions || {}), narrator: group.narrator?.session });
      }
    }
  }
  if (!retired.size) return [];
  for (const task of surviving) {
    const dialog = task.chatSource?.session || chatSession;
    if (dialog && cuts.has(dialog)) for (const seq of task.chatSourceSeqs || []) addSeq(scope(dialog).retainedSources, seq);
    if (task.chatSource?.session && cuts.has(task.chatSource.session)) addSeq(scope(task.chatSource.session).retainedSources, task.chatSource.seq);
  }
  for (const [groupId, group] of groupCuts) {
    const shared = scope(group.session);
    // Group turns may dispatch multiple employees. Count the actual task owners,
    // not just the profile currently removing a task.
    for (const row of await store.employeeGroupTasks(groupId)) {
      const task: Task = JSON.parse(row.data);
      if (!deletedIds.has(task.id) && task.group?.groupId === groupId)
        for (const seq of task.group.sourceSeqs || []) addSeq(shared.retainedSources, seq);
    }
    const raw = (await store.sharedMessages(group.session)).rows;
    const cut = { ids: [...shared.ids], sources: [...shared.sources], retainedSources: [...shared.retainedSources], generation: "pending" };
    const clean = new Map(filterRetiredRows(raw, cut).map(row => [row.seq, row]));
    // Copied derivatives must refresh if even one linked card or quote was narrowed.
    const affected = raw.filter(row => clean.get(row.seq) !== row).map(row => row.seq!);
    for (const sid of group.employeeSessions) {
      const s = scope(sid);
      for (const seq of affected) addSeq(s.groupSources, seq);
      for (const tid of shared.ids) s.ids.add(tid);
    }
    if (group.narrator && affected.length) scope(group.narrator).whole = true;
  }
  const sessions = await store.sessionsBy("employee", employee);
  const states = await store.objectsByIds<ContextPointer>("context-state", sessions.map(s => s.id));
  const sessionsById = new Map(sessions.map(s => [s.id, s]));
  for (const [sid, context] of states) {
    if (!context.history?.some(h => retired.has(h.task))) continue;
    scope(sid);
    const brief = await store.object<{ notes?: any[] }>(TASK_BRIEF_KIND, sid);
    if (brief?.notes) {
      // Older checkpoints copied notes without a stamp. An exact note still
      // present at a surviving, authorized preceding delivery isn't B's.
      const liveNotes = new Set<string>();
      if (brief.notes.some(n => !n?.inheritedFromTask && notesFromRetired.has(inheritedNoteIdentity(n)))) {
        const target = sessionsById.get(sid);
        const sources = target && await authorizedCheckpointSources(store, target, context.history);
        if (sources) {
          for (const frame of context.history.slice(0, context.history.findIndex(h => retired.has(h.task)))) {
            const source = sources.get(frame.task);
            if (!source?.finishedAt) continue;
            const origin = await store.object<{ notes?: any[] }>(TASK_BRIEF_KIND, frame.session);
            for (const n of origin?.notes || []) {
              if (n?.updatedAt <= source.finishedAt && !retired.has(n?.inheritedFromTask)) liveNotes.add(inheritedNoteIdentity(n));
            }
          }
        }
      }
      const notes = brief.notes.filter(n => n?.inheritedFromTask
        ? !retired.has(n.inheritedFromTask)
        : !notesFromRetired.has(inheritedNoteIdentity(n)) || liveNotes.has(inheritedNoteIdentity(n)));
      if (notes.length !== brief.notes.length) await store.save(TASK_BRIEF_KIND, sid, { ...brief, notes });
    }
  }
  // Persisted task launch prompts can contain generated reference copies outside
  // Context.history (e.g. a previous report or a quoted DM message).
  const changedSources = new Map<string, Set<number>>();
  for (const source of new Set(surviving.map(task => task.chatSource?.session).filter(Boolean) as string[])) {
    const current = cuts.get(source);
    if (!current) continue;
    const raw = (await store.sharedMessages(source)).rows;
    const next = new Map(filterRetiredRows(raw, { generation: "", ids: [...current.ids], sources: [...current.sources],
      retainedSources: [...current.retainedSources] }).map(row => [row.seq, row]));
    changedSources.set(source, new Set(raw.filter(row => next.get(row.seq) !== row).map(row => row.seq!)));
  }
  const retiredChains = new Set(tasks.filter(t => retired.has(t.id) && t.chainId).map(t => t.chainId));
  for (const task of surviving) {
    const related = [task.parentId, task.retryOf, task.origin, task.businessParentId, ...(task.routing?.candidates || []), ...(task.artifactSourceIds || [])].some(tid => tid && retired.has(tid)) ||
      (task.chainId && retiredChains.has(task.chainId));
    const quoteSource = task.chatSource?.session ? changedSources.get(task.chatSource.session) : undefined;
    if (!related && !quoteSource?.size) continue;
    for (const sid of new Set([task.workSession, task.legacyWorkSession, task.computerSession, ...(task.previousSessions || [])])) {
      if (!sid || cuts.get(sid)?.whole) continue;
      const session = await store.session(sid).catch(() => undefined);
      if (session?.taskId !== task.id || session.employeeId !== employee) continue;
      for (const row of (await store.sharedMessages(sid)).rows) {
        if (!row.seq || row.role !== "user" || !row.taskInput || !row.text?.startsWith(`[热心市民任务 ${task.id}`)) continue;
        const projections = row.taskInput.projections;
        const remove = projections?.flatMap((part, idx) => part.taskIds?.some(id => retired.has(id)) ||
          (part.quote && changedSources.get(part.quote.session)?.has(part.quote.seq)) ? [idx] : []);
        // Prior engines stored one opaque launch string. Reconstitute only the
        // surviving task's canonical request (and explicit supplement in the row).
        const legacy = !projections && ((related && /\n\[(?:上次交付|前置任务链上下文)\]/.test(row.text)) ||
          Object.keys(row.taskInput.artifactVersions || {}).some(id => retired.has(id)) ||
          (row.taskInput.quoteSeq && quoteSource?.has(row.taskInput.quoteSeq)));
        if (!remove?.length && !legacy) continue;
        const cut = scope(sid);
        (cut.launches ||= {})[row.seq] = legacy ? { legacyText: task.text } : { remove };
      }
    }
  }
  for (const [sid, cut] of cuts) {
    const old = await retiredContext(store, sid);
    const session = await store.session(sid).catch(() => undefined);
    const pending = session?.turnInProgress ? await store.lastMessage(sid, "assistant") : undefined;
    const omitDerived = [...(old?.omitDerived || [])];
    if (pending?.seq && pending.calls?.length) {
      const replies = (await store.messagePage(sid, { after: pending.seq })).messages;
      const paired = new Set(replies.filter(row => row.role === "tool").map(row => row.callId));
      if (pending.calls.some(call => !paired.has(call.id))) omitDerived.push(pending.seq);
    }
    const launches = { ...old?.launches };
    for (const [seq, entry] of Object.entries(cut.launches || {})) {
      const existing = launches[Number(seq)];
      launches[Number(seq)] = existing?.legacyText !== undefined ? existing : entry.legacyText !== undefined ? entry :
        { remove: [...new Set([...(existing?.remove || []), ...(entry.remove || [])])] };
    }
    await store.save(RETIRED_SESSION_CONTEXT, sid, {
      ...(Object.keys(launches).length && { launches }),
      generation: id("history-"), whole: !!(old?.whole || cut.whole),
      sharedThrough: Math.max(old?.sharedThrough || 0, cut.sharedThrough || 0), omitDerived: [...new Set(omitDerived)],
      ids: [...new Set([...(old?.ids || []), ...cut.ids])],
      sources: [...new Set([...(old?.sources || []), ...cut.sources])],
      retainedSources: [...new Set([...(old?.retainedSources || []).filter(seq => !cut.sources.has(seq)), ...cut.retainedSources])],
      groupSources: [...new Set([...(old?.groupSources || []), ...cut.groupSources])],
    } satisfies SessionCut);
    if(old?.whole||cut.whole)await store.run("DELETE FROM objects WHERE kind IN (?,?,?)","review-evidence-source:"+sid,"review-evidence-chunk:"+sid,"review-evidence-checkpoint:"+sid);
    const context = states.get(sid) ?? await store.object<ContextPointer>("context-state", sid);
    // Discard ambiguous derivatives, rebuild from surviving original messages.
    const folds = await store.all("SELECT id FROM folds WHERE session=?", sid);
    const nextId = folds.reduce((highest, row) => /^b\d+$/.test(row.id) ? Math.max(highest, Number(row.id.slice(1))) : highest, context?.nextId || 0);
    await store.run("DELETE FROM folds WHERE session=?", sid);
    await store.deleteDynamicPrompts(sid);
    if (context || nextId) await store.save("context-state", sid, { history: context?.history, nextId, generation: (context?.generation || 0) + 1 });
  }
  return [...cuts.keys()];
}
