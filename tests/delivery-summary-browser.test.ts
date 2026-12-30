import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import vue from "@vitejs/plugin-vue";
import { build } from "vite";
import { browserFixtureResult } from "./browser-fixture-result";

const fixture = String.raw`
import {createApp,h,nextTick,vaporInteropPlugin} from "vue";
import ChatMessage from "../web/src/ChatMessage.vue";
import "../web/src/style.css";
const check=(x,m)=>{if(!x)throw Error(m)};
const short="当前结果："+ "甲".repeat(440)+"末尾保留";
const lead="关键结论。\n\n"+"核查细节，原文未删除。\n\n".repeat(120)+"最后一句必须保留。";
const action="建议核对实际权限后执行。";
const caveat="注意：正式环境尚未核验。";
const full=lead+"\n\n**下一步**："+action+"\n\n"+caveat;
const make=(seq,text)=>({seq,role:"assistant",at:1000+seq,delivery:true,deliveryQuality:"full",conclusion:"success",text});
const finding="手动调整日期没有同步到里程碑，所以看不到延迟标签。历史记录的删除线已修复。";
const trace="一、根因与证据\n\n"+("构建号与接口字段已核对。\n".repeat(15));
const question="是否也要同步历史数据？";
const help=(seq,status)=>({seq,role:"assistant",delivery:true,taskNoticeId:"notice"+seq,
 text:"**需要你处理**\n\n"+finding+"\n\n"+trace+"\n\n"+question,
 tasks:[{id:"t"+seq,status,title:"排查里程碑延迟标签"}]});
const medium=finding+"\n\n"+trace+"\n\n**下一步**："+action;
const dense="版本没有问题。手动调整日期只影响本地记录，标题读取的源数据没有更新。历史日期的删除线已修复，正式环境还没发布。";
const points="- **删除线已修复**，开发环境验证通过。\n- 正式环境尚未发布。";
const rows=[make(1,short),make(2,full),help(3,"waiting"),help(4,"waiting"),help(5,"approval"),make(6,medium),
 {...make(7,finding+"\n\n"+trace+"\n\n"+caveat+"\n\n**有 1 项待你确认**\n\n- A · 确认环境"),deliveryQuality:"partial"},
 {...help(8,"waiting"),text:"**需要你处理**\n\n"+finding+"\n\n"+trace+"\n\n最后一段仍需处理，不能推断要点。"},
 make(9,dense),make(10,"源数据没有更新。\n\n"+points+"\n\n"+trace+"\n\n**下一步**："+action),
 {role:"assistant",seq:11,text:dense},make(12,"查询已恢复。\n\n**下一步**："+action),
 {...make(13,"查询已恢复。\n\n"+points+"\n\n- 移动端未验证。\n- 退款未覆盖。"),deliveryQuality:"partial"}];
const app=createApp({render:()=>h("main",{class:"chat-column"},rows.map(message=>h(ChatMessage,{key:message.seq,message,name:"BOT",
 taskStatus:{t3:"done",t4:"waiting",t5:"approval",t8:"waiting"}})))});
app.use(vaporInteropPlugin);const errors=[];app.config.errorHandler=e=>errors.push(String(e));app.mount("#app");
const pause=async()=>{await nextTick();await new Promise(r=>setTimeout(r,30));await nextTick();check(!errors.length,errors.join(";"));};
(async()=>{
 await pause();
 const one=document.querySelector('[data-message-seq="1"]'),two=document.querySelector('[data-message-seq="2"]');
 check(innerWidth===390||innerWidth===1280,"wrong viewport");
 check(one.textContent.includes("末尾保留")&&!one.querySelector(".chat-report-toggle"),"ordinary 440-character answer must remain visible");
 const block=two.querySelector(".chat-reply-fold"),button=two.querySelector(".chat-report-toggle");
 check(block.classList.contains("collapsed")&&button.getAttribute("aria-expanded")==="false","long receipt is not folded");
 check(block.textContent.includes("最后一句必须保留。"),"long receipt has been actually truncated, not visually collapsed");
 check(!block.textContent.includes(action)&&two.textContent.split(action).length===2&&two.textContent.includes(caveat),"nextAction or caveat hidden or duplicated in collapsed block");
 button.click();await pause();
 check(!block.classList.contains("collapsed")&&button.getAttribute("aria-expanded")==="true"&&block.textContent.includes("最后一句必须保留。"),"cannot expand complete original answer");
 button.click();await pause();
 check(block.classList.contains("collapsed"),"cannot fold again");
 const row=n=>document.querySelector('[data-message-seq="'+n+'"]');
 const old=row(3),live=row(4);
 check(old.innerText.includes(finding)&&!old.innerText.includes("构建号")&&!old.innerText.includes("需要你处理")&&!old.innerText.includes(question),"finished task still shows old request or trace");
 check(live.innerText.includes(finding)&&live.innerText.includes(question)&&!live.innerText.includes("构建号"),"pending question buried in trace");
 live.querySelector(".chat-report-toggle").click();await pause();
 check(live.innerText.includes("构建号")&&live.innerText.split(question).length===2&&!old.innerText.includes("构建号"),"expanded details lost or wrong message expanded");
 check(row(5).innerText.includes("构建号")&&!row(5).querySelector(".chat-report-toggle"),"approval scope must stay visible");
 check(row(6).innerText.includes(action)&&row(6).innerText.includes(finding)&&!row(6).innerText.includes("构建号"),"medium receipt needs answer and next action only");
 check(row(7).innerText.includes(caveat)&&row(8).innerText.includes("最后一段仍需处理"),"unstructured limits or pending request hidden");
 const prose=row(9).querySelectorAll(".chat-reply-fold .markdown-body > p");
 check(prose.length===3&&[...prose].map(p=>p.textContent).join("")===dense,"dense reply lost text or paragraph breaks");
 check(Number(getComputedStyle(prose[0]).fontWeight)>Number(getComputedStyle(prose[1]).fontWeight)&&
   prose[1].getBoundingClientRect().top-prose[0].getBoundingClientRect().bottom>=6,"missing hierarchy or paragraph spacing");
 check(row(11).querySelectorAll(".markdown-body > p").length===1&&!row(11).querySelector(".task-answer"),"ordinary chat reflowed");
 const multi=row(10);
 check(multi.querySelectorAll("li").length===2&&multi.querySelector("li strong")?.innerText==="删除线已修复"&&
   multi.innerText.includes("正式环境尚未发布")&&!multi.innerText.includes("构建号")&&multi.innerText.includes(action),"secondary answer hidden with evidence");
 multi.querySelector(".chat-report-toggle").click();await pause();
 check(multi.innerText.includes("构建号")&&multi.innerText.split("删除线已修复").length===2,"expanded answer duplicated or omitted a point");
 check(row(12).querySelector(".chat-reply-tail")?.innerText.includes(action)&&!row(12).querySelector(".chat-report-toggle"),"short next action missing");
 const limits=row(13).querySelector("ul + ul");
 check(limits?.innerText.includes("退款未覆盖")&&parseFloat(getComputedStyle(limits).paddingTop)>0,"limits not separated from results");
 for(const n of [9,10,12,13]){const bubble=row(n).querySelector(".chat-bubble");check(bubble.scrollWidth<=bubble.clientWidth+1,"task bubble overflow "+n);}
 document.querySelector("#result").textContent="PASS";
})().catch(e=>document.querySelector("#result").textContent="FAIL "+(e.stack||e.message));
`;
test("Chromium keeps conclusions, live questions and limitations visible while folding task details",{skip:process.env.VEGA_TEST_CHROME!=="1",timeout:90000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-summary-receipt-"));
 const entry=resolve("tests/__delivery_summary_fixture__.js");
 const assets=new Map<string,{type:string,body:Buffer|string}>();
 const server=createServer((req,res)=>{const a=assets.get(req.url||"/");res.writeHead(a?200:404,{"content-type":a?.type||"text/plain"});res.end(a?.body);});
 try {
  await build({configFile:false,logLevel:"silent",plugins:[vue(),{name:"delivery-summary-fixture",resolveId:id=>id===entry?id:undefined,load:id=>id===entry?fixture:undefined}],
    define:{"process.env.NODE_ENV":'"production"',__VEGA_BUILD_VERSION__:'"fixture"',__VEGA_BUILD_TIME__:'"fixture"'},
    build:{lib:{entry,name:"summary",formats:["iife"],fileName:()=>"fixture.js",cssFileName:"fixture"},rollupOptions:{output:{inlineDynamicImports:true}},outDir:dir}});
  assets.set("/fixture.js",{type:"text/javascript",body:await readFile(join(dir,"fixture.js"))});
  assets.set("/fixture.css",{type:"text/css",body:await readFile(join(dir,"fixture.css"))});
  assets.set("/",{type:"text/html;charset=utf-8",body:'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><main id="app"></main><output id="result">pending</output><script src="/fixture.js"></script>'});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));const addr=server.address();assert(addr&&typeof addr!=="string");
  for(const width of [390,1280])assert.equal(await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium","http://127.0.0.1:"+addr.port+"/",join(dir,"profile-"+width),{width,height:844,timeoutMs:30000}),"PASS","viewport "+width);
 }finally{if(server.listening)await new Promise<void>(r=>server.close(()=>r()));await rm(dir,{recursive:true,force:true,maxRetries:3});}
});
