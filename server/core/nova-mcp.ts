import type { Engine } from "./engine";
import type { ExternalMcpRecord } from "./external-mcp";
import type { User } from "./auth";
import type { Task } from "./employee";
import type { Obj } from "./util";
import { novaCatalog, novaDestinations, safeNovaLabel } from "./nova-catalog";
import { loadTaskBrief } from "./phase-context";
import { detectGitInfo, ensure, explicitNovaGrant, hash, sanitizeRepoUrl } from "./nova-git";

const fields: Record<string, string[]> = {
  nova_tasks: [],
  nova_verify: ["target", "requestId", "stage", "criteria"],
  nova_result: ["target", "requestId"],
  nova_preview: ["target", "taskId"],
  nova_take: ["target", "taskId", "requestId"],
};

const optionalFields: Record<string, string[]> = {
  nova_tasks: ["target", "mode", "cursor", "query", "status", "limit", "repo"],
  nova_verify: ["repo", "branch", "ref", "sha", "tree", "suite", "executor", "title"],
  nova_result: ["taskId", "sha"],
  nova_preview: [],
  nova_take: ["revision"],
};

/** Tool discovery is ordinary MCP; invocation proves the actual scope. */
export function novaTools() {
  return Object.entries(fields).map(([name, required]) => ({
    name,
    description: "Nova handoff · " + name,
    inputSchema: {
      type: "object" as const,
      required,
      additionalProperties: false,
      properties: Object.fromEntries(
        [...required, ...(optionalFields[name] || [])].map((k) => [
          k,
          { type: k === "limit" ? "integer" : "string" },
        ]),
      ),
    },
  }));
}

