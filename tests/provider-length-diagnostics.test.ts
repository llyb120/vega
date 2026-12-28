import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveModel } from "../server/core/config";
import { Providers, outputBudget } from "../server/core/provider";
import type { RequestUsage } from "../server/core/request-usage";
import { Store, type Message } from "../server/core/store";
import { Context, estimate } from "../server/core/context";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { createSessionExportStream } from "../server/core/session-export";

type Packet = {status?:number;type:string;body:string};
const sse=(frames:any[]):Packet=>({type:"text/event-stream",body:frames.map(f=>"data: "+JSON.stringify(f)+"\n\n").join("")+"data: [DONE]\n\n"});
const json=(data:any,status?:number):Packet=>({type:"application/json",body:JSON.stringify(data),status});
const config=(url:string,api="openai-completions",context=1048576,output=384000,options={})=>({
  model:"p/m",scenes:{lightweight:["p/m"],coding:["p/m"],computer:["p/m"]},
  provider:{p:{api,baseURL:url,apiKey:"fixture-auth-not-for-diagnostics",options,models:{m:{limit:{context,output},modalities:{input:["text","image"]}}}}},
});
async function endpoint(t:TestContext,packets:Packet[]){
  const requests:any[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await(const chunk of req)chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    const packet=packets[requests.length-1];
    if(!packet){res.writeHead(400);res.end("fixture exhausted");return;}
    res.writeHead(packet.status||200,{"Content-Type":packet.type});res.end(packet.body);
  });
  await new Promise<void>(yes=>server.listen(0,"127.0.0.1",yes));
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(yes=>server.close(()=>yes()));});
  return{url:`http://127.0.0.1:${(server.address() as any).port}`,requests};
}
const outputText="private-fixture-output-not-for-diagnostics";
const stopLength=(usage?:any)=>sse([{choices:[{delta:{content:outputText},finish_reason:"length"}],usage}]);
const jsonLength=(usage?:any)=>json({choices:[{finish_reason:"length",message:{content:outputText}}],usage});
async function failed(t:TestContext,api:string,packets:Packet[],options={},override:Record<string,any>={}){
  const {url,requests}=await endpoint(t,packets);
  const model={...resolveModel(config(url,api,1048576,384000,options),"p/m"),...override};
  const providers=new Providers(), ledger:RequestUsage[]=[];
  providers.onRequestUsage=async row=>{ledger.push(row);};
  let error:any;
  await assert.rejects(providers.chat(model,"system-fixture-not-for-diagnostics",[{role:"user",text:"private-fixture-input-not-for-diagnostics"}],[],AbortSignal.timeout(5000)),
    (e:any)=>{error=e;return e.kind==="length";});
  await providers.flushUsage();
  return{error,requests,ledger,model};
}
const assertSafe=(diag:any)=>{
  const packed=JSON.stringify(diag);
  assert(!packed.includes("fixture-")&&!packed.includes("private")&&!packed.includes("secret")&&!packed.includes("cost"),"no content, credentials, arbitrary usage fields or non-token cost in diagnostic");
};
test("length diagnostics use the actual completion request limit and only explicit provider-reported numbers, not the configured cap as usage",async t=>{
  const usage={prompt_tokens:20,completion_tokens:99,total_tokens:119,completion_tokens_details:{reasoning_tokens:70,secret:"private-secret"},cost:1,secret:"private-secret"};
  const{error,requests,ledger}=await failed(t,"openai-completions",[stopLength(usage)]);
  assert.equal(requests[0].max_tokens,384000);
  const diag=error.outputLengthDiagnostic;
  assert.deepEqual(diag,{finishReason:"length",requestLimits:{max_tokens:384000},reportedUsage:{prompt_tokens:20,completion_tokens:99,total_tokens:119,"completion_tokens_details.reasoning_tokens":70}});
  assertSafe(diag);
  assert.equal(ledger.length,1);assert.equal(ledger[0].outcome,"failed");
  assert.deepEqual(ledger[0].outputLengthDiagnostic,diag);
  assert.equal(ledger[0].output,99);
});
test("length diagnosis reflects the final compatibility POST, not the first rejected max_tokens field",async t=>{
  const{error,requests,ledger}=await failed(t,"openai-completions",[
    json({error:{message:"max_tokens is not supported; use max_completion_tokens instead"}},400),
    jsonLength({completion_tokens:0}),
  ]);
  assert.equal(requests.length,2);assert.equal(requests[0].max_tokens,384000);
  assert.equal(requests[1].max_tokens,undefined);assert.equal(requests[1].max_completion_tokens,384000);
  assert.deepEqual(error.outputLengthDiagnostic,{finishReason:"length",requestLimits:{max_completion_tokens:384000},reportedUsage:{completion_tokens:0}});
  assert.equal(ledger.length,2);assert.equal(ledger[0].outputLengthDiagnostic,undefined);
  assert.deepEqual(ledger[1].outputLengthDiagnostic,error.outputLengthDiagnostic);
});
test("length diagnostics report context-clipped actual number, and missing usage stays unknown",async t=>{
  const{error,requests,ledger,model}=await failed(t,"openai-completions",[stopLength()],{}, {contextWindow:2048,maxOutputTokens:384000});
  const expected=outputBudget(model,"system-fixture-not-for-diagnostics",[{role:"user",text:"private-fixture-input-not-for-diagnostics"}],[]);
  assert.equal(requests[0].max_tokens,expected);assert(expected<384000);
  assert.deepEqual(error.outputLengthDiagnostic,{finishReason:"length",requestLimits:{max_tokens:expected}});
  assert.deepEqual(ledger[0].outputLengthDiagnostic,error.outputLengthDiagnostic);
  assert.equal(ledger[0].usageComplete,false);
});
test("Anthropic and Responses length diagnostics preserve exact terminal reason, real protocol field and explicit usage",async t=>{
  const anth=await failed(t,"anthropic-messages",[sse([{type:"message_start",message:{usage:{input_tokens:19}}},{type:"message_delta",delta:{stop_reason:"max_tokens"},usage:{output_tokens:17}},{type:"message_stop"}])]);
  assert.deepEqual(anth.error.outputLengthDiagnostic,{finishReason:"max_tokens",requestLimits:{max_tokens:anth.requests[0].max_tokens},reportedUsage:{input_tokens:19,output_tokens:17}});
  assert.equal(anth.requests[0].max_tokens,384000);
  const resp=await failed(t,"openai-responses",[sse([{type:"response.incomplete",response:{incomplete_details:{reason:"max_output_tokens"},usage:{output_tokens:31,output_tokens_details:{reasoning_tokens:29},total_tokens:43}}}])]);
  assert.deepEqual(resp.error.outputLengthDiagnostic,{finishReason:"max_output_tokens",requestLimits:{max_output_tokens:resp.requests[0].max_output_tokens},reportedUsage:{output_tokens:31,total_tokens:43,"output_tokens_details.reasoning_tokens":29}});
  assert.equal(resp.requests[0].max_output_tokens,384000);
  for(const x of [anth,resp]){assert.deepEqual(x.ledger[0].outputLengthDiagnostic,x.error.outputLengthDiagnostic);assertSafe(x.error.outputLengthDiagnostic);}
});
test("when the actual Codex-style Responses request omits an output limit, length diagnostics do not invent one",async t=>{
  const{error,requests,ledger}=await failed(t,"openai-responses",[sse([{type:"response.incomplete",response:{incomplete_details:{reason:"max_output_tokens"}}}])],{},{localAuth:"codex"});
  assert.equal(requests[0].max_output_tokens,undefined);
  assert.deepEqual(error.outputLengthDiagnostic,{finishReason:"max_output_tokens"});
  assert.deepEqual(ledger[0].outputLengthDiagnostic,error.outputLengthDiagnostic);
});
test("ordinary successful responses remain unchanged and never gain failure diagnostics",async t=>{
  const{url,requests}=await endpoint(t,[sse([{choices:[{delta:{content:"ok"},finish_reason:"stop"}],usage:{completion_tokens:1,prompt_tokens:3,total_tokens:4}}])]);
  const model=resolveModel(config(url),"p/m"),providers=new Providers(),ledger:RequestUsage[]=[];
  providers.onRequestUsage=async row=>{ledger.push(row);};
  const reply=await providers.chat(model,"sys",[{role:"user",text:"test"}],[],AbortSignal.timeout(5000));
  await providers.flushUsage();
  assert.equal(reply.text,"ok");assert.equal(requests[0].max_tokens,384000);
  assert.equal(ledger.length,1);assert.equal(ledger[0].outcome,"completed");
  assert.equal(ledger[0].outputLengthDiagnostic,undefined);
});
test("real session export contains the safe length diagnostic for a failed turn without adding any new generation",async t=>{
  const{url,requests}=await endpoint(t,[stopLength({prompt_tokens:101,completion_tokens:11,total_tokens:112})]);
  const store=await Store.open(":memory:"),cwd=await mkdtemp(join(tmpdir(),"vega-length-diag-"));
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  t.after(async()=>{await engine.close();await store.close();await rm(cwd,{recursive:true,force:true});});
  await store.put("config",config(url));
  const session=await store.newSession({cwd,scene:"computer"});
  await assert.rejects(engine.run(session.id,{role:"user",text:"private-fixture-input-not-for-diagnostics"}),/Provider output length exhausted/);
  const exported=createSessionExportStream(engine,await store.session(session.id),{canWrite:true});
  const chunks:Buffer[]=[];
  for await(const chunk of exported.stream)chunks.push(Buffer.from(chunk));
  const data=JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const target=data.messages.find((m:any)=>m.runtime==="turn_aborted");
  assert(target);
  assert.deepEqual(target.providerOutputLength,{finishReason:"length",requestLimits:{max_tokens:requests[0].max_tokens},reportedUsage:{prompt_tokens:101,completion_tokens:11,total_tokens:112}});
  assertSafe(target.providerOutputLength);
  assert.equal(requests.length,1);
});

