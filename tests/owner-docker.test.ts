import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import {privateMarkerScript,privateMarkerRead,privateDownloadScript} from "./owner-docker-browser-expressions";
import {managerSettings, ownerContainerSpec,validWorkerSpec,nativeGeneration} from "../docker/owner-manager.mjs";
import {ownerDockerEnabled,ownerKey,ownerRelayPath,publicDestination} from "../shared/owner-docker.mjs";
import {CloudRuntime,cloudFor} from "../server/core/cloud";

const config=managerSettings({VEGA_OWNER_WORKSPACE_VOLUME:"fixture-workspace",VEGA_OWNER_CONTROL_VOLUME:"fixture-control",VEGA_OWNER_DATA_VOLUME:"fixture-data",
 VEGA_OWNER_DEPLOYMENT:"fixture",VEGA_OWNER_WORKER_IMAGE:"vega-owner-worker:local"});

test("owner Docker is explicit and old Docker/Compose configuration remains default",()=>{
 assert.equal(ownerDockerEnabled({}),false);assert.equal(ownerDockerEnabled({VEGA_CLOUD_BACKEND:"uid"}),false);
 assert.equal(ownerDockerEnabled({VEGA_CLOUD_BACKEND:"owner-docker"}),true);
 for(const f of ["Dockerfile","Dockerfile.mysql"]) {
  const text=readFileSync(f,"utf8");assert.match(text,/VEGA_CLOUD_ISOLATION=1/);assert(!text.includes("VEGA_CLOUD_BACKEND="));assert(!text.includes("docker.sock"));
 }
 assert(!readFileSync("docker/docker-compose.mysql.yml","utf8").includes("owner-manager"));
 const compose=readFileSync("docker/docker-compose.owner.yml","utf8");
 assert.equal(compose.match(/\/var\/run\/docker.sock/g)?.length,2,"only one socket mount source and destination");
 assert.match(compose,/network_mode: none/);
 for(const env of [{VEGA_OWNER_WORKSPACE_VOLUME:"../other"},{VEGA_OWNER_CONTROL_VOLUME:"fixture-workspace"},{VEGA_OWNER_WORKER_IMAGE:"--privileged"},{VEGA_OWNER_CPU:"0"}]) {
  assert.throws(()=>managerSettings({VEGA_OWNER_WORKSPACE_VOLUME:"fixture-workspace",VEGA_OWNER_CONTROL_VOLUME:"fixture-control",VEGA_OWNER_DATA_VOLUME:"fixture-data",VEGA_OWNER_WORKER_IMAGE:"worker:local",...env}));
 }
});

test("worker specification only mounts one owner subdirectory and fixed private relay",()=>{
 const cfg={...config,image:"sha256:"+"a".repeat(64)},id={owner:"owner_a",uid:10001};
 const {args,name}=ownerContainerSpec(cfg,id,"vega-"+"a".repeat(24));
 assert.equal(name,"vega-fixture-"+ownerKey(id.owner));assert(!args.includes("--privileged"));assert(!args.join(" ").includes("docker.sock"));
 assert.equal(args[args.indexOf("--network")+1],"none");
 assert.equal(args.filter(x=>x==="--mount").length,2);
 assert(args.includes("type=volume,src=fixture-workspace,dst=/workspace/.vega-users/owner_a,volume-subpath=.vega-users/owner_a,volume-nocopy"));
 assert(args.includes("type=volume,src=fixture-control,dst=/run/vega-relay,volume-subpath=relay/"+ownerKey(id.owner)+",readonly,volume-nocopy"));
 assert(args.includes("--no-healthcheck"));assert(args.includes("no-new-privileges:true"));
 assert.throws(()=>ownerContainerSpec(cfg,{owner:"../bob",uid:10001},"vega-"+"a".repeat(24)));
 assert.throws(()=>ownerContainerSpec(cfg,{owner:"owner_a",uid:0},"vega-"+"a".repeat(24)));
 assert.notEqual(ownerRelayPath("owner_a","bridge"),ownerRelayPath("owner_b","bridge"));
 assert.throws(()=>ownerRelayPath("owner_a","../../service"));
 assert.throws(()=>ownerRelayPath("../owner_a","bridge"));
 const fixture:any={
  Id:"b".repeat(64),Image:cfg.image,Name:"/"+name,
  Config:{Labels:{"io.vega.owner-protocol":"1","io.vega.owner-deployment":cfg.deployment,"io.vega.owner-id":id.owner},
    Entrypoint:["/usr/bin/tini"],Cmd:["--","node","/app/docker/owner-worker.mjs",id.owner,String(id.uid)]},
  HostConfig:{Privileged:false,NetworkMode:"none",IpcMode:"private",CgroupnsMode:"private",CapDrop:["ALL"],CapAdd:["CHOWN","DAC_OVERRIDE","FOWNER","SETUID","SETGID","SETPCAP","KILL"],
   SecurityOpt:["no-new-privileges:true"],Memory:cfg.memory*1024*1024,MemorySwap:cfg.memory*1024*1024,NanoCpus:cfg.cpus*1e9,PidsLimit:cfg.pids,
   Mounts:[
    {Type:"volume",Source:cfg.workspace,Target:"/workspace/.vega-users/owner_a",ReadOnly:false,VolumeOptions:{Subpath:".vega-users/owner_a",NoCopy:true}},
    {Type:"volume",Source:cfg.control,Target:"/run/vega-relay",ReadOnly:true,VolumeOptions:{Subpath:"relay/"+ownerKey(id.owner),NoCopy:true}}
   ]}
 };
 assert(validWorkerSpec(fixture,cfg,id));
 for(const f of [(x:any)=>x.HostConfig.NetworkMode="host",(x:any)=>x.HostConfig.Privileged=true,
  (x:any)=>x.HostConfig.Mounts[0].VolumeOptions.Subpath=".vega-users/owner_b",(x:any)=>x.HostConfig.Binds=["/:/host"],
  (x:any)=>x.HostConfig.Mounts[1].ReadOnly=false,(x:any)=>x.HostConfig.CapAdd.push("NET_ADMIN"),
  (x:any)=>x.Config.Labels["io.vega.owner-id"]="owner_b",(x:any)=>x.HostConfig.Memory=0,(x:any)=>x.HostConfig.PidMode="container:other",(x:any)=>x.HostConfig.IpcMode="container:other",(x:any)=>x.HostConfig.SecurityOpt=["no-new-privileges:false"]]){
  const modified=structuredClone(fixture);f(modified);assert(!validWorkerSpec(modified,cfg,id));
 }
});

