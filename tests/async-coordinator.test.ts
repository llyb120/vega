import { test } from "node:test";
import assert from "node:assert/strict";
import { AsyncCoordinator } from "../server/core/async-coordinator";
import { Store, type Call, type Message, type Session } from "../server/core/store";

function request(id: string, args: Record<string, any> = {}): Call {
  return { id, name: "delegate", arguments: { task: "inspect", scene: "ui_polish", scope: id, ...args } };
}

const parent: Session = {
  id: "main", title: "Main", createdAt: 1, cwd: process.cwd(),
  taskId: "task", phaseToolsFrozen: ["code_agent", "browser_agent", "ui_polish_agent"], asyncCoordinator: true,
};
const passthrough = (text: string) => text;
const state = { steer: [] };
const signal = new AbortController().signal;

test("restart reconstructs an undelivered question once, never replays accepted operations", async () => {
  const store = await Store.open(":memory:");
  const root = await store.newSession({ ...parent });
  const executions: string[] = [];
  const make = () => new AsyncCoordinator(root, 2, async c => {
    executions.push(c.arguments.resumePhase);
    return { outcome: { value: { status: "completed" } } };
  }, assert.fail, passthrough);
  try {
    const first = make();
    first.seq = 1;
    const work = first.accept(request("front")).phaseWork!;
    const lost = first.accept(request("back")).phaseWork!;
    const done = first.accept(request("done")).phaseWork!;
    for (const w of [work, lost, done]) {
      await store.append(root.id, { role: "tool", phaseWork: w, name: "delegate", text: "accepted" });
    }
    const stage = await store.newSession({ phaseParent: root.id, stageSource: root.id, taskId:root.taskId,ownerId:root.ownerId,employeeId:root.employeeId,
      phaseRole: "ui_polish_agent", phaseSeq: 1, phaseCallId: "front" });
    await store.append(stage.id, { role: "tool", name: "ask_parent", text: "which branch?" });
    const saved = await store.newSession({ phaseParent: root.id, stageSource: root.id, taskId:root.taskId,ownerId:root.ownerId,employeeId:root.employeeId,
      phaseRole: "ui_polish_agent", phaseSeq: 1, phaseCallId: "done" });
    await store.save("task_brief", root.id, { phases: [{ phaseSession: saved.id, role: "ui_polish_agent",
      seq: 1, callId: "done", resultSummary: "committed before crash", status: "completed" }] });
    const restarted = make();
    await restarted.restore(store);
    const events: Message[] = [];
    await restarted.flush(store, row => events.push(row));
    assert.equal(events.length, 3);
    assert.match(events[0].text!, /which branch/);
    assert.match(events[1].text!, /interrupted/);
    assert.match(events[2].text!, /committed before crash/);
    assert.deepEqual(executions, []);
    const restored = make();
    restored.seq = 9;
    await restored.restore(store);
    await restored.flush(store, () => assert.fail("duplicate event"));
    assert.equal(restored.unanswered.length, 1);
    assert.throws(() => restored.accept(request("untrusted", { resumePhase: "other" })));
    assert.throws(() => restored.accept(request("chain", { then: { scene: "computer" } })));
    assert.throws(() => restored.accept({ id: "bad", name: "send_message", arguments: { target: "unknown", message: "bad" } }));
    const reply = { id: "ok", name: "send_message", arguments: {
      target: work.id, message: "use feature branch", replyTo: restored.unanswered[0].questionId,
    } };
    restored.accept(reply);
    assert.throws(() => restored.accept(reply));
    restored.launch();
    await restored.wait(state, signal);
    await restored.flush(store, () => {});
    assert.deepEqual(executions, [stage.id]);
    assert.equal(restored.unanswered.length, 0);
    await restored.close();
  } finally { await store.close(); }
});

