import {createApp,h,nextTick,vaporInteropPlugin,ref} from 'vue';
import ChatMessage from '/web/src/ChatMessage.vue';
import DeliveryVersions from '/web/src/DeliveryVersions.vue';
import {foldChatVersionCards} from '/shared/chat-version-cards';
import '/web/src/style.css';
import {sqliteText,sqliteVersion,sqliteDetail,sqliteClaims} from './chat-export-reading-fixture.js';
const mode=new URLSearchParams(location.search).get('mode');
const check=(v,m)=>{if(!v)throw Error(m);};
const wait=async(ms=30)=>{await nextTick();await new Promise(r=>setTimeout(r,ms));await nextTick();};
const v2={...sqliteVersion,id:'sqlite-version-2',number:2,bodyChars:15,hostAcceptance:{...sqliteVersion.hostAcceptance,digest:'pr-'+'8'.repeat(64)}};
const d2={...sqliteDetail,...v2,text:sqliteText+'\n\nV2 独立新增正文。',body:'V2 独立新增正文。'};
const emptyVersion={...v2,id:'sqlite-empty',number:3,bodyChars:0,chars:0};
const reports=new Map([[sqliteVersion.id,sqliteDetail],[v2.id,d2],[emptyVersion.id,{...emptyVersion,text:'',body:''}]]);
const completion='独立保存的验证事项，未追加任何语义证明。';
const taskFor=(v,d)=>({id:'sqlite-task',employeeId:'sqlite-bot',title:'SQLite 事务核对',text:'仅查 SQLite 官方文档网页。',status:'done',createdAt:1,
  summary:'本版摘要。',deliveryQuality:'partial',deliveryReviewStatus:'host_partial',
  caveats:['当前没有复测跨主机条件。'],deliverable:d.text,result:d.text+'\n\n---\n\n**验证证据**\n\n'+completion,
  completion,hostAcceptance:v.hostAcceptance,deliveryVersions:[v],deliverableFiles:[{name:'schema.txt',url:'/api/files/employees/sqlite-bot/sqlite-task/deliverables/a/schema.txt',size:26,mime:'text/plain'}]});
const rowFor=v=>({role:'assistant',seq:v.number,at:1000+v.number,text:'本版摘要。',delivery:true,deliveryQuality:'partial',conclusion:'success',deliveryReviewStatus:'host_partial',
  topicTaskId:'sqlite-task',taskNoticeId:'notice-'+v.number,deliveryVersion:v,tasks:[{id:'sqlite-task',title:'SQLite 事务核对',status:'done'}],
  files:[{name:'schema.txt',url:'/api/files/employees/sqlite-bot/sqlite-task/deliverables/a/schema.txt',size:26,mime:'text/plain'}]});
const rows=ref([rowFor(sqliteVersion)]), task=ref(taskFor(sqliteVersion,sqliteDetail)),apiOn=ref(true),readonlyApi=ref(false),fallbackApi=ref(false),viewer=ref('reader-1');
const requests=[],queue=[],submits=[],downloads=[],blobs=[],tabs=[],prints=[],errors=[];
let hold=false,deny=false,wrong=false,fallbackWrong=false;
const fallback=async()=>fallbackWrong?{...task.value,hostAcceptance:{digest:'different'}}:task.value;
const api=(path,method,_,options)=>{
 check(method==='GET'&&!path.includes('/proof?'),'unexpected proof access or write '+path);
 check(path.startsWith('/employees/sqlite-bot/tasks/sqlite-task/delivery-versions/'),'wrong task scope '+path);
 requests.push(path);
 const value=reports.get(path.split('/').at(-1));check(value,'wrong version '+path);
 if(deny)return Promise.reject(Error('permission revoked'));
 if(hold)return new Promise((resolve,reject)=>queue.push({resolve,reject,signal:options.signal,value}));
 return Promise.resolve(wrong?{...value,hostAcceptance:{...value.hostAcceptance,digest:'wrong'}}:value);
};
const app=createApp({render:()=>h('main',{class:'chat-scroll'},foldChatVersionCards(rows.value).map(m=>h(ChatMessage,{key:m.chatVersionCard?.key||m.seq,message:m,employeeId:'sqlite-bot',name:'测试 BOT',viewerId:viewer.value,taskStatus:{'sqlite-task':'done'},tasks:[task.value],reportApi:apiOn.value?api:undefined,publicationApi:readonlyApi.value?api:undefined,loadTask:fallbackApi.value?fallback:undefined,quotable:true})))});
app.use(vaporInteropPlugin);app.config.errorHandler=e=>errors.push(String(e.stack||e));app.mount('#fixture');
const open=window.open, submit=HTMLFormElement.prototype.submit, create=URL.createObjectURL,click=HTMLAnchorElement.prototype.click,append=HTMLBodyElement.prototype.appendChild;
window.open=()=>{const t={document:document.implementation.createHTMLDocument('reserved'),closed:false,close(){this.closed=true;}};tabs.push(t);return t;};
HTMLFormElement.prototype.submit=function(){submits.push({target:this.target,html:this.querySelector('input[name=html]')?.value,employee:this.querySelector('input[name=employeeId]')?.value,task:this.querySelector('input[name=taskId]')?.value});};
URL.createObjectURL=blob=>{blobs.push(blob);return 'blob:fixture-'+blobs.length;};HTMLAnchorElement.prototype.click=function(){if(this.download)downloads.push(this.download);};
HTMLBodyElement.prototype.appendChild=function(el){const ret=append.call(this,el);if(el.tagName==='IFRAME')el.contentWindow.print=()=>prints.push(el.contentDocument.documentElement.outerHTML);return ret;};
const button=(txt)=>[...document.querySelectorAll('#fixture button')].find(b=>b.textContent.trim()===txt||b.getAttribute('aria-label')===txt);
const press=async(txt)=>{const b=button(txt);check(b&&!b.disabled,'missing or disabled '+txt+'; '+document.querySelector('#fixture').innerText);b.click();await wait();check(!errors.length,errors.join(';'));};
const hasRefs=html=>html?.includes('id="vega-ref-1"')&&html.includes('id="vega-ref-2"')&&
  html.includes('出处类型：采集返回')&&html.includes('报告原句')&&html.includes('SQLITE_BUSY）。<sup>')&&
  html.includes('独立保存的验证事项')&&html.includes('schema.txt')&&!html.includes('/proof?')&&!html.includes(sqliteVersion.hostAcceptance.facts[0].proofRef);
