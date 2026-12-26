import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createServer } from "vite";
import vue from "@vitejs/plugin-vue";
import { causalDisplay } from "../web/src/host-causal-display.js";
import { hostProofDisplay } from "../web/src/host-proof-display.js";
import { hostCoverageDisplay, hostDeliveryIssues } from "../web/src/host-coverage-display.js";
import { browserFixtureResult } from "./browser-fixture-result";

test("causal display never manufactures an edge from order, missing or ambiguous endpoint or another source",()=>{
  const idx = {version:1,completeness:"recorded_subset",total:null,omitted:null,events:[
    {id:"1",label:"Later observation",source:"main",sourceGroup:"a",order:3,kind:"observation",state:"observed_at",relation:"read_after_write",after:{id:"0"}},
    {id:"0",label:"Earlier action",source:"main",sourceGroup:"a",order:1,kind:"action",state:"invalidated",invalidatedBy:{id:"1"}},
    {id:"2",label:"Capped target",source:"main",sourceGroup:"a",order:4,kind:"observation",state:"unknown",relation:"job_completed",after:{id:"absent"}},
    {id:"3",label:"Cross-source",source:"expert",sourceGroup:"b",order:5,kind:"observation",state:"unknown",relation:"same_tab_observed_later",after:{id:"0"}},
    {id:"4",label:"Uncertain relation",source:"main",sourceGroup:"a",order:6,kind:"unknown",state:"unknown",relation:"unrecognized",after:{id:"0"}},
    {id:"5",label:"No recorded relation",source:"expert",sourceGroup:"b",order:6,kind:"process",state:"failure"},
    {id:"d",label:"Ambiguous A",source:"main",sourceGroup:"a",order:7,kind:"action",state:"observed_at"},
    {id:"d",label:"Ambiguous B",source:"main",sourceGroup:"a",order:8,kind:"action",state:"observed_at"},
    {id:"6",label:"Ambiguous target",source:"main",sourceGroup:"a",order:9,kind:"observation",state:"unknown",relation:"read_after_write",after:{id:"d"}},
    {id:"7",label:"Wrong chronology",source:"main",sourceGroup:"a",order:0,kind:"observation",state:"unknown",relation:"read_after_write",after:{id:"0"}},
  ]};
  const display=causalDisplay(idx)!;
  assert.equal(display.total,null);assert.equal(display.omitted,null);
  const event=(label:string)=>display.groups.flatMap(g=>g.events).find(e=>e.label===label)!;
  assert.equal(event("Later observation").edges[0].target?.label,"Earlier action");
  assert.equal(event("Earlier action").edges[0].target?.label,"Later observation");
  for(const name of ["Capped target","Cross-source","Uncertain relation","Ambiguous target","Wrong chronology"])
    assert.equal(event(name).edges[0].target,null,name);
  assert.deepEqual(event("No recorded relation").edges,[]);
  assert.equal(display.retained,idx.events.length);
  assert.equal(causalDisplay(undefined),null);
  assert.equal(causalDisplay({...idx,version:2}),null);
});

test("requirement metrics use only the independently frozen numerator and known denominator, never execution receipts or old facts",()=>{
  const states={pending:0,observed:1,condition_met:1,failed:1,unknown:1,waived:0,not_disclosed:1};
  const snapshot={kind:"host_checked",semantic:"not_performed",factsVersion:1,scope:"registered",requiredCount:5,
    counts:states,facts:[
      {id:"req-1",requirementId:"r1",label:"deterministic check",state:"condition_met",evidenceState:"linked",requirementSource:"user_explicit"},
      {id:"req-2",requirementId:"r2",label:"explicit bounded negative",state:"not_disclosed",evidenceState:"linked",requirementSource:"model_registered"},
      {id:"req-3",requirementId:"r3",label:"unknown after investigation",state:"unknown",investigated:true,evidenceState:"unconfirmed"},
      {id:"tool-fail",label:"tool returned error",state:"failed"},
      {id:"legacy-tool",label:"ambiguous legacy fact",state:"unknown",proofRef:"raw"},
      ...Array.from({length:30},(_,i)=>({id:"tool-"+i,label:"tool returned",state:"observed"}))
    ],omittedCount:8,coverage:{version:1,denominator:5,evidenceCount:3,programVerifiedCount:1,investigatedCount:4,notDisclosedCount:1}};
  const display=hostCoverageDisplay(snapshot)!;
  assert.equal(display.coverage.percent,60);
  assert.equal(display.coverage.fraction,"3 / 5");
  assert.equal(display.verified.percent,20);
  assert.equal(display.investigationCount,4);
  assert.equal(display.notDisclosedCount,1);
  assert.equal(display.requirements.length,3);
  assert.equal(display.execution.length,32);
  assert.equal(display.requirements[0].sourceLabel,"用户明确要求");
  assert.equal(display.requirements[1].stateLabel,"明确未公开");
  assert.equal(display.execution[0].stateLabel,"操作失败 / 未完成");
  assert.equal(display.stateCounts.find(x=>x.state==="failed")?.count,1);
  assert.equal(display.omitted,8);
  for(const input of [
    {...snapshot,scope:"unknown"},
    {...snapshot,coverage:undefined}, // a historical snapshot does not support reconstruction
    {...snapshot,requiredCount:0,coverage:{...snapshot.coverage,denominator:0}},
    {...snapshot,coverage:{...snapshot.coverage,denominator:4}},
    {...snapshot,coverage:{...snapshot.coverage,evidenceCount:6,programVerifiedCount:-1}},
    {...snapshot,coverage:{...snapshot.coverage,evidenceCount:3,programVerifiedCount:4}},
    {...snapshot,coverage:{...snapshot.coverage,evidenceCount:5,investigatedCount:4}},
    {...snapshot,coverage:{...snapshot.coverage,investigatedCount:6}},
    {...snapshot,coverage:{...snapshot.coverage,notDisclosedCount:3}},
  ]){
    const safe=hostCoverageDisplay(input)!;
    assert.equal(safe.coverage.percent,null);assert.equal(safe.verified.percent,null);
  }
  const exact=hostCoverageDisplay({...snapshot,scope:"closed",requiredCount:1_000,
    coverage:{...snapshot.coverage,denominator:1_000,evidenceCount:999,programVerifiedCount:999,investigatedCount:1_000,notDisclosedCount:0}})!;
  assert.equal(exact.coverage.percent,99.9);assert.equal(exact.verified.percent,99.9);
  const complete=hostCoverageDisplay({...snapshot,scope:"closed",requiredCount:1_000,
    coverage:{...snapshot.coverage,denominator:1_000,evidenceCount:1_000,programVerifiedCount:1_000,investigatedCount:1_000,notDisclosedCount:0}})!;
  assert.equal(complete.coverage.percent,100);assert.equal(complete.verified.percent,100);
  const malformed=hostCoverageDisplay({...snapshot,coverage:{...snapshot.coverage,programVerifiedCount:5,evidenceCount:4}})!;
  assert.equal(malformed.metricsInvalid,true);
  assert.equal(malformed.investigationCount,null);assert.equal(malformed.notDisclosedCount,null);
  const citations={...snapshot,coverage:{...snapshot.coverage,evidenceCount:1,programVerifiedCount:1,
    investigatedCount:4,notDisclosedCount:2,sourceAssociationCount:4,toolOutputAssociationCount:3}};
  const newDisplay=hostCoverageDisplay(citations)!;
  assert.equal(newDisplay.associationMetrics,true);
  assert.equal(newDisplay.coverage.percent,20);assert.equal(newDisplay.verified.percent,20);
  assert.equal(newDisplay.sourceAssociationCount,4);assert.equal(newDisplay.toolOutputAssociationCount,3);
  assert.equal(newDisplay.notDisclosedCount,2); // a native negative is not a mechanical condition check
  assert.equal(newDisplay.coverage.suffix,"程序可对应结果");
  for(const coverage of [
    {...citations.coverage,sourceAssociationCount:0},
    {...citations.coverage,sourceAssociationCount:5},
    {...citations.coverage,toolOutputAssociationCount:5},
    {...citations.coverage,sourceAssociationCount:undefined},
    {...citations.coverage,toolOutputAssociationCount:undefined},
    {...citations.coverage,notDisclosedCount:5},
  ]){
    const d=hostCoverageDisplay({...citations,coverage})!;
    assert.equal(d.metricsInvalid,true);
    assert.equal(d.sourceAssociationCount,null);assert.equal(d.toolOutputAssociationCount,null);
    assert.equal(d.coverage.percent,null);
  }
  assert.equal(display.associationMetrics,false);
  assert.equal(display.sourceAssociationCount,null);
  assert.equal(hostCoverageDisplay(undefined),null);
});

