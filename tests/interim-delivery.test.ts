import { fixturePacket, fixtureReview } from "./model-text-fixture";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { checkedExcerpt, combinedExcerpt, currentInterim, makeInterim } from "../server/core/interim-delivery";
import { chatHistory } from "../server/core/chat-page";

const fact = "第一份样本中有 7 个可用项目。", limit = "第二份样本的数量还没核实。";
const fake = "两份都已全部验证。", redacted = "private-secret-do-not-publish";
const goal = "对比第一份和第二份样本的可用项目数量，不能确认请说明。";
const excerpt = (ref: string) => ({ facts: [{ text: fact, refs: [ref] }], limits: [{ index: 1, text: limit }] });

test("optional public excerpt rejects bogus refs, sensitive formatting or incomplete coverage; only current scope offerable", () => {
  const valid = new Set(["main#1"]), gaps = ["原始检查二"];
  assert.ok(checkedExcerpt(excerpt("main#1"), valid, gaps));
  assert.equal(checkedExcerpt(excerpt("wrong"), valid, gaps), undefined);
  assert.equal(checkedExcerpt(excerpt("main#1"), valid, [...gaps, "另一缺口"]), undefined);
  assert.equal(checkedExcerpt({ ...excerpt("main#1"), facts: [{ text: "https://example.test/secret", refs: ["main#1"] }] }, valid, gaps), undefined);
  const validated = checkedExcerpt(excerpt("main#1"),valid,gaps)!;
  assert.deepEqual(combinedExcerpt([{passed:true},{passed:false,interim:validated}]), validated);
  assert.equal(combinedExcerpt([{passed:false},{passed:false,interim:validated}]), undefined);
  assert.equal(combinedExcerpt([{passed:false,interim:validated},{passed:false,interim:{...validated,facts:[{text:"有矛盾的结论",refs:["main#1"]}]}}]), undefined);
  assert.deepEqual(combinedExcerpt([{passed:false,interim:validated},{passed:false,interim:{...validated,limits:["第三份样本数量未核实"]}}])?.limits,[limit,"第三份样本数量未核实"]);
  const task: any = {id:"t",status:"running",workSession:"w",text:"t",revision:2}; task.interimDelivery = makeInterim(task, checkedExcerpt(excerpt("main#1"),valid,gaps)!,1);
  assert.ok(currentInterim(task));
  for (const delta of [{revision:3},{workSession:"other"},{cycleBoundarySeq:5},{planRevision:2},{status:"done"},{status:"approval"},{pendingActionApproval:{}},{supplementPending:true}])
    assert.equal(currentInterim({...task,...delta}), undefined);
});

