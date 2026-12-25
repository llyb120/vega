import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { Store } from "../server/core/store";
import { sleep, Redactor } from "../server/core/util";
import { archiveAuditInput } from "../server/core/audit-input-archive";
type Login = { cookie: string; csrf: string; id: string };
/**
 * 读一条 text/event-stream：按空行切帧，丢掉 `:` 开头的注释行（心跳），把每个 `data: ` 后的 JSON 交给 onMessage。
 * 跨 chunk 拆开的帧留在 pending 里等下一块；onMessage 返回 true 表示读够了，立刻取消读流。
 * 浏览器端同一份逻辑在 web/src/sse-socket.js，测试不共享模块，各自内联。
 */
async function readEvents(
  response: Response,
  onMessage: (value: any) => boolean | void,
  signal?: AbortSignal,
) {
  const reader = response.body!.getReader(),
    decoder = new TextDecoder();
  const cancel = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  let pending = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      pending = (pending + decoder.decode(value, { stream: true })).replace(
        /\r\n/g,
        "\n",
      );
      for (let cut; (cut = pending.indexOf("\n\n")) >= 0; ) {
        const block = pending.slice(0, cut);
        pending = pending.slice(cut + 2);
        const data = block
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n");
        if (data && onMessage(JSON.parse(data)) === true) return;
      }
    }
  } catch (error) {
    // 收尾时自己取消读流不算失败；真正的断流由调用方按 ended/closed 判断。
    if (!signal?.aborted) throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
  }
}
test(
  "deployed website login/RBAC: cookie,CSRF,private sessions,SSE stream revocation and no token bypass",
  { timeout: 60000, skip: process.env.VEGA_TEST_DEPLOYED !== "1" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "vega-web-auth-")),
      db = join(dir, "auth.db"),
      token = randomBytes(32).toString("base64url");
    const seeded = await Store.open(db),
      legacy = await seeded.newSession({ title: "legacy admin-only", cwd: dir }),
      employeeSession = await seeded.newSession({
              title: "employee-owned history",
              cwd: dir,
              taskId: "employee-test-task",
            }),
      secretBlob = await seeded.blob(
              "image/png",
              Buffer.from("secret-image-fixture"),
            );
    const exportId = "00000000000-00000001-00000000-0000-4000-8000-000000000001";
    await seeded.save("flow-call:" + employeeSession.id, exportId, { id:exportId, role:"audit", at:1, anchor:1, status:"returned" });
    await seeded.save("flow-audit:" + employeeSession.id, exportId, { id:exportId, role:"audit", mode:"review",
      input:"fixture requirement", reply:"fixture conclusion", thinking:"must-not-export-fixture-thinking", adminError:"must-not-export-admin-details" });
    const archiveFixture = "归档正文。".repeat(12000);
    assert.ok(await archiveAuditInput(seeded,employeeSession.id,exportId,archiveFixture,
      [{role:"assistant",text:"READ M4",thinking:"must-not-export-reasoning"},
       {role:"user",text:"Authorization: Bearer must-not-export-credential"}], "继续复核", new Redactor()));
    const privateArchiveRoot=await seeded.newSession({ cwd:dir, taskId:"private-fixture", botUserId:"private-fixture-user" });
    await seeded.save("flow-call:"+privateArchiveRoot.id,exportId,{id:exportId,role:"audit",at:1,anchor:1,status:"returned"});
    assert.ok(await archiveAuditInput(seeded,privateArchiveRoot.id,exportId,"private-fixture-body",[],undefined,new Redactor()));
    // Keep this synthetic HTTP fixture offline. Discovery enriches from the public
    // models.dev catalog if its stored metadata is stale. A fresh fixture cache
    // leaves discovery dependent solely on the loopback provider defined below.
    await seeded.put("models.dev", { at: Date.now(), data: { fixture: { models: {} } } });
    await seeded.close();
    let thinkingRequests = 0, triggerRequests = 0;
    const mock = createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/models") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            data: [
              {
                id: "fixture-text",
                name: "Fixture Text",
                context_length: 128000,
                max_output_tokens: 8192,
              },
              {
                id: "fixture-vision",
                name: "Fixture Vision",
                context_length: 200000,
                max_output_tokens: 8192,
                architecture: { input_modalities: ["text", "image"] },
                reasoning_options: [
                  { type: "effort", values: ["low", "high"] },
                ],
              },
            ],
          }),
        );
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      if (
        Buffer.concat(chunks)
          .toString()
          .includes("keep-running-after-web-access-revoked")
      )
        await sleep(1000);
      const payload = JSON.parse(Buffer.concat(chunks).toString());
      if (payload.tools?.some((tool: any) => tool.function?.name === "compile_duty_trigger")) {
        triggerRequests++;
        const condition = JSON.parse(payload.messages.at(-1).content).condition;
        const rule = condition.includes("unsupported-event-fixture") ? { mode: "unsupported", reason: "没有外部事件源，请明确检查频率" } : condition.includes("每天") ? { mode: "daily", times: ["23:59"] } : { mode: "manual" };
        res.setHeader("Content-Type", "text/event-stream");
        res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "duty-rule", type: "function", function: { name: "compile_duty_trigger", arguments: JSON.stringify(rule) } }] }, finish_reason: "tool_calls" }] }) + "\n\ndata: [DONE]\n\n");
        return;
      }
      // The engine appends a task index and retry hints as user-role messages.
      // Match the numbered human input so those hints cannot mask the fixture.
      const userAt = payload.messages?.findLastIndex((message: any) => message.role === "user" &&
        typeof message.content === "string" && /^\[m\d+\] /.test(message.content)) ?? -1;
      const content = payload.messages?.[userAt]?.content;
      const memory = typeof content === "string" ? content.match(/team-memory-fixture-(?:admin|member)/)?.[0] : undefined;
      const memoryCall = memory && !payload.messages.slice(userAt + 1).some((message: any) => message.role === "tool");
      const thinkingOnly = typeof content === "string" && content.includes("thinking-only-chat-fixture");
      if (thinkingOnly) thinkingRequests++;
      res.setHeader("Content-Type", "text/event-stream");
      res.end(
        "data: " +
          JSON.stringify({
            choices: [
              {
                index: 0,
                delta: thinkingOnly ? { reasoning_content: "I need to respond, but no answer was generated" } : memoryCall ? { tool_calls: [{ index: 0, id: "memory-fixture", type: "function", function: { name: "memory_propose", arguments: JSON.stringify({ claim: memory, memoryKind: "convention" }) } }] } : { content: "private session response" },
                finish_reason: memoryCall ? "tool_calls" : "stop",
              },
            ],
          }) +
          "\n\ndata: [DONE]\n\n",
      );
    });
    await new Promise<void>((yes) => mock.listen(0, "127.0.0.1", yes));
    const reserve = createServer();
    await new Promise<void>((yes) => reserve.listen(0, "127.0.0.1", yes));
    const port = (reserve.address() as any).port;
    await new Promise<void>((yes) => reserve.close(() => yes()));
    const base = `http://127.0.0.1:${port}`,
      child = spawn(process.execPath, [resolve(".output/server/index.mjs")], {
        env: {
          ...process.env,
          NITRO_HOST: "127.0.0.1",
          NITRO_PORT: String(port),
          VEGA_TOKEN: token,
          VEGA_DB: db,
          VEGA_SKILL_CACHE: join(dir, "skills"),
          VEGA_CHROMIUM_EXTERNAL: "1",
          // 实时通道是 SSE：服务端按 VEGA_PUBLIC_URL 校验下行流的 Origin（没配就没有可信来源）。
          VEGA_PUBLIC_URL: base,
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    let logs = "";
    child.stdout!.on("data", (c) => (logs += c));
    child.stderr!.on("data", (c) => (logs += c));
    // 每条实时通道是一条 SSE 读流；收尾时统一断开（原来是关掉 WebSocket）。
    const streams: AbortController[] = [];
    const req = async (
      path: string,
      method = "GET",
      data?: any,
      login?: Login,
      extra: Record<string, string> = {},
    ) => {
      const r = await fetch(base + "/api" + path, {
        signal: AbortSignal.timeout(10000),
        method,
        headers: {
          ...(data ? { "Content-Type": "application/json" } : {}),
          ...(login
            ? { Cookie: login.cookie, "X-CSRF-Token": login.csrf }
            : {}),
          ...extra,
        },
        body: data ? JSON.stringify(data) : undefined,
      }).catch(error => { throw new Error(`Fixture HTTP ${method} ${path} failed: ${error?.message || error}`); });
      const value = await r.json();
      return { r, value };
    };
    const ok = async (
      path: string,
      method = "GET",
      data?: any,
      login?: Login,
    ) => {
      const out = await req(path, method, data, login);
      assert(out.r.ok, JSON.stringify(out.value));
      return out.value;
    };
    const sign = async (name: string, password: string): Promise<Login> => {
      const out = await req("/auth/login", "POST", {
        username: name,
        password,
      });
      assert.equal(out.r.status, 200, JSON.stringify(out.value));
      const cookie = out.r.headers.get("set-cookie")!;
      assert(cookie.includes("HttpOnly") && /SameSite=Strict/i.test(cookie));
      assert(!out.value.token);
      return {
        cookie: cookie.split(";")[0],
        csrf: out.value.csrfToken,
        id: out.value.user.id,
      };
    };
    const openStream = async (login: Login) => {
      const { ticket } = await ok("/events", "POST", {}, login),
        controller = new AbortController(),
        response = await fetch(base + "/api/events?ticket=" + ticket, {
          headers: {
            Cookie: login.cookie,
            Origin: base,
            Accept: "text/event-stream",
          },
          signal: controller.signal,
        });
      streams.push(controller);
      if (response.status !== 200)
        throw Error(
          "events stream " + response.status + " " + (await response.text()),
        );
      assert.match(
        response.headers.get("content-type") || "",
        /^text\/event-stream/,
      );
      let text = "",
        ended = false,
        closed: number | undefined;
      // 下行是 SSE：服务端结束时先发 closed 帧再断流，没有 WebSocket 可开。
      const done = readEvents(
        response,
        (value) => {
          text += JSON.stringify(value);
          if (value?.type === "closed") closed = value.code;
        },
        controller.signal,
      ).finally(() => {
        ended = true;
      });
      for (let i = 0; i < 100 && !text.includes('"ready"'); i++)
        await sleep(10);
      assert(text.includes('"ready"'));
      return {
        get text() {
          return text;
        },
        get ended() {
          return ended;
        },
        get closed() {
          return closed;
        },
        done,
      };
    };
    try {
      let ready = false;
      for (let n = 0; n < 120; n++) {
        if (child.exitCode !== null) throw Error(logs);
        try {
          const r = await fetch(base + "/api/health", {
            headers: { Authorization: "Bearer " + token },
            signal: AbortSignal.timeout(1000),
          });
          await r.text();
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {}
        await sleep(50);
      }
      assert(ready, logs);
      assert.equal((await req("/auth/me")).value.setupRequired, true);
      assert.equal(
        (
          await req("/bootstrap", "GET", undefined, undefined, {
            Authorization: "Bearer " + token,
          })
        ).r.status,
        401,
        "Setup token must not bypass website login",
      );
      assert.equal(
        (
          await req("/auth/setup", "POST", {
            setupToken: "wrong",
            username: "admin",
            password: "valid-admin-fixture-password",
          })
        ).r.status,
        401,
      );
      const setup = await req("/auth/setup", "POST", {
        setupToken: token,
        username: "admin",
        password: "valid-admin-fixture-password",
      });
      assert.equal(setup.r.status, 200, JSON.stringify(setup.value));
      const admin: Login = {
        cookie: setup.r.headers.get("set-cookie")!.split(";")[0],
        csrf: setup.value.csrfToken,
        id: setup.value.user.id,
      };
      const normalBoot = await ok("/bootstrap", "GET", undefined, admin);
      assert(
        normalBoot.sessions.some((session: any) => session.id === legacy.id),
      );
      assert(
        !normalBoot.sessions.some(
          (session: any) => session.id === employeeSession.id,
        ),
      );
      const employeeRecord = await ok(
        "/sessions/" + employeeSession.id,
        "GET",
        undefined,
        admin,
      );
      assert.equal(employeeRecord.session.taskId, "employee-test-task");
      assert.equal(employeeRecord.canWrite, false);
      for (const action of ["messages", "steer", "fork", "cancel"]) {
        assert.equal(
          (
            await req(
              "/sessions/" + employeeSession.id + "/" + action,
              "POST",
              { text: "must not run" },
              admin,
            )
          ).r.status,
          400,
          action + " must use employee controls",
        );
      }
      assert.equal(
        (
          await req(
            "/sessions/" + employeeSession.id + "/delete",
            "POST",
            {},
            admin,
          )
        ).r.status,
        400,
      );
      assert.equal(
        (
          await req("/auth/setup", "POST", {
            setupToken: token,
            username: "again",
            password: "valid-admin-fixture-password",
          })
        ).r.status,
        409,
      );
      assert.equal(
        (
          await req("/auth/login", "POST", {
            username: "admin",
            password: "wrong",
          })
        ).r.status,
        401,
      );
      const config = {
        model: "test/m",
        contextMode: "acp",
        // Every scene needs an explicit model; the default fallback was removed.
        scenes: { lightweight: ["test/m"], coding: ["test/m"] },
        provider: {
          test: {
            api: "openai-completions",
            baseURL: `http://127.0.0.1:${(mock.address() as any).port}`,
            apiKey: "never-show-config-secret",
            models: { m: { limit: { context: 128000, output: 8192 } } },
          },
        },
      };
      assert.equal(
        (await req("/config", "POST", config, { ...admin, csrf: "" })).r.status,
        403,
      );
      assert.equal(
        (
          await req("/config", "POST", config, admin, {
            Origin: "https://evil.test",
          })
        ).r.status,
        403,
      );
      assert.equal(
        (
          await req("/config", "POST", config, admin, {
            "Sec-Fetch-Site": "cross-site",
          })
        ).r.status,
        403,
      );
      assert.equal((await req("/config", "PUT", config, admin)).r.status, 405);
      await ok("/config", "POST", config, admin);
      const discovered = await ok(
        "/providers/discover",
        "POST",
        {
          id: "test",
          provider: {
            preset: "openai-compatible",
            api: "openai-completions",
            options: {
              baseURL: config.provider.test.baseURL,
              apiKey: "__stored_secret__",
            },
            models: {},
          },
        },
        admin,
      );
      assert(discovered.models["fixture-text"]);
      assert(
        discovered.models["fixture-vision"].modalities.input.includes("image"),
      );
      const retired = await req("/providers/login", "POST", { action: "start", source: "devin" }, admin);
      assert(retired.r.status >= 400);
      const runner1 = (
        await ok(
          "/users",
          "POST",
          {
            username: "runner-one",
            password: "valid-runner-one-password",
            role: "operator",
          },
          admin,
        )
      ).user;
      const runner2 = (
        await ok(
          "/users",
          "POST",
          {
            username: "runner-two",
            password: "valid-runner-two-password",
            role: "operator",
          },
          admin,
        )
      ).user;
      const viewer = (
        await ok(
          "/users",
          "POST",
          {
            username: "viewer-one",
            password: "valid-viewer-one-password",
            role: "viewer",
          },
          admin,
        )
      ).user;
      const a = await sign("runner-one", "valid-runner-one-password"),
        b = await sign("runner-two", "valid-runner-two-password"),
        v = await sign("viewer-one", "valid-viewer-one-password");
      const workerA = await ok("/employees", "POST", { name: "Alice worker", cwd: dir }, a);
      const workerB = await ok("/employees", "POST", { name: "Bob worker", cwd: dir }, b);
      assert.notEqual(workerA.id, workerB.id);
      assert.equal((await req("/employees/" + workerA.id, "GET", undefined, b)).r.status, 404);
      assert.equal((await req("/employees", "GET", undefined, v)).r.status, 200);
      assert.deepEqual((await ok("/employees", "GET", undefined, a)).map((employee: any) => employee.id), [workerA.id]);
      await t.test("sealed tasks are excluded from the sidebar's in-progress count", async () => {
        const workerPath = `/employees/${workerA.id}`;
        const { id } = await ok(workerPath, "POST", { action: "add", kind: "todo", text: "work to seal", nextCheckInMinutes: 60 }, a);
        const activeCount = async () => (await ok("/employees", "GET", undefined, a))[0].activeTasks;
        assert.equal(await activeCount(), 1);
        await ok(`${workerPath}/control`, "POST", { action: "seal", id, manual: true }, a);
        assert.equal((await ok(workerPath, "GET", undefined, a)).tasks[0].status, "sealed");
        assert.equal(await activeCount(), 0);
        await ok(`${workerPath}/control`, "POST", { action: "remove", id }, a);
      });
      // 群聊 over HTTP: operators create groups, invite users, bring only their own employees; viewers read only; non-members see nothing.
      const idOf = async (login: Login) => (await ok("/bootstrap", "GET", undefined, login)).user.id;
      const [idA, idB, idV] = [await idOf(a), await idOf(b), await idOf(v)];
      const room = await ok("/groups", "POST", { name: "HTTP 群", bulletin: "分工", users: [idB, idV], employees: [workerA.id] }, a);
      assert.equal((await req(`/groups/${room.id}/employees`, "POST", { employeeId: workerA.id }, b)).r.status, 400, "only your own employees");
      await ok(`/groups/${room.id}/employees`, "POST", { employeeId: workerB.id }, b);
      assert.equal((await ok(`/groups/${room.id}`, "GET", undefined, v)).employees.length, 2);
      const roomMessages = `/groups/${room.id}/messages`;
      assert.equal((await req(roomMessages, "POST", { text: "viewer cannot post" }, v)).r.status, 403);
      const roomSender = (await ok("/bootstrap", "GET", undefined, a)).user.username;
      const roomSource = await ok(roomMessages, "POST", { text: `@${roomSender} 这是要核对的版本` }, a);
      const roomReply = await ok(roomMessages, "POST", { text: `@${roomSender} 确认收到`, quoteSeq: roomSource.seq, quote: { text: "forged" } }, b);
      const roomHistory = await ok(roomMessages + "?limit=20&stepSummaries=1", "GET", undefined, v);
      const storedQuote = roomHistory.messages.find((m: any) => m.seq === roomReply.seq)?.quote;
      assert.deepEqual(storedQuote, { seq: roomSource.seq, role: "user", text: `@${roomSender} 这是要核对的版本`, author: { kind: "user", id: idA, name: roomSender } });
      assert.equal((await req(roomMessages, "POST", { text: "quote unavailable", quoteSeq: 99999 }, a)).r.status, 400);
      assert.equal((await req(roomMessages, "GET", undefined, admin)).r.status, 400);
      assert.equal((await req(`/groups/${room.id}`, "PATCH", { bulletin: "disallowed verb" }, a)).r.status, 405);
      assert.equal((await req(`/groups/${room.id}/update`, "POST", { bulletin: "not the creator" }, b)).r.status, 400);
      await ok(`/groups/${room.id}/update`, "POST", { bulletin: "更新后的分工" }, a);
      assert.equal((await ok(`/groups/${room.id}`, "GET", undefined, a)).bulletin, "更新后的分工");
      assert.equal((await req(`/groups/${room.id}`, "GET", undefined, admin)).r.status, 400, "administrators are not members either");
      assert((await ok("/groups/directory", "GET", undefined, b)).some((u: any) => u.id === idA));
      assert.equal((await req(`/employees/${workerA.id}/avatar`, "GET", undefined, b)).r.status, 404, "a group member may load the avatar route (no avatar uploaded yet)");
      assert.equal((await req(`/employees/${workerA.id}`, "GET", undefined, b)).r.status, 404, "but not the employee itself");
      assert.equal((await req(`/avatars/users/${idA}`, "GET", undefined, admin)).r.status, 404);
      await ok(`/groups/${room.id}/users/${idV}/delete`, "POST", {}, v);
      await ok(`/groups/${room.id}/users/${idB}/delete`, "POST", {}, b);
      assert.deepEqual((await ok(`/groups/${room.id}`, "GET", undefined, a)).employees.map((e: any) => e.id), [workerA.id], "bob's employee left with him");
      await ok(`/groups/${room.id}/delete`, "POST", {}, a);
      assert.deepEqual(await ok("/groups", "GET", undefined, a), []);
      // No team employees: an admin's employee is just that admin's own (others work with it only through a group chat).
      const team = await ok("/employees", "POST", { name: "Team worker", cwd: dir }, admin);
      const beforeDutyCalls = triggerRequests;
      for (const login of [a, b, v]) assert.equal((await req(`/employees/${team.id}`, "POST", { action: "add", kind: "duty", condition: "每天23:59", text: "两框职责" }, login)).r.status, login === v ? 403 : 404);
      assert.equal(triggerRequests, beforeDutyCalls, "unauthorized writes do not invoke the trigger interpreter");
      for (const login of [a, b, v]) assert.equal((await req(`/employees/${team.id}/reset?confirmed=true`, "POST", {}, login)).r.status, login === v ? 403 : 404, "only its owner (or an admin) may reset an employee");
      assert.equal((await req(`/employees/${workerA.id}/reset?confirmed=true`, "POST", {}, b)).r.status, 404);
      assert.equal((await req(`/employees/${workerA.id}/reset`, "POST", {}, a)).r.status, 400, "reset needs explicit confirmation");
      const dutyRejected = await req(`/employees/${team.id}`, "POST", { action: "add", kind: "duty", condition: "每天23:59", text: "两框职责内容" }, admin);
      assert.equal(dutyRejected.r.status, 400);
      assert.equal(triggerRequests, beforeDutyCalls, "duty writes do not invoke a trigger interpreter");
      const saved = await ok(`/employees/${team.id}`, "GET", undefined, admin);
      assert.equal(saved.duties, undefined);
      assert.equal(saved.deliveryReviewMode,"off");assert.equal(saved.deliveryReviewEnabled,false);
      assert.equal((await req(`/employees/${team.id}/control`,"POST",{action:"settings",deliveryReviewMode:"bad"},admin)).r.status,400);
      await ok(`/employees/${team.id}/control`,"POST",{action:"settings",deliveryReviewMode:"auto"},admin);
      let mode=await ok(`/employees/${team.id}`,"GET",undefined,admin);
      assert.equal(mode.deliveryReviewMode,"auto");assert.equal(mode.deliveryReviewEnabled,true);
      for(const other of [a,b,v])assert.ok([403,404].includes((await req(`/employees/${team.id}/control`,"POST",{action:"settings",deliveryReviewMode:"off"},other)).r.status));
      await ok(`/employees/${team.id}/control`,"POST",{action:"settings",deliveryReviewEnabled:true},admin);
      mode=await ok(`/employees/${team.id}`,"GET",undefined,admin);assert.equal(mode.deliveryReviewMode,"auto");
      await ok(`/employees/${team.id}/control`,"POST",{action:"settings",deliveryReviewMode:"off"},admin);

      await ok(`/employees/${team.id}/control`, "POST", { action: "settings", instruction: "先核对现有实现，不扩大授权" }, admin);
      assert.equal((await ok(`/employees/${team.id}`, "GET", undefined, admin)).instruction, "先核对现有实现，不扩大授权");
      const avatarData = (await sharp({ create: { width: 32, height: 24, channels: 3, background: "#5577bb" } }).png().toBuffer()).toString("base64");
      const customAvatar = await ok(`/employees/${workerA.id}/avatar`, "POST", { mime: "image/png", data: avatarData }, a);
      assert.match(customAvatar.avatar, /^avatar-/);
      const ownAvatar = await fetch(base + `/api/employees/${workerA.id}/avatar?v=${customAvatar.avatar}`, { headers: { Cookie: a.cookie } });
      assert.equal(ownAvatar.status, 200); assert.match(ownAvatar.headers.get("content-type")!, /image\/webp/);
      assert.equal((await sharp(Buffer.from(await ownAvatar.arrayBuffer())).metadata()).width, 512);
      assert.equal((await req(`/employees/${workerA.id}/avatar`, "GET", undefined, b)).r.status, 404);
      assert.equal((await req(`/blobs/${customAvatar.avatar}`, "GET", undefined, a)).r.status, 404, "custom avatars are not granted through an unrelated conversation");
      assert.equal((await req(`/employees/${workerA.id}/avatar`, "POST", { mime: "image/png", data: avatarData }, b)).r.status, 404);
      assert.equal((await req(`/employees/${team.id}/avatar`, "POST", { preset: "zodiac:leo" }, a)).r.status, 404);
      assert.equal((await req(`/employees/${team.id}/avatar`, "POST", { preset: "zodiac:leo" }, v)).r.status, 403);
      assert.equal((await req(`/employees/${workerA.id}/avatar`, "POST", { preset: "https://tracker.example/pixel" }, a)).r.status, 400);
      assert.equal((await ok(`/employees/${workerA.id}`, "GET", undefined, a)).avatar, customAvatar.avatar);
      // 保存 MCP 失败的原因必须送到前端：名称里被粘进整段 JSON 时，以前网页上只剩 "Server Error"。
      const longName = '{"url":"https://mcp.example.com/mcp","timeout":20000,"transportType":"streamable-http","headers":{"X-Keep-Links":"true"}}';
      const badMcp = await req(`/employees/${workerA.id}/mcp`, "POST", { mcp: { [longName]: { url: "https://mcp.example.com/mcp" } } }, a);
      assert.equal(badMcp.r.status, 400);
      assert.match(badMcp.value.statusMessage, /MCP 名称/);
      await ok(`/employees/${team.id}/avatar`, "POST", { mime: "image/png", data: avatarData }, admin);
      for (const login of [a, b, v]) {
        const image = await fetch(base + `/api/employees/${team.id}/avatar`, { headers: { Cookie: login.cookie } });
        assert.equal(image.status, 404, "only its owner sees an employee outside a shared group"); await image.arrayBuffer();
      }
      await ok(`/employees/${team.id}/avatar`, "POST", { preset: "zodiac:pisces" }, admin);
      assert.equal((await ok(`/employees/${team.id}`, "GET", undefined, admin)).avatar, "zodiac:pisces");
      const zodiacAsset = await fetch(base + "/avatars/zodiac/pisces.webp");
      assert.equal(zodiacAsset.status, 200); assert.match(zodiacAsset.headers.get("content-type")!, /image\/webp/); await zodiacAsset.arrayBuffer();
      for (const login of [a, b, v]) {
        assert(!(await ok("/employees", "GET", undefined, login)).some((employee: any) => employee.id === team.id));
        assert.equal((await req(`/employees/${team.id}`, "GET", undefined, login)).r.status, 404);
        assert.equal((await req(`/employees/${team.id}/delete?confirmed=true`, "POST", {}, login)).r.status, login === v ? 403 : 404);
      }
      const teamChat = await ok(`/employees/${team.id}/chat`, "GET", undefined, admin);
      await t.test("administrators can inspect another user's sessions only through the read-only debug route", async () => {
        const chatPath = `/employees/${workerA.id}/chat`;
        const { session: foreignSession } = await ok(chatPath, "GET", undefined, a);
        const detail = `/debug/sessions/${foreignSession.id}`;
        const history = await Store.open(db);
        let phaseId: string;
        try {
          const root = await history.session(employeeSession.id);
          const link = { cwd: dir, taskId: root.taskId, ownerId: root.ownerId, employeeId: root.employeeId,
            phaseParent: root.id, stageSource: root.id, phaseRole: "planner" as const };
          const phase = await history.phaseStage(root, "planner", "planner", "synthetic/test-model", 1, "fixture-planner");
          phaseId = phase.id;
          await history.append(phase.id, {role: "user", text: "same-scope child fixture"});
          const foreignPhase = await history.newSession({...link, botUserId: "another-viewer"});
          await history.append(foreignPhase.id, {role: "user", text: "must-not-export-foreign-child"});
          const missingId = "00000000000-00000002-00000000-0000-4000-8000-000000000002";
          await history.save("flow-call:" + root.id, missingId, {id:missingId, role:"audit", at:2, anchor:2, status:"returned"});
          await history.append(foreignSession.id, { role: "user", text: "Alice's private debug fixture" });
          await history.append(foreignSession.id, { role: "tool", name: "fixture", text: "stored tool output" });
        } finally {
          await history.close();
        }
        assert.equal((await req(detail)).r.status, 401);
        for (const login of [a, b, v]) {
          assert.equal((await req("/debug/sessions", "GET", undefined, login)).r.status, 403);
          assert.equal((await req(detail, "GET", undefined, login)).r.status, 403);
        }
        const list = await ok("/debug/sessions", "GET", undefined, admin);
        assert(list.some((session: any) => session.id === teamChat.session.id && session.kind === "chat" && session.employeeName === "Team worker"));
        assert(list.some((session: any) => session.id === employeeSession.id && session.taskId === "employee-test-task"));
        const foreign = list.find((session: any) => session.id === foreignSession.id);
        assert(foreign, "another user's chat is listed");
        assert.deepEqual([foreign.kind, foreign.employeeName, foreign.ownerId, foreign.ownerName], ["chat", workerA.name, a.id, "runner-one"]);
        const first = await req(detail + "?limit=1", "GET", undefined, admin);
        assert.equal(first.r.status, 200);
        assert.equal(first.r.headers.get("cache-control"), "no-store");
        assert.equal(first.value.canWrite, false);
        assert.equal(first.value.session.id, foreignSession.id);
        assert.equal(first.value.hasMore, true);
        assert.deepEqual(first.value.messages.map((m: any) => m.text), ["stored tool output"]);
        const older = await ok(detail + "?before=2&limit=1", "GET", undefined, admin);
        const newer = await ok(detail + "?after=1", "GET", undefined, admin);
        const full = await ok(detail, "GET", undefined, admin);
        assert.deepEqual(newer.messages, first.value.messages);
        assert.deepEqual(full.messages, [...older.messages, ...first.value.messages]);
        assert.equal(older.messages[0].text, "Alice's private debug fixture");
        assert.equal((await req(`/debug/sessions/${legacy.id}`, "GET", undefined, admin)).r.status, 404, "ordinary sessions stay outside employee debugging");
        assert.equal((await req("/debug/sessions/missing", "GET", undefined, admin)).r.status, 404);
        const exportHead = await fetch(base + "/api" + detail + "/export", {
          method: "HEAD",
          headers: { Cookie: admin.cookie, "X-CSRF-Token": admin.csrf },
        });
        assert.equal(exportHead.status, 405);
        await exportHead.arrayBuffer();
        assert.equal((await ok(detail + "/export?check=1", "GET", undefined, admin)).ok, true);
        const route = "/debug/sessions/" + employeeSession.id + "/export";
        const combinedRoute = route + "?diagnostics=include", diagRoute = route + "?diagnostics=1";
        for (const mode of ["1", "include"]) {
          for (const suffix of ["", "&check=1"]) {
            const query = "?diagnostics=" + mode + suffix;
            assert.equal((await req(route + query)).r.status, 401);
            assert.equal((await req(route + query,"GET",undefined,a)).r.status, 403);
            assert.equal((await req("/debug/sessions/" + legacy.id + "/export" + query,"GET",undefined,admin)).r.status, 404);
          }
        }
        assert.deepEqual(await ok(combinedRoute + "&check=1", "GET", undefined, admin), {ok:true});
        assert.deepEqual(await ok(diagRoute + "&check=1", "GET", undefined, admin), {ok:true});
        const diag = await req(diagRoute, "GET", undefined, admin);
        assert.equal(diag.r.status, 200);
        assert.match(diag.r.headers.get("content-disposition")!, /vega-experts-/);
        assert.equal(diag.value.calls.find((c: any) => c.callId === exportId).detail.reply.text, "fixture conclusion");
        assert.ok(diag.value.calls.some((c: any) => c.detail.reason === "no_exact_call_record"));
        const archivePath="/debug/sessions/"+employeeSession.id+"?flowCall="+exportId+"&auditInput=";
        const archived=await req(archivePath+"manifest","GET",undefined,admin);
        assert.equal(archived.r.status,200); assert.equal(archived.r.headers.get("cache-control"),"no-store");
        assert.equal(archived.value.state,"recorded");
        assert.equal(archived.value.components[2].originalChars,archiveFixture.length);
        assert.ok(archived.value.components[2].pages>=3);
        let archiveText="";
        for(let page=0;page<archived.value.components[2].pages;page++){
          archiveText+=(await ok(archivePath+"chunk&component=2&page="+page,"GET",undefined,admin)).text;
        }
        assert.equal(archiveText,archiveFixture);
        assert.equal((await req(archivePath+"manifest")).r.status,401);
        for(const login of [a,b,v]) assert.equal((await req(archivePath+"chunk&component=2&page=0","GET",undefined,login)).r.status,403);
        assert.equal((await req(archivePath+"chunk&component=2&page=-1","GET",undefined,admin)).r.status,400);
        assert.equal((await req(archivePath+"chunk&component=1&page=0","GET",undefined,admin)).r.status,404);
        assert.equal((await req(archivePath+"chunk&component=2&page=999","GET",undefined,admin)).r.status,404);
        assert.equal((await req("/debug/sessions/"+privateArchiveRoot.id+"?flowCall="+exportId+"&auditInput=manifest","GET",undefined,admin)).r.status,404);
        assert.equal((await req("/debug/sessions/"+phaseId+"?flowCall="+exportId+"&auditInput=manifest","GET",undefined,admin)).r.status,404);
        const archiveExport=diag.value.calls.find((c:any)=>c.callId===exportId).detail.archive;
        assert.equal(archiveExport.content.filter((x:any)=>x.component===2).map((x:any)=>x.text).join(""),archiveFixture);

        const {r: download, value: combined} = await req(combinedRoute, "GET", undefined, admin);
        assert.equal(download.status, 200);
        assert.match(download.headers.get("content-disposition")!, /vega-session-/);
        assert.equal(combined.phaseTranscripts[phaseId][0].text, "same-scope child fixture");
        assert.doesNotMatch(JSON.stringify(combined), /must-not-export/);
        const {expertDiagnostics, exportedAt, ...originalFields} = combined;
        assert.deepEqual(expertDiagnostics, diag.value);
        const ordinary = await ok(route, "GET", undefined, admin);
        assert.ok(ordinary.session && Array.isArray(ordinary.messages));
        assert.deepEqual(originalFields, (({exportedAt, ...rest}) => rest)(ordinary));
        const childRoute = "/debug/sessions/" + phaseId + "/export";
        const child = await ok(childRoute + "?diagnostics=include", "GET", undefined, admin);
        assert.equal(child.session.id, phaseId);
        assert.equal(child.expertDiagnostics, undefined);
        assert.equal((await req(childRoute + "?diagnostics=1", "GET", undefined, admin)).r.status, 404);
        assert.equal((await req(detail + "/delete", "POST", {}, admin)).r.status, 404);
        assert.equal((await req(detail + "/messages", "POST", { text: "must not run" }, admin)).r.status, 404);
        assert.equal((await req(`/sessions/${foreignSession.id}/delete`, "POST", {}, admin)).r.status, 404);
        assert.equal((await req(`/sessions/${foreignSession.id}`, "GET", undefined, admin)).r.status, 404);
        assert.equal((await req(`/sessions/${foreignSession.id}`, "GET", undefined, b)).r.status, 404);
        assert.equal((await ok(`/sessions/${foreignSession.id}`, "GET", undefined, a)).session.id, foreignSession.id);

        // Read-only admin debug media routes serve employee/task/group images & blobs while keeping other users' private sessions/views out of scope.
        const foreignGroup = await ok("/groups", "POST", { name: "Alice private group", users: [b.id], employees: [workerA.id] }, a);
        const privateUserSession = await ok("/sessions", "POST", { title: "Alice private ordinary session" }, a);
        const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=", "base64");
        let empShotUrl = "", empJsonUrl = "", groupImgUrl = "", privImgUrl = "", empBlobId = "", privBlobId = "";
        const mediaStore = await Store.open(db);
        try {
          const empSessObj = await mediaStore.session(foreignSession.id);
          const groupObj = (await mediaStore.object<{ session: string }>("group", foreignGroup.id))!;
          const groupSessObj = await mediaStore.session(groupObj.session);
          const privSessObj = await mediaStore.session(privateUserSession.id);
          empShotUrl = mediaStore.files.url(await mediaStore.files.write(empSessObj, "ui-cap-debug.png", pngBytes));
          empJsonUrl = mediaStore.files.url(await mediaStore.files.write(empSessObj, "internal-tool.json", '{"secret":true}'));
          groupImgUrl = mediaStore.files.url(await mediaStore.files.write(groupSessObj, "attachments/att-debug/image.png", pngBytes));
          privImgUrl = mediaStore.files.url(await mediaStore.files.write(privSessObj, "attachments/att-priv/image.png", pngBytes));
          empBlobId = await mediaStore.blob("image/png", pngBytes);
          await mediaStore.grantBlob(empBlobId, foreignSession.id);
          privBlobId = await mediaStore.blob("image/png", pngBytes);
          await mediaStore.grantBlob(privBlobId, privateUserSession.id);
        } finally {
          await mediaStore.close();
        }
        const toDebugPath = (url: string) => "/debug" + url.slice("/api".length);
        // Normal /api/files and /api/blobs routes still deny admin on another user's employee/group.
        assert.equal((await req(empShotUrl.slice("/api".length), "GET", undefined, admin)).r.status, 404);
        assert.equal((await req(groupImgUrl.slice("/api".length), "GET", undefined, admin)).r.status, 404);
        assert.equal((await req(`/blobs/${empBlobId}`, "GET", undefined, admin)).r.status, 404);
        // Non-admin owners and group members must be able to load their own /api/files attachments, while unauthorized users get 404.
        for (const [login, url] of [
          [a, empShotUrl],
          [a, groupImgUrl],
          [a, privImgUrl],
          [b, groupImgUrl],
        ] as const) {
          const res = await fetch(base + url, { headers: { Cookie: login.cookie } });
          assert.equal(res.status, 200, `${login.id} should read ${url}`);
          assert.equal(res.headers.get("content-type"), "image/png");
          assert.deepEqual(Buffer.from(await res.arrayBuffer()), pngBytes);
        }
        assert.equal((await req(empShotUrl.slice("/api".length), "GET", undefined, b)).r.status, 404);
        assert.equal((await req(privImgUrl.slice("/api".length), "GET", undefined, b)).r.status, 404);
        assert.equal((await req(groupImgUrl.slice("/api".length), "GET", undefined, v)).r.status, 404);
        assert.equal((await req(empJsonUrl.slice("/api".length), "GET", undefined, a)).r.status, 404);
        // Legacy/broken URLs omitting `employees/` resolve to the employee archive with identical auth checks.
        const legacyShotUrl = empShotUrl.replace("/api/files/employees/", "/api/files/");
        const legacyJsonUrl = empJsonUrl.replace("/api/files/employees/", "/api/files/");
        const legacyOk = await fetch(base + legacyShotUrl, { headers: { Cookie: a.cookie } });
        assert.equal(legacyOk.status, 200);
        assert.equal(legacyOk.headers.get("content-type"), "image/png");
        assert.deepEqual(Buffer.from(await legacyOk.arrayBuffer()), pngBytes);
        assert.equal((await req(legacyShotUrl.slice("/api".length), "GET", undefined, b)).r.status, 404);
        assert.equal((await req(legacyShotUrl.slice("/api".length), "GET", undefined, admin)).r.status, 404);
        assert.equal((await req(legacyJsonUrl.slice("/api".length), "GET", undefined, a)).r.status, 404);
        const legacyDebugOk = await fetch(base + "/api" + toDebugPath(legacyShotUrl), { headers: { Cookie: admin.cookie } });
        assert.equal(legacyDebugOk.status, 200);
        assert.deepEqual(Buffer.from(await legacyDebugOk.arrayBuffer()), pngBytes);
        assert.equal((await req(toDebugPath(legacyJsonUrl), "GET", undefined, admin)).r.status, 404);
        // Debug media routes serve employee screenshots, group attachments, and employee/group blobs to admin.
        for (const debugUrl of [toDebugPath(empShotUrl), toDebugPath(groupImgUrl), `/debug/blobs/${empBlobId}`]) {
          const res = await fetch(base + "/api" + debugUrl, { headers: { Cookie: admin.cookie } });
          assert.equal(res.status, 200, debugUrl);
          assert.equal(res.headers.get("content-type"), "image/png", debugUrl);
          assert.deepEqual(Buffer.from(await res.arrayBuffer()), pngBytes);
          assert.equal((await req(debugUrl)).r.status, 401);
          for (const login of [a, b, v]) assert.equal((await req(debugUrl, "GET", undefined, login)).r.status, 403);
          assert.equal((await req(debugUrl, "POST", {}, admin)).r.status, 404);
        }
        // Ordinary private sessions' files/blobs and non-HTTP-accessible archive JSON remain blocked even on /debug/*.
        assert.equal((await req(toDebugPath(privImgUrl), "GET", undefined, admin)).r.status, 404);
        assert.equal((await req(`/debug/blobs/${privBlobId}`, "GET", undefined, admin)).r.status, 404);
        assert.equal((await req(toDebugPath(empJsonUrl), "GET", undefined, admin)).r.status, 404);
        await ok(`/sessions/${privateUserSession.id}/delete`, "POST", {}, a);
      });
      assert.equal((await req(`/sessions/${teamChat.session.id}`, "GET", undefined, b)).r.status, 404);
      assert.equal((await req(`/employees/${team.id}/messages`, "POST", { text: "must not execute" }, v)).r.status, 403);
      assert.equal((await req(`/employees/${team.id}/control`, "POST", { action: "settings", name: "unauthorized" }, a)).r.status, 404);
      for (const [login, marker] of [[admin, 'team-memory-fixture-admin']] as const) {
        await ok(`/employees/${team.id}/messages`, 'POST', { text: marker, actorId: admin.id }, login);
        let finished = false;
        for (let index = 0; index < 100; index++) {
          const state = await ok(`/employees/${team.id}/chat`, 'GET', undefined, admin);
          if (!state.running && state.messages.some((message: any) => message.text === marker)) { finished = true; break; }
          await sleep(20);
        }
        assert(finished, 'team fixture turn must finish');
      }
      const teamState = await ok(`/employees/${team.id}`, 'GET', undefined, admin);
      assert(teamState.memories.some((memory: any) => memory.claim === 'team-memory-fixture-admin' || memory.text === 'team-memory-fixture-admin'));
      assert(!teamState.memories.some((memory: any) => memory.claim === 'team-memory-fixture-member' || memory.text === 'team-memory-fixture-member'), 'a forged actorId cannot inherit the administrator who owns the team employee');
      await ok(`/employees/${team.id}/messages`, 'POST', { text: 'thinking-only-chat-fixture' }, admin);
      let failedChat: any;
      // Internal turn_aborted markers can follow the visible error.
      const lastReply = (page: any) => page.messages.findLast((m: any) => m.role === "assistant");
      for (let index = 0; index < 100; index++) {
        failedChat = await ok(`/employees/${team.id}/chat`, 'GET', undefined, admin);
        if (!failedChat.running && lastReply(failedChat)?.error) break;
        await sleep(20);
      }
      assert.equal(thinkingRequests, 3, 'the initial generation and both configured empty-generation retries must fail');
      assert.equal(failedChat.running, false);
      assert.equal(lastReply(failedChat).error, true);
      assert.match(lastReply(failedChat).text, /本轮未完成/);
      const readAfterFailure = await ok(`/sessions/${teamChat.session.id}`, 'GET', undefined, admin);
      assert.equal(lastReply(readAfterFailure).text, lastReply(failedChat).text, 'the failure survives a new reader rather than depending on a transient event');
      assert.equal((await ok(`/employees/${team.id}`, 'GET', undefined, admin)).tasks.length, 0);
      // Each account keeps one vault; entries can be limited to some of that account's own employees.
      const own: Record<string, string> = {};
      for (const [worker, login] of [[team, admin], [workerA, a], [workerB, b]] as const) {
        own[worker.id] = (await ok("/me/vault", "POST", { name: worker.name + " service", condition: "authorized test", content: worker.id + "-secret", employees: [worker.id] }, login)).id;
        assert.equal((await ok(`/employees/${worker.id}`, "GET", undefined, login)).canConfigure, true);
        const listed = await ok("/me/vault", "GET", undefined, login);
        assert.deepEqual(listed.entries.map((entry: any) => entry.id), [own[worker.id]], "every account keeps only its own book");
        assert.deepEqual(listed.entries[0].employees, [worker.id], "an entry remembers which employees it is limited to");
        assert(!JSON.stringify(listed).includes(worker.id + "-secret"));
        const entries = await ok(`/employees/${worker.id}`, "POST", { action: "vault_list" }, login);
        assert.deepEqual(entries.entries.map((entry: any) => entry.id), [own[worker.id]], "an employee sees the owner's entries that apply to it");
        const value = await ok(`/employees/${worker.id}`, "POST", { action: "vault_get", id: own[worker.id], text: "authorized test" }, login);
        assert.equal(value.content, worker.id + "-secret");
      }
      assert.equal((await req("/me/vault", "POST", { name: "foreign", condition: "test", content: "x", employees: [workerB.id] }, a)).r.status, 400, "an entry can only target your own employees");
      assert.equal((await req("/me/vault", "GET", undefined, v)).r.status, 200, "a read-only account still manages its own book");
      assert.notEqual((await req(`/employees/${workerA.id}`, "POST", { action: "vault_get", id: own[workerB.id], text: "authorized test" }, a)).r.status, 200, "A cannot read B's entry by id");
      assert.equal((await req(`/employees/${workerA.id}`, "POST", { action: "vault_get", id: own[workerA.id], text: "authorized test" }, admin)).r.status, 404);
      assert.equal((await req(`/employees/${workerA.id}`, "GET", undefined, admin)).r.status, 404);
      for (const login of [a, b, v, admin]) assert.equal((await req(`/employees/${team.id}/vault`, "GET", undefined, login)).r.status, 404, "the per-employee vault route is gone");
      assert.equal((await req("/vault", "GET", undefined, admin)).r.status, 404, "there is no site-wide vault");
      await ok(`/me/vault/${own[workerA.id]}/delete`, "POST", {}, a);
      assert.deepEqual((await ok("/me/vault", "GET", undefined, a)).entries, []);
      assert.deepEqual((await ok(`/employees/${workerA.id}`, "POST", { action: "vault_list" }, a)).entries, [], "a deleted entry is gone for the employee too");
      for (const [worker, login] of [[workerA, a], [workerB, b]] as const) {
        await ok(`/employees/${worker.id}`, "POST", { action: "add", kind: "todo", text: "isolated work", key: "same-key", nextCheckInMinutes: 60 }, login);
      }
      const stateA = await ok(`/employees/${workerA.id}`, "GET", undefined, a);
      const stateB = await ok(`/employees/${workerB.id}`, "GET", undefined, b);
      assert.notEqual(stateA.tasks[0].id, stateB.tasks[0].id);
      assert.equal((await req(`/employees/${workerB.id}`, "POST", { action: "done", id: stateA.tasks[0].id }, a)).r.status, 404);

      const chat = await ok(`/employees/${workerA.id}/chat`, "GET", undefined, a);
      assert.equal(chat.session.employeeId, workerA.id);
      assert.equal((await req(`/employees/${workerA.id}/messages`, "POST", { text: "quote unavailable", quoteSeq: 99999 }, a)).r.status, 400);
      const teamSource = teamChat.messages?.[0]?.seq || 1;
      assert.equal((await req(`/employees/${workerA.id}/messages`, "POST", { text: "cannot quote another employee", quoteSeq: teamSource, quote: { session: teamChat.session.id, text: "forged quote" } }, a)).r.status, 400);
      const source = failedChat.messages.find((message: any) => message.role === "user")!;
      assert.equal((await req(`/employees/${team.id}/messages`, "POST", { text: "viewer quote must not execute", quoteSeq: source.seq }, v)).r.status, 403);
      await ok(`/employees/${team.id}/messages`, "POST", { text: "explain the quoted finding", quoteSeq: source.seq, quote: { text: "forged content" } }, admin);
      let quotedChat: any;
      for (let index = 0; index < 100; index++) {
        quotedChat = await ok(`/employees/${team.id}/chat`, "GET", undefined, admin);
        if (!quotedChat.running && quotedChat.messages.some((message: any) => message.text === "explain the quoted finding")) break;
        await sleep(20);
      }
      const latest = await ok(`/employees/${team.id}/chat?limit=2`, "GET", undefined, admin);
      assert.deepEqual(latest.messages.map((message: any) => message.seq), quotedChat.messages.slice(-2).map((message: any) => message.seq), "a paged chat returns the newest window");
      assert.equal(latest.hasMore, quotedChat.messages.length > 2);
      const older = await ok(`/employees/${team.id}/chat?before=${latest.messages[0].seq}&limit=500`, "GET", undefined, admin);
      assert.deepEqual([...older.messages, ...latest.messages].map((message: any) => message.seq), quotedChat.messages.map((message: any) => message.seq));
      assert.deepEqual((await ok(`/employees/${team.id}/chat?after=${latest.messages[0].seq}`, "GET", undefined, admin)).messages.map((message: any) => message.seq), [latest.messages[1].seq]);
      assert.equal((await req(`/employees/${team.id}/chat?limit=0`, "GET", undefined, admin)).r.status, 400);
      const cited = quotedChat.messages.find((message: any) => message.text === "explain the quoted finding");
      assert.equal(cited.quote.seq, source.seq);
      assert.equal(cited.quote.text, source.text);
      assert(!JSON.stringify(cited.quote).includes("forged"));
      assert.equal((await req(`/sessions/${chat.session.id}/messages`, "POST", { text: "must use employee" }, a)).r.status, 400);
      assert(!(await ok("/bootstrap", "GET", undefined, a)).sessions.some((session: any) => session.id === chat.session.id));
      assert.equal((await req(`/sessions/${chat.session.id}`, "GET", undefined, b)).r.status, 404);
      assert.equal((await req(`/employees/${workerA.id}/delete`, "POST", {}, a)).r.status, 400);
      assert.equal((await req(`/employees/${workerA.id}/delete?confirmed=true`, "POST", {}, b)).r.status, 404);
      await ok(`/employees/${workerA.id}/delete?confirmed=true`, "POST", {}, a);
      assert.equal((await req(`/employees/${workerA.id}`, "GET", undefined, a)).r.status, 404);
      assert.equal((await req(`/employees/${workerA.id}/avatar`, "GET", undefined, a)).r.status, 404);
      assert.equal((await req(`/sessions/${chat.session.id}`, "GET", undefined, a)).r.status, 404);
      assert((await ok("/employees", "GET", undefined, b)).some((employee: any) => employee.id === workerB.id));
      assert(
        !JSON.stringify(await ok("/users", "GET", undefined, admin)).includes(
          "scrypt1:",
        ),
      );
      assert.equal((await req("/users", "GET", undefined, a)).r.status, 403);
      assert.equal(
        (
          await req(
            "/users",
            "POST",
            {
              username: "take-admin",
              password: "new-attacker-password",
              role: "admin",
            },
            a,
          )
        ).r.status,
        403,
      );
      for (const path of ["/employee", "skills", "team", "chrome"].map((p) =>
        p.startsWith("/") ? p : "/" + p,
      ))
        assert.equal(
          (await req(path, "GET", undefined, a)).r.status,
          403,
          path,
        );
      assert.equal(
        (
          await req(
            "/providers/login",
            "POST",
            { action: "start", source: "codebuddy" },
            a,
          )
        ).r.status,
        403,
      );
      for (const [path, method, data] of [
        ["/config", "POST", {}],
        ["/skills", "GET", undefined],
        ["/employee", "POST", { action: "vault_list" }],
      ])
        assert.equal(
          (await req(path as string, method as string, data, a)).r.status,
          403,
          path + " must be admin-only",
        );
      const chromeList = await ok("/chrome/tabs", "GET", undefined, admin);
      assert(Array.isArray(chromeList.tabs));
      for (const login of [a, v]) {
        assert.equal(
          (
            await req(
              "/chrome/control",
              "POST",
              {
                tabTag: "not-a-real-tab",
                snapshotId: "not-real",
                action: { action: "press", key: "Enter" },
              },
              login,
            )
          ).r.status,
          403,
        );
        assert.equal(
          (await req("/chrome/tabs", "GET", undefined, login)).r.status,
          403,
        );
        assert.equal(
          (
            await req(
              "/chrome/screenshot",
              "POST",
              { tabTag: "not-a-real-tab" },
              login,
            )
          ).r.status,
          403,
        );
      }
      assert.equal(
        (
          await req(
            "/chrome/control",
            "POST",
            {
              tabTag: "not-a-real-tab",
              snapshotId: "not-real",
              action: { action: "press", key: "Enter" },
            },
            { ...admin, csrf: "" },
          )
        ).r.status,
        403,
      );
      assert.equal(
        (
          await req(
            "/chrome/control",
            "POST",
            {
              tabTag: "not-a-real-tab",
              snapshotId: "not-real",
              action: { action: "evaluate", expression: "alert(1)" },
            },
            admin,
          )
        ).r.status,
        400,
      );
      assert.equal(
        (
          await req(
            "/chrome/screenshot",
            "POST",
            { tabTag: "not-a-real-tab", operation: "act" },
            admin,
          )
        ).r.status,
        400,
      );
      assert.equal(
        (
          await req(
            "/chrome/screenshot",
            "POST",
            { tabTag: "not-a-real-tab" },
            { ...admin, csrf: "" },
          )
        ).r.status,
        403,
      );
      assert.equal((await req("/config", "POST", config, a)).r.status, 403);
      assert.equal(
        (await req("/sessions", "POST", { cwd: dir }, v)).r.status,
        403,
      );
      const s1 = await ok(
          "/sessions",
          "POST",
          { cwd: dir, title: "runner-one-private" },
          a,
        ),
        s2 = await ok(
          "/sessions",
          "POST",
          { cwd: dir, title: "runner-two-private" },
          b,
        );
      assert.equal(s1.ownerId, runner1.id);
      assert.equal(s2.ownerId, runner2.id);
      const boot = await ok("/bootstrap", "GET", undefined, a);
      assert.deepEqual(
        boot.sessions.map((s: any) => s.id),
        [s1.id],
      );
      assert(!JSON.stringify(boot).includes("never-show-config-secret"));
      assert(!boot.sessions.some((s: any) => s.id === legacy.id));
      for (const login of [b, v]) {
        assert.equal(
          (await req("/sessions/" + s1.id, "GET", undefined, login)).r.status,
          404,
        );
        assert.equal(
          (
            await req(
              "/sessions/" + s1.id + "/messages",
              "POST",
              { text: "injection" },
              login,
            )
          ).r.status,
          login === v ? 403 : 404,
        );
      }
      assert.equal(
        (await req("/blobs/" + secretBlob, "GET", undefined, a)).r.status,
        404,
      );
      assert.equal(
        (
          await req(
            "/sessions/" + s1.id + "/access",
            "POST",
            { readerIds: [viewer.id] },
            a,
          )
        ).r.status,
        404,
      );
      assert.equal(
        (
          await req(
            "/sessions/" + s1.id + "/access",
            "POST",
            { readerIds: [viewer.id] },
            v,
          )
        ).r.status,
        403,
      );
      assert.equal(
        (
          await req(
            "/sessions/" + s1.id + "/access",
            "POST",
            { readerIds: [viewer.id] },
            admin,
          )
        ).r.status,
        404,
      );
      assert.equal(
        (await req("/sessions/" + s1.id, "GET", undefined, v)).r.status,
        404,
      );
      assert.equal(
        (await req("/sessions/" + s1.id, "GET", undefined, admin)).r.status,
        404,
      );
      assert(
        !(await ok("/bootstrap", "GET", undefined, v)).sessions.some(
          (s: any) => s.id === s1.id,
        ),
      );
      assert.equal(
        (await req("/sessions/" + s1.id, "DELETE", undefined, a)).r.status,
        405,
      );
      assert.equal(
        (await req("/sessions/" + s1.id + "/delete", "POST", {}, v)).r.status,
        403,
      );
      assert.equal((await req("/sessions/" + s1.id + "/stage", "POST", {}, a)).r.status, 404);
      const fork = await ok("/sessions/" + s1.id + "/fork", "POST", {}, a);
      assert.equal(fork.ownerId, runner1.id);
      const streamB = await openStream(b),
        streamViewer = await openStream(v);
      await ok(
        "/sessions/" + s1.id + "/messages",
        "POST",
        { text: "only runner-one can see this" },
        a,
      );
      for (let n = 0; n < 100; n++) {
        if (
          (await ok("/sessions/" + s1.id, "GET", undefined, a)).messages.some(
            (m: any) => m.text === "private session response",
          )
        )
          break;
        await sleep(10);
      }
      for (
        let n = 0;
        n < 100 && !streamViewer.text.includes("private session response");
        n++
      )
        await sleep(10);
      assert(!streamViewer.text.includes("private session response"));
      assert(!streamB.text.includes(s1.id));
      assert(!streamB.text.includes("private session response"));
      await ok(
        "/sessions/" + s2.id + "/messages",
        "POST",
        { text: "keep-running-after-web-access-revoked" },
        b,
      );
      await ok("/users/" + runner2.id + "/update", "POST", { disabled: true }, admin);
      await Promise.race([
        streamB.done,
        sleep(1500).then(() => {
          throw Error("Disabled user realtime stream was not revoked");
        }),
      ]);
      assert(streamB.ended);
      assert.equal(
        streamB.closed,
        4401,
        "禁用账号后服务端用 closed 帧结束实时流",
      );
      let continued: any,
        privateMessages: any[] = [];
      for (let n = 0; n < 150; n++) {
        const inspectPrivate = await Store.open(db);
        continued = await inspectPrivate.session(s2.id);
        privateMessages = await inspectPrivate.messages(s2.id);
        await inspectPrivate.close();
        if (
          !continued.running &&
          privateMessages.some(
            (m: any) =>
              m.role === "assistant" && m.text === "private session response",
          )
        )
          break;
        await sleep(20);
      }
      assert(
        privateMessages.some(
          (m: any) =>
            m.role === "assistant" && m.text === "private session response",
        ),
        "Disabling website access must not cancel the already authorized internal run",
      );
      assert.equal(
        (await req("/sessions/" + s2.id, "GET", undefined, admin)).r.status,
        404,
        "Another user's private session stays hidden from administrators",
      );
      assert.equal(
        (await req("/bootstrap", "GET", undefined, b)).r.status,
        401,
      );
      assert.equal(
        (
          await req("/auth/login", "POST", {
            username: "runner-two",
            password: "valid-runner-two-password",
          })
        ).r.status,
        401,
      );
      assert.equal(
        (
          await req(
            "/sessions/" + s1.id + "/access",
            "POST",
            { readerIds: [] },
            admin,
          )
        ).r.status,
        404,
      );
      assert.equal(
        (await req("/sessions/" + s1.id, "GET", undefined, v)).r.status,
        404,
      );
      assert.equal(
        (await req("/users/" + admin.id + "/update", "POST", { disabled: true }, admin)).r
          .status,
        409,
      );
      const logout = await req("/auth/logout", "POST", {}, a);
      assert.equal(logout.r.status, 200);
      assert.equal(
        (await req("/bootstrap", "GET", undefined, a)).r.status,
        401,
      );
      const again = await sign("runner-one", "valid-runner-one-password");
      await ok(
        "/auth/password",
        "POST",
        {
          currentPassword: "valid-runner-one-password",
          newPassword: "replacement-runner-password",
        },
        again,
      );
      assert.equal(
        (await req("/bootstrap", "GET", undefined, again)).r.status,
        401,
      );
      assert(!logs.includes("valid-admin-fixture-password"));
      assert(!logs.includes("valid-runner-one-password"));
    } finally {
      for (const stream of streams) stream.abort();
      mock.closeAllConnections();
      await new Promise<void>((yes) => mock.close(() => yes()));
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((yes, no) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            no(Error("Auth test server shutdown timeout"));
          }, 5000);
          child.once("exit", () => {
            clearTimeout(timer);
            yes();
          });
        });
      }
      await rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    }
  },
);
