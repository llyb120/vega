import { test } from "node:test";
import assert from "node:assert/strict";
import { browserObservations, isNewWork, receipts, type Proof } from "../server/core/delivery-review";
import { HostDeliveryGate } from "../server/core/host-delivery-gate";
import { CODING_ADVISER_GATE_KIND, Store, type Message } from "../server/core/store";
import { parseDesign } from "../server/core/coding-design";
import { codingAdviserScope } from "../server/core/coding-adviser-gate";
import { mainCoverage, openPhaseCoverage, recordPhaseInBrief } from "../server/core/phase-context";
import { Redactor } from "../server/core/util";
import type { Task } from "../server/core/employee";

const delivery = { evidence: "核实过页面", summary: "已完成", body: "", files: [], waived: [] as string[] };
async function fixture() {
  const store = await Store.open(":memory:");
  await store.save("employee","agent",{ownerId:"alice"});
  const root = await store.newSession({ taskId: "task", ownerId: "alice", employeeId: "agent", asyncCoordinator: true });
  const task: Task = {
    id: root.taskId!, text: "查全所有页面", workSession: root.id, profile: "lightweight",
    status: "running", createdAt: Date.now(), cwd: process.cwd(), owner: { token: "alice", name: "Alice" },
  };
  const signal = new AbortController(), redact = new Redactor();
  const gate = new HostDeliveryGate(store, root, signal.signal, redact);
  const check = async (source: Task, rows: readonly Readonly<Message>[], proposal: Parameters<typeof gate.check>[2] = delivery) => {
    // Existing fixtures assemble synthetic tool rows; persist each once to ensure
    // the real host digest/identity guard sees exact stored receipt bytes.
    await store.putEmployeeTask(root.employeeId!,source.id,true,1,JSON.stringify(source));
    const bySeq=new Map((await store.messages(root.id)).map(r=>[r.seq,r]));
    for(const row of rows) if(row.seq&&!bySeq.has(row.seq)) {
      // Some fixtures intentionally start at a later seq; create inert
      // assistant placeholders, not tool proofs, for the historical gap.
      while(await store.lastSeq(root.id)<row.seq-1)await store.append(root.id,{role:"assistant",text:"fixture earlier note"});
      const saved=await store.append(root.id,row);
      assert.equal(saved.seq,row.seq);
      bySeq.set(saved.seq,saved);
    }
    const originals=rows.map(row=>bySeq.get(row.seq) || row);
    const result = await gate.check(source, originals, proposal);
    return { checked: "hostChecked" in result && result.hostChecked === true, missing: "missing" in result ? result.missing : [] };
  };
  return { store, root, task, signal, redact, gate, check };
}

test("work proof distinguishes a completed observation from bookkeeping, failed or still running work", () => {
  const receipt = (name: string, text: string, extra: Partial<Message> = {}) =>
    isNewWork({ role: "tool", name, text, ...extra });
  for (const tool of ["delegate", "send_message", "ask_parent", "task_brief", "phase_context",
    "vault_get", "task_progress", "task_complete", "memory_propose", "recall", "search_context"])
    assert.equal(receipt(tool, "ok"), false);
  for (const result of [{ exitCode: 1 }, { failed: true, ok: false }, { status: "needs_review" },
    { killed: true }, { running: true }, { success: false }])
    assert.equal(receipt("bash", JSON.stringify(result)), false);
  assert(!receipt("bash", "Traceback (most recent call last):\n"));
  assert(!receipt("bash", "已按 background=true 在后台启动：job_id=12。"));
  assert(!receipt("read", "secret", { privateResultRef: "private" }));
  assert(!receipt("read", "failed", { error: true }));
  assert(receipt("read", "real evidence"));
  const event: Message = {
    role: "user", text: '{"status":"completed"}',
    phaseWork: { id: "w1", phase: { name: "code_agent", seq: 4 }, stage: "child", readOnly: true, coverage: false },
  };
  assert(!isNewWork(event));
  assert(isNewWork({ ...event, phaseObservation: 7 }));
});

test("strict receipt diagnostics share aliases, reject ambiguity and inspect past the sampling cap", async () => {
  const {citedSources}=await import("../server/core/delivery-evidence");
  const selected = Array.from({length:40},(_,i)=>({ref:"main#"+(i+1),ok:true,tool:"read"}));
  selected.push({ref:"abca1111#1",ok:true,tool:"read"},{ref:"abca2222#1",ok:true,tool:"read"});
  const invalid=new Set<string>(), evidence=selected.slice(0,40).map(p=>p.ref).join(" ");
  const ids=citedSources(selected,evidence+" main#999","abca…#1 abca1...#1",{summary:"abca2222 m1",invalid});
  assert.equal(ids.size,32); assert.deepEqual([...invalid],["main#999","abca…#1"]);
});

