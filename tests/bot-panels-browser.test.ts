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
      import EmployeeChat from '/web/src/EmployeeChat.vue';
      import BotSharedSettings from '/web/src/BotSharedSettings.vue';
      import EmployeeCapabilities from '/web/src/EmployeeCapabilities.vue';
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
        access: i === 0 ? 'use' : i === 1 ? 'read' : 'revoked',
        settings: i === 0, principles: i === 0, skills: false, mcp: false, browser: false,
      }));
      try {
        const posts = [];
        let gets = 0, searches = 0, finish;
        const sharing = fixture(BotSharing, { employee, api: async (path, method, body) => {
          if (!body) {
            if (path.includes('?q=')) {
              searches++;
              const q = decodeURIComponent(path.split('?q=')[1]).toLowerCase();
              return { users: users.filter(u => u.access === 'revoked' && u.username.toLowerCase().includes(q)) };
            }
            gets++;
            return { users: users.filter(u => u.access !== 'revoked') };
          }
          posts.push(body);
          if (body.userId === '9' && body.skills) return new Promise(r => { finish = r; });
          if (body.userId === '8') throw Error('denied');
          const hit = users.find(u => u.id === body.userId);
          if (hit) Object.assign(hit, body);
          return { ok: true };
        }});
        const app = sharing.mount(root);
        await settle();

        // Only active shared members (member-0 and member-1) are shown initially, never all 12 users.
        let rows = root.querySelectorAll('.member');
        check(rows.length === 2, 'only list active shared members, got ' + rows.length);
        check(find('.segmented button:nth-of-type(2)', rows[1]).disabled, 'viewer must never receive use');
        check(Array.from(rows[1].querySelectorAll('input[type=checkbox]')).every(cb => cb.disabled), 'read-only member checkboxes disabled');
        check(rows[0].querySelectorAll('input[type=checkbox]').length === 5, 'five permission checkboxes listed');
        check(root.scrollWidth === root.clientWidth, 'narrow roster overflow');

        // Search to add member-9 as use.
        input(find('input[type=search]'), 'member-9');
        await settle();
        check(searches === 1 && root.querySelectorAll('.candidate-row').length === 1, 'search finds unshared candidate');
        find('.candidate-row button.primary').click();
        await settle();
        rows = root.querySelectorAll('.member');
        check(rows.length === 3 && find('input[type=search]').value === '', 'adding candidate moves it to active list and clears empty search');
        check(root.scrollWidth === root.clientWidth, 'narrow roster overflow after add');

        // Toggle Skill checkbox on member-9 (in-flight) while toggling MCP on member-0 independently.
        const row9 = rows[2];
        const skillBox9 = row9.querySelectorAll('input[type=checkbox]')[0];
        const mcpBox0 = rows[0].querySelectorAll('input[type=checkbox]')[1];
        skillBox9.click();
        await settle();
        mcpBox0.click();
        await settle();
        check(posts.at(-1).userId === '0' && posts.at(-1).mcp === true, 'other members save checkbox independently');
        app.$refs.panel.applyChange({ id: '9', username: 'member-9', role: 'operator', access: 'use', skills: true, mcp: false, principles: true, browser: true, settings: false });
        finish({ ok: true });
        await settle();
        const boxes9 = Array.from(row9.querySelectorAll('input[type=checkbox]')).map(cb => cb.checked);
        check(gets === 1 && boxes9[0] && !boxes9[1] && boxes9[2] && boxes9[3] && !boxes9[4], 'checkboxes reflect saved & external updates');

        // Search and fail adding member-8 -> shows alert and keeps active count intact.
        input(find('input[type=search]'), 'member-8');
        await settle();
        find('.candidate-row button.primary').click();
        await settle();
        check(find('.search-alert[role=alert]') && root.querySelectorAll('.member').length === 3, 'failed add surfaces alert without adding row');
        find('.clear-btn').click();
        await settle();

        // Remove member-1 -> disappears from active list.
        find('.remove-btn', root.querySelectorAll('.member')[1]).click();
        await settle();
        check(root.querySelectorAll('.member').length === 2, 'removing member drops it from active roster');
        sharing.unmount();

        // Reload BotSharing and verify saved checkboxes & active roster read back identically.
        const reloadedSharing = fixture(BotSharing, { employee, api: async () => ({
          users: users.filter(u => u.access !== 'revoked'),
        })});
        reloadedSharing.mount(root);
        await settle();
        const reloadedRows = root.querySelectorAll('.member');
        check(reloadedRows.length === 2, 'reload keeps only active shared members');
        const reloadedBoxes0 = Array.from(reloadedRows[0].querySelectorAll('input[type=checkbox]')).map(cb => cb.checked);
        check(!reloadedBoxes0[0] && reloadedBoxes0[1] && reloadedBoxes0[2] && !reloadedBoxes0[3] && reloadedBoxes0[4], 'reload reads back saved checkbox states');
        reloadedSharing.unmount();

        // Granular EmployeeCapabilities: skills-only vs mcp-only shared member view.
        const skillsOnlyCaps = fixture(EmployeeCapabilities, { employeeId: 'b', api: async () => ({
          canEdit: true, canEditSkills: true, canEditMcp: false,
          skills: [{ id: 's1', name: 's1', description: 'desc', files: ['SKILL.md'] }],
          mcp: [{ name: 'm1' }],
        })});
        skillsOnlyCaps.mount(root);
        await settle();
        check(!!find('input[type=file]') && !find('.mcp-item'), 'skills-only capability hides MCP editor');
        skillsOnlyCaps.unmount();

        const mcpOnlyCaps = fixture(EmployeeCapabilities, { employeeId: 'b', api: async () => ({
          canEdit: true, canEditSkills: false, canEditMcp: true,
          skills: [{ name: 's1' }],
          mcp: [{ name: 'm1', config: { url: 'https://example.com/mcp' } }],
        })});
        mcpOnlyCaps.mount(root);
        await settle();
        check(!find('input[type=file]') && !!find('.mcp-item'), 'mcp-only capability hides skill uploader and shows MCP editor');
        mcpOnlyCaps.unmount();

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

        // Principles-only shared settings hides name & sleep switch and only edits work principles.
        const principlesOnlyEmp = reactive({ id: 'b', name: 'bot', instruction: 'init', canEditSettings: false, canEditPrinciples: true });
        const principlesPanel = fixture(BotSharedSettings, { employee: principlesOnlyEmp,
          api: async (_path, _method, body) => { payload = body; return { ok: true }; },
          onChanged: (_id, changes) => Object.assign(principlesOnlyEmp, changes),
        });
        principlesPanel.mount(root);
        await settle();
        check(!find('input') && !find('[role=switch]') && !!find('textarea'), 'principles-only mode hides basic settings');
        input(find('textarea'), 'updated principles');
        await settle();
        find('button.primary').click();
        await settle();
        check(payload.instruction === 'updated principles' && !('name' in payload), 'principles-only mode saves instruction');
        principlesPanel.unmount();

        let stale, last;
        const message = (text, origin) => ({text, role:'user', files:[], seq:1, at:1000, origin});
        const viewer = { id:'self', username:'本人' };
        const history = fixture(BotExperience, { owner:true, viewer, employeeId:'b', name:'bot', api: async path => {
          if (!path.includes('?')) return {users:[...users, viewer]};
          last = new URLSearchParams(path.split('?')[1]);
          if (last.get('userId') === 'self') return new Promise(r => { stale = r; });
          if (last.get('q')) return { messages:[], total:0 };
          if (last.get('offset') === '12') return { messages:[message('same', 'first'),message('same', 'second')], total:14 };
          return {messages: Array.from({length:12}, (_, i) => message('recent-' + i, '')), total:14};
        }});
        history.mount(root);
        await settle();
        check(last.get('userId') === 'self' && find('.person').getAttribute('aria-current') === 'true' &&
          find('.person .self-badge').textContent === '我', 'owner pinned, marked and selected on open');
        check(find('select').options.length === users.length + 1 && find('select').options[0].textContent === '本人（我）', 'mobile picker includes self once, first');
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

        const queries = [];
        const personal = fixture(BotExperience, { viewer, employeeId:'b', name:'bot', api: async path => {
          queries.push(new URLSearchParams(path.split('?')[1]));
          return {messages:[
            { ...message('自己的消息', ''), images:[{blobId:'blob-member'}], quickActions:[{label:'forbidden',command:'never'}] },
            { ...message('**重点** ![设计图](/api/files/old/diagram.png)', 'first'), role:'assistant',
              archiveTaskId:'t', preview:{title:'活动页面',url:'/preview/page/'}, step:'检查', stepNumber:2, stepText:'**步骤说明**', files:[{url:'/api/files/old/note.txt',name:'note.txt',size:1050}],
              images:[{url:'/api/files/old/photo.png'}], tasks:[{id:'t',title:'只读任务'}] },
          ],total:2};
        }});
        personal.mount(root);
        await settle();
        check(!find('aside') && !find('select') && find('.title .self-badge') && find('article').textContent.includes('自己的消息'), 'member has own history only');
        check(find('.user .chat-bubble.tinted img').getAttribute('src') === '/api/blobs/blob-member', 'DM bubble and stored image');
        check(find('.assistant .markdown-body strong').textContent === '重点' && find('.markdown-body img') &&
          find('.assistant .chat-bubble > img').getAttribute('src') === '/api/files/old/photo.png' && find('.file-card'), 'render Markdown and attachments like chat');
        check(find('.preview-card') && !find('.step-output-export'), 'preview with no task controls');
        find('.step-output summary').click();
        await settle();
        check(find('.step-output .markdown-body strong')?.textContent === '步骤说明', 'read-only step Markdown');
        check(!find('[data-message-seq],.chat-task-link,.chat-decisions,.chat-quick-action,.chat-export,[aria-label^=引用],[aria-label^=记住],[aria-label^=重新编辑]'), 'experience cannot act on messages');
        find('.assistant .chat-bubble > img').click();
        check(document.querySelector('.vega-lightbox-img')?.src.endsWith('/api/files/old/photo.png') && !document.querySelector('.vega-lightbox-annotate'), 'read-only image lightbox');
        document.querySelector('.vega-lightbox-close').click();
        input(find('form input[type=search]'), '自己的');
        change(find('input[type=date]'), '2026-12-23');
        await settle();
        check(queries[1].get('q') === '自己的' && queries[1].has('from') && queries[1].has('to'), 'member can search own history');
        find('.results button').click();
        await settle();
        check(queries.length === 3 && queries.every(p => p.get('userId') === 'self') && !queries[2].get('q') && !queries[2].has('from'), 'no roster or other member request');
        personal.unmount();

        root.style.display = 'flex';
        root.style.flexDirection = 'column';
        const until = async (fn, why) => {
          for (let i=0; i<100; i++) {
            if (fn()) return;
            await new Promise(r => setTimeout(r, 20));
          }
          throw Error(why + ' ' + root.textContent.slice(0,150));
        };
        let attempts = 0;
        const receipts = [], calls = [];
        const dm = reactive({employeeId:'b', userId:'member', name:'bot', shared:true, active:true, hasHistory:true,
          composer:{text:'draft', attachments:[]}, tasks:[], selectedTask:null, revision:0,
          onReceived: (_bot, _session, seq) => receipts.push(seq),
          api:async (path, method) => {
            calls.push(path);
            if (path.includes('/legacy?')) {
              if (++attempts === 1) throw Error('offline');
              if (path.includes('offset=2')) return {messages:[message('first page', 'first')], hasMore:false};
              const row = {...message('old question', 'first'), seq:998};
              const reply = {...message('**old answer**', 'second'), images:[{url:'/api/files/old/photo.png'}], seq:998, role:'assistant', tasks:[{id:'t1',title:'archived task'}],
                files:[{url:'/api/files/old/file.txt',name:'file.txt'},{url:'https://invalid.test', name:'blocked'}]};
              return {messages:[row, reply], hasMore:true};
            }
            return {session:{id:'private'}, messages:[{role:'user', seq:1, text:'today', at:2000}], hasMore:false, lastSeq:1};
          },
        });
        const chat = fixture(EmployeeChat, dm);
        // Simulate a delayed paint. A queued bottom scroll must not hold the
        // archive request open or prevent a second page after retry.
        const frame = window.requestAnimationFrame, pendingFrames = [];
        window.requestAnimationFrame = cb => pendingFrames.push(cb);
        try {
          chat.mount(root);
          await until(() => find('.chat-older button'), 'read failure should be retryable');
          check(find('.chat-list').textContent.includes('today') && dm.composer.text === 'draft', 'live chat remains usable');
          find('.chat-older button').click();
          await until(() => root.querySelectorAll('.chat-row[data-v-key^="archive:"]').length === 3, 'short histories should fill the main viewport');
        } finally {
          window.requestAnimationFrame = frame;
          pendingFrames.forEach(cb => frame.call(window, cb));
        }
        const list = find('.chat-list'), bubbles = [...list.querySelectorAll('.chat-bubble')];
        check(bubbles.length === 4 && ['first page','old question','old answer','today'].every((m,i)=>bubbles[i].textContent.includes(m)), 'same-seq archive rows precede live chat in order');
        check(!root.textContent.includes('历史对话') && !find('.bot-history') && !find('.chat-welcome'), 'no separate history window or empty state');
        check(list.querySelectorAll('[data-message-seq]').length === 1 && !list.querySelector('[data-message-seq="998"]'), 'legacy ids are not quote targets');
        check(list.querySelectorAll('.chat-task-link').length === 0 && bubbles[2].textContent.includes('archived task'), 'task labels are inert');
        check(bubbles[2].querySelector('.markdown-body strong') && bubbles[2].querySelector('img') && bubbles[2].querySelectorAll('a').length === 1 && bubbles[2].textContent.includes('file.txt'), 'keep only authorized media links');
        check(receipts.length > 0 && receipts.every(seq => seq === 1), 'only private messages advance read cursor');
        check(!find('.chat-older') && !calls.some(c=>c.includes('userId=')), 'no cross-member selection');
        dm.hasHistory = false;
        await settle();
        check(!find('.chat-row[data-v-key^="archive:"]') && find('.chat-list').textContent.includes('today'), 'rollback removes only the archive');
        chat.unmount();
        root.style.display = '';

        const header = fixture(EmployeeHeader, {employee, tab:'settings', tabs:[
          ['chat', '对话'], ['tasks', '任务'], ['browser', '浏览器'], ['capabilities', '技能 / MCP'], ['settings', '设置'],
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
