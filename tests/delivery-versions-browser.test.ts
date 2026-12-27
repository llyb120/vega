import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import vue from "@vitejs/plugin-vue";
import { build } from "vite";
import { browserFixtureResult } from "./browser-fixture-result";

const fixture = String.raw`
  import { createApp, h, nextTick, ref, vaporInteropPlugin } from "vue";
  import TaskDetail from "../web/src/TaskDetail.vue";
  import ArtifactStage from "../web/src/ArtifactStage.vue";
  import DeliveryVersions from "../web/src/DeliveryVersions.vue";
  import ChatMessage from "../web/src/ChatMessage.vue";
  import StepOutput from "../web/src/StepOutput.vue";
  import MessageText from "../web/src/MessageText.vue";
  import "../web/src/style.css";

  const host = document.getElementById("app");
  const result = window.parent.document.getElementById("result");
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const requests = [];
  const errors = [];
  const context = "样本标识 " + "abcdef1234567890".repeat(12);
  const bodies = {
    first: "核验结果：共一项通过。\n" + context,
    second: "核验结果：共两项通过。\n" + context,
    third: [
      "## 改动汇总",
      "",
      "详见 \x60src/app.ts\x60 与 [规范](https://example.com/spec) 和 [危险](javascript:alert(1))。",
      "",
      "- **第一项**：已验证",
      "- <script>window.__xss = 1</script><img src=x onerror=\"window.__xss=2\">",
      "",
      "| 文件 | 说明 |",
      "| --- | --- |",
      "| \x60a.ts\x60 | 新增表格渲染 |",
      "",
      "\x60\x60\x60js",
      "const ok = true;",
      "\x60\x60\x60"
    ].join("\n")
  };
  const task = {
    id: "t1", text: "核验样本", status: "done", createdAt: 1000,
    deliveryVersions: ["first", "second", "third"].map((id, i) => ({
      id, number: i + 1, at: 1000 + i, status: ["gaps", "unavailable", "final"][i], chars: bodies[id].length, revisionFamily:"fixture-main"
    }))
  };
  async function api(path, method = "GET") {
    requests.push(path);
    const match = /^\/employees\/e1\/tasks\/t1\/delivery-versions\/(first|second|third)$/.exec(path);
    check(method === "GET" && match, "Unexpected request " + method + " " + path);
    return { id: match[1], text: bodies[match[1]], ...(match[1] === "third" && { files: [{ name: "样本.txt", size: 42 }] }) };
  }
  function requested(ids) {
    const paths = ids.map(id => "/employees/e1/tasks/t1/delivery-versions/" + id).sort();
    check(JSON.stringify(requests.slice().sort()) === JSON.stringify(paths), "Requested " + JSON.stringify(requests));
  }
  async function settle() {
    await new Promise(resolve => setTimeout(resolve, 0));
    await nextTick();
    check(!errors.length, errors.join("\n"));
  }
  function tab(label) {
    return [...host.querySelectorAll("[role=tab]")].find(el => el.textContent.trim().startsWith(label));
  }
  function rows() {
    return [...host.querySelectorAll('[aria-label="交付版本"] li')];
  }
  function button(row, label) {
    const item = [...row.querySelectorAll("button")].find(el => el.textContent.trim() === label);
    check(item, "Missing button " + label);
    return item;
  }
  function fits(el) {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.left >= 0 && rect.right <= document.documentElement.clientWidth + 1 &&
      el.scrollWidth <= el.clientWidth + 1;
  }
  async function run() {
    const target = ref(null);
    const app = createApp({ render: () => h(TaskDetail, { task, employeeId: "e1", api, artifactTarget: target.value }) });
    app.use(vaporInteropPlugin);
    app.config.errorHandler = error => errors.push(String(error));
    app.mount(host);
    await settle();
    check(innerWidth === 390 && matchMedia("(max-width: 400px)").matches, "Expected a phone viewport, got " + innerWidth);
    check(tab("详情")?.getAttribute("aria-selected") === "true", "Missing task detail view");
    tab("产物").click();
    await settle();

    const versions = rows();
    check(versions.length === 3, "Expected all three version summaries");
    const [final, revision, draft] = versions;
    for (const [row, number, label, status] of [
      [final, "V3", "最终稿", ""], [revision, "V2", "修订稿", "复核未完成"], [draft, "V1", "初稿", "复核未通过"]
    ]) {
      check([number, label, status].every(value => row.textContent.includes(value)), "Incorrect version summary " + row.textContent);
      check(button(row, "查看正文").getAttribute("aria-expanded") === "false", "Body opens by default");
    }
    check(button(draft, "首版无上一版").disabled, "First version can compare against a nonexistent predecessor");
    requested([]);

    button(final, "查看正文").click();
    await settle();
    check(final.querySelector(".draft-preview h2")?.textContent === "改动汇总", "Preview did not render heading");
    check(final.querySelector(".draft-preview table tbody td code")?.textContent === "a.ts", "Preview did not render table");
    check(final.querySelector(".draft-preview .code-block pre code")?.textContent === "const ok = true;", "Preview did not render code block");
    check(final.querySelector(".draft-preview a[href='https://example.com/spec']")?.getAttribute("rel") === "noopener noreferrer", "Preview link missing safe attributes");
    check(!final.querySelector(".draft-preview a[href^='javascript:']") && !final.querySelector(".draft-preview script, .draft-preview img") && !window.__xss, "Preview allowed unsafe HTML or javascript link");
    check(button(final, "预览").getAttribute("aria-pressed") === "true" && button(final, "原文").getAttribute("aria-pressed") === "false", "Default mode should be preview");
    check([...final.querySelectorAll(".body-view-toggle, .body-view-toggle button")].every(fits), "View toggle overflows on mobile");
    button(final, "原文").click();
    await settle();
    check(final.querySelector("pre.draft-raw")?.textContent === bodies.third, "Wrong raw final body");
    check(button(final, "原文").getAttribute("aria-pressed") === "true", "Raw toggle not marked pressed");
    check(final.querySelector("a[download]")?.getAttribute("href") === "/api/employees/e1/tasks/t1/delivery-versions/third/files/0", "Wrong employee download route");
    requested(["third"]);
    button(revision, "与上一版对比").click();
    await settle();
    requested(["third", "second", "first"]);
    check(!final.querySelector(".draft-body"), "Another version remains expanded");
    check(!revision.querySelector(".body-view-toggle"), "View toggle should not appear in diff mode");
    check(revision.textContent.includes("V1 → V2") && revision.textContent.includes("新增 1 行") &&
      revision.textContent.includes("删去 1 行"), "Wrong comparison range or counts");
    const removed = revision.querySelector(".diff-line.remove"), added = revision.querySelector(".diff-line.add");
    check(removed?.querySelector(".changed")?.textContent === "一" && added?.querySelector(".changed")?.textContent === "两",
      "The Chinese edit was not highlighted inline");
    check(removed.querySelector(".line-text").textContent === bodies.first.split("\n")[0] &&
      added.querySelector(".line-text").textContent === bodies.second.split("\n")[0], "Missing unchanged text around the edit");
    check(revision.querySelector(".diff-line.equal .line-text")?.textContent === context, "Missing unchanged context line");
    check([...revision.querySelectorAll(".diff-body, .line-text, button")].every(fits), "Diff or controls overflow on mobile");
    button(revision, "收起对比").click();
    await settle();
    check(!host.querySelector(".diff-body"), "Diff did not collapse");
    button(final, "查看正文").click();
    await settle();
    check(final.querySelector("pre.draft-raw")?.textContent === bodies.third, "Per-version raw mode was not remembered");
    button(final, "预览").click();
    await settle();
    check(final.querySelector(".draft-preview h2")?.textContent === "改动汇总", "Switching back to preview failed");

    tab("详情").click();
    await settle();
    requests.length = 0;
    target.value = { taskId: task.id, view: "artifacts", versionId: "second" };
    await settle();
    check(tab("产物").getAttribute("aria-selected") === "true", "Target did not open artifacts");
    const selected = rows().filter(row => row.querySelector(".draft-body"));
    check(selected.length === 1 && selected[0].textContent.includes("V2") &&
      selected[0].querySelector(".draft-preview") &&
      selected[0].querySelector(".draft-body").textContent.includes("核验结果：共两项通过。"), "Target did not locate the specified revision");
    requested(["second"]);
    let preview, exported, filename;
    const submit = HTMLFormElement.prototype.submit, open=window.open;
    const create = URL.createObjectURL, click = HTMLAnchorElement.prototype.click;
    try {
      window.open=()=>({document:document.implementation.createHTMLDocument("preview"),close(){},closed:false});
      HTMLFormElement.prototype.submit = function() { preview = new FormData(this); };
      URL.createObjectURL = blob => { exported = blob; return "blob:fixture"; };
      HTMLAnchorElement.prototype.click = function() { filename = this.download; };
      button(selected[0], "HTML 预览").click();
      await settle();
      check(preview.get("taskId") === "t1" && preview.get("html").includes("共两项通过") &&
        !preview.get("html").includes("改动汇总") && preview.get("title").includes("复核未完成") && preview.get("title").includes("未验收"), "Preview used the wrong revision or lost its status");
      button(selected[0], "导出").click(); await settle();
      for (const fmt of ["HTML","PDF","DOCX","XLSX"]) check(fits(button(selected[0], fmt)), "Draft menu overflow " + fmt);
      button(selected[0], "HTML").click(); await settle();
      const html = await exported.text();
      check(filename.endsWith(".html") && filename.includes("V2") && html.includes("未验收") && html.includes("共两项通过") &&
        !html.includes("改动汇总"), "Draft HTML did not preserve version and body");
      requested(["second","second","second"]);
    } finally {
      window.open=open;HTMLFormElement.prototype.submit=submit; URL.createObjectURL=create; HTMLAnchorElement.prototype.click=click;
    }
    app.unmount();

    const initial = { ...task.deliveryVersions[0], status: "reviewing" };
    const active = ref({ ...task, status: "running", deliveryVersions: [initial] });
    const gaps = Array.from({ length:15 }, (_,i) => "待核实第 " + (i+1) + " 个项目");
    const liveApi = async path => ({...await api(path), ...(active.value.deliveryVersions[0].status === "gaps" && {missing:gaps,hostAcceptance:active.value.deliveryVersions[0].hostAcceptance})});
    const live = createApp({ render: () => h(TaskDetail, {task:active.value,employeeId:"e1",api:liveApi}) });
    live.use(vaporInteropPlugin);
    live.config.errorHandler = error => errors.push(String(error));
    live.mount(host);
    await settle();
    const panel = host.querySelector(".delivery-versions");
    check(panel?.textContent.includes("历史复核已停用") && panel.querySelector(".draft-preview")?.textContent.includes("共一项通过"), "Historic unfinished version and its exact report must remain readable");
    check(fits(button(panel,"HTML 预览")) && fits(button(panel,"导出")), "Historic draft controls missing or overflowing");
    check(panel.querySelector(".draft-actions").getAttribute("aria-label").includes("历史复核已停用"),"Historic unfinished review export must not claim current review");
    const hostAcceptance={kind:"host_gaps",semantic:"not_performed",factsVersion:1,scope:"unknown",requiredCount:0,
      counts:{observed:0,condition_met:0,unknown:1,failed:0,pending:0,waived:0},facts:[],omittedCount:0,digest:"exact-held-version"};
    active.value = { ...active.value, deliveryVersions:[{...initial,status:"gaps",hostAcceptance}] };
    await settle();
    check(host.querySelectorAll(".review-gaps li").length === gaps.length, "Missing review gaps after live status change");
    check(host.querySelector(".draft-preview")?.textContent.includes("共一项通过"), "Lost report on refusal");
    const held=host.querySelector(".delivery-versions");
    check(held.querySelector(".draft-actions").getAttribute("aria-label").includes("宿主核验有缺口") && held.querySelector(".draft-actions").getAttribute("aria-label").includes("未进行语义复核"),"Host gap action missing honest status");
    let heldPreview,heldExport,heldFilename;
    const submitHeld=HTMLFormElement.prototype.submit,createHeld=URL.createObjectURL,clickHeld=HTMLAnchorElement.prototype.click,openHeld=window.open;
    try {
      window.open=()=>({document:document.implementation.createHTMLDocument("preview"),close(){},closed:false});
      HTMLFormElement.prototype.submit=function(){heldPreview=new FormData(this)};
      URL.createObjectURL=blob=>{heldExport=blob;return "blob:held"};
      HTMLAnchorElement.prototype.click=function(){heldFilename=this.download};
      button(held,"HTML 预览").click();await settle();
      const label=heldPreview.get("title");
      check(label.includes("宿主核验有缺口") && label.includes("未进行语义复核") && !label.includes("复核中") && !label.includes("待补证") && heldPreview.get("html").includes("共一项通过") && !heldPreview.get("html").includes("共两项通过"),"Held exact host preview mislabeled or wrong version");
      button(held,"导出").click();await settle();button(held,"HTML").click();await settle();
      check(heldFilename.includes("宿主核验有缺口") && (await heldExport.text()).includes("共一项通过"),"Held same-version HTML export lost host status or original report");
    } finally {window.open=openHeld;HTMLFormElement.prototype.submit=submitHeld;URL.createObjectURL=createHeld;HTMLAnchorElement.prototype.click=clickHeld;}
    live.unmount();
  }
  async function checkAttachments() {
    const groupId = "评审/一", employeeId = "员工/二", taskId = "任务/三";
    const base = "/groups/" + encodeURIComponent(groupId) + "/tasks/" + encodeURIComponent(employeeId) + "/" + encodeURIComponent(taskId) + "/delivery-versions/";
    const snapshot = [
      { id: "prev", status: "preview", text: "已核实的摘要" },
      { id: "proposal", status: "draft", text: "待交付正文" },
      { id: "review/3", status: "unverified", text: "未经复核的历史正文" }
    ];
    const files = [{ name: "表格 & 修订.csv", size: 1204 }, { name: "样本 <img>.png", size: 72 }];
    const calls = [];
    let denied, hold, release;
    async function groupApi(path, method) {
      const version = snapshot.find(v => path === base + encodeURIComponent(v.id));
      check(method === "GET" && version, "Bad group request " + path);
      calls.push(version.id);
      if (version.id === denied) throw Error("已撤销访问");
      if (version.id === hold) await new Promise(resolve => { release = resolve; });
      return { id: version.id, text: version.text, files };
    }
    const app = createApp({ render: () => h(DeliveryVersions, {
      groupId, employeeId, taskId, api: groupApi, versions: snapshot.map((v, i) => ({
        id: v.id, status: v.status, chars: v.text.length, number: i + 1, at: i + 1, revisionFamily:"fixture-attachments"
      }))
    }) });
    app.use(vaporInteropPlugin);
    app.config.errorHandler = error => errors.push(String(error));
    app.mount(host);
    await settle();
    const [unverified, proposal, preview] = rows();
    check(proposal.textContent.includes("待交付") && preview.textContent.includes("已核实的编码阶段摘录"), "Missing submission state");
    check(calls.length === 0 && !host.querySelector("a[download]"), "Files were exposed before opening the draft");
    button(unverified, "查看正文").click();
    await settle();
    const links = [...unverified.querySelectorAll("a[download]")];
    check(links.length === files.length && unverified.querySelector(".draft-files")?.textContent.includes("使用附件前请核对内容"),
      "Missing attachments or review warning");
    for (const [i, link] of links.entries()) {
      check(link.download === files[i].name && link.textContent.includes(files[i].name) &&
        link.getAttribute("href") === "/api" + base + "review%2F3/files/" + i, "Wrong version-specific file link");
    }
    check(!host.querySelector("img,iframe,object,embed,video,audio"), "Rendered inline media");

    button(unverified, "收起正文").click();
    await settle();
    denied = "review/3";
    button(unverified, "查看正文").click();
    await settle();
    check(calls.filter(id => id === denied).length === 2 && unverified.querySelector("[role=alert]")?.textContent.includes("已撤销访问") &&
      !host.querySelector(".draft-body, pre, a[download]"), "Reopening after revocation retained protected content");
    denied = null;
    button(unverified, "与上一版对比").click();
    await settle();
    check(unverified.querySelector(".diff-body") && !host.querySelector("a[download], .draft-files"), "Attachments leaked into diff");
    button(unverified, "收起对比").click();
    await settle();
    calls.length = 0;
    denied = "proposal";
    button(unverified, "与上一版对比").click();
    await settle();
    check(calls.length === 2 && calls.includes(denied) && calls.includes("review/3") && unverified.querySelector("[role=alert]") &&
      !host.querySelector(".diff-body, a[download]"), "Comparison reused a revoked predecessor");

    denied = null;
    hold = "review/3";
    button(unverified, "查看正文").click();
    await settle();
    check(typeof release === "function", "Did not start deferred read");
    button(proposal, "查看正文").click();
    await settle();
    release();
    await settle();
    check(proposal.querySelector(".draft-body")?.textContent === snapshot[1].text &&
      proposal.querySelector("a[download]")?.getAttribute("href") === "/api" + base + "proposal/files/0" &&
      !unverified.querySelector(".version-panel"), "Late response replaced the selected version");
    app.unmount();
  }
  async function checkFamilies() {
    const versions = [
      {id:"v1",number:1,status:"draft",chars:2030,revisionFamily:"frame-a"},{id:"v2",number:2,status:"final",bodyChars:21,chars:2040,revisionFamily:"frame-a"},
      {id:"diagram",number:3,status:"draft",deliverableId:"diagram",bodyChars:0,chars:100,revisionFamily:"diagram-a"},{id:"v4",number:4,status:"reviewing",chars:2045,revisionFamily:"frame-a"},
      {id:"other-frame",number:5,status:"final",revisionFamily:"frame-b"},{id:"unknown",number:6,status:"draft",chars:100},
    ];
    const calls=[],target=ref("");const api=async path=>{const id=path.split("/").pop();calls.push(id);return {id,text:"正文："+id}};
    const app=createApp({render:()=>h(DeliveryVersions,{versions,employeeId:"e",taskId:"t",api,targetVersion:target.value})});app.use(vaporInteropPlugin);app.mount(host);await settle();
    const [unknown,other,pending,diagram,published,old]=rows();
    check(!unknown.classList.contains("revision-history")&&button(unknown,"上一版不可用").disabled,"Guessed unknown legacy");
    check(!other.classList.contains("revision-history")&&button(other,"上一版不可用").disabled,"Crossed task frame");
    check(!published.classList.contains("revision-history")&&published.textContent.includes("最近已交付")&&published.textContent.includes("正文 21 字符"),"Lost last published");
    check(!diagram.classList.contains("revision-history")&&diagram.textContent.includes("无独立正文 · 快照 100 字符")&&button(diagram,"上一版不可用").disabled,"Linked unrelated diagram");
    check(old.classList.contains("revision-history")&&old.textContent.includes("已被 V4 替代")&&old.textContent.includes("快照 "),"Unclear revision state");
    button(pending,"与上一版对比").click();await settle();check(calls.join(",")==="v2,v4","Wrong predecessor");
    target.value="v1";await settle();check(old.querySelector(".draft-body")?.textContent.includes("正文：v1")&&!pending.querySelector(".version-panel"),"Wrong historical link");
    for(const theme of ["ink-dark","ink-light"]){document.documentElement.dataset.theme=theme;check(rows().every(fits)&&getComputedStyle(old.querySelector(".draft-body")).opacity==="1","Dimmed body or overflow");}
    app.unmount();
  }
  async function checkStageFamilies(){
    const outputs=[{step:2,label:"设计",explicitLabel:true,revisionFamily:"one",index:0,at:111,text:"早期基线",files:[{name:"基线图.png",url:"/fixture-art.png",mime:"image/png",size:10}]},{step:2,label:"设计",explicitLabel:true,revisionFamily:"other",index:1,at:112,text:"独立清单",files:[]},{step:2,label:"设计",explicitLabel:true,revisionFamily:"one",index:2,at:113,text:"当前版本",files:[]}];
    const stage={id:"t2",title:"修订",status:"done",files:[],steps:outputs.map(({text,...meta})=>({...meta,body:true}))};
    const calls=[];const api=async path=>{calls.push(path);return {id:"t2",status:"done",stepOutputs:outputs}};
    const app=createApp({render:()=>h(ArtifactStage,{stage,api,employeeId:"e1"})});app.use(vaporInteropPlugin);app.mount(host);await settle();
    const [latest,independent,old]=host.querySelectorAll(".stage-steps .version-entry");
    check(!old.querySelector("img")&&old.classList.contains("historical")&&old.textContent.includes("已被 V2 替代")&&latest.textContent.includes("V2 · 最新版")&&!independent.classList.contains("historical")&&calls.length===0,"Bad stage family or eager assets");
    button(latest,"与上一版对比").click();await settle();check(calls.join("")==="/employees/e1/tasks/t2"&&latest.querySelector(".diff-summary")?.textContent.includes("产物 1 → 产物 3")&&!latest.querySelector(".diff-body")?.textContent.includes("独立清单"),"Wrong stage predecessor");
    old.querySelector(".historical-assets summary").click();await new Promise(r=>setTimeout(r,80));await settle();check(old.querySelector("img")||old.textContent.includes("基线图.png"),"Old image inaccessible");
    app.unmount();
  }
  async function checkVerificationPlayback(){
    const hash="e".repeat(64),base="/api/files/employees/e1/media-task",name="verification-"+hash+".mp4";
    const source=base+"/media/"+name, archived=base+"/deliverables/step-1/"+name;
    const text="先检查筛选条件。\n\n![视频：筛选与结果核验]("+source+")\n\n确认核验结果。";
    const verificationMedia={sourceUrl:source,digest:hash,size:2048,frame:"fixture-frame",durationSec:2};
    const file={name,mime:"video/mp4",size:2048,url:archived,verificationMedia};
    const output={step:1,label:"筛选结果",explicitLabel:true,revisionFamily:"stage-family",at:111,index:0,text,files:[file]};
    const version={id:"v1",number:1,at:112,status:"final",chars:text.length,bodyChars:text.length,revisionFamily:"report-family",verificationVideos:[{index:0,sourceUrl:source,size:2048,digest:hash}]};
    const historicalSrc="/api/employees/e1/tasks/media-task/delivery-versions/v1/files/0?inline=1";
    const task={id:"media-task",text:"筛选验证",status:"done",createdAt:1000,result:text,deliverable:text,deliverableFiles:[file],stepOutputs:[output]};
    const api=async path=>path.endsWith("/v1")?{id:"v1",text,files:[file]}:task;
    const mount=async(Component,props)=>{
      const current=ref(props);
      const app=createApp({render:()=>h(Component,current.value)});app.use(vaporInteropPlugin);
      app.config.errorHandler=e=>errors.push(String(e));app.mount(host);await settle();
      return {app,current};
    };
    function videoAt(root,src,scope){
      const players=root.querySelectorAll("video");
      check(players.length===1,scope+": expected exactly one inline player, got "+players.length);
      const video=players[0];
      check(video.getAttribute("src")===src&&video.controls&&video.playsInline&&video.preload==="none"&&!video.autoplay,
        scope+": unsafe/non-lazy player or incorrect version source "+video.outerHTML);
      const before=root.textContent.indexOf("先检查"), after=root.textContent.indexOf("确认核验");
      check(before>=0&&after>before,scope+": report body omitted");
      const rootHtml=root.innerHTML;
      check(rootHtml.indexOf("先检查")<rootHtml.indexOf("<video")&&rootHtml.indexOf("<video")<rootHtml.indexOf("确认核验"),scope+": video not at Markdown anchor");
      check(fits(video),scope+": video overflows viewport");
    }
    async function testViewport(width){
      window.frameElement.width=String(width);
      await new Promise(r=>setTimeout(r,100));await settle();
      check(innerWidth===width,"Incorrect media viewport "+innerWidth);
      let m=await mount(StepOutput,{output,archiveBase:base,employeeId:"e1",taskId:task.id,timeline:true,number:1,initiallyOpen:true});
      videoAt(host,archived+"?inline=1","StepOutput");m.app.unmount();
      m=await mount(ArtifactStage,{stage:{id:task.id,status:"done",title:"筛选",files:[],steps:[{...output,text:undefined,body:true}]},api,employeeId:"e1"});
      host.querySelector(".stage-steps details summary").click();await new Promise(r=>setTimeout(r,80));await settle();
      videoAt(host,archived+"?inline=1","ArtifactStage");m.app.unmount();
      m=await mount(DeliveryVersions,{versions:[version],employeeId:"e1",taskId:task.id,api,targetVersion:"v1"});
      await settle();videoAt(host,historicalSrc,"exact history version");
      m.current.value={...m.current.value,versions:[{...version,id:"v2",verificationVideos:[]}],targetVersion:"v2",api:async()=>({id:"v2",text,files:[{name,size:file.size}]})};
      await settle();check(!host.querySelector("video"),"New unbound history version reused prior authorization");
      check(host.textContent.includes("本版未绑定可播放视频"),"Missing unbound fallback");
      m.app.unmount();
      m=await mount(ChatMessage,{message:{role:"assistant",text,delivery:true,topicTaskId:task.id,files:[file]},employeeId:"e1",name:"Bot"});
      videoAt(host,archived+"?inline=1","ChatMessage");m.app.unmount();
      // #158 keeps a long answer folded but always shows its next action.
      // Media in whichever visible fragment owns the Markdown anchor must
      // retain the same exact version-scoped authorization, never duplicate.
      const longLead="检查结果："+("已逐项核对并记录。").repeat(130);
      const receiptText=longLead+"\n\n**下一步**：\n\n"+text;
      m=await mount(ChatMessage,{message:{role:"assistant",text:receiptText,delivery:true,deliveryQuality:"full",conclusion:"success",topicTaskId:task.id,files:[file]},employeeId:"e1",name:"Bot"});
      check(host.querySelector(".chat-reply-fold.collapsed"),"over-target receipt not folded");
      check(host.querySelector(".chat-report-toggle")?.textContent.includes("展开正文"),"fold control missing");
      check(host.querySelectorAll("video").length===1&&host.querySelector("video").getAttribute("src")===archived+"?inline=1","nextAction media missing or duplicated");
      check(!host.querySelector(".chat-reply-fold video"),"nextAction video rendered in hidden lead");
      check(host.textContent.includes("下一步"),"next action not visible");
      host.querySelector(".chat-report-toggle").click();await settle();
      check(!host.querySelector(".chat-reply-fold.collapsed")&&host.querySelectorAll("video").length===1,"unfold lost exact inline media or duplicated it");
      m.app.unmount();
      m=await mount(TaskDetail,{task,employeeId:"e1",api});
      videoAt(host,archived+"?inline=1","TaskDetail");m.app.unmount();
      m=await mount(MessageText,{text,archiveBase:base,verificationMedia:[]});
      check(!host.querySelector("video,img")&&host.textContent.includes("本版未绑定可播放视频"),"Unbound marker was playable");
      m.app.unmount();
    }
    await testViewport(390);await testViewport(1280);
  }
  run().then(checkAttachments).then(checkFamilies).then(checkStageFamilies).then(checkVerificationPlayback).then(() => result.textContent = "PASS", error => result.textContent = String(error));
`;