test("old frozen coding receipts remain readable, but neither delegate nor send_message can reopen them", async () => {
  const store = await Store.open(":memory:");
  const root = await store.newSession({...parent});
  const make = () => new AsyncCoordinator(root, 2, async () => assert.fail("coding stage started"), assert.fail, passthrough);
  try {
    const stage = await store.newSession({stageSource:root.id, phaseParent:root.id, taskId:root.taskId,ownerId:root.ownerId,employeeId:root.employeeId, phaseRole:"code_agent", phaseSeq:7, phaseCallId:"old"});
    const w = {id:"old-work",phase:{name:"code_agent" as const,seq:7,callId:"old"},readOnly:true,coverage:false};
    await store.append(root.id,{role:"tool",name:"delegate",phaseWork:w,text:"accepted"});
    await store.append(stage.id,{role:"tool",name:"ask_parent",text:"old question"});
    const current = make();
    await current.restore(store);
    for (const readOnly of [true,false]) assert.throws(()=>current.accept(request("new",{scene:"coding",readOnly})),/主控/);
    let returned = 0;
    await current.flush(store,m=>{ returned++; assert.match(m.text!,/interrupted/); });
    assert.equal(returned,1);
    assert(!current.unanswered.length && !current.assignments.length);
    const restarted=make(); await restarted.restore(store);
    assert.throws(()=>restarted.accept({name:"send_message",id:"stale",arguments:{target:w.id,message:"继续"}}),/主控/);
    await restarted.flush(store,()=>assert.fail("duplicate recovery"));
    assert(!restarted.busy && !restarted.unanswered.length);
    assert.equal((await store.session(stage.id)).phaseRole,"code_agent"); // history remains navigable
  } finally { await store.close(); }
});

test("cancellation stops running jobs, drops late results and never starts queued writes", async () => {
  const calls: string[] = [];
  const notes: string[] = [];
  let started!: () => void;
  const start = new Promise<void>(resolve => { started = resolve; });
  const coordinator = new AsyncCoordinator(parent, 3, async (call, _phase, control, onStage) => {
    calls.push(call.id);
    onStage(call.id);
    started();
    await new Promise<void>(resolve => control.signal.addEventListener("abort", () => resolve(), { once: true }));
    return { outcome: { value: { status: "completed" } } };
  }, (id, message) => notes.push(id + message), passthrough);
  coordinator.seq = 2;
  const first = coordinator.accept(request("front", { continueWork: true }));
  coordinator.accept(request("same-cwd"));
  assert.equal(calls.length, 0, "no launch before receipt commit");
  assert.equal(coordinator.launch(), false);
  await start;
  coordinator.accept({ id: "steer", name: "send_message", arguments: { target: first.phaseWork!.id, message: "use latest" } });
  assert.match(notes[0], /^front.*\nuse latest$/);
  await coordinator.close();
  assert.deepEqual(calls, ["front"]);
  assert.equal(coordinator.busy, false);
});

test("isolated browser and UI work overlap when allowed, then respect browser contention limits", async () => {
  for (const slots of [1, 2]) {
    const seen: boolean[] = [];
    let active = 0, peak = 0;
    const root: Session = { ...parent, phaseToolsFrozen: ["browser_agent", "ui_polish_agent"] };
    const coordinator = new AsyncCoordinator(root, 4, async (_call, _phase, _control, _stage, concurrent) => {
      seen.push(concurrent);
      peak = Math.max(peak, ++active);
      if (active === 2) coordinator.throttleBrowser();
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return { outcome: { value: { status: "completed" } } };
    }, assert.fail, passthrough, undefined, calls => {
      assert.equal(calls.length, 3);
      return slots;
    });
    coordinator.accept(request("web", { scene: "computer", readOnly: false }));
    coordinator.accept(request("styles", { scene: "ui_polish" }));
    coordinator.accept(request("other-tab", { scene: "computer" }));
    coordinator.launch();
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
    await coordinator.close();
    assert.equal(peak, slots);
    assert.deepEqual(seen, Array(3).fill(slots > 1));
  }
});

