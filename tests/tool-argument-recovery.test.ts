import { workerOwner } from "./worker-fixture";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Providers, type Tool } from "../server/core/provider";
import { nativeArguments } from "../server/core/util";
import { resolveModel } from "../server/core/config";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";

const raw = '{"tab":"C1","screenshot": false';
const tool: Tool = { name: "browser_view", description: "view", parameters: { type: "object", properties: { tab: { type: "string" }, screenshot: { type: "boolean" } }, required: [] } };
type Packet = { body: string | Buffer; type: string };
const sse = (frames: any[]): Packet => ({ type: "text/event-stream", body: frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n" });
const json = (body: any): Packet => ({ type: "application/json", body: JSON.stringify(body) });
const call = (id: string, name: string, args: any) => ({ id, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });
const completion = (calls: any[] = [], text = ""): Packet => sse([{ choices: [{ delta: { content: text, ...(calls.length ? { tool_calls: calls.map((value, index) => ({ index, ...value })) } : {}) }, finish_reason: calls.length ? "tool_calls" : "stop" }] }]);
const config = (url: string, api = "openai-completions") => ({
  model: "p/m",
  scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
  provider: { p: { api, baseURL: url, models: { m: { limit: { context: 200000, output: 4096 }, modalities: { input: ["text", "image"] } } } } },
});

type PacketSource = Packet | ((body: any) => Packet | Promise<Packet>);
async function http(t: TestContext, packets: PacketSource[]) {
  const requests: any[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    requests.push(request.headers["content-type"]?.includes("application/json") ? JSON.parse(body.toString("utf8")) : body);
    const source = packets[requests.length - 1];
    const packet = typeof source === "function" ? await source(requests.at(-1)) : source;
    if (!packet) { response.writeHead(400); response.end("Fixture exhausted"); return; }
    response.setHeader("Content-Type", packet.type);
    response.end(packet.body);
  });
  await new Promise<void>(yes => server.listen(0, "127.0.0.1", yes));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(yes => server.close(() => yes()));
  });
  return { url: `http://127.0.0.1:${(server.address() as any).port}`, requests };
}

async function fixture(t: TestContext, packets: PacketSource[], api = "openai-completions") {
  const { url, requests } = await http(t, packets);
  const store = await Store.open(":memory:"), cwd = await mkdtemp(join(tmpdir(), "vega-tool-json-"));
  const chrome = new Chrome(store, new ChromeBridge(), "");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), chrome);
  engine.employee.closed = true;
  t.after(async () => { await engine.close(); await store.close(); await rm(cwd, { recursive: true, force: true }); });
  await store.put("config", config(url, api));
  return { engine, store, cwd, chrome, requests };
}

async function taskFixture(t: TestContext, packets: PacketSource[], api = "openai-completions") {
  const fixture_ = await fixture(t, packets, api), { engine, store, cwd } = fixture_;
  await workerOwner(store);
  const employee = await engine.employee.for((await engine.employee.create({ name: "参数纠错", cwd }, "owner")).id);
  const session = await store.newSession({ cwd, employeeId: employee.employeeId, asyncCoordinator: true, taskId: "t-json", ownerId: "owner", scene: "computer" });
  await employee.update(state => {
    state.tasks.push({ id: "t-json", text: "执行验证：只运行一次命令并核对页面", status: "running", profile: "lightweight", cwd, createdAt: Date.now(), owner: { token: "", name: "owner" }, workSession: session.id, plan: [{ content: "执行验证：运行一次命令并核对页面", status: "in_progress" }] });
  });
  const task = await employee.findTask("t-json");
  assert(task);
  employee.busy.set(task.id, { computer: false, session: session.id });
  const recover = t.mock.method(employee, "recover");
  return { ...fixture_, employee, task, session, recover };
}

test("invalid model JSON is preserved verbatim only when a conversation can return an error receipt", () => {
  for (const value of [raw, "{", "[]", "null", "42", JSON.stringify("not JSON"), '{"value":undefined}']) {
    assert.throws(() => nativeArguments(value));
    assert.deepEqual(nativeArguments(value, true), { __invalidJson: value });
  }
  const wrapped = JSON.stringify(JSON.stringify({ visual: "none" }));
  assert.deepEqual(nativeArguments(wrapped, true), { visual: "none" });
});

