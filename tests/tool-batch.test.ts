import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, dependencies } from "../server/core/engine";
import { TokenBudgetTrippedError } from "../server/core/token-budget";
import type { Call } from "../server/core/store";

// batch 只用到 session/signal/execute 和 this.emit：用最小替身覆盖调度，不建整个 Engine。
const call = (id: string, name: string, args: Record<string, any> = {}): Call => ({ id, name, arguments: args });
function run(calls: Call[], execute: (call: Call) => Promise<any>, cwd = process.cwd(), onSettled?: any) {
  const engine = { emit: () => {}, releaseTransientWorkspaceIfIdle: async () => {} } as any;
  const tools = { session: { id: "s", cwd, localAgent: true }, signal: new AbortController().signal, execute } as any;
  return Engine.prototype.batch.call(engine, tools, calls, {} as any, new Set(calls.map((c) => c.name)), onSettled) as Promise<any[]>;
}

test("independent calls overlap up to 8 and each result keeps its own call", async () => {
  const calls = Array.from({ length: 9 }, (_, i) => call("r" + i, "read", { path: `f${i}` }));
  let active = 0,
    peak = 0;
  const results = await run(calls, async (c) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((yes) => setTimeout(yes, 5));
    active--;
    return { value: { read: c.id } };
  });
  assert.equal(peak, 8, "bounded concurrency");
  assert.deepEqual(results.map((r) => r.value.read), calls.map((c) => c.id));
});

test("a delayed dependency cannot overbook a slot handed to an existing waiter", async () => {
  const calls = Array.from({ length: 24 }, (_, i) => call(String(i), "read", { path: String(i), ...(i >= 16 ? { _after: [i - 15] } : {}) }));
  let active = 0, peak = 0;
  const results = await run(calls, async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 1));
    active--;
    return { value: {} };
  });
  assert.equal(peak, 8);
  assert(!results.some(result => result.error));
});

test("screen resources stay ordered and UI/MCP outcomes cannot authorize automatic dependents", async () => {
  const order: string[] = [];
  await run([call("web", "browser_act"), call("desktop", "appuse_act")], async c => {
    order.push(c.id + ":start");
    await new Promise(resolve => setTimeout(resolve, 1));
    order.push(c.id + ":end"); return { value: {} };
  });
  assert.deepEqual(order, ["web:start", "web:end", "desktop:start", "desktop:end"]);
  for (const name of ["browser_view", "appuse_view", "mcp"]) {
    let inputs = 0;
    const outcomes = await run([call("observe", name), call("write", "write", { path: "x", _after: [1] })], async () => { inputs++; return { value: {} }; });
    assert.equal(inputs, 1);
    assert.match(outcomes[1].value.error, /require model review/);
  }
});

test("a finished call is reported at once instead of after the whole batch", async () => {
  const settled: string[] = [];
  await run(
    [call("slow", "read", { path: "a" }), call("fast", "read", { path: "b" })],
    async (c) => {
      await new Promise((yes) => setTimeout(yes, c.id === "slow" ? 30 : 1));
      return { value: {} };
    },
    process.cwd(),
    (_i: number, outcome: any) => settled.push(outcome.value?.tag ?? "done"),
  );
  assert.equal(settled.length, 2, "every call reported");
});