test("the two-expert limit belongs to each task, not the account or the number of requested jobs", async () => {
  const active = new Map<string, number>(), peaks = new Map<string, number>();
  let total = 0, peak = 0;
  let unblock!: () => void;
  const gate = new Promise<void>(r => { unblock = r; });
  const tasks = ["a", "b"].map(taskId => new AsyncCoordinator({ ...parent, ownerId: "same", taskId }, 6, async () => {
    const n = (active.get(taskId) || 0) + 1;
    active.set(taskId, n); peaks.set(taskId, Math.max(peaks.get(taskId) || 0, n));
    peak = Math.max(peak, ++total);
    await gate;
    total--; active.set(taskId, active.get(taskId)! - 1);
    return { outcome: { value: { status: "completed" } } };
  }, assert.fail, passthrough, undefined, () => 2));
  try {
    for (const coordinator of tasks) {
      for (const name of ["one", "two", "three"]) coordinator.accept(request(name, { scene: "computer" }));
      coordinator.launch();
    }
    await new Promise<void>(r => setImmediate(r));
    assert.equal(peak, 4);
    assert.deepEqual([...peaks.values()], [2, 2]);
  } finally {
    unblock(); await Promise.all(tasks.map(c => c.close()));
  }
});

test("later independent coverage can join an isolated expert, only its own stage may be used as a reply alias", async () => {
  const store = await Store.open(":memory:");
  const main = await store.newSession(parent);
  const live: string[] = [];
  const admissions: string[] = [];
  let unblock!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  const coordinator = new AsyncCoordinator(main, 3, async (c, _, control, onStage, isolated) => {
    assert(isolated);
    onStage("stage-" + c.id);
    live.push(c.id);
    await gate;
    return { outcome: { value: { status: "completed" } }, stageId: "stage-" + c.id };
  }, assert.fail, passthrough, undefined, () => 2, async c => () => { admissions.push(c.id); });
  try {
    coordinator.seq = 1;
    const w = coordinator.accept(request("left", { scene: "computer", coverage: true })).phaseWork!;
    coordinator.launch();
    await new Promise<void>(r => setImmediate(r));
    coordinator.seq = 2;
    coordinator.accept(request("right", { scene: "computer", coverage: true }));
    coordinator.launch();
    await new Promise<void>(r => setImmediate(r));
    assert.deepEqual(live, ["left", "right"]);
    assert.deepEqual(coordinator.assignments.map(a => a.scope), ["left", "right"]);
    unblock();
    await new Promise<void>(r => setImmediate(r));
    const rows: Message[] = [];
    await coordinator.flush(store, row => rows.push(row));
    assert.equal(rows.length, 2);
    assert(rows.every(row => row.phaseWork!.queueMs! >= 0 && row.phaseWork!.runMs! >= 0 && !row.text!.includes("queueMs")));
    assert.deepEqual(admissions, ["left", "right"]);
    const resume = (replyTo: string) => coordinator.accept({ name: "send_message", id: "more",
      arguments: { target: w.id, message: "补充", replyTo } });
    assert.throws(() => resume("stage-right"));
    assert.equal(resume("stage-left").value.status, "accepted");
  } finally { unblock(); await coordinator.close(); await store.close(); }
});

test("expert handoff preserves the concluding table past the old prefix and marks oversized omissions", async () => {
  const store = await Store.open(":memory:");
  const root = await store.newSession(parent);
  const table = "\n| product | version |\n| Alpha | 1214 |";
  const texts = ["资料".repeat(2000) + table, "页🌎".repeat(15000) + table];
  const coordinator = new AsyncCoordinator(root, 2, async c => ({
    outcome: { value: { status: "completed", result: texts[Number(c.id)] } },
  }), assert.fail, passthrough);
  try {
    for (const i of [0, 1]) {
      coordinator.seq = i + 1;
      coordinator.accept(request(String(i), { scene: "computer" }));
      coordinator.launch();
      await coordinator.wait(state, signal);
      const rows: Message[] = [];
      await coordinator.flush(store, row => rows.push(row));
      const result = JSON.parse(rows[0].text!.split("\n")[1]).result;
      if (i === 0) assert.equal(result, texts[0]);
      else {
        assert.match(result, /中段已省略/);
        assert(result.endsWith(table));
        assert(result.isWellFormed());
        assert(Array.from(result).length <= 16000);
      }
    }
  } finally { await coordinator.close(); await store.close(); }
});