test("streaming, JSON and native providers defer bad arguments for sessions but keep one-shot calls strict", async t => {
  const c = call("bad", "browser_view", raw);
  const cases: [string, Packet, string][] = [
    ["openai-completions", completion([c]), raw],
    ["openai-completions", json({ choices: [{ message: { tool_calls: [c] }, finish_reason: "tool_calls" }] }), raw],
    ["openai-completions", json({ choices: [{ message: { tool_calls: [call("bad", "browser_view", "42")] }, finish_reason: "tool_calls" }] }), "42"],
    ["openai-responses", sse([{ type: "response.completed", response: { id: "r-bad", status: "completed", output: [{ type: "function_call", id: "item-bad", call_id: "bad", name: "browser_view", arguments: raw }] } }]), raw],
    ["openai-responses", json({ status: "completed", output: [{ type: "function_call", call_id: "bad", name: "browser_view", arguments: raw }] }), raw],
    ["anthropic-messages", sse([{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "bad", name: "browser_view", input: {} } }, { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: raw } }, { type: "message_delta", delta: { stop_reason: "tool_use" } }, { type: "message_stop" }]), raw],
    ["anthropic-messages", json({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "bad", name: "browser_view", input: null }] }), "null"],
  ];
  for (const [api, packet, expected] of cases) {
    const { url } = await http(t, [packet, packet]);
    const model = resolveModel(config(url, api), "p/m"), signal = new AbortController().signal;
    model.apiKey = "fixture";
    await assert.rejects(new Providers().chat(model, "sys", [], [tool], signal), Error, `${api} ${packet.type} stays strict outside sessions`);
    const reply = await new Providers().chat(model, "sys", [], [tool], signal, undefined, "", undefined, true);
    assert.equal(reply.calls?.length, 1, api);
    assert.equal(reply.calls![0].name, tool.name);
    assert.match(reply.calls![0].id, /^bad(?:\||$)/);
    assert.deepEqual(reply.calls![0].arguments, { __invalidJson: expected }, `${api} ${packet.type}`);
  }
});

