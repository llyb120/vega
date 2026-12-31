import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BOT_SHARE } from "../server/core/bot-sharing";
import { RequestMeter } from "../server/core/request-usage";
import { REPETITIVE_OUTPUT_ERROR } from "../server/core/provider";
import { dmRecovery } from "../server/core/dm-repetition";
import type { Message } from "../server/core/store";
import { start } from "./fixtures/dm-route-crash";

const goal = "请按以下需求整理：" + "长需求占位文字".repeat(320);
const cycle = "synthetic-loop-".repeat(600);
const legacy = "本轮未完成：" + REPETITIVE_OUTPUT_ERROR + "\n已执行的操作仍保留，可补充消息继续。";

async function fixture(t: TestContext, actorId = "owner") {
  const dir = await mkdtemp(join(tmpdir(), "vega-repetition-"));
  const { store, engine, stop } = await start(join(dir, "job.db"));
  t.after(async () => { await stop(); await rm(dir, {recursive:true, force:true}); });
  const model = {limit:{context:128000, output:8192}};
  const configure = (ids: string[]) => store.put("config", { model:ids[0], scenes:{lightweight:ids},
    provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{m:model,b:model}}} });
  await configure(["p/m","p/b"]);
  const employee = await engine.employee.create({name:"Owner DM",cwd:dir}, "owner");
  const emp = await engine.employee.for(employee.id);
  const dm = actorId === "owner" ? await emp.chat("owner") :
    await store.newSession({ownerId:"owner",botUserId:actorId,employeeId:employee.id,cwd:dir});
  if (actorId !== "owner") {
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)",actorId,actorId,"unused","operator",0,Date.now(),0);
    await store.save(BOT_SHARE, employee.id, {employeeId:employee.id,ownerId:"owner",sources:[],
      members:[{userId:actorId,access:"use",session:dm.id}]});
  }
  const requests: string[] = [], errors: string[] = [];
  const responses: object[] = [];
  // Only replace the transport. Exercise submitChat, SQLite, prompt projection,
  // the real SSE parser/guards, engine cleanup and UI event delivery.
  t.mock.method(RequestMeter.prototype, "send", async (_url:string, init:RequestInit) => {
    requests.push(String(init.body));
    const delta = responses.shift() || {content:"正常答复"};
    return new Response("data: "+JSON.stringify({choices:[{index:0,delta,finish_reason:"stop"}]})+"\n\ndata: [DONE]\n\n",
      {headers:{"content-type":"text/event-stream"}});
  });
  const send = async (text: string, extras: Partial<Message> = {}) => {
    const done = new Promise<boolean>(resolve => {
      const onEvent = (event: any) => {
        if (event.session !== dm.id) return;
        if (event.type === "error") errors.push(event.data);
        if (event.type === "done") {
          engine.events.off("event", onEvent);
          resolve(event.data.error);
        }
      };
      engine.events.on("event", onEvent);
    });
    await engine.submitChat(dm.id,{role:"user", actorId, webControl:true, taskTag:"tag", text, ...extras});
    return done;
  };
  const rows = async () => (await store.sharedMessages(dm.id)).rows;
  const append = (m:Message) => store.append(dm.id,m);
  return { requests, responses, send, rows, errors, append, configure };
}

test("DM: one paid attempt per submission, then locally refuse only unchanged repeated stalls", async t => {
  const { requests, responses, send, rows, errors } = await fixture(t);
  responses.push({content:cycle},{content:cycle});
  assert.equal(await send(goal), true);
  assert.equal(requests.length, 1);
  assert.equal(await send(goal), true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].split(goal).length, 2);
  assert.match(requests[1], /本轮中断恢复/);
  assert.match(requests[1], /不得重放/);
  assert.doesNotMatch(requests[1], /可补充消息继续|synthetic-loop/);
  for (const message of ["继续", goal, "继续", "重试"]) {
    assert.equal(await send(message), true);
    assert.match(errors.at(-1)!, /未请求模型/);
    assert.equal(requests.length, 2);
  }
  const history = await rows();
  assert.equal(history.filter(m => m.runtime === "turn_aborted").length, 2);
  assert.equal(history.filter(m => m.role === "user").length, 6);
  assert.equal(history.filter(m => m.error).length, 2);
  assert.match(history.filter(m => m.error).at(-1)!.text!, /同一模型已连续中止/);
  assert.doesNotMatch(JSON.stringify(history), /synthetic-loop/);
  assert.equal(await send("继续，但这次只列出第一步"), false);
  assert.equal(requests.length, 3);
  assert.doesNotMatch(requests[2], /本轮中断恢复/);
  assert.equal(await send("继续"), false);
  assert.doesNotMatch(requests[3], /本轮中断恢复/);
});

