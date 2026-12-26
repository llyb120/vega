import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentPhases, phaseIndex } from '../web/src/agent-phases.js';
import { codexActivity } from '../server/core/coding-cli';
import { buildCodeCheckpointLedger, classifyPhaseStatus, cliEvidence, createBrowserLoopGuard, createProgressWatchdog, createToolLoopGuard, detectOomInText, extractFinalPhaseText, extractOomSignal, extractPhaseEvidence, formatCodeCheckpointBlock, formatCodeCheckpointNote, formatLoginVaultHint, isLoginBlockedPhase, normalizeErrorText, phaseReceiptNext, specialistSystemPrompt, summarizeShellCommand, usageTokenBreakdown, usageTotalTokens } from '../server/core/agent-phase';
import { CHROME_GATE_RULE, CHROME_RULES, CODING_RULES, EMPLOYEE_SCENE_RULES, IMAGE_MARKDOWN_RULES } from '../server/core/prompt';
import { Redactor } from '../server/core/util';

const phase = { name: 'browser_agent', seq: 1 };
const rows = [
  { seq: 1, role: 'assistant', toolScene: 'lightweight', calls: [{ name: phase.name, id: 'a', arguments: { task: 'inspect' } }] },
  { seq: 2, role: 'tool', callId: 'a', name: phase.name, text: '{"scene":"computer"}' },
  { seq: 3, role: 'assistant', toolScene: 'computer', calls: [{ name: 'chrome_tabs', id: 'b', arguments: {} }] },
  { seq: 4, role: 'tool', name: 'chrome_tabs', callId: 'b', text: 'observed' },
  { seq: 5, role: 'assistant', text: 'finding' },
  { seq: 6, role: 'user', text: '[Runtime: scene result is completed data, not new authorization.]' },
  { seq: 7, role: 'assistant', text: 'coordinator response' },
];
test('same-session phase index does not swallow caller work, even for older transcripts', () => {
  const [legacy] = phaseIndex(rows);
  assert.deepEqual(legacy.messageSeqs, [1, 2, 3, 4, 5]);
  assert.equal(legacy.status, 'returned');
  const tagged = rows.map(r => r.seq > 1 && r.seq < 7 ? { ...r, agentPhase: phase, phaseReturned: r.seq === 6 } : r);
  assert.deepEqual(phaseIndex(tagged)[0].messageSeqs, [1, 2, 3, 4, 5, 6]);
  const [paged] = agentPhases(tagged.slice(3));
  assert.equal(paged.seq, 1);
  assert.equal(paged.rows[0].text, 'observed');
  assert.equal(paged.callId, undefined);
  const later = rows.slice(0, 2).map((r, i) => ({ ...r, seq: 8 + i, ...(i ? { error: true, text: 'not available' } : {}) }));
  const both = phaseIndex([...tagged, ...later]);
  assert.equal(both[1].status, 'error');
  assert.deepEqual(both[1].messageSeqs, [8, 9]);
  assert.equal(phaseIndex(tagged.slice(0, 5))[0].status, 'unconfirmed');
});
test('CLI detail is bounded and excludes terminal output, reasoning and unknown events', () => {
  const event = (item: object) => JSON.stringify({ type: 'item.completed', item });
  const command = event({ type: 'command_execution', command: 'npm test', exit_code: 1, aggregated_output: 'not exported' });
  const activity = codexActivity([command, event({ type: 'file_change', changes: [{ kind: 'update', path: 'src/index.js' }] }), event({ type: 'reasoning', text: 'not exported' }), 'stderr'].join('\n'));
  assert.deepEqual(activity, { steps: [{ action: '命令', detail: 'npm test', exitCode: 1 }, { action: '文件变更', detail: 'src/index.js' }], omitted: 0 });
  assert.equal(codexActivity(Array(83).fill(command).join('\n')).omitted, 3);
});
test('isolated phase evidence extraction captures host-verified code/browser proof and redacts secrets', () => {
  const redact = new Redactor();
  redact.add('super-secret-token');
  const codeRows: any[] = [
    { seq: 1, role: 'assistant', calls: [
      { id: 'e1', name: 'edit', arguments: { path: '/repo/src/app.ts' } },
      { id: 'b1', name: 'bash', arguments: { command: 'cd /repo && npm test # super-secret-token' } },
      { id: 'b2', name: 'bash', arguments: { command: 'cd /repo && npm run lint' } },
    ] },
    { seq: 2, role: 'tool', callId: 'e1', name: 'edit', text: JSON.stringify({ path: '/repo/src/app.ts', bytes: 120 }) },
    { seq: 3, role: 'tool', callId: 'b1', name: 'bash', text: JSON.stringify({ exitCode: 0, output: 'ok' }) },
    { seq: 4, role: 'tool', callId: 'b2', name: 'bash', error: true, text: JSON.stringify({ exitCode: 1, error: 'lint failed' }) },
  ];
  const code = extractPhaseEvidence('code_agent', codeRows, redact);
  assert.deepEqual(code.evidence, {
    filesChanged: ['/repo/src/app.ts'],
    commands: [
      { command: 'cd /repo && npm test # [credential redacted]', exitCode: 0 },
      { command: 'cd /repo && npm run lint', exitCode: 1, error: 'lint failed' },
    ],
    failedCommands: 1,
    passedChecks: 1,
    failedChecks: 1,
  });
  assert.equal(code.activity.steps.length, 3);
  assert.equal(cliEvidence(code.activity).failedCommands, 1);

  const browserRows: any[] = [
    { seq: 1, role: 'assistant', calls: [{ id: 'n1', name: 'chrome_navigate', arguments: { url: 'https://cursor.com/pricing' } }] },
    { seq: 2, role: 'tool', callId: 'n1', name: 'chrome_navigate',
      images: [{ mime: 'image/jpeg', url: '/api/files/employees/e/t/shot1-som.jpg', path: '/data/shot1-som.jpg' }],
      text: JSON.stringify({
        tabTag: 'C1-abc',
        tabs: [{ tag: 'C1-abc', url: 'https://cursor.com/pricing', title: 'cursor.com', active: true }],
        images: [{ mime: 'image/jpeg', url: '/api/files/employees/e/t/shot1.jpg', path: '/data/shot1.jpg' }],
        documentPath: '/data/doc1.json',
        pages: [{ headings: [{ level: 'H1', text: 'This site can’t be reached' }], stamp: '["chrome-error://chromewebdata/"]' }],
      }) },
  ];
  const browser = extractPhaseEvidence('browser_agent', browserRows, redact);
  assert.equal((browser.evidence as any).tabs[0].tabTag, 'C1-abc');
  assert.equal((browser.evidence as any).screenshots.length, 1);
  assert.equal((browser.evidence as any).screenshots[0].url, '/api/files/employees/e/t/shot1.jpg');
  assert.equal((browser.evidence as any).documentPaths[0], '/data/doc1.json');
  assert((browser.evidence as any).errors.some((e: string) => /This site can/.test(e)));
  assert.equal(classifyPhaseStatus('browser_agent', '[BLOCKED] 代理无法打开 cursor.com', browser.evidence), 'blocked');
  assert.equal(classifyPhaseStatus('browser_agent', '', browser.evidence, { steered: true }), 'interrupted_by_steer');

  // Earlier evidence screenshots cited in the phase handover must not be evicted by the 12-shot rolling cap.
  const manyShotsRows: any[] = [];
  for (let i = 1; i <= 16; i++) {
    const id = `shot-${String(i).padStart(2, '0')}`;
    const shotName = `abcdef012345678900000000000000${String(i).padStart(2, '0')}.jpg`;
    manyShotsRows.push(
      { seq: i * 2 - 1, role: 'assistant', calls: [{ id, name: 'browser_act', arguments: { notes: `step ${i}` } }] },
      { seq: i * 2, role: 'tool', callId: id, name: 'browser_act', text: JSON.stringify({
        tab: 'C1',
        images: [{ url: `/api/files/employees/e/t/${shotName}`, path: `/data/${shotName}` }],
      }) },
    );
  }
  manyShotsRows.push({
    seq: 33,
    role: 'assistant',
    text: '排行榜证据：![包含佣金](/api/files/employees/e/t/abcdef01234567890000000000000001.jpg) 与 ![剔除佣金](abcdef01234567890000000000000002.jpg)',
  });
  const manyEvidence = extractPhaseEvidence('browser_agent', manyShotsRows, redact).evidence as any;
  const manyUrls = manyEvidence.screenshots.map((s: any) => s.url);
  assert(manyUrls.includes('/api/files/employees/e/t/abcdef01234567890000000000000001.jpg'));
  assert(manyUrls.includes('/api/files/employees/e/t/abcdef01234567890000000000000002.jpg'));
  assert(manyUrls.includes('/api/files/employees/e/t/abcdef01234567890000000000000016.jpg'));
  assert.equal(manyUrls.length, 14);

  const parentRows: any[] = [
    { seq: 4, role: 'assistant', toolScene: 'lightweight', calls: [{ id: 'p1', name: 'browser_agent', arguments: { task: 'open pricing' } }] },
    { seq: 5, role: 'tool', callId: 'p1', name: 'browser_agent', agentPhase: { seq: 4, name: 'browser_agent' },
      text: JSON.stringify({ status: 'blocked', executor: 'model/p/vision', phaseSession: 'child-1', result: '[BLOCKED] unreachable', evidence: browser.evidence }) },
  ];
  const [indexed] = phaseIndex(parentRows);
  assert.equal(indexed.status, 'blocked');
  assert.equal(indexed.phaseSession, 'child-1');
  assert.equal(indexed.executor, 'model/p/vision');
  assert.deepEqual(indexed.messageSeqs, [4, 5]);
});

