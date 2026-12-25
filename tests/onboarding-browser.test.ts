import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { test } from "node:test";
import vue from "@vitejs/plugin-vue";
import { createServer } from "vite";
import { browserFixtureResult } from "./browser-fixture-result";
test("real application entry, onboarding controls and authorized settings paths at desktop and mobile widths", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 120000,
}, async () => {
  const root = process.cwd(), temp = join(root, ".tmp");
  await mkdir(temp, { recursive: true });
  const dir = await mkdtemp(join(temp, "onboarding-"));
  const server = await createServer({ configFile: false, root, plugins: [vue()], logLevel: "error",
    server: { host: "127.0.0.1", port: 0, watch: null, fs: { allow: [root, join(root, "..")] } } });
  try {
    await writeFile(join(dir, "index.html"), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="app"></div><pre id="result" style="position:fixed;left:-9999px">pending</pre><script type="module" src="./fixture.js"></script></body></html>');
    await writeFile(join(dir, "fixture.js"), `
      import { createVaporApp, nextTick } from 'vue';
      import App from '/web/src/App.vue';
      import { newOnboarding, transitionOnboarding, ONBOARDING_EXAMPLE } from '/shared/onboarding.ts';
      import '/web/src/style.css';
      const result = document.getElementById('result');
      const byText = (text, root = document) => [...root.querySelectorAll('button')].find(el => el.textContent.trim() === text && el.getClientRects().length);
      const guide = () => document.querySelector('.onboarding-guide');
      const check = (condition, error) => { if (!condition) throw Error(error); };
      const wait = async (predicate, label) => {
        const end = Date.now() + 5000;
        while (Date.now() < end) { await nextTick(); const v = predicate(); if (v) return v; await new Promise(r => setTimeout(r, 25)); }
        throw Error(label + '; page text: ' + document.body.innerText.slice(0, 900));
      };
      const click = async (text, root = document) => { const el = await wait(() => byText(text, root), 'missing button ' + text); el.click(); await nextTick(); };
      let state = newOnboarding(), user = { id:'test-new-user', username:'新用户', role:'operator' }, bot = { id:'bot', name:'测试热心市民', mine:true, readOnly:false, canManage:true, canAccessBrowser:true, canEditMcp:true, activeTasks:0, tasks:[], memories:[], runs:[] };
      let canCreate = true, meSignedIn = true, app, requests = [];
      const bootstrap = () => ({ user, cwd:'/fixture', sessions:[], clients:[], running:{}, config:{}, botCreation:{ canCreate } });
      const json = value => new Response(JSON.stringify(value), { status:200, headers:{'Content-Type':'application/json'} });
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (url, init = {}) => {
        const path = new URL(url, location.href).pathname;
        if (!path.startsWith('/api/')) return nativeFetch(url, init);
        const method = init.method || 'GET';
        requests.push({ path, method, body: init.body ? JSON.parse(init.body) : undefined });
        if (path === '/api/auth/me') return json(meSignedIn ? { user, onboarding:state, csrfToken:'fixture', bootstrap:bootstrap(), employees:bot?[bot]:[], groups:[] } : { user:null, setupRequired:false });
        if (path === '/api/auth/onboarding') { const a = JSON.parse(init.body); state = transitionOnboarding(state, a.action, a.revision); return json({ onboarding:state }); }
        if (path === '/api/bootstrap') return json(bootstrap());
        if (path === '/api/employees') return json(bot?[bot]:[]);
        if (path === '/api/employees/bot') return json(bot);
        if (path === '/api/employees/bot/chat') return json({ messages:[], running:false, hasMore:false, revision:'fixture', lastSeq:0 });
        if (path === '/api/groups') return json([]);
        if (path === '/api/me/vault') return json({ entries:[] });
        if (path === '/api/events') return new Response(new ReadableStream({ start(c){c.enqueue(new TextEncoder().encode('data: {"type":"ready","replayed":true}\\n\\n'));} }), {status:200,headers:{'Content-Type':'text/event-stream'}});
        return json({});
      };
      const mount = async (path = '/') => {
        if (app) app.unmount();
        history.replaceState(null,'',path);
        app=createVaporApp(App); app.mount('#app');
        await wait(() => document.querySelector('.shell,.login'), 'app not ready');
      };
      const step = async n => wait(() => guide()?.querySelector('.guide-count')?.textContent.trim() === n + ' / 4', 'expected guide step '+n);
      const composer = () => document.querySelector('textarea[aria-label="发给热心市民的消息"]');
      const navigate = async path => {
        history.pushState(null,'',path); window.dispatchEvent(new PopStateEvent('popstate'));
        await nextTick();
      };
      try {
        await mount(); await step(1);
        check(guide().getBoundingClientRect().width <= innerWidth, 'guide width overflow');
        check(document.documentElement.scrollWidth <= innerWidth, 'page overflow');
        await click('下一步',guide()); await step(2);
        await click('填入示例',guide());
        await wait(() => composer()?.value === ONBOARDING_EXAMPLE, 'real composer does not contain example');
        check(requests.every(r => r.method !== 'POST' || r.path !== '/api/employees/bot/messages'), 'example automatically sent');
        composer().value='自己的草稿'; composer().dispatchEvent(new Event('input',{bubbles:true}));
        await wait(() => !byText('填入示例',guide()),'existing draft should hide fill option');
        await click('稍后',guide()); await wait(() => !guide(), 'pause failed');
        check(state.status === 'paused' && state.step === 2, 'pause lost step');
        // Settings replay is the explicit reset; resume preserves the selected step and saved ordinary draft.
        const nav = document.querySelector('button[aria-label="继续新手教学"]');
        check(nav, 'resume entry missing');
        nav.click(); await step(2);
        await wait(() => composer()?.value === '自己的草稿','resume lost draft');
        await click('下一步',guide()); await step(3);
        await click('查看任务',guide());
        await wait(() => location.pathname.endsWith('/tasks'), 'did not navigate to genuine task page');
        await click('下一步',guide()); await step(4);
        await click('密码本加密保存账号、密钥，按需授权',guide());
        await wait(() => location.pathname === '/settings/vault', 'wrong vault route');
        await wait(() => document.querySelector('.settings-content')?.textContent.includes('密码本'), 'vault not visible');
        check(!requests.some(r => r.path === '/api/me/vault' && r.method === 'POST'), 'tutorial wrote vault');
        await click('完成教学',guide()); await wait(() => !guide(), 'complete failed');
        const pendingName = await wait(() => document.querySelector('.vault-form input[placeholder="不要包含密钥内容"]'),'vault input missing');
        pendingName.value = '尚未保存的测试名称'; pendingName.dispatchEvent(new Event('input',{bubbles:true}));
        await click('重新观看教学');
        await step(1);
        check(location.pathname === '/settings/vault','settings replay automatically navigated away');
        check(document.querySelector('.vault-form input[placeholder="不要包含密钥内容"]') === pendingName && pendingName.value === '尚未保存的测试名称', 'settings draft lost or remounted');
        check(guide().textContent.includes('请先保存编辑中的配置'), 'settings navigation warning missing');
        check(!requests.some(r => r.path === '/api/me/vault' && r.method === 'POST'), 'replay saved a vault draft');
        await click('下一步',guide()); await step(2);
        check(location.pathname === '/settings/vault' && pendingName.value === '尚未保存的测试名称','normal guide advancement lost settings draft');
        await click('上一步',guide()); await step(1);
        // An explicit user navigation can leave the settings page as usual.
        await navigate('/employees/bot');
        await wait(() => composer()?.value === '自己的草稿','replay lost draft');
        await click('下一步',guide()); await step(2);
        await click('稍后',guide()); await wait(()=>!guide(),'pause before mount');
        await mount('/employees/bot'); check(!guide(), 'paused auto-opened after reload');
        document.querySelector('button[aria-label="继续新手教学"]').click(); await step(2);
        await click('跳过',guide()); await wait(()=>!guide(),'skip failed');
        await mount('/employees/bot'); check(!guide(),'skipped reopened');
        // Old account never enrolls automatically, but can manually replay.
        user={id:'test-old',username:'老用户',role:'operator'}; state=null;
        await mount(); check(!guide(),'old account auto-opened');
        await navigate('/settings/vault'); await click('重新观看教学'); await step(1);
        check(location.pathname === '/settings/vault', 'old user replay automatically left settings');
        // Read-only share has no fake sending/creation/configuration permissions.
        state=newOnboarding(); user={id:'readonly',username:'朋友',role:'viewer'}; canCreate=false;
        bot={...bot,mine:false,readOnly:true,canManage:false,canAccessBrowser:false,canEditMcp:false};
        await mount(); await step(1); await click('下一步',guide()); await step(2);
        check(!byText('填入示例',guide()) && !composer(), 'read-only share offers a composer');
        await click('下一步',guide()); await step(3);
        await click('下一步',guide()); await step(4);
        check(guide().querySelectorAll('.guide-link').length===1, 'read-only disallowed setting links shown');
        // No Bot: the existing create form (when allowed) is linked, never automatically created.
        state=newOnboarding(); user={id:'empty',username:'新用户',role:'operator'}; bot=null; canCreate=true;
        await mount(); await step(1); await click('前往召唤',guide());
        await wait(()=>document.querySelector('.create-card input') === document.activeElement,'existing create field not focused');
        check(!requests.some(r => r.path==='/api/employees' && r.method==='POST'),'auto-created Bot');
        await click('下一步',guide()); await step(2); check(!byText('填入示例',guide()),'no Bot example offered');
        // Logged out: no guide.
        meSignedIn=false; await mount(); check(!guide(),'logged out guide shown');
        result.textContent = 'PASS ' + innerWidth;
      } catch (err) { result.textContent = 'FAIL ' + err.message + '\\n' + err.stack; }
    `);
    await server.listen();
    const origin = "http://127.0.0.1:" + (server.httpServer!.address() as any).port;
    const browser = process.env.VEGA_CHROME_PATH || "chromium";
    for (const width of [360, 1280]) {
      const result = await browserFixtureResult(browser, origin + "/.tmp/" + basename(dir) + "/index.html", join(dir,"chrome-"+width), { width, height: 900, timeoutMs: 55000 });
      assert.equal(result, "PASS " + width);
    }
  } finally {
    await server.close();
    // Chromium's auxiliary processes can finish profile writes just after
    // the browser exits. Match the bounded cleanup used by other real-browser
    // fixtures; persistent deletion errors still fail the test.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
