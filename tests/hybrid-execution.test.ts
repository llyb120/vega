import { workerOwner } from "./worker-fixture";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import { resolveModel } from "../server/core/config";
import { LocalAgents } from "../server/core/local-agent";
import {
  formatExecutionNodesPrompt,
  isCloudOnlyPath,
  resolveExecutionEndpoint,
} from "../server/core/execution-router";
import { loadTaskBrief } from "../server/core/phase-context";
import { expandPhaseRuns } from "../web/src/stage-flow.js";
import { toolExecutionTarget } from "../web/src/conversation.js";

const pcA = {
  instance: "a".repeat(32),
  clientId: "1".repeat(32),
  name: "Office Win",
  cwd: "D:\\code\\workspace",
  platform: "windows",
  backgroundBash: true,
};
const pcB = {
  instance: "b".repeat(32),
  clientId: "2".repeat(32),
  name: "Home Win",
  cwd: "E:\\home\\workspace",
  platform: "windows",
  backgroundBash: true,
};
const macC = {
  instance: "c".repeat(32),
  clientId: "3".repeat(32),
  name: "MacBook",
  cwd: "/Users/dev/work",
  platform: "darwin",
  backgroundBash: true,
};

const wire = (jobs: any[], instance: string, reply?: (job: any) => void) => ({
  send: (job: any) => {
    jobs.push({ instance, ...job });
    reply?.(job);
  },
  close() {},
});

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "vega-hybrid-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(
    store,
    new Catalog(store, new Subscriptions(store, "")),
    new Chrome(store, new ChromeBridge(), ""),
  );
  engine.employee.closed = true;
  t.after(async () => {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, store, engine };
}

test("tool-level hybrid routing mixes server and client read/write/edit/bash/probe in one session", async (t) => {
  const { dir, store, engine } = await fixture(t);
  const clientFiles = new Map<string, string>([
    ["D:\\data\\info.txt", "hello from client"],
  ]);
  const clientJobs: any[] = [];
  engine.localAgents.connect(
    "alice",
    pcA,
    wire(clientJobs, pcA.instance, (job) => {
      queueMicrotask(() => {
        if (job.op === "file" && job.args.op === "read") {
          const content = clientFiles.get(job.args.path);
          engine.localAgents.result("alice", {
            id: job.id,
            instance: pcA.instance,
            result: content !== undefined
              ? { path: job.args.path, content: Buffer.from(content).toString("base64") }
              : { error: "ENOENT" },
          });
        } else if (job.op === "file" && job.args.op === "write") {
          clientFiles.set(job.args.path, Buffer.from(job.args.content, "base64").toString("utf8"));
          engine.localAgents.result("alice", {
            id: job.id,
            instance: pcA.instance,
            result: { path: job.args.path, bytes: job.args.content.length },
          });
        } else if (job.op === "file" && job.args.op === "stat") {
          engine.localAgents.result("alice", {
            id: job.id,
            instance: pcA.instance,
            result: { path: job.args.path, isDir: job.args.path === "D:\\data" },
          });
        } else if (job.op === "exec") {
          engine.localAgents.result("alice", {
            id: job.id,
            instance: pcA.instance,
            result: { output: "client-exec:" + job.args.command, exitCode: 0 },
          });
        }
      });
    }),
  );

  // Default cloud/server session can still invoke client tools via target="client".
  const serverSession = await store.newSession({ cwd: dir, ownerId: "alice" });
  const tools = await Tools.create(engine, serverSession, { model: "", provider: {} }, new AbortController().signal, () => {});

  const serverFile = join(dir, "cloud.txt");
  await tools.execute({ id: "w1", name: "write", arguments: { path: serverFile, content: "cloud-body" } }, {} as any);
  assert.equal(await readFile(serverFile, "utf8"), "cloud-body");
  assert.equal(clientJobs.length, 0, "default write stays on server");

  const readClient = await tools.execute({ id: "r1", name: "read", arguments: { path: "D:\\data\\info.txt", target: "client" } }, {} as any);
  assert.match(readClient.value.text, /hello from client/);

  await tools.execute({ id: "w2", name: "write", arguments: { path: "D:\\data\\out.txt", content: "written-to-client", target: "client" } }, {} as any);
  assert.equal(clientFiles.get("D:\\data\\out.txt"), "written-to-client");

  const probeClient = await tools.execute({ id: "p1", name: "workspace_probe", arguments: { paths: ["D:\\data"], target: "client" } }, {} as any);
  assert.equal(probeClient.value.execution, "client");
  assert.equal(probeClient.value.clientId, pcA.clientId);
  assert.equal(probeClient.value.directories[0].isDir, true);

  const bashClient = await tools.execute({ id: "b1", name: "bash", arguments: { command: "echo hi", target: "client" } }, {} as any);
  assert.match(bashClient.text!, /client-exec:echo hi/);

  // Conversely, a local-bound session can explicitly target="cloud" to read/write server files.
  const localSession = await store.newSession({
    cwd: pcA.cwd,
    ownerId: "alice",
    localAgent: true,
    clientId: pcA.clientId,
    localPlatform: "windows",
    executionCwds: { server: dir },
  });
  const localTools = await Tools.create(engine, localSession, { model: "", provider: {} }, new AbortController().signal, () => {});
  const readCloudFromLocal = await localTools.execute({ id: "rc1", name: "read", arguments: { path: serverFile, target: "cloud" } }, {} as any);
  assert.match(readCloudFromLocal.value.text, /cloud-body/);
});

