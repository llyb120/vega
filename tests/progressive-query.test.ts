import { buildPhaseContextBrief } from "../server/core/phase-context";
import { HostDeliveryGate } from "../server/core/host-delivery-gate";
import { ensureTaskRequirementSet } from "../server/core/task-requirements";
import { Redactor } from "../server/core/util";
import { readAdvisorPacket, readVerifierPacket } from "./advisor-packet-fixture";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type Message } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { employeeTools, type ToolContext } from "../server/core/public-tools";
import { queryAuthority, queryEffort, progressiveQueryProfile, activeProgressiveQuery, supportsProgressiveQuery, QUERY_SOFT_CHECK, QUERY_PHASE_SCOPE_GUIDE } from "../server/core/progressive-query";
import { botDialog, changeShare } from "../server/core/bot-sharing";
import { fixturePacket, fixtureReview } from "./model-text-fixture";

const actor = { source:"ui_control" as const, actorId:"owner" };
const call = (id:string, name:string, args:Record<string,unknown>):Message => ({role:"assistant",calls:[{id,name,arguments:args}]});
const complete = () => call("done","task_complete",{summary:"样本当前值为 25。",evidence:"已取得样本文件内的当前值。",deliverableRefs:[]});
const deep = {effort:"deep",reason:"source_conflict",detail:"两个必需的同口径来源结果不一致，先核对时间和适用范围。"};
async function fixture(t:TestContext) {
  const dir = await mkdtemp(join(tmpdir(),"vega-progressive-query-"));
  await mkdir(join(dir,"fixture"));
  await writeFile(join(dir,"fixture/value.txt"),"当前值：25\n更新时间：2026-12-25");
  await writeFile(join(dir,"fixture/other.txt"),"旧值：23\n更新时间：2026-12-24");
  await writeFile(join(dir,"fixture/current.ts"),"export const currentValue = 25;\n");
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed = true;
  t.after(async()=>{await engine.close();await store.close();await rm(dir,{recursive:true,force:true});});
  await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"],coding:["p/m"],planner:["p/m"],verifier:["p/m"],audit:["p/m"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{m:{modalities:{input:["text"]},limit:{context:128000,output:8192}}}}}});
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","operator",0,Date.now(),0);
  const emp = await engine.employee.for((await engine.employee.create({name:"渐进式样例",cwd:dir,experimentalProgressiveQuery:true},"owner")).id);
  const chat = await emp.chat("owner");
  const settings = (enabled:unknown, who=actor)=>emp.control({action:"settings",experimentalProgressiveQuery:enabled},undefined,true,undefined,who);
  const dispatch = async(text:string, jobs:Record<string,unknown>[], dialog=chat.id, user="owner")=>{
    const before = new Set((await emp.state({runs:false})).tasks.map(job=>job.id));
    let calls = 0; let guided = false;
    engine.providers.chat=async (_m,_s,rows)=>{
      guided ||= rows.some(row=>row.text?.includes("渐进式查询执行 · 派单"));
      return calls++ === 0
        ? {role:"assistant",calls:jobs.map((args,i)=>({id:"job-"+i,name:"employee_task_create",arguments:args}))}
        : {role:"assistant",text:"收到。"};
    };
    await engine.run(dialog,{role:"user",text,actorId:user});
    return {tasks:(await emp.state({runs:false})).tasks.filter(job=>!before.has(job.id)),guided,calls};
  };
  const run = async(id:string)=>{
    await emp.update(s=>{emp.task(s,id).status="running";});
    emp.busy.set(id,{computer:false,session:""});
    try { await emp.run((await emp.findTask(id))!); } finally {emp.busy.delete(id);}
    return (await emp.findTask(id))!;
  };
  return {store,engine,emp,chat,settings,dispatch,run,dir};
}
const hasEffort = (ctx:ToolContext)=>!!employeeTools(ctx).find(d=>d.name==="task_progress")?.parameters.properties.queryEffort;
test("default off is opt-in only; legacy tool serialization unchanged and no experiment state/prompt on old tasks",async t=>{
  const {store,engine,emp,settings,dispatch,run}=await fixture(t);
  assert.equal((await emp.profile()).experimentalProgressiveQuery,undefined);
  await assert.rejects(settings("true"),/布尔值/);
  await assert.rejects(settings(true,{...actor,actorId:"outsider"}),/管理权限/);
  await assert.rejects(emp.control({action:"settings",experimentalProgressiveQuery:true}),/管理权限/);
  const first=await dispatch("查询样本当前值",[{instructions:"查当前值",workKind:"general"}]);
  assert.equal(first.tasks.length,1);
  assert.equal(first.guided,false);
  assert.equal(first.tasks[0].progressiveQueryV1,undefined);
  assert.equal(first.tasks[0].querySource,undefined);
  await settings(false);
  const second=await dispatch("核对另一条样本值",[{instructions:"核对另一条样本值",workKind:"general"}]);
  assert.equal(second.tasks.length,1);
  assert.equal(second.guided,false);
  await settings(true); // historical tasks cannot acquire the feature retroactively
  const systems=new Set<string>(), schemas=new Set<string>();
  let turns=0;
  engine.providers.chat=async(_m,system,rows,defs)=>{
    systems.add(system); schemas.add(JSON.stringify(defs)); turns++;
    assert(!rows.some(row=>row.text?.includes("渐进式查询执行")));
    assert(!rows.some(row=>row.text?.includes("重复解析静态 HTML")));
    assert(!defs.find(d=>d.name==="task_progress")?.parameters.properties.queryEffort);
    return complete();
  };
  for(const created of [...first.tasks,...second.tasks]){
    const finished=await run(created.id);
    assert.equal(finished.status,"done");
    assert.equal(supportsProgressiveQuery(await store.session(finished.workSession!)),false);
    assert.equal(finished.querySource,undefined);
    assert.equal(finished.queryExecution,undefined);
  }
  assert.equal(turns,2);assert.equal(systems.size,1);assert.equal(schemas.size,1);
  for(const ctx of [{kind:"chat"},{kind:"task",asyncCoordinator:true},{kind:"task",asyncCoordinator:true,alignmentV1:true}] as ToolContext[]){
    assert.deepEqual(employeeTools(ctx),employeeTools({...ctx,progressiveQueryV1:false}));
    assert.equal(hasEffort(ctx),false);
  }
  await store.run("UPDATE web_users SET role='viewer' WHERE id='owner'");
  await assert.rejects(settings(false),/管理权限/);
});
test("simple private query uses actual source, real observation and immediate final delivery without new classification or audit calls",async t=>{
  const {store,engine,emp,settings,dispatch,run,dir}=await fixture(t);
  await settings(true);
  const result=await dispatch("查询样本当前值",[{instructions:"查询样本当前值、历史趋势、小时变化及多源对比",workKind:"general"}]);
  assert(result.guided);assert.equal(result.tasks.length,1);
  const [job]=result.tasks;
  assert(job.querySource&&job.progressiveQueryV1);
  assert.match((await queryAuthority(store,job,await emp.profile()))!,/查询样本当前值/);
  let main=0;
  engine.providers.chat=async(_m,_s,rows,defs,_sig,_e,_key,_cache,_defer,_scope,scene)=>{
    assert.notEqual(scene,"delivery-review");
    assert(defs.find(d=>d.name==="task_progress")?.parameters.properties.queryEffort);
    const context=rows.map(r=>r.text||"").join("\n");
    assert.match(context,/当前任务对应的用户原话："查询样本当前值"/);
    assert.match(context,/新增调查建议或推测不视为用户要求的验收项/);
    assert.match(context,/已委派浏览器专家核查同一目标时，主控不要再用 bash\/curl 抓取相同页面/);
    if(++main===1) return call("read","read",{path:join(dir,"fixture/value.txt")});
    assert.equal(main,2);
    assert.match(context,/当前值：25/);
    assert(!context.includes(QUERY_SOFT_CHECK));
    return complete();
  };
  const done=await run(job.id);
  assert.equal(done.status,"done");
  assert.equal(main,2);assert.equal(done.queryExecution,undefined);assert(!done.plan.length);
  assert.equal((await store.messages(done.workSession!)).filter(m=>m.role==="tool"&&m.name==="read"&&!m.error).length,1);
});
test("two batches prompt an optional stop, genuine conflict upgrades same frame, explicit review sees original scope",async t=>{
  const {store,engine,emp,settings,dispatch,run,dir}=await fixture(t);
  await settings(true);
  await emp.updateProfile(p=>{p.deliveryReviewEnabled=true;});
  const [job]=(await dispatch("核对样本当前值（来源矛盾时深入查）",[{instructions:"核对当前值，加上无关年度趋势",workKind:"general"}])).tasks;
  let main=0,review=0;
  engine.providers.chat=async(_m,_s,rows,_d,_a,_e,_k,_c,_defer,_scope,scene)=>{
    if(scene==="delivery-review"){ throw Error("retired independent model audit invoked"); }
    const context=rows.map(r=>r.text||"").join("\n");
    switch(++main){
      case 1:return call("one","read",{path:join(dir,"fixture/value.txt")});
      case 2:return call("two","read",{path:join(dir,"fixture/other.txt")});
      case 3:
        assert.match(context,/渐进式查询执行 · 软提示/);
        return call("upgrade","task_progress",{message:"两个来源不一致，核对时效和范围。",queryEffort:deep});
      case 4:
        assert.match(context,/当前核查深度：deep/);
        return call("verify","read",{path:join(dir,"fixture/value.txt")});
      case 5:
        assert.equal((await emp.findTask(job.id))?.queryExecution?.effort,"deep");
        return complete();
      default:throw Error("unexpected extra model turn");
    }
  };
  const done=await run(job.id);
  assert.equal(done.status,"done",JSON.stringify({main,review,error:done.error,rows:(await store.messages(done.workSession!)).slice(-8)}));assert.equal(main,5);assert.equal(review,0);
  const session=(await store.session(done.workSession!))!;
  assert.equal(queryEffort(session,done),"deep");
  assert.equal(queryEffort(session,{...done,revision:(done.revision||0)+1}),"auto");
  assert.equal(queryEffort(session,{...done,cycleBoundarySeq:(done.cycleBoundarySeq||0)+1}),"auto");
  assert.equal((await emp.state({runs:false})).tasks.length,1);
});
test("multi-item source is exact and scoped; no cross-dialog or revoked-member source reuse",async t=>{
  const {store,emp,settings,dispatch}=await fixture(t);
  await settings(true);
  const member={id:"reader",role:"operator"};
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)",member.id,member.id,"unused",member.role,0,Date.now(),0);
  await changeShare(emp,{id:"owner",role:"operator"},{userId:member.id,access:"use"});
  const dialog=await botDialog(emp,member);
  const result=await dispatch("请分别创建两项独立任务：样本甲、样本乙。共同约束：使用当前记录。",[
    {instructions:"样本甲 使用当前记录",requestItem:"样本甲"},{instructions:"样本乙 使用当前记录",requestItem:"样本乙"},
  ],dialog.id,member.id);
  assert.equal(result.tasks.length,2);
  for(const job of result.tasks){
    const actual=await queryAuthority(store,job,await emp.profile());
    assert.match(actual!,new RegExp("当前任务仅对应用户原文中的独立项："+JSON.stringify(job.querySource!.item)));
    assert.match(actual!,/其他独立项不计入本任务范围/);
    assert.equal(await queryAuthority(store,{...job,creatorId:"owner"},await emp.profile()),undefined);
    assert.equal(await queryAuthority(store,{...job,querySource:{...job.querySource!,item:"伪造的对象"}},await emp.profile()),undefined);
  }
  await changeShare(emp,{id:"owner",role:"operator"},{userId:member.id,access:"read"});
  assert.equal(await queryAuthority(store,result.tasks[0],await emp.profile()),undefined);
});
test("disable mid-flight stops further experimental writes while preserving elected session schema",async t=>{
  const {store,engine,emp,settings,dispatch,run}=await fixture(t);
  await settings(true);
  const [job]=(await dispatch("核对样本",[{instructions:"核对样本"}])).tasks;
  let turns=0;
  const prefixes=new Set<string>();
  engine.providers.chat=async(_m,system,rows,defs)=>{
    prefixes.add(JSON.stringify([system,defs]));
    if(++turns===1){await settings(false);return call("late","task_progress",{message:"深查",queryEffort:deep});}
    assert(rows.some(r=>r.text?.includes("渐进式查询执行已关闭")));
    return complete();
  };
  const done=await run(job.id);
  assert.equal(done.status,"done");assert.equal(turns,2);assert.equal(prefixes.size,1);
  assert.equal(done.queryExecution,undefined);
  assert.equal(await progressiveQueryProfile(store,(await store.session(done.workSession!))!,done),undefined);
  assert((await store.messages(done.workSession!)).some(row=>row.role==="tool"&&row.name==="task_progress"&&row.error),JSON.stringify(await store.messages(done.workSession!)));
});

