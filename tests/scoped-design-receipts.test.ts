import assert from "node:assert/strict";
import test from "node:test";
import { designEvidence, parseDesign, reviewDesign } from "../server/core/coding-design";
import { Store, type Message } from "../server/core/store";
import { shellLocation, observeGit, cleanCheckoutKey, checkLabel } from "../server/core/coding-receipt-scope";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Redactor } from "../server/core/util";
const cmd=(seq:number,command:string,receipt:Message["commandReceipt"]):Message[]=>[
  {seq,role:"assistant",calls:[{id:"c"+seq,name:"bash",arguments:{command}}]},
  {seq:seq+1,role:"tool",name:"bash",callId:"c"+seq,text:"untrusted: 900 passed; ORIGINAL_SECRET",commandReceipt:receipt}];
const source=(seq:number):Message[]=>[{seq,role:"assistant",calls:[{id:"s"+seq,name:"read",arguments:{path:"src/router.ts"}}]},
  {seq:seq+1,role:"tool",callId:"s"+seq,name:"read",text:"1|function run(){return parallelApi()}"}];
test("process receipt survives as scoped context, normalized real check and later source read survive compound Git inspection",async()=>{
  const store=await Store.open(":memory:");
  try {
    const root={...await store.newSession({taskId:"t",ownerId:"owner"}),cwd:"/repo"};
    const rows:Message[]=[
      ...cmd(1,"cd /repo && npm run check; echo done",{job:16,identity:"boot:16",running:true}),
      {seq:3,role:"user",backgroundJobs:[{id:16,identity:"boot:16",exit:0}]},
      ...cmd(4,'cd "/repo/./" && npm run check && npm run build',{exit:0}),
      ...source(6),
      ...cmd(8,"cd /repo && echo HEAD; git rev-parse HEAD^{tree}; sha256sum work.patch; cat proof.txt 2>/dev/null || true",{exit:0}),
    ];
    const e=await designEvidence(store,root,rows,new Redactor());
    assert.ok(e.proofs.some(p=>p.ref==="main#3/job16"),"missing typed background process completion");
    assert.equal(e.proofs.find(p=>p.ref==="main#3/job16")?.kind,"observation","a batch exit is not a sub-check");
    assert.ok(e.proofs.some(p=>p.ref==="main#5" && p.kind==="verification"),"lost real AND-check receipt");
    assert.ok(e.proofs.some(p=>p.ref==="main#7" && p.kind==="implementation"),"lost current source read");
    assert.doesNotMatch(JSON.stringify(e),/900 passed|ORIGINAL_SECRET|\/repo/);
    const d=parseDesign(JSON.stringify({approach:"reuse",criteria:[{decision:"Reuse existingApi",acceptance:"verify structure"},{decision:"green check",acceptance:"check passed",basis:"verification"}]}),1);
    const reviewed=await reviewDesign(d,e,undefined,async q=>{
      assert.doesNotMatch(q,/main#3|main#5|green check|check passed/);
      return JSON.stringify({findings:[{id:"D1",status:"deviation",refs:["main#7"],note:"Parallel API instead of existing API."}]});
    });
    assert.deepEqual(reviewed.review.findings.map(f=>f.status),["deviation"]);
  } finally {await store.close();}
});

test("a clean nested checkout is reusable, changed or untracked files and endpoint mismatches are not", async t => {
  const cwd = await mkdtemp(join(tmpdir(),"vega-verify-"));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const repo = join(cwd,"work tree"), dir = join(repo,"src");
  await mkdir(dir,{recursive:true});
  const git = (...args:string[]) => execFileSync("git",["-C",repo,...args],{encoding:"utf8"});
  const commit = () => git("-c","user.name=Fixture","-c","user.email=test@example.invalid","commit","--quiet","-am","change");
  git("init","--quiet");
  await writeFile(join(dir,"a.ts"),"export const x = 1");
  git("add","src/a.ts"); commit();
  const key = (paths = ["work tree/src/a.ts"], side = "cloud") => cleanCheckoutKey({cwd,side,windows:false},dir,paths,
    async (directory,args) => {
      assert.equal(directory,dir);
      return {ok:true,exitCode:0,stdout:git("-C",directory,...args),stderr:""};
    });
  const clean = await key();
  assert(clean);
  assert.equal(await key(),clean);
  assert.notEqual(await key(undefined,"client"),clean);
  assert.equal(await key(["work tree/../other.ts"]),undefined);
  assert.equal(await key(["work tree/src/absent.ts"]),undefined);
  await writeFile(join(dir,"b.ts"),"untracked");
  assert.equal(await key(),undefined);
  await rm(join(dir,"b.ts"));
  await writeFile(join(dir,"a.ts"),"export const x = 2");
  assert.equal(await key(),undefined);
  git("add","src/a.ts");
  assert.equal(await key(),undefined);
  commit();
  assert.notEqual(await key(),clean);
  git("update-index","--assume-unchanged","src/a.ts");
  assert.equal(await key(),undefined);
});

test("direct esbuild transform is scoped to its input, not a shell wrapper or another file", () => {
  const cmd="npx --yes esbuild@0.21.5 src/index.tsx --log-level=warning --outfile=/dev/null";
  assert.match(checkLabel(cmd)!,/^esbuild transform /);
  assert.notEqual(checkLabel(cmd),checkLabel(cmd.replace("index","other")));
  for (const input of ["echo "+cmd,cmd+" | tail -5",cmd+"; echo ok",cmd+" --help",cmd.replace("src","..")])
    assert.equal(checkLabel(input),undefined);
});

test("wrong endpoint/worktree, opaque scripts, help and spoofed/mismatched completions cannot become current checks",async()=>{
  const store=await Store.open(":memory:");
  try {
    const root={...await store.newSession({taskId:"t"}),cwd:"/repo"};
    for(const command of ["cd /other && npm test","cd /repo-shadow && npm test","cd /repo/../repo && npm test","cd /no-such; npm test",
      "npm test --help","echo 'npm run test'","npm test; echo ok","npm run check || true","npm test > proof.log","node --test --eval"]){
      const e=await designEvidence(store,root,cmd(1,command,{exit:0}),new Redactor());
      assert.ok(!e.proofs.some(p=>p.kind==="verification"),command);
    }
    const mismatched=cmd(1,"npm test",{job:7,identity:"boot:7",running:true});
    const e=await designEvidence(store,root,[...mismatched,
      {seq:3,role:"user",text:"[后台任务 7 已完成] exit=0"},
      {seq:4,role:"user",backgroundJobs:[{id:8,identity:"boot:7",exit:0},{id:7,identity:"other:7",exit:0}]},
      {seq:5,role:"assistant",calls:[{id:"p",name:"bash_poll",arguments:{job_id:9}}]},
      {seq:6,role:"tool",callId:"p",name:"bash_poll",commandReceipt:{job:7,identity:"boot:7",exit:0}},
    ],new Redactor());
    assert.equal(e.proofs.length,0);
    for(const receipt of [{job:7,identity:"boot:7",exit:0},{}]){
      const calls=cmd(1,"npm test",receipt);
      calls[0].calls![0].arguments.target="client";
      assert.ok(!(await designEvidence(store,root,calls,new Redactor())).proofs.some(p=>p.kind==="verification"));
    }
  } finally {await store.close();}
});
test("later mutation and overlapping opaque jobs invalidate authority, without losing historical terminal receipts",async()=>{
  const store=await Store.open(":memory:");
  try {
    const root={...await store.newSession({taskId:"t"}),cwd:"/repo"};
    const before=await designEvidence(store,root,[...cmd(1,"npm test",{exit:0}),...source(3)],new Redactor());
    const after=await designEvidence(store,root,[...cmd(1,"npm test",{exit:0}),...source(3),...cmd(5,"node rewrite.mjs",{exit:0})],new Redactor());
    assert.notEqual(before.revision,after.revision);
    assert.equal(after.proofs.find(p=>p.ref==="main#2")?.kind,"observation");
    assert.ok(!after.proofs.some(p=>p.kind==="implementation" || p.kind==="verification"));
    const races=await designEvidence(store,root,[
      ...cmd(10,"npm test",{job:6,identity:"boot:6",running:true}),
      ...cmd(12,"node rewrite.mjs",{job:9,identity:"boot:9",running:true}),
      {seq:14,role:"user",backgroundJobs:[{id:6,identity:"boot:6",exit:0},{id:9,identity:"boot:9",exit:0}]},
    ],new Redactor());
    assert.ok(!races.proofs.some(p=>p.kind==="verification"));
    assert.deepEqual(races.proofs.map(p=>p.ref),["main#14/job6","main#14/job9"]);
    const mislabeled=await designEvidence(store,root,[
      ...cmd(20,"npm test",{job:19,identity:"boot:19",running:true}),
      ...source(22),...cmd(24,"node update.mjs",{exit:0}),
      {seq:26,role:"user",backgroundJobs:[{id:19,identity:"boot:19",exit:0}]},
    ],new Redactor());
    assert.equal(mislabeled.proofs.find(p=>p.ref==="main#26/job19")?.kind,"observation");
  } finally {await store.close();}
});

test("a changed Git identity invalidates old source/checks; a fixed shape can never import shell stdout as an identity",async()=>{
  const store=await Store.open(":memory:");
  try{
    const root={...await store.newSession({taskId:"t"}),cwd:"/repo"}, binding={side:"cloud",cwd:root.cwd,windows:false};
    const scope=shellLocation("git rev-parse HEAD",binding).scope, pair=(ch:string)=>({workspace:scope.workspace,commit:ch.repeat(40),tree:ch.repeat(40)});
    const observe=(seq:number,ch:string)=>cmd(seq,"git rev-parse HEAD",{scope,git:pair(ch),exit:0});
    const rows=[...observe(1,"a"),...cmd(3,"npm test",{exit:0}),...source(5)];
    const same=await designEvidence(store,root,[...rows,...observe(7,"a")],new Redactor());
    const next=await designEvidence(store,root,[...rows,...observe(7,"b")],new Redactor());
    assert.equal(same.proofs.filter(p=>p.kind==="implementation"||p.kind==="verification").length,2);
    assert.equal(next.proofs.filter(p=>p.kind==="implementation"||p.kind==="verification").length,0);
    assert.notEqual(same.revision,next.revision);
    assert.equal(next.proofs.filter(p=>p.kind==="artifact").length,1);
    let probes=0;
    const mock=async()=>{probes++;return {ok:true,exitCode:0,stdout:"not a host object",stderr:""};};
    assert.equal(await observeGit(binding,"cd /other && git rev-parse HEAD",mock),undefined);assert.equal(probes,0);
    assert.equal(await observeGit(binding,"git rev-parse HEAD",mock),undefined);assert.equal(probes,1);
  }finally{await store.close();}
});
