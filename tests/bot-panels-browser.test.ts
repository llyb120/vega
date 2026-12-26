import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
      const employee = reactive({ id: 'b', name: 'bot', instruction: 'initial', mine: false, canEditSettings: true, canEditPrinciples: true });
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
        check(Array.from(row9.querySelectorAll('input[type=checkbox]')).every(cb => !cb.disabled), 'in-flight save must not disable checkboxes and cause disabled->enabled flash');
        mcpBox0.click();
        await settle();
        check(posts.at(-1).userId === '0' && posts.at(-1).mcp === true, 'other members save checkbox independently');
        app.$refs.panel.applyChange({ id: '9', username: 'member-9', role: 'operator', access: 'use', skills: true, mcp: false, principles: true, browser: true, settings: false });
        finish({ ok: true });
        await settle();
        const boxes9 = Array.from(row9.querySelectorAll('input[type=checkbox]')).map(cb => cb.checked);
        check(gets === 1 && boxes9[0] && !boxes9[1] && boxes9[2] && boxes9[3] && !boxes9[4], 'checkboxes reflect saved & external updates');

        // Rapid consecutive checkbox toggles + delayed own SSE echo must never flash disabled or revert checked state when "已保存" appears.
        let disabledMutations = 0;
        const obs9 = new MutationObserver((records) => {
          for (const rec of records) {
            if (rec.attributeName === 'disabled') disabledMutations++;
          }
        });
        for (const cb of row9.querySelectorAll('input[type=checkbox]')) obs9.observe(cb, { attributes: true });
        const mcpBox9 = row9.querySelectorAll('input[type=checkbox]')[1];
        const settingsBox9 = row9.querySelectorAll('input[type=checkbox]')[4];
        mcpBox9.click();
        await settle();
        const finishMcp = finish;
        check(row9.getAttribute('aria-busy') === 'true' && mcpBox9.checked && Array.from(row9.querySelectorAll('input[type=checkbox]')).every(cb => !cb.disabled), 'first rapid toggle stays enabled while saving');
        settingsBox9.click();
        await settle();
        check(mcpBox9.checked && settingsBox9.checked, 'second toggle while first save in-flight stays optimistically checked');
        // First request resolves and its delayed SSE echo arrives before second request finishes.
        finishMcp({ ok: true });
        app.$refs.panel.applyChange({ id: '9', username: 'member-9', role: 'operator', access: 'use', skills: true, mcp: true, principles: true, browser: true, settings: false });
        await settle();
        check(mcpBox9.checked && settingsBox9.checked && row9.getAttribute('aria-busy') === 'true', 'delayed SSE echo from earlier save never reverts newer optimistic checkbox');
        finish({ ok: true });
        await settle();
        app.$refs.panel.applyChange({ id: '9', username: 'member-9', role: 'operator', access: 'use', skills: true, mcp: true, principles: true, browser: true, settings: true });
        await settle();
        obs9.disconnect();
        check(disabledMutations === 0, 'checkboxes never toggle disabled attribute during save -> 已保存 transition');
        check(find('[role=status].saved', row9)?.textContent.includes('已保存'), 'row transitions cleanly to 已保存');
        check(Array.from(row9.querySelectorAll('input[type=checkbox]')).every(cb => cb.checked && !cb.disabled), 'all 5 checkboxes remain checked and enabled after 已保存');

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

        let payload, leftArgs = null, controlPosts = 0;
        const settings = fixture(BotSharedSettings, { employee,
          api: async (_path, _method, body) => { controlPosts++; payload = body; return {ok: true}; },
          onChanged: (id, changes) => { if (id === employee.id) Object.assign(employee, changes); },
          onLeave: (id, name) => { leftArgs = [id, name]; },
        });
        settings.mount(root);
        input(find('input'), 'updated');
        employee.instruction = 'remote';
        await settle();
        find('button.primary').click();
        await settle();
        check(payload.name === 'updated' && !('instruction' in payload) && employee.name === 'updated', 'send changed fields only');
        check(find('textarea').value === 'remote' && find('button.primary').disabled, 'keep external updates and acknowledge save');
        check(!!find('.danger-zone button.danger'), 'full shared settings also renders return-share button');
        find('.danger-zone button.danger').click();
        await settle();
        check(controlPosts === 1 && leftArgs?.[0] === 'b' && leftArgs?.[1] === 'updated', 'return-share button emits leave without submitting settings form');
        settings.unmount();

        // Basic-only shared settings shows name & sleep switch + return-share, hiding work principles.
        const basicOnlyEmp = reactive({ id: 'b', name: 'basic-bot', instruction: 'init', mine: false, canEditSettings: true, canEditPrinciples: false });
        const basicPanel = fixture(BotSharedSettings, { employee: basicOnlyEmp, api: async () => ({ ok: true }) });
        basicPanel.mount(root);
        await settle();
        check(!!find('input') && !!find('[role=switch]') && !find('textarea') && !!find('.danger-zone button.danger'), 'basic-only mode hides principles and keeps return-share');
        basicPanel.unmount();

        // Principles-only shared settings hides name & sleep switch and only edits work principles + return-share.
        const principlesOnlyEmp = reactive({ id: 'b', name: 'bot', instruction: 'init', mine: false, canEditSettings: false, canEditPrinciples: true });
        const principlesPanel = fixture(BotSharedSettings, { employee: principlesOnlyEmp,
          api: async (_path, _method, body) => { payload = body; return { ok: true }; },
          onChanged: (_id, changes) => Object.assign(principlesOnlyEmp, changes),
        });
        principlesPanel.mount(root);
        await settle();
        check(!find('input:not(.principle-title)') && !find('.sleep [role=switch]') && !!find('.principle-title') && !!find('textarea') && !!find('.danger-zone button.danger'), 'principles-only mode hides basic settings and keeps return-share');
        input(find('textarea'), 'updated principles');
        await settle();
        find('button.primary').click();
        await settle();
        check(payload.instruction === 'updated principles' && !('name' in payload), 'principles-only mode saves instruction');
        principlesPanel.unmount();

        // No-edit-permission & implicit-undefined shared settings renders ONLY return-share card without form, inputs, or save button.
        for (const noPermEmp of [
          reactive({ id: 'b-ro', name: '只读市民', mine: false, readOnly: true, canEditSettings: false, canEditPrinciples: false }),
          reactive({ id: 'b-implicit', name: '未显式授权市民', mine: false }),
        ]) {
          let emittedLeave = null;
          const leaveOnlyPanel = fixture(BotSharedSettings, {
            employee: noPermEmp,
            leaving: noPermEmp.id === 'b-implicit',
            api: async () => { throw Error('must not call settings save'); },
            onLeave: (id, name) => { emittedLeave = [id, name]; },
          });
          leaveOnlyPanel.mount(root);
          await settle();
          check(!find('form') && !find('input') && !find('textarea') && !find('[role=switch]') && !find('button.primary'), 'unprivileged shared settings hides form and inputs');
          const leaveBtn = find('.danger-zone button.danger');
          check(!!leaveBtn, 'unprivileged shared settings shows return-share button');
          if (noPermEmp.id === 'b-implicit') {
            check(leaveBtn.disabled && leaveBtn.textContent.includes('正在退回'), 'leaving prop disables button and shows progress label');
          } else {
            leaveBtn.click();
            await settle();
            check(emittedLeave?.[0] === 'b-ro' && emittedLeave?.[1] === '只读市民', 'leave-only button emits target id and name');
          }
          leaveOnlyPanel.unmount();
        }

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

