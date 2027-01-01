import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import type { Task } from "../server/core/employee";
import type { Message, Session } from "../server/core/store";
import { createServer } from "node:http";
import { once } from "node:events";
import type { RequestUsage } from "../server/core/request-usage";
import { Providers } from "../server/core/provider";
import { MatterTurns, matterBinding, sameBinding, MatterSlots, StaleMatterTurn, type MatterTurn } from "../server/core/matter-turns";
import { staggerProbe } from "../server/core/bash-jobs";

function gateFor<T>() {
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done});
  return {promise,resolve};
}
const task = (x:string) => ({id:x,matterId:"item"+x,creatorId:"u",text:"only "+x,
  dmDispatch:{split:true,itemKey:x,body:x},chatSource:{session:"private",seq:19},status:"running",workSession:"s"+x}) as unknown as Task;
const session = (x:string):Session=>({id:"s"+x,taskId:x,ownerId:"u",employeeId:"e",asyncCoordinator:true,
  title:"",cwd:"/work",createdAt:1});
const call = (tag:string,id=tag,name="read")=>({id,name,arguments:{_matter:tag,path:"/"+id}});
const answer = (...calls: NonNullable<Message["calls"]>):Message=>({role:"assistant",calls});
const setup=(chat:Providers["chat"])=>new MatterTurns({chat},5);
function turn(x:string, extra:Partial<MatterTurn>={}):MatterTurn {
  return {binding:matterBinding(session(x),task(x))!,system:"system",rows:[{role:"user",text:"only "+x}],
    model:{id:"test",api:"openai-completions",selection:"test",provider:"p",baseURL:"https://unused.test",
      apiKey:"a",headers:{},contextWindow:128000,maxOutputTokens:8192,supportsImages:false,options:{}},
    tools:[{name:"read",description:"read",parameters:{type:"object",properties:{path:{type:"string"}},required:["path"]}}],
    signal:new AbortController().signal,current:async()=>true,solo:async()=>({role:"assistant",text:x}),...extra};
}

test("only the same private owner split is eligible; changed assignments invalidate old turns",()=>{
  const s=session("a"),t=task("a"),bound=matterBinding(s,t)!;
  assert(bound);
  for(const changes of [{readOnly:true},{groupId:"g"},{taskGroupId:"g"},{botUserId:"guest"},
    {phaseRole:"planner" as const},{readerIds:["other"]},{ownerId:"other"},{checkpointSeq:4},{asyncCoordinator:false}])
    assert.equal(matterBinding({...s,...changes},t),undefined);
  for(const changes of [{creatorId:"guest"},{dmDispatch:undefined},{status:"paused"},{parentId:"p"},
    {chatSourceSeqs:[2,3]},{workSession:"bad"}]) assert.equal(matterBinding(s,{...t,...changes}),undefined);
  assert(!sameBinding(bound,matterBinding(s,{...t,revision:1})));
  assert(!sameBinding(bound,matterBinding(s,{...t,text:"revised"})));
  assert(!sameBinding(bound,matterBinding(s,{...t,matterId:"reassigned"})));
});

test("one physical request, independent call order, no shared prose, thought or duplicate usage", async()=>{
  let count=0;
  const pool=setup(async (_model,_system,rows,defs,_signal,emit,key,_cache,_errors,scope)=>{
    count++;
    assert.equal(key,""); assert.equal(emit,undefined);
    assert.equal(scope?.userId,"u");assert.equal(scope?.task,undefined);
    assert.equal(rows.length,2);
    assert(!JSON.stringify(rows).includes("hidden"));
    assert.deepEqual(defs[0].parameters.required,["_matter","path"]);
    const follow = {...call("m1","z"), arguments:{_matter:"m1",path:"/z",_after:[1]}};
    return {...answer(call("m2","y"),call("m1","x"),follow),thinking:"hidden",text:"mixed",usage:{total:7}};
  });
  const a=turn("a"); a.rows.push({role:"assistant",thinking:"hidden"});
  const [x,y]=await Promise.all([pool.ask(a),pool.ask(turn("b"))]);
  assert.equal(count,1);
  assert.deepEqual(x.calls?.map(c=>c.id),["x","z"]);
  assert.deepEqual(y.calls?.map(c=>c.id),["y"]);
  assert.deepEqual(x.calls![1].arguments,{path:"/z",_after:[1]});
  assert.equal(x.usage,undefined);
  assert(!JSON.stringify([x,y]).match(/hidden|mixed|_matter/));
  assert.deepEqual(a.tools[0].parameters.required,["path"]);
});

