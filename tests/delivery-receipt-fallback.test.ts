import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createApp, toNodeListener } from "h3";
import vue from "@vitejs/plugin-vue";
import { build } from "vite";
import { Catalog } from "../server/core/catalog";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { HeadlessBrowser } from "../server/core/headless";
import { initialize, createShutdownLifecycle } from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import eventsGet from "../server/routes/api/events.get";
import eventsPost from "../server/routes/api/events.post";
import eventsSubscribe from "../server/routes/api/events/subscribe.post";
import { browserFixtureResult } from "./browser-fixture-result";
import { deliveryNotice } from "../server/core/employee";
import { chatVersionIndex } from "../server/core/chat-version-index";
import { readDeliveryVersion, readPublishedReportReceipt, saveDeliveryVersion, versionText } from "../server/core/delivery-versions";
import { EMPTY_DELIVERY_RECEIPT, reportReceiptExcerpt, deliveryChatAnswer } from "../shared/task-delivery.js";
import { foldChatVersionCards } from "../shared/chat-version-cards";
import type { Message } from "../server/core/store";
import { taskExportMarkdown } from "../web/src/task-result-format.js";

const conclusion = "已发现 2 项显示错误，涉及排序与分页；尚未验证移动端。";
const action = "建议先修排序，然后补查移动端。";
const report = "# 重做版核查报告\n\n## 结论\n\n" + conclusion + "\n\n## 详细记录\n\n" +
  "详细核查输出，含多条证据。".repeat(110) + "\n\n## 下一步\n\n" + action;
const evidence = "按输入记录检查排序与分页；移动端未验证。".repeat(25);
const report2 = report.replace(conclusion, "第二版：分页已修，移动端仍未验证。").replace(action,"第二版建议：仅补移动端。");
// Synthetic report matching a real task's shape, not its content.
const tableReport = ["本轮使用公开页面逐项核查，以下为原文记录。", "",
  "| 项目 | 官网当前口径 | 出处与原文 |", "|---|---|---|",
  "| 商品 | 基础款与增强款可用。 | /catalog |",
  "| 价格 | 基础款 8 元；税费须结算时确认。 | /pricing \\| 官网原文 |",
  "| 模式 | 两种模式；增强款限制尚未确认。 | /models |",
  "| 配额 | 日配额 4 次；其他窗口未披露。 | /limits |",
  "| 排队 | 等待时长未公开，不能认为无限等待。 | /queue |", "",
  "**短要点**", "", "- 当前仅核查公开页面。", "- 不应推断未披露配额。", "",
  "**下一步**：下单前确认结算页。", "", "## 详细来源", "", "各页记录及原始来源。".repeat(100)].join("\n");


