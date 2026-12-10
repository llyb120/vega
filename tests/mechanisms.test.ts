import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readFileSync, readdirSync } from "node:fs";
import { MCP } from "../server/core/mcp";
import { Store } from "../server/core/store";
import { Context } from "../server/core/context";
import { Providers } from "../server/core/provider";
import { resolveModel } from "../server/core/config";
import { Subscriptions } from "../server/core/subscriptions";
import { Catalog } from "../server/core/catalog";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Chrome } from "../server/core/chrome";
import { Engine } from "../server/core/engine";
import { compileScript, parse } from "@vue/compiler-sfc";
import { envelope, fieldBytes, fieldNumber } from "../server/core/devin";
import { chromeCall, employeeCall } from "./public-call";
const cleanup: (() => any)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
async function http(handler: any) {
  const server = createServer(handler);
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  cleanup.push(
    () =>
      new Promise<void>((yes) => {
        server.closeAllConnections();
        server.close(() => yes());
      }),
  );
  return `http://127.0.0.1:${(server.address() as any).port}`;
}
async function body(req: any) {
  const parts = [];
  for await (const c of req) parts.push(c);
  return JSON.parse(Buffer.concat(parts).toString());
}
const completion = (res: any, m: any) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.end(
    "data: " +
      JSON.stringify({
        choices: [
          {
            index: 0,
            delta: m,
            finish_reason: m.tool_calls ? "tool_calls" : "stop",
          },
        ],
      }) +
      "\n\ndata: [DONE]\n\n",
  );
};
const legacy = (name: string, args: any) => name === "employee" ? employeeCall(args) : name === "chrome" ? chromeCall(args) : { name, arguments: args };
const call = (id: string, name: string, args: any) => ({
  index: 0,
  id,
  function: { name: legacy(name, args).name, arguments: JSON.stringify(legacy(name, args).arguments) },
});
async function setup(url: string) {
  const s = await Store.open(":memory:"),
    auth = new Subscriptions(s, ""),
    catalog = new Catalog(s, auth),
    chrome = new Chrome(
      s,
      new ChromeBridge(),
      readFileSync("server/assets/browser/browser-page.js", "utf8"),
    ),
    engine = await Engine.create(s, catalog, chrome);
  engine.employee.closed = true;
  await s.put("config", {
        scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
        model: "p/m",
        provider: {
          p: {
            api: "openai-completions",
            baseURL: url,
            models: {
              m: {
                limit: { context: 128000, output: 8192 },
                modalities: { input: ["text", "image"] },
              },
            },
          },
        },
        contextMode: "acp",
      });
  cleanup.push(async () => {
    await engine.close();
    await s.close();
  });
  return engine;
}
test("native thinking-only employee chat recovers once without scene downgrades or silent success", async () => {
  let requests = 0;
  const url = await http(async (req: any, res: any) => {
    for await (const _chunk of req) { /* drain the binary fixture request */ }
    requests++;
    const result = requests === 1 ? fieldBytes(9, "I need to respond") : fieldBytes(3, "收到，我会按你的要求处理。");
    res.setHeader("Content-Type", "application/connect+proto");
    res.end(Buffer.concat([envelope(Buffer.concat([result, fieldNumber(5, 1)])), envelope(Buffer.from("{}"), 2)]));
  });
  const e = await setup(url), config = await e.config();
  config.provider.p.api = "devin";
  await e.store.put("config", config);
  e.catalog.resolve = async () => resolveModel(config);
  const employee = await e.employee.for((await e.employee.create({ name: "Native assistant" }, "owner")).id), session = await employee.chat("owner");
  const events: any[] = [];
  e.events.on("event", (event) => events.push(event));
  await e.run(session.id, { role: "user", text: "请确认收到" });
  assert.equal(requests, 2);
  assert.equal(events.filter((event) => event.type === "retry").length, 1);
  assert(events.some((event) => event.type === "thinking_delta"));
  assert(!events.some((event) => event.type === "scene" || event.type === "error"));
  assert.equal((await e.store.messages(session.id)).at(-1)?.text, "收到，我会按你的要求处理。");
  assert.equal(events.at(-1).data.error, false);
  assert.equal((await employee.state()).tasks.length, 0, "a normal question must not be forced into a task");
});

