import { test } from "node:test";
import assert from "node:assert/strict";
import net, { createServer as netServer, type Socket } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { createServer as httpServer } from "node:http";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Auth, type User } from "../server/core/auth";
import { cloudFor, chainWorkspaceRel, within } from "../server/core/cloud";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { externalMcpApi } from "../server/core/external-mcp";
import { externalMcpResponse } from "../server/core/external-mcp-server";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { decode, encode, frames, send } from "../shared/cloud-wire.mjs";

const exec = promisify(execFile);
test("catalog skips Git probes, and an explicitly selected older cloud task origin preflights and verifies exact B", {timeout:60000}, async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),"vega-catalog-"));
  const owner="owner", home=join(root,"owner"), cwd=join(home,"workspace");
  const identity={owner,uid:10001,name:"fixture",home,cwd,tmp:join(home,"tmp")};
  await fs.mkdir(cwd,{recursive:true});await fs.mkdir(identity.tmp,{recursive:true});
  const sources=new Map<string,string>(), sockets=new Set<Socket>();
  let fsProbes=0;
  const socketPath=join(root,"executor.sock");
  const server=netServer(socket=>{
    sockets.add(socket);socket.on("close",()=>sockets.delete(socket));socket.on("error",()=>{});
    let active=false;
    frames(socket,(message:any)=>{
      if(active)return;active=true;
      const request=decode(message);
      void (async()=>{
        assert.equal(request.owner,owner);
        if(request.kind==="ensure"){send(socket,{identity});return socket.end();}
        if(request.kind==="fs"){
          fsProbes++;
          for(const arg of request.args.slice(0,request.method==="rename"?2:1)) assert(within(home,resolve(arg)));
          let value=await (fs as any)[request.method](...request.args);
          if(["stat","lstat"].includes(request.method)) value={size:value.size,mode:value.mode,mtimeMs:value.mtimeMs,
            file:value.isFile(),directory:value.isDirectory(),symlink:value.isSymbolicLink()};
          send(socket,{fd:1,data:Buffer.from(JSON.stringify({value:encode(value)})).toString("base64")});
          send(socket,{exit:0});return socket.end();
        }
        assert.equal(request.kind,"exec");
        assert.equal(request.command,"/usr/bin/git");
        assert(within(home,request.cwd));
        const args=[...request.args];
        // Only the transport is emulated: Git itself uses a real local bare
        // origin instead of dialing the fixture HTTPS hostname.
        if(args.includes("fetch")||args.includes("ls-remote")) {
          for (const [remote,path] of sources) args.unshift("-c","url.file://"+path+".insteadOf="+remote);
        }
        try {
          const {stdout,stderr}=await exec(process.platform==="win32"?"git":"/usr/bin/git",args,{cwd:request.cwd,env:{PATH:process.env.PATH,...request.env},encoding:"buffer"});
          if(stdout.length)send(socket,{fd:1,data:stdout.toString("base64")});
          if(stderr.length)send(socket,{fd:2,data:stderr.toString("base64")});
          send(socket,{exit:0});socket.end();
        } catch(e:any) {
          if(e.stderr)send(socket,{fd:2,data:Buffer.from(e.stderr).toString("base64")});
          send(socket,{exit:Number(e.code)||1});socket.end();
        }
      })().catch(e=>{send(socket,{error:e.message,code:e.code});socket.end();});
    });
  });
  await new Promise<void>((r,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",r);});
  const mockAddress=server.address();assert(mockAddress && typeof mockAddress!=="string");
  // A fixture-only transport substitution lets the cloud wire protocol run
  // on hosts where the test sandbox does not expose Unix-domain sockets.
  const connect=net.connect;
  net.connect=((destination:unknown,...args:unknown[])=>destination===socketPath ?
    connect(mockAddress.port,"127.0.0.1") : (connect as (...v:any[])=>Socket)(destination,...args)) as typeof net.connect;
  syncBuiltinESMExports();
  const fixtureExec=join(root,"cloud-exec-fixture.mjs");
  await fs.writeFile(fixtureExec, [
    'import net from "node:net";',
    'import {syncBuiltinESMExports} from "node:module";',
    'const connect=net.connect;',
    'net.connect=(destination,...args)=>destination===' + JSON.stringify(socketPath) +
      '?connect(' + mockAddress.port + ',"127.0.0.1"):connect(destination,...args);',
    'syncBuiltinESMExports();',
    'await import(' + JSON.stringify(pathToFileURL(resolve("docker/cloud-exec.mjs")).href) + ');',
  ].join("\n"));
  const env={VEGA_CLOUD_ISOLATION:"1",VEGA_CLOUD_SOCKET:socketPath,VEGA_CLOUD_EXEC:fixtureExec,VEGA_NOVA_GRANTS:undefined};
  const saved=new Map(Object.keys(env).map(k=>[k,process.env[k]]));
  for(const [key,value] of Object.entries(env)) if(value===undefined)delete process.env[key];else process.env[key]=value;
  t.after(async()=>{
    net.connect=connect;syncBuiltinESMExports();
    for(const socket of sockets)socket.destroy();
    await new Promise<void>(r=>server.close(()=>r()));
    for(const [key,value] of saved)if(value===undefined)delete process.env[key];else process.env[key]=value;
  });
  const store=await Store.open(":memory:");
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  t.after(async()=>{await engine.close();await store.close();await fs.rm(root,{recursive:true,force:true});});
  const auth=new Auth(store,"");
  const user:User={id:owner,username:"Fixture",role:"admin",disabled:false,createdAt:0,lastLogin:0};
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)",owner,user.username,"unused","admin",0,1,0);
  const target=(await engine.employee.create({name:"Repo Bot"},owner)).id;
  const sibling=(await engine.employee.create({name:"No Repo Bot"},owner)).id;
  const bot=await engine.employee.for(target), empty=await engine.employee.for(sibling);
  const cloud=cloudFor({ownerId:owner})!;
  const make=async (marker:string,stamp:number)=>{
    const decision=await bot.intake({id:marker,item:{kind:"assignment",id:marker},kind:"assignment",at:stamp,text:marker,
      userInitiated:true,hold:"missing-files"},stamp);
    const task=(await bot.findTask(decision.taskId!))!;
    assert(task.workspaceId);
    const path=await cloud.ensureDir(chainWorkspaceRel(target,task.workspaceId));
    const origin="https://github.com/fixture/catalog-"+marker+".git";
    const bare=join(root,"origin-"+marker+".git");
    const git=(...args:string[])=>execFileSync(process.platform==="win32"?"git":"/usr/bin/git",["-C",path,...args],{encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
    git("init","-b","main");git("remote","add","origin",origin);
    await fs.writeFile(join(path,"README"),marker+"\n");
    git("add","README");git("-c","user.name=Fixture","-c","user.email=fixture@example.test","commit","-m",marker);
    git("clone","--bare","--local",".",bare);sources.set(origin,bare);
    const session=await store.newSession({ownerId:owner,employeeId:target,taskId:task.id,cwd:path,scene:"coding"});
    await bot.update(s=>Object.assign(bot.task(s,task.id),{cwd:path,workSession:session.id,status:"done",
      title:marker+" 完成：path="+path,finishedAt:stamp+300}));
    return {id:task.id,repo:origin,sha:git("rev-parse","HEAD"),tree:git("rev-parse","HEAD^{tree}")};
  };
  const b=await make("B",100), a=await make("A",200);
  await empty.update(s=>{
    for(let i=0;i<60;i++) s.tasks.push({id:"seed-"+i,text:"ignore "+i,status:"done",cwd:s.cwd,
      createdAt:1000+i,profile:"lightweight",employeeId:sibling,owner:{token:owner,name:"Fixture"}});
  });
  const issue=async(employees:string[])=>await externalMcpApi(engine,user,"POST",[],{name:"test export "+employees.length,employees,groups:[]},
    "https://unused.test") as {token:string;config:{id:string}};
  const issued=await issue([target,sibling]), second=await issue([target]);
  const endpoint=httpServer(async(req,res)=>{
    const parts:Buffer[]=[];for await(const chunk of req)parts.push(Buffer.from(chunk));
    const method=req.method||"GET",url=new URL(req.url||"/","http://127.0.0.1"), configId=url.pathname.split("/").pop()!;
    const response=await externalMcpResponse(new Request(url,{method,headers:req.headers as Record<string,string>,
      body:method==="GET"||method==="HEAD"?undefined:Buffer.concat(parts)}),{engine,auth,configId});
    res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>(r=>endpoint.listen(0,"127.0.0.1",r));
  const address=endpoint.address();assert(address && typeof address!=="string");
  const clients:Client[]=[];
  t.after(async()=>{
    await Promise.all(clients.map(c=>c.close()));
    await new Promise<void>(r=>endpoint.close(()=>r()));
  });
  const open=async(conn:typeof issued)=>{
    const c=new Client({name:"Nova",version:"1"});clients.push(c);
    await c.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:"+address.port+"/api/mcp/"+conn.config.id),
      {requestInit:{headers:{Authorization:"Bearer "+conn.token}}}));
    return async(name:string,args:Record<string,string|number>,failure=false)=>{
      const r=await c.callTool({name,arguments:args}), text=(r.content as any[])[0]?.text;
      assert.equal(!!r.isError,failure,text);
      assert(!text.includes(root),"server workspace path must not travel in tool response");
      return JSON.parse(text);
    };
  };
  const api=await open(issued), other=await open(second);
  const before=fsProbes;
  const found=await api("nova_tasks",{mode:"catalog",query:"B 完成",status:"done"});
  assert.deepEqual(found.tasks.map((x:any)=>x.taskId),[b.id]);
  assert.equal(found.tasks[0].canPreview,true);
  assert.equal(found.tasks[0].canTake,true);
  assert.equal(fsProbes,before,"catalog may not read Git or call the cloud FS");
  const first=await api("nova_tasks",{mode:"catalog",limit:1});
  assert(first.nextCursor);
  await other("nova_tasks",{mode:"catalog",cursor:first.nextCursor},true);
  await api("nova_tasks",{mode:"catalog",cursor:first.nextCursor,query:"different"},true);
  assert.notEqual((await api("nova_tasks",{mode:"catalog",limit:1,cursor:first.nextCursor})).tasks[0].taskId,first.tasks[0].taskId);
  const dst=await api("nova_tasks",{mode:"destinations"});
  assert.equal(dst.targets.find((x:any)=>x.id===target).canVerify,true);
  assert.equal(dst.targets.find((x:any)=>x.id===sibling).canVerify,true);
  // Both Repo Bot and No-Repo Bot accept handoff tasks with or without Git metadata.
  const job=await api("nova_verify",{target,requestId:"exact-catalog-B-fixture",stage:"preflight-B",repo:b.repo,branch:"main",criteria:"fixed validation"});
  assert.equal(job.repo,b.repo);
  assert.equal(job.branch,"main");
  assert.equal((await api("nova_result",{target,requestId:"exact-catalog-B-fixture"})).taskId,job.taskId);
  const noRepoJob=await api("nova_verify",{target:sibling,requestId:"no-repo-handoff-01",stage:"no-repo",criteria:"普通任务不需要仓库"});
  assert.equal(noRepoJob.repo,undefined);
  // Preview auto-detects repo & branch on Git tasks and succeeds cleanly on non-Git tasks too.
  const previewB=await api("nova_preview",{target,taskId:b.id});
  assert.equal(previewB.repo,b.repo);
  assert.equal(previewB.branch,"main");
  const previewNoRepo=await api("nova_preview",{target:sibling,taskId:"seed-0"});
  assert.equal(previewNoRepo.taskId,"seed-0");
  assert.equal(previewNoRepo.repo,undefined);
});