test("different owners, dialogs, messages, matter identity, tools or providers do not mix",async()=>{
  for(const change of ["owner","employee","dialog","seq","matter","model","tools","system","secret","image","goal"]){
    const pool=setup(async()=>assert.fail("crossed "+change));
    const a=turn("a"), b=turn("b");
    if(change==="model") b.model.apiKey="different";
    else if(change==="tools") b.tools[0].description="private";
    else if(change==="system") b.system="different";
    else if(change==="secret") b.rows[0].privateResultRef="private";
    else if(change==="image") b.rows[0].images=[{data:"x",mime:"image/png"}];
    else if(change==="seq") b.binding.seq++;
    else if(change==="matter") b.binding.matter=a.binding.matter;
    else Object.assign(b.binding,{[change]:"other"});
    assert.deepEqual((await Promise.all([pool.ask(a),pool.ask(b)])).map(m=>m.text),["a","b"]);
  }
});

test("unknown tags, ambiguous calls and length cutoffs never authorize a partial action",async()=>{
  for(const reply of [answer(call("m1"),call("other")),{...answer(call("m1")),finishReason:"length"},
      answer(call("m1"),call("m1")),answer(call("m1","w","bash")),answer(call("m2","a","matter_separate"))]){
    const pool=setup(async()=>reply);
    assert.deepEqual((await Promise.all([pool.ask(turn("a")),pool.ask(turn("b"))])).map(x=>x.text),["a","b"]);
  }
});

test("a sibling can dispatch while another fallback is still waiting",async()=>{
  const gate=gateFor<Message>();
  const pool=setup(async()=>answer(call("m2"),call("m1","w","write")));
  const a=pool.ask(turn("a",{solo:()=>gate.promise}));
  const b=pool.ask(turn("b"));
  assert.equal((await b).calls?.[0].id,"m2");
  gate.resolve({role:"assistant",text:"checked"});
  assert.equal((await a).text,"checked");
});

test("a cancellation during inference invalidates just its own receipt",async()=>{
  const ctrl=new AbortController();
  const pool=setup(async(_m,_s,_r,_t,signal)=>{
    ctrl.abort(Error("cancelled"));assert(!signal.aborted);
    return answer(call("m1"),call("m2"));
  });
  const a=assert.rejects(pool.ask(turn("a",{signal:ctrl.signal})),/cancelled/);
  const b=pool.ask(turn("b"));
  await a;
  assert.equal((await b).calls?.[0].id,"m2");
});

test("new requirement while thinking drops its turn, later work remains runnable",async()=>{
  let valid=true;
  const pool=setup(async()=>{valid=false;return answer(call("m1"),call("m2"))});
  const a=assert.rejects(pool.ask(turn("a",{current:async()=>valid})),StaleMatterTurn);
  const b=pool.ask(turn("b"));
  await a; assert.equal((await b).calls?.[0].id,"m2");
  assert.equal((await pool.ask(turn("c"))).text,"c");
});

test("provider failure is reported once and never resubmitted as hidden solo calls",async()=>{
  let count=0;
  const pool=setup(async()=>{count++; throw Error("402")});
  const outcomes=await Promise.allSettled([pool.ask(turn("a")),pool.ask(turn("b"))]);
  assert.deepEqual(outcomes.map(x=>x.status),["rejected","rejected"]);
  assert.equal(count,1);
  assert.equal((await pool.ask(turn("c"))).text,"c");
});

test("new arrivals cannot overlap a running decision and coalesce when it finishes",async()=>{
  const gate=gateFor<void>(), started=gateFor<void>();
  let calls=0;
  const pool=setup(async()=>{
    const n=++calls;
    if(n===1){started.resolve();await gate.promise}
    return answer(call("m1"),call("m2"));
  });
  const head=Promise.all([pool.ask(turn("a")),pool.ask(turn("b"))]);
  await started.promise;
  const next=Promise.all([pool.ask(turn("c")),pool.ask(turn("d"))]);
  await wait(12);assert.equal(calls,1);
  gate.resolve();await Promise.all([head,next]);assert.equal(calls,2);
});

