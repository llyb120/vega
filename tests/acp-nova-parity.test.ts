import assert from "node:assert/strict";
import test from "node:test";
import { Context } from "../server/core/context";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { ProviderError } from "../server/core/provider";
import { Store } from "../server/core/store";

// Reference: Nova dev-v0.1.907 (77e72644a3e72e6ee60347d00f462d51cdc2fe3c),
// src-tauri/src/lyra/context/acp.rs. Keep stable Vega sequence IDs and its
// provider-side output reserve: compare normalized policies, not tokenizers.
test("Nova ACP pressure follows the actual model window and preserves the output reserve", async () => {
  const db=await Store.open(":memory:");
  try {
    const session=await db.newSession();
    const ctx=await Context.open(db,session.id);
    const profiles=[
      {window:2_000_000,reserve:32_000,overhead:12,expected:[900_000,1_500_000,1_840_000,1_500_000]},
      {window:1_000_000,reserve:32_000,overhead:12,expected:[450_000,750_000,920_000,750_000]},
      {window:200_000,reserve:8_000,overhead:12,expected:[90_000,150_000,184_000,150_000]},
      {window:64_000,reserve:16_000,overhead:12,expected:[28_800,48_000,47_744,47_104]},
      {window:64_000,reserve:16_000,overhead:49_000,expected:[28_800,48_000,47_744,47_104]},
    ];
    for (const p of profiles) {
      await ctx.configure(p.window,p.reserve,p.overhead,"p/m");
      const status=await ctx.status();
      assert.deepEqual([status.nudgeAtTokens,ctx.strongNudgeAtTokens(),status.emergencyTruncationAtTokens,status.emergencyTargetTokens],p.expected);
      assert.equal(status.hardCeilingTokens,p.window-p.reserve-256);
      assert.equal(status.reservedOutput,p.reserve);
    }
    // A later smaller actual overhead must not inherit a reduced output reserve.
    await ctx.configure(64_000,16_000,500,"p/m");
    const reopened=await Context.open(db,session.id);
    assert.equal((await reopened.status()).reservedOutput,16_000);
  } finally { await db.close(); }
});

test("Nova ACP lifecycle keeps an open multi-tool unit and canonical archive intact", async () => {
  const db=await Store.open(":memory:");
  try {
    const session=await db.newSession();
    const ctx=await Context.open(db,session.id);
    const append=(m:Parameters<Store["append"]>[1])=>db.append(session.id,m);
    await append({role:"user",text:"Do not change deployment settings."});
    await append({role:"assistant",calls:[{id:"a",name:"read",arguments:{}},{id:"b",name:"read",arguments:{}}]});
    await append({role:"tool",name:"read",callId:"a",text:"ORIGINAL-NEEDLE "+"first receipt ".repeat(1800)});
    await append({role:"tool",name:"read",callId:"b",text:"second receipt ".repeat(1800)});
    await append({role:"assistant",text:"The prior inspection is done."});
    await append({role:"user",text:"Continue inspection."});
    await append({role:"assistant",calls:[{id:"active",name:"read",arguments:{}}]});
    const canonical=await db.messages(session.id);
    const summary="Historical source inspections finished. Deployment settings must not be changed. Current inspection remains unfinished.";
    const result=await ctx.compress([
      {startRef:"m00003",endRef:"m00003",summary},
      {startRef:"m00006",endRef:"m00006",summary},
    ]);
    assert.equal(result.length,1);
    assert.equal(result.rejected?.length,1);
    const reopened=await Context.open(db,session.id);
    assert.equal((await reopened.status()).blocks[0].id,result[0].id);
    const original=await reopened.recall({positions:[3]});
    assert.match(original.messages.find(m=>m.seq===3)?.text || "",/ORIGINAL-NEEDLE/);
    await reopened.decompress(result[0].id);
    assert.equal((await reopened.status()).blocks.length,0);
    assert.deepEqual(await db.messages(session.id),canonical);
  } finally { await db.close(); }
});

test("a reserve-limited Nova-style emergency can actually reach its earlier target", async () => {
  const db=await Store.open(":memory:");
  try {
    const s=await db.newSession();
    const ctx=await Context.open(db,s.id);
    await db.append(s.id,{role:"user",text:"Keep the active request and original receipts."});
    await db.append(s.id,{role:"assistant",calls:[{id:"older",name:"read",arguments:{}}]});
    await db.append(s.id,{role:"tool",callId:"older",name:"read",text:"old archived lines ".repeat(12000)});
    await db.append(s.id,{role:"assistant",text:"The historical document was read."});
    await db.append(s.id,{role:"user",text:"Continue."});
    await db.append(s.id,{role:"user",text:"The active request remains untouched."});
    const original=await db.messages(s.id);
    await ctx.configure(64_000,32_000,100,"p/m");
    assert.ok(await ctx.shouldEmergency());
    const result=await ctx.emergency();
    assert.equal(result.status,"applied");
    assert.equal(result.truncated,1);
    assert.ok((await ctx.promptTokens())<=ctx.emergencyTargetTokens());
    assert.deepEqual(await db.messages(s.id),original);
  } finally { await db.close(); }
});

