import { test } from "node:test";
import assert from "node:assert/strict";
import { AsyncCoordinator } from "../server/core/async-coordinator";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { Store, type Message } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { Redactor } from "../server/core/util";

test("completed login-page inspection can resume the same work without forwarding a credential", async () => {
  const store = await Store.open(":memory:");
  const root = await store.newSession({ employeeId: "bot", taskId: "t", asyncCoordinator: true, phaseToolsFrozen: ["browser_agent"] });
  const secret = "synthetic-do-not-forward";
  const guard = new Redactor();
  guard.add(secret);
  const runs: string[] = [];
  const c = new AsyncCoordinator(root, 2, async (call, _phase, _control, onStage) => {
    runs.push(call.id);
    onStage("page");
    if (runs.length === 1) {
      assert.equal(call.arguments.task, "仅观察，先不要登录");
      return { stageId: "page", outcome: { value: {
        status: "completed", verificationStatus: "verified", result: "页面状态：登录页（未登录）",
        observations: [{ ref: "page#1" }], next: "private hint must not be copied",
      } } };
    }
    assert.equal(call.arguments.resumePhase, "page");
    assert.equal(call.arguments.task, "按原授权在当前页自行核对密码本，只读查看");
    return { stageId: "page", outcome: { value: { status: "completed", result: "普通内容" } } };
  }, assert.fail, text => guard.text(text));
  const drain = async () => {
    c.launch();
    await c.wait({ steer: [] }, new AbortController().signal);
    const rows: Message[] = [];
    await c.flush(store, m => rows.push(m));
    assert.equal(rows.length, 1);
    return JSON.parse(rows[0].text!.split("\n").slice(1).join("\n"));
  };
  const reject = (error: Error) => {
    assert.match(error.message, /未发送/);
    assert.match(error.message, /专家.*密码本/);
    assert(!error.message.includes(secret));
    return true;
  };
  try {
    c.seq = 1;
    const delegate = (task: string) => c.accept({ name: "delegate", id: "open", arguments: { scene: "computer", scope: "fixture", task } });
    assert.throws(() => delegate(secret), reject);
    assert(!c.busy);
    const target = delegate("仅观察，先不要登录").phaseWork!.id;
    const first = await drain();
    assert.equal(first.workId, target);
    assert.equal(first.status, "completed");
    assert.match(first.next, /observations.ref/);
    assert.match(first.loginGuide, /原任务.*授权/);
    assert.match(first.loginGuide, /send_message.*workId/);
    assert(!JSON.stringify(first).includes("private hint"));
    assert.deepEqual(runs, ["open"], "a login page is not permission to log in or schedule a retry");
    c.seq = 2;
    const send = (message: string) => c.accept({ name: "send_message", id: "continue", arguments: { target, message } });
    assert.throws(() => send(secret), reject);
    assert(!c.busy);
    send("按原授权在当前页自行核对密码本，只读查看");
    const final = await drain();
    assert.equal(final.loginGuide, undefined);
    assert.deepEqual(runs, ["open", "continue"]);
    assert(!JSON.stringify(await store.messages(root.id)).includes(secret));
  } finally { await c.close(); await store.close(); }
});

