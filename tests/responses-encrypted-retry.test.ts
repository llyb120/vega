import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Providers, ProviderError, bodyFor } from "../server/core/provider";
import { resolveModel } from "../server/core/config";
import { invalidResponsesEncryptedContent, RESPONSES_ERROR_PREFIX } from "../server/core/responses-errors";
import type { RequestUsage } from "../server/core/request-usage";
import type { Message } from "../server/core/store";

const opaque = "fixture-ciphertext-unique-0123456789";
const fixtureKey = "fixture-api-key-unique-987654321";
const reasoning = {type:"reasoning", id:"rs-old", encrypted_content:opaque, summary:[{type:"summary_text",text:"old native reasoning"}]};
const returnedReasoning = {type:"reasoning", id:"rs-new", encrypted_content:"fresh-native-encrypted", summary:[]};
const call = {id:"tool-call|same-id",name:"read",arguments:{path:"fixture"}};
const tools = [{ name:"read",description:"fixture",parameters:{type:"object",properties:{path:{type:"string"}}} }];
const history = (): Message[] => [
  {role:"user",text:"first request",images:[{mime:"image/png",data:"AA=="}]},
  {role:"assistant",model:"p/m/variant/low",text:"visible assistant",opaque:[reasoning],calls:[call]},
  {role:"tool",callId:call.id,text:"real existing tool result",images:[{mime:"image/png",data:"AQ=="}]},
  {role:"assistant",model:"p/m",text:"second assistant",images:[{mime:"image/png",data:"Ag=="}]},
  {role:"user",text:"follow-up includes literal invalid_encrypted_content and encrypted_content"},
];
function model(url:string, api="openai-responses", options:Record<string,any>={}, key=fixtureKey) {
  return resolveModel({model:"p/m",provider:{p:{api,baseURL:url,apiKey:key,options,models:{m:{reasoning:true,modalities:{input:["text","image"]},limit:{context:128000,output:4096}}}}}} as any);
}
async function fixture(t:TestContext, run:(body:any,res:ServerResponse,index:number,auth:string|undefined)=>void) {
  const bodies:any[]=[], auths:(string|undefined)[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await(const chunk of req) chunks.push(Buffer.from(chunk));
    try {
      const b=JSON.parse(Buffer.concat(chunks).toString());
      bodies.push(b);auths.push(req.headers.authorization);
      run(b,res,bodies.length,req.headers.authorization);
    }catch(error:any){res.writeHead(500).end(JSON.stringify({error:{message:String(error.message)}}));}
  });
  await new Promise<void>(yes=>server.listen(0,"127.0.0.1",yes));
  t.after(()=>new Promise<void>(yes=>{server.closeAllConnections();server.close(()=>yes());}));
  return {url:`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,bodies,auths};
}
const frame=(data:any)=>"data: "+JSON.stringify(data)+"\n\n";
function ok(res:ServerResponse,n:number,withReasoning=true,toolsOutput=false) {
  res.writeHead(200,{"content-type":"text/event-stream","x-request-id":"req-"+n});
  res.end((withReasoning?frame({type:"response.output_item.done",output_index:0,item:returnedReasoning}):"")+
    frame({type:"response.output_text.delta",delta:"ok"})+
    (toolsOutput?frame({type:"response.output_item.done",output_index:1,item:{type:"function_call",id:"fc-return",call_id:"new-call",name:"read",arguments:'{"path":"new"}'}}):"")+
    frame({type:"response.completed",response:{id:"r"+n,status:"completed",usage:{input_tokens:7,output_tokens:3}}}));
}
const direct={error:{code:"invalid_encrypted_content",type:"invalid_request_error",message:"The encrypted content "+opaque+" could not be verified. "+fixtureKey},usage:{input_tokens:11,output_tokens:0}};
const wrapped={error:{message:"litellm.BadRequestError: AzureException - "+JSON.stringify(direct)+"\n\nThis error occurs when load balancing Responses API across deployments with different API keys.",type:"invalid_request_error",code:"400"},usage:{input_tokens:11,output_tokens:0}};
function error(res:ServerResponse,data:any,status=400,n=0) {
  res.writeHead(status,{"content-type":"application/json","x-request-id":"err-"+n});
  res.end(typeof data==="string"?data:JSON.stringify(data));
}
const noOldReasoning=(input:any[])=>input.filter(item=>item.type!=="reasoning");

test("structured exact error code, Azure/LiteLLM JSON and repr envelopes, and truncated prefixes; unrelated text stays unrelated",()=>{
  for(const record of [direct,wrapped,{error:{innererror:{code:"invalid_encrypted_content"}}},
    {error:{message:"litellm.BadRequestError: AzureException - {'error': {'message': 'bad cipher', 'type': 'invalid_request_error', 'param': None, 'code': 'invalid_encrypted_content'}}"}}])
    assert.equal(invalidResponsesEncryptedContent(Buffer.from(JSON.stringify(record))),true);
  const truncated=JSON.stringify({error:{message:"litellm.BadRequestError: AzureException - "+JSON.stringify(direct)+"\n"+"x".repeat(RESPONSES_ERROR_PREFIX*2)}});
  assert.equal(invalidResponsesEncryptedContent(Buffer.from(truncated).subarray(0,RESPONSES_ERROR_PREFIX)),true);
  assert.equal(invalidResponsesEncryptedContent(Buffer.from('{"error":{"code":"invalid_encrypted_content","message":"'+"x".repeat(RESPONSES_ERROR_PREFIX))),true);
  for(const record of [
    {error:{code:"invalid_request_error",message:"User included invalid_encrypted_content in a question"}},
    {error:{code:"invalid_model",message:'User example: {"error":{"code":"invalid_encrypted_content"}}'}},
    {error:{code:"invalid_encrypted_content_extra"}},
    {data:{content:{code:"invalid_encrypted_content"}}},
    {error:{message:"invalid_encrypted_content"}}, {error:{code:"invalid_request_error",message:'echo: litellm.BadRequestError: AzureException - {"error":{"code":"invalid_encrypted_content"}}'}},
    {error:{code:"bad_request",message:'{"error":{"code":"invalid_encrypted_content"}}'}},
    {error:{code:"bad_request",details:{data:{code:"invalid_encrypted_content"}}}},
    {data:{code:"invalid_encrypted_content"}},
    {error:{code:"invalid_model",innererror:{code:"invalid_encrypted_content"}}},
    {error:{innererror:{code:"invalid_model"},cause:{code:"invalid_encrypted_content"}}},
  ]) assert.equal(invalidResponsesEncryptedContent(Buffer.from(JSON.stringify(record))),false);
  assert.equal(invalidResponsesEncryptedContent(Buffer.from('{"error":{"code":"invalid_encrypted_conten')),false);
  assert.equal(invalidResponsesEncryptedContent(Buffer.from('{"error":{"code":"invalid_encrypted_content","code":"invalid_model"}}')),false);
  assert.equal(invalidResponsesEncryptedContent(Buffer.from('{"error":{"code":"invalid_model","code":"invalid_encrypted_content"}}')),false);
  const transportError = {error:{response:{error:{code:"invalid_encrypted_content"}}}};
  assert.equal(invalidResponsesEncryptedContent(Buffer.from(JSON.stringify(transportError))),true);

});

for (const [label,record] of [["direct",direct],["nested",wrapped],["truncated",JSON.stringify({error:{code:"invalid_encrypted_content",message:opaque+" "+fixtureKey+" "+"x".repeat(RESPONSES_ERROR_PREFIX*2)}})]] as const) {
  test("real Responses "+label+" restores full visible history once, preserves tools/images/effort, settles every attempt",async t=>{
    const f=await fixture(t,(_b,res,n)=>n===1?error(res,record,400,n):ok(res,n,true,true));
    const m=model(f.url,"openai-responses",{reasoningEffort:"high",responsesContinuation:false}), p=new Providers();
    const rows:RequestUsage[]=[], messages=history(), frozen=structuredClone(messages), emitted:any[]=[];
    p.onRequestUsage=async row=>{rows.push(row);};
    const expected=(await bodyFor(m,"sys",messages,tools,undefined,"stateless")).body;
    const result=await p.chat(m,"sys",messages,tools,AbortSignal.timeout(5000),(type,data)=>emitted.push([type,data]),"stateless");
    await p.flushUsage();
    assert.equal(f.bodies.length,2);
    assert.deepEqual(f.bodies[0],expected);
    assert.deepEqual(f.bodies[1],{...expected,input:noOldReasoning(expected.input)});
    assert(f.bodies[1].input.some((i:any)=>i.type==="function_call"&&i.call_id===f.bodies[1].input.find((j:any)=>j.type==="function_call_output").call_id));
    assert(f.bodies[1].input.some((i:any)=>i.type==="function_call_output"&&i.output==="real existing tool result"));
    const replay = f.bodies[1] as Record<string, any>;
    assert.equal(replay.reasoning.effort,"high");assert.deepEqual(replay.include,["reasoning.encrypted_content"]);
    assert.equal(result.text,"ok");assert.deepEqual(result.opaque,[returnedReasoning]);assert.deepEqual(result.calls,[{id:"new-call",name:"read",arguments:{path:"new"}}]);
    assert.deepEqual(messages,frozen);
    assert.equal(emitted.filter(([kind])=>kind==="text_delta").map(e=>e[1]).join(""),"ok");
    assert.equal(new Set(rows.map(r=>r.requestId)).size,2);
    assert.deepEqual(rows.map(r=>[r.status,r.outcome,r.upstreamCallId]),[[400,"failed","err-1"],[200,"completed",undefined]]);
    if(label!=="truncated")assert.equal(rows[0].input,11);
    assert.equal(rows[1].input,7);
    assert.match(rows[0].errorSummary||"",/invalid_encrypted_content/);
    assert(!JSON.stringify(rows).includes(opaque));assert(!JSON.stringify(rows).includes(fixtureKey));
  });
}

for(const order of ["encrypted-first","checkpoint-first","encrypted-then-checkpoint-fails"] as const) {
  test("continuation recovery order "+order,async t=>{
    const f=await fixture(t,(b,res,n)=>{
      if(n===1) return ok(res,n);
      if(n===2) return order==="checkpoint-first"
        ?error(res,{error:{code:"previous_response_not_found"}},400,n):error(res,wrapped,400,n);
      if(n===3&&order==="checkpoint-first")return error(res,direct,400,n);
      if(n===3&&order==="encrypted-then-checkpoint-fails")return error(res,{error:{code:"previous_response_not_found"}},400,n);
      ok(res,n,false);
    });
    const p=new Providers(),m=model(f.url),rows:RequestUsage[]=[];
    p.onRequestUsage=async r=>{rows.push(r);};
    const firstMessages:Message[]=[{role:"user",text:"one"}];
    const chat=(msgs:Message[],session="same")=>p.chat(m,"sys",msgs,tools,AbortSignal.timeout(5000),undefined,session);
    const first=await chat(firstMessages);
    const next:Message[]=[...firstMessages,first,{role:"user",text:"two"}];
    const full=(await bodyFor(m,"sys",next,tools)).body.input;
    if(order==="encrypted-then-checkpoint-fails") {
      await assert.rejects(chat(next),err=>err instanceof ProviderError && err.status===400);
      assert.equal(f.bodies.length,3);
    } else {
      const second=await chat(next);assert.equal(second.text,"ok");
      assert.equal(f.bodies.length,order==="checkpoint-first"?4:3);
      const successful=f.bodies.at(-1);
      assert.deepEqual(successful.input,noOldReasoning(full));
      if(order==="checkpoint-first")assert.deepEqual(f.bodies[2].input,full);
      if(order==="encrypted-first") {
        // The rejected checkpoint is gone, but a valid new response may be used.
        await chat([...next,second,{role:"user",text:"three"}]);
        assert.equal(f.bodies.at(-1).previous_response_id,"r3");
        // Another credential uses its own history, not this checkpoint.
        await p.chat(model(f.url,"openai-responses",{},"other-key"),"sys",next,tools,AbortSignal.timeout(5000),undefined,"same");
        assert.equal(f.bodies.at(-1).previous_response_id,undefined);
      }
    }
    assert.equal(f.bodies[1].previous_response_id,"r1");
    assert(!f.bodies[2].previous_response_id);
    await p.flushUsage();assert.equal(rows.length,f.bodies.length);
    assert.equal(new Set(rows.map(r=>r.requestId)).size,rows.length);
  });
}

test("a changed deployment/key with the same selection rebuilds only after the invalid cipher, not a stale checkpoint",async t=>{
  const f=await fixture(t,(_b,res,n)=>n===2?error(res,wrapped,400,n):ok(res,n));
  const p=new Providers(),a=model(f.url,"openai-responses",{},"key-a"),b=model(f.url,"openai-responses",{},"key-b");
  const first:Message[]=[{role:"user",text:"one"}], reply=await p.chat(a,"sys",first,[],AbortSignal.timeout(5000),undefined,"switched");
  const next:Message[]=[...first,reply,{role:"user",text:"two"}];
  await p.chat(b,"sys",next,[],AbortSignal.timeout(5000),undefined,"switched");
  assert.deepEqual(f.auths,["Bearer key-a","Bearer key-b","Bearer key-b"]);
  assert.equal(f.bodies[1].previous_response_id,undefined);
  assert(f.bodies[1].input.some((i:any)=>i.type==="reasoning"));
  assert.deepEqual(f.bodies[2].input,noOldReasoning(f.bodies[1].input));
});

test("unrelated 400 preserves legacy continuation retry but never strips reasoning; non-400 and absent history do not heal",async t=>{
  for (const [response,status,msgs] of [[{error:{code:"invalid_request_error",message:"other invalid_encrypted_content"}},400,history()],[direct,400,[{role:"user",text:"only new"}]],[direct,422,history()]] as const) {
    const f=await fixture(t,(_b,res,n)=>error(res,response,status,n));
    await assert.rejects(new Providers().chat(model(f.url),"sys",msgs as Message[],tools,AbortSignal.timeout(5000)),e=>e instanceof ProviderError&&e.status===status);
    assert.equal(f.bodies.length,1);
  }
  const f=await fixture(t,(_b,res,n)=>n===1?ok(res,n):error(res,{error:{code:"invalid_model",message:"model not supported"}},400,n));
  const p=new Providers(),m=model(f.url),one:Message[]=[{role:"user",text:"one"}];
  const first=await p.chat(m,"sys",one,[],AbortSignal.timeout(5000),undefined,"checkpoint-other");
  await assert.rejects(p.chat(m,"sys",[...one,first,{role:"user",text:"two"}],[],AbortSignal.timeout(5000),undefined,"checkpoint-other"),/invalid_model/);
  // Preserve legacy generic 400 checkpoint fallback; it must not strip
  // reasoning or launch a third recovery without the actual encryption code.
  assert.equal(f.bodies.length,3);
  assert.equal(f.bodies[1].previous_response_id,"r1");
  assert.equal(f.bodies[2].previous_response_id,undefined);
  assert(f.bodies[2].input.some((i:any)=>i.type==="reasoning"&&i.encrypted_content===returnedReasoning.encrypted_content));
});

test("second invalid_encrypted_content terminates after one recovery and never emits a failed request",async t=>{
  const f=await fixture(t,(_b,res,n)=>error(res,direct,400,n)),p=new Providers(),rows:RequestUsage[]=[],emits:string[]=[];
  p.onRequestUsage=async row=>{rows.push(row);};
  await assert.rejects(p.chat(model(f.url),"sys",history(),tools,AbortSignal.timeout(5000),kind=>emits.push(kind)),e=>{
    assert(e instanceof ProviderError);assert.equal(e.status,400);assert.match(e.message,/invalid_encrypted_content/);
    assert(!e.message.includes(opaque));assert(!e.message.includes(fixtureKey));return true;
  });
  await p.flushUsage();
  assert.equal(f.bodies.length,2);assert.equal(rows.length,2);
  assert(rows.every(r=>r.outcome==="failed"&&r.status===400));
  assert(!emits.includes("text_delta"));assert(!JSON.stringify(rows).includes(opaque));
});

test("aborting between HTTP attempts does not send or meter a second request",async t=>{
  const f=await fixture(t,(_b,res,n)=>error(res,direct,400,n)),p=new Providers(),rows:RequestUsage[]=[],abort=new AbortController();
  p.onRequestUsage=async row=>{rows.push(row);abort.abort(new Error("fixture cancelled"));};
  await assert.rejects(p.chat(model(f.url),"sys",history(),tools,abort.signal),/fixture cancelled/);
  await p.flushUsage();assert.equal(f.bodies.length,1);assert.equal(rows.length,1);assert.equal(rows[0].status,400);
});

test("a 200 partial stream containing invalid encrypted-content error cannot replay a response already emitted",async t=>{
  const f=await fixture(t,(_b,res)=>{
    res.writeHead(200,{"content-type":"text/event-stream"});
    res.end(frame({type:"response.output_text.delta",delta:"visible before error"})+
      frame({type:"response.failed",response:{error:{code:"invalid_encrypted_content",message:opaque+" "+fixtureKey}}}));
  });
  const outputs:string[]=[];
  await assert.rejects(new Providers().chat(model(f.url),"sys",history(),tools,AbortSignal.timeout(5000),(kind,data)=>{if(kind==="text_delta")outputs.push(data);}),err=>{
    assert(err instanceof ProviderError);assert.match(err.message,/invalid_encrypted_content/);
    assert(!err.message.includes(opaque));assert(!err.message.includes(fixtureKey));return true;
  });
  assert.equal(f.bodies.length,1);assert.equal(outputs.join(""),"visible before error");
});

test("Anthropic signed history retains existing invalid signature retry without stripping visible tool history",async t=>{
  const f=await fixture(t,(_b,res,n)=>{
    if(n===1)return error(res,{error:{message:"invalid thinking signature"}},400,n);
    res.writeHead(200,{"content-type":"text/event-stream"}).end(
      frame({type:"message_start",message:{usage:{input_tokens:5}}})+frame({type:"content_block_start",index:0,content_block:{type:"text",text:"ok"}})+
      frame({type:"message_delta",delta:{stop_reason:"end_turn"},usage:{output_tokens:1}})+frame({type:"message_stop"}));
  });
  const m=model(f.url,"anthropic-messages",{cacheRetention:"none"}),msgs:Message[]=[{role:"user",text:"one"},
    {role:"assistant",model:m.selection,text:"visible",thinking:"thinking",signature:"sig",calls:[call],opaque:[{type:"thinking",thinking:"native",signature:"signed"}]},
    {role:"tool",text:"result",callId:call.id}];
  assert.equal((await new Providers().chat(m,"sys",msgs,tools,AbortSignal.timeout(5000))).text,"ok");
  assert.equal(f.bodies.length,2);
  const first=f.bodies[0].messages,second=f.bodies[1].messages;
  assert(first.some((m:any)=>m.content.some((b:any)=>b.type==="thinking")));
  assert.deepEqual(second,first.map((m:any)=>({...m,content:m.content.filter((b:any)=>b.type!=="thinking"&&b.type!=="redacted_thinking")})));
});

test("a normal successful Responses request keeps the original native reasoning and controls",async t=>{
  const f=await fixture(t,(_b,res,n)=>ok(res,n));
  const m=model(f.url,"openai-responses",{reasoningEffort:"high",responsesContinuation:false}),msgs=history(),frozen=structuredClone(msgs);
  const r=await new Providers().chat(m,"sys",msgs,tools,AbortSignal.timeout(5000));
  assert.equal(f.bodies.length,1);
  assert.deepEqual(f.bodies[0],(await bodyFor(m,"sys",msgs,tools,undefined,"")).body);
  assert(f.bodies[0].input.some((i:any)=>i.type==="reasoning"&&i.encrypted_content===opaque));
  assert.deepEqual(r.opaque,[returnedReasoning]);assert.deepEqual(msgs,frozen);
});

test("quoted user JSON, arbitrary payload and conflicting error codes never trigger a real HTTP replay",async t=>{
  for (const failure of [
    {error:{code:"bad_request",message:'{"error":{"code":"invalid_encrypted_content"}}'}},
    {error:{code:"bad_request",details:{data:{code:"invalid_encrypted_content"}}}},
    {data:{code:"invalid_encrypted_content"}},
    '{"error":{"code":"invalid_encrypted_content","code":"invalid_model"}}',
    {error:{code:"invalid_model",message:wrapped.error.message}},
  ]) {
    const f=await fixture(t,(_b,res,n)=>error(res,failure,400,n));
    await assert.rejects(new Providers().chat(model(f.url),"sys",history(),tools,AbortSignal.timeout(5000)),e=>e instanceof ProviderError&&e.status===400);
    assert.equal(f.bodies.length,1);
    assert(f.bodies[0].input.some((i:any)=>i.type==="reasoning"&&i.encrypted_content===opaque));
  }
});

test("larger encrypted error probe does not expand existing cache-option downgrade matching",async t=>{
  const f=await fixture(t,(_b,res,n)=>error(res,{error:{code:"bad_request",message:"unrelated "+ "x".repeat(5000)+" prompt_cache_retention"}},400,n));
  const m=model(f.url,"openai-responses",{supportsLongCacheRetention:true,responsesContinuation:false});
  // A cache downgrade used to inspect only the first 4096 bytes.
  await assert.rejects(new Providers().chat(m,"sys",history(),tools,AbortSignal.timeout(5000),undefined,"cache-probe"),e=>e instanceof ProviderError&&e.status===400);
  assert.equal(f.bodies.length,1);
  assert.equal(f.bodies[0].prompt_cache_retention,"24h");
});
