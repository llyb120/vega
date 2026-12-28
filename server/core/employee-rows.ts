import type { Store } from "./store";
import type { Obj } from "./util";
import type { Task } from "./employee";
import { indexMatterIntent } from "./matter-outcomes";
import { ensureTaskMatter } from "./matters";

/**
 * An employee's tasks and runs live in their own tables (employee_tasks, employee_runs), not in the employee record.
 * loadRows reads them into a loaded record and remembers what was read; saveRows writes back only rows that changed,
 * were added or were removed since then. A record loaded without rows writes neither, and a write never drops a task
 * added meanwhile by someone else.
 */
const ROWS = Symbol("employee rows");
type Rows = { tasks: Map<string, string>; runs: Map<number, string>; runIds: WeakMap<Obj, number> };

/** Only the first, ordinary owner-authored host completion has a
 * single-task write set. Any special/migrated scope keeps the full legacy path.
 * Use the actual row inside the writer, not the preflight task snapshot. */
function ordinaryHostCompletion(task:Task,owner:string){
  const empty=(v:unknown)=>v===undefined||Array.isArray(v)&&v.length===0;
  // The task Owner token is an opaque delivery binding, not an account id.
  // Select only the live creator and execution owner; the unchanged host gate
  // separately verifies the actual token, work session and current authority.
  return !!owner&&task.creatorId===owner&&task.execution?.ownerId===owner&&!task.execution.localAgent&&!task.execution.localBrowser&&!task.deviceOnly&&task.status==="running"&&
    task.profile==="lightweight"&&(!task.workKind||task.workKind==="general")&&!!task.workSession&&!!task.matterId&&
    !task.rsi&&!task.schedule&&!task.scheduleTemplateId&&!task.spawnedFromScheduleTemplateId&&!task.dutyId&&!task.fromDuty&&
    !task.group&&!task.novaVerify&&!task.silent&&task.side!=="computer"&&!task.computerSession&&!task.legacyWorkSession&&
    !task.chainId&&!task.parentId&&!task.businessParentId&&!task.retryOf&&!task.edgeKind&&!task.chainTitle&&empty(task.routing?.candidates)&&
    !(task.revision||0)&&!(task.planRevision||0)&&empty(task.deliveryVersions)&&empty(task.stepOutputs)&&
    !task.pendingDeliveryReview&&!task.deliveryObjection&&!task.reviewHold&&!task.replyRepair&&!task.unverifiedReport&&
    !task.partialDelivery&&!task.partialOfferVersion&&!task.unverifiedDraftVersion&&!task.approvedPartial&&!task.hadApprovedPartial&&
    !task.supplementPending&&!task.lastSupplement&&!task.answer&&!task.outlineReviewRequired&&empty(task.outlineReferences)&&
    !task.pendingActionApproval&&!task.pendingGitDivergence&&empty(task.approvedActions)&&!task.recovery&&!task.hadRecovery&&
    !task.failures&&!task.backgroundWait&&!task.waitingAssist&&!task.workspaceWait;
}
/** Pure cost hint: never await this probe at final commit. A short BOT keeps
 * the original writer path; if the covering-index probe is delayed or fails,
 * so does this turn. These cutoffs select only a performance implementation,
 * not a user rule, permission, or acceptance decision. Live eligibility and
 * the legacy retirement guard are still checked inside the writer. */
export function hostCompletionHistoryHint(store:Store,employee:string,task:Task|undefined,owner:string){
  let substantial=false;
  if(employee&&employee!=="default"&&task&&ordinaryHostCompletion(task,owner)){
    void Promise.resolve().then(()=>store.one(
      "SELECT CASE WHEN EXISTS(SELECT 1 FROM employee_tasks WHERE employee=? LIMIT 1 OFFSET 31) THEN 1"+
      " WHEN EXISTS(SELECT 1 FROM employee_runs WHERE employee=? LIMIT 1 OFFSET 63) THEN 1 ELSE 0 END AS substantial",
      employee,employee
    )).then(row=>{substantial=Number(row?.substantial)===1;}).catch(()=>{});
  }
  return ()=>substantial;
}

export async function loadRows(store: Store, employee: string, state: Obj, opts?: { runs?: boolean; settleTaskId?: string; hostCompleteTaskId?:string }) {
  const includeRuns = opts?.runs !== false;
  let id = opts?.settleTaskId;
  // Ordinary turn settlement edits one task and its run. Recurring children also
  // update the template and prune old siblings, so keep the full task set there.
  let tasks: { id: string; data: string }[];
  if(opts?.hostCompleteTaskId&&employee!=="default"&&store.db.inTransaction){
    const focus=opts.hostCompleteTaskId;
    // Preserve opportunistic retirement of ANY unrelated old review: if one
    // exists, keep the original full-state read/save behavior. The single
    // statement returns only the exact target JSON, not old reports/runs.
    const candidate=await store.one(
      "SELECT t.id,t.data,EXISTS(SELECT 1 FROM employee_tasks other_task WHERE other_task.employee=? AND other_task.id<>?"+
      " AND JSON_EXTRACT(other_task.data,'$.pendingDeliveryReview') IS NOT NULL) AS other_legacy"+
      " FROM employee_tasks t WHERE t.employee=? AND t.id=?",employee,focus,employee,focus);
    if(candidate?.id===focus&&!Number(candidate.other_legacy)&&ordinaryHostCompletion(JSON.parse(candidate.data),state.ownerId)){
      id=focus;tasks=[{id:focus,data:candidate.data}];
    }else{
      id=undefined;tasks=await store.employeeTasks(employee);
    }
  }else if (id) {
    const current = await store.employeeTask(id);
    if (current?.employee !== employee) tasks = [];
    else if (current.task.scheduleTemplateId) tasks = await store.employeeTasks(employee);
    else {
      tasks = [{ id, data: JSON.stringify(current.task) }];
      // An RSI completion can advance its plan's next check. Keep the common
      // path bounded and track both rows in the same transaction.
      if (current.task.rsi?.kind === "work" && current.task.rsi.planId) {
        const plan = await store.employeeTask(current.task.rsi.planId);
        if (plan?.employee === employee && plan.task.rsi?.kind === "plan")
          tasks.push({ id: plan.task.id, data: JSON.stringify(plan.task) });
      }
    }
  } else {
    tasks = await store.employeeTasks(employee);
  }
  // A read-only probe is never diffed back into the database.
  if (!includeRuns) {
    state.tasks = tasks.map((row) => JSON.parse(row.data));
    state.runs = [];
    return state;
  }
  const rows = trackTasks(state, tasks);
  const runs = id
    ? await store.all("SELECT id,data FROM employee_runs WHERE employee=? AND task=? ORDER BY id", employee, id)
    : await store.employeeRuns(employee);
  state.runs = runs.map((row) => {
    const run = JSON.parse(row.data);
    rows.runs.set(row.id, row.data);
    rows.runIds.set(run, row.id);
    return run;
  });
  return state;
}