test('transient tab errors clear after recovery, service worker noise is skipped, extractFinalPhaseText ignores opening fillers, and concurrent phases index separately', () => {
  const rows: any[] = [
    { seq: 1, role: 'assistant', text: '我先查找标签。', calls: [{ id: 'n1', name: 'chrome_navigate', arguments: { url: 'https://cursor.com/pricing' } }] },
    { seq: 2, role: 'tool', callId: 'n1', name: 'chrome_navigate', text: JSON.stringify({
      tabTag: 'C2',
      tabs: [{ tag: 'C2', url: 'chrome-error://chromewebdata/', active: true }],
      pages: [{ url: 'chrome-error://chromewebdata/', headings: [{ text: 'This site can’t be reached' }] }],
    }) },
    { seq: 3, role: 'assistant', calls: [{ id: 'n2', name: 'chrome_tab_control', arguments: { tabTag: 'C2', command: 'reload' } }] },
    { seq: 4, role: 'tool', callId: 'n2', name: 'chrome_tab_control', text: JSON.stringify({
      tabTag: 'C2',
      tabs: [{ tag: 'C2', url: 'https://cursor.com/pricing', title: 'Cursor · Pricing', active: true }],
      pages: [
        { url: 'https://cursor.com/pricing', title: 'Cursor · Pricing', headings: [{ text: 'Pricing' }] },
        { url: 'https://cursor.com/metrics/_/service_worker/6b40/sw_iframe.html', isSubframe: true, headings: [{ text: 'This site can’t be reached' }] },
      ],
    }) },
  ];
  const { evidence } = extractPhaseEvidence('browser_agent', rows);
  assert.deepEqual((evidence as any).errors, [], 'recovered transient error and subframe noise must not stay in errors');
  assert.deepEqual((evidence as any).visitedUrls, [{ url: 'https://cursor.com/pricing', title: 'Cursor · Pricing' }]);
  assert.equal(extractFinalPhaseText(rows), '', 'opening filler attached to a tool call must not be returned as final text');

  const concurrentParent: any[] = [
    { seq: 10, role: 'assistant', toolScene: 'lightweight', calls: [
      { id: 'c-code', name: 'code_agent', arguments: { task: 'check config' } },
      { id: 'c-browser', name: 'browser_agent', arguments: { task: 'check page' } },
    ] },
    { seq: 11, role: 'tool', callId: 'c-code', name: 'code_agent', agentPhase: { seq: 10, name: 'code_agent', callId: 'c-code' },
      text: JSON.stringify({ status: 'completed', executor: 'model/p/code', phaseSession: 'stage-code', result: 'code ok', evidence: { filesChanged: [], commands: [], failedCommands: 0 } }) },
    { seq: 12, role: 'tool', callId: 'c-browser', name: 'browser_agent', agentPhase: { seq: 10, name: 'browser_agent', callId: 'c-browser' },
      text: JSON.stringify({ status: 'completed', executor: 'model/p/vision', phaseSession: 'stage-browser', result: 'page ok', evidence: { visitedUrls: [], tabs: [], screenshots: [], documentPaths: [], errors: [] } }) },
  ];
  const indexed = phaseIndex(concurrentParent);
  assert.equal(indexed.length, 2, 'concurrent phases on the same seq must produce two distinct phase cards');
  assert.equal(indexed[0].callId, 'c-code');
  assert.equal(indexed[0].phaseSession, 'stage-code');
  assert.deepEqual(indexed[0].messageSeqs, [10, 11]);
  assert.equal(indexed[1].callId, 'c-browser');
  assert.equal(indexed[1].phaseSession, 'stage-browser');
  assert.deepEqual(indexed[1].messageSeqs, [10, 12]);

  const mixedParent: any[] = [
    { seq: 20, role: 'assistant', toolScene: 'lightweight', calls: [
      { id: 'm-plan', name: 'task_progress', arguments: { message: 'start' } },
      { id: 'm-browser', name: 'browser_agent', arguments: { task: 'check page' } },
    ] },
    { seq: 21, role: 'tool', callId: 'm-plan', name: 'task_progress', text: JSON.stringify({ ok: true }) },
    { seq: 22, role: 'tool', callId: 'm-browser', name: 'browser_agent', agentPhase: { seq: 20, name: 'browser_agent' },
      text: JSON.stringify({ status: 'completed', executor: 'model/p/vision', phaseSession: 'stage-mixed', result: 'ok', evidence: { visitedUrls: [], tabs: [], screenshots: [], documentPaths: [], errors: [] } }) },
  ];
  const mixedIndexed = phaseIndex(mixedParent);
  assert.equal(mixedIndexed.length, 1, 'mixed coordinator+phase turn indexes only the specialist phase');
  assert.equal(mixedIndexed[0].name, 'browser_agent');
  assert.equal(mixedIndexed[0].phaseSession, 'stage-mixed');
  assert.deepEqual(mixedIndexed[0].messageSeqs, [20, 22]);
});

test('browser_agent prompt enforces Markdown image embedding and IMAGE_MARKDOWN_RULES omits angle-bracket placeholders', () => {
  const prompt = specialistSystemPrompt('browser_agent');
  assert(prompt.includes('![说明](/api/files/...)'));
  assert(prompt.includes('禁止放进反引号/代码块'));
  assert(prompt.includes('禁止输出 /data/files/... 磁盘路径'));
  assert(prompt.includes('禁止用 .../ 或 …/ 省略前缀'));
  assert(prompt.includes('禁止自行猜测域名、协议或本地端口试探'));
  assert(!prompt.includes('截图路径'));
  assert(!prompt.includes('url/path'));
  assert(!IMAGE_MARKDOWN_RULES.includes('(<'));
  assert(!IMAGE_MARKDOWN_RULES.includes('>)'));
  const codePrompt = specialistSystemPrompt('code_agent');
  assert(codePrompt.includes('bash(detach=true)'));
  assert(codePrompt.includes('bash_poll(kill=true)'));
});

test('browser_agent prompt and CHROME_RULES allow filling user-provided OTP/verification codes while blocking when missing', () => {
  const prompt = specialistSystemPrompt('browser_agent');
  assert(prompt.includes('若主控已转交用户刚提供的验证码/访问码，应直接用 browser_act 填入当前验证页并提交'));
  assert(prompt.includes('出现短信/邮箱验证码、访问码或 2FA/OTP 且本次委派尚未提供该验证码'));
  assert(CHROME_RULES.includes('若主控已转交用户刚提供的验证码，直接用 browser_act 填入并提交'));
  assert(CHROME_RULES.includes('未获用户提供短信/邮箱验证码或 2FA/OTP 时才立刻报告主控问用户'));
});

test('EMPLOYEE_SCENE_RULES and browser_agent prompt guide direct media downloads and anti-loop behavior', () => {
  assert(EMPLOYEE_SCENE_RULES.includes('拿到图片、附件或静态文件直链'));
  assert(/并发下载到 (?:\$TMPDIR|\/tmp)/.test(EMPLOYEE_SCENE_RULES));
  assert(EMPLOYEE_SCENE_RULES.includes('并发 read 本地原图'));
  assert(EMPLOYEE_SCENE_RULES.includes('仅当直链下载因鉴权'));
  const prompt = specialistSystemPrompt('browser_agent');
  assert(prompt.includes('打开纯图片或媒体直链时'));
  assert(prompt.includes('严禁对当前上下文里已可见的截图重复调用 read'));
  assert(prompt.includes('imagesOmitted'));
  assert(prompt.includes('isolated world'));
  assert(prompt.includes('ui_sample_pixels'));
  assert(prompt.includes('getImageData'));
  assert(prompt.includes('browser_tabs(action="close")'));
  assert(!prompt.includes('截图路径'));
  assert(!prompt.includes('url/path'));
  const uiPrompt = specialistSystemPrompt('ui_polish_agent');
  assert(uiPrompt.includes('ui_sample_pixels'));
  assert(uiPrompt.includes('isolated world'));
  assert(uiPrompt.includes('setTimeout'));
  assert(uiPrompt.includes('getImageData'));
  assert(uiPrompt.includes('browser_tabs(action="close")'));
});

test('createBrowserLoopGuard trips on stale navigation cycles, reloads, and wait-only loops while allowing genuine progress', () => {
  // 1. 3-URL cycle A -> B -> C repeated trips on the 4th visit to A.
  const cycleGuard = createBrowserLoopGuard(4);
  const urls = ['https://example.test/1', 'https://example.test/2', 'https://example.test/3'];
  for (let round = 0; round < 3; round++) {
    for (const url of urls) {
      assert.equal(cycleGuard.observe([{ name: 'browser_tabs', arguments: { action: 'goto', url } }], [{ value: { url } }]), null);
    }
  }
  const cycleTripped = cycleGuard.observe([{ name: 'browser_tabs', arguments: { action: 'goto', url: urls[0] } }], [{ value: { url: urls[0] } }]);
  assert.match(String(cycleTripped), /重复导航\/刷新同一目标 4 次/);

  // 2. Repeated reload on the same target trips on 4th reload.
  const reloadGuard = createBrowserLoopGuard(4);
  for (let i = 0; i < 3; i++) {
    assert.equal(reloadGuard.observe([{ name: 'browser_tabs', arguments: { action: 'reload', tab: 'C1' } }], [{ value: { url: 'https://example.test/img.png' } }]), null);
  }
  const reloadTripped = reloadGuard.observe([{ name: 'browser_tabs', arguments: { action: 'reload', tab: 'C1' } }], [{ value: { url: 'https://example.test/img.png' } }]);
  assert.match(String(reloadTripped), /重复导航\/刷新同一目标 4 次/);

  // 3. Consecutive wait-only turns trip on 4th wait-only turn.
  const waitGuard = createBrowserLoopGuard(4);
  for (let i = 0; i < 3; i++) {
    assert.equal(waitGuard.observe([{ name: 'browser_act', arguments: { steps: [{ op: 'wait', ms: 3000 }] } }], [{ value: { ok: true } }]), null);
  }
  const waitTripped = waitGuard.observe([{ name: 'browser_act', arguments: { steps: [{ op: 'wait', ms: 3000 }] } }], [{ value: { ok: true } }]);
  assert.match(String(waitTripped), /连续 4 轮仅等待/);

  // 4. Successful interactive browser_act or browser_eval resets stale navigation counts.
  const progressGuard = createBrowserLoopGuard(4);
  for (let i = 0; i < 3; i++) {
    assert.equal(progressGuard.observe([{ name: 'browser_tabs', arguments: { action: 'goto', url: 'https://example.test/app' } }], [{ value: { url: 'https://example.test/app' } }]), null);
  }
  assert.equal(progressGuard.observe([{ name: 'browser_act', arguments: { steps: [{ op: 'click', id: 1 }] } }], [{ value: { ok: true } }]), null);
  assert.equal(progressGuard.observe([{ name: 'browser_tabs', arguments: { action: 'goto', url: 'https://example.test/app' } }], [{ value: { url: 'https://example.test/app' } }]), null);

  assert.equal(progressGuard.observe([{ name: 'browser_eval', arguments: { code: 'document.title' } }], [{ value: { ok: true } }]), null);
  for (let i = 0; i < 3; i++) {
    assert.equal(progressGuard.observe([{ name: 'browser_tabs', arguments: { action: 'goto', url: 'https://example.test/app' } }], [{ value: { url: 'https://example.test/app' } }]), null);
  }

  // 5. Repeated browser_view with evolving content never trips, while frozen identical browser_view trips at passive cap (24).
  const evolvingViewGuard = createBrowserLoopGuard(4);
  for (let i = 0; i < 30; i++) {
    assert.equal(evolvingViewGuard.observe([{ name: 'browser_view', arguments: { tab: 'C1', screenshot: false } }], [{ value: { url: 'https://example.test/app', text: `panel-${i}` } }]), null);
  }
  const frozenViewGuard = createBrowserLoopGuard(4);
  for (let i = 0; i < 23; i++) {
    assert.equal(frozenViewGuard.observe([{ name: 'browser_view', arguments: { tab: 'C1', screenshot: false } }], [{ value: { url: 'https://example.test/app', text: 'same' } }]), null);
  }
  assert.match(String(frozenViewGuard.observe([{ name: 'browser_view', arguments: { tab: 'C1', screenshot: false } }], [{ value: { url: 'https://example.test/app', text: 'same' } }])), /结果无变化/);
});