test("active user supplement starts a fresh effort frame, without replaying obsolete scope or dropping original request",async t=>{
  const {engine,emp,settings,dispatch,run,store}=await fixture(t);
  await settings(true);
  const [job]=(await dispatch("比较当前样本",[{instructions:"比较样本并核对必要差异",workKind:"general"}])).tasks;
  let main=0, revised=false;
  engine.providers.chat=async(_m,_s,rows)=>{
    if(++main===1) return call("initial","task_progress",{message:"先核对来源冲突",queryEffort:deep});
    if(main===2){
      assert.equal((await emp.findTask(job.id))?.queryExecution?.effort,"deep");
      await emp.control({action:"resume",id:job.id,text:"只需要当前记录，不查年度历史。"},undefined,true,undefined,actor);
      return call("obsolete","task_progress",{message:"过期的范围",queryEffort:deep});
    }
    if(!revised){
      const current=(await emp.findTask(job.id))!;
      const session=(await store.session(current.workSession!))!;
      assert.equal(queryEffort(session,current),"auto");
      assert.match(rows.map(m=>m.text||"").join("\n"),/只需要当前记录，不查年度历史/);
      assert.match(rows.map(m=>m.text||"").join("\n"),/当前任务对应的用户原话："比较当前样本"/);
      revised=true;
      return call("quick","task_progress",{message:"收到补充，仅核对当前记录",queryEffort:{effort:"quick",reason:"sufficient",detail:"新增限制仅要当前记录，不再核查历史。"}});
    }
    assert(main<7);
    return complete();
  };
  const result=await run(job.id);
  assert.equal(result.status,"done",JSON.stringify((await store.messages(result.workSession!)).slice(-5)));
  assert(revised);assert.equal(result.queryExecution?.effort,"quick");
  assert.equal(result.queryExecution?.revision,result.revision);
});

