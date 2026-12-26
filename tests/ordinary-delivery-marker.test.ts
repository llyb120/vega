import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type Message } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { deliveryNotice,taskNoticeId } from "../server/core/employee";
import { markHostDeliveryTail, modelDeliveryTail, ordinaryDeliveryBody } from "../shared/delivery-receipt-marker";
import { chatReceiptText,quoteOf } from "../shared/chat-quote";
const marker="**已交付·未复核**", ordinary="普通沟通，任务仍在执行。\n\n"+marker;
const raw:Message={role:"assistant",seq:8,text:ordinary,topicTaskId:"active"};
const host:Message={...raw,taskNoticeId:"host-final",delivery:true,conclusion:"success",deliveryQuality:"full",deliveryReviewStatus:"skipped_by_setting",tasks:[{id:"done",title:"真实交付",status:"done"}]};
test("only an exact standalone terminal suffix on a normal reply is hidden; raw text, quote and old cache prefix remain unchanged",()=>{
  assert.equal(ordinaryDeliveryBody(raw,raw.text!),"普通沟通，任务仍在执行。");
  assert.equal(chatReceiptText(raw),ordinary);assert(quoteOf(raw)!.text.includes("已交付·未复核"));assert.equal(raw.text,ordinary);
  for(const row of [{...raw,role:"user"},{...raw,quote:{seq:1}},{...raw,taskNoticeId:"help"},{...raw,deliveryVersion:{id:"other"}},{...raw,archiveRow:{delivery:true}},host])
    assert.equal(ordinaryDeliveryBody(row,ordinary),ordinary);
  for(const text of [marker,"这是状态名：\n\n"+marker,"普通说明\n\n> "+marker,"普通说明\n\n```md\n\n"+marker,"普通说明\n\n~~~\n\n"+marker,"普通说明 `"+marker+"`","中文解释“已交付·未复核”","普通说明\n\n"+marker+"\n\n还要核查"])
    assert.equal(ordinaryDeliveryBody(raw,text),text);
  assert.equal(ordinaryDeliveryBody(raw,"普通沟通。\r\n\r\n"+marker+"\r\n"),"普通沟通。");
  assert.equal(modelDeliveryTail(host),host,"never reproject a pre-existing unmarked receipt");
  const marked=markHostDeliveryTail(host);assert.equal(marked.hostDeliveryTailV1,true);
  assert.equal(marked.text,host.text);assert.equal(chatReceiptText(marked),host.text);
  assert.equal(modelDeliveryTail(marked).text,"普通沟通，任务仍在执行。");assert.equal(marked.text,ordinary);
  for(const row of [{...raw,hostDeliveryTailV1:true},{...marked,taskNoticeId:undefined},{...marked,text:"引用了标志而非末行："+marker},{...marked,deliveryReviewStatus:"program_validated"}])
    assert.equal(modelDeliveryTail(row),row,"untrusted or mismatched marker must not change provider text");
});
test("real Engine/SQLite preserves old host prefix, isolates new final marker from model input, and ordinary conversation never settles either running task",{timeout:30000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-ordinary-marker-"));const store=await Store.open(":memory:");
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));engine.employee.closed=true;
  t.after(async()=>{await engine.close();await store.close();await rm(dir,{recursive:true,force:true});});
  await store.put("config",{model:"p/main",scenes:{lightweight:["p/main"],audit:["p/a"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{main:{limit:{context:128000,output:8192}},a:{limit:{context:128000,output:8192}}}}}});
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
  const emp=await engine.employee.for((await engine.employee.create({name:"fixture",cwd:dir},"owner")).id);
  const chat=await emp.chat("owner"),actor={source:"ui_control" as const,actorId:"owner"};
  const add=async(text:string)=>(await emp.execute("",{action:"add",kind:"todo",text})).value.id as string;
  const old=await add("旧真实交付"),done=await add("新真实交付"),active=await add("当前模型额度查询"),other=await add("另一个任务");
  await emp.updateTask(old,v=>{v.status="done";v.deliveryQuality="full";v.deliveryReviewStatus="skipped_by_setting";v.summary="旧的合成结论";v.completion="合成文本";});
  const oldTask=(await emp.findTask(old))!,oldNotice=deliveryNotice(oldTask);
  const oldRow=await store.append(chat.id,{role:"assistant",text:oldNotice.text,delivery:true,deliveryQuality:"full",deliveryReviewStatus:"skipped_by_setting",conclusion:"success",taskNoticeId:taskNoticeId(emp.employeeId,oldTask,"delivery"),tasks:[{id:old,title:oldTask.text,status:"done"}]});
  await assert.rejects(emp.control({action:"settings",deliveryReviewMode:"off"},undefined,true,undefined,actor), /复核设置已退役/);
  await emp.control({action:"settings",experimentalProgressiveQuery:true},undefined,true,undefined,actor);
  await emp.updateTask(done,v=>{v.status="running"});emp.busy.set(done,{session:"",computer:false});
  engine.providers.chat=async()=>({role:"assistant",calls:[{id:"complete",name:"task_complete",arguments:{summary:"本次合成文本已确认。",evidence:"仅合成文本",deliverableRefs:[]}}]});
  try{await emp.run((await emp.findTask(done))!);}finally{emp.busy.delete(done);}
  const actual=(await store.messages(chat.id)).find(m=>m.tasks?.some(x=>x.id===done)&&m.conclusion==="success")!;
  const hostMarker="**已交付 · 未进行语义复核**";
  const ordinaryNow="普通沟通，任务仍在执行。\n\n"+hostMarker;
  assert(actual&&actual.text?.endsWith(hostMarker));assert.equal(actual.deliveryReviewStatus,"host_checked");assert.equal(actual.hostDeliveryTailV1,true);assert.equal((await emp.findTask(done))!.status,"done");
  for(const id of [active,other]){await emp.updateTask(id,v=>{v.status="running"});emp.busy.set(id,{session:"",computer:false});}
  t.after(()=>{emp.busy.delete(active);emp.busy.delete(other);});
  await assert.rejects(emp.control({action:"settings",deliveryReviewMode:"auto"},undefined,true,undefined,actor), /复核设置已退役/);
  let calls=0;const snapshots:Message[][]=[];
  engine.providers.chat=async(_m,_s,rows)=>{calls++;snapshots.push([...rows]);return {role:"assistant",text:ordinaryNow};};
  await engine.run(chat.id,{role:"user",actorId:"owner",text:"只是沟通说明，原任务继续",topicTaskId:active});
  const reply=(await store.lastMessage(chat.id,"assistant"))!;
  assert.equal(reply.text,ordinaryNow);assert.equal(reply.topicTaskId,active);assert(!reply.delivery&&!reply.deliveryReviewStatus&&!reply.deliveryVersion&&!reply.hostDeliveryTailV1);
  assert.equal(ordinaryDeliveryBody(reply,chatReceiptText(reply)),"普通沟通，任务仍在执行。");
  assert(snapshots[0].some(r=>r.role==="assistant"&&r.text?.includes(oldNotice.text)),"existing provider history prefix must remain exact");
  const projected=snapshots[0].find(r=>r.role==="assistant"&&r.text?.includes("本次合成文本已确认。"));assert(projected&&!projected.text?.includes(hostMarker),"new host decorative marker must not become model prose");
  // Explicit historical quote retains original literal, unlike unquoted prompt history.
  await engine.run(chat.id,{role:"user",actorId:"owner",text:"解释我引用的标记",quote:quoteOf(actual),topicTaskId:active});
  assert(snapshots[1].some(r=>r.role==="user"&&r.text?.includes(hostMarker)));
  assert.equal(calls,2,"ordinary reply guard adds no model call");
  assert.equal((await emp.findTask(active))!.status,"running");assert.equal((await emp.findTask(other))!.status,"running");
  assert.equal((await store.message(chat.id,oldRow.seq!))!.text,oldNotice.text);assert.equal((await store.message(chat.id,actual.seq!))!.text,actual.text);
});
