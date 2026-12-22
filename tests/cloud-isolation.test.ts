import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { CloudRuntime, cloudFor, within } from "../server/core/cloud";
import { Store } from "../server/core/store";
import { Tools, shell } from "../server/core/tools";
import { LocalAgents } from "../server/core/local-agent";
import { encode, decode, frames, send } from "../shared/cloud-wire.mjs";
import { CloudSupervisor, checkKernel, checkRequestPaths, validateOwner, tenantEnvironment, serviceEnvironment } from "../docker/cloud-supervisor.mjs";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { resolveModel } from "../server/core/config";

test("dropping the service UID also changes its HOME without losing configured provider settings", () => {
  const env = serviceEnvironment({ HOME: "/root", USER: "root", LOGNAME: "root", VEGA_TOKEN: "service-only", DEVIN_CONFIG_HOME: "/data/devin" });
  assert.deepEqual(env, { HOME: "/home/node", USER: "node", LOGNAME: "node", VEGA_TOKEN: "service-only", DEVIN_CONFIG_HOME: "/data/devin" });
});

test("kernel is checked without any file operand and unsupported cloud requests cannot run", async () => {
  for (const [status, error, ready] of [[0, undefined, true], [77, undefined, false], [125, undefined, false], [null, Error("missing"), false]] as const) {
    assert.equal(await checkKernel(async (file, args) => {
      assert.equal(file, "/usr/bin/setpriv");
      const program = args.slice(args.indexOf("--")+1);
      assert.equal(program[0], "/usr/local/libexec/vega-cloud-allowlist");
      if (program[1] !== "--check-kernel") assert.deepEqual(program.slice(1), [
        ...["workspace","home","tmp"].map(n => join("/opt/vega-policy-check",n)), process.execPath, "-e", "process.exit(0)"]);
      assert(args.includes("--no-new-privs") && args.includes("--clear-groups"));
      return {status, error, stderr:"", stdout:""};
    }), ready);
  }
  let count = 0;
  assert.equal(await checkKernel(async () => ({status: count++ ? 125 : 0, stdout:"", stderr:"fixture"})), false);
  assert.equal(count, 2, "empty ABI self-check is not proof of actual installation");
  const sup = new CloudSupervisor();
  assert.throws(() => sup.ensure("alice"), /allowlist unavailable/);
  const identity = { owner:"alice", uid:10123, cwd:"/chosen", home:"/chosen/home", tmp:"/chosen/tmp" };
  assert.throws(() => sup.confined(identity, "/bin/true"), /allowlist unavailable/);
  sup.policyReady = true;
  const args = sup.confined(identity, "/bin/true", true);
  assert.deepEqual(args.slice(args.indexOf("--") + 1), ["/usr/local/libexec/vega-cloud-allowlist", "--notify",
    ...["workspace","home","tmp"].map(n => join("/workspace", ".vega-users", "alice", n)), "/bin/true"]);
  assert.deepEqual(args.slice(0,3), ["--reuid=10123","--regid=10123","--clear-groups"]);
  if (process.platform !== "win32") {
    for (const [method, paths] of [["stat", ["/other"]], ["access", ["/other"]], ["readFile", ["/chosen/../other"]],
      ["cp", ["/app/extension", "/other"]], ["writeFile", ["/app/extension/f"]]] as const)
      assert.throws(() => checkRequestPaths(identity, {kind:"fs",method,args:paths}), {code:"EACCES"});
    checkRequestPaths(identity, {kind:"fs",method:"cp",args:["/app/extension","/chosen/copy"]});
    assert.throws(() => checkRequestPaths(identity, {kind:"exec", cwd:"/other", env:{ HOME:"/other" }}), {code:"EACCES"});
  }
});

test("cloud identities reject path/UID injection and do not inherit controller credentials", () => {
  for (const owner of ["", "../bob", "root/../bob", "a\0b", {}, 1000]) assert.throws(() => validateOwner(owner));
  validateOwner("u_abcd-123");
  const before = process.env.VEGA_TOKEN;
  process.env.VEGA_TOKEN = "controller-only";
  try {
    const env = tenantEnvironment({ home: "/private/home", name: "vega_u10001", tmp: "/private/tmp" });
    assert.equal((env as any).VEGA_TOKEN, undefined);
    assert.equal(env.HOME, "/private/home");
    assert.equal(env.TMPDIR, "/private/tmp");
    assert.throws(() => tenantEnvironment({ home: "/a", name: "a", tmp: "/t" }, { "bad=name": "x" }));
  } finally { if (before === undefined) delete process.env.VEGA_TOKEN; else process.env.VEGA_TOKEN = before; }
  assert.equal(within(resolve("a"), resolve("ab")), false);
  assert.equal(within(resolve("a"), resolve("a", "..", "b")), false);
});