/** Track only this transaction's working set. saveRows can remove only rows it actually loaded. */
function trackTasks(state: Obj, tasks: { id: string; data: string }[]): Rows {
  const rows: Rows = { tasks: new Map(), runs: new Map(), runIds: new WeakMap() };
  state.tasks = tasks.map(row => {
    rows.tasks.set(row.id, row.data);
    return JSON.parse(row.data);
  });
  Object.defineProperty(state, ROWS, { value: rows });
  return rows;
}

/** Claims and intake edit tasks only. Intake and silent-child retention also need ended tasks. */
export async function loadTaskRows(store: Store, employee: string, state: Obj, scope: "tick" | "all") {
  trackTasks(state, await (scope === "tick" ? store.employeeTickTasks(employee) : store.employeeTasks(employee)));
  state.runs = [];
  return state;
}

/**
 * The employee record without its row-backed lists, for the employee table.
 * Persists JSON profile fields (including sleepSchedule, sleepSource, sleepWakeUntil)
 * identically in SQLite and MySQL text columns without DDL migration.
 */
export function baseRecord(state: Obj) {
  return Object.fromEntries(
    Object.keys(state)
      .filter((key) => key !== "tasks" && key !== "runs" && state[key] !== undefined)
      .map((key) => [key, state[key]]),
  );
}

/** Returns the tasks whose status changed (or that were added), and the removed tasks. */
export async function saveRows(store: Store, employee: string, state: Obj, active: (task: Obj) => boolean) {
  const rows: Rows | undefined = (state as any)[ROWS];
  const moved: Obj[] = [], removed: Obj[] = [];
  if (!rows) return { moved, removed };
  const kept = new Set<string>();
  for (const task of state.tasks as Obj[]) {
    let data = JSON.stringify(task); const before = rows.tasks.get(task.id);
    kept.add(task.id);
    if (before !== data) {
      // Every new row, including runtime/schedule/RSI-created tasks, owns a
      // record. A copied matterId is not permission to inherit a matter.
      if(before===undefined||!task.matterId){await ensureTaskMatter(store,employee,state.ownerId,task as Task,before===undefined);data=JSON.stringify(task);}
      await store.putEmployeeTask(employee, task.id, active(task), task.createdAt || Date.now(), data, {
        status: typeof task.status === "string" ? task.status : "",
        groupId: typeof task.group?.groupId === "string" ? task.group.groupId : null,
        chainId: typeof task.chainId === "string" ? task.chainId : null,
        hasSchedule: Boolean(task.schedule),
        scheduleTemplateId: typeof task.scheduleTemplateId === "string" && task.scheduleTemplateId ? task.scheduleTemplateId : null,
        scheduleRunSeq: typeof task.runSeq === "number" && Number.isFinite(task.runSeq) ? task.runSeq : null,
        isSilent: Boolean(task.silent),
        hasActiveChild: Boolean(task.schedule?.repeat && !task.scheduleTemplateId && task.scheduleStats?.activeRunId),
      });
      if(task.matterId&&(task.requirementHistory?.length||task.status==="waiting"||task.status==="approval"))
        await indexMatterIntent(store,employee,state.ownerId,task as Task,before&&JSON.parse(before));
      if (before === undefined || JSON.parse(before).status !== task.status) moved.push(task);
    }
    rows.tasks.set(task.id, data);
  }
  for (const id of [...rows.tasks.keys()]) if (!kept.has(id)) { removed.push(JSON.parse(rows.tasks.get(id)!)); await store.deleteEmployeeTask(id); rows.tasks.delete(id); }
  const keptRuns = new Set<number>();
  for (const run of state.runs as Obj[]) {
    const data = JSON.stringify(run);
    let id = rows.runIds.get(run);
    if (id === undefined) { id = await store.insertEmployeeRun(employee, String(run.taskId || ""), data); rows.runIds.set(run, id); }
    else if (rows.runs.get(id) !== data) await store.updateEmployeeRun(id, data);
    rows.runs.set(id, data);
    keptRuns.add(id);
  }
  for (const id of [...rows.runs.keys()]) if (!keptRuns.has(id)) { await store.deleteEmployeeRun(id); rows.runs.delete(id); }
  return { moved, removed };
}
