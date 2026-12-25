import { fixturePacket, fixtureReview } from "./model-text-fixture";
import { readAdvisorPacket, readVerifierPacket } from "./advisor-packet-fixture";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coverageCycle, TASK_BRIEF_KIND } from "../server/core/phase-context";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";

for (const mode of ["soft", "legacy", "hard", "downgraded", "no proof", "foreign proof", "audit refusal", "audit outage", "scope changed", "disabled during proposal", "process only", "accept ordinary", "stale ordinary"] as const) {
  test("coding audit preview: " + mode, {timeout:30000}, async () => {
    const dir = await mkdtemp(join(tmpdir(),"coding-preview-")), db = await Store.open(join(dir,"task.sqlite"));
    const engine = await Engine.create(db,new Catalog(db,new Subscriptions(db,"")),new Chrome(db,new ChromeBridge(),""));
    engine.employee.closed = true;
    try {
      const first = join(dir,"route.js"), second = join(dir,"worker.js");
      await writeFile(first,"export function route() { return chooseRoute() }\n");
      await writeFile(second,"export function worker() { return confirmWorker() }\n");
      await writeFile(join(dir,"package.json"),JSON.stringify({scripts:{test:"echo 150 cases passed"}}));
      await db.put("config",{model:"p/m",scenes:{lightweight:["p/m"],coding:["p/m"],planner:["p/m"],verifier:["p/v"],audit:["p/a"]},
        provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:Object.fromEntries(["m","v","a"].map(k=>[k,{modalities:{input:["text"]},limit:{context:128000,output:8192}}]))}}});
      await db.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
      const emp=await engine.employee.for((await engine.employee.create({name:"preview",cwd:dir},"owner")).id);
      await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
      const actor={source:"ui_control" as const,actorId:"owner"};
      if (mode === "legacy") await emp.updateProfile(p => { p.useNewScheduler = false; });
      if (mode === "disabled during proposal")
        await emp.control({action:"settings",deliveryReviewEnabled:false},undefined,true,undefined,actor);
      const chat=await emp.chat("owner");
      const {value:{id}}=await emp.execute("",{action:"add",kind:"todo",text:"Inspect route and worker implementation constraints.",workKind:"coding"});
      const reply=(obj:unknown)=>({role:"assistant" as const,text:JSON.stringify(obj)});
      let n=0, attempts=0, previewCalls=0, finalAudits=0, verified=0, sawPreview=false;
      const saveInventory=async (verifiedItem:boolean) => {
        const task=(await emp.findTask(id))!, sid=task.workSession!;
        const seq=(await db.messages(sid)).findLast(m=>m.name==="read"&&!m.error)!.seq!;
        await db.save(TASK_BRIEF_KIND,sid,{parentSession:sid,taskId:id,notes:[],phases:[],updatedAt:Date.now(),
          coverage:{cycle:coverageCycle(id,task),since:0,revision:verifiedItem?2:1,review:"Checked the stated inventory.",items:[
            {id:"D1 route inventory",status:"verified",seq,evidence:"chooseRoute"},
            verifiedItem?{id:"D6 independent review",status:"verified",seq,evidence:"confirmWorker"}:
              {id:"D6 independent review",status:"blocked"},
          ]}});
      };
      const ordinary = mode==="accept ordinary" || mode==="stale ordinary";
      const fact="The inspected route declares a route-selection function.";
      const criterion="The worker confirmation path has not been verified.";
      engine.providers.chat=async (model,_system,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
        if(scene==="planner")return reply({approach:"Inspect the assigned source.",criteria:[
          {decision:"Inspect the route selection call.",acceptance:"Read the existing route source."},
          ...Array.from({length:5},(_,i)=>({decision:"Inspect worker constraint "+(i+1),acceptance:"Read the existing worker source."})),
        ]});
        if(scene==="verifier") {
          verified++;
          if (mode === "disabled during proposal") {
            // Re-enabling while the verifier is running cannot start the preview
            // or final independent review for this already-bound submission.
            await emp.control({action:"settings",deliveryReviewEnabled:true},undefined,true,undefined,actor);
          }
          const packet=readVerifierPacket(readAdvisorPacket(rows.findLast((r:any)=>r.role==="user" && !r.runtime)!.text!).question);
          const hasRoute=packet.sources.find((p:any)=>p.kind==="implementation"&&p.detail.includes("chooseRoute"));
          const hasWorker=packet.sources.find((p:any)=>p.kind==="implementation"&&p.detail.includes("confirmWorker"));
          return reply({findings:packet.requested.map((r:string)=> {
            if(mode==="hard")return {id:r,status:"deviation",note:"A different mechanism is present.",refs:[hasRoute.ref]};
            if(mode==="downgraded")return {id:r,status:"deviation",note:"A deviation without supporting refs.",refs:[]};
            const proof=r==="D1"?hasRoute:hasWorker;
            return {id:r,status:proof?"aligned":"unverified",note:proof?"Matches the observed source.":criterion,refs:proof?[proof.ref]:[]};
          })});
        }
        if(scene==="delivery-preview") {
          previewCalls++;
          assert.equal(finalAudits,0);
          const input=fixturePacket(rows.at(-1)!.text!);
          assert.ok(input.receipts.length);
          assert.equal(input.omissions.length,mode==="soft"?6:mode==="process only"?6:5);
          if(mode==="soft") assert.match(input.omissions.at(-1).description,/D6 independent review.*受阻/);
          if(mode==="process only") {
            assert.match(input.receipts[0].detail,/exit=0/);
            return {role:"assistant",text:fixtureReview(rows.at(-1)!.text!, {safe:true,facts:[{text:"150 individual cases passed.",refs:[input.receipts[0].ref]}],
              limits:input.omissions.map((x:any)=>({index:x.index,text:criterion}))})};
          }
          assert.ok(input.receipts.some((p:any)=>p.detail.includes("chooseRoute")));
          if(mode==="audit outage")throw Error("fixture unavailable");
          if(mode==="audit refusal")return {role:"assistant",text:fixtureReview(rows.at(-1)!.text!, {safe:false})};
          if(mode==="scope changed") await emp.update(s=>{emp.task(s,id).revision=99;});
          return {role:"assistant",text:fixtureReview(rows.at(-1)!.text!, {safe:true,facts:[{text:fact,refs:[mode==="foreign proof"?"foreign#999":input.receipts[0].ref]}],
            limits:input.omissions.map((x:any)=>({index:x.index,text:criterion}))})};
        }
        if(scene==="delivery-review"){
          finalAudits++;
          const packet=fixturePacket(rows.at(-1)!.text!);
          const refs=packet.receipts.filter((p:any)=>p.ok).map((p:any)=>p.ref);
          if(ordinary) return {role:"assistant",text:fixtureReview(rows.at(-1)!.text!, {passed:false,basis:"receipts",refs,missing:[criterion],
            interim:{facts:[{text:fact,refs:[refs[0]]}],limits:[{index:1,text:criterion}]}})};
          return {role:"assistant",text:fixtureReview(rows.at(-1)!.text!, {passed:true,basis:"receipts",refs,missing:[]})};
        }
        const call=(name:string,args:Record<string,unknown>)=>({role:"assistant" as const,model:model.selection,calls:[{id:"call-"+(++n),name,arguments:args}]});
        const close=()=>call("task_complete",{summary:"The requested source was inspected.",evidence:"Source inspection.",deliverableRefs:[]});
        if (!n && mode==="process only") return call("bash",{command:"npm test"});
        if (!n && mode!=="no proof") return call("read",{path:first});
        const planned = rows.some(r=>r.codingAdvice?.role==="planner");
        // The first call can return a plan without executing the check.
        if (mode==="process only" && n===1 && !rows.some(r=>r.role==="tool" && r.name==="bash" && !r.error))
          return call("bash",{command:"npm test"});
        if (!planned) return call("consult",{role:"planner",question:"Plan inspection of route and worker constraints."});
        if (ordinary) {
          const readCount = rows.filter(r=>r.role==="tool" && r.name==="read" && !r.error).length;
          const completedBefore = rows.some(r=>r.role==="tool" && r.name==="task_complete");
          if(readCount<2) return call("read",{path:second});
          if(!completedBefore) return close();
          const task=(await emp.findTask(id))!, card=task.interimDelivery!;
          assert.equal(card.previewOnly,undefined);
          assert.ok(card.proofSeq);
          const accept=()=>emp.control({action:"accept_interim",id,text:card.version},undefined,true,undefined,actor);
          if(mode==="accept ordinary"){
            assert.equal((await emp.taskDetail(id))?.interimDelivery?.version,card.version);
            assert.equal((await accept()).deliveryQuality,"partial");
            return {role:"assistant",text:"The human accepted the checked version."};
          }
          if(readCount===2) return call("read",{path:first});
          assert.equal((await emp.taskDetail(id))?.interimDelivery,undefined);
          await assert.rejects(accept());
          return call("task_ask_user",{question:"Should I wait?",context:"The stale version cannot be accepted."});
        }
        if (!attempts++) { if(mode==="soft") await saveInventory(false); return close(); }
        if (mode!=="soft") return call("task_ask_user",{question:"Should I wait for the remaining work?",context:"The fixture is done."});
        const task=(await emp.findTask(id))!, card=task.interimDelivery;
        if(!sawPreview){
          sawPreview=true;
          assert.equal(task.status,"running");
          assert.equal(task.deliveryQuality,undefined);
          assert.equal(task.acceptedInterim,undefined);
          assert.equal(card?.previewOnly,true);
          assert.equal(card?.facts[0]?.text,fact);
          assert.equal(card?.limits.length,6);
          assert.match(card!.limits.at(-1)!,/^覆盖项 1 · D6 independent review/);
          assert.equal(finalAudits,0);
          await assert.rejects(emp.control({action:"accept_interim",id,text:card!.version},undefined,true,undefined,actor));
          return close();
        }
        if (attempts===3) {
          assert.equal(previewCalls,1,"identical verifier scope must not re-audit the preview");
          assert.equal((await db.messages(chat.id)).filter(m=>m.interimVersion).length,1);
          return call("read",{path:second});
        }
        if (attempts===4) await saveInventory(true);
        return close();
      };
      await emp.update(s=>{emp.task(s,id).status="running";});emp.busy.set(id,{session:"",computer:false});
      await emp.run(emp.task(await emp.state(),id));
      const task=(await emp.findTask(id))!, notices=await db.messages(chat.id);
      const logs=await db.messages(task.workSession!);
      assert.equal(notices.filter(m=>m.interimVersion).length, mode==="soft"||mode==="legacy"||mode==="process only"||ordinary?1:0,JSON.stringify({previewCalls,verified,sawPreview,taskError:task.error,summary:task.summary,text:logs.slice(-4).map(m=>m.text?.slice(0,250))}));
      assert.equal(previewCalls,(["soft","legacy","foreign proof","audit refusal","audit outage","scope changed","process only"] as string[]).includes(mode)?1:0);
      if(mode==="soft"){
        assert.equal(task.status,"done",JSON.stringify(logs.map(m=>[m.name,m.text?.slice(0,200)])));
        assert.equal(task.deliveryQuality,"full");
        assert.deepEqual(task.deliveryVersions?.map(v => v.status), ["preview", "final"]);
        assert.deepEqual(notices.filter(m => m.deliveryVersion).map(m => m.deliveryVersion?.id),
          task.deliveryVersions?.map(v => v.id));
        assert.equal(task.interimDelivery,undefined);
        assert.equal(verified,2);
        assert.equal(finalAudits,1);
        assert.equal(logs.filter(m=>m.name==="task_complete"&&m.codingGate&&m.text?.includes('"executed":false')).length,2);
      }
      if(mode==="process only") {
        const notice=notices.find(m=>m.interimVersion)!;
        assert.match(notice.text!,/退出码 0/);
        assert.doesNotMatch(notice.text!,/150|individual cases/);
      }
      if(mode==="legacy") assert.ok(verified > 0);
      if (mode === "disabled during proposal") {
        assert.ok(verified > 0, "coding verifier must still run");
        assert.ok(logs.some(m=>m.codingAdvice?.role==="planner"));
        assert.ok(logs.some(m=>m.codingGate && m.name==="task_complete"));
        assert.ok(logs.some(m=>m.calls?.some(c=>c.name==="task_complete") && m.deliveryReviewEnabled===false));
        assert.equal(task.status === "done", false, "coding verifier gaps cannot be ignored");
      }
      if (ordinary) {
        assert.equal(finalAudits,1);
        assert.equal(task.deliveryQuality, mode==="accept ordinary" ? "partial" : undefined);
      } else if(mode!=="soft") assert.equal(finalAudits,0);
    } finally { await engine.close(); await db.close(); await rm(dir,{recursive:true,force:true}); }
  });
}