test("multi-client disambiguation respects preferredClientId, explicit clientId, prefer=cloud, and never falls back silently", async (t) => {
  const { dir, store, engine } = await fixture(t);
  const hub = engine.localAgents;
  const transport = { send() {}, close() {} };
  hub.connect("alice", pcA, transport);
  hub.connect("alice", pcB, transport);
  hub.connect("bob", { ...pcA, instance: "9".repeat(32), clientId: "9".repeat(32) }, transport);

  const session = await store.newSession({ cwd: dir, ownerId: "alice" });

  // Ambiguous when 2 Windows clients are online and neither clientId nor preferredClientId is set.
  await assert.rejects(
    resolveExecutionEndpoint({ session, hub, args: { target: "client" } }),
    /2 台在线客户端.*请指定 clientId/,
  );

  // Explicit clientId picks exact device.
  const explicit = await resolveExecutionEndpoint({ session, hub, args: { target: "client", clientId: pcB.clientId } });
  assert.equal(explicit.side, "client");
  assert.equal(explicit.clientId, pcB.clientId);

  // Cross-owner clientId is rejected (never leaks bob's client).
  await assert.rejects(
    resolveExecutionEndpoint({ session, hub, args: { target: "client", clientId: "9".repeat(32) } }),
    /未在线/,
  );

  // Setting preferredClientId disambiguates automatically.
  const withPref = { ...session, preferredClientId: pcA.clientId };
  const preferred = await resolveExecutionEndpoint({ session: withPref, hub, args: { target: "client" } });
  assert.equal(preferred.clientId, pcA.clientId);

  // Setting pcA to cloud-only prevents routing to it; remaining pcB is selected automatically.
  hub.connect("alice", { ...pcA, prefer: "cloud" }, transport);
  const onlyB = await resolveExecutionEndpoint({ session: withPref, hub, args: { target: "client" } });
  assert.equal(onlyB.clientId, pcB.clientId);

  // Explicit request to cloud-only client fails cleanly without falling back.
  await assert.rejects(
    resolveExecutionEndpoint({ session, hub, args: { target: "client", clientId: pcA.clientId } }),
    /仅云端执行/,
  );

  // Guest in group chat cannot reach owner's client.
  await assert.rejects(
    resolveExecutionEndpoint({ session, hub, args: { target: "client", clientId: pcB.clientId }, guest: true }),
    /非归属用户/,
  );

  // When all clients disconnect, explicit target="client" fails without falling back to cloud.
  hub.disconnect("alice");
  await assert.rejects(
    resolveExecutionEndpoint({ session, hub, args: { target: "client" } }),
    /没有在线的本机客户端.*不会改在云端执行/,
  );
});

