import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../server/core/store";
import { Vault } from "../server/core/vault";
import { Employee, TaskNotRunningError } from "../server/core/employee";
import { Tools, mcpSessionKey, sessionExposesMcp } from "../server/core/tools";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { MCP } from "../server/core/mcp";
import type { Config } from "../server/core/config";

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    model: "p/light",
    scenes: {
      lightweight: [{ model: "p/light" }],
      coding: [{ model: "p/code" }],
      computer: [{ model: "p/vision" }],
    },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "http://127.0.0.1:1/v1",
        apiKey: "test",
        models: {
          light: { name: "light", contextWindow: 128000, maxOutputTokens: 4096 },
          code: { name: "code", contextWindow: 128000, maxOutputTokens: 4096 },
          vision: { name: "vision", contextWindow: 128000, maxOutputTokens: 4096, supportsImages: true },
        },
      },
    },
    ...overrides,
  };
}

async function employeeFixture() {
  const store = await Store.open(":memory:");
  const vault = new Vault(store);
  const events: Array<{ type: string; data: any }> = [];
  const employee = new Employee(store, vault, {
    run: async () => {},
    cancel: () => {},
    isRunning: () => false,
    emit: (type, data) => events.push({ type, data }),
    config: () => baseConfig(),
  });
  employee.closed = true;
  return { store, vault, employee, events };
}

test("A1.4: lazy MCP init skips emp_chat, browser_agent, and computer tasks; mcpSessionKey shares parent+side", async (t) => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const mcpCalls: string[] = [];
  const fakeEngine = {
    store,
    localAgents: { list: () => [], active: () => undefined },
    mcpFor: async (s: any) => {
      mcpCalls.push(s.id);
      return new MCP({}, s.cwd);
    },
  } as any;
  const cfg = baseConfig();

  const chatSession = await store.newSession({ cwd: process.cwd(), employeeId: "e1" });
  const browserPhase = await store.newSession({ cwd: process.cwd(), employeeId: "e1", taskId: "t1", phaseParent: "parent-1", phaseRole: "browser_agent", scene: "computer" });
  const computerTask = await store.newSession({ cwd: process.cwd(), employeeId: "e1", taskId: "t1", scene: "computer" });
  const codePhase = await store.newSession({ cwd: process.cwd(), employeeId: "e1", taskId: "t1", phaseParent: "parent-1", phaseRole: "code_agent", scene: "coding" });
  const normalSession = await store.newSession({ cwd: process.cwd() });

  assert.equal(sessionExposesMcp(chatSession), false);
  assert.equal(sessionExposesMcp(browserPhase), false);
  assert.equal(sessionExposesMcp(computerTask), false);
  assert.equal(sessionExposesMcp(codePhase), true);
  assert.equal(sessionExposesMcp(normalSession), true);

  const tChat = await Tools.create(fakeEngine, chatSession, cfg, new AbortController().signal, () => {});
  const tBrowser = await Tools.create(fakeEngine, browserPhase, cfg, new AbortController().signal, () => {});
  const tComputer = await Tools.create(fakeEngine, computerTask, cfg, new AbortController().signal, () => {});
  assert.equal(tChat.hasMcp(), false);
  assert.equal(tBrowser.hasMcp(), false);
  assert.equal(tComputer.hasMcp(), false);
  assert.deepEqual(mcpCalls, [], "emp_chat, browser_agent, and computer tasks must not eagerly init MCP");

  const tCode = await Tools.create(fakeEngine, codePhase, cfg, new AbortController().signal, () => {});
  const tNormal = await Tools.create(fakeEngine, normalSession, cfg, new AbortController().signal, () => {});
  assert.equal(tCode.hasMcp(), true);
  assert.equal(tNormal.hasMcp(), true);
  assert.deepEqual(mcpCalls, [codePhase.id, normalSession.id]);

  assert.equal(mcpSessionKey({ id: "parent-1", localAgent: false }), "parent-1:cloud");
  assert.equal(mcpSessionKey({ id: "child-1", phaseParent: "parent-1", localAgent: false }), "parent-1:cloud");
  assert.equal(mcpSessionKey({ id: "child-1", phaseParent: "parent-1", localAgent: true }), "parent-1:client");
});