test("shared permits alternate by matter, abort queued work and release exactly once",async()=>{
  const permits=new MatterSlots(1);
  const get=(x:string)=>{
    const s=session(x);
    permits.bind(s,turn(x).binding);
    return permits.forSession(s)!;
  };
  const a=get("a"),b=get("b");
  const ctrl=new AbortController(),active=new AbortController().signal;
  const order:string[]=[];
  const take=async (lane:typeof a,x:string)=>{
    await lane.acquire(active);order.push(x);lane.release();
  };
  const tasks=[take(a,"a1"),take(a,"a2"),take(a,"a3"),take(b,"b1"),take(b,"b2")];
  const abort=assert.rejects(b.acquire(ctrl.signal));
  ctrl.abort();
  await Promise.all([...tasks,abort]);
  assert.deepEqual(order,["a1","b1","a2","b2","a3"]);
  await take(b,"new");assert.equal(order.at(-1),"new");
});

test("probe jitter is stable and bounded; disabled experiment keeps previous pacing",()=>{
  const before=process.env.VEGA_MATTER_COROUTINES;
  try {
    delete process.env.VEGA_MATTER_COROUTINES;
    assert.equal(staggerProbe(5,1000),1000);
    process.env.VEGA_MATTER_COROUTINES="1";
    const gaps=Array.from({length:20},(_,i)=>staggerProbe(i+1,1000));
    assert.equal(gaps[5],staggerProbe(6,1000));
    assert(gaps.every(v=>v>=1000&&v<=1250));
    assert(new Set(gaps).size>=15);
  } finally {
    if (before===undefined) delete process.env.VEGA_MATTER_COROUTINES;
    else process.env.VEGA_MATTER_COROUTINES=before;
  }
});

test("the OpenAI-compatible transport keeps High, routes parallel calls and meters once",async t=>{
  const sent:any[]=[],meter:RequestUsage[]=[];
  const id="deepseek-v4.1-flash-1214";
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await (const chunk of req) chunks.push(chunk);
    sent.push(JSON.parse(Buffer.concat(chunks).toString()));
    const tool_calls=["m2","m1"].map(tag=>({id:"call_"+tag,type:"function",function:{
      name:"read",arguments:JSON.stringify({_matter:tag,path:"/"+tag})}}));
    res.writeHead(200,{"Content-Type":"application/json"});
    res.end(JSON.stringify({model:id,choices:[{finish_reason:"tool_calls",message:{role:"assistant",tool_calls}}],
      usage:{prompt_tokens:30,prompt_cache_hit_tokens:10,completion_tokens:7,total_tokens:37}}));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=>{server.closeAllConnections();server.close()});
  const p=new Providers();
  p.onRequestUsage=async usage=>{meter.push(usage)};
  const pool=new MatterTurns(p,5);
  const addr=server.address();
  assert(addr && typeof addr!=="string");
  const model={...turn("a").model,id,baseURL:"http://127.0.0.1:"+addr.port+"/v1",
    options:{thinkingFormat:"deepseek",reasoningEffort:"high",supportsReasoningEffort:true}};
  const [a,b]=await Promise.all([pool.ask(turn("a",{model})),pool.ask(turn("b",{model}))]);
  await p.flushUsage();
  assert.equal(sent.length,1);
  assert.equal(sent[0].reasoning_effort,"high");
  assert.equal(sent[0].parallel_tool_calls,true);
  assert.equal(sent[0].model,id);
  assert.equal(a.calls![0].arguments.path,"/m1");
  assert.equal(b.calls![0].arguments.path,"/m2");
  assert.equal(meter.length,1);
  assert.equal(meter[0].total,37);
  assert.equal(meter[0].input,20);
  assert.equal(meter[0].cacheRead,10);
  assert.equal(meter[0].task,undefined);
});

