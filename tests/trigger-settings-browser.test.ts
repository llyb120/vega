import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { createServer } from "vite";
import vue from "@vitejs/plugin-vue";

const run = promisify(execFile);

test("personal trigger settings can create, edit, disable and delete a webhook", { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 60000 }, async () => {
  const root = process.cwd(), temp = join(root, ".tmp");
  await mkdir(temp, { recursive: true });
  const dir = await mkdtemp(join(temp, "trigger-settings-"));
  const server = await createServer({ configFile: false, root, plugins: [vue()], server: { host: "127.0.0.1", port: 0, watch: null }, logLevel: "error" });
  try {
    await writeFile(join(dir, "index.html"), '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><div id="app"></div><pre id="result">pending</pre><script type="module" src="./fixture.js"></script>');
    await writeFile(join(dir, "fixture.js"), `
      import { createApp, h, nextTick, vaporInteropPlugin } from 'vue';
      import SettingsView from '/web/src/SettingsView.vue';
      import '/web/src/style.css';
      const result = document.querySelector('#result');
      const check = (ok, text) => { if (!ok) throw Error(text); };
      const settle = async () => { await nextTick(); await new Promise(resolve => setTimeout(resolve, 10)); await nextTick(); };
      const input = (el, value) => { el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); };
      const change = (el, value) => { el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); };
      const checkTarget = (el, checked) => { el.checked = checked; el.dispatchEvent(new Event('change', { bubbles: true })); };
      const requests = [], errors = []; let rows = [];
      const api = async (path, method = 'GET', data) => {
        if (path === '/me/vault') return { entries: [] };
        if (path === '/me/external-mcp') return { configs: [] };
        if (path === '/me/work-principles') return { workPrinciples: '' };
        if (path === '/groups') return [{ id: 'g1', name: '项目群' }];
        if (path === '/me/triggers' && method === 'GET') return { triggers: JSON.parse(JSON.stringify(rows)), droppedAt: null };
        requests.push({ path, method, data: data && JSON.parse(JSON.stringify(data)) });
        if (path === '/me/triggers' && method === 'POST') {
          const normalizedScope = data.scope == null
            ? undefined
            : {
                employees: [...(data.scope.employees || [])],
                ...(Array.isArray(data.scope.groups) && data.scope.groups.length ? { groups: [...data.scope.groups] } : {}),
              };
          const prev = rows.find(r => r.id === data.id);
          const savedRow = { id: data.id || 'tr1', name: data.name, enabled: data.enabled, condition: data.condition, action: data.action, mode: data.mode || 'template', scriptEvents: data.mode === 'script' ? ['task_conclusion', 'artifact_created'] : undefined, scope: normalizedScope, url: data.url || prev?.url || rows[0]?.url, body: data.body, script: data.script || '', hasUrl: true, hasHeaders: true };
          rows = data.id && rows.some(r => r.id === data.id) ? rows.map(r => r.id === data.id ? savedRow : r) : [...rows, savedRow];
        } else if (path === '/me/triggers/generate-script' && method === 'POST') {
          return { script: 'on("task_conclusion", async (e) => {\\n  await http.post("https://example.com/hook", { outcome: e.outcome, text: e.message });\\n});\\non("artifact_created", async (e) => {\\n  await http.post("https://example.com/art", { label: e.artifact?.label });\\n});', summary: '监听任务结论与新产物并异步推送', model: 'fixture/coder' };
        } else if (path === '/me/triggers/test-script' && method === 'POST') {
          return { ok: true, httpCount: 1, subscribedEvents: ['task_conclusion', 'artifact_created'], requests: [{ method: 'POST', url: 'https://example.com/hook', headers: {}, body: JSON.stringify({ type: data.event?.type, outcome: data.event?.outcome }), status: 200, ok: true, dryRun: true }], durationMs: 0.2 };
        } else if (path.startsWith('/me/triggers/') && path.endsWith('/update') && method === 'POST') {
          const id = decodeURIComponent(path.slice('/me/triggers/'.length, -'/update'.length));
          const target = rows.find(r => r.id === id);
          if (target) target.enabled = data.enabled;
        } else if (path.startsWith('/me/triggers/') && path.endsWith('/delete') && method === 'POST') {
          const id = decodeURIComponent(path.slice('/me/triggers/'.length, -'/delete'.length));
          rows = rows.filter(r => r.id !== id);
        }
        return { ok: true };
      };
      try {
        window.confirm = () => true;
        window.__seedLegacy = () => {
          rows.push(
            { id: 'tr-legacy', name: '旧群聊触发器', enabled: true, condition: 'employee_message', action: 'http', mode: 'template', scope: { employees: ['e1'], groups: ['g1'] }, url: 'https://example.com/legacy', body: '{}', script: '', hasUrl: true, hasHeaders: true },
            { id: 'tr-empty-groups', name: '旧无群聊触发器', enabled: true, condition: 'employee_message', action: 'http', mode: 'template', scope: { employees: ['e2'], groups: [] }, url: 'https://example.com/empty-grp', body: '{}', script: '', hasUrl: true, hasHeaders: true },
          );
        };
        createApp({ render: () => h(SettingsView, { api, config: {}, models: [], userId: 'u1', tab: 'triggers', admin: false, canExecute: true, employees: [{ id: 'e1', name: '热心市民小周' }, { id: 'e2', name: '热心市民小林' }], onError: error => errors.push(error) }) }).use(vaporInteropPlugin).mount('#app');
        for (let i = 0; i < 40 && !document.querySelector('.trigger-form'); i++) await settle();
        await settle();
        check([...document.querySelectorAll('.settings-nav button')].some(button => button.textContent.includes('触发器')), 'personal settings has no trigger tab');
        let form = document.querySelector('.trigger-form');
        check(form && !form.closest('[hidden]'), 'trigger page is not visible');
        check(JSON.parse(form.querySelectorAll('textarea')[1].value).text.content.includes('{{message}}'), 'WeCom template is missing');
        check(JSON.parse(form.querySelectorAll('textarea')[1].value).text.content.includes('{{taskLinks}}'), 'task links are missing from the default template');
        const name = form.querySelector('input[name=trigger-name]'), url = form.querySelector('input[name=trigger-webhook-url]');
        check(form.autocomplete === 'off' && name.autocomplete === 'off' && url.autocomplete === 'off' && url.type === 'url', 'trigger fields must not be treated as a login');
        const actionBox = form.querySelectorAll('select')[1].getBoundingClientRect(), enabledBox = form.querySelector('.trigger-enabled input').getBoundingClientRect();
        if (enabledBox.left >= actionBox.right) check(Math.abs((actionBox.top + actionBox.bottom - enabledBox.top - enabledBox.bottom) / 2) <= 2, 'enable checkbox is not aligned with the action control');
        const condSelect = form.querySelector('select[name=trigger-condition]');
        check([...condSelect.options].map(o => o.value).join(',') === 'employee_message,task_conclusion,artifact_created', 'new trigger conditions are missing');
        change(condSelect, 'task_conclusion'); await settle();
        check(form.textContent.includes('仅推送任务结果'), 'task_conclusion hint missing');
        change(condSelect, 'artifact_created'); await settle();
        check(form.textContent.includes('新产物生成'), 'artifact_created hint missing');
        input(name, '企业微信');
        input(url, 'https://example.com/hook?key=secret');
        const scopeSelect = form.querySelector('select[name=trigger-scope]');
        check([...scopeSelect.options].find(o => o.value === 'selected')?.textContent.trim() === '指定热心市民', 'new trigger scope option must not mention groups');
        change(scopeSelect, 'selected'); await settle();
        check(!form.querySelector('fieldset[name=trigger-groups]'), 'new trigger must not show group fieldset');
        check(!form.querySelector('.targets').textContent.includes('选中群聊时'), 'new trigger targets hint must not mention group selection');
        const labels = [...form.querySelectorAll('.targets fieldset:first-of-type label.check')].map(el => el.getBoundingClientRect());
        check(labels.length === 2 && (labels[1].top >= labels[0].bottom + 6 || labels[1].left >= labels[0].right + 16), 'target options overlap or lack spacing');
        form.requestSubmit(); await settle();
        check(requests.length === 0 && errors.at(-1) === '请至少选择一位热心市民', 'empty restricted scope must not mention groups');
        checkTarget(form.querySelector('input[value=e1]'), true);
        form.requestSubmit(); await settle();
        check(requests.length === 1 && requests[0].data.url.includes('key=secret') && requests[0].data.condition === 'artifact_created', 'create did not submit URL and condition');
        check(JSON.stringify(requests[0].data.scope) === JSON.stringify({ employees: ['e1'] }) && !('groups' in requests[0].data.scope), 'selected scope must omit groups when none are bound');
        check(document.querySelector('.item-list li')?.textContent.includes('有新产物生成') && document.querySelector('.item-list li')?.textContent.includes('热心市民小周') && !document.querySelector('.item-list li')?.textContent.includes('项目群'), 'condition or selected scope is missing from the list');
        document.querySelectorAll('.item-list li button')[1].click(); await settle();
        form = document.querySelector('.trigger-form');
        check(form.querySelector('select[name=trigger-condition]').value === 'artifact_created', 'saved condition must be restored on edit');
        check(form.querySelector('input[name=trigger-webhook-url]').value === 'https://example.com/hook?key=secret', 'saved URL must be visible on edit');
        check(form.querySelector('input[value=e1]').checked && !form.querySelector('input[value=g1]') && !form.querySelector('fieldset[name=trigger-groups]'), 'saved targets must be selected on edit without group fieldset');
        input(form.querySelector('input[name=trigger-webhook-url]'), 'https://example.com/new-hook?key=updated');
        form.requestSubmit(); await settle();
        check(requests[1].data.id === 'tr1' && requests[1].data.url === 'https://example.com/new-hook?key=updated' && requests[1].data.scope.employees.length === 1 && !('groups' in requests[1].data.scope), 'editing without groups must not write groups');
        document.querySelectorAll('.item-list li button')[1].click(); await settle();
        check(document.querySelector('input[name=trigger-webhook-url]').value === 'https://example.com/new-hook?key=updated', 'edited URL must remain visible');
        document.querySelectorAll('.item-list li button')[0].click(); await settle();
        check(requests[2].path === '/me/triggers/tr1/update' && requests[2].method === 'POST' && requests[2].data.enabled === false, 'disable did not save');
        document.querySelectorAll('.item-list li button')[2].click(); await settle();
        check(requests[3].path === '/me/triggers/tr1/delete' && requests[3].method === 'POST' && !document.querySelector('.item-list li'), 'delete did not update the list');
        // Legacy trigger with empty groups[] is treated as having no group binding; legacy trigger with bound groups shows, echoes, preserves on edit, and hides once cleared and saved.
        window.__seedLegacy();
        [...document.querySelectorAll('button')].find(b => b.textContent.includes('刷新状态')).click(); await settle();
        const listItems = () => [...document.querySelectorAll('.item-list li')];
        check(listItems()[0]?.textContent.includes('群聊：项目群'), 'legacy group label missing from trigger list');
        check(!listItems()[1]?.textContent.includes('群聊：'), 'legacy empty-groups row must not display group label');
        // Edit legacy record whose saved groups is [] -> must NOT display group fieldset
        listItems()[1].querySelectorAll('button')[1].click(); await settle();
        form = document.querySelector('.trigger-form');
        check(!form.querySelector('fieldset[name=trigger-groups]') && [...form.querySelector('select[name=trigger-scope]').options].find(o => o.value === 'selected')?.textContent.trim() === '指定热心市民', 'legacy empty-groups trigger must not display group options');
        // Edit legacy record with bound groups ['g1'] -> must display and preselect bound group
        listItems()[0].querySelectorAll('button')[1].click(); await settle();
        form = document.querySelector('.trigger-form');
        check([...form.querySelector('select[name=trigger-scope]').options].find(o => o.value === 'selected')?.textContent.trim() === '指定热心市民或群聊', 'legacy bound-group trigger must show group option label');
        check(form.querySelector('fieldset[name=trigger-groups]') && form.querySelector('input[value=g1]')?.checked, 'legacy trigger must show and preselect bound groups');
        // Saving other edits while keeping g1 checked must preserve groups: ['g1']
        input(form.querySelector('input[name=trigger-name]'), '旧群聊触发器（改名保留群聊）');
        form.requestSubmit(); await settle();
        const keptLegacySave = requests.filter(r => r.data?.id === 'tr-legacy').at(-1);
        check(keptLegacySave && JSON.stringify(keptLegacySave.data.scope) === JSON.stringify({ employees: ['e1'], groups: ['g1'] }), 'editing legacy trigger without unchecking group must preserve groups');
        check(!document.querySelector('.trigger-form fieldset[name=trigger-groups]'), 'after saving, blank create form must not display group fieldset');
        // Re-edit preserved legacy trigger, uncheck g1, and save -> group binding is cleared and no longer shown
        listItems()[0].querySelectorAll('button')[1].click(); await settle();
        form = document.querySelector('.trigger-form');
        check(form.querySelector('fieldset[name=trigger-groups]') && form.querySelector('input[value=g1]')?.checked, 'preserved legacy trigger must still echo bound group on re-edit');
        checkTarget(form.querySelector('input[value=g1]'), false); await settle();
        form.requestSubmit(); await settle();
        const clearedLegacySave = requests.filter(r => r.data?.id === 'tr-legacy').at(-1);
        check(clearedLegacySave && JSON.stringify(clearedLegacySave.data.scope) === JSON.stringify({ employees: ['e1'] }) && !('groups' in clearedLegacySave.data.scope), 'clearing legacy groups must save without group binding');
        check(!listItems()[0]?.textContent.includes('群聊：项目群'), 'cleared legacy trigger list item must no longer display group');
        listItems()[0].querySelectorAll('button')[1].click(); await settle();
        form = document.querySelector('.trigger-form');
        check(!form.querySelector('fieldset[name=trigger-groups]') && [...form.querySelector('select[name=trigger-scope]').options].find(o => o.value === 'selected')?.textContent.trim() === '指定热心市民', 'cleared legacy trigger must not show group fieldset on re-edit');
        [...form.querySelectorAll('button')].find(b => b.textContent.includes('取消编辑'))?.click(); await settle();
        while (listItems().length) { listItems()[0].querySelectorAll('button')[2].click(); await settle(); }
        check(!document.querySelector('.item-list li'), 'legacy row cleanup failed');
        // Test JS script full-takeover mode + on(...) multi-event template + one-click AI generation + test box + save without webhook URL + overflow check.
        form = document.querySelector('.trigger-form');
        form.querySelector('button[name=trigger-mode-script]').click(); await settle();
        check(!form.querySelector('input[name=trigger-webhook-url]'), 'webhook URL field must be hidden in full script takeover mode');
        check(form.querySelector('textarea[name=trigger-script]').value.includes('on("task_conclusion"'), 'default script must showcase on() multi-event syntax');
        input(form.querySelector('textarea[name=trigger-script-prompt]'), '监听任务结论与新产物并异步推送'); await settle();
        form.querySelector('button[name=trigger-script-generate]').click(); await settle();
        check(form.querySelector('textarea[name=trigger-script]').value.includes('on("artifact_created"'), 'generated multi-event script was not applied');
        form.querySelector('.script-editor-head button').click(); await settle();
        check(!form.querySelector('input[name=trigger-test-is-group]'), 'new script trigger test box must not show group scene toggle');
        change(form.querySelector('select[name=trigger-test-type]'), 'artifact_created'); await settle();
        form.querySelector('button[name=trigger-script-test]').click(); await settle();
        check(requests.at(-1).path === '/me/triggers/test-script' && requests.at(-1).data.event.type === 'artifact_created', 'script test did not submit artifact_created event');
        check(document.documentElement.scrollWidth <= innerWidth + 1, 'script mode overflows on a narrow screen');
        input(form.querySelector('input[name=trigger-name]'), '脚本告警');
        form.requestSubmit(); await settle();
        check(requests.at(-1).data.mode === 'script' && requests.at(-1).data.script.includes('await http.post'), 'script trigger was not submitted');
        check(document.querySelector('.item-list li')?.textContent.includes('JS 脚本') && document.querySelector('.item-list li')?.textContent.includes('任务结论'), 'script badge or subscribed events missing from list');
        check(document.documentElement.scrollWidth <= innerWidth + 1, 'settings overflow on a narrow screen');
        result.textContent = 'ok';
      } catch (error) { result.textContent = error.stack || String(error); }
    `);
    await server.listen();
    const address = server.httpServer!.address();
    assert(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/.tmp/${basename(dir)}/index.html`;
    const browser = process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
    for (const width of [360, 1280]) {
      const { stdout } = await run(browser, ["--headless=new", "--no-first-run", "--no-default-browser-check", "--no-sandbox", "--disable-gpu", `--window-size=${width},900`, "--user-data-dir=" + join(dir, "profile-" + width), "--virtual-time-budget=10000", "--dump-dom", url], { timeout: 45000, maxBuffer: 4 << 20, windowsHide: true });
      const report = stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
      assert.equal(report, "ok", `${width}px: ${report || "fixture did not return a result"}`);
    }
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