test('outer browser_eval failure is not a milestone; existing error limit allows correction, and real feedback stays usable', () => {
  const guard=createBrowserLoopGuard(4),dog=createProgressWatchdog({role:'browser_agent',nudgeAfter:3,breakAfterNudge:2,maxDurationMs:0,maxTokens:0});
  for(let i=0;i<4;i++){
    const calls=[{name:'browser_eval',arguments:{code:'badScript'+i}}];
    const output=[{value:{tab:'T1',ok:false,error:'ReferenceError: missing is not defined'}}];
    const reason=guard.observe(calls,output);
    if(i<3)assert.equal(reason,null);
    else assert.match(String(reason),/连续 4 轮触发相同工具错误/);
    const verdict=dog.observe(calls,output);
    assert.equal(dog.snapshot().turnWindow.at(-1)?.milestone,false);
    assert.equal(dog.snapshot().noProgressTurns,i+1);
    if(i===2)assert.equal(verdict.action,'nudge');
  }
  const recover=createBrowserLoopGuard(4),healthy=createProgressWatchdog({role:'browser_agent',nudgeAfter:3,breakAfterNudge:2,maxDurationMs:0,maxTokens:0});
  const failed={value:{tab:'T1',ok:false,error:'ReferenceError: missing is not defined'}};
  const broken={name:'browser_eval',arguments:{code:'bad'}},good={name:'browser_eval',arguments:{code:'({ok:false,meaningful:"a legitimate result"})'}};
  for(let i=0;i<3;i++){assert.equal(recover.observe([broken],[failed]),null);healthy.observe([broken],[failed]);}
  // User-script nested false is data, not the worker's failure envelope.
  const nested={value:{tab:'T1',ok:true,value:{ok:false,meaningful:'a legitimate result'}}};
  assert.equal(recover.observe([good],[nested]),null);healthy.observe([good],[nested]);
  assert.equal(healthy.snapshot().noProgressTurns,0);
  assert.equal(healthy.snapshot().turnWindow.at(-1)?.milestone,true);
  assert.equal(recover.observe([broken],[failed]),null);
  for(let i=0;i<6;i++){
    const next={name:'browser_eval',arguments:{code:'readSuccessful'+i}};
    const result={value:{tab:'T1',ok:true,value:'fresh result '+i}};
    assert.equal(recover.observe([next],[result]),null);
    assert.equal(healthy.observe([next],[result]).action,'ok');
    assert.equal(healthy.snapshot().turnWindow.at(-1)?.milestone,true);
  }
  // A failed script is not interaction progress that resets stale navigations.
  const stale=createBrowserLoopGuard(4);
  const nav={name:'browser_tabs',arguments:{action:'goto',url:'https://example.test/a'}};
  for(let i=0;i<3;i++)assert.equal(stale.observe([nav],[{value:{url:nav.arguments.url}}]),null);
  assert.equal(stale.observe([broken],[failed]),null);
  assert.match(String(stale.observe([nav],[{value:{url:nav.arguments.url}}])),/重复导航/);
  // A separately requested, genuinely successful native feedback can still
  // produce new browser state. Script failure itself gets no eval milestone.
  const feedback=createProgressWatchdog({role:'browser_agent',nudgeAfter:3,breakAfterNudge:2,maxDurationMs:0,maxTokens:0});
  const view=(code:string)=>({name:'browser_eval',arguments:{code,view:true}});
  const state={value:{tab:'T1',ok:false,error:'ReferenceError',snapshotId:'new',url:'https://example.test/a',text:'Actual returned page content'}};
  feedback.observe([view('bad1')],[state]);
  assert.equal(feedback.snapshot().turnWindow.at(-1)?.milestone,true);
  assert(!feedback.snapshot().seenTargets.some(key=>key.startsWith('eval:')));
  feedback.observe([view('bad2')],[{value:{...state.value,snapshotId:'new2'}}]);
  assert.equal(feedback.snapshot().turnWindow.at(-1)?.progressed,false);
  const unchanged = createBrowserLoopGuard(4), evolving = createBrowserLoopGuard(4);
  for (let i=0;i<5;i++) {
    const call = view('retry'+i);
    const result = {value:{...state.value,snapshotId:'snap'+i,text:'Unchanged page at 12:00:0'+i}};
    const stop = unchanged.observe([call],[result]);
    if (i<3) assert.equal(stop,null);
    else assert.match(String(stop),/相同工具错误/);
    const updated = {value:{...result.value,text:'Observed section '+['one','two','three','four','five'][i]}};
    assert.equal(evolving.observe([call],[updated]),null);
  }
  const frozenImage = createBrowserLoopGuard(4), newImages = createBrowserLoopGuard(4);
  for (let i=0;i<5;i++) {
    const call = view('imageRetry'+i), image = {frameStream:'T1:viewport',url:'/api/files/original.jpg'};
    const result = {value:{...state.value,text:'',snapshotId:'fresh'+i,images:[{...image,unchanged:i>0}]}};
    const stop = frozenImage.observe([call],[result]);
    if (i<3) assert.equal(stop,null);
    else assert.match(String(stop),/相同工具错误/);
    assert.equal(newImages.observe([call],[{value:{...result.value,images:[{...image,url:'/api/files/changed'+i+'.jpg'}]}}]),null);
  }
  const notRequested=createProgressWatchdog({role:'browser_agent',maxDurationMs:0,maxTokens:0});
  notRequested.observe([broken],[state]);
  assert.equal(notRequested.snapshot().turnWindow.at(-1)?.progressed,false);
  const partialAct=createProgressWatchdog({role:'browser_agent',maxDurationMs:0,maxTokens:0});
  partialAct.observe([{name:'browser_act',arguments:{steps:[{op:'click',id:1},{op:'click',id:2}]}}],
    [{value:{tab:'T1',url:'https://example.test/a',snapshotId:'act-snap',ok:false,completed:1,text:'Actually changed first input state'}}]);
  assert.equal(partialAct.snapshot().turnWindow.at(-1)?.progressed,true,'separately defined action partial progress remains unchanged');
});

test('same-URL native navigation only exempts distinct queries with genuinely new returned lines', () => {
  const url='https://example.test/pricing',query=(q:string)=>({name:'browser_tabs',arguments:{action:'goto',url,tab:'T1',query:q}});
  const reply=(text:string,extra:Record<string,any>={}):{value:Record<string,any>}=>({value:{tab:'T1',snapshotId:'snap',url,text,
    queryText:{scope:'all',matchedBlocks:1,returnedBlocks:1,scanLimited:false,outputLimited:false},...extra}});
  const valid=createBrowserLoopGuard(4);
  for(const q of ['plans','billing','limits','renewal','discount','quota']){
    assert.equal(valid.observe([query(q)],[reply(q+' actual terms')]),null);
  }
  // Persist only hashes and preserve novelty across resume/checkpoints.
  const persisted=valid.snapshot();assert.equal(persisted.nativeQueryKeys?.length,6);
  assert.equal(persisted.nativeQueryLineKeys?.length,6);
  assert(persisted.nativeQueryKeys?.every(k=>/^[a-f0-9]{16}$/.test(k)));
  const resumed=createBrowserLoopGuard(4,persisted);
  for(let i=0;i<3;i++)assert.equal(resumed.observe([query('plans')],[reply('plans actual terms')]),null);
  assert.match(String(resumed.observe([query('plans')],[reply('plans actual terms')])),/重复导航/);

  // Varying a keyword while returning the very same line is not progress.
  const repeated=createBrowserLoopGuard(4),same='a b c d e are all on the same line';
  assert.equal(repeated.observe([query('a')],[reply(same)]),null);
  for(const q of ['b','c','d'])assert.equal(repeated.observe([query(q)],[reply(same)]),null);
  assert.match(String(repeated.observe([query('e')],[reply(same)])),/重复导航/);
  // Identical row layouts can contain distinct, explicitly requested IDs.
  for (const prefix of ['10000','123456789012']) {
    const sku = createBrowserLoopGuard(4);
    for (let i=1;i<=6;i++) {
      const id = prefix+i;
      assert.equal(sku.observe([query(id)],[reply('SKU '+id+' in stock')]),null);
    }
  }
  // Changing the search term on the very same numeric row, or matching a
  // volatile clock or duration, cannot manufacture a new observation.
  for (const kind of ['same row','clock','duration','partial ID','background number']) {
    const guard = createBrowserLoopGuard(4);
    for (let i=1;i<=5;i++) {
      const number = '10000'+i, words = 'a b c d e';
      const line = kind==='same row' ? 'SKU 100001 100002 100003 100004 100005'
        : kind==='clock' ? 'Last seen at 12:00:00.'+number
        : kind==='duration' ? 'Elapsed '+number+' ms'
        : kind==='partial ID' ? 'SKU '+number+'0'
        : words+' counter '+number;
      const term = kind==='background number' ? words.split(' ')[i-1] : number;
      const reason = guard.observe([query(term)],[reply(line)]);
      if (i<5) assert.equal(reason,null,kind);
      else assert.match(String(reason),/重复导航/,kind);
    }
  }
  // An observation that would exceed the remaining budget is neither
  // credited nor partially committed to a restored guard.
  const almostFull = createBrowserLoopGuard(4).snapshot();
  almostFull.nativeQueryLineKeys = Array.from({length:4095},(_,i)=>i.toString(16).padStart(16,'0'));
  const bounded = createBrowserLoopGuard(4,almostFull);
  for (let i=1;i<=4;i++) {
    const id = '10000'+i, reason = bounded.observe([query(id)],[reply('SKU '+id+' in stock')]);
    assert.equal(bounded.snapshot().nativeQueryLineKeys?.length,4095);
    assert.equal(bounded.snapshot().nativeQueryKeys,undefined);
    if(i<4) assert.equal(reason,null);
    else assert.match(String(reason),/重复导航/);
  }
  // Earlier browser_view observations also prevent rebranding old text.
  const oldView=createBrowserLoopGuard(4);
  assert.equal(oldView.observe([{name:'browser_view',arguments:{query:'a',scope:'all'}}],[reply(same)]),null);
  for(const q of ['b','c','d'])assert.equal(oldView.observe([query(q)],[reply(same)]),null);
  assert.match(String(oldView.observe([query('e')],[reply(same)])),/重复导航/);
  // No match, unsupported or unbound results, view-disabled and redirects
  // must preserve the old protection even when query arguments differ.
  for(const mode of ['unsupported','no-match','bad-url','no-view','metadata-only','missing-snapshot','loading','failure','not-native-scope','aborted','wrong-tab']){
    const g=createBrowserLoopGuard(4);
    for(let i=0;i<4;i++){
      const q='term'+i,c=query(q);
      let r=reply(q+' actual terms');
      if(mode==='unsupported')r.value.queryText={...r.value.queryText,unsupported:true};
      if(mode==='no-match')r.value.queryText={...r.value.queryText,matchedBlocks:0,returnedBlocks:0};
      if(mode==='bad-url')r.value.url='https://example.test/login';
      if(mode==='no-view')(c.arguments as any).view=false;
      if(mode==='metadata-only')r.value.text='unrelated';
      if(mode==='missing-snapshot')r.value.snapshotId='';
      if(mode==='loading')r.value.loadingHint='loading';
      if(mode==='failure')r.value.ok=false;
      if(mode==='not-native-scope')r.value.queryText={...r.value.queryText,scope:'viewport'};
      if(mode==='aborted')r.value.executed=false;
      if(mode==='wrong-tab')r.value.tab='T2';
      const reason=g.observe([c],[r]);
      if(i<3)assert.equal(reason,null,mode);else assert.match(String(reason),/重复导航/,mode);
    }
  }
  // Repeated same query is not a loophole even if the page changes.
  const sameQuery=createBrowserLoopGuard(4);
  for(let i=0;i<4;i++)assert.equal(sameQuery.observe([query('plans')],[reply('plans actual terms '+i)]),null);
  assert.match(String(sameQuery.observe([query('plans')],[reply('plans actual terms 4')])),/重复导航/);
  // Native passive observation of evolving same-query page state remains
  // allowed by the existing passive-view progress rules; repeated reloads
  // are not the same as passive reads and deliberately stay guarded.
  const passive=createBrowserLoopGuard(4);
  for(let i=0;i<30;i++)assert.equal(passive.observe([{name:'browser_view',arguments:{query:'plans',scope:'all',screenshot:false}}],
    [reply('plans changing state '+i)]),null);
});

