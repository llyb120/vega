import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { buildCodeCheckpointLedger } from "../server/core/agent-phase";
import { Store, type Message, type Session } from "../server/core/store";
import type { Task } from "../server/core/employee";
import { Redactor } from "../server/core/util";

async function fixture(t: TestContext) {
  const store = await Store.open(":memory:");
  const root = await store.newSession({ ownerId: "owner", employeeId: "bot", taskId: "task", asyncCoordinator: true });
  const task: Task = { id: "task", profile: "lightweight", status: "running", createdAt: Date.now(), workSession: root.id,
    cwd: process.cwd(), text: "核实配置和版本", owner: { name: "owner", token: "owner" } };
  store.employeeTask = async () => ({ employee: root.employeeId!, task });
  const parent = new AbortController();
  t.after(() => store.close());
  return { store, root, task, parent };
}


function recordTools(store: Store, root: Session) {
  let next = 0;
  return async (name: string, args: Record<string, unknown>, value: Record<string, unknown>,
    commandReceipt?: Message["commandReceipt"]) => {
    const call = { id: "call-" + ++next, name, arguments: args };
    await store.append(root.id, { role: "assistant", calls: [call] });
    const row = await store.append(root.id, { role: "tool", name, callId: call.id, text: JSON.stringify(value), commandReceipt });
    return "main#" + row.seq;
  };
}


test("foreground commands and polls populate the deterministic ledger independently of the audit", async t => {
  const { root, store } = await fixture(t);
  const record = recordTools(store, root);
  const ledger = async () => buildCodeCheckpointLedger(await store.messages(root.id), new Redactor(), true);
  for (let n = 0; n < 16; n++) {
    await record("bash", { command: "npm test" }, { exitCode: 0, output: "done " + n });
  }
  const launch = (command: string, job: number) => record("bash", { command, background:true },
    { running:true, jobId:job }, { job, running:true, identity:"boot:" + job });
  await launch("npm run lint", 12);
  await launch("uname", 16);
  await record("bash_poll", { job_id:16 }, { jobId:12, exitCode:0 }, { job:16, exit:0, identity:"boot:16" });
  assert.deepEqual((await ledger()).passedChecks, ["npm test"]);
  await record("bash_poll", { job_id:12 }, { jobId:16, exitCode:0 }, { job:12, exit:0, identity:"boot:12" });
  assert.deepEqual((await ledger()).passedChecks.sort(), ["npm run lint", "npm test"]);
  await launch("npm run build", 19);
  await record("bash_poll", { job_id:19 }, { jobId:19, exitCode:0 }, { job:19, exit:0, identity:"new:19" });
  assert.equal((await ledger()).passedChecks.length, 2);
  await record("bash", { command: "npm test" }, { exitCode: 1 });
  assert.deepEqual((await ledger()).passedChecks, ["npm run lint"]);
  await record("edit", { path:"app.ts" }, { ok:true });
  assert.deepEqual((await ledger()).passedChecks, []);
});
