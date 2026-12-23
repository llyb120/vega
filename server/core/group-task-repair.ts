import type { GroupAuthor, TaskGroup } from "./employee";
import type { Group } from "./groups";
import type { Message, Session, Store } from "./store";

export const DEFAULT_ORPHAN_GROUP_REPAIR_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT_PER_EMPLOYEE = 500;
const MAX_RESOLUTION_PASSES = 5;
const PARENT_CLOCK_SKEW_MS = 60_000;

export type RepairOrphanedGroupTasksOptions = {
  now?: number;
  windowMs?: number;
  limitPerEmployee?: number;
  log?: (msg: string) => void;
};

export type RepairOrphanedGroupTasksResult = {
  scanned: number;
  repaired: number;
  groupsTouched: string[];
  repairedTaskIds: string[];
};

type CandidateTask = {
  id: string;
  employee: string;
  createdAt: number;
  active: number;
  task: Record<string, any>;
};

type TaskRecord = {
  id: string;
  employee: string;
  createdAt: number;
  task: Record<string, any>;
};

type RepairResolution = {
  group: TaskGroup;
  chatSource?: { session: string; seq: number };
  rule: "R0" | "R1" | "R2" | "R3" | "R4" | "R5";
};

function nonEmptyString(value: unknown): string {
  return typeof value === "string" && value.trim().length > 0 ? value : "";
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isEmployeeInGroup(group: Group | undefined, employeeId: string): group is Group {
  return Boolean(
    group &&
      Array.isArray(group.employees) &&
      group.employees.some((member) => member && member.id === employeeId),
  );
}

function normalizeRequester(raw: unknown): GroupAuthor | null {
  if (!isPlainObject(raw)) return null;
  const kind = raw.kind === "user" || raw.kind === "employee" ? raw.kind : null;
  const id = typeof raw.id === "string" ? raw.id : "";
  const name = typeof raw.name === "string" ? raw.name : "";
  if (!kind || !id) return null;
  return { kind, id, name };
}

function normalizeSourceSeqs(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seqs: number[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    const seq = Number(item);
    if (Number.isSafeInteger(seq) && seq > 0 && !seen.has(seq)) {
      seen.add(seq);
      seqs.push(seq);
    }
  }
  return seqs.length ? seqs : undefined;
}

function normalizeTaskGroup(raw: unknown, targetGroup: Group): TaskGroup | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.groupId !== "string" || raw.groupId !== targetGroup.id) return null;
  const requester = normalizeRequester(raw.requester);
  if (!requester) return null;
  const hopNum = Number(raw.hop);
  const hop = Number.isFinite(hopNum) ? hopNum : 0;
  const sourceSeqs = normalizeSourceSeqs(raw.sourceSeqs);
  return {
    groupId: targetGroup.id,
    name: targetGroup.name,
    hop,
    requester,
    byOwner: Boolean(raw.byOwner),
    ...(sourceSeqs ? { sourceSeqs } : {}),
  };
}

function cloneTaskGroup(group: TaskGroup, refreshedName?: string): TaskGroup {
  const sourceSeqs = normalizeSourceSeqs(group.sourceSeqs);
  const requester = normalizeRequester(group.requester);
  const out: TaskGroup = {
    ...group,
    groupId: group.groupId,
    name: refreshedName ?? group.name,
    hop: Number.isFinite(Number(group.hop)) ? Number(group.hop) : 0,
    ...(requester ? { requester } : {}),
    byOwner: Boolean(group.byOwner),
  };
  if (sourceSeqs) out.sourceSeqs = sourceSeqs;
  else delete out.sourceSeqs;
  return out;
}

function taskGroupFromMessage(msg: Readonly<Message>, targetGroup: Group): TaskGroup | null {
  if (!msg.group || msg.group.groupId !== targetGroup.id) return null;
  const requester = normalizeRequester(msg.group.from);
  if (!requester) return null;
  const hopNum = Number(msg.hop);
  const hop = Number.isFinite(hopNum) ? hopNum : 0;
  const sourceSeq = Number(msg.group.seq);
  return {
    groupId: targetGroup.id,
    name: targetGroup.name,
    hop,
    requester,
    byOwner: Boolean(msg.group.byOwner),
    ...(Number.isSafeInteger(sourceSeq) && sourceSeq > 0 ? { sourceSeqs: [sourceSeq] } : {}),
  };
}