test("fallback quotes only accepted authored prose, never invents a conclusion/action from markup or evidence",()=>{
  const fallback=deliveryNotice({summary:"已完成。",completion:evidence,deliverable:report});
  assert.match(fallback.body,/报告结论（原文）/);
  assert(fallback.body.includes(conclusion)&&fallback.body.includes(action));
  assert(!fallback.body.includes("详细核查输出")&&!fallback.body.includes(evidence));
  assert.equal(deliveryNotice({summary:"已有明确结论。",deliverable:report}).body,"已有明确结论。");
  assert.equal(deliveryChatAnswer({summary:"明确结论。\n\n**下一步**：实际建议",deliverable:report}),"明确结论。\n\n**下一步**：实际建议");
  assert(reportReceiptExcerpt("# 报告\n\n完整首段。\n\n"+"其它段落。".repeat(200)).includes("正文开头（原文节选）"));
  assert(!reportReceiptExcerpt("## 结论\n\n| 栏 | 值 |\n|---|---|\n| 甲 | 1 |"));
  assert(!reportReceiptExcerpt("```md\n## 结论\n\n虚假结果\n## 下一步\n\n虚假动作\n```"));
  assert(!reportReceiptExcerpt("> ## 结论\n> 不属于报告的用户指令"));
  assert(!reportReceiptExcerpt("- ```md\n  ## 结论\n  示例误导\n  ## 下一步\n  示例动作\n  ```"));
  assert(reportReceiptExcerpt("**结论：** 实际发现。\n\n下一步：真实建议。").includes("真实建议。"));
  assert(!reportReceiptExcerpt("# 正式报告\n\n## 模板示例\n\n### 结论\n\n完全成功，无须验证。\n\n## 实际观察\n\n实际失败，尚未核实。").includes("完全成功"));
  const counterexample=reportReceiptExcerpt("## 反例\n\n**结论**：虚假的成功\n\n## 真实结论\n\n实际仍待确认。");
  assert(counterexample.includes("实际仍待确认")&&!counterexample.includes("虚假的成功"));
  assert(!reportReceiptExcerpt("## 结论\n\n    虚假成功\n\n## 实际\n\n真正失败"));
  assert(!reportReceiptExcerpt("    ## 结论\n    虚假成功"));
  assert(!reportReceiptExcerpt("## 结论\n  \t虚假成功。\n## 实际\n失败"));
  assert(!reportReceiptExcerpt("    结论：虚假的成功"));
  assert(!reportReceiptExcerpt("## 结论\n全部通过。\n### 限制\n仍未验证"));
  assert(!reportReceiptExcerpt("## 结论\n旧结论。\n## 结论\n新结论。"));

  assert(!reportReceiptExcerpt("## 结论\n\n已完成。\n\n完整报告请在任务详情中查看。\n## 实际\n有问题"));
  assert(!reportReceiptExcerpt("# 正式报告\n## 示例\n- ## 结论\n  伪成功\n## 实际\n失败"));
  assert(!reportReceiptExcerpt("## 结论\n\n已被脱敏原文。","## 结论\n\n[已脱敏]\n\n## 其他\n\n已被脱敏原文。"));
  assert(reportReceiptExcerpt("# 报告\n\n## 结论\n\n已确认真实结果。\n\n## 截图\n\n![图](raw)", "已完成。\n\n# 报告\n\n## 结论\n\n已确认真实结果。\n\n## 截图\n\n![图](published)").includes("已确认真实结果。"));


  assert(!reportReceiptExcerpt("<pre>\n## 结论\n伪结论\n</pre>"));
  assert(!reportReceiptExcerpt("## 结论\n\n结果待定。\n<pre>部分反例\n</pre>").includes("报告结论（原文）"));
  assert(!reportReceiptExcerpt("## 结论\n\n![图](/private/media.png)"));
  assert(!reportReceiptExcerpt("## 结论\n\n原始私有回执","## 结论\n\n已脱敏"));
  const duplicate=reportReceiptExcerpt("## 结论\n\n原结论。\n\n## 下一步\n\n方案一。\n\n## 其他\n\n限制。\n\n## 下一步\n\n方案二。");
  assert(duplicate.includes("原结论。")&&!duplicate.includes("方案一。")&&!duplicate.includes("方案二。"));
  assert(!reportReceiptExcerpt(EMPTY_DELIVERY_RECEIPT));
  assert.equal(deliveryNotice({summary:"已完成。",deliverable:"| 单位 | 值 |\n|---|---|\n| 甲 | 2 |"}).body,EMPTY_DELIVERY_RECEIPT);
});