test("expert evidence keeps visible alternatives, their exact page and a separate archive probe", () => {
  const row = (seq: number, name: string, page: object): Message => ({
    seq, name, role: "tool", text: JSON.stringify({ tab: "t", ...page }),
  });
  const url = "https://example.test/models", text = "nav ".repeat(400) + "Alpha (latest)\nAlpha 1214\nEnd";
  const rows = [
    row(1, "browser_tabs", { url, text }),
    row(2, "browser_eval", { value: { archived: "Alpha 1101" } }),
    row(3, "browser_act", { url: "https://example.test/login", text: "private", observationError: true }),
    { ...row(4, "browser_view", { url, text: "private" }), privateResultRef: "secret" },
  ];
  const bundle = browserObservations(rows, "stage", "Alpha 1214", "Alpha (latest)");
  assert.deepEqual(bundle.map(x => x.ref), ["stage#1", "stage#2"]);
  assert(bundle.every(x => x.lastSeenUrl === url));
  assert.match(bundle[0].excerpt, /Alpha \(latest\)\nAlpha 1214/);
  assert.match(bundle[1].excerpt, /Alpha 1101/);
});

test("copy-ready native browser quotes come only from the returned body",()=>{
  for(const name of ["browser_view","browser_act","browser_tabs"]){
    const author:Message={role:"assistant",seq:1,calls:[{id:"call",name,arguments:{tab:"T1",action:"goto"}}]};
    const title="Navigation title only",text='Plain "quoted" body text.';
    const row:Message={role:"tool",seq:2,name,callId:"call",text:JSON.stringify({url:"https://example.test/",tab:"T1",snapshotId:"s",text,title})};
    const checks=[title,text].map((evidence,i)=>({id:String(i),status:"verified" as const,seq:2,evidence}));
    const observations=browserObservations([author,row],"a".repeat(32),"Read the page","",checks);
    assert.deepEqual(observations[0]?.checks,[{id:"0",quoteUnavailable:true},{id:"1",quote:text}]);
  }
});