test("Windows drive-letter auto-routing triggers on Linux cloud isolation and respects disambiguation", async (t) => {
  const prevIsolation = process.env.VEGA_CLOUD_ISOLATION;
  process.env.VEGA_CLOUD_ISOLATION = "1";
  t.after(() => {
    if (prevIsolation === undefined) delete process.env.VEGA_CLOUD_ISOLATION;
    else process.env.VEGA_CLOUD_ISOLATION = prevIsolation;
  });

  const hub = new LocalAgents();
  t.after(() => hub.close());
  const transport = { send() {}, close() {} };
  hub.connect("alice", pcA, transport);
  hub.connect("alice", macC, transport);

  const cloudSession: any = { id: "s1", title: "cloud", cwd: "/workspace/alice", ownerId: "alice", localAgent: false, createdAt: Date.now() };

  // Omitted target with Windows drive path auto-routes to the unique online Windows client (ignoring macOS).
  const autoWin = await resolveExecutionEndpoint({ session: cloudSession, hub, pathHint: "D:\\project\\db.sql" });
  assert.equal(autoWin.side, "client");
  assert.equal(autoWin.clientId, pcA.clientId);
  assert.equal(autoWin.explicit, true);

  // POSIX path with omitted target stays on cloud.
  const stayCloud = await resolveExecutionEndpoint({ session: cloudSession, hub, pathHint: "/workspace/alice/app.ts" });
  assert.equal(stayCloud.side, "cloud");
  assert.equal(stayCloud.explicit, false);

  // Adding a second Windows client makes omitted-target Windows path ask for disambiguation.
  hub.connect("alice", pcB, transport);
  await assert.rejects(
    resolveExecutionEndpoint({ session: cloudSession, hub, pathHint: "D:\\project\\db.sql" }),
    /2 台在线 Windows 客户端/,
  );

  // Explicit target="cloud" from a Windows local-bound session must NOT misclassify Linux cloud as Windows!
  const localWinSession: any = {
    id: "s-win",
    title: "local win",
    cwd: "D:\\code\\workspace",
    ownerId: "alice",
    localAgent: true,
    clientId: pcA.clientId,
    localPlatform: "windows",
    executionCwds: { server: "/workspace/alice" },
    createdAt: Date.now(),
  };
  const explicitCloud = await resolveExecutionEndpoint({ session: localWinSession, hub, args: { target: "cloud" } });
  assert.equal(explicitCloud.side, "cloud");
  assert.equal(explicitCloud.platform, "linux");
  assert.equal(explicitCloud.windows, false);
});

test("resolveExecutionEndpoint allows reconnecting clients during reconnect grace window instead of failing prematurely", async (t) => {
  const hub = new LocalAgents();
  t.after(() => hub.close());
  const transport = { send() {}, close() {} };
  hub.connect("alice", pcA, transport);
  const cloudSession: any = { id: "s-rec", title: "cloud", cwd: "/workspace/alice", ownerId: "alice", localAgent: false, createdAt: Date.now() };

  // Suspend pcA (enters transient 60s reconnecting grace window).
  hub.suspend("alice", pcA.instance);
  assert.equal(hub.active("alice", pcA.clientId)?.reconnecting, true);

  // Both explicit clientId and target="client" resolve to the reconnecting agent so hub.request() queues cleanly.
  const byId = await resolveExecutionEndpoint({ session: cloudSession, hub, args: { target: "client", clientId: pcA.clientId } });
  assert.equal(byId.side, "client");
  assert.equal(byId.clientId, pcA.clientId);
  assert.equal(byId.agent?.reconnecting, true);

  const byTarget = await resolveExecutionEndpoint({ session: cloudSession, hub, args: { target: "client" } });
  assert.equal(byTarget.side, "client");
  assert.equal(byTarget.clientId, pcA.clientId);

  // Once permanently disconnected, resolveExecutionEndpoint rejects as offline.
  hub.disconnect("alice", pcA.instance);
  await assert.rejects(
    resolveExecutionEndpoint({ session: cloudSession, hub, args: { target: "client", clientId: pcA.clientId } }),
    /未在线/,
  );
});