test("isolated pending workers resume after the extended CDP cooldown without a new dispatch", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100 });
  let until = Date.now() + 1000;
  const started: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const coordinator = new AsyncCoordinator(parent, 4, async (call, _phase, _control, _stage, isolated) => {
    assert(isolated);
    assert(call.arguments.coverage && call.arguments.sharedChecks);
    started.push(call.id);
    await held;
    return { outcome: { value: { status: "completed" } } };
  }, assert.fail, passthrough, undefined, () => 2, async () => undefined, () => Math.max(0, until - Date.now()));
  const drain = () => new Promise<void>(resolve => setImmediate(resolve));
  try {
    assert.throws(() => coordinator.accept(request("ui", { sharedChecks: true })), /浏览器/);
    for (const id of ["a", "b", "c"])
      coordinator.accept(request(id, { scene: "computer", sharedChecks: true }));
    coordinator.launch();
    await drain();
    assert.deepEqual(started, ["a"]);
    until += 500;
    t.mock.timers.tick(1000);
    await drain();
    assert.deepEqual(started, ["a"]);
    t.mock.timers.tick(500);
    await drain();
    assert.deepEqual(started, ["a", "b"]);
  } finally { release(); await coordinator.close(); }
});

test("accepted history-only gap batch interrupted at startup does not redispatch or lose its fence",async()=>{
  const store=await Store.open(":memory:");
  try{
    const root=await store.newSession({...parent});
    const child=await store.phaseStage(root,"browser_agent","computer","p/vision",4,"original");
    const make=()=>new AsyncCoordinator(root,2,async()=>{throw Error("interrupted supplement was replayed");},assert.fail,passthrough);
    const old={id:"w-history",phase:{name:"browser_agent" as const,seq:4,callId:"original"},
      readOnly:false,coverage:false,stage:child.id};
    const key="B-history";
    const w={...old,phase:{...old.phase,seq:9,callId:"history-gap"},gapBatch:{key,source:child.id}};
    // The accepted continuation was committed but the process stopped before
    // its completion; restoration must never replay that accepted operation.
    await store.append(root.id,{role:"tool",name:"send_message",phaseWork:w,text:"accepted"});
    await store.append(root.id,{role:"user",phaseWork:old,text:"original result"});
    // Rewrite in chronological order: latest receipt pending.
    await store.append(root.id,{role:"tool",name:"send_message",phaseWork:w,text:"accepted"});
    child.phaseSeq=9;child.phaseCallId="history-gap";
    child.phaseRuns!.push({seq:9,callId:"history-gap",startedAt:9,resumed:true,startMsgSeq:1,gapReviewOnly:true});
    await store.saveSession(child);
    const restored=make();await restored.restore(store);
    const events:Message[]=[];await restored.flush(store,row=>events.push(row));
    assert.equal(events.length,1);assert.match(events[0].text!,/interrupted/);
    assert.equal((await store.session(child.id)).phaseRuns!.at(-1)!.gapReviewOnly,true);
    const duplicate=restored.accept({name:"send_message",id:"duplicate",arguments:{target:old.id,gapBatch:key}},
      {key,source:child.id,target:old.id,message:"核对现有材料"});
    assert.equal(duplicate.value.status,"already_requested");
    assert(!restored.busy);
  }finally{await store.close();}
});

