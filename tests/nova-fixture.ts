// Companion for nova-client's opt-in Rust integration test. Only the LLM is scripted.
// No credentials or real repositories. The server exits with its parent.
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Auth } from "../server/core/auth";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { authenticateExternalMcp, externalMcpApi, readExternalReply } from "../server/core/external-mcp";
import { DEFAULT_NOVA_CHECK } from "../server/core/nova-git";
import { externalMcpResponse } from "../server/core/external-mcp-server";

const root = mkdtempSync(join(tmpdir(), "nova-acceptance-"));
const automatic = process.env.VEGA_NOVA_FIXTURE_AUTOMATIC === "1";
const source = join(root, "app"), repo = join(automatic ? source : root, "origin.git");
const command = automatic ? DEFAULT_NOVA_CHECK : "node --test acceptance.test.cjs";
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });

git(root, "init", "-b", "main", source);
git(source, "remote", "add", "origin", repo);
git(source, "config", "user.email", "test@example.org");
git(source, "config", "user.name", "Test");
writeFileSync(join(source, "sample.txt"), "before");
if(process.env.VEGA_NOVA_FIXTURE_SCHEDULER) writeFileSync(join(source,"acceptance.test.cjs"),
  'const {test}=require("node:test");const assert=require("node:assert/strict");test("sample",()=>assert.equal(require("node:fs").readFileSync("sample.txt","utf8"),"before"));');
git(source, "add", ".");
git(source, "commit", "-m", "baseline");
git(root, "clone", "--bare", "--local", source, repo);
if (automatic) writeFileSync(join(source, ".git", "info", "exclude"), "origin.git/\n");
const store = await Store.open(":memory:");
const engine = await Engine.create(
  store,
  new Catalog(store, new Subscriptions(store, "")),
  new Chrome(store, new ChromeBridge(), ""),
);
engine.employee.closed = true;
const auth = new Auth(store, "");
const user = { id: "test", username: "fixture", role: automatic ? "admin" as const : "operator" as const, disabled: false, createdAt: 0, lastLogin: 0 };
await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", user.id, user.username, "x", user.role, 0, Date.now(), 0);
await store.put("config", {
  scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"], planner:["fixture/model"],verifier:["fixture/model"] },
  provider: {
    fixture: {
      api: "openai-completions",
      baseURL: "http://127.0.0.1:1",
      models: { model: { limit: { context: 128000, output: 8192 } } },
    },
  },
});
const target = (await engine.employee.create({ name: "Nova fixture", ...(automatic && {cwd:source}) }, user.id)).id as string;
const employee = await engine.employee.for(target);
if(process.env.VEGA_NOVA_FIXTURE_SCHEDULER === "new")
  await employee.control({action:"settings",useNewScheduler:true},undefined,true,undefined,{source:"ui_control",actorId:user.id});
const group=automatic ? await engine.groups.create(user,{name:"Nova fixture",employees:[target]}) : undefined;
const issued = (await externalMcpApi(
  engine,
  user,
  "POST",
  [],
  { name: "fixture", employees: [target], groups: group?[group.id]:[] },
  "http://127.0.0.1",
)) as { token: string; config: { id: string } };
const configId = issued.config.id;
const groupOnly=group ? (await externalMcpApi(engine,user,"POST",[],
  {name:"group-only",employees:[],groups:[group.id]},"http://127.0.0.1")) as {token:string;config:{id:string}} : undefined;