// Exercise real Vue events, layout, native scroll clamping and ResizeObserver;
// only the employee API and keyboard-induced viewport dimensions are fixtures.
test("private chat follows delayed replies and late layout unless reading history", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 90000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-follow-replies-"));
  const results = new Map<number, string>();
  const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>html,body,#app{margin:0;height:100%;display:flex;flex-direction:column}</style><div id="app"></div>
    <script type="module">
    import {createApp,h,nextTick,reactive,vaporInteropPlugin} from "vue";
    import EmployeeChat from "/web/src/EmployeeChat.vue";
    import "/web/src/style.css";
    const width=innerWidth, q=s=>document.querySelector(s);
    const sleep=ms=>new Promise(r=>setTimeout(r,ms));
    const until=async(check, reason)=>{for(let i=0;i<150;i++){if(check())return;await sleep(20)}throw Error(reason)};
    let releaseOlder;
    const rows=Array.from({length:40},(_,i)=>({seq:i+41,role:i%2?"assistant":"user",text:"prior "+i,at:i+1}));
    const props=reactive({userId:"fixture",employeeId:"b"+width,name:"bot",composer:{text:"",attachments:[]},active:true,event:null,
      api:async(path,method,body)=>{
        if(method==="POST"){rows.push({seq:rows.at(-1).seq+1,role:"user",text:body.text,clientMessageId:body.clientMessageId});return {}}
        const params=new URL(path,location.origin).searchParams;
        if(params.has("before")){
          await new Promise(r=>{releaseOlder=r});
          return {session:{id:"s"},messages:[{seq:40,role:"assistant",text:"older scrollback page"}],hasMore:false,lastSeq:rows.at(-1).seq};
        }
        const after=Number(params.get("after")||0);
        return {session:{id:"s"},messages:rows.filter(row=>row.seq>after),lastSeq:rows.at(-1).seq,hasMore:true};
      }});
    const report=async result=>{await fetch("/dm-follow-result?width="+width,{method:"POST",body:result})};
    const app=createApp({render:()=>h(EmployeeChat,{...props})}).use(vaporInteropPlugin);
    app.config.errorHandler=err=>report(String(err));
    try {
      app.mount("#app");
      await until(()=>q(".chat-row"),"no transcript");
      const scroll=q(".chat-scroll"), gap=()=>scroll.scrollHeight-scroll.clientHeight-scroll.scrollTop;
      const atEnd=reason=>until(()=>Math.abs(gap())<=1,reason);
      const reply=async text=>{
        const row={seq:rows.at(-1).seq+1,role:"assistant",text,at:Date.now()};rows.push(row);
        props.event={type:"message_end",session:"s",chatRow:row};
        await until(()=>scroll.textContent.includes(text.slice(0,20)),"reply not rendered");
      };
      const scrollUp=async(phase)=>{
        scroll.dispatchEvent(new WheelEvent("wheel",{deltaY:-180}));
        scroll.scrollTop-=180;
        await until(()=>!!q(".jump-bottom-btn"),"reading history should detach: "+phase+" gap="+gap());
        return scroll.scrollTop;
      };
      await atEnd("initial load");
      await sleep(80);await scrollUp("after load");
      props.composer.text="user sent";await nextTick();q(".chat-composer .send").click();
      await until(()=>rows.at(-1).text==="user sent","send did not reach the API");
      await atEnd("own send failed to re-pin");
      props.event={type:"text_delta",data:"not yet committed"};
      await until(()=>q(".chat-typing"),"typing not visible");
      await atEnd("typing layout");
      await sleep(65);
      const before=scroll.scrollTop;
      // Simulate the space restored when a mobile keyboard closes.
      frameElement.style.height="660px";
      await until(()=>scroll.scrollTop<before-90,"browser didn't clamp the scroll offset");
      await sleep(65);
      await reply("delayed persisted reply "+("line of text ".repeat(180)));
      await atEnd("keyboard clamp detached the persisted reply");
      const image=new Image();
      q(".chat-row:last-child .chat-bubble").append(image);
      image.src="data:image/svg+xml,"+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="140"/>');
      await image.decode();await until(()=>image.getBoundingClientRect().height>=90,"late image didn't grow");
      await atEnd("image moved the reply out of view");
      const reading=await scrollUp("after late image");
      await reply("background reply while reading");
      image.style.height="220px";await sleep(100);
      if(Math.abs(scroll.scrollTop-reading)>1 || gap()<100)throw Error("jumped away from history");
      q(".jump-bottom-btn").click();await atEnd("jump button didn't resume following");
      image.style.height="260px";await atEnd("late reflow after re-pin");
      await reply("new persisted reply after re-pin");await atEnd("did not resume following");
      // A slow older-page request must not override an explicit send, either
      // while the request is pending or when its old snapshot comes back.
      scroll.dispatchEvent(new WheelEvent("wheel",{deltaY:-1000}));scroll.scrollTop=0;
      await until(()=>!!releaseOlder,"older page was not requested");
      props.composer.text="send during pagination";await nextTick();q(".chat-composer .send").click();
      await until(()=>rows.at(-1).text==="send during pagination","no send while paginating");
      await atEnd("in-flight history blocked own send");
      await reply("reply during pagination");await atEnd("in-flight history blocked reply");
      releaseOlder();await until(()=>scroll.textContent.includes("older scrollback page"),"no older page");
      await sleep(80);await atEnd("late page restored a superseded history anchor");
      // Small-delta upward wheel frames within the reattach threshold must not oscillate against ResizeObserver.
      let prevWheelTop=scroll.scrollTop;
      for(let step=0;step<4;step++){
        scroll.dispatchEvent(new WheelEvent("wheel",{deltaY:-3}));
        scroll.scrollTop-=3;
        await sleep(20);
        image.style.height=(264+step*6)+"px";
        await sleep(25);
        if(scroll.scrollTop>prevWheelTop+0.5)throw Error("small upward wheel was yanked back down");
        prevWheelTop=scroll.scrollTop;
      }
      // Virtualized transcript (> 120 rows): sending at the tail must stay pinned without 60-row window thrash or reversal oscillation.
      for(let i=0;i<110;i++){
        rows.push({seq:rows.at(-1).seq+1,role:i%3===0?"assistant":"user",text:"virtual fill "+i,at:Date.now()+i});
      }
      props.composer.text="re-pin into virtual tail";await nextTick();q(".chat-composer .send").click();
      await until(()=>rows.at(-1).text==="re-pin into virtual tail","virtual re-pin send failed");
      await atEnd("virtual re-pin did not reach bottom");
      await sleep(80);
      const settledFirstKey=q(".chat-row")?.dataset?.vKey;
      const virtualTops=[];
      const recordTop=()=>virtualTops.push(scroll.scrollTop);
      scroll.addEventListener("scroll",recordTop,{passive:true});
      props.composer.text="steady virtual tail send";await nextTick();q(".chat-composer .send").click();
      await until(()=>rows.at(-1).text==="steady virtual tail send","steady virtual send failed");
      await reply("steady virtual reply");
      await sleep(80);
      scroll.removeEventListener("scroll",recordTop);
      await atEnd("steady virtual send did not stay at bottom");
      if(q(".chat-row")?.dataset?.vKey!==settledFirstKey && q(".chat-list")?.children.length>=55){
        throw Error("virtual tail thrashed back to 60-row initial window");
      }
      for(let i=1;i<virtualTops.length;i++){
        if(virtualTops[i]<virtualTops[i-1]-2)throw Error("virtual send scrolled backward: "+JSON.stringify(virtualTops));
      }
      app.unmount();await report("ok");
    }catch(err){await report(String(err))}
    </script>`;
  const vite = await createServer({configFile:false,root:process.cwd(),logLevel:"error",plugins:[vue(),{
    name:"dm-follow-fixture", configureServer(server) {
      server.middlewares.use(async (req,res,next)=>{
        const url=new URL(req.url!,"http://localhost");
        if(url.pathname==="/dm-follow-result"){let result=""; for await(const part of req)result+=part;
          results.set(Number(url.searchParams.get("width")),result);res.end();return;}
        if(url.pathname==="/dm-follow-frame"){res.setHeader("Content-Type","text/html");res.end(await server.transformIndexHtml(req.url!, html));return;}
        if(url.pathname==="/dm-follow"){res.setHeader("Content-Type","text/html");res.end('<body style="margin:0"><iframe style="display:block;border:0;width:390px;height:520px" src="/dm-follow-frame"></iframe><iframe style="display:block;border:0;width:1280px;height:520px" src="/dm-follow-frame"></iframe>');return;}
        next();
      });
    }
  }], server:{host:"127.0.0.1",port:0,watch:null}});
  let browser;
  try {
    await vite.listen(); const addr=vite.httpServer!.address();assert(addr && typeof addr!=="string");
    browser=spawn(process.env.VEGA_CHROME_PATH || "chromium",["--headless=new","--no-sandbox","--disable-dev-shm-usage","--no-first-run",
      "--window-size=1440,1600","--user-data-dir="+dir,`http://127.0.0.1:${addr.port}/dm-follow`],{stdio:"ignore",windowsHide:true});
    for(let i=0;i<550 && results.size<2;i++)await new Promise(r=>setTimeout(r,100));
    assert.deepEqual([...results].sort(([a],[b])=>a-b),[[390,"ok"],[1280,"ok"]]);
  } finally {
    if(browser && browser.exitCode===null){const closed=new Promise(r=>browser!.once("exit",r));browser.kill();await closed;}
    await vite.close();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
});

