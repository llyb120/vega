import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { sleep } from "../server/core/util";
import { chromeCall, employeeCall } from "./public-call";

const legacy = (name: string, args: any) => name === "employee" ? employeeCall(args) : name === "chrome" ? chromeCall(args) : { name, arguments: args };
const call = (id: string, name: string, arguments_: any) => ({ role: "assistant", calls: [{ id, ...legacy(name, arguments_) }] });

test("a lightweight shell query releases its workspace lease before later model reasoning finishes", { timeout: 10000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "vega-transient-work-")), store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", { model: "p/light", scenes: { lightweight: ["p/light"], coding: ["p/code"] }, provider: { p: { api: "openai-completions", baseURL: "https://unused.test", models: { light: { limit: { context: 128000, output: 8192 } }, code: { limit: { context: 128000, output: 8192 } } } } } });
  const employee = await engine.employee.for((await engine.employee.create({ name: "Command employee", cwd }, "owner")).id), requests = new Map<string, number>();
  let query = "", writer = "", reasoning = false, release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  const until = async (condition: () => boolean | Promise<boolean>) => { for (let index = 0; index < 1000; index++) { if (await condition()) return; await sleep(5); } throw Error("parallel command condition not reached"); };
  engine.providers.chat = async (model, _system, messages, _definitions, _signal, _emit, sessionId) => {
    const session = await store.session(sessionId!), id = session.taskId!, attempt = requests.get(id) || 0; requests.set(id, attempt + 1);
    assert(attempt < 10);
    if (id === query) {
      assert.equal(model.selection, "p/light");
      if (!attempt) return call("query", "bash", { command: `cd '${cwd}'; ` + (process.platform === "win32" ? "Write-Output 'query complete'" : "printf 'query complete'") });
      if (attempt === 1) { assert(messages.findLast(message => message.role === "tool")!.text!.includes("query complete")); reasoning = true; await gate; }
    } else {
      assert.equal(id, writer);
      if (model.selection === "p/light") {
        const taskPrompt = messages.find(message => message.role === "user" && message.text?.includes("[热心市民任务"))?.text || "";
        assert.match(taskPrompt, /git switch -c <新分支> <基线SHA>/);
        assert.match(taskPrompt, /git worktree add -b <新分支> <目录> <基线SHA>/);
        if (!messages.some(message => message.role === "tool" && message.name === "code_agent"))
          return call("code", "code_agent", { task: "验证编码阶段可继续执行" });
      } else {
        assert.equal(session.phaseRole, "code_agent");
        if (!messages.some(message => message.role === "tool" && message.name === "write")) {
          assert.equal(engine.employee.writers.size, 0, "entering coding does not reserve a writer");
          return call("actual-write", "write", { path: join(cwd, "code.txt"), content: "verified" });
        }
        assert([...engine.employee.writers.values()].some(lease => lease.taskId === writer));
        return { role: "assistant", text: "code.txt written" };
      }
    }
    const prevComplete = messages.findLast(m => m.role === "tool" && m.name === "task_complete");
    if (prevComplete && !prevComplete.error && prevComplete.text?.includes("outline_review_required")) {
      const parsed = JSON.parse(prevComplete.text.replace(/^\[m\d+\]\s*/, ""));
      return call("done-reviewed", "employee", {
        action: "complete",
        deliverableRef: [],
        text: "verified result",
        summary: "已验证。",
        outlineReview: (parsed.changedSteps || []).map((requirement: string) => ({
          requirement,
          status: "not_applicable",
          evidence: "已确认写入阶段边界并完成核对。",
        })),
      });
    }
    return employee.task(await employee.state(), id).plan?.length
      ? call("done", "employee", { action: "complete", deliverableRef: [], text: "verified result", summary: "已验证。" })
      : call("plan", "employee", { action: "progress", text: "verified", plan: [{ content: "verify", status: "completed" }] });
  };
  try {
    query = (await employee.execute("", { action: "add", kind: "todo", text: "普通命令查询并整理" })).value.id;
    engine.employee.closed = false; await engine.employee.drain();
    await until(() => reasoning);
    assert.equal(engine.employee.writers.size, 0, "the completed shell query must not hold a whole-task write lock");
    writer = (await employee.execute("", { action: "add", kind: "todo", text: "独立编码阶段" })).value.id;
    await engine.employee.drain();
    await until(async () => employee.task(await employee.state(), writer).status === "done");
    assert.equal(employee.task(await employee.state(), query).status, "running");
    release();
    await until(async () => employee.task(await employee.state(), query).status === "done" && !employee.busy.size);
    assert.equal(engine.employee.writers.size, 0);
  } finally {
    engine.employee.closed = true; release(); await engine.close();
    for (let index = 0; index < 100 && employee.busy.size; index++) await sleep(5);
    await store.close(); await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a sibling Git worktree and read-only probes run in parallel; an overlapping writer resumes without replay", { timeout: 15000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vega-parallel-work-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const cwd = join(root, "repo"), nested = join(cwd, "nested"), worktree = join(root, "repo-topic");
  await mkdir(nested, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "core.hooksPath=.git/no-hooks", ...args], { timeout: 5000 });
  git("init", "-q");
  await writeFile(join(cwd, "input.txt"), "read-only input");
  git("add", "input.txt");
  git("-c", "user.name=Vega Test", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  git("worktree", "add", "--quiet", "--detach", worktree);
  const store = await Store.open(":memory:"), engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", { model: "p/light", scenes: { lightweight: ["p/light"], coding: ["p/code"] }, provider: { p: { api: "openai-completions", baseURL: "https://unused.test", models: { light: { limit: { context: 128000, output: 8192 } }, code: { limit: { context: 128000, output: 8192 } } } } } });
  const employee = await engine.employee.for((await engine.employee.create({ name: "Parallel employee", cwd }, "owner")).id);
  const jobs: Record<string, string> = {}, requests = new Map<string, number>();
  let release!: () => void, entered = false;
  const gate = new Promise<void>(resolve => release = resolve);
  const add = async (name: string, directory = cwd) => { const result = await employee.execute("", { action: "add", kind: "todo", text: name, cwd: directory }); jobs[name] = result.value.id; return result.value.id; };
  const until = async (condition: () => unknown, description: string) => {
    for (let index = 0; index < 500; index++) { if (await condition()) return; await sleep(5); }
    throw Error("Task condition not reached: " + description);
  };
  const waiterPhases = { count: 0 };
  engine.providers.chat = async (model, _system, messages, _definitions, signal, _emit, sessionId) => {
    const session = await store.session(sessionId!), id = session.taskId!, task = employee.task(await employee.state(), id);
    const attempt = (requests.get(id) || 0) + 1; requests.set(id, attempt);
    assert(attempt <= 18, "task cannot loop on a blocked operation");
    const receipts = messages.filter(message => message.role === "tool");
    const successful = (name: string) => receipts.some(message => message.name === name && !message.error);
    if (id !== jobs.summary && model.selection === "p/light") {
      if (!successful("code_agent")) {
        const pausedReceipt = receipts.findLast(m => m.name === "code_agent" && m.text?.includes("paused_for_lock"));
        const resumePhase = pausedReceipt ? JSON.parse(pausedReceipt.text!.replace(/^\[m\d+\]\s*/, "")).phaseSession : undefined;
        return call(id + "-code-" + attempt, "code_agent", {
          task: "按任务范围核对和操作当前工作区",
          ...(resumePhase ? { resumePhase } : {}),
        });
      }
    } else if (id === jobs.writer) {
      if (!successful("write")) return call("write-once", "write", { path: join(cwd, "shared.txt"), content: "A verified" });
      entered = true;
      await Promise.race([gate, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
      return { role: "assistant", text: "writer done" };
    } else if (id === jobs.waiter) {
      assert.equal(model.selection, "p/code");
      if (!waiterPhases.count && !receipts.some(message => message.name === "bash")) {
        waiterPhases.count++;
        // A read-like prefix and a caller-supplied flag do not make arbitrary shell read-only.
        const command = process.platform === "win32" ? "Get-Location; Set-Content -LiteralPath stamp.txt -Value ran" : "pwd; printf ran > stamp.txt";
        return call("blocked-bash", "bash", { command: `cd '${nested}'; ${command}`, readOnly: true });
      }
      if (!successful("read")) return call("read-after-lock", "read", { path: join(cwd, "shared.txt") });
      const original = receipts.findLast(message => message.name === "read")!.text!;
      assert(original.includes("A verified"), "resuming a blocked writer must see the previous writer's actual result");
      if (!successful("edit")) return call("edit-once", "edit", { path: join(cwd, "shared.txt"), edits: [{ oldText: "A verified", newText: "A verified + C verified" }] });
      return { role: "assistant", text: "waiter done" };
    } else if (id === jobs.reader) {
      assert.equal(model.selection, "p/code");
      if (!successful("workspace_probe")) return call("probe-in-parallel", "workspace_probe", { paths: [nested, join(cwd, "input.txt"), join(cwd, "missing")] });
      const probe = JSON.parse(receipts.findLast(message => message.name === "workspace_probe")!.text!.replace(/^\[m\d+\]\s*/, ""));
      assert.equal(probe.execution, "server");
      assert.equal(probe.platform, process.platform === "win32" ? "windows" : process.platform);
      assert.equal(probe.cwd, undefined);
      assert.deepEqual(probe.directories.map((entry: any) => entry.isDir), [true, false, false]);
      if (!successful("read")) return call("read-in-parallel", "read", { path: join(cwd, "input.txt") });
      return { role: "assistant", text: "reader done" };
    } else if (id === jobs.topic) {
      assert.equal(session.cwd, cwd);
      if (!successful("write")) return call("write-worktree", "write", { path: join(worktree, "shared.txt"), content: "linked checkout" });
      return { role: "assistant", text: "topic done" };
    } else assert.equal(model.selection, "p/light");
    const prevComplete = receipts.findLast(m => m.name === "task_complete");
    if (prevComplete && !prevComplete.error && prevComplete.text?.includes("outline_review_required")) {
      const parsed = JSON.parse(prevComplete.text.replace(/^\[m\d+\]\s*/, ""));
      return call("done-reviewed", "employee", {
        action: "complete",
        deliverableRef: [],
        text: "verified actual result",
        summary: "已验证。",
        outlineReview: (parsed.changedSteps || []).map((requirement: string) => ({
          requirement,
          status: "not_applicable",
          evidence: "已确认写入阶段边界并完成核对。",
        })),
      });
    }
    return task.plan?.every((step: any) => step.status === "completed") && task.plan.length
      ? call("done", "employee", { action: "complete", deliverableRef: [], text: "verified actual result", summary: "已验证。" })
      : call("plan", "employee", { action: "progress", text: "verified actual result", plan: [{ content: "verify authorized result", status: "completed" }] });
  };
  try {
    await add("writer");
    engine.employee.closed = false; await engine.employee.drain();
    await until(() => entered, "first writer holds its code phase");
    await add("reader"); await add("waiter", nested); await add("summary");
    await engine.employee.drain();
    await until(async () => (await employee.state()).tasks.find(task => task.id === jobs.waiter)?.workspaceWait && !employee.busy.has(jobs.waiter), "second writer yields instead of retrying");
    const blocked = employee.task(await employee.state(), jobs.waiter), originalSession = blocked.workSession;
    assert.equal(blocked.status, "queued");
    assert.equal(blocked.recovery, undefined);
    assert.equal(blocked.failures || 0, 0);
    assert((await store.messages(originalSession)).some(message => message.role === "tool" && message.name === "code_agent" && message.text?.includes('"status":"paused_for_lock"')));
    await assert.rejects(readFile(join(nested, "stamp.txt")), { code: "ENOENT" });
    await until(async () => { const state = await employee.state(); return [jobs.reader, jobs.summary].every((id) => employee.task(state, id).status === "done"); }, "read and summary tasks finish while writer is still active");
    await add("topic"); await engine.employee.drain();
    await until(async () => (await employee.findTask(jobs.topic))?.status === "done", "sibling worktree finishes while the original checkout is still locked");
    assert.equal((await employee.findTask(jobs.topic))?.cwd, cwd);
    assert.equal(await readFile(join(worktree, "shared.txt"), "utf8"), "linked checkout");
    assert.equal(await readFile(join(cwd, "shared.txt"), "utf8"), "A verified");
    assert.equal(employee.task(await employee.state(), jobs.writer).status, "running");
    assert.equal(await readFile(join(cwd, "input.txt"), "utf8"), "read-only input");
    release();
    await until(async () => { const state = await employee.state(); return Object.values(jobs).every((id) => employee.task(state, id).status === "done") && !employee.busy.size; }, "all original jobs finish");
    assert.equal(employee.task(await employee.state(), jobs.waiter).workSession, originalSession);
    assert.equal(await readFile(join(cwd, "shared.txt"), "utf8"), "A verified + C verified");
    assert.equal(engine.employee.writers.size, 0);
    assert.equal((await store.sessions()).filter(s => !s.phaseRole).length, 5);
    const writerPhases = (await store.sessionsByStageSource(employee.task(await employee.state(), jobs.writer).workSession)).filter(s => s.phaseRole === "code_agent");
    assert.equal(writerPhases.length, 1);
    assert.equal((await store.messages(writerPhases[0].id)).filter(message => message.role === "tool" && message.name === "write").length, 1);
    const waiterStageMsgs = (await Promise.all((await store.sessionsByStageSource(originalSession)).map(s => store.messages(s.id)))).flat();
    const waiterTools = waiterStageMsgs.filter(message => message.role === "tool");
    assert.equal(waiterTools.filter(message => message.name === "edit").length, 1);
    assert.equal(waiterTools.filter(message => message.name === "bash").length, 1);
    await assert.rejects(readFile(join(nested, "stamp.txt")), { code: "ENOENT" });
  } finally {
    engine.employee.closed = true; release(); await engine.close();
    for (let index = 0; index < 100 && employee.busy.size; index++) await sleep(5);
    await store.close();
  }
});

test("browser_agent in a parallel batch is not blocked by a sibling code_agent hitting workspaceWait", { timeout: 15000 }, async (t) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "vega-browser-lock-")));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const store = await Store.open(":memory:"), chrome = new Chrome(store, new ChromeBridge(), "");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), chrome);
  engine.employee.closed = true;
  await store.put("config", {
    model: "p/light",
    scenes: { lightweight: ["p/light"], coding: ["p/code"], computer: ["p/vision"] },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: {
          light: { limit: { context: 128000, output: 8192 } },
          code: { limit: { context: 128000, output: 8192 } },
          vision: { limit: { context: 128000, output: 8192 }, modalities: { input: ["text", "image"] } },
        },
      },
    },
  });
  const employee = await engine.employee.for((await engine.employee.create({ name: "Browser batch employee", cwd }, "owner")).id);
  let browserExecutions = 0;
  (engine as any).chromeFor = async () => ({
    execute: async (_sessionId: string, _cwd: string, args: any) => {
      browserExecutions++;
      return { action: args.action, tabs: [{ id: 1, url: "https://example.test/dashboard", title: "Dashboard", active: true }] };
    },
  });
  let releaseWriter!: () => void, writerLocked = false, codeQueued = false;
  const writerGate = new Promise<void>((resolve) => { releaseWriter = resolve; });
  const until = async (condition: () => unknown, description: string) => {
    for (let index = 0; index < 500; index++) { if (await condition()) return; await sleep(5); }
    throw Error("Condition not reached: " + description);
  };
  let writerId = "", mixedId = "";
  engine.providers.chat = async (model, _system, messages, _definitions, signal, _emit, sessionId) => {
    const session = await store.session(sessionId!), id = session.taskId!;
    const receipts = messages.filter((m) => m.role === "tool");
    const successful = (name: string) => receipts.some((m) => m.name === name && !m.error);
    if (id === writerId) {
      if (model.selection === "p/light") {
        if (!successful("code_agent")) return call("w-code", "code_agent", { task: "hold workspace lock" });
      } else {
        if (!successful("write")) return call("w-write", "write", { path: join(cwd, "lock.txt"), content: "locked" });
        writerLocked = true;
        await Promise.race([writerGate, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
        return { role: "assistant", text: "writer finished" };
      }
    } else if (id === mixedId) {
      if (model.selection === "p/light") {
        if (!receipts.some((m) => m.name === "browser_agent")) {
          return {
            role: "assistant",
            calls: [
              { id: "m-code", name: "code_agent", arguments: { task: "write after lock" } },
              { id: "m-browser", name: "browser_agent", arguments: { task: "inspect dashboard tabs" } },
            ],
          };
        }
        if (!successful("code_agent")) {
          const pausedReceipt = receipts.findLast((m) => m.name === "code_agent" && m.text?.includes("paused_for_lock"));
          const resumePhase = pausedReceipt ? JSON.parse(pausedReceipt.text!.replace(/^\[m\d+\]\s*/, "")).phaseSession : undefined;
          return call("m-code-retry", "code_agent", { task: "write after lock", ...(resumePhase ? { resumePhase } : {}) });
        }
      } else if (session.phaseRole === "code_agent") {
        if (!successful("write")) return call("m-write", "write", { path: join(cwd, "after.txt"), content: "ok" });
        return { role: "assistant", text: "code done" };
      } else if (session.phaseRole === "browser_agent") {
        // Wait until sibling code_agent has already set task.workspaceWait before calling browser_tabs.
        await until(async () => (await employee.findTask(mixedId))?.workspaceWait, "sibling code_agent sets workspaceWait");
        codeQueued = true;
        if (!successful("browser_tabs")) return call("m-tabs", "browser_tabs", { action: "list" });
        return { role: "assistant", text: "browser inspected https://example.test/dashboard" };
      }
    }
    const prevComplete = receipts.findLast((m) => m.name === "task_complete");
    if (prevComplete && !prevComplete.error && prevComplete.text?.includes("outline_review_required")) {
      const parsed = JSON.parse(prevComplete.text.replace(/^\[m\d+\]\s*/, ""));
      return call(id + "-done-reviewed", "employee", {
        action: "complete",
        deliverableRef: [],
        text: "done",
        summary: "完成",
        outlineReview: (parsed.changedSteps || []).map((requirement: string) => ({
          requirement,
          status: "not_applicable",
          evidence: "已确认写入阶段边界并完成核对。",
        })),
      });
    }
    const task = employee.task(await employee.state(), id);
    return task.plan?.length
      ? call(id + "-done", "employee", { action: "complete", deliverableRef: [], text: "done", summary: "完成" })
      : call(id + "-plan", "employee", { action: "progress", text: "done", plan: [{ content: "finish", status: "completed" }] });
  };
  try {
    writerId = (await employee.execute("", { action: "add", kind: "todo", text: "hold lock" })).value.id;
    engine.employee.closed = false; await engine.employee.drain();
    await until(() => writerLocked, "writer holds workspace lock");

    mixedId = (await employee.execute("", { action: "add", kind: "todo", text: "parallel code and browser" })).value.id;
    await engine.employee.drain();
    await until(async () => codeQueued && !employee.busy.has(mixedId) && (await employee.findTask(mixedId))?.status === "queued", "mixed task finishes browser phase and queues for workspace");

    assert.equal(browserExecutions, 1, "browser_tabs must execute instead of being blocked by sibling workspaceWait");
    const mixedTask = employee.task(await employee.state(), mixedId);
    const parentMsgs = await store.messages(mixedTask.workSession!);
    const browserReceipt = parentMsgs.find((m) => m.role === "tool" && m.name === "browser_agent");
    assert.ok(browserReceipt && !browserReceipt.error, "browser_agent completes with evidence while code_agent queues");
    assert.match(browserReceipt!.text || "", /browser inspected/);
    const codeReceipt = parentMsgs.find((m) => m.role === "tool" && m.name === "code_agent");
    assert.ok(codeReceipt?.error && codeReceipt.text?.includes('"status":"paused_for_lock"'));

    releaseWriter();
    await until(async () => {
      const state = await employee.state();
      return [writerId, mixedId].every((id) => employee.task(state, id).status === "done") && !employee.busy.size;
    }, "both tasks finish after lock release");
    assert.equal(await readFile(join(cwd, "after.txt"), "utf8"), "ok");
  } finally {
    engine.employee.closed = true; releaseWriter(); await engine.close();
    for (let index = 0; index < 100 && employee.busy.size; index++) await sleep(5);
    await store.close();
  }
});