test("phase-level hybrid cooperation: cloud code_agent -> client code_agent verify (auto-kills detached server) -> resumePhase preserves each side", async (t) => {
  const { dir, store, engine } = await fixture(t);
  const config = {
    model: "fixture/model",
    scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] },
    provider: { fixture: { baseURL: "https://unused.test", models: { model: { modalities: { input: ["text", "image"] } } } } },
  };
  await store.put("config", config);
  engine.catalog.resolve = async (_c, selection) => resolveModel(config, selection || "fixture/model");

  const killedJobs: string[] = [];
  const clientExecs: string[] = [];
  engine.localAgents.connect(
    "alice",
    pcA,
    wire([], pcA.instance, (job) => {
      queueMicrotask(() => {
        if (job.op === "exec") {
          clientExecs.push(job.args.command);
          if (job.args.detach) {
            engine.localAgents.result("alice", {
              id: job.id,
              instance: pcA.instance,
              result: { running: true, output: "server listening on :3000" },
            });
          } else {
            engine.localAgents.result("alice", {
              id: job.id,
              instance: pcA.instance,
              result: { output: "DB verify OK", exitCode: 0 },
            });
          }
        } else if (job.op === "exec_kill") {
          killedJobs.push(String(job.args.jobId));
          engine.localAgents.result("alice", {
            id: job.id,
            instance: pcA.instance,
            result: { running: false, exitCode: -1 },
          });
        }
      });
    }),
  );

  const cloudFile = join(dir, "feature.ts");
  await writeFile(cloudFile, "export const v = 0;\n");

  const coordinator = await store.newSession({ cwd: dir, ownerId: "alice", scene: "lightweight" });
  const phaseSessions: Record<string, string> = {};
  let coordTurn = 0;

  engine.providers.chat = async (_model, systemPrompt, view: any[] = []) => {
    const isCodePhase = systemPrompt.includes("编码阶段专家（code_agent）");
    if (!isCodePhase) {
      // Coordinator orchestrating: 1) cloud dev -> 2) client verify -> 3) resume cloud -> 4) resume client -> 5) final reply
      const toolMsgs = view.filter((m: any) => m.role === "tool" && m.name === "code_agent");
      for (const m of toolMsgs) {
        try {
          const parsed = JSON.parse(String(m.text || "").replace(/^\[m\d+\]\s*/, ""));
          if (parsed.executionTarget === "cloud" && parsed.phaseSession) phaseSessions.cloud = parsed.phaseSession;
          if (parsed.executionTarget === "client" && parsed.phaseSession) phaseSessions.client = parsed.phaseSession;
        } catch {}
      }
      coordTurn++;
      if (coordTurn === 1) {
        return { role: "assistant", calls: [{ id: "p-cloud-1", name: "code_agent", arguments: { task: "Implement feature on cloud", target: "cloud" } }] };
      }
      if (coordTurn === 2) {
        return { role: "assistant", calls: [{ id: "p-client-1", name: "code_agent", arguments: { task: "Pull and verify against local DB", target: "client" } }] };
      }
      if (coordTurn === 3) {
        assert.ok(phaseSessions.cloud, "phaseSessions.cloud must be captured");
        return { role: "assistant", calls: [{ id: "p-cloud-2", name: "code_agent", arguments: { task: "Refine feature on cloud", resumePhase: phaseSessions.cloud } }] };
      }
      if (coordTurn === 4) {
        assert.ok(phaseSessions.client, "phaseSessions.client must be captured");
        return { role: "assistant", calls: [{ id: "p-client-2", name: "code_agent", arguments: { task: "Re-verify on local DB", resumePhase: phaseSessions.client } }] };
      }
      return { role: "assistant", text: "云端开发与本地连库验证全部完成。" };
    }

    // Inside code_agent specialist phase: check whether dynamic prompt says client or server.
    const dynamicText = view.map((m: any) => String(m.text || "")).join("\n");
    const isClient = dynamicText.includes("当前执行位置：客户端");
    const alreadyRanTool = view.some((m: any) => m.role === "tool");
    const lastUser = [...view].reverse().find((m: any) => m.role === "user" && m.runtime !== "dynamic")?.text || "";

    if (!isClient) {
      if (lastUser.includes("Implement feature") && !alreadyRanTool) {
        return { role: "assistant", calls: [{ id: "cw1", name: "write", arguments: { path: cloudFile, content: "export const v = 1;\n" } }] };
      }
      if (lastUser.includes("Refine feature") && view.filter((m: any) => m.role === "tool").length < 2) {
        return { role: "assistant", calls: [{ id: "cw2", name: "write", arguments: { path: cloudFile, content: "export const v = 2;\n" } }] };
      }
      return { role: "assistant", text: "Cloud code updated and pushed." };
    } else {
      if (lastUser.includes("Pull and verify") && !alreadyRanTool) {
        return {
          role: "assistant",
          calls: [
            { id: "lb1", name: "bash", arguments: { command: "npm start", detach: true } },
            { id: "lb2", name: "bash", arguments: { command: "curl http://127.0.0.1:3000/health" }, _after: [1] },
          ],
        };
      }
      if (lastUser.includes("Re-verify") && view.filter((m: any) => m.role === "tool").length < 3) {
        return {
          role: "assistant",
          calls: [{ id: "lb3", name: "bash", arguments: { command: "curl http://127.0.0.1:3000/v2" } }],
        };
      }
      return { role: "assistant", text: "Local DB verification passed." };
    }
  };

  await engine.run(coordinator.id, { role: "user", text: "云端开发功能并在本地连库验证" });

  // Verify cloud file went 0 -> 1 -> 2.
  assert.equal(await readFile(cloudFile, "utf8"), "export const v = 2;\n");

  // Verify local client executed both verification phases.
  assert.deepEqual(clientExecs, [
    "npm start",
    "curl http://127.0.0.1:3000/health",
    "curl http://127.0.0.1:3000/v2",
  ]);

  // Verify detached local server was automatically killed when the client phase exited!
  assert.equal(killedJobs.length, 1, "detached local verification server must be reclaimed on phase exit");

  // Verify both phase sessions preserved their own execution side on resume.
  const cloudStage = await store.session(phaseSessions.cloud);
  const clientStage = await store.session(phaseSessions.client);
  assert.equal(cloudStage.localAgent, false);
  assert.equal(cloudStage.phaseRuns?.length, 2);
  assert.equal(cloudStage.phaseRuns?.[1].executionTarget, "cloud");

  assert.equal(clientStage.localAgent, true);
  assert.equal(clientStage.clientId, pcA.clientId);
  assert.equal(clientStage.phaseRuns?.length, 2);
  assert.equal(clientStage.phaseRuns?.[1].executionTarget, "client");

  // Verify task_brief recorded both execution targets.
  const brief = await loadTaskBrief(store, coordinator.id);
  const briefCloud = brief.phases.find((p) => p.phaseSession === phaseSessions.cloud);
  const briefClient = brief.phases.find((p) => p.phaseSession === phaseSessions.client);
  assert.equal(briefCloud?.executionTarget, "cloud");
  assert.equal(briefClient?.executionTarget, "client");
  assert.equal(briefClient?.clientName, pcA.name);
});