test("concrete unresolved issues are exact frozen named requirements, not tools or inferred omitted counts",()=>{
  const all=Array.from({length:40},(_,i)=>({id:"r"+i,label:"Named requirement "+i,state:i===0?"not_disclosed":"unknown",reason:i===0?"source_not_disclosed":"invalidated"}));
  const compact={total:40,items:all.slice(0,8),omitted:32,unnamedCount:2};
  const acceptance={factsVersion:1,semantic:"not_performed",coverage:{issues:compact},facts:[
    {id:"tool",label:"Tool failed",state:"failed"},
    {id:"r",requirementId:"legacy",label:"Old named requirement",state:"failed"},
    {id:"pass",requirementId:"resolved",label:"Resolved",state:"observed",evidenceState:"linked"},
  ]};
  assert.equal(hostDeliveryIssues(acceptance)!.items.length,8);
  assert.equal(hostDeliveryIssues(acceptance)!.omitted,32);
  const exact=hostDeliveryIssues(acceptance,{...compact,items:all,omitted:0})!;
  assert.equal(exact.items.length,40);assert.equal(exact.exact,true);assert.equal(exact.items[39].reasonLabel,"此前记录不能确认最新状态");
  assert.equal(exact.unnamedCount,2);
  const explicitlyOmitted=hostDeliveryIssues(acceptance,{...compact,items:all.slice(0,31),omitted:9})!;
  assert.equal(explicitlyOmitted.exact,true);assert.equal(explicitlyOmitted.omitted,9);
  const wrongReason=hostDeliveryIssues(acceptance,{...compact,items:all.map((x,i)=>i?x:{...x,reason:"missing_result"}),omitted:0})!;
  assert.equal(wrongReason.exact,false);assert.equal(wrongReason.items.length,8);
  assert.equal(hostDeliveryIssues(acceptance,{...compact,items:all.map((x,i)=>i?x:{...x,label:"WRONG VERSION"}),omitted:0})!.items.length,8);
  const legacy=hostDeliveryIssues({...acceptance,coverage:undefined})!;
  assert.equal(legacy.total,null);assert.deepEqual(legacy.items.map(x=>x.label),["Old named requirement"]);
  assert.equal(hostDeliveryIssues({...acceptance,coverage:undefined,facts:[acceptance.facts[0]]}),null);
  assert.equal(hostDeliveryIssues({...acceptance,coverage:{issues:{total:0,items:[],omitted:0}},facts:acceptance.facts})!.items.length,0);
});

test("readable proof keeps exact named evidence and explicit relations together without deducing results from labels or order",()=>{
  const acceptance={factsVersion:1,semantic:"not_performed",scope:"registered",requiredCount:4,
    facts:[
      {id:"price",requirementId:"r-price",label:"月付价格",state:"observed",evidenceState:"linked",proofRef:"same"},
      {id:"promo",requirementId:"r-promo",label:"促销价格",state:"observed",evidenceState:"linked",proofRef:"same"},
      {id:"unknown",requirementId:"r-unknown",label:"实际限额",state:"unknown",evidenceState:"unconfirmed",proofRef:"unknown-ref"},
      {id:"closed",requirementId:"r-closed",label:"未公布窗口",state:"not_disclosed",evidenceState:"linked",proofRef:"closed-ref"},
      {id:"tool",label:"not a business requirement",state:"failed",proofRef:"other"},
    ]};
  const display=hostCoverageDisplay(acceptance)!;
  const sources=[
    {factId:"price",source:"main",label:"公开资料",evidenceText:"基础款月付8元",hasExcerpt:true,citationState:"native_observation"},
    {factId:"promo",source:"main",label:"公开资料",evidenceText:"基础款月付8元",hasExcerpt:true},
    {factId:"r-unknown",source:"main",evidenceText:"伪装匹配的需求 ID"},
    {factId:"unknown",source:"expert",evidenceText:"未确认值不能成为证明"},
    {factId:"closed",source:"expert",evidenceText:"来源明确未公开窗口",citationState:"native_observation",notDisclosed:true},
    {factId:"missing",source:"main",evidenceText:"没有相应冻结事实"},
  ];
  const idx={version:1,completeness:"bounded",total:5,omitted:0,events:[
    {id:"edit",label:"修改文件",source:"main",sourceGroup:"main",order:1,kind:"action",state:"observed_at"},
    {id:"run",label:"发起检查",source:"main",sourceGroup:"main",order:2,kind:"process",state:"observed_at",relation:"check_launched_after_edit",after:{id:"edit"},proofRef:"same",processResult:{kind:"exit",code:0}},
    {id:"read",label:"观察",source:"expert",sourceGroup:"other",order:2,kind:"observation",state:"observed_at",relation:"read_after_write",after:{id:"edit"},proofRef:"unknown-ref"},
    {id:"lost",label:"检查",source:"main",sourceGroup:"main",order:3,kind:"process",state:"unknown",relation:"job_completed",after:{unavailable:true}},
    {id:"plain",label:"仅是后续操作",source:"main",sourceGroup:"main",order:4,kind:"action",state:"observed_at"},
  ]};
  const claims=[
    {factId:"price",text:"基础款月付8元",citationState:"native_observation"},
    {factId:"unknown",text:"报告估算限额为100",citationState:"unlinked"},
    {factId:"r-promo",text:"不能用需求ID冒充事实ID",citationState:"native_observation"},
    {factId:"missing",text:"不能展示不存在的陈述",citationState:"unlinked"},
  ];
  const v=hostProofDisplay(display,null,idx,sources,claims);
  assert.equal(v.cards.length,3);
  assert.equal(v.cards[0].claimLinked,true);
  assert.equal(v.cards[0].quoteIsClaim,true);
  assert.equal(v.cards[0].claimText,"基础款月付8元");
  assert.equal(v.cards[1].claimText,undefined);
  assert.equal(v.cards[2].id,"closed");
  for(const citationState of ["native_observation","tool_output"]){
    const mixed=hostProofDisplay(display,null,idx,[{factId:"closed",source:"expert",citationState,evidenceText:"Independent estimate"}],[]);
    const card=mixed.cards.find(x=>x.id==="closed");
    assert.equal(card?.badge,citationState==="tool_output"?"引用工具输出":"有原始记录","a requirement-level issue cannot be attributed to a different selected receipt");
  }
  assert.equal(v.cards[0].evidence,"基础款月付8元");
  assert.equal(v.cards[0].evidenceQuote,true);
  assert.equal(v.cards[1].evidenceQuote,false);
  assert.match(v.cards[1].evidence,/同一条已列依据/);
  assert.equal(v.cards[0].relationCount,1);
  assert.match(v.relations[0].limit,/不等于验证通过/);
  assert.equal(v.cards[1].relationCount,1);
  assert.deepEqual(v.relations[0].requirements,["月付价格","促销价格"]);
  assert.deepEqual(v.relations[0].nodes.map(n=>n.label),["修改文件","发起检查"]);
  const unlinked=v.unresolved.find(x=>x.id==="unknown")!;
  assert.equal(unlinked.claimText,"报告估算限额为100");
  assert.equal(unlinked.fact!.claimLinked,false);
  assert(!v.cards.some(x=>x.id==="unknown"));
  assert(!JSON.stringify(v.cards).includes("未确认值")&&!JSON.stringify(v.cards).includes("伪装"));
  assert.match(v.cards[2].summary,/不能推断实际数值/);
  assert.equal(v.relations.length,1);
  assert.equal(v.relationCount,1);assert.equal(v.missingRelations,2);
  assert(!JSON.stringify(v).includes("not a business requirement")&&!JSON.stringify(v).includes("没有相应冻结事实")&&!JSON.stringify(v).includes("不能用需求ID冒充事实ID")&&!JSON.stringify(v).includes("不能展示不存在的陈述"));
  const duplicate=hostProofDisplay(display,null,undefined,[sources[0],{...sources[0],evidenceText:"不同原文"}]);
  assert.equal(duplicate.cards[0].evidenceQuote,false);
  assert.match(duplicate.cards[0].evidence,/没有可直接对照的摘录/);
  assert.equal(duplicate.relationCount,0);
  const missingSource=hostProofDisplay(display,null,undefined,[],[{factId:"unknown",text:"报告有实际回答",citationState:"typed_condition"}]);
  assert(!missingSource.cards.some(x=>x.id==="unknown"));
  assert.equal(missingSource.unresolved.find(x=>x.id==="unknown")?.fact?.claimLinked,false);
  const duplicateClaim=hostProofDisplay(display,null,undefined,sources,[claims[0],{...claims[0],text:"冲突报告句"}]);
  assert.equal(duplicateClaim.cards[0].claimText,undefined);
  const wrongCitation=hostProofDisplay(display,null,undefined,[{...sources[0],citationState:"tool_output"}],claims);
  assert.equal(wrongCitation.cards[0].claimLinked,false);
  assert.equal(wrongCitation.unresolved.find(x=>x.id==="price")?.claimText,"基础款月付8元");
  const kinds=hostCoverageDisplay({...acceptance,facts:[
    {id:"tool-claim",requirementId:"r-tool",label:"倍率",state:"unknown",evidenceState:"unconfirmed",proofRef:"t"},
    {id:"mismatch",requirementId:"r-mismatch",label:"精确项数",state:"failed",evidenceState:"linked",proofRef:"m"},
    {id:"at-time",requirementId:"r-time",label:"原始观察",state:"observed",evidenceState:"linked",proofRef:"a"},
  ]})!;
  const kindsDisplay=hostProofDisplay(kinds,null,undefined,[
    {factId:"tool-claim",source:"main",label:"实际工具输出",citationState:"tool_output",evidenceText:"实际输出倍率=0.6×"},
    {factId:"mismatch",source:"main",label:"准确计数结果",citationState:"typed_mismatch"},
    {factId:"at-time",source:"expert",label:"原始页面",citationState:"native_observation",freshness:"current_state_unconfirmed"},
  ],[
    {factId:"tool-claim",text:"报告列出倍率0.6×",citationState:"tool_output"},
    {factId:"mismatch",text:"报告声称15项",citationState:"typed_mismatch"},
    {factId:"at-time",text:"页面当时显示8元",citationState:"native_observation"},
  ]);
  assert.match(kindsDisplay.cards[0].summary,/仅核对到工具返回内容/);
  assert.equal(kindsDisplay.cards[0].claimText,"报告列出倍率0.6×");
  assert.equal(kindsDisplay.cards[0].evidence,"实际输出倍率=0.6×");
  assert.equal(kindsDisplay.cards[1].badge,"指定条件未满足");
  assert.match(kindsDisplay.cards[2].summary,/不能确认当前状态/);
  const samePath={version:1,completeness:"bounded",total:2,omitted:0,events:[
    {id:"w",label:"写路径",source:"main",sourceGroup:"a",order:1,kind:"action",state:"observed_at"},
    {id:"r",label:"读路径",source:"main",sourceGroup:"a",order:2,kind:"observation",state:"observed_at",relation:"read_after_write",after:{id:"w"}}]};
  assert.match(hostProofDisplay(null,null,samePath,undefined).relations[0].title,/同一路径/);
  assert.match(hostProofDisplay(null,null,samePath,undefined).relations[0].limit,/不证明文件身份/);
});