test("browser handoff marks native candidates and actual tool output, and never offers a fabricated truncated quote",()=>{
  const stage="a".repeat(32),url="https://example.test/prices";
  const exact="官方价目页：基础档月付8元、年付80元。";
  const long=exact+"\n"+"合成资料说明；".repeat(120);
  const page=(seq:number, name:string, value:object,extra:Partial<Message>={}):Message=>({role:"tool",seq,name,text:JSON.stringify({tab:"T1",snapshotId:"s"+seq,url,...value}),...extra});
  const native=page(1,"browser_view",{text:long});
  const output=page(2,"browser_eval",{text:exact,value:exact}); // even a fabricated page-shaped JS result stays tool_output
  const missingIdentity=page(3,"browser_view",{text:exact,snapshotId:undefined});
  const partial=page(4,"browser_view",{text:exact},{reviewEvidence:{id:"fixture",digest:"fixture",chars:20,partial:true,state:"captured"}});
  const sandbox=page(5,"browser_view",{text:exact,url:"https://example.test/ui-sandbox/sb-demo"});
  const retired=page(6,"browser_view",{text:exact},{retiredContextReceipt:true});
  const replay=page(7,"browser_view",{text:exact},{historicalRead:true});
  const failed=page(8,"browser_view",{text:exact},{error:true});
  const secret=page(9,"browser_view",{text:exact},{privateResultRef:"private"});
  const oldTruncated=page(10,"browser_view",{text:exact,truncated:true});
  const boundedQuery=page(11,"browser_view",{text:exact,queryText:{scope:"viewport",scanLimited:true,outputLimited:true,hiddenText:"fixture not returned"}});
  const noMatch=page(12,"browser_view",{text:"",queryText:{scope:"all",scanLimited:false,outputLimited:false,matchedBlocks:0},hiddenText:"fixture not returned"});
  const disabled=page(13,"browser_view",{text:"",queryText:{scope:"viewport",textDisabled:true}});
  const unsupported=page(14,"browser_view",{text:"",queryText:{scope:"all",unsupported:true,scanLimited:true}});
  const fakeQuery=page(15,"browser_eval",{text:exact,queryText:{scope:"all",scanLimited:false,outputLimited:false}});
  const oldQuery:Message={role:"assistant",seq:16,calls:[{id:"old-query",name:"browser_view",arguments:{tab:"T1",query:"价目页"}}]};
  const oldQueryView=page(17,"browser_view",{text:exact,hiddenText:"fixture not returned"},{callId:"old-query"});
  const navCall:Message={role:"assistant",seq:18,calls:[
    {id:"nav-query",name:"browser_tabs",arguments:{action:"goto",tab:"T1",url,query:"价目页"}},
    {id:"nav-missing",name:"browser_tabs",arguments:{action:"open",url,query:"未匹配"}},
    {id:"list-filter",name:"browser_tabs",arguments:{action:"list",query:"example.test"}},
  ]};
  const navQuery=page(19,"browser_tabs",{text:exact,queryText:{scope:"all",outputLimited:true,scanLimited:false,hiddenText:"fixture not returned"}},{callId:"nav-query"});
  const navNoMatch=page(20,"browser_tabs",{text:"",queryText:{scope:"all",outputLimited:false,scanLimited:false,matchedBlocks:0},hiddenText:"fixture not returned"},{callId:"nav-missing"});
  const navUnsupported=page(21,"browser_tabs",{text:"",queryText:{scope:"all",unsupported:true,scanLimited:true}});
  const listFilter=page(22,"browser_tabs",{text:exact},{callId:"list-filter"});
  const checks=[
    {id:"nav",status:"verified" as const,seq:19,evidence:exact},
    {id:"nav-meta",status:"verified" as const,seq:19,evidence:"fixture not returned"},
    {id:"price",status:"verified" as const,seq:1,evidence:exact},
    {id:"long",status:"verified" as const,seq:1,evidence:long},
    {id:"unavailable",status:"verified" as const,seq:1,evidence:"not in the returned receipt"},
    {id:"partial",status:"verified" as const,seq:4,evidence:exact},
    {id:"bounded",status:"verified" as const,seq:11,evidence:exact},
    {id:"metadata",status:"verified" as const,seq:11,evidence:"fixture not returned"},
  ];
  const rows=[native,output,missingIdentity,partial,sandbox,retired,replay,failed,secret,oldTruncated,boundedQuery,noMatch,disabled,unsupported,fakeQuery,oldQuery,oldQueryView,navCall,navQuery,navNoMatch,navUnsupported,listFilter];
  const handoff=browserObservations(rows,stage,"套餐价格","基础档月付8元",checks);
  const bySeq=new Map(handoff.map(o=>[Number(o.ref.split("#")[1]),o]));
  const observed=bySeq.get(1)!;
  assert.equal(observed.tool,"browser_view");assert.equal(observed.sourceKind,"native_page_candidate");
  assert.equal(observed.excerptTruncated,true);
  assert.deepEqual(observed.checks?.[0],{id:"price",quote:exact});
  assert.deepEqual(observed.checks?.[1],{id:"long",quoteTruncated:true,quoteChars:Array.from(long).length});
  assert.deepEqual(observed.checks?.[2],{id:"unavailable",quoteUnavailable:true});
  assert.equal(bySeq.get(2)?.tool,"browser_eval");assert.equal(bySeq.get(2)?.sourceKind,"tool_output");
  assert.equal(bySeq.get(3)?.sourceKind,"unclassified");
  assert.equal(bySeq.get(4)?.sourceKind,"unclassified");assert.equal(bySeq.get(4)?.receiptPartial,true);
  assert.equal(bySeq.get(4)?.checks?.[0]?.quote,undefined);
  assert.notEqual(bySeq.get(5)?.sourceKind,"native_page_candidate");
  assert.equal(bySeq.get(10)?.receiptPartial,true);assert.equal(bySeq.get(10)?.sourceKind,"unclassified");
  assert.deepEqual(bySeq.get(11)?.queryLimits,{scope:"viewport",scanLimited:true,outputLimited:true});
  assert.equal(bySeq.get(11)?.receiptPartial,undefined);
  assert.equal(bySeq.get(11)?.sourceKind,"native_page_candidate");
  assert.deepEqual(bySeq.get(11)?.checks?.[0],{id:"bounded",quote:exact});
  // A second view of the same URL must preserve the returned quote only,
  // never fall back to the JSON receipt with unrelated metadata.
  assert.equal(bySeq.get(11)?.excerpt,exact);
  assert.deepEqual(bySeq.get(11)?.checks?.[1],{id:"metadata",quoteUnavailable:true});
  assert.deepEqual(bySeq.get(12)?.queryLimits,{scope:"all",scanLimited:false,outputLimited:false});
  assert.equal(bySeq.get(12)?.sourceKind,"unclassified");
  assert.equal(bySeq.get(12)?.excerpt,"");
  assert(!JSON.stringify(handoff).includes("fixture not returned"));
  assert(!JSON.stringify(handoff).includes("hiddenText"));
  assert.equal(browserObservations(rows,stage,"","",checks,"fixture not returned").length,0);
  assert.deepEqual(bySeq.get(13)?.queryLimits,{scope:"viewport",textDisabled:true});
  assert.equal(bySeq.get(13)?.sourceKind,"unclassified");
  assert.deepEqual(bySeq.get(14)?.queryLimits,{scope:"all",unsupported:true,scanLimited:true});
  assert.equal(bySeq.get(14)?.sourceKind,"unclassified");
  assert.equal(bySeq.get(15)?.queryLimits,undefined);assert.equal(bySeq.get(15)?.sourceKind,"tool_output");
  assert.equal(bySeq.get(17)?.queryLimits,undefined);assert.equal(bySeq.get(17)?.excerpt,exact);
  assert.equal(bySeq.get(19)?.sourceKind,"native_page_candidate");assert.equal(bySeq.get(19)?.excerpt,exact);
  assert.deepEqual(bySeq.get(19)?.queryLimits,{scope:"all",scanLimited:false,outputLimited:true});
  assert.deepEqual(bySeq.get(19)?.checks,[{id:"nav",quote:exact},{id:"nav-meta",quoteUnavailable:true}]);
  assert.equal(bySeq.get(20)?.sourceKind,"unclassified");assert.equal(bySeq.get(20)?.excerpt,"");
  assert.deepEqual(bySeq.get(20)?.queryLimits,{scope:"all",scanLimited:false,outputLimited:false});
  assert.deepEqual(bySeq.get(21)?.queryLimits,{scope:"all",scanLimited:true,unsupported:true});
  assert.equal(bySeq.get(22)?.queryLimits,undefined,"list retains title/URL filtering");
  for(const n of [6,7,8,9])assert(!bySeq.has(n),"retired/replayed/failed/private reference must not be exposed");
});