test("same task can hold cloud and client workspace locks simultaneously while another task blocks on the same client dir", async (t) => {
  const { dir, store, engine } = await fixture(t);
  const created = await engine.employee.create({ name: "HybridWorker", cwd: dir }, "alice");
  const worker = await engine.employee.for(created.id);
  const t1 = await worker.execute("", { action: "add", kind: "todo", text: "Task 1" });
  const t2 = await worker.execute("", { action: "add", kind: "todo", text: "Task 2" });
  await worker.update((s) => {
    worker.task(s, t1.value.id).status = "running";
    worker.task(s, t2.value.id).status = "running";
  });

  const s1 = await store.newSession({ cwd: dir, ownerId: "alice", employeeId: worker.employeeId, taskId: t1.value.id });
  const s2 = await store.newSession({ cwd: dir, ownerId: "alice", employeeId: worker.employeeId, taskId: t2.value.id });

  const cloudDir = join(dir, "repo-cloud");
  const clientDir = "D:\\code\\repo-local";

  // Task 1 claims a cloud lock, then also claims a client lock on pcA.
  assert.equal(await worker.claimWorkspace(s1, true, cloudDir, { endpoint: { side: "cloud", windows: process.platform === "win32" } }), true);
  assert.equal(await worker.claimWorkspace(s1, true, clientDir, { endpoint: { side: "client", clientId: pcA.clientId, windows: true } }), true);

  // Task 2 trying to write the SAME cloud dir must be queued (Task 1's cloud lock was NOT evicted by its client lock!).
  assert.equal(await worker.claimWorkspace(s2, true, cloudDir, { endpoint: { side: "cloud", windows: process.platform === "win32" } }), false);

  // Reset Task 2 to running and try the SAME client dir on pcA: must also be queued.
  await worker.update((s) => { worker.task(s, t2.value.id).status = "running"; });
  assert.equal(await worker.claimWorkspace(s2, true, clientDir, { endpoint: { side: "client", clientId: pcA.clientId, windows: true } }), false);

  // Reset Task 2 to running and try a DIFFERENT client (pcB) same path: allowed!
  await worker.update((s) => { worker.task(s, t2.value.id).status = "running"; });
  assert.equal(await worker.claimWorkspace(s2, true, clientDir, { endpoint: { side: "client", clientId: pcB.clientId, windows: true } }), true);

  worker.releaseWorkspace(t1.value.id);
  worker.releaseWorkspace(t2.value.id);
});

test("formatExecutionNodesPrompt explicitly reports 0 online clients when offline, lists online nodes when available, and hides info for guests", () => {
  const hub = new LocalAgents();
  try {
    const transport = { send() {}, close() {} };
    const session: any = { id: "s1", cwd: "/workspace", ownerId: "alice", preferredClientId: pcA.clientId };

    // Option B: explicitly inform the model when 0 clients are online so it never guesses target="client".
    const offlineText = formatExecutionNodesPrompt(session, hub);
    assert.match(offlineText, /可用执行节点/);
    assert.match(offlineText, /在线本机客户端：0 台/);
    assert.match(offlineText, /严禁给任何工具或阶段传 target="client"/);

    // Cloud-only client also reports 0 eligible clients.
    hub.connect("alice", { ...pcA, prefer: "cloud" }, transport);
    const cloudOnlyText = formatExecutionNodesPrompt(session, hub);
    assert.match(cloudOnlyText, /在线可用本机客户端：0 台/);
    assert.match(cloudOnlyText, /仅云端模式/);

    // Eligible online client switches to hybrid collaboration prompt.
    hub.connect("alice", pcA, transport);
    const text = formatExecutionNodesPrompt(session, hub);
    assert.match(text, /可用执行节点（云端 \+ 本机混合协同）/);
    assert.match(text, /Office Win/);
    assert.match(text, /来源设备\/优先/);
    assert.match(text, /用户明确要求 worktree 时才用 worktree/);
    assert.match(text, /严禁拿云端工作区路径/);

    // Guest never sees owner's clients or offline status.
    assert.equal(formatExecutionNodesPrompt(session, hub, { guest: true }), "");
  } finally {
    hub.close();
  }
});