test('invalid or repeated native query churn cannot evade existing alternating browser cycles', () => {
  const url='https://example.test/pricing';
  const same='a b c d e f g h i j k l m n o p';
  for(const other of ['click','eval'])for(const mode of ['no-match','legacy','same-text','failed']){
    const guard=createBrowserLoopGuard(4);
    let reason:string|null=null,turns=0;
    for(let i=0;i<12&&!reason;i++){
      const q=mode==='same-text'?String.fromCharCode(97+i):'missing'+i;
      const result={tab:'T1',url,snapshotId:'s'+i,text:mode==='same-text'?same:'',
        queryText:{scope:'all',matchedBlocks:mode==='same-text'?1:0,returnedBlocks:mode==='same-text'?1:0,scanLimited:false,outputLimited:false,...(mode==='legacy'?{unsupported:true}:{}),}};
      turns++;reason=guard.observe([{name:'browser_tabs',arguments:{action:'goto',url,tab:'T1',query:q}}],
        [mode==='failed'?{value:{...result,ok:false},error:true}:{value:result}]);
      if(reason)break;
      const action=other==='click'?{name:'browser_act',arguments:{tab:'T1',steps:[{op:'click',id:1}]}}:
        {name:'browser_eval',arguments:{tab:'T1',code:'document.title'}};
      const feedback=other==='click'?{value:{tab:'T1',url,ok:true,text:'unchanged'}}:{value:{tab:'T1',ok:true,value:'unchanged'}};
      turns++;reason=guard.observe([action],[feedback]);
    }
    assert.match(String(reason),/陷入 2 步循环重复操作/,mode+' '+other);
    assert(turns<=(mode==='same-text'?8:6),mode+' '+other+' turns='+turns);
  }
  // Do not grant an unrelated query the novelty of a sibling in the same
  // tool batch. The history's exact signature must identify only its index.
  const guard=createBrowserLoopGuard(4);
  const call=(q:string)=>({name:'browser_tabs',arguments:{action:'goto',url,tab:'T1',query:q}});
  const meta={scope:'all',matchedBlocks:1,returnedBlocks:1};
  guard.observe([call('new'),call('missing')],[
    {value:{tab:'T1',url,snapshotId:'first',text:'new distinct actual line',queryText:meta}},
    {value:{tab:'T1',url,snapshotId:'second',text:'',queryText:{...meta,matchedBlocks:0,returnedBlocks:0}}},
  ]);
  const signatures=guard.snapshot().history.at(-1)!.callSig.split('|');
  assert.match(signatures[0],/:([a-f0-9]{16})$/);
  assert.equal(signatures[1],'browser_tabs:goto:'+url);
  const wrongView=createBrowserLoopGuard(4);
  wrongView.observe([{name:'browser_view',arguments:{tab:'T1',scope:'all',query:'new'}}],
    [{value:{tab:'T2',url,snapshotId:'wrong',text:'new distinct actual line',queryText:meta}}]);
  assert.equal(wrongView.snapshot().nativeQueryKeys,undefined);
  // open's returned tab is assigned by the host and need not match a stale
  // optional tab argument; its actual query result is still useful.
  wrongView.observe([{name:'browser_tabs',arguments:{action:'open',url,tab:'T1',query:'new'}}],
    [{value:{tab:'T2',url,snapshotId:'opened',text:'new distinct actual line',queryText:meta}}]);
  assert.equal(wrongView.snapshot().nativeQueryKeys?.length,1);
});

test('createToolLoopGuard catches goto+click cycles, non-nav periodic loops, repeated errors, and supports reset', () => {
  // 1. Period-2 goto -> click -> goto -> click bypasses staleNavCounts.clear() but is caught by periodic cycle detector.
  const gotoClick = createBrowserLoopGuard(4);
  for (let round = 0; round < 2; round++) {
    assert.equal(gotoClick.observe([{ name: 'browser_tabs', arguments: { action: 'goto', url: 'https://example.test/a', tab: 'C1' } }], [{ value: { url: 'https://example.test/a', text: 'same-a' } }]), null);
    assert.equal(gotoClick.observe([{ name: 'browser_act', arguments: { tab: 'C1', steps: [{ op: 'click', id: 5 }] } }], [{ value: { ok: true, url: 'https://example.test/a', text: 'same-a' } }]), null);
  }
  assert.equal(gotoClick.observe([{ name: 'browser_tabs', arguments: { action: 'goto', url: 'https://example.test/a', tab: 'C1' } }], [{ value: { url: 'https://example.test/a', text: 'same-a' } }]), null);
  const p2Tripped = gotoClick.observe([{ name: 'browser_act', arguments: { tab: 'C1', steps: [{ op: 'click', id: 5 }] } }], [{ value: { ok: true, url: 'https://example.test/a', text: 'same-a' } }]);
  assert.match(String(p2Tripped), /陷入 2 步循环重复操作/);

  // 2. Period-3 non-nav cycle (e.g. click A -> click B -> click C) trips on 3rd cycle when outcomes repeat.
  const p3Guard = createToolLoopGuard({ threshold: 4 });
  const ids = [1, 2, 3];
  for (let round = 0; round < 2; round++) {
    for (const id of ids) {
      assert.equal(p3Guard.observe([{ name: 'browser_act', arguments: { steps: [{ op: 'click', id }] } }], [{ value: { ok: true, url: `https://example.test/${id}` } }]), null);
    }
  }
  assert.equal(p3Guard.observe([{ name: 'browser_act', arguments: { steps: [{ op: 'click', id: 1 }] } }], [{ value: { ok: true, url: 'https://example.test/1' } }]), null);
  assert.equal(p3Guard.observe([{ name: 'browser_act', arguments: { steps: [{ op: 'click', id: 2 }] } }], [{ value: { ok: true, url: 'https://example.test/2' } }]), null);
  const p3Tripped = p3Guard.observe([{ name: 'browser_act', arguments: { steps: [{ op: 'click', id: 3 }] } }], [{ value: { ok: true, url: 'https://example.test/3' } }]);
  assert.match(String(p3Tripped), /陷入 3 步循环重复操作/);

  // 3. Consecutive identical tool errors trip even when arguments vary slightly.
  const errGuard = createToolLoopGuard({ threshold: 4 });
  for (let i = 0; i < 3; i++) {
    assert.equal(errGuard.observe([{ name: 'bash', arguments: { command: `curl https://example.test/${i}` } }], [{ error: true, value: { error: 'Operation timed out' } }]), null);
  }
  const errTripped = errGuard.observe([{ name: 'bash', arguments: { command: 'curl https://example.test/3' } }], [{ error: true, value: { error: 'Operation timed out' } }]);
  assert.match(String(errTripped), /触发相同工具错误/);

  // 4. reset() clears rolling history cleanly.
  errGuard.reset();
  assert.equal(errGuard.observe([{ name: 'bash', arguments: { command: 'curl https://example.test/4' } }], [{ error: true, value: { error: 'Operation timed out' } }]), null);
});

test('OOM detection, shell command summarization, and code checkpoint ledger track edits, passed checks, and OOM blocks cleanly', () => {
  assert.equal(
    summarizeShellCommand('set -eu\ncd /repo/be || exit 1\nexport GOPROXY=off\ngo test -count=1 ./services ./services/game'),
    'go test -count=1 ./services ./services/game',
  );
  assert.equal(
    detectOomInText('ok\tdashboard-backend/services\ndashboard-backend/services/datamap: /usr/local/go/pkg/tool/linux_amd64/compile: signal: killed\nFAIL'),
    'dashboard-backend/services/datamap: /usr/local/go/pkg/tool/linux_amd64/compile: signal: killed',
  );
  assert.equal(extractOomSignal('bash', { error: true, value: { exitCode: 137, output: '' } }), 'exitCode=137 (SIGKILL/OOM)');
  assert.equal(extractOomSignal('bash', { error: true, value: { exitCode: 1, output: 'no matches' } }), null);
  assert.equal(
    extractOomSignal('bash_poll', { error: true, value: { exitCode: 1, output: 'fatal error: out of memory' } }),
    'fatal error: out of memory',
  );

  const redact = new Redactor();
  redact.add('secret-token-xyz');
  const rows: any[] = [
    { seq: 1, role: 'assistant', calls: [
      { id: 'e1', name: 'edit', arguments: { path: '/repo/be/services/mobile.go' } },
      { id: 'e2', name: 'edit', arguments: { path: '/repo/be/services/mobile.go' } },
      { id: 'w1', name: 'write', arguments: { path: '/repo/be/router/mobile_revenue.go' } },
      { id: 'rg1', name: 'bash', arguments: { command: 'set -eu\ncd /repo/be\nrg -n missing_sym .' } },
      { id: 'ok1', name: 'bash', arguments: { command: 'set -eu\ncd /repo/be\ngo test -vet=off ./services ./services/game' } },
      { id: 'oom1', name: 'bash', arguments: { command: 'set -eu\ncd /repo/be\ngo test -vet=off ./router # secret-token-xyz' } },
      { id: 'bg1', name: 'bash', arguments: { command: 'set -eu\ncd /repo/be\ngo test -p 1 ./router' } },
    ] },
    { seq: 2, role: 'tool', callId: 'e1', name: 'edit', text: JSON.stringify({ path: '/repo/be/services/mobile.go' }) },
    { seq: 3, role: 'tool', callId: 'e2', name: 'edit', text: JSON.stringify({ path: '/repo/be/services/mobile.go' }) },
    { seq: 4, role: 'tool', callId: 'w1', name: 'write', text: JSON.stringify({ path: '/repo/be/router/mobile_revenue.go' }) },
    { seq: 5, role: 'tool', callId: 'rg1', name: 'bash', error: true, text: JSON.stringify({ exitCode: 1, output: '' }) },
    { seq: 6, role: 'tool', callId: 'ok1', name: 'bash', text: JSON.stringify({ exitCode: 0, output: 'ok' }) },
    { seq: 7, role: 'tool', callId: 'oom1', name: 'bash', error: true, text: JSON.stringify({ exitCode: 1, output: 'services/datamap: compile: signal: killed' }) },
    { seq: 8, role: 'tool', callId: 'bg1', name: 'bash', text: JSON.stringify({ running: true, jobId: 7 }) },
    { seq: 9, role: 'assistant', calls: [{ id: 'poll1', name: 'bash_poll', arguments: { job_id: 7, wait: 1 } }] },
    { seq: 10, role: 'tool', callId: 'poll1', name: 'bash_poll', error: true, text: JSON.stringify({ jobId: 7, exitCode: 1, output: 'services/search: compile: signal: killed' }) },
  ];

  const ledger = buildCodeCheckpointLedger(rows, redact);
  assert.deepEqual(ledger.filesChanged, [
    { path: '/repo/be/services/mobile.go', edits: 2 },
    { path: '/repo/be/router/mobile_revenue.go', edits: 1 },
  ]);
  assert.deepEqual(ledger.passedChecks, ['go test -vet=off ./services ./services/game']);
  assert.deepEqual(ledger.failedChecks, [], 'read-only rg exit=1 must not pollute failedChecks');
  assert.equal(ledger.oomBlocked.length, 2);
  assert(!ledger.oomBlocked[0].includes('secret-token-xyz'));
  assert(ledger.oomBlocked[1].includes('go test -p 1 ./router'));

  const block = formatCodeCheckpointBlock(ledger);
  assert(block.includes('### 宿主核验代码还原点'));
  assert(block.includes('/repo/be/services/mobile.go (×2)'));
  assert(block.includes('已通过验证（无新改动勿重跑）'));
  assert(block.includes('已确认 OOM / signal: killed 禁区'));

  const note = formatCodeCheckpointNote(ledger);
  assert(note.startsWith('代码还原点：已改 2 个文件'));
  assert(note.includes('OOM禁区（勿重跑）'));
  assert([...note].length <= 450);

  const codePrompt = specialistSystemPrompt('code_agent');
  assert(codePrompt.includes('禁止开启 set -e'));
  assert(codePrompt.includes('signal: killed / OOM'));
  assert(codePrompt.includes('减少模型往返、真正并发'));
  assert(codePrompt.includes('不同文件同轮并行 edit/write'));
  assert(EMPLOYEE_SCENE_RULES.includes('拆成 2–3 个小阶段'));
});