// Real employee task, session isolation, vault and policy path. Only model replies
// and the observation are fixtures; no site or commercial provider is contacted.
test("browser phase owns the scoped vault lookup; the coordinator gets only a receipt", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const vision = { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } };
    await store.put("config", { model: "p/main", scenes: { lightweight: ["p/main"], scheduler_main: ["p/main"], computer: ["p/page"] },
      provider: { p: { api: "openai-completions", baseURL: "https://unused.test", models: { main: vision, page: vision } } } });
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, Date.now(), 0);
    const emp = await engine.employee.for((await engine.employee.create({ name: "Fixture", cwd: process.cwd() }, "owner")).id);
    const secret = "fixture-only-private-marker";
    const entry = await emp.vault.save({ name: "Fixture portal", type: "login", condition: "仅限合成门户登录", content: secret });
    const {value:{id}} = await emp.execute("", { action:"add", kind:"todo", text:"仅授权检查合成门户登录条件，不要提交表单",workKind:"general" });
    await emp.update(s => { emp.task(s, id).status = "running"; });
    const url = "https://portal.example.test/login";
    engine.browsers.peek = () => engine.chrome as any;
    const call = (name: string, args: Record<string,unknown>) => ({ role: "assistant" as const, calls: [{ id: "fixture-"+name, name, arguments: args }] });
    let main = 0, page = 0, judge = 0, phaseId = "";
    let stageSawSecret = false;
    const descriptions = new Map<string,string>();
    const parentPackets: string[] = [];
    engine.providers.chat = async (model, _system, rows, defs, _signal, _emit, key, _cache, _defer, _scope, scene) => {
      if (scene === "vault-use") {
        judge++;
        const input = JSON.parse(rows[0].text!);
        assert.equal(input.pages[0].url, url);
        assert(!JSON.stringify(rows).includes(secret));
        return call("check_credential_use", { allowed:true, reason:"合成页与测试条目相符",pageUrl:url });
      }
      if (model.selection === "p/page") {
        page++;
        phaseId = key!;
        for (const d of defs) descriptions.set("page/"+d.name, d.description);
        if (page === 1) {
          engine.chrome.observations.set(phaseId+":tab", { tabTag:"tab", pages:[{ url, title:"Fixture portal",visibleText:"Password" }] } as any);
          return call("vault_list",{});
        }
        if (page === 2) {
          assert(JSON.stringify(rows).includes(entry.id));
          return call("vault_get", { credentialId:entry.id, purpose:"在合成门户核对授权登录条件",url });
        }
        stageSawSecret ||= JSON.stringify(rows).includes(secret);
        return {role:"assistant",text:"已核对合成门户登录页，未提交表单。"};
      }
      if (defs.some(d=>d.name==="task_complete")) {
        parentPackets.push(JSON.stringify(rows));
        for (const d of defs) descriptions.set("main/"+d.name, d.description);
        if (++main === 1) return call("vault_list", {});
        if (main === 2) return call("delegate",{scene:"computer",scope:"fixture",task:"在已授权的合成门户核对密码本适用条件，禁止提交表单"});
        return call("task_ask_user",{question:"合成验证结束，是否停止？"});
      }
      return { role:"assistant", text:"仅测试" };
    };
    emp.busy.set(id,{session:"",computer:false});
    try { await emp.run(emp.task(await emp.state(), id)); } finally { emp.busy.clear(); }
    const sid = (await emp.findTask(id))!.workSession!;
    const parent = await store.messages(sid);
    assert.equal(judge, 1, JSON.stringify(parent.map(m=>[m.name,m.error])));
    const stage = await store.messages(phaseId);
    assert.deepEqual(stage.filter(m=>m.role === "tool").map(m=>[m.name,!!m.error]), [["vault_list",false],["vault_get",false]]);
    assert(stageSawSecret);
    assert.notEqual(phaseId,sid);
    assert(parent.some(m=>m.agentPhase?.name==="browser_agent"));
    assert.match(parent.find(m=>m.name==="vault_list")!.text!, /主控不代取/);
    assert(parentPackets.at(-1)?.includes("loginGuide"), "model-facing receipt carries the continuation guidance");
    assert(!parent.some(m=>m.name==="vault_get"));
    assert(!JSON.stringify([parent, parentPackets, stage]).includes(secret));
    assert.match(descriptions.get("main/delegate")!, /专家.*密码本/);
    assert.match(descriptions.get("main/send_message")!, /凭据/);
    assert.match(descriptions.get("main/vault_get")!, /主控.*代取/);
    assert.match(descriptions.get("page/vault_get")!, /自行.*当前.*登录页/);
    assert(!descriptions.has("page/send_message"));
  } finally { await engine.close(); await store.close(); }
});