test("observed 125k/168k/246k requests below 45% of 1,048,000 never start ACP", async () => {
  const db=await Store.open(":memory:");
  try {
    const s=await db.newSession();
    const ctx=await Context.open(db,s.id);
    await ctx.configure(1_048_000,32_000,50,"p/m");
    for(const used of [125_000,168_000,246_000]){
      const payload=await ctx.promptView();
      await ctx.recordUsage(payload,{input:used});
      assert.equal((await ctx.status()).used,used);
      assert.equal(await ctx.nudge(),undefined);
      assert.equal(await ctx.shouldEmergency(),false);
      assert.deepEqual(await ctx.folds(),[]);
    }
  } finally { await db.close(); }
});

test("2M-window pressure requires at least 20k eligible material, even over 75%", async () => {
  const db=await Store.open(":memory:");
  try {
    const s=await db.newSession();
    const ctx=await Context.open(db,s.id);
    await ctx.configure(2_000_000,32_000,0,"p/m");
    const append=(m:Parameters<Store["append"]>[1])=>db.append(s.id,m);
    await append({role:"user",text:"Open original task."});
    await append({role:"assistant",calls:[{id:"small",name:"read",arguments:{}}]});
    await append({role:"tool",callId:"small",name:"read",text:"fact ".repeat(9200)});
    await append({role:"user",text:"Second independent unit."});
    await append({role:"user",text:"Protected request."});
    await append({role:"assistant",text:"Protected answer."});
    const pending=(await ctx.status()).compressibleRanges.reduce((sum,r)=>sum+r.tokens,0);
    assert.ok(pending>=10_000 && pending<20_000,String(pending));
    await ctx.recordUsage(await ctx.promptView(),{input:1_501_000});
    assert.equal(await ctx.nudge(),undefined);
    assert.equal(await ctx.shouldEmergency(),false);
  } finally { await db.close(); }
});

for (const mode of ["overflow","repair"] as const) test("Nova ACP real Engine "+mode, async ()=>{
  const db=await Store.open(":memory:");
  const engine=await Engine.create(db,new Catalog(db,new Subscriptions(db,"")),new Chrome(db,new ChromeBridge(),""));
  engine.employee.closed=true;
  try {
    await db.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},provider:{p:{api:"openai-completions",
      baseURL:"https://unused.test",models:{m:{limit:{context:1_000_000,output:8192}}}}}});
    const s=await db.newSession(), append=(m:Parameters<Store["append"]>[1])=>db.append(s.id,m);
    await append({role:"user",text:"Authorized original task."});
    await append({role:"assistant",calls:[{id:"old-read",name:"read",arguments:{path:"already-read.txt"}}]});
    await append({role:"tool",name:"read",callId:"old-read",text:"Archived successful observation ".repeat(2500)});
    await append({role:"user",text:"Preserve recent work."});
    await append({role:"assistant",text:"Recent response."});
    const original=await db.messages(s.id);
    const summary="Historical read completed. Its recorded result remains in the archive. Continue the authorized request without replaying any work.";
    const wrong={startRef:"m99998",endRef:"m99999",summary};
    let pass=0, fixed:{startRef:string;endRef:string;summary:string}|undefined;
    engine.providers.chat=async (_model,_system,rows)=>{
      assert.ok(++pass<=3);
      const sentCall=(id:string)=>rows.flatMap(r=>r.calls||[]).find(c=>c.id===id);
      if(mode==="overflow") {
        assert.equal(rows.some(r=>r.text?.includes("<context-budget>")),false);
        const projected=rows.find(r=>r.callId==="old-read")!;
        if(pass===1) {
          assert.ok(projected.text!.length>2000);
          throw new ProviderError("context_length_exceeded",400);
        }
        assert.match(projected.text!,/shortened for emergency context recovery/);
        return {role:"assistant",text:"Recovered without replaying the read."};
      }
      if(pass===1) return {role:"assistant",calls:[{id:"failed-fold",name:"compress",arguments:{ranges:[wrong]}}]};
      if(pass===2) {
        assert.deepEqual(sentCall("failed-fold")?.arguments.ranges,[wrong]);
        const tool=rows.find(r=>r.callId==="failed-fold")!;
        assert.equal(tool.acpRejected,"all");
        const known=/Current compressible ranges: (m\d+)\.\.(m\d+)/.exec(tool.text!);
        assert.ok(known);
        fixed={startRef:known[1],endRef:known[2],summary};
        return {role:"assistant",calls:[{id:"fixed-fold",name:"compress",arguments:{ranges:[fixed]}}]};
      }
      const wire=sentCall("fixed-fold")?.arguments.ranges[0];
      assert.equal(wire?.startRef,fixed?.startRef);
      assert.equal(wire?.endRef,fixed?.endRef);
      assert.match(wire?.summary || "",/summary now lives in its block/);
      return {role:"assistant",text:"Corrected the fold using listed eligible endpoints."};
    };
    await engine.run(s.id,{role:"user",text:"Continue the current work."});
    const canonical=await db.messages(s.id);
    assert.deepEqual(canonical.slice(0,original.length),original);
    assert.equal(canonical.filter(m=>m.callId==="old-read").length,1);
    assert.equal(pass,mode==="overflow"?2:3);
    assert.match(canonical.at(-1)?.text || "",mode==="overflow"?/Recovered without/:/Corrected the fold/);
    if(mode==="repair") {
      const call=canonical.flatMap(r=>r.calls||[]).find(c=>c.id==="fixed-fold");
      assert.deepEqual(call?.arguments.ranges,[fixed]);
    }
  } finally { await engine.close(); await db.close(); }
});