function parseChatSource(raw: unknown): { session: string; seq: number } | null {
  if (!isPlainObject(raw)) return null;
  const session = nonEmptyString(raw.session);
  const seq = Number(raw.seq);
  if (!session || !Number.isSafeInteger(seq) || seq <= 0) return null;
  return { session, seq };
}

function parseReceiptJson(text: unknown): Record<string, any> | null {
  if (typeof text !== "string" || !text.trim()) return null;
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function collectTaskExecutionSessions(task: Record<string, any>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown) => {
    const sid = nonEmptyString(value);
    if (sid && !seen.has(sid)) {
      seen.add(sid);
      out.push(sid);
    }
  };
  add(task.workSession);
  add(task.legacyWorkSession);
  add(task.computerSession);
  if (Array.isArray(task.previousSessions)) {
    for (const sid of task.previousSessions) add(sid);
  }
  return out;
}

function extractCreatedTaskIdsFromMessages(rows: readonly Readonly<Message>[]): Set<string> {
  const created = new Set<string>();
  const callActions = new Map<string, string>();
  for (const m of rows) {
    if (!m) continue;
    if (m.role === "assistant" && Array.isArray(m.calls)) {
      for (const call of m.calls) {
        if (call?.id && typeof call.arguments?.action === "string") {
          callActions.set(call.id, call.arguments.action);
        }
      }
      continue;
    }
    if (m.role !== "tool" || m.error) continue;
    if (m.name !== "employee_task_create" && m.name !== "employee") continue;
    if (m.name === "employee" && m.callId) {
      const action = callActions.get(m.callId);
      if (action && action !== "add") continue;
    }
    const parsed = parseReceiptJson(m.text);
    if (parsed && typeof parsed.id === "string" && parsed.id && parsed.exists !== true) {
      created.add(parsed.id);
    }
  }
  return created;
}

async function safeEmployeeTasksByIds(
  store: Store,
  ids: readonly string[],
): Promise<Map<string, { employee: string; task: any }>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  try {
    return await store.employeeTasksByIds(unique);
  } catch {
    const out = new Map<string, { employee: string; task: any }>();
    for (const id of unique) {
      try {
        const one = await store.employeeTasksByIds([id]);
        for (const [k, v] of one) out.set(k, v);
      } catch {
        // Skip malformed individual rows so startup never fails.
      }
    }
    return out;
  }
}

async function safeSessionsByIds(store: Store, ids: readonly string[]): Promise<Map<string, Session>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  try {
    return await store.sessionsByIds(unique);
  } catch {
    const out = new Map<string, Session>();
    for (const id of unique) {
      try {
        const one = await store.sessionsByIds([id]);
        for (const [k, v] of one) out.set(k, v);
      } catch {
        // Skip malformed individual session rows.
      }
    }
    return out;
  }
}

/**
 * Offline, idempotent SQLite+MySQL repair for recent (and active)
 * orphaned group tasks whose `group` / `group_id` attribution was omitted when spawned.
 */
