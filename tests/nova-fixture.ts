import { fixturePacket, fixtureReview } from "./model-text-fixture";
import { readAdvisorPacket, readVerifierPacket } from "./advisor-packet-fixture";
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
import { externalMcpResponse } from "../server/core/external-mcp-server";

const root = mkdtempSync(join(tmpdir(), "nova-acceptance-"));
const source = join(root, "app"),
  repo = "https://github.com/fixture/nova-handoff.git";
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });

git(root, "init", "-b", "main", source);
git(source, "remote", "add", "origin", repo);
git(source, "config", "user.email", "test@example.org");
git(source, "config", "user.name", "Test");
writeFileSync(join(source, "sample.txt"), "before");
git(source, "add", ".");
git(source, "commit", "-m", "baseline");

const store = await Store.open(":memory:");
const engine = await Engine.create(
  store,
  new Catalog(store, new Subscriptions(store, "")),
  new Chrome(store, new ChromeBridge(), ""),
);
engine.employee.closed = true;
const auth = new Auth(store, "");
const user = { id: "test", username: "fixture", role: "admin" as const, disabled: false, createdAt: 0, lastLogin: 0 };
await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", user.id, user.username, "x", user.role, 0, Date.now(), 0);
await store.put("config", {
  scenes: {
    lightweight: ["fixture/model"],
    coding: ["fixture/model"],
    computer: ["fixture/model"],
    planner: ["fixture/model"],
    verifier: ["fixture/model"],
  },
  provider: {
    fixture: {
      api: "openai-completions",
      baseURL: "http://127.0.0.1:1",
      models: { model: { limit: { context: 128000, output: 8192 } } },
    },
  },
});
const target = (await engine.employee.create({ name: "Nova fixture", cwd: source }, user.id)).id as string;
const noGitTarget = (await engine.employee.create({ name: "No-Git Bot" }, user.id)).id as string;
const employee = await engine.employee.for(target);
const noGitEmployee = await engine.employee.for(noGitTarget);
if (process.env.VEGA_NOVA_FIXTURE_SCHEDULER === "stale-off") {
  await employee.control({ action: "settings", useNewScheduler: false }, undefined, true, undefined, {
    source: "ui_control",
    actorId: user.id,
  });
}
const group = await engine.groups.create(user, { name: "Nova fixture", employees: [target] });
const issued = (await externalMcpApi(
  engine,
  user,
  "POST",
  [],
  { name: "fixture", employees: [target, noGitTarget], groups: [group.id] },
  "http://127.0.0.1",
)) as { token: string; config: { id: string } };
const configId = issued.config.id;
const groupOnly = (await externalMcpApi(
  engine,
  user,
  "POST",
  [],
  { name: "group-only", employees: [], groups: [group.id] },
  "http://127.0.0.1",
)) as { token: string; config: { id: string } };
delete process.env.VEGA_NOVA_GRANTS;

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
  Object.assign(employee.task(s, deferred.taskId!), {
    cwd: source,
    summary: "单测已完成，待 Windows 实机验证",
    waiting: "Windows login",
    checkpoint: "do not repeat",
  }),
);

const noGitDeferred = await noGitEmployee.intake({
  id: "seed-nogit",
  item: { kind: "assignment", id: "test-nogit" },
  kind: "assignment",
  at: Date.now(),
  text: "整理竞品调研摘要",
  userInitiated: true,
  hold: "missing-files",
});
if (!noGitDeferred.taskId) throw Error("missing no-git task");
await noGitEmployee.update((s) =>
  Object.assign(noGitEmployee.task(s, noGitDeferred.taskId!), {
    status: "done",
    summary: "竞品调研已完成",
  }),
);

const calls = new Map<string, number>();
engine.providers.chat = async (_model, _sys, _messages, _tools, _sig, _emit, sid, _cache, _defer, _scope, scene) => {
  if (scene === "planner") {
    return {
      role: "assistant",
      text: JSON.stringify({
        approach: "Review the handoff request and complete it cleanly.",
        criteria: [{ decision: "Complete handoff", acceptance: "Summary reported", basis: "direct" }],
      }),
    };
  }
  if (scene === "verifier") {
    const packet = readVerifierPacket(readAdvisorPacket(_messages.at(-1)!.text!).question);
    const ref = packet.sources?.at(-1)?.ref;
    return {
      role: "assistant",
      text: JSON.stringify({
        findings: [{ id: "D1", status: "aligned", note: "已核对任务结果", refs: ref ? [ref] : [] }],
      }),
    };
  }
  if (scene === "delivery-review") {
    const packet = fixturePacket(_messages.at(-1)!.text!);
    return {
      role: "assistant",
      text: fixtureReview(_messages.at(-1)!.text!, { passed: true,
        basis: packet.receipts?.length ? "receipts" : "answer",
        refs: (packet.receipts || []).map((p: any) => p.ref),
        missing: [],
      }),
    };
  }
  if (!sid) return { role: "assistant", text: "收到，已处理完成" };
  const session = await store.session(sid);
  if (!session.taskId) return { role: "assistant", text: "群聊已收到并完成核对" };
  const n = (calls.get(sid) || 0) + 1;
  calls.set(sid, n);
  if (n > 8) throw Error("unexpected model call");
  const emp = session.employeeId === noGitTarget ? noGitEmployee : employee;
  const task = await emp.findTask(session.taskId);
  if (n === 1 && session.asyncCoordinator && session.employeeId === target) {
    return {
      role: "assistant",
      calls: [{ id: "check-sample", name: "bash", arguments: { command: "git show --check HEAD" } }],
    };
  }
  if (task?.text.includes("Android")) {
    return {
      role: "assistant",
      calls: [
        {
          id: "partial" + n,
          name: "task_complete",
          arguments: {
            summary: "sample.txt 已核对，本机缺少 Android",
            evidence: "已检查相关说明",
            caveats: ["Android 设备未验证"],
            deliverableRefs: [],
          },
        },
      ],
    };
  }
  return {
    role: "assistant",
    calls: [
      {
        id: "done" + n,
        name: "task_complete",
        arguments: {
          summary: "任务已完成",
          evidence: "核对通过",
          deliverableRefs: [],
        },
      },
    ],
  };
};
engine.employee.closed = false;

const advanced = new Set<string>();
async function advanceChat(taskId: string) {
  if (advanced.has(taskId)) return;
  let task = await employee.findTask(taskId);
  if (!task?.text.includes("Android")) return;
  for (let i = 0; i < 200 && task?.status !== "done"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    task = await employee.findTask(taskId);
  }
  if (task?.status !== "done") throw Error("Expected task to finish");
  const chat = await employee.chat(user.id);
  await store.append(chat.id, { role: "assistant", text: task.summary });
  for (let i = 0; i < 42; i++) await store.append(chat.id, { role: "assistant", text: "unrelated chat " + i });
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
    const response = await externalMcpResponse(request, {
      engine,
      auth,
      configId: new URL(request.url).pathname.split("/").at(-1) || configId,
    });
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
      noGitTarget,
      taskId: deferred.taskId,
      noGitTaskId: noGitDeferred.taskId,
      groupId: group.id,
      groupToken: groupOnly.token,
      groupUrl: "http://127.0.0.1:" + addr.port + "/api/mcp/" + groupOnly.config.id,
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