test("cloud tools route all filesystem access by owner, preserve edits, and fail closed without an executor", async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), "vega-cloud-unit-"));
  const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\vega-cloud-" + randomUUID() : join(root, "executor.sock");
  const ids = Object.fromEntries(["alice", "bob"].map((owner, i) => [owner, { owner, uid: 10001 + i, name: "vega_u" + (10001 + i), home: join(root, owner), cwd: join(root, owner, "workspace"), tmp: join(root, owner, "tmp") }]));
  for (const identity of Object.values(ids)) await fs.mkdir(identity.cwd, { recursive: true });
  const protectedFile = join(root, "controller-secret");
  await fs.writeFile(protectedFile, "must not be read directly");
  const calls: any[] = [], sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket); socket.on("close", () => sockets.delete(socket)); socket.on("error", () => {});
    let echo = false;
    frames(socket, (message: any) => {
      if (echo && message.fd === 0) {
        if (message.end) { send(socket, { exit: 0 }); socket.end(); }
        else send(socket, { fd: 1, data: message.data });
        return;
      }
      const request = decode(message); calls.push(request);
      void (async () => {
        const identity = ids[request.owner];
        assert(identity, "owner required");
        if (request.kind === "ensure") { send(socket, { identity }); return socket.end(); }
        if (request.kind === "exec" && request.command === "/mock/echo") { echo = true; send(socket, { ready: true }); return; }
        if (request.kind === "exec") { send(socket, { fd: 1, data: Buffer.from(request.owner + ":executed").toString("base64") }); send(socket, { exit: 0 }); return socket.end(); }
        assert.equal(request.kind, "fs");
        for (const arg of request.args.slice(0, ["rename", "cp"].includes(request.method) ? 2 : 1)) {
          if (!within(identity.home, resolve(arg))) throw Object.assign(Error("permission denied"), { code: "EACCES" });
        }
        let value = await (fs as any)[request.method](...request.args);
        const describe = (item: any) => ({ name: item.name, size: item.size, mode: item.mode, mtimeMs: item.mtimeMs, file: item.isFile(), directory: item.isDirectory(), symlink: item.isSymbolicLink() });
        if (["stat", "lstat"].includes(request.method)) value = describe(value);
        if (request.method === "readdir" && request.args[1]?.withFileTypes) value = value.map(describe);
        send(socket, { fd: 1, data: Buffer.from(JSON.stringify({ value: encode(value) })).toString("base64") }); send(socket, { exit: 0 }); socket.end();
      })().catch((error) => { send(socket, { error: error.message, code: error.code }); socket.end(); });
    });
  });
  await new Promise<void>((yes) => server.listen(socketPath, yes));
  const old = { mode: process.env.VEGA_CLOUD_ISOLATION, socket: process.env.VEGA_CLOUD_SOCKET, exec: process.env.VEGA_CLOUD_EXEC };
  process.env.VEGA_CLOUD_ISOLATION = "1"; process.env.VEGA_CLOUD_SOCKET = socketPath;
  process.env.VEGA_CLOUD_EXEC = resolve("docker/cloud-exec.mjs");
  const store = await Store.open(":memory:"), hub = new LocalAgents();
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((yes) => server.close(() => yes()));
    hub.close(); await store.close(); await fs.rm(root, { recursive: true, force: true });
    for (const [key, value] of [["VEGA_CLOUD_ISOLATION", old.mode], ["VEGA_CLOUD_SOCKET", old.socket], ["VEGA_CLOUD_EXEC", old.exec]]) {
      if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
    }
  });
  assert.throws(() => cloudFor({}), /所属用户/);
  assert.equal(cloudFor({ localAgent: true }), undefined);
  await assert.rejects(store.newSession({}), /所属用户/);
  const session = await store.newSession({ ownerId: "alice", scene: "coding" });
  assert.equal(session.cwd, ids.alice.cwd);
  await assert.rejects(store.newSession({ ownerId: "alice", cwd: ids.bob.cwd }), /私有工作区/);
  const tools = await Tools.create({ store, localAgents: hub, mcpFor: () => ({}) } as any, session, { model: "", provider: {} }, new AbortController().signal, () => {});
  const file = join(ids.alice.cwd, "test.txt");
  await assert.rejects(tools.execute({ id: "relative", name: "write", arguments: { path: "test.txt", content: "bad" } }, {} as any), /绝对路径/);
  await tools.execute({ id: "w", name: "write", arguments: { path: file, content: "before\n" } }, {} as any);
  await tools.execute({ id: "e", name: "edit", arguments: { path: file, edits: [{ oldText: "before", newText: "after" }] } }, {} as any);
  assert.match((await tools.read({ path: file })).value.text, /after/);
  const probe = await tools.execute({ id: "probe", name: "workspace_probe", arguments: { paths: [ids.alice.cwd, join(ids.alice.cwd, "unknown")] } }, {} as any);
  assert.deepEqual(probe.value.directories.map((entry: any) => entry.isDir), [true, false]);
  await assert.rejects(tools.execute({ id: "outside-probe", name: "workspace_probe", arguments: { paths: [ids.bob.cwd] } }, {} as any), { code: "EACCES" });
  const beforePolarisExecs = calls.filter((request) => request.kind === "exec").length;
  await assert.rejects(
    tools.execute({ id: "outside-polaris", name: "polaris", arguments: { root: ids.bob.cwd, task: "locate `foo` across repo" } }, {} as any),
    (err: any) => {
      assert.equal(err.code, "EACCES");
      assert.match(err.message, /独立隔离的工作区/);
      assert(err.message.includes(ids.alice.cwd), `expected alice workspace hint in error: ${err.message}`);
      return true;
    },
  );
  assert.equal(calls.filter((request) => request.kind === "exec").length, beforePolarisExecs, "blocked polaris root must fail fast before spawning cloud exec probes");
  await store.saveSession({ ...session, id: "bob-archive", ownerId: "bob", cwd: ids.bob.cwd });
  const foreignBlob = await store.blob("image/png", Buffer.from("private-bob-image"));
  await store.grantBlob(foreignBlob, "bob-archive");
  await assert.rejects(tools.read({ path: "sqlite:blob/" + foreignBlob }), /not accessible/);
  const ownBlob = await store.blob("image/png", Buffer.from("alice-image"));
  await store.grantBlob(ownBlob, session.id);
  assert.equal((await tools.read({ path: "sqlite:blob/" + ownBlob })).images?.[0].blobId, ownBlob);
  await assert.rejects(tools.read({ path: protectedFile }), { code: "EACCES" });
  assert(!(await tools.definitions()).some(tool => tool.name === "change_working_directory"));
  const result = await shell(session.cwd, { command: "echo harmless", timeout: 5 }, new AbortController().signal, () => {}, new CloudRuntime("alice"));
  assert.equal(result.value.output, "alice:executed");
  const launch = new CloudRuntime("alice").launch("/mock/echo", [], session.cwd);
  const echo = spawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: "pipe" });
  let echoed = "";
  echo.stdout.on("data", (chunk) => { echoed += chunk; });
  echo.stdin.end("MCP stdin roundtrip\n");
  assert.equal(await new Promise((yes, no) => { echo.on("error", no); echo.on("close", yes); }), 0);
  assert.equal(echoed, "MCP stdin roundtrip\n");
  assert(calls.some((request) => request.kind === "exec" && request.owner === "alice"));
  assert(calls.filter((request) => request.kind === "fs").every((request) => request.owner === "alice"));
  await t.test("default employees and legacy communication sessions use private cloud cwd without retargeting tasks or clients", async (sub) => {
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "alice", "alice", "unused-test-password", "admin", 0, 1, 0);
    const config = { model: "fixture/model", provider: { fixture: { baseURL: "https://unused.test", models: { model: {} } } }, scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] } };
    await store.put("config", config);
    const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store)), new Chrome(store, new ChromeBridge(), ""));
    engine.employee.closed = true;
    sub.after(() => engine.close());
    engine.catalog.resolve = async (_config, selection) => resolveModel(config, selection || config.model);
    const initial = await engine.employee.profile();
    const defaultBotCwd = join(ids.alice.cwd, "bots", "default");
    assert.equal(initial.ownerId, "alice");
    assert.equal(initial.cwd, defaultBotCwd, "the built-in employee bypasses create(), and gets its own private bot directory");
    const adopted = await engine.employee.create({ name: "外部目录新建", cwd: process.cwd() }, "alice");
    assert.equal(adopted.cwd, join(ids.alice.cwd, "bots", adopted.id), "a new employee ignores any external cwd and starts in its own private bot directory");
    assert.equal((await fs.stat(adopted.cwd)).isDirectory(), true);
    const adoptedBot = await engine.employee.for(adopted.id);
    const adoptedJob = await adoptedBot.execute("", { action: "add", kind: "todo", text: "use the bot workspace" });
    const adoptedTask = adoptedBot.task(await adoptedBot.state(), adoptedJob.value.id);
    assert.equal(adoptedTask.cwd, join(adopted.cwd, "chains", adoptedTask.id));
    assert.equal(adoptedTask.workspaceId, adoptedTask.id);
    const freshJob = await engine.employee.execute("", { action: "add", kind: "todo", text: "use the private default" });
    const freshTask = engine.employee.task(await engine.employee.state(), freshJob.value.id);
    assert.equal(freshTask.cwd, join(defaultBotCwd, "chains", freshTask.id));
    assert.equal(freshTask.workspaceId, freshTask.id);
    const job = await engine.employee.execute("", { action: "add", kind: "todo", text: "keep the original task binding", cwd: process.cwd() });
    const chat = await engine.employee.chat("alice");
    chat.cwd = process.cwd();
    await store.saveSession(chat);
    await store.append(chat.id, { role: "assistant", text: "keep this earlier reply" });
    await engine.employee.update((state) => { state.cwd = process.cwd(); state.executionCwds = { server: process.cwd() }; });
    const migrated = await engine.employee.profile();
    assert.equal(migrated.cwd, defaultBotCwd);
    assert.equal(migrated.executionCwds?.server, defaultBotCwd);
    // An existing bot previously stored at the legacy user root migrates its default cwd for new tasks
    // without touching previously saved tasks or follow-up tasks chained off them.
    const legacyTaskId = (await engine.employee.execute("", { action: "add", kind: "todo", text: "legacy root task", cwd: ids.alice.cwd })).value.id;
    await engine.employee.update((state) => {
      state.cwd = ids.alice.cwd;
      state.executionCwds = { server: ids.alice.cwd };
      engine.employee.task(state, legacyTaskId).status = "done";
    });
    const upgraded = await engine.employee.profile();
    assert.equal(upgraded.cwd, defaultBotCwd);
    assert.equal(upgraded.executionCwds?.server, defaultBotCwd);
    assert.equal(engine.employee.task(await engine.employee.state(), legacyTaskId).cwd, ids.alice.cwd, "existing task keeps its legacy root cwd");
    const followupId = (await engine.employee.execute("", { action: "add", kind: "todo", text: "followup on legacy task", parentTaskId: legacyTaskId })).value.id;
    assert.equal(engine.employee.task(await engine.employee.state(), followupId).cwd, ids.alice.cwd, "followup in an existing chain inherits the legacy task cwd");
    const brandNewId = (await engine.employee.execute("", { action: "add", kind: "todo", text: "brand new task after upgrade" })).value.id;
    const brandNewTask = engine.employee.task(await engine.employee.state(), brandNewId);
    assert.equal(brandNewTask.cwd, join(defaultBotCwd, "chains", brandNewId), "new independent tasks allocate a task-chain workspace under the upgraded bot");
    assert.equal(brandNewTask.workspaceId, brandNewId);
    const legacyRetryId = (await engine.employee.execute("", { action: "add", kind: "todo", text: "retry legacy root task", parentTaskId: legacyTaskId, relation: "retry" })).value.id;
    const legacyRetryTask = engine.employee.task(await engine.employee.state(), legacyRetryId);
    assert.equal(legacyRetryTask.cwd, ids.alice.cwd, "retrying a legacy root task preserves its legacy cwd");
    assert.equal(legacyRetryTask.workspaceId, undefined);
    // Storage keeps the private root without presenting it as an implicit command directory.
    let request: any[] = [];
    engine.providers.chat = async (_model, _system, messages) => { request = messages; return { role: "assistant", text: "recovered" }; };
    await engine.run(chat.id, { role: "user", text: "continue chatting" });
    assert.equal((await store.session(chat.id)).cwd, ids.alice.cwd);
    const lastUser = request.findLast((message: any) => message.role === "user");
    assert(!String(lastUser?.text || "").includes("当前工作目录："));
    assert.equal((await store.lastMessage(chat.id, "assistant"))?.text, "recovered");
    assert((await store.messages(chat.id)).some((message) => message.text === "keep this earlier reply"));
    assert.equal(engine.employee.task(await engine.employee.state(), job.value.id).cwd, process.cwd());
    await assert.rejects(store.newSession({ ownerId: "alice", employeeId: "default", taskId: job.value.id, cwd: process.cwd() }), /私有工作区/);
    const created = await engine.employee.create({ name: "client-bound employee" }, "alice"), employee = await engine.employee.for(created.id);
    employee.closed = true;
    await employee.update((state) => {
      state.cwd = "C:\\client-only";
      state.executionCwds = { server: process.cwd() };
    });
    const clientChat = await employee.chat("alice");
    assert.equal(clientChat.cwd, ids.alice.cwd, "communication is server-side even when future tasks use a client");
    assert(!clientChat.localAgent);
    const client = await employee.profile();
    assert.equal(client.cwd, "C:\\client-only");
    assert.equal(client.executionCwds?.server, join(ids.alice.cwd, "bots", created.id));
    const custom = join(process.cwd(), "custom-project");
    await employee.update((state) => { state.cwd = custom; state.executionCwds = { server: custom }; });
    assert.equal((await employee.profile()).cwd, custom, "an explicitly selected legacy project is not silently migrated");
  });
  await t.test("cloud workspace locks are isolated per owner and new bots of the same owner do not contend on distinct bot directories", async (sub) => {
    const config = { model: "fixture/model", provider: { fixture: { baseURL: "https://unused.test", models: { model: {} } } }, scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] } };
    await store.put("config", config);
    const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store)), new Chrome(store, new ChromeBridge(), ""));
    engine.employee.closed = true;
    sub.after(() => engine.close());
    const aliceBotAProfile = await engine.employee.create({ name: "alice-bot-a" }, "alice");
    const aliceBotBProfile = await engine.employee.create({ name: "alice-bot-b" }, "alice");
    const bobBotProfile = await engine.employee.create({ name: "bob-bot" }, "bob");
    assert.equal(aliceBotAProfile.cwd, join(ids.alice.cwd, "bots", aliceBotAProfile.id));
    assert.equal(aliceBotBProfile.cwd, join(ids.alice.cwd, "bots", aliceBotBProfile.id));
    assert.equal(bobBotProfile.cwd, join(ids.bob.cwd, "bots", bobBotProfile.id));
    assert.notEqual(aliceBotAProfile.cwd, aliceBotBProfile.cwd);

    const aliceBotA = await engine.employee.for(aliceBotAProfile.id);
    const aliceBotB = await engine.employee.for(aliceBotBProfile.id);
    const bobBot = await engine.employee.for(bobBotProfile.id);
    const taskAId = (await aliceBotA.execute("", { action: "add", kind: "todo", text: "alice a" })).value.id;
    const taskBId = (await aliceBotB.execute("", { action: "add", kind: "todo", text: "alice b" })).value.id;
    const taskBobId = (await bobBot.execute("", { action: "add", kind: "todo", text: "bob" })).value.id;
    for (const [emp, tid] of [[aliceBotA, taskAId], [aliceBotB, taskBId], [bobBot, taskBobId]] as const) {
      await emp.update((state) => { emp.task(state, tid).status = "running"; });
    }
    const sessionA = await store.newSession({ ownerId: "alice", employeeId: aliceBotAProfile.id, taskId: taskAId, cwd: aliceBotAProfile.cwd });
    const sessionB = await store.newSession({ ownerId: "alice", employeeId: aliceBotBProfile.id, taskId: taskBId, cwd: aliceBotBProfile.cwd });
    const sessionBob = await store.newSession({ ownerId: "bob", employeeId: bobBotProfile.id, taskId: taskBobId, cwd: bobBotProfile.cwd });

    // Same user, different bots writing to their own isolated bot directories run concurrently.
    assert.equal(await aliceBotA.claimWorkspace(sessionA, true, aliceBotAProfile.cwd), true);
    assert.equal(await aliceBotB.claimWorkspace(sessionB, true, aliceBotBProfile.cwd), true);
    aliceBotA.releaseWorkspace(taskAId);
    aliceBotB.releaseWorkspace(taskBId);

    // Cross-user isolation: even an opaque device-level shell lock (directory=null) for Alice does not block Bob.
    assert.equal(await aliceBotA.claimWorkspace(sessionA, true, null), true);
    assert.equal(await bobBot.claimWorkspace(sessionBob, true, null), true);
    assert.equal(await bobBot.claimWorkspace(sessionBob, true, bobBotProfile.cwd), true);

    // Same user: non-chain bot-root opaque lock (directory=null) still conservatively blocks Alice's sibling bot.
    assert.equal(await aliceBotB.claimWorkspace(sessionB, true, aliceBotBProfile.cwd), false);
    assert.ok((await aliceBotB.findTask(taskBId))?.workspaceWait);

    aliceBotA.releaseWorkspace(taskAId);
    bobBot.releaseWorkspace(taskBobId);

    // Cloud task-chain workspaces: opaque fallback (directory=null) locks each task's own chain dir instead of owner-wide wildcard.
    const chainTaskAId = (await aliceBotA.execute("", { action: "add", kind: "todo", text: "alice chain a" })).value.id;
    const chainTaskBId = (await aliceBotB.execute("", { action: "add", kind: "todo", text: "alice chain b" })).value.id;
    const chainDirA = await new CloudRuntime("alice").ensureDir(`bots/${aliceBotAProfile.id}/chains/${chainTaskAId}`);
    const chainDirB = await new CloudRuntime("alice").ensureDir(`bots/${aliceBotBProfile.id}/chains/${chainTaskBId}`);
    const sharedRepo = await new CloudRuntime("alice").ensureDir("shared-repo");
    await aliceBotA.update((state) => { aliceBotA.task(state, chainTaskAId).status = "running"; });
    await aliceBotB.update((state) => { aliceBotB.task(state, chainTaskBId).status = "running"; });
    const chainSessionA = await store.newSession({ ownerId: "alice", employeeId: aliceBotAProfile.id, taskId: chainTaskAId, cwd: chainDirA });
    const chainSessionB = await store.newSession({ ownerId: "alice", employeeId: aliceBotBProfile.id, taskId: chainTaskBId, cwd: chainDirB });

    assert.equal(await aliceBotA.claimWorkspace(chainSessionA, true, null), true);
    assert.equal(await aliceBotB.claimWorkspace(chainSessionB, true, null), true);
    assert.equal(engine.employee.writers.has("server:alice\0"), false, "chain tasks must not escalate to owner-wide wildcard lock");

    // Same two bots explicitly targeting the same shared repo still collide and serialize.
    assert.equal(await aliceBotA.claimWorkspace(chainSessionA, true, sharedRepo), true);
    assert.equal(await aliceBotB.claimWorkspace(chainSessionB, true, sharedRepo), false);
    assert.ok((await aliceBotB.findTask(chainTaskBId))?.workspaceWait);

    // Two tasks sharing the same chain dir (e.g. parent + follow-up/subtask) still serialize on opaque fallback.
    const followChainTaskId = (await aliceBotA.execute("", { action: "add", kind: "todo", text: "alice chain a child", parentTaskId: chainTaskAId, relation: "subtask" })).value.id;
    await aliceBotA.update((state) => { aliceBotA.task(state, followChainTaskId).status = "running"; });
    const followChainSession = await store.newSession({ ownerId: "alice", employeeId: aliceBotAProfile.id, taskId: followChainTaskId, cwd: chainDirA });
    assert.equal(await aliceBotA.claimWorkspace(followChainSession, true, null), false);
    assert.ok((await aliceBotA.findTask(followChainTaskId))?.workspaceWait);

    aliceBotA.releaseWorkspace(chainTaskAId);
    aliceBotB.releaseWorkspace(chainTaskBId);
  });
  await t.test("task-chain isolation: independent chains isolate dirs/locks/TMPDIR, chained edges inherit, memories stay bot-scoped, and cleanup/GC is ref-counted", async (sub) => {
    const config = { model: "fixture/model", provider: { fixture: { baseURL: "https://unused.test", models: { model: {} } } }, scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] } };
    await store.put("config", config);
    const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store)), new Chrome(store, new ChromeBridge(), ""));
    engine.employee.closed = true;
    sub.after(() => engine.close());
    const botProfile = await engine.employee.create({ name: "chain-bot" }, "alice");
    const bot = await engine.employee.for(botProfile.id);

    // Two independent tasks on the same bot get distinct chain workspaces and do not contend on locks.
    const t1Id = (await bot.execute("", { action: "add", kind: "todo", text: "chain one" })).value.id;
    const t2Id = (await bot.execute("", { action: "add", kind: "todo", text: "chain two" })).value.id;
    const t1 = bot.task(await bot.state(), t1Id);
    const t2 = bot.task(await bot.state(), t2Id);
    assert.equal(t1.cwd, join(botProfile.cwd, "chains", t1Id));
    assert.equal(t2.cwd, join(botProfile.cwd, "chains", t2Id));
    assert.notEqual(t1.cwd, t2.cwd);
    assert.equal(t1.workspaceId, t1Id);
    assert.equal(t2.workspaceId, t2Id);
    // Lazy creation: directories are not created until first cloud execution.
    await assert.rejects(fs.stat(t1.cwd), { code: "ENOENT" });

    // Schedule tasks also receive their own isolated chain dir.
    const sched = await bot.createSchedule({ text: "daily report", repeat: { kind: "daily", time: "09:00" } }, { name: "alice" });
    const schedTask = bot.task(await bot.state(), sched.id);
    assert.equal(schedTask.cwd, join(botProfile.cwd, "chains", sched.id));
    assert.equal(schedTask.workspaceId, sched.id);

    // Chained edges (follow_up, retry of root, fork, subtask, redispatch) all inherit chain dir & workspaceId.
    await bot.update((s) => { bot.task(s, t1Id).status = "done"; });
    const followId = (await bot.execute("", { action: "add", kind: "todo", text: "follow up", parentTaskId: t1Id, relation: "follow_up" })).value.id;
    const retryRootId = (await bot.execute("", { action: "add", kind: "todo", text: "retry root", parentTaskId: t1Id, relation: "retry" })).value.id;
    const forkId = (await bot.execute("", { action: "add", kind: "todo", text: "fork branch", parentTaskId: t1Id, relation: "fork" })).value.id;
    const redispatchId = (await bot.control({ action: "redispatch", id: t1Id, confirmed: true })).id;
    const afterChainState = await bot.state();
    for (const cid of [followId, retryRootId, forkId, redispatchId]) {
      const child = bot.task(afterChainState, cid);
      assert.equal(child.cwd, t1.cwd, `${cid} inherits chain cwd`);
      assert.equal(child.workspaceId, t1Id, `${cid} inherits workspaceId`);
    }

    // Materialize both chain workspaces and verify concurrent locking & per-chain TMPDIR injection.
    const cloud = new CloudRuntime("alice");
    const t1Dir = await cloud.ensureDir(`bots/${botProfile.id}/chains/${t1Id}`);
    const t2Dir = await cloud.ensureDir(`bots/${botProfile.id}/chains/${t2Id}`);
    await bot.update((s) => {
      bot.task(s, t1Id).status = "running";
      bot.task(s, t2Id).status = "running";
    });
    const s1 = await store.newSession({ ownerId: "alice", employeeId: botProfile.id, taskId: t1Id, cwd: t1Dir });
    const s2 = await store.newSession({ ownerId: "alice", employeeId: botProfile.id, taskId: t2Id, cwd: t2Dir });
    assert.equal(await bot.claimWorkspace(s1, true, t1Dir), true);
    assert.equal(await bot.claimWorkspace(s2, true, t2Dir), true);
    bot.releaseWorkspace(t1Id);
    bot.releaseWorkspace(t2Id);

    // Bash inside a chain workspace injects chain-scoped TMPDIR into cloud exec env.
    const beforeExecs = calls.length;
    const t1Tools = await Tools.create(engine, s1, config as any, new AbortController().signal, () => {});
    const bashRes = await t1Tools.execute({ id: "b1", name: "bash", arguments: { command: "echo hi", timeout: 5 } }, {} as any);
    assert.equal(bashRes.error, false);
    const execReq = calls.slice(beforeExecs).find((r) => r.kind === "exec");
    assert.equal(execReq?.env?.TMPDIR, join(t1Dir, ".tmp"));
    assert.equal((await fs.stat(join(t1Dir, ".tmp"))).isDirectory(), true);

    // Memory proposed inside chain 1 anchors scope to the bot workspace so chain 2 can recall it.
    bot.busy.set(t1Id, { computer: false, session: s1.id });
    try {
      await bot.execute(t1Id, { action: "memory_propose", claim: "项目构建统一使用 pnpm", kind: "environment" });
    } finally {
      bot.busy.delete(t1Id);
    }
    const savedMem = (await bot.state()).memories.find((m: any) => String(m.claim).includes("pnpm"));
    assert.equal(savedMem?.scope, botProfile.cwd, "memory scope anchors to bot workspace rather than transient chain dir");

    // Reference-counted cleanup on remove: deleting one node keeps the chain dir until the last node is deleted.
    await bot.update((s) => {
      for (const id_ of [t1Id, followId, retryRootId, forkId, redispatchId, t2Id]) {
        const task = bot.task(s, id_);
        task.status = "done";
        task.finishedAt = Date.now() - 20 * 86400_000;
      }
    });
    await bot.control({ action: "remove", id: followId });
    assert.equal((await fs.stat(t1Dir)).isDirectory(), true, "chain dir stays while other chain nodes remain");
    for (const id_ of [t1Id, retryRootId, forkId, redispatchId]) {
      await bot.control({ action: "remove", id: id_ });
    }
    await assert.rejects(fs.stat(t1Dir), { code: "ENOENT" }, "chain dir is removed once the last node in the chain is deleted");

    // Expired chain GC removes old ended chain dirs (t2) while preserving shared/ and scheduled/active chains.
    const sharedDir = await cloud.ensureDir(`bots/${botProfile.id}/shared`);
    const schedDir = await cloud.ensureDir(`bots/${botProfile.id}/chains/${sched.id}`);
    const oldTime = new Date(Date.now() - 20 * 86400_000);
    await fs.utimes(t2Dir, oldTime, oldTime);
    const gc = await bot.gcChainWorkspaces(Date.now(), 14 * 86400_000);
    assert.ok(gc.removed.includes(t2Id), "expired ended chain dir is reclaimed by GC");
    await assert.rejects(fs.stat(t2Dir), { code: "ENOENT" });
    assert.equal((await fs.stat(sharedDir)).isDirectory(), true, "shared/ directory is never touched by GC");
    assert.equal((await fs.stat(schedDir)).isDirectory(), true, "scheduled task chain dir is protected from GC");
  });
  await t.test("container-root workspace locks do not cascade onto sibling repos/chains and transient root checks preserve active coding leases", async (sub) => {
    const config = { model: "fixture/model", provider: { fixture: { baseURL: "https://unused.test", models: { model: {} } } }, scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] } };
    await store.put("config", config);
    const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store)), new Chrome(store, new ChromeBridge(), ""));
    engine.employee.closed = true;
    sub.after(() => engine.close());
    const botProfile = await engine.employee.create({ name: "repo-bot" }, "alice");
    const bot = await engine.employee.for(botProfile.id);
    const cloud = new CloudRuntime("alice");
    const rootDir = await cloud.rootCwd();
    const repoA = await cloud.ensureDir("fe-ai-native-1120427644140165979");
    const repoAUtils = await cloud.ensureDir("fe-ai-native-1120427644140165979/utils");
    const repoB = await cloud.ensureDir("fe-9648541-r5");

    const tAId = (await bot.execute("", { action: "add", kind: "todo", text: "task A" })).value.id;
    const tBId = (await bot.execute("", { action: "add", kind: "todo", text: "task B" })).value.id;
    const tCId = (await bot.execute("", { action: "add", kind: "todo", text: "task C" })).value.id;
    await bot.update((s) => {
      for (const tid of [tAId, tBId, tCId]) bot.task(s, tid).status = "running";
    });
    const sA = await store.newSession({ ownerId: "alice", employeeId: botProfile.id, taskId: tAId, cwd: rootDir, scene: "coding" });
    const sB = await store.newSession({ ownerId: "alice", employeeId: botProfile.id, taskId: tBId, cwd: rootDir, scene: "coding" });
    const sC = await store.newSession({ ownerId: "alice", employeeId: botProfile.id, taskId: tCId, cwd: rootDir, scene: "coding" });

    // Task A locks repoA persistently, then edits repoA/utils (keeps broader repoA lock intact).
    assert.equal(await bot.claimWorkspace(sA, true, repoA), true);
    assert.equal(await bot.claimWorkspace(sA, true, repoAUtils), true);
    assert.equal(engine.employee.writers.size, 1);

    // Task A runs a transient command in the user container root: must NOT evict repoA lock AND must NOT block Task B in repoB.
    assert.equal(await bot.claimWorkspace(sA, true, rootDir, { transientIfContainer: true }), true);
    assert.equal(engine.employee.writers.size, 2);
    assert.equal(await bot.claimWorkspace(sB, true, repoB), true);

    // Releasing transient leases drops only the container root lease while keeping Task A's repoA lock active.
    bot.releaseWorkspace(tAId, true);
    assert.equal(engine.employee.writers.size, 2, "repoA and repoB persistent locks stay held");

    // Task C attempting to write inside repoA/utils still contends with Task A's repoA lock and reports conflict info.
    assert.equal(await bot.claimWorkspace(sC, true, repoAUtils), false);
    const waitingC = await bot.findTask(tCId);
    assert.ok(waitingC?.workspaceWait);
    assert.match(waitingC?.queueReason || "", new RegExp(tAId));
    assert.match(waitingC?.queueReason || "", /fe-ai-native-1120427644140165979/);

    // Two tasks both directly locking the container root itself still serialize against each other.
    await bot.update((s) => {
      const t = bot.task(s, tCId);
      t.status = "running";
      delete t.workspaceWait;
    });
    assert.equal(await bot.claimWorkspace(sA, true, rootDir, { transientIfContainer: true }), true);
    assert.equal(await bot.claimWorkspace(sC, true, rootDir, { transientIfContainer: true }), false);

    bot.releaseWorkspace(tAId);
    bot.releaseWorkspace(tBId);
    assert.equal(engine.employee.writers.size, 0);
  });
  assert.equal(await fs.readFile(protectedFile, "utf8"), "must not be read directly");
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((yes) => server.close(() => yes()));
  await assert.rejects(tools.read({ path: protectedFile }));
  assert.equal(await fs.readFile(protectedFile, "utf8"), "must not be read directly");
});
