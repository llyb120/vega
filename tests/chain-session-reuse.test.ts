import { test } from "node:test";
import assert from "node:assert/strict";
import { Store, type Message } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { DeliveryReview } from "../server/core/delivery-review";
import { AsyncCoordinator } from "../server/core/async-coordinator";
import { mainCoverage } from "../server/core/phase-context";
import { Redactor } from "../server/core/util";
import type { Task } from "../server/core/employee";
import { employeeCall } from "./public-call";

async function adminEmployeeFixture() {
  const store = await Store.open(":memory:");
  await store.run(
    "INSERT INTO web_users (id, username, password, role, disabled, createdAt, lastLogin) VALUES (?, ?, 'hash', 'admin', 0, ?, 0)",
    "owner",
    "owner",
    Date.now(),
  );
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", {
    model: "p/code",
    scenes: { lightweight: ["p/light"], coding: ["p/code"], scheduler_main: ["p/light"], audit: ["p/audit"] },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: Object.fromEntries(["light", "code", "audit"].map((id) => [id, { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } }])),
      },
    },
  });
  const createdEmp = await engine.employee.create({ name: "Chain Session Bot" }, "owner");
  const employee = await engine.employee.for(createdEmp.id);
  await employee.update((s) => { s.useNewScheduler = true; });
  await employee.chat("owner");

  const add = async (text: string, extra: Record<string, unknown> = {}) => {
    const res = await employee.execute("", { action: "add", kind: "todo", text, ...extra });
    return employee.task(await employee.state(), res.value.id);
  };
  const runTask = async (job: Task) => {
    await employee.update((state) => { employee.task(state, job.id).status = "running"; });
    const current = employee.task(await employee.state(), job.id);
    employee.busy.set(job.id, { computer: false, session: "" });
    await employee.run(current);
    return employee.task(await employee.state(), job.id);
  };
  return { store, engine, employee, add, runTask };
}

const empCall = (id: string, args: any) => ({ role: "assistant", calls: [{ id, ...employeeCall(args) }] });

test("new scheduler: linear follow_up reuses workSession with cycleBoundarySeq while second branch isolates cleanly", async () => {
  const f = await adminEmployeeFixture();
  try {
    let seenFollowUpPrompt = "";
    let seenFollowUpHistoryLen = 0;

    f.engine.providers.chat = async (model, _system, messages) => {
      if (model.selection === "p/audit") {
        const payload = JSON.parse(messages[0].text!);
        const refs = (payload.receipts || []).filter((r: any) => r.ok).map((r: any) => r.ref);
        return { role: "assistant", text: JSON.stringify({ passed: true, basis: refs.length ? "receipts" : "answer", refs, missing: [] }) };
      }
      const userMsgs = messages.filter((m) => m.role === "user" && m.runtime !== "dynamic");
      const latest = userMsgs.at(-1)?.text || "";
      if (latest.includes("第二轮追问")) {
        seenFollowUpPrompt = latest;
        seenFollowUpHistoryLen = userMsgs.length;
        return empCall("c2", { action: "complete", deliverableRef: [], text: "第二轮整理完成", summary: "第二轮整理完成" });
      }
      if (latest.includes("并行分支追问")) {
        return empCall("c3", { action: "complete", deliverableRef: [], text: "分支完成", summary: "分支完成" });
      }
      return empCall("c1", { action: "complete", deliverableRef: [], text: "第一轮交付结论：alpha=42", summary: "第一轮交付完成" });
    };

    const t1 = await f.runTask(await f.add("第一轮分析任务"));
    assert.equal(t1.status, "done");
    assert.ok(t1.workSession, "root task has a workSession");
    assert.ok((t1.cycleEndSeq || 0) > 0, "completed task records cycleEndSeq");

    // Linear follow_up #2 reuses t1.workSession
    const t2 = await f.runTask(await f.add("第二轮追问：把结论整理成要点", { parentTaskId: t1.id, relation: "follow_up" }));
    assert.equal(t2.status, "done");
    assert.equal(t2.workSession, t1.workSession, "linear follow_up reuses parent workSession for KV cache continuity");
    assert.equal(t2.inheritedWorkSession, true);
    assert.ok((t2.cycleBoundarySeq || 0) > 0, "follow_up records non-zero cycleBoundarySeq");
    assert.match(seenFollowUpPrompt, /同链续接/, "uses lightweight epoch header");
    assert.doesNotMatch(seenFollowUpPrompt, /\[前置任务链上下文\]/, "skips redundant 4000-char chainContext dump");
    assert.ok(seenFollowUpHistoryLen >= 2, "full prior conversation remains in message history");

    // Second follow_up branching from the same parent t1 MUST NOT collide on t1.workSession
    const t3 = await f.runTask(await f.add("并行分支追问：换个角度重算", { parentTaskId: t1.id, relation: "follow_up" }));
    assert.equal(t3.status, "done");
    assert.notEqual(t3.workSession, t1.workSession, "second branch from same parent gets an isolated session");
  } finally {
    await f.engine.close();
    await f.store.close();
  }
});