(async()=>{
 await wait();check(!errors.length,errors.join(';'));check(!requests.length,'eager version GET on chat');
 await press('HTML 预览');
 check(requests.length===1&&tabs.length===1&&submits.length===1&&submits[0].target==='_self'&&submits[0].employee==='sqlite-bot'&&submits[0].task==='sqlite-task','wrong quick preview route');
 check(hasRefs(submits[0].html),'quick preview lost the exact frozen citation and visible appendix');
 check(submits[0].html.includes('当前没有复测跨主机条件')&&!submits[0].html.includes('V2 独立新增正文'),'missing caveat or wrong revision');
 if(mode==='screenshot'){
   app.unmount();document.querySelector('#fixture').innerHTML='';const preview=document.createElement('iframe');
   preview.style.cssText='border:0;width:100%;height:100vh;display:block';preview.srcdoc=submits[0].html;document.querySelector('#fixture').appendChild(preview);
   await new Promise(r=>setTimeout(r,130));check(preview.contentDocument.body.scrollWidth<=innerWidth+1,'actual rendered preview overflow');document.querySelector('#result').textContent='PASS';return;
 }
 await press('导出完整结果');await press('HTML');await wait();
 check(requests.length===2&&downloads.length===1&&downloads[0].endsWith('.html')&&hasRefs(await blobs.at(-1).text()),'quick download omitted canonical refs');
 await press('导出完整结果');await press('PDF');await wait(250);
 check(requests.length===3&&prints.length===1&&prints[0].includes('id="vega-ref-1"')&&prints[0].includes('schema.txt')&&prints[0].includes(completion),'quick PDF omitted refs or appendix');
 // On-going V1 read must never publish V2 (or leave V1 popup active).
 hold=true;await press('HTML 预览');check(queue.length===1&&tabs.length===2,'unreserved delayed popup or duplicate GET');
 rows.value=[rowFor(sqliteVersion),rowFor(v2)];task.value=taskFor(v2,d2);await wait();
 check(queue[0].signal.aborted&&tabs.at(-1).closed,'old exact request or popup not cancelled');queue.shift().resolve(sqliteDetail);await wait();
 check(submits.length===1,'stale preview published after revision update');
 hold=false;await press('HTML 预览');check(submits.length===2&&submits.at(-1).html.includes('V2 独立新增正文。'),'new view cannot export its own version');
 // A slow archived image fetch happens after the exact read. Its completion
 // must still respect the current viewer/version before triggering a download.
 const imgPath='/api/blobs/blob-scope-image',imageVersion={...v2,id:'sqlite-with-image',hostAcceptance:{...v2.hostAcceptance,digest:'pr-'+'9'.repeat(64)}};
 const imageDetail={...d2,...imageVersion,text:d2.text+'\n\n![截图]('+imgPath+')'};
 reports.set(imageVersion.id,imageDetail);rows.value=[rowFor(imageVersion)];task.value=taskFor(imageVersion,imageDetail);await wait();
 const originalFetch=window.fetch;let releaseImage;
 window.fetch=(path,options)=>String(path).includes(imgPath)?new Promise(resolve=>{releaseImage=resolve;}):originalFetch(path,options);
 try{
   await press('导出完整结果');await press('HTML');check(releaseImage,'archived image was not requested');
   viewer.value='reader-img';await wait();releaseImage(new Response(new Uint8Array([137,80,78,71]),{headers:{'Content-Type':'image/png'}}));await wait();
   check(downloads.length===1,'archive image completion published a stale report');
 }finally{window.fetch=originalFetch;}
 rows.value=[rowFor(v2)];task.value=taskFor(v2,d2);await wait();
 // Fresh permission read; never reuse the previous authorized response.
 deny=true;await press('HTML 预览');check(submits.length===2&&tabs.at(-1).closed,'revoked permission published');
 deny=false;wrong=true;await press('导出完整结果');await press('HTML');check(downloads.length===1,'digest mismatch published');wrong=false;
 hold=true;await press('HTML 预览');check(queue.length===1,'expected one pending GET');viewer.value='reader-2';await wait();
 check(tabs.at(-1).closed&&queue[0].signal.aborted,'changed viewer retained previous publication');queue.shift().resolve(d2);await wait();check(submits.length===2,'wrong viewer publication');hold=false;
 // Read-only surfaces have one read-only exact GET, but no mutation API.
 apiOn.value=false;readonlyApi.value=true;await wait();await press('HTML 预览');
 check(submits.length===3&&hasRefs(submits.at(-1).html),'read-only publication lost exact refs');
 // Legacy integrations with only an authorized task loader cannot invent frozen
 // refs; exact accepted digest and version must match, and the limitation is clear.
 readonlyApi.value=false;fallbackApi.value=true;await wait();const fallbackReads=requests.length;
 await press('HTML 预览');check(submits.length===4&&requests.length===fallbackReads&&submits.at(-1).html.includes('本次未读取冻结')&&!submits.at(-1).html.includes('id="vega-ref-1"'),'authorized task-only fallback changed or claims invented');
 fallbackWrong=true;await press('HTML 预览');check(submits.length===4&&tabs.at(-1).closed,'mismatched accepted task fallback published');fallbackWrong=false;
 fallbackApi.value=false;apiOn.value=true;await wait();
 // No server proof lookup or fresh version GET for an ordinary nonversioned chat.
 const before=requests.length, legacy={...rowFor(v2),seq:3,text:'普通交付正文。',taskNoticeId:undefined,deliveryVersion:undefined};
 rows.value=[legacy];task.value={...task.value,deliveryVersions:[],result:'普通交付正文。',deliverable:'普通交付正文。',summary:'普通交付正文。',completion:''};await wait();
 await press('HTML 预览');check(requests.length===before&&submits.length===5&&submits.at(-1).html.includes('普通交付正文。'),'legacy unversioned export made unnecessary version read');
 // Pure chat messages do not get export controls or fetch an evidence bundle.
 rows.value=[{role:'assistant',seq:4,at:1004,text:'普通聊天。'}];await wait();check(!button('HTML 预览')&&requests.length===before,'ordinary chat exported a report');
 app.unmount();document.querySelector('#fixture').textContent='';
 const b=createApp({render:()=>h(DeliveryVersions,{employeeId:'sqlite-bot',taskId:'sqlite-task',versions:[sqliteVersion,emptyVersion],api,title:'SQLite 事务核对'})});
 b.use(vaporInteropPlugin);b.mount('#fixture');await wait();
 const meta=[...document.querySelectorAll('.version-meta')].map(e=>e.textContent);
 check(meta.some(t=>t.includes('无独立正文 · 快照 0 字符'))&&meta.some(t=>t.includes('无独立正文 · 快照 '+sqliteText.length.toLocaleString()+' 字符')),'misleading character count '+meta.join(';'));
 const entries=[...document.querySelectorAll('.version-entry')];
 const show=row=>[...row.querySelectorAll('button')].find(btn=>btn.textContent.trim()==='查看正文');
 show(entries.at(-1)).click();await wait();
 [...entries.at(-1).querySelectorAll('button')].find(btn=>btn.textContent.trim()==='原文').click();await wait();
 check(entries.at(-1).querySelector('.draft-raw')?.textContent===sqliteText,'visible fallback raw text changed');
 show(entries[0]).click();await wait();
 check(entries[0].innerText.includes('本版正文为空。')&&!entries[0].querySelector('.draft-body'),'truly empty body fabricated');
 check(document.body.scrollWidth<=innerWidth+1,'history pane overflow'); b.unmount();
 document.querySelector('#result').textContent='PASS';
})().catch(e=>document.querySelector('#result').textContent=String(e.stack||e)).finally(()=>{window.open=open;HTMLFormElement.prototype.submit=submit;URL.createObjectURL=create;HTMLAnchorElement.prototype.click=click;HTMLBodyElement.prototype.appendChild=append;});
