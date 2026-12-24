import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import vue from "@vitejs/plugin-vue";
import { build } from "vite";

test("execution record export remains usable beside populated scrollable filters", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 90000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-record-toolbar-"));
  const entry = resolve("tests/__record_toolbar_fixture__.js");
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
            import "../web/src/style.css";
            const check = (ok, reason) => { if (!ok) throw Error(reason); };
            const until = async f => {
              for (let i = 0; i < 70; i++) { if (f()) return; await new Promise(r => setTimeout(r, 25)); }
              throw Error("view did not settle");
            };
            const mode = new URL(location.href).searchParams.get("mode");
            const logs = [];
            const notify = error => parent.postMessage({mode,width:innerWidth,error}, "*");
            (async () => {
              const api = async path => {
                logs.push(path);
                return {session:{id:"test",taskId:"t",employeeId:"e",title:"Named execution record"},
                  messages:[{seq:1,role:"assistant",text:"Fixture response"}],
                  agentSessions:[{id:"browser-stage",phaseRole:"browser_agent",phaseSeq:2,status:"idle"}]};
              };
              window.fetch = async path => {
                logs.push(String(path));
                return new Response("{}", { headers: {"Content-Type":"application/json"} });
              };
              HTMLAnchorElement.prototype.click = function () { logs.push(this.download, this.getAttribute("href")); };
              const app = createApp({render:() => h(EmployeeSessionView,{
                api,sessionId:"test",debug:mode==="debug",admin:mode==="admin",backLabel:"返回工作区",
              })}).use(vaporInteropPlugin);
              app.provide("openNavigation", () => {});
              app.config.errorHandler = error => notify(String(error));
              app.mount("#app");
              const q = s => document.querySelector(s);
              await until(() => q(".record-filters button[title^='展开']") && q(".record-filters button[aria-label='切换执行流程树']"));
              const button = q("[aria-label='导出会话（JSON）']");
              const expert = q("[aria-label='导出专家诊断（JSON）']");
              const rail = q(".record-filters"), refresh = q("[aria-label='刷新记录']");
              check(!!refresh, "missing refresh");
              check(mode === "guest" ? !button : !!button && !button.disabled, "wrong export authorization");
              check(mode === "guest" ? !expert : !!expert && !expert.disabled, "wrong expert export authorization");
              check(document.documentElement.scrollWidth <= innerWidth + 1, "document overflows");
              const hit = control => {
                const r = control.getBoundingClientRect();
                return control.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
              };
              check(hit(refresh) && (!button || (hit(button) && hit(expert))), "fixed actions clipped");
              if (innerWidth < 768) {
                if (mode === "debug") check(rail.scrollWidth > rail.clientWidth, "fixture did not overflow the mobile filters");
                rail.scrollLeft = rail.scrollWidth;
                await nextTick();
                check(rail.lastElementChild.getBoundingClientRect().right <= rail.getBoundingClientRect().right + 1, "last filter unreachable");
                check(hit(refresh) && (!button || (hit(button) && hit(expert))), "fixed actions moved with rail");
              }
              if (button) {
                check(button.innerText.trim() === (innerWidth < 768 ? "导出" : "导出会话"), "wrong export label");
                button.click();
                await until(() => logs.includes("vega-session-test.json"));
                check(logs.includes("/api/debug/sessions/test/export?check=1") && logs.includes("/api/debug/sessions/test/export"), "wrong export request");
              }
              if (expert) {
                expert.click();
                await until(() => logs.includes("vega-experts-test.json"));
                check(logs.includes("/api/debug/sessions/test/export?diagnostics=1&check=1") && logs.includes("/api/debug/sessions/test/export?diagnostics=1"), "wrong expert export request");
              }
              notify();
            })().catch(error => notify(String(error)));
          `;
        },
      }],
      build: {
        outDir: dir, lib: {entry, name: "RecordToolbarFixture", formats: ["iife"], fileName: () => "fixture.js", cssFileName: "fixture"},
        rollupOptions: {output: {inlineDynamicImports: true}},
      },
    });
    await writeFile(join(dir, "record.html"), '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="fixture.css"><main id="app" class="workspace" style="height:800px"></main><script src="fixture.js"></script>');
    const page = join(dir, "page.html");
    await writeFile(page, `<!doctype html><meta charset="utf-8"><output id="result">pending</output><script>
      const results=[];
      const expected=[[320,"debug"],[390,"admin"],[360,"guest"],[1280,"debug"]];
      addEventListener("message", e=>{
        if (!expected.some(([width,mode])=>e.data?.width===width&&e.data?.mode===mode)) return;
        results.push(e.data);
        if (e.data.error) document.querySelector("#result").textContent=JSON.stringify(e.data);
        else if (results.length===expected.length&&results.every(r=>!r.error)) document.querySelector("#result").textContent="PASS";
      });
      for (const [width,mode] of expected) {
        const frame=document.createElement("iframe");frame.style.cssText="display:block;border:0";
        frame.src="record.html?mode="+mode;frame.width=width;frame.height="844";document.body.appendChild(frame);
      }
    </script>`);
    const { stdout } = await promisify(execFile)(process.env.VEGA_CHROME_PATH || "chromium", [
      "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
      "--disable-background-networking", "--window-size=1440,1000", "--virtual-time-budget=7000",
      "--user-data-dir=" + join(dir, "profile"), "--dump-dom", pathToFileURL(page).href,
    ], { maxBuffer: 4 * 1024 * 1024, timeout: 45000 });
    assert.match(stdout, /<output id="result">PASS<\/output>/, stdout.match(/<output id="result">([^<]+)/)?.[1]);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
