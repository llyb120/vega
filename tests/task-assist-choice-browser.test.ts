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

// Exercise both production click paths; the SQLite test separately verifies the control endpoint.
test("task details and work panel post readable choices with stable keys on narrow and wide screens", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 90000,
}, async () => {
  const temp=await mkdtemp(join(tmpdir(),"vega-option-")),entry=resolve("tests/__assist_option_fixture__.js");
  try {
    await build({configFile:false,logLevel:"silent",define:{"process.env.NODE_ENV":JSON.stringify("production"),__VEGA_BUILD_VERSION__:JSON.stringify("fixture"),__VEGA_BUILD_TIME__:JSON.stringify("fixture")},plugins:[vue(),{
      name:"assist-option",resolveId(id){if(id===entry)return entry;},load(id){if(id!==entry)return;return `
        import {createApp,h,nextTick,vaporInteropPlugin} from "vue";
        import TaskAssistCard from "../web/src/TaskAssistCard.vue";
        import WorkPanel from "../web/src/WorkPanel.vue";
        import UserMessage from "../web/src/UserMessage.vue";
        const out=document.getElementById("result");
        (async()=>{
          const key="continue_on_f2cf3a2", label="以新基线继续原任务";
          const task={id:"task-7",text:"修复预览",status:"waiting",waiting:"是否切换基线？",attentionSeq:3,createdAt:100,waitingAssist:{
            kind:"choice",capturedAt:123,options:[{label,value:key},{label:"保持原基线",value:"hold"}]}};
          const calls=[],errors=[];let app;
          async function mount(component,props){app?.unmount();app=createApp({render:()=>h(component,props)});
            app.use(vaporInteropPlugin);app.config.errorHandler=e=>errors.push(String(e));app.mount("#app");await nextTick();}
          const check=(ok,m)=>{if(!ok)throw Error(m+" "+errors.join(";"));};
          const getButton=label=>[...document.querySelectorAll("button")].find(b=>b.textContent.trim()===label);
          async function tap(label){const b=getButton(label);check(b,"missing "+label);b.click();await nextTick();}
          await mount(TaskAssistCard,{task,onSubmit:payload=>calls.push(payload)});
          await tap(label);await tap("确认选择并继续");
          await mount(WorkPanel,{attention:[task],act:(target,action,payload)=>{check(target.id===task.id&&action==="answer","wrong control");calls.push(payload);return true;}});
          await tap(label);
          check(calls.length===2,"missing submits: "+calls.length);
          for(const c of calls){check(c.text===label && c.assistChoice.taskId===task.id && c.assistChoice.refs[0].key===key,"raw or unbound reply");}
          await mount(UserMessage,{text:calls[1].text});check(document.querySelector("#app").textContent.trim()===label,"wrong user bubble");
          check(!errors.length,"vue errors");out.textContent="PASS";
        })().catch(e=>out.textContent="FAIL: "+e);
      `;}
    }],build:{lib:{entry,name:"OptionFixture",formats:["iife"],fileName:()=>"fixture.js"},outDir:temp,minify:false,
      rollupOptions:{output:{inlineDynamicImports:true}}}});
    const page=join(temp,"page.html");
    await writeFile(page,'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><main id="app"></main><output id="result">pending</output><script>window.onerror=(message)=>document.getElementById("result").textContent="BOOT: "+message</script><script src="fixture.js"></script>');
    for(const size of ["390,844","1280,900"]){
      const {stdout}=await promisify(execFile)(process.env.VEGA_CHROME_PATH||"chromium",["--headless=new","--no-sandbox","--disable-gpu","--disable-dev-shm-usage",
        "--disable-background-networking","--window-size="+size,"--virtual-time-budget=5000","--user-data-dir="+join(temp,"chrome-"+size),
        "--dump-dom",pathToFileURL(page).href],{maxBuffer:4*1024*1024,timeout:40000});
      assert.match(stdout,/<output id="result">PASS<\/output>/,size+": "+stdout.match(/<output id="result">([^<]+)/)?.[1]);
    }
  }finally{await rm(temp,{recursive:true,force:true,maxRetries:3});}
});