test("browser handoff preserves late pages and every extract without copying full documents", () => {
  const rows: Message[] = Array.from({ length: 40 }, (_, i) => ({
    role: "tool", seq: i + 1, name: "browser_tabs",
    text: JSON.stringify({ tab: "t", url: "https://example.test/" + i,
      text: (i === 39 ? "会员服务协议的适用范围" : "搜索结果") + "内容".repeat(1000) }),
  }));
  rows.push({ role: "tool", seq: 41, name: "browser_eval", text: '{"tab":"t","value":"协议补充条款"}' },
    { role: "tool", seq: 42, name: "browser_eval", text: "secret", privateResultRef: "private" },
    { role: "tool", seq: 43, name: "browser_eval", text: "failed", error: true });
  const items = browserObservations(rows, "stage", "会员服务协议", "适用范围");
  assert.deepEqual(items.map(p => p.ref), rows.slice(0, 41).map(m => "stage#" + m.seq));
  assert.match(items[39].excerpt, /会员服务协议/);
  assert.equal(items[40].lastSeenUrl, "https://example.test/39");
  assert(items.reduce((n, p) => n + [...p.excerpt].length, 0) <= 16000);
  rows.push({ ...rows[0], seq: 44, text: JSON.stringify({ url: "https://example.test/0", text: "正文".repeat(900) + "唯一命中" }) });
  assert.equal(browserObservations(rows, "stage", "", "").length, 42);
  const hits = browserObservations(rows, "stage", "", "", [], "唯一命中");
  assert.deepEqual(hits.map(h => h.ref), ["stage#44"]);
  assert.match(hits[0].excerpt, /唯一命中/);
});

test("shortened expert refs must be unique before resolving the sequence", async () => {
  const { citedSources } = await import("../server/core/delivery-evidence");
  const proof = (ref: string) => ({ ref, ok: true, tool: "browser_eval" });
  const rows = [proof("abcd1234#17"), proof("abcd6789#18"), proof("efgh1234#17"), proof("main#17")];
  assert.deepEqual([...citedSources(rows, "", "abcd…#17 efgh…#17 abcd6...#18")].map(r => r.ref),
    ["efgh1234#17", "abcd6789#18"]);
  assert.equal(citedSources(rows, "main xxxx…#17", "abc…#17").size, 0);
});

test("transcript citations resolve an actual expert and never guess across conflicting sources", async () => {
  const { citedSources } = await import("../server/core/delivery-evidence");
  const stage = "2bca8913", other = "2bca7693";
  const rows = [stage+"#930", stage+"#931", other+"#930", "main#931", stage+"#942", stage+"#943"]
    .map(ref => ({ ref, ok: !ref.endsWith("#943"), tool: "browser_eval" }));
  const refs = (s: string) => [...citedSources(rows, s, "")].map(p => p.ref);
  assert.deepEqual(refs("2bca8 m930/m931, 2bca8#942"), [stage+"#930", stage+"#931", stage+"#942"]);
  assert.deepEqual(refs("m00931 m942 m943"), ["main#931", stage+"#942"]);
  assert.deepEqual(refs("2bca#930 2bca m942 m930 #931 unknown#942 正文 #942"), []);
});

test("host deliveries check explicit receipts in evidence, summary and report against the actual current store", async t => {
  const { store, root, task, gate } = await fixture();
  t.after(() => store.close());
  const good = (await store.append(root.id, {role:"tool", name:"read", text:"Synthetic result."})).seq!;
  const failed = (await store.append(root.id, {role:"tool", name:"read", text:"Synthetic error", error:true})).seq!;
  const rows = await store.messages(root.id);
  const run = (field:"evidence"|"summary"|"body", value:string) => gate.check(task, rows, {...delivery,[field]:value});
  for (const field of ["evidence","summary","body"] as const) {
    for (const ref of ["main#"+good,"main m"+good,"m"+String(good).padStart(5,"0"),"`main#"+good+"`","回执 #"+good,"receipt id: #"+good,"回执 m"+good]) {
      const valid=await run(field,"证据："+ref);
      assert("hostChecked" in valid, field+": "+ref);
    }
    for (const ref of ["main#999","main m999","m00999","other-frame#999","回执 #999","回执 m999","receipt: `m999`","main#"+failed,"`main m999`","main m"+good+"/m999"]) {
      const rejected=await run(field,"证据："+ref);
      assert("missing" in rejected && rejected.missing.some(s=>s.includes("回执")), field+": "+ref);
    }
    const ordinary=await run(field,"PR #123，PR#456，org/repo#789；CSS: #333; Markdown heading: #123；function m42() {}; Updated function `m42`. 21 m2 sampling area");
    assert("hostChecked" in ordinary, field+": project and code notation are not receipts");
  }
});

test("an inventoried session missing its checklist cannot be replaced by an unrelated read", async () => {
  const { store, task, check } = await fixture();
  try {
    const result = await check(task, [
      { role: "user", seq: 2, phaseWork: {
        id: "w2", phase: { name: "browser_agent", seq: 1 }, stage: "gone", readOnly: false, coverage: true,
      } },
      { role: "tool", name: "read", seq: 3, text: "other" },
    ], delivery);
    assert(!result.checked);
    assert.match(result.missing.join(""), /w2.*清单/);
  } finally { await store.close(); }
});

