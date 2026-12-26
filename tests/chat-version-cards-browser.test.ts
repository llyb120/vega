import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve,join } from "node:path";
import { createServer } from "node:http";
import { build } from "vite";
import vue from "@vitejs/plugin-vue";
import { browserFixtureResult } from "./browser-fixture-result";

const fixture=String.raw`
import {createApp,h,ref,nextTick,vaporInteropPlugin} from "vue";
import ChatMessage from "../web/src/ChatMessage.vue";
import {foldChatVersionCards,chatVersionPeer} from "../shared/chat-version-cards";
import {formatDeliveryVersionHeading,isFinalDeliveryVersionStatus} from "../shared/delivery-version-history";
import "../web/src/style.css";
const root=document.getElementById("app"), result=document.getElementById("result");
const check=(ok,msg)=>{if(!ok)throw Error(msg)};
const req=(seq,n,notice)=>({role:"assistant",seq,at:1000+seq,text:"需求选择 "+n,delivery:true,taskNoticeId:notice,decisionSeq:n,
  requirementNoticeVersion:{id:"req:"+n,family:"req",number:n},tasks:[{id:"requirement",title:"任务意图",status:"waiting"}],topicTaskId:"requirement"});
const report=(seq,n,status)=>({role:"assistant",seq,at:1000+seq,text:(isFinalDeliveryVersionStatus(status)&&!(n===1&&["final","skipped_by_setting"].includes(status))?"**"+formatDeliveryVersionHeading(n,status)+"**\n\n":"")+"报告结论 V"+n,taskNoticeId:"report-"+n,
  delivery:true,deliveryVersion:{id:"report"+n,number:n,status,revisionFamily:"report-frame"},topicTaskId:"report",
  tasks:[{id:"report",title:"报告",status:status==="final"?"done":"waiting"}],
  files:[{name:"V"+n+".txt",url:"/api/files/V"+n+".txt",size:10}]});
const old=req(1,1,"r-old"), current=req(5,2,"r-new"), draft=report(2,1,"gaps"), accepted=report(4,2,"accepted"), failed=report(8,3,"unavailable");
const plain={role:"user",seq:3,at:1003,text:"独立普通消息"};
const rows=ref([plain,{...current,chatVersionPeers:[chatVersionPeer(old),chatVersionPeer(current)]},
  {...failed,chatVersionPeers:[chatVersionPeer(draft),chatVersionPeer(accepted),chatVersionPeer(failed)]}]);
const task={id:"requirement",title:"任务意图",status:"waiting",waiting:"需求选择 2",attentionSeq:2,waitingNoticeId:"r-new",createdAt:1000,
  waitingAssist:{kind:"choice",capturedAt:123,options:[{label:"选择新方案",value:"next"},{label:"保持现状",value:"hold"}]}};
const tasks=ref([task,{id:"report",title:"报告",status:"waiting",deliveryVersions:[draft.deliveryVersion,accepted.deliveryVersion,failed.deliveryVersion]}]);
const calls=[],links=[],errors=[], allowRead=ref(true);
async function api(path,method,payload){
  calls.push([path,method,payload]);
  if(method==="POST")return {};
  const id=path.split("/").at(-1);
  return {id,text:"历史精确正文 "+id,files:[{name:id+".bin",size:42}]};
}
const app=createApp({render:()=>h("main",{class:"chat-scroll"},
  foldChatVersionCards(rows.value).map(m=>h(ChatMessage,{key:m.chatVersionCard?.key||m.seq,message:m,name:"BOT",employeeId:"e",tasks:tasks.value,
    taskStatus:{requirement:"waiting",report:"waiting",adaptive:"done",real:"done",active:"running",media:"done"},canAnswer:true,canAcceptInterim:true,quotable:true,reportApi:allowRead.value?api:undefined,onTask:(id,target)=>links.push([id,target])})))});
app.use(vaporInteropPlugin); app.config.errorHandler=e=>errors.push(String(e));app.mount(root);
const turn=async()=>{await nextTick();await new Promise(r=>setTimeout(r,15));await nextTick();check(!errors.length,errors.join(";"))};
const card=seq=>root.querySelector('[data-message-seq="'+seq+'"]');
const open=(el,label)=>{const b=[...el.querySelectorAll("button")].find(b=>b.getAttribute("aria-label")===label||b.textContent.trim()===label);check(b,"missing "+label);b.click();};
(async()=>{
  await turn();
  check(innerWidth===390||innerWidth===1280,"wrong viewport "+innerWidth);
  check(root.querySelectorAll("article.chat-message").length===3,"duplicate or empty row");
  check(!card(1)&&!card(2)&&!card(4)&&card(3)&&card(5)&&card(8),"incorrect latest-slot anchors");
  check(card(5).querySelector(".chat-version-card").dataset.versionId==="req:2","not latest requirement");
  check(card(5).querySelectorAll(".assist-option").length===2,"new valid choices hidden");
  check(card(8).querySelector(".chat-version-card").dataset.versionId==="report3"&&card(8).textContent.includes("复核未完成"),"failed latest mislabeled");
  open(card(5),"上一版");await turn();
  check(card(5).querySelector(".chat-version-card").dataset.versionId==="req:1"&&!card(5).querySelector(".assist-option"),"stale choice active");
  open(card(5),"下一版");await turn();
  check(card(5).querySelectorAll(".assist-option").length===2,"actual live choice disappeared");
  open(card(8),"上一版");await turn();
  check(card(8).querySelector(".chat-version-card").dataset.versionId==="report2"&&card(8).textContent.includes("已接受部分交付"),"accepted version relabeled");
  check(card(8).textContent.includes("V2.txt")&&!card(8).textContent.includes("V3.txt"),"old selection shows latest attachment");
  open(card(8),"查看本版全文与附件");await turn();
  check(calls.at(-1)[0]==="/employees/e/tasks/report/delivery-versions/report2"&&card(8).textContent.includes("历史精确正文 report2"),"wrong historical version read");
  check(card(8).querySelector('a[download="report2.bin"]')?.getAttribute("href")==="/api/employees/e/tasks/report/delivery-versions/report2/files/0","wrong historical file");
  allowRead.value=false;await turn();
  check(!card(8).textContent.includes("历史精确正文 report2")&&!card(8).querySelector('a[download="report2.bin"]'),"revoked version reader retained body or links");
  allowRead.value=true;await turn();
  check(!card(8).textContent.includes("历史精确正文 report2"),"restored reader reused a stale detail without an authorized fetch");
  open(card(8),"查看本版全文与附件");await turn();
  card(8).dispatchEvent(new CustomEvent("vega-select-version",{detail:{seq:2}}));await turn();
  check(card(8).querySelector(".chat-version-card").dataset.versionId==="report1"&&!card(8).textContent.includes("历史精确正文 report2"),"old quote did not select exact version or retained wrong body");
  const final=report(10,4,"final");
  final.text+="\n\n"+("已核对当前版本的可用结论与现场事实。\n\n").repeat(55)+"正文末尾完整保留。\n\n**下一步**：检查当前版本入口。\n\n限制：未验证其它现场。";
  rows.value=[...rows.value,old,draft,accepted,final];await turn();
  check(!card(8)&&card(10)&&card(10).querySelector(".chat-version-card").dataset.versionId==="report4","new actual revision not at latest slot");
  check(root.querySelectorAll("article.chat-message").length===3,"scrollback caused duplicate versions");
  check(!card(10).querySelector(".chat-vh-body").textContent.includes(formatDeliveryVersionHeading(4,"final")),"real host final banner duplicated inside card");
  let folded=card(10).querySelector(".chat-vh-body .chat-reply-fold");
  check(folded?.classList.contains("collapsed"),"long final receipt should keep existing summary fold");
  check(!folded.textContent.includes("下一步")&&card(10).querySelector(".chat-vh-body").textContent.includes("检查当前版本入口"),"next action must sit outside the collapsed lead");
  check(card(10).querySelector(".chat-vh-body").textContent.includes("未验证其它现场。"),"following caveat lost");
  card(10).querySelector(".chat-report-toggle").click();await turn();
  check(!card(10).querySelector(".chat-vh-body .chat-reply-fold").classList.contains("collapsed")&&card(10).querySelector(".chat-vh-body .chat-reply-fold").textContent.includes("正文末尾完整保留"),"exact version full receipt lost");
  open(card(10),"上一版");await turn();open(card(10),"下一版");await turn();
  check(card(10).querySelector(".chat-vh-body .chat-reply-fold").classList.contains("collapsed"),"expanded state leaked across revisions");
  // Host upsert preserves seq/at. The display-only card still belongs after the supplement.
  const revised={...report(10,5,"final"),updatedAt:1020,
    chatVersionManifest:[final.deliveryVersion]};
  rows.value=[...rows.value.filter(m=>m.seq!==10),revised,{role:"user",seq:11,at:1011,text:"补充后再提交新版"}];await turn();
  check([...root.querySelectorAll("article.chat-message")].map(el=>el.dataset.messageSeq).join(",")==="3,5,11,10","same seq upsert stayed above supplement");
  check(card(10).querySelector(".chat-version-card").dataset.versionId==="report5","same seq upsert displayed old version");
  tasks.value=[{...task,canControl:false},tasks.value[1]];await turn();
  check(!card(5).querySelector(".assist-option"),"read-only task offered active decision");
  const widths=[...root.querySelectorAll(".chat-version-card,.chat-vh-nav,.chat-vh-btn")].map(el=>el.getBoundingClientRect());
  check(widths.every(r=>r.right<=document.documentElement.clientWidth+1&&r.left>=0),"mobile or desktop overflow");

  // A regular task notification has a footer but no version identity. Missing
  // version/detail IDs must never mount the exact report body (undefined===undefined).
  rows.value=[...rows.value,{role:"assistant",seq:12,at:1022,text:"普通任务通知无版本",tasks:[{id:"plain",title:"普通任务",status:"running"}]}];
  await turn();
  check(card(12)?.textContent.includes("普通任务通知无版本")&&card(12).querySelector(".chat-task-link"),"ordinary non-version task footer crashed");
  check(!card(12).querySelector(".chat-vh-body")&&!card(12).querySelector(".chat-version-card"),"ordinary task created a false version detail");
  // Actual adaptive status labels/reason must belong to the selected version,
  // not the latest message. Both successful shortcut outcomes are terminal.
  const adaptive=(seq,n,status,reason)=>{
    const row=report(seq,n,status);
    return {...row,taskNoticeId:"adaptive-"+n,topicTaskId:"adaptive",
      text:(isFinalDeliveryVersionStatus(status)?"**"+formatDeliveryVersionHeading(n,status)+"**\n\n":"")+"版本正文 "+n+"\n"+("原稿文字完整保留。\n\n").repeat(95)+"\n\n**下一步**：真实后续 "+n,
      delivery:isFinalDeliveryVersionStatus(status),deliveryQuality:isFinalDeliveryVersionStatus(status)?"full":undefined,conclusion:isFinalDeliveryVersionStatus(status)?"success":undefined,
      deliveryVersion:{id:"adaptive-v"+n,number:n,status,revisionFamily:"adaptive-frame",deliveryReviewReason:[reason]},
      deliveryReviewReason:[reason],deliveryReviewStatus:status==="reviewing"?"pending_review":status,
      tasks:[{id:"adaptive",title:"自适应复核",status:status==="reviewing"?"running":"done"}]};
  };
  const p1=adaptive(14,1,"reviewing","private_provisional"),p2=adaptive(15,2,"program_validated","program_proof"),p3=adaptive(16,3,"skipped_low_risk","low_risk_text");
  tasks.value=[...tasks.value,{id:"adaptive",title:"自适应复核",status:"done",deliveryVersions:[p1.deliveryVersion,p2.deliveryVersion,p3.deliveryVersion]}];
  // A delayed older state for the SAME immutable program-validated report
  // has a different body and file and newer transport timestamp.
  const oldProgram={...p2,updatedAt:9999,text:"PRIVATE_STALE_PROGRAM",delivery:false,deliveryQuality:undefined,
    deliveryReviewReason:["private_provisional"],deliveryReviewStatus:"pending_review",
    deliveryVersion:{...p2.deliveryVersion,status:"reviewing",deliveryReviewReason:["private_provisional"]},files:[{name:"stale-private.txt",url:"/api/files/stale-private.txt",size:1}]};
  rows.value=[...rows.value,{...p3,chatVersionPeers:[chatVersionPeer(p1),chatVersionPeer(p2),chatVersionPeer(oldProgram),chatVersionPeer(p3)]}];await turn();
  check(!card(14)&&!card(15)&&card(16),"adaptive versions not folded into latest slot");
  function checkAdaptiveTerminal(n,label,reason){
    const el=card(16),v=el.querySelector(".chat-version-card");
    check(v.dataset.versionId==="adaptive-v"+n&&v.textContent.includes(label)&&v.textContent.includes(reason),"wrong adaptive version state or reason "+v.textContent.slice(0,250));
    const lead=v.querySelector(".chat-reply-fold");
    check(lead.classList.contains("collapsed")&&!lead.textContent.includes("下一步")&&v.textContent.includes("真实后续 "+n),"terminal adaptive nextAction lost or hidden");
    check(!v.textContent.includes("后台复核中 · 草稿未验收")&&!v.textContent.includes("历史复核已停用")&&!el.textContent.includes("PRIVATE_STALE_PROGRAM")&&!el.textContent.includes("stale-private.txt"),"terminal adaptive result relabeled pending or replaced by stale body/file");
  }
  checkAdaptiveTerminal(3,"低风险 · 未进行 AI 复核","低风险任务，无需独立模型复核");
  open(card(16),"上一版");await turn();
  checkAdaptiveTerminal(2,"程序校验 · 未调用 AI 复核","程序已核验本次结果的确定性证据");
  open(card(16),"上一版");await turn();
  check(card(16).querySelector(".chat-version-card").dataset.versionId==="adaptive-v1"&&card(16).textContent.includes("历史复核已停用 · 原稿未验收"),"historic unfinished draft mislabeled terminal/live");
  check(!card(16).querySelector(".chat-vh-body .chat-reply-fold.collapsed")&&!card(16).textContent.includes("程序校验 · 未调用 AI 复核"),"pending draft falsely settled or folded");
  open(card(16),"下一版");await turn();checkAdaptiveTerminal(2,"程序校验 · 未调用 AI 复核","程序已核验本次结果的确定性证据");

  // Cross-feature regression: a long terminal receipt now folds IN the
  // latest-position version card; the movie is only in its visible action.
  const movie=(seq,n,hex)=>{
    const status=n===1?"program_validated":"skipped_low_risk",reason=n===1?"program_proof":"low_risk_text";
    const digest=hex.repeat(64),name="verification-"+digest+".mp4";
    const sourceUrl="/api/files/employees/e/media/media/"+name;
    const verificationMedia={sourceUrl,digest,size:2048,frame:"exact-media-frame",durationSec:2};
    return {...report(seq,n,status),topicTaskId:"media",taskNoticeId:"media-version-"+n,deliveryQuality:"full",conclusion:"success",
      text:("**"+formatDeliveryVersionHeading(n,status)+"**\n\n")+"本版结论 "+n+"\n"+("本版的完整核查过程。\n\n").repeat(80)+"\n\n**下一步**：\n\n![视频：本版实测录像 "+n+"]("+sourceUrl+")",
      deliveryVersion:{id:"media-v"+n,number:n,status,deliveryReviewReason:[reason],revisionFamily:"media-frame",verificationVideos:[{index:0,sourceUrl,digest,size:2048}]},
      tasks:[{id:"media",title:"验证视频",status:"done"}],
      files:[{name,url:"/api/files/employees/e/media/deliverables/del-"+n+"/"+name,mime:"video/mp4",size:2048,verificationMedia}]};
  };
  const v1=movie(17,1,"a"),v2=movie(19,2,"b");
  tasks.value=[...tasks.value,{id:"media",title:"验证视频",status:"done",deliveryVersions:[v1.deliveryVersion,v2.deliveryVersion]}];
  // Only the newest raw row is in the loaded page; the old version is
  // an authorized peer, so losing metadata in chatVersionPeer is observable.
  const staleMovie={...movie(18,2,"c"),updatedAt:9999,delivery:false,deliveryQuality:undefined,conclusion:undefined,
    deliveryVersion:{...movie(18,2,"c").deliveryVersion,status:"reviewing",deliveryReviewReason:["private_provisional"]}};
  rows.value=[...rows.value,{...v2,chatVersionPeers:[chatVersionPeer(v1),chatVersionPeer(v2),chatVersionPeer(staleMovie)]}];
  await turn();
  const mediaCard=()=>card(19);
  check(!card(17)&&mediaCard(),"historical movie created duplicate message slot");
  function checkMovie(n){
    const el=mediaCard(),active=el.querySelector(".chat-version-card");
    check(active.dataset.versionId==="media-v"+n,"wrong exact media version");
    check(active.textContent.includes(n===1?"程序校验 · 未调用 AI 复核":"低风险 · 未进行 AI 复核")&&!active.textContent.includes("后台复核中 · 草稿未验收")&&!active.textContent.includes("历史复核已停用"),"adaptive media version mislabeled");
    const fold=active.querySelector(".chat-reply-fold");
    check(fold.classList.contains("collapsed")&&!fold.querySelector("video"),"movie hidden inside the collapsed summary");
    const players=el.querySelectorAll("video");
    check(players.length===1,"duplicated or missing verification player "+players.length);
    const actual=players[0],url="/api/employees/e/tasks/media/delivery-versions/media-v"+n+"/files/0";
    check(actual.getAttribute("src")===url+"?inline=1"&&actual.controls&&actual.playsInline&&actual.preload==="none"&&!actual.autoplay,
      "incorrect pinned version or eager/repeated media "+actual.outerHTML);
    check(actual.getBoundingClientRect().width<=innerWidth&&actual.getBoundingClientRect().left>=0,"video viewport overflow");
    check(!el.querySelector(".file-video"),"attachment duplicated the inline video");
    const download=el.querySelector('a[download^="verification-"]');
    check(download?.getAttribute("href").startsWith(url),"download not tied to the selected immutable movie");
  }
  checkMovie(2);
  open(mediaCard(),"上一版");await turn();checkMovie(1);
  // The existing exact-version read contract controls history authorization,
  // including removal of cached player and its related file download.
  open(mediaCard(),"查看本版全文与附件");await turn();
  check(calls.at(-1)[0]==="/employees/e/tasks/media/delivery-versions/media-v1","historical read used a different version");
  allowRead.value=false;await turn();
  check(!mediaCard().querySelector("video")&&!mediaCard().querySelector('a[download^="verification-"]')&&!mediaCard().textContent.includes("历史精确正文 media-v1"),
    "revoked old version retained playable or downloadable media");
  allowRead.value=true;await turn();checkMovie(1);
  open(mediaCard(),"下一版");await turn();checkMovie(2);


  // A normal reply may imitate a previous host's decorative final marker.
  // Only presentation hides this exact standalone suffix. Quote/code/user and
  // trusted actual final receipt still retain their meaning and original data.
  const marker="**已交付·未复核**", ordinaryText="普通沟通，任务仍在执行。\n\n"+marker;
  const ordinary={role:"assistant",seq:20,text:ordinaryText,topicTaskId:"active",bubbleParts:["普通沟通，任务仍在执行。",marker]};
  const userLiteral={role:"user",seq:21,text:ordinaryText};
  const quoted={role:"assistant",seq:22,text:ordinaryText,quote:{seq:21,role:"user",text:"引用原文"}};
  const code={role:"assistant",seq:23,text:"展示代码示例：\n\n\x60\x60\x60md\n\n"+marker+"\n\x60\x60\x60"};
  const real={role:"assistant",seq:24,text:"真实交付内容。\n\n"+marker,delivery:true,conclusion:"success",deliveryQuality:"full",deliveryReviewStatus:"skipped_by_setting",taskNoticeId:"real-final",hostDeliveryTailV1:true,
    tasks:[{id:"real",title:"真实任务",status:"done"}],deliveryVersion:{id:"real-version",number:1,status:"skipped_by_setting",revisionFamily:"real-frame"}};
  tasks.value=[...tasks.value,{id:"real",title:"真实任务",status:"done",deliveryVersions:[real.deliveryVersion]},{id:"active",title:"执行中任务",status:"running"}];
  rows.value=[...rows.value,ordinary,userLiteral,quoted,code,real];await turn();
  check(card(20).textContent.includes("普通沟通")&&!card(20).textContent.includes("已交付·未复核"),"normal chat displayed a false terminal marker");
  check(card(21).textContent.includes("已交付·未复核")&&card(22).textContent.includes("已交付·未复核")&&card(23).textContent.includes("已交付·未复核"),"literal user/quote/code content was changed");
  check(card(24).textContent.includes("已交付·未复核")&&card(24).textContent.includes("真实交付内容"),"trusted final delivery marker lost");
  check(ordinary.text===ordinaryText&&ordinary.bubbleParts[1]===marker,"original ordinary receipt was mutated");
  let copiedLiteral="";Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async t=>{copiedLiteral=t}}});
  open(card(20),"复制消息");await turn();check(copiedLiteral===ordinaryText,"ordinary copy lost the stored literal");
  checkMovie(2); // ordinary reply presentation must not disturb the selected actual movie.
  check(!calls.some(c=>c[1]==="POST"),"version navigation must not submit an action");
  result.textContent="PASS";
})().catch(e=>result.textContent="FAIL "+(e.stack||e.message));
`;
test("real Chromium shows one latest version card at 390 and 1280, exact older body/files and no stale choice",{
  skip:process.env.VEGA_TEST_CHROME!=="1",timeout:180_000,
},async()=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-chat-version-browser-")),entry=resolve("tests/__chat_version_cards_fixture__.js");
  const assets=new Map<string,{type:string;body:Buffer|string}>();
  const server=createServer((req,res)=>{const v=assets.get(req.url||"/");res.writeHead(v?200:404,{"content-type":v?.type||"text/plain"});res.end(v?.body);});
  try{
    await build({configFile:false,logLevel:"silent",define:{"process.env.NODE_ENV":'"production"',__VEGA_BUILD_VERSION__:'"fixture"',__VEGA_BUILD_TIME__:'"fixture"'},
      plugins:[vue(),{name:"chat-version-cards-fixture",resolveId:id=>id===entry?id:undefined,load:id=>id===entry?fixture:undefined}],
      build:{lib:{entry,name:"cards",formats:["iife"],fileName:()=>"fixture.js",cssFileName:"fixture"},rollupOptions:{output:{inlineDynamicImports:true}},outDir:dir}});
    assets.set("/fixture.js",{type:"text/javascript",body:await readFile(join(dir,"fixture.js"))});
    assets.set("/fixture.css",{type:"text/css",body:await readFile(join(dir,"fixture.css"))});
    assets.set("/",{type:"text/html;charset=utf-8",body:'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><main id="app"></main><output id="result">pending</output><script src="/fixture.js"></script>'});
    await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
    const addr=server.address();assert(addr&&typeof addr!=="string");
    for(const width of [390,1280]){
      const report=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium","http://127.0.0.1:"+addr.port+"/",join(dir,"profile-"+width),{width,height:844,timeoutMs:30000});
      assert.equal(report,"PASS","viewport "+width);
    }
  }finally{
    if(server.listening)await new Promise<void>(r=>server.close(()=>r()));
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
});
