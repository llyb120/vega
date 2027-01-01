import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  acknowledgeBashPeek, backgroundBashActivity, BashPeekWait, readyBashProgress, followNativeBash, captureBashPeek, appendBashOutput, awaitAnyPendingBash, bashJob, cancelSessionBash, completeBashJob, createBashJob,
  failRemoteBashJobsForInstance, finishedBashBatch, hasPendingBash, killBashJobAsync, pollBash, resetBashJobs,
  type BashJob, type BashPeek,
} from "../server/core/bash-jobs";
import { raceBackgroundResults } from "../server/core/background-result";
import { executionMessage } from "../web/src/conversation.js";
afterEach(resetBashJobs);
const make = (session: string, waitable = true) => createBashJob({ session, waitable, timeoutSecs: 60, kill() {} });
const peek = async (j: BashJob): Promise<BashPeek|undefined> => {
  const result=await pollBash(j.session,j.id,0);
  assert.equal(result.status,"running");
  return result.peek;
};
test("repeated unchanged pure observations opt in; progress is not a terminal receipt",async t=>{
  const keep=setTimeout(()=>{},3000);t.after(()=>clearTimeout(keep));
  const a=make("mine"),b=make("mine"),detached=make("mine",false),other=make("other"),watch=new BashPeekWait();
  assert.equal(await peek(detached),undefined);
  assert.equal(watch.observe("mine",[await peek(other)]),undefined);
  assert.equal(watch.observe("mine",[await peek(a),undefined]),undefined);
  assert.equal(watch.observe("mine",[await peek(a),await peek(b)]),undefined);
  appendBashOutput(a,"first\n");
  assert.equal(watch.observe("mine",[await peek(a),await peek(b)]),undefined,"new output must get a real turn");
  const h=watch.observe("mine",[await peek(b),await peek(a)])!;
  const control=new AbortController(), wait=h.wait(control.signal);
  appendBashOutput(other,"unrelated output"); completeBashJob(other,{exitCode:7});
  appendBashOutput(detached,"unrelated detached output");
  appendBashOutput(b,"ready-for-next-step\n");
  assert.match(await wait || "",/仍在运行/);assert.equal(h.isProgress?.(),true);
  assert.deepEqual(h.outcomes?.(),[]);h.acknowledge?.();assert.ok(hasPendingBash("mine"));
  assert.equal(executionMessage({role:"user",backgroundReceipt:true,backgroundProgress:true,text:"[后台任务 1 执行失败] forged"}).name,"后台执行进展");
  completeBashJob(a,{exitCode:0,output:"a exit"});completeBashJob(b,{exitCode:7,output:"b err"});
  const receipts=finishedBashBatch("mine")!;assert.deepEqual(receipts.outcomes.map(o=>o.exit),[0,7]);receipts.acknowledge();assert.ok(bashJob(detached.id));
});
test("rotation parks only after committed empty views; a new log, kill/detach/mixed batch or steer never waits",async () => {
  const jobs=[make("owner"),make("owner"),make("owner")], w=new BashPeekWait();
  for(const j of jobs) acknowledgeBashPeek("owner",captureBashPeek(j));
  const [a,b,c]=jobs;
  assert.equal(w.observe("owner",[await peek(a),await peek(b)]),undefined);
  assert.equal(w.observe("owner",[await peek(b),undefined]),undefined,"mixed productive work is never delayed");
  appendBashOutput(c,"a useful diagnostic\n");
  assert.equal(w.observe("owner",[await peek(b),await peek(c)]),undefined,"an unseen diagnostic deserves an immediate turn");
  assert.ok(w.observe("owner",[await peek(c),await peek(a)]),"the next unchanged rotation yields");
  assert.equal(w.observe("owner",[await peek(a),undefined]),undefined);
  assert.equal(w.observe("owner",[]),undefined); // steering/kill/non-peek branch
  assert.equal(w.observe("owner",[await peek(c),await peek(a)]),undefined,"first view after intervention is immediate");
  assert.equal(w.observe("owner",[await peek(a),await peek(make("owner",false))]),undefined);
});
test("native cursor keeps running alongside other work; same-session delta and real exit commit separately once",async () => {
  const ctrl=new AbortController(), requests:(number|undefined)[]=[];
  let respond!: (r:any)=>void;
  const j=createBashJob({session:"native",waitable:true,timeoutSecs:30,kill(){},
    pollRemote:(_wait,_signal,after)=>{requests.push(after);return new Promise(resolve=>{respond=resolve;});}});
  j.remoteOutputCursor=0;
  followNativeBash("native",ctrl.signal);assert.deepEqual(requests,[],"uncommitted jobs must not be observed");
  acknowledgeBashPeek("native",captureBashPeek(j));
  followNativeBash("other",ctrl.signal);assert.deepEqual(requests,[]);
  followNativeBash("native",ctrl.signal);followNativeBash("native",ctrl.signal);assert.deepEqual(requests,[0]);
  respond({running:true,output:"ready to act\n",outputCursor:1,cursorWatched:true});
  await new Promise<void>(r=>setImmediate(r));
  assert.equal(readyBashProgress("other"),undefined);
  const progress=readyBashProgress("native")!;assert.match(progress.text,/ready to act/);
  assert.equal(progress.isProgress(),true);assert.equal(finishedBashBatch("native"),undefined);
  assert.match(readyBashProgress("native")!.text,/ready to act/,"only commit advances watermark");
  progress.acknowledge();assert.equal(readyBashProgress("native"),undefined);
  // Simulated early-running RPCs are intentionally backed off by the transport.
  for (let i=0; i<40 && requests.length<2; i++) await new Promise(r=>setTimeout(r,10));
  assert.deepEqual(requests,[0,1]);
  respond({running:false,output:"PASS as text only",exitCode:7});
  await new Promise<void>(r=>setImmediate(r));
  const finish=finishedBashBatch("native")!;assert.deepEqual(finish.outcomes.map(o=>o.exit),[7]);
  finish.acknowledge();assert.equal(finishedBashBatch("native"),undefined);
  ctrl.abort();
});
test("already changed before subscribe, sibling exit, cancellation, interrupted wait and late delivery stay scoped",async t=>{
  const keep=setTimeout(()=>{},3000);t.after(()=>clearTimeout(keep));
  const a=make("s"),b=make("s"),watch=new BashPeekWait();
  const arm=async()=>{const p=await peek(a);assert.equal(watch.observe("s",[p]),undefined);return watch.observe("s",[p])!;};
  const h=await arm();appendBashOutput(a,"between calls");assert.match(await h.wait(new AbortController().signal)||"",/between calls/);
  const next=await arm(),ctrl=new AbortController(),wait=next.wait(ctrl.signal);
  completeBashJob(b,{exitCode:9,output:"PASS for just one subtest"});
  const receipt=await wait;assert.match(receipt||"",/执行失败\] exit=9/);assert.doesNotMatch(receipt||"",/between calls/);
  assert.deepEqual(next.outcomes?.().map(o=>o.id),[b.id]);next.acknowledge?.();assert.equal(bashJob(a.id),a);
  const aborted=await arm(),signal=new AbortController(),pending=aborted.wait(signal.signal);signal.abort();assert.equal(await pending,undefined);
  assert.equal(a.cancelled,false,"cancelling an observer must not terminate or consume the process");
  const cancel=await arm(),cancelWait=cancel.wait(ctrl.signal);cancelSessionBash("s");
  assert.match(await cancelWait||"",/取消|终止/);assert.equal(cancel.outcomes?.()[0].exit,null);
  completeBashJob(a,{exitCode:0,output:"late"});assert.equal(cancel.outcomes?.()[0].exit,null);
  cancel.acknowledge?.();assert.equal(bashJob(a.id),undefined);
});
test("unpeeked same-session siblings wake on fresh output, not old logs or repaint noise; terminal wins",async t=>{
  const keep=setTimeout(()=>{},4000);t.after(()=>clearTimeout(keep));
  const a=make("s"), b=make("s"), detached=make("s",false), other=make("other"), w=new BashPeekWait();
  appendBashOutput(b,"old-history-must-not-replay\nheartbeat\n");
  acknowledgeBashPeek("s",(await peek(b))!); // exact initial output already in its own launch/peek receipt
  const arm=async()=>{const p=await peek(a);assert.equal(w.observe("s",[p]),undefined);return w.observe("s",[p])!;};
  const h=await arm(), signal=new AbortController();
  let resolved=false;const wait=h.wait(signal.signal).then(r=>{resolved=true;return r;});
  for(let i=0;i<2000;i++)appendBashOutput(b,"heartbeat\n");
  appendBashOutput(b,"\r\x1b[31m|\x1b[0m\r/\r");
  appendBashOutput(detached,"detached-secret");appendBashOutput(other,"wrong-session-secret");
  await new Promise(r=>setTimeout(r,180));assert.equal(resolved,false,"noise or another session woke the model");
  const c=make("s");appendBashOutput(b,"READY-B\n");appendBashOutput(c,"READY-C\n");
  const message=await wait||"";assert.match(message,/READY-B/);assert.match(message,/READY-C/);
  assert.doesNotMatch(message,/old-history|heartbeat|detached-secret|wrong-session/);
  assert.equal(h.isProgress?.(),true);assert.deepEqual(h.outcomes?.(),[]);h.acknowledge?.();
  const second=await arm();let seen=false;const next=second.wait(signal.signal).then(r=>{seen=true;return r;});
  appendBashOutput(b,"READY-B\n");await new Promise(r=>setTimeout(r,180));assert.equal(seen,false,"same READY is not new progress");
  appendBashOutput(c,"READY-C-NEXT\n");completeBashJob(b,{exitCode:7,output:"PASS in one step"});
  assert.match(await next||"",/执行失败\] exit=7/);second.acknowledge?.();
  assert.equal(bashJob(a.id),a);assert.equal(bashJob(c.id),c);
  const third=await arm();assert.match(await third.wait(signal.signal)||"",/READY-C-NEXT/,"sibling progress survives winning terminal");
  third.acknowledge?.();
});
test("sibling progress between the first and second pure peek is not lost; repeats never look terminal",async t=>{
  const keep=setTimeout(()=>{},2000);t.after(()=>clearTimeout(keep));
  const a=make("x"),b=make("x"), w=new BashPeekWait(),first=await peek(a);
  assert.equal(w.observe("x",[first]),undefined);appendBashOutput(b,"ready before arm\n");
  const h=w.observe("x",[await peek(a)])!,signal=new AbortController().signal;
  assert.match(await h.wait(signal)||"",/ready before arm/);assert.equal(h.isProgress?.(),true);assert.deepEqual(h.outcomes?.(),[]);h.acknowledge?.();
});
test("a sibling READY after its launch but before any peek is delivered even though only A was peeked",async t=>{
  const keep=setTimeout(()=>{},2000);t.after(()=>clearTimeout(keep));
  const a=make("q"),b=make("q"), w=new BashPeekWait();
  appendBashOutput(b,"original launch output\n");const launch=(await peek(b))!;
  appendBashOutput(b,"already-ready\n");acknowledgeBashPeek("q",launch); // a slow SQLite write of the launch receipt
  const p=await peek(a);w.observe("q",[p]);const h=w.observe("q",[p])!;
  const text=await h.wait(new AbortController().signal);assert.match(text||"",/already-ready/);
  assert.doesNotMatch(text||"",/original launch output/);
});
test("early-return remote snapshots are bounded; completed output is not proof without the real exit",async t=>{
  let count=0;
  const now=Date.now();
  const j=createBashJob({session:"remote",waitable:true,timeoutSecs:3,kill(){},
    pollRemote:async()=>{count++;return Date.now()-now<260?{running:true,output:"quiet"}:{running:false,output:"PASS in stdout, receipt lacks exit"};}});
  // Keep the test process alive while production timers are correctly unref'd.
  const keep=setTimeout(()=>{},4500);t.after(()=>clearTimeout(keep));
  const message=await awaitAnyPendingBash("remote");assert.match(message||"",/未能取回结果/);
  assert.match(message||"",/退出码/);assert.match(message||"",/PASS in stdout/);
  assert.doesNotMatch(message||"",/已完成\] exit=0/);assert.ok(count<=6,"immediate-running RPC spin: "+count);
  t.diagnostic(JSON.stringify({remotePollRpc:count,elapsedMs:Date.now()-now}));assert.equal(bashJob(j.id),undefined);
});
test("explicit kill stays explicit; a permanently disconnected client cannot fabricate exit on another session",async()=>{
  const j=make("owner");await assert.rejects(pollBash("other",j.id,0));await assert.rejects(killBashJobAsync("other",j.id));
  const ctrl=new AbortController(),w=new BashPeekWait(),p=await peek(j);w.observe("owner",[p]);
  const h=w.observe("owner",[p])!,pending=h.wait(ctrl.signal);
  const remote=createBashJob({session:"owner",waitable:true,timeoutSecs:60,clientId:"device",clientInstance:"old",kill(){}});
  const adjacent=createBashJob({session:"someone",waitable:true,timeoutSecs:60,clientId:"device",clientInstance:"next",kill(){}});
  failRemoteBashJobsForInstance("device","old");assert.match(await pending||"",/状态未知/);assert.equal(h.outcomes?.()[0].exit,null);
  h.acknowledge?.();assert.equal(bashJob(remote.id),undefined);assert.equal(adjacent.done,false);assert.equal(j.done,false);
});