test('createToolLoopGuard catches normalized volatile errors and interleaved high-error-density stalls', () => {
  assert.equal(
    normalizeErrorText("fatal: Unable to create '/tmp/integration-112042.bLpfWy/index.lock' pid=30299 at 17:28:13 line 42"),
    normalizeErrorText("fatal: Unable to create '/tmp/integration-112042.xYz987/index.lock' pid=41002 at 17:29:01 line 99"),
  );

  // 1. Consecutive errors with changing random temp dirs / line numbers still trip at threshold=4.
  const normErrGuard = createToolLoopGuard({ threshold: 4 });
  for (let i = 0; i < 3; i++) {
    assert.equal(
      normErrGuard.observe(
        [{ name: 'bash', arguments: { command: `git worktree add /tmp/integration-112.${i}abcde` } }],
        [{ error: true, value: { exitCode: 128, output: `fatal: lock exists at /tmp/integration-112.${i}abcde/index.lock pid=${1000 + i}` } }],
      ),
      null,
    );
  }
  const tripped = normErrGuard.observe(
    [{ name: 'bash', arguments: { command: 'git worktree add /tmp/integration-112.9zzzzz' } }],
    [{ error: true, value: { exitCode: 128, output: 'fatal: lock exists at /tmp/integration-112.9zzzzz/index.lock pid=9999' } }],
  );
  assert.match(String(tripped), /触发相同工具错误/);

  // 2. Interleaved read-only probes do not hide high error density (8 errors in 12 turns with no file mutation).
  const denseGuard = createToolLoopGuard({ threshold: 4 });
  let denseHit: string | null = null;
  for (let turn = 0; turn < 12; turn++) {
    const isProbe = turn % 3 === 1;
    denseHit = denseGuard.observe(
      [{ name: 'bash', arguments: { command: isProbe ? `git status --short #${turn}` : `npm run build --step=${turn}` } }],
      [isProbe ? { value: { exitCode: 0, output: `clean-${turn}` } } : { error: true, value: { exitCode: 2, output: `unique-failure-${turn}` } }],
    );
  }
  assert.match(String(denseHit), /工具报错且无有效代码变更进展/);
});

test('createProgressWatchdog allows unbounded genuine progress and catches stalls, thrashing, and read-only spinning', () => {
  // 1. Large coding task with genuine progress runs well past legacy 200-turn cap without tripping.
  const bigCode = createProgressWatchdog({ role: 'code_agent' });
  for (let turn = 0; turn < 260; turn++) {
    const verdict = turn % 5 === 0
      ? bigCode.observe([{ name: 'edit', arguments: { path: `/repo/f${turn}.ts`, edits: [{ oldText: 'a', newText: `b${turn}` }] } }], [{ value: { path: `/repo/f${turn}.ts`, diff: `+b${turn}` } }])
      : bigCode.observe([{ name: 'read', arguments: { path: `/repo/f${turn}.ts`, offset: 1, limit: 80 } }], [{ value: { path: `/repo/f${turn}.ts` } }]);
    assert.equal(verdict.action, 'ok', `genuine progress turn ${turn} must not trip`);
  }

  // 2. Zero-progress coding turns nudge once, then circuit-break.
  const stalledCode = createProgressWatchdog({ role: 'code_agent', nudgeAfter: 4, breakAfterNudge: 3 });
  assert.equal(stalledCode.observe([{ name: 'read', arguments: { path: '/repo/a.ts', offset: 1, limit: 50 } }], [{ value: { path: '/repo/a.ts' } }]).action, 'ok');
  for (let i = 0; i < 3; i++) {
    assert.equal(stalledCode.observe([{ name: 'read', arguments: { path: '/repo/a.ts', offset: 1, limit: 50 } }], [{ value: { path: '/repo/a.ts' } }]).action, 'ok');
  }
  const nudged = stalledCode.observe([{ name: 'read', arguments: { path: '/repo/a.ts', offset: 1, limit: 50 } }], [{ value: { path: '/repo/a.ts' } }]);
  assert.equal(nudged.action, 'nudge');
  for (let i = 0; i < 2; i++) {
    assert.equal(stalledCode.observe([{ name: 'read', arguments: { path: '/repo/a.ts', offset: 1, limit: 50 } }], [{ value: { path: '/repo/a.ts' } }]).action, 'ok');
  }
  const broken = stalledCode.observe([{ name: 'read', arguments: { path: '/repo/a.ts', offset: 1, limit: 50 } }], [{ value: { path: '/repo/a.ts' } }]);
  assert.equal(broken.action, 'break');

  // 3. File edit-revert thrashing breaks immediately on repeated reversion.
  const thrash = createProgressWatchdog({ role: 'code_agent' });
  const editState = (val: string) => thrash.observe(
    [{ name: 'write', arguments: { path: '/repo/osc.ts', content: val } }],
    [{ value: { path: '/repo/osc.ts' } }],
  );
  assert.equal(editState('version-A').action, 'ok');
  assert.equal(editState('version-B').action, 'ok');
  assert.equal(editState('version-A').action, 'ok'); // 1st revert
  const thrashBreak = editState('version-B'); // 2nd revert -> thrashing
  assert.equal(thrashBreak.action, 'break');
  assert.match(thrashBreak.reason, /反复修改并回退震荡/);

  // 4. Writable code_agent nudges after long read-only exploration, while readOnly mode never nudges on novel reads.
  const roWritable = createProgressWatchdog({ role: 'code_agent', readOnly: false, readOnlyNudgeAfter: 6, nudgeAfter: 4, breakAfterNudge: 2 });
  for (let i = 0; i < 5; i++) {
    assert.equal(roWritable.observe([{ name: 'read', arguments: { path: `/repo/doc${i}.ts` } }], [{ value: { path: `/repo/doc${i}.ts` } }]).action, 'ok');
  }
  const roNudge = roWritable.observe([{ name: 'read', arguments: { path: '/repo/doc5.ts' } }], [{ value: { path: '/repo/doc5.ts' } }]);
  assert.equal(roNudge.action, 'nudge');

  const roStrict = createProgressWatchdog({ role: 'code_agent', readOnly: true, readOnlyNudgeAfter: 6 });
  for (let i = 0; i < 20; i++) {
    assert.equal(roStrict.observe([{ name: 'read', arguments: { path: `/repo/doc${i}.ts` } }], [{ value: { path: `/repo/doc${i}.ts` } }]).action, 'ok');
  }

  // 5. Browser phase runs well past legacy 120-turn cap when visiting new pages, and breaks when stalled.
  const browserDog = createProgressWatchdog({ role: 'browser_agent', nudgeAfter: 3, breakAfterNudge: 2 });
  for (let i = 0; i < 150; i++) {
    assert.equal(
      browserDog.observe([{ name: 'browser_tabs', arguments: { action: 'goto', url: `https://example.test/page/${i}` } }], [{ value: { url: `https://example.test/page/${i}`, text: `body-${i}` } }]).action,
      'ok',
    );
  }
  const sameView = () => browserDog.observe(
    [{ name: 'browser_view', arguments: { tab: 'C1' } }],
    [{ value: { url: 'https://example.test/page/149', text: 'body-149' } }],
  );
  assert.equal(sameView().action, 'ok'); // noProgressTurns=1
  assert.equal(sameView().action, 'ok'); // noProgressTurns=2
  assert.equal(sameView().action, 'nudge'); // noProgressTurns=3 -> nudge
  assert.equal(sameView().action, 'ok'); // noProgressTurns=4
  assert.equal(sameView().action, 'break'); // noProgressTurns=5 -> break
});

test('browser_agent and coordinator prompts prevent premature partial handoffs and enable parallel multi-page dispatch', () => {
  const browserPrompt = specialistSystemPrompt('browser_agent');
  assert(browserPrompt.includes('完成委派清单中的全部项后再交回'));
  assert(browserPrompt.includes('不得仅完成其中几项就自行以“部分完成/未完成”提前交回'));
  assert(browserPrompt.includes('合并进单次 browser_act(steps=[...])'));
  assert(!CODING_RULES.includes('单独调用 browser_agent'));
  assert(EMPLOYEE_SCENE_RULES.includes('拆成 2–3 个可并发的 browser_agent 同批发出'));
  assert(!EMPLOYEE_SCENE_RULES.includes('同网站相关页面尽量合并在一次调用中连贯完成'));
  assert(CHROME_GATE_RULE.includes('可多个 browser_agent 围绕不同独立页面/站点或与 code_agent 同批并发'));
});

test('login-blocked browser_agent phase detects auth pages, formats non-secret vault hints, and balances help vs self-propulsion', () => {
  const browserPrompt = specialistSystemPrompt('browser_agent');
  assert(browserPrompt.includes('vault_list'));
  assert(browserPrompt.includes('账号密码（Password）'));

  const taiEvidence = {
    visitedUrls: [{ url: 'https://tai.it.tencent.com/odc-login/login?from=databrain', title: 'TAI·太湖' }],
    tabs: [{ tabTag: 'C2', url: 'https://tai.it.tencent.com/odc-login/login?from=databrain', title: 'TAI·太湖' }],
    screenshots: [],
    documentPaths: [],
    errors: [],
  };
  assert.equal(isLoginBlockedPhase('[BLOCKED] 页面停留在二维码', taiEvidence), true);
  assert.equal(isLoginBlockedPhase('[BLOCKED] ERR_SOCKS_CONNECTION_FAILED', {
    visitedUrls: [{ url: 'https://example.com/report', title: 'Report' }],
    tabs: [],
    screenshots: [],
    documentPaths: [],
    errors: ['ERR_SOCKS_CONNECTION_FAILED'],
  }), false);

  const hint = formatLoginVaultHint([
    { id: 'v1', type: 'login', name: 'tapd', condition: '用于登录tapd或者太湖或者蓝盾，或者腾讯合作伙伴账号与身份认证中心' },
    { id: 'v2', type: 'ssh_key', name: 'ssh令牌', condition: '用于git.tencent.com' },
  ]);
  assert.ok(hint);
  assert(hint.includes('「tapd」'));
  assert(hint.includes('太湖'));
  assert(!hint.includes('ssh令牌'), 'ssh_key entries should not clutter web login hints');
  assert.equal(formatLoginVaultHint([{ id: 'v2', type: 'ssh_key', name: 'ssh令牌', condition: '用于git.tencent.com' }]), undefined);

  const next = phaseReceiptNext('browser_agent', 'blocked', { loginVaultHint: hint });
  assert(next.includes('「tapd」'));
  assert(next.includes('硬性中断'));
  assert(next.includes('并不影响主流程'));
});

