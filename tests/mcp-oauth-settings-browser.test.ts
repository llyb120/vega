import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { basename, join } from "node:path";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { createServer } from "vite";
import vue from "@vitejs/plugin-vue";

const run = promisify(execFile);

test("MCP settings confirm automatically by callback channel or manually by proof", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 60000,
}, async () => {
  const root = process.cwd(), temporary = join(root, ".tmp");
  await mkdir(temporary, { recursive: true });
  const dir = await mkdtemp(join(temporary, "mcp-settings-"));
  const server = await createServer({ configFile: false, root, plugins: [vue()], server: { host: "127.0.0.1", port: 0, watch: null }, logLevel: "error" });
  try {
    await writeFile(join(dir, "index.html"), '<!doctype html><meta charset="utf-8"><div id="settings"></div><pre id="result">pending</pre><script type="module" src="./fixture.js"></script>');
    await writeFile(join(dir, "fixture.js"), `
      import { createApp, h, nextTick, vaporInteropPlugin } from 'vue';
      import EmployeeCapabilities from '/web/src/EmployeeCapabilities.vue';
      import '/web/src/style.css';
      const result = document.querySelector('#result');
      const check = (ok, message) => { if (!ok) throw Error(message); };
      const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
      const until = async (condition, message) => {
        for (let i = 0; i < 80; i++) {
          await nextTick();
          if (condition()) return;
          await pause(25);
        }
        throw Error(message);
      };
      const base = '/employees/fixture-bot', flows = ['auto-fixture-state','manual-fixture-state'];
      const proofs = ['A12B34C56D78', '123456ABCDEF'];
      const calls = [], opens = [], errors = [];
      const config = { url: 'https://provider.invalid/mcp', oauth: true };
      let started = 0, status = 'pending', authorized = false;
      // Prevent an external popup in this UI-only regression. In the actual
      // component the receiver must be registered before window.open.
      window.open = (...args) => { opens.push(args); return null; };
      const api = async (path, method, data) => {
        calls.push({ path, method, data });
        if (path === base + '/capabilities') return {
          canEdit: true, canEditMcp: true, canEditSkills: true, skills: [],
          mcp: [{ name: 'fixture', config, oauth: { authorized } }],
        };
        if (path === base + '/mcp/oauth/start' && method === 'POST') {
          const state = flows[started++];
          status = 'pending';
          return { status: 'redirect', state, authorizationUrl: 'https://provider.invalid/auth' };
        }
        if (path === base + '/mcp/oauth/status/' + flows[started - 1]) return { status };
        if (path === base + '/mcp/oauth/finish' && method === 'POST') {
          check(data.name === 'fixture' && data.state === flows[started - 1] && data.proof === proofs[started - 1], 'incorrect finish request');
          await pause(100);
          status = 'completed'; authorized = true;
          return { ok: true };
        }
        if (path === base + '/mcp/test' && method === 'POST')
          return { results: { fixture: { status: 'connected', toolCount: 1, elapsedMs: 1 } } };
        throw Error('unexpected API call: ' + path);
      };
      const finishCalls = () => calls.filter(call => call.path === base + '/mcp/oauth/finish');
      const button = label => [...document.querySelectorAll('.mcp-item button')].find(el => el.textContent.trim() === label);
      const broadcast = state => new BroadcastChannel('vega-mcp-oauth:' + state);
      try {
        const app = createApp({ render: () => h(EmployeeCapabilities, { employeeId: 'fixture-bot', api, onError: error => errors.push(error) }) }).use(vaporInteropPlugin);
        app.mount('#settings');
        await until(() => button('OAuth 授权') && !button('OAuth 授权').disabled, 'authorization button missing');
        button('OAuth 授权').click();
        await until(() => opens.length === 1, 'authorization not opened');
        check(opens[0][2].includes('noopener'), 'OAuth popup requires opener isolation');
        const wrong = broadcast('unrelated-state');
        wrong.postMessage({ proof: proofs[0] }); wrong.close();
        await pause(120);
        check(finishCalls().length === 0, 'wrong channel must not complete authorization');
        const returning = broadcast(flows[0]);
        let confirmed = false;
        returning.onmessage = ({data}) => { if (data.completed === true) confirmed = true; };
        returning.postMessage({ proof: 'invalid' });
        returning.postMessage({ proof: proofs[0] });
        returning.postMessage({ proof: proofs[0] });
        await until(() => confirmed && button('重新授权') && !button('重新授权').disabled, 'automatic flow did not finish');
        check(finishCalls().length === 1, 'duplicate callback submitted twice');
        button('重新授权').click();
        await until(() => opens.length === 2, 'second authorization not opened');
        returning.postMessage({ proof: proofs[0] }); returning.close();
        status = 'awaiting_confirmation';
        window.dispatchEvent(new Event('focus'));
        await until(() => document.querySelector('input[aria-label="OAuth 确认码"]'), 'manual proof input missing');
        const field = document.querySelector('input[aria-label="OAuth 确认码"]');
        field.value = proofs[1].toLowerCase();
        field.form.requestSubmit();
        field.form.requestSubmit();
        await until(() => button('重新授权') && !button('重新授权').disabled, 'manual flow did not finish');
        check(finishCalls().length === 2, 'manual duplicate or stale callback submitted twice');
        check(calls.filter(c => c.path === base + '/mcp/oauth/start').length === 2, 'unexpected start calls');
        check(errors.length === 0, 'unexpected UI error: ' + errors.join(';'));
        app.unmount();
        result.textContent = 'ok';
      } catch (error) { result.textContent = error.stack || String(error); }
    `);
    await server.listen();
    const address = server.httpServer!.address();
    assert(address && typeof address !== "string");
    const browser = process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
    const { stdout } = await run(browser, ["--headless=new", "--no-first-run", "--no-default-browser-check", "--no-sandbox", "--disable-gpu", "--user-data-dir=" + join(dir, "profile"), "--virtual-time-budget=10000", "--dump-dom", `http://127.0.0.1:${address.port}/.tmp/${basename(dir)}/index.html`], { timeout: 45000, maxBuffer: 4 << 20, windowsHide: true });
    const report = stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
    assert.equal(report, "ok", report || "fixture did not return a result");
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
