import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { createServer } from "vite";
import vue from "@vitejs/plugin-vue";
const run=promisify(execFile);

test("adaptive report review: authorized draft is immediately readable, remains unaccepted, and keeps its exact link after settlement", {skip:process.env.VEGA_TEST_CHROME!=="1",timeout:90000},async()=>{
  const root=process.cwd(),temp=join(root,".tmp"); await mkdir(temp,{recursive:true});
  const dir=await mkdtemp(join(temp,"adaptive-review-"));
  const server=await createServer({configFile:false,root,plugins:[vue()],server:{host:"127.0.0.1",port:0,watch:null},logLevel:"error"});
  try {
    await writeFile(join(dir,"index.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="chat"></div><div id="detail"></div><div id="work"></div><pre id="result">pending</pre><script type="module" src="./fixture.js"></script>');
    await writeFile(join(dir,"fixture.js"),String.raw`
      import {createApp,h,ref,computed,nextTick,vaporInteropPlugin} from 'vue';
      import TaskDetail from '/web/src/TaskDetail.vue';
      import WorkPanel from '/web/src/WorkPanel.vue';
      import ChatMessage from '/web/src/ChatMessage.vue';
      import {foldDeliveryVersionMessages} from '/shared/delivery-version-history.ts';
      import {isRunningTask,isWaitingTask,needsAttention,isEnded} from '/web/src/task-status.js';
      import '/web/src/style.css';
      const result=document.querySelector('#result'), errors=[], reads=[], links=[], controls=[];
      const check=(ok,label)=>{if(!ok)throw Error(label)};
      async function settle(){await nextTick();await new Promise(r=>setTimeout(r,35));await nextTick();check(!errors.length,errors.join('\n'))}
      const pending={id:'t1',title:'待复核的完整报告',text:'合成报告样本',creatorId:'owner',createdAt:1000,status:'review_paused',waiting:'不应显示的旧暂停提示',deliveryReviewStatus:'pending_review',deliveryReviewReason:['private_provisional'],unverifiedDraftVersion:'draft-v1',partialReport:{kind:'draft',unverifiedVersion:'draft-v1',text:'合成报告正文，连续可查。'},deliveryVersions:[{id:'v1',number:1,at:1001,status:'reviewing',chars:100,deliveryReviewReason:['private_provisional']}]};
      const task=ref(pending), durable=ref([]), artifactTarget=ref(null), canEdit=ref(false);
      const state=()=>task.value.deliveryVersions[0];
      const rows=computed(()=>foldDeliveryVersionMessages(durable.value,{taskById:{t1:task.value},taskStatus:{t1:task.value.status},reviewing:{session:'chat',userId:'owner'}}));
      const api=async(path,method='GET')=>{reads.push(path);check(method==='GET','unexpected mutation');if(path.endsWith('/delivery-versions/v1')) return {id:'v1',text:'合成报告正文，连续可查。',...(state().status==='unavailable'?{missing:['复核服务异常']}:{}),files:[{name:'原附件.txt',size:10}]};if(path.includes('/tasks/t1'))return task.value;throw Error('unexpected read '+path)};
      function mount(selector,render){const app=createApp({render});app.use(vaporInteropPlugin);app.config.errorHandler=e=>errors.push(String(e));app.mount(selector);return app;}
      function buttons(container,text){return [...document.querySelectorAll(container+' button')].filter(b=>b.textContent.includes(text));}
      function refresh(status,reviewStatus,reason){task.value={...pending,partialReport:undefined,unverifiedDraftVersion:undefined,status,deliveryReviewStatus:reviewStatus,deliveryReviewReason:reason,deliveryVersions:[{...pending.deliveryVersions[0],status:status==='done'?reviewStatus||'final':reviewStatus==='review_unavailable'?'unavailable':'gaps',deliveryReviewReason:reason}]};}
      try {
        mount('#chat',()=>h('div',rows.value.map(row=>h(ChatMessage,{key:row.seq||row.liveKey||row.deliveryVersion.id,message:row,employeeId:'e1',name:'样本Bot',taskById:{t1:task.value},taskStatus:{t1:task.value.status},reportApi:api,onTask:(id,opts)=>{links.push([id,opts]);artifactTarget.value={taskId:id,versionId:opts?.versionId,view:opts?.view}}}))));
        mount('#detail',()=>h(TaskDetail,{task:task.value,employeeId:'e1',api,artifactTarget:artifactTarget.value,readonly:!canEdit.value,act:(action,value)=>{controls.push([action,value]);return true}}));
        mount('#work',()=>h(WorkPanel,{employeeId:'e1',api,readonly:true,running:[task.value].filter(isRunningTask),waiting:[task.value].filter(isWaitingTask),attention:[task.value].filter(needsAttention),history:[task.value].filter(isEnded)}));
        await settle();
        check(document.querySelector('#chat .chat-version-card')?.textContent.includes('后台复核中 · 草稿未验收'),'chat pending state missing');
        check(document.querySelector('#detail [aria-label="后台复核中"]'),'pending is not rendered as user task');
        check(document.querySelector('#detail .draft-preview')?.textContent.includes('合成报告正文'),'pending report not readable immediately');
        check(document.querySelector('#detail a[download]')?.getAttribute('href')==='/api/employees/e1/tasks/t1/delivery-versions/v1/files/0','pending attachment not bound to exact version');
        check(!buttons('#detail','重新核查').length && !document.querySelector('#detail [aria-label="核查暂停"]'),'pending shows a false retry request');
        check(!buttons('#detail','接受本版草稿并停止复核').length,'read-only viewer must not accept pending draft');
        canEdit.value=true; await settle();
        buttons('#detail','接受本版草稿并停止复核')[0].click(); await settle();
        check(!controls.length,'opening confirmation must not mutate task');
        buttons('#detail','确认接受本版')[0].click(); await settle();
        check(JSON.stringify(controls)==='[["accept_unverified_draft","draft-v1"]]','must submit exact immutable draft id');
        canEdit.value=false; await settle();

        check(document.querySelector('#work [data-task-id="t1"]')?.textContent.includes('后台复核中'),'work panel lacks active pending row');
        check([...document.querySelectorAll('#work [role=tab]')].some(b=>b.textContent.includes('进行中') && b.textContent.includes('1')),'active work count incorrect');
        document.querySelector('#chat .chat-version-link').click(); await settle();
        check(links.at(-1)[0]==='t1' && links.at(-1)[1].versionId==='v1','chat deep link did not retain exact version');
        refresh('review_paused','review_unavailable',['unknown_evidence']);
        durable.value=[{role:'assistant',seq:1,progress:true,topicTaskId:'t1',tasks:[{id:'t1',title:pending.title,status:'review_paused'}],text:'本次复核未完成，原稿保留。',deliveryReviewStatus:'review_unavailable',deliveryVersion:state()}];
        await settle();
        check(!document.querySelector('#detail [aria-label="后台复核中"]'),'failed review still labelled pending');
        check(document.querySelector('#detail .draft-preview')?.textContent.includes('合成报告正文'),'lost original draft after reviewer failure');
        check(document.querySelector('#detail').textContent.includes('复核异常 · 原稿保留'),'missing explicit failure label');
        for(const [status,reason,label] of [['program_validated',['program_proof'],'程序校验 · 未调用 AI 复核'],['skipped_low_risk',['low_risk_text'],'低风险 · 未进行 AI 复核']]){
          refresh('done',status,reason);
          durable.value=[{role:'assistant',seq:2,delivery:true,topicTaskId:'t1',tasks:[{id:'t1',title:pending.title,status:'done'}],deliveryQuality:'full',text:'合成报告正文，连续可查。',deliveryReviewStatus:status,deliveryVersion:state(),deliveryReviewReason:reason}];
          await settle();
          check(document.querySelector('#chat .chat-review-state')?.textContent.includes(label),'chat lacks distinct final review policy');
          check(document.querySelector('#detail').textContent.includes(label),'detail lacks distinct final review policy');
          check(document.querySelector('#work [data-task-id="t1"]')?.textContent.includes(label),'work panel lacks distinct final review policy');
          check(document.querySelector('#detail .version-entry')?.textContent.includes(label),'version does not preserve review provenance');
        }
        for(const theme of ['ink-light','ink-dark']){document.documentElement.dataset.theme=theme;await settle();for(const el of document.querySelectorAll('.chat-version-card,.chat-review-state,.version-entry,.task-row'))check(el.scrollWidth<=el.clientWidth+2,'overflow '+theme+' '+innerWidth+' '+el.className)}
        check(innerWidth===Number(new URLSearchParams(location.search).get('width')),'unexpected viewport '+innerWidth);
        result.textContent='ok';
      } catch(e){result.textContent=e.stack||String(e)}
    `);
    await server.listen(); const address=server.httpServer!.address(); assert(address&&typeof address!=="string");
    for(const width of [390,1280]){
      const url:string=`http://127.0.0.1:${address.port}/.tmp/${basename(dir)}/index.html?width=${width}`;
      const browser=process.env.VEGA_CHROME_PATH||"C:/Program Files/Google/Chrome/Application/chrome.exe";
      const {stdout}:{stdout:string}=await run(browser,["--headless=new","--no-sandbox","--disable-gpu",`--window-size=${width},900`,"--user-data-dir="+join(dir,`profile-${width}`),"--virtual-time-budget=10000","--dump-dom",url],{timeout:45000,maxBuffer:4<<20,windowsHide:true});
      const report:string|undefined=stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1]; assert.equal(report,"ok",`${width}px: ${report||"fixture did not return a result"}`);
    }
  }finally{await server.close();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100})}
});