test("DM: changing the configured model after a block allows a single new attempt", async t => {
  const { requests, responses, send, configure } = await fixture(t);
  responses.push({content:cycle},{content:cycle});
  assert.equal(await send(goal), true);
  assert.equal(await send("继续"), true);
  assert.equal(await send(goal), true);
  assert.equal(requests.length, 2);
  await configure(["p/b","p/m"]);
  assert.equal(await send("继续"), false);
  assert.deepEqual(requests.map(r=>JSON.parse(r).model), ["m","m","b"]);
  assert.match(requests[2], /本轮中断恢复/);
  assert.equal(requests[2].split(goal).length, 2);
});

test("DM: legacy retries retain referenced input and receipts, discard only adjacent duplicate noise", async t => {
  const { requests, send, append, rows } = await fixture(t,"guest");
  const user = {role:"user", actorId:"guest", taskTag:"tag", topicTaskId:"work", text:goal};
  const fail = async () => {
    await append({role:"assistant",text:legacy,error:true});
    await append({role:"system",runtime:"turn_aborted",text:"<turn_aborted>不得重放</turn_aborted>"});
  };
  await append({...user,text:"此前已处理的事项"});
  await fail();
  await append({role:"assistant",calls:[{id:"sent",name:"send",arguments:{}}]});
  await append({role:"tool",callId:"sent",name:"send",text:"VERIFIED-RECEIPT"});
  await append({...user,taskRefs:[{id:"work", title:"任务"}]});
  await fail();
  await append({...user,text:goal+" "});
  await fail();
  await append({...user,topicTaskId:undefined,text:"继续"});
  await fail();
  const before = await rows();
  assert.equal(await send("继续"), false);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /本轮中断恢复/);
  assert.match(requests[0], /VERIFIED-RECEIPT/);
  assert.match(requests[0], /m00006/);
  assert.equal(requests[0].split(goal).length, 2);
  assert.equal(requests[0].split("可补充消息继续").length, 2);
  assert.deepEqual((await rows()).slice(0,before.length), before);
});

test("DM: thinking and tool argument loops remain distinct; no partial dispatch or model fallback", async t => {
  const { requests, responses, send, rows } = await fixture(t);
  responses.push({reasoning_content:cycle},{tool_calls:[{id:"bad",index:0,function:{name:"write",arguments:cycle}}]});
  assert.equal(await send(goal), true);
  assert.equal(await send("继续"), true);
  assert.equal(await send("继续"), false);
  assert.equal(requests.length, 3);
  const history = await rows();
  assert.deepEqual(history.filter(m => m.error).map(m=>m.dmRepetition?.stream), ["thinking","tool_args"]);
  assert.match(history.filter(m => m.error)[0].text!, /推理流/);
  assert.match(history.filter(m => m.error)[1].text!, /工具参数/);
  assert(!history.some(m => m.role === "tool" || m.calls?.length));
  assert.doesNotMatch(JSON.stringify(history), /synthetic-loop/);
});

test("DM: switching models, new intent, richer input, scope or tool progress never hard-block", () => {
  const user = {role:"user", seq:1, actorId:"actor", text:"原任务", taskTag:"tag"};
  const failure: Message = {role:"assistant", seq:4, error:true, replyToSeq:1,
    dmRepetition:{stream:"text",modelKey:"A",repeated:true}};
  const abort: Message = {role:"user",seq:5,runtime:"turn_aborted"};
  const retry = {...user,seq:6,text:"继续"};
  const history = [user,failure,abort];
  assert(dmRecovery([...history,retry],"actor",6,"B")?.hint);
  for (const change of [{text:"继续处理另一件事"},{newTask:true},{taskTag:"new"},{topicTaskId:"other"},
    {actorId:"other"},{taskRefs:[{id:"ref",title:"新"}]},{quote:{seq:1,text:"原任务",role:"user"}}]) {
    assert.equal(dmRecovery([...history,{...retry,...change}],"actor",6,"A"),undefined);
  }
  const repair = dmRecovery([user,{role:"assistant",seq:2,calls:[{id:"1",name:"send",arguments:{}}]},
    {role:"tool",seq:3,callId:"1",name:"send",text:"sent"},failure,abort,retry],"actor",6,"A");
  assert(repair && !repair.stalled);
  assert.deepEqual([...repair.skip], [4]);
  assert.equal(dmRecovery([user,{role:"assistant",seq:4,error:true,text:"一般错误"},abort,retry],"actor",6,"A"),undefined);
});