// Real worker -> task_complete -> DeliveryReview -> SQLite notice -> control -> worker cleanup.
// Providers scripted; reads, completion guard, version/replay and durable state are real.
for (const mode of ["accept", "final", "unsupported", "legacy"] as const) test("interim delivery / " + mode, async () => {
  const dir = await mkdtemp(join(tmpdir(),"vega-interim-"));
  const store = await Store.open(join(dir,"test.sqlite"));
  const engine = await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed = true;
  try {
    const file1=join(dir,"a.txt"),file2=join(dir,"b.txt");
    await writeFile(file1,fact+"\n"+redacted); await writeFile(file2,"第二份样本有 8 项。");
    await store.put("config",{model:"p/t",scenes:{lightweight:["p/t"],coding:["p/t"],computer:["p/t"]},
      provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{t:{modalities:{input:["text"]},limit:{context:128000,output:8192}}}}}});
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
    const emp=await engine.employee.for((await engine.employee.create({name:"底稿"}, "owner")).id);
    const actor={source:"ui_control" as const,actorId:"owner"};
    await emp.control({action:"settings",useNewScheduler:mode !== "legacy"},undefined,true,undefined,actor);
    const chat=await emp.chat("owner"), taskId=(await emp.execute("",{action:"add",kind:"todo",text:goal})).value.id;
    let reviews=0,turns=0,version="";
    // Legacy production does not request the new coordinator's review. Inject one valid
    // excerpt at the completion boundary to prove it cannot accidentally publish an offer;
    // the following final submission uses the unmodified legacy route.
    if (mode === "legacy") {
      const execute = emp.execute.bind(emp);
      emp.execute = (...args) => {
        if (args[1].action === "complete" && reviews === 0) {
          assert.equal(args[6]?.deliveryReview, undefined);
          const review = { files:()=>[], assertActive:()=>{}, check:async (_task:any,rows:any[]) => {
            const good = rows.findLast(r => r.role === "tool" && r.name === "read" && !r.error);
            assert.ok(good?.seq); reviews++;
            const ref = "main#" + good.seq;
            return {passed:false,basis:"receipts",refs:[ref],missing:[limit],interim:checkedExcerpt(excerpt(ref),new Set([ref]),[limit])!};
          }};
          args[6] = {...args[6],deliveryReview:review as any};
        }
        return execute(...args);
      };
    }
    engine.providers.chat=async(model,_s,rows,_defs,_signal,_emit,_k,_cache,_defer,_scope,scene)=>{
      if(scene==="delivery-review"){
        const input=fixturePacket(rows[0].text!); reviews++;
        const refs=input.receipts.filter((r:any)=>r.ok).map((r:any)=>r.ref); assert.ok(refs.length);
        const passed=reviews>1;
        return {role:"assistant",text:fixtureReview(rows[0].text!, {passed,basis:"receipts",refs,missing:passed?[]:[limit],
          ...(!passed && {interim:excerpt(mode==="unsupported"?"R999":refs[0])})})};
      }
      ++turns;const read=(p:string)=>({role:"assistant" as const,model:model.selection,calls:[{id:"read"+turns,name:"read",arguments:{path:p}}]});
      const submit=(summary:string)=>({role:"assistant" as const,model:model.selection,calls:[{id:"end"+turns,name:"task_complete",arguments:{summary,evidence:summary}}]});
      if(turns===1) return read(file1); if(turns===2) return submit(fake);
      if(turns===3){
        // The frozen work session wins even when the live employee switch now says the opposite.
        await emp.control({action:"settings",useNewScheduler:mode === "legacy"},undefined,true,undefined,actor);
        const t=(await emp.findTask(taskId))!,messages=(await chatHistory(store,chat.id,new URLSearchParams("limit=20"))).messages;
        const refusal=rows.findLast(m=>m.role==="tool" && m.name==="task_complete")!;
        const rawRefusal=(await store.messages(t.workSession!)).find(m=>m.role==="tool" && m.callId===refusal.callId)!;
        const projected=refusal.text!.replace(/^\[m\d+\]\s*/,"");
        assert.ok(rawRefusal.text!.startsWith("{"),"stored rejection remains JSON");
        const durable=JSON.parse(rawRefusal.text!);
        assert.equal(durable.code,"delivery_evidence_missing");
        assert.deepEqual(durable.missing,[limit]);
        if(mode==="legacy") assert.ok(projected.startsWith("{"),"legacy prompt is pinned");
        else assert.match(projected,/code: delivery_evidence_missing/);
        assert.equal(fixturePacket(projected).code,durable.code);
        assert.deepEqual(fixturePacket(projected).missing,durable.missing);
        const previews=messages.filter(m=>m.interimVersion); assert.equal(t.status,"running");
        if(mode==="unsupported" || mode==="legacy"){assert.equal(previews.length,0);assert.equal(t.interimDelivery,undefined);return read(file2);}
        assert.equal(previews.length,1);const shown=previews[0];version=shown.interimVersion!;
        assert.ok(version);assert.equal(t.interimDelivery?.version,version);
        assert.match(shown.text!,/初步结论/);assert.match(shown.text!,/正在继续补证/);
        assert.ok(shown.text!.includes(fact)&&shown.text!.includes(limit));assert.ok(!shown.text!.includes(fake)&&!shown.text!.includes(redacted));
        assert.equal(shown.delivery,undefined);
        for (const [v,who] of [["bogus","owner"],[version,"stranger"]]) await assert.rejects(emp.control({action:"accept_interim",id:taskId,text:v},undefined,true,undefined,{...actor,actorId:who}));
        assert.equal((await emp.findTask(taskId))?.status,"running");
        if(mode==="accept"){
          await assert.rejects(emp.control({action:"accept_interim",id:taskId,text:version}));
          const res=await emp.control({action:"accept_interim",id:taskId,text:version},undefined,true,undefined,actor);
          assert.equal(res.deliveryQuality,"partial");
          const replay=await emp.control({action:"accept_interim",id:taskId,text:version},undefined,true,undefined,actor);
          assert.equal(replay.duplicate,true);
          return {role:"assistant",text:"late worker reply should not replace accepted snapshot"};
        }
        return submit(fake); // same refused proposal and receipts, no extra preview
      }
      if(mode==="final" && turns===4){assert.equal((await store.messages(chat.id)).filter(m=>m.interimVersion).length,1);return read(file2);}
      assert.ok(turns<7);return submit("已核实：第一份 7 项，第二份 8 项。");
    };
    await emp.update(s=>{emp.task(s,taskId).status="running";});
    emp.busy.set(taskId,{session:"",computer:false});
    await emp.run(emp.task(await emp.state(),taskId));
    const done=(await emp.findTask(taskId))!;
    assert.equal(done.status,"done");assert.equal(done.deliveryQuality,mode==="accept"?"partial":"full");
    assert.equal(done.interimDelivery,undefined);const history=await store.messages(chat.id);
    assert.equal(history.filter(m=>m.interimVersion).length,mode==="unsupported" || mode==="legacy"?0:1);
    assert.equal(history.filter(m=>m.delivery).length,1);
    if (mode !== "legacy") {
      const versions = done.deliveryVersions!;
      assert.deepEqual(versions.map(v => v.status), ["gaps", mode === "accept" ? "accepted" : "final"]);
      const notices = history.filter(m => m.deliveryVersion);
      assert.deepEqual(notices.map(m => m.deliveryVersion?.id), versions.map(v => v.id));
      assert(!notices[0].text?.includes(fake));
      const first = await emp.deliveryVersion(taskId, versions[0].id);
      const last = await emp.deliveryVersion(taskId, versions[1].id);
      assert(first && !first.download && first.text === fake);
      assert(last && !last.download && !last.text.includes(fake));
    }
    if(mode==="legacy"){
      assert.equal(reviews,1);
      assert.equal((await store.session(done.workSession!)).asyncCoordinator,undefined);
      assert.equal(done.acceptedInterim,undefined);
    }
    if(mode==="accept"){assert.equal(done.summary,fact);assert.deepEqual(done.caveats,[limit]);assert.equal(done.acceptedInterim,version);assert.equal(reviews,1);}
    if(mode==="final"){assert.equal(reviews,2);await assert.rejects(emp.control({action:"accept_interim",id:taskId,text:version},undefined,true,undefined,actor));}
  } finally {await engine.close();await store.close();await rm(dir,{force:true,recursive:true});}
});