test("coverage is judged by verified scope, one batch can prove multiple items", async () => {
  const { store, root, task, check } = await fixture();
  try {
    const child = await store.newSession({
      phaseParent: root.id, phaseSeq: 1, phaseRole: "code_agent", stageSource: root.id,
      taskId: root.taskId, ownerId: root.ownerId, employeeId: root.employeeId,
    });
    await recordPhaseInBrief(store, root.id, {
      phaseSession: child.id, role: "code_agent", seq: 1, status: "completed", task: "查看筛选条件", result: "已全部检查",
    });
    const coverage = (await openPhaseCoverage(store, child, task, true, 0))!;
    await store.append(child.id, { role: "tool", name: "read", text: "订单页筛选项、库存页筛选项" });
    await coverage.update({ items: [
      { id: "订单", status: "verified", evidence: "订单页筛选项" }, { id: "库存", status: "pending" },
    ] });
    const gap = await check(task, [], delivery);
    assert(!gap.checked);
    assert.match(gap.missing.join(""), /库存/);
    assert(!(await check(task, [], { ...delivery, waived: ["其他范围"], waivedStages: ["other"] })).checked);
    await coverage.update({ items: [{ id: "库存", status: "verified", evidence: "库存页筛选项" }], review: "与路由清单核对" });
    assert((await check(task, [], delivery)).checked);
  } finally { await store.close(); }
});

test("edits invalidate earlier checks including a late background result; a fresh test restores host eligibility", async () => {
  const { store, task, check } = await fixture();
  try {
    const rows: Message[] = [];
    const run = (name: string, args: object, value: object) => {
      const id = String(rows.length + 1);
      rows.push({ role: "assistant", seq: rows.length + 1, calls: [{ name, arguments: args, id }] });
      rows.push({ role: "tool", name, seq: rows.length + 1, callId: id, text: JSON.stringify(value) });
    };
    run("bash", { command: "npm test" }, { exitCode: 0 });
    run("bash", { command: "npm run build" }, { running: true, jobId: 4 });
    run("edit", { path: "index.ts" }, { path: "index.ts" });
    run("bash_poll", { job_id: 4 }, { exitCode: 0, jobId: 4 });
    const blocked = await check(task, rows, delivery);
    assert(!blocked.checked);
    assert.match(blocked.missing.join(""), /最后一次修改/);
    run("bash", { command: "npm test" }, { exitCode: 0 });
    assert((await check(task, rows, delivery)).checked);
  } finally { await store.close(); }
});

