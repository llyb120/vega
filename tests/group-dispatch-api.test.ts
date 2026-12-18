import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, toNodeListener } from "h3";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { HeadlessBrowser } from "../server/core/headless";
import { Catalog } from "../server/core/catalog";
import { initialize, createShutdownLifecycle } from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import { sleep } from "../server/core/util";
import { NARRATOR_SYSTEM } from "../server/core/narrator";

test("HTTP group messages: use authenticated sender, ignore forged authority and replay only identical requests", async t => {
  const dir = await mkdtemp(join(tmpdir(), "vega-room-http-"));
  const app = createApp().use(authMiddleware).use("/api", apiHandler);
  const server = createServer(toNodeListener(app));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const setupToken = "fictional-fixture-token";
  const env = {
    DB_TYPE: "sqlite", VEGA_DB: join(dir, "test.db"), VEGA_TOKEN: setupToken, VEGA_WORKSPACE_ROOT: dir,
    VEGA_PUBLIC_URL: origin, VEGA_CLOUD_ISOLATION: "0",
  };
  const previous = new Map(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  let shutdown: (() => Promise<void>) | undefined;
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await shutdown?.();
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(dir, { recursive: true, force: true });
  });
  t.mock.method(Catalog.prototype, "modelMetadata", async () => ({ data: {}, at: Date.now() }));
  t.mock.method(ChromeBridge.prototype, "start", async () => {});
  t.mock.method(HeadlessBrowser.prototype, "start", async () => {});
  const instance = await initialize("", "");
  const { engine, store } = instance;
  engine.employee.closed = true;
  shutdown = createShutdownLifecycle(instance, { disabled: true }).closeAll;
  await store.put("config", { scenes: { lightweight: ["fixture/model"] }, provider: { fixture: {
    api: "openai-completions", baseURL: origin, models: { model: { limit: { context: 128000, output: 8192 } } },
  } } });
  let headers: Record<string, string> = { Origin: origin, "Content-Type": "application/json" };
  const post = async (path: string, body: object, expected = 200) => {
    const result = await fetch(origin + "/api" + path, { method: "POST", headers, body: JSON.stringify(body) });
    const json = await result.json() as any;
    assert.equal(result.status, expected, JSON.stringify(json));
    if (path === "/auth/setup") headers = { ...headers, Cookie: result.headers.get("set-cookie")!.split(";")[0], "X-CSRF-Token": json.csrfToken };
    return json;
  };
  const { user } = await post("/auth/setup", { setupToken, username: "demo", password: "fixture-password-0123" });
  const bot = await post("/employees", { name: "山茶", cwd: dir });
  const room = await post("/groups", { name: "演示群", employees: [bot.id] });
  const path = "/groups/" + room.id + "/messages";
  const replies = ["知悉", "已接收"];
  let attempted = false;
  engine.providers.chat = async (_model, system) => {
    assert.notEqual(system, NARRATOR_SYSTEM);
    attempted = !attempted;
    return attempted ? { role: "assistant", calls: [{ id: "create", name: "employee_task_create", arguments: { instructions: "核对样例" } }] }
      : { role: "assistant", text: replies.shift() };
  };
  const waitFor = async (text: string) => {
    const session = (await engine.groups.get(room.id))!.session;
    for (let i = 0; i < 500; i++) {
      if ((await store.lastMessage(session))?.text === text && !engine.active.size) return;
      await sleep(10);
    }
    assert.fail("Missing group reply " + text);
  };
  await post(path, { text: "@山茶 仅通知", newTask: true, groupEvent: "delegation", group: { byOwner: true }, delegation: { targetId: bot.id, requestSeq: 1 } });
  await waitFor("知悉");
  assert.equal((await store.employeeGroupTasks(room.id)).length, 0);
  const payload = { text: "@山茶 请核对样例", clientMessageId: "unique-request-12345678", actorId: "forged" };
  const [one, retry] = await Promise.all([post(path, payload), post(path, payload)]);
  assert.equal(one.seq, retry.seq);
  await waitFor("已接收");
  await post(path, { ...payload, text: "@山茶 请检查别的内容" }, 409);
  const tasks = await store.employeeGroupTasks(room.id);
  assert.equal(tasks.length, 1);
  const task = JSON.parse(tasks[0].data);
  assert.equal(task.group.requester.id, user.id);
  assert.deepEqual(task.group.sourceSeqs, [one.seq]);
});