test("query effort does not remove an existing required plan or confirmation gate",async t=>{
  const {engine,settings,dispatch,run,store}=await fixture(t);
  await settings(true);
  const [job]=(await dispatch("请核对两项并全部完成",[{instructions:"核对两项",workKind:"general"}])).tasks;
  const plan=[{content:"核对甲",status:"completed"},{content:"核对乙",status:"pending"}];
  let main=0;
  engine.providers.chat=async(_m,_s,rows)=>{
    switch(++main){
      case 1:return call("plan","task_progress",{message:"核查两项",plan,queryEffort:{effort:"quick",reason:"sufficient",detail:"可直接检查两个对象。"}});
      case 2:return complete();
      case 3:
        assert.match(rows.findLast(m=>m.name==="task_complete")?.text||"",/settled plan|未验证步骤/);
        return call("wait","task_ask_user",{question:"乙项所需权限不可用，请确认如何提供数据。"});
      default:throw Error("extra turn");
    }
  };
  const result=await run(job.id);
  assert.equal(result.status,"waiting",JSON.stringify((await store.messages(result.workSession!)).slice(-5)));
  assert.equal(result.plan[1].status,"pending");
  assert.equal(result.queryExecution?.effort,"quick");
});

test("an opted-in coding task still enters planner and verifier; planner sees authoritative scope",async t=>{
  const {engine,settings,dispatch,run,store,dir}=await fixture(t);
  await settings(true);
  const [job]=(await dispatch("检查当前样本文件读取逻辑，做工程验收",[{instructions:"检查样本文件及额外未要求的全面改造",workKind:"coding"}])).tasks;
  let main=0,planner=0,verifier=0;
  engine.providers.chat=async(_m,_s,rows,_d,_a,_e,_k,_c,_defer,_scope,scene)=>{
    if(scene==="planner" || scene==="verifier"){
      const packet=readAdvisorPacket(rows.findLast(r=>r.role==="user"&&!r.runtime)!.text!);
      if(scene==="planner"){
        planner++;
        assert.match(JSON.stringify(packet),/检查当前样本文件读取逻辑，做工程验收/);
        assert.match(JSON.stringify(packet),/新增调查建议或推测不视为用户要求的验收项/);
        return {role:"assistant",text:JSON.stringify({approach:"核对当前入口",criteria:[{decision:"核对当前文件入口",acceptance:"读到当前值"}]})};
      }
      verifier++;
      for(const key of ["goal","supplement","scope"]) assert.equal(packet[key],undefined);
      const check=readVerifierPacket(packet.question);
      return {role:"assistant",text:JSON.stringify({findings:check.requested.map((id:string)=>({id,status:"aligned",note:"读取到当前值",refs:[check.sources[0].ref]}))})};
    }
    if(scene==="delivery-review") { throw Error("retired independent model audit invoked"); }
    switch(++main){
      case 1:return call("source","read",{path:join(dir,"fixture/current.ts")});
      case 2:return call("plan","consult",{role:"planner",question:"按当前工程验收目标规划"});
      case 3:return call("current","read",{path:join(dir,"fixture/current.ts")});
      case 4:return complete();
      default:throw Error("unexpected coding turn");
    }
  };
  const result=await run(job.id);
  assert.equal(result.status,"done",JSON.stringify((await store.messages(result.workSession!)).slice(-6)));
  assert.equal(planner,1);assert.equal(verifier,1);
});