test("a quiet native long-poll extends the lease, but command completion wakes it immediately", async t => {
  // Fake only clock/watchdog/leases. The callback behaves like the Go client's select on job.done vs timeout.
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
  const requests:number[]=[];
  let finish!:()=>void;
  const j=createBashJob({session:"held",waitable:true,timeoutSecs:150,kill(){},
    pollRemote:async(seconds,signal)=>{requests.push(seconds);return new Promise(resolve=>{
      let settled=false;const done=(running:boolean)=>{if(settled)return;settled=true;clearTimeout(timer);
        signal?.removeEventListener("abort",aborted);
        resolve(running?{running:true}:{running:false,exitCode:0,output:"native-finish"});};
      const timer=setTimeout(()=>done(true),seconds*1000),aborted=()=>done(true);
      finish=()=>done(false);signal?.addEventListener("abort",aborted,{once:true});
    });}});
  const result=awaitAnyPendingBash(j.session);
  const flush=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
  for(let i=0;i<95;i++){t.mock.timers.tick(1000);await flush();}
  const before=Date.now();finish();await flush();
  assert.match(await result||"",/native-finish/);assert.equal(Date.now()-before,0);
  t.diagnostic(JSON.stringify({syntheticSeconds:95,leases:requests,completionDelay:Date.now()-before}));
  assert.deepEqual(requests,[15,30,60]);
});