test("MCP Streamable HTTP describe-before-call, definition revalidation, readOnly allowlist", async () => {
  let calls = 0,
    changed = false;
  const url = await http(async (req: any, res: any) => {
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }
    const q = await body(req);
    let result: any = {};
    if (q.method === "initialize")
      result = {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "fixture", version: "1" },
      };
    if (q.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (q.method === "tools/list")
      result = {
        tools: [
          {
            name: "get",
            description: changed ? "changed" : "read",
            inputSchema: { type: "object" },
            annotations: { readOnlyHint: true },
          },
        ],
      };
    if (q.method === "tools/call") {
      calls++;
      result = { content: [{ type: "text", text: "value" }] };
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: q.id, result }));
  });
  const m = new MCP({ test: { url } }, process.cwd());
  cleanup.push(() => m.close());
  await assert.rejects(() =>
    m.execute({ op: "call", server: "test", tool: "get" }),
  );
  await m.execute({ op: "describe", server: "test", tool: "get" });
  await assert.rejects(() =>
    m.execute({ op: "call", server: "test", tool: "get" }, true),
  );
  assert.equal(calls, 0);
  await m.execute({ op: "call", server: "test", tool: "get" });
  changed = true;
  await m.execute({ op: "list", server: "test" }); // This fixture doesn't send list_changed; explicitly refresh.
  await assert.rejects(() =>
    m.execute({ op: "call", server: "test", tool: "get" }),
  );
  assert.equal(calls, 1);
});
test("MCP stdio lifecycle closes helper and does not auto-retry calls", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-mcp-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "server.cjs");
  await writeFile(
    script,
    `const readline=require('node:readline');const rl=readline.createInterface({input:process.stdin});rl.on('line',l=>{const q=JSON.parse(l);if(q.id===undefined)return;let result={};if(q.method==='initialize')result={protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};if(q.method==='tools/list')result={tools:[{name:'echo',inputSchema:{type:'object'}}]};if(q.method==='tools/call')result={content:[{type:'text',text:'echoed'}]};console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result}))});`,
  );
  const m = new MCP(
    { stdio: { command: process.execPath, args: [script] } },
    dir,
  );
  cleanup.push(() => m.close());
  await m.execute({ op: "describe", server: "stdio", tool: "echo" });
  const result = await m.execute({
    op: "call",
    server: "stdio",
    tool: "echo",
    arguments: {},
  });
  assert.equal(result.content[0].text, "echoed");
  await m.close();
  assert.equal(m.connections.size, 0);
});
test("Responses reasoning survives new user turns and invalid continuation falls back once without upstream item IDs", async () => {
  const requests: any[] = [];
  const reasoning = { type: "reasoning", id: "rs-fixture", encrypted_content: "opaque-fixture", summary: [{ type: "summary_text", text: "visible summary" }] };
  let count = 0;
  const url = await http(async (req: any, res: any) => {
    const b = await body(req);
    requests.push(b);
    count++;
    if (count === 2) {
      res.writeHead(404);
      res.end("previous response not found");
      return;
    }
    res.setHeader("Content-Type", "text/event-stream");
    res.end(
      (count === 1 ? "data: " + JSON.stringify({ type: "response.output_item.done", output_index: 0, item: reasoning }) + "\n\n" : "") +
      "data: " +
        JSON.stringify({
          type: "response.output_text.delta",
          delta: "answer",
        }) +
        "\n\ndata: " +
        JSON.stringify({
          type: "response.completed",
          response: { status: "completed", id: "r" + count, usage: {} },
        }) +
        "\n\n",
    );
  });
  const model = resolveModel({
      scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
      model: "p/m",
      provider: {
        p: {
          api: "openai-responses",
          baseURL: url,
          models: { m: { limit: { context: 128000, output: 8192 } } },
        },
      },
    }),
    p = new Providers(),
    signal = new AbortController().signal;
  const store = await Store.open(":memory:"), session = await store.newSession(), ctx = await Context.open(store, session.id);
  cleanup.push(async () => await store.close());
  await ctx.configure(128000, 8192, 100, model.selection);
  await store.append(session.id, { role: "user", text: "one" });
  const first = await p.chat(model, "sys", await ctx.promptView(), [], signal, undefined, session.id);
  await store.append(session.id, first);
  const before = await ctx.promptView();
  await store.append(session.id, { role: "user", text: "two" });
  ctx.completedBefore = 3;
  assert.deepEqual((await ctx.promptView()).slice(0, before.length), before);
  await p.chat(model, "sys", await ctx.promptView(), [], signal, undefined, session.id);
  assert.equal(requests[1].previous_response_id, "r1");
  assert.equal(requests[1].input.length, 1);
  assert.equal(requests[2].previous_response_id, undefined);
  assert(requests[2].input.length >= 3);
  assert.deepEqual(requests[2].input.find((item: any) => item.type === "reasoning"), {
    type: "reasoning", encrypted_content: reasoning.encrypted_content, summary: reasoning.summary,
  });
  assert.deepEqual((await store.messages(session.id))[1].opaque, [reasoning], "wire normalization must not alter stored native state");
  assert.equal(count, 3);
});
test("employee external-job defer and isolated browser_agent phase keep one coordinator session", async () => {
  let calls = 0;
  const url = await http(async (req: any, res: any) => {
    const q = await body(req);
    calls++;
    if (calls === 1)
      completion(res, {
        tool_calls: [
          call("phase-browser", "browser_agent", {
            task: "inspect authorized page",
          }),
        ],
      });
    else if (calls === 2) {
      assert.equal(q.model, "vision");
      assert(!JSON.stringify(q.messages).includes("Chrome result"), "the browser specialist starts before any Chrome result");
      completion(res, { content: "Chrome result" });
    } else if (calls === 3) {
      assert.equal(q.model, "vision");
      assert(JSON.stringify(q.messages).includes("[宿主收口自检]"), "unverified browser_agent receives 1-shot host exit self-check nudge");
      completion(res, { content: "Chrome result" });
    } else if (calls === 4) {
      assert(JSON.stringify(q.messages).includes("Chrome result"));
      completion(res, {
        tool_calls: [
          call("defer", "employee", {
            action: "defer",
            text: "job123 already submitted, check only job123",
            nextCheckInMinutes: 1,
          }),
        ],
      });
    } else if (calls === 5) completion(res, { tool_calls: [call("verified", "employee", {
      action: "progress", text: "checked job123", plan: [{ content: "check job123", status: "completed" }],
    })] });
    else if (calls === 6) completion(res, { tool_calls: [call("complete", "employee", { action: "complete", deliverableRef: [], text: "job123 complete; verified original job status" })] });
    else {
      const lastComplete = [...(q.messages || [])].reverse().find((m: any) => m.role === "tool" && typeof m.content === "string" && m.content.includes("outline_review_required"));
      assert(lastComplete, "unverified browser_agent phase must trigger host phase audit outline_review_required");
      const parsed = JSON.parse(String(lastComplete.content).replace(/^\[m\d+\]\s*/, ""));
      assert(Array.isArray(parsed.changedSteps) && parsed.changedSteps.length >= 1);
      completion(res, {
        tool_calls: [
          call("complete-reviewed", "employee", {
            action: "complete",
            deliverableRef: [],
            text: "job123 complete; verified original job status",
            outlineReview: parsed.changedSteps.map((requirement: string) => ({
              requirement,
              status: "not_applicable",
              evidence: "mock browser_agent returned text-only boundary confirmation",
            })),
          }),
        ],
      });
    }
  });
  const e = await setup(url),
    cfg = await e.config();
  cfg.provider.p.models.vision = {
    limit: { context: 128000, output: 8192 },
    modalities: { input: ["text", "image"] },
  };
  cfg.scenes = { ...cfg.scenes, computer: ["p/vision"] };
  await e.store.put("config", cfg);
  const dir = await mkdtemp(join(tmpdir(), "vega-worker-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const created = await e.employee.execute("", {
    action: "add",
    kind: "todo",
    text: "work",
    cwd: dir,
  });
  const key = created.value.id;
  for (let segment = 0; segment < 4; segment++) {
    const before = (await e.employee.state()).tasks.find((t) => t.id === key)!;
    if (before.status === "done") break;
    await e.employee.update((s) => {
            const t = s.tasks.find((t) => t.id === key)!;
            t.status = "running";
            t.nextCheckAt = 0;
          });
    const task = (await e.employee.state()).tasks.find((t) => t.id === key)!;
    e.employee.busy.set(key, {
      computer: task.side === "computer",
      session: "",
    });
    await e.employee.run(task);
  }
  const task = (await e.employee.state()).tasks.find((t) => t.id === key)!;
  assert.equal(task.status, "done");
  assert(task.workSession, "the task keeps its main session");
  const allSessions = await e.store.sessions();
  assert.equal(allSessions.filter((s) => !s.phaseRole).length, 1, "one coordinator session");
  assert.equal(allSessions.filter((s) => s.phaseRole === "browser_agent").length, 1, "one isolated browser_agent phase session");
  // 1 browser_agent call + vision specialist (with 1-shot exit self-check) + defer, then deferred resume + progress + complete + phase-audit outlineReview complete.
  assert.equal(calls, 7);
  assert.equal(e.employee.busy.size, 0);
});
test("all Vue components use Vapor compiler, not VDOM fallback", () => {
  const files = readdirSync("web/src", {
    recursive: true,
    encoding: "utf8",
  }).filter((file) => file.endsWith(".vue"));
  assert(files.length > 0, "No Vue components found");
  for (const file of files) {
    const code = readFileSync("web/src/" + file, "utf8"),
      { descriptor, errors } = parse(code, { filename: file });
    assert.deepEqual(errors, [], "Invalid Vue component: " + file);
    assert.equal(
      descriptor.scriptSetup?.attrs.vapor,
      true,
      file + " must use <script setup vapor>",
    );
    const compiled = compileScript(descriptor, {
      id: file,
      inlineTemplate: true,
    });
    for (const match of descriptor.template?.content.matchAll(
      /\b(confirm|prompt)\s*\(/g,
    ) || []) {
      assert(
        compiled.bindings?.[match[1]],
        file +
          " must bind " +
          match[1] +
          " before using it in a Vapor template",
      );
    }
    assert(
      descriptor.vapor && /__vapor:\s*true/.test(compiled.content),
      "Vapor component output missing for " + file,
    );
  }
  const entry = readFileSync("web/src/main.js", "utf8");
  assert.match(entry, /createVaporApp/);
  assert.doesNotMatch(
    entry,
    /\bcreateApp\s*\(/,
    "Do not mount a VDOM application",
  );
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  assert.match(pkg.dependencies.vue, /^3\.6\./);
});
