import { workerOwner } from "./worker-fixture";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Providers, type Tool } from "../server/core/provider";
import { nativeArguments } from "../server/core/util";
import { resolveModel } from "../server/core/config";
import { Store, type Message } from "../server/core/store";
import { Context } from "../server/core/context";
import { saveReviewEvidence, openReviewEvidence } from "../server/core/review-evidence-store";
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
const config = (url: string, api = "openai-completions", caps = { context: 200000, output: 4096 }) => ({
  model: "p/m",
  scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
  provider: { p: { api, baseURL: url, models: { m: { limit: caps, modalities: { input: ["text", "image"] } } } } },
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

async function fixture(t: TestContext, packets: PacketSource[], api = "openai-completions", caps?: {context:number;output:number}) {
  const { url, requests } = await http(t, packets);
  const store = await Store.open(":memory:"), cwd = await mkdtemp(join(tmpdir(), "vega-tool-json-"));
  const chrome = new Chrome(store, new ChromeBridge(), "");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), chrome);
  engine.employee.closed = true;
  t.after(async () => { await engine.close(); await store.close(); await rm(cwd, { recursive: true, force: true }); });
  await store.put("config", config(url, api, caps));
  return { engine, store, cwd, chrome, requests };
}

async function taskFixture(t: TestContext, packets: PacketSource[], api = "openai-completions", caps?: {context:number;output:number}) {
  const fixture_ = await fixture(t, packets, api, caps), { engine, store, cwd } = fixture_;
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

// Synthetic retained history, real Store and real provider HTTP. The task
// starts with already-completed reads: the fixture never invents a successful
// live operation or needs model calls to build this large starting history.
async function seedHeadroomHistory(job: Awaited<ReturnType<typeof taskFixture>>, count:number, safe=true) {
  const {store,session,cwd}=job;
  await store.append(session.id,{role:"user",text:"原始需求：只使用已授权的记录，保留以前真实执行结果，不重复修改。"});
  await writeFile(join(cwd,"prior-confirmed.txt"),"x");
  const oldRows: Message[]=[];
  async function old(id:string,name:string,chars:number,extra:Partial<Message>={}){
    const text=`BEGIN-${id} `+"甲".repeat(Math.floor(chars/2))+` MIDDLE-${id} `+"乙".repeat(Math.ceil(chars/2))+` END-${id}`;
    const args=name==="read"?{path:join(cwd,id+".txt")}:name==="browser_tabs"?{action:"goto",tab:"fixture-tab",url:"https://example.invalid/fixture"}:{command:"fixture previously checked"};
    if(name==="read")await writeFile(args.path!,text);
    const c={id,name,arguments:args};
    await store.append(session.id,{role:"assistant",calls:[c]});
    // Real immutable host evidence pointer on one read fixture; projection
    // shortening must leave the stored text & pointer exactly intact.
    const reviewEvidence=id==="safe-0"?await saveReviewEvidence(store,session,c,text,text):undefined;
    const toolReceipt=await store.append(session.id,{role:"tool",callId:id,name,text,batchReceiptV1:"main",...(reviewEvidence?{reviewEvidence}:{}),...extra});
    oldRows.push(toolReceipt);
  }
  for(let i=0;i<count;i++)await old("safe-"+i,safe?"read":"bash",i===0?8100:8000);
  // This tool name multiplexes observations and mutations. A plain long
  // canonical navigation receipt can have no dedicated effect field; it
  // must not become eligible merely because its result is textual.
  await old("navigation-mutation","browser_tabs",5800);
  await old("confirmed-mutation","bash",3000,{commandReceipt:{exit:0}});
  await old("sensitive-read","read",2500,{privateResultRef:"synthetic-non-replayable-ref"});
  await old("failed-read","read",2500,{error:true});
  await old("artifact-read","read",2500,{stepOutput:true});
  await old("unavailable-read","read",2500,{reviewEvidence:{id:"fixture-unavailable",digest:"fixture-unavailable",chars:2500,state:"unavailable"}});
  await old("protected-read","read",4000); // in the protected last two units once task input lands
  return oldRows;
}
function wireText(body:any){return JSON.stringify(body.messages||body.input);}
for(const sample of [
  {label:"128K",context:128000,output:64000,reads:3},
  {label:"1M",context:1000000,output:384000,reads:77},
])test(`context-clipped length recovery mechanically reclaims only closed old reads in ${sample.label} context, once before the narrowed retry`,{timeout:30000},async t=>{
  const packets:PacketSource[]=[];
  const job=await taskFixture(t,packets,"openai-completions",{context:sample.context,output:sample.output});
  const{employee,task,engine,store,session,cwd,requests,recover}=job;
  const originals=await seedHeadroomHistory(job,sample.reads);
  let beforeCap=0, beforeTruncated:number[]=[];
  const forbidden=call("length-unexecuted","bash",appendCommand(cwd,"forbidden.txt","x"));
  const fresh=call("now-necessary","bash",appendCommand(cwd,"fresh.txt","x"));
  packets.push(async body=>{
    beforeCap=body.max_tokens;
    beforeTruncated=(await(await Context.open(store,session.id)).state()).truncated;
    return lengthPacket([forbidden]);
  },body=>lengthHint(body) && body.max_tokens>beforeCap ? completion([fresh]):lengthPacket([forbidden]),
  completion([call("progress","task_progress",{message:"新操作完成",plan:[{content:"执行验证：运行一次命令并核对页面",status:"completed"}]})]),
  completion([call("complete","task_complete",{evidence:"新动作有真实回执，旧明细与证据保留",summary:"验证完成",deliverableRefs:[]})]));
  await employee.run(task);
  t.diagnostic(`actual first limit ${beforeCap}; original output ${sample.output}; before truncation count ${beforeTruncated.length}; actual next ${requests[1]?.max_tokens}`);
  assert(beforeCap<sample.output-256 && beforeCap>32,`genuine context-clipped first HTTP budget ${beforeCap}/${sample.output}`);
  assert.deepEqual(beforeTruncated,[],"normal ACP did not already shorten the retained reads before failure");
  assert.equal(requests.length,4,"exactly the existing bounded retry plus two normal completion turns; no summary model");
  assert(lengthHint(requests[1]));
  assert(requests[1].max_tokens>beforeCap,`actual retry cap ${requests[1].max_tokens} must improve on ${beforeCap}`);
  assert(requests.every(r=>r.max_tokens<=sample.output));
  const context=await Context.open(store,session.id),state=await context.state();
  assert(state.truncated.length>0);
  const allowed=new Set(originals.filter(row=>row.callId!.startsWith("safe-")).map(row=>row.seq!));
  assert(state.truncated.every(n=>allowed.has(n)),"only old read observations can be shortened");
  assert.equal((await context.folds()).length,0,"no semantic or mechanically degraded whole-span fold");
  const evidenceRow=originals.find(r=>r.callId==="safe-0")!;
  assert.equal(evidenceRow.reviewEvidence?.state,"captured");
  assert(state.truncated.includes(evidenceRow.seq!),"the test actually shortens an observation with durable full evidence");
  const proof=await openReviewEvidence(store,await store.session(session.id),evidenceRow,new AbortController().signal);
  assert(proof);
  assert.equal((await proof.read(0,proof.chars)).result,evidenceRow.text,"authorized immutable proof remains readable, byte-equivalent");
  const recalled=await context.recall({positions:[evidenceRow.seq]});
  assert.equal(recalled.messages.find(m=>m.seq===evidenceRow.seq)?.text,evidenceRow.text,"real recall returns the exact old text including omitted middle");
  assert(recalled.messages.some(m=>m.calls?.some(c=>c.id===evidenceRow.callId)),"paired original call is retained");
  assert(wireText(requests[1]).includes("original")&&wireText(requests[1]).includes("SQLite"));
  for(const row of originals){
    const live=await store.message(session.id,row.seq!);
    assert(live);
    assert.equal(live.text,row.text);
    assert.deepEqual(live.reviewEvidence,row.reviewEvidence);
    if(!allowed.has(row.seq!)) assert(wireText(requests[1]).includes("MIDDLE-"+row.callId),"protected/auth/effect/error receipt stays visible");
  }
  assert.equal(await readFile(join(cwd,"prior-confirmed.txt"),"utf8"),"x");
  assert.equal(await readFile(join(cwd,"fresh.txt"),"utf8"),"x");
  await assertMissing(join(cwd,"forbidden.txt"));
  assert.equal((await employee.findTask(task.id))?.status,"done");
  assert.equal(recover.mock.callCount(),0);
  await engine.providers.flushUsage();
  const ledger=(await store.all("SELECT data FROM token_usage WHERE task=? ORDER BY id",task.id)).map(r=>JSON.parse(r.data));
  assert.equal(ledger.length,requests.length);
  assert.deepEqual(ledger.filter(r=>r.outputLengthDiagnostic).map(r=>r.outputLengthDiagnostic),[{finishReason:"length",requestLimits:{max_tokens:beforeCap}}]);
});

for(const control of ["no_safe_old_reads","full_endpoint_budget","ordinary_clipped_success"] as const)
test(`adaptive output headroom leaves history untouched for ${control}`,{timeout:30000},async t=>{
  const caps=control==="full_endpoint_budget"?{context:200000,output:4096}:{context:128000,output:64000};
  const packets:PacketSource[]=[];
  const job=await taskFixture(t,packets,"openai-completions",caps);
  const{employee,task,store,session,requests,recover}=job;
  const originals=await seedHeadroomHistory(job,3,control!=="no_safe_old_reads");
  const navigation=originals.find(r=>r.callId==="navigation-mutation")!;
  const row=(await store.message(session.id,navigation.seq!))!;
  const callRow=(await store.messages(session.id)).find(m=>m.calls?.some(c=>c.id===navigation.callId));
  assert.equal(row.text,navigation.text);
  assert.equal(callRow?.calls?.find(c=>c.id===navigation.callId)?.arguments.action,"goto");
  const ask=completion([call("ask","task_ask_user",{question:"等待夹具确认"})]);
  if(control==="ordinary_clipped_success") packets.push(ask);
  else packets.push(lengthPacket(),ask);
  await employee.run(task);
  t.diagnostic(`actual first limit ${requests[0]?.max_tokens}; endpoint ${caps.output}`);
  if(control==="full_endpoint_budget") assert.equal(requests[0].max_tokens,caps.output);
  else assert(requests[0].max_tokens<caps.output-256);
  const projected=(await(await Context.open(store,session.id)).state()).truncated;
  assert(!projected.includes(navigation.seq!),"canonical browser navigation receipts cannot be mechanically shortened");
  assert(wireText(requests.at(-1)).includes("MIDDLE-navigation-mutation"),"actual wire retains the navigation receipt");
  assert.deepEqual(projected,[]);
  assert.equal(requests.length,control==="ordinary_clipped_success"?1:2);
  assert.equal((await employee.findTask(task.id))?.status,"waiting");
  assert.equal(recover.mock.callCount(),0);
});

test("unhelpful or aborted staged headroom reclaim never writes context projections", {timeout:30000},async t=>{
  const job=await taskFixture(t,[],"openai-completions",{context:128000,output:64000});
  // No employee invocation in this direct staging test; don't leave its
  // fixture-only busy lease behind for engine shutdown to wait on.
  job.employee.busy.delete(job.task.id);
  await seedHeadroomHistory(job,3);
  const ctx=await Context.open(job.store,job.session.id);
  await ctx.configure(128000,64000,100,"fixture");
  const before=await ctx.state(), originalView=await ctx.promptView();
  let staged=0;
  const rejected=await ctx.emergency(false,undefined,undefined,{outputHeadroom:{tokens:5000,signal:new AbortController().signal,
    verify:(old,newView,seqs)=>{staged=seqs.length;assert(staged>0);assert.notDeepEqual(old,newView);return 0;}}});
  assert(staged>0);assert.equal(rejected.status,"rejected");
  assert.deepEqual((await ctx.state()).truncated,before.truncated);
  assert.deepEqual(await ctx.promptView(),originalView);
  const stop=new AbortController();
  await assert.rejects(ctx.emergency(false,undefined,undefined,{outputHeadroom:{tokens:5000,signal:stop.signal,
    verify:()=>{stop.abort();return 5000;}}}),{name:"AbortError"});
  assert.deepEqual((await ctx.state()).truncated,before.truncated);
  assert.equal((await ctx.state()).generation,before.generation);
  assert.equal((await ctx.folds()).length,0);
});

test("context-clipped output recovery never repeats mechanical reclamation across the four-fault ceiling", {timeout:30000},async t=>{
  const packets:PacketSource[]=[];
  const job=await taskFixture(t,packets,"openai-completions",{context:128000,output:64000});
  const{employee,task,session,store,cwd,requests}=job;
  await seedHeadroomHistory(job,3);
  const forbidden=call("never-executed","bash",appendCommand(cwd,"forbidden.txt","x"));
  packets.push(...Array.from({length:8},()=>lengthPacket([forbidden])));
  let current=task, savedProjection:number[]=[];
  for(let round=0;round<4;round++){
    if(round){
      await employee.update(s=>{s.tasks.find(x=>x.id===task.id)!.status="running";});
      current=(await employee.findTask(task.id))!;
      employee.busy.set(task.id,{computer:false,session:session.id});
    }
    await employee.run(current);
    current=(await employee.findTask(task.id))!;
    assert.equal(current.recovery.attempts,round+1);
    assert.equal(current.status,round===3?"waiting":"recovering");
    const state=await(await Context.open(store,session.id)).state();
    if(!round){savedProjection=state.truncated;assert(savedProjection.length>0);}
    else assert.deepEqual(state.truncated,savedProjection,"scheduler recovery must not compact the same history again");
  }
  assert.equal(requests.length,5,"one proactive retry across four scheduled faults");
  assert(requests[1].max_tokens>requests[0].max_tokens);
  assert.equal(current.recovery.exhausted,true);
  await assertMissing(join(cwd,"forbidden.txt"));
  assert(!(await store.messages(session.id)).some(m=>m.callId==="never-executed"));
});

test("user stop during the context-reclaimed retry prevents any dispatch", {timeout:30000},async t=>{
  const packets:PacketSource[]=[];
  const job=await taskFixture(t,packets,"openai-completions",{context:128000,output:64000});
  const{employee,task,session,store,cwd,requests,recover}=job;
  const originals=await seedHeadroomHistory(job,3);
  const a=call("stopped-write","bash",appendCommand(cwd,"forbidden.txt","x"));
  let stopped: Promise<any>|undefined;
  packets.push(lengthPacket([a]),body=>{
    assert(lengthHint(body));
    stopped=employee.control({action:"stop",id:task.id});
    return completion([a]);
  });
  await employee.run(task);await stopped;
  assert.equal(requests.length,2);assert(requests[1].max_tokens>requests[0].max_tokens);
  assert.equal((await employee.findTask(task.id))?.status,"stopped");
  assert.equal(recover.mock.callCount(),0);
  await assertMissing(join(cwd,"forbidden.txt"));
  for(const row of originals){ const live=await store.message(session.id,row.seq!); assert(live); assert.equal(live.text,row.text); }
  assert(!(await store.messages(session.id)).some(m=>m.callId==="stopped-write"));
});

test("context-reclaimed retry cannot bypass a real user-confirmation gate", {timeout:30000},async t=>{
  const packets:PacketSource[]=[];
  const job=await taskFixture(t,packets,"openai-completions",{context:128000,output:64000});
  const{employee,task,session,store,cwd,requests,recover}=job;
  await seedHeadroomHistory(job,3);
  await employee.update(s=>{
    const t=s.tasks.find(x=>x.id===task.id)!;
    t.plan=[{content:"用户确认后才能创建分支",status:"in_progress",gate:"user_confirm"},{content:"创建分支",status:"pending",dependsOn:[1]}];
  });
  execFileSync("git",["init","-q",cwd]);
  execFileSync("git",["-C",cwd,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","--allow-empty","-qm","baseline"]);
  const a=call("blocked","bash",{command:`git -C '${cwd}' checkout -b forbid-context-gate`,timeout:5});
  packets.push(lengthPacket([a]),completion([a]),completion([call("ask","task_request_approval",{request:"允许创建该分支吗？"})]));
  await employee.run((await employee.findTask(task.id))!);
  assert.equal(requests.length,3);assert(requests[1].max_tokens>requests[0].max_tokens);
  assert.throws(()=>execFileSync("git",["-C",cwd,"show-ref","--verify","--quiet","refs/heads/forbid-context-gate"]));
  const rejected=(await store.messages(session.id)).find(m=>m.callId==="blocked");
  assert(rejected?.error);assert.match(rejected.text!,/plan_gate_blocked/);
  assert.equal((await employee.findTask(task.id))?.status,"approval");
  assert.equal(recover.mock.callCount(),0);
});

test("a canonical image-bearing observation cannot be shortened even after ordinary history projection removes its image", {timeout:30000},async t=>{
  const job=await taskFixture(t,[],"openai-completions",{context:128000,output:64000});
  job.employee.busy.delete(job.task.id);
  const {store,session,cwd}=job;
  const tiny="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB2QAAAAASUVORK5CYII=";
  await store.append(session.id,{role:"user",text:"原始图文证据请保留"});
  const original:Message[]=[];
  for(let i=0;i<7;i++){
    const id="media-read-"+i;
    await store.append(session.id,{role:"assistant",calls:[{id,name:"read",arguments:{path:join(cwd,id+".png")}}]});
    original.push(await store.append(session.id,{role:"tool",callId:id,name:"read",text:id+" "+"甲".repeat(8000),images:[{mime:"image/png",data:tiny}]}));
  }
  await store.append(session.id,{role:"user",text:"继续核查"});
  const ctx=await Context.open(store,session.id);
  await ctx.configure(128000,64000,100,"fixture");
  await ctx.trimOldImages();
  const before=await ctx.promptView();
  const evicted=before.find(m=>m.seq===original[0].seq);
  assert(original[0].images?.length && evicted && !evicted.images?.length && evicted.text!.length>2400,"real stepped image projection removes the old image, while its canonical receipt still contains media");
  let verified=0;
  const result=await ctx.emergency(false,undefined,undefined,{outputHeadroom:{tokens:4000,signal:new AbortController().signal,
    verify:()=>{verified++;return 5000;}}});
  assert.equal(result.status,"rejected");
  assert.equal(verified,0,"raw image-bearing receipts are never scheduled for a new text shortening");
  assert.deepEqual((await ctx.state()).truncated,[]);
  for(const row of original){const live=await store.message(session.id,row.seq!);assert(live);assert.deepEqual(live.images,row.images);assert.equal(live.text,row.text);}
});


// Provider transcript text is data, not a tool proposal. The first bad
// generation must be repaired inside the actual Engine run, before task-level
// recovery or any authored delivery candidate sees it.
const protocolMarker = "[protocol-fixture]";
const printedCall = (name: string, args: unknown) => "[Called tool " + name + " with " + JSON.stringify(args) + "]";
const protocolHint = (body: any) => JSON.stringify(body.messages?.at(-1) || body.input?.at(-1) || "").includes("PROTOCOL_OUTPUT_REPAIR");
const splitProtocol = (text: string, calls: any[] = []) => sse([
  ...Array.from({ length: Math.ceil(text.length / 7) }, (_, i) => ({ choices: [{ delta: { content: text.slice(i * 7, i * 7 + 7) } }] })),
  { choices: [{ delta: { ...(calls.length ? { tool_calls: calls.map((value, index) => ({ index, ...value })) } : {}) }, finish_reason: calls.length ? "tool_calls" : "stop" }] },
]);

const dsmlFragment = "</｜DSML｜ parameter_freeform?: null, ";
const dsmlReport = "# Report" + dsmlFragment;

test("DSML: only external closing tags on a complete native JSON object heal without another POST", async t => {
  const args = {tab:"C1", screenshot:false};
  const wire = JSON.stringify(args) + "\n</｜DSML｜ parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>";
  const bad = call("cleanable",tool.name,wire);
  const { url, requests } = await http(t, [
    sse([{choices:[{delta:{tool_calls:[{index:0,...call("cleanable",tool.name,wire.slice(0,-12))}]}}]},
      {choices:[{delta:{tool_calls:[{index:0,function:{arguments:wire.slice(-12)}}]},finish_reason:"tool_calls"}]}]),
    json({choices:[{message:{tool_calls:[bad]},finish_reason:"tool_calls"}]}),
  ]);
  const model = resolveModel(config(url),"p/m");
  model.apiKey = "fixture";
  const provider = new Providers();
  for (let i=0; i<2; i++) {
    const reply = await provider.chat(model,"sys",[],[tool],new AbortController().signal,undefined,"worker",undefined,true,undefined,undefined,undefined,undefined,undefined,true);
    assert.deepEqual(reply.calls,[{id:"cleanable",name:tool.name,arguments:args}]);
  }
  assert.equal(requests.length,2);
});

test("DSML: ordinary tool-enabled chats regenerate a printed invocation and only dispatch the native reply", {timeout:30000}, async t => {
  const packets: PacketSource[] = [];
  const {engine,store,cwd,requests} = await fixture(t,packets);
  const chat = await store.newSession({cwd,scene:"computer"});
  const path = join(cwd,"original.txt");
  await writeFile(path,"verified");
  const fake = '<｜DSML｜calls>\n<｜DSML｜invoke name="read"><｜DSML｜parameter name="path" string="true">never-read</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜calls>';
  packets.push(splitProtocol(fake), completion([call("real","read",{path})]), completion([],"Verified."));
  await engine.run(chat.id,{role:"user",text:"Read original.txt."});
  assert.deepEqual(requests.map(protocolHint),[false,true,false]);
  const rows = await store.messages(chat.id);
  assert(!JSON.stringify(rows).includes("never-read"));
  assert.deepEqual(rows.filter(m=>m.role==="tool").map(m=>m.callId),["real"]);
  assert.equal(rows.at(-1)?.text,"Verified.");
});

test("DSML: an interrupted report heals in the same run and completes without replaying work", {timeout:30000}, async t => {
  const packets: PacketSource[] = [];
  const { employee, task, session, store, cwd, requests, recover } = await taskFixture(t, packets);
  const file = join(cwd, "checked.txt");
  const output = {step:1,label:"验证报告",text:"验证结果：命令执行一次，已核对文件。"};
  packets.push(completion([call("once","bash",appendCommand(cwd, "checked.txt","x"))]),
    completion([call("bad","task_progress",{message:"保存",stepOutput:{...output,text:dsmlReport}})]),
    body => protocolHint(body) ? completion([call("fixed","task_progress",{
      message:"保存验证结果",stepOutput:output,plan:[{content:task.plan[0].content,status:"completed"}],
    })]) : splitProtocol(dsmlReport),
    completion([call("done","task_complete",{summary:"已完成验证",evidence:"命令执行一次，文件已核对。",deliverableRefs:[]})]));
  await employee.run(task);
  const current = await employee.findTask(task.id);
  assert.equal(requests.length,4);
  assert.deepEqual(requests.map(protocolHint),[false,false,true,false]);
  assert.equal(await readFile(file,"utf8"),"x");
  assert.equal(current?.status,"done");
  assert.deepEqual(current?.stepOutputs.map((o:any)=>o.text),[output.text]);
  assert(!JSON.stringify(await store.messages(session.id)).includes(dsmlFragment));
  assert.equal(recover.mock.callCount(),0);
});

test("DSML: split prose plus a native proposal rejects the entire batch and repairs once", {timeout:30000}, async t => {
  const packets: PacketSource[] = [];
  const { employee, task, engine, store, session, cwd, requests, recover } = await taskFixture(t, packets);
  const visible: string[] = [];
  engine.events.on("event", e => { if (e.type === "text_delta") visible.push(String(e.data)); });
  const leak = "\n<｜DSML｜ invoke name__> broken continuation</｜DSML｜ parameter>\n</｜DSML｜ invoke>";
  packets.push(splitProtocol(leak, [
    call("partial-report", "task_progress", {stepOutput:{step:1,label:"report",text:"partial draft"}}),
    call("sibling", "bash", appendCommand(cwd, "should-not-exist", "x")),
  ]), completion([call("clean-ask", "task_ask_user", {question:"Fixture question"})]));
  await employee.run(task);
  assert.equal(requests.length, 2);
  assert(protocolHint(requests[1]));
  assert.deepEqual(requests[1].messages.slice(0,-1), requests[0].messages);
  assert.equal(recover.mock.callCount(), 0);
  await assertMissing(join(cwd, "should-not-exist"));
  const rows = await store.messages(session.id);
  assert(!/DSML|partial draft|broken continuation/.test(JSON.stringify(rows) + visible.join("")));
  assert.equal(rows.filter(m => m.callId === "clean-ask").length, 1);
});

test("DSML: a broken closing tag inside JSON stepOutput is never saved, even on repeated failure", {timeout:30000}, async t => {
  const bad = call("polluted", "task_progress", {stepOutput:{step:1,label:"report",text:dsmlReport}});
  const { employee, task, store, session, requests } = await taskFixture(t, [
    json({choices:[{message:{content:null,tool_calls:[bad]},finish_reason:"tool_calls"}]}),
    completion([bad]),
  ]);
  await employee.run(task);
  assert.equal(requests.length, 2);
  assert(protocolHint(requests[1]));
  assert(!JSON.stringify(requests).includes(dsmlFragment));
  const rows = await store.messages(session.id);
  assert(!rows.some(m => m.calls?.length || m.role === "tool" || m.text?.includes(dsmlFragment)));
  const current = await employee.findTask(task.id);
  assert(!current?.stepOutputs?.length);
  assert.notEqual(current?.status,"done");
});

test("DSML: previously stored fragments stay out of worker requests without changing real receipts", async t => {
  const { url, requests } = await http(t, [completion([], "OK")]);
  const model = resolveModel(config(url), "p/m");
  model.apiKey = "fixture";
  const rows: Message[] = [
    {role:"user",text:"Explain <｜DSML｜ calls>."},
    {role:"assistant",text:"<｜DSML｜ invoke name__>",calls:[{id:"old",name:"task_progress",arguments:{stepOutput:{step:1,label:"report",text:dsmlReport}}}]},
    {role:"tool",callId:"old",name:"task_progress",text:JSON.stringify({ok:true,base:"original",text:dsmlReport})},
  ];
  const original = structuredClone(rows);
  await new Providers().chat(model, "sys", rows, [tool], new AbortController().signal, undefined, "old-worker", undefined, true, undefined, undefined, undefined, undefined, undefined, true);
  assert.deepEqual(rows, original);
  const sent = requests[0].messages;
  assert(sent.some((m:any) => m.content === rows[0].text));
  const assistant = sent.find((m:any) => m.role === "assistant");
  const receipt = sent.find((m:any) => m.role === "tool");
  assert(!JSON.stringify([assistant,receipt]).includes("DSML"));
  assert.equal(receipt.tool_call_id, assistant.tool_calls[0].id);
  assert.equal(JSON.parse(receipt.content).base,"original");
  assert.equal(JSON.parse(assistant.tool_calls[0].function.arguments).stepOutput.label,"report");
});

test("DSML: output-length finish keeps its own bounded recovery and never dispatches partial calls", {timeout:30000}, async t => {
  const bad = call("unfinished","task_progress",{stepOutput:{step:1,text:dsmlReport}});
  const { employee, task, requests, store, session } = await taskFixture(t, [
    lengthPacket([bad]), completion([call("ask","task_ask_user",{question:"Fixture question"})]),
  ]);
  await employee.run(task);
  assert.equal(requests.length,2);
  assert(lengthHint(requests[1]) && !protocolHint(requests[1]));
  assert(JSON.stringify(requests[1].messages.at(-1)).includes("原生调用"));
  assert(!(await store.messages(session.id)).some(m => m.callId === "unfinished"));
});

test("protocol output: one in-session correction of six printed calls, normal real batch and no replay or leakage", { timeout: 30000 }, async t => {
  const packets: PacketSource[] = [];
  const { employee, task, engine, session, store, cwd, requests, recover } = await taskFixture(t, packets);
  const events: any[] = [];
  engine.events.on("event", event => events.push(event));
  const prior = call("protocol-prior", "bash", appendCommand(cwd, "protocol-once.txt", "x"));
  const fake = Array.from({length:6}, (_,i) => printedCall("bash", appendCommand(cwd, "pseudo-"+i+".txt", protocolMarker))).join("\n");
  const real = Array.from({length:6}, (_,i) => call("protocol-real-"+i, "read", {path:join(cwd,"source-"+i+".txt")}));
  for(let i=0;i<6;i++) await writeFile(join(cwd,"source-"+i+".txt"),"verified fixture "+i);
  packets.push(completion([prior]), splitProtocol("<thinking>internal <thinking>nested</thinking> note</thinking>\n"+fake),
    body => protocolHint(body) ? completion(real) : splitProtocol(fake),
    completion([call("protocol-progress", "task_progress", {message:"verified fixture",plan:[{content:"\u6267\u884c\u9a8c\u8bc1\uff1a\u8fd0\u884c\u4e00\u6b21\u547d\u4ee4\u5e76\u6838\u5bf9\u9875\u9762",status:"completed"}]})]),
    completion([call("protocol-complete", "task_complete", {evidence:"Six distinct fixture files were read, plus one command receipt.",summary:"Verified fixture result",deliverableRefs:[]})]));
  await employee.run(task);
  assert.equal(requests.length, 5, "real prior, malformed text, one repair, normal progress, completion");
  assert(protocolHint(requests[2]));
  assert(!protocolHint(requests[3]));
  assert.deepEqual(requests[2].messages.slice(0,-1),requests[1].messages);
  assert.deepEqual(requests[2].tools,requests[1].tools);
  assert.equal(await readFile(join(cwd,"protocol-once.txt"),"utf8"),"x");
  for(let i=0;i<6;i++) await assertMissing(join(cwd,"pseudo-"+i+".txt"));
  const rows=await store.messages(session.id);
  assert.deepEqual(rows.filter(m=>m.role==="tool"&&m.callId?.startsWith("protocol-real-")).map(m=>m.callId).sort(),real.map(c=>c.id).sort());
  assert.equal(rows.filter(m=>m.role==="tool"&&m.callId==="protocol-prior").length,1);
  assert(!rows.some(m=>m.text?.includes(protocolMarker)||m.text?.includes("[Called tool")||m.text?.includes("<thinking>")));
  const visible=events.filter(e=>e.type==="text_delta").map(e=>String(e.data)).join("");
  assert(!visible.includes("Called tool")&&!visible.includes("<thinking>")&&!visible.includes(protocolMarker));
  assert.equal((await employee.findTask(task.id))?.status,"done");
  assert.equal(recover.mock.callCount(),0);
});

test("protocol output: complete split thinking envelope beside a genuine formal call is not a delivery body", {timeout:30000},async t=>{
  const packets: PacketSource[]=[];
  const {employee,task,engine,session,store,requests,recover}=await taskFixture(t,packets);
  const events:any[]=[];
  engine.events.on("event",event=>events.push(event));
  packets.push(splitProtocol("<thinking>not user text <thinking>nested</thinking></thinking>",[call("protocol-ask","task_ask_user",{question:"Fixture question"})]));
  await employee.run(task);
  assert.equal(requests.length,1);
  assert.equal(recover.mock.callCount(),0);
  const rows=await store.messages(session.id);
  const real=rows.find(m=>m.calls?.some(c=>c.id==="protocol-ask"));
  assert(real);
  assert.equal(real.text?.trim()||"","");
  assert.equal(rows.filter(m=>m.role==="tool"&&m.callId==="protocol-ask").length,1);
  assert(!events.filter(e=>e.type==="text_delta").map(e=>String(e.data)).join("").includes("not user text"));
});

test("protocol output: repeated malformed content never becomes an authored report or more than one repair", {timeout:30000},async t=>{
  const packets: PacketSource[]=[];
  const {employee,task,session,store,requests,recover}=await taskFixture(t,packets);
  const bad=printedCall("read",{path:"/synthetic/never-dispatched",marker:protocolMarker.repeat(40)});
  packets.push(splitProtocol(bad),splitProtocol(bad));
  await employee.run(task);
  assert.equal(requests.length,2);
  assert(protocolHint(requests[1]));
  const rows=await store.messages(session.id);
  assert(!rows.some(m=>m.calls?.length||m.role==="tool"||m.text?.includes(protocolMarker)||m.text?.includes("[Called tool")));
  const current=await employee.findTask(task.id);
  assert(current && current.status!=="done");
  assert(!JSON.stringify(current.recovery||{}).includes(protocolMarker));
  assert(recover.mock.callCount()<=1);
});



test("protocol output: an exact old effect with a new call ID blocks the whole repair batch", {timeout:30000},async t=>{
  const packets: PacketSource[]=[];
  const {employee,task,session,store,cwd,requests}=await taskFixture(t,packets);
  const args=appendCommand(cwd,"protocol-effect.txt","x");
  packets.push(completion([call("effect-original","bash",args)]),
    splitProtocol(printedCall("read",{path:"fixture"})),
    completion([call("effect-replay-new-id","bash",args),call("effect-unrelated","bash",appendCommand(cwd,"unrelated.txt","x"))]));
  await employee.run(task);
  assert.equal(requests.length,3);
  assert(protocolHint(requests[2]));
  assert.equal(await readFile(join(cwd,"protocol-effect.txt"),"utf8"),"x");
  await assertMissing(join(cwd,"unrelated.txt"));
  const rows=await store.messages(session.id);
  assert(!rows.some(m=>m.calls?.some(c=>c.id==="effect-replay-new-id"||c.id==="effect-unrelated")||m.callId==="effect-replay-new-id"||m.callId==="effect-unrelated"));
  assert.notEqual((await employee.findTask(task.id))?.status,"done");
});

test("protocol output: real report containing a literal call example and normal plain chat remain unchanged", {timeout:30000},async t=>{
  const packets: PacketSource[]=[];
  const {employee,task,engine,session,store,cwd,requests,recover}=await taskFixture(t,packets);
  const report=printedCall("read",{path:"literal/example"})+"\nThe preceding text is a literal API example, not an invocation. "+ "Original report content. ".repeat(30);
  packets.push(splitProtocol(report,[call("literal-ask","task_ask_user",{question:"Fixture question"})]));
  await employee.run(task);
  assert.equal(requests.length,1);
  assert.equal(recover.mock.callCount(),0);
  assert.equal((await store.messages(session.id)).find(m=>m.calls?.some(c=>c.id==="literal-ask"))?.text,report);
  const ordinary=printedCall("read",{path:"literal/chat"});
  packets.push(splitProtocol(ordinary));
  const chat=await store.newSession({cwd,scene:"computer"});
  await engine.run(chat.id,{role:"user",text:"Display this literal example."});
  assert.equal((await store.lastMessage(chat.id))?.text,ordinary);
  assert.equal(requests.length,2);
});

test("protocol output: the same automatic recovery does not buy another repair request", {timeout:30000},async t=>{
  const packets: PacketSource[]=[];
  const {employee,task,session,store,requests}=await taskFixture(t,packets);
  const bad=printedCall("read",{path:"/synthetic/not-run",marker:protocolMarker});
  packets.push(splitProtocol(bad),splitProtocol(bad),splitProtocol(bad));
  await employee.run(task);
  await employee.update(s=>{s.tasks.find(x=>x.id===task.id)!.status="running";});
  const live=(await employee.findTask(task.id))!;
  assert(live.recovery?.protocolOutput);
  employee.busy.set(task.id,{computer:false,session:session.id});
  await employee.run(live);
  assert.equal(requests.length,3);
  assert(protocolHint(requests[2]));
  assert(!((await store.messages(session.id)).some(m=>m.calls?.length||m.text?.includes(protocolMarker)||m.text?.includes("[Called tool"))));
});



async function resumeProtocolFixture(job: Awaited<ReturnType<typeof taskFixture>>) {
  await job.employee.update(s=>{s.tasks.find(x=>x.id===job.task.id)!.status="running";});
  const live=(await job.employee.findTask(job.task.id))!;
  job.employee.busy.set(job.task.id,{computer:false,session:job.session.id});
  await job.employee.run(live);
}

test("protocol output: host continuation must not erase previous confirmed effect from same task goal", {timeout:30000},async t=>{
  const packets:PacketSource[]=[];
  const job=await taskFixture(t,packets);
  const args=appendCommand(job.cwd,"protocol-across-wake.txt","x");
  packets.push(completion([call("prior-wake","bash",args)]),completion([],"Work remains; continuing next turn."));
  await job.employee.run(job.task);
  assert.equal(await readFile(join(job.cwd,"protocol-across-wake.txt"),"utf8"),"x");
  packets.push(splitProtocol(printedCall("read",{path:"fixture"})),
    completion([call("replay-wake","bash",args),call("other-wake","bash",appendCommand(job.cwd,"other-wake.txt","x"))]),
    completion([call("ask-wake","task_ask_user",{question:"Fixture question"})]));
  await resumeProtocolFixture(job);
  assert.equal(await readFile(join(job.cwd,"protocol-across-wake.txt"),"utf8"),"x","host continuation user row is not a new authorization");
  await assertMissing(join(job.cwd,"other-wake.txt"));
  assert.equal(job.requests.length,4);
  assert(!((await job.store.messages(job.session.id)).some(m=>m.callId==="replay-wake"||m.calls?.some(c=>c.id==="replay-wake"))));
});

test("protocol output: explicit new user-goal supplement may request the same operation again", {timeout:30000},async t=>{
  const packets:PacketSource[]=[];
  const job=await taskFixture(t,packets);
  const args=appendCommand(job.cwd,"protocol-new-goal.txt","x");
  packets.push(completion([call("prior-goal","bash",args)]),completion([],"Work remains; continuing next turn."));
  await job.employee.run(job.task);
  assert.equal(await readFile(join(job.cwd,"protocol-new-goal.txt"),"utf8"),"x");
  await job.employee.control({action:"resume",id:job.task.id,text:"Please run the last confirmed command again."},undefined,false,undefined,{source:"ui_control",actorId:"owner",actorName:"owner"});
  const newer=(await job.employee.findTask(job.task.id))!;
  assert((newer.revision||0)>(job.task.revision||0));
  assert(newer.protocolRepeat,"host verified repeat grant must bind real prior command");
  packets.push(splitProtocol(printedCall("read",{path:"fixture"})),completion([call("new-goal-repeat","bash",args)]),
    completion([call("new-goal-ask","task_ask_user",{question:"Fixture question"})]));
  await resumeProtocolFixture(job);
  assert.equal(await readFile(join(job.cwd,"protocol-new-goal.txt"),"utf8"),"xx");
  assert.equal(job.requests.length,5);
  // The next host continuation still belongs to the same human grant. The
  // durable proposal/receipt of the second command has already consumed it.
  packets.push(completion([call("repeat-again","bash",args)]));
  await resumeProtocolFixture(job);
  assert.equal(await readFile(join(job.cwd,"protocol-new-goal.txt"),"utf8"),"xx");
  assert(!((await job.store.messages(job.session.id)).some(m=>m.callId==="repeat-again"||m.calls?.some(c=>c.id==="repeat-again"))));
  assert.equal(job.requests.length,6);
});

test("protocol output: ordinary empty failure between recovery attempts cannot replenish protocol retry budget", {timeout:30000},async t=>{
  const packets:PacketSource[]=[];
  const job=await taskFixture(t,packets);
  const bad=printedCall("read",{path:"fixture",marker:protocolMarker});
  packets.push(splitProtocol(bad),splitProtocol(bad),completion([],""),splitProtocol(bad));
  await job.employee.run(job.task);
  assert.equal(job.requests.length,2);
  await resumeProtocolFixture(job);
  assert.equal(job.requests.length,3,"failed automatic recovery is a single model request");
  await resumeProtocolFixture(job);
  assert.equal(job.requests.length,4,"the intervening empty response does not renew the protocol repair");
  assert(protocolHint(job.requests[3]));
  assert(!((await job.store.messages(job.session.id)).some(m=>m.text?.includes(protocolMarker)||m.calls?.length)));
});

test("protocol output: genuine answer following a complete leading envelope survives; explicit fenced example remains literal", {timeout:30000},async t=>{
  const packets:PacketSource[]=[];
  const job=await taskFixture(t,packets);
  const answer="Actual verified answer.";
  packets.push(splitProtocol("<thinking>not a user answer</thinking>\n"+answer,[call("answer-ask","task_ask_user",{question:"Fixture question"})]));
  await job.employee.run(job.task);
  const row=(await job.store.messages(job.session.id)).find(m=>m.calls?.some(c=>c.id==="answer-ask"));
  assert.equal(row?.text?.trim(),answer);
  const fenced=""+String.fromCharCode(96,96,96)+"xml\n<thinking>literal tags</thinking>\n"+String.fromCharCode(96,96,96)+"\nThis is an explicit code example.";
  packets.push(splitProtocol(fenced,[call("literal-tag-ask","task_ask_user",{question:"Next fixture question"})]));
  await resumeProtocolFixture(job);
  const literal=(await job.store.messages(job.session.id)).find(m=>m.calls?.some(c=>c.id==="literal-tag-ask"));
  assert.equal(literal?.text,fenced);
  assert.equal(job.requests.length,2);
});

test("protocol output: actual browser phase circuit-break wrap-up isolates printed calls without any retry", {timeout:30000},async t=>{
  const packets:PacketSource[]=[];
  const {engine,store,chrome,cwd,requests}=await fixture(t,packets);
  t.mock.method(engine,"chromeFor",async()=>chrome);
  t.mock.method(engine.handoffs,"ensureBrowserState",async()=>{});
  const navigate=t.mock.method(chrome,"execute",async()=>({
    tabTag:"C3-net",
    tabs:[{tag:"C3-net",url:"chrome-error://chromewebdata/",title:"fixture.invalid",active:true}],
    pages:[{url:"chrome-error://chromewebdata/",headings:[{level:"H1",text:"This site can't be reached"}],visibleText:"ERR_SOCKS_CONNECTION_FAILED"}],
  }));
  packets.push(completion([call("wrap-delegate","browser_agent",{task:"Read fixture page."})]),
    completion([call("wrap-nav-1","browser_tabs",{action:"open",url:"https://fixture.invalid/1"})]),
    completion([call("wrap-nav-2","browser_tabs",{action:"open",url:"https://fixture.invalid/2"})]),
    splitProtocol(printedCall("browser_tabs",{action:"open",url:"https://fixture.invalid/forbidden",marker:protocolMarker})),
    completion([],"Fixture completed."));
  const parent=await store.newSession({cwd,scene:"lightweight"});
  await engine.run(parent.id,{role:"user",text:"Read fixture page."});
  assert.equal(navigate.mock.callCount(),2);
  assert.equal(requests.length,5,"root, two phase actions, terminal wrap-up, root result");
  assert(!requests.some(protocolHint),"forced wrap-up must not repair or request additional tools");
  const stages=(await store.sessionsByStageSource(parent.id)).filter(s=>s.phaseRole==="browser_agent");
  assert.equal(stages.length,1);
  const rows=await store.messages(stages[0].id);
  assert(!rows.some(m=>m.text?.includes(protocolMarker)||m.text?.includes("[Called tool")));
});



test("protocol output: unrelated authenticated supplement does not authorize a repeat", {timeout:30000},async t=>{
  const packets:PacketSource[]=[];
  const job=await taskFixture(t,packets);
  const args=appendCommand(job.cwd,"protocol-unrelated-goal.txt","x");
  packets.push(completion([call("prior-unrelated-goal","bash",args)]),completion([],"Work remains; continuing next turn."));
  await job.employee.run(job.task);
  const prev=(await job.employee.findTask(job.task.id))!;
  await job.employee.control({action:"resume",id:job.task.id,text:"Add unrelated context to the report; do not rerun any command."},undefined,false,undefined,{source:"ui_control",actorId:"owner",actorName:"owner"});
  const newer=(await job.employee.findTask(job.task.id))!;
  assert((newer.revision||0)>(prev.revision||0));
  assert.equal(newer.protocolRepeat,undefined);
  packets.push(splitProtocol(printedCall("read",{path:"fixture"})),completion([call("unrelated-goal-replay","bash",args)]),
    completion([call("ask-unrelated","task_ask_user",{question:"Fixture question"})]));
  await resumeProtocolFixture(job);
  assert.equal(await readFile(join(job.cwd,"protocol-unrelated-goal.txt"),"utf8"),"x");
  assert.equal(job.requests.length,4);
});


test("protocol output: an unauthenticated resume phrase is not permission to repeat an effect", {timeout:30000},async t=>{
  const packets:PacketSource[]=[];
  const job=await taskFixture(t,packets);
  const args=appendCommand(job.cwd,"protocol-untrusted-goal.txt","x");
  packets.push(completion([call("prior-untrusted-goal","bash",args)]),completion([],"Work remains; continuing next turn."));
  await job.employee.run(job.task);
  await job.employee.control({action:"resume",id:job.task.id,text:"Please run the last confirmed command again."});
  assert.equal((await job.employee.findTask(job.task.id))?.protocolRepeat,undefined);
  packets.push(splitProtocol(printedCall("read",{path:"fixture"})),completion([call("untrusted-goal-replay","bash",args)]));
  await resumeProtocolFixture(job);
  assert.equal(await readFile(join(job.cwd,"protocol-untrusted-goal.txt"),"utf8"),"x");
  assert.equal(job.requests.length,4);
});


test("protocol output: failed first correction durably spends the same-goal repair budget", {timeout:30000},async t=>{
  const packets:PacketSource[]=[];
  const job=await taskFixture(t,packets);
  const bad=printedCall("read",{path:"fixture",marker:protocolMarker});
  packets.push(splitProtocol(bad),completion([],""),splitProtocol(bad),completion([call("unwanted-repeat","read",{path:join(job.cwd,"missing")})]));
  await job.employee.run(job.task);
  assert.equal(job.requests.length,2);
  await resumeProtocolFixture(job);
  assert.equal(job.requests.length,3,"first correction failure is not a new recovery budget");
  assert(!((await job.store.messages(job.session.id)).some(m=>m.calls?.some(c=>c.id==="unwanted-repeat"))));
});

test("protocol output: prior redacted effect cannot be replayed under a fresh call ID", {timeout:30000},async t=>{
  const packets:PacketSource[]=[];
  const job=await taskFixture(t,packets);
  const secret="synthetic-fixture-secret-923455";
  const args=appendCommand(job.cwd,"redacted-effect.txt","x");
  // The harmless shell comment carries a synthetic secret. No real provider
  // credential is used. The same effect must write only once.
  const command=String(args.command)+" # "+secret;
  packets.push(()=>{
    job.engine.redactors.get(job.session.id)!.add(secret);
    return completion([call("redacted-prior","bash",{...args,command})]);
  },splitProtocol(printedCall("read",{path:"fixture"})),completion([call("redacted-replay","bash",{...args,command})]));
  await job.employee.run(job.task);
  const first=(await job.store.messages(job.session.id)).find(m=>m.calls?.some(c=>c.id==="redacted-prior"))!;
  assert(first.calls?.some(c=>JSON.stringify(c.arguments).includes("[credential redacted]")));
  assert(!JSON.stringify(first).includes(secret));
  assert.equal(await readFile(join(job.cwd,"redacted-effect.txt"),"utf8"),"x");
  assert(!((await job.store.messages(job.session.id)).some(m=>m.calls?.some(c=>c.id==="redacted-replay"))));
});


test("protocol output: provably different non-secret command remains eligible after a redacted effect", {timeout:30000},async t=>{
  const packets:PacketSource[]=[];
  const job=await taskFixture(t,packets);
  const secret="synthetic-fixture-distinct-99442";
  const first=appendCommand(job.cwd,"distinct-first.txt","x");
  const second=appendCommand(job.cwd,"distinct-second.txt","y");
  await writeFile(join(job.cwd,"distinct-readable.txt"),"readable");
  packets.push(()=>{
    job.engine.redactors.get(job.session.id)!.add(secret);
    return completion([call("distinct-prior","bash",{...first,command:String(first.command)+" # "+secret})]);
  },splitProtocol(printedCall("read",{path:"fixture"})),completion([call("distinct-next","bash",second),call("distinct-read","read",{path:join(job.cwd,"distinct-readable.txt")})]),
  completion([call("distinct-ask","task_ask_user",{question:"Next?"})]));
  await job.employee.run(job.task);
  assert.equal(await readFile(join(job.cwd,"distinct-first.txt"),"utf8"),"x");
  assert.equal(await readFile(join(job.cwd,"distinct-second.txt"),"utf8"),"y");
  const rows=await job.store.messages(job.session.id);
  assert.equal(rows.filter(m=>m.role==="tool"&&m.callId==="distinct-read").length,1);
  assert.equal(job.requests.length,4);
});


test("protocol output: spent correction survives a durable SQLite close and engine restart", {timeout:30000},async t=>{
  const bad=printedCall("read",{path:"fixture",marker:protocolMarker});
  const packets:PacketSource[]=[splitProtocol(bad),completion([],""),splitProtocol(bad),completion([call("restart-must-not-run","read",{path:"fixture"})])];
  const {url,requests}=await http(t,packets),cwd=await mkdtemp(join(tmpdir(),"vega-protocol-durable-"));
  const database=join(cwd,"fixture.db");
  let store=await Store.open(database);
  const newEngine=(s:Store)=>Engine.create(s,new Catalog(s,new Subscriptions(s,"")),new Chrome(s,new ChromeBridge(),""));
  let engine=await newEngine(store);
  engine.employee.closed=true;
  t.after(async()=>{await engine.close();await store.close();await rm(cwd,{recursive:true,force:true});});
  await store.put("config",config(url));
  await workerOwner(store);
  let employee=await engine.employee.for((await engine.employee.create({name:"Protocol restart fixture",cwd},"owner")).id);
  const id="restart-protocol",eid=employee.employeeId;
  const session=await store.newSession({cwd,employeeId:eid,asyncCoordinator:true,taskId:id,ownerId:"owner",scene:"computer"});
  await employee.update(s=>{s.tasks.push({id,text:"Read the fixture",status:"running",profile:"lightweight",cwd,createdAt:Date.now(),owner:{token:"",name:"owner"},workSession:session.id});});
  employee.busy.set(id,{computer:false,session:session.id});
  await employee.run((await employee.findTask(id))!);
  assert.equal(requests.length,2);
  const marker=await store.object("protocol-repair-budget-v1",session.id);
  assert(marker);
  await engine.close();await store.close();
  store=await Store.open(database);
  engine=await newEngine(store);engine.employee.closed=true;
  assert.deepEqual(await store.object("protocol-repair-budget-v1",session.id),marker);
  employee=await engine.employee.for(eid);
  await employee.update(s=>{s.tasks.find(x=>x.id===id)!.status="running";});
  employee.busy.set(id,{computer:false,session:session.id});
  await employee.run((await employee.findTask(id))!);
  assert.equal(requests.length,3);
  assert(!((await store.messages(session.id)).some(m=>m.calls?.some(c=>c.id==="restart-must-not-run"))));
});