test("readbacks verify each actual file version independently, never by a clipped path or another target", async () => {
  const { store, task, check } = await fixture();
  try {
    const rows: Message[] = [];
    const file = (name: string, path: string, target = "cloud") => {
      const id = String(rows.length + 1);
      rows.push({ role: "assistant", seq: rows.length + 1, calls: [{ id, name, arguments: { path, target } }] });
      rows.push({ role: "tool", name, seq: rows.length + 1, callId: id, text: name + " ok" });
    };
    const path = "/work/" + "long-path/".repeat(32) + "one.md";
    file("write", path);
    file("read", path + ".old");
    file("read", path, "client");
    assert.match((await check(task, rows, delivery)).missing.join(""), /#2 .*one\.md/);
    file("read", path);
    file("write", "two.md");
    file("read", "./two.md");
    assert((await check(task, rows, delivery)).checked);
    file("edit", path);
    assert.match((await check(task, rows, delivery)).missing.join(""), /#14 .*one\.md/);
    file("read", path);
    assert((await check(task, rows, delivery)).checked);
  } finally { await store.close(); }
});

test("missing and foreign evidence cannot turn a scoped review into a text-only delivery", async () => {
  const { store, root, task, check } = await fixture();
  try {
    const missing = await check(task, [{ role: "tool", name: "task_brief", seq: 1, text: "ok", coverageRecorded: true }], delivery);
    assert.match(missing.missing.join(""), /主会话本轮/);
    const foreign = await store.newSession({ taskId: root.taskId, ownerId: "other", phaseRole: "code_agent", phaseParent: root.id });
    await recordPhaseInBrief(store, root.id, {
      phaseSession: foreign.id, role: "code_agent", seq: 1, status: "completed", task: "现场核查", result: "已完成",
    });
    const result = await check(task, [], delivery);
    assert.match(result.missing.join(""), /专家会话/);
  } finally { await store.close(); }
});

test("an unrelated successful main read cannot substitute for the expert's work", async () => {
  const { store, root, task, check } = await fixture();
  try {
    const stage = await store.newSession({ taskId: root.taskId, employeeId: root.employeeId,
      ownerId: root.ownerId, phaseRole: "code_agent", phaseParent: root.id, phaseSeq: 1 });
    await recordPhaseInBrief(store, root.id, {
      phaseSession: stage.id, role: "code_agent", seq: 1, status: "completed", task: "验收", result: "全部通过",
    });
    const result = await check(task, [{ role: "tool", seq: 1, name: "read", text: "README" }], delivery);
    assert.equal(result.checked, false);
    assert.match(result.missing.join(""), /专家自述/);
  } finally { await store.close(); }
});

test("staged report readback requires the exact final cloud write, including content and path", async () => {
  const { store, task, gate, check } = await fixture();
  try {
    const path = "/work/summary.md";
    const rows: Message[] = [
      { role: "assistant", seq: 1, calls: [{ id: "a", name: "write", arguments: { path, content: "new" } }] },
      { role: "tool", seq: 2, callId: "a", name: "write", text: "ok" },
    ];
    const submit = (data: string, reviewPath?: string) => check(task, rows, { ...delivery,
      files: gate.files([{ name: "summary.md", reviewPath, data: Buffer.from(data) }]) });
    assert(!(await submit("new")).checked);
    assert(!(await submit("new", "/other/summary.md")).checked);
    assert(!(await submit("stale", path)).checked);
    assert((await submit("new", path)).checked);
    rows.push({ role: "assistant", seq: 3, calls: [{ id: "b", name: "edit", arguments: { path } }] },
      { role: "tool", seq: 4, callId: "b", name: "edit", text: "ok" });
    assert(!(await submit("new", path)).checked);
  } finally { await store.close(); }
});

test("coordinator can cite a current expert receipt without a second fetch, and host verification rechecks the source", async () => {
  const { store, root, task, check } = await fixture();
  try {
    const child = await store.newSession({
      phaseParent: root.id, phaseSeq: 1, phaseRole: "browser_agent", taskId: task.id,
      ownerId: root.ownerId, employeeId: root.employeeId, asyncCoordinator: true,
    });
    const entry = { phaseSession: child.id, role: "browser_agent" as const, seq: 1,
      status: "completed", verificationStatus: "verified" as const, task: "查看协议", result: "已核实协议",
      evidence: { visitedUrls: [{ url: "https://example.com/rules" }], screenshots: [], tabs: [], errors: [], documentPaths: [] } };
    await recordPhaseInBrief(store, root.id, { ...entry, verificationStatus: "unverified" });
    const quote = "协议第七条规定每月结算";
    const row: Message = { role: "tool", name: "browser_eval", text: quote };
    for (const extra of [{}, { error: true }, { privateResultRef: "private" }, { role: "assistant" as const },
      { name: "read", text: "无关材料" }, { retiredContextReceipt: true as const }]) await store.append(child.id, { ...row, ...extra });
    const coverage = (await openPhaseCoverage(store, child, task, true, 0))!;
    const item = { id: "结算", status: "verified", evidence: quote };
    await coverage.update({ items: [item], review: "核对条款" });
    const ref = child.id + "#1";
    const index = browserObservations(await store.messages(child.id), child.id, "", "", coverage.state.items);
    assert.deepEqual(index.find(o => o.ref === ref)?.checks, [{ id: item.id, quote }]);
    const cite = (source = ref, evidence = quote) =>
      mainCoverage(store, root, task, { items: [{ ...item, evidence, ref: source }], review: "对照协议" });
    await assert.rejects(cite());
    await recordPhaseInBrief(store, root.id, entry);
    for (const n of [2, 3, 4, 5, 6, 7]) await assert.rejects(cite(child.id + "#" + n));
    await assert.rejects(cite(ref, "协议明确要求每周结算"));
    await assert.rejects(cite("missing#1"));
    await assert.rejects(mainCoverage(store, { ...root, ownerId: "eve" }, task, { items: [{ ...item, ref }] }));
    assert.equal((await cite()).items[0].ref, ref);
    const submit = () => check(task, [], {...delivery, evidence: ref});
    assert((await submit()).checked);
    await recordPhaseInBrief(store, root.id, { ...entry, checkpointed: true });
    await assert.rejects(cite());
    assert.equal((await submit()).checked, false);
    await recordPhaseInBrief(store, root.id, entry);
    task.cycleBoundarySeq = 1;
    await assert.rejects(cite());
  } finally { await store.close(); }
});

test("source receipts exclude failed, private and previous-frame evidence; valid current source stays exact", async t => {
  const {store,root,task,signal,check} = await fixture();
  t.after(()=>store.close());
  const old=await store.append(root.id,{role:"tool",name:"read",text:"old private frame"});
  task.cycleBoundarySeq=old.seq;
  const privateRow=await store.append(root.id,{role:"tool",name:"read",text:"private data",privateResultRef:"secret"});
  const failed=await store.append(root.id,{role:"tool",name:"bash",text:'{"exitCode":1}'});
  const accepted=await store.append(root.id,{role:"tool",name:"read",text:"actual current observation"});
  const rows=await store.messages(root.id);
  for (const seq of [old.seq,privateRow.seq,failed.seq,999]) {
    const result=await check(task,rows,{...delivery,evidence:"main#"+seq});
    assert.equal(result.checked,false);
    assert(result.missing.length);
  }
  assert((await check(task,rows,{...delivery,evidence:"main#"+accepted.seq})).checked);
  signal.abort();
});
test("cropped legacy capture preserves original geometry without claiming CSS viewport", () => {
  const rows:Message[]=[
    {role:"assistant",seq:1,calls:[{id:"view",name:"browser_view",arguments:{zoom:{x:300,y:20,width:160,height:90}}}]},
    {role:"tool",seq:2,name:"browser_view",callId:"view",text:JSON.stringify({tab:"a",url:"https://example.test/",viewport:[160,90],
      text:"x".repeat(9000),images:[{pixelWidth:160,pixelHeight:90,x:300,y:20,width:160,height:90}]})},
  ];
  const captures=receipts(rows,"main",0,new Map(),[]);
  assert.equal(captures.length,1);
  assert.deepEqual(captures[0].geometry,{cssViewport:undefined,cropRect:[300,20,160,90],imagePixelSize:[160,90]});
});

test("ordinary browser handoff prioritizes only an explicit same-turn reference and complete original native short quote inside the existing budget",()=>{
  const stage="a".repeat(32),url="https://example.test/graph";
  const quote="A cycle raises CycleError and unblocked nodes remain available.";
  const body="Background.\n".repeat(2300)+quote+"\nRest.";
  const author:Message={role:"assistant",seq:1,calls:[{id:"view",name:"browser_view",arguments:{tab:"T1",screenshot:false}}]};
  const row:Message={role:"tool",seq:2,callId:"view",name:"browser_view",text:JSON.stringify({tab:"T1",snapshotId:"s1",url,text:body})};
  const run=(rows:Message[],result:string,query="")=>browserObservations(rows,stage,"Investigate graph page",result,[],query);
  const explicit="m00002 原文：“"+quote+"”";
  const before=run([author,row],"Source quote: “"+quote+"”");
  assert.equal(before.length,1);
  assert.equal(before[0].sourceKind,"native_page_candidate");
  assert(!before[0].excerpt.includes(quote),"reproduced: original quote at >24k was missing from ordinary bounded handoff");
  const after=run([author,row],explicit);
  assert.deepEqual(after.map(x=>x.ref),before.map(x=>x.ref));
  assert.equal(after[0].sourceKind,before[0].sourceKind);
  assert(after[0].excerpt.includes(quote));assert(body.includes(after[0].excerpt),"one contiguous observed page window, not assembled text");
  assert.equal(after[0].excerptTruncated,true);
  assert(after[0].excerpt.length<=before[0].excerpt.length,"prefer the short literal without inflating prompt bytes");
  assert(run([author,row],stage+"#2 原文：“"+quote+"”")[0].excerpt.includes(quote));
  const withoutPair=["```\n"+explicit+"\n```",explicit.replace("m00002","m00099"),explicit.replace("m00002","b".repeat(32)+"#2"),
    'Nearby m00002 conclusion: “'+quote+'”', 'm00002 原文：“'+quote+' x”'];
  for(const result of withoutPair)assert(!run([author,row],result)[0].excerpt.includes(quote),result);
  assert(!run([row],explicit)[0].excerpt.includes(quote),"no actual unique call author");
  const dupAuthor={...author,seq:1,calls:[...author.calls!,...author.calls!]};
  assert(!run([dupAuthor,row],explicit)[0].excerpt.includes(quote));
  const repeated={...row,text:JSON.stringify({tab:"T1",snapshotId:"s1",url,text:body+"\n"+quote})};
  assert(!run([author,repeated],explicit)[0].excerpt.includes(quote),"literal repeated in source is not preferential");
  const wrongKind={...row,callId:"other"};
  assert(!run([author,wrongKind],explicit)[0].excerpt.includes(quote));
  const protectedRows:Message[]=[
    {...row,reviewEvidence:{id:"r",digest:"d",chars:body.length+500,partial:true,state:"captured"}},
    {...row,reviewEvidence:{id:"r",digest:"d",chars:body.length+500,state:"captured"}},
    {...row,text:JSON.stringify({tab:"T1",snapshotId:"s1",url,text:body,truncated:true})},
    {...row,text:row.text!.replace('"text":','"text":"ambiguous duplicate","text":')},
    {...row,text:row.text!.replace('"text":','"queryText":{"textDisabled":true,"textDisabled":false},"text":')},
    {...row,text:row.text!.replace('"snapshotId":','"\\u0073ecret":"unrecognized","snapshotId":')},

    {...row,text:JSON.stringify({tab:"T1",snapshotId:"s1",url:url+"?token=secret123",text:body})},
    {...row,text:JSON.stringify({tab:"T1",snapshotId:"s1",url:url+"?%74oken=secret123",text:body})},
    {...row,text:JSON.stringify({tab:"T1",snapshotId:"s1",url,text:"Background.\n".repeat(2300)+quote+"\nhttps://example.test/?%74oken=fixture-secret-value\nRest."})},
    {...row,text:JSON.stringify({tab:"T1",snapshotId:"s1",url,text:body+"\nBearer Abcdef123456789"})},
    {...row,error:true},{...row,historicalRead:true},{...row,retiredContextReceipt:true},{...row,privateResultRef:"private"},
  ];
  for(const rejected of protectedRows){
    const a=run([author,rejected],explicit),b=run([author,rejected],"Source quote: “"+quote+"”");
    assert.deepEqual(a.map(x=>x.excerpt),b.map(x=>x.excerpt),"invalid/protected source gets only the unchanged legacy preview");
  }
  const click={...author,calls:[{id:"view",name:"browser_act",arguments:{tab:"T1",steps:[{op:"click",index:0}]}}]};
  const popup=(openedTabs:object[])=>({...row,name:"browser_act",text:JSON.stringify({ok:true,tab:"T2",openedTabs,url,text:body,snapshotId:"s2"})});
  assert(run([click,popup([{tag:"T2"}])],explicit)[0].excerpt.includes(quote),"one host-opened controllable tab supplies the action's visible snapshot");
  for(const opened of [[],[{tag:"T3"}],[{tag:"T2"},{tag:"T3"}],[{tag:"T2",controllable:false}]])
    assert(!run([click,popup(opened)],explicit)[0].excerpt.includes(quote),"unbound or ambiguous tab switch");
  const wrongTab={...author,calls:[{...author.calls![0],arguments:{tab:"another",screenshot:false}}]};
  assert(!run([wrongTab,row],explicit)[0].excerpt.includes(quote),"mismatched actual tab cannot prioritize a new preview");
  const tabsAuthor={...author,calls:[{...author.calls![0],name:"browser_tabs",arguments:{action:"goto",tab:"T1",url,view:false}}]};
  const tabsRow={...row,name:"browser_tabs"};
  assert.deepEqual(run([tabsAuthor,tabsRow],explicit).map(x=>x.excerpt),
    run([tabsAuthor,tabsRow],"Source quote: “"+quote+"”").map(x=>x.excerpt),"view=false never upgrades preview");
  const originalQuote="Background fact already present.";
  const scattered={...row,text:JSON.stringify({tab:"T1",snapshotId:"s1",url,text:originalQuote+"\n"+body})};
  const single=run([author,scattered],"m00002 原文：“"+originalQuote+"”");
  assert(single[0].excerpt.includes(originalQuote));
  const multi=run([author,scattered],explicit+"\nm00002 原文：“"+originalQuote+"”");
  assert(multi[0].excerpt.includes(originalQuote),"another already-visible valid paired quotation cannot be lost");
  const searchA=run([author,row],explicit,"Background"),searchB=run([author,row],"Source quote: “"+quote+"”","Background");
  assert.deepEqual(searchA,searchB,"existing search projection is not a new handoff priority");
  // Many current refs: never remove or reorder keys to favour a quote. The
  // user-visible text budget is conserved even when the per-ref share shrinks.
  const busyRows:Message[]=[];
  for(let i=0;i<36;i++){
    const id="i"+i;
    busyRows.push({role:"assistant",seq:2*i+1,calls:[{id,name:"browser_view",arguments:{tab:"T"+i}}]});
    busyRows.push({role:"tool",seq:2*i+2,callId:id,name:"browser_view",text:JSON.stringify({tab:"T"+i,snapshotId:"s"+i,url:"https://example.test/"+i,text:body})});
  }
  const longQuote="m00002 原文：“"+quote+"”";
  const busy=run(busyRows,longQuote);
  assert.equal(busy.length,36);assert.equal(new Set(busy.map(x=>x.ref)).size,36);
  assert(busy.find(x=>x.ref===stage+"#2")?.excerpt.includes(quote));
  assert(busy.reduce((n,x)=>n+Array.from(x.excerpt).length,0)<=16000);
  const longLiteral="Exact paired statement "+ "word ".repeat(90)+"end.";
  const longBody="Background.\n".repeat(2300)+longLiteral+"\nRest.";
  busyRows[1]={...busyRows[1],text:JSON.stringify({tab:"T0",snapshotId:"s0",url:"https://example.test/0",text:longBody})};
  const rebalanced=run(busyRows,"m00002 原文：“"+longLiteral+"”");
  assert(!rebalanced.find(x=>x.ref===stage+"#2")?.excerpt.includes(longLiteral),"over-share quote cannot steal unrelated preview budget");
  assert(rebalanced.reduce((n,x)=>n+Array.from(x.excerpt).length,0)<=16000);
  assert.equal(rebalanced.length,36);

});

test("explicit tool-output quote priority reuses full unique decoded browser_eval value and never promotes native or metadata",()=>{
  const stage="b".repeat(32),quote="A decoded source statement with exact values.";
  const text="Background.\n".repeat(2300)+quote+"\n"+"Tail.\n".repeat(100);
  const author:Message={role:"assistant",seq:1,calls:[{id:"eval",name:"browser_eval",arguments:{tab:"T1",code:"fixture"}}]};
  const evalRow=(value:unknown,extra:object={}):Message=>({role:"tool",seq:2,callId:"eval",name:"browser_eval",text:JSON.stringify({ok:true,tab:"T1",...extra,value})});
  const result="m00002 原文：“"+quote+"”";
  const inspect=(row:Message,r=result)=>browserObservations([author,row],stage,"Lookup",r);
  const accepted=inspect(evalRow([text]))[0];
  assert.equal(accepted.sourceKind,"tool_output");
  assert.equal(accepted.excerpt,quote,"copy exactly the validated decoded literal, not raw JSON metadata");
  assert.equal(accepted.excerptTruncated,true);
  for(const row of [evalRow("other",{title:quote}),evalRow([text,quote]),evalRow("x".repeat(4097)+quote),
    evalRow([text],{truncated:true}),evalRow([text],{tab:"wrong"}),evalRow([text],{executed:false}),evalRow([text],{url:"https://example.test/?%61ccess_token=secret123"}),evalRow([text],{header:"\nBearer Abcdef123456789"}),evalRow([text],{header:"https://example.test/?token=secret123"})]){
    const old=inspect(row,"Source quote: “"+quote+"”");
    assert.deepEqual(inspect(row).map(x=>x.excerpt),old.map(x=>x.excerpt),"unmatched, ambiguous, overlong, partial or sensitive output must not win preview priority");
  }
});