const clean = (s: unknown, n = 2000) =>
  String(s || "")
    .slice(0, n)
    .replace(/(?:https?:\/\/)[^/\s]+@/gi, "https://[hidden]@")
    .replace(
      /(?:^|[\s"'(=：:\x60\[])(?:file:\/\/|[A-Za-z]:[\\/]|\\\\|\/(?!\/))[^\s，。"'、)]+/g,
      " [路径已隐藏]",
    )
    .replace(
      /(?:Bearer\s+|(?:api[_-]?key|cookie|token|secret|password)\s*[:=]\s*)[^\s]+|(?:gh[pousr]_|sk-|vmcp_)[\w-]{12,}/gi,
      "[hidden]",
    );

const summary = (t: Task) => ({
  taskId: t.id,
  title: safeNovaLabel(t.title || t.chainTitle || t.text || t.id) || "未命名任务",
  status: t.status,
});

function normalizeBranch(branch?: unknown, ref?: unknown): { branch?: string; ref?: string } {
  const b = typeof branch === "string" ? branch.trim() : "";
  const r = typeof ref === "string" ? ref.trim() : "";
  const derivedBranch = b || (r.startsWith("refs/heads/") ? r.slice("refs/heads/".length) : "");
  const cleanBranch =
    derivedBranch && derivedBranch.length <= 200 && !/[\r\n\0]/.test(derivedBranch)
      ? derivedBranch
      : undefined;
  const cleanRef =
    r && r.length <= 230 && !/[\r\n\0]/.test(r)
      ? r
      : cleanBranch
        ? "refs/heads/" + cleanBranch
        : undefined;
  return {
    ...(cleanBranch && { branch: cleanBranch }),
    ...(cleanRef && { ref: cleanRef }),
  };
}

function normalizeRepo(raw?: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500 || /[\r\n\0]/.test(trimmed)) return undefined;
  return sanitizeRepoUrl(trimmed) || clean(trimmed, 240);
}

function normalizeSha(raw?: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return /^[a-f0-9]{7,40}$/i.test(trimmed) ? trimmed : undefined;
}

async function latestSessionReply(engine: Engine, sessionId?: string): Promise<string> {
  if (!sessionId) return "";
  try {
    const page = await engine.store.messagePage(sessionId, { limit: 20 });
    const latest = [...page.messages]
      .reverse()
      .find((m) => m.role === "assistant" && !m.notice && !m.runtime && String(m.text || "").trim());
    return latest?.text ? clean(latest.text, 2000) : "";
  } catch {
    return "";
  }
}

async function report(engine: Engine, t: Task) {
  const brief = t.workSession ? await loadTaskBrief(engine.store, t.workSession) : undefined;
  const phases = brief?.phases || [];
  const evidence = phases.slice(-20).map((p) => ({
    id: p.phaseSession,
    role: p.role,
    status: p.status,
    verification: p.verificationStatus,
    checks: p.passedChecks?.slice(0, 10).map((s) => clean(s, 300)),
    failures: p.failedChecks?.slice(0, 10).map((s) => clean(s, 300)),
    media: [...(p.screenshots || []), ...(p.videos || [])]
      .slice(0, 6)
      .map((a) => a.url.split("?")[0])
      .filter((s) => /^\/api\/(files|blobs)\//.test(s)),
    result: clean(p.resultSummary, 500),
  }));
  const unverified = [...(t.caveats || []), ...phases.flatMap((p) => p.unmetChecks || [])]
    .map((s) => clean(s, 500))
    .filter(Boolean);
  const remaining = (t.plan || [])
    .filter((s: Obj) => !["completed", "cancelled"].includes(s.status))
    .map((s: Obj) => clean(s.content || s.text || s.title, 400))
    .filter(Boolean);
  for (const item of [t.waiting, t.checkpoint]) {
    if (item && !remaining.includes(clean(item))) remaining.push(clean(item));
  }
  let conclusion = clean(t.summary || t.waiting || t.result || t.error || t.checkpoint, 2400);
  if (!conclusion) conclusion = await latestSessionReply(engine, t.workSession);
  return {
    ...summary(t),
    prompt: clean(t.text, 3000),
    conclusion,
    evidence,
    unverified,
    remaining,
    proof: clean(t.completion, 2000),
  };
}

function buildHandoffPrompt(
  criteria: string,
  meta: { repo?: string; branch?: string; sha?: string },
) {
  const header = [
    "【来自 Nova 的交接任务】",
    meta.repo ? `仓库：${meta.repo}` : "",
    meta.branch ? `分支：${meta.branch}` : "",
    meta.sha ? `提交：${meta.sha}` : "",
  ].filter(Boolean);
  return header.join("\n") + "\n\n" + criteria.trim();
}

async function resolveTaskForPreview(
  engine: Engine,
  user: User,
  record: ExternalMcpRecord,
  target: string,
  taskId: string,
): Promise<{ task: Task; ownerId: string }> {
  if (record.groups.includes(target)) {
    const group = await engine.groups.mine(user, target);
    const row = await engine.store.employeeTask(taskId);
    const task = row?.task as Task | undefined;
    const memberIds = new Set(group.employees.map((e) => e.id));
    ensure(
      task &&
        row &&
        memberIds.has(row.employee) &&
        (row.group_id === target ||
          task.group?.groupId === target ||
          task.novaVerify?.groupId === target ||
          task.novaHandoff?.groupId === target),
      "未找到该群聊任务",
    );
    return { task, ownerId: user.id };
  }
  ensure(record.employees.includes(target), "未授权该连接或目标");
  const explicit = explicitNovaGrant(record, target);
  if (explicit) ensure(explicit.actions.includes("read"), "当前连接没有相应权限");
  const employee = (await engine.employee.all()).find((e) => e.employeeId === target);
  ensure(employee && !employee.deleting && !employee.resetting && (await employee.accessible(user)), "目标不可用");
  ensure((await employee.profile()).ownerId === user.id, "仅支持本人所属目标");
  const task = await employee.findTask(taskId);
  ensure(task, "任务不存在");
  return { task, ownerId: user.id };
}

async function buildTaskSnapshot(engine: Engine, ownerId: string, task: Task) {
  const detail = await report(engine, task);
  const stored = (task.novaHandoff || task.novaVerify) as
    | { repo?: string; branch?: string; ref?: string; sha?: string }
    | undefined;
  const detected = await detectGitInfo(ownerId, task.cwd);
  const repo = normalizeRepo(stored?.repo) || detected.repo;
  const { branch, ref } = normalizeBranch(stored?.branch || detected.branch, stored?.ref || detected.ref);
  const sha = normalizeSha(stored?.sha) || detected.sha;
  const gitMeta = {
    ...(repo && { repo }),
    ...(branch && { branch }),
    ...(ref && { ref }),
    ...(sha && { sha }),
  };
  const revision = hash(
    JSON.stringify([task.id, task.status, task.revision, task.planRevision, detail, gitMeta]),
  );
  return { ...detail, ...gitMeta, revision };
}

function buildResultLog(item: Obj, info: Obj, verdict: string) {
  const text = JSON.stringify(
    {
      taskId: item.taskId,
      requestId: item.requestId,
      stage: item.stage,
      ...(item.repo && { repo: item.repo }),
      ...(item.branch && { branch: item.branch }),
      ...(item.ref && { ref: item.ref }),
      ...(item.sha && { sha: item.sha }),
      verdict,
      status: info.status,
      criteria: item.criteria,
      conclusion: info.conclusion,
      proof: info.proof,
      evidence: info.evidence,
      remaining: info.remaining,
      unverified: info.unverified,
    },
    null,
    2,
  );
  return { text, sha256: hash(text) };
}

export async function novaCall(
  engine: Engine,
  user: User,
  record: ExternalMcpRecord,
  name: string,
  a: Obj,
) {
  ensure(user.id === record.ownerId && !user.disabled, "未授权该连接或目标");
  ensure(Object.hasOwn(fields, name) && a && typeof a === "object" && !Array.isArray(a), "交接参数无效");
  const keys = Object.keys(a);
  const scalar = (k: string, max = 12000) => typeof a[k] === "string" && a[k].length <= max;

  if (name === "nova_tasks" && a.mode) {
    if (a.mode === "catalog") {
      ensure(
        keys.every(
          (k) =>
            ["mode", "cursor", "query", "status", "limit"].includes(k) &&
            (k === "limit" ? typeof a[k] === "number" : scalar(k, 2048)),
        ),
        "任务搜索参数无效",
      );
      return novaCatalog(engine, user, record, a);
    }
    ensure(
      a.mode === "destinations" && keys.every((k) => ["mode", "repo"].includes(k) && scalar(k, 1000)),
      "送验对象参数无效",
    );
    return novaDestinations(engine, user, record, a.repo);
  }

  const required = name === "nova_tasks" ? ["target"] : fields[name];
  const allowed = new Set([...required, ...(optionalFields[name] || [])]);
  ensure(
    keys.every((k) => allowed.has(k) && scalar(k)) &&
      required.every((k) => scalar(k) && String(a[k]).trim()),
    "交接参数无效",
  );

  const target = String(a.target);
  const isGroup = record.groups.includes(target);
  const isBot = record.employees.includes(target);
  ensure(isGroup || isBot, "未授权该连接或目标");

  if (name === "nova_tasks") {
    if (isGroup) {
      const group = await engine.groups.mine(user, target);
      const rows = (await engine.store.all(
        "SELECT id, data FROM employee_tasks WHERE group_id=? ORDER BY created DESC, seq DESC LIMIT 40",
        group.id,
      )) as { id: string; data: string }[];
      const tasks = rows
        .map((r) => {
          try {
            return JSON.parse(r.data) as Task;
          } catch {
            return undefined;
          }
        })
        .filter((t): t is Task => !!t && !t.silent)
        .map(summary);
      return {
        actions: user.role === "viewer" ? ["read"] : ["read", "verify", "take"],
        tasks,
      };
    }
    const explicit = explicitNovaGrant(record, target);
    if (explicit) ensure(explicit.actions.includes("read"), "当前连接没有相应权限");
    const employee = (await engine.employee.all()).find((e) => e.employeeId === target);
    ensure(employee && !employee.deleting && !employee.resetting && (await employee.accessible(user)), "目标不可用");
    ensure((await employee.profile()).ownerId === user.id, "仅支持本人所属目标");
    const scope = hash(JSON.stringify([record.id, user.id, target]));
    const allTasks = (await employee.state({ runs: false })).tasks
      .filter((t) => !t.silent && !t.group)
      .sort((x, y) => y.createdAt - x.createdAt || x.id.localeCompare(y.id));
    const cursorFor = (id: string) => hash(JSON.stringify([scope, "tasks-cursor", id]));
    const start = a.cursor ? allTasks.findIndex((t) => cursorFor(t.id) === a.cursor) + 1 : 0;
    ensure(!a.cursor || start > 0, "列表变化，请刷新");
    const page = allTasks.slice(start, start + 40);
    const defaultActions = user.role === "viewer" ? ["read"] : ["read", "verify", "take"];
    return {
      actions: explicit ? explicit.actions : defaultActions,
      tasks: page.map(summary),
      cursor: allTasks.length > start + page.length ? cursorFor(page.at(-1)!.id) : undefined,
    };
  }

  if (name === "nova_preview" || name === "nova_take") {
    if (isBot) {
      const explicit = explicitNovaGrant(record, target);
      if (explicit && name === "nova_take")
        ensure(explicit.actions.includes("read") && explicit.actions.includes("take"), "当前连接没有相应权限");
    }
    if (name === "nova_take") {
      ensure(/^[\w-]{8,80}$/.test(a.requestId), "无效请求 ID");
      const reqKey = hash(JSON.stringify([record.id, user.id, target, a.taskId, a.requestId]));
      const existing = await engine.store.object<Obj>("nova-taken", reqKey);
      if (existing) return existing;
      const { task, ownerId } = await resolveTaskForPreview(engine, user, record, target, a.taskId);
      const snapshot = await buildTaskSnapshot(engine, ownerId, task);
      const taken = { ...snapshot, requestId: a.requestId, taken: true };
      await engine.store.save("nova-taken", reqKey, taken);
      return taken;
    }
    const { task, ownerId } = await resolveTaskForPreview(engine, user, record, target, a.taskId);
    return buildTaskSnapshot(engine, ownerId, task);
  }

  // nova_verify / nova_result
  ensure(/^[\w-]{8,80}$/.test(a.requestId), "无效请求 ID");
  const scope = hash(JSON.stringify([record.id, user.id, target]));
  const request = hash(scope + ":" + a.requestId);
  const key = "nova-handoff:" + request;

  return engine.handoffs.withTransferLock("nova-route:" + request, async () => {
    let item = await engine.store.object<Obj>("nova-receipt", key);

    if (name === "nova_verify") {
      ensure(user.role !== "viewer", "只读账号不能派发任务");
      ensure(/^[a-zA-Z0-9_-]{1,80}$/.test(a.stage), "Stage 标识无效");
      const criteria = String(a.criteria || "").trim();
      ensure(criteria.length > 0 && criteria.length <= 12000, "交接内容不能为空或过长");
      const repo = normalizeRepo(a.repo);
      const { branch, ref } = normalizeBranch(a.branch, a.ref);
      const sha = normalizeSha(a.sha);
      const candidate = {
        stage: a.stage,
        criteria,
        ...(repo && { repo }),
        ...(branch && { branch }),
        ...(ref && { ref }),
        ...(sha && { sha }),
      };
      const fingerprint = hash(JSON.stringify(candidate));

      if (item) {
        ensure(item.fingerprint === fingerprint, "相同 ID 的交接内容已改变");
      } else if (isGroup) {
        const group = await engine.groups.mine(user, target);
        let text = buildHandoffPrompt(criteria, { repo, branch, sha });
        const people = await engine.groups.people(group);
        const awakeBots = people.filter((p) => p.kind === "employee" && !p.sleeping);
        if (a.executor) {
          const picked = awakeBots.find((p) => p.id === a.executor);
          if (picked && !text.includes("@" + picked.name)) text = `@${picked.name} ${text}`;
        } else if (awakeBots.length === 1 && !/(?:^|[\s,。])@\S/.test(text)) {
          text = `@${awakeBots[0].name} ${text}`;
        }
        const saved = await engine.groups.send(user, group.id, {
          text,
          clientMessageId: "nova_" + request.slice(0, 40),
        });
        item = {
          ...candidate,
          kind: "group",
          groupId: group.id,
          sentSeq: saved.seq,
          sentAt: Date.now(),
          taskId: `group:${group.id}:${saved.seq}`,
          requestId: a.requestId,
          fingerprint,
        };
        await engine.store.save("nova-receipt", key, item);
      } else {
        const explicit = explicitNovaGrant(record, target);
        if (explicit) {
          ensure(explicit.actions.includes("read") && explicit.actions.includes("verify"), "当前连接没有相应权限");
        }
        const employee = (await engine.employee.all()).find((e) => e.employeeId === target);
        ensure(employee && !employee.deleting && !employee.resetting && (await employee.manageable(user)), "目标不可用");
        const profile = await employee.profile();
        ensure(profile.ownerId === user.id, "仅支持本人所属目标");
        ensure(!profile.sleeping, "目标正在休眠，尚未派单");

        const text = buildHandoffPrompt(criteria, { repo, branch, sha });
        const decision = await employee.intake(
          {
            id: key,
            item: { kind: "assignment", id: key },
            at: Date.now(),
            kind: "assignment",
            text,
            userInitiated: true,
          },
          Date.now(),
          { actorId: user.id },
        );
        ensure(decision.action === "start" && decision.taskId, "任务未接收");
        const entry = {
          ...candidate,
          kind: "employee",
          taskId: decision.taskId,
          requestId: a.requestId,
          fingerprint,
        };
        await employee.update((s) => {
          const t = employee.task(s, decision.taskId);
          t.novaHandoff = { ...entry, scope, configId: record.id };
        });
        await engine.store.save("nova-receipt", key, entry);
        item = entry;
      }
    }

    if (!item) return { verdict: "missing" };
    ensure(!a.taskId || item.taskId === a.taskId, "请求与持久化的任务不匹配");

    if (item.kind === "group") {
      const group = await engine.groups.mine(user, item.groupId);
      const page = await engine.store.messagePage(group.session, { after: item.sentSeq });
      const replies = page.messages.filter(
        (m) => m.role === "assistant" && !m.notice && !m.runtime && String(m.text || "").trim(),
      );
      const rows = (await engine.store.all(
        "SELECT employee, data FROM employee_tasks WHERE group_id=? AND created>=? ORDER BY created DESC, seq DESC LIMIT 40",
        group.id,
        Number(item.sentAt || 0) - 5000,
      )) as { employee: string; data: string }[];
      const employees = new Map((await engine.employee.all()).map((e) => [e.employeeId, e]));
      const spawned: Task[] = [];
      for (const row of rows) {
        try {
          const t = JSON.parse(row.data) as Task;
          if (
            t.group?.dispatch?.requestSeq === item.sentSeq ||
            t.group?.sourceSeqs?.includes(item.sentSeq)
          ) {
            spawned.push(t);
          }
        } catch { /* ignore malformed row */ }
      }
      const memberBusy = Object.values(group.memberSessions).some((s) => engine.active.has(s));
      const taskBusy = spawned.some(
        (t) =>
          !["done", "failed", "cancelled", "waiting", "stopped", "approval", "sealed"].includes(t.status) ||
          employees.get(t.employeeId)?.busy.has(t.id) ||
          engine.handoffs.hasRunningWork(t),
      );
      if (memberBusy || taskBusy || (!spawned.length && !replies.length)) {
        return {
          ...item,
          title: safeNovaLabel(group.name),
          status: "running",
          conclusion: "",
          proof: "",
          evidence: [],
          remaining: [],
          unverified: [],
          verdict: "pending",
        };
      }
      const reports = await Promise.all(spawned.map((t) => report(engine, t)));
      const replyText = replies
        .map((m) => (m.author?.name ? `${m.author.name}：${clean(m.text, 1500)}` : clean(m.text, 1500)))
        .join("\n\n");
      const conclusion = [
        ...reports.map((r) => r.conclusion).filter(Boolean),
        ...(replyText ? [replyText] : []),
      ]
        .join("\n\n")
        .slice(0, 4000);
      const proof = reports.map((r) => r.proof).filter(Boolean).join("\n\n").slice(0, 2000);
      const evidence = reports.flatMap((r) => r.evidence).slice(0, 20);
      const remaining = [...new Set(reports.flatMap((r) => r.remaining))];
      const unverified = [...new Set(reports.flatMap((r) => r.unverified))];
      let verdict = "passed";
      if (spawned.some((t) => t.status === "failed")) verdict = "failed";
      else if (
        spawned.some((t) => ["waiting", "approval"].includes(t.status) || t.deliveryQuality === "partial") ||
        remaining.length ||
        unverified.length
      )
        verdict = "partial";
      else if (spawned.length && spawned.every((t) => ["cancelled", "stopped"].includes(t.status)))
        verdict = "blocked";
      const info = {
        taskId: item.taskId,
        title: safeNovaLabel(group.name),
        status: verdict === "failed" ? "failed" : "done",
        conclusion,
        proof,
        evidence,
        remaining,
        unverified,
      };
      return { ...item, ...info, verdict, log: buildResultLog(item, info, verdict) };
    }

    const employee = (await engine.employee.all()).find((e) => e.employeeId === target);
    ensure(employee && !employee.deleting && !employee.resetting && (await employee.accessible(user)), "目标不可用");
    const t = await employee.findTask(item.taskId);
    if (!t) return { verdict: "missing" };
    const info = await report(engine, t);
    const active =
      !["done", "failed", "cancelled", "waiting", "stopped", "approval", "sealed"].includes(t.status) ||
      employee.busy.has(t.id) ||
      engine.handoffs.hasRunningWork(t);
    if (active) return { ...item, ...info, verdict: "pending" };
    let verdict = "passed";
    if (t.status === "failed") verdict = "failed";
    else if (t.status === "cancelled" || t.status === "stopped") verdict = "blocked";
    else if (
      t.status === "waiting" ||
      t.status === "approval" ||
      t.deliveryQuality === "partial" ||
      info.remaining.length ||
      info.unverified.length
    )
      verdict = "partial";
    return { ...item, ...info, verdict, log: buildResultLog(item, info, verdict) };
  });
}