test("A1.5: acceptUserSchedule skips profile DB read when text has no explicit schedule", async (t) => {
  const { store, employee } = await employeeFixture();
  t.after(() => { employee.close(); return store.close(); });
  let profileReads = 0;
  const origProfile = employee.profile.bind(employee);
  employee.profile = async () => { profileReads++; return origProfile(); };

  const res = await employee.acceptUserSchedule("帮我看看这个报错的原因");
  assert.equal(res, undefined);
  assert.equal(profileReads, 0, "plain chat text without schedule must skip DB profile()");
});

test("A2.2 & A3.1: definitions() caches frozen byte-identical schemas, invalidates on state change, trims _after, keeps task_complete _after", async () => {
  const store = await Store.open(":memory:");
  const cfg = baseConfig();
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    await store.put("config", cfg);

    const taskSession = await store.newSession({ cwd: process.cwd(), employeeId: "default", taskId: "task-1", scene: "lightweight" });
    const tools = await Tools.create(engine, taskSession, cfg, new AbortController().signal, () => {});

    const defs1 = await tools.definitions();
    const defs2 = await tools.definitions();
    assert.equal(defs1, defs2, "repeated definitions() calls in same state must return cached reference");
    assert.equal(JSON.stringify(defs1), JSON.stringify(defs2));
    assert.equal(Object.isFrozen(defs1), true);
    assert.equal(Object.isFrozen(defs1[0].parameters), true);
    assert.equal(Object.isFrozen(defs1[0].parameters.properties), true);

    // A3.1: concise _after description; task_complete keeps _after; strictly standalone tools omit _after.
    const readDef = defs1.find((d) => d.name === "read")!;
    assert.ok(readDef.parameters.properties._after);
    assert.ok(readDef.parameters.properties._after.description.length <= 30);

    const completeDef = defs1.find((d) => d.name === "task_complete")!;
    assert.ok(completeDef.parameters.properties._after, "task_complete must keep _after for closeout batches");

    for (const standalone of ["task_ask_user", "task_wait", "task_request_approval", "task_reschedule"]) {
      const def = defs1.find((d) => d.name === standalone);
      assert.ok(def, `${standalone} should exist in task definitions`);
      assert.equal(def.parameters.properties._after, undefined, `${standalone} must omit _after`);
    }

    // Switching scene invalidates cache cleanly and produces new frozen schema.
    taskSession.scene = "computer";
    const defsComputer = await tools.definitions();
    assert.notEqual(defsComputer, defs1);
    assert.equal(Object.isFrozen(defsComputer), true);
    assert.ok(defsComputer.some((d) => d.name === "browser_view"));
    assert.equal(await tools.definitions(), defsComputer);

    await tools.close();
  } finally {
    await engine.close();
    await store.close();
  }
});

test("A4.2: taskbarTasks() returns active/scheduled tasks and latest ended task without scanning all historical tasks", async (t) => {
  const { store, employee } = await employeeFixture();
  t.after(() => { employee.close(); return store.close(); });

  const oldDone = (await employee.execute("", { action: "add", kind: "todo", text: "old done" })).value.id;
  const newerDone = (await employee.execute("", { action: "add", kind: "todo", text: "newer done" })).value.id;
  const activeTask = (await employee.execute("", { action: "add", kind: "todo", text: "active task" })).value.id;

  await employee.update((s) => {
    const t1 = employee.task(s, oldDone);
    t1.status = "done";
    t1.createdAt = 1000;
    t1.finishedAt = 1500;
    const t2 = employee.task(s, newerDone);
    t2.status = "done";
    t2.createdAt = 2000;
    t2.finishedAt = 2500;
    const t3 = employee.task(s, activeTask);
    t3.status = "waiting";
    t3.waiting = "need input";
    t3.createdAt = 3000;
  });

  let fullTaskScanCalls = 0;
  const origEmployeeTasks = store.employeeTasks.bind(store);
  store.employeeTasks = async (emp: string) => {
    fullTaskScanCalls++;
    return origEmployeeTasks(emp);
  };

  const rows = await employee.taskbarTasks();
  assert.equal(fullTaskScanCalls, 0, "taskbarTasks must not call full store.employeeTasks()");
  assert.ok(rows.some((r) => r.id === activeTask && r.status === "waiting"));
  assert.ok(rows.some((r) => r.id === newerDone && r.status === "done"));
  assert.equal(rows.some((r) => r.id === oldDone), false, "older ended tasks should not be scanned");
});