test("host output length diagnostics do not change actual wire requests, ACP accounting, or anchored compression thresholds",async t=>{
  const{url,requests}=await endpoint(t,[sse([{choices:[{delta:{content:"ok"},finish_reason:"stop"}]}]),sse([{choices:[{delta:{content:"ok"},finish_reason:"stop"}]}])]);
  const model=resolveModel(config(url,"openai-completions",1048576,384000),"p/m");
  // promptHistory converts the real host turn_aborted row into a user-role
  // reminder for the model. Its diagnostic is only for the exported record.
  const bare:Message={role:"user",runtime:"turn_aborted",text:"上一轮中断，原任务仍需完成。"};
  const decorated:Message={...bare,providerOutputLength:{finishReason:"length",requestLimits:{max_tokens:384000},reportedUsage:{prompt_tokens:109781,completion_tokens:38400,"completion_tokens_details.reasoning_tokens":38397}}};
  const providers=new Providers();
  await providers.chat(model,"sys",[bare],[],AbortSignal.timeout(5000));
  await providers.chat(model,"sys",[decorated],[],AbortSignal.timeout(5000));
  assert.deepEqual(requests[1],requests[0],"the diagnostic is never sent to the provider");
  assert.equal(outputBudget(model,"sys",[decorated],[]),outputBudget(model,"sys",[bare],[]));
  const store=await Store.open(":memory:");
  t.after(()=>store.close());
  const session=await store.newSession({scene:"computer"});
  const ctx=await Context.open(store,session.id);
  await ctx.configure(1048576,384000,123,"fixture");
  // Ordinary messages and nested tool argument data are not treated as that
  // host-only annotation; no general metadata omission is introduced.
  const ordinary={role:"user",text:"normal user message"};
  assert(estimate({...ordinary,providerOutputLength:decorated.providerOutputLength})>estimate(ordinary));
  assert.equal(estimate(bare),estimate(decorated));
  assert.equal(await ctx.promptTokens([bare]),await ctx.promptTokens([decorated]));
  await ctx.recordUsage([bare],{input:10000},[bare]);
  assert.equal(await ctx.promptTokens([bare]),10000);
  assert.equal(await ctx.promptTokens([decorated]),10000,"host annotation must not invalidate measured input anchor or change when to compress");
});
