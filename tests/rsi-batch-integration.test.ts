import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { applyRsiBatch, rsiBatchPrompt, syncRsiGroups } from "../server/core/rsi-batch";
import type { Task } from "../server/core/employee";
import { Store, type Message } from "../server/core/store";

const now = Date.UTC(2026, 11, 27);
const item = (id: string): Task => ({
  id, status: "running", creatorId: "owner", owner: { token: "owner", name: "" },
  createdAt: now, profile: "worker", text: id, cwd: "/workspace/" + id,
  execution: { ownerId: "owner" }, rsi: { kind: "work", planId: "plan", source: "chat" },
});
const ready = (task: Task) => ({
  op: "ready" as const, key: "project/build", version: "commit-" + task.id, input: "ref-" + task.id, costSeconds: 200,
});
async function fixture(t: TestContext) {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const a = item("A"), b = item("B"), tasks = [a, b];
  const sa = await store.newSession({ taskId: a.id }), sb = await store.newSession({ taskId: b.id });
  a.workSession = sa.id;
  b.workSession = sb.id;
  async function prepare() {
    await applyRsiBatch(store, tasks, b, sb, { ...ready(b), op: "prepare", etaSeconds: 30 }, now);
    await applyRsiBatch(store, tasks, a, sa, ready(a), now);
  }
  async function form() {
    await prepare();
    assert.equal(a.status, "deferred");
    assert.equal(a.rsiParked, true);
    assert.equal(a.nextCheckAt, now + 30_000);
    assert.equal(syncRsiGroups(tasks, now + 1), false);
    const member = await applyRsiBatch(store, tasks, b, sb, ready(b), now + 2);
    assert.equal(a.status, "queued");
    assert.equal(a.rsiParked, undefined);
    assert.equal(a.nextCheckAt, 0);
    assert.equal(b.status, "deferred");
    assert.equal(b.rsiParked, true);
    assert.equal(member.phase, "member");
    assert.match(rsiBatchPrompt(a), /ref-B/);
    assert.doesNotMatch(rsiBatchPrompt(b), /ref-A/);
    a.status = "running";
    return member.batchId!;
  }
  const append = (m: Message) => store.append(sa.id, { at: now + 3, ...m });
  const finish = (ref: number) => applyRsiBatch(store, tasks, a, sa, { op: "finish", batchId: a.rsiBatch!.batchId!, ref }, now + 4);
  const command = (id: string, arg: string, at = now + 3) => append({
    role: "assistant", at, calls: [{ id, name: "bash", arguments: { command: "make check # " + arg } }],
  });
  return { a, b, sa, sb, store, tasks, prepare, form, append, finish, command };
}

test("RSI isolates plans, execution devices and owners before waiting", async t => {
  const { b, prepare, a } = await fixture(t);
  for (const changes of [
    { rsi: { ...b.rsi!, planId: "another" } },
    { execution: { ownerId: "owner", localAgent: true, clientId: "laptop" } },
    { execution: { ownerId: "owner", localBrowser: true, browserClientId: "pc" } },
    { creatorId: "guest" },
  ]) {
    Object.assign(a, item("A"), changes, { rsiBatch: undefined });
    await prepare();
    assert.equal(a.status, "running");
    assert.equal(a.rsiBatch?.phase, "solo");
  }
});

test("RSI survives scheduler restart, releases stale waits and preserves unrelated parks", async t => {
  const { tasks, prepare } = await fixture(t);
  await prepare();
  const restored: Task[] = JSON.parse(JSON.stringify(tasks));
  const other = { ...item("other"), status: "deferred", nextCheckAt: now + 100_000 };
  restored.push(other);
  assert.equal(syncRsiGroups(restored, now + 29_999), false);
  assert.equal(syncRsiGroups(restored, now + 30_000), true);
  assert.equal(restored[0].status, "queued");
  assert.equal(restored[0].rsiBatch?.phase, "solo");
  assert.equal(other.status, "deferred");
  assert.equal(other.nextCheckAt, now + 100_000);
  assert.equal(syncRsiGroups(restored, now + 30_001), false);
});

test("RSI refuses stale, fabricated, unbound or pending receipts and trusts the host exit status", async t => {
  const { form, append, finish, command, a, b } = await fixture(t);
  const batchId = await form();
  const shell = { role: "tool", name: "bash", commandReceipt: { exit: 0 } };
  await command("old", batchId, now);
  await command("other", "different batch");
  await command("run", batchId);
  await assert.rejects(finish(333));
  const invalid: Message[] = [
    { ...shell, callId: "old" }, { ...shell, callId: "other" }, { ...shell, callId: "run", historicalRead: true },
    { ...shell, callId: "run", retiredContextReceipt: true }, { ...shell, callId: "run", name: "read" },
    { ...shell, callId: "run", commandReceipt: { running: true as const } },
    { ...shell, callId: "run", commandReceipt: undefined, text: '{"exitCode":0}' },
  ];
  for (const message of invalid) await assert.rejects(finish((await append(message)).seq));
  assert.equal(a.rsiBatch?.phase, "leader");
  assert.equal(b.status, "deferred");
  const ref = (await append({ ...shell, callId: "run", commandReceipt: { exit: 1 }, text: "passed" })).seq;
  const step = await finish(ref);
  assert.equal(step.ok, false);
  assert.equal(b.rsiBatch?.ok, false);
  assert.equal(b.rsiBatch?.ref, a.id + "/messages/" + ref);
  assert.equal(b.status, "queued");
  assert.equal(a.status, "running");
  assert.equal(b.rsiParked, undefined);
  await assert.rejects(finish(ref));
});