test("evidence rigor on shared chain session: prior-epoch receipts never certify new writes or coverage, and pure follow-up exposes priorReceipts separately", async () => {
  const store = await Store.open(":memory:");
  try {
    const root = await store.newSession({ taskId: "t2", chainId: "ch1", ownerId: "alice", employeeId: "agent", asyncCoordinator: true });
    const signal = new AbortController();
    const redact = new Redactor();

    // Epoch 1 (seq 1..4): read external fact + passing test
    // Epoch 2 (seq > 4): boundary = 4
    const rows: Message[] = [
      { role: "user", seq: 1, text: "Epoch 1 task" },
      { role: "assistant", seq: 2, calls: [{ id: "e1_read", name: "read", arguments: { path: "/repo/data.txt" } }] },
      { role: "tool", seq: 3, callId: "e1_read", name: "read", text: "PRICE_ALPHA=199 USD" },
      { role: "tool", seq: 4, name: "bash", text: '{"exitCode":0,"stdout":"all tests passed"}' },
    ];

    const epoch2Task: Task = {
      id: "t2",
      chainId: "ch1",
      text: "修改 /repo/app.ts 并验证",
      workSession: root.id,
      profile: "lightweight",
      status: "running",
      createdAt: Date.now(),
      cwd: "/repo",
      owner: { token: "alice", name: "Alice" },
      cycleBoundarySeq: 4,
      inheritedWorkSession: true,
    };

    // 1. Coverage in Epoch 2 MUST NOT match Epoch 1's seq=3 receipt
    await assert.rejects(
      () => mainCoverage(store, root, epoch2Task, { items: [{ id: "alpha", status: "verified", evidence: "PRICE_ALPHA=199 USD" }] }),
      /缺少本阶段成功工具回执/,
    );

    // 2. Unverified write in Epoch 2 MUST be blocked by fileReview even though Epoch 1 had exitCode=0 at seq=4
    const writeRows: Message[] = [
      ...rows,
      { role: "user", seq: 5, text: "Epoch 2 task" },
      { role: "assistant", seq: 6, calls: [{ id: "e2_write", name: "write", arguments: { path: "/repo/app.ts", content: "export const x = 2;" } }] },
      { role: "tool", seq: 7, callId: "e2_write", name: "write", text: "ok" },
    ];
    let auditorCalled = false;
    const revWrite = new DeliveryReview(store, root, signal.signal, async () => {
      auditorCalled = true;
      return JSON.stringify({ passed: true, basis: "receipts", refs: ["main#4"], missing: [] });
    }, redact);
    const writeDecision = await revWrite.check(epoch2Task, writeRows, {
      evidence: "参考 main#4 测试通过",
      summary: "已修改",
      body: "修改了 app.ts",
      files: [],
      waived: [],
    });
    assert.equal(writeDecision.passed, false, "Epoch 1 passing test cannot certify an unverified Epoch 2 write");
    assert.equal(auditorCalled, false, "blocked deterministically before calling auditor");

    // 3. Pure reorganization follow-up (zero new work tools) citing main#3 exposes it ONLY in segregated priorReceipts
    let capturedInput: any;
    const revPure = new DeliveryReview(store, root, signal.signal, async (raw) => {
      capturedInput = JSON.parse(raw);
      return JSON.stringify({ passed: true, basis: "receipts", refs: ["main#3"], missing: [] });
    }, redact);
    const pureTask: Task = { ...epoch2Task, text: "把刚才查到的 PRICE_ALPHA 整理成一句话" };
    const pureDecision = await revPure.check(pureTask, [...rows, { role: "user", seq: 5, text: "整理成一句话" }], {
      evidence: "引用 m00003",
      summary: "PRICE_ALPHA 为 199 USD",
      body: "根据前序结果，PRICE_ALPHA=199 USD。",
      files: [],
      waived: [],
    });
    assert.equal(pureDecision.passed, true);
    assert.equal(capturedInput.receipts.length, 0, "prior-epoch receipt is NOT mixed into current-epoch receipts");
    assert.equal(capturedInput.priorReceipts.length, 1, "cited prior-epoch receipt is surfaced in segregated priorReceipts");
    assert.equal(capturedInput.priorReceipts[0].ref, "main#3");
    assert.equal(capturedInput.priorReceipts[0].fromPriorEpoch, true);
  } finally {
    await store.close();
  }
});

test("AsyncCoordinator.restore(store, sinceSeq) ignores prior-epoch pending work while preserving completed specialist bindings", async () => {
  const store = await Store.open(":memory:");
  try {
    const root = await store.newSession({ taskId: "t2", chainId: "ch1", ownerId: "alice", employeeId: "agent", asyncCoordinator: true });
    // Epoch 1: one completed specialist (seq 1..2) and one interrupted/unanswered consultation (seq 3)
    await store.append(root.id, {
      role: "tool",
      name: "delegate",
      text: '{"status":"accepted"}',
      phaseWork: { id: "w1-1", phase: { name: "browser_agent", seq: 1 }, scope: "pricing", stage: "stage_1", readOnly: false, coverage: false },
    });
    await store.append(root.id, {
      role: "user",
      text: '{"status":"completed"}',
      phaseWork: { id: "w1-1", phase: { name: "browser_agent", seq: 1 }, scope: "pricing", stage: "stage_1", readOnly: false, coverage: false },
    });
    await store.append(root.id, {
      role: "tool",
      name: "consult",
      text: '{"status":"accepted"}',
      consultation: { id: "a1-1", role: "planner" },
    });
    const boundary = await store.lastSeq(root.id);

    const coordinator = new AsyncCoordinator(
      root,
      2,
      1,
      async () => ({ outcome: { value: {} } }),
      () => {},
      (s) => s,
    );
    await coordinator.restore(store, boundary);
    assert.equal(coordinator.busy, false, "prior-epoch unanswered consultation does not pollute new epoch");
    assert.equal(coordinator.assignments.length, 0, "no pending assignments carried from prior epoch");
    // Completed stage binding w1-1 is still addressable via send_message in the new epoch
    const outcome = coordinator.accept({ id: "call_send", name: "send_message", arguments: { target: "w1-1", message: "继续核对下一项" } });
    assert.equal(outcome.value?.status, "accepted");
    assert.equal(outcome.value?.workId, "w1-1");
  } finally {
    await store.close();
  }
});