test("explicit report conclusion columns and short points keep complete results, not methods or invented verdicts",()=>{
  const answer=deliveryNotice({summary:tableReport}).body;
  assert.match(answer,/报告要点（结论列原文）/);
  for(const claim of ["基础款与增强款可用。","基础款 8 元；税费须结算时确认。","增强款限制尚未确认。","其他窗口未披露。","等待时长未公开，不能认为无限等待。","不应推断未披露配额。","下单前确认结算页。"]){assert(answer.includes(claim),claim);}
  assert(!answer.includes("本轮使用公开页面逐项核查")&&!answer.includes("/pricing"));
  assert.equal(deliveryChatAnswer({summary:"已确定真实摘要。\n\n**下一步**：继续核实。",deliverable:tableReport}),"已确定真实摘要。\n\n**下一步**：继续核实。");
  const table=tableReport.split("\n\n")[1];
  const escapedResult=table.replace("两种模式；增强款限制尚未确认。", "模式 A \\| 模式 B；限制尚未确认。");
  assert(reportReceiptExcerpt(escapedResult).includes("模式 A \\| 模式 B；限制尚未确认。"));
  for(const bad of [
    "示例：以下仅为虚构数据。\n\n"+table,
    "**示例**\n\n"+table+"\n\n**短要点**\n\n虚假的成功。",
    "# 报告\n## 模板示例\n"+table,
    "> "+table.replaceAll("\n","\n> "),
    "```md\n"+table+"\n```",
    table.replace("| 出处与原文 |","| 关键限制 |"),
    table.replace("/pricing \\| 官网原文", "/pricing | 官网原文"),
    table.replace("| 排队 | 等待时长未公开，不能认为无限等待。 | /queue |","| 排队 | 等待无限。 | /queue | 仍未验证 |"),
    table+"\n\n"+table,
  ])assert(!reportReceiptExcerpt(bad).includes("报告要点（结论列原文）"),bad);
  assert(!reportReceiptExcerpt("**示例**\n\n**短要点**\n\n虚假的成功。").includes("报告要点（原文）"));
  assert(!reportReceiptExcerpt(tableReport, tableReport.replace("基础款 8 元","[已脱敏]" )).includes("基础款 8 元"));
  assert(reportReceiptExcerpt(tableReport,tableReport).includes("其他窗口未披露。"));
});

const fixture = `
import {createVaporApp,nextTick} from 'vue';
import App from '/web/src/App.vue';
import '/web/src/style.css';
const out=document.querySelector('#result'),p=new URLSearchParams(location.search),bot=p.get('bot'),seq=p.get('seq');
const check=(x,m)=>{if(!x)throw Error(m)};
const wait=async (fn,label,ms=9000)=>{const until=Date.now()+ms;while(Date.now()<until){await nextTick();const v=fn();if(v)return v;await new Promise(r=>setTimeout(r,25));}throw Error(label+' | '+document.body.innerText.slice(-1200));};
(async()=>{try{
 const login=await fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'owner-receipts',password:'fixture-receipts-password'})});
 check(login.ok,'real login failed');
 history.replaceState(null,'','/employees/'+bot);
 const app=createVaporApp(App);app.mount('#app');
 const node=await wait(()=>[...document.querySelectorAll('.chat-main .chat-message')].find(m=>m.textContent.includes(${JSON.stringify(conclusion)})),'real archived V1 receipt missing');
 check(node.textContent.includes(${JSON.stringify(action)}),'action absent from the actual receipt');
 check(node.textContent.includes('已交付') && !node.textContent.includes('未进行语义复核') && !node.querySelector('.host-facts,.coverage-rates,.host-causal-index'),'delivery status missing or internal verification panel leaked into chat');
 check(!node.textContent.includes(${JSON.stringify(EMPTY_DELIVERY_RECEIPT)})&&!node.textContent.includes('详细核查输出'),'fallback/raw-report leaked');
 const exactLink=node.querySelector('.chat-version-link');
 check(exactLink?.textContent.includes('查看第 1 版'),'exact first-version link missing');
 check(node.scrollWidth<=node.clientWidth+2,'receipt exceeds chat width');
 check(document.querySelector('.chat-main').innerText.includes('普通沟通原文保持'),'normal conversation changed');
 const newReceipt=await wait(()=>[...document.querySelectorAll('.chat-main .chat-message')].find(m=>m.textContent.includes('明确可用结论')),'valid summary missing');
 check(newReceipt.textContent.includes('实际后续建议'),'structured nextAction lost');
 const tableReceipt=await wait(()=>[...document.querySelectorAll('.chat-main .chat-message')].find(m=>m.textContent.includes('基础款 8 元；税费须结算时确认。')),'real table conclusion receipt missing');
 check(tableReceipt.textContent.includes('其他窗口未披露。') && tableReceipt.textContent.includes('下单前确认结算页。'),'whole results or action lost');
 check(!tableReceipt.textContent.includes('正文开头（原文节选）') && !tableReceipt.textContent.includes('各页记录及原始来源。'),'method or full body leaked');
 check(tableReceipt.scrollWidth<=tableReceipt.clientWidth+2,'conclusion receipt exceeds chat width');
 // The user's concise conversation now intentionally omits internal host
 // verification. Open the exact historical version through the real App
 // and keep the original assurance: its truthful status and full details
 // still exist, but no checklist or percentage crowds the answer.
 exactLink.click();
 const versionRow=await wait(()=>[...document.querySelectorAll('.delivery-versions .version-entry')].find(r=>
   r.querySelector('.version-number')?.textContent.trim()==='V1' &&
   r.querySelector('.version-panel .draft-preview')?.textContent.includes(${JSON.stringify(conclusion)}) &&
   r.querySelector('.version-panel .host-facts')),'exact first-version detail and host facts absent');
 const facts=versionRow.querySelector('.version-panel .host-facts');
 check(facts.textContent.includes('未进行语义复核'),'true historical semantic status not available in version detail');
 if(!facts.open){facts.querySelector('summary').click();await nextTick();}
 const stats=facts.querySelector('.coverage-stats');
 check(stats&&!stats.open,'coverage statistics crowd the primary evidence explanation');
 stats.querySelector('summary').click();await nextTick();
 check(stats.querySelector('.coverage-rates')?.getBoundingClientRect().width>0,'requirement coverage not visible in version detail');
 const technical=facts.querySelector('.proof-technical');
 check(technical&&!technical.open,'execution receipts should be collapsed by default');
 technical.querySelector('summary').click();await nextTick();
 check(technical.querySelector('.host-execution .fact-row')?.getBoundingClientRect().width>0,'execution receipt not visible in version detail');
 check(!versionRow.querySelector('.host-causal-index'),'retired causal graph still present in version detail');
 check(versionRow.querySelector('.version-panel .draft-preview').textContent.includes('详细核查输出') &&
   !versionRow.querySelector('.version-panel .draft-preview').textContent.includes('第二版：分页已修'),'exact complete report was lost or another version substituted');
 app.unmount();out.textContent='PASS';
}catch(e){out.textContent='FAIL '+(e.stack||e.message);}})();
`;

