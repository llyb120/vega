import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createApp,toNodeListener} from "h3";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {dialogRow} from "../server/core/bot-sharing";
import {isUnreadAssistantMessage} from "../server/core/store";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import {employeeChatMessages} from "../web/src/conversation.js";

// The actual private-chat POST/GET, database, engine and provider serializer. The
// only model is this loopback SSE fixture; it never accesses a model account.
test("plain DM can deliver one sticker: live, refresh, dedup, next prompt and negative turns", {timeout:30000}, async t => {
  const dir=await mkdtemp(join(tmpdir(),"vega-sticker-"));
  const api=toNodeListener(createApp().use(authMiddleware).use("/api",apiHandler));
  const requests:any[]=[];
  let modelText=(key:string)=>`[[rx:${key}:cheer]]`;
  const server=createServer(async(req,res)=>{
    if(req.url!=="/v1/chat/completions") return api(req,res);
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(chunk);
    const input=JSON.parse(Buffer.concat(chunks).toString());requests.push(input);
    const key=JSON.stringify(input).match(/\[\[rx:([a-f0-9]{10}):cheer\]\]/)?.[1] || "aaaaaaaaaa";
    const frames=[...modelText(key)].map(ch=>({choices:[{index:0,delta:{content:ch}}]}));
    res.setHeader("content-type","text/event-stream");
    res.end([...frames,{choices:[{index:0,delta:{},finish_reason:"stop"}]}].map(f=>"data: "+JSON.stringify(f)+"\n\n").join("")+"data: [DONE]\n\n");
  });
  await new Promise<void>(done=>server.listen(0,"127.0.0.1",done));
  const address=server.address();assert(address&&typeof address!=="string");
  const origin="http://127.0.0.1:"+address.port, setupToken="local-standalone-sticker-setup";
  const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
  const prev=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  let shutdown:(()=>Promise<void>)|undefined;
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await shutdown?.();for(const[k,v]of prev)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true});});
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
  const instance=await initialize("","");const {engine,store}=instance;engine.employee.closed=true;
  shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
  await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"]},provider:{p:{api:"openai-completions",baseURL:origin+"/v1",apiKey:"local-fixture",models:{m:{limit:{context:128000,output:8192}}}}}});
  let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
  async function call(path:string,body?:object) {
    const res=await fetch(origin+"/api"+path,{method:body?"POST":"GET",headers,...(body&&{body:JSON.stringify(body)})});
    const result:any=await res.json();assert.equal(res.status,200,JSON.stringify(result));
    if(path==="/auth/setup")headers={...headers,Cookie:res.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":result.csrfToken};
    return result;
  }
  await call("/auth/setup",{setupToken,username:"sticker-test",password:"sticker-test-local-password"});
  const bot=await call("/employees",{name:"贴纸测试",avatar:"pixel:coder:blue",cwd:dir}),base="/employees/"+bot.id;
  const ends:any[]=[],deltas:string[]=[];
  engine.events.on("event",ev=>{if(ev.type==="message_end")ends.push(ev.data);if(ev.type==="text_delta")deltas.push(ev.data);});
  let count=0;
  async function send(text:string,id="sticker-message-num-"+(++count),context:object={}) {
    const r=await call(base+"/messages",{text,clientMessageId:id,...context});
    for(let i=0;i<250&&engine.active.has(r.id);i++)await new Promise(d=>setTimeout(d,20));
    assert(!engine.active.has(r.id));
    return (await call(base+"/chat?limit=30")).messages.filter((m:any)=>m.role==="assistant").at(-1);
  }
  const story="刚在楼下遇到一只橘猫，它一路跟着我到了单元门口。\n我正想说小家伙今天怎么这么亲，结果它绕开我，跑去迎接后面提着猫粮的邻居了。";
  const first=await send(story,"sticker-message-initial");
  assert.deepEqual(first.sticker,{role:"coder",kind:"cheer"});assert.equal(first.text,"");assert(!first.error);assert(first.replyToSeq);
  assert.deepEqual(ends.at(-1).sticker,first.sticker);assert.equal(ends.at(-1).text,first.text);assert.equal(deltas.join("").trim(),"");
  assert.equal(employeeChatMessages([first]).length,1);assert(isUnreadAssistantMessage(first));
  assert.deepEqual(dialogRow(first)[0].sticker,first.sticker);
  assert.equal((await send(story,"sticker-message-initial")).seq,first.seq);assert.equal(requests.length,1,"duplicate HTTP send must not produce a second reply");
  const mutedByCadence=await send("太棒了");
  assert(!mutedByCadence.sticker);assert(!mutedByCadence.error);assert.equal(mutedByCadence.text,"（欢呼）");assert.equal(ends.at(-1).text,mutedByCadence.text);
  const previous=requests[1].messages.find((m:any)=>m.role==="assistant");
  assert.match(JSON.stringify(previous),/已发贴纸：.*欢呼/);assert(!JSON.stringify(previous).includes("[[rx:"));assert(!JSON.stringify(previous).includes('"sticker"'));
  modelText=()=>"橘猫认得那个袋子！";
  const plain=await send("它还回头看了我一眼。");
  modelText=k=>`[[rx:${k}:laugh]]`;
  const quoted=await send("所以它是把我当成开门的啦？",undefined,{quoteSeq:plain.seq});
  assert(!quoted.sticker);assert(quoted.error,"quoting an ordinary row was not an eligible sticker context");
  assert.equal(requests.length,4,"no extra request for the chosen sticker or invalid marker");

  // Output validation is not a second semantic judge. Even for the former negative
  // weather case, a scoped sticker is visible output, not a host error or a task receipt.
  const only=await send("请告诉我今天的天气");
  assert.deepEqual(only.sticker,{role:"coder",kind:"laugh"});assert.equal(only.text,"");assert(!only.error);
  assert(!only.delivery);assert(!only.tasks?.length);assert.equal(requests.length,5);
  // The same eligible question can also receive an ordinary text answer.
  modelText=()=>"我还不知道你所在的城市。";
  const question=await send("请告诉我今天的天气");
  assert.equal(question.text,"我还不知道你所在的城市。");assert(!question.sticker);assert(!question.error);

  modelText=()=>"好，只用文字。";
  await send("以后别发表情包了");
  modelText=k=>`[[rx:${k}:hug]]`;
  const muted=await send("今天有人在我桌上悄悄放了朵小花。");
  assert(!muted.sticker);assert(!muted.error);assert(muted.text?.trim());
  const missingRef=await send("它的近况呢？",undefined,{taskRefs:[{id:"unavailable-task-id"}]});
  assert(missingRef.error);assert(!missingRef.sticker,"a missing task reference cannot turn a work reply into a gesture");
  const beforeBad=requests.length;
  for(const [text,output] of [
    ["代码报错了",(k:string)=>`[[rx:${k}:cheer]]`],
    ["同一张又出现了",(k:string)=>`[[rx:${k}:cheer]]\n[[rx:${k}:cheer]]`],
    ["厉害",(k:string)=>`[[bubble:${k}]]`],
    ["谢谢",()=>`[[rx:0000000000:cheer]]`],
    ["晚安",(k:string)=>`[[rx:${k}:nope]]`],
  ] as const) {
    modelText=output;const row=await send(text);assert(row.error,text);assert(!row.sticker);assert(!row.text.includes("[["));
  }
  assert.equal(requests.length,beforeBad+5);assert.equal(ends.length,requests.length);
  assert.equal(beforeBad,9,"mute and burst suppression must not trigger a second model request");
  let emptyAttempts=0;
  modelText=()=>++emptyAttempts===1?"":"我在。";
  const recovered=await send("还在听吗？");
  assert.equal(emptyAttempts,2,"genuinely empty output must still recover");
  assert.equal(recovered.text,"我在。");assert(!recovered.sticker);assert.equal(recovered.diagnostics.emptyRetries,1);
  assert.equal((await call(base+"/chat?limit=30")).messages.filter((m:any)=>m.calls?.length||m.role==="tool").length,0);
  assert.equal((await (await engine.employee.for(bot.id)).state({runs:false})).tasks.length,0);
});