test("exact already-published quote explains report association without inventing an author claim",()=>{
  const rows=[
    {id:"native",kind:"native_observation",quote:"首年 12 元，续费 24 元/年",state:"observed",evidence:"unconfirmed",freshness:"current_state_unconfirmed"},
    {id:"typed",kind:"typed_condition",quote:"匹配元素：3",state:"condition_met",evidence:"linked"},
    {id:"tool",kind:"tool_output",quote:"工具返回倍率 0.6×",state:"unknown",evidence:"unconfirmed"},
    {id:"legacy",quote:"旧版来源片段",state:"observed",evidence:"linked"},
    {id:"excerpt",kind:"native_observation",state:"observed",evidence:"unconfirmed"},
  ];
  const display=hostCoverageDisplay({factsVersion:1,semantic:"not_performed",scope:"registered",requiredCount:rows.length,
    facts:rows.map(x=>({id:x.id,requirementId:"req-"+x.id,label:x.id,state:x.state,evidenceState:x.evidence,proofRef:"ref-"+x.id}))})!;
  const sources=rows.map(x=>({factId:x.id,source:"expert",label:"原始记录",citationState:x.kind,
    evidenceText:x.quote,hasExcerpt:true,freshness:x.freshness}));
  const cards=hostProofDisplay(display,null,undefined,sources,undefined).cards;
  const byId=new Map(cards.map(x=>[x.id,x]));
  for(const id of ["native","typed"]){
    assert.equal(byId.get(id)?.evidenceQuoteLabel,"本版报告引用原文（与原始记录逐字一致）");
    assert.equal(byId.get(id)?.claimText,undefined);
    assert.equal(byId.get(id)?.claimLinked,false);
  }
  assert.equal(byId.get("native")?.evidence,rows[0].quote);
  assert.match(byId.get("native")!.summary,/不能确认当前状态/);
  assert.equal(byId.get("tool")?.evidenceQuoteLabel,"报告引用工具返回（待核实）");
  assert.match(byId.get("tool")!.summary,/报告结论仍待核实/);
  assert.equal(byId.get("legacy")?.evidenceQuoteLabel,"原始依据");
  assert.equal(byId.get("excerpt")?.evidenceQuote,false);
  assert.equal(byId.get("excerpt")?.claimText,undefined);
  const explicit=hostProofDisplay(display,null,undefined,sources,[{factId:"native",text:"报告称首年价格较低",citationState:"native_observation"}]).cards[0];
  assert.equal(explicit.claimLinked,true);
  assert.equal(explicit.claimText,"报告称首年价格较低");
  assert.equal(explicit.evidenceQuoteLabel,"原始依据");
  assert.equal(explicit.quoteIsClaim,false);
});

test("a cited statement cannot inherit the verdict of a narrower field check",()=>{
  const facts=[{id:"price",requirementId:"r",label:"核对月费是否为8元",state:"condition_met",proofRef:"p",evidenceState:"linked"},
    {id:"old",requirementId:"r-old",label:"旧版有效期",state:"observed",proofRef:"old-ref",evidenceState:"linked"}];
  const display=hostCoverageDisplay({factsVersion:1,semantic:"not_performed",scope:"registered",requiredCount:2,facts})!;
  const sources=[{factId:"price",source:"main",citationState:"typed_condition",evidenceText:"月付8元"},
    {factId:"old",source:"expert",citationState:"native_observation",hasExcerpt:true}];
  const claims=[{factId:"price",citationState:"typed_condition",text:"月付8元且永久保价"}];
  const {results}=hostProofDisplay(display,null,undefined,sources,claims);
  assert.equal(results.paths.length,1);
  const [row]=results.paths;
  assert.equal(row.edge,"报告引用");
  assert.equal(row.checkOnly,false);
  assert.equal(row.finding,"满足指定条件");
  assert.equal(row.label,facts[0].label);
  assert.equal(row.tone,"normal");
  assert.match(row.limit,/尚未核实/);
  assert.equal(results.groups[1].items[0].ref.proofRef,"old-ref");
  assert.equal(results.groups[1].items[0].claim,undefined);
  assert.equal(results.groups[1].items[0].path,false);
});