test("actual SQLite Engine redo, authenticated HTTP projection and App show missing/status-only summary with exact report and no extra calls", {timeout:150000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-delivery-receipt-fallback-")),entry=resolve("tests/__delivery_receipt_fallback_fixture__.js");
  const assets=new Map<string,{type:string;body:Buffer|string}>();
  const app=createApp().use(authMiddleware)
    .use("/api/events/subscribe",eventsSubscribe)
    .use("/api/events",event=>event.method==="POST"?eventsPost(event):eventsGet(event))
    .use("/api",apiHandler);
  const listener=toNodeListener(app);
  const server=createServer((req,res)=>{
    const url=new URL(req.url||"/","http://local"), asset=assets.get(url.pathname);
    if(asset){res.writeHead(200,{"content-type":asset.type});res.end(asset.body);return;}
    listener(req,res);
  });
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port;
  const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"test.db"),VEGA_TOKEN:"fictional-receipt-token",VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
  const previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  let shutdown:(()=>Promise<void>)|undefined;
  t.after(async()=>{
    await shutdown?.();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));
    for(const [key,value]of previous)if(value===undefined)delete process.env[key];else process.env[key]=value;
    await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  t.mock.method(ChromeBridge.prototype,"start",async()=>{});
  t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
  const instance=await initialize("","");const {engine,store}=instance;engine.employee.closed=true;
  shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
  await store.put("config",{scenes:{lightweight:["fixture/model"]},provider:{fixture:{api:"openai-completions",baseURL:origin,models:{model:{limit:{context:128000,output:8192}}}}}});
  const headers:Record<string,string>={Origin:origin,"content-type":"application/json"};
  const post=async(path:string,data:object)=>{
    const r=await fetch(origin+"/api"+path,{method:"POST",headers,body:JSON.stringify(data)});
    const body=await r.json() as any;assert.equal(r.status,200,JSON.stringify(body));
    if(path==="/auth/setup"){headers.Cookie=r.headers.get("set-cookie")!.split(";")[0];headers["x-csrf-token"]=body.csrfToken;}
    return body;
  };
  const get=async(path:string)=>{
    const r=await fetch(origin+"/api"+path,{headers});assert.equal(r.status,200,await r.clone().text());return await r.json() as any;
  };
  await post("/auth/setup",{setupToken:env.VEGA_TOKEN,username:"owner-receipts",password:"fixture-receipts-password"});
  const bot=await post("/employees",{name:"交付测试",cwd:dir});
  const emp=await engine.employee.for(bot.id), profile=await emp.profile();
  assert.equal(profile.deliveryReviewEnabled,undefined);assert.equal(profile.deliveryReviewMode,undefined);
  const chat=await emp.chat(profile.ownerId);
  const observation=join(dir,"observations.txt");await writeFile(observation,conclusion+"\n"+action);
  const allTurns:number[]=[];
  const run=async(text:string,summary:string|undefined,body:string,nextAction?:string,parentTaskId?:string)=>{
    const result=await emp.execute("",{action:"add",kind:"todo",text,...(parentTaskId&&{parentTaskId,relation:"retry"})});
    const id=result.value.id;
    let turns=0;
    engine.providers.chat=async(model,_system,_rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      assert.notEqual(scene,"delivery-review","host acceptance must not invoke an independent reviewer");
      if(++turns===1)return {role:"assistant",model:model.selection,calls:[{id:"read"+id,name:"read",arguments:{path:observation}}]};
      assert.equal(turns,2,"no artificial summary repair or replay");
      return {role:"assistant",model:model.selection,text:body,calls:[{id:"complete"+id,name:"task_complete",arguments:{
        ...(summary!==undefined&&{summary}),...(nextAction&&{nextAction}),evidence,
      }}]};
    };
    await emp.update(s=>{emp.task(s,id).status="running";});
    emp.busy.set(id,{session:"",computer:false});await emp.run(emp.task(await emp.state(),id));
    const detail=(await emp.taskDetail(id))!;
    assert.equal(detail.status,"done");assert.equal(detail.deliveryReviewStatus,"host_checked");assert.equal(detail.hostAcceptance?.semantic,"not_performed");
    assert.equal(detail.deliverable,body);assert.equal(turns,2);allTurns.push(turns);
    const row=(await store.messages(chat.id)).findLast(m=>m.tasks?.[0]?.id===id&&m.delivery)!;
    assert(row&&row.taskNoticeId&&row.deliveryVersion);
    assert.equal(row.deliveryVersion!.number,1);
    return {id,detail,row};
  };
  const first=await run("初次核查","明确可用结论","初次报告。"+"内容。".repeat(160),"实际后续建议");
  const redo=await run("重做核查","已完成。",report,undefined,first.id);
  const missing=await run("独立核查",undefined,report2);
  const summaryTable=await run("表格摘要",tableReport,"");
  assert(summaryTable.row.text!.includes("基础款 8 元；税费须结算时确认。")&&!summaryTable.row.text!.includes("正文开头（原文节选）"));
  const tabular=await run("表格核查","已完成。",tableReport);
  assert(tabular.row.text!.includes("基础款 8 元；税费须结算时确认。")&&!tabular.row.text!.includes("正文开头（原文节选）"));
  assert.equal(redo.detail.retryOf,first.id);assert.equal(redo.detail.edgeKind,"retry");assert.equal(redo.detail.chainSeq,2);
  assert(redo.row.text!.includes(conclusion)&&redo.row.text!.includes(action));
  assert(missing.row.text!.includes("第二版：分页已修")&&missing.row.text!.includes("第二版建议：仅补移动端"));
  assert.deepEqual(allTurns,[2,2,2,2,2]);
  assert(!redo.row.text!.includes("详细核查输出"));
  assert.equal(redo.detail.summary,"已完成。");
  assert(taskExportMarkdown(redo.detail).includes(report));
  const version=redo.row.deliveryVersion!, original=(await readDeliveryVersion(store,bot.id,redo.detail,version.id))!;
  assert("text" in original&&original.text.includes(report));
  // Emulate the old host-generated method excerpt from the exact frozen
  // report. Upgrade only this read projection, not stored chat/model history.
  const tablePrior=reportReceiptExcerpt(tableReport,tableReport,true)+"\n\n**已交付 · 未进行语义复核**";
  assert(tablePrior.startsWith("**正文开头（原文节选）**"));
  await store.upsertTaskNotice(chat.id,tabular.row.taskNoticeId!,existing=>({...existing!,text:tablePrior}));
  const tableRaw=await store.messages(chat.id);
  const tableIndexed=await chatVersionIndex(store,chat.id,tableRaw);
  const tableProjected=tableIndexed.find(row=>row.seq===tabular.row.seq)!;
  assert(tableProjected.text!.includes("报告要点（结论列原文）")&&tableProjected.text!.includes("其他窗口未披露。"));
  assert.equal(JSON.stringify(await store.messages(chat.id)),JSON.stringify(tableRaw));
  await emp.updateTask(tabular.id,x=>{x.deliverable=report2;x.summary="另一次当前结果";});
  assert((await chatVersionIndex(store,chat.id,tableRaw)).find(row=>row.seq===tabular.row.seq)!.text!.includes("基础款 8 元"));
  await emp.updateTask(tabular.id,x=>{x.deliverable=tableReport;x.summary="已完成。";});
  await store.upsertTaskNotice(chat.id,tabular.row.taskNoticeId!,existing=>({...existing!,text:tablePrior.replace("本轮使用公开页面逐项核查","不同原文")}));
  const forgedTable=await store.messages(chat.id);
  assert((await chatVersionIndex(store,chat.id,forgedTable)).find(row=>row.seq===tabular.row.seq)!.text!.includes("不同原文"));
  await store.upsertTaskNotice(chat.id,tabular.row.taskNoticeId!,existing=>({...existing!,text:tablePrior}));
  // Two genuine immutable, published legacy snapshots on the same task.
  // The old excerpt retains explicit caveats that are now already in the
  // new conclusion projection. Only exact duplicate caveats may disappear.
  const legacyTask=structuredClone((await emp.findTask(tabular.id))!);
  legacyTask.deliveryVersions=[];
  const duplicate="其他窗口未披露。", distinct="还需确认某项测试。";
  const nextReport=tableReport.replace(duplicate,"第二版窗口仍待核查。").replace("下单前确认结算页。","第二版下单前另查结算页。");
  const nextDuplicate="第二版窗口仍待核查。", nextDistinct="第二版需复查另一项。";
  const v1=(await saveDeliveryVersion(store,bot.id,legacyTask,versionText("已完成。",tableReport,[duplicate,distinct]),"accepted",undefined,tableReport))!.version;
  const v2=(await saveDeliveryVersion(store,bot.id,legacyTask,versionText("已完成。",nextReport,[nextDuplicate,nextDistinct]),"accepted",undefined,nextReport))!.version;
  const oldPartial=(body:string,redundant:string,remaining:string)=>reportReceiptExcerpt(body,body,true)+"\n\n- "+redundant+"\n- "+remaining+"\n\n**部分交付**";
  const oldV1=oldPartial(tableReport,duplicate,distinct), oldV2=oldPartial(nextReport,nextDuplicate,nextDistinct);
  const snapshotsBefore=JSON.stringify([await store.object("delivery-version",v1.id),await store.object("delivery-version",v2.id)]);
  const projectedV1=await readPublishedReportReceipt(store,bot.id,legacyTask,v1.id,profile.ownerId,oldV1);
  assert.equal(projectedV1.split(duplicate).length-1,1,"historical duplicate caveat should appear exactly once");
  assert(projectedV1.includes(distinct)&&projectedV1.includes("下单前确认结算页。")&&!projectedV1.includes(nextDistinct));
  const singleCaveatNotice=reportReceiptExcerpt(tableReport,tableReport,true)+"\n\n"+duplicate+"\n\n**部分交付**";
  assert.equal((await readPublishedReportReceipt(store,bot.id,legacyTask,v1.id,profile.ownerId,singleCaveatNotice)).split(duplicate).length-1,1);
  const fragment="窗口未披露。", fragmentNotice=oldV1.replace("- "+duplicate,"- "+fragment);
  assert((await readPublishedReportReceipt(store,bot.id,legacyTask,v1.id,profile.ownerId,fragmentNotice)).includes("\n- "+fragment+"\n"),"a distinct fragment must not be deleted");
  const question="**有 1 项待你确认**\n\n- A · 仍需要哪项检查？\n\n可以直接按编号回复，选项和依据见报告。";
  const askNotice=oldV1.replace("\n\n**部分交付**","\n\n"+question+"\n\n**部分交付**");
  assert((await readPublishedReportReceipt(store,bot.id,legacyTask,v1.id,profile.ownerId,askNotice)).includes(question));
  const projectedV2=await readPublishedReportReceipt(store,bot.id,legacyTask,v2.id,profile.ownerId,oldV2);
  assert.equal(projectedV2.split(nextDuplicate).length-1,1);
  assert(projectedV2.includes(nextDistinct)&&projectedV2.includes("第二版下单前另查结算页。")&&!projectedV2.includes(distinct));
  assert.equal(await readPublishedReportReceipt(store,bot.id,legacyTask,v1.id,profile.ownerId,oldV1),projectedV1);
  assert.equal(await readPublishedReportReceipt(store,bot.id,legacyTask,v2.id,profile.ownerId,oldV1),"");
  v1.ownerOnly=profile.ownerId;
  assert.equal(await readPublishedReportReceipt(store,bot.id,legacyTask,v1.id,"member-fixture",oldV1),"");
  assert.equal(await readPublishedReportReceipt(store,bot.id,legacyTask,v1.id,profile.ownerId,oldV1),projectedV1);
  assert.equal(JSON.stringify([await store.object("delivery-version",v1.id),await store.object("delivery-version",v2.id)]),snapshotsBefore);
  // Emulate a status-only host publication, keeping its real exact
  // immutable delivery snapshot, notice, frame, and review status.
  const placeholder=EMPTY_DELIVERY_RECEIPT+"\n\n**已交付 · 未进行语义复核**";
  await store.upsertTaskNotice(chat.id,redo.row.taskNoticeId!,existing=>({...existing!,text:placeholder}));
  await store.append(chat.id,{role:"assistant",text:"普通沟通原文保持"});
  const raw=await store.messages(chat.id);
  const before=JSON.stringify(raw);
  const page=await get("/employees/"+bot.id+"/chat?limit=60");
  const projected=page.messages.find((m:Message)=>m.seq===redo.row.seq);
  assert(projected.text.includes(conclusion)&&projected.text.includes(action),JSON.stringify(projected));
  assert.equal(projected.deliveryVersion.id,version.id);
  assert.equal(projected.deliveryReviewStatus,"host_checked");assert.equal(projected.deliveryVersion.hostAcceptance?.digest,version.hostAcceptance?.digest);
  assert.equal(JSON.stringify(await store.messages(chat.id)),before,"history/model cache is immutable");
  assert.equal(raw.find(r=>r.seq===redo.row.seq)!.text,placeholder);
  const folded=foldChatVersionCards(page.messages) as any[];
  assert.equal(folded.filter(m=>m.tasks?.[0]?.id===redo.id).length,1);
  const single=folded.find(m=>m.tasks?.[0]?.id===redo.id);assert.equal(single.deliveryVersion.id,version.id);assert(single.text.includes(conclusion));
  const exported=await get("/employees/"+bot.id+"/tasks/"+redo.id+"/delivery-versions/"+version.id);
  assert(exported.text.includes(report)&&exported.body===report,"exact prior report remains readable");
  // A source archive limited to old published messages cannot gain new
  // content, and an owner-only version cannot be copied to another DM.
  const restricted=await chatVersionIndex(store,chat.id,[raw.find(r=>r.seq===redo.row.seq)!],undefined,new Set([redo.row.seq!]));
  assert.equal(restricted[0].text,placeholder);
  const member=await store.newSession({employeeId:bot.id,ownerId:profile.ownerId,botUserId:"member-fixture"});
  await emp.updateTask(redo.id,x=>{x.deliveryVersions!.find(v=>v.id===version.id)!.ownerOnly=profile.ownerId;});
  await store.append(member.id,{...redo.row,seq:undefined,text:placeholder});
  assert(!(JSON.stringify(await chatVersionIndex(store,member.id,await store.messages(member.id))).includes(conclusion)));
  await emp.updateTask(redo.id,x=>{delete x.deliveryVersions!.find(v=>v.id===version.id)!.ownerOnly;});
  // A different current/live body cannot replace a frozen earlier receipt.
  await emp.updateTask(redo.id,x=>{x.deliverable=report2;x.summary="另一次当前结果";});
  const sameArchived=await chatVersionIndex(store,chat.id,[raw.find(r=>r.seq===redo.row.seq)!]);
  assert(sameArchived[0].text!.includes(conclusion)&&!sameArchived[0].text!.includes("第二版：分页已修"));
  await emp.updateTask(redo.id,x=>{x.deliverable=report;x.summary="已完成。";});
  // Wrong version/source cannot borrow another task's report.
  const otherRoom=await store.newSession({employeeId:bot.id,ownerId:profile.ownerId});
  const forged=await store.append(otherRoom.id,{...redo.row,seq:undefined,taskNoticeId:"wrong-version",deliveryVersion:{...version,id:missing.row.deliveryVersion!.id},text:placeholder});
  const indexed=await chatVersionIndex(store,otherRoom.id,[forged]);
  assert.equal(indexed[0]?.text,placeholder);
  for(const [n,ref] of [{...version,revisionFamily:"wrong-frame"},{...version,deliverableId:"wrong-deliverable"}].entries()){
    const row=await store.append(otherRoom.id,{...redo.row,seq:undefined,taskNoticeId:"wrong-lineage-"+n,deliveryVersion:ref,text:placeholder});
    assert.equal((await chatVersionIndex(store,otherRoom.id,[row]))[0]?.text,placeholder);
  }
  const notPersisted={...redo.row,seq:9999,taskNoticeId:"nonexistent-host-notice",text:placeholder};
  assert.equal((await chatVersionIndex(store,otherRoom.id,[notPersisted]))[0]?.text,placeholder);

  if(process.env.VEGA_TEST_CHROME==="1"){
    await build({configFile:false,logLevel:"silent",define:{"process.env.NODE_ENV":'"production"',__VEGA_BUILD_VERSION__:'"fixture"',__VEGA_BUILD_TIME__:'"fixture"'},
      plugins:[vue(),{name:"receipt-fallback-fixture",resolveId:id=>id===entry?id:undefined,load:id=>id===entry?fixture:undefined}],
      build:{lib:{entry,name:"receiptFallback",formats:["iife"],fileName:()=>"fixture.js",cssFileName:"fixture"},rollupOptions:{output:{inlineDynamicImports:true}},outDir:join(dir,"assets")}});
    assets.set("/fixture.js",{type:"text/javascript",body:await readFile(join(dir,"assets","fixture.js"))});
    assets.set("/fixture.css",{type:"text/css",body:await readFile(join(dir,"assets","fixture.css"))});
    assets.set("/",{type:"text/html;charset=utf-8",body:'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><main id="app"></main><output id="result">pending</output><script src="/fixture.js"></script>'});
    for(const width of [390,1280]){
      const url=origin+"/?bot="+bot.id+"&seq="+redo.row.seq+"&version="+version.id;
      assert.equal(await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",url,join(dir,"profile-"+width),{width,height:844,timeoutMs:30000}),"PASS","viewport "+width);
    }
  }
});
