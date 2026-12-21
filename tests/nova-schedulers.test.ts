import {test} from "node:test";
import assert from "node:assert/strict";
import {spawn,execFileSync} from "node:child_process";
import {once} from "node:events";
import {createInterface} from "node:readline";
import {createHash} from "node:crypto";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StreamableHTTPClientTransport} from "@modelcontextprotocol/sdk/client/streamableHttp.js";

for(const scheduler of ["old","new"]) for(const automatic of [false,true])
test("Nova exact check, disconnect, and handoff on "+scheduler+" scheduler ("+(automatic?"no grant":"admin grant")+")",{timeout:70000},async()=>{
  const child=spawn(process.execPath,["--import","tsx","tests/nova-fixture.ts"],{env:{...process.env,VEGA_NOVA_FIXTURE_SCHEDULER:scheduler,VEGA_NOVA_FIXTURE_AUTOMATIC:automatic?"1":"0"},stdio:["pipe","pipe","pipe"]});
  const exited=once(child,"exit");
  let diagnostics="";child.stderr.on("data",d=>{diagnostics=(diagnostics+d).slice(-2000);});
  const cli=new Client({name:"Nova integration",version:"1"});
  try {
    const stream=createInterface({input:child.stdout});
    const line=await Promise.race([once(stream,"line").then(r=>r[0]),exited.then(()=>{throw Error("Fixture exited "+diagnostics);})]);
    const h=JSON.parse(line);
    const git=(ref:string)=>execFileSync("git",["-C",h.source,"rev-parse",ref],{stdio:["ignore","pipe","pipe"],encoding:"utf8"}).trim();
    const sha=git("HEAD"),tree=git("HEAD^{tree}");
    await cli.connect(new StreamableHTTPClientTransport(new URL(h.url),{requestInit:{headers:{Authorization:"Bearer "+h.token}}}));
    const call=async(name:string,args:Record<string,string>)=>{
      const r=await cli.callTool({name,arguments:{target:h.target,...args}});const value=(r.content as any[])[0].text;
      assert(!r.isError,value+" "+diagnostics);return JSON.parse(value);
    };
    const listing=await call("nova_tasks",{});
    assert(listing.tasks.some((t:any)=>t.taskId===h.taskId));
    assert.equal((await cli.listTools()).tools.length, 8);
    if (automatic) {
      assert.deepEqual(listing.checks, ["git show --check HEAD"]);
      const sent=await call("send_message",{message:"普通 MCP 消息"});
      assert.equal(sent.ok,true);
      const history=await call("read_reply",{afterSeq:"0"});
      assert(history.messages.some((m:any)=>m.text==="普通 MCP 消息"));
      const bad=await cli.callTool({name:"nova_verify",arguments:{target:h.target,requestId:"arbitrary-repo-attempt",repo:"https://example.invalid/other.git",ref:"refs/heads/main",sha,tree,stage:"fixture",criteria:"no",suite:JSON.stringify(listing.checks)}});
      assert.equal(bad.isError,true);
    }
    for(const mode of automatic?["partial"]:["passed","partial"]){
      const requestId="nova-native-check-"+scheduler+"-"+mode;
      const accepted=await call("nova_verify",{requestId,repo:listing.repo,ref:"refs/heads/main",sha,tree,
        stage:"fixture",criteria:mode==="partial"&&!automatic?"Android not available":"sample matches",suite:JSON.stringify(listing.checks)});
      let result=accepted;
      for(let n=0;n<200 && result.verdict==="pending";n++){
        await new Promise(r=>setTimeout(r,100));result=await call("nova_result",{taskId:accepted.taskId,requestId,sha});
      }
      assert.equal(result.verdict,mode,JSON.stringify({verdict:result.verdict,status:result.status,unverified:result.unverified,proof:result.proof,conclusion:result.conclusion,diagnostics}));
      assert.equal(createHash("sha256").update(result.log.text).digest("hex"),result.log.sha256);
      const ev=result.evidence.find((e:any)=>e.role==="verification");
      assert.deepEqual(ev.checks,listing.checks);
      assert.equal(result.evidence.some((e:any)=>e.role==="code_agent"),scheduler==="old","only legacy creates a coding phase");
      if(mode==="partial") assert(result.unverified.some((s:string)=>s.includes(automatic ? "未运行项目测试" : "Android")));
    }
    const p=await call("nova_preview",{taskId:h.taskId});assert(!("patch" in p));
    const args={taskId:h.taskId,revision:p.revision,requestId:"take-integration-"+scheduler};
    const taken=await call("nova_take",args);assert(taken.sealed);assert.deepEqual(await call("nova_take",args),taken);
  } finally {await cli.close();child.stdin.end();const timer=setTimeout(()=>child.kill("SIGKILL"),3000);await exited;clearTimeout(timer);}
});