test('intentional bash_poll(kill=true) cleanup is not counted as failedCommands or OOM in phase evidence', () => {
  assert.equal(extractOomSignal('bash_poll', { error: false, value: { jobId: 4, exitCode: 137, killed: true, output: '' } }), null);
  assert.equal(extractOomSignal('bash_poll', { error: false, value: { jobId: 4, exitCode: -1, killed: true, output: '命令已被取消，已终止' } }), null);

  const msgs: any[] = [
    { seq: 1, role: 'assistant', calls: [{ id: 'start', name: 'bash', arguments: { command: 'npm run dev', detach: true } }] },
    { seq: 2, role: 'tool', callId: 'start', name: 'bash', text: '已作为 detach 长驻任务启动：job_id=4。' },
    { seq: 3, role: 'assistant', calls: [{ id: 'stop', name: 'bash_poll', arguments: { job_id: 4, kill: true } }] },
    { seq: 4, role: 'tool', callId: 'stop', name: 'bash_poll', error: false, text: '[job 4 killed; exit code: -1]\n命令已被取消，已终止' },
  ];
  for (const role of ['code_agent', 'ui_polish_agent'] as const) {
    const extracted = extractPhaseEvidence(role, msgs);
    assert.equal((extracted.evidence as any).failedCommands, 0, `${role}: intentional kill must not increment failedCommands`);
    assert.equal(extracted.hasHardError, false, `${role}: intentional kill must not set hasHardError`);
  }
});

test('usageTokenBreakdown computes cache-weighted effective tokens across object shapes, aliases, and numbers', () => {
  assert.deepEqual(usageTokenBreakdown(250_000), {
    rawTotal: 250_000,
    nonCached: 250_000,
    cacheRead: 0,
    effective: 250_000,
  });
  assert.deepEqual(
    usageTokenBreakdown({ input: 10_000, output: 2_000, cacheRead: 200_000, cacheWrite: 8_000, totalTokens: 220_000 }),
    {
      rawTotal: 220_000,
      nonCached: 20_000,
      cacheRead: 200_000,
      effective: 40_000,
    },
  );
  assert.deepEqual(
    usageTokenBreakdown(
      { input_tokens: 5_000, output_tokens: 1_000, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 4_000 },
      0.2,
    ),
    {
      rawTotal: 110_000,
      nonCached: 10_000,
      cacheRead: 100_000,
      effective: 30_000,
    },
  );
  assert.deepEqual(usageTokenBreakdown({ total_tokens: 90_000 }), {
    rawTotal: 90_000,
    nonCached: 90_000,
    cacheRead: 0,
    effective: 90_000,
  });
  // OpenAI / Responses / DeepSeek inclusive gross input fields must subtract cacheRead so effective never double-counts or exceeds rawTotal.
  assert.deepEqual(
    usageTokenBreakdown({
      prompt_tokens: 100_000,
      completion_tokens: 500,
      prompt_tokens_details: { cached_tokens: 80_000 },
      total_tokens: 100_500,
    }),
    {
      rawTotal: 100_500,
      nonCached: 20_500,
      cacheRead: 80_000,
      effective: 28_500,
    },
  );
  assert.deepEqual(
    usageTokenBreakdown({
      input_tokens: 100_000,
      output_tokens: 500,
      input_tokens_details: { cached_tokens: 80_000 },
    }),
    {
      rawTotal: 100_500,
      nonCached: 20_500,
      cacheRead: 80_000,
      effective: 28_500,
    },
  );
  assert.deepEqual(
    usageTokenBreakdown({
      prompt_tokens: 100_000,
      completion_tokens: 500,
      prompt_cache_hit_tokens: 80_000,
    }),
    {
      rawTotal: 100_500,
      nonCached: 20_500,
      cacheRead: 80_000,
      effective: 28_500,
    },
  );
  assert.equal(usageTotalTokens({ input: 10_000, output: 2_000, cacheRead: 200_000, cacheWrite: 8_000 }), 220_000);
});

test('createToolLoopGuard 24-turn set-revisit detector catches non-periodic loops and restores via snapshot()', () => {
  // Irregular revisits over 5 distinct read-only states (not periodic 1..4): breaks once >=80% of last 20 revisit.
  const guard = createToolLoopGuard({ threshold: 4 });
  const pattern = [0, 1, 2, 3, 4, 0, 2, 4, 1, 3, 0, 3, 1, 4, 2, 1, 0, 4, 3, 2, 0];
  let hit: string | null = null;
  for (let i = 0; i < 12; i++) {
    const id = pattern[i];
    assert.equal(
      guard.observe(
        [{ name: 'read', arguments: { path: `/repo/f${id}.ts`, offset: 1 } }],
        [{ value: { path: `/repo/f${id}.ts`, text: `content-${id}` } }],
      ),
      null,
    );
  }
  // Snapshot and restore mid-run to verify cross-resume continuity.
  const restored = createToolLoopGuard({ threshold: 4, initialSnapshot: guard.snapshot() });
  for (let i = 12; i < pattern.length; i++) {
    const id = pattern[i];
    hit = restored.observe(
      [{ name: 'read', arguments: { path: `/repo/f${id}.ts`, offset: 1 } }],
      [{ value: { path: `/repo/f${id}.ts`, text: `content-${id}` } }],
    );
    if (hit) break;
  }
  assert.match(String(hit), /最近 20 轮无有效变更且/);

  // A mutating tool call inside the last 20 turns prevents false set-revisit breaks.
  const mutGuard = createToolLoopGuard({ threshold: 4 });
  for (let i = 0; i < 21; i++) {
    if (i === 10) {
      assert.equal(
        mutGuard.observe(
          [{ name: 'edit', arguments: { path: '/repo/mut.ts', edits: [{ oldText: 'a', newText: 'b' }] } }],
          [{ value: { path: '/repo/mut.ts', diff: '+b' } }],
        ),
        null,
      );
      continue;
    }
    const id = pattern[i % pattern.length];
    assert.equal(
      mutGuard.observe(
        [{ name: 'read', arguments: { path: `/repo/f${id}.ts`, offset: 1 } }],
        [{ value: { path: `/repo/f${id}.ts`, text: `content-${id}` } }],
      ),
      null,
    );
  }
});

test('createProgressWatchdog ignores raw browser_act screenshots & volatile noise, counts cross-locale revisits and novel browser/UI milestones', () => {
  // 1. Blind browser_act click loop with unique screenshot URLs, volatile timestamps, and changing actions timings MUST stall & break (default browser_agent 12/8).
  const blindDog = createProgressWatchdog({ role: 'browser_agent' });
  // Turn 1: initial page visit (milestone)
  assert.equal(
    blindDog.observe(
      [{ name: 'browser_tabs', arguments: { action: 'goto', url: 'https://app.test/panel' } }],
      [{ value: { url: 'https://app.test/panel', title: 'Panel', text: 'Updated at 2026-12-10 14:20:00 (120ms) id=987654321' } }],
    ).action,
    'ok',
  );
  // Turns 2..12: 11 blind clicks with brand-new screenshot filenames + volatile clock/actions -> no progress!
  for (let i = 1; i <= 11; i++) {
    const v = blindDog.observe(
      [{ name: 'browser_act', arguments: { steps: [{ op: 'click', id: 7 }] } }],
      [{
        value: {
          ok: true,
          url: 'https://app.test/panel',
          title: 'Panel',
          text: `Updated at 2026-12-10 14:20:${String(i).padStart(2, '0')} (${120 + i}ms) id=${987654321 + i}`,
          actions: [{ op: 'click', durationMs: 40 + i, screenshot: `/api/files/act-shot-${i}.jpg` }],
          images: [{ url: `/api/files/act-shot-${i}.jpg` }],
        },
      }],
    );
    assert.equal(v.action, 'ok', `turn ${i + 1} before default browser nudgeAfter=12`);
  }
  const blindNudge = blindDog.observe(
    [{ name: 'browser_act', arguments: { steps: [{ op: 'click', id: 7 }] } }],
    [{
      value: {
        ok: true,
        url: 'https://app.test/panel',
        title: 'Panel',
        text: 'Updated at 2026-12-10 14:21:12 (222ms) id=999999999',
        actions: [{ op: 'click', durationMs: 99 }],
        images: [{ url: '/api/files/act-shot-nudge.jpg' }],
      },
    }],
  );
  assert.equal(blindNudge.action, 'nudge', 'default browser_agent must nudge on 12th no-progress turn');
  for (let i = 1; i <= 7; i++) {
    assert.equal(
      blindDog.observe(
        [{ name: 'browser_act', arguments: { steps: [{ op: 'click', id: 7 }] } }],
        [{ value: { ok: true, url: 'https://app.test/panel', title: 'Panel', text: 'Updated at 2026-12-10 14:22:00 (100ms) id=123456789', images: [{ url: `/api/files/after-${i}.jpg` }] } }],
      ).action,
      'ok',
    );
  }
  const blindBreak = blindDog.observe(
    [{ name: 'browser_act', arguments: { steps: [{ op: 'click', id: 7 }] } }],
    [{ value: { ok: true, url: 'https://app.test/panel', title: 'Panel', text: 'Updated at 2026-12-10 14:22:30 (110ms) id=123456780', images: [{ url: '/api/files/after-8.jpg' }] } }],
  );
  assert.equal(blindBreak.action, 'break', 'default browser_agent must break 8 turns after nudge');

  // 2. Cross-locale revisits of the exact same URL + novel browser_eval / browser_download / browser_debug / ui_capture_element / ui_sample_pixels / ui_spec_check count as milestones.
  const mileDog = createProgressWatchdog({ role: 'browser_agent', nudgeAfter: 3, breakAfterNudge: 2 });
  assert.equal(
    mileDog.observe(
      [{ name: 'browser_tabs', arguments: { action: 'goto', url: 'https://app.test/dashboard' } }],
      [{ value: { url: 'https://app.test/dashboard', title: 'Dashboard', lang: 'en', text: 'Revenue Overview Active Users' } }],
    ).action,
    'ok',
  );
  // Same URL revisited in Chinese & Japanese locales -> both count as milestones (noProgressTurns stays 0)
  assert.equal(
    mileDog.observe(
      [{ name: 'browser_view', arguments: { tab: 'C1' } }],
      [{ value: { url: 'https://app.test/dashboard', title: '数据看板', lang: 'zh-CN', text: '营收概览 活跃用户' } }],
    ).action,
    'ok',
  );
  assert.equal(mileDog.stats().noProgressTurns, 0);
  assert.equal(
    mileDog.observe(
      [{ name: 'browser_view', arguments: { tab: 'C1' } }],
      [{ value: { url: 'https://app.test/dashboard', title: 'Dashboard', lang: 'ja', text: '売上概要 アクティブユーザー' } }],
    ).action,
    'ok',
  );
  assert.equal(mileDog.stats().noProgressTurns, 0);

  // Novel browser_eval, browser_download, browser_debug, ui_capture_element, ui_sample_pixels, ui_spec_check
  const milestoneCalls: Array<[any, any]> = [
    [{ name: 'browser_eval', arguments: { code: 'document.querySelectorAll("tr").length' } }, { value: { ok: true, value: 42 } }],
    [{ name: 'browser_download', arguments: { url: 'https://app.test/export.xlsx' } }, { value: { downloadId: 'dl-1', savedPath: '/tmp/export.xlsx' } }],
    [{ name: 'browser_debug', arguments: { kind: 'network', tab: 'C1' } }, { value: { network: [{ url: '/api/v1/stats', status: 500 }] } }],
    [{ name: 'ui_capture_element', arguments: { selector: '.chart' } }, { value: { pageUrl: 'https://app.test/dashboard', url: '/api/files/cap-1.png', selector: '.chart', pixelWidth: 800, pixelHeight: 400 } }],
    [{ name: 'ui_sample_pixels', arguments: { selector: '.chart' } }, { value: { pageUrl: 'https://app.test/dashboard', selector: '.chart', points: [{ x: 10, y: 10, hex: '#112233' }] } }],
    [{ name: 'ui_spec_check', arguments: { mode: 'assert' } }, { value: { mode: 'assert', summary: { passed: 4, failed: 0, blocked: 0, total: 4 } } }],
  ];
  for (const [c, o] of milestoneCalls) {
    assert.equal(mileDog.observe([c], [o]).action, 'ok');
    assert.equal(mileDog.stats().noProgressTurns, 0, `${c.name} must count as a milestone`);
  }
  assert.equal(mileDog.stats().milestoneRate, 1);

  // 3. Post-edit revisit of the same URL in ui_polish_agent counts as a milestone after edit bumps mutationEpoch.
  const uiDog = createProgressWatchdog({ role: 'ui_polish_agent', nudgeAfter: 3, breakAfterNudge: 2 });
  assert.equal(
    uiDog.observe(
      [{ name: 'browser_view', arguments: { tab: 'C1' } }],
      [{ value: { url: 'https://app.test/card', title: 'Card', text: 'Card Heading' } }],
    ).action,
    'ok',
  );
  // Repeating identical view before any edit does not count as progress
  assert.equal(
    uiDog.observe(
      [{ name: 'browser_view', arguments: { tab: 'C1' } }],
      [{ value: { url: 'https://app.test/card', title: 'Card', text: 'Card Heading' } }],
    ).action,
    'ok',
  );
  assert.equal(uiDog.stats().noProgressTurns, 1);
  // Edit file -> bumps mutationEpoch
  assert.equal(
    uiDog.observe(
      [{ name: 'edit', arguments: { path: '/repo/card.scss', edits: [{ oldText: '1px', newText: '2px' }] } }],
      [{ value: { path: '/repo/card.scss', diff: '+2px' } }],
    ).action,
    'ok',
  );
  // Re-visit same URL after edit -> counts as a fresh milestone!
  assert.equal(
    uiDog.observe(
      [{ name: 'browser_view', arguments: { tab: 'C1' } }],
      [{ value: { url: 'https://app.test/card', title: 'Card', text: 'Card Heading' } }],
    ).action,
    'ok',
  );
  assert.equal(uiDog.stats().noProgressTurns, 0);
});

