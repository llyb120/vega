import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createServer } from "vite";
import vue from "@vitejs/plugin-vue";
import { browserFixtureResult } from "./browser-fixture-result";

test("principle editor and private chat cards work on mobile and desktop", { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 60000 }, async () => {
  const root = process.cwd(), temp = join(root, ".tmp");
  await mkdir(temp, { recursive: true });
  const dir = await mkdtemp(join(temp, "vega-control-"));
  const server = await createServer({ configFile: false, root, plugins: [vue()], logLevel: "error",
    server: { host: "127.0.0.1", port: 0, watch: null } });
  try {
    await writeFile(join(dir, "index.html"), '<!doctype html><meta charset="utf-8"><div id="app"></div><pre id="result">pending</pre><script type="module" src="./fixture.js"></script>');
    await writeFile(join(dir, "fixture.js"), `
      import { createApp, h, nextTick, vaporInteropPlugin } from "vue";
      import WorkPrinciplesSettings from "/web/src/WorkPrinciplesSettings.vue";
      import EmployeeChat from "/web/src/EmployeeChat.vue";
      import "/web/src/style.css";
      const result = document.querySelector("#result"), root = document.querySelector("#app");
      const q = s => root.querySelector(s), button = text => [...root.querySelectorAll("button")].find(b => b.textContent.trim() === text);
      const check = (ok, why) => { if (!ok) throw Error(why); };
      const settle = async () => { await nextTick(); await new Promise(r => setTimeout(r, 40)); };
      const input = async (s, value) => { const el = q(s); el.value = value; el.dispatchEvent(new Event("input", { bubbles: true })); await nextTick(); };
      const click = async text => { button(text).click(); await settle(); };
      const mount = (component, props) => {
        const app = createApp({ render: () => h(component, props) }).use(vaporInteropPlugin);
        app.config.errorHandler = e => { result.textContent = String(e); };
        app.mount(root);
        return app;
      };
      try {
        root.style.cssText = "max-width:820px;height:760px;overflow:auto";
        let saved;
        const editor = mount(WorkPrinciplesSettings, { api: async (path, method, data) => {
          if (method === "POST") { saved = JSON.parse(JSON.stringify(data)); return saved; }
          return { workPrinciples: "先核实事实" };
        }});
        await settle();
        check(q("textarea").value === "先核实事实", "old text");
        await input(".principle-title", "核实");
        await click("新建原则");
        check(document.activeElement === q(".principle-title") && button("保存修改").disabled, "focus and validity");
        await input(".principle-title", "交付");
        await input("textarea", "先给结论");
        await click("上移");
        await click("合并预览");
        check(q(".rule-preview p").textContent === "先给结论\\n\\n先核实事实", "merged preview without titles");
        await click("返回编辑");
        q(".toggle-rule").click(); await settle();
        await click("合并预览");
        check(q(".rule-preview p").textContent === "先核实事实", "paused item");
        await click("返回编辑");
        await click("删除");
        await click("撤销");
        check(q("textarea").value === "先给结论", "undo in place");
        check(root.scrollWidth <= root.clientWidth + 1, "editor width");
        await click("保存修改");
        check(saved.items[0].enabled === false && saved.items[1].title === "核实" && saved.expectedItems[0].title === "原有原则", "save and base");
        check(button("保存修改").disabled, "saved state");
        editor.unmount();
        let posted, area;
        const card = { actor: "self", session: "dm", area: "bot", label: "热心市民设置", receipt: "review-id", status: "pending", scope: "热心市民 · 小周",
          diff: [{ label: "名称", before: "小周", after: "小陈" }], expires: Date.now() + 30000 };
        const rows = [{ role:"user", seq:1, text:"把你的名字改成小陈" }, { role:"tool", seq:2, name:"vega_control", text:"hidden", vegaControl:card },
          { role:"tool", seq:3, name:"vega_control", text:"read only" }, { role:"assistant", seq:4, text:"请确认新名称。" }];
        const chat = mount(EmployeeChat, { employeeId:"bot", userId:"self", name:"小周", tasks:[], active:true,
          composer:{ text:"", attachments:[] }, onOpenControl: value => { area = value; },
          api: async (path, method, data) => {
            if (path.endsWith("/vega-control")) { posted = { path, method, data }; return { status:data.decision === "undo" ? "undone" : "applied" }; }
            return { session:{ id:"dm" }, messages:rows, lastSeq:4, hasMore:false };
          }});
        for(let i=0;i<50 && !button("确认应用");i++) await settle();
        check(!root.textContent.includes("hidden") && !root.textContent.includes("read only"), "hide raw tool traffic");
        check(q(".control-card") && !button("确认应用").disabled && !posted, "interactive card");
        check(q(".control-card").scrollWidth <= q(".control-card").clientWidth + 1, "card width");
        await click("打开设置");
        check(area === "bot", "open correct page");
        await click("确认应用");
        check(posted.path === "/employees/bot/vega-control" && posted.method === "POST" && posted.data.seq === 2 &&
          posted.data.session === "dm" && posted.data.receipt === "review-id" && posted.data.decision === "apply" && !posted.data.changes, "decision uses server receipt");
        check(q(".control-card").textContent.includes("已应用") && !button("确认应用"), "show confirmed state");
        await click("撤回变动");
        check(posted.data.decision === "undo" && !posted.data.changes && posted.data.receipt === "review-id", "safe undo");
        check(q(".control-card").textContent.includes("已撤回") && !button("撤回变动"), "undo status");
        chat.unmount();
        result.textContent = "ok";
      } catch (e) { result.textContent = e.stack || String(e); }
    `);
    await server.listen();
    const addr = server.httpServer!.address();
    assert(addr && typeof addr !== "string");
    const url = `http://127.0.0.1:${addr.port}/.tmp/${basename(dir)}/index.html`;
    for (const width of [320, 1280]) {
      const report = await browserFixtureResult(process.env.VEGA_CHROME_PATH || "google-chrome", url, join(dir, "profile-" + width), { width, height: 900, timeoutMs: 22000 });
      assert.equal(report, "ok", width + "px " + report);
    }
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
