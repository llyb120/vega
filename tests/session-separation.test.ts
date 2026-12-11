import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, toNodeListener } from "h3";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import { resolveModel } from "../server/core/config";
import { initialize } from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";

test("ordinary conversations do not depend on employee state, schedule or task runtime; explicit delegation stays independent", async () => {
  const store = await Store.open(":memory:"),
    engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  const config = {
    scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
    model: "p/m",
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://fixture.test/v1",
        models: { m: { supportsImages: true } },
      },
    },
  };
  await store.put("config", config);
  const session = await store.newSession({ title: "ordinary" }),
    taskSession = await store.newSession({
          title: "employee",
          taskId: "existing-task",
        });
  const tools = await Tools.create(engine, session, config, new AbortController().signal, () => {}),
    model = resolveModel(config),
    originalState = engine.employee.state.bind(engine.employee),
    events: any[] = [];
  engine.events.on("event", (event) => events.push(event));
  engine.providers.chat = async (_model, _system, history) => {
    const text = JSON.stringify(history);
    if (!text.includes("separate worker input"))
      assert(!text.includes("[热心市民任务"), "ordinary session history must not include employee task rules");
    return { role: "assistant", text: "ordinary reply" };
  };
  try {
    engine.employee.state = () => {
      throw Error("Employee storage is temporarily unavailable");
    };
    await engine.run(session.id, {
      role: "user",
      text: "just a normal conversation",
    });
    assert.equal((await store.messages(session.id)).at(-1)?.text, "ordinary reply");
    assert(!(await store.session(session.id)).taskId);
    assert(
      events
        .filter((event) => event.session === session.id)
        .every((event) => !event.taskId),
    );
    const rules = await tools.rules(model);
    assert(rules.includes("普通会话"));
    assert(rules.includes("不受热心市民的启用状态或工作时间限制"));
    const normal = await tools.definitions(model);
    assert(normal.some(tool => tool.name === "browser_agent"));
    assert(!normal.some(tool => tool.name === "browser_act"), "only the browser specialist can act on pages");
    assert(!(await tools.definitions(model)).some((tool) => tool.name.startsWith("vault_")), "a plain session belongs to no employee and has no vault");
    assert(!rules.includes("[密码本]"));
    const readOnlyTools = await Tools.create(engine, await store.newSession({ title: "readonly", readOnly: true }), config, new AbortController().signal, () => {});
    assert(
      !(await readOnlyTools.definitions(model)).some((tool) => tool.name.startsWith("vault_")),
    );
    engine.employee.state = originalState;
    const delegated = await tools.execute(
      {
        id: "delegate",
        name: "employee_task_create",
        arguments: {
          instructions: "explicitly delegated independent task",
        },
      },
      model,
    );
    assert(
      (await engine.employee
                .state())
        .tasks.some((task) => task.id === delegated.value.id),
    );
    assert(!(await store.session(session.id)).taskId);
    assert.equal((await store.messages(session.id)).length, 2);
    assert.equal((await store.messages(taskSession.id)).length, 0);
    await assert.rejects(async () => await store.stage(taskSession.id));
    await assert.rejects(async () => await store.fork(taskSession.id));
    const stage = await store.stage(session.id);
    assert(!stage.taskId);
    assert.equal(stage.stageSource, session.id);
    assert(!(await store.fork(session.id)).taskId);
    const taskTools = await Tools.create(engine, taskSession, config, new AbortController().signal, () => {});
    assert(
      !(await taskTools.definitions(model)).some((tool) => ["vault_request", "vault_send"].includes(tool.name)), // tools removed with remote relay
    );
    await engine.run(taskSession.id, {
      role: "user",
      text: "separate worker input",
    });
    assert(
      ((await store.session(taskSession.id)).frozenSystem || "").includes("[热心市民任务] 当前会话用于执行任务"),
    );
    assert(
      events
        .filter((event) => event.session === taskSession.id)
        .every((event) => event.taskId === "existing-task"),
    );
  } finally {
    engine.employee.state = originalState;
    await engine.close();
    await store.close();
  }
});

