import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createServer } from "vite";
import vue from "@vitejs/plugin-vue";
import { causalDisplay } from "../web/src/host-causal-display.js";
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
  assert.equal(exact.items.length,40);assert.equal(exact.exact,true);assert.equal(exact.items[39].reasonLabel,"此前结果已失效");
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

test("real Chromium causal chain uses the selected frozen version, explicit relationships, and exact authorized evidence",{
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout:90000,
},async()=>{
  const root=process.cwd(),temp=join(root,".tmp");await mkdir(temp,{recursive:true});
  const dir=await mkdtemp(join(temp,"host-causal-browser-"));
  const server=await createServer({configFile:false,root,plugins:[vue()],server:{host:"127.0.0.1",port:0,watch:null},logLevel:"error"});
  try {
    await writeFile(join(dir,"index.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><div id="summary"></div><pre id="result">pending</pre><script type="module" src="./fixture.js"></script>');
    await writeFile(join(dir,"fixture.js"),String.raw`
      import {createApp,h,nextTick,ref,vaporInteropPlugin} from "vue";
      import DeliveryVersions from "/web/src/DeliveryVersions.vue";
      import HostAcceptancePanel from "/web/src/HostAcceptancePanel.vue";
      import "/web/src/style.css";
      const result=document.querySelector("#result"), errors=[];
      const check=(ok,msg)=>{if(!ok)throw Error(msg)};
      const settle=async()=>{await new Promise(r=>setTimeout(r,15));await nextTick();await nextTick();check(!errors.length,errors.join("\n"))};
      const proofOne="pr-"+"1".repeat(64), proofTwo="pr-"+"2".repeat(64), outsider="pr-"+"f".repeat(64);
      const allIssues=[
        {id:"r2",label:"有明确来源的未公开材料",state:"not_disclosed",reason:"source_not_disclosed"},
        {id:"r3",label:"另一个待确认需求",state:"unknown",reason:"ambiguous_result"},
        ...Array.from({length:10},(_,i)=>({id:"extra-"+i,label:"完整冻结缺口 "+i,state:"unknown",reason:"missing_result"}))
      ];
      const registered={kind:"host_checked",semantic:"not_performed",factsVersion:1,scope:"registered",requiredCount:20,
        counts:{pending:1,observed:6,condition_met:4,failed:4,unknown:3,waived:0,not_disclosed:2},
        coverage:{version:1,denominator:20,evidenceCount:12,programVerifiedCount:4,investigatedCount:16,notDisclosedCount:2,issues:{total:12,items:allIssues.slice(0,8),omitted:4,unnamedCount:0}},
        facts:[
          {id:"req",requirementId:"r1",label:"已有确定性检查",state:"condition_met",proofRef:proofOne,availability:"captured",requirementSource:"user_explicit",evidenceState:"linked",investigated:true},
          {id:"negative",requirementId:"r2",label:"有明确来源的未公开材料",state:"not_disclosed",availability:"sensitive_omitted",requirementSource:"model_registered",evidenceState:"linked",investigated:true},
          {id:"unknown-req",requirementId:"r3",label:"另一个待确认需求",state:"unknown",evidenceState:"unconfirmed",investigated:true},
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
      const first={version:1,completeness:"bounded",total:9,omitted:3,events:[
        node("read","V1 文件读取", "main","opaque-main",2,"observation","observed_at",{relation:"read_after_write",after:{id:"write"},proofRef:proofOne}),
        node("write","V1 写入", "main","opaque-main",1,"action","invalidated",{invalidatedBy:{id:"change"}}),
        node("change","V1 后续修改", "main","opaque-main",3,"action","observed_at"),
        node("failed","V1 作业未完成", "expert","opaque-e1",1,"process","failure",{relation:"job_completed",after:{unavailable:true},proofRef:outsider}),
        node("unknown","V1 待确认材料 "+"longname".repeat(40), "expert","opaque-e1",2,"observation","unknown",{relation:"same_tab_observed_later",after:{id:"write"}}),
        node("invalid","V1 失效原因不明", "expert","opaque-e2",1,"observation","invalidated"),
      ]};
      const second={version:1,completeness:"recorded_subset",total:null,omitted:null,events:[
        node("read","V2 独立观察", "main","opaque-v2",1,"observation","unknown",{proofRef:proofTwo,relation:"check_launched_after_edit",after:{id:"CAP_NOT_RETAINED"}})
      ]};
      let holdProof,holdVersion,releaseProof,releaseVersion;
      const requests=[],group=ref(undefined);
      const api=async(path,method="GET",_args,opts)=>{
        requests.push(path);check(method==="GET","causal viewer mutated task");
        const prefix=group.value?"/groups/g1/tasks/e1/t1/delivery-versions/":"/employees/e1/tasks/t1/delivery-versions/";
        check(path.startsWith(prefix),"wrong owner/group route "+path);
        if(path.includes("/proof?")){
          if(group.value)throw Error("readonly shared viewer");
          if(path.includes("/one/proof?ref="+proofOne)){
            return path.endsWith("offset=0")?{result:"V1_ORIGINAL",next:11}: {result:"_PAGE2"};
          }
          if(path.includes("/two/proof?ref="+proofTwo)){
            if(holdProof)await new Promise(r=>releaseProof=r);
            return {result:"V2_PRIVATE_STALE"};
          }
          throw Error("ungranted proof requested");
        }
        if(path===prefix+"one")return {id:"one",text:"V1 精确正文",hostAcceptance:v1.hostAcceptance,hostCausalIndex:first,hostCoverageIssues:{total:12,items:allIssues,omitted:0,unnamedCount:0}};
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
      function button(root,label){return [...root.querySelectorAll("button")].find(b=>b.textContent.trim()===label)}
      async function openVersion(id){const r=versionRow(id),b=button(r,"查看正文");check(b,"version row not available "+id);b.click();await settle();return r}
      async function graphOf(r){const graph=r.querySelector(".host-causal-index");check(graph,"exact selected graph absent");if(!graph.open){graph.querySelector("summary").click();await settle();}return graph}
      async function factsOf(r){const panel=r.querySelector(".host-facts");check(panel,"selected version facts absent");if(!panel.open){panel.querySelector("summary").click();await settle();}return panel}
      function metric(panel,key){return panel.querySelector('[data-rate="'+key+'"]')}
      function checkCoverageWidths(panel){for(const el of [panel,...panel.querySelectorAll(".host-fact-section,.coverage-rates,.coverage-rate,.fact-list,.fact-row")])check(el.scrollWidth<=el.clientWidth+2,"coverage overflow "+el.className+" "+innerWidth)}
      function checkWidths(graph){for(const el of [graph,...graph.querySelectorAll(".causal-source,.causal-event,.causal-relations,.causal-endpoint")])check(el.scrollWidth<=el.clientWidth+2,"causal overflow "+el.className+" "+innerWidth)}
      try {
        await settle();check(!document.querySelector("#summary .host-causal-index"),"graph leaked into current/chat summary");
        const legacyPanel=await factsOf(document.querySelector("#summary"));
        check(metric(legacyPanel,"coverage").textContent.includes("本版未独立记录")&&!metric(legacyPanel,"coverage").textContent.includes("%"),"historical coverage inferred");
        let r=await openVersion("one"), panel=await factsOf(r);
        check(metric(panel,"coverage").textContent.includes("已登记项覆盖率")&&metric(panel,"coverage").textContent.includes("60%")&&metric(panel,"coverage").textContent.includes("12 / 20"),"wrong bounded requirement coverage");
        check(metric(panel,"verified").textContent.includes("20%")&&metric(panel,"verified").textContent.includes("4 / 20"),"program verification conflated with evidence");
        check(panel.textContent.includes("不是全部潜在要求")&&panel.textContent.includes("已调查 16 / 20 项")&&panel.textContent.includes("遗漏数量不等于未覆盖需求数"),"misleading scope or omission");
        const requirement=panel.querySelector(".host-requirements"),execution=panel.querySelector(".host-execution");
        check(requirement.textContent.includes("明确未公开")&&requirement.textContent.includes("用户明确要求")&&requirement.textContent.includes("执行方登记")&&requirement.textContent.includes("结果证据待确认"),"missing requirement provenance/negative/unknown");
        check(!requirement.textContent.includes("无关工具失败")&&execution.textContent.includes("无关工具失败")&&execution.textContent.includes("操作失败 / 未完成"),"tool failure counted as requirement failure");
        check(!execution.textContent.includes("确定性条件满足")&&!execution.querySelector(".coverage-rate"),"execution shows a coverage metric");
        const issueList=requirement.querySelector(".requirement-issues");check(issueList,"version detail issues missing");
        issueList.querySelector("summary").click();await settle();
        check(issueList.querySelectorAll("li").length===8&&!issueList.textContent.includes("完整冻结缺口 9"),"initial exact list not bounded");
        check(issueList.querySelector("button"),"omitted actual issues cannot be expanded");
        issueList.querySelector("button").click();await settle();
        check(issueList.querySelectorAll("li").length===12&&issueList.textContent.includes("完整冻结缺口 9")&&!issueList.textContent.includes("无关工具失败"),"full exact issue list not exposed or tool noise included");
        button(requirement,"查看原始回执").click();await settle();
        check(requirement.textContent.includes("V1_ORIGINAL")&&!execution.textContent.includes("V1_ORIGINAL"),"duplicate proof fragment crossed grouped facts");
        button(execution,"查看原始回执").click();await settle();
        check(!requirement.textContent.includes("V1_ORIGINAL")&&execution.textContent.includes("V1_ORIGINAL"),"source disclosure not scoped to its opened row");
        checkWidths(panel);checkCoverageWidths(panel);
        let graph=await graphOf(r);
        check(r.querySelector(".draft-preview")?.textContent.includes("V1 精确正文"),"wrong selected report");
        check(graph.textContent.includes("本版留存 6 条")&&graph.textContent.includes("3 条未纳入本版"),"capped counts missing");
        check(graph.textContent.includes("来源内先后不等于因果证明")&&graph.textContent.includes("不同来源不推断全局先后"),"sequence presented as causal proof");
        check(graph.textContent.includes("失败 / 未完成")&&graph.textContent.includes("已失效")&&graph.textContent.includes("待确认"),"missing event states");
        check(graph.textContent.includes("影响来源未确定")&&graph.textContent.includes("关联端点未留存或本版不可见"),"missing unknown/endpoints");
        check(!graph.textContent.includes("opaque-main")&&!graph.textContent.includes("CAP_NOT_RETAINED"),"raw hidden endpoint/scope shown");
        check(graph.querySelectorAll(".causal-endpoint").length===2,"missing or cross-source target became a link");
        const main=graph.querySelector(".causal-source");
        check([...main.querySelectorAll(".causal-order")].map(x=>x.textContent.trim()).join(",")==="源内顺序 1,源内顺序 2,源内顺序 3","not explicit local order");
        const readRow=[...graph.querySelectorAll(".causal-event")].find(el=>el.textContent.includes("V1 文件读取"));
        readRow.querySelector(".causal-endpoint").click();await settle();
        check(document.activeElement?.classList.contains("causal-event")&&document.activeElement.textContent.includes("V1 写入"),"endpoint selected wrong record");
        check(graph.querySelectorAll(".causal-proof").length===1,"proof button not restricted to exact available acceptance ref");
        readRow.querySelector(".causal-proof").click();await settle();
        check(graph.textContent.includes("V1_ORIGINAL")&&requests.at(-1).includes("/one/proof?ref="+proofOne),"wrong V1 proof");
        button(graph,"读取下一段").click();await settle();check(graph.textContent.includes("V1_ORIGINAL_PAGE2"),"exact authorized pagination lost");
        checkWidths(graph);
        r=await openVersion("two");panel=await factsOf(r);
        check(panel.textContent.includes("完整要求范围未知")&&panel.textContent.includes("未确定可统计的完整需求"),"unknown scope presented as complete");
        check(!panel.querySelector(".fact-counts")&&!panel.querySelector(".coverage-rate-track")&&!metric(panel,"coverage").textContent.includes("%")&&!metric(panel,"verified").textContent.includes("%"),"0/0 displayed as a percent or six zeros");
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