test("a ready result is not a running expert or permission to reopen its work", async () => {
  const store = await Store.open(":memory:");
  const root = await store.newSession(parent);
  const runs:string[] = [],steers:string[] = [];
  let duringReturn:string|undefined, workId="";
  const coordinator = new AsyncCoordinator(root,2,async (call,_phase,_control,onStage)=>{
    runs.push(call.id); onStage("stage-"+call.id);
    return {outcome:{value:{status:"blocked",result:"real returned result"}},stageId:"stage-"+call.id};
  },(_id,text)=>steers.push(text),passthrough,undefined,undefined,async call=>()=>{
    // Admission is released after finish() queues the result but before the
    // running/stage maps are cleaned. Neither branch may steer that session.
    if(call.id==="first")duringReturn=coordinator.accept({
      name:"send_message",id:"during-return",arguments:{target:workId,message:"late supplement"},
    }).value.status;
  });
  try {
    coordinator.seq=1;
    const dispatch=request("first",{scene:"computer"});
    const original=coordinator.accept(dispatch).phaseWork!;
    workId=original.id;
    await store.append(root.id,{role:"tool",name:"delegate",phaseWork:original,text:"accepted"});
    coordinator.launch();
    await coordinator.wait({steer:[]},signal);
    assert(coordinator.busy);
    assert.equal(coordinator.assignments[0].status,"result_ready");
    assert.equal(duringReturn,"result_ready","ready must win even before the live stage map is cleared");
    const reply=(id:string,target:string=original.id,args:Record<string,unknown>={})=>({
      name:"send_message",id,arguments:{target,message:"补充检查",...args},
    });
    assert.throws(()=>coordinator.accept(reply("unknown","other-work")),/无效/);
    assert.throws(()=>coordinator.accept(reply("invalid-reply",original.id,{replyTo:"other-stage"})),/replyTo/);
    const response=coordinator.accept(reply("late-message"));
    assert.equal(response.value.status,"result_ready");
    assert.equal(response.value.ok,false);
    assert.equal(response.value.executed,false);
    assert(!response.error&&!response.phaseWork&&!response.stop);
    assert.deepEqual(steers,[]);
    assert.equal(coordinator.launch(),false);
    const rows:Message[]=[];
    await coordinator.flush(store,row=>rows.push(row));
    assert.equal(rows.length,1);
    assert.match(rows[0].text!,/real returned result/);
    assert.deepEqual(runs,["first"],"reading the existing result never reopens work");
    assert(!coordinator.busy);
    const explicit=coordinator.accept(reply("fresh-message"));
    assert.equal(explicit.value.status,"accepted");
    coordinator.launch();
    await coordinator.wait({steer:[]},signal);
    await coordinator.flush(store,row=>rows.push(row));
    assert.deepEqual(runs,["first","fresh-message"],"only a new explicit call may resume");
    assert.equal(rows.length,2);
  }finally{await coordinator.close();await store.close();}
});

test("exact active pinned browser scope deduplicates only the same current owned goal, mode and context", async()=>{
  const store=await Store.open(":memory:");
  const root=await store.newSession({...parent,ownerId:"alice",employeeId:"bot"});
  const task={id:root.taskId!,workSession:root.id,status:"running",revision:3,planRevision:3,text:"real user goal",profile:"lightweight",
    createdAt:1,cwd:root.cwd,owner:{name:"Alice",token:"fixture"},creatorId:"alice",plan:[{content:"Check original source",status:"pending"}]} as import("../server/core/employee").Task;
  const started:string[]=[],notes:string[]=[];
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const make=()=>new AsyncCoordinator(root,2,async(call,_phase,_control,onStage)=>{
    started.push(call.id);onStage("stage-"+call.id);await held;return {outcome:{value:{status:"completed"}},stageId:"stage-"+call.id};
  },(_id,text)=>notes.push(text),passthrough,undefined,()=>2);
  const c=make();
  const req=(id:string,extra:Record<string,unknown>={})=>request(id,{scene:"computer",scope:"one",target:"cloud",task:"exact browser request",coverage:true,...extra});
  try{
    c.seq=1;
    const first=c.accept(req("first"),undefined,task);
    const same=c.accept(req("same"),undefined,task);
    assert.equal(same.value.status,"already_in_progress");assert.equal(same.value.workId,first.phaseWork!.id);
    assert.equal(same.awaitCoordinator,undefined);assert.equal(same.phaseWork,undefined);
    const changed=[req("goal",{task:"different question"}),req("mode",{coverage:false}),req("ctx",{contextRefs:[{kind:"step_outputs"}]})];
    for(const item of changed){const x=c.accept(item,undefined,task);assert.equal(x.value.status,"scope_busy");assert.equal(x.value.executed,false);assert(!x.phaseWork);}
    for(const t of [{...task,revision:4},{...task,planRevision:4},{...task,plan:[{content:"Changed plan at same revision",status:"pending" as const}]},{...task,supplementPending:true},{...task,creatorId:"someone-else"}]){
      const x=c.accept(req("new-frame"),undefined,t);assert.equal(x.value.status,"scope_busy");assert(!x.phaseWork);
    }
    const independent=c.accept(req("other",{scope:"independent",continueWork:true}),undefined,task);
    assert(independent.phaseWork&&independent.phaseWork.id!==first.phaseWork!.id);
    await store.append(root.id,{role:"tool",name:"delegate",phaseWork:first.phaseWork,text:"accepted"});
    await store.append(root.id,{role:"tool",name:"delegate",phaseWork:independent.phaseWork,text:"accepted"});
    assert.equal(c.launch(),false,"independent continueWork wins over duplicate wait");
    await new Promise(resolve=>setImmediate(resolve));
    c.seq=2;
    const changedStep={...task,stepOutputs:[{step:1,text:"https://example.test/revised"}]};
    const changedReview={...task,artifactReviews:[{target:0,version:2,notes:[]}]};
    for(const updated of [changedStep,changedReview]){
      const stale=c.accept(req("new-dependency"),undefined,updated);
      assert.equal(stale.value.status,"scope_busy");
      assert.match(stale.value.next,/send_message/);
      assert.equal(stale.phaseWork,undefined);
    }
    assert.equal(c.accept(req("same-live"),undefined,task).value.status,"already_in_progress");
    assert.equal(c.launch(),true,"duplicate-only batch waits for actual expert result via normal launch");
    c.accept({id:"steer",name:"send_message",arguments:{target:first.phaseWork!.id,message:"authorized change"}});
    assert(notes.length===1);
    assert.equal(c.accept(req("old-goal"),undefined,task).value.status,"scope_busy");
    release();await c.wait({steer:[]},signal);await new Promise(resolve=>setImmediate(resolve));
    assert.equal(c.accept(req("ready"),undefined,task).value.status,"result_ready");
    await c.flush(store,()=>{});
    assert.deepEqual(started,["first","other"]);
    assert(c.accept(req("explicit-next"),undefined,task).phaseWork,"completed scope can be explicitly resumed");
  }finally{release();await c.close();await store.close();}
});

