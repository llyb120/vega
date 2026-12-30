import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createServer } from "vite";
import vue from "@vitejs/plugin-vue";

import { browserFixtureResult } from "./browser-fixture-result";

test("scene model search and authoritative task-card status work in the rendered UI", { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 60000 }, async () => {
  const root = process.cwd(), temp = join(root, ".tmp");
  await mkdir(temp, { recursive: true });
  const dir = await mkdtemp(join(temp, "scene-picker-"));
  const server = await createServer({ configFile: false, root, plugins: [vue()], server: { host: "127.0.0.1", port: 0, watch: null }, logLevel: "error" });
  try {
    await writeFile(join(dir, "index.html"), '<!doctype html><meta charset="utf-8"><div id="scenes"></div><div id="profile"></div><div id="personal"></div><div id="chat"></div><pre id="result">pending</pre><script type="module" src="./fixture.js"></script>');
    await writeFile(join(dir, "fixture.js"), `
      import { createApp, h, nextTick, reactive, vaporInteropPlugin } from 'vue';
      import SceneSettings from '/web/src/SceneSettings.vue';
      import EmployeeSettings from '/web/src/EmployeeSettings.vue';
      import RequirementHistory from '/web/src/RequirementHistory.vue';
      import ChatMessage from '/web/src/ChatMessage.vue';
      import '/web/src/style.css';
      const result = document.querySelector('#result');
      const check = (ok, text) => { if (!ok) throw Error(text); };
      const input = (el, value) => { el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); };
      const change = (el, value) => { el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); };
      try {
        const config = { scenes: { lightweight: ['a/text'], coding: ['a/text'], computer: ['b/vision'], audit: ['a/text'], audit_backup: ['b/vision/variant/high'] } };
        const models = [
          { id: 'a/text', name: 'Alpha Text', supportsImages: false },
          { id: 'b/vision', name: 'Beta Vision', supportsImages: true, variants: ['high'] }
        ];
        let saved;
        createApp({ render: () => h(SceneSettings, { config, models, api: async (_path, _method, data) => { saved = data; return data; } }) }).use(vaporInteropPlugin).mount('#scenes');
        await nextTick();
        const rows = () => document.querySelectorAll('#scenes .scene-item');
        check(![...rows()].some(r => r.querySelector('h4').textContent === '编码'), 'retired coding card is absent');
        const cli = document.querySelector('#scenes details.cli-option');
        check(cli && !cli.open && cli.closest('article').querySelector('h4').textContent==='主执行模型','external tool is optional and belongs to main');
        cli.querySelector('summary').click(); await nextTick();
        change(cli.querySelector('select'), 'antigravity'); await nextTick();
        document.querySelector('#scenes').style.width = '320px';
        for (const row of document.querySelectorAll('.scene-item, .scene-row, .model-picker'))
          check(row.scrollWidth <= row.clientWidth + 1, 'model picker overflows a narrow screen');
        for (const width of [390,1280]) {
          document.querySelector('#scenes').style.width = width + 'px'; await nextTick();
          check(![...rows()].some(r => r.querySelector('h4').textContent === '编码'), 'no legacy row at '+width);
          check(cli.scrollWidth <= cli.clientWidth + 1, 'CLI control fits at '+width);
        }
        let search = rows()[0].querySelector('input[type=search]'), select = rows()[0].querySelector('select');
        input(search, 'vIsIoN'); await nextTick();
        check(select.value === 'a/text', 'filter must preserve the previous selection');
        check([...select.options].some(o => o.value === 'b/vision/variant/high'), 'search finds variants');
        change(select, 'b/vision/variant/high'); await nextTick();
        input(search, 'no matches'); await nextTick();
        check(select.value === 'b/vision/variant/high' && select.textContent.includes('没有匹配的模型'), 'no-match search preserves the chosen model');
        const visionSearch = rows()[1].querySelector('input[type=search]'), visionSelect = rows()[1].querySelector('select');
        input(visionSearch, 'alpha'); await nextTick();
        check(![...visionSelect.options].some(o => o.value === 'a/text'), 'text-only model is not offered for browser use');
        rows()[0].querySelector('.add-model').click(); await nextTick();
        const firstRow = rows()[0].querySelectorAll('.scene-row')[0];
        firstRow.querySelector('button[aria-label^=下移]').click(); await nextTick();
        check(rows()[0].querySelectorAll('.scene-row')[1].querySelector('input[type=search]').value === 'no matches', 'search stays with its row when reordered');
        const roles = ['scheduler_main', 'planner', 'verifier'];
        check(rows().length === 6 && !document.querySelector('#scenes').textContent.includes('交付审计'), 'retired audit and backup cards absent even with legacy configured values');
        for (const row of [...rows()].slice(3, 6)) {
          row.querySelector('.add-model').click(); await nextTick();
          change(row.querySelector('select'), 'a/text'); await nextTick();
        }
        rows()[4].querySelector('.add-model').click(); await nextTick();
        change(rows()[4].querySelectorAll('select')[1], 'b/vision/variant/high'); await nextTick();
        document.querySelector('.card-head button').click(); await nextTick();
        check(!('audit' in saved.scenes) && !('audit_backup' in saved.scenes), 'retired model roles are never written back');
        check(saved.scenes.planner[1] === 'b/vision/variant/high', 'ordinary planner backup keeps its variant');
        check(saved.scenes.lightweight[0] === 'b/vision/variant/high', 'saving keeps the selected model after filtering');
        check(!JSON.stringify(saved).includes('no matches'), 'search text is not saved in configuration');
        check(saved.codingExecutor === 'antigravity' && !('coding' in saved.scenes),'saving CLI does not write a legacy model list');
        check(roles.every(role => saved.scenes[role][0] === 'a/text'), 'scheduler roles persist independently');
        const legacyPersonalConfig = { reuseAdmin: false, adminSceneReady: { scheduler_main: true, planner: false, verifier: false, audit: true, ui_polish: false }, scenes: { lightweight: { mode: 'inherit', models: [] }, coding: { mode: 'override', models: ['user:old/code'] }, audit: {mode:'override',models:['user:retired/first']}, audit_backup:{mode:'override',models:['user:retired/second']}, computer: { mode: 'inherit', models: [] }, ui_polish: { mode: 'inherit', models: [] } } };
        const personalModels = [
          { id: 'user:my/sched', name: 'My Sched', supportsImages: false },
          { id: 'user:my/plan', name: 'My Plan', supportsImages: false },
        ];
        let personalSaved;
        const personalState = reactive({ config: legacyPersonalConfig });
        createApp({ render: () => h(SceneSettings, { config: personalState.config, models: personalModels, personal: true, api: async (_path, _method, data) => { personalSaved = JSON.parse(JSON.stringify(data)); return data; } }) }).use(vaporInteropPlugin).mount('#personal');
        const bot = reactive({ id: 'bot', name: 'Bot', instruction: '' });
        let draft;
        createApp({ render: () => h(EmployeeSettings, { employee: bot, api: async () => ({}), onSave: d => { draft = d; } }) }).use(vaporInteropPlugin).mount('#profile');
        await nextTick();
        const personalItems = () => [...document.querySelectorAll('#personal .scene-item')];
        const cliPolicy = document.querySelector('#personal .cli-option input[type=checkbox]');
        check(cliPolicy && !cliPolicy.checked, 'old personal override opts out of external CLI');
        const personalUi = () => personalItems().find(r => r.querySelector('h4').textContent === 'UI 视觉精调');
        check(personalUi()?.textContent.includes('静态配置尚未确认图片能力') && personalUi()?.textContent.includes('执行时会按当前已配置模型的目录能力判断') && !personalUi()?.textContent.includes('管理员暂未配置此场景'), 'a conservative static flag must not misreport dynamic visual capability');
        personalState.config = {...personalState.config, adminSceneReady:{...legacyPersonalConfig.adminSceneReady,ui_polish:true}};
        await nextTick();
        check(personalUi()?.textContent.includes('执行时仍核验图片能力') && personalUi()?.textContent.includes('模型与密钥不可见'), 'configured visual scene remains opaque and runtime-verified');
        personalState.config = legacyPersonalConfig;
        await nextTick();
        const personalText = document.querySelector('#personal').textContent;
        check(personalItems().length === 6 && personalText.includes('主执行模型') && personalText.includes('规划器') && personalText.includes('验证器') && !personalText.includes('交付审计'), 'personal model settings omit retired roles');
        check(personalText.includes('自动回退') && !personalText.includes('未启用') && !personalText.includes('a/text') && !personalText.includes('b/vision'), 'personal scheduler roles show fallback hints without leaking system models');
        // Legacy 4-scene payload defaults missing scheduler roles to override (never implicit inherit) on save
        document.querySelector('#personal .card-head button').click(); await nextTick();
        check(personalSaved && personalSaved.inheritCodingExecutor === false && !('coding' in personalSaved.scenes) && ['scheduler_main', 'planner', 'verifier'].every(r => personalSaved.scenes[r].mode === 'override' && personalSaved.scenes[r].models.length === 0), 'missing scheduler roles stay override+empty on save');
        // Configure scheduler_main, planner, and audit primary + inline backup in personal override mode, then reload, remove backup, and inherit audit
        const mainItem = personalItems()[3], planItem = personalItems()[4], verifierItem = personalItems()[5];
        mainItem.querySelector('.add-model').click(); await nextTick();
        check([...mainItem.querySelector('select').options].every(o => !o.value.startsWith('a/') && !o.value.startsWith('b/')), 'personal dropdown excludes system models');
        change(mainItem.querySelector('select'), 'user:my/sched'); await nextTick();
        planItem.querySelector('.add-model').click(); await nextTick();
        change(planItem.querySelector('select'), 'user:my/plan'); await nextTick();
        planItem.querySelector('.add-model').click(); await nextTick();
        change(planItem.querySelectorAll('select')[1], 'user:my/sched'); await nextTick();
        document.querySelector('#personal .card-head button').click(); await nextTick();
        check(personalSaved.scenes.scheduler_main.mode === 'override' && personalSaved.scenes.scheduler_main.models[0] === 'user:my/sched', 'personal scheduler_main saves selected model');
        check(personalSaved.scenes.planner.mode === 'override' && personalSaved.scenes.planner.models[0] === 'user:my/plan', 'personal planner saves selected model');
        check(personalSaved.scenes.verifier.mode === 'override' && personalSaved.scenes.verifier.models.length === 0, 'personal verifier remains empty override');
        check(!('audit' in personalSaved.scenes) && !('audit_backup' in personalSaved.scenes), 'old personal audit selections not sent');
        check(personalSaved.scenes.planner.models[1] === 'user:my/sched', 'planner backup independently saved');
        personalState.config = { ...personalSaved, adminSceneReady: legacyPersonalConfig.adminSceneReady }; await nextTick();
        check(personalItems()[3].querySelector('select').value === 'user:my/sched' && personalItems()[4].querySelector('select').value === 'user:my/plan', 'reloaded personal scheduler selections persist');
        check(personalItems()[4].querySelectorAll('select')[1].value === 'user:my/sched', 'ordinary backup persists');
        personalItems()[4].querySelectorAll('button[aria-label^=移除]')[1].click(); await nextTick();
        document.querySelector('#personal .card-head button').click(); await nextTick(); await nextTick();
        check(personalSaved.scenes.planner.models.length === 1, 'ordinary backup can be removed');
        personalItems()[5].querySelector('.mode-switch button').click(); await nextTick();
        check(personalItems()[5].textContent.includes('复用管理员') && !personalItems()[5].textContent.includes('a/text'), 'inheriting verifier stays opaque');
        document.querySelector('#personal .card-head button').click(); await nextTick(); await nextTick();
        check(personalSaved.scenes.verifier.mode === 'inherit' && !('audit' in personalSaved.scenes), 'only active scene modes saved');
        const saveButton = document.querySelector('.profile button.primary');
        const experiment = () => document.querySelector('.alignment-choice input');
        check(!document.querySelector('.scheduler-choice') && !document.querySelector('#profile').textContent.includes('使用新版调度器'), 'no scheduler switch');
        check(experiment() && experiment().checked && saveButton.disabled, 'unset alignment defaults on without dirtying the form');
        bot.useNewScheduler = false; await nextTick();
        check(experiment().checked && saveButton.disabled, 'stale profile does not hide alignment or mark the form dirty');
        experiment().click(); await nextTick();
        saveButton.click(); await nextTick();
        check(draft.experimentalAlignment === false && !('useNewScheduler' in draft), 'explicit opt-out is sent alone');
        bot.experimentalAlignment = false; await nextTick();
        check(!experiment().checked && saveButton.disabled, 'saved explicit false stays disabled');
        experiment().click(); await nextTick();
        saveButton.click(); await nextTick();
        check(draft.experimentalAlignment === true && bot.experimentalAlignment === false, 'only explicit enable is sent');
        bot.experimentalAlignment = true; await nextTick();
        bot.experimentalAlignment = false; await nextTick();
        bot.experimentalAlignment = true; await nextTick();
        check(experiment().checked && saveButton.disabled, 'passive alignment refresh is clean');
        check(!document.querySelector('.progressive-query-choice'), 'no gradual query configuration');
        bot.experimentalProgressiveQuery=true; bot.experimentalCausalChain=true; bot.deliveryReviewMode='strict'; bot.deliveryReviewEnabled=true; await nextTick();
        check(!document.querySelector('.causal-chain-choice') && !document.querySelector('.delivery-review-choice') && saveButton.disabled,'stale cached settings never become dirty');
        experiment().click(); await nextTick(); saveButton.click(); await nextTick();
        check(draft.experimentalAlignment === false && !('experimentalProgressiveQuery' in draft) && !('deliveryReviewMode' in draft),'only independent alignment sent');
        bot.experimentalAlignment=false; await nextTick();
        const profile = document.querySelector('#profile');
        for (const width of [320,390,1280]) { profile.style.width=width+'px'; await nextTick();
          check([...profile.querySelectorAll('.alignment-choice')].every(row=>row.scrollWidth <= row.clientWidth+1),'remaining settings fit '+width); }
        bot.canManage = false; await nextTick();
        check(!document.querySelector('.delivery-review-choice') && !document.querySelector('.causal-chain-choice'), 'retired controls absent for shared readers too');
        const panel = document.body.appendChild(document.createElement('div'));
        const updates = [], job = reactive({ id:'job', revision:2, status:'running', requirementHistory:[
          {version:1,revision:1,at:100,goal:'只统计已知页面'},
          {version:2,revision:2,at:200,goal:'覆盖全部页面',change:'纳入隐藏入口',assumptions:'只读',counterexample:'漏查隐藏页面',acceptance:'逐页核对'}] });
        createApp({render:()=>h(RequirementHistory,{task:job,act: async (...args)=>{updates.push(args);return true;}})}).use(vaporInteropPlugin).mount(panel);
        await nextTick();
        check(panel.querySelector('details:not([open])') && panel.textContent.includes('覆盖全部页面'),'collapsed latest understanding');
        panel.querySelector('summary').click(); await nextTick();
        panel.querySelector('nav button').click(); await nextTick();
        check(panel.textContent.includes('只统计已知页面') && !panel.querySelector('.correct'),'read-only history');
        panel.querySelector('nav button:last-child').click(); await nextTick();
        panel.querySelector('.correct').click(); await nextTick();
        input(panel.querySelector('textarea'),'再包括移动端'); await nextTick();
        panel.querySelector('form button.primary').click(); await nextTick();
        check(JSON.stringify(updates) === JSON.stringify([['resume','再包括移动端']]),'correction supplements the same task');
        job.canControl = false; await nextTick();
        check(!panel.querySelector('.correct'),'read-only group members cannot amend the task');
        job.canControl = true; job.status = 'done'; await nextTick();
        check(!panel.querySelector('.correct'),'completed work is frozen');
        const data = reactive({ tasks: undefined, taskStatus: {}, message: { role: 'assistant', text: 'result', tasks: [{ id: 't1', title: 'task', status: 'waiting' }] } });
        const opened = [];
        createApp({ render: () => h(ChatMessage, { ...data, name: 'bot', employeeId: 'e1', onTask: id => opened.push(id) }) }).use(vaporInteropPlugin).mount('#chat');
        await nextTick();
        let task = document.querySelector('.chat-task-link');
        check(!task.disabled && task.textContent.includes('待补充信息'), 'unloaded tasks keep the snapshot');
        data.tasks = []; await nextTick();
        task = document.querySelector('.chat-task-link');
        check(task.disabled && task.textContent.includes('状态待确认') && !task.textContent.includes('已删除') && task.getAttribute('aria-label').includes('任务状态待确认'), 'a filtered loaded list cannot prove deletion; unresolved task is disabled');
        task.click(); await nextTick();
        check(opened.length === 0, 'an unresolved task cannot open an unconfirmed reference');
        data.taskStatus = { t1: 'deleted' }; await nextTick();
        task = document.querySelector('.chat-task-link');
        check(task.disabled && task.textContent.includes('已删除') && !task.textContent.includes('状态待确认') && task.getAttribute('aria-label').includes('任务已删除'), 'only explicit deletion status marks the card deleted');
        task.click(); await nextTick();
        check(opened.length === 0, 'a confirmed deleted task cannot be opened');
        data.tasks = undefined; data.taskStatus = { t1: 'running' }; await nextTick();
        task = document.querySelector('.chat-task-link');
        check(!task.disabled && task.textContent.includes('执行中'), 'live group status wins over the snapshot');
        task.click(); await nextTick();
        check(JSON.stringify(opened) === JSON.stringify(['t1']), 'authoritative live state opens the exact task');
        data.message.text = '**需求理解 · V2**\\n\\n- **已验证** 列表正常\\n- **未通过** 入口跳转\\n\\n**待确认** 适用范围';
        await nextTick();
        const body = document.querySelector('#chat .markdown-body');
        for (const mode of ['ink-light','ink-dark']) {
          document.documentElement.dataset.theme = mode;
          const colors = ['.md-brief','.md-ok','.md-warn','.md-danger'].map(s => getComputedStyle(body.querySelector(s)).color);
          check(new Set(colors).size === 4 && !colors.includes(getComputedStyle(body).color), 'distinct assistant emphasis in '+mode);
          check(body.scrollWidth <= body.clientWidth + 1, 'narrow chat fits in '+mode);
        }
        data.taskStatus = {t1:'done'};
        Object.assign(data.message,{text:'本轮结果\\n\\n**已交付·未复核**',delivery:true,taskNoticeId:'fake',deliveryQuality:'full',deliveryReviewStatus:'skipped_by_setting'});
        await nextTick();
        check(document.querySelector('#chat .chat-task-link')?.textContent.includes('已交付·未复核'), 'unreviewed status is displayed on the completed task card');
        check(!document.querySelector('#chat .markdown-body')?.textContent.includes('已交付·未复核'), 'status is not duplicated in the report');
        check(innerWidth === Number(new URLSearchParams(location.search).get('width')), 'actual viewport must match test');
        result.textContent = 'ok';
      } catch (error) { result.textContent = error.stack || String(error); }
    `);
    await server.listen();
    const address = server.httpServer!.address();
    assert(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/.tmp/${basename(dir)}/index.html`;
    const browser = process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
    for(const width of [360,390,1280]){
      const report=await browserFixtureResult(browser,url+"?width="+width,join(dir,"profile-"+width),{width,height:900,timeoutMs:24000});
      assert.equal(report,"ok",width+"px: "+report);
    }
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
