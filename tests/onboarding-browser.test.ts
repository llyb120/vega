import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { test } from "node:test";
import vue from "@vitejs/plugin-vue";
import { createServer } from "vite";
import { browserFixtureResult } from "./browser-fixture-result";
test("real Vega workspace: interactive rehearsal at 320/390/1280, keyboard dismissal, work isolation and manual replay", {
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
      import { newOnboarding, transitionOnboarding, LESSON_IDS } from '/shared/onboarding.ts';
      import '/web/src/style.css';
      import { LABS } from '/web/src/tutorial-demo.ts';
      const result = document.getElementById('result');
      const byText = (text, root = document) => [...root.querySelectorAll('button')].find(el => el.textContent.trim() === text && !el.disabled && el.getClientRects().length);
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
      let releaseClaim, holdClaim = true, releasePresent, holdPresent = false;
      let failures=[], presentRevisions=[];
      const opens={};const showNative=HTMLDialogElement.prototype.showModal;
      HTMLDialogElement.prototype.showModal=function(){const r=showNative.call(this);if(this.classList.contains('onboarding-guide'))opens[user.id]=(opens[user.id]||0)+1;return r;};
      const bootstrap = () => ({ user, cwd:'/fixture', sessions:[], clients:[], running:{}, config:{}, botCreation:{ canCreate } });
      const json = value => new Response(JSON.stringify(value), { status:200, headers:{'Content-Type':'application/json'} });
      const nativeFetch = window.fetch.bind(window);
      window.fetch = async (url, init = {}) => {
        const target = new URL(url,location.href);if (target.origin!==location.origin) {requests.push({path:'external',method:'BLOCKED'});throw Error('tutorial attempted external request');}
        const path=target.pathname;
        if (!path.startsWith('/api/')) return nativeFetch(url, init);
        const method = init.method || 'GET';
        requests.push({ path, method, body: init.body ? JSON.parse(init.body) : undefined });
        if (path === '/api/auth/me') return json(meSignedIn ? { user, onboarding:state, csrfToken:'fixture', bootstrap:bootstrap(), employees:bot?[bot]:[], groups:[] } : { user:null, setupRequired:false });
        if (path === '/api/auth/onboarding') { const a = JSON.parse(init.body);let fail;
          if(a.action==='present'){check(guide()?.matches(':modal')&&document.visibilityState==='visible','ack not visible');presentRevisions.push(a.revision);fail=failures.shift();if(fail==='before')throw new TypeError('lost before server');}
          const next=transitionOnboarding(state,a.action,a.revision,a.lessonId),applied=next!==state; state=next;if(fail==='after')throw new TypeError('lost after server'); if(a.action==="claim" && holdClaim){holdClaim=false; await new Promise(resolve=>releaseClaim=resolve);} if(a.action==="present" && holdPresent){holdPresent=false;await new Promise(resolve=>releasePresent=resolve);} return json({onboarding:state,applied}); }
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
      const on = async id => wait(() => state.autoPresented && guide()?.open && guide().querySelector('h2')?.textContent === LABS[id].title,'missing lesson '+id);
      const composer=()=>document.querySelector('textarea[aria-label="发给热心市民的消息"]');
      const navigate=async path=>{history.pushState(null,'',path);dispatchEvent(new PopStateEvent('popstate'));await nextTick();};
      const idle=()=>new Promise(r=>setTimeout(r,100));
      const expectText=(el,yes,no='')=>check(!!el && el.innerText.includes(yes) && (!no || !el.innerText.includes(no)), 'missing '+yes+' or leaked '+no);
      const noOverflow=()=>check(guide().scrollWidth<=guide().clientWidth+1 && document.documentElement.scrollWidth<=innerWidth+1,'exercise horizontal overflow');
      const matterDrill=async()=>{
        const g=guide(),card=()=>g.querySelector('[data-drill="matter"] .lab-inset');
        check(g.querySelector('.lab-foot .primary').disabled,'did not require matter exercise');
        const rows=[...card().querySelectorAll('ol>li')];check(rows.length===2 && rows[0].querySelector('time').textContent==='09:00' && rows[0].textContent.includes('对比两家场地') && rows[1].querySelector('time').textContent==='09:20' && rows[1].textContent.includes('写活动海报'),'missing single ordered matter timeline');
        await click('整理旧书',g);expectText(card(),'盘点待捐书籍','写活动海报');
        check(card().querySelectorAll('ol>li').length===1,'other matter timeline leaked');
        await click('意图',g);expectText(card(),'按年龄段整理成清单','300 元');
        check(!byText('纠正为总预算',g),'offered edit for unrelated matter');
        await click('筹备读书会',g);expectText(card(),'每人预算 300 元','年龄段');
        await click('纠正为总预算',g);expectText(card(),'总预算 300 元','每人预算');
        await click('整理旧书',g);expectText(card(),'按年龄段整理成清单','300 元');
        await click('筹备读书会',g);expectText(card(),'总预算 300 元');noOverflow();
      };
      const principlesDrill=async()=>{
        const g=guide(),world=()=>g.querySelector('[data-drill="principles"]');
        const versions=title=>world().querySelector('[aria-label="'+title+'版本"]');
        const selected=(title,v)=>versions(title).querySelector('[aria-pressed=true]')?.textContent.trim()===v;
        check(selected('汇报顺序','V2')&&selected('报价口径','V1'),'wrong initial rules');
        await click('队友',g);check(!byText('一键导入',g),'could import an unpublished revision');
        await click('作者',g);
        // Publishing the author's V2 still imports a fresh local V1.
        await click('模拟发布',g);await click('队友',g);
        expectText(world().querySelector('.lab-inset'),'汇报顺序：先列比较过程，再给结论。','V2');
        check(!world().querySelector('.lab-inset').innerText.includes('V1'),'public preview exposed internal version number');
        await click('一键导入',g);
        expectText(world().querySelectorAll('.lab-inset')[1],'汇报顺序 · 我的 V1：先列比较过程，再给结论。','V2');
        check(g.querySelector('.lab-foot .primary').disabled,'advanced with the wrong rule body');
        await click('作者',g);await click('V1',versions('汇报顺序'));
        check(selected('报价口径','V1'),'rolling one principle back changed another');
        await click('模拟发布',g);
        // Neither a subsequent publication nor draft edits mutate imported copies or a frozen snapshot.
        await click('V2',versions('汇报顺序'));await click('V2',versions('报价口径'));
        await click('队友',g);
        const publication=world().querySelector('.lab-inset');
        expectText(publication,'汇报顺序：先给结论，再列依据。','先列比较过程');
        check(!publication.innerText.includes('V1')&&!publication.innerText.includes('V2'),'public preview exposed internal version number');
        const mine=()=>world().querySelectorAll('.lab-inset')[1];
        expectText(mine(),'汇报顺序 · 我的 V1：先列比较过程，再给结论。','先给结论，再列依据。');
        await click('一键导入',g);
        expectText(mine(),'报价口径 · 我的 V1：报价注明是否含税。','V2');
        expectText(mine(),'汇报顺序 · 我的 V1：先给结论，再列依据。');
        // Earlier copies belong to the teammate; changed rules append, unchanged ones deduplicate.
        expectText(mine(),'汇报顺序 · 我的 V1：先列比较过程，再给结论。');
        check(mine().querySelectorAll('li').length===3,'import overwrote or duplicated independent local rules');
        await click('一键导入',g);check(mine().querySelectorAll('li').length===3,'repeat import duplicated rules');
        check(!versions('汇报顺序')&&!world().innerText.includes('报价分别列出含税价和未税价。'),'teammate could see author history');
        noOverflow();
      };
      const pick=async()=>{const g=guide();
        if(g.querySelector('[data-drill="matter"]'))await matterDrill();
        else if(g.querySelector('[data-drill="principles"]'))await principlesDrill();
        else g.querySelector('.lab-choices button').click();
        await wait(()=>g.querySelector('.lab-response strong'),'missing outcome');};
      const advance=async()=>{if(!guide().querySelector('.lab-response strong'))await pick();const next=await wait(()=>{const b=guide()?.querySelector('.lab-foot .primary');return b&&!b.disabled&&b;},'next action remained busy');next.click();await nextTick();};
      try {
        await mount();await wait(()=>typeof releaseClaim==="function",'pending first presentation claim');
        check(!guide() && !state.autoPresented,'reserved but not shown');
        await navigate('/settings/vault');await wait(()=>document.querySelector('.vault-form'),'vault before claim response');
        releaseClaim();await wait(()=>!state.offerUntil,'unsafe offer released');
        check(!guide() && !state.autoPresented,'consumed or stole focus in settings');
        await navigate('/employees/bot');await on('hello');
        await wait(()=>state.autoPresented,'actual visible presentation acknowledged');
        check(guide().matches(':modal') && guide().contains(document.activeElement),'not keyboard accessible');
        const d=guide().getBoundingClientRect();
        check(d.width>180 && d.left>=0 && d.right<=innerWidth+1 && guide().scrollWidth<=guide().clientWidth+1 && document.documentElement.scrollWidth<=innerWidth+1,'horizontal overflow');
        check(!guide().querySelector('input,textarea,a,video,iframe'),'tutorial has real input or navigation');
        check(guide().textContent.includes('不调用模型'),'missing safety label');
        // All choices and outcomes render in the real app. No fake state is submitted.
        for(const id of LESSON_IDS){
          await on(id);
          const options=guide().querySelectorAll('.lab-choices button');
          for(const [i,opt] of [...options].entries()){
            const n=requests.length;opt.click();await nextTick();
            check(guide().querySelector('.lab-response').textContent.includes(LABS[id].choices[i][1]),'wrong outcome '+id);
            check(!requests.slice(n).some(r=>r.method!=='GET'),'example triggered service '+id);
          }
          if(id==='intent'||id==='principles'){const n=requests.length;await pick();check(!requests.slice(n).some(r=>r.method!=='GET'),'multi-step exercise attempted business write '+id);}
          await advance();
        }
        await wait(()=>state.status==='completed' && !guide(),'completion');
        check(requests.filter(r=>r.method!=='GET'&&!r.path.startsWith('/api/events')).every(r=>r.path==='/api/auth/onboarding'),'unexpected write '+JSON.stringify(requests.filter(r=>r.method!=='GET')));
        check(requests.filter(r=>r.path==='/api/auth/onboarding').every(r=>Object.keys(r.body).every(k=>['action','revision','lessonId'].includes(k))),'saved private example content');
        await mount();await idle();check(!guide(),'completion auto-repeated');
        const c=await wait(composer,'no composer'); c.value='我的草稿';c.dispatchEvent(new Event('input',{bubbles:true}));
        await navigate('/settings/vault');
        const field=await wait(()=>document.querySelector('.vault-form input[placeholder="不要包含密钥内容"]'),'missing vault');
        field.value='未保存的名称';field.dispatchEvent(new Event('input',{bubbles:true}));
        await click('重新观看教学');await on('hello');
        await click('课程目录',guide());
        const list=guide().querySelectorAll('.lab-map details');
        check(list.length===7,'missing chapter');
        list[5].open=true;await click(LABS.vault.title,guide());await on('vault');
        await pick();check(location.pathname==='/settings/vault' && field.isConnected && field.value==='未保存的名称','changed real settings');
        check(matchMedia('(prefers-reduced-motion: reduce)').matches,'motion preference not tested');result.textContent='press-escape';
        await wait(()=>!guide() && state.status==='paused','keyboard dismiss');result.textContent='pending';
        await navigate('/employees/bot');await wait(()=>composer()?.value==='我的草稿','draft overwritten');
        await mount('/employees/bot');await idle();check(!guide(),'paused replayed');
        const resume=await wait(()=>document.querySelector('button[aria-label="继续新手教学"]'),'no resume');resume.click();await on('vault');
        await click('跳过教学',guide());await wait(()=>state.status==='skipped' && !guide(),'skip failed');
        await mount();await idle();check(!guide(),'skip replayed');
        // A prior session that never saw a lesson enrolls too, but never over a
        // settings form or active task. Revoke/replace the user between mounts.
        user={id:'old-unseen',username:'旧用户',role:'operator'};state=newOnboarding();
        const before=requests.filter(r=>r.path==='/api/auth/onboarding').length;
        await mount('/settings/vault');await wait(()=>document.querySelector('.vault-form'),'deep settings');await idle();
        check(!guide() && !state.autoPresented,'settings interrupted');
        await mount('/employees/bot/tasks/t1');await idle();
        check(!guide() && requests.filter(r=>r.path==='/api/auth/onboarding').length===before,'task interrupted');
        user={id:'readonly',username:'只读',role:'viewer'};state=newOnboarding();canCreate=false;
        bot={...bot,mine:false,readOnly:true,canManage:false,canAccessBrowser:false,canEditMcp:false};
        await mount();await on('hello');
        check(!composer(),'created a real composer for viewer');
        await click('课程目录',guide());guide().querySelectorAll('.lab-map details')[5].open=true;
        await click(LABS.principles.title,guide());await on('principles');
        // A different learner can practice rollback and clean import without
        // having the previous learner's simulated imports or history.
        const clean=guide().querySelector('[data-drill="principles"]');
        check(clean.querySelector('[aria-label="汇报顺序版本"] [aria-pressed=true]').textContent.trim()==='V2','previous learner picks leaked');
        const exerciseStart=requests.length;
        await click('V1',clean.querySelector('[aria-label="汇报顺序版本"]'));await click('模拟发布',clean);await click('队友',clean);
        check(clean.querySelectorAll('.lab-inset').length===1,'previous learner imports leaked');
        await click('一键导入',clean);
        expectText(clean,'汇报顺序 · 我的 V1：先给结论，再列依据。','先列比较过程');
        check(clean.querySelectorAll('.lab-inset')[1].querySelectorAll('li').length===2&&!clean.innerText.includes('V2'),'fresh recipient received author history');
        check(!requests.slice(exerciseStart).some(r=>r.method!=='GET'),'readonly teaching made real business write');
        await click('课程目录',guide());await click(LABS.vault.title,guide());await on('vault');await pick();
        check(!requests.some(r=>r.path==='/api/me/vault' && r.method!=='GET'),'touched real vault');
        check(requests.filter(r=>r.method!=='GET'&&!r.path.startsWith('/api/events')).every(r=>r.path==='/api/auth/onboarding'),'unexpected work side effect');
        await click('稍后继续',guide());await wait(()=>!guide(),'readonly cannot dismiss');
        meSignedIn=false;await mount();await idle();check(!guide(),'logged out lesson');
        // A hidden tab must not consume an offer. On foregrounding, one safely
        // shown modal acknowledges it; immediate skip during acknowledgement saves.
        user={id:'hidden-unseen',username:'未看教学',role:'viewer'};state=newOnboarding();meSignedIn=true;
        holdClaim=true;releaseClaim=undefined;holdPresent=true;releasePresent=undefined;
        let visible=true;
        Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>visible?'visible':'hidden'});
        await mount();await wait(()=>typeof releaseClaim==='function','hidden fixture claim');
        visible=false;document.dispatchEvent(new Event('visibilitychange'));releaseClaim();
        await wait(()=>!state.offerUntil,'hidden offer released');check(!guide()&&!state.autoPresented,'hidden offer consumed');
        visible=true;document.dispatchEvent(new Event('visibilitychange'));
        await wait(()=>typeof releasePresent==='function'&&guide()?.open,'foreground show acknowledgment');
        await click('跳过教学',guide());check(!guide(),'skip while ack busy did not dismiss');releasePresent();
        await wait(()=>state.status==='skipped','skip while ack busy not saved');
        delete document.visibilityState;
        await mount();await idle();check(!guide(),'skipped after slow ack reappeared');
        // Test actual native dialog opening count, not just request count.
        for(const failure of ['before','after']){
          user={id:'weak-'+failure,username:'弱网',role:'viewer'};state=newOnboarding();failures=[failure];presentRevisions=[];
          await mount();await on('hello');await wait(()=>presentRevisions.length===2,'same-lease retry not observed');
          check(presentRevisions[0]===presentRevisions[1]&&opens[user.id]===1,'weak network repeated/opened another lease');
          await advance();await on('delegate');await click('跳过教学',guide());await wait(()=>state.status==='skipped','skip after recovered ack');
          await mount();await idle();check(!guide()&&opens[user.id]===1,'reopened after skip');
        }
        // When both attempts fail before the server sees them, the still-open
        // lesson must be usable; the next explicit action can save its progress.
        user={id:'weak-both-advance',username:'双次弱网',role:'viewer'};state=newOnboarding();failures=['before','before'];presentRevisions=[];
        await mount();await wait(()=>presentRevisions.length===2&&guide()?.open,'double failure lesson not kept');
        check(!state.autoPresented&&opens[user.id]===1,'fabricated server acknowledgement');
        await advance();await on('delegate');check(opens[user.id]===1,'next reopened modal');await click('跳过教学',guide());await wait(()=>state.status==='skipped','skip after explicit recovery');
        // Unresolved receipt persists for this browser/account/version even
        // across app remount. A different account still gets its own offer.
        user={id:'weak-both-reload',username:'弱网刷新',role:'viewer'};state=newOnboarding();failures=['before','before'];presentRevisions=[];
        await mount();await wait(()=>presentRevisions.length===2&&guide()?.open,'double failure before reload');await idle();
        check(!state.autoPresented&&opens[user.id]===1,'not a real unconfirmed display');
        await mount();await idle();check(!guide()&&opens[user.id]===1,'same browser repeated on remount');
        if(innerWidth===390) await new Promise(r=>setTimeout(r,16000));
        check(!guide()&&opens[user.id]===1&&presentRevisions.length===2,'reopened after reservation expired');
        await navigate('/settings/vault');await click('重新观看教学');await on('hello');check(opens[user.id]===2,'manual replay unavailable');
        await click('跳过教学',guide());await wait(()=>state.status==='skipped','manual skip after weak network');
        // Capture a meaningful local rehearsal screen, no account or credentials.
        meSignedIn=true;state=newOnboarding();user={id:'screen',username:'演示账户',role:'viewer'};
        await mount();await on('hello');await click('课程目录',guide());await click('快速上手（每章 1 个示例）',guide());
        await advance();await on('intent');await advance();await on('citation');await pick();
        check(guide().querySelector('.lab-counter').textContent.trim()==='快速 3 / 7','quick route lost');
        if(innerWidth===320){
          for(const [offset,id] of ['browser','sharing','vault','stop'].entries()){
            await advance();await on(id);
            check(guide().querySelector('.lab-counter').textContent.trim()==='快速 '+(offset+4)+' / 7','quick route lost at '+id);
          }
          await advance();await wait(()=>state.status==='completed'&&!guide(),'quick route did not complete');
        }
        result.textContent = 'PASS ' + innerWidth;
      } catch (err) { result.textContent = 'FAIL ' + err.message + '\\n' + err.stack; }
    `);
    await server.listen();
    const origin = "http://127.0.0.1:" + (server.httpServer!.address() as any).port;
    const browser = process.env.VEGA_CHROME_PATH || "chromium";
    for (const width of [320, 390, 1280]) {
      const result = await browserFixtureResult(browser, origin + "/.tmp/" + basename(dir) + "/index.html", join(dir,"chrome-"+width), { width, height: 800, timeoutMs: 55000, reducedMotion:true, allowFixtureEscape:true, ...(process.env.VEGA_TUTORIAL_SHOT_PREFIX ? {screenshotPath:process.env.VEGA_TUTORIAL_SHOT_PREFIX+width+".png"}:{}) });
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
