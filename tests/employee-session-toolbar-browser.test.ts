import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import vue from "@vitejs/plugin-vue";
import { build } from "vite";
import { browserFixtureResult } from "./browser-fixture-result";

test("real stage and execution record toolbars stay fully visible and usable at compact and desktop widths", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 90000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-record-toolbar-"));
  const entry = resolve("tests/__record_toolbar_fixture__.js");
  const screenshots = process.env.VEGA_RECORD_TOOLBAR_SCREENSHOTS;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const page = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="fixture.css"><main id="app" class="workspace" style="height:100dvh"></main><output id="result" hidden>pending</output><script src="fixture.js"></script>';
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    const files: Record<string, [string, string]> = { "/fixture.js": ["fixture.js", "text/javascript"], "/fixture.css": ["fixture.css", "text/css"] };
    if (pathname === "/") { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(page); return; }
    const file = files[pathname];
    if (!file) { res.writeHead(404).end(); return; }
    try { res.setHeader("Content-Type", file[1]); res.end(await readFile(join(dir, file[0]))); }
    catch { res.writeHead(500).end(); }
  });
  try {
    await build({
      configFile: false, logLevel: "silent",
      define: {
        "process.env.NODE_ENV": JSON.stringify("production"),
        __VEGA_BUILD_VERSION__: JSON.stringify("fixture"), __VEGA_BUILD_TIME__: JSON.stringify("fixture"),
      },
      plugins: [vue(), {
        name: "record-toolbar-fixture",
        resolveId(id) { if (id === entry) return id; },
        load(id) {
          if (id !== entry) return;
          return `
            import {createApp, h, nextTick, vaporInteropPlugin} from "vue";
            import EmployeeSessionView from "../web/src/EmployeeSessionView.vue";
            import DebugSessions from "../web/src/DebugSessions.vue";
            import "../web/src/style.css";
            const check = (ok, reason) => { if (!ok) throw Error(reason); };
            const q = s => document.querySelector(s);
            const settle = async () => { await nextTick(); await new Promise(r => requestAnimationFrame(r)); };
            const until = async (f, why) => {
              for (let i = 0; i < 150; i++) { if (f()) return; await new Promise(r => setTimeout(r, 20)); }
              throw Error(why || "view did not settle");
            };
            const params = new URL(location.href).searchParams, role = params.get("role");
            const mode = params.get("mode"), phase = role === "stage";
            const result = q("#result"), logs = [];
            const fail = error => { result.textContent = String(error?.stack || error); };
            const visible = el => el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
            const hit = control => {
              if (!visible(control)) return false;
              const r = control.getBoundingClientRect();
              return control.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
            };
            const click = async (control, why) => {
              check(hit(control) && !control.disabled, why + " is clipped, covered, or disabled");
              const r = control.getBoundingClientRect();
              document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2).closest("button").click();
              await settle();
            };
            (async () => {
              if (mode === "shared") {
                const row = {id:"shared-fixture",employeeId:"example",employeeName:"示例",kind:"chat",
                  sharedDialog:true,speakerName:"Alice",ownerName:"Owner",title:"示例 · 共享沟通 · Alice",createdAt:Date.now()};
                let denied = false;
                const api = async path => {
                  if(path.startsWith("/debug/sessions?")){
                    const offset=Number(new URL(path,"https://fixture.test").searchParams.get("offset"));
                    return offset===0 ? {sessions:[],nextOffset:200,hasMore:true,total:201}
                      : {sessions:offset===200?[row]:[],nextOffset:201,hasMore:false,total:201};
                  }
                  check(path.startsWith("/debug/sessions/shared-fixture?"), "unexpected shared route");
                  if(denied) throw Object.assign(new Error("unavailable"),{status:404});
                  return {session:row,messages:[{seq:1,role:"user",text:"hello"},{seq:2,role:"assistant",error:true,
                    at:Date.parse("2026-12-31T12:28:00+08:00"),text:"长段机械重复"}]};
                };
                const app=createApp({render:()=>h(DebugSessions,{api})}).use(vaporInteropPlugin);
                app.config.errorHandler=fail;
                app.mount("#app");
                await until(()=>q(".debug-load-more button"),"missing continuation for hidden rows");
                await click(q(".debug-load-more button"),"next shared page");
                await until(()=>q(".debug-session"),"missing shared card");
                const input=q(".search input");
                input.value="aliCE";input.dispatchEvent(new Event("input",{bubbles:true}));await settle();
                check(q(".debug-session")?.textContent.includes("Alice"),"speaker search");
                await click(q(".debug-session"),"open shared dialog");
                await until(()=>q(".message.error"),"no shared error detail");
                check(q(".debug-detail-pane").textContent.includes("Alice") && q(".message.error").textContent.includes("12:28"),"speaker/time");
                check(!q("[aria-label=原始消息]")&&!q("[aria-label*=导出会话]"),"shared raw action");
                check(document.documentElement.scrollWidth<=innerWidth+1,"shared view overflows");
                denied=true;
                await click(q("[aria-label=刷新记录]"),"recheck grant");
                await until(()=>q(".debug-detail-pane .banner.error"),"missing rejection");
                check(!q(".message.error"),"stale message after revoke");
                result.textContent="PASS";
                return;
              }
              const title = params.get("short")==="1" ? "执行记录" : phase ? "[浏览器阶段] 调查 MiniMax 官网套餐、模型与长期使用限制 OpenDesignPublicCatalogWithAnUnbrokenLongEnglishIdentifier" : "执行记录：这是一条长中文任务说明 LongEnglishIdentifierWithoutBreaksAndALotOfText";
              const messages = [
                {seq:1,role:"user",text:"正常观察摘要-独立轮次"},
                {seq:2,role:"assistant",text:"已经记录当前公开页面。"},
                {seq:3,role:"user",text:"继续检查公开模型版本"},
                {seq:4,role:"assistant",calls:[{id:"check",name:"browser_view",arguments:{query:"model"}}]},
                {seq:5,role:"tool",name:"browser_view",callId:"check",text:"模拟失败回执原文",error:true},
                {seq:6,role:"assistant",text:"页面此项无法读取。"},
                ...Array.from({length:10}, (_,i) => [{seq:7+i*2,role:"user",text:"继续观察"} , {seq:8+i*2,role:"assistant",text:"另一条已核对的公开记录，为了真实验证内容滚动而保留。".repeat(8)}]).flat(),
              ];
              const session = {id:"test",taskId:"t",employeeId:"e",scene:"computer",title,
                ...(phase?{phaseRole:"browser_agent",phaseSeq:2}:{}),cwd:"/fixture"};
              const api = async path => {
                logs.push(path);
                return {session, messages: path.includes("?after=") ? [] : messages,
                  running: params.get("running") === "1", hasMore:false, lastSeq:messages.at(-1).seq,
                  ...(phase?{parentSession:{id:"main",title:"任务主记录"}}:{}),
                  agentSessions:[{id:phase?"test":"browser-stage",phaseRole:"browser_agent",phaseSeq:2,status:"idle",title}, {id:"other-stage",phaseRole:"code_agent",phaseSeq:3,status:"idle"}]};
              };
              window.fetch = async path => {
                logs.push(String(path));
                await new Promise(r => setTimeout(r, 160));
                return new Response("{}", { headers: {"Content-Type":"application/json"} });
              };
              HTMLAnchorElement.prototype.click = function () { logs.push(this.download, this.getAttribute("href")); };
              let nav=0, backs=0;
              const app = createApp({render:() => h(EmployeeSessionView,{
                api,sessionId:"test",debug:mode==="debug",admin:mode==="admin",backLabel:"返回工作区",
                onBack:()=>{backs++;},
              })}).use(vaporInteropPlugin);
              app.provide("openNavigation", () => {nav++;});
              app.config.errorHandler = fail;
              app.mount("#app");
              const expand = () => q(".record-filters button[title^='展开']") || q(".record-filters button[title^='收起']");
              const graph = () => q(".record-filters button[aria-label='切换执行流程树']");
              const errors = () => [...document.querySelectorAll(".record-filters button")].find(b=>/仅看错误|错误/.test(b.getAttribute("aria-label") || b.textContent) && b!==expand());
              const refresh = () => q("[aria-label='刷新记录']");
              const download = () => q("[aria-label='导出会话（JSON）']");
              const raw = () => q(".record-filters button[aria-label='原始消息']") || q(".record-filters button[aria-label='整理视图']");
              await until(() => expand() && graph() && errors() && !refresh().disabled, "record did not load");
              await until(() => q(".stage-flow-aside"), "actual phase graph did not load");
              const header = q(".record-header"), toolbar = q(".record-header .actions"), rail = q(".record-filters");
              function checkLayout() {
                const controls = Array.from(toolbar.querySelectorAll("button")).filter(visible);
                const box = toolbar.getBoundingClientRect(), head = header.getBoundingClientRect();
                check(document.documentElement.scrollWidth <= innerWidth+1, "page horizontal overflow");
                check(header.scrollWidth <= header.clientWidth+1 && toolbar.scrollWidth <= toolbar.clientWidth+1, "record header/toolbar horizontal overflow");
                if(getComputedStyle(rail).display !== "contents") check(rail.scrollWidth <= rail.clientWidth+1, "view filters need horizontal scrolling");
                check(controls.length === (mode==="debug"?6:mode==="admin"?5:4), "toolbar lost an authorized action");
                for (const b of controls) {
                  const r=b.getBoundingClientRect();
                  check(r.left>=box.left-1 && r.right<=box.right+1 && r.top>=head.top-1 && r.bottom<=head.bottom+1 && r.left>=0 && r.right<=innerWidth+1, "clipped action: "+b.textContent);
                  check(b.scrollWidth<=b.clientWidth+1, "action label cropped: "+b.textContent);
                  check(hit(b), "action is not hittable: "+b.textContent);
                }
                check(Math.max(...controls.map(b=>b.offsetHeight))-Math.min(...controls.map(b=>b.offsetHeight))<=1,"toolbar controls have differing heights");
                const rows = new Set(controls.map(b => Math.round(b.getBoundingClientRect().top)));
                if (innerWidth<768 && mode!=="debug") check(rows.size===1, "ordinary narrow toolbar should fit on one row");
                else if(innerWidth<768) check(rows.size<=2, "debug toolbar should wrap compactly");
                else check(rows.size===1, "desktop/landscape toolbar changed to multiple rows");
                const label=q(".record-title-text");
                check(label && getComputedStyle(label).textOverflow==="ellipsis" && label.title===title,"title does not retain independent ellipsis and full original text");
                if(params.get("short")==="1") check(label.scrollWidth<=label.clientWidth+1, "ordinary desktop title is truncated unexpectedly");
                else if(innerWidth<768) check(label.scrollWidth>label.clientWidth,"narrow long-title fixture failed to exercise ellipsis");
                if(innerWidth<768){
                  check(header.offsetHeight <= (mode==="debug"?142:102), "narrow record header is too tall");
                  const back=q(".record-header .page-back");
                  check(back.getAttribute("aria-label")==="返回工作区" && back.innerText.includes("返回"), "compact return should retain clear full accessible meaning");
                  check(hit(q(".record-header .page-menu")) && hit(back), "navigation or return inaccessible");
                } else check(header.offsetHeight<=65, "landscape/desktop header unexpectedly tall");
              }
              checkLayout();
              check(mode==="guest" ? !download() : download() && !download().disabled,"wrong export authorization");
              check(!q("[aria-label='导出专家诊断（JSON）']"),"unexpected second export");
              check((errors().querySelector(".stage-badge")?.textContent||"").trim()==="1","error count missing");
              check((graph().querySelector(".stage-badge")?.textContent||"").trim()==="3","phase count missing");
              if(params.get("running")==="1") check(visible(q(".record-header .badge.info")),"running status must remain visible");
              if (graph().getAttribute("aria-pressed")==="true") await click(graph(),"close phase graph");
              await until(()=>!q(".stage-flow-aside"),"phase graph did not close");
              await click(graph(),"open phase graph");
              await until(()=>q(".stage-flow-aside"),"phase graph did not open");
              await click(graph(),"close phase graph");
              await until(()=>!q(".stage-flow-aside"),"phase graph still open");
              // The real transcript stays vertically scrollable; the toolbar must not move with it.
              const transcript=q(".employee-session"), top=header.getBoundingClientRect().top;
              check(transcript.scrollHeight>transcript.clientHeight,"fixture lacks vertical transcript scroll");
              transcript.scrollTop=80; await settle();
              check(transcript.scrollTop>0 && header.getBoundingClientRect().top===top,"record header hijacked content scrolling");
              if(mode==="debug"){
                await click(raw(),"raw view");
                check(q(".tool-block") && raw().getAttribute("aria-label")==="整理视图","raw toggle did not show actual tool blocks");
                await click(raw(),"organized view");
                check(raw().getAttribute("aria-label")==="原始消息","raw toggle did not restore");
              }
              await click(expand(),"expand all");
              check(expand().getAttribute("aria-pressed")==="true","expand state failed");
              await until(()=>transcript.textContent.includes("模拟失败回执原文"),"expanding did not actually show the error receipt");
              await click(expand(),"collapse all");
              check(expand().getAttribute("aria-pressed")==="false","collapse state failed");
              await click(errors(),"error filter");
              check(errors().getAttribute("aria-pressed")==="true","error filter did not activate");
              check(!transcript.textContent.includes("正常观察摘要-独立轮次"),"error filter retained normal turn");
              await click(errors(),"clear error filter");
              check(transcript.textContent.includes("正常观察摘要-独立轮次"),"error filter did not restore normal turn");
              const reads=logs.length;
              await click(refresh(),"refresh");
              await until(()=>logs.length>reads && !refresh().disabled,"refresh never reached actual read API");
              if(download()){
                check(download().innerText.trim()===(innerWidth<768||innerHeight<=500&&innerWidth<1024?"导出":"导出会话"),"wrong export label");
                const beforeExportHeight=header.offsetHeight;
                await click(download(),"download");
                await until(()=>download().getAttribute("aria-busy")==="true","export never entered its busy state");
                checkLayout();
                if(innerWidth<768) check(header.offsetHeight===beforeExportHeight,"export loading expanded compact toolbar");
                await until(()=>logs.includes("vega-session-test.json"),"export action did not download");
                check(logs.includes("/api/debug/sessions/test/export?diagnostics=include&check=1") && logs.includes("/api/debug/sessions/test/export?diagnostics=include"),"export destination changed");
              }
              if(innerWidth<768){await click(q(".record-header .page-menu"),"navigation");check(nav===1,"navigation changed");}
              const back=q(".record-header .page-back");
              back.focus(); check(document.activeElement===back,"return no longer keyboard-focusable");
              await click(back,"return"); check(backs===1,"return did not emit"); back.blur();
              await click(errors(),"final error filter");
              checkLayout();
              result.textContent="PASS";
            })().catch(fail);
          `;
        },
      }], build: {
        outDir: dir, lib: {entry, name: "RecordToolbarFixture", formats: ["iife"], fileName: () => "fixture.js", cssFileName: "fixture"},
        rollupOptions: {output: {inlineDynamicImports: true}},
      },
    });
    await new Promise<void>(r=>server.listen(0, "127.0.0.1", r));
    const addr=server.address(); assert(addr && typeof addr!=="string");
    const cases=[
      [390,844,"shared","root",false,true], [1280,900,"shared","root",false,false],
      [320,844,"admin","stage",false,true], [360,800,"admin","stage",true,true],
      [390,844,"admin","stage",false,true], [320,844,"debug","stage",false,true],
      [360,800,"guest","root",false,true], [844,390,"admin","stage",false,true],
      [1280,900,"debug","root",false,false], [1280,900,"admin","root",false,false,true],
    ] as const;
    for(const [width,height,mode,role,running,touch,short] of cases){
      const key=`${width}x${height}-${mode}-${role}${short?"-short":""}`, url=`http://127.0.0.1:${addr.port}/?mode=${mode}&role=${role}&running=${running?1:0}&short=${short?1:0}`;
      const report=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",url,join(dir,"profile-"+key),{
        width,height,touch,timeoutMs:15000,
        ...(screenshots?{screenshotPath:join(screenshots,key+".png")}:{})
      });
      assert.equal(report,"PASS",key+" "+report);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(r=>server.close(()=>r()));
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
});