test("C3.1 & C3.2: updateTask avoids full history loads & spurious drain; claimWorkspace fast-paths persistent lease", async (t) => {
  const { store, employee } = await employeeFixture();
  t.after(() => { employee.close(); return store.close(); });

  const taskId = (await employee.execute("", { action: "add", kind: "todo", text: "parallel edits" })).value.id;
  await employee.update((s) => {
    employee.task(s, taskId).status = "running";
  });
  employee.busy.set(taskId, { computer: false, session: "sess-1" });

  let fullTasksLoads = 0;
  let fullRunsLoads = 0;
  let scheduleCalls = 0;
  const origTasks = store.employeeTasks.bind(store);
  const origRuns = store.employeeRuns.bind(store);
  const origSchedule = employee.schedule.bind(employee);
  store.employeeTasks = async (emp: string) => { fullTasksLoads++; return origTasks(emp); };
  store.employeeRuns = async (emp: string) => { fullRunsLoads++; return origRuns(emp); };
  employee.schedule = () => { scheduleCalls++; origSchedule(); };

  // Non-scheduling updateTask must not scan all tasks/runs or schedule drain().
  await employee.updateTask(taskId, (task) => {
    task.recalledMemoryIds = ["m1", "m2"];
  }, { schedule: false, notify: false });
  assert.equal(fullTasksLoads, 0);
  assert.equal(fullRunsLoads, 0);
  assert.equal(scheduleCalls, 0);
  assert.deepEqual((await employee.findTask(taskId))?.recalledMemoryIds, ["m1", "m2"]);

  // Status transition to queued MUST still schedule drain() even if schedule:false was passed.
  await employee.updateTask(taskId, (task) => {
    task.status = "queued";
  }, { schedule: false });
  assert.equal(scheduleCalls, 1, "transition to queued must always trigger schedule()");

  // Restore running status and test claimWorkspace fast-path across parallel subdir claims.
  await employee.updateTask(taskId, (task) => { task.status = "running"; }, { schedule: false });
  const rootDir = await mkdtemp(join(tmpdir(), "vega-cw-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const subDir = join(rootDir, "src");
  await mkdir(subDir, { recursive: true });
  const session = await store.newSession({ cwd: rootDir, employeeId: employee.employeeId, taskId });

  assert.equal(await employee.claimWorkspace(session, true, rootDir), true);
  assert.equal(await employee.claimWorkspace(session, true, subDir), true);
  assert.equal(await employee.claimWorkspace(session, true, rootDir), true);
  assert.equal(fullTasksLoads, 0, "claimWorkspace must use findTask, never employee.state()");
  assert.equal(fullRunsLoads, 0);
  employee.releaseWorkspace(taskId);
});

test("C3.4: task_complete stages files and previews outside store.transaction and rolls back on revision mismatch", async (t) => {
  const { store, employee } = await employeeFixture();
  t.after(() => { employee.close(); return store.close(); });

  const workDir = await mkdtemp(join(tmpdir(), "vega-c34-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const session = await store.newSession({ cwd: workDir, employeeId: employee.employeeId });
  const taskId = (await employee.execute("", { action: "add", kind: "todo", text: "deliver bundle" })).value.id;
  await employee.updateTask(taskId, (task) => {
    task.status = "running";
    task.workSession = session.id;
    task.revision = 0;
  }, { schedule: false });
  employee.busy.set(taskId, { computer: false, session: session.id });
  await store.append(session.id, { role: "assistant", model: "p/light", text: "最终交付说明正文：已完成全部验证并生成交付包与静态预览。" });

  // Inject a concurrent revision bump DURING store.files.write to prove:
  // 1) store.files.write runs OUTSIDE store.transaction (so the concurrent transaction completes without deadlocking),
  // 2) the short commit tx catches the revision mismatch, rejects, and rolls back BOTH deliverable files and preview rows/dirs.
  let concurrentTxCompleted = false;
  let stagedDeliverablePath = "";
  const origWrite = store.files.write.bind(store.files);
  store.files.write = async (scope: any, rel: string, data: Buffer) => {
    const writtenPath = await origWrite(scope, rel, data);
    stagedDeliverablePath = writtenPath;
    // If files.write were inside store.transaction, this separate top-level updateTask would deadlock or nest unexpectedly;
    // running concurrently proves Db.writer is NOT held during disk I/O.
    await employee.updateTask(taskId, (task) => {
      task.revision = 1;
    }, { schedule: false, notify: false });
    concurrentTxCompleted = true;
    return writtenPath;
  };

  await assert.rejects(
    employee.execute(
      taskId,
      { action: "complete", text: "已核对交付文件与预览", summary: "交付完成" },
      undefined,
      undefined,
      [{ name: "bundle.bin", data: Buffer.from("payload-bytes") }],
      { title: "Demo", entry: "index.html", files: [{ relPath: "index.html", data: Buffer.from("<h1>ok</h1>") }], totalBytes: 11 },
    ),
    /revision changed|Task revision changed|planRevision|settled plan/i,
  );
  assert.equal(concurrentTxCompleted, true, "concurrent DB transaction ran while store.files.write executed outside tx");
  assert.ok(stagedDeliverablePath, "deliverable was staged before commit");
  assert.equal(existsSync(stagedDeliverablePath), false, "staged deliverable file must be cleaned up on rollback");
  assert.deepEqual(await store.objects("preview"), [], "staged preview DB record must be rolled back");
});

test("C5.2: claimWorkspace waits briefly for transient lease release, never waits on persistent lease, and honors abort signal", async (t) => {
  const { store, employee } = await employeeFixture();
  t.after(() => { employee.close(); return store.close(); });

  const dir = await mkdtemp(join(tmpdir(), "vega-c52-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const t1 = (await employee.execute("", { action: "add", kind: "todo", text: "t1" })).value.id;
  const t2 = (await employee.execute("", { action: "add", kind: "todo", text: "t2" })).value.id;
  await employee.update((s) => {
    employee.task(s, t1).status = "running";
    employee.task(s, t2).status = "running";
  });
  const s1 = await store.newSession({ cwd: dir, employeeId: employee.employeeId, taskId: t1 });
  const s2 = await store.newSession({ cwd: dir, employeeId: employee.employeeId, taskId: t2 });

  // 1) Transient lease released within 80ms -> t2 acquires lock without queuing!
  assert.equal(await employee.claimWorkspace(s1, false, dir), true);
  setTimeout(() => employee.releaseWorkspace(t1, true), 80);
  const startWait = Date.now();
  const acquired = await employee.claimWorkspace(s2, true, dir, { waitMs: 1500 });
  assert.equal(acquired, true, "t2 should acquire workspace once t1's transient lease releases");
  assert.ok(Date.now() - startWait < 1000, "wakeup should be event-driven, not full timeout");
  employee.releaseWorkspace(t2);

  // 2) Persistent lease -> NEVER wait (immediate return false, deadlock-free).
  assert.equal(await employee.claimWorkspace(s1, true, dir), true);
  const persistStart = Date.now();
  const blocked = await employee.claimWorkspace(s2, true, dir, { waitMs: 1500 });
  assert.equal(blocked, false);
  assert.ok(Date.now() - persistStart < 500, "persistent hold conflict must fail fast without waiting");
  employee.releaseWorkspace(t1);
  await employee.updateTask(t2, (task) => { task.status = "running"; delete task.workspaceWait; }, { schedule: false });

  // 3) AbortSignal cancels transient wait immediately.
  assert.equal(await employee.claimWorkspace(s1, false, dir), true);
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error("cancelled")), 60);
  const abortStart = Date.now();
  await assert.rejects(employee.claimWorkspace(s2, true, dir, { waitMs: 5000, signal: ac.signal }), /cancelled/);
  assert.ok(Date.now() - abortStart < 1000);
  employee.releaseWorkspace(t1);
});

test("C5.2: runCodingCLI locks resolved cwd instead of whole-device null so sibling dirs run concurrently", async (t) => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const root = await mkdtemp(join(tmpdir(), "vega-cli-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoA = join(root, "repoA");
  const repoB = join(root, "repoB");
  await mkdir(repoA, { recursive: true });
  await mkdir(repoB, { recursive: true });
  await writeFile(join(repoA, "README.md"), "a");

  const claimedDirs: Array<string | null> = [];
  const fakeEmployee = {
    employeeId: "e1",
    async findTask() { return undefined; },
    async claimWorkspace(_s: any, _hold: boolean, dir: string | null) {
      claimedDirs.push(dir);
      return false; // short-circuit before spawning external CLI binary
    },
  };
  const session = await store.newSession({ cwd: repoA, employeeId: "e1", taskId: "t1", scene: "coding" });
  const tools = await Tools.create(
    {
      store,
      vault: new Vault(store),
      localAgents: { list: () => [], active: () => undefined },
      mcpFor: async () => new MCP({}, repoA),
      tokenBudget: { assertCanInvoke: async () => {} },
      employeeFor: async () => fakeEmployee,
      handoffs: { commandSide: async () => undefined },
    } as any,
    session,
    baseConfig(),
    new AbortController().signal,
    () => {},
  );

  const outcome = await tools.runCodingCLI("codex", "fix bug", {
    side: "cloud",
    cwd: repoA,
    windows: process.platform === "win32",
  } as any);
  assert.equal(outcome.value.status, "paused_for_lock");
  assert.equal(outcome.value.autoResumesPhase, false);
  assert.deepEqual(claimedDirs, [repoA], "runCodingCLI must lock scoped repoA cwd, not null");
  assert.notEqual(claimedDirs[0], repoB);
});

test("C3.1 & C3.4: task_progress without chainTitle uses updateTask (no full scan/drain) and stages stepOutput outside tx with rollback", async (t) => {
  const { store, employee } = await employeeFixture();
  t.after(() => { employee.close(); return store.close(); });

  const workDir = await mkdtemp(join(tmpdir(), "vega-step-c34-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const session = await store.newSession({ cwd: workDir, employeeId: employee.employeeId });
  const taskId = (await employee.execute("", { action: "add", kind: "todo", text: "multi-step report" })).value.id;
  await employee.updateTask(taskId, (task) => {
    task.status = "running";
    task.workSession = session.id;
    task.revision = 0;
  }, { schedule: false });
  employee.busy.set(taskId, { computer: false, session: session.id });

  let fullTasksLoads = 0;
  let fullRunsLoads = 0;
  let scheduleCalls = 0;
  const origTasks = store.employeeTasks.bind(store);
  const origRuns = store.employeeRuns.bind(store);
  const origSchedule = employee.schedule.bind(employee);
  store.employeeTasks = async (emp: string) => { fullTasksLoads++; return origTasks(emp); };
  store.employeeRuns = async (emp: string) => { fullRunsLoads++; return origRuns(emp); };
  employee.schedule = () => { scheduleCalls++; origSchedule(); };

  // Ordinary task_progress without chainTitle must use updateTask (zero full loads, zero schedule() calls).
  const prog = await employee.execute(taskId, {
    action: "progress",
    text: "step 1 done",
    plan: [
      { content: "gather data", status: "completed" },
      { content: "write summary", status: "in_progress" },
    ],
  });
  assert.equal(prog.value.ok, true);
  assert.equal(fullTasksLoads, 0, "task_progress without chainTitle must not scan all employee tasks");
  assert.equal(fullRunsLoads, 0, "task_progress without chainTitle must not scan all employee runs");
  assert.equal(scheduleCalls, 0, "task_progress must not trigger full-site drain()");

  // Now stage a stepOutput with file + preview and bump revision concurrently during store.files.write.
  const assistantMsg = await store.append(session.id, { role: "assistant", model: "p/light", text: "第一阶段产物正文内容" });
  let concurrentTxOk = false;
  let stagedPath = "";
  const origWrite = store.files.write.bind(store.files);
  store.files.write = async (scope: any, rel: string, data: Buffer) => {
    const written = await origWrite(scope, rel, data);
    stagedPath = written;
    await employee.updateTask(taskId, (task) => { task.revision = 1; }, { schedule: false, notify: false });
    concurrentTxOk = true;
    return written;
  };

  await assert.rejects(
    employee.execute(
      taskId,
      {
        action: "progress",
        text: "stage 1 artifact",
        stepOutput: { step: 1, ref: assistantMsg.seq, paths: [join(workDir, "s1.txt")], preview: { dir: workDir } },
      },
      undefined,
      undefined,
      [{ name: "s1.txt", data: Buffer.from("step-artifact") }],
      { title: "Step1", entry: "index.html", files: [{ relPath: "index.html", data: Buffer.from("<h1>s1</h1>") }], totalBytes: 11 },
    ),
    /Task revision changed while staging step output/i,
  );
  assert.equal(concurrentTxOk, true, "concurrent DB transaction ran while stepOutput files were written outside tx");
  assert.ok(stagedPath);
  assert.equal(existsSync(stagedPath), false, "staged step file must be removed on revision rollback");
  assert.deepEqual(await store.objects("preview"), [], "staged step preview record must be removed on rollback");
  assert.equal(fullTasksLoads, 0);
  assert.equal(fullRunsLoads, 0);
});

test("C3.4: task_complete fallback cleans up pre-staged deliverable and preview when reuseStaged is false", async (t) => {
  const { store, employee } = await employeeFixture();
  t.after(() => { employee.close(); return store.close(); });

  const workDir = await mkdtemp(join(tmpdir(), "vega-c34-fallback-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const session = await store.newSession({ cwd: workDir, employeeId: employee.employeeId });
  const taskId = (await employee.execute("", { action: "add", kind: "todo", text: "deliver with fallback" })).value.id;
  await employee.updateTask(taskId, (task) => {
    task.status = "running";
    task.workSession = session.id;
    task.revision = 0;
  }, { schedule: false });
  employee.busy.set(taskId, { computer: false, session: session.id });
  await store.append(session.id, { role: "assistant", model: "p/light", text: "初版交付说明正文：".repeat(50) });

  const writtenPaths: string[] = [];
  let injectedNewBody = false;
  const origWrite = store.files.write.bind(store.files);
  store.files.write = async (scope: any, rel: string, data: Buffer) => {
    const writtenPath = await origWrite(scope, rel, data);
    writtenPaths.push(writtenPath);
    if (!injectedNewBody) {
      injectedNewBody = true;
      // Append a newer body while revision stays 0 so reuseStaged evaluates false in commit tx.
      await store.append(session.id, { role: "assistant", model: "p/light", text: "更新后的最终交付正文：".repeat(50) });
    }
    return writtenPath;
  };

  const res = await employee.execute(
    taskId,
    { action: "complete", text: "已核对交付文件与预览", summary: "交付完成" },
    undefined,
    undefined,
    [{ name: "bundle.bin", data: Buffer.from("payload-bytes") }],
    { title: "Demo", entry: "index.html", files: [{ relPath: "index.html", data: Buffer.from("<h1>ok</h1>") }], totalBytes: 11 },
  );
  assert.equal(res.value.ok, true);
  assert.equal(writtenPaths.length, 2, "pre-staged write + fallback write both occurred");
  assert.equal(existsSync(writtenPaths[0]), false, "orphaned pre-staged deliverable file must be cleaned up");
  assert.equal(existsSync(writtenPaths[1]), true, "committed fallback deliverable file must remain");
  const previews = await store.objects<any>("preview");
  assert.equal(previews.length, 1, "orphaned pre-staged preview record must be removed, leaving only committed preview");
  const savedTask = (await employee.findTask(taskId))!;
  assert.equal(savedTask.preview?.id, previews[0].id);
});
