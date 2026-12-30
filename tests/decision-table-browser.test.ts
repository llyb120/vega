import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {build} from "vite";
import vue from "@vitejs/plugin-vue";
import {browserFixtureResult} from "./browser-fixture-result";

// Exercise the actual three decision bodies and their unchanged event paths;
// no production service, provider or credentials. The base renderer does not
// infer this table, so the fixture is a real red/green for the user's view.
test("original decision questions render explicit comparison tables and remain keyboard operable on mobile and desktop",{
 skip:process.env.VEGA_TEST_CHROME!=="1",timeout:150000,
},async()=>{
 const temp=await mkdtemp(join(tmpdir(),"vega-decision-table-")),entry=resolve("tests/__decision_table_fixture__.js");
 let server:ReturnType<typeof createServer>|undefined;
 try{
  await build({configFile:false,logLevel:"silent",define:{"process.env.NODE_ENV":JSON.stringify("production"),__VEGA_BUILD_VERSION__:JSON.stringify("fixture"),__VEGA_BUILD_TIME__:JSON.stringify("fixture")},plugins:[vue(),{
   name:"decision-table",resolveId(id){if(id===entry)return entry;},load(id){if(id!==entry)return;return `
    import {createApp,h,nextTick,vaporInteropPlugin} from "vue";
    import ChatMessage from "../web/src/ChatMessage.vue";
    import TaskAssistCard from "../web/src/TaskAssistCard.vue";
    import TaskDetail from "../web/src/TaskDetail.vue";
    import MatterDecisionActions from "../web/src/MatterDecisionActions.vue";
    import {foldChatVersionCards,chatVersionPeer} from "../shared/chat-version-cards";
    import "../web/src/style.css";
    const out=document.getElementById("result");
    const check=(v,m)=>{if(!v)throw Error(m)};
    const wait=async(fn,label)=>{const end=Date.now()+10000;while(Date.now()<end){await nextTick();if(fn())return;await new Promise(r=>setTimeout(r,25))}throw Error(label)};
    let app;const errors=[];
    const mount=async(component,props)=>{app?.unmount();app=createApp({render:()=>h(component,props)});app.use(vaporInteropPlugin);app.config.errorHandler=e=>errors.push(String(e));app.mount("#app");await nextTick();};
    const header=["指标",...Array.from({length:12},(_,i)=>"样例方案 "+(i+1))];
    const row=cells=>"| "+cells.join(" | ")+" |";
    const body=[row(["检验一",...header.slice(1).map((_,i)=>"结果 "+(i+1))]),row(["检验二",...header.slice(1).map((_,i)=>"观察 "+(i+11))])];
    const question=["请选择适合的方案。", "", row(header),...body,"", "请选择一项继续。"].join("\\n");
    const standard=["请选择适合的方案。", "", row(header),row(header.map(()=>"---")),...body,"", "请选择一项继续。"].join("\\n");
    const choice={id:"demo-task",text:"合成比较问题",employeeId:"fixture",status:"waiting",createdAt:100,waiting:question,attentionSeq:4,waitingNoticeId:"notice-4",canApprove:true,waitingAssist:{
      kind:"choice",capturedAt:25,allowCustom:false,options:[{id:"alpha",label:"采用样例甲",value:"alpha"},{id:"beta",label:"采用样例乙",value:"beta"},{id:"gamma",label:"采用样例丙",value:"gamma"}]
    }};
    const table=()=>document.querySelector("#app .markdown-table");
    const btn=label=>[...document.querySelectorAll("#app button")].find(b=>b.textContent.trim()===label);
    const activate=async(button,key,mark)=>{check(button&&!button.disabled,"missing keyboard target "+mark);button.focus();check(document.activeElement===button,"keyboard focus "+mark);out.textContent="press-key:"+key+":"+mark;};
    const tableCheck=async(label,keyboard=false)=>{
      const region=table();check(region,label+" missing table");
      check(region.querySelectorAll("thead th").length===header.length&&region.querySelectorAll("tbody tr").length===2,label+" wrong table shape");
      check([...region.querySelectorAll("thead th")].map(n=>n.textContent).join("|")===header.join("|"),label+" wrong header");
      check(region.querySelector("tbody tr:last-child td:last-child").textContent==="观察 22",label+" wrong final cell");
      check(region.getAttribute("role")==="region"&&region.tabIndex===0&&getComputedStyle(region).overflowX==="auto",label+" inaccessible scroll region");
      const rect=region.getBoundingClientRect();
      check(region.scrollWidth>region.clientWidth+1&&rect.right<=innerWidth+1&&rect.left>=0&&document.documentElement.scrollWidth<=innerWidth+1,label+" viewport overflow or table did not scroll: "+region.scrollWidth+"/"+region.clientWidth);
      if(keyboard){
        region.focus();region.scrollLeft=0;out.textContent="press-key:ArrowRight:table-"+label;
        await wait(()=>region.scrollLeft>0,label+" keyboard scroll");
      }
      region.scrollLeft=region.scrollWidth;
      check(region.scrollLeft>0,label+" horizontal scroll unavailable");
      region.scrollLeft=0;
      check(document.querySelector("#app").innerText.includes("请选择一项继续。"),label+" lost surrounding explanation");
    };
    (async()=>{
      const chatCalls=[];
      const chatProps={message:{role:"assistant",seq:17,at:100,delivery:true,taskNoticeId:"notice-4",decisionSeq:4,text:question,tasks:[{id:choice.id,status:"waiting",title:"合成比较"}]},tasks:[choice],taskStatus:{[choice.id]:"waiting"},name:"示例助手",employeeId:"fixture",canAnswer:true,reportApi:async(...args)=>{chatCalls.push(args)}};
      await mount(ChatMessage,chatProps);
      await tableCheck("chat",true);
      check(!document.querySelector(".chat-report-toggle"),"original comparison must not fold behind a details button");
      check(document.querySelectorAll(".assist-option").length===3,"chat options missing");
      await activate(btn("采用样例甲"),"Enter","chat-select");
      await wait(()=>document.querySelector(".assist-option[aria-checked=true]"),"chat keyboard select");
      await activate(btn("确认选择并继续"),"Enter","chat-confirm");
      await wait(()=>chatCalls.length===1,"chat keyboard submit");
      check(chatCalls[0][1]==="POST"&&chatCalls[0][2].id===choice.id&&chatCalls[0][2].text==="采用样例甲"&&chatCalls[0][2].expectedPrompt==="attention:4:25"&&chatCalls[0][2].assistChoice.refs[0].key==="alpha","original chat reply changed");
      await mount(ChatMessage,{...chatProps,message:{...chatProps.message,tasks:[{id:choice.id,status:"done",title:"普通结果"}],taskNoticeId:undefined,delivery:false},canAnswer:false});
      check(!table(),"ordinary report/chat unexpectedly inferred a decision table");
      await mount(ChatMessage,{...chatProps,message:{...chatProps.message,taskNoticeId:undefined,delivery:false,progress:true},canAnswer:false});
      check(!table(),"ordinary progress carrying a waiting task snapshot is not an original decision notice");
      await mount(ChatMessage,{...chatProps,message:{...chatProps.message,text:standard}});
      await tableCheck("chat-standard");
      check(!document.querySelector(".chat-report-toggle"),"standard comparison must not fold");
      // The gray original "需要你处理" bubble has no active assist
      // card, including after the task is answered. Its immutable notice
      // type, not the current task state, enables the comparison parser.
      const gray={...chatProps.message,text:"**需要你处理**\\n\\n"+question};
      const noChoice={...choice,waitingAssist:undefined};
      await mount(ChatMessage,{...chatProps,message:gray,tasks:[noChoice],canAnswer:false});
      await tableCheck("gray-live");check(!document.querySelector(".assist-option")&&document.querySelector("#app").innerText.includes("需要你处理"),"actual gray pending notice visible without assist controls");
      await mount(ChatMessage,{...chatProps,message:gray,tasks:[{...noChoice,status:"done"}],taskStatus:{[choice.id]:"done"},canAnswer:false});
      await tableCheck("gray-settled");check(!document.querySelector(".assist-option"),"settled gray notice remains readable without new controls");
      // Actual folded version rows for a question registered by alignment:
      // preserve per-source notice type even while selecting older versions.
      const older={...gray,seq:16,taskNoticeId:"notice-3",decisionSeq:3,requirementNoticeVersion:{family:"same-requirement",id:"question-3",number:3}};
      const latest={...gray,requirementNoticeVersion:{family:"same-requirement",id:"question-4",number:4}};
      const folded=foldChatVersionCards([{...latest,chatVersionPeers:[chatVersionPeer(older),chatVersionPeer(latest)]}])[0];
      check(folded.chatVersionCard?.kind==="requirement","real requirement version projection");
      await mount(ChatMessage,{...chatProps,message:folded,tasks:[noChoice],canAnswer:false});
      await tableCheck("gray-version-live");check(!document.querySelector(".assist-option"),"versioned gray original has no assist");
      await mount(ChatMessage,{...chatProps,message:folded,tasks:[{...noChoice,status:"done"}],taskStatus:{[choice.id]:"done"},canAnswer:false});
      await tableCheck("gray-version-settled");
      const prev=document.querySelector('[aria-label="上一版"]');check(prev&&!prev.disabled,"older original exact version accessible");prev.click();
      await wait(()=>document.querySelector(".chat-version-card")?.dataset.versionId==="question-3","select original version");
      await tableCheck("gray-version-old");check(!document.querySelector(".assist-option"),"old version cannot answer a new question");
      const progress={...latest,seq:18,delivery:false,progress:true,requirementNoticeVersion:{family:"progress",id:"progress-4",number:4,text:question}};
      await mount(ChatMessage,{...chatProps,message:foldChatVersionCards([progress])[0],canAnswer:false});
      check(!table(),"ordinary versioned understanding still treats separator-less pipe text literally");
      const directCalls=[],card={text:question,task:choice.id,key:"fixture-event",decision:{binding:"fixture-binding",mode:"answer",task:choice}};
      await mount(MatterDecisionActions,{card,showQuestion:true,onDecide:(c,a,p)=>directCalls.push([c,a,p])});
      await tableCheck("matter");
      check(!document.querySelector("details.decision-question"),"comparison should be visible without another expand step");
      await activate(btn("采用样例乙"),"Enter","matter-select");
      await wait(()=>directCalls.length===1,"matter direct keyboard submit");
      check(directCalls[0][0].task===card.task&&directCalls[0][0].key===card.key&&directCalls[0][0].decision.binding===card.decision.binding&&directCalls[0][1]==="answer"&&directCalls[0][2].text==="采用样例乙"&&directCalls[0][2].assistChoice.refs[0].key==="beta","matter original decision changed");
      const multiCalls=[],multi={...choice,waitingAssist:{...choice.waitingAssist,multiSelect:true}};
      await mount(TaskAssistCard,{task:multi,bindQuestion:true,onSubmit:p=>multiCalls.push(p)});
      await tableCheck("assist");
      await activate(btn("采用样例甲"),"Enter","multi-one");
      await wait(()=>document.querySelectorAll(".assist-option[aria-checked=true]").length===1,"first multi keyboard select");
      await activate(btn("采用样例丙"),"Enter","multi-two");
      await wait(()=>document.querySelectorAll(".assist-option[aria-checked=true]").length===2,"second multi keyboard select");
      await activate(btn("确认选择并继续"),"Enter","multi-confirm");
      await wait(()=>multiCalls.length===1,"multi keyboard submit");
      check(multiCalls[0].assistChoice.refs.map(v=>v.key).join(",")==="alpha,gamma"&&multiCalls[0].expectedPrompt==="attention:4:25","multi options changed");
      await mount(TaskDetail,{task:{...choice,waiting:standard},act:()=>{throw Error("read-only presentation must not submit");}});
      await tableCheck("detail");
      check(!errors.length,"Vue error "+errors.join(";"));
      // Return to the user's actual chat card for the optional synthetic screenshot.
      await mount(ChatMessage,chatProps);await tableCheck("final-chat");
      out.textContent="PASS";
    })().catch(e=>out.textContent="FAIL: "+e.message);
   `;}
  }],build:{lib:{entry,name:"DecisionTableFixture",formats:["iife"],fileName:()=>"fixture.js",cssFileName:"fixture"},outDir:temp,minify:false,rollupOptions:{output:{inlineDynamicImports:true}}}});
  const html='<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/fixture.css"><style>html,body{margin:0}main{margin:8px auto;width:calc(100% - 16px);max-width:900px;min-width:0}output{display:block}</style><main id="app"></main><output id="result">pending</output><script src="/fixture.js"></script>';
  const files=new Map([["/fixture.js",{type:"application/javascript",data:await readFile(join(temp,"fixture.js"))}],["/fixture.css",{type:"text/css",data:await readFile(join(temp,"fixture.css"))}]]);
  server=createServer((req,res)=>{const file=files.get(req.url||"");if(file){res.writeHead(200,{"Content-Type":file.type});res.end(file.data);}else if(req.url==="/"){res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});res.end(html);}else{res.writeHead(404);res.end();}});
  await new Promise<void>(r=>server!.listen(0,"127.0.0.1",r));const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port;
  for(const width of [390,1280,1920]){
   const result=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",origin+"/",join(temp,"chrome-"+width),{width,height:900,timeoutMs:35000,allowFixtureKey:true,
    ...(process.env.VEGA_DECISION_TABLE_SCREENSHOTS?{screenshot:join(process.env.VEGA_DECISION_TABLE_SCREENSHOTS,"decision-table-"+width+".png")}:{} )});
   assert.equal(result,"PASS",width+"px "+result);console.log("[decision-table] PASS "+width+"px real keyboard and table scroll");
  }
 }finally{if(server)await new Promise<void>(r=>server!.close(()=>r()));await rm(temp,{recursive:true,force:true,maxRetries:3});}
});
