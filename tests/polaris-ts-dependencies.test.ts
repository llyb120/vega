import assert from "node:assert/strict";
import test from "node:test";
import { proveTsDependencies } from "../server/core/polaris-ts-dependencies";
import type { PolarisDependencyRequest } from "../server/core/polaris-dependency-contract";
const src=(...lines:string[])=>lines.join("\n");
const tRange=(text:string,needle:string)=>{const i=text.split("\n").findIndex(s=>s.includes(needle));assert.ok(i>=0,needle);return i+1;};
async function run(text:string,ranges:[number,number][],files:Record<string,string>={},patch:Partial<PolarisDependencyRequest>={}){
  const calls:string[]=[]; const file=patch.seed?.file??"src/main.ts";
  const result=await proveTsDependencies({task:"find dependency",seed:{file,text},ranges,catalog:[file,...Object.keys(files)],maxTargets:8,maxSourceBytes:64*1024,maxFiles:4,
    read:async path=>{calls.push(path);assert.ok(Object.hasOwn(files,path),"only admitted exact reads");return files[path]??null;},...patch});
  return {result,calls};
}
const worker="export function load() { return 1; }", imp='import {load} from "./worker";', main="function main() { return load(); }";
const target=(start:number,end=start,file="src/main.ts")=>({file,start,end});
test("same class private member, not wrong owner",async()=>{
  const text=src("class Other {","  load() { return 'WRONG'; }","}","class Engine {",
    "  async waitIdle(flag: boolean): Promise<void> {","    if (flag) { this.load(); }","  }","  private load() { return 'RIGHT'; }","}");
  const {result,calls}=await run(text,[[5,7]]);
  assert.deepEqual(result.targets,[target(8)]);assert.ok(result.suppressLocalNames.includes("load"));assert.deepEqual(calls,[]);
});
test("only complete caller; clipped qualified call cannot fall back",async()=>{
  const text=src("class Engine {","  waitIdle() {","    this.load();","  }","  load() { return 1; }","}");
  const {result,calls}=await run(text,[[3,3]]);
  assert.deepEqual(result.targets,[]);assert.ok(result.suppressLocalNames.includes("load"));assert.deepEqual(calls,[]);
  assert.deepEqual((await run(text,[[2,2],[3,4]])).result.targets,[target(5)]);
});
test("two selected owners remain distinct",async()=>{
  const text=src("class One {","  entry() { this.load(); }","  load() { return 1; }","}","class Two {","  entry() { this.load(); }","  load() { return 2; }","}");
  assert.deepEqual((await run(text,[[2,2],[6,6]])).result.targets,[target(3),target(7)]);
});
test("inheritance, decorators, receiver, constructor, static, overload, nested and dynamic calls fail closed",async()=>{
  for(const text of [
    src("class Engine extends Base {","  entry() { this.load(); }","  load() { return 1; }","}"),
    src("@decorator()","class Engine {","  entry() { this.load(); }","  load() { return 1; }","}"),
    src("class Engine {","  @decorate()","  entry() { this.load(); }","  load() { return 1; }","}"),
    src("class Engine {","  entry(this: Other) { this.load(); }","  load() { return 1; }","}"),
    src("class Engine {","  constructor() { this.load(); }","  load() { return 1; }","}"),
    src("class Engine {","  static entry() { this.load(); }","  load() { return 1; }","}"),
    src("class Engine {","  entry() { this.load(); }","  override load() { return 1; }","}"),
    src("class Engine {","  entry() { this.load(); }","  load(x:string): void;","  load() { return 1; }","}"),
    src("class Engine {","  entry() { function nested() { this.load(); } }","  load() { return 1; }","}"),
    src("class Engine {","  entry() { const f = () => this.load(); }","  load() { return 1; }","}"),
    src("class Engine {","  entry() { this[method](); this.load(); }","  load() { return 1; }","}"),
    src("class Engine {","  entry() { this.load = other; this.load(); }","  load() { return 1; }","}"),
  ]){const n=tRange(text,text.includes("constructor()")?"constructor()":"entry(");assert.deepEqual((await run(text,[[n,n]])).result.targets,[],text);}
});
test("unqualified identifier does not resolve to an instance member",async()=>{
  const text=src("class Engine {","  entry() { load(); }","  load() { return 1; }","}");
  const {result}=await run(text,[[2,2]]);assert.deepEqual(result.targets,[]);assert.ok(result.suppressLocalNames.includes("load"));
});
test("qualified, block-shadowed and nested-arrow occurrences do not eat later true named import",async()=>{
  const text=src('import { load as loadConfig } from "./worker";',"class Wrong {","  loadConfig() { return 'WRONG'; }","}","function main() {","  other.loadConfig();","  if (ok) { const loadConfig = local; loadConfig(); }","  const f = (loadConfig: any) => loadConfig();","  return loadConfig();","}");
  const {result,calls}=await run(text,[[5,10]],{"src/worker.ts":src("export function load() {","  return 'RIGHT';","}")});
  assert.deepEqual(calls,["src/worker.ts"]);assert.deepEqual(result.targets,[target(1,3,"src/worker.ts")]);assert.ok(result.suppressLocalNames.includes("loadConfig"));
});
test("shadow-only references never read import; outer unshadowed call succeeds",async()=>{
  for(const body of ["function main(load: () => number) { return load(); }","function main() { const load = local; return load(); }",
    "function main() { const later = (load: any) => load(); }","function main() { if (ok) { const load = local; load(); } }"]){
    const {result,calls}=await run(src(imp,body),[[2,2]],{"src/worker.ts":worker});
    assert.deepEqual(calls,[],body);assert.deepEqual(result.targets,[],body);assert.ok(result.suppressLocalNames.includes("load"),body);
  }
  const text=src(imp,"function main() {","  if (ok) { const load = local; load(); }","  return load();","}");
  assert.deepEqual((await run(text,[[2,5]],{"src/worker.ts":worker})).result.targets,[target(1,1,"src/worker.ts")]);
});
test("exact admitted relative import; no ambiguous/outside-root reads",async()=>{
  for(const [spec,files,patch] of [
    ["./worker",{"src/worker.ts":worker,"src/worker.js":worker},{}],["./worker",{"src/worker.ts":worker,"src/worker/index.ts":worker},{}],
    ["../../escape",{"escape.ts":worker},{}],["./worker",{"src/worker.ts":worker},{catalogComplete:false}],["package",{"src/worker.ts":worker},{}],
    ["./worker",{"src/worker.ts":worker},{catalog:["src/main.ts"]}],["./worker",{"src/worker.ts":worker,"src/worker.tsx":"export function load(){ return <div/>; }"},{}]
  ] as [string,Record<string,string>,Partial<PolarisDependencyRequest>][]){
    const {result,calls}=await run(src('import {load} from "'+spec+'";',main),[[2,2]],files,patch);
    assert.deepEqual(calls,[],spec);assert.deepEqual(result.targets,[],spec);assert.ok(result.suppressLocalNames.includes("load"),spec);
  }
  const {result,calls}=await run(src('import {load} from "../shared/worker";',main),[[2,2]],{"shared/worker.ts":worker});
  assert.deepEqual(calls,["shared/worker.ts"]);assert.deepEqual(result.targets,[target(1,1,"shared/worker.ts")]);
});
test("default, namespace, type-only, overloaded declarations never guess",async()=>{
  for(const decl of ['import load from "./worker";','import * as load from "./worker";','import type {load} from "./worker";']){
    const text=src(decl,"class Wrong {","  load() { return 9; }","}",main);
    const {result,calls}=await run(text,[[5,5]],{"src/worker.ts":worker});
    assert.deepEqual(calls,[]);assert.deepEqual(result.targets,[]);assert.ok(result.suppressLocalNames.includes("load"));
  }
  const {result,calls}=await run(src(imp,main),[[2,2]],{"src/worker.ts":src("export function load(a:string): void;",worker)});
  assert.deepEqual(calls,["src/worker.ts"]);assert.deepEqual(result.targets,[]);assert.ok(result.suppressLocalNames.includes("load"));
});
test("legacy ordinary helper remains; unqualified const not suppressed",async()=>{
  const text=src("export function computeMain() {","  return helperNormalize() + ordinaryValue;","}","function helperNormalize() {","  return 1;","}","export const ordinaryValue = 2;");
  const {result}=await run(text,[[1,3]]);
  assert.deepEqual(result.targets,[target(4,6)]);assert.ok(result.suppressLocalNames.includes("helperNormalize"));assert.ok(!result.suppressLocalNames.includes("ordinaryValue"));
});
test("one-hop, dedup, file and byte budgets",async()=>{
  const text=src('import {first, second} from "./a";','import {third} from "./b";',"function main() {","  first(); first(); second(); third();","}");
  const a=src("export function first() { return nested(); }","export function second() { return 2; }",'import {nested} from "./nested";'),b="export function third() { return 3; }";
  const files={"src/a.ts":a,"src/b.ts":b,"src/nested.ts":"export function nested() { return 4; }"};
  const normal=await run(text,[[3,5]],files);assert.deepEqual(normal.calls,["src/a.ts","src/b.ts"]);assert.equal(normal.result.targets.length,3);
  const limited=await run(text,[[3,5]],files,{maxTargets:1,maxFiles:1});assert.deepEqual(limited.calls,["src/a.ts"]);assert.equal(limited.result.targets.length,1);
  const byteLimit=await run(text,[[3,5]],files,{maxSourceBytes:Buffer.byteLength(a)-1});assert.deepEqual(byteLimit.calls,["src/a.ts"]);assert.deepEqual(byteLimit.result.targets,[]);
  assert.deepEqual((await run(text,[[3,5]],files,{maxFiles:1,read:async()=>null})).result.targets,[]);
});
test("unsupported TSX and direct eval cannot prove",async()=>{
  assert.deepEqual((await run(src(imp,"function main() { eval(code); return load(); }"),[[2,2]],{"src/worker.ts":worker})).result.targets,[]);
  const jsx=src("class Engine {","  entry() { return <Panel onClick={()=>this.load()}/>; }","  load() {return 1;}","}");
  const {result,calls}=await run(jsx,[[2,2]],{},{seed:{file:"src/main.tsx",text:jsx}});
  assert.deepEqual(calls,[]);assert.deepEqual(result.targets,[]);assert.ok(result.suppressLocalNames.includes("load"));
});
test("computed, optional, escaped receiver cannot fabricate fallback",async()=>{
  for(const call of ['this["load"]();','this[load]();','other["load"]();','this?.load();','this.load?.();','load?.();','this.#load();']){
    const text=src("class Engine {","  entry() { "+call+" }","  load() { return 1; }","}");
    const {result}=await run(text,[[2,2]]);assert.deepEqual(result.targets,[],call);assert.ok(result.suppressLocalNames.includes("load"),call);
  }
});
test("decorator argument braces, computed owner, inline duplicates ambiguous",async()=>{
  for(const text of [
    src("@decorator({ enabled: true })","class Engine {","  entry() { this.load(); }","  load() { return 1; }","}"),
    src("class Engine {","  entry() { this.load(); }","  @cover({ enabled: true })","  load() { return 1; }","}"),
    src("class Engine {","  [someName]() {}","  entry() { this.load(); }","  load() { return 1; }","}"),
    src("class Engine {","  other() {} load() {}","  entry() { this.load(); }","  load() { return 1; }","}"),
  ]){const n=tRange(text,"entry()");assert.deepEqual((await run(text,[[n,n]])).result.targets,[],text);}
});
test("oversized scope never reads; long repeated identifier scan not quadratic",async()=>{
  const large=src(imp,"function main() {","/*"+"x".repeat(66000)+"*/","return load();","}");
  const t=performance.now();const {result,calls}=await run(large,[[2,5]],{"src/worker.ts":worker});
  assert.deepEqual(calls,[]);assert.deepEqual(result.targets,[]);assert.ok(performance.now()-t<5000);
});
test("immutable exported const expression arrow exact definition, not a transitive call",async()=>{
  const text=src('import { partialDigest as digest } from "./partial-delivery";',"function resolveCompletionReport() {","  other.digest();","  return digest(value);","}");
  const w='export const partialDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");';
  const {result,calls}=await run(text,[[2,5]],{"src/partial-delivery.ts":w});
  assert.deepEqual(calls,["src/partial-delivery.ts"]);assert.deepEqual(result.targets,[target(1,1,"src/partial-delivery.ts")]);
  for(const invalid of [
    "export let partialDigest = (value: unknown) => value;","export const partialDigest = (value: unknown) => { return value; };",
    "export const partialDigest = (value: unknown) => (v: unknown) => v;","export const partialDigest = (value: unknown) => value; partialDigest = other;",
    "export const partialDigest = (value: unknown) => eval(value);","export const partialDigest = ({value}: any) => value;",
    "const partialDigest = (value: unknown) => value;",
  ])assert.deepEqual((await run(text,[[2,5]],{"src/partial-delivery.ts":invalid})).result.targets,[],invalid);
});
test("template division and regex opaque; nested promise callback does not hide proven direct methods",async()=>{
  const bt=String.fromCharCode(96),interp=String.fromCharCode(36);
  const text=src("const fmt = (ms: number) => "+bt+interp+"{Math.floor(ms / 60_000)} 分钟前"+bt+";",
    'const fmt2 = (s: string) => '+bt+interp+'{s.replace(/\\{x\\}/g, "")}'+bt+';',
    "class Engine {","  isDraining() { return true; }","  private async flushPendingPersistence() { return; }",
    "  async waitIdle(): Promise<boolean> {","    if (this.isDraining()) await this.flushPendingPersistence();",
    "    const drained = await new Promise<boolean>((resolve) => {","      resolve(true);","    });",
    "    if (drained && this.isDraining()) await this.flushPendingPersistence();","    return drained;","  }","}");
  const {result,calls}=await run(text,[[6,13]]);
  assert.deepEqual(calls,[]);assert.deepEqual(result.targets,[target(4),target(5)]);assert.ok(result.suppressLocalNames.includes("resolve"));
});


test("inline computed or quoted class member and explicitly reassigned function fail closed",async()=>{
  for(const declaration of ['[name]() {}','"load"() {}','get [name]() {}','static [name]() {}']){
    const text=src("class Engine { "+declaration,"  entry() { this.load(); }","  load() { return 1; }","}");
    const {result}=await run(text,[[2,2]]);assert.deepEqual(result.targets,[],declaration);
  }
  const text=src(imp,main), source=src(worker,"load = anotherFunction;");
  assert.deepEqual((await run(text,[[2,2]],{"src/worker.ts":source})).result.targets,[]);
});