export async function repairOrphanedGroupTasks(
  store: Store,
  opts?: RepairOrphanedGroupTasksOptions,
): Promise<RepairOrphanedGroupTasksResult> {
  const now = typeof opts?.now === "number" && Number.isFinite(opts.now) ? opts.now : Date.now();
  const windowMs =
    typeof opts?.windowMs === "number" && Number.isFinite(opts.windowMs) && opts.windowMs >= 0
      ? opts.windowMs
      : DEFAULT_ORPHAN_GROUP_REPAIR_WINDOW_MS;
  const limitPerEmployee =
    typeof opts?.limitPerEmployee === "number" && Number.isFinite(opts.limitPerEmployee) && opts.limitPerEmployee > 0
      ? Math.floor(opts.limitPerEmployee)
      : DEFAULT_LIMIT_PER_EMPLOYEE;
  const log = opts?.log ?? ((msg: string) => console.info(msg));
  const sinceMs = Math.max(0, now - windowMs);

  let rawGroups: Group[];
  try {
    rawGroups = await store.objects<Group>("group");
  } catch {
    return { scanned: 0, repaired: 0, groupsTouched: [], repairedTaskIds: [] };
  }

  const groupsById = new Map<string, Group>();
  const groupsByEmployee = new Map<string, Group[]>();
  const memberEmployees: string[] = [];
  const seenEmployees = new Set<string>();

  for (const group of rawGroups) {
    if (!isPlainObject(group) || !nonEmptyString(group.id)) continue;
    groupsById.set(group.id, group);
    if (!Array.isArray(group.employees)) continue;
    for (const member of group.employees) {
      const empId = nonEmptyString(member?.id);
      if (!empId) continue;
      if (!seenEmployees.has(empId)) {
        seenEmployees.add(empId);
        memberEmployees.push(empId);
      }
      let list = groupsByEmployee.get(empId);
      if (!list) {
        list = [];
        groupsByEmployee.set(empId, list);
      }
      list.push(group);
    }
  }

  if (!groupsById.size || !memberEmployees.length) {
    return { scanned: 0, repaired: 0, groupsTouched: [], repairedTaskIds: [] };
  }

  let scanned = 0;
  let repaired = 0;
  const groupsTouchedSet = new Set<string>();
  const repairedTaskIds: string[] = [];

  const messageCache = new Map<string, Message | null>();
  const getMessageCached = async (sessionId: string, seq: number): Promise<Message | null> => {
    const key = `${sessionId}\0${seq}`;
    if (messageCache.has(key)) return messageCache.get(key)!;
    let msg: Message | null = null;
    try {
      msg = (await store.message(sessionId, seq)) ?? null;
    } catch {
      msg = null;
    }
    messageCache.set(key, msg);
    return msg;
  };

  const sessionCreatedIdsCache = new Map<string, Set<string>>();
  const getSessionCreatedTaskIds = async (sessionId: string): Promise<Set<string>> => {
    const cached = sessionCreatedIdsCache.get(sessionId);
    if (cached) return cached;
    let ids = new Set<string>();
    try {
      const { rows } = await store.sharedMessages(sessionId);
      ids = extractCreatedTaskIdsFromMessages(rows);
    } catch {
      ids = new Set<string>();
    }
    sessionCreatedIdsCache.set(sessionId, ids);
    return ids;
  };

  for (const employeeId of memberEmployees) {
    const rawRows = await store.listUngroupedEmployeeTasks(employeeId, sinceMs, limitPerEmployee);
    scanned += rawRows.length;
    if (!rawRows.length) continue;

    const candidates: CandidateTask[] = [];
    const candidateById = new Map<string, CandidateTask>();

    for (const row of rawRows) {
      if (!row || !nonEmptyString(row.id) || row.employee !== employeeId) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(row.data));
      } catch {
        // Malformed individual JSON row — skip safely without crashing startup.
        continue;
      }
      if (!isPlainObject(parsed)) continue;
      const createdNum =
        typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt)
          ? parsed.createdAt
          : Number(row.created) || 0;
      const candidate: CandidateTask = {
        id: row.id,
        employee: employeeId,
        createdAt: createdNum,
        active: Number(row.active) || 0,
        task: parsed,
      };
      candidates.push(candidate);
      candidateById.set(candidate.id, candidate);
    }

    if (!candidates.length) continue;

    // Collect referenced task IDs and chatSource session IDs for batch fetch.
    const refTaskIds = new Set<string>();
    const refSessionIds = new Set<string>();
    for (const candidate of candidates) {
      const t = candidate.task;
      for (const field of ["origin", "parentId", "retryOf", "scheduleTemplateId", "spawnedFromScheduleTemplateId"] as const) {
        const ref = nonEmptyString(t[field]);
        if (ref && !candidateById.has(ref)) refTaskIds.add(ref);
      }
      const chatSource = parseChatSource(t.chatSource);
      if (chatSource) refSessionIds.add(chatSource.session);
    }

    const [fetchedRawTasks, sessionsById] = await Promise.all([
      safeEmployeeTasksByIds(store, [...refTaskIds]),
      safeSessionsByIds(store, [...refSessionIds]),
    ]);

    const fetchedById = new Map<string, TaskRecord>();
    for (const [id, entry] of fetchedRawTasks) {
      if (!entry || entry.employee !== employeeId || !isPlainObject(entry.task)) continue;
      const createdAt =
        typeof entry.task.createdAt === "number" && Number.isFinite(entry.task.createdAt)
          ? entry.task.createdAt
          : 0;
      fetchedById.set(id, { id, employee: entry.employee, createdAt, task: entry.task });
    }

    const resolved = new Map<string, RepairResolution>();
    const blocked = new Set<string>();

    const getTaskRecord = (taskId: string): TaskRecord | null => {
      const cand = candidateById.get(taskId);
      if (cand) return { id: cand.id, employee: cand.employee, createdAt: cand.createdAt, task: cand.task };
      return fetchedById.get(taskId) ?? null;
    };

    const getResolvedGroup = (
      taskId: string,
    ): { record: TaskRecord; group: TaskGroup; targetGroup: Group } | null => {
      if (!taskId) return null;
      const record = getTaskRecord(taskId);
      if (!record || record.employee !== employeeId) return null;

      const fromResolved = resolved.get(taskId);
      if (fromResolved) {
        const targetGroup = groupsById.get(fromResolved.group.groupId);
        if (isEmployeeInGroup(targetGroup, employeeId)) {
          return {
            record,
            group: cloneTaskGroup(fromResolved.group, targetGroup.name),
            targetGroup,
          };
        }
        return null;
      }

      const rawGroup = record.task.group;
      const groupId = isPlainObject(rawGroup) ? nonEmptyString(rawGroup.groupId) : "";
      if (!groupId) return null;
      const targetGroup = groupsById.get(groupId);
      if (!isEmployeeInGroup(targetGroup, employeeId)) return null;
      const normalized = normalizeTaskGroup(rawGroup, targetGroup);
      if (!normalized) return null;
      return { record, group: normalized, targetGroup };
    };

    // Lazy R5 receipt map per employee (only built if any unresolved candidate matches R5 precondition).
    let memberSessionReceipts: Map<string, { group: TaskGroup; chatSource: { session: string; seq: number } }> | null =
      null;
    const getMemberSessionReceipts = async () => {
      if (memberSessionReceipts) return memberSessionReceipts;
      memberSessionReceipts = new Map();
      const empGroups = groupsByEmployee.get(employeeId) || [];
      for (const group of empGroups) {
        const memberSession = nonEmptyString(group.memberSessions?.[employeeId]);
        if (!memberSession) continue;
        let rows: readonly Readonly<Message>[];
        try {
          rows = (await store.sharedMessages(memberSession)).rows;
        } catch {
          continue;
        }
        let currentUserMsg: Readonly<Message> | undefined;
        const callActions = new Map<string, string>();
        for (const m of rows) {
          if (!m) continue;
          if (m.role === "assistant" && Array.isArray(m.calls)) {
            for (const call of m.calls) {
              if (call?.id && typeof call.arguments?.action === "string") {
                callActions.set(call.id, call.arguments.action);
              }
            }
            continue;
          }
          if (m.role === "user") {
            currentUserMsg = m;
            continue;
          }
          if (m.role !== "tool" || m.error) continue;
          if (m.name !== "employee_task_create" && m.name !== "employee") continue;
          if (m.name === "employee" && m.callId) {
            const action = callActions.get(m.callId);
            if (action && action !== "add") continue;
          }
          if (!currentUserMsg || currentUserMsg.group?.groupId !== group.id) continue;
          const userSeq = Number(currentUserMsg.seq);
          if (!Number.isSafeInteger(userSeq) || userSeq <= 0) continue;
          const parsed = parseReceiptJson(m.text);
          if (!parsed || typeof parsed.id !== "string" || !parsed.id || parsed.exists === true) continue;
          if (memberSessionReceipts.has(parsed.id)) continue;
          const taskGroup = taskGroupFromMessage(currentUserMsg, group);
          if (!taskGroup) continue;
          memberSessionReceipts.set(parsed.id, {
            group: taskGroup,
            chatSource: { session: memberSession, seq: userSeq },
          });
        }
      }
      return memberSessionReceipts;
    };

    const resolveCandidate = async (candidate: CandidateTask): Promise<RepairResolution | null> => {
      const task = candidate.task;

      // R0 (Column drift): task.group.groupId already present in JSON while SQL group_id IS NULL.
      const existingJsonGroupId = isPlainObject(task.group) ? nonEmptyString(task.group.groupId) : "";
      if (existingJsonGroupId) {
        const targetGroup = groupsById.get(existingJsonGroupId);
        if (!isEmployeeInGroup(targetGroup, employeeId)) {
          // Existing JSON group points to deleted group or non-member employee — never overwrite.
          blocked.add(candidate.id);
          return null;
        }
        const normalized = normalizeTaskGroup(task.group, targetGroup);
        if (normalized) {
          return { group: normalized, rule: "R0" };
        }
        // Preserve partial drifted task.group object with refreshed group name if requester missing.
        return {
          group: { ...(task.group as TaskGroup), groupId: targetGroup.id, name: targetGroup.name },
          rule: "R0",
        };
      }

      const origin = nonEmptyString(task.origin);
      const chainId = nonEmptyString(task.chainId);
      const scheduleTemplateId = nonEmptyString(task.scheduleTemplateId);
      const spawnedFromScheduleTemplateId = nonEmptyString(task.spawnedFromScheduleTemplateId);
      const parentId = nonEmptyString(task.parentId);
      const retryOf = nonEmptyString(task.retryOf);

      // R1 (Direct task-spawned non-chain orphan): origin non-empty AND !chainId AND !scheduleTemplateId.
      if (origin && origin !== candidate.id && !chainId && !scheduleTemplateId) {
        const parent = getResolvedGroup(origin);
        if (parent && parent.record.createdAt <= candidate.createdAt + PARENT_CLOCK_SKEW_MS) {
          return { group: parent.group, rule: "R1" };
        }
      }

      // R2 (Schedule child / recurring-spawned orphan).
      for (const templateRef of [scheduleTemplateId, spawnedFromScheduleTemplateId]) {
        if (!templateRef || templateRef === candidate.id) continue;
        const parent = getResolvedGroup(templateRef);
        if (parent) {
          return { group: parent.group, rule: "R2" };
        }
      }

      // R3 (Group chatSource provenance — survives parent deletion).
      const chatSource = parseChatSource(task.chatSource);
      if (chatSource) {
        const session = sessionsById.get(chatSource.session);
        const sessionGroupId = nonEmptyString(session?.groupId);
        const sessionOwnerMatch = !session?.employeeId || session.employeeId === employeeId;
        if (sessionGroupId && sessionOwnerMatch) {
          const targetGroup = groupsById.get(sessionGroupId);
          if (isEmployeeInGroup(targetGroup, employeeId)) {
            const msg = await getMessageCached(chatSource.session, chatSource.seq);
            let matchingParentGroup: TaskGroup | null = null;
            for (const ref of [origin, parentId, retryOf, scheduleTemplateId, spawnedFromScheduleTemplateId]) {
              if (!ref || ref === candidate.id) continue;
              const parent = getResolvedGroup(ref);
              if (parent && parent.group.groupId === sessionGroupId) {
                matchingParentGroup = parent.group;
                break;
              }
            }
            if (msg) {
              if (msg.group?.groupId === sessionGroupId) {
                if (matchingParentGroup) {
                  return { group: matchingParentGroup, rule: "R3" };
                }
                const built = taskGroupFromMessage(msg, targetGroup);
                if (built) {
                  return { group: built, rule: "R3" };
                }
              }
            } else if (matchingParentGroup) {
              return { group: matchingParentGroup, rule: "R3" };
            }
          }
        }
      }

      // R4 (Chained orphan with non-group/missing chatSource):
      // ONLY if corroborated by a non-error tool receipt inside same-employee group parent's execution sessions.
      if (chainId) {
        const spawnerIds = [...new Set([origin, parentId, retryOf].filter((ref) => ref && ref !== candidate.id))];
        const checkedSessions = new Set<string>();
        const candidateGroupIds = new Set<string>();
        for (const ref of spawnerIds) {
          const parent = getResolvedGroup(ref);
          if (!parent) continue;
          candidateGroupIds.add(parent.group.groupId);
          for (const sessionId of collectTaskExecutionSessions(parent.record.task)) {
            if (checkedSessions.has(sessionId)) continue;
            checkedSessions.add(sessionId);
            const createdIds = await getSessionCreatedTaskIds(sessionId);
            if (createdIds.has(candidate.id)) {
              return { group: parent.group, rule: "R4" };
            }
          }
        }
        // Also check already-loaded same-chain tasks in the same group (covers sibling-in-chain spawning).
        if (candidateGroupIds.size) {
          const chainSiblings: TaskRecord[] = [];
          for (const rec of candidateById.values()) {
            if (rec.id !== candidate.id && rec.task.chainId === chainId) {
              chainSiblings.push({ id: rec.id, employee: rec.employee, createdAt: rec.createdAt, task: rec.task });
            }
          }
          for (const rec of fetchedById.values()) {
            if (rec.id !== candidate.id && rec.task.chainId === chainId) {
              chainSiblings.push(rec);
            }
          }
          for (const sibling of chainSiblings) {
            const sibResolved = getResolvedGroup(sibling.id);
            if (!sibResolved || !candidateGroupIds.has(sibResolved.group.groupId)) continue;
            for (const sessionId of collectTaskExecutionSessions(sibling.task)) {
              if (checkedSessions.has(sessionId)) continue;
              checkedSessions.add(sessionId);
              const createdIds = await getSessionCreatedTaskIds(sessionId);
              if (createdIds.has(candidate.id)) {
                return { group: sibResolved.group, rule: "R4" };
              }
            }
          }
        }
      }

      // R5 (Missed taskLink fallback): ONLY when !task.chatSource && !task.origin && !task.schedule.
      const hasAnyChatSource = Boolean(
        isPlainObject(task.chatSource) && nonEmptyString(task.chatSource.session),
      );
      if (!hasAnyChatSource && !origin && !task.schedule) {
        const receipts = await getMemberSessionReceipts();
        const found = receipts.get(candidate.id);
        if (found) {
          const targetGroup = groupsById.get(found.group.groupId);
          if (isEmployeeInGroup(targetGroup, employeeId)) {
            return {
              group: cloneTaskGroup(found.group, targetGroup.name),
              chatSource: { ...found.chatSource },
              rule: "R5",
            };
          }
        }
      }

      return null;
    };

    // Fixed-point loop (up to 5 passes) for multi-hop P -> C1 -> C2 and template -> childRun.
    for (let pass = 0; pass < MAX_RESOLUTION_PASSES; pass++) {
      let progress = 0;
      for (const candidate of candidates) {
        if (resolved.has(candidate.id) || blocked.has(candidate.id)) continue;
        const resolution = await resolveCandidate(candidate);
        if (resolution) {
          resolved.set(candidate.id, resolution);
          progress++;
        }
      }
      if (progress === 0) break;
    }

    // Persist resolved tasks atomically via Store.backfillEmployeeTaskGroup.
    for (const candidate of candidates) {
      const resolution = resolved.get(candidate.id);
      if (!resolution) continue;
      let updated = false;
      try {
        updated = await store.backfillEmployeeTaskGroup(candidate.id, employeeId, (fresh) => {
          if (!isPlainObject(fresh)) return null;
          const existingGroupId = isPlainObject(fresh.group) ? nonEmptyString(fresh.group.groupId) : "";
          if (existingGroupId && existingGroupId !== resolution.group.groupId) {
            return null;
          }
          const nextTask: Record<string, unknown> = {
            ...fresh,
            group: cloneTaskGroup(resolution.group),
          };
          const freshHasChatSource = Boolean(
            isPlainObject(fresh.chatSource) && nonEmptyString(fresh.chatSource.session),
          );
          if (resolution.chatSource && !freshHasChatSource) {
            nextTask.chatSource = { ...resolution.chatSource };
          }
          return {
            data: JSON.stringify(nextTask),
            groupId: resolution.group.groupId,
          };
        });
      } catch {
        // A single failed row does not stop the rest of the repair.
        updated = false;
      }
      if (updated) {
        repaired++;
        groupsTouchedSet.add(resolution.group.groupId);
        repairedTaskIds.push(candidate.id);
      }
    }
  }

  const groupsTouched = [...groupsTouchedSet];
  if (repaired > 0) {
    log(
      `[Vega] [repair] backfilled group attribution for ${repaired} task(s) across ${groupsTouched.length} group(s)`,
    );
  }

  return { scanned, repaired, groupsTouched, repairedTaskIds };
}
