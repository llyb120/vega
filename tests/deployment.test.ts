import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { zipSync, strToU8 } from "fflate";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { sleep } from "../server/core/util";
test(
  "built Nitro deployment: bundled frontend/assets, auth, streaming agent, SQLite tasks, restart",
  { timeout: 45000, skip: process.env.VEGA_TEST_DEPLOYED !== "1" },
  async () => {
    assert(existsSync(".output/server/index.mjs"), "Build Nitro first");
    const dir = await mkdtemp(join(tmpdir(), "vega-deploy-"));
    let calls = 0;
    const mock = createServer(async (req, res) => {
      for await (const _ of req) { /* consume the request body */ }
      calls++;
      res.setHeader("Content-Type", "text/event-stream");
      const message =
        calls === 1
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: "write-once",
                  function: {
                    name: "write",
                    arguments: JSON.stringify({
                      path: join(dir, "result.txt"),
                      content: "persisted once",
                    }),
                  },
                },
              ],
            }
          : {
              content: "Complete from deployed Nitro",
            };
      res.end(
        "data: " +
          JSON.stringify({
            choices: [
              {
                index: 0,
                delta: message,
                finish_reason: message.tool_calls ? "tool_calls" : "stop",
              },
            ],
          }) +
          "\n\ndata: [DONE]\n\n",
      );
    });
    await new Promise<void>((yes) => mock.listen(0, "127.0.0.1", yes));
    const reservation = createServer();
    await new Promise<void>((yes) => reservation.listen(0, "127.0.0.1", yes));
    const port = (reservation.address() as any).port;
    await new Promise<void>((yes) => reservation.close(() => yes()));
    const base = `http://127.0.0.1:${port}`,
      token = randomBytes(32).toString("base64url"),
      entry = resolve(".output/server/index.mjs");
    let child: ReturnType<typeof spawn> | undefined,
      log = "";
    const env = {
      ...process.env,
      VEGA_DB: join(dir, "app.db"),
      VEGA_SKILL_CACHE: join(dir, "skill-cache"),
      VEGA_TOKEN: token,
      NITRO_HOST: "127.0.0.1",
      NITRO_PORT: String(port),
    };
    const start = async () => {
      child = spawn(process.execPath, [entry], {
        cwd: process.cwd(),
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      child.stdout!.on("data", (b) => (log += b));
      child.stderr!.on("data", (b) => (log += b));
      let ready = false;
      for (let i = 0; i < 100; i++) {
        if (child.exitCode !== null) throw Error(log);
        try {
          const r = await fetch(base + "/api/health", {
            headers: { Authorization: "Bearer " + token },
          });
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {}
        await sleep(50);
      }
      assert(ready, log);
    };
    const stop = async () => {
      if (!child || child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise<void>((yes, no) => {
        const timer = setTimeout(() => {
          child?.kill("SIGKILL");
          no(Error("Nitro shutdown timed out"));
        }, 5000);
        child!.once("exit", () => {
          clearTimeout(timer);
          yes();
        });
      });
    };
    let cookie = "",
      csrf = "",
      realtime: AbortController | undefined;
    const api = async (path: string, method = "GET", data?: any) => {
      const r = await fetch(base + "/api" + path, {
        method,
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          ...(csrf ? { "X-CSRF-Token": csrf } : {}),
          ...(data ? { "Content-Type": "application/json" } : {}),
        },
        body: data ? JSON.stringify(data) : undefined,
      });
      if (r.headers.get("set-cookie"))
        cookie = r.headers.get("set-cookie")!.split(";")[0];
      const value = await r.json();
      if (value.csrfToken) csrf = value.csrfToken;
      assert(r.ok, JSON.stringify(value));
      return value;
    };
    try {
      await start();
      const unauth = await fetch(base + "/api/bootstrap");
      assert.equal(unauth.status, 401);
      await unauth.text();
      const badOrigin = await fetch(base + "/api/bootstrap", {
        headers: {
          Authorization: "Bearer " + token,
          Origin: "https://evil.test",
        },
      });
      assert.equal(badOrigin.status, 403);
      await badOrigin.text();
      const html = await fetch(base + "/");
      assert.equal(html.status, 200);
      assert.match(await html.text(), /assets\/index/);
      const extension = await fetch(
        base + "/extension/vega-chrome/manifest.json",
      );
      assert.equal(extension.status, 200);
      const manifest = JSON.parse(await readFile("local/extension/vega-chrome/manifest.json", "utf8"));
      assert.equal((await extension.json()).version, manifest.version);
      const signed = await api("/auth/setup", "POST", {
        setupToken: token,
        username: "deployed-admin",
        password: "valid deployment fixture password",
      });
      assert.equal(signed.user.role, "admin");
      const config = {
        model: "test/m",
        // Every scene needs an explicit model; the default fallback was removed.
        scenes: { lightweight: ["test/m"], coding: ["test/m"] },
        provider: {
          test: {
            api: "openai-completions",
            baseURL: `http://127.0.0.1:${(mock.address() as any).port}`,
            apiKey: "private-api-key",
            models: { m: { limit: { context: 128000, output: 8192 } } },
          },
        },
        contextMode: "acp",
      };
      const saved = await api("/config", "POST", config);
      assert.equal(saved.provider.test.apiKey, "__stored_secret__");
      const session = await api("/sessions", "POST", { cwd: dir });
      const { ticket } = await api("/events", "POST", {});
      // Realtime is one long GET; the body is an event stream and the POST above only minted its ticket.
      const stopStream = new AbortController();
      realtime = stopStream;
      const stream = await fetch(base + "/api/events?ticket=" + ticket, {
        headers: { Cookie: cookie, Origin: base },
        signal: stopStream.signal,
      });
      assert.equal(stream.status, 200);
      assert.match(
        stream.headers.get("content-type") || "",
        /^text\/event-stream/,
      );
      assert.equal(stream.headers.get("x-accel-buffering"), "no");
      let events = "";
      const reading = (async () => {
        const reader = stream.body!.getReader(), decoder = new TextDecoder();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          events += decoder.decode(value, { stream: true });
          if (events.includes('"type":"done"')) return;
        }
      })();
      await api(`/sessions/${session.id}/messages`, "POST", {
        text: "Write the local fixture once",
      });
      await Promise.race([
        reading,
        sleep(10000).then(() => {
          throw Error("Realtime completion not observed over the event stream");
        }),
      ]);
      stopStream.abort();
      assert(events.includes("tool_end"));
      assert.equal(
        await readFile(join(dir, "result.txt"), "utf8"),
        "persisted once",
      );
      const detail = await api("/sessions/" + session.id);
      assert(
        detail.messages.some(
          (m: any) => m.text === "Complete from deployed Nitro",
        ),
      );
      assert.equal(calls, 2);
      const task = await api("/employee", "POST", {
        action: "add",
        kind: "todo",
        text: "stored not executed while disabled",
        key: "fixture:task",
      });
      assert(task.id);
      const rejectedDuty = await fetch(base + "/api/employee", {
        method: "POST",
        headers: { Cookie: cookie, "X-CSRF-Token": csrf, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "add", kind: "duty", text: "manual fixture", manual: true }),
      });
      assert.equal(rejectedDuty.status, 400);
      await rejectedDuty.json();
      const worker = await api("/employees", "POST", { name: "验收助手" });
      const skillsPath = "/employees/" + worker.id + "/skills";
      const content = Buffer.from(zipSync({
        "SKILL.md": strToU8("---\nname: deployment-fixture\ndescription: only a smoke fixture\n---\nRead scripts/helper.mjs when explicitly asked."),
        "scripts/helper.mjs": strToU8('console.log("retained fixture")'),
      })).toString("base64");
      const imported = await api(skillsPath + "/upload", "POST", { filename: "fixture.zip", content });
      assert(imported.files.includes("scripts/helper.mjs"));
      const checkSkill = async () => assert((await api(skillsPath + "/deployment-fixture")).files.includes("scripts/helper.mjs"));
      await checkSkill();
      const budget = await api("/sessions/" + session.id);
      assert.equal(budget.context.window, 128000);
      const ordinary = await api("/sessions", "POST", { cwd: dir });
      const message = "/fire inspect the existing local fixture\n/target real fixture is present";
      assert.deepEqual(await api(`/sessions/${ordinary.id}/messages`, "POST", { text: message }), { id: ordinary.id });
      for (let i = 0; i < 100; i++) {
        const record = await api("/sessions/" + ordinary.id);
        if (!record.running && record.messages.some((m: any) => m.role === "assistant")) break;
        await sleep(20);
      }
      await stop();
      await start();
      const restored = await api("/employee");
      assert(restored.tasks.some((t: any) => t.id === task.id));
      assert.equal(restored.duties, undefined);
      const history = await api("/sessions/" + ordinary.id);
      assert.equal(history.messages.find((m: any) => m.role === "user")?.text, message);
      assert.equal(history.messages.filter((m: any) => m.role === "assistant").length, 1);
      assert.equal("fire" in history, false);
      await checkSkill();
      assert.equal((await api("/sessions/" + session.id)).messages.length, 4);
    } finally {
      realtime?.abort();
      await stop();
      mock.closeAllConnections();
      await new Promise<void>((yes) => mock.close(() => yes()));
      await rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    }
  },
);