test("same browser scope cannot bypass an outstanding expert question by changing coverage mode",async()=>{
  const store=await Store.open(":memory:"),root=await store.newSession({...parent,ownerId:"alice",employeeId:"bot"});
  const runs:string[]=[];
  const c=new AsyncCoordinator(root,2,async(call,_phase,_control,onStage)=>{
    runs.push(call.id);onStage("browser-stage");return {outcome:{value:{status:"blocked",question:"Need exact user input"}},stageId:"browser-stage"};
  },assert.fail,passthrough);
  try{
    c.seq=1;
    const original=c.accept(request("first",{scene:"computer",scope:"same",coverage:true})).phaseWork!;
    c.launch();await c.wait(state,signal);await c.flush(store,()=>{});
    const duplicate=c.accept(request("flag-changed",{scene:"computer",scope:"same",coverage:false}));
    assert.equal(duplicate.value.status,"awaiting_parent");assert.equal(duplicate.value.workId,original.id);
    assert.equal(duplicate.value.questionId,c.unanswered[0].questionId);assert(!duplicate.phaseWork);
    assert.deepEqual(runs,["first"]);
  }finally{await c.close();await store.close();}
});

test("restored ready browser work never certifies the old dispatch fingerprint or replays it",async()=>{
  const store=await Store.open(":memory:"),root=await store.newSession({...parent,ownerId:"alice",employeeId:"bot"});
  const task={id:root.taskId!,workSession:root.id,status:"running",revision:4,text:"current owned task",profile:"lightweight",
    createdAt:1,cwd:root.cwd,owner:{name:"Alice",token:"fixture"},creatorId:"alice"} as import("../server/core/employee").Task;
  const make=()=>new AsyncCoordinator(root,2,async()=>assert.fail("interrupted accepted work replayed"),assert.fail,passthrough);
  const first=make(),resumed=make();
  const req=(id:string)=>request(id,{scene:"computer",target:"cloud",scope:"one",task:"same request"});
  try{
    first.seq=1;
    const initial=first.accept(req("old"),undefined,task).phaseWork!;
    assert(initial.dispatchDigest);
    await store.append(root.id,{role:"tool",name:"delegate",phaseWork:initial,text:"accepted"});
    await resumed.restore(store);
    resumed.seq=2;
    const result=resumed.accept(req("same-after-restart"),undefined,task);
    assert.equal(result.value.status,"result_ready");assert.equal(result.value.ok,false);assert.equal(result.value.workId,initial.id);
    assert(!result.phaseWork&&!result.awaitCoordinator);
    const received:Message[]=[];await resumed.flush(store,m=>received.push(m));
    assert.equal(received.length,1);assert.match(received[0].text!,/interrupted/);
    assert.equal(received[0].phaseWork?.dispatchDigest,undefined);
    assert(resumed.accept(req("explicit-new"),undefined,task).phaseWork);
  }finally{await first.close();await resumed.close();await store.close();}
});