test("only known shared resources wait: same bash command and same mutated file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-batch-"));
  try {
    await writeFile(join(dir, "one.txt"), "x");
    const log: string[] = [];
    const track = (c: Call) => {
      log.push(c.id + ":start");
      return new Promise<any>((yes) => setTimeout(() => (log.push(c.id + ":end"), yes({ value: {} })), 5));
    };
    await run([call("same1", "bash", { command: "cmd" }), call("same2", "bash", { command: "cmd" })], track as any, dir);
    assert.deepEqual(log, ["same1:start", "same1:end", "same2:start", "same2:end"], "same command stays ordered");

    log.length = 0;
    await run([call("w1", "write", { path: "one.txt", content: "a" }), call("w2", "edit", { path: "one.txt", edits: [] })], track as any, dir);
    assert.deepEqual(log, ["w1:start", "w1:end", "w2:start", "w2:end"], "same file stays ordered");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("_after waits for its prerequisite and skips when it failed", async () => {
  const order: string[] = [];
  const skipped = await run(
    [call("first", "read", { path: "a" }), call("second", "read", { path: "b", _after: [1] })],
    async (c) => (order.push(c.id), c.id === "first" ? { value: { error: "boom" }, error: true } : { value: {} }),
  );
  assert.deepEqual(order, ["first"]);
  assert.match(skipped[1].value.error, /prerequisite failed/);

  const waited = await run(
    [call("first", "read", { path: "a" }), call("second", "read", { path: "b", _after: [1] })],
    async () => (await new Promise((yes) => setTimeout(yes, 5)), { value: { at: Date.now() } }),
  );
  assert(waited[1].value.at >= waited[0].value.at, "dependent starts after its prerequisite");
});

test("cancellation and a suspended call run nothing further", async () => {
  const aborted = new AbortController();
  aborted.abort();
  let executed = 0;
  const tools = {
    session: { id: "s", cwd: process.cwd(), localAgent: true },
    signal: aborted.signal,
    execute: async () => (executed++, { value: {} }),
  } as any;
  const out = await Engine.prototype.batch.call({ emit: () => {}, releaseTransientWorkspaceIfIdle: async () => {} } as any, tools, [call("a", "read", { path: "x" })], {} as any, new Set(["read"]));
  assert.equal(executed, 0);
  assert.equal(out[0].error, true);

  const stop = await run([call("a", "read", { path: "x" }), call("b", "bash", { command: "cmd" })], async (c) =>
    c.id === "a" ? { value: { error: "waiting for approval" }, error: true, stop: true } : { value: {} },
  );
  assert.match(stop[1].value.error, /suspended/);
});

test("distinct new files, remote localAgent files, and bash_poll jobs run in parallel while same-target calls stay ordered", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-batch-par-"));
  try {
    // 1. Server-side creation of two distinct brand-new files in the same directory runs in parallel.
    let active = 0, peak = 0;
    const serverTools = (exec: (call: Call) => Promise<any>) =>
      ({ session: { id: "s", cwd: dir, localAgent: false }, signal: new AbortController().signal, execute: exec }) as any;
    await Engine.prototype.batch.call(
      { emit: () => {}, releaseTransientWorkspaceIfIdle: async () => {} } as any,
      serverTools(async () => {
        peak = Math.max(peak, ++active);
        await new Promise((yes) => setTimeout(yes, 15));
        active--;
        return { value: {} };
      }),
      [
        call("w1", "write", { path: "brand-new-a.ts", content: "a" }),
        call("w2", "write", { path: "brand-new-b.ts", content: "b" }),
      ],
      {} as any,
      new Set(["write"]),
    );
    assert.equal(peak, 2, "distinct brand-new files must run in parallel on server");

    // 2. Creating the exact same brand-new file twice stays strictly ordered.
    const sameNewOrder: string[] = [];
    await Engine.prototype.batch.call(
      { emit: () => {}, releaseTransientWorkspaceIfIdle: async () => {} } as any,
      serverTools(async (c) => {
        sameNewOrder.push(c.id + ":start");
        await new Promise((yes) => setTimeout(yes, 10));
        sameNewOrder.push(c.id + ":end");
        return { value: {} };
      }),
      [
        call("w1", "write", { path: "same-new.ts", content: "a" }),
        call("w2", "write", { path: "same-new.ts", content: "b" }),
      ],
      {} as any,
      new Set(["write"]),
    );
    assert.deepEqual(sameNewOrder, ["w1:start", "w1:end", "w2:start", "w2:end"]);

    // 3. Remote localAgent edits on distinct paths run in parallel even when paths don't exist on server disk.
    active = 0;
    peak = 0;
    await run(
      [
        call("e1", "edit", { path: "/remote/only/fileA.ts", edits: [] }),
        call("e2", "edit", { path: "/remote/only/fileB.ts", edits: [] }),
      ],
      async () => {
        peak = Math.max(peak, ++active);
        await new Promise((yes) => setTimeout(yes, 15));
        active--;
        return { value: {} };
      },
      dir,
    );
    assert.equal(peak, 2, "distinct localAgent files must run in parallel");

    // 4. Distinct bash_poll job_ids run in parallel, same job_id stays ordered.
    active = 0;
    peak = 0;
    await run(
      [call("p1", "bash_poll", { job_id: 1 }), call("p2", "bash_poll", { job_id: 2 })],
      async () => {
        peak = Math.max(peak, ++active);
        await new Promise((yes) => setTimeout(yes, 15));
        active--;
        return { value: {} };
      },
      dir,
    );
    assert.equal(peak, 2, "distinct bash_poll jobs must run in parallel");

    const samePollOrder: string[] = [];
    await run(
      [call("p1", "bash_poll", { job_id: 7 }), call("p2", "bash_poll", { job_id: 7 })],
      async (c) => {
        samePollOrder.push(c.id + ":start");
        await new Promise((yes) => setTimeout(yes, 8));
        samePollOrder.push(c.id + ":end");
        return { value: {} };
      },
      dir,
    );
    assert.deepEqual(samePollOrder, ["p1:start", "p1:end", "p2:start", "p2:end"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("polaris/read/task_progress run in parallel and emit tool_parallel while staying ordered with mutations", async () => {
  const events: any[] = [];
  const engine = { emit: (e: any) => events.push(e), releaseTransientWorkspaceIfIdle: async () => {} } as any;
  let active = 0;
  let peak = 0;
  const tools = {
    session: { id: "s-par", cwd: process.cwd(), localAgent: true },
    signal: new AbortController().signal,
    execute: async () => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      return { value: {} };
    },
  } as any;

  await Engine.prototype.batch.call(
    engine,
    tools,
    [
      call("p", "task_progress", { plan: [] }),
      call("r1", "read", { path: "/repo/a.ts" }),
      call("r2", "read", { path: "/repo/b.ts" }),
      call("pol", "polaris", { root: "/repo", task: "find" }),
    ],
    {} as any,
    new Set(["task_progress", "read", "polaris"]),
  );
  assert.equal(peak, 4, "task_progress, read, and polaris must overlap concurrently");
  assert(events.some((e) => e.type === "tool_parallel" && Array.isArray(e.data?.ids) && e.data.ids.length >= 2));

  // Search tools (polaris) must still serialize with file mutations so searches never observe half-written edits.
  const order: string[] = [];
  const orderedTools = {
    session: { id: "s-ord", cwd: process.cwd(), localAgent: true },
    signal: new AbortController().signal,
    execute: async (c: Call) => {
      order.push(c.id + ":start");
      await new Promise((r) => setTimeout(r, 10));
      order.push(c.id + ":end");
      return { value: {} };
    },
  } as any;
  await Engine.prototype.batch.call(
    { emit: () => {}, releaseTransientWorkspaceIfIdle: async () => {} } as any,
    orderedTools,
    [
      call("e1", "edit", { path: "/repo/a.ts", edits: [] }),
      call("pol1", "polaris", { root: "/repo", task: "find foo" }),
    ],
    {} as any,
    new Set(["edit", "polaris"]),
  );
  assert.deepEqual(order, ["e1:start", "e1:end", "pol1:start", "pol1:end"]);
});

test("_after validation emits clear index-aware max 64 errors, deduplicates indices, and tolerates missing arguments", async () => {
  assert.throws(
    () => dependencies([1], 0),
    /_after must contain earlier 1-based call numbers \(max 64\): call #1 has no earlier calls to depend on; omit _after/,
  );
  assert.throws(
    () => dependencies([2], 1),
    /_after must contain earlier 1-based call numbers \(1–1, max 64\); call #2 cannot reference itself or later calls/,
  );
  assert.throws(
    () => dependencies([3], 1),
    /_after must contain earlier 1-based call numbers \(1–1, max 64\); call #2 cannot reference itself or later calls/,
  );
  assert.deepEqual(dependencies([1, 1], 1), [0], "duplicate _after indices deduplicate cleanly");

  const outcomes = await run(
    [
      { id: "c1", name: "read", arguments: undefined as any },
      call("c2", "read", { path: "b", _after: [1, 1] }),
    ],
    async (c) => ({ value: { id: c.id } }),
  );
  assert.equal(outcomes[0].error, undefined);
  assert.equal(outcomes[1].error, undefined);
});

test("budget breaker stops queued writes and live measurements wait for preceding edits", async () => {
  const started: string[] = [];
  const calls = [call("a", "edit", { path: "theme.css" }), call("b", "write", { path: "theme.css" })];
  await assert.rejects(run(calls, async c => {
    started.push(c.id);
    throw new TokenBudgetTrippedError({} as any, "limit reached");
  }), /limit reached/);
  assert.deepEqual(started, ["a"]);
  const order: string[] = [];
  await run([calls[0], call("capture", "ui_capture_element"), calls[1]], async c => {
    order.push(c.id);
    await new Promise(resolve => setImmediate(resolve));
    order.push(c.id + "-end");
    return { value: {} };
  });
  assert.deepEqual(order, ["a", "a-end", "capture", "capture-end", "b", "b-end"]);
});

test("same-batch checks depend on all earlier writes, even with a partial explicit dependency", async () => {
  for (const command of ["cd work && node --import tsx --test verify.ts 2>&1 | tail -20", "npx tsx --test verify.ts", "npm run check"]) {
    const order: string[] = [];
    const check = call("test", "bash", { command, _after: [1] });
    const result = await run([call("write", "write", { path: "one" }), call("edit", "edit", { path: "two" }), check], async c => {
      if (c.id === "edit") await new Promise(resolve => setTimeout(resolve, 15));
      order.push(c.id);
      return { value: {} };
    });
    assert.equal(result.some(r => r.error), false);
    assert.equal(order.at(-1), "test", command);
    assert.deepEqual(check.arguments, { command, _after: [1] });
  }
});

test("a failed edit blocks only subsequent checks on the same endpoint", async () => {
  const executed: string[] = [];
  const check = { command: "npm test" };
  const results = await run([
    call("baseline", "bash", check),
    call("edit", "edit", { path: "a" }),
    call("local", "bash", check),
    call("other", "bash", { ...check, clientId: "other" }),
    call("cloud", "bash", { ...check, target: "cloud" }),
    call("inspect", "bash", { command: "pwd" }),
    call("search", "bash", { command: 'rg "npm test" README.md' }),
  ], async c => {
    executed.push(c.id);
    return { value: {}, error: c.id === "edit" };
  });
  assert.deepEqual(executed.sort(), ["baseline", "cloud", "edit", "inspect", "other", "search"]);
  assert.equal(results[2].error, true);
  assert.match(JSON.stringify(results[2]), /prerequisite failed/);
});

test("a soft failure blocks its descendants and the join but not a separate branch", async () => {
  for (const failure of [{ok:false}, {status:"blocked"}, {executed:false}, {exitCode:1}, {success:false}]) {
    const seen:string[]=[];
    const result = await run([
      call("a","read"),call("b","read"),call("a2","read",{_after:[1]}),
      call("b2","read",{_after:[2]}),call("join","read",{_after:[3,4]}),
    ],async c=>{seen.push(c.id);return {value:c.id==="a"?failure:{}};});
    assert.deepEqual(seen.sort(),["a","b","b2"]);
    assert(result[2].error && result[4].error);
    assert(!result[3].error);
  }
});

test("a writer blocks only conflicting calls, preserving independent queries and original dependency indexes",async()=>{
  const seen:string[]=[];
  const tools = {
    session:{id:"shared",cwd:process.cwd(),asyncCoordinator:true},
    coordinator:{workspaceBusy:true,desktopBusy:false,conflicts:()=>false},
    signal:new AbortController().signal,
    execute:async (c:Call)=>{seen.push(c.id);return {value:{}};},
  } as any;
  const calls=[call("write","edit",{path:"w"}),call("read","read",{path:"r"}),
    call("child","read",{_after:[1]}),call("other","read",{_after:[2]})];
  const out=await Engine.prototype.batch.call({emit:()=>{},releaseTransientWorkspaceIfIdle:async()=>{}} as any,
    tools,calls,{} as any,new Set(["edit","read"]));
  assert.deepEqual(seen,["read","other"]);
  assert(out[0].error && out[2].error && !out[3].error);
});

test("install and git dependencies are scoped to a project, independent of other projects", async () => {
  const seen:string[]=[];
  const shell=(id:string,cmd:string)=>call(id,"bash",{command:cmd});
  const result=await run([
    shell("install","cd /repo/a && npm ci"),shell("test-a","cd /repo/a && npm test"),
    shell("test-b","cd /repo/b && npm test"),shell("add","git add file"),
    shell("commit","git commit -m fix"),shell("push","git push"),
  ], async c=>{seen.push(c.id);return {value:{},error:["add","install"].includes(c.id)};});
  assert.deepEqual(seen.sort(),["add","install","test-b"]);
  assert(result[1].error && result[4].error && result[5].error);
});
