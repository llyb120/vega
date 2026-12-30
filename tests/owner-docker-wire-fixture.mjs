// Executed only inside a synthetic CI client container, UID 1000. It
// talks to the real manager and real supervisor, never the Docker daemon.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cloudRequest } from "../shared/cloud-wire.mjs";
const socket="/run/vega-control/service/cloud.sock";
const request=(owner,kind,body={})=>cloudRequest(socket,{owner,kind,...body});
const fs=(owner,method,...args)=>request(owner,"fs",{method,args});
const ensure=owner=>request(owner,"ensure");
const run=(owner,command,args=[],cwd,env={},pipes=false)=>{
 const p=spawn(process.execPath,["/repo/docker/cloud-exec.mjs"],{
  cwd:"/",env:{PATH:"/usr/local/bin:/usr/bin:/bin",VEGA_CLOUD_SOCKET:socket,VEGA_CLOUD_BACKEND:"owner-docker",
   VEGA_CLOUD_REQUEST:JSON.stringify({kind:"exec",owner,command,args,cwd,env,pipes})},
  stdio:pipes?["pipe","pipe","pipe","pipe","pipe"]:["pipe","pipe","pipe"]
 });
 const out=[],err=[],four=[];p.stdout.on("data",d=>out.push(d));p.stderr.on("data",d=>err.push(d));p.stdio[4]?.on("data",d=>four.push(d));
 const done=new Promise((yes,no)=>{p.once("error",no);p.once("close",(code,signal)=>yes({code,signal,out:Buffer.concat(out).toString(),err:Buffer.concat(err).toString(),four:Buffer.concat(four).toString()}));});
 return {p,done};
};
const mode=process.argv[2],owner="fixture_wire_a",other="fixture_wire_b";
if(mode==="stale") {
 const generation=process.argv[3];
 assert(/^[a-f0-9]{64}$/.test(generation));
 await assert.rejects(request(owner,"ensure",{generation}),/generation/);
 await assert.rejects(request(owner,"fs",{method:"readFile",args:["/workspace/.vega-users/"+owner+"/workspace/data.bin","utf8"],generation}),/generation/);
 await assert.rejects(request(owner,"fs",{method:"signal",args:[1,0],generation}),/generation/);
 assert.equal(await request(owner,"generation-gone",{generation}),true);
 console.log("PASS: old bound requests cannot provision a replacement worker");process.exit(0);
}
const a=await ensure(owner),b=await ensure(other);
assert.notEqual(a.generation,b.generation);assert.notEqual(a.uid,b.uid);
assert.equal(a.cwd,"/workspace/.vega-users/"+owner+"/workspace");
if(mode==="restart") {
 const receipt=JSON.parse(await fs(owner,"readFile",a.cwd+"/identity.json","utf8"));
 assert.notEqual(a.generation,receipt.generation);
 assert.equal(a.uid,receipt.uid);
 assert.equal(await request(owner,"generation-gone",{generation:receipt.generation}),true);
 await assert.rejects(request(other,"generation-gone",{generation:receipt.generation}));
 await assert.rejects(request(owner,"fs",{method:"signal",args:[1,0],generation:receipt.generation}),/generation/);
 assert.equal(await fs(owner,"readFile",a.cwd+"/data.bin","utf8"),"owner-a-contents");
 console.log("PASS: durable owner data, new generation, old signal rejection");process.exit(0);
}
assert.equal(await fs(owner,"readFile",a.cwd+"/legacy-before.txt","utf8"),"original-uid:"+a.uid);
const all=await Promise.all(Array.from({length:8},()=>ensure(owner)));
assert(all.every(i=>i.generation===a.generation&&i.uid===a.uid));
await fs(owner,"writeFile",a.cwd+"/identity.json",JSON.stringify(a));
await fs(owner,"writeFile",a.cwd+"/data.bin",Buffer.from("owner-a-contents"));
await fs(other,"writeFile",b.cwd+"/data.bin","owner-b-contents");
assert.equal(await fs(owner,"readFile",a.cwd+"/data.bin","utf8"),"owner-a-contents");
assert.equal(await fs(other,"readFile",b.cwd+"/data.bin","utf8"),"owner-b-contents");
for(const [who,path] of [[owner,b.cwd+"/data.bin"],[other,a.cwd+"/data.bin"],[owner,"/data/vega.db"],[owner,"/run/vega-control/service/cloud.sock"],[owner,"/var/run/docker.sock"]]) {
 await assert.rejects(fs(who,"readFile",path,"utf8"));
}
const command=run(owner,"node",["-e","const f=require('node:fs');console.log(f.readFileSync('data.bin','utf8'));console.error('stderr');process.exitCode=7"],a.cwd,{VEGA_USER_TEST:"only-owner"});
command.p.stdin.end();const terminal=await command.done;assert.equal(terminal.code,7);assert.equal(terminal.out.trim(),"owner-a-contents");assert.equal(terminal.err.trim(),"stderr");
const echo=run(owner,"node",["-e","const fs=require('node:fs');process.stdin.pipe(process.stdout);const b=Buffer.alloc(5);fs.readSync(3,b,0,5,null);fs.writeSync(4,b);"],a.cwd,{},true);
echo.p.stdin.end("stream-data");echo.p.stdio[3].end("CDP!!");
const echoed=await echo.done;assert.equal(echoed.code,0);assert.equal(echoed.out,"stream-data");assert.equal(echoed.four,"CDP!!");
const limits=run(owner,"/bin/sh",["-c","test \"$(id -u)\" = "+a.uid+" && test -z \"$VEGA_TOKEN$MYSQL_PASSWORD$DOCKER_HOST\" && test ! -e /var/run/docker.sock && test ! -e /run/vega-control/service/cloud.sock && test ! -e /data/fixture-secret && test ! -e "+b.cwd+" && ip_test=$(cat /proc/net/route); test \"$(printf '%s\\n' \"$ip_test\" | wc -l)\" = 1"],a.cwd);
limits.p.stdin.end();assert.equal((await limits.done).code,0);
console.log("GENERATION="+a.generation);
console.log("PASS: two real owner identities, isolation, streaming and fd3/fd4, actual failed exit, no secrets, no external route");