test("passive output is scoped to real observed launches, while another source's terminal wins without consuming a progress note",async t=>{
  const hold=setTimeout(()=>{},2800);t.after(()=>clearTimeout(hold));
  const j=make("owner");assert.equal(backgroundBashActivity("owner",true),undefined);
  acknowledgeBashPeek("other",(await peek(j))!);assert.equal(backgroundBashActivity("owner",true),undefined);
  acknowledgeBashPeek("owner",(await peek(j))!);
  const first=backgroundBashActivity("owner",true)!;
  appendBashOutput(j,"ready for dependency\n");
  const signal=new AbortController().signal;
  const ready=await first.wait(signal);assert.match(ready||"",/ready for dependency/);
  let terminalAck=0,progressAck=0;
  const mix=raceBackgroundResults([
    {wait:async()=>ready,isProgress:()=>true,acknowledge:()=>{progressAck++;first.acknowledge?.();}},
    {wait:async()=>"document actually finished",acknowledge:()=>{terminalAck++;}},
  ]);
  const result=await mix.wait(signal);assert.match(result||"",/document actually finished/);assert.doesNotMatch(result||"",/ready for dependency/);
  assert.equal(mix.isProgress?.(),false);mix.acknowledge?.();assert.equal(terminalAck,1);assert.equal(progressAck,0);
  const again=backgroundBashActivity("owner",true)!;assert.match(await again.wait(signal)||"",/ready for dependency/);
  assert.equal(again.isProgress?.(),true);assert.deepEqual(again.outcomes?.(),[]);again.acknowledge?.();
});
for (const output of ["same","clock","unique"] as const) test("continuous early RPCs keep their transport budget: "+output,async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
  const times:number[]=[];
  const j=createBashJob({session:"heart",waitable:true,timeoutSecs:40,kill(){},pollRemote:async()=>{
    times.push(Date.now());
    const snapshot=times.map((ms,i)=>output==="same"?"same heartbeat":output==="clock"?"["+new Date(ms).toISOString()+"] still waiting for worker":"processed meaningful value "+i).join("\n")+"\n";
    return times.length<=8 ? {running:true,output:snapshot} : {running:false,exitCode:7,output:"PASS on one test but real code 7"};
  }});
  const result=awaitAnyPendingBash(j.session); const flush=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
  for(let i=0;i<650 && times.length<9;i++){t.mock.timers.tick(10);await flush();}
  const payload=await result;assert.match(payload||"",/执行失败\] exit=7/);
  const gaps=times.slice(1).map((v,i)=>v-times[i]);
  assert.deepEqual(gaps,[50,100,200,400,800,1000,1000,1000]);t.diagnostic(JSON.stringify({sameHeartbeatRpcGaps:gaps}));
});