test('createProgressWatchdog Layer 2/3: unlimited healthy auto-extension, low-cache floor, stagnant-token & low-rate stalls, and snapshot/restore', () => {
  // 1. Unlimited healthy auto-extension (maxExtensions: 0) extends across multiple duration & effective-token boundaries, evaluating budget AFTER recording progress.
  let now = 1_000_000;
  const healthyDog = createProgressWatchdog({
    role: 'code_agent',
    checkpointDurationMs: 20 * 60_000,
    checkpointEffectiveTokens: 1_500_000,
    uncachedCheckpointTokens: 3_500_000,
    extendDurationMs: 10 * 60_000,
    extendEffectiveTokens: 1_000_000,
    maxExtensions: 0,
    now: () => now,
  });

  // Turn 1 hits budget immediately ON a milestone turn -> because budget is evaluated AFTER progress, Turn 1 is healthy and EXTENDS instead of checkpointing!
  now += 20 * 60_000;
  const ext1 = healthyDog.observe(
    [{ name: 'edit', arguments: { path: '/repo/m1.ts', edits: [{ oldText: 'a', newText: 'b' }] } }],
    [{ value: { path: '/repo/m1.ts', diff: '+b' } }],
    { usage: { input: 100_000, output: 20_000, cacheRead: 1_000_000, cacheWrite: 50_000 } }, // effective = 270k, cacheRead ratio > 10%
  );
  assert.equal(ext1.action, 'extend');
  if (ext1.action === 'extend') {
    assert.equal(ext1.trigger, 'duration');
    assert.equal(ext1.extensionsUsed, 1);
    assert.equal(ext1.nextDurationMs, 30 * 60_000);
    assert.equal(ext1.nextEffectiveTokens, 2_500_000);
    assert.equal(ext1.effectiveTokens, 270_000);
  }

  // Snapshot and restore into a brand-new watchdog instance; verify 2nd & 3rd extensions succeed seamlessly (unlimited).
  const restoredDog = createProgressWatchdog({
    role: 'code_agent',
    checkpointDurationMs: 20 * 60_000,
    checkpointEffectiveTokens: 1_500_000,
    uncachedCheckpointTokens: 3_500_000,
    extendDurationMs: 10 * 60_000,
    extendEffectiveTokens: 1_000_000,
    maxExtensions: 0,
    now: () => now,
    initialSnapshot: healthyDog.snapshot(),
  });
  assert.equal(restoredDog.stats().extensionsUsed, 1);
  assert.equal(restoredDog.stats().effectiveTokens, 270_000);

  // Trigger token extension (2.5M effective reached with >10% cacheRead)
  restoredDog.recordUsage({ input: 1_800_000, output: 100_000, cacheRead: 4_000_000, cacheWrite: 0 }); // +2.3M effective -> total 2.57M
  const ext2 = restoredDog.observe(
    [{ name: 'edit', arguments: { path: '/repo/m2.ts', edits: [{ oldText: 'a', newText: 'c' }] } }],
    [{ value: { path: '/repo/m2.ts', diff: '+c' } }],
  );
  assert.equal(ext2.action, 'extend');
  if (ext2.action === 'extend') {
    assert.equal(ext2.trigger, 'tokens');
    assert.equal(ext2.extensionsUsed, 2);
    assert.equal(ext2.nextEffectiveTokens, 3_570_000);
  }

  now += 20 * 60_000; // elapsed = 40m >= 40m
  const ext3 = restoredDog.observe(
    [{ name: 'edit', arguments: { path: '/repo/m3.ts', edits: [{ oldText: 'a', newText: 'd' }] } }],
    [{ value: { path: '/repo/m3.ts', diff: '+d' } }],
  );
  assert.equal(ext3.action, 'extend');
  if (ext3.action === 'extend') {
    assert.equal(ext3.extensionsUsed, 3);
  }

  // 2. Explicit positive maxExtensions cap is respected (1 extension, then checkpoint on 2nd crossing).
  let nowCap = 5_000_000;
  const cappedDog = createProgressWatchdog({
    role: 'code_agent',
    checkpointDurationMs: 10 * 60_000,
    checkpointEffectiveTokens: 0,
    extendDurationMs: 5 * 60_000,
    maxExtensions: 1,
    now: () => nowCap,
  });
  nowCap += 10 * 60_000;
  assert.equal(
    cappedDog.observe(
      [{ name: 'edit', arguments: { path: '/repo/c1.ts', edits: [{ oldText: '1', newText: '2' }] } }],
      [{ value: { path: '/repo/c1.ts', diff: '+2' } }],
    ).action,
    'extend',
  );
  nowCap += 5 * 60_000;
  const capHit = cappedDog.observe(
    [{ name: 'edit', arguments: { path: '/repo/c2.ts', edits: [{ oldText: '1', newText: '3' }] } }],
    [{ value: { path: '/repo/c2.ts', diff: '+3' } }],
  );
  assert.equal(capHit.action, 'checkpoint');
  if (capHit.action === 'checkpoint') {
    assert.equal(capHit.trigger, 'duration');
    assert.equal(capHit.extensionsUsed, 1);
  }

  // 3. Unhealthy run (noProgressTurns > 2) checkpoints instead of extending even when maxExtensions=0.
  let nowUnhealthy = 8_000_000;
  const unhealthyDog = createProgressWatchdog({
    role: 'browser_agent',
    checkpointDurationMs: 10 * 60_000,
    checkpointEffectiveTokens: 0,
    extendDurationMs: 5 * 60_000,
    maxExtensions: 0,
    now: () => nowUnhealthy,
  });
  unhealthyDog.observe(
    [{ name: 'browser_tabs', arguments: { action: 'goto', url: 'https://a.test/1' } }],
    [{ value: { url: 'https://a.test/1', title: 'A', text: 'hello' } }],
  );
  for (let i = 0; i < 3; i++) {
    unhealthyDog.observe(
      [{ name: 'browser_view', arguments: { tab: 'C1' } }],
      [{ value: { url: 'https://a.test/1', title: 'A', text: 'hello' } }],
    );
  }
  nowUnhealthy += 10 * 60_000;
  const unhealthyHit = unhealthyDog.observe(
    [{ name: 'browser_view', arguments: { tab: 'C1' } }],
    [{ value: { url: 'https://a.test/1', title: 'A', text: 'hello' } }],
  );
  assert.equal(unhealthyHit.action, 'checkpoint');

  // 4. Low-cache floor: when cacheRead/rawTotal < 0.10, effective token threshold rises to uncachedCheckpointTokens (3.5M).
  const lowCacheDog = createProgressWatchdog({
    role: 'code_agent',
    checkpointDurationMs: 0,
    checkpointEffectiveTokens: 1_500_000,
    uncachedCheckpointTokens: 3_500_000,
    extendEffectiveTokens: 1_000_000,
    maxExtensions: 0,
  });
  lowCacheDog.recordUsage({ input: 2_000_000, output: 100_000, cacheRead: 0 }); // 2.1M > 1.5M, but < 3.5M low-cache floor!
  assert.equal(
    lowCacheDog.observe(
      [{ name: 'edit', arguments: { path: '/repo/lc1.ts', edits: [{ oldText: 'a', newText: 'b' }] } }],
      [{ value: { path: '/repo/lc1.ts', diff: '+b' } }],
    ).action,
    'ok',
  );
  lowCacheDog.recordUsage({ input: 1_400_000, output: 100_000, cacheRead: 0 }); // 3.6M >= 3.5M floor -> extends to 4.6M!
  const lcExt = lowCacheDog.observe(
    [{ name: 'edit', arguments: { path: '/repo/lc2.ts', edits: [{ oldText: 'a', newText: 'c' }] } }],
    [{ value: { path: '/repo/lc2.ts', diff: '+c' } }],
  );
  assert.equal(lcExt.action, 'extend');
  if (lcExt.action === 'extend') {
    assert.equal(lcExt.trigger, 'tokens');
    assert.equal(lcExt.nextEffectiveTokens, 4_600_000);
  }

  // 5. Stagnant effective-token stall trigger: >= 250K effective tokens with 0 milestones emits 1 nudge, then breaks after +120K effective tokens (or 8 turns) without milestone.
  const stagDog = createProgressWatchdog({
    role: 'browser_agent',
    checkpointDurationMs: 0,
    checkpointEffectiveTokens: 0,
    stagnantEffectiveTokens: 250_000,
  });
  stagDog.observe(
    [{ name: 'browser_tabs', arguments: { action: 'goto', url: 'https://s.test/p' } }],
    [{ value: { url: 'https://s.test/p', title: 'P', text: 'same' } }],
  );
  const stagNudge = stagDog.observe(
    [{ name: 'browser_view', arguments: { tab: 'C1' } }],
    [{ value: { url: 'https://s.test/p', title: 'P', text: 'same' } }],
    { usage: { input: 240_000, output: 20_000, cacheRead: 0 } }, // 260K stagnant effective -> nudge
  );
  assert.equal(stagNudge.action, 'nudge');
  assert.equal(stagDog.stats().stagnantEffectiveTokens, 260_000);
  const stagBreak = stagDog.observe(
    [{ name: 'browser_view', arguments: { tab: 'C1' } }],
    [{ value: { url: 'https://s.test/p', title: 'P', text: 'same' } }],
    { usage: { input: 110_000, output: 15_000, cacheRead: 0 } }, // +125K >= 120K with 0 milestones -> break!
  );
  assert.equal(stagBreak.action, 'break');

  // 6. Low 20-turn milestoneRate (< 0.15) nudges even when milestones reset noProgressTurns, then breaks after 8 non-milestone turns.
  const rateDog = createProgressWatchdog({
    role: 'browser_agent',
    checkpointDurationMs: 0,
    checkpointEffectiveTokens: 0,
    stagnantEffectiveTokens: 0,
    nudgeAfter: 15,
    breakAfterNudge: 10,
    minStallMilestoneRate: 0.15,
  });
  // 2 milestones (turns 1 & 11) + 18 non-milestone turns -> rate = 2/20 = 0.10 < 0.15 on turn 20 -> nudge!
  for (let t = 1; t <= 20; t++) {
    const isMilestone = t === 1 || t === 11;
    const verdict = rateDog.observe(
      [{ name: 'browser_view', arguments: { tab: 'C1' } }],
      [{ value: { url: isMilestone ? `https://r.test/${t}` : 'https://r.test/1', title: 'R', text: isMilestone ? `fresh-${t}` : 'fresh-1' } }],
    );
    if (t < 20) assert.equal(verdict.action, 'ok', `turn ${t} should be ok`);
    else assert.equal(verdict.action, 'nudge', 'turn 20 with 10% milestone rate must nudge');
  }
  for (let t = 1; t <= 7; t++) {
    assert.equal(
      rateDog.observe(
        [{ name: 'browser_view', arguments: { tab: 'C1' } }],
        [{ value: { url: 'https://r.test/1', title: 'R', text: 'fresh-1' } }],
      ).action,
      'ok',
    );
  }
  const rateBreak = rateDog.observe(
    [{ name: 'browser_view', arguments: { tab: 'C1' } }],
    [{ value: { url: 'https://r.test/1', title: 'R', text: 'fresh-1' } }],
  );
  assert.equal(rateBreak.action, 'break', '8 non-milestone turns after low-rate nudge must break');

  // 7. Browser same-URL jitter (altering textTail/elements while coarseBrowserStateSig is unchanged) counts only as weakProgress:
  // resets noProgressTurns but does NOT inflate milestoneRate, DOES accumulate stagnantEffectiveTokens, and cannot infinitely extend under maxExtensions: 0.
  let jitterNow = 10_000_000;
  const jitterDog = createProgressWatchdog({
    role: 'browser_agent',
    checkpointDurationMs: 10 * 60_000,
    checkpointEffectiveTokens: 0,
    extendDurationMs: 5 * 60_000,
    maxExtensions: 0,
    stagnantEffectiveTokens: 250_000,
    now: () => jitterNow,
  });
  const stableHeader = 'Dashboard Navigation Overview Settings Analytics Reports Metrics Summary Header '.repeat(2);
  assert.equal(
    jitterDog.observe(
      [{ name: 'browser_tabs', arguments: { action: 'goto', url: 'https://app.test/spa' } }],
      [{ value: { url: 'https://app.test/spa', title: 'SPA', text: `${stableHeader} tail-0`, elements: 'btn-0' } }],
    ).action,
    'ok',
  );
  // 4 jitter turns on same URL/header/title with changing textTail & elements + 70K effective tokens each -> 280K stagnant -> nudge!
  let jitterNudge: any;
  for (let i = 1; i <= 4; i++) {
    jitterNudge = jitterDog.observe(
      [{ name: 'browser_act', arguments: { steps: [{ op: 'click', id: i }] } }],
      [{ value: { url: 'https://app.test/spa', title: 'SPA', text: `${stableHeader} dropdown-item-${i}`, elements: `opt-${i}` } }],
      { usage: { input: 70_000, output: 0, cacheRead: 0 } },
    );
  }
  assert.equal(jitterDog.stats().noProgressTurns, 0, 'weakProgress keeps noProgressTurns at 0');
  assert.equal(jitterDog.stats().stagnantEffectiveTokens, 280_000, 'weakProgress must NOT reset stagnantEffectiveTokens');
  assert.equal(jitterNudge.action, 'nudge', 'jitter loop must stall-nudge on stagnant effective tokens');
  // Budget hit while jittering must checkpoint, NOT extend!
  jitterNow += 10 * 60_000;
  const jitterCkpt = jitterDog.observe(
    [{ name: 'browser_act', arguments: { steps: [{ op: 'click', id: 9 }] } }],
    [{ value: { url: 'https://app.test/spa', title: 'SPA', text: `${stableHeader} dropdown-item-9`, elements: 'opt-9' } }],
    { usage: { input: 10_000, output: 0, cacheRead: 0 } },
  );
  assert.equal(jitterCkpt.action, 'checkpoint', 'jitter loop must checkpoint rather than auto-extending');

  // 8. Writable code_agent legitimate novel file reads on an uncached provider (~60K/turn) must NOT falsely stall/break before readOnlyNudgeAfter.
  const exploreDog = createProgressWatchdog({
    role: 'code_agent',
    readOnly: false,
    readOnlyNudgeAfter: 12,
    checkpointDurationMs: 0,
    checkpointEffectiveTokens: 0,
    stagnantEffectiveTokens: 250_000,
  });
  for (let i = 0; i < 10; i++) {
    const v = exploreDog.observe(
      [{ name: 'read', arguments: { path: `/repo/src/mod${i}.ts`, offset: 1, limit: 100 } }],
      [{ value: { path: `/repo/src/mod${i}.ts` } }],
      { usage: { input: 60_000, output: 1_000, cacheRead: 0 } }, // 610K total across 10 legitimate reads
    );
    assert.equal(v.action, 'ok', `legitimate read ${i + 1} (< readOnlyNudgeAfter) must not break on uncached stagnant cap`);
  }
  assert.equal(exploreDog.stats().stagnantEffectiveTokens, 0);
  // Zero-discovery repeated read of same file/offset immediately accumulates stagnant tokens and nudges!
  let spinVerdict: any;
  for (let i = 0; i < 5; i++) {
    spinVerdict = exploreDog.observe(
      [{ name: 'read', arguments: { path: '/repo/src/mod0.ts', offset: 1, limit: 100 } }],
      [{ value: { path: '/repo/src/mod0.ts' } }],
      { usage: { input: 60_000, output: 0, cacheRead: 0 } },
    );
  }
  assert.equal(spinVerdict.action, 'nudge', 'zero-discovery spinning must still trip stagnantEffectiveTokens');

  // 9. Single-turn leapfrog jump (> 1 extension step) advances next threshold past current + extendStep (no back-to-back double extension).
  let leapNow = 20_000_000;
  const leapDog = createProgressWatchdog({
    role: 'code_agent',
    checkpointDurationMs: 20 * 60_000,
    checkpointEffectiveTokens: 1_500_000,
    uncachedCheckpointTokens: 0,
    extendDurationMs: 10 * 60_000,
    extendEffectiveTokens: 1_000_000,
    maxExtensions: 0,
    now: () => leapNow,
  });
  leapNow += 35 * 60_000; // leaps 15m past 20m cap in a single slow turn!
  const leapDur = leapDog.observe(
    [{ name: 'edit', arguments: { path: '/repo/l1.ts', edits: [{ oldText: 'a', newText: 'b' }] } }],
    [{ value: { path: '/repo/l1.ts', diff: '+b' } }],
  );
  assert.equal(leapDur.action, 'extend');
  if (leapDur.action === 'extend') {
    assert.equal(leapDur.extensionsUsed, 1);
    assert.equal(leapDur.nextDurationMs, 45 * 60_000, 'duration must leap past elapsedMs + extendDurationMs');
  }
  leapNow += 1 * 60_000; // 36m < 45m -> MUST be ok, not a double-extension!
  assert.equal(
    leapDog.observe(
      [{ name: 'edit', arguments: { path: '/repo/l2.ts', edits: [{ oldText: 'a', newText: 'c' }] } }],
      [{ value: { path: '/repo/l2.ts', diff: '+c' } }],
    ).action,
    'ok',
  );
  assert.equal(leapDog.stats().extensionsUsed, 1);

  // Token leapfrog (> 1 extend step in single turn)
  leapDog.recordUsage({ input: 4_200_000, output: 0, cacheRead: 0 }); // jumps far past 2.5M
  const leapTok = leapDog.observe(
    [{ name: 'edit', arguments: { path: '/repo/l3.ts', edits: [{ oldText: 'a', newText: 'd' }] } }],
    [{ value: { path: '/repo/l3.ts', diff: '+d' } }],
  );
  assert.equal(leapTok.action, 'extend');
  if (leapTok.action === 'extend') {
    assert.equal(leapTok.extensionsUsed, 2);
    assert.equal(leapTok.nextEffectiveTokens, 5_200_000, 'tokens must leap past effectiveTokens + extendEffectiveTokens');
  }
  leapDog.recordUsage({ input: 100_000, output: 0, cacheRead: 0 }); // 4.3M < 5.2M -> ok, no double extension!
  assert.equal(
    leapDog.observe(
      [{ name: 'edit', arguments: { path: '/repo/l4.ts', edits: [{ oldText: 'a', newText: 'e' }] } }],
      [{ value: { path: '/repo/l4.ts', diff: '+e' } }],
    ).action,
    'ok',
  );
  assert.equal(leapDog.stats().extensionsUsed, 2);
});

test("async code evidence only credits checks of the current edit, including polled jobs", () => {
  const rows: any[] = [];
  function tool(name: string, args: object, value: object) {
    const id = String(rows.length);
    rows.push({ role: "assistant", calls: [{ id, name, arguments: args }] },
      { role: "tool", callId: id, name, text: JSON.stringify(value) });
  }
  const passes = () => (extractPhaseEvidence("code_agent", rows, undefined, true).evidence as any).passedChecks;
  const check = { command: "npm test" };
  tool("bash", check, { exitCode: 0 });
  tool("bash", check, { running: true, jobId: 5 });
  tool("edit", { path: "/repo/app.ts" }, { bytes: 1 });
  tool("bash_poll", { job_id: 5 }, { exitCode: 0 });
  assert.equal(passes(), 0);
  tool("bash", check, { exitCode: 0 });
  assert.equal(passes(), 1);
  tool("bash", check, { exitCode: 1 });
  assert.equal(passes(), 0);
  tool("bash", check, { exitCode: 0 });
  tool("write", { path: "/repo/other.ts" }, { bytes: 3 });
  assert.deepEqual(buildCodeCheckpointLedger(rows, undefined, true).passedChecks, []);
  assert.equal(passes(), 0);
});
