import { createHmac, timingSafeEqual } from "node:crypto";
import type { User } from "./auth";
import type { Task } from "./employee";
import type { Engine } from "./engine";
import { type ExternalMcpRecord } from "./external-mcp";
import { ensure, explicitNovaGrant, sanitizeRepoUrl } from "./nova-git";
import type { Obj } from "./util";

const statuses = new Set([
  "all",
  "paused",
  "queued",
  "running",
  "recovering",
  "deferred",
  "waiting",
  "approval",
  "stopped",
  "done",
  "failed",
  "cancelled",
  "sealed",
]);
type Source = { type: "employee" | "group"; id: string; name: string };
type Row = {
  seq: number;
  created: number;
  id: string;
  employee: string;
  group_id?: string | null;
  status?: string;
  data: string;
};
type Position = [number, number];

export const novaGroupCatalogKind = (configId: string, groupId: string) =>
  "nova-group-catalog:" + configId + ":" + groupId;

export const novaReasons = {
  not_manageable: "当前连接没有对应的发送或接回权限",
  task_running: "任务正在运行，可预览或带回当前进展",
} as const;
const failure = (reasonCode: keyof typeof novaReasons) => ({
  reasonCode,
  reason: novaReasons[reasonCode],
});

export function safeNovaLabel(value: unknown, max = 120) {
  return String(value || "")
    .split(/\r?\n/, 1)[0]
    .replace(/(?:https?:\/\/)[^\s/]+@/gi, "[凭据已隐藏]@")
    .replace(
      /(?:^|[\s"'(=：:\x60\[])(?:file:\/\/|[A-Za-z]:[\\/]|\\\\|\/(?!\/))[^\s，。"'、)]+/g,
      " [路径已隐藏]",
    )
    .replace(
      /(?:Bearer\s+|(?:token|password|secret)\s*[:=]\s*)[^\s]+|(?:vmcp_|gh[pousr]_|sk-)[\w-]{10,}/gi,
      "[凭据已隐藏]",
    )
    .trim()
    .slice(0, max);
}

const normalized = (s: string) => s.normalize("NFKC").toLocaleLowerCase();

function cursorKey(record: ExternalMcpRecord, query: string, status: string) {
  return JSON.stringify(["nova-catalog-v1", record.id, record.ownerId, query, status]);
}
function signature(record: ExternalMcpRecord, scope: string, body: string) {
  return createHmac("sha256", record.tokenHash!).update(scope + "\n" + body).digest();
}
function encode(record: ExternalMcpRecord, scope: string, pos: Position) {
  const body = Buffer.from(JSON.stringify(pos)).toString("base64url");
  return body + "." + signature(record, scope, body).toString("base64url");
}
function decode(record: ExternalMcpRecord, scope: string, cursor: unknown): Position | undefined {
  if (!cursor) return;
  ensure(
    typeof cursor === "string" && /^[a-zA-Z0-9_-]{2,100}\.[a-zA-Z0-9_-]{43}$/.test(cursor),
    "任务列表游标无效",
  );
  const [body, mac] = cursor.split("."),
    proof = Buffer.from(mac, "base64url");
  ensure(
    proof.length === 32 && timingSafeEqual(proof, signature(record, scope, body)),
    "任务列表已变化，请重新搜索",
  );
  const loc: unknown = JSON.parse(Buffer.from(body, "base64url").toString());
  ensure(
    Array.isArray(loc) && loc.length === 2 && loc.every((n) => Number.isSafeInteger(n) && n >= 0),
    "任务列表游标无效",
  );
  return loc as Position;
}

async function novaSources(engine: Engine, user: User, record: ExternalMcpRecord): Promise<Source[]> {
  const visible: Source[] = [];
  for (const id of record.employees) {
    const profile =
      id === "default"
        ? await engine.store.get<{ id?: string; ownerId?: string; name?: string }>("employee", {})
        : await engine.store.object<{ id: string; ownerId?: string; name?: string }>("employee", id);
    if (profile?.ownerId === user.id) visible.push({ type: "employee", id, name: profile.name || id });
  }
  for (const id of record.groups) {
    const group = await engine.groups.get(id);
    if (group?.users.includes(user.id)) visible.push({ type: "group", id, name: group.name });
  }
  return visible;
}

function taskMeta(task: Task) {
  const handoff = (task.novaHandoff || task.novaVerify) as
    | { repo?: string; branch?: string; ref?: string; sha?: string }
    | undefined;
  const rawRepo = typeof handoff?.repo === "string" ? handoff.repo.trim() : "";
  const repo =
    sanitizeRepoUrl(rawRepo) ||
    (rawRepo && !/^(?:file:\/\/|[A-Za-z]:[\\/]|\\\\|\/)/.test(rawRepo)
      ? safeNovaLabel(rawRepo, 200)
      : undefined);
  const rawRef = typeof handoff?.ref === "string" && /^refs\/heads\/[a-zA-Z0-9_./-]+$/.test(handoff.ref)
    ? handoff.ref
    : undefined;
  const rawBranch = typeof handoff?.branch === "string" && handoff.branch.trim()
    ? safeNovaLabel(handoff.branch, 200)
    : rawRef?.slice("refs/heads/".length);
  const sha = typeof handoff?.sha === "string" && /^[a-f0-9]{7,40}$/i.test(handoff.sha)
    ? handoff.sha
    : undefined;
  return {
    ...(repo && { repo }),
    ...(rawBranch && { branch: rawBranch }),
    ...(rawRef ? { ref: rawRef } : rawBranch ? { ref: "refs/heads/" + rawBranch } : {}),
    ...(sha && { sha }),
  };
}

export async function novaCatalog(
  engine: Engine,
  user: User,
  record: ExternalMcpRecord,
  input: Obj,
) {
  const query = normalized(String(input.query || "").trim()),
    status = String(input.status || "all");
  ensure(query.length <= 128 && statuses.has(status), "搜索关键字或任务状态不正确");
  const limit = Number(input.limit ?? 30);
  ensure(Number.isInteger(limit) && limit >= 1 && limit <= 60, "每页任务数须为 1 至 60");
  const scope = cursorKey(record, query, status),
    after = decode(record, scope, input.cursor);
  return engine.store.transaction(async () => {
    const visible = await novaSources(engine, user, record);
    const bots = new Map<string, Source>(),
      groups = new Map<string, Source>(),
      groupMembers = new Map<string, Set<string>>();
    const canTakeBot = new Set<string>();
    for (const target of visible) {
      if (target.type === "group") {
        const group = await engine.groups.get(target.id);
        if (group?.users.includes(user.id)) {
          groups.set(target.id, target);
          groupMembers.set(target.id, new Set(group.employees.map((e) => e.id)));
        }
        continue;
      }
      try {
        const explicit = explicitNovaGrant(record, target.id);
        if (explicit && !explicit.actions.includes("read")) continue;
        bots.set(target.id, target);
        if (!explicit || explicit.actions.includes("take")) canTakeBot.add(target.id);
      } catch {
        /* A hidden or revoked Bot need not erase other results. */
      }
    }
    const clauses: string[] = [],
      params: (string | number)[] = [];
    for (const [column, ids] of [
      ["employee", [...bots.keys()]],
      ["group_id", [...groups.keys()]],
    ] as const) {
      if (!ids.length) continue;
      clauses.push(
        "(" +
          column +
          " IN (" +
          ids.map(() => "?").join(",") +
          ")" +
          (column === "employee" ? " AND group_id IS NULL" : "") +
          ")",
      );
      params.push(...ids);
    }
    if (groups.size) {
      const kinds = [...groups.keys()].map((id) => novaGroupCatalogKind(record.id, id));
      clauses.push("id IN (SELECT id FROM objects WHERE kind IN (" + kinds.map(() => "?").join(",") + "))");
      params.push(...kinds);
    }
    if (!clauses.length) return { tasks: [] };
    let where = "(" + clauses.join(" OR ") + ")";
    if (after) {
      where += " AND (created < ? OR (created = ? AND seq < ?))";
      params.push(after[0], after[0], after[1]);
    }
    if (status === "paused") where += " AND status IN ('waiting','stopped','approval')";
    else if (status !== "all") {
      where += " AND status=?";
      params.push(status);
    }
    const scan = query ? 300 : 120;
    const rows = (await engine.store.all(
      "SELECT seq,created,id,employee,group_id,status,data FROM employee_tasks WHERE " +
        where +
        " ORDER BY created DESC,seq DESC LIMIT ?",
      ...params,
      scan + 1,
    )) as Row[];
    const tasks = [];
    const employees = new Map((await engine.employee.all()).map((e) => [e.employeeId, e]));
    let pos: Position | undefined,
      consumed = 0;
    for (const row of rows.slice(0, scan)) {
      if (tasks.length === limit) break;
      consumed++;
      pos = [Number(row.created), Number(row.seq)];
      let task: Task;
      try {
        task = JSON.parse(row.data);
      } catch {
        continue;
      }
      if (!task || task.silent || task.id !== row.id) continue;
      const groupProof = task.novaVerify?.groupId ? task.novaVerify : undefined;
      const groupId = groupProof?.groupId || task.group?.groupId;
      const source = groupId ? groups.get(groupId) : bots.get(row.employee);
      if (
        !source ||
        (groupId
          ? !groupMembers.get(groupId)?.has(row.employee) ||
            (groupProof ? groupProof.configId !== record.id || task.owner?.token !== user.id : row.group_id !== groupId)
          : !!row.group_id)
      )
        continue;
      const title = safeNovaLabel(task.title || task.chainTitle || task.text) || "未命名任务";
      const meta = taskMeta(task);
      const summaryText = task.summary || task.waiting || task.checkpoint
        ? safeNovaLabel(task.summary || task.waiting || task.checkpoint, 300)
        : undefined;
      if (
        query &&
        !normalized(
          [
            title,
            task.id,
            safeNovaLabel(source.name),
            meta.repo || "",
            meta.branch || "",
            meta.sha || "",
            summaryText || "",
          ].join(" "),
        ).includes(query)
      )
        continue;
      const emp = employees.get(row.employee);
      const running =
        ["queued", "running", "recovering", "deferred"].includes(task.status) ||
        emp?.busy.has(task.id) ||
        engine.handoffs.hasRunningWork(task);
      const allowedTake = groupId ? true : canTakeBot.has(row.employee);
      tasks.push({
        taskId: task.id,
        title,
        status: task.status,
        target: source.id,
        targetName: safeNovaLabel(source.name),
        source: source.type,
        createdAt: pos[0],
        canPreview: true,
        canTake: allowedTake,
        ...(running ? failure("task_running") : !allowedTake ? failure("not_manageable") : {}),
        ...meta,
        ...(summaryText && { summary: summaryText }),
      });
    }
    return { tasks, ...(pos && consumed < rows.length && { nextCursor: encode(record, scope, pos) }) };
  });
}

export async function novaDestinations(
  engine: Engine,
  user: User,
  record: ExternalMcpRecord,
  _repo?: string,
) {
  const visible = await novaSources(engine, user, record),
    targets = [];
  for (const target of visible) {
    const entry = { ...target, name: safeNovaLabel(target.name) };
    if (target.type === "group") {
      const canVerify = user.role !== "viewer";
      targets.push({ ...entry, canVerify, ...(!canVerify && failure("not_manageable")) });
      continue;
    }
    try {
      const bot = await engine.employee.for(target.id);
      if (bot.deleting || bot.resetting || !(await bot.manageable(user))) {
        targets.push({ ...entry, canVerify: false, ...failure("not_manageable") });
        continue;
      }
      const explicit = explicitNovaGrant(record, target.id);
      if (explicit && (!explicit.actions.includes("read") || !explicit.actions.includes("verify"))) {
        targets.push({ ...entry, canVerify: false, ...failure("not_manageable") });
        continue;
      }
      targets.push({ ...entry, canVerify: true });
    } catch {
      targets.push({ ...entry, canVerify: false, ...failure("not_manageable") });
    }
  }
  return { targets };
}