test("cloud-only paths are rejected when target=client even if a client is online", async (t) => {
  const { dir, store, engine } = await fixture(t);
  const hub = engine.localAgents;
  hub.connect("alice", pcA, { send() {}, close() {} });
  const session = await store.newSession({ cwd: dir, ownerId: "alice" });

  assert.equal(isCloudOnlyPath("/device/workspace/.vega-users/u123/workspace/downloads/a.xlsx"), true);
  assert.equal(isCloudOnlyPath("/workspace/.vega-users/u123/workspace/repo"), true);
  assert.equal(isCloudOnlyPath("/api/files/employees/e1/t1/shot.jpg"), true);
  assert.equal(isCloudOnlyPath("sqlite:blob/abc"), true);
  assert.equal(isCloudOnlyPath("D:\\data\\info.txt"), false);
  assert.equal(isCloudOnlyPath("/Users/dev/work/a.ts"), false);

  await assert.rejects(
    resolveExecutionEndpoint({
      session,
      hub,
      args: { target: "client" },
      pathHint: "/device/workspace/.vega-users/u123/workspace/downloads/following_company.xlsx.xlsx",
    }),
    /云端隔离工作区或服务端存档.*禁止传 target="client"/,
  );
  await assert.rejects(
    resolveExecutionEndpoint({
      session,
      hub,
      args: { target: "client" },
      pathHint: ["D:\\data", "/api/blobs/blob-123"],
    }),
    /云端隔离工作区或服务端存档.*禁止传 target="client"/,
  );
});

test("unbound cloud task calling target=client with 0 online clients returns normal tool error without hanging", async (t) => {
  const { dir, store, engine } = await fixture(t);
  const config = {
    model: "fixture/model",
    scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] },
    provider: { fixture: { baseURL: "https://unused.test", models: { model: { modalities: { input: ["text", "image"] } } } } },
  };
  await store.put("config", config);
  engine.catalog.resolve = async (_c, selection) => resolveModel(config, selection || "fixture/model");

  const created = await engine.employee.create({ name: "CloudOnlyWorker", cwd: dir }, "alice");
  const worker = await engine.employee.for(created.id);
  const added = await worker.execute("", { action: "add", kind: "todo", text: "Pure cloud task" });
  const taskId = added.value.id;
  await worker.update((s) => { worker.task(s, taskId).status = "running"; });

  const workSession = await store.newSession({ cwd: dir, ownerId: "alice", employeeId: worker.employeeId, taskId, asyncCoordinator: true, scene: "lightweight" });
  await worker.update((s) => { worker.task(s, taskId).workSession = workSession.id; });

  // No client is online: model mistakenly tries read(target="client") on a cloud path and then bash(target="client").
  // Both must return normal tool errors so the model recovers on cloud instead of parking the task!
  let turn = 0;
  const seenToolErrors: string[] = [];
  engine.providers.chat = async (_model, _system, view: any[] = []) => {
    turn++;
    for (const m of view) {
      if (m.role === "tool" && m.error && typeof m.text === "string") seenToolErrors.push(m.text);
    }
    if (turn === 1) {
      return {
        role: "assistant",
        calls: [{ id: "bad-read", name: "read", arguments: { path: "/device/workspace/.vega-users/alice/workspace/downloads/a.xlsx", target: "client" } }],
      };
    }
    if (turn === 2) {
      return {
        role: "assistant",
        calls: [{ id: "bad-bash", name: "bash", arguments: { command: "echo hi", target: "client" } }],
      };
    }
    return { role: "assistant", text: "已放弃客户端并继续在云端完成。" };
  };
  await engine.run(workSession.id, { role: "user", text: "Run cloud task" });

  const after = await worker.findTask(taskId);
  assert.equal(after?.status, "running", "unbound cloud task must NOT park in recovering when 0 clients are online");
  assert.equal(after?.recovery?.waitClient, undefined);
  assert.equal(turn, 3, "model must receive normal tool errors and keep running");
  assert.ok(seenToolErrors.some((t) => /云端隔离工作区/.test(t)));
  assert.ok(seenToolErrors.some((t) => /当前没有在线的本机客户端.*不会自动挂起/.test(t)));
});

