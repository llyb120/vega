/** Actual Polaris native search/assembly plus two local HTTP/SSE providers
 * (main & selector named models on one controlled endpoint). No paid model,
 * live user task, arbitrary external path, or claim of natural-model choices. */
import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,writeFile,readFile,rm,chmod} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createServer} from "node:http";
import {createHash} from "node:crypto";
import {Store} from "../server/core/store";
import {Engine} from "../server/core/engine";
import {Catalog} from "../server/core/catalog";
import {Subscriptions} from "../server/core/subscriptions";
import {Chrome} from "../server/core/chrome";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {runPolaris} from "../server/core/polaris";
import {runGlob,runGrep} from "../server/core/code-search";
import type {CloudRuntime} from "../server/core/cloud";
import * as filesystem from "node:fs/promises";

const src={
  "src/invoice.ts":"// calculation\nexport function calculate_invoice() {\n  return 1729;\n}\n",
  "src/quota.ts":"export function calculate_quota() {\n  return 73;\n}\n",
  "src/discount.ts":"export function calculate_discount() {\n  return 41;\n}\n\nexport function calculate_tax() {\n  return 19;\n}\n",
  "src/entry.ts":"import { calculate_invoice } from './invoice';\nimport { calculate_quota } from './quota';\nimport { calculate_discount, calculate_tax } from './discount';\nexport function calculate_checkout() {\n  return calculate_invoice() + calculate_quota() + calculate_discount() + calculate_tax();\n}\n",
  "src/not-needed.ts":"export function unrelated_internal() {\n  return 99999;\n}\n",
  "tests/invoice.test.ts":"export function calculate_invoice() {\n  return 77777;\n}\n",
};
const allTargets=[
  {file:"src/invoice.ts",symbol:"calculate_invoice",start:2,end:4},
  {file:"src/quota.ts",symbol:"calculate_quota",start:1,end:3},
  {file:"src/discount.ts",symbol:"calculate_discount",start:1,end:3},
  {file:"src/discount.ts",symbol:"calculate_tax",start:5,end:7},
];
type Mode="two"|"four"|"compact"|"shadow"|"parameter"|"duplicate"|"unknown"|"complex"|"budget"|"outline"|"invalid-root"|"same-name"|"comments"|"oversize"|"escaped"|"dynamic-key"|"catalog"|"aggregate"|"compact-big"|"permission"|"template"|"method-shadow"|"wrong-import"|"ambiguous-import"|"compact-comment-brace"|"compact-helper-overlap"|"probe-peer"|"read-peer";
const variant=process.env.VEGA_MULTI_EXPECT==="old"?"old":"new";
const fixtureDelay=Number(process.env.VEGA_MULTI_LATENCY_MS||250);
const wait=(ms:number)=>new Promise<void>(ok=>setTimeout(ok,ms));
function includesOriginal(text:string,file:string,expected:typeof allTargets[number],root:string,actual:string) {
  const lines=actual.split(/\r?\n/);
  const block=Array.from({length:expected.end-expected.start+1},(_,i)=>`${expected.start+i}|${lines[expected.start+i-1]}`).join("\n");
  // Verify the exact path/numbered declaration in one actual source section,
  // not merely a model-generated list of symbol names.
  const normalized=text.replaceAll("\\","/");
  const abs=join(root,file).replaceAll("\\","/");
  const idx=normalized.indexOf(block);
  assert(idx>=0,`missing exact full declaration ${expected.symbol}\n${normalized}`);
  const header=normalized.slice(0,idx).split("\n").findLast(l=>l.startsWith("=== ")||l.startsWith("## /")||/^## [A-Za-z]:\//.test(l));
  assert(header?.includes(abs),`missing exact source section for ${abs}: ${header}`);
  return file+"\n"+block;
}
async function runCase(t:TestContext,mode:Mode) {
  const oldCloud=process.env.VEGA_CLOUD_ISOLATION;process.env.VEGA_CLOUD_ISOLATION="0";
  t.after(()=>{if(oldCloud===undefined)delete process.env.VEGA_CLOUD_ISOLATION;else process.env.VEGA_CLOUD_ISOLATION=oldCloud});
  const root=await mkdtemp(join(tmpdir(),"vega-polaris-multi-"));
  const files:Record<string,string>={...src};
  if(mode==="shadow") files["src/shadow.ts"]="export function wrapper() {\n  const calculate_invoice = () => 9111;\n  return calculate_invoice();\n}\n";
  if(mode==="parameter") files["src/parameter.ts"]="export function wrapper(calculate_invoice: () => number) {\n  return calculate_invoice();\n}\n";
  if(mode==="same-name") files["src/another.ts"]="export function calculate_invoice() {\n  return 9222;\n}\n";
  if(mode==="budget") files["src/many-calls.ts"]=Array.from({length:81},()=> "calculate_invoice();").join("\n")+"\n";
  if(mode==="outline") files["src/outline-heavy.ts"]=Array.from({length:300},(_,i)=>`export function unused_${i}() { return ${i}; }`).join("\n")+"\nexport function wrapper() { return calculate_invoice(); }\n";
  if(mode==="comments") files["src/fake.ts"]="/*\nexport function calculate_invoice() { return 9333; }\n*/\n";
  if(mode==="oversize")files["src/oversize.ts"]="/*"+ "x".repeat(2*1024*1024)+"*/\nexport function calculate_invoice() { return 9441; }\n";
  if(mode==="escaped")files["src/escaped.ts"]="export function calculate_\\u0069nvoice() { return 9442; }\n";
  if(mode==="dynamic-key")files["src/map.ts"]="export const map = { 'calculate_invoice': () => 9443 };\n";
  if(mode==="catalog")for(let i=0;i<221;i++)files[`src/extra-${i}.ts`]=`export const fixture_${i} = ${i};\n`;
  if(mode==="aggregate")files["src/padded.ts"]="/*"+"z".repeat(1024*1024)+"*/\nexport function wrapper() { return calculate_invoice(); }\n";
  if(mode==="compact-comment-brace"){
    files["src/invoice.ts"]="export function calculate_invoice() {\n  /* { */\n"+Array.from({length:40},(_,i)=>'  const filler'+i+' = "'+'x'.repeat(115)+'";\n').join("")+"  return 1729;\n}\n\nexport function unrelated_other() {\n  return 1;\n}\n";
    files["src/quota.ts"]="export function calculate_quota() {\n"+Array.from({length:12},(_,i)=>'  const filler'+i+' = "'+'y'.repeat(100)+'";\n').join("")+"  return 73;\n}\n";
  }
  if(mode==="compact-helper-overlap")files["src/invoice.ts"]="function invoice_helper() {\n  /* { */\n  return 13;\n}\n\nexport function calculate_invoice() {\n  return invoice_helper();\n}\n/* } */\n";
  if(mode==="compact-big")files["src/invoice.ts"]+="// "+ "q".repeat(16*1024)+"\n";
  if(mode==="permission")files["src/no-access.ts"]="export function calculate_invoice() { return 9444; }\n";
  if(mode==="template")files["src/template.ts"]="export const format = `export function calculate_invoice() { return 9445; }`;\n";
  if(mode==="method-shadow")files["src/object.ts"]="export const object = { calculate_invoice() { return 9446; } };\n";
  if(mode==="wrong-import"){
    files["src/entry.ts"]=src["src/entry.ts"].replace("'./invoice'","'./alternative'");
    files["src/alternative.ts"]="export { somethingElse } from './other';\n";
  }
  if(mode==="ambiguous-import")files["src/invoice.js"]="export const unrelatedAlternate = 55;\n";

  for(const [p,s] of Object.entries(files)){await mkdir(join(root,p,".."),{recursive:true});await writeFile(join(root,p),s);}
  if(mode==="permission"){
    const secret=join(root,"src/no-access.ts");
    await chmod(secret,0);
    t.after(async()=>{await chmod(secret,0o600).catch(()=>{});await rm(root,{recursive:true,force:true});});
    // The test cannot prove a permission refusal on a privileged filesystem.
    const denied=await readFile(secret).then(()=>false,()=>true);
    if(!denied){t.skip("fixture filesystem does not enforce this local synthetic read denial");return;}
  }
  const targets=mode==="compact-comment-brace"?[
    {file:"src/invoice.ts",symbol:"calculate_invoice",start:1,end:44},
    {file:"src/quota.ts",symbol:"calculate_quota",start:1,end:15},
  ]:mode==="compact-helper-overlap"?[
    {file:"src/invoice.ts",symbol:"calculate_invoice",start:6,end:8},allTargets[1],
  ]:mode==="four"?allTargets:(mode==="unknown"||mode==="duplicate")?allTargets.slice(0,1):allTargets.slice(0,2);
  const names=mode==="unknown"?["calculate_invoice","unknown_requested_fn"]:mode==="duplicate"?["calculate_invoice","calculate_invoice"]:targets.map(x=>x.symbol);
  const query=mode==="complex"?"分析 calculate_invoice 和 calculate_quota 的调用链与区别":
    mode==="four"?"Find definitions of `calculate_invoice`, `calculate_quota`, `calculate_discount`, and `calculate_tax`":
    "查找 "+names.map(x=>"`"+x+"`").join("、")+" 的定义";
  const db=await Store.open(":memory:");
  const requests:{model:string;at:number}[]=[];
  let selectorPosts=0, mainPosts=0, mainWire="", fixtureError="";
  const server=createServer(async(req,res)=>{
    try{
      let raw="";for await(const c of req)raw+=c;
      const body=JSON.parse(raw);requests.push({model:body.model,at:performance.now()});
      let delta:any;
      if(body.model==="selector"){
        selectorPosts++;
        assert(selectorPosts===1,"one original auxiliary selection only");
        assert(body.messages.some((m:any)=>String(m.content||"").includes(query)),"actual original selector receives exact task");
        const select=targets.map(x=>({file:x.file,symbols:[x.symbol]}));
        if(mode==="shadow"||mode==="parameter"||mode==="same-name") select.push({file:mode==="shadow"?"src/shadow.ts":mode==="parameter"?"src/parameter.ts":"src/another.ts",symbols:mode==="same-name"?["calculate_invoice"]:["wrapper"]});
        delta={content:JSON.stringify({select,done:true})};
      }else{
        assert.equal(body.model,"main");mainPosts++;
        if(mainPosts===1){
          assert(body.tools.some((x:any)=>x.function?.name==="polaris"),"actual provider offers the unchanged tool");
          delta={tool_calls:[{index:0,id:"exact-defs",type:"function",function:{name:"polaris",arguments:JSON.stringify({root:mode==="invalid-root"?join(root,"missing"):root,task:query})}}]};
        }else{
          assert.equal(mainPosts,2,"no redundant main rounds");
          const receipt=body.messages.find((m:any)=>m.role==="tool"&&m.tool_call_id==="exact-defs");
          assert(receipt,"actual model wire must contain the Polaris tool receipt");
          mainWire=typeof receipt.content==="string"?receipt.content:JSON.stringify(receipt.content);
          delta={content:"已据实际源码回执结束检索。"};
        }
      }
      await wait(fixtureDelay);res.setHeader("content-type","text/event-stream");
      res.end(`data: ${JSON.stringify({choices:[{index:0,delta,finish_reason:delta.tool_calls?"tool_calls":"stop"}]})}\n\ndata: [DONE]\n\n`);
    }catch(e){fixtureError=String(e);res.statusCode=400;res.end(fixtureError);}
  });
  await new Promise<void>(ok=>server.listen(0,"127.0.0.1",ok));
  const url="http://127.0.0.1:"+(server.address() as {port:number}).port;
  const engine=await Engine.create(db,new Catalog(db,new Subscriptions(db,"")),new Chrome(db,new ChromeBridge(),""));
  engine.employee.closed=true;
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  t.after(async()=>{await engine.close();await db.close();server.closeAllConnections();await new Promise<void>(ok=>server.close(()=>ok()));await rm(root,{recursive:true,force:true});});
  const cfg={model:"p/main",contextMode:"acp",scenes:{scheduler_main:["p/main"],lightweight:["p/selector"]},provider:{p:{api:"openai-completions",baseURL:url,models:{
    main:{modalities:{input:["text"]},limit:{context:128000,output:4096}},
    selector:{modalities:{input:["text"]},limit:{context:128000,output:4096}},
  }}}} as any;
  await db.put("config",cfg);
  const start=performance.now();
  let saved="",result:any;
  let peerPending=false,peerStarted=false,fallbackOverlapped=false,rootStats=0,failedRead=false;
  const fakeCloud=(mode==="probe-peer"||mode==="read-peer")?{
    fs:{...filesystem,
      stat:async(path:string)=>{
        if(path===root){
          rootStats++;
          if(mode==="probe-peer"&&rootStats===2)throw Object.assign(new Error("strict stat failed"),{code:"EIO"});
          if(mode==="probe-peer"&&rootStats===3){
            peerStarted=peerPending=true;await wait(75);peerPending=false;
          }else if(peerPending)fallbackOverlapped=true;
        }
        return filesystem.stat(path);
      },
      readFile:async(path:string)=>{
        if(mode==="read-peer"&&path===join(root,"src/invoice.ts")&&!failedRead){
          failedRead=true;throw Object.assign(new Error("strict read failed"),{code:"EIO"});
        }
        if(mode==="read-peer"&&path===join(root,"src/quota.ts")&&rootStats===3){
          peerStarted=peerPending=true;await wait(75);peerPending=false;
        }
        return filesystem.readFile(path);
      },
    },
    launch:(command:string,args:string[],cwd:string)=>({command,args,cwd}),
  } as unknown as CloudRuntime:undefined;
  const compact=["compact","compact-big","compact-comment-brace","compact-helper-overlap","probe-peer","read-peer"].includes(mode);
  if(compact){
    const model=await engine.catalog.resolve(cfg,"p/main");
    result=await runPolaris({engine,config:cfg,currentModel:model,cwd:root,root,task:query,signal:new AbortController().signal,compact:true,cloud:fakeCloud});
    saved=mainWire=result.content;
  }else{
    const session=await db.newSession({cwd:root,scene:"coding",model:"p/main"});
    await engine.run(session.id,{role:"user",text:"在我的授权项目里核对这些明确源码定义。"+query});
    const rows=await db.messages(session.id);
    saved=rows.find(r=>r.role==="tool"&&r.callId==="exact-defs")?.text||"";
    assert(saved,"must persist actual original tool receipt");
    assert.equal(mainPosts,2);
    assert.equal(rows.filter(r=>r.role==="tool"&&r.callId==="exact-defs").length,1);
  }
  const elapsedMs=Math.round(performance.now()-start);
  assert.equal(fixtureError,"");
  const positive=["two","four","compact","compact-comment-brace"].includes(mode);
  const expected=mode==="invalid-root"?0:positive&&variant==="new"?0:1;
  const exactBlocks:string[]=[];
  if(mode==="invalid-root"){
    assert.match(mainWire,/不存在|ENOENT/);
  }else{
    for(const x of targets){
      includesOriginal(saved,x.file,x,root,await readFile(join(root,x.file),"utf8"));
      exactBlocks.push(includesOriginal(mainWire,x.file,x,root,await readFile(join(root,x.file),"utf8")));
    }
    assert(!mainWire.includes("77777"),"do not retrieve test-only duplicate");
    assert(!mainWire.includes("99999"),"do not retrieve unrelated production code");
    if(mode==="shadow")assert(mainWire.includes("9111"));
    if(mode==="same-name")assert(mainWire.includes("9222"));
    if(compact)assert.equal(result.truncated,false,"complete compact code required");
    if(mode==="compact-comment-brace"){
      // The exact primary must not be re-expanded by the helper heuristic;
      // its comment contains a brace but is not part of the syntax.
      assert.equal((mainWire.match(/\|export function calculate_invoice\(/g)||[]).length,1,"no duplicated primary");
      assert.equal((mainWire.match(/\|export function calculate_quota\(/g)||[]).length,1,"no duplicated primary");
    }
    if(fakeCloud){
      assert(peerStarted,"the competing strict branch actually started");
      assert.equal(peerPending,false,"strict operations must settle first");
      assert.equal(fallbackOverlapped,false,"ordinary fallback must not overlap the already-started strict branch");
      assert(rootStats>3,"ordinary catalog path actually ran");
      if(mode==="read-peer")assert(failedRead);
    }
    if(mode==="two"||mode==="four"||mode==="compact"){
      const order=targets.map(x=>mainWire.indexOf(`export function ${x.symbol}`));
      assert.deepEqual(order,[...order].sort((a,b)=>a-b),"requested source definitions retain readable order");
    }
  }
  console.log("POLARIS_MULTI_TRIAL",JSON.stringify({mode,variant,selectorPosts,mainPosts,elapsedMs,query,actualFiles:result?.files,requests:requests.map(r=>r.model),wireBytes:Buffer.byteLength(mainWire),savedBytes:Buffer.byteLength(saved),sourceDigest:createHash("sha256").update(exactBlocks.join("\n")).digest("hex"),fixtureError}));
  assert.equal(selectorPosts,expected,"actual auxiliary provider POST count");
}
for(const mode of ["two","four","compact","shadow","parameter","duplicate","unknown","complex","budget","outline","invalid-root","same-name","comments","oversize","escaped","dynamic-key","catalog","aggregate","compact-big","permission","template","method-shadow","wrong-import","ambiguous-import","compact-comment-brace","compact-helper-overlap","probe-peer","read-peer"] as const)
  test("actual Polaris multi-definition retrieval "+mode,{timeout:20000},t=>runCase(t,mode));


// Actual search primitives, controlled CloudRuntime stat interception. A
// deadline may expire during an IPC stat; never even launch a native probe.
for(const search of [runGlob,runGrep]){
  test("strict native "+search.name+" does not spawn after async stat abort",async t=>{
    const root=await mkdtemp(join(tmpdir(),"vega-strict-abort-"));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const abort=new AbortController();
    let launches=0;
    const cloud={
      fs:{stat:async(path:string)=>{
        const st=await filesystem.stat(path);
        abort.abort(Error("test deadline reached during authorized stat"));
        return st;
      }},
      launch:(command:string,args:string[],cwd:string)=>{
        launches++;
        return {command,args,cwd};
      },
    } as unknown as CloudRuntime;
    await assert.rejects(()=>search({cwd:root,path:root,pattern:"calculate_invoice",signal:abort.signal,cloud,requireCompleteNative:true}),/test deadline/);
    assert.equal(launches,0,"must not launch after expiry before native spawn");
  });
}