test("a shell completion wakes a parent waiting for an expert without consuming either receipt", {timeout:5000}, async t => {
  const {createBashJob,completeBashJob,finishedBashBatch} = await import("../server/core/bash-jobs");
  const store = await Store.open(":memory:");
  const session = await store.newSession({...parent});
  let releaseDone!: () => void;
  const releaseEvent = new Promise<void>(resolve => { releaseDone = resolve; });
  const c = new AsyncCoordinator(session, 2, async () => {
    await releaseEvent;
    return {outcome:{value:{status:"completed"}}};
  }, assert.fail, passthrough);
  const job = createBashJob({session:session.id,timeoutSecs:10,waitable:true,kill:()=>{}});
  try {
    c.accept(request("slow",{scene:"computer"}));
    assert(c.launch());
    const wake = c.wait({steer:[]}, t.signal);
    completeBashJob(job,{exitCode:0,output:"first"});
    await wake;
    assert(c.busy);
    const receipt = finishedBashBatch(session.id)!;
    assert.match(receipt.text,/first/);
    receipt.acknowledge();
    const again = c.wait({steer:[]},t.signal);
    releaseDone();
    await again;
    let count = 0;
    await c.flush(store, () => count++);
    assert.equal(count, 1);
    assert(!c.busy);
  } finally {
    releaseDone();
    await c.close();
    finishedBashBatch(session.id)?.acknowledge();
    await store.close();
  }
});

test("restart closes an unfinished background query once without replaying it", async () => {
  const store = await Store.open(":memory:");
  const session = await store.newSession({...parent});
  try {
    await store.append(session.id,{role:"tool",callId:"q",name:"read",text:"pending",asyncPending:{batch:5,index:1}});
    for (let i=0; i<2; i++) {
      const c = new AsyncCoordinator(session, 2, () => assert.fail("unexpected replay"), assert.fail, passthrough);
      await c.restore(store);
      await c.flush(store, () => assert.fail("unexpected specialist result"));
      assert(!c.busy);
      await c.close();
    }
    const rows=(await store.messages(session.id)).filter(r=>r.asyncObservation);
    assert.equal(rows.length,1);
    assert.equal(rows[0].error,true);
  } finally {await store.close();}
});

test("planning sees in-flight reads only, not an unconsumed receipt or expert work", async ()=>{
  const store=await Store.open(":memory:"),session=await store.newSession({...parent});
  const c=new AsyncCoordinator(session,2,async()=>({outcome:{value:{status:"completed"}}}),assert.fail,passthrough);
  let finish!:()=>void;
  try {
    const r:Call={id:"read",name:"read",arguments:{path:"source.ts"}};
    const done=new Promise<void>(resolve=>{finish=resolve;});
    c.trackRead(r,done,async()=>({value:{ok:true}}));
    assert.deepEqual(c.onlyRunningReads,[r]);
    c.seq=3; c.accept(request("stage"));
    assert.equal(c.onlyRunningReads,undefined);
    c.launch();
    assert.equal(c.onlyRunningReads,undefined);
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(c.onlyRunningReads,undefined);
    await c.flush(store,()=>{});
    assert.deepEqual(c.onlyRunningReads,[r]);
    finish();
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(c.busy,true);assert.equal(c.onlyRunningReads,undefined);assert(c.readUnreturned(r));
    await c.flush(store,()=>{});
    assert.equal(c.busy,false);assert.equal(c.onlyRunningReads,undefined);assert(!c.readUnreturned(r));
  } finally {finish?.(); await c.close();await store.close();}
});