test("cloud browser_agent phase with 0 online clients sees offline-client notice and never suspends main task on target=client read", async (t) => {
  const { dir, store, engine } = await fixture(t);
  const config = {
    model: "fixture/model",
    scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] },
    provider: { fixture: { baseURL: "https://unused.test", models: { model: { modalities: { input: ["text", "image"] } } } } },
  };
  await store.put("config", config);
  engine.catalog.resolve = async (_c, selection) => resolveModel(config, selection || "fixture/model");

  const created = await engine.employee.create({ name: "BrowserPhaseGuard", cwd: dir }, "alice");
  const worker = await engine.employee.for(created.id);
  const added = await worker.execute("", { action: "add", kind: "todo", text: "Research page on cloud browser" });
  const taskId = added.value.id;
  await worker.update((s) => { worker.task(s, taskId).status = "running"; });

  const workSession = await store.newSession({ cwd: dir, ownerId: "alice", employeeId: worker.employeeId, taskId, asyncCoordinator: true, scene: "lightweight" });
  await worker.update((s) => { worker.task(s, taskId).workSession = workSession.id; });

  let coordTurn = 0;
  let phaseTurn = 0;
  let phaseSawOfflineNotice = false;
  let phaseReceipt: any;
  engine.providers.chat = async (_model, systemPrompt, view: any[] = []) => {
    const isBrowserPhase = systemPrompt.includes("浏览器阶段专家（browser_agent）");
    const dynamicText = view.map((m: any) => String(m.text || "")).join("\n");
    if (isBrowserPhase && !view.some((m: any) => m.role === "tool" && m.name === "browser_agent")) {
      phaseTurn++;
      if (dynamicText.includes("在线本机客户端：0 台")) phaseSawOfflineNotice = true;
      if (phaseTurn === 1) {
        return {
          role: "assistant",
          calls: [{
            id: "phase-bad-read",
            name: "read",
            arguments: { path: "/device/workspace/.vega-users/alice/workspace/downloads/following_company.xlsx.xlsx", target: "client" },
          }],
        };
      }
      const errMsg = view.find((m: any) => m.role === "tool" && m.name === "read")?.text || "";
      assert.doesNotMatch(errMsg, /waiting_client/);
      assert.match(errMsg, /云端隔离工作区|没有在线的本机客户端/);
      return { role: "assistant", text: "已在云端完成调研并标注下载文件未落盘。" };
    }
    coordTurn++;
    if (coordTurn === 1) {
      return {
        role: "assistant",
        calls: [{ id: "dispatch-browser", name: "delegate", arguments: { scene: "computer", task: "Inspect page on cloud" } }],
      };
    }
    const receiptMsg = view.find((m: any) => m.role === "tool" && m.name === "browser_agent")?.text || "";
    try { phaseReceipt = JSON.parse(receiptMsg.replace(/^\[m\d+\]\s*/, "")); } catch {}
    return { role: "assistant", text: "浏览器调研已完成，未误挂起。" };
  };

  await engine.run(workSession.id, { role: "user", text: "Start browser research" });

  assert.equal(phaseSawOfflineNotice, true, "browser_agent dynamic prompt must explicitly state 0 online clients");
  assert.equal(phaseTurn, 2, "browser_agent must survive the bad target=client error and finish normally");
  assert.notEqual(phaseReceipt?.status, "waiting_client");
  const after = await worker.findTask(taskId);
  assert.equal(after?.status, "running");
  assert.equal(after?.recovery?.waitClient, undefined);
});