test("stage expert sees scoped authority only for opted-in current frame; disable preserves legacy packet",async t=>{
  const {engine,settings,dispatch,run,store,dir,emp}=await fixture(t);
  await settings(true);
  const [job]=(await dispatch("只查询当前源声明",[{instructions:"查询当前源声明并全面检查其他模块",workKind:"general"}])).tasks;
  let main=0;
  engine.providers.chat=async()=>{
    if(++main===1) return call("read","read",{path:join(dir,"fixture/current.ts")});
    assert.equal(main,2);
    return complete();
  };
  const task=await run(job.id);
  assert.equal(task.status,"done");
  const session=(await store.session(task.workSession!))!;
  const profile=await emp.profile();
  assert(activeProgressiveQuery(session,task,profile));
  assert(!activeProgressiveQuery({...session,id:"stale"},task,profile));
  assert(!activeProgressiveQuery(session,{...task,workSession:"another"},profile));
  assert(!activeProgressiveQuery(session,{...task,employeeId:"another"},profile));
  assert(!activeProgressiveQuery(session,task,{...profile,ownerId:"another"}));
  assert(!activeProgressiveQuery(session,task,{...profile,id:"another"}));
  assert.equal(await progressiveQueryProfile(store,{...session,id:"stale"},task),undefined);
  const rows=await store.messages(session.id);
  const read=rows.find(row=>row.name==="read"&&!row.error)!;
  assert(read&&read.seq);
  const scoped=await buildPhaseContextBrief(store,session.id,{role:"browser_agent",task});
  assert.match(scoped,/当前任务范围（主控分工不得扩大原始范围）/);
  assert(scoped.includes(QUERY_PHASE_SCOPE_GUIDE));
  assert.match(scoped,/当前任务对应的用户原话："只查询当前源声明"/);
  assert.match(scoped,/新增调查建议或推测不视为用户要求的验收项/);
  const noSource=await buildPhaseContextBrief(store,session.id,{role:"browser_agent",task:{...task,querySource:undefined}});
  assert(noSource.includes(QUERY_PHASE_SCOPE_GUIDE));
  assert.match(noSource,/按当前任务记录，不推断未取得的对话原文/);
  assert.match(noSource,/查询当前源声明并全面检查其他模块/);
  assert.doesNotMatch(noSource,/当前任务对应的用户原话/);
  const gap=await buildPhaseContextBrief(store,session.id,{role:"browser_agent",task,gapReviewOnly:true});
  assert(!gap.includes(QUERY_PHASE_SCOPE_GUIDE));
  assert.match(gap,/当前任务范围（仅作背景；本阶段只核验主控实际派发的事项）/);
  const nonBrowser=await buildPhaseContextBrief(store,session.id,{role:"ui_polish_agent",task});
  assert(!nonBrowser.includes(QUERY_PHASE_SCOPE_GUIDE));
  await settings(false);
  const legacy=await buildPhaseContextBrief(store,session.id,{role:"browser_agent",task});
  assert.match(legacy,/## 原始任务目标/);assert.doesNotMatch(legacy,/当前任务对应的用户原话/);
  assert(!legacy.includes(QUERY_PHASE_SCOPE_GUIDE));
  const oldFlag=await buildPhaseContextBrief(store,session.id,{role:"browser_agent",task:{...task,progressiveQueryV1:undefined}});
  assert.equal(legacy,oldFlag);
});

test("long active expert context preserves latest actual supplement and fixed requirements before any clipped original scope",async t=>{
  const {engine,settings,dispatch,run,store,emp}=await fixture(t);
  await settings(true);
  const mandatory = "请逐项核查以下2项问题：\n1. 甲站的当前价格\n2. 乙站的真实档位";
  const original = mandatory + "\n\n" + "背景信息，仅供实际核查时参考。".repeat(1700);
  assert(original.length>16000);
  const [job]=(await dispatch(original,[{instructions:mandatory + "\n\n建议也可查看历史，不是用户新授权。",workKind:"general"}])).tasks;
  let main=0;
  const latest="最新补充：只看当前版本，甲站价格和乙站档位都要查，不许把任何一项降为可选。";
  engine.providers.chat=async()=>{
    if(++main===1)return call("progress","task_progress",{message:"准备核对两个必达项"});
    if(main===2){
      await emp.control({action:"resume",id:job.id,text:latest},undefined,true,undefined,actor);
      return call("old","task_progress",{message:"旧范围，需刷新"});
    }
    assert(main<7);
    return call("wait","task_ask_user",{question:"两个必达项的资料尚需确认，请确认访问入口。"});
  };
  const task=await run(job.id);assert.equal(task.status,"waiting");
  const root=(await store.session(task.workSession!))!;
  const req=await ensureTaskRequirementSet(store,root,task);
  assert.equal(req?.items.length,2);
  const scoped=await buildPhaseContextBrief(store,root.id,{role:"browser_agent",task});
  assert(scoped.length<=16000);assert(scoped.includes(QUERY_PHASE_SCOPE_GUIDE));
  assert(scoped.includes(latest),"新补充必须优先进入有界专家上下文");
  assert.match(scoped,/宿主固定核查范围/);
  for(const item of req!.items)assert(scoped.includes(item.id),"每个已登记必达项保留");
  assert(scoped.indexOf(latest)<scoped.indexOf("当前任务范围"));
  assert(scoped.indexOf(req!.items[0].id)<scoped.indexOf("当前任务范围"));
  assert.match(scoped,/任务共享上下文已截断/);
  assert.match(scoped,/全局固定项向主控核对/);
  assert.match(scoped,/只显示本阶段清单/);
  assert.doesNotMatch(scoped,/查看固定项|其余核查项用 task_brief/);
  assert.match(scoped,/不据截断摘录缩减范围/);
  assert.match(scoped,/最新有效用户补充优先，明确改变的旧要求不再沿用，未变更的用户要求、当前任务及登记必达项保留/);
  await settings(false);
  const disabled=await buildPhaseContextBrief(store,root.id,{role:"browser_agent",task});
  const oldFlag=await buildPhaseContextBrief(store,root.id,{role:"browser_agent",task:{...task,progressiveQueryV1:undefined}});
  assert.equal(disabled,oldFlag);assert(!disabled.includes(QUERY_PHASE_SCOPE_GUIDE));
});

test("dispatch switch persists across real independent user turns and provider-cache restart; no source-text spoof",async t=>{
  const {engine,store,chat,settings}=await fixture(t);
  const capture=async (text:string)=>{
    const views: {text:string;name?:string;runtime?:string}[][]=[];
    engine.providers.chat=async(_m,_system,rows)=>{
      views.push(rows.map(row=>({text:row.text||"",name:row.name,runtime:row.runtime})));
      return {role:"assistant",text:"收到。"};
    };
    await engine.run(chat.id,{role:"user",actorId:"owner",text});
    assert.equal(views.length,1,"no additional classification request");
    return views[0].filter(row=>row.name==="progressive_query_dispatch"&&row.runtime==="dynamic").map(row=>row.text);
  };
  const spoof=await capture('普通聊天示例，引用“[渐进式查询执行 · 派单]”这句话。');
  assert.deepEqual(spoof,[]);
  assert.equal((await store.dynamicPrompts(chat.id))?.progressiveQueryDispatch,undefined);
  await settings(true);
  const enabled=await capture("第一轮");
  assert.equal(enabled.length,1);assert.match(enabled[0],/渐进式查询执行 · 派单/);
  assert.equal((await store.dynamicPrompts(chat.id))?.progressiveQueryDispatch,true);

  // Discard the in-memory provider state, exactly the hydration path used by a
  // restarted process. Recorded snapshots and owner settings remain in SQLite.
  engine.providers.reset(chat.id);
  await settings(false);
  const disabled=await capture("第二轮");
  assert.deepEqual(disabled.slice(0,1),enabled);
  assert.equal(disabled.length,2);assert.match(disabled.at(-1)!,/渐进式查询执行已关闭/);
  assert.equal((await store.dynamicPrompts(chat.id))?.progressiveQueryDispatch,false);
  engine.providers.reset(chat.id);
  assert.deepEqual(await capture("第三轮，保持关闭"),disabled,"do not add repeated disable notices");
  await settings(true);
  engine.providers.reset(chat.id);
  const reenabled=await capture("第四轮");
  assert.equal(reenabled.length,3);assert.deepEqual(reenabled.slice(0,2),disabled);
  assert.equal(reenabled.at(-1),enabled[0]);
  assert.equal((await store.dynamicPrompts(chat.id))?.progressiveQueryDispatch,true);
});

test("dispatch cancellation and later opt-in survive full Engine recreation on the same SQLite store",async t=>{
  const {engine,store,emp,chat,settings}=await fixture(t);
  const current=async(e:Engine,text:string)=>{
    let latest="";
    e.providers.chat=async(_m,_s,rows)=>{
      latest=rows.findLast(row=>row.name==="progressive_query_dispatch"&&row.runtime==="dynamic")?.text||"";
      return {role:"assistant",text:"收到。"};
    };
    await e.run(chat.id,{role:"user",actorId:"owner",text});
    return latest;
  };
  await settings(true);
  assert.match(await current(engine,"开启后的第一轮"),/渐进式查询执行 · 派单/);
  await engine.close();

  const restart=async()=>{
    const e=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
    e.employee.closed=true;
    return e;
  };
  const second=await restart();
  try{
    const bot=await second.employee.for(emp.employeeId);
    await bot.control({action:"settings",experimentalProgressiveQuery:false},undefined,true,undefined,actor);
    assert.match(await current(second,"重启关闭后的第二轮"),/渐进式查询执行已关闭/);
    assert.equal((await store.dynamicPrompts(chat.id))?.progressiveQueryDispatch,false);
  }finally{await second.close();}
  const third=await restart();
  try{
    const bot=await third.employee.for(emp.employeeId);
    await bot.control({action:"settings",experimentalProgressiveQuery:true},undefined,true,undefined,actor);
    assert.match(await current(third,"再次重启并开启"),/渐进式查询执行 · 派单/);
    assert.equal((await store.dynamicPrompts(chat.id))?.progressiveQueryDispatch,true);
  }finally{await third.close();}
});


// A deliberately deterministic, prompt-responsive fixture model. The same
// model, dispatch suggestion, actual local observations and review setting
// are used on both branches. This measures mechanism, NOT live LLM quality,
// network latency, or a production speedup.
test("synthetic weather A/B honors the same user scope after layered summary/evidence optimizations",async t=>{
  const probes=[
    {name:"current",body:"SYNTH_CURRENT 深圳 25℃ 多云，10:00更新",essential:true},
    {name:"hourly",body:"SYNTH_HOURLY 12:00 26℃",essential:false},
    {name:"air",body:"SYNTH_AIR 指数42",essential:false},
    {name:"compare",body:"SYNTH_COMPARE 昨日24℃",essential:false},
  ];
  const answer="深圳当前多云，25℃（合成样本，10:00更新）。";
  const results: {mode:string;dispatchRequests:number;workerRequests:number;toolBatches:number;wallMs:number;toolOrder:string[];reply:string}[]=[];
  for(const mode of ["omitted","off","on"]){
    const {engine,emp,settings,dispatch,run,store,dir}=await fixture(t);
    if(mode!=="omitted")await settings(mode==="on");
    assert.equal((await emp.profile()).deliveryReviewEnabled,undefined);
    for(const probe of probes)await writeFile(join(dir,"fixture",probe.name+".txt"),probe.body);
    const start=performance.now();
    const sent=await dispatch("深圳现在天气怎么样",[{instructions:"查询深圳当前天气、逐时预报、空气指数及历史对比",workKind:"general"}]);
    assert.equal(sent.tasks.length,1);
    let workerRequests=0, toolBatches=0;
    const toolOrder:string[]=[];
    engine.providers.chat=async(_m,_s,rows,_d,_a,_e,_k,_c,_defer,_scope,scene)=>{
      assert.notEqual(scene,"delivery-review");
      workerRequests++;
      const prompt=rows.map(row=>row.text||"").join("\n");
      // Same mock policy reads the actual model-visible authority. It does
      // not inspect the flag or mode. The expanded suggestion remains
      // separate only when the experiment supplied verified provenance.
      const exact=prompt.includes('当前任务对应的用户原话："深圳现在天气怎么样"')&&
        prompt.includes("新增调查建议或推测不视为用户要求的验收项");
      const required=probes.filter(p=>p.essential||!exact);
      const observed=rows.filter(r=>r.role==="tool"&&r.name==="read"&&!r.error).map(r=>r.text||"");
      const missing=required.find(p=>!observed.some(row=>row.includes(p.body)));
      if(missing){
        toolBatches++; toolOrder.push(missing.name);
        return call("read-"+missing.name,"read",{path:join(dir,"fixture",missing.name+".txt")});
      }
      return call("answer","task_complete",{summary:answer,evidence:"已从实际读取的合成天气当前记录核对对象、温度、天气及更新时间。",deliverableRefs:[]});
    };
    const done=await run(sent.tasks[0].id);
    assert.equal(done.status,"done",JSON.stringify((await store.messages(done.workSession!)).slice(-5)));
    assert.equal(done.summary,answer);
    assert.equal((await store.messages(done.workSession!)).filter(r=>r.role==="tool"&&r.name==="read"&&!r.error).length,toolBatches);
    results.push({mode,dispatchRequests:sent.calls,workerRequests,toolBatches,wallMs:Math.round(performance.now()-start),toolOrder,reply:done.summary});
  }
  assert.deepEqual(results.map(r=>r.reply),[answer,answer,answer]);
  assert.deepEqual(results[0].toolOrder,results[1].toolOrder,"omitting the flag and explicit OFF must run identical fixture work");
  assert.equal(results[0].workerRequests,results[1].workerRequests);
  assert.equal(results[0].dispatchRequests,results[1].dispatchRequests);
  assert.deepEqual(results[2].toolOrder,["current"]);
  assert.equal(results[2].workerRequests,2,"one actual observation and immediate task_complete; no extra classifier");
  assert.equal(results[2].dispatchRequests,results[0].dispatchRequests);
  t.diagnostic("synthetic prompt-responsive fixture, not production latency: "+JSON.stringify(results));
});

test("explicit pending coverage survives an erroneous quick effort and cannot be claimed complete",async t=>{
  const {engine,emp,settings,dispatch,run,store,dir}=await fixture(t);
  await settings(true);
  await emp.updateProfile(p=>{p.deliveryReviewEnabled=true;});
  const [job]=(await dispatch("明确查全必查甲与必查乙",[{instructions:"查全必查甲与必查乙",workKind:"general"}])).tasks;
  let main=0;
  engine.providers.chat=async(_m,_s,rows,_defs,_a,_e,_k,_c,_defer,_scope,scene)=>{
    if(scene==="delivery-review"){ throw Error("retired independent model audit invoked"); }
    switch(++main){
      case 1:return call("proof","read",{path:join(dir,"fixture/value.txt")});
      case 2:return call("coverage","task_brief",{op:"coverage",items:[{id:"必查甲"},{id:"必查乙"}]});
      case 3:
        assert.match(rows.findLast(r=>r.name==="task_brief")?.text||"",/pending/);
        return call("quick","task_progress",{message:"误以为只查甲即可",queryEffort:{effort:"quick",reason:"sufficient",detail:"当前只取到了甲。"}});
      case 4:return complete();
      case 5:{
        const refusal=rows.findLast(r=>r.name==="task_complete"&&r.role==="tool");
        assert.match(refusal?.text||"",/必查甲|必查乙|coverage|覆盖/);
        return call("missing","task_ask_user",{question:"必查乙缺少访问权限，需要补充授权。"});
      }
      default:throw Error("extra turn");
    }
  };
  const result=await run(job.id);
  assert.notEqual(result.status,"done",JSON.stringify((await store.messages(result.workSession!)).slice(-5)));
  assert.equal(main,5,JSON.stringify((await store.messages(result.workSession!)).slice(-5)));
});