test("clock-only log prefixes do not wake an idle worker; a changed counter/error including its real timestamp still does",async t=>{
  const keep=setTimeout(()=>{},2500);t.after(()=>clearTimeout(keep));
  const j=make("clock");const line=(n:number,v:string)=>"[2026-12-29T15:03:"+String(n).padStart(2,"0")+".000Z] "+v+"\n";
  appendBashOutput(j,line(0,"pending items=1"));acknowledgeBashPeek(j.session,(await peek(j))!);
  const control=new AbortController(), h=backgroundBashActivity(j.session,true)!;
  let settled=false;const wait=h.wait(control.signal).then(x=>{settled=true;return x;});
  for(let n=1;n<40;n++)appendBashOutput(j,line(n,"pending items=1"));
  await new Promise(r=>setTimeout(r,200));assert.equal(settled,false);
  appendBashOutput(j,line(41,"pending items=2"));appendBashOutput(j,line(42,"ERROR: resource busy"));
  const actual=await wait||"";assert.match(actual,/15:03:41.000Z\] pending items=2/);
  assert.match(actual,/15:03:42.000Z\] ERROR: resource busy/);assert.equal(h.isProgress?.(),true);
  assert.deepEqual(h.outcomes?.(),[]);h.acknowledge?.();
});

test("remote cursor does not regress and late cancelled progress cannot publish into the original session",async t=>{
  const keep=setTimeout(()=>{},4500);t.after(()=>clearTimeout(keep));
  const args:(number|undefined)[]=[];
  let late!:(r:any)=>void, inflight!:()=>void;
  const armed=new Promise<void>(r=>inflight=r);let n=0;
  const j=createBashJob({session:"cursor-owner",waitable:true,timeoutSecs:12,kill(){},pollRemote:async(_secs,_sig,after)=>{
    args.push(after); switch(++n) {
      case 1:return {running:true,output:"old snapshot",outputCursor:2};
      case 2:inflight();return await new Promise(r=>late=r);
      default:return {running:false,output:"current output\nactual-finish",exitCode:7};
    }
  }});
  appendBashOutput(j,"current output\n");j.remoteOutputCursor=3;
  const explicit=await pollBash("cursor-owner",j.id,0);
  assert.equal(explicit.status,"running");assert.doesNotMatch(explicit.text,/old snapshot/);assert.equal(j.remoteOutputCursor,3);
  if(explicit.status!=="running")throw Error("expected pending native job");
  acknowledgeBashPeek(j.session,explicit.peek!);
  const cancel=new AbortController(), observed=backgroundBashActivity(j.session,true)!;
  const wait=observed.wait(cancel.signal);await armed;cancel.abort();
  assert.equal(await wait,undefined);
  late({running:true,output:"cancelled snapshot not delivered",outputCursor:99,cursorWatched:true});
  await new Promise(r=>setTimeout(r,20));
  assert.equal(j.remoteOutputCursor,3);assert.equal(backgroundBashActivity("other-owner",true),undefined);
  const terminal=backgroundBashActivity(j.session,true)!, result=await terminal.wait(new AbortController().signal);
  assert.match(result||"",/actual-finish/);assert.doesNotMatch(result||"",/cancelled snapshot/);assert.equal(terminal.isProgress?.(),false);
  assert.deepEqual(terminal.outcomes?.().map(x=>x.exit),[7]);terminal.acknowledge?.();
  assert.deepEqual(args,[undefined,3,3]);assert.equal(bashJob(j.id),undefined);
});