test("RSI accepts background completion only for the actual launch, even after job number reuse", async t => {
  const { form, append, finish, command, b } = await fixture(t);
  const batchId = await form();
  await command("run", batchId);
  const job = { id: 7, identity: "boot:7", exit: 0 };
  await append({ role: "tool", name: "bash", callId: "run", commandReceipt: { running: true, job: 7, identity: job.identity } });
  const unrelated = { ...job, identity: "other-boot:7", exit: 2 };
  await assert.rejects(finish((await append({ role: "user", backgroundJobs: [unrelated] })).seq));
  await assert.rejects(finish((await append({ role: "user", backgroundJobs: [{ ...job, exit: null }] })).seq));
  const receipt = await append({ role: "user", backgroundJobs: [unrelated, job] });
  assert.equal((await finish(receipt.seq)).ok, true);
  assert.equal(b.status, "queued");
  assert.equal(b.rsiBatch?.phase, "result");
});

test("RSI only forwards an artifact pointer from the bound receipt without sharing stdout", async t => {
  const { store, tasks, a, b, sa, form, append, command } = await fixture(t);
  const batchId = await form();
  await command("run", batchId);
  const url = "https://ci.example.org/runs/382";
  const { seq } = await append({ role: "tool", name: "bash", callId: "run", commandReceipt: { exit: 0 },
    text: "worker log\n" + url + "?token=private" });
  const finish = (artifact: string) => applyRsiBatch(store, tasks, a, sa,
    { op: "finish", batchId, ref: seq, artifact }, now + 4);
  await assert.rejects(finish(url + "?token=private"));
  await assert.rejects(finish("https://ci.example.org/runs/383"));
  await finish(url);
  assert.equal(b.rsiBatch?.artifact, url);
  assert.doesNotMatch(rsiBatchPrompt(b), /private|worker log/);
});

test("RSI leader can release a group without publishing a synthetic result", async t => {
  const { store, tasks, a, b, sa, sb, form } = await fixture(t);
  const batchId = await form();
  const request = { op: "abort" as const, batchId };
  await assert.rejects(applyRsiBatch(store, tasks, b, sb, request, now + 5));
  await applyRsiBatch(store, tasks, a, sa, request, now + 5);
  assert.equal(b.status, "queued");
  for (const task of tasks) {
    assert.equal(task.rsiBatch?.phase, "solo");
    assert.equal(task.rsiBatch?.ok, undefined);
  }
});

test("RSI batch tool is work-only, standalone and gates task_complete while leader owes a result", async t => {
  const { Tools } = await import("../server/core/tools");
  const { Redactor } = await import("../server/core/util");
  const { store, a, form, sa } = await fixture(t);
  await form();
  const session = { ...sa, employeeId: "bot", ownerId: "owner" };
  const redactor = new Redactor();
  redactor.add("vault-secret");
  const engine = {
    store, redactors: new Map([[sa.id, redactor]]), mcpFor: () => ({}),
    employeeFor: async () => ({
      findTask: async () => a,
      rsiBatch: async (_: string, __: string, request: any) => ({ value: request, stop: true }),
    }),
  };
  const tools = await Tools.create(engine as any, session, { model: "", provider: {} } as any, new AbortController().signal, () => {});
  const offered = async () => (await tools.definitions()).some(d => d.name === "rsi_batch");
  const call = { id: "t", name: "rsi_batch", arguments: ready(a) };
  assert.equal(await offered(), false);
  tools.rsiMode = "scan";
  assert.equal(await offered(), false);
  await assert.rejects(tools.execute(call, {} as any), /unavailable|巡查/);
  tools.rsiMode = "work";
  assert.equal(await offered(), true);
  await assert.rejects(tools.execute({ id: "done", name: "task_complete",
    arguments: { summary: "done", evidence: "main#1", deliverableRefs: [] } }, {} as any), /rsi_batch finish/);
  tools.batchCalls = [call, call];
  await assert.rejects(tools.execute(call, {} as any), /单独/);
  tools.batchCalls = [call];
  await assert.rejects(tools.execute({ ...call, arguments: { ...ready(a), input: "vault-secret" } }, {} as any), /密码本/);
  const result = await tools.execute(call, {} as any);
  assert.equal(result.stop, true);
  assert.equal(result.value.key, ready(a).key);
});