test("direct owner gateway blocks nonpublic IPs including DNS-rebinding results and mapped IPv6",()=>{
 for(const address of ["127.0.0.1","0.0.0.0","10.0.0.1","100.64.0.1","169.254.169.254","172.16.1.1","192.168.1.1","198.18.1.2",
  "224.0.0.1","255.255.255.255","::1","::","::ffff:127.0.0.1","::ffff:a00:1","fc00::1","fe80::1","ff02::1","2001:db8::1","2002:7f00:1::1","localhost","invalid"])
   assert.equal(publicDestination(address),false,address);
 for(const address of ["8.8.8.8","1.1.1.1","2606:4700:4700::1111"])assert.equal(publicDestination(address),true,address);
});

test("owner generation is required for signalling; local devices remain unaffected",async t=>{
 const old=process.env.VEGA_CLOUD_BACKEND,mode=process.env.VEGA_CLOUD_ISOLATION;
 t.after(()=>{if(old===undefined)delete process.env.VEGA_CLOUD_BACKEND;else process.env.VEGA_CLOUD_BACKEND=old;if(mode===undefined)delete process.env.VEGA_CLOUD_ISOLATION;else process.env.VEGA_CLOUD_ISOLATION=mode;});
 process.env.VEGA_CLOUD_BACKEND="owner-docker";process.env.VEGA_CLOUD_ISOLATION="1";
 await assert.rejects(new CloudRuntime("owner_a").signal(123,"SIGKILL"),/generation/);
 const id="b".repeat(64);
 const gen=nativeGeneration(id,"2026-12-30T01:00:00.000000000Z");
 assert.notEqual(gen,nativeGeneration(id,"2026-12-30T01:00:01.000000000Z"));
 assert.throws(()=>nativeGeneration(id,"0001-01-01T00:00:00Z"));
 const bound=new CloudRuntime("owner_a").bound(gen);
 assert.equal(JSON.parse(bound.launch("echo",[],"/").env.VEGA_CLOUD_REQUEST).generation,gen);
 await assert.rejects(bound.signal(123,"SIGKILL","c".repeat(64)),/generation/);
 assert.equal(cloudFor({ownerId:"owner_a",localAgent:true}),undefined);
});

test("native browser fixture uses the actual indirect-eval page runtime contract",async()=>{
 const body={textContent:"",appendChild(_:unknown){}};
 let clicked:{href?:string;download?:string}|undefined;
 const document={readyState:"complete",documentElement:{},title:"",body,
   createElement(tag:string){assert.equal(tag,"a");const anchor={href:"",download:"",click(){clicked=anchor;}};return anchor;}};
 const ctx:any={innerWidth:1280,innerHeight:800,devicePixelRatio:1,scrollX:0,scrollY:0,setTimeout,clearTimeout,document};
 ctx.window=ctx;ctx.globalThis=ctx;
 runInNewContext(readFileSync("server/assets/browser/page_runtime.js","utf8"),ctx);
 const evaluate=(code:string)=>ctx.__novaBrowser.evalCode(code,500);
 const plain=(value:any)=>JSON.parse(JSON.stringify(value));
 const bad=await evaluate('document.title="incorrect"; return document.title;');
 assert.equal(bad.ok,false);assert.match(bad.error,/Illegal return statement/);assert.equal(document.title,"");
 const mark="Alpha-owned-by-A",name=mark+"-download.txt";
 assert.deepEqual(plain(await evaluate(privateMarkerScript(mark))),{ok:true,value:mark});
 assert.deepEqual(plain(await evaluate(privateMarkerRead)),{ok:true,value:{title:mark,body:mark}});
 assert.deepEqual(plain(await evaluate(privateDownloadScript(mark,name))),{ok:true,value:name});
 assert.equal(clicked?.href,"data:text/plain;charset=utf-8,"+encodeURIComponent(mark));assert.equal(clicked?.download,name);
});