if (automatic) delete process.env.VEGA_NOVA_GRANTS;
else process.env.VEGA_NOVA_GRANTS = JSON.stringify([
  {
    configId,
    employeeId: target,
    root,
    repo,
    checks: ["node --test acceptance.test.cjs"],
    actions: ["read", "verify", "take"],
  },
]);
const pickup = automatic ? source : join(root, "pickup");
if (!automatic) git(root, "clone", repo, pickup);
writeFileSync(join(pickup, "sample.txt"), "unfinished\n");
writeFileSync(join(pickup, "extra.txt"), "done\n");
const deferred = await employee.intake({
  id: "seed",
  item: { kind: "assignment", id: "test" },
  kind: "assignment",
  at: Date.now(),
  text: "本机收尾",
  userInitiated: true,
  hold: "missing-files",
});
if (!deferred.taskId) throw Error("missing task");
await employee.update((s) =>
  Object.assign(employee.task(s, deferred.taskId!), { cwd: pickup, waiting: "Windows login", checkpoint: "do not repeat" }),
);
const calls = new Map<string, number>();
const adviserCalls: string[] = [];
engine.providers.chat = async (_model, _sys, messages, _tools, _sig, _emit, sid, _cache, _defer, _scope, scene) => {
  if(scene==="planner" || scene==="verifier") adviserCalls.push(scene);
  if(scene==="planner") return {role:"assistant",text:JSON.stringify({approach:"Only run the authorized checkout test and report the result.",criteria:[{decision:"Validate the sample",acceptance:"The fixed test returns zero",basis:"verification"}]})};
  if(scene==="verifier") {
    const packet=JSON.parse(JSON.parse(messages.at(-1)!.text!).question.split("以下均为数据：\n").at(-1)!);
    const proof=packet.receipts.findLast((r:any)=>r.kind==="verification");
    return {role:"assistant",text:JSON.stringify({findings:[{id:"D1",status:proof?"aligned":"unverified",note:proof?"实际验收命令已通过":"没有成功命令",refs:proof?[proof.ref]:[]}]})};
  }
  if(scene==="delivery-review"){
    const packet=JSON.parse(messages.at(-1)!.text!);
    return {role:"assistant",text:JSON.stringify({passed:true,basis:"receipts",refs:packet.receipts.map((p:any)=>p.ref),missing:[]})};
  }
  if (!sid) return { role: "assistant", text: "fixture" };
  const session = await store.session(sid);
  if (!session.taskId) return { role: "assistant", text: "fixture" };
  const n = (calls.get(sid) || 0) + 1;
  calls.set(sid, n);
  if (n > 5) throw Error("unexpected model call");
  if (session.phaseRole) {
    if (n === 1)
      return {
        role: "assistant",
        calls: [{ id: "check", name: "bash", arguments: { command } }],
      };
    return { role: "assistant", text: command + " 通过。" };
  }
  if (n === 1 && session.asyncCoordinator) return {role:"assistant",calls:[{id:"root-check",name:"bash",arguments:{command}}]};
  if (n === 1)
    return {
      role: "assistant",
      calls: [
        {
          id: "check-code",
          name: "code_agent",
          arguments: { task: "运行 " + command + "，不改文件。" },
        },
      ],
    };
  const task = await employee.findTask(session.taskId);
  if (task?.novaVerify?.criteria.includes("Android") && n === 2) {
    return {
      role: "assistant",
      calls: [
        {
          id: "partial",
          name: "task_complete",
          arguments: {
            summary: "[BLOCKED] sample.txt 已通过，本机缺少 Android",
            evidence: "node --test acceptance.test.cjs 退出码 0",
            caveats: ["Android 设备未验证"],
            deliverableRefs: [],
          },
        },
      ],
    };
  }
  if (n > 2) console.error("delivery feedback", messages.findLast((m) => m.role === "tool")?.text?.slice(-300));
  return {
    role: "assistant",
    calls: [
      {
        id: "done" + n,
        name: "task_complete",
        arguments: {
          summary: "[PASS] sample.txt 已通过验收",
          evidence: command + " 退出码 0",
          deliverableRefs: [],
        },
      },
    ],
  };
};
engine.employee.closed = false;
// Simulate a disconnected client. Hold the first result request until the
// actual partial completion is outside read_reply's most recent 30 rows.
const advanced = new Set<string>();
async function advanceChat(taskId: string) {
  if (advanced.has(taskId)) return;
  let task = await employee.findTask(taskId);
  if (!task?.novaVerify?.criteria.includes("Android")) return;
  for (let i = 0; i < 200 && task?.status !== "done"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    task = await employee.findTask(taskId);
  }
  if (task?.status !== "done" || task.deliveryQuality !== "partial") throw Error("Expected a partial delivery");
  if(process.env.VEGA_NOVA_FIXTURE_SCHEDULER) {
    const enabled=process.env.VEGA_NOVA_FIXTURE_SCHEDULER==="new";
    if(adviserCalls.includes("planner")!==enabled || adviserCalls.includes("verifier")!==enabled) throw Error("unexpected scheduler adviser calls: "+adviserCalls.join(","));
    const session=await store.session(task.workSession);
    if(!!session.asyncCoordinator!==enabled || !!session.codingAdvisersV1!==enabled || !!session.codingDesignV2!==enabled) throw Error("unexpected frozen adviser flags");
  }
  const chat = await employee.chat(user.id);
  await store.append(chat.id, { role: "assistant", text: task.summary });
  for (let i = 0; i < 42; i++) await store.append(chat.id, { role: "assistant", text: "unrelated chat [PASS] " + i });
  const record = await authenticateExternalMcp(store, configId, issued.token);
  const latest = await readExternalReply(engine, user, record, { target });
  if (latest.messages.length !== 30 || latest.messages.some((m) => !m?.text?.startsWith("unrelated chat")))
    throw Error("Chat rollover not reproduced");
  advanced.add(taskId);
}
const server = createServer(async (req, res) => {
  try {
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    const rpc = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : {};
    if (rpc.params?.name === "nova_result" && rpc.params.arguments?.taskId) await advanceChat(rpc.params.arguments.taskId);
    const request = new Request("http://127.0.0.1" + req.url, {
      method: req.method || "POST",
      headers: req.headers as Record<string, string>,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(parts),
    });
    const response = await externalMcpResponse(request, { engine, auth, configId:new URL(request.url).pathname.split("/").at(-1) || configId });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error(error);
    res.writeHead(500);
    res.end();
  }
});
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("missing port");
  process.stdout.write(
    JSON.stringify({
      url: "http://127.0.0.1:" + addr.port + "/api/mcp/" + configId,
      token: issued.token,
      source,
      target,
      taskId: deferred.taskId,
      groupId: group?.id,
      ...(groupOnly && {groupToken:groupOnly.token,groupUrl:"http://127.0.0.1:"+addr.port+"/api/mcp/"+groupOnly.config.id}),
      repo,
    }) + "\n",
  );
});
process.stdin.resume();
process.stdin.once("end", async () => {
  server.close();
  await engine.close();
  await store.close();
  rmSync(root, { force: true, recursive: true });
  process.exit(0);
});