test("offline bound browser client during hybrid task parks task in recovering with waitClient and auto-wakes on reconnect", async (t) => {
  const { dir, store, engine } = await fixture(t);
  const config = {
    model: "fixture/model",
    scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] },
    provider: { fixture: { baseURL: "https://unused.test", models: { model: { modalities: { input: ["text", "image"] } } } } },
  };
  await store.put("config", config);
  engine.catalog.resolve = async (_c, selection) => resolveModel(config, selection || "fixture/model");

  await workerOwner(store, "alice");
  const created = await engine.employee.create({ name: "WaitClientWorker", cwd: dir }, "alice");
  const worker = await engine.employee.for(created.id);
  const added = await worker.execute("", { action: "add", kind: "todo", text: "Develop on cloud with bound browser client" });
  const taskId = added.value.id;
  await worker.update((s) => { worker.task(s, taskId).status = "running"; });

  // Session explicitly bound to pcA's local browser: if pcA goes offline, waiting for pcA to reconnect is valid.
  const workSession = await store.newSession({
    cwd: dir,
    ownerId: "alice",
    employeeId: worker.employeeId,
    taskId, asyncCoordinator: true,
    scene: "lightweight",
    localBrowser: true,
    browserClientId: pcA.clientId,
  });
  await worker.update((s) => { worker.task(s, taskId).workSession = workSession.id; });

  engine.providers.chat = async () => ({
    role: "assistant",
    calls: [{ id: "need-local", name: "bash", arguments: { command: "git pull && npm test", target: "client" } }],
  });
  await engine.run(workSession.id, { role: "user", text: "Run local verification" });

  // Bound hybrid task parks in recovering waiting for its specific bound client pcA.
  const parked = await worker.findTask(taskId);
  assert.equal(parked?.status, "recovering");
  assert.equal(parked?.recovery?.waitClient, pcA.clientId);
  assert.match(String(parked?.queueReason || ""), /等待本机客户端上线/);

  // While bound client is still offline, scheduler tick must NOT launch the task.
  let launched = 0;
  const origRun = worker.runtime.run;
  worker.runtime.run = async (...args) => { launched++; return origRun(...args); };
  engine.employee.closed = false;
  worker.closed = false;
  await worker.tick();
  assert.equal(launched, 0, "must stay parked while bound client is offline");

  // Connecting a cloud-only client (prefer="cloud") must NOT wake the task either.
  engine.localAgents.connect("alice", { ...pcA, prefer: "cloud" }, { send() {}, close() {} });
  await worker.tick();
  assert.equal(launched, 0, "cloud-only client must not satisfy waitClient");

  // Reconnecting pcA in normal/hybrid mode wakes the task automatically on tick!
  engine.providers.chat = async () => ({ role: "assistant", text: "Resumed after client connected" });
  engine.localAgents.connect("alice", pcA, { send() {}, close() {} });
  await worker.update((s) => { worker.task(s, taskId).nextCheckAt = 0; });
  await worker.tick();
  for (let i = 0; i < 40 && launched === 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(launched, 1, "task auto-wakes once bound client comes online");
  engine.employee.closed = true;
});

test("stage-flow and conversation helpers surface cloud/client execution badges accurately", () => {
  const expanded = expandPhaseRuns([
    {
      id: "main",
      title: "主控",
      kind: "main",
      executionTarget: "cloud",
      status: "idle",
      current: false,
    },
    {
      id: "p1",
      title: "编码 #1",
      kind: "code_agent",
      phaseSeq: 1,
      executionTarget: "client",
      clientName: "Office Win",
      phaseRuns: [
        { seq: 1, taskSummary: "云端开发", startedAt: 1000, executionTarget: "cloud" },
        { seq: 2, taskSummary: "本机验证", startedAt: 2000, resumed: true, executionTarget: "client", clientName: "Office Win" },
      ],
      status: "idle",
      current: true,
    },
  ]);

  assert.equal(expanded.length, 3);
  assert.equal(expanded[0].executionTarget, "cloud");
  assert.equal(expanded[1].executionTarget, "cloud");
  assert.equal(expanded[2].executionTarget, "client");
  assert.equal(expanded[2].clientName, "Office Win");

  // Explicit tool args show target badge; omitted default args stay uncluttered (null).
  assert.deepEqual(toolExecutionTarget({ name: "bash", arguments: { command: "dir", target: "client" } }), { side: "client", label: "本机" });
  assert.deepEqual(toolExecutionTarget({ name: "read", arguments: { path: "/app/a.ts", target: "cloud" } }), { side: "cloud", label: "云端" });
  assert.equal(toolExecutionTarget({ name: "read", arguments: { path: "/app/a.ts" } }), null);

  // Phase receipts expose executionTarget + clientName from JSON payload.
  assert.deepEqual(
    toolExecutionTarget({ name: "code_agent", text: JSON.stringify({ status: "completed", executionTarget: "client", clientName: "Office Win" }) }),
    { side: "client", label: "本机·Office Win" },
  );
  assert.deepEqual(
    toolExecutionTarget({ name: "code_agent", text: JSON.stringify({ status: "completed", executionTarget: "cloud" }) }),
    { side: "cloud", label: "云端" },
  );
});