test("sessions still reject unfinished streams before dispatching any tool", async t => {
  const incomplete: [string, Packet][] = [
    ["openai-completions", { type: "text/event-stream", body: `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, ...call("bad", tool.name, raw) }] } }] })}\n\n` }],
    ["openai-responses", sse([{ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item-bad", call_id: "bad", name: tool.name, arguments: raw } }])],
    ["anthropic-messages", sse([{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "bad", name: tool.name, input: {} } }])],
  ];
  for (const [api, packet] of incomplete) {
    const { url } = await http(t, [packet]);
    const model = resolveModel(config(url, api), "p/m");
    model.apiKey = "fixture";
    await assert.rejects(new Providers().chat(model, "sys", [], [tool], new AbortController().signal, undefined, "", undefined, true), Error, api);
  }
});

const first = (cwd: string) => completion([call("once", "bash", { command: `cd '${cwd}'; node -e "require('node:fs').appendFileSync('once.txt','x')"`, timeout: 5 }), call("bad", "browser_view", raw)]);
const inspect = call("fixed", "browser_view", { tab: "C1", screenshot: false });

for (const taskMode of [false, true]) test(`bad arguments are corrected in the same ${taskMode ? "employee run" : "conversation"} without replaying successful work`, { timeout: 30000 }, async t => {
  const packets = [completion([]), completion([inspect])];
  if (taskMode) packets.push(
    completion([call("progress", "task_progress", { message: "命令和页面已验证", plan: [{ content: "执行验证：运行一次命令并核对页面", status: "completed" }] })]),
    completion([call("complete", "task_complete", { evidence: "命令成功，页面夹具确认正确", summary: "已完成验证", deliverableRefs: [] })]),
  );
  else packets.push(completion([], "已完成验证"));
  const job = taskMode ? await taskFixture(t, packets) : undefined;
  const { engine, store, cwd, chrome, requests } = job || await fixture(t, packets);
  packets[0] = first(cwd);
  const browser = t.mock.method(engine, "chromeFor", async () => chrome);
  t.mock.method(engine.handoffs, "ensureBrowserState", async () => {});
  const execute = t.mock.method(chrome, "execute", async () => ({ tabTag: "C1", pages: [{ title: "fixture" }] }));
  let sessionId: string;
  if (job) { sessionId = job.session.id; await job.employee.run(job.task); }
  else {
    const session = await store.newSession({ cwd, scene: "computer" });
    sessionId = session.id;
    await engine.run(sessionId, { role: "user", text: "执行验证：只运行一次命令并核对页面" });
  }
  assert.equal(requests.length, packets.length, "no task restart or extra provider request");
  assert.equal(await readFile(join(cwd, "once.txt"), "utf8"), "x", "the successful command is never replayed");
  assert.equal(browser.mock.callCount(), 1, "bad arguments never reach browser acquisition");
  assert.equal(execute.mock.callCount(), 1, "only the corrected call reaches the browser");
  assert.equal(execute.mock.calls[0].arguments[2]!.screenshot, false);
  const rows = await store.messages(sessionId);
  const bad = rows.find(message => message.role === "tool" && message.callId === "bad")!;
  assert.equal(bad.error, true);
  assert.match(bad.text!, /本次调用未执行/);
  assert.match(bad.text!, /不要重放已成功/);
  assert.deepEqual(rows.find(message => message.calls?.some(c => c.id === "bad"))!.calls!.find(c => c.id === "bad")!.arguments, { __invalidJson: raw });
  assert(requests[1].messages.some((message: any) => message.role === "tool" && message.tool_call_id === "bad" && message.content.includes("本次调用未执行")), "the next model request sees the tool error");
  assert.equal(rows.filter(message => message.role === "user").length, 1);
  assert(!rows.some(message => message.runtime === "turn_aborted"));
  if (job) {
    const state = await job.employee.state(), task = await job.employee.findTask(job.task.id);
    assert(task);
    assert.equal(task.status, "done");
    assert.equal(state.runs.length, 1);
    assert.equal(task.recovery, undefined);
    assert.equal(job.recover.mock.callCount(), 0, "generic task self-healing is not involved");
  }
});

test("malformed scene and completion calls cannot switch scenes or return to a caller", { timeout: 30000 }, async t => {
  const packets = [completion([call("scene-bad", "switch_scene", '{"scene": coding}')]), completion([call("complete-bad", "task_complete", '{"evidence": none}')]), completion([call("wait", "task_ask_user", { question: "等待夹具补充" })])];
  const { engine, store, employee, task, session, recover, requests } = await taskFixture(t, packets);
  session.sceneStack = [{ scene: "coding", model: "p/m", resume: "继续原调用方的任务" }];
  await store.saveSession(session);
  const events: any[] = [];
  engine.events.on("event", event => events.push(event));
  await employee.run(task);
  assert.equal(requests.length, packets.length);
  for (const id of ["scene-bad", "complete-bad"]) {
    const receipt = (await store.messages(session.id)).find(message => message.callId === id)!;
    assert.equal(receipt.error, true);
    assert.match(receipt.text!, id === "scene-bad" ? /未授权工具：switch_scene/ : /本次调用未执行/);
  }
  const saved = await store.session(session.id);
  assert.equal(saved.scene, "computer");
  assert.deepEqual(saved.sceneStack, session.sceneStack);
  assert(!events.some(event => event.type === "scene"));
  assert.equal((await employee.findTask(task.id))?.status, "waiting");
  assert.equal(recover.mock.callCount(), 0);
});

// Real loopback SSE with complete-looking tool JSON on a truncated reply. The
// provider must not commit any of it, even if a later model attempt succeeds.
const lengthPacket = (calls: any[] = [], finish = "length") => sse([{ choices: [{ delta: { content: "截断的临时内容", tool_calls: calls.map((value, index) => ({ index, ...value })) }, finish_reason: finish }] }]);
const lengthHint = (body: any) => JSON.stringify(body.messages?.at(-1) || body.input?.at(-1) || "").includes("输出长度恢复");
const appendCommand = (cwd: string, file: string, value: string) => ({ command: `cd '${cwd}'; node -e "require('node:fs').appendFileSync('${file}','${value}')"`, timeout: 5 });
const assertMissing = async (file: string) => { await assert.rejects(readFile(file), { code: "ENOENT" }); };

test("output-length recovery narrows one real model generation without replaying a confirmed receipt or changing its prefix", { timeout: 30000 }, async t => {
  const packets: PacketSource[] = [];
  const { employee, task, engine, session, store, cwd, requests, recover } = await taskFixture(t, packets);
  const prior = call("prior", "bash", appendCommand(cwd, "already.txt", "x"));
  const rejected = call("truncated", "bash", appendCommand(cwd, "forbidden.txt", "x"));
  const fresh = call("fresh", "bash", appendCommand(cwd, "fresh.txt", "x"));
  packets.push(completion([prior]), lengthPacket([rejected, call("partial", "bash", '{"command":')]),
    body => lengthHint(body) ? completion([fresh]) : lengthPacket([rejected]),
    completion([call("progress", "task_progress", { message: "两次必要操作均有真实回执", plan: [{ content: "执行验证：运行一次命令并核对页面", status: "completed" }] })]),
    completion([call("complete", "task_complete", { evidence: "原操作和新的必要操作各一次，均有真实回执", summary: "已完成验证", deliverableRefs: [] })]));
  await employee.run(task);
  assert.equal(requests.length, 5, "original tool, failed generation, one narrowed generation, normal progress and completion");
  assert(lengthHint(requests[2]), "the recovery request must change the failed generation's strategy");
  assert(!lengthHint(requests[3]), "ordinary parallel/tool execution resumes after the bounded recovery generation");
  assert.deepEqual(requests[2].messages.slice(0, -1), requests[1].messages, "same cached prefix plus only a transient tail");
  assert.deepEqual(requests[2].tools, requests[1].tools);
  assert(requests.every(r => r.max_tokens <= 4096));
  assert.equal(await readFile(join(cwd, "already.txt"), "utf8"), "x");
  assert.equal(await readFile(join(cwd, "fresh.txt"), "utf8"), "x");
  await assertMissing(join(cwd, "forbidden.txt"));
  const rows = await store.messages(session.id);
  assert.deepEqual(rows.filter(m=>m.role==="tool" && ["prior", "fresh", "truncated", "partial"].includes(m.callId!)).map(m=>m.callId), ["prior", "fresh"]);
  assert(!rows.some(m=>m.runtime==="turn_aborted" || m.calls?.some(c=>["truncated","partial"].includes(c.id)) || m.text?.includes("截断的临时内容") || m.text?.includes("输出长度恢复")), "failed output and transient guidance never become canonical history");
  assert.equal((await employee.findTask(task.id))?.status, "done");
  assert.equal(recover.mock.callCount(), 0);
  // Even if recovery succeeds in the same invocation, the actual failed
  // inference's numeric evidence survives in the existing request ledger.
  await engine.providers.flushUsage();
  const ledger=(await store.all("SELECT data FROM token_usage WHERE task=? ORDER BY id",task.id)).map(r=>JSON.parse(r.data));
  const failures=ledger.filter(r=>r.outputLengthDiagnostic);
  assert.equal(failures.length,1);
  assert.deepEqual(failures[0].outputLengthDiagnostic,{finishReason:"length",requestLimits:{max_tokens:requests[1].max_tokens}});
  assert.equal(failures[0].outcome,"failed");
  assert.equal(ledger.length,requests.length,"no extra inference or metering write");
});

test("persistent output length errors retain the four-fault recovery ceiling and never re-dispatch a truncated call", { timeout: 30000 }, async t => {
  const packets: PacketSource[] = [];
  const { employee, task, engine, session, store, cwd, requests } = await taskFixture(t, packets);
  const prior = call("prior", "bash", appendCommand(cwd, "already.txt", "x"));
  const rejected = call("truncated", "bash", appendCommand(cwd, "forbidden.txt", "x"));
  packets.push(completion([prior]), ...Array.from({length:12},()=>lengthPacket([rejected])));
  let current = task;
  for (let round=0; round<4; round++) {
    if (round) {
      await employee.update(state=> { state.tasks.find(x=>x.id===task.id)!.status="running"; });
      current = (await employee.findTask(task.id))!;
      employee.busy.set(task.id,{computer:false,session:session.id});
    }
    await employee.run(current);
    current = (await employee.findTask(task.id))!;
    assert.equal(current.recovery?.attempts, round+1);
    assert.equal(current.status,round===3?"waiting":"recovering");
  }
  assert.equal(requests.length, 6, "one prior success plus five length responses across four faults; no extra retry on each automatic recovery");
  assert.equal(requests.slice(2).filter(lengthHint).length,4,"all generation restarts after the first length error use the narrowed strategy");
  assert.equal(current.recovery?.exhausted,true);
  assert.equal(await readFile(join(cwd,"already.txt"),"utf8"),"x");
  await assertMissing(join(cwd,"forbidden.txt"));
  const rows=await store.messages(session.id);
  assert.deepEqual(rows.filter(m=>m.role==="tool"&&m.callId==="prior").map(m=>m.callId),["prior"]);
  assert(!rows.some(m=>m.callId==="truncated" || m.calls?.some(c=>c.id==="truncated")));
  const aborted=rows.filter(m=>m.runtime==="turn_aborted");
  assert.equal(aborted.length,4);
  assert.deepEqual(aborted.map(m=>m.providerOutputLength),requests.slice(2).map(r=>({finishReason:"length",requestLimits:{max_tokens:r.max_tokens}})));
  await engine.providers.flushUsage();
  const ledger=(await store.all("SELECT data FROM token_usage WHERE task=? ORDER BY id",task.id)).map(r=>JSON.parse(r.data));
  assert.equal(ledger.length,6);
  assert.deepEqual(ledger.filter(r=>r.outputLengthDiagnostic).map(r=>r.outputLengthDiagnostic),requests.slice(1).map(r=>({finishReason:"length",requestLimits:{max_tokens:r.max_tokens}})));
});

test("a narrowed output-length recovery cannot dispatch a multi-tool reply", { timeout: 30000 }, async t=>{
  const packets: PacketSource[]=[];
  const { employee, task, session, store, cwd, requests }=await taskFixture(t,packets);
  const a=call("a","bash",appendCommand(cwd,"a.txt","x"));
  const b=call("b","bash",appendCommand(cwd,"b.txt","x"));
  packets.push(lengthPacket([a]),completion([a,b]));
  await employee.run(task);
  assert.equal(requests.length,2);
  assert(lengthHint(requests[1]));
  await assertMissing(join(cwd,"a.txt"));await assertMissing(join(cwd,"b.txt"));
  assert(!(await store.messages(session.id)).some(m=>m.callId==="a" || m.callId==="b"));
  assert.equal((await employee.findTask(task.id))?.status,"recovering");
  const saved=(await employee.findTask(task.id))!;
  assert.match(saved.recovery.reason,/多个工具/,"host batch rejection is not mislabeled as another provider length response");
});

test("explicit user stop during the narrowed SSE request prevents dispatch and does not schedule another fault recovery", { timeout: 30000 }, async t=>{
  const packets: PacketSource[]=[];
  const { employee, task, session, store, cwd, requests, recover }=await taskFixture(t,packets);
  const a=call("a","bash",appendCommand(cwd,"a.txt","x"));
  let stopped: Promise<any> | undefined;
  packets.push(lengthPacket([a]), body=>{
    assert(lengthHint(body));
    stopped=employee.control({action:"stop",id:task.id});
    return completion([a]);
  });
  await employee.run(task);
  await stopped;
  assert.equal(requests.length,2);
  assert.equal((await employee.findTask(task.id))?.status,"stopped");
  assert.equal(recover.mock.callCount(),0);
  await assertMissing(join(cwd,"a.txt"));
  assert(!(await store.messages(session.id)).some(m=>m.callId==="a"));
});

test("output-length recovery respects a user-confirmation gate and retains explicit approval", { timeout: 30000 }, async t=>{
  const packets: PacketSource[]=[];
  const { employee, task, session, store, cwd, requests, recover }=await taskFixture(t,packets);
  await employee.update(s=>{
    const job=s.tasks.find(x=>x.id===task.id)!;
    job.plan=[{content:"用户确认后才能写入",status:"in_progress",gate:"user_confirm"},{content:"写入文件",status:"pending",dependsOn:[1]}];
  });
  // The production gate deliberately permits scratch-file writes. Test an
  // actual repository mutation, not a scratch command outside gate scope.
  execFileSync("git", ["init", "-q", cwd]);
  execFileSync("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "baseline"]);
  const a=call("a","bash",{command:`git -C '${cwd}' checkout -b forbid-length-gate`,timeout:5});
  const current=(await employee.findTask(task.id))!;
  packets.push(lengthPacket([a]),completion([a]),completion([call("ask","task_request_approval",{request:"是否授权写入此夹具文件？"})]));
  await employee.run(current);
  assert.equal(requests.length,3);
  assert.throws(()=>execFileSync("git", ["-C",cwd,"show-ref","--verify","--quiet","refs/heads/forbid-length-gate"]));
  const rows=await store.messages(session.id);
  const rejected=rows.find(m=>m.callId==="a");
  assert(rejected?.error,"host must reject the write under a user-confirmation gate");
  assert.match(rejected.text!,/plan_gate_blocked/);
  assert.equal((await employee.findTask(task.id))?.status,"approval");
  assert.equal(recover.mock.callCount(),0);
  assert(!lengthHint(requests[2]),"approval is normal next turn, not an extra specialized retry");
});

test("ordinary complete parallel batches do not pass through the output-length recovery restriction", { timeout: 30000 }, async t=>{
  const packets: PacketSource[]=[];
  const { employee, task, cwd, requests, recover }=await taskFixture(t,packets);
  const a=call("a","bash",appendCommand(cwd,"a.txt","x"));
  const b=call("b","bash",appendCommand(cwd,"b.txt","x"));
  packets.push(completion([a,b]),completion([call("ask","task_ask_user",{question:"需要补充夹具信息"})]));
  await employee.run(task);
  assert.equal(requests.length,2);
  assert(!requests.some(lengthHint));
  assert.equal(await readFile(join(cwd,"a.txt"),"utf8"),"x");
  assert.equal(await readFile(join(cwd,"b.txt"),"utf8"),"x");
  assert.equal((await employee.findTask(task.id))?.status,"waiting");
  assert.equal(recover.mock.callCount(),0);
});

test("an unrelated content filter failure remains a normal fault without output-length recovery", { timeout: 30000 }, async t=>{
  const packets: PacketSource[]=[];
  const { employee, task, session, store, cwd, requests }=await taskFixture(t,packets);
  const a=call("a","bash",appendCommand(cwd,"a.txt","x"));
  packets.push(lengthPacket([a],"content_filter"));
  await employee.run(task);
  assert.equal(requests.length,1);
  assert(!requests.some(lengthHint));
  await assertMissing(join(cwd,"a.txt"));
  assert(!(await store.messages(session.id)).some(m=>m.callId==="a"));
  const saved=(await employee.findTask(task.id))!;
  assert.equal(saved.status,"recovering");
  assert.equal(saved.recovery?.attempts,1);
  assert.equal(saved.recovery?.outputLength,undefined);
});

const responseCall = (id:string, name:string, args:any) => ({ type:"function_call", id:"item-"+id, call_id:id, name, arguments:JSON.stringify(args) });
const responseCompletion = (id:string, c:any) => sse([{type:"response.completed",response:{id,status:"completed",output:[c]}}]);

test("Responses recovery drops the temporary server-side continuation after the narrowed request, but ordinary continuation still works", { timeout: 30000 }, async t=>{
  const packets: PacketSource[]=[];
  const { employee, task, session, store, cwd, requests, recover }=await taskFixture(t,packets,"openai-responses");
  const first=responseCall("before","bash",appendCommand(cwd,"before.txt","x"));
  const rejected=responseCall("truncated","bash",appendCommand(cwd,"forbidden.txt","x"));
  const fresh=responseCall("after","bash",appendCommand(cwd,"after.txt","x"));
  packets.push(responseCompletion("before-response",first),
    sse([{type:"response.output_item.added",output_index:0,item:rejected},{type:"response.incomplete",response:{id:"incomplete-response",incomplete_details:{reason:"max_output_tokens"}}}]),
    b=>lengthHint(b)?responseCompletion("narrow-response",fresh):sse([{type:"response.incomplete",response:{id:"bad",incomplete_details:{reason:"max_output_tokens"}}}]),
    responseCompletion("normal-response",responseCall("read","bash",{command:"pwd",timeout:5})),
    responseCompletion("ask-response",responseCall("ask","task_ask_user",{question:"夹具确认？"})));
  await employee.run(task);
  assert.equal(requests.length,5);
  assert.equal(requests[1].previous_response_id,"before-response","normal Responses continuation works before length");
  assert(lengthHint(requests[2]));
  assert.equal(requests[2].previous_response_id,undefined,"incomplete checkpoint is not reused");
  assert.equal(requests[3].previous_response_id,undefined,"temporary instructions must not persist in the provider's response chain");
  assert(!JSON.stringify(requests[3].input).includes("输出长度恢复"));
  assert.equal(requests[4].previous_response_id,"normal-response","normal continuation resumes");
  assert.equal(await readFile(join(cwd,"before.txt"),"utf8"),"x");
  assert.equal(await readFile(join(cwd,"after.txt"),"utf8"),"x");
  await assertMissing(join(cwd,"forbidden.txt"));
  assert(!(await store.messages(session.id)).some(m=>m.callId==="truncated"));
  assert.equal(recover.mock.callCount(),0);
  assert.equal((await employee.findTask(task.id))?.status,"waiting");
});
