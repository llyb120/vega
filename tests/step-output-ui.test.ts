import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import vue from "@vitejs/plugin-vue";
import { createServer } from "vite";

const execFile = promisify(execFileCallback);

test("聊天产物卡跳到对应任务，历史产物和任务详情只在展开时渲染正文", { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 45000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-step-ui-")), profile = await mkdtemp(join(tmpdir(), "vega-step-profile-"));
  const root = process.cwd();
  let done = false, release: (() => void) | undefined;
  const server = await createServer({
    configFile: false, root: dir, cacheDir: join(dir, "vite-cache"), logLevel: "error",
    plugins: [vue(), { name: "wait-for-fixture", configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === "/__hold") {
          const finish = () => { res.setHeader("Content-Type", "image/gif"); res.end(Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64")); };
          if (done) finish(); else release = finish;
        } else if (req.url === "/__done") { done = true; release?.(); res.end("ok"); }
        else next();
      });
    } }],
    resolve: { alias: {
      vue: resolve(root, "node_modules/vue/dist/vue.runtime.esm-bundler.js"),
      "@chat": resolve(root, "web/src/ChatMessage.vue"),
      "@step": resolve(root, "web/src/StepOutput.vue"),
      "@detail": resolve(root, "web/src/TaskDetail.vue"),
      "@employee": resolve(root, "web/src/EmployeeChat.vue"),
      "@group": resolve(root, "web/src/GroupChat.vue"),
      "@cache": resolve(root, "web/src/chat-cache.js"),
      "@stepSummary": resolve(root, "shared/step-output.js"),
    } },
    server: { host: "127.0.0.1", port: 0, fs: { allow: [root, dir] } },
  });
  try {
    await writeFile(join(dir, "index.html"), `<div id="app"></div><pre id="result">pending</pre><img src="/__hold" hidden><script>addEventListener("error", e => { document.querySelector("#result").textContent = JSON.stringify({ error: e.error?.stack || e.message || e.target?.src || "script error" }); void fetch('/__done'); }, true); addEventListener("unhandledrejection", e => { document.querySelector("#result").textContent = JSON.stringify({ error: String(e.reason?.stack || e.reason) }); void fetch('/__done'); });</script><script type="module" src="/fixture.js"></script>`);
    await writeFile(join(dir, "Fixture.vue"), `<script setup vapor>
import { ref } from "vue";
import ChatMessage from "@chat";
import StepOutput from "@step";
import TaskDetail from "@detail";
const canvas = document.createElement('canvas');
canvas.width = 800;
canvas.height = 400;
const url = canvas.toDataURL();
const illustrated = ref({ id: 'illustrated', status: 'done', text: '原型', result: '![图表](' + url + ')',
  deliverableFiles: [{ name: '原型图.png', url, mime: 'image/png' }] });
function saveRegions(action, review) {
  window.regions = JSON.parse(JSON.stringify(review.notes));
  illustrated.value.artifactReviews = [{ target: -1, notes: window.regions, version: 1 }];
  return { ok: true };
}
const reviewed = { id: 'r', status: 'done', text: '评审', result: '重复**内容**，重复**内容**', stepOutputs: [{ step: 1, label: '草稿', text: '初稿' }] };
function annotate(action, review) {
  window.annotation = { action, review };
  reviewed.artifactReviews = [{ target: review.target, notes: review.notes, version: review.version + 1 }];
  return review.mode === 'save' ? { ok: true } : { id: 'child' };
}
const receipt = { role: 'assistant', text: '报告摘要', delivery: true, tasks: [{ id: 'r', status: 'done' }] };
async function reportApi(path, method, body) {
  if (method !== 'POST') {
    if (path !== '/employees/worker/tasks/r' && path !== '/groups/fixture/tasks/worker/r') throw Error(path);
    return { ...reviewed, canControl: !path.startsWith('/groups/') };
  }
  if (path !== '/employees/worker/control' || body.id !== 'r') throw Error(path);
  return annotate(body.action, body.review);
}
import EmployeeChat from "@employee";
import GroupChat from "@group";
import { stepSummary } from "@stepSummary";
const clicked = ref([]), requests = ref([]), selectedTask = ref(null);
const output = { step: 1, label: "设计结果", explicitLabel: true, at: 100, text: "ONLY_IN_ARTIFACT " + "报告正文 ".repeat(200) };
const outputV2 = { step: 1, label: "设计结果", explicitLabel: true, at: 101, text: "ONLY_IN_ARTIFACT 第二版 " + "报告正文 ".repeat(200) };
const message = (id, out = output, idx = 0) => ({ role: "assistant", text: "已生成", stepOutput: { ...out, index: idx }, tasks: [{ id, title: "工作", status: "running" }] });
const legacy = { role: "assistant", text: "**步骤产物（任务未完成）**\\n\\n旧报告\\n\\nONLY_IN_ARTIFACT 旧正文", stepOutput: true, tasks: [{ id: "old", title: "旧任务" }] };
const groupMessage = { ...message('group-task', output, 0), seq: 1, author: { kind: 'employee', id: 'worker', name: '热心市民小周' } };
const groupDeleted = { ...message('removed', output, 0), seq: 2, author: groupMessage.author };
const groupLegacy = { ...legacy, seq: 3, author: groupMessage.author };
const compact = (row) => stepSummary(row);
const repeated = (row, start) => [
  compact({ ...row, seq: start, text: '核对进度 ' + start, stepOutput: { ...output, index: 0 } }),
  compact({ ...row, seq: start + 1, text: '核对进度 ' + (start + 1), stepOutput: { ...outputV2, index: 1 } }),
];
const compactLegacy = stepSummary({ ...groupLegacy, seq: 3 });
const task = { id: 'group-task', text: '工作', status: 'running', createdAt: Date.now(), stepOutputs: [output, outputV2], canControl: false };
const group = { name: '测试群', users: [{ id: 'viewer', name: '成员' }], employees: [{ id: 'worker', name: '热心市民小周', mine: false }], running: [] };
async function api(path) {
  requests.value.push(path);
  if (path.startsWith('/employees/worker/chat')) {
    const messages = path.includes('before=3') ? [{ ...message('removed'), seq: 2 }] : [compact({ ...message('private'), seq: 1 }), compact({ ...message('removed'), seq: 2 }), ...repeated(message('private'), 3)];
    return { session: { id: 'chat' }, messages, hasMore: false };
  }
  if (path.startsWith('/groups/fixture/messages')) {
    const messages = path.includes('before=3') ? [groupDeleted] : path.includes('before=4') ? [groupLegacy] : path.includes('topicTaskId=') ? [compact(groupMessage), ...repeated(groupMessage, 4)] : [compact(groupMessage), compact(groupDeleted), compactLegacy, ...repeated(groupMessage, 4)];
    return { group, messages, taskStatus: { 'group-task': 'running', removed: 'deleted', old: 'deleted' } };
  }
  if (path === '/groups/fixture/tasks/worker/group-task') return task;
  if (path === '/groups/fixture/tasks?stepSummaries=1') return { members: [{ id: 'worker', name: '热心市民小周', mine: false, tasks: [{ ...task, stepOutputs: undefined }] }] };
  return {};
}
</script>
<template>
  <div id="private"><ChatMessage :message="message('private')" :tasks="[{ id: 'private', status: 'running' }]" :task-status="{ private: 'running' }" @task="clicked.push('private:' + $event)" /></div>
  <div id="group"><ChatMessage :message="message('group')" :task-status="{ group: 'running' }" @task="clicked.push('group:' + $event)" /></div>
  <div id="deleted"><ChatMessage :message="message('deleted')" :task-status="{ deleted: 'deleted' }" /></div>
  <div id="legacy"><ChatMessage :message="legacy" /></div>
  <div id="illustrated"><TaskDetail :task="illustrated" :act="saveRegions" employee-id="worker" /></div>
  <div id="review"><TaskDetail :task="reviewed" :act="annotate" employee-id="worker" @quote-task="clicked.push($event.intent)" @select-task="clicked.push($event)" /></div>
  <div id="receipt"><ChatMessage :message="receipt" employee-id="worker" :report-api="reportApi" @task="clicked.push($event)" /></div>
  <div id="guest"><ChatMessage :message="receipt" group-id="fixture" employee-id="worker" :report-api="reportApi" /></div>
  <div id="detail"><StepOutput :output="output" /></div>
  <div id="employee"><EmployeeChat :api="api" user-id="viewer" employee-id="worker" name="热心市民小周" :composer="{ text: '', attachments: [] }" :tasks="[{ id: 'private', status: 'running' }]" @task="clicked.push('employee:' + $event)" /></div>
  <div id="groupnav"><GroupChat :api="api" :user="{ id: 'viewer', role: 'operator' }" group-id="fixture" :my-employees="[]" :selected-task="selectedTask" @task-change="selectedTask = $event" /></div>
  <span id="clicked">{{ clicked.join('|') }}</span><span id="requests">{{ requests.join('|') }}</span>
</template>`);
    await writeFile(join(dir, "fixture.js"), `import { createVaporApp, nextTick } from "vue";
import { createChatCache, clearChatCache } from "@cache";
import Fixture from "./Fixture.vue";
const marker = "ONLY_IN_ARTIFACT";
const cache = createChatCache('old-cache-fixture', 'worker');
await cache.put('old-chat', [
  { seq: 1, role: 'assistant', text: '进度', stepOutput: { step: 1, label: '设计', text: marker } },
  { seq: 2, role: 'assistant', text: '**步骤产物（任务未完成）**\\n\\n旧报告\\n\\n' + marker, stepOutput: true }
], true);
const cached = await cache.read();
if (!cached) throw Error('IndexedDB cache was unavailable');
const cacheHasBody = JSON.stringify(cached).includes(marker);
await cache.put('old-chat', cached.messages, true);
const cachedAgain = await cache.read(), cacheLegacy = cachedAgain.messages[1].stepOutput.legacy === true;
await clearChatCache('old-cache-fixture');
// This fixture exercises the classic group chat and its task panel.
localStorage.setItem("vega:group-stage-mode:viewer", "classic");
createVaporApp(Fixture).mount("#app");
await nextTick();
const q = (selector) => document.querySelector(selector);
for (let i = 0; i < 80 && !(q('#employee .chat-step-output') && q('#groupnav .chat-step-output')); i++) await new Promise(resolve => setTimeout(resolve, 50));
const row = (view, seq) => q('#' + view + ' [data-message-seq="' + seq + '"]');
const keepsLatestCards = (view, seq) => row(view, seq)?.querySelector('.chat-bubble')?.textContent.includes('核对进度') &&
  !!row(view, seq).querySelector('.chat-step-output') && !row(view, seq).querySelector('.chat-task-link') &&
  !!row(view, seq + 1)?.querySelector('.chat-step-output') && !!row(view, seq + 1)?.querySelector('.chat-task-link');
const before = {
  privateRepeats: keepsLatestCards('employee', 3), groupRepeats: keepsLatestCards('groupnav', 4),
  privateLink: !!q("#private .chat-step-output"), groupLink: !!q("#group .chat-step-output"),
  privateBody: q("#private").textContent.includes(marker), groupBody: q("#group").textContent.includes(marker),
  privatePreview: !!q("#private .step-output-content"), privateExport: !!q("#private .step-output-export"),
  deletedFallback: !!q("#deleted .step-output-content"), legacyFallback: !!q("#legacy .step-output-content"),
  deletedBody: q("#deleted").textContent.includes(marker), legacyBody: q("#legacy").textContent.includes(marker),
  detailBody: q("#detail").textContent.includes(marker), detailExport: !!q("#detail .step-output-export button"),
  employeeLink: !!q("#employee .chat-step-output"), groupNavLink: !!q("#groupnav .chat-step-output"),
  fullRequestedBefore: q('#requests').textContent.includes('before=3') || q('#requests').textContent.includes('before=4'),
  privateOldBody: !!q('#employee [data-message-seq="2"]')?.textContent.includes(marker),
  groupOldBody: !!q('#groupnav [data-message-seq="2"]')?.textContent.includes(marker),
  groupLegacyBody: !!q('#groupnav [data-message-seq="3"]')?.textContent.includes(marker)
};
// Go through the actual preview, then simulate both directions on the measured image.
const picture = (selector) => q("#illustrated " + selector);
async function waitImage() {
  for (let i = 0; i < 100 && !picture(".sheet")?.style.width; i++) await new Promise(resolve => setTimeout(resolve, 20));
  if (!picture(".sheet")?.style.width) throw Error("图片编辑器未正确加载");
}
picture(".delivery-body img").click();
q(".vega-lightbox-annotate").click();
await waitImage();
const sheet = picture(".sheet");
// Synthetic pointer events have no native capture handle.
sheet.setPointerCapture = () => {};
const draw = async (start, end, type) => {
  const box = sheet.getBoundingClientRect();
  for (const [name, fraction] of [["pointerdown", start], ["pointermove", end], ["pointerup", end]]) {
    sheet.dispatchEvent(new PointerEvent(name, { bubbles: true, pointerId: 7, pointerType: type, isPrimary: true,
      clientX: box.left + box.width * fraction, clientY: box.top + box.height * fraction }));
  }
  await nextTick();
  const field = picture(".new-note textarea");
  if (!field || !picture(".sketch")) throw Error("图片未能框选");
  field.value = "修改此处 " + type;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  picture(".new-note .primary").click();
  await nextTick();
};
await draw(.75, .25, "mouse");
await draw(.1, .2, "touch");
picture(".review-actions button:not(.primary)").click();
await nextTick(); await nextTick();
const region = window.regions[0].region;
if (window.regions.length !== 2 || region.x !== 200 || region.y !== 100 || region.width !== 400 ||
  region.height !== 200 || window.regions[1].region.width !== 80 || region.imageWidth !== 800) throw Error("原图坐标错误");
picture(".result-export .annotate").click();
await nextTick();
picture(".excerpt").click();
await waitImage();
if (document.querySelectorAll("#illustrated .region").length !== 2 || picture(".region.active").style.left !== "25%") throw Error("旧选区未恢复");
picture("[aria-label=放大图片]").click();
await nextTick();
if (picture(".region.active").style.width !== "50%") throw Error("缩放后选区偏移");
picture("[aria-label=关闭批注]").click();
await nextTick();
picture(".image-annotate").click();
await waitImage();
if (picture(".sheet img").alt !== "原型图.png" || picture(".region")) throw Error("附件和正文中的图片选区混用");
picture("[aria-label=关闭批注]").click();
await nextTick();
q("#review .result-export .annotate").click();
await nextTick();
const para = q("#review .review-body p"), range = document.createRange();
range.setStart(para.childNodes[2], 1);
range.setEnd(para.lastChild.firstChild, 2);
getSelection().removeAllRanges();
getSelection().addRange(range);
document.dispatchEvent(new Event("selectionchange"));
await nextTick();
const note = q("#review .new-note textarea");
note.value = "只改第二处";
note.dispatchEvent(new Event("input", { bubbles: true }));
await nextTick();
q("#review .new-note .primary").click();
await nextTick();
if (!q("#review .review-actions").textContent.includes("仅保存批注") || q("#review .review-actions").textContent.includes("交还重新生成")) throw Error("报告操作错误");
q("#review .review-actions button:not(.primary)").click();
await nextTick(); await nextTick();
if (window.annotation?.action !== "annotate" || window.annotation.review.mode !== "save" ||
    window.annotation.review.notes[0].quote !== "重复内容" || window.annotation.review.notes[0].start !== 5 ||
    window.annotation.review.notes[0].comment !== "只改第二处" || q("#clicked").textContent || q("#review dialog")) throw Error("仅保存批注不应切换任务或引用到聊天");
q("#guest .annotate").click();
await nextTick(); await nextTick();
if (!q("#guest .note") || q("#guest .review-actions")) throw Error("群成员应只读");
q("#guest [aria-label=关闭批注]").click();
await nextTick();
q("#receipt .annotate").click();
await nextTick(); await nextTick();
if (q("#receipt .review-body")?.textContent !== "重复内容，重复内容" ||
    q("#receipt .note textarea")?.value !== "只改第二处") throw Error("聊天入口没有打开完整原文和最新批注");
q("#receipt .review-actions .primary").click();
await nextTick(); await nextTick();
if (window.annotation.review.mode !== "follow_up" || window.annotation.review.version !== 1 ||
    window.annotation.review.next !== "" || q("#clicked").textContent !== "child") throw Error("应直接基于批注创建并打开后续任务");
q("#receipt .annotate").click();
await nextTick(); await nextTick();
q("#receipt [aria-label=删除批注]").click();
await nextTick();
if (!q("#receipt .review-actions .primary").disabled) throw Error("清空批注后不能开任务");
q("#receipt .review-actions button:not(.primary)").click();
await nextTick(); await nextTick();
if (window.annotation.review.notes.length || window.annotation.review.mode !== "save" || q("#receipt dialog")) throw Error("清空批注未保存");
q("#review .step-output .annotate").click();
await nextTick();
if (q("#review .review-body")?.textContent !== "初稿" || !q("#review .review-actions").textContent.includes("交还重新生成")) throw Error("步骤批注定位错误");
q("#review [aria-label=关闭批注]").click();
await nextTick();
q("#private .chat-step-output")?.click(); q("#group .chat-step-output")?.click();
row('employee', 4)?.querySelector('.chat-step-output')?.click(); row('groupnav', 4)?.querySelector('.chat-step-output')?.click();
await nextTick();
for (let i = 0; i < 80 && !q('#groupnav .task-detail .version-entry[data-output-index="0"] .step-output.targeted'); i++) await new Promise(resolve => setTimeout(resolve, 50));
const groupTargetedFirst = Number(q('#groupnav .task-detail .step-output.targeted')?.closest('.version-entry')?.getAttribute('data-output-index'));
row('groupnav', 5)?.querySelector('.chat-step-output')?.click();
for (let i = 0; i < 80 && !q('#groupnav .task-detail .version-entry[data-output-index="1"] .step-output.targeted'); i++) await new Promise(resolve => setTimeout(resolve, 50));
const groupTargetedSecond = Number(q('#groupnav .task-detail .step-output.targeted')?.closest('.version-entry')?.getAttribute('data-output-index'));
const groupTask = q('#groupnav .task-detail')?.dataset.taskId || '';
const groupBodyBefore = !!q('#groupnav .task-detail')?.textContent.includes(marker);
q("#deleted summary")?.click(); q("#legacy summary")?.click(); q("#detail summary")?.click(); q("#groupnav .task-detail .step-toggle-body")?.click();
// The native details toggle is asynchronous. Check the expanded view before leaving the task.
for (let i = 0; i < 40 && !q("#groupnav .step-outputs")?.textContent.includes(marker); i++) await new Promise(resolve => setTimeout(resolve, 25));
const groupOpened = !!q("#groupnav .task-detail .step-outputs")?.textContent.includes(marker);
q('#groupnav .group-chat-tabs button')?.click();
await nextTick();
// Restoring the main history can finish after the tab's first DOM update.
for (let i = 0; i < 80 && !row('groupnav', 3)?.querySelector('.chat-step-output'); i++) await new Promise(resolve => setTimeout(resolve, 50));
q('#employee [data-message-seq="2"] .chat-step-output')?.click();
q('#groupnav [data-message-seq="2"] .chat-step-output')?.click();
q('#groupnav [data-message-seq="3"] .chat-step-output')?.click();
for (let i = 0; i < 80 && !(q('#employee [data-message-seq="2"] .step-output-content[open]') && q('#groupnav [data-message-seq="3"] .step-output-content[open]')); i++) await new Promise(resolve => setTimeout(resolve, 50));
await new Promise(resolve => setTimeout(resolve, 50)); await nextTick();
q("#detail .step-output-export button")?.click(); await nextTick();
document.querySelector("#result").textContent = JSON.stringify({ ...before, clicked: q("#clicked").textContent,
  deletedOpened: q("#deleted").textContent.includes(marker), legacyOpened: q("#legacy").textContent.includes(marker),
  detailOpened: q("#detail").textContent.includes(marker), exportFormats: q("#detail .step-output-menu")?.querySelectorAll("button").length,
  groupTask, groupBodyBefore, groupOpened, groupTargetedFirst, groupTargetedSecond,
  privateOldOpened: !!q('#employee [data-message-seq="2"]')?.textContent.includes(marker),
  groupOldOpened: !!q('#groupnav [data-message-seq="2"]')?.textContent.includes(marker),
  groupLegacyOpened: !!q('#groupnav [data-message-seq="3"]')?.textContent.includes(marker),
  fullRequests: (q('#requests').textContent.match(/before=[34]/g) || []).length, cacheHasBody, cacheLegacy });
await fetch('/__done');`);
    await server.listen();
    const address = server.httpServer!.address();
    assert(address && typeof address !== "string");
    const binary = process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
    const { stdout, stderr } = await execFile(binary, ["--headless=new", "--no-first-run", "--no-default-browser-check", "--no-sandbox", "--disable-gpu", "--user-data-dir=" + profile, "--dump-dom", `http://127.0.0.1:${address.port}/`], { encoding: "utf8", timeout: 30000, maxBuffer: 8 << 20, windowsHide: true });
    const body = stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
    assert(body && body !== "pending", `fixture did not finish: ${stdout}\n${stderr}`);
    const { privateRepeats, groupRepeats, ...result } = JSON.parse(body);
    assert.equal(privateRepeats, true, result.error || "private chat keeps only the latest repeated cards");
    assert.equal(groupRepeats, true, result.error || "group chat keeps only the latest repeated cards");
    assert.deepEqual(result, {
      privateLink: true, groupLink: true, privateBody: false, groupBody: false,
      privatePreview: false, privateExport: false, deletedFallback: true, legacyFallback: true,
      deletedBody: false, legacyBody: false, detailBody: false, detailExport: true, employeeLink: true, groupNavLink: true,
      fullRequestedBefore: false, privateOldBody: false, groupOldBody: false, groupLegacyBody: false,
      clicked: "child|private:private|group:group|employee:private", deletedOpened: true, legacyOpened: true, detailOpened: true, exportFormats: 5,
      groupTask: "group-task", groupBodyBefore: false, groupOpened: true, groupTargetedFirst: 0, groupTargetedSecond: 1,
      privateOldOpened: true, groupOldOpened: true, groupLegacyOpened: true, fullRequests: 3, cacheHasBody: false, cacheLegacy: true,
    });
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