test("owner-controlled shared tags render consistently without member edit controls on mobile and desktop", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 70000,
}, async () => {
  const results = new Map<number, string>(), dir = await mkdtemp(join(tmpdir(), "bot-tags-ui-"));
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <div id="fixture" style="height:600px;display:flex;flex-direction:column;min-width:0"></div><script type="module">
  import { createApp, h, nextTick, reactive, vaporInteropPlugin } from "vue";
  import EmployeeChat from "/web/src/EmployeeChat.vue";
  import EmployeeTasks from "/web/src/EmployeeTasks.vue";
  import WorkPanel from "/web/src/WorkPanel.vue";
  import "/web/src/style.css";
  const host=document.querySelector("#fixture"), q=s=>host.querySelector(s);
  const wait=ms=>new Promise(r=>setTimeout(r,ms)), settle=async()=>{await nextTick();await wait(30);await nextTick()};
  const check=(v,why)=>{if(!v)throw Error(why + " / " + host.textContent.slice(0,180));};
  let app;
  async function mount(component, props) {
    app?.unmount();
    app=createApp({render:()=>h(component,{...props})}).use(vaporInteropPlugin);
    app.mount(host); await settle();
  }
  async function until(fn, why){for(let i=0;i<100;i++){if(fn())return;await wait(30)}throw Error(why)}
  const report=body=>fetch("/owner-tag-result?width="+innerWidth,{method:"POST",body});
  try {
    let serverTag="旧迭代";
    const calls=[];
    const api=async(path,method,data)=>{
      if(method==="POST"){calls.push([path,data]);return {ok:true};}
      return {taskTag:serverTag,session:{id:"dm",employeeId:"bot"},messages:[],hasMore:false,lastSeq:0,running:false};
    };
    const dm=reactive({employeeId:"bot",userId:"actor",name:"Bot",active:true,shared:false,canManage:true,tag:serverTag,
      api,composer:{text:"",attachments:[]},tasks:[],revision:0});
    await mount(EmployeeChat,dm);
    await until(()=>q(".bot-context strong"),"Owner label missing");
    check(q(".bot-context strong").textContent.includes("旧迭代") && q(".bot-context strong").title.includes("/tag clear"),"owner tag title");
    check(q(".composer-hint").textContent.includes("设置共享标签"),"owner command hint");
    dm.shared=true;dm.canManage=false;await settle();
    check(q(".bot-context strong").title.includes("原主人") && !q(".bot-context strong").title.includes("clear"),"shared owner-only title");
    check(q(".tag-policy").textContent.includes("仅原主人可修改"),"member ownership policy");
    check(q(".composer-hint").textContent.includes("查询共享标签"),"member query command hint");
    serverTag="新版迭代";dm.tag=serverTag;dm.revision++;
    await until(()=>q(".bot-context strong")?.textContent.includes("新版迭代"),"live update from owner settings missing");
    check(q(".bot-context").scrollWidth<=q(".bot-context").clientWidth+1,"tag strip overflows");
    serverTag="";dm.tag="";dm.revision++;await until(()=>!q(".bot-context strong"),"owner clear not reflected in member");
    check(q(".tag-policy").textContent.includes("未设置"),"empty shared tag policy");
    const task={id:"t1",text:"成员创建的历史任务",tag:"旧迭代",tagCreatedAt:100,tagOrder:1,status:"done",createdAt:1000,finishedAt:2000};
    const taskProps=reactive({employeeId:"bot",api,filter:"history",history:[task],running:[],waiting:[],attention:[],
      activeTag:"新版迭代",canEditTags:true,readonly:false,act:async()=>true});
    await mount(EmployeeTasks,taskProps);
    taskProps.history=[task,{id:"t2",text:"新标签旧任务",tag:"新版迭代",tagCreatedAt:200,tagOrder:2,status:"done",createdAt:1},{id:"t3",text:"普通任务",status:"done",createdAt:3000}];
    await settle();
    const tagOptions=()=>Array.from(q('select[aria-label="按标签筛选"]').options).map(o=>o.textContent);
    check(JSON.stringify(tagOptions())===JSON.stringify(["全部标签","新版迭代","旧迭代","未标记"]),"task tag dropdown should use tag creation order");
    task.finishedAt=9000;taskProps.history=[...taskProps.history].reverse();
    await settle();
    check(JSON.stringify(tagOptions())===JSON.stringify(["全部标签","新版迭代","旧迭代","未标记"]),"tag order changed after task activity/reload");
    taskProps.history=[task];await settle();
    const edit=()=>Array.from(host.querySelectorAll("button")).find(b=>b.textContent.trim()==="改标签");
    check(!!edit(),"owner historical tag editor missing");
    check(q(".active-task-tag").textContent.includes("新版迭代") && host.textContent.includes("旧迭代"),"active label and historical task classification distinct");
    edit().click();await settle();
    const field=q('input[aria-label="新标签"]');check(!!field,"owner editor not opened");
    field.value="主人新归类";field.dispatchEvent(new Event("input",{bubbles:true}));await settle();
    field.closest("form").requestSubmit();await until(()=>calls.some(c=>c[0]==="/employees/bot/tags"),"owner tag edit request missing");
    const post=calls.find(c=>c[0]==="/employees/bot/tags");check(post[1].ids[0]==="t1" && post[1].tag==="主人新归类","task edit binds exact task");
    taskProps.canEditTags=false;await settle();
    check(!edit()&&!q('input[aria-label="新标签"]'),"member must not gain edit controls");
    check(q(".active-task-tag").textContent.includes("新版迭代") && host.textContent.includes("旧迭代"),"member sees both tags");
    taskProps.readonly=true;await settle();
    check(!edit()&&q(".active-task-tag").textContent.includes("新版迭代"),"read-only member sees shared tag");
    check(q(".task-toolbar").scrollWidth<=q(".task-toolbar").clientWidth+1,"tag toolbar overflows");
    const panelProps=reactive({employeeId:"bot",history:[{id:"previous",text:"未分组",status:"done",createdAt:1000}],running:[],waiting:[],attention:[],act:async()=>true});
    await mount(WorkPanel,panelProps);
    panelProps.history=[task,{id:"panel-new",text:"新标签旧任务",tag:"新版迭代",tagCreatedAt:200,tagOrder:2,status:"done",createdAt:1},{id:"panel-plain",text:"未标记",status:"done",createdAt:3000}];
    await settle();
    const headings=()=>Array.from(host.querySelectorAll(".tag-heading strong")).map(h=>h.textContent);
    check(JSON.stringify(headings())===JSON.stringify(["# 新版迭代","# 旧迭代","未标记"]),"WorkPanel tag creation order "+JSON.stringify(headings()));
    panelProps.history=[...panelProps.history].reverse();panelProps.history.find(t=>t.id==="t1").finishedAt=100000;await settle();
    check(JSON.stringify(headings())===JSON.stringify(["# 新版迭代","# 旧迭代","未标记"]),"WorkPanel order after task update "+JSON.stringify(headings()));
    app.unmount();app=null;await report("ok");
  }catch(err){app?.unmount();await report(String(err?.stack||err));}
  </script>`;
  const vite = await createServer({configFile:false,root:process.cwd(),logLevel:"error",plugins:[vue(),{
    name:"owner-tag-fixture",configureServer(server) {
      server.middlewares.use(async(req,res,next)=>{
        const url=new URL(req.url!,"http://localhost");
        if(url.pathname==="/owner-tag-result"){let body="";for await(const part of req)body+=part;
          results.set(Number(url.searchParams.get("width")),body);res.end();return;}
        if(url.pathname==="/owner-tag-frame"){res.setHeader("Content-Type","text/html");res.end(await server.transformIndexHtml(req.url!,html));return;}
        if(url.pathname==="/owner-tag-test"){res.setHeader("Content-Type","text/html");res.end('<body style="margin:0"><iframe style="display:block;border:0;width:390px;height:650px" src="/owner-tag-frame"></iframe><iframe style="display:block;border:0;width:1280px;height:650px" src="/owner-tag-frame"></iframe>');return;}
        next();
      });
    }
  }],server:{host:"127.0.0.1",port:0,watch:null}});
  let browser: ReturnType<typeof spawn> | undefined;
  try {
    await vite.listen();const addr=vite.httpServer!.address();assert(addr&&typeof addr!=="string");
    browser=spawn(process.env.VEGA_CHROME_PATH||"chromium",["--headless=new","--no-sandbox","--disable-dev-shm-usage","--no-first-run","--window-size=1440,1600","--user-data-dir="+dir,`http://127.0.0.1:${addr.port}/owner-tag-test`],{stdio:"ignore",windowsHide:true});
    for(let i=0;i<550&&results.size<2;i++)await new Promise(r=>setTimeout(r,100));
    assert.deepEqual([...results].sort(([a],[b])=>a-b),[[390,"ok"],[1280,"ok"]]);
  }finally{
    if(browser&&browser.exitCode===null){const closed=new Promise(r=>browser!.once("exit",r));browser.kill();await closed;}
    await vite.close();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
});