test("real Chromium causal chain uses the selected frozen version, explicit relationships, and exact authorized evidence",{
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout:90000,
},async()=>{
  const root=process.cwd(),temp=join(root,".tmp");await mkdir(temp,{recursive:true});
  const dir=await mkdtemp(join(temp,"host-causal-browser-"));
  const server=await createServer({configFile:false,root,plugins:[vue()],server:{host:"127.0.0.1",port:0,watch:null},logLevel:"error"});
  try {
    await writeFile(join(dir,"index.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><div id="summary"></div><div id="task-report"></div><pre id="result">pending</pre><script type="module" src="./fixture.js"></script>');
    await writeFile(join(dir,"fixture.js"),String.raw`
      import {createApp,h,nextTick,ref,vaporInteropPlugin} from "vue";
      import DeliveryVersions from "/web/src/DeliveryVersions.vue";
      import HostAcceptancePanel from "/web/src/HostAcceptancePanel.vue";
      import TaskDetail from "/web/src/TaskDetail.vue";
      import "/web/src/style.css";
      const result=document.querySelector("#result"), errors=[];
      const check=(ok,msg)=>{if(!ok)throw Error(msg)};
      const settle=async()=>{await new Promise(r=>setTimeout(r,15));await nextTick();await nextTick();check(!errors.length,errors.join("\n"))};
      const proofOne="pr-"+"1".repeat(64), proofTwo="pr-"+"2".repeat(64), proofNegative="pr-"+"3".repeat(64), outsider="pr-"+"f".repeat(64);
      const allIssues=[
        {id:"r2",label:"有明确来源的未公开材料",state:"not_disclosed",reason:"source_not_disclosed"},
        {id:"r3",label:"另一个待确认需求",state:"unknown",reason:"ambiguous_result"},
        ...Array.from({length:10},(_,i)=>({id:"extra-"+i,label:"完整冻结缺口 "+i,state:"unknown",reason:"missing_result"}))
      ];
      const registered={kind:"host_checked",semantic:"not_performed",factsVersion:1,scope:"registered",requiredCount:20,
        counts:{pending:1,observed:6,condition_met:4,failed:4,unknown:3,waived:0,not_disclosed:2},
        coverage:{version:1,denominator:20,evidenceCount:12,programVerifiedCount:4,investigatedCount:16,notDisclosedCount:2,issues:{total:12,items:allIssues.slice(0,8),omitted:4,unnamedCount:0}},
        facts:[
          {id:"req",requirementId:"r1",label:"核查基础款月付价格",state:"condition_met",proofRef:proofOne,availability:"captured",requirementSource:"user_explicit",evidenceState:"linked",investigated:true},
          {id:"negative",requirementId:"r2",label:"有明确来源的未公开材料",state:"not_disclosed",proofRef:proofNegative,availability:"captured",requirementSource:"model_registered",evidenceState:"linked",investigated:true},
          {id:"unknown-req",requirementId:"r3",label:"另一个待确认需求",state:"unknown",evidenceState:"unconfirmed",investigated:true},
          {id:"req-shared",requirementId:"r4",label:"共用原记录的另一项",state:"observed",evidenceState:"linked",proofRef:proofOne},
          {id:"fact",label:"真实操作回执",state:"observed",proofRef:proofOne,availability:"captured"},
          {id:"failed-execution",label:"无关工具失败",state:"failed",availability:"inline"},
        ],omittedCount:8,digest:proofOne};
      const unknown={kind:"host_checked",semantic:"not_performed",factsVersion:1,scope:"unknown",requiredCount:0,
        counts:{pending:0,observed:0,condition_met:0,failed:0,unknown:0,waived:0,not_disclosed:0},
        coverage:{version:1,denominator:null,evidenceCount:0,programVerifiedCount:0,investigatedCount:0,notDisclosedCount:0},
        facts:[{id:"f-op",label:"结果未知的第二次操作",state:"unknown",proofRef:proofTwo,availability:"captured"},{id:"f-err",label:"第二版工具失败",state:"failed",availability:"inline"}],omittedCount:0,digest:proofTwo};
      const v1={id:"one",number:1,at:1,status:"host_checked",revisionFamily:"same-family",hostAcceptance:registered};
      const v2={id:"two",number:2,at:2,status:"host_checked",revisionFamily:"same-family",hostAcceptance:unknown};
      const legacy={id:"legacy",number:1,at:0,status:"final"};
      const node=(id,label,source,sourceGroup,order,kind,state,extra={})=>({id,label,source,sourceGroup,order,kind,state,...extra});
      const first={version:1,completeness:"bounded",total:11,omitted:3,events:[
        node("read","V1 文件读取", "main","opaque-main",2,"observation","observed_at",{relation:"read_after_write",after:{id:"write"},proofRef:proofOne}),
        node("write","V1 写入", "main","opaque-main",1,"action","invalidated",{invalidatedBy:{id:"change"}}),
        node("change","V1 后续修改", "main","opaque-main",3,"action","observed_at"),
        node("failed","V1 作业未完成", "expert","opaque-e1",1,"process","failure",{relation:"job_completed",after:{unavailable:true},proofRef:outsider}),
        node("unknown","V1 待确认材料 "+"longname".repeat(40), "expert","opaque-e1",2,"observation","unknown",{relation:"same_tab_observed_later",after:{id:"write"}}),
        node("invalid","V1 失效原因不明", "expert","opaque-e2",1,"observation","invalidated"),
        node("edit-test","修改实现","main","opaque-test",1,"action","observed_at"),
        node("run-test","测试进程","main","opaque-test",2,"process","observed_at",{relation:"check_launched_after_edit",after:{id:"edit-test"},processResult:{kind:"exit",code:0}}),
      ]};
      const second={version:1,completeness:"recorded_subset",total:null,omitted:null,events:[
        node("read","V2 独立观察", "main","opaque-v2",1,"observation","unknown",{proofRef:proofTwo,relation:"check_launched_after_edit",after:{id:"CAP_NOT_RETAINED"}})
      ]};
      let holdProof,holdVersion,releaseProof,releaseVersion,wrongDigest,noIndex;
      const requests=[],group=ref(undefined);
      const api=async(path,method="GET",_args,opts)=>{
        requests.push(path);check(method==="GET","causal viewer mutated task");
        const prefix=group.value?"/groups/g1/tasks/e1/t1/delivery-versions/":"/employees/e1/tasks/t1/delivery-versions/";
        check(path.startsWith(prefix),"wrong owner/group route "+path);
        if(path.includes("/proof?")){
          if(group.value)throw Error("readonly shared viewer");
          if(path.includes("/one/proof?ref="+proofOne)){
            return path.endsWith("offset=0")?{result:"V1_ORIGINAL",next:11,requirementExcerpts:[{factId:"req",text:"基础款月付8元"},{factId:"req-shared",text:"另一要求的摘录"}]}: {result:"_PAGE2"};
          }
          if(path.includes("/two/proof?ref="+proofTwo)){
            if(holdProof)await new Promise(r=>releaseProof=r);
            return {result:"V2_PRIVATE_STALE"};
          }
          throw Error("ungranted proof requested");
        }
        if(path===prefix+"one")return {id:"one",text:"V1 精确正文\n基础款月付8元\n官方明确未公开额度窗口\n本报告另给出估算值",hostAcceptance:wrongDigest?v2.hostAcceptance:v1.hostAcceptance,hostCausalIndex:noIndex?undefined:wrongDigest?second:first,hostRequirementSources:[
          {factId:"req",source:"main",label:"读取公开资料",hasExcerpt:true,evidenceText:"基础款月付8元",citationState:"typed_condition"},
          {factId:"negative",source:"expert",label:"公开来源",evidenceText:"官方明确未公开额度窗口",citationState:"native_observation",notDisclosed:true,freshness:"at_observation"}
        ],hostRequirementClaims:[
          {factId:"req",text:"基础款月付8元",citationState:"typed_condition"},
          {factId:"unknown-req",text:"本报告另给出估算值",citationState:"unlinked"}
        ],hostCoverageIssues:{total:12,items:allIssues,omitted:0,unnamedCount:0}};
        if(path===prefix+"two"){
          if(holdVersion)await new Promise(r=>releaseVersion=r);
          return {id:"two",text:"V2 精确正文",hostAcceptance:v2.hostAcceptance,hostCausalIndex:second};
        }
        if(path===prefix+"legacy")return {id:"legacy",text:"历史原文，没有新造因果链"};
        throw Error("unexpected GET "+path);
      };
      const app=createApp({render:()=>h(DeliveryVersions,{taskId:"t1",employeeId:"e1",groupId:group.value,api,versions:[legacy,v1,v2]})});
      app.use(vaporInteropPlugin);app.config.errorHandler=e=>errors.push(String(e));app.mount("#app");
      // Even if a caller accidentally has the DTO, ordinary current-summary
      // HostAcceptancePanel does not opt into the independent graph.
      const summaryApp=createApp({render:()=>h(HostAcceptancePanel,{acceptance:{...registered,coverage:undefined},causalIndex:first,compact:true})});
      summaryApp.use(vaporInteropPlugin);summaryApp.mount("#summary");
      const rowByIndex=index=>document.querySelectorAll("#app .version-entry")[index];
      // Version list is newest first, with the independent legacy row last.
      const versionRow=id=>rowByIndex(id==="two"?0:id==="one"?1:2);
      function button(root,label){return [...root.querySelectorAll("button")].find(b=>b.textContent.trim()===label||b.getAttribute("aria-label")===label)}
      async function openVersion(id){const r=versionRow(id),b=button(r,"查看正文");check(b,"version row not available "+id);b.click();await settle();return r}
      async function openTechnical(r){const technical=r.querySelector(".proof-technical");check(technical,"technical detail absent");if(!technical.open){technical.querySelector("summary").click();await settle();}return technical}
      async function graphOf(r){
        const tech=await openTechnical(r);
        const graph=tech.querySelector(".host-causal-index");
        check(graph && !graph.closest("[role=tabpanel]"),"diagnostic graph mixed with report reasoning");
        const records=graph.querySelector(".causal-records");
        if(records&&!records.open){records.querySelector("summary").click();await settle();}
        return graph;
      }
      async function factsOf(r){const panel=r.querySelector(".host-facts");check(panel,"selected version facts absent");if(!panel.open){panel.querySelector("summary").click();await settle();}return panel}
      function metric(panel,key){return panel.querySelector('[data-rate="'+key+'"]')}
      function checkCoverageWidths(panel){for(const el of [panel,...panel.querySelectorAll(".host-fact-section,.coverage-overview,.coverage-rates,.coverage-rate,.fact-list,.fact-row,.proof-tabs,.proof-comparison,.proof-card-heading")])check(el.scrollWidth<=el.clientWidth+2,"coverage overflow "+el.className+" "+innerWidth)}
      function checkWidths(graph){for(const el of [graph,...graph.querySelectorAll(".proof-path,.path-node,.causal-source,.causal-event,.causal-relations,.causal-endpoint")])check(el.scrollWidth<=el.clientWidth+2,"causal overflow "+el.className+" "+innerWidth)}
      try {
        await settle();check(!document.querySelector("#summary .host-causal-index"),"graph leaked into current/chat summary");
        const legacyPanel=await factsOf(document.querySelector("#summary"));
        check(legacyPanel.querySelector(".coverage-unavailable").textContent.includes("本版未独立记录")&&!metric(legacyPanel,"coverage"),"historical coverage inferred");
        let r=await openVersion("one"), panel=await factsOf(r);
        const stats=panel.querySelector(".coverage-stats");
        check(!stats.open && stats.querySelector("summary").innerText.includes("12 / 20"),"report statements must precede detailed statistics");
        stats.querySelector("summary").click();await settle();
        check(panel.querySelector(".coverage-overview").innerText.includes("仅统计已登记的 20 项要求")&&metric(panel,"coverage").getBoundingClientRect().width>0&&metric(panel,"coverage").textContent.includes("60%")&&metric(panel,"coverage").textContent.includes("12 / 20"),"wrong bounded requirement coverage");
        check(metric(panel,"verified").textContent.includes("20%")&&metric(panel,"verified").textContent.includes("4 / 20"),"program verification conflated with evidence");
        check(panel.textContent.includes("可能还有未登记项")&&panel.textContent.includes("已调查 16 / 20 项")&&panel.textContent.includes("另有 8 条记录未列出，其中可能包含工具操作"),"misleading scope or omission");
        const requirement=panel.querySelector(".host-requirements"),execution=panel.querySelector(".host-execution");
        const provenance=panel.querySelector(".proof-provenance");
        check(requirement.textContent.includes("明确未公开")&&requirement.textContent.includes("依据待核对"),"missing negative or unknown requirement evidence state");
        check(!requirement.querySelector(".proof-conclusion-list [data-tone=failed]")&&!requirement.querySelector(".proof-unresolved").open,"unknown requirement repeated as a main failure card");
        check(r.querySelector(".draft-preview").compareDocumentPosition(panel)&Node.DOCUMENT_POSITION_FOLLOWING,"selected report must be first, before proof panel");
        check(provenance && !provenance.open && provenance.textContent.includes("用户明确要求")&&provenance.textContent.includes("执行方登记")&&provenance.textContent.includes("结果证据待确认"),"missing requirement provenance in secondary disclosure");
        check(!requirement.textContent.includes("执行方登记")&&!requirement.textContent.includes("能确认什么"),"repeated metadata or section prompts crowded the main explanation");
        check(!requirement.textContent.includes("无关工具失败")&&execution.textContent.includes("无关工具失败")&&execution.textContent.includes("操作失败 / 未完成"),"tool failure counted as requirement failure");
        check(!execution.textContent.includes("确定性条件满足")&&!execution.querySelector(".coverage-rate"),"execution shows a coverage metric");
        stats.querySelector("summary").click();await settle();
        check(!panel.querySelector(".proof-technical").open&&!panel.querySelector(".coverage-stats").open,"technical logs or statistics crowded the default explanation");
        const pairing=panel.querySelectorAll(".proof-pairing p");
        check(pairing.length===2&&pairing[0].textContent.includes("已检查交付条件")&&pairing[1].textContent.includes("2 项要求中，1 项已配对引文"),"acceptance and frozen claim pairing should be shown independently");
        const primary=requirement.querySelector(".proof-conclusion-list");
        check(primary.textContent.includes("基础款月付8元")&&primary.textContent.includes("官方明确未公开额度窗口")&&primary.textContent.includes("推断实际数值")&&primary.querySelector(".proof-graph-link"),"readable requirement fact and meaning/limit not combined");
        check(primary.querySelector(".proof-report-claim")?.textContent==="基础款月付8元"&&primary.textContent.split("基础款月付8元").length===2,"exact report claim/source duplicated or not result-first");
        check(primary.textContent.includes("本报告另给出估算值")&&primary.textContent.includes("缺少依据"),"claim without proof hidden or promoted");
        const exactSource=[...primary.querySelectorAll(".proof-conclusion")].find(el=>el.textContent.includes("官方明确未公开额度窗口"));
        check(exactSource?.querySelector(".proof-evidence")&&!exactSource.querySelector(".proof-report-claim")&&exactSource.textContent.split("官方明确未公开额度窗口").length===2,"published source was duplicated as a fabricated claim");
        const [evidenceTab,graphTab]=panel.querySelectorAll(".proof-tabs [role=tab]");
        const tabBody=tab=>document.getElementById(tab.getAttribute("aria-controls"));
        check(evidenceTab.getAttribute("aria-selected")==="true"&&!tabBody(evidenceTab).hidden&&tabBody(graphTab).hidden,"history must open on evidence");
        const readsBeforeTab=requests.length;
        primary.querySelector(".proof-graph-link").click();await settle();
        const chart=tabBody(graphTab);
        check(!chart.hidden&&tabBody(evidenceTab).hidden&&document.activeElement===graphTab,"filtered graph did not receive focus");
        check(chart.querySelectorAll(".result-path").length===1&&chart.innerText.includes("核查基础款月付价格")&&chart.innerText.includes("基础款月付8元")&&!chart.textContent.includes("V1 文件读取"),"unrelated operations or paths in requirement filter");
        chart.querySelector(".proof-source").click();await settle();
        check(chart.querySelector(".proof-original-excerpt")?.innerText.includes("基础款月付8元")&&!chart.innerText.includes("另一要求的摘录"),"shared receipt highlighted a different requirement");
        button(chart,"显示全部").click();await settle();
        check(!chart.querySelector(".proof-slice"),"raw receipt persisted after clearing filter");
        check(chart.querySelectorAll(".result-path").length===2&&chart.textContent.includes("本报告另给出估算值")&&chart.querySelector(".unpaired").textContent.includes("另一个待确认需求")&&!chart.querySelector(".host-causal-index"),"unlinked estimate acquired an arrow or technical index became the graph");
        const flow=chart.querySelector(".result-path"), origin=flow.querySelector(".basis-node").getBoundingClientRect(),target=flow.querySelector(".result-node").getBoundingClientRect();
        check(innerWidth<500 ? target.top>=origin.bottom : target.left>=origin.right,"result nodes overlap or wrong direction");
        const diagnostics=await openTechnical(panel);
        check(diagnostics.querySelectorAll(".proof-relation").length===3&&diagnostics.querySelectorAll(".path-node").length===6&&!diagnostics.querySelector(".causal-records").open,"missing or spurious visible arrows");
        check(diagnostics.innerText.includes("修改后发起了检查")&&diagnostics.innerText.includes("进程退出码 0")&&diagnostics.innerText.includes("不等于验证通过"),"typed actual process relation not human-readable");
        const paths=[...diagnostics.querySelectorAll(".proof-relation")].map(el=>[...el.querySelectorAll(".node-label")].map(n=>n.textContent).join("/"));
        check(paths.includes("V1 写入/V1 后续修改")&&paths.includes("V1 写入/V1 文件读取"),"wrong direction for invalidation or read-after-write");
        const pair=diagnostics.querySelector(".proof-path"), boxes=[...pair.querySelectorAll(".path-node")].map(el=>el.getBoundingClientRect());
        check(innerWidth<500 ? boxes[1].top>=boxes[0].bottom : boxes[1].left>=boxes[0].right,"graph nodes overlap or follow wrong layout");
        pair.querySelector(".path-node").click();await settle();
        check(diagnostics.querySelector(".causal-records").open&&document.activeElement.classList.contains("causal-event")&&document.activeElement.textContent.includes("V1 写入"),"graph node did not reveal matching event");
        graphTab.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true}));await settle();
        check(document.activeElement===evidenceTab&&!tabBody(evidenceTab).hidden&&requests.length===readsBeforeTab+1,"keyboard navigation fetched evidence or did not change tabs");
        panel.querySelector(".coverage-stats summary").click();await settle();
        const issueList=panel.querySelector(".requirement-issues");check(issueList,"version detail issues missing");
        issueList.querySelector("summary").focus();issueList.querySelector("summary").click();await settle();
        check(issueList.open&&document.activeElement===issueList.querySelector("summary"),"jump did not reveal pending requirements");
        check(issueList.querySelectorAll("li").length===8&&!issueList.textContent.includes("完整冻结缺口 9")&&primary.textContent.includes("本报告另给出估算值"),"initial exact list not bounded or unlinked report claim lost");
        const expandIssues=[...issueList.querySelectorAll("button")].find(b=>b.textContent.includes("继续显示"));
        check(expandIssues,"omitted actual issues cannot be expanded");
        expandIssues.click();await settle();
        check(issueList.querySelectorAll("li").length===12&&issueList.textContent.includes("完整冻结缺口 9")&&!issueList.textContent.includes("无关工具失败"),"full exact issue list not exposed or tool noise included");
        button(requirement,"查看原始回执").click();await settle();
        check(requirement.textContent.includes("V1_ORIGINAL")&&!execution.textContent.includes("V1_ORIGINAL")&&requirement.querySelector(".proof-original-excerpt")?.textContent.includes("基础款月付8元")&&!requirement.querySelector(".raw-source").open,"exact short basis missing or raw receipt automatically expanded");
        await openTechnical(panel);
        button(execution,"查看原始回执").click();await settle();
        check(!requirement.textContent.includes("V1_ORIGINAL")&&execution.textContent.includes("V1_ORIGINAL"),"source disclosure not scoped to its opened row");
        checkWidths(panel);checkCoverageWidths(panel);
        let graph=await graphOf(r);
        check(r.querySelector(".draft-preview")?.textContent.includes("V1 精确正文"),"wrong selected report");
        check(graph.textContent.includes("本版留存 8 条")&&graph.textContent.includes("3 条未纳入本版"),"capped counts missing");
        check(graph.textContent.includes("不能单凭它判断原因")&&graph.textContent.includes("不同来源之间无法比较先后"),"sequence presented as causal proof");
        check(graph.textContent.includes("失败 / 未完成")&&graph.textContent.includes("已失效")&&graph.textContent.includes("待确认"),"missing event states");
        check(graph.textContent.includes("影响来源未确定")&&graph.textContent.includes("前一条记录未保存或不可见"),"missing unknown/endpoints");
        check(!graph.textContent.includes("opaque-main")&&!graph.textContent.includes("CAP_NOT_RETAINED"),"raw hidden endpoint/scope shown");
        check(graph.querySelectorAll(".causal-endpoint").length===3,"missing or cross-source target became a link");
        const main=graph.querySelector(".causal-source");
        check([...main.querySelectorAll(".causal-order")].map(x=>x.textContent.trim()).join(",")==="第 1 条,第 2 条,第 3 条","not explicit local order");
        const readRow=[...graph.querySelectorAll(".causal-event")].find(el=>el.textContent.includes("V1 文件读取"));
        readRow.querySelector(".causal-endpoint").click();await settle();
        check(document.activeElement?.classList.contains("causal-event")&&document.activeElement.textContent.includes("V1 写入"),"endpoint selected wrong record");
        check(graph.querySelectorAll(".causal-proof").length===1,"proof button not restricted to exact available acceptance ref");
        readRow.querySelector(".causal-proof").click();await settle();
        check(!readRow.querySelector(".proof-original-excerpt")&&readRow.innerText.includes("V1_ORIGINAL")&&requests.at(-1).includes("/one/proof?ref="+proofOne),"wrong V1 proof or detached from event");
        button(graph,"读取下一段").click();await settle();check(graph.textContent.includes("V1_ORIGINAL_PAGE2"),"exact authorized pagination lost");
        checkWidths(graph);
        r=await openVersion("two");panel=await factsOf(r);
        check(panel.textContent.includes("完整要求范围未知")&&panel.textContent.includes("未确定可统计的完整需求"),"unknown scope presented as complete");
        check(!panel.querySelector(".proof-pairing"),"missing claims should not show a zero or stale pairing count");
        check(!panel.querySelector(".fact-counts")&&!panel.querySelector(".coverage-rate-track")&&!metric(panel,"coverage")&&!metric(panel,"verified")&&!panel.querySelector(".coverage-overview").textContent.includes("%"),"0/0 displayed as a percent or six zeros");
        check(panel.querySelector(".host-execution").textContent.includes("第二版工具失败")&&!panel.querySelector(".host-requirements").textContent.includes("第二版工具失败"),"unknown requirements polluted by tool receipts");
        check(!panel.textContent.includes("V1_ORIGINAL"),"raw proof crossed coverage version");
        checkCoverageWidths(panel);
        graph=await graphOf(r);
        check(graph.textContent.includes("V2 独立观察")&&!graph.textContent.includes("V1 文件读取")&&!document.querySelector("#app").textContent.includes("V1_ORIGINAL"),"old source or graph leaked");
        check(graph.textContent.includes("原始总量未知")&&graph.textContent.includes("未纳入数量未知")&&graph.querySelectorAll(".causal-endpoint").length===0,"historical subset fabricated completeness/edge");
        holdProof=true;graph.querySelector(".causal-proof").click();await settle();
        check(typeof releaseProof==="function","proof request not started");
        r=await openVersion("one");graph=await graphOf(r);releaseProof();await settle();
        check(graph.textContent.includes("V1 文件读取")&&!document.querySelector("#app").textContent.includes("V2_PRIVATE_STALE"),"late source response crossed versions");
        panel=await factsOf(r);check(metric(panel,"coverage").textContent.includes("60%")&&metric(panel,"verified").textContent.includes("20%"),"frozen coverage changed on V1→V2→V1");
        holdVersion=true;versionRow("two").querySelector(".version-actions button").click();await settle();
        check(typeof releaseVersion==="function","delayed exact version read missing");
        r=await openVersion("one");graph=await graphOf(r);releaseVersion();await settle();
        check(graph.textContent.includes("V1 文件读取")&&!document.querySelector("#app").textContent.includes("V2 独立观察"),"late version result crossed selection");
        r=await openVersion("legacy");graph=await graphOf(r);
        check(graph.textContent.includes("本版未留存")&&!graph.querySelector(".causal-event"),"legacy graph reconstructed");
        group.value="g1";await settle();r=await openVersion("one");graph=await graphOf(r);
        check(graph.textContent.includes("V1 文件读取"),"authorized shared read-only summary missing");
        graph.querySelector(".causal-proof").click();await settle();
        check(graph.querySelector("[role=alert]")?.textContent.includes("当前无权查看")&&!graph.textContent.includes("V1_ORIGINAL"),"revoked/shared raw proof leaked");
        check(requests.at(-1).startsWith("/groups/g1/tasks/e1/t1/delivery-versions/one/proof?ref="+proofOne),"wrong shared proof route");
        checkWidths(graph);
        // The user naturally opens TaskDetail's final report, not the
        // artifacts tab. The entry must open the matching frozen graph
        // inline, with one exact GET and no extra controls or task writes.
        app.unmount();summaryApp.unmount();group.value=undefined;holdProof=false;holdVersion=false;
        const report=version=>({id:"t1",title:"当前交付报告",text:"任务报告",createdAt:1,status:"done",deliveryQuality:"full",
          deliveryReviewStatus:version?.hostAcceptance?"host_checked":undefined,
          hostAcceptance:version?.hostAcceptance,deliveryVersions:[legacy,v1,v2],
          result:version===v2?"V2 当前报告":"V1 当前报告",summary:version===v2?"V2 当前结论":"V1 当前结论",deliverable:"报告正文"});
        const task=ref(report(v1));
        const reportApp=createApp({render:()=>h(TaskDetail,{task:task.value,employeeId:"e1",groupId:group.value,api,readonly:!!group.value})});
        reportApp.use(vaporInteropPlugin);reportApp.config.errorHandler=e=>errors.push(String(e));reportApp.mount("#task-report");
        const taskRoot=document.querySelector("#task-report");
        const entry=()=>taskRoot.querySelector(".result-head .report-causal-link");
        const direct=()=>taskRoot.querySelector(".report-causal-panel");
        const directGraph=()=>direct()?.querySelector(".result-graph");
        async function openDirect(){check(entry()?.textContent.includes("查看证据推导图"),"missing direct entry next to final report");entry().click();await settle();}
        const initialReads=requests.length;
        await settle();check(entry()&&!directGraph()&&requests.length===initialReads,"graph fetched or mounted without explicit user click");
        check(taskRoot.querySelector(".result-box").innerText.trim().startsWith("V1 当前结论"),"conclusion must remain first on final report");
        const savedBody=taskRoot.querySelector(".result-body")?.textContent;
        button(direct(),"查看结论依据").click();await settle();
        check(document.activeElement===direct().querySelector(".proof-tabs button")&&requests.length===initialReads+1&&direct().querySelector(".host-requirements").innerText.includes("基础款月付8元")&&direct().querySelector(".proof-tabs [aria-selected=true]").textContent.includes("结论依据"),"current report evidence unavailable without opening graph");
        check(taskRoot.querySelector(".result-body")?.textContent===savedBody,"opening evidence changed delivery body");
        entry().click();await settle();
        check(!directGraph(),"did not clear current version details");
        await openDirect();graph=directGraph();
        check(graph&&direct().querySelector(".host-facts")?.open&&!direct().querySelector(".proof-technical").open&&direct().querySelector(".result-path")?.getBoundingClientRect().width>0&&direct().textContent.includes("基础款月付8元"),"direct entry did not reveal the unified readable proof with the actual frozen value");
        check(graph.textContent.includes("基础款月付8元")&&!graph.textContent.includes("V1 文件读取"),"direct entry used most recent version rather than visible report's frozen digest");
        check(requests.length===initialReads+2&&requests.at(-1).endsWith("/t1/delivery-versions/one"),"not one exact-version GET");
        check(taskRoot.querySelector("[role=tab][aria-selected=true]")?.textContent.trim()==="详情"&&!taskRoot.querySelector(".task-artifacts-pane"),"direct entry sent user to artifacts instead of the current report");
        check(direct().querySelectorAll(".host-facts").length===1&&taskRoot.querySelectorAll(".host-facts").length===1,"duplicate acceptance panels in direct view");
        check(entry().getAttribute("aria-expanded")==="true"&&document.getElementById(entry().getAttribute("aria-controls"))===direct(),"direct entry accessibility not bound");
        graph.querySelector(".proof-source").click();await settle();
        check(graph.textContent.includes("V1_ORIGINAL")&&requests.at(-1).includes("/one/proof?ref="+proofOne),"direct graph raw read wrong owner/version");
        checkWidths(graph);check(direct().scrollWidth<=direct().clientWidth+2,"direct report graph width overflow");
        task.value=report(v2);await settle();
        check(!directGraph()&&!taskRoot.textContent.includes("V1_ORIGINAL"),"version switch retained old graph or raw proof");
        holdVersion=true;releaseVersion=undefined;await openDirect();
        check(typeof releaseVersion==="function"&&requests.at(-1).endsWith("/two"),"direct V2 exact request not issued");
        task.value=report(v1);await settle();await openDirect();graph=directGraph();
        releaseVersion();await settle();holdVersion=false;
        check(graph&&graph.textContent.includes("基础款月付8元")&&!direct().textContent.includes("V2 独立观察"),"late V2 version leaked into direct V1 view");
        task.value=report(v2);await settle();await openDirect();graph=directGraph();
        check(graph&&!graph.textContent.includes("V2 独立观察")&&!graph.textContent.includes("基础款月付8元")&&graph.innerText.includes("无法还原推导过程")&&!graph.querySelector(".result-path"),"V2 direct graph wrong or unrecorded proof fabricated");
        await graphOf(direct());checkWidths(graph);
        task.value={...report(undefined),deliveryVersions:[legacy],result:"旧报告",summary:"旧版结论"};await settle();
        let before=requests.length;await openDirect();
        check(direct().textContent.includes("本版未留存可定位")&&!directGraph()&&requests.length===before,"legacy report inferred or requested a wrong version");
        task.value={...report(v1),deliveryVersions:[v1,{...v1,id:"ambiguous",number:3}]};await settle();
        before=requests.length;await openDirect();
        check(direct().textContent.includes("无法确认当前报告对应的冻结版本")&&!directGraph()&&requests.length===before,"ambiguous duplicate digest guessed a version");
        task.value=report(v1);await settle();wrongDigest=true;await openDirect();
        check(!directGraph()&&direct().textContent.includes("与当前报告不符"),"mismatched response accepted as direct graph");
        wrongDigest=false;noIndex=true;button(direct(),"重试").click();await settle();
        check(directGraph()&&directGraph().innerText.includes("基础款月付8元")&&!directGraph().querySelector(".causal-event"),"actual conclusion lost when technical index absent");
        entry().click();await settle();noIndex=false;group.value="g1";await settle();await openDirect();graph=directGraph();
        check(graph&&requests.at(-1)==="/groups/g1/tasks/e1/t1/delivery-versions/one","shared readonly direct view wrong route/blocked unnecessarily");
        graph.querySelector(".proof-source").click();await settle();
        check(graph.querySelector("[role=alert]")?.textContent.includes("当前无权查看")&&!graph.textContent.includes("V1_ORIGINAL"),"shared direct raw proof leaked");
        check(requests.at(-1).startsWith("/groups/g1/tasks/e1/t1/delivery-versions/one/proof?ref="+proofOne),"wrong shared direct proof route");
        checkWidths(graph);check(taskRoot.scrollWidth<=taskRoot.clientWidth+2,"direct report layout overflow");
        reportApp.unmount();
        // Representative older research report: real topic structure, synthetic
        // values. No exact source-to-claim map was ever persisted. The report
        // answers every topic; pending/invalidated host entries must not imply
        // that the model returned no results.
        const labels=["套餐与价格","模型目录与倍率","节能档定义","额度窗口","排队"];
        const oldFacts=labels.map((label,i)=>({id:"old-f"+i,requirementId:"old-r"+i,label,
          state:i===1?"unknown":"pending",evidenceState:i===1?"unconfirmed":"none",requirementSource:"model_registered"}));
        const oldIssues=oldFacts.map((f,i)=>({id:f.id,label:f.label,state:f.state,reason:i===1?"invalidated":"missing_result"}));
        const oldHost={kind:"host_checked",semantic:"not_performed",factsVersion:1,scope:"registered",requiredCount:5,
          counts:{pending:4,unknown:1,observed:0,condition_met:0,failed:0,waived:0,not_disclosed:0},
          coverage:{version:1,denominator:5,evidenceCount:0,programVerifiedCount:0,investigatedCount:1,notDisclosedCount:0,issues:{total:5,items:oldIssues,omitted:0}},
          facts:oldFacts,omittedCount:0,digest:"old-full-report"};
        const oldVersion={id:"old-full",number:1,at:1,status:"host_checked",hostAcceptance:oldHost};
        const fullReport=["| 主题 | 报告结论 |","|---|---|","| 套餐与价格 | 基础档月付8元、年付80元 |","| 模型目录与倍率 | 示例Flash 0.6× |","| 节能档定义 | 节能档使用较低预算 |","| 额度窗口 | 按页面展示的说明整理 |","| 排队 | 官方未公布详细等待时长 |"].join("\n");
        let oldReads=0;
        const oldTask={id:"old-task",title:"综合资料核查（匿名结构，合成值）",text:"核查五项资料",status:"done",createdAt:1,
          summary:fullReport,result:fullReport,deliverable:fullReport,deliveryQuality:"full",deliveryReviewStatus:"host_checked",hostAcceptance:oldHost,deliveryVersions:[oldVersion]};
        const oldApp=createApp({render:()=>h(TaskDetail,{task:oldTask,employeeId:"e1",readonly:true,api:async(path,method)=>{
          check(method==="GET"&&path.endsWith("/old-task/delivery-versions/old-full"),"historical repair made an unexpected request "+path);
          oldReads++;return {id:oldVersion.id,text:fullReport,hostAcceptance:oldHost,hostCoverageIssues:oldHost.coverage.issues};
        }})});
        oldApp.use(vaporInteropPlugin);oldApp.config.errorHandler=e=>errors.push(String(e));oldApp.mount("#task-report");await settle();
        const oldBox=taskRoot.querySelector(".result-box"), oldPanel=oldBox.querySelector(".host-facts");
        // If the same summary is the whole report, deliveryView deliberately
        // avoids duplicating it in a lead. The body itself must then be open.
        const visibleReport=oldBox.querySelector(".delivery-lead,.result-body[open] .delivery-body");
        check(visibleReport?.textContent.includes("基础档月付8元、年付80元")&&visibleReport.textContent.includes("示例Flash 0.6×")&&oldReads===0,"complete historical report replaced, folded as sole answer, or eagerly requested evidence");
        check(visibleReport.compareDocumentPosition(oldPanel)&Node.DOCUMENT_POSITION_FOLLOWING,"historical report must precede proof information");
        check(!oldPanel.querySelector(".proof-conclusion")&&!oldPanel.querySelector(".proof-unresolved").open&&oldPanel.querySelector(".proof-pending-preview").textContent.includes("套餐与价格、模型目录与倍率"),"old pending/invalidated host state became a failure card rather than one compact list");
        check(!oldPanel.textContent.includes("本项尚无明确结果")&&!oldPanel.textContent.includes("尚未检查")&&!oldPanel.textContent.includes("此前结果已失效")&&!oldPanel.textContent.includes("示例Flash 0.6×"),"fabricated mapping or falsely declared no report result");
        taskRoot.querySelector(".report-causal-link").click();await settle();
        const openedOld=oldBox.querySelector(".host-facts");
        check(oldReads===1&&!openedOld.querySelector(".proof-conclusion"),"history rebuilt a claim or requested extra evidence");
        openedOld.querySelector(".proof-tabs button").click();await settle();
        openedOld.querySelector(".proof-unresolved summary").click();await settle();
        check(openedOld.querySelectorAll(".proof-unresolved li").length===5&&openedOld.querySelector(".proof-unresolved").textContent.includes("此前记录不能确认最新状态"),"actual missing scope not fully accessible");
        check(oldBox.scrollWidth<=oldBox.clientWidth+2&&openedOld.scrollWidth<=openedOld.clientWidth+2,"old real-case layout overflow");
        oldApp.unmount();
        // Multiple literal report fragments share one requirement, while each
        // keeps its independently granted source and its own result path.
        const multiBox=document.createElement("div");document.body.append(multiBox);
        const multiGraph={...first,total:first.total+4,events:[...first.events,
          node("multi-write","第二来源写入","expert","opaque-multi",1,"action","observed_at"),
          node("multi-read","第二来源读取","expert","opaque-multi",2,"observation","observed_at",{relation:"read_after_write",after:{id:"multi-write"},proofRef:proofNegative}),
          node("foreign-before","未授权旧记录","expert","foreign",1,"action","observed_at"),
          node("foreign-after","未授权后续记录","expert","foreign",2,"observation","observed_at",{relation:"same_tab_observed_later",after:{id:"foreign-before"},proofRef:outsider})
        ]};
        const readCalls=[];let denyFragment=false;
        const multiApi=async path=>{
          readCalls.push(path);const ref=new URL(path,location.origin).searchParams.get("ref");
          if(denyFragment)throw Error("revoked");
          if(ref===proofOne)return {result:"RAW_FIRST",assertionExcerpts:[
            {factId:"req",claimId:"a-"+"2".repeat(64),text:"WRONG_CLAIM"},
            {factId:"other",claimId:"a-"+"1".repeat(64),text:"WRONG_FACT"},
            {factId:"req",claimId:"a-"+"1".repeat(64),text:"EXACT_FIRST"}
          ],requirementExcerpts:[{factId:"req",text:"WRONG_PARENT_QUOTE"}]};
          if(ref===proofNegative)return {result:"RAW_SECOND",requirementExcerpts:[{factId:"negative",text:"WRONG_SECOND_PARENT"}]};
          throw Error("invalid source");
        };
        const multiModel={items:[
          {factId:"req",claimId:"a-"+"1".repeat(64),text:"The base limit is 20.",surface:"line",citationState:"native_observation",proofRef:proofOne,evidenceText:"Default: 20."},
          {factId:"req",claimId:"a-"+"2".repeat(64),text:"The max limit is 100.",surface:"table_cell",citationState:"tool_output",proofRef:proofNegative,evidenceText:"Returned: 100."},
          {factId:"req",claimId:"a-"+"3".repeat(64),text:"Additional detail unknown.",surface:"line",citationState:"unlinked"},
          {factId:"req",claimId:"a-"+"4".repeat(64),text:"No authorized source.",surface:"line",citationState:"native_observation",proofRef:outsider,evidenceText:"FOREIGN_QUOTE"}
        ],omitted:1};
        const multiView=ref({acceptance:registered,versionId:"one",model:multiModel,index:multiGraph});
        const multiApp=createApp({render:()=>h(HostAcceptancePanel,{acceptance:multiView.value.acceptance,versionDetail:true,versionId:multiView.value.versionId,taskId:"t1",employeeId:"e1",api:multiApi,requirementAssertions:multiView.value.model,causalIndex:multiView.value.index})});
        multiApp.use(vaporInteropPlugin);multiApp.config.errorHandler=e=>errors.push(String(e));multiApp.mount(multiBox);await settle();
        const rows=[...multiBox.querySelectorAll(".assertion")],multiCard=rows[0].closest(".proof-conclusion");
        check(rows.length===4&&multiCard===rows[1].closest(".proof-conclusion"),"assertions split the denominator into extra requirement cards");
        check(!multiCard.textContent.includes("满足指定条件"),"requirement-level check presented as proof of fragments");
        check(rows[0].querySelector(".proof-evidence")&&rows[1].querySelector(".proof-evidence"),"literal source comparison lost");
        check(rows[1].textContent.includes("需结合表格行列理解")&&rows[0].textContent.includes("Default: 20.")&&rows[1].textContent.includes("缺少独立验证")&&
          !rows[2].querySelector("button")&&rows[2].textContent.includes("缺少依据")&&
          !rows[3].querySelector("button")&&!rows[3].textContent.includes("FOREIGN_QUOTE")&&rows[3].textContent.includes("缺少依据"),"source grades or authorization widened");
        rows[0].querySelector("button").click();await settle();
        check(rows[0].textContent.includes("EXACT_FIRST")&&!multiBox.textContent.includes("WRONG_")&&rows[0].textContent.includes("RAW_FIRST")&&!rows[1].textContent.includes("RAW_FIRST")&&!multiBox.textContent.includes("WRONG_PARENT_QUOTE"),"wrong requirement excerpt leaked into assertion");
        rows[1].querySelector("button").click();await settle();
        check(rows[1].textContent.includes("RAW_SECOND")&&!rows[0].textContent.includes("RAW_FIRST")&&readCalls.at(-1).includes("ref="+proofNegative),"assertion selection reused first source");
        check(multiBox.textContent.includes("展示上限")&&multiBox.textContent.includes("12 / 20"),"display omissions changed coverage");
        const groupedPairing=multiBox.querySelector(".proof-pairing").textContent;
        check(groupedPairing.includes("1 项要求列有报告原句，其中 0 项的每句都有引文"),"pairing must count one requirement, not each fragment or a partial group");
        multiCard.querySelector(".proof-graph-link").click();await settle();
        const multiChart=multiBox.querySelector(".result-graph");
        check(multiChart.querySelector(".result-filter")&&multiChart.querySelectorAll(".result-path").length===1&&multiChart.textContent.includes("The base limit is 20.")&&
          !multiChart.textContent.includes("Returned: 100.")&&!multiChart.textContent.includes("未授权后续记录"),"selected sentence borrowed evidence from a sibling");
        check(!multiBox.textContent.includes("RAW_SECOND")&&!multiCard.querySelector(".proof-relation"),"source leaked on graph switch");
        button(multiChart,"显示全部").click();await settle();
        check(!multiChart.querySelector(".result-filter")&&!multiChart.querySelector(".proof-slice")&&multiChart.querySelectorAll(".result-path").length===2,"clear filter failed");
        const fullGraph=await graphOf(multiBox);
        const unauthorized=[...fullGraph.querySelectorAll(".causal-event")].find(e=>e.textContent.includes("未授权后续记录"));
        check(unauthorized&&!unauthorized.querySelector(".causal-proof"),"unlinked fragment granted graph raw access");
        async function openMultiNode(label,ref,raw){
          const link=[...fullGraph.querySelectorAll(".path-node")].find(e=>e.textContent.includes(label));
          check(link,"missing graph node "+label);link.click();await settle();
          const record=document.activeElement;check(record.classList.contains("causal-event")&&record.textContent.includes(label),"graph focused wrong event");
          record.querySelector(".causal-proof").click();await settle();
          check(record.textContent.includes(raw)&&readCalls.at(-1).includes("ref="+ref)&&!fullGraph.textContent.includes("WRONG_PARENT_QUOTE")&&!fullGraph.textContent.includes("WRONG_SECOND_PARENT"),"graph raw read borrowed requirement's quotation");
        }
        await openMultiNode("V1 文件读取",proofOne,"RAW_FIRST");
        await openMultiNode("第二来源读取",proofNegative,"RAW_SECOND");
        check(!fullGraph.textContent.includes("RAW_FIRST"),"previous node raw receipt survived source switch");
        multiChart.querySelector(".proof-source").click();await settle();
        check(multiChart.querySelector(".proof-original-excerpt")?.innerText==="EXACT_FIRST"&&!multiBox.textContent.includes("WRONG_"),"graph did not select the precise statement quote");
        const multiGraphTab=multiBox.querySelector('[role=tab][aria-selected=true]');
        multiGraphTab.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true}));await settle();
        check(!multiBox.textContent.includes("RAW_FIRST")&&!multiBox.querySelector(".proof-slice"),"keyboard tab switch retained raw source");
        denyFragment=true;rows[0].querySelector("button").click();await settle();
        check(rows[0].querySelector("[role=alert]")?.textContent.includes("当前无权查看")&&!rows[0].textContent.includes("RAW_FIRST"),"source revocation retained fragment raw bytes");
        denyFragment=false;
        checkCoverageWidths(multiBox.querySelector(".host-facts"));
        multiView.value={acceptance:unknown,versionId:"two",model:undefined,index:second};await settle();
        check(!multiBox.textContent.includes("The max limit is 100.")&&!multiBox.querySelector(".assertion")&&!multiBox.querySelector(".proof-slice"),"fragment was inherited by another version");
        multiApp.unmount();

        // The report explicitly combines two otherwise separate findings.
        // Neither order, a shared receipt, nor the presence of a tool graph
        // is needed to show this reasoning, and the inference is not a verdict.
        group.value=undefined;
        const calcBox=document.createElement("div");document.body.append(calcBox);
        const monthId="a-"+"b".repeat(64);
        const month="月付价格为 8 元。",year="年付价格为 80 元。",saving="按月付 12 个月计算，年付可省 16 元。";
        const inputs=[{factId:"req",claimId:monthId},{factId:"req-shared"}];
        const calculation=ref(inputs);
        const calcModel={items:[{factId:"req",claimId:monthId,text:month,surface:"line",citationState:"native_observation",proofRef:proofOne,evidenceText:"月费 8 元。"}]};
        const calcApp=createApp({render:()=>h(HostAcceptancePanel,{acceptance:registered,versionDetail:true,versionId:"one",taskId:"t1",employeeId:"e1",api,
          requirementAssertions:calcModel,
          requirementSources:[{factId:"req-shared",source:"main",label:"操作不属于结论",evidenceText:year,citationState:"native_observation"}],
          requirementClaims:[{factId:"req-shared",text:year,citationState:"native_observation"},
            {factId:"unknown-req",text:saving,citationState:"unlinked",basedOn:calculation.value}]
        })});
        calcApp.use(vaporInteropPlugin);calcApp.config.errorHandler=e=>errors.push(String(e));calcApp.mount(calcBox);await settle();
        const answer=calcBox.querySelector(".proof-conclusion");
        check(answer.querySelector("strong").innerText===saving&&answer.innerText.includes(month)&&answer.innerText.includes(year)&&!answer.querySelector(".proof-source"),"derived answer hidden or granted a synthetic source");
        answer.querySelector(".proof-graph-link").click();await settle();
        const diagram=calcBox.querySelector(".result-graph"),formula=diagram.querySelector(".result-path");
        check(diagram.querySelectorAll(".result-path").length===1&&formula.querySelectorAll(".basis-node").length===2&&
          formula.querySelector(".result-node").innerText.includes(saving)&&formula.innerText.includes("未经独立验证")&&
          formula.innerText.includes(month)&&formula.innerText.includes(year)&&formula.innerText.includes("共用原记录的另一项")&&!formula.innerText.includes("操作不属于结论"),"missing premises or result treated as program proof");
        const sources=[...formula.querySelectorAll(".basis-node")].map(el=>el.getBoundingClientRect()),out=formula.querySelector(".result-node").getBoundingClientRect();
        check(sources[1].top>=sources[0].bottom&&(innerWidth<500?out.top>=sources[1].bottom:out.left>=sources[1].right),"multi-premise graph overlaps");
        check(diagram.scrollWidth<=diagram.clientWidth+2,"multi-premise graph overflow");
        formula.querySelectorAll(".proof-source")[1].click();await settle();
        check(formula.querySelector(".proof-original-excerpt")?.innerText==="另一要求的摘录","shared receipt opened another statement");
        for(const invalid of [[inputs[0],{factId:"missing"}],[inputs[0],inputs[0]],[{factId:"another",claimId:monthId}],[{factId:"unknown-req"}]]){
          calculation.value=invalid;await settle();
          check(!diagram.querySelector(".result-path")&&!diagram.innerText.includes("报告推断"),"lost or ambiguous premise created a partial derivation");
        }
        calcApp.unmount();

        // The compact task report must remain lazy; one exact detail GET
        // retrieves these same fragments without rewriting the report body.
        const compactBox=document.createElement("div");document.body.append(compactBox);
        const compactReads=[];
        const compactApi=async(path,method)=>{
          compactReads.push(path);check(method==="GET"&&path.endsWith("/t1/delivery-versions/one"),"compact fragment display fetched unrelated data");
          return {id:"one",text:"V1 精确正文",hostAcceptance:registered,hostCausalIndex:multiGraph,hostRequirementAssertions:multiModel};
        };
        const compactApp=createApp({render:()=>h(TaskDetail,{task:report(v1),employeeId:"e1",api:compactApi})});
        compactApp.use(vaporInteropPlugin);compactApp.config.errorHandler=e=>errors.push(String(e));compactApp.mount(compactBox);await settle();
        check(!compactBox.querySelector(".assertion")&&compactReads.length===0,"compact current report fetched/exposed fragments before selection");
        const bodyBefore=compactBox.querySelector(".result-body").textContent;
        button(compactBox,"查看结论依据").click();await settle();
        check(compactReads.length===1&&compactBox.querySelectorAll(".assertion").length===4&&compactBox.querySelector(".result-body").textContent===bodyBefore,"version data lost fragments or modified the report body");
        compactApp.unmount();

        const rc=document.createElement("div");document.body.append(rc);
        const reportClaims=[{claimId:"r-"+"1".repeat(64),text:"报告台账为稳定版。",surface:"line",citationState:"native_observation",proofRef:proofOne},
          {claimId:"r-"+"2".repeat(64),text:"命令返回测试版。",surface:"table_cell",citationState:"tool_output",proofRef:proofTwo},
          {claimId:"r-"+"3".repeat(64),text:"WRONG_GRANT",surface:"line",citationState:"native_observation",proofRef:outsider}];
        const unknownWithGrants={...unknown,facts:[...unknown.facts,{id:"another",label:"记录",state:"observed",proofRef:proofOne}]};
        const reportCalls=[];const reportApi=async(path,method)=>{
          reportCalls.push(path);check(method==="GET","new report-only route wrote data");
          if(path.endsWith("/delivery-versions/two"))return {id:"two",text:"V2 正文",hostAcceptance:unknownWithGrants,hostReportCitations:reportClaims,hostCausalIndex:second};
          const ref=new URL(path,location.origin).searchParams.get("ref"),i=ref===proofOne?0:1;
          check(ref===proofOne||ref===proofTwo,"report-only raw source not granted");
          return {result:"RAW_"+i,reportCitationExcerpts:[{claimId:reportClaims[i].claimId,text:"EXACT_"+i}]};
        };
        const citationApp=createApp({render:()=>h(TaskDetail,{task:report({...v2,hostAcceptance:unknownWithGrants}),employeeId:"e1",api:reportApi})});
        citationApp.use(vaporInteropPlugin);citationApp.config.errorHandler=e=>errors.push(String(e));citationApp.mount(rc);await settle();
        check(reportCalls.length===0&&!rc.textContent.includes(reportClaims[0].text),"compact report-only evidence loaded eagerly");
        button(rc,"查看结论依据").click();await settle();
        const rs=rc.querySelector(".host-requirements"),rr=[...rs.querySelectorAll(".proof-conclusion")];
        check(rr.length===2&&reportCalls.length===1&&rc.textContent.includes("覆盖率未知")&&!rs.textContent.includes("WRONG_GRANT")&&
          rr[1].textContent.includes("工具返回")&&!rc.querySelector(".proof-pairing"),"scope/grades/grants changed");
        rr[0].querySelector("button").click();await settle();check(rr[0].textContent.includes("EXACT_0"),"first exact source missing");
        rr[1].querySelector("button").click();await settle();check(rr[1].textContent.includes("EXACT_1")&&!rc.textContent.includes("EXACT_0"),"source switched incorrectly");
        rc.querySelectorAll(".proof-tabs button")[1].click();await settle();check(!rc.querySelector(".proof-slice")&&!rc.querySelector(".result-path")&&!rc.querySelector(".result-filter"),"new report graph association invented");
        checkCoverageWidths(rc.querySelector(".host-facts"));citationApp.unmount();
        check(innerWidth===Number(new URLSearchParams(location.search).get("width")),"wrong real viewport");
        result.textContent="PASS";
      }catch(error){result.textContent=error.stack||String(error)}
    `);
    await server.listen();
    const addr=server.httpServer!.address();assert(addr&&typeof addr!=="string");
    for(const width of [390,1280]){
      const url:string="http://127.0.0.1:"+addr.port+"/.tmp/"+basename(dir)+"/index.html?width="+width;
      assert.equal(await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",url,join(dir,"profile-"+width),{width,height:844,timeoutMs:30000}),"PASS",width+"px");
    }
  } finally {await server.close();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
});
