import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import vue from "@vitejs/plugin-vue";
import { createServer } from "vite";

test("shared BOT grants save in place and read-only histories stay scoped to the selected member", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 60000,
}, async () => {
  const root = process.cwd(), temp = join(root, ".tmp");
  await mkdir(temp, { recursive: true });
  const dir = await mkdtemp(join(temp, "bot-panels-"));
  const server = await createServer({ configFile: false, root, plugins: [vue()], logLevel: "error",
    server: { host: "127.0.0.1", port: 0, watch: null } });
  try {
    await writeFile(join(dir, "index.html"), `<!doctype html><meta charset="utf-8">
      <div id="fixture" style="width:320px;height:560px;overflow:auto"></div>
      <pre id="result">pending</pre><script type="module" src="./fixture.js"></script>`);
    await writeFile(join(dir, "fixture.js"), `
      import { createApp, h, nextTick, reactive, vaporInteropPlugin } from 'vue';
      import BotSharing from '/web/src/BotSharing.vue';
      import BotExperience from '/web/src/BotExperience.vue';
      import BotSharedSettings from '/web/src/BotSharedSettings.vue';
      import EmployeeHeader from '/web/src/EmployeeHeader.vue';
      import '/web/src/style.css';
      const root = document.querySelector('#fixture'), result = document.querySelector('#result');
      const fixture = (component, props) => createApp({ render: () => h(component, { ...props, ref:"panel" }) }).use(vaporInteropPlugin);
      const check = (v, why) => { if (!v) throw Error(why); };
      const settle = async () => { await new Promise(r => setTimeout(r, 0)); await nextTick(); };
      const find = (s, el = root) => el.querySelector(s);
      const input = (el, value) => { el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); };
      const change = (el, value) => { el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); };
      const employee = reactive({ id: 'b', name: 'bot', instruction: 'initial' });
      const users = Array.from({ length: 12 }, (_, i) => ({
        id: String(i), username: 'member-' + i, role: i === 1 ? 'viewer' : 'operator',
        access: i === 0 ? 'use' : 'revoked', settings: i === 0,
      }));
      try {
        const posts = [];
        let gets = 0, finish;
        const sharing = fixture(BotSharing, { employee, api: async (path, method, body) => {
          if (!body) { gets++; return { users }; }
          posts.push(body);
          if (body.userId === '9') return new Promise(r => { finish = r; });
          if (body.userId === '8') throw Error('denied');
          return {ok: true};
        }});
        const app = sharing.mount(root);
        await settle();
        const rows = root.querySelectorAll('.member'), row = rows[9];
        check(rows.length === 12, 'show all members');
        check(find('.segmented button:nth-of-type(3)', rows[1]).disabled, 'viewer must never receive use');
        check(root.scrollWidth === root.clientWidth, 'narrow roster overflow');
        root.scrollTop = row.offsetTop - 120;
        const before = row.getBoundingClientRect().top;
        find('.segmented button:nth-of-type(3)', row).click();
        await settle();
        find('.segmented button:nth-of-type(3)', row).click();
        find('[role=switch]', rows[0]).click();
        await settle();
        check(posts.length === 2 && posts[1].settings === false, 'other members save independently');
        app.$refs.panel.applyChange({id: '9', access: 'use', settings: false});
        finish({ok: true});
        await settle();
        check(gets === 1 && row === root.querySelectorAll('.member')[9] && row.getBoundingClientRect().top === before, 'editing must preserve the current row');
        check(!find('[role=switch]', row).disabled, 'use allows settings grant');
        find('.segmented button:nth-of-type(3)', rows[8]).click();
        await settle();
        check(find('[aria-pressed=true]', rows[8]).textContent.trim() === '未共享' && find('[role=alert]', rows[8]), 'failed grant rolls back');
        input(find('input[type=search]'), 'member-9');
        await settle();
        app.$refs.panel.applyChange({id:'9', access:'read', settings:false});
        await settle();
        check(find('input').value === 'member-9' && find('[role=switch]').disabled, 'external update retains search');
        sharing.unmount();

        let payload;
        const settings = fixture(BotSharedSettings, { employee,
          api: async (_path, _method, body) => { payload = body; return {ok: true}; },
          onChanged: (id, changes) => { if (id === employee.id) Object.assign(employee, changes); },
        });
        settings.mount(root);
        input(find('input'), 'updated');
        employee.instruction = 'remote';
        await settle();
        find('button.primary').click();
        await settle();
        check(payload.name === 'updated' && !('instruction' in payload) && employee.name === 'updated', 'send changed fields only');
        check(find('textarea').value === 'remote' && find('button.primary').disabled, 'keep external updates and acknowledge save');
        settings.unmount();

        let stale, last;
        const message = (text, origin) => ({text, role:'user', files:[], seq:1, at:1000, origin});
        const history = fixture(BotExperience, { employeeId:'b', name:'bot', api: async path => {
          if (!path.includes('?')) return {users};
          last = new URLSearchParams(path.split('?')[1]);
          if (last.get('userId') === '0') return new Promise(r => { stale = r; });
          if (last.get('q')) return { messages:[], total:0 };
          if (last.get('offset') === '12') return { messages:[message('same', 'first'),message('same', 'second')], total:14 };
          return {messages: Array.from({length:12}, (_, i) => message('recent-' + i, '')), total:14};
        }});
        history.mount(root);
        await settle();
        change(find('select'), '2');
        await settle();
        stale({messages:[message('wrong-member', '')], total:1});
        await settle();
        check(!root.textContent.includes('wrong-member') && root.textContent.includes('recent-11'), 'late response cannot replace a different conversation');
        const log = find('.chat-log'), anchor = find('article');
        log.scrollTop = 0;
        const top = anchor.getBoundingClientRect().top;
        input(find('form input[type=search]'), 'draft');
        find('.earlier').click();
        await settle();
        check(last.get('q') === '' && log.querySelectorAll('article').length === 14, 'preserve query and both source groups');
        check(anchor.isConnected && Math.abs(anchor.getBoundingClientRect().top - top) <= 1, 'older messages preserve reading position');
        change(find('input[type=date]'), '2026-12-23');
        await settle();
        check(last.get('q') === 'draft' && last.has('from') && last.has('to') && !find('article'), 'combined search and date filter');
        check(root.scrollWidth === root.clientWidth && find('form').scrollWidth === find('form').clientWidth, 'narrow filters overflow');
        history.unmount();

        let request;
        const legacy = fixture(BotExperience, {employeeId:'b', legacy:true, name:'bot', api:async path => {
          request = path;
          return {messages:[message('my history', 'group')], total:1};
        }});
        legacy.mount(root);
        await settle();
        check(request.startsWith('/employees/b/legacy?') && !find('select') && find('article').textContent.includes('my history'), 'personal history stays separate');
        legacy.unmount();

        const header = fixture(EmployeeHeader, {employee, tab:'settings', tabs:[
          ['chat', '对话'], ['tasks', '任务'], ['schedule', '日程表'], ['memories', '记忆'], ['settings', '设置'],
        ]});
        header.mount(root);
        await settle();
        const nav = find('.employee-tabs').getBoundingClientRect(), active = find('[aria-current=page]').getBoundingClientRect();
        check(nav.top >= find('.identity').getBoundingClientRect().bottom && active.right <= nav.right + 1, 'narrow member header must not overlap the active tab');
        header.unmount();
        result.textContent = 'ok';
      } catch (e) { result.textContent = e.stack || String(e); }
    `);
    await server.listen();
    const address = server.httpServer!.address();
    assert(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/.tmp/${basename(dir)}/index.html`;
    const { stdout } = await promisify(execFile)(process.env.VEGA_CHROME_PATH || "google-chrome",
      ["--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--user-data-dir=" + join(dir, "profile"),
        "--window-size=360,900", "--virtual-time-budget=10000", "--dump-dom", url],
      { timeout: 45000, maxBuffer: 4 << 20, windowsHide: true });
    const report = stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
    assert.equal(report, "ok", report || "no result from browser");
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
