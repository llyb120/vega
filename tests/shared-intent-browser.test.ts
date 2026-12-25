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
import { sharedTask } from "../server/core/bot-sharing";
import { requirementView } from "../server/core/requirement-alignment";

// Render the exact shared HTTP projection with the actual TaskDetail and
// WorkPanel components rather than a browser-only imitation of the intent tab.
test("shared task intent versions appear in viewport-sized detail and compact work panel without granting read-only edits", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 90000,
}, async () => {
  const task = {
    id: "shared-task", status: "running", text: "共享任务", createdAt: Date.now(), revision: 3,
    requirementHistory: [
      { version: 1, revision: 2, at: 100, goal: "首版目标", acceptance: "检查侧栏", counterexample: "无意图标签" },
      { version: 2, revision: 3, at: 200, goal: "最新版目标", acceptance: "查看两版历史", counterexample: "只显示当前版" },
    ],
  };
  const fixtures = JSON.stringify({
    writable: sharedTask(requirementView(task, true), true),
    readonly: sharedTask(requirementView(task, true), false),
    compact: sharedTask(requirementView(task, true, true), true),
    updating: sharedTask(requirementView({ ...task, supplementPending: true }, true), true),
    disabled: sharedTask(requirementView(task, false), true),
  });
  const temp = await mkdtemp(join(tmpdir(), "vega-shared-intent-ui-"));
  const entry = resolve("tests/__shared_intent_fixture__.js");
  try {
    await build({
      configFile: false, logLevel: "silent",
      define: { "process.env.NODE_ENV": '"production"', __VEGA_BUILD_VERSION__: '"fixture"', __VEGA_BUILD_TIME__: '"fixture"' },
      plugins: [vue(), {
        name: "shared-intent-fixture",
        resolveId(id) { if (id === entry) return entry; },
        load(id) { if (id !== entry) return; return `
          import {createVaporApp, nextTick, vaporInteropPlugin} from "vue";
          import TaskDetail from "../web/src/TaskDetail.vue";
          import WorkPanel from "../web/src/WorkPanel.vue";
          import "../web/src/style.css";
          const fixtures = ${fixtures}, out = document.getElementById("result");
          (async () => {
            let app; const errors=[], calls=[];
            const check=(ok,msg)=>{if(!ok)throw Error(msg+" "+errors.join(";"));};
            const button=(name)=>[...document.querySelectorAll("button")].find(el=>el.textContent.trim()===name);
            const tab=()=>[...document.querySelectorAll('[role="tab"]')].find(el=>el.textContent.trim()==="意图V2");
            async function mount(component,props){
              app?.unmount();app=createVaporApp(component,Object.fromEntries(Object.entries(props).map(([key,value])=>[key,typeof value==="function"?()=>value:value])));
              app.use(vaporInteropPlugin);app.config.errorHandler=e=>errors.push(String(e));
              app.mount("#app");await nextTick();
            }
            const act=(...args)=>{calls.push(args);return true;};
            for(const [task,readonly,updating] of [[fixtures.writable,false,false],[fixtures.readonly,true,false],[fixtures.updating,false,true]]){
              await mount(TaskDetail,{task,readonly,act});
              check(tab(),"shared intent tab absent");
              tab().click();await nextTick();
              const pane=document.querySelector(".task-requirements-pane");
              const cards=[...pane.querySelectorAll(".version-card")];
              check(cards.map(c=>c.dataset.version).join(",")==="2,1","shared version history missing");
              check(cards[0].textContent.includes("最新版目标"),"latest visible body missing");
              check(cards[0].textContent.includes(updating?"正在更新":"当前生效"),"incorrect shared revision state");
              check(!!pane.querySelector(".correct")===!readonly,"incorrect edit privilege");
              cards[0].querySelectorAll(".version-actions button")[1].click();await nextTick();
              check(cards[0].textContent.includes("V1 → V2"),"comparison unavailable");
              if(!readonly&&!updating){
                pane.querySelector(".correct").click();await nextTick();
                const input=pane.querySelector("textarea");check(document.activeElement===input,"correction editor did not focus");input.value="补充共享意图";
                input.dispatchEvent(new Event("input",{bubbles:true}));await nextTick();
                pane.querySelector("form button.primary").click();await nextTick();
              }
            }
            check(JSON.stringify(calls)==='[["resume","补充共享意图"]]','correction action mismatch');
            await mount(TaskDetail,{task:fixtures.disabled,act});
            check(!tab(),"disabled experiment should hide intent");
            await mount(WorkPanel,{employeeId:"bot",focus:"shared-task",running:[fixtures.compact],
              api:async (path,method)=>{check(path.includes("/tasks/shared-task")&&(!method||method==="GET"),"unexpected request");return fixtures.writable;},
              act:()=>true});
            for(let i=0;i<30&&(!tab()||!document.querySelector('.task-detail'));i++)await new Promise(r=>setTimeout(r,20));
            check(tab(),"compact work panel lost intent");
            tab().click();await nextTick();
            for(let i=0;i<30&&document.querySelectorAll(".task-requirements-pane .version-card").length!==2;i++)await new Promise(r=>setTimeout(r,20));
            check(document.querySelectorAll(".task-requirements-pane .version-card").length===2,"compact list did not hydrate full authorized history");
            check(!errors.length,"Vue errors");out.textContent="PASS";
          })().catch(e=>out.textContent="FAIL: "+e);
        `; },
      }],
      build: { lib: { entry, name: "SharedIntentFixture", formats: ["iife"], fileName: () => "fixture.js", cssFileName: "fixture" },
        outDir: temp, minify: false, rollupOptions: { output: { inlineDynamicImports: true } } },
    });
    const page=join(temp,"page.html");
    await writeFile(page,'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="fixture.css"><main id="app"></main><output id="result">pending</output><script>window.onerror=m=>document.getElementById("result").textContent="BOOT: "+m</script><script src="fixture.js"></script>');
    for (const size of ["390,844","1280,900"]) {
      const {stdout}=await promisify(execFile)(process.env.VEGA_CHROME_PATH || "chromium",[
        "--headless=new","--no-sandbox","--disable-gpu","--disable-dev-shm-usage","--disable-background-networking",
        "--window-size="+size,"--virtual-time-budget=5000","--user-data-dir="+join(temp,"chrome-"+size),"--dump-dom",pathToFileURL(page).href,
      ],{maxBuffer:4*1024*1024,timeout:40000});
      assert.match(stdout,/<output id="result">PASS<\/output>/,size+": "+stdout.match(/<output id="result">([^<]+)/)?.[1]);
    }
  } finally { await rm(temp,{recursive:true,force:true,maxRetries:3}); }
});