test("common user lines are lossless, single-copy and stay at user privilege; receipts remain local",async()=>{
  const common = "\n" + "共同要求，每个事项核对各自的原文。".repeat(22);
  const hint = "使用用户指定范围，不做无关变更。".repeat(30);
  const receipt = "仅为各自的工具返回内容。".repeat(30);
  const pool = setup(async(_model,system,rows)=>{
    assert.equal(rows.length,3);
    assert(!system.includes(common));
    assert(rows.every(row=>row.role==="user"));
    const table = JSON.parse(rows[2].text!.split("\n")[1]);
    assert.deepEqual(table,[common,hint]);
    for (let i=0;i<2;i++){
      const frames=JSON.parse(rows[i].text!.split("\n")[3]);
      const x=i?"b":"a";
      assert.equal(frames[0].text+table[frames[0].appendRef],"only "+x+common);
      assert.equal(frames[1].text+table[frames[1].appendRef],hint);
      assert.equal(frames[2].text,receipt);
      assert.equal(frames[2].appendRef,undefined);
      assert.equal(frames[3].text,x+hint); // no common complete line
    }
    return answer(call("m1"),call("m2"));
  });
  await Promise.all(["a","b"].map(x=>pool.ask(turn(x,{rows:[
    {role:"user",text:"only "+x+common},{role:"user",text:hint},
    {role:"tool",name:"read",text:receipt},{role:"user",text:x+hint},
  ]}))));
});

test("a solo turn following a joint decision cannot dispatch a stale routing tag",async()=>{
  const pool=setup(async()=>answer(call("m1"),call("m2")));
  await Promise.all([pool.ask(turn("a")),pool.ask(turn("b"))]);
  await assert.rejects(pool.ask(turn("b",{solo:async()=>answer(call("m1"))})),/工具未派发/);
  assert.equal((await pool.ask(turn("b"))).text,"b");
});

test("shared completion requires a paired local observation, pending or historical evidence is insufficient",async()=>{
  const read={id:"r",name:"read",arguments:{path:"x"}};
  const result={role:"tool",name:"read",callId:"r",text:"observed"};
  for(const row of [result,{...result,callId:"other"},{...result,error:true},
    {...result,asyncPending:{batch:1,index:1}},{...result,historicalRead:true},{...result,retiredContextReceipt:true}]) {
    const pool=setup(async()=>answer(call("m1","a","task_complete"),call("m2","b","task_complete")));
    const jobs=["a","b"].map((id,i)=>{
      const t=turn(id);
      t.tools.push({name:"task_complete",description:"finish",parameters:{type:"object",properties:{}}});
      t.rows.push(answer(read),i?result:row);
      return pool.ask(t);
    });
    const [a,b]=await Promise.all(jobs);
    assert.equal(!!a.calls,row===result);
    assert.equal(b.calls?.[0].id,"b");
  }
});

test("an isolated mixed read and completion is rejected before dispatch, with one bounded correction",async()=>{
  let attempts=0;
  const pool=setup(async()=>assert.fail("unexpected shared decision"));
  const reply=await pool.ask(turn("a",{solo:async hint=>{
    attempts++;
    if(!hint) return answer({id:"x",name:"read",arguments:{path:"f"}},
      {id:"y",name:"task_complete",arguments:{summary:"invalid"}});
    assert.match(hint,/整批未执行/);
    return answer({id:"ok",name:"read",arguments:{path:"mine"}});
  }}));
  assert.deepEqual(reply.calls?.map(c=>c.id),["ok"]);
  assert.equal(attempts,2);
});

test("C folds a late peer into a fresh read after an active model decision",async t=>{
  const before=process.env.VEGA_MATTER_COROUTINES;
  process.env.VEGA_MATTER_COROUTINES="C";
  t.after(()=>{if(before===undefined)delete process.env.VEGA_MATTER_COROUTINES;else process.env.VEGA_MATTER_COROUTINES=before});
  const gate=gateFor<void>(),started=gateFor<void>();
  let decisions=0;
  const pool=new MatterTurns({chat:async()=>{
    if(++decisions===1){started.resolve();await gate.promise}
    return answer(call("m1"),call("m2"));
  }},50);
  const a=turn("a"),b=turn("b"),c=turn("c");
  const initial=Promise.all([pool.ask(a),pool.ask(b)]);
  await started.promise;
  const late=pool.ask(c);
  await wait(65);
  gate.resolve();
  await initial;
  await wait(5);
  const [x,y]=await Promise.all([late,pool.ask(a)]);
  assert(x.calls && y.calls);
  assert.equal(decisions,2);
});