for(const mode of ["earlier span","concurrent configure"] as const) test("Nova ACP staged emergency: "+mode,{timeout:8000},async()=>{
  const db=await Store.open(":memory:");
  try {
    const s=await db.newSession(), ctx=await Context.open(db,s.id);
    const append=(m:Parameters<Store["append"]>[1])=>db.append(s.id,m);
    await append({role:"user",text:"Earlier independent span."});
    await append({role:"assistant",text:"older completed observation ".repeat(9500)});
    await append({role:"user",text:"Later independent span."});
    await append({role:"assistant",text:"later completed observation ".repeat(3200)});
    if(mode==="concurrent configure"){
      await append({role:"assistant",calls:[{id:"trim-candidate",name:"read",arguments:{}}]});
      await append({role:"tool",name:"read",callId:"trim-candidate",text:"archive proof ".repeat(1800)});
    }
    await append({role:"user",text:"Protected first unit."});
    await append({role:"user",text:"Protected second unit."});
    await ctx.configure(200_000,20_000,100,"p/m");
    const original=await db.messages(s.id);
    const brief="A completed span is recoverable from SQLite; protected user requirements remain unchanged.";
    if(mode==="earlier span") {
      const later=(await ctx.compress([{startRef:"m00003",endRef:"m00003",summary:brief}]))[0];
      const receipt=await ctx.emergency(true,async()=>brief);
      assert.equal(receipt.status,"applied",JSON.stringify(receipt));
      const live=await ctx.live();
      assert.equal(live.length,2);
      assert.equal(live[0].start,1);
      assert.equal(live[1].id,later.id);
    } else {
      let announce!:()=>void, proceed!:()=>void;
      const entered=new Promise<void>(resolve=>{announce=resolve;});
      const blocked=new Promise<void>(resolve=>{proceed=resolve;});
      const pending=ctx.emergency(true,async()=>{announce();await blocked;return brief;});
      await Promise.race([entered,pending.then(()=>{throw Error("Expected the emergency to reach summarization");})]);
      try { await ctx.configure(200_000,31_000,4_000,"p/m"); }
      finally { proceed(); }
      const receipt=await pending;
      assert.equal(receipt.status,"rejected",JSON.stringify(receipt));
      assert.equal((await ctx.status()).reservedOutput,31_000);
      assert.deepEqual(await ctx.folds(),[]);
      assert.deepEqual((await ctx.state()).truncated,[]);
    }
    assert.deepEqual(await db.messages(s.id),original);
  } finally {await db.close();}
});

test("Nova ACP recomputes the live budget for a real 1M-to-64k routed fallback",async()=>{
  const db=await Store.open(":memory:");
  const engine=await Engine.create(db,new Catalog(db,new Subscriptions(db,"")),new Chrome(db,new ChromeBridge(),""));
  engine.employee.closed=true;
  try {
    await db.put("config",{model:"p/big",scenes:{coding:["p/big","p/small"],lightweight:["p/big","p/small"]},
      provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{
        big:{limit:{context:1_000_000,output:8192}}, small:{limit:{context:64_000,output:8192}},
      }}}});
    const s=await db.newSession({scene:"coding",model:"p/big",phaseRole:"code_agent"});
    await db.append(s.id,{role:"user",text:"Keep the original requirement."});
    const original=await db.messages(s.id);
    const routed:string[]=[];
    engine.providers.chat=async model=>{
      routed.push(model.selection);
      if(model.selection==="p/big") throw new ProviderError("permanent model-specific error",400);
      return {role:"assistant",text:"Finished with the fallback model."};
    };
    await engine.run(s.id,{role:"user",text:"Continue on the same task."});
    assert.deepEqual(routed,["p/big","p/small"]);
    assert.equal((await db.session(s.id)).model,"p/small");
    const reopened=await Context.open(db,s.id);
    assert.equal((await reopened.status()).contextWindow,64_000);
    assert.equal((await reopened.status()).nudgeAtTokens,28_800);
    assert.deepEqual((await db.messages(s.id)).slice(0,original.length),original);
  } finally {await engine.close();await db.close();}
});
