import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import vue from "@vitejs/plugin-vue";
import { createServer } from "vite";
import { createApp, toNodeListener } from "h3";
import { initialize, createShutdownLifecycle } from "../server/core/application";
import { changeShare } from "../server/core/bot-sharing";
import { Catalog } from "../server/core/catalog";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { HeadlessBrowser } from "../server/core/headless";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import eventsGet from "../server/routes/api/events.get";
import eventsPost from "../server/routes/api/events.post";
import eventsSubscribe from "../server/routes/api/events/subscribe.post";
import { browserFixtureResult } from "./browser-fixture-result";

const fixture = `
import { createVaporApp, nextTick } from 'vue';
import App from '/web/src/App.vue';
import '/web/src/style.css';
const result = document.querySelector('#result');
const check = (ok, label) => { if (!ok) throw Error(label); };
async function wait(fn, label) {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    const value = fn();
    if (value) return value;
    await new Promise(r => setTimeout(r, 25));
  }
  throw Error(label + ' | ' + document.body.innerText.slice(-600));
}
async function run() {
  const member = location.search.includes('member');
  const path = '/api/employees/' + location.pathname.split('/')[2];
  const step = Number(sessionStorage.getItem('step') || 0);
  if (!step) {
    const login = await fetch('/api/auth/login', {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({username:member?'member':'owner',password:'rsi-settings-password'})});
    check(login.ok, 'local login failed');
    const {csrfToken} = await login.json();
    const denied = await fetch(path + '/control', {method:'POST', headers:{'Content-Type':'application/json','X-CSRF-Token':csrfToken},
      body:JSON.stringify({action:member?'settings':'stop',rsiEnabled:!member})});
    check(denied.status === 403, 'unauthorized or unrelated action accepted');
  }
  const profile = async () => (await fetch(path)).json();
  createVaporApp(App).mount('#app');
  const selector = '[role="switch"][aria-label="RSI 模式"]';
  if (member) {
    await wait(() => document.querySelector('.shared-settings form'), 'member did not have general settings access');
    check(!document.querySelector(selector) && !('rsiEnabled' in await profile()), 'RSI exposed to shared editor');
  } else {
    const toggle = await wait(() => document.querySelector(selector), 'owner switch missing');
    const row = toggle.closest('section');
    check(row.querySelectorAll('button,input,select,textarea').length === 1, 'unexpected additional RSI controls');
    const dismiss = document.querySelector('.onboarding-guide .guide-dismiss button');
    if (dismiss) {
      dismiss.click();
      await wait(() => !document.querySelector('.onboarding-guide'), 'onboarding did not close');
    }
    toggle.scrollIntoView({block:'center'});
    const bounds = toggle.getBoundingClientRect();
    check(bounds.width > 0 && bounds.left >= 0 && bounds.right <= innerWidth && row.scrollWidth <= row.clientWidth + 1, 'switch overflow');
    check(toggle.contains(document.elementFromPoint(bounds.left + bounds.width/2, bounds.top + bounds.height/2)), 'switch obscured');
    check(toggle.ariaChecked === String(step === 1) && (await profile()).rsiEnabled === (step === 1), 'wrong persisted flag');
    if (step < 2) {
      const name = document.querySelector('.profile input');
      const original = name.value;
      name.value = '尚未保存';
      name.dispatchEvent(new Event('input', {bubbles:true}));
      await nextTick();
      toggle.click();
      await nextTick();
      check(toggle.disabled, 'duplicate clicks allowed while saving');
      await wait(() => !toggle.disabled && toggle.ariaChecked === String(step === 0), 'switch not saved');
      check(name.value === '尚未保存' && (await profile()).name === original, 'toggle submitted or discarded a profile draft');
      name.value = original;
      name.dispatchEvent(new Event('input', {bubbles:true}));
      await nextTick();
      sessionStorage.setItem('step', String(step+1));
      location.reload();
      return;
    }
  }
  result.textContent = 'ok';
}
run().catch(e => { result.textContent = e.stack || String(e); });
`;

test("RSI settings survive reload on mobile and desktop, are hidden and denied for shared editors", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 120000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "vega-rsi-browser-"));
  const listener = toNodeListener(createApp().use(authMiddleware)
    .use("/api/events/subscribe", eventsSubscribe)
    .use("/api/events", event => event.method === "POST" ? eventsPost(event) : eventsGet(event))
    .use("/api", apiHandler));
  const entry = "/rsi-settings-fixture.js";
  const server = await createServer({
    configFile: false, logLevel: "error", server: { host: "127.0.0.1", port: 0, watch: null },
    plugins: [vue(), {
      name: "rsi-settings-fixture",
      resolveId: id => id === entry ? id : undefined,
      load: id => id === entry ? fixture : undefined,
      configureServer(vite) {
        vite.middlewares.use((req, res, next) => {
          if (req.url?.startsWith("/api/")) return void listener(req, res);
          if (!req.url?.startsWith("/employees/")) return next();
          res.setHeader("Content-Type", "text/html;charset=utf-8");
          res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" hidden>pending</output><script type="module" src="' + entry + '"></script>');
        });
      },
    }],
  });
  await server.listen();
  const addr = server.httpServer!.address();
  assert(addr && typeof addr !== "string");
  const origin = "http://127.0.0.1:" + addr.port;
  const env = { DB_TYPE:"sqlite", VEGA_DB:join(dir, "test.db"), VEGA_WORKSPACE_ROOT:dir,
    VEGA_TOKEN:"rsi-settings-token-for-local-test", VEGA_PUBLIC_URL:origin, VEGA_CLOUD_ISOLATION:"0" };
  const previous = new Map(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  let shutdown: (() => Promise<void>) | undefined;
  t.after(async () => {
    await shutdown?.();
    await server.close();
    for (const [k,v] of previous) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await rm(dir, { recursive:true, force:true, maxRetries:5, retryDelay:100 });
  });
  t.mock.method(Catalog.prototype, "modelMetadata", async () => ({data:{}, at:Date.now()}));
  t.mock.method(ChromeBridge.prototype, "start", async () => {});
  t.mock.method(HeadlessBrowser.prototype, "start", async () => {});
  const instance = await initialize("", "");
  instance.engine.employee.closed = true;
  shutdown = createShutdownLifecycle(instance, { disabled:true }).closeAll;
  const password = "rsi-settings-password";
  const owner = await instance.auth.add({ username:"owner", password, role:"admin" });
  const member = await instance.auth.add({ username:"member", password, role:"operator" });
  const bot = await instance.engine.employee.create({ name:"持续工作", cwd:dir }, owner.id);
  const employee = await instance.engine.employee.for(bot.id);
  await changeShare(employee, owner, { userId:member.id, access:"use", settings:true });
  for (const [mode, width] of [["owner", 360], ["owner", 1280], ["member", 360]] as const) {
    if (mode === "member") await employee.control({ action:"settings", rsiEnabled:true },
      undefined, true, undefined, { source:"ui_control", actorId:owner.id });
    const url = origin + "/employees/" + bot.id + "/settings?" + mode;
    const report = await browserFixtureResult(process.env.VEGA_CHROME_PATH || "chromium", url,
      join(dir, mode + width), { width, height:844, timeoutMs:32000 });
    assert.equal(report, "ok", mode + " " + width + "px: " + report);
    assert.equal((await employee.profile()).rsiEnabled === true, mode === "member");
  }
});