test("mobile task artifacts locate linked revisions, compare Chinese edits and reauthorize version bodies and file links", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 90_000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-delivery-versions-"));
  const entry = resolve("tests/__delivery_versions_fixture__.js");
  const downloads: string[] = [];
  const assets = new Map<string, { body: Buffer | string; type: string }>();
  const server = createServer((req, res) => {
    const path = req.url || "/";
    if (path.includes("/files/")) downloads.push(path);
    const asset = assets.get(path);
    res.writeHead(asset ? 200 : 404, { "Content-Type": asset?.type || "text/plain" });
    res.end(asset?.body);
  });
  try {
    await build({
      configFile: false, logLevel: "silent",
      define: { "process.env.NODE_ENV": '"production"', __VEGA_BUILD_VERSION__: '"fixture"', __VEGA_BUILD_TIME__: '"fixture"' },
      plugins: [vue(), {
        name: "delivery-versions-fixture",
        resolveId(id) { if (id === entry) return id; },
        load(id) { if (id === entry) return fixture; },
      }],
      build: {
        lib: { entry, name: "VersionsFixture", formats: ["iife"], fileName: () => "fixture.js", cssFileName: "fixture" },
        rollupOptions: { output: { inlineDynamicImports: true } }, outDir: dir,
      },
    });
    assets.set("/fixture.js", { type: "text/javascript", body: await readFile(join(dir, "fixture.js")) });
    assets.set("/fixture.css", { type: "text/css", body: await readFile(join(dir, "fixture.css")) });
    // Desktop Chrome may clamp the outer window to its minimum width. Exercise
    // the real mobile media queries in a fixed-size, same-origin viewport.
    assets.set("/", { type: "text/html; charset=utf-8", body: `<!doctype html><meta charset="utf-8">
      <output id="result">pending</output><iframe width="390" height="844" src="/phone"></iframe>` });
    assets.set("/phone", { type: "text/html; charset=utf-8", body: `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="fixture.css">
      <main id="app"></main><script src="fixture.js"></script></html>` });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert(address && typeof address !== "string");
    const report = await browserFixtureResult(process.env.VEGA_CHROME_PATH || "chromium",
      `http://127.0.0.1:${address.port}/`, join(dir, "profile"));
    assert.deepEqual(downloads, [], "Rendering drafts or diffs should not fetch any file bytes");
    assert.equal(report, "PASS");
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
