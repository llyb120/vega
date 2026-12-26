import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { build } from "vite";
import vue from "@vitejs/plugin-vue";

// Build and mount the production component; a scripted control endpoint exercises
// permission/reload/stale UI states. The SQLite/worker tests cover that endpoint's state transition.
test("the actual chat bubble accepts the displayed revision only, including group permissions and reopening", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 90000,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(),"vega-interim-ui-"));
  const entry = resolve("tests/__interim_ui_fixture__.js");
  try {
    await build({ configFile:false,logLevel:"silent",define:{"process.env.NODE_ENV":JSON.stringify("production"),__VEGA_BUILD_VERSION__: JSON.stringify("fixture"),__VEGA_BUILD_TIME__:JSON.stringify("fixture")},plugins:[vue(),{
      name:"interim-test-entry",resolveId(id) { if(id===entry) return entry; },
      load(id) { if(id!==entry) return; return `
        import { createApp,h,nextTick,vaporInteropPlugin } from "vue";
        import ChatMessage from "../web/src/ChatMessage.vue";
        const out=document.getElementById("result");
        (async () => {
          const calls=[], version="revision-1"; let mounted=null;
          async function mount(live,status,can,group=false,fail=false,previewOnly=false) {
            mounted?.unmount();const message={role:"assistant",progress:true,interimVersion:version,seq:3,text:"初步结论：1 项已确认。还没核实：另一项。",tasks:[{id:"t",title:"命题",status:"running"}]};
            const task={id:"t",text:"工作",status,canControl:can,interimDelivery:{version:live,previewOnly}};
            mounted=createApp({render:()=>h(ChatMessage,{message,employeeId:"e",groupId:group?"g":"",name:"员工",tasks:[task],taskStatus:{t:status},canAcceptInterim:can,
              reportApi:async(...args)=>{ calls.push(args); if(fail) throw Error("这版初步结论已过期"); }})});
            mounted.use(vaporInteropPlugin);mounted.config.errorHandler=(error)=>{window.fixtureErrors||=[];window.fixtureErrors.push(String(error)+" "+error?.stack?.slice(0,320));};mounted.mount("#app");await nextTick();if(window.fixtureErrors?.length)throw Error(window.fixtureErrors.join(";"));
          }
          const button=()=>Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()==="接受这版并停止补证");
          const check=(ok,why)=>{if(!ok)throw Error(why)};
          await mount(version,"running",true);
          check(button(),"missing current private offer");
          button().click();await new Promise(r=>setTimeout(r,0));
          check(!button() && calls[0][0]==="/employees/e/control" && calls[0][2].text===version && calls[0][2].action==="accept_interim","wrong private control");
          await mount(version,"running",true,false,false,true);check(!button(),"coding preview is not acceptable in private chat");
          await mount(version,"running",true,true,false,true);check(!button(),"coding preview is not acceptable in group chat");
          await mount(version,"done",true);check(!button(),"offer after reopen terminal");
          await mount("revision-2","running",true);check(!button(),"stale version on restored view");
          await mount(version,"running",false,true);check(!button(),"unauthorized group button");
          await mount(version,"waiting",true,true,true);check(button(),"missing authorized group offer");
          button().click();await new Promise(r=>setTimeout(r,0));
          check(calls[1][0]==="/groups/g/tasks/e/t" && document.querySelector("[role=alert]")?.textContent.includes("已过期"),"stale response not acknowledged");
          async function reviewOffer(status,writable,group=false) {
            mounted?.unmount();
            const message={role:"assistant",seq:8,text:"复核未通过",tasks:[{id:"t",title:"任务",status}]};
            const task={id:"t",status,unverifiedDraftVersion:"draft-2",canControl:writable,canDecideFinalOffer:writable};
            mounted=createApp({render:()=>h(ChatMessage,{message,employeeId:"e",groupId:group?"g":"",name:"员工",
              taskById:{t:task},taskStatus:{t:status},canAcceptInterim:writable,onTask:id=>calls.push(id)})});
            mounted.use(vaporInteropPlugin);mounted.mount("#app");await nextTick();
            check(!Array.from(document.querySelectorAll("button")).some(b=>b.textContent.trim()==="人工审核并完成"),"retired reviewer action must not revive");
            return Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()==="查看原稿并重新校验");
          }
          (await reviewOffer("review_paused",true)).click();await nextTick();
          check(calls.at(-1)==="t","chat should open the task before acceptance");
          check(await reviewOffer("waiting",true,true),"writable group should see manual review");
          check(!await reviewOffer("waiting",false,true),"read-only group should not see manual review");
          check(!await reviewOffer("done",true),"completed offer must disappear");
          async function receiptView(snapshot,live,metadata={}) {
            mounted?.unmount();const task={id:"t",status:live,reportOmitted:true},message={seq:4,role:"assistant",text:"通知",delivery:true,tasks:[{id:"t",title:"工作",status:snapshot}],...metadata};
            mounted=createApp({render:()=>h(ChatMessage,{message,name:"员工",taskById:{t:task},taskStatus:{t:live},loadTask:()=>{throw Error("eager report fetch");}})}).use(vaporInteropPlugin);
            mounted.mount("#app");await nextTick();return !!document.querySelector(".chat-export-preview");
          }
          check(!await receiptView("waiting","waiting"),"help requested, no report to preview");
          check(!await receiptView("waiting","done"),"historical request must not offer a later report");
          check(!await receiptView("failed","failed",{delivery:false,conclusion:"failed"}),"technical failure is not a report");
          check(await receiptView("done","done",{deliveryQuality:"full"}),"genuine lazy report preview unavailable");
          out.textContent="PASS";
        })().catch(error=>out.textContent="FAIL: "+error);
      `; },
    }],build:{lib:{entry,name:"InterimFixture",formats:["iife"],fileName:()=>"fixture.js"},outDir:temp,
      minify:false,rollupOptions:{output:{inlineDynamicImports:true}}}});
    const page=join(temp,"page.html");
    await writeFile(page,'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><main id="app"></main><output id="result">pending</output><script>window.onerror=(message)=>document.getElementById("result").textContent="BOOT: "+message</script><script src="fixture.js"></script>');
    const browser=process.env.VEGA_CHROME_PATH || "chromium";
    const {stdout}=await promisify(execFile)(browser,["--headless=new","--no-sandbox","--disable-gpu","--disable-dev-shm-usage",
      "--disable-background-networking","--window-size=390,844","--virtual-time-budget=5000","--user-data-dir="+join(temp,"browser"),
      "--dump-dom",pathToFileURL(page).href],{maxBuffer:4*1024*1024,timeout:45000});
    assert.match(stdout,/<output id="result">PASS<\/output>/, stdout.match(/<output id="result">([^<]+)/)?.[1]);
  } finally {await rm(temp,{recursive:true,force:true,maxRetries:3});}
});
