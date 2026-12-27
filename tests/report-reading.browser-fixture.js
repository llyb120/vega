import {createApp,h,nextTick,vaporInteropPlugin,ref} from 'vue';
import DeliveryVersions from '/web/src/DeliveryVersions.vue';
import TaskDetail from '/web/src/TaskDetail.vue';
import {frozenVersionDocument} from '/web/src/version-export.js';
import {buildResultHtmlDocument} from '/web/src/html-preview.js';
import '/web/src/style.css';
import {version,detail,lines,sampleProof} from './report-reading-fixture.js';
const qs=new URLSearchParams(location.search), mode=qs.get('mode'),requests=[];
let revoked=false,waitForProof;
const settle=async()=>{await new Promise(r=>setTimeout(r,30));await nextTick();};
const check=(v,s)=>{if(!v)throw Error(s);};
const api=async(p,m)=>{
 check(m==='GET','unexpected write');requests.push(p);
 if(p.includes('/proof?')){if(revoked)throw Error('revoked');if(waitForProof)await waitForProof;return sampleProof;}
 if(p.endsWith('/'+version.id))return detail;throw Error('incorrect scope/version');
};
const app=createApp({render:()=>h(DeliveryVersions,{employeeId:'sample',taskId:'test',versions:[version],targetVersion:version.id,api,title:'基础版计费对比'})});
app.use(vaporInteropPlugin);app.config.errorHandler=e=>document.querySelector('#result').textContent=String(e.stack||e);
app.mount('#fixture');const timeout=Date.now()+12000;
(async()=>{
 let reader;while(!(reader=document.querySelector('.report-reading'))&&Date.now()<timeout)await settle();
 check(reader,'frozen version did not open');
 for(let i=0;i<10&&!reader.querySelector('button[data-report-note]');i++)await settle();
 const marks=()=>[...reader.querySelectorAll('button[data-report-note]')], dlg=()=>reader.querySelector('dialog'), quote=()=>dlg().querySelector('blockquote')?.textContent;
 check(marks().length===5,'expected five marked statements; '+reader.innerText);
 check(!requests.some(p=>p.includes('/proof?')),'fetched raw evidence before interaction');
 const find=i=>marks().find(b=>b.parentNode.textContent.includes(lines[i]));
 if(mode==='before')throw Error('before is generated against baseline separately');
 if(mode==='report'){await settle();document.querySelector('#result').textContent='PASS';return;}
 find(0).focus();find(0).click();await settle();
 check(dlg().open && quote()===lines[0]&&!dlg().innerText.includes('RAW_TRANSPORT'),'wrong or missing exact source or not open');
 if(mode==='source'){document.querySelector('#result').textContent='PASS';return;}
 dlg().querySelector('.reading-close').click();await settle();check(document.activeElement===find(0),'keyboard focus not restored');
 find(2).click();await settle();check(dlg().open&&dlg().querySelectorAll('.reading-premises button').length===2,'missing real inference premises');
 dlg().querySelectorAll('.reading-premises button')[1].click();await settle();check(dlg().querySelector('.reading-exact')?.textContent.includes('前提 [2] 逐字一致')&&dlg().querySelectorAll('.reading-premises button')[1].textContent.includes(lines[1]),'wrong premise quote');
 check(document.body.scrollWidth<=innerWidth+1&&dlg().scrollWidth<=dlg().clientWidth+1,'horizontal overflow');
 if(mode==='path'){document.querySelector('#result').textContent='PASS';return;}
 dlg().querySelector('.reading-close').click();await settle();revoked=true;find(0).click();await settle();check(!quote()&&dlg().innerText.includes('无权查看'),'revoked raw reused');dlg().querySelector('.reading-close').click();await settle();
 find(3).click();await settle();check(!quote()&&dlg().innerText.includes('没有这句话可核对的'),'missing claim falsely proven');dlg().querySelector('.reading-close').click(); await settle();
 const raw=[...document.querySelectorAll('.body-view-toggle button')].find(b=>b.innerText==='原文');raw.click();await settle();check(document.querySelector('.draft-raw').textContent===detail.text&&!document.querySelector('[data-report-note]'),'original report changed or markers survived switch');
 // Normal TaskDetail entry, including an unopened report, a pending version GET,
 // an intervening task switch, and a revoked authorization before export.
 app.unmount();document.querySelector('#fixture').textContent='';
 const mainTask=id=>({id:'same-task',title:'任务 '+id,text:'比较价格 '+id,status:'done',createdAt:1,deliveryQuality:'full',deliveryReviewStatus:'host_checked',hostAcceptance:version.hostAcceptance,deliveryVersions:[{...version,id:version.id+id}],result:detail.text,summary:'交付概述 '+id,deliverable:detail.text});
 const current=ref(mainTask('A'));let queue=[],resolved=[],downloads=[];
 const front=(path,method,_,options)=>{check(method==='GET','unexpected task write');return new Promise((resolve,reject)=>{queue.push({path,resolve,reject,signal:options.signal});});};
 const a2=createApp({render:()=>h(TaskDetail,{task:current.value,api:front,employeeId:'sample'})});a2.use(vaporInteropPlugin);a2.mount('#fixture');await settle();
 const container=document.querySelector('#fixture'), menu=()=>container.querySelector('.result-export-menu');
 const clickExport=async()=>{const trigger=[...container.querySelectorAll(".delivery-panel button")].find(b=>b.textContent.trim()==="导出");check(trigger,"cannot find current report export");trigger.click();await settle();check(menu(),"current report export menu not open");[...menu().querySelectorAll('button')].find(b=>b.innerText==='HTML').click();await settle();};
 const originalAnchor=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){if(this.download)downloads.push(this.download);else originalAnchor.call(this);};
 const originalOpen=window.open, originalSubmit=HTMLFormElement.prototype.submit;let tabs=[];
 window.open=()=>{let d=document.implementation.createHTMLDocument('preview');const t={document:d,closed:false,close(){this.closed=true;}};tabs.push(t);return t;};
 HTMLFormElement.prototype.submit=function(){resolved.push({target:this.target,html:this.querySelector('input[name=html]')?.value,title:this.querySelector('input[name=title]')?.value});};
 try{
   check(!queue.length,'collapsed report fetched evidence without user action');
   await clickExport();check(queue.length===1,'export not waiting for A');
   current.value=mainTask('B');await settle();{const q=queue.shift();q.resolve({...detail,id:q.path.split('/').at(-1)});}await settle();
   check(!downloads.length&&!resolved.length,'A request delivered B after task switch');
   container.querySelector('.result-preview').click();await settle();check(queue.length===1&&tabs.length===1,'fresh preview did not reserve the target and request evidence');{const q=queue.shift();q.resolve({...detail,id:q.path.split('/').at(-1)});}await settle();
   check(resolved.length===1&&resolved[0].target==='_self'&&resolved[0].html.includes('id="vega-ref-1"')&&resolved[0].title.includes('B'),'fresh preview omitted frozen references or mixed scope');
   current.value=mainTask('C');await settle();
   const box=container.querySelector('.delivery-panel .result-body');box.open=true;await settle();check(queue.length===1,'body should issue one scoped read');
   container.querySelector('.result-preview').click();await settle();check(queue.length===1,'duplicated in-flight grant read');queue.shift().reject(Error('revoked'));await settle();
   check(resolved.length===1&&tabs.at(-1).closed,'denied body still published or popup not closed');
 }finally{HTMLAnchorElement.prototype.click=originalAnchor;window.open=originalOpen;HTMLFormElement.prototype.submit=originalSubmit;a2.unmount();}
 // The same frozen sidecar goes through the real version reader and offline exporter.
 const sent=['甲版记录：🟢 stable。','乙版记录：beta。'],refs=['1','2'].map(n=>'pr-'+n.repeat(64));
 const unknown={...version.hostAcceptance,scope:'unknown',requiredCount:0,coverage:{...version.hostAcceptance.coverage,denominator:null},facts:refs.map((proofRef,i)=>({id:'obs'+i,state:'observed',proofRef}))};
 const v3={...version,id:'ordered-mixed',hostAcceptance:unknown},listText='- '+sent[0]+'\r\n7) '+sent[1];
 const cites=sent.map((text,i)=>({claimId:'r-'+String(i+1).repeat(64),text,surface:'list_item',proofRef:refs[i],citationState:i?'tool_output':'native_observation'}));
 const dv={...v3,text:listText,body:'',hostReportCitations:cites},reads=[];
 const listApi=async(p,m)=>{check(m==='GET','unexpected write');reads.push(p);
   if(p.includes('/proof?'))return {result:'do not print',reportCitationExcerpts:cites.map((c,i)=>({claimId:c.claimId,text:'原始来源 '+(i+1)}))};
   check(p.endsWith('/'+v3.id),'wrong exact version');return dv;};
 const listApp=createApp({render:()=>h(DeliveryVersions,{employeeId:'sample',taskId:'list',versions:[v3],targetVersion:v3.id,api:listApi,title:'版本对比'})});
 listApp.use(vaporInteropPlugin);listApp.mount('#fixture');await settle();
 const listMarks=()=>[...document.querySelectorAll('.report-reading li > button[data-report-note]')];
 for(let k=0;k<20&&listMarks().length<2;k++)await settle();
 check(listMarks().length===2&&!reads.some(p=>p.includes('/proof?')),'expected two inline report-only refs without eager reads');
 for(const [i,b] of listMarks().entries())check(b.textContent==='['+(i+1)+']'&&b.parentNode.textContent===sent[i]+b.textContent,'marker on wrong list item');
 listMarks()[1].click();await settle();check(document.querySelector('.report-reading dialog blockquote')?.textContent==='原始来源 2','wrong exact report quote');
 check(document.body.scrollWidth<=innerWidth+1,'list overflow');
 const html=buildResultHtmlDocument(frozenVersionDocument(dv,v3)),offline=new DOMParser().parseFromString(html,'text/html');
 check([...offline.querySelectorAll('li > sup > a')].map(a=>a.textContent+'='+a.hash).join(',')==='[1]=#vega-ref-1,[2]=#vega-ref-2'&&!!offline.querySelector('#vega-ref-2')&&!html.includes(refs[0])&&!html.includes('/proof?'),'incorrect static list anchors or leaked capabilities');
 listApp.unmount();
 // New exact rich-version location uses the same real version reader,
 // actual report renderer, and version-scoped proof request.
 const rawRich=['本次 **不包含** 附加费。','可能返回 `SQLITE_BUSY`，并非成功。','| Alpha | **8** | 不含税 |'];
 const richVisible=['本次 不包含 附加费。','可能返回 SQLITE_BUSY，并非成功。','方案：Alpha；金额（元）：8；限制：不含税'];
 const richText=[rawRich[0],'','- '+rawRich[1],'','| 方案 | 金额（元） | 限制 |','|---|---|---|',rawRich[2]].join('\n');
 const rrefs=['4','5','6'].map(n=>'pr-'+n.repeat(64));
 const av={...unknown,facts:rrefs.map((proofRef,i)=>({id:'rich'+i,state:'observed',proofRef}))};
 const vr={...v3,id:'rich-exact',hostAcceptance:av};
 const rc=richVisible.map((text,i)=>({claimId:'r-'+String(i+4).repeat(64),text,raw:rawRich[i],surface:['rich_line','rich_list_item','table_row'][i],proofRef:rrefs[i],citationState:'tool_output'}));
 const dr={...vr,text:richText,hostReportCitationLocationMisses:1,hostReportCitations:rc};
 let denied=false;const rr=[];
 const rapi=async(p,m)=>{check(m==='GET','unexpected mutation');rr.push(p);if(p.includes('/proof?')){if(denied)throw Error('revoked');return {result:'not displayed',reportCitationExcerpts:rc.map((c,i)=>({claimId:c.claimId,text:'对应原始来源 '+(i+1)}))};}check(p.endsWith('/'+vr.id),'wrong rich publication route');return dr;};
 const rapp=createApp({render:()=>h(DeliveryVersions,{employeeId:'sample',taskId:'rich',versions:[vr],targetVersion:vr.id,api:rapi,title:'丰富结论'})});
 rapp.use(vaporInteropPlugin);rapp.mount('#fixture');await settle();
 const rms=()=>[...document.querySelectorAll('.report-reading .markdown-body [data-report-note]')];
 for(let k=0;k<20&&rms().length<3;k++)await settle();
 check(rms().length===3&&!rr.some(p=>p.includes('/proof?')),'rich refs absent or eagerly fetched');
 check(rms()[0].parentElement.querySelector('strong')?.textContent==='不包含','bold marker wrong');
 check(rms()[1].parentElement.querySelector('code')?.textContent==='SQLITE_BUSY','code marker wrong');
 check(rms()[2].parentElement.cellIndex===2&&rms()[2].parentElement.textContent==='不含税[3]','table marker not on entire actual row');
 check(document.querySelector('.report-reading .summary-gap')?.textContent.includes('另有 1 条'),'missing location notice');
 if(mode==='rich-shot'){document.querySelector('#result').textContent='PASS';return;}

 rms()[2].click();await settle();
 check(document.querySelector('.report-reading dialog h3')?.textContent===richVisible[2],'table proof dialog lacks header context');
 check(document.querySelector('.report-reading dialog blockquote')?.textContent==='对应原始来源 3','wrong rich exact source');
 document.querySelector('.reading-dialog .reading-close').click();await settle();denied=true;
 rms()[0].click();await settle();check(document.querySelector('.reading-dialog [role=status]')?.textContent.includes('无权'),'revoked rich evidence leaked');
 document.querySelector('.reading-close').click();await settle();
 const rh=buildResultHtmlDocument(frozenVersionDocument(dr,vr)),ro=new DOMParser().parseFromString(rh,'text/html');
 check(ro.querySelector('td:last-child sup a')?.hash==='#vega-ref-3'&&ro.querySelector('#vega-ref-3')?.textContent.includes(richVisible[2])&&!rh.includes(rrefs[2]),'wrong rich offline location or leaked proof ref');
 check(document.body.scrollWidth<=innerWidth+1,'rich mobile overflow');rapp.unmount();
 document.querySelector('#result').textContent='PASS';
})().catch(e=>document.querySelector('#result').textContent=String(e.stack||e));
