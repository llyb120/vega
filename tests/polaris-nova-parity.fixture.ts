import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import {dirname,join,relative,resolve} from "node:path";
import {performance} from "node:perf_hooks";
import {readPolarisSource} from "../shared/polaris-source.mjs";
import type {CloudRuntime} from "../server/core/cloud";
import type {runPolaris} from "../server/core/polaris";
export type Case={name:string;files:Record<string,string>;task:string;select:any[];compact?:boolean};
const filler=(n:number)=>Array.from({length:n},(_,i)=>`// filler ${i}`).join("\n");
export const namedSymbols=Array.from({length:8},(_,i)=>`route_case_${i+1}`);
export const CASES:Case[]=[
  {name:"architecture",files:{"src/router.ts":filler(390)+"\nexport function routerImplementation() {\n  return 'ARCH_IMPL_NONCE';\n}\n"},task:"architecture overview of src/router.ts major implementation",select:[{file:"src/router.ts",full:true}]},
  {name:"architecture prefixes",files:{"src/router.ts":filler(390)+"\nexport function routerImplementation() {\n  return 'ARCH_IMPL_NONCE';\n}\n","src/provider.ts":filler(380)+"\nexport function providerImplementation() {\n  return 'PROVIDER_IMPL_NONCE';\n}\n"},task:"architecture overview of src/router.ts and src/provider.ts major implementation",select:[{file:"src/router.ts",start:1,end:250},{file:"src/provider.ts",start:1,end:250}]},
  {name:"architecture diversity",files:Object.fromEntries(Array.from({length:8},(_,i)=>[
    `src/layer${i}.ts`,filler(380)+`\nexport function handleLayer${i}() {\n  return runLayer${i}();\n}\nfunction runLayer${i}() {\n  return scheduleLayer${i}();\n}\nfunction scheduleLayer${i}() {\n  return "LAYER_${i}_IMPLEMENTATION";\n}\n`
  ])),task:"architecture overview, entry and scheduler implementation",select:Array.from({length:8},(_,i)=>({file:`src/layer${i}.ts`,start:1,end:250}))},
  {name:"explicit tiny ranges",files:{"src/a.ts":filler(380)+"\nexport function lateA(){ return 'NOT_A_REQUESTED_RANGE'; }\n","src/b.ts":filler(380)+"\nexport function lateB(){ return 'NOT_A_REQUESTED_RANGE'; }\n"},task:"architecture overview, only these exact ranges",select:[{file:"src/a.ts",start:1,end:5},{file:"src/b.ts",start:1,end:5}]},
  {name:"location body cap",files:{"src/design.ts":`export function implementationDesign() {\n${filler(210)}\n return "BODY_ONLY_AT_END";\n}\n`},task:"在 src/design.ts 定位 implementationDesign 的定义位置",select:[{file:"src/design.ts",start:1,end:1}]},
  {name:"ts owner",files:{"src/engine.ts":`class Other {
  load() {
    return 'OWNER_WRONG_NONCE';
  }
}
${filler(30)}
class Engine {
  waitIdle() {
    return this.load();
  }
${filler(30)}
  load() {
    return 'OWNER_RIGHT_NONCE';
  }
}
`},task:"inspect the selected entry flow",select:[{file:"src/engine.ts",symbols:["waitIdle"]}],compact:true},
  {name:"ts import",files:{"src/entry.ts":"import { localHelper as normalize } from './helper';\nexport function entry() {\n  return normalize();\n}\n","src/helper.ts":"export function localHelper() {\n  return 'TS_IMPORT_NONCE';\n}\n","other/helper.ts":"export function localHelper() { return 'TS_FOREIGN_NONCE'; }\n"},task:"inspect selected entry flow",select:[{file:"src/entry.ts",symbols:["entry"]}],compact:true},
  {name:"go import",files:{"go.mod":"module synthetic.local/repo\n\ngo 1.24\n","main.go":"package main\nimport \"synthetic.local/repo/helper\"\nfunc Entry() string {\n return helper.Resolve()\n}\n","helper/impl.go":"package helper\nfunc Resolve() string {\n return \"GO_HELPER_NONCE\"\n}\n"},task:"inspect the selected Go entry flow",select:[{file:"main.go",symbols:["Entry"]}],compact:true},
  {name:"go platform",files:{"main.go":"package main\nfunc Entry() string {\n return Resolve()\n}\n","impl_linux.go":"package main\nfunc Resolve() string {\n return \"LINUX_NONCE\"\n}\n","impl_windows.go":"package main\nfunc Resolve() string {\n return \"WINDOWS_NONCE\"\n}\n"},task:"inspect selected entry flow GOOS=linux GOARCH=amd64 CGO_ENABLED=0",select:[{file:"main.go",symbols:["Entry"]}],compact:true},
  {name:"named overflow",files:{"src/handlers.ts":namedSymbols.map((n,i)=>`export function ${n}() {\n  return ${i};\n}\n`).join("\n")},task:"review implementation and dependencies of "+namedSymbols.join(", ")+" in src/handlers.ts",select:[{file:"src/handlers.ts",symbols:[namedSymbols[0]]}]},
  {name:"overlap",files:{"src/entry.ts":`export function entry() {
  return helperWork();
}
${filler(20)}
export function helperWork() {
  const a = 'OVERLAP_ONCE_NONCE';
  const b = 7;
  const c = 19;
  return a + b + c + 'HELPER_TAIL_NONCE';
}
`},task:"review the selected entry flow",select:[{file:"src/entry.ts",start:1,end:3},{file:"src/entry.ts",start:24,end:26}],compact:true},
  {name:"ordinary helper",files:{"src/main.ts":`export function helperNormalize(v: number) {
  return Math.max(0, v); // SIMPLE_HELPER_NONCE
}
${filler(20)}
export function computeMain(x: number) {
  return helperNormalize(x) * 2;
}
`,"src/unrelated.ts":"export function unrelated() { return 'UNRELATED_NONCE'; }\n"},task:"inspect calculation behavior",select:[{file:"src/main.ts",symbols:["computeMain"]}],compact:true},
  {name:"ambiguous go",files:{"go.mod":"module synthetic.local/repo\n","main.go":"package main\nimport \"external.invalid/helper\"\nfunc Entry() string {\n return helper.Resolve()\n}\n","helper/impl.go":"package helper\nfunc Resolve() string {\n return \"GO_WRONG_NONCE\"\n}\n"},task:"inspect the selected Go entry flow",select:[{file:"main.go",symbols:["Entry"]}],compact:true},
];
export async function runCase(run:typeof runPolaris,c:Case,existingRoot?:string){
  const root=existingRoot||await fs.mkdtemp(join(tmpdir(),"vega-polaris-parity-"));
  const posts:{text:string,inputBytes:number}[]=[];const reads:{file:string,bytes:number}[]=[];let scans=0;
  const scope=(f:string)=>{const rel=relative(root,resolve(f));assert(rel===""||(!rel.startsWith("..")&&!rel.startsWith("/")),"fixture read outside admitted root");return rel.replaceAll("\\","/");};
  const cloud={readPolarisSource:async(r:string,f:string,b:number,k:any)=>{scope(r);const file=scope(f);const out=await readPolarisSource(r,f,b,k);if(out.data)reads.push({file,bytes:out.data.length});return out;},fs:{...fs,stat:async(f:string)=>{scope(f);return fs.stat(f);},lstat:async(f:string)=>{scope(f);return fs.lstat(f);},realpath:async(f:string)=>{scope(f);return fs.realpath(f);},readFile:async(f:string)=>{const file=scope(f);const data=await fs.readFile(f);reads.push({file,bytes:data.length});return data;}},launch:(command:string,args:string[],cwd:string)=>{scope(cwd);scans++;return {command,args,cwd};}} as unknown as CloudRuntime;
  const model:any={provider:"synthetic",id:"selector",selection:"synthetic/selector",api:"openai-completions",options:{},limit:{context:128000,output:4096},modalities:{input:["text"]}};
  const config:any={scenes:{lightweight:["synthetic/selector"]},provider:{synthetic:{api:"openai-completions",models:{selector:{options:{},limit:{context:128000,output:4096}}}}}};
  try{
    if(!existingRoot)for(const [file,body] of Object.entries(c.files)){const f=join(root,file);scope(f);await fs.mkdir(dirname(f),{recursive:true});await fs.writeFile(f,body);}
    const engine:any={catalog:{resolve:async()=>model},providers:{chat:async(_m:any,sys:string,msgs:any[])=>{posts.push({text:msgs.map(x=>x.text||"").join("\n"),inputBytes:Buffer.byteLength(JSON.stringify({system:sys,messages:msgs}))});return {role:"assistant",text:JSON.stringify({select:c.select,brief:"synthetic fixed selector",done:true})};}}};
    const start=performance.now();const out=await run({engine,config,currentModel:model,cwd:root,root,task:c.task,signal:new AbortController().signal,compact:!!c.compact,cloud});const content=out.content as string;
    return {name:c.name,content,files:(out.files as string[]).map(scope),rows:(posts[0]?.text||"").split("\n").filter(l=>/^\[#\d+\]/.test(l)),posts:posts.length,scans,reads,readBytes:reads.reduce((a,b)=>a+b.bytes,0),inputBytes:posts.reduce((a,b)=>a+b.inputBytes,0),outputBytes:Buffer.byteLength(content),elapsedMs:performance.now()-start,modelRequests:out.modelRequests};
  }finally{if(!existingRoot)await fs.rm(root,{recursive:true,force:true});}
}
export function metrics(r:Awaited<ReturnType<typeof runCase>>){const {content,rows,...metrics}=r;return {...metrics,candidateRows:rows.length};}