test("legacy persisted agentChild session stays filtered from bootstrap and remains read-only on API routes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-legacy-agent-child-"));
  const dbPath = join(dir, "vega.sqlite");
  const token = randomBytes(16).toString("hex");

  const seed = await Store.open(dbPath);
  await seed.put("models.dev", { at: Date.now(), data: {} });
  await seed.close();

  const savedEnv = {
    VEGA_DB: process.env.VEGA_DB,
    VEGA_TOKEN: process.env.VEGA_TOKEN,
    VEGA_CHROMIUM_EXTERNAL: process.env.VEGA_CHROMIUM_EXTERNAL,
    VEGA_PUBLIC_URL: process.env.VEGA_PUBLIC_URL,
  };
  process.env.VEGA_DB = dbPath;
  process.env.VEGA_TOKEN = token;
  process.env.VEGA_CHROMIUM_EXTERNAL = "1";
  delete process.env.VEGA_PUBLIC_URL;

  const application = await initialize("", "");
  const h3App = createApp();
  h3App.use(authMiddleware);
  h3App.use("/api", apiHandler);
  const server = createServer(toNodeListener(h3App));
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((yes) => server.close(() => yes()));
    application.eventsSocket.closeAll();
    application.clientSockets.closeAll();
    await application.browserLive.close();
    await application.headless.close();
    await application.engine.close();
    await application.store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const setupRes = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ setupToken: token, username: "admin", password: "legacy-agent-child-password-123" }),
  });
  assert.equal(setupRes.status, 200);
  const cookie = setupRes.headers.get("set-cookie")!.split(";")[0];
  const setupBody = (await setupRes.json()) as any;
  const adminId = setupBody.user.id as string;
  const csrf = setupBody.csrfToken as string;
  const headers = { "Content-Type": "application/json", Cookie: cookie, "X-CSRF-Token": csrf, Origin: base };

  const normalSession = await application.store.newSession({
    title: "ordinary-chat",
    ownerId: adminId,
    readOnly: false,
  });
  const retiredStage = await fetch(`${base}/api/sessions/${normalSession.id}/stage`, {method:"POST", headers, body:"{}"});
  assert.equal(retiredStage.status, 404);
  assert.deepEqual(await application.store.sessionsByStageSource(normalSession.id), []);
  const legacyChild = await application.store.newSession({
    title: "[分身] legacy",
    ownerId: adminId,
    readOnly: false,
    agentChild: true,
  } as any);

  // 1. Plain bootstrap excludes legacy agentChild sessions while keeping ordinary sessions.
  const bootRes = await fetch(`${base}/api/bootstrap`, { headers: { Cookie: cookie } });
  assert.equal(bootRes.status, 200);
  const bootBody = (await bootRes.json()) as any;
  assert.equal(bootBody.sessions.some((s: any) => s.id === normalSession.id), true);
  assert.equal(bootBody.sessions.some((s: any) => s.id === legacyChild.id), false, "legacy agentChild session must be filtered from bootstrap");

  // 2. Direct session lookup marks legacy agentChild non-writable.
  const getRes = await fetch(`${base}/api/sessions/${legacyChild.id}`, { headers: { Cookie: cookie } });
  assert.equal(getRes.status, 200);
  const getBody = (await getRes.json()) as any;
  assert.equal(getBody.canWrite, false, "legacy agentChild session must report canWrite: false");

  // 3. POST /messages and POST /steer reject writes to legacy agentChild sessions.
  for (const action of ["messages", "steer"]) {
    const res = await fetch(`${base}/api/sessions/${legacyChild.id}/${action}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "should be rejected" }),
    });
    assert.equal(res.status, 400, `POST /sessions/:id/${action} must reject legacy agentChild`);
    const errText = await res.text();
    assert.match(errText, /只读|不能继续发消息/);
  }
});
