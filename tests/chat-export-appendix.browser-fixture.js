import {createApp,h,nextTick,vaporInteropPlugin,ref} from 'vue';
import ChatMessage from '/web/src/ChatMessage.vue';
import '/web/src/style.css';
import data from './data.json';
const {full,compact,newer,compactNewer,d1,d2,v1,v2,completion,newerCompletion}=data;
const check=(v,m)=>{if(!v)throw Error(m);},wait=async(ms=28)=>{await nextTick();await new Promise(r=>setTimeout(r,ms));await nextTick();};
const row=v=>({role:'assistant',seq:v.number,at:1000+v.number,text:'SQLite 核验摘要。',delivery:true,deliveryQuality:'partial',conclusion:'success',deliveryReviewStatus:'host_partial',topicTaskId:full.id,taskNoticeId:'notice-'+v.number,deliveryVersion:v,tasks:[{id:full.id,title:full.title,status:'done'}]});
const task=ref(compact),message=ref(row(v1)),group=ref(undefined),viewer=ref('reader-a'),readerEmployee=ref('sqlite-bot'),apiOn=ref(true),loaderOn=ref(true);
const calls=[],submits=[],downloads=[],blobs=[],prints=[],tabs=[],errors=[],queued=[];
let payload=full,detailError=0,versionError=0,denyRecheck=false,hideRecheckedSources=false,hold=false;
const forbidden=status=>Object.assign(Error('受限或不可访问'),{status});
const prefix=()=>group.value?'/groups/'+encodeURIComponent(group.value)+'/tasks/sqlite-bot/sqlite-task':'/employees/sqlite-bot/tasks/sqlite-task';
const readDetail=(path,options,kind)=>{
 calls.push({kind,path});if(detailError)throw forbidden(detailError);
 if(hold)return new Promise(resolve=>queued.push({resolve,signal:options?.signal}));
 return payload;
};
const api=async(path,method,_,options)=>{
 check(method==='GET','unexpected mutation');check(path===prefix()||path.startsWith(prefix()+'/delivery-versions/'),'cross-scope GET '+path);
 if(path===prefix()){check(!!group.value,'unexpected private detail path rather than existing loader');return readDetail(path,options,'group-detail');}
 calls.push({kind:'version',path});
 if(versionError||denyRecheck&&calls.filter(x=>x.kind==='version').length>1)throw forbidden(versionError||403);
 if(path.endsWith('/'+v1.id))return hideRecheckedSources&&calls.filter(x=>x.kind==='version').length>1?{...d1,hostRequirementClaims:[],hostRequirementSources:[]}:d1;if(path.endsWith('/'+v2.id))return d2;throw Error('wrong version requested');
};
const loader=async(id,options)=>{check(id===full.id&&!group.value,'wrong private detail loader');return readDetail(prefix(),options,'private-detail');};
const app=createApp({render:()=>h(ChatMessage,{message:message.value,name:'Bot',employeeId:readerEmployee.value,taskStatus:{'sqlite-task':'done'},tasks:task.value?[task.value]:[],
  groupId:group.value,viewerId:viewer.value,reportApi:apiOn.value?api:undefined,loadTask:loaderOn.value?loader:undefined,quotable:true})});
app.use(vaporInteropPlugin);app.config.errorHandler=e=>errors.push(String(e.stack||e));app.mount('#fixture');
const open=window.open,submit=HTMLFormElement.prototype.submit,create=URL.createObjectURL,click=HTMLAnchorElement.prototype.click,append=HTMLBodyElement.prototype.appendChild;
window.open=()=>{const t={document:document.implementation.createHTMLDocument('reserved'),closed:false,close(){this.closed=true;}};tabs.push(t);return t;};
HTMLFormElement.prototype.submit=function(){submits.push(this.querySelector('input[name=html]')?.value||'');};
URL.createObjectURL=blob=>{blobs.push(blob);return 'blob:fixture-'+blobs.length;};
HTMLAnchorElement.prototype.click=function(){if(this.download)downloads.push(this.download);};
HTMLBodyElement.prototype.appendChild=function(el){const ret=append.call(this,el);if(el.tagName==='IFRAME')el.contentWindow.print=()=>prints.push(el.contentDocument.documentElement.outerHTML);return ret;};
const button=txt=>[...document.querySelectorAll('#fixture button')].find(b=>b.textContent.trim()===txt);
const press=async txt=>{const b=button(txt);check(b&&!b.disabled,'unavailable '+txt+' '+document.querySelector('#fixture').innerText);b.click();await wait();check(!errors.length,errors.join(';'));};
const counts=()=>calls.map(x=>x.kind).join(',');
const reset=()=>calls.length=0;
const limited=html=>html.includes('未能核对同一版本另存的验证记录')&&!html.includes(completion)&&!html.includes(newerCompletion)&&html.includes('id="vega-ref-1"')&&!html.includes('新版正文不可混入旧版');
const good=html=>html.includes('id="vega-ref-1"')&&html.includes(completion)&&html.includes('本版暂无跨主机验证。')&&!html.includes(newerCompletion)&&!html.includes('/proof?');
(async()=>{
 await wait();check(!calls.length,'eager task/version read');check(compact.reportOmitted&&!d1.text.includes(completion),'not the real lean fixture');
 await press('HTML 预览');check(counts()==='version,private-detail'&&good(submits.at(-1)),'compact chat omitted same-version completion; '+counts()+' '+submits.at(-1)?.slice(-200));
 reset();await press('导出完整结果');await press('HTML');await wait();check(counts()==='version,private-detail'&&downloads.length===1&&good(await blobs.at(-1).text()),'compact HTML download omitted validation');
 reset();await press('导出完整结果');await press('PDF');await wait(250);check(counts()==='version,private-detail'&&prints.length===1&&good(prints[0]),'compact PDF omitted validation');
 // A previous document export hydrates the component's local detail cache.
 reset();await press('导出完整结果');await press('DOCX');for(let i=0;i<20&&downloads.length<2;i++)await wait(25);
 check(counts()==='private-detail'&&downloads.at(-1)?.endsWith('.docx'),'document path did not hydrate detail');
 detailError=403;reset();const afterCached=submits.length;await press('HTML 预览');
 check(counts()==='version,private-detail'&&submits.length===afterCached&&tabs.at(-1).closed,'compact task reused cached validation after revocation');
 task.value=undefined;await wait();reset();await press('HTML 预览');check(counts()==='version,private-detail'&&submits.length===afterCached&&tabs.at(-1).closed,'absent task list reused cached validation after revocation');
 detailError=0;reset();await press('HTML 预览');check(counts()==='version,private-detail'&&good(submits.at(-1)),'absent list did not restore current exact authorized detail');
 task.value=full;await wait();reset();await press('HTML 预览');check(counts()==='version'&&good(submits.at(-1)),'already available full detail was redundantly loaded');
 // If only the old selected snapshot is current on this card, do not borrow
 // newer live completion, even before a full task request.
 task.value=compactNewer;payload=newer;await wait();reset();await press('HTML 预览');check(counts()==='version'&&limited(submits.at(-1)),'old selected snapshot borrowed newer fields');
 task.value={...compactNewer,status:'running'};await wait();reset();await press('HTML 预览');check(counts()==='version'&&limited(submits.at(-1)),'older freeze borrowed completion from an active newer task');
 task.value=compact;await wait();reset();await press('HTML 预览');check(counts()==='version,private-detail'&&limited(submits.at(-1)),'stale full detail borrowed newer fields');
 payload={...full,id:'wrong-task'};reset();await press('HTML 预览');check(limited(submits.at(-1)),'wrong task append accepted');
 payload={...full,employeeId:'wrong-employee'};reset();await press('HTML 预览');check(limited(submits.at(-1)),'wrong employee append accepted');
 payload={...full,group:{groupId:'unexpected'}};reset();await press('HTML 预览');check(limited(submits.at(-1)),'wrong group append accepted');
 payload=full;const sent=submits.length;
 versionError=403;reset();await press('HTML 预览');check(counts()==='version'&&submits.length===sent&&tabs.at(-1).closed,'denied version fetched task or published');
 versionError=0;detailError=403;reset();await press('HTML 预览');check(counts()==='version,private-detail'&&submits.length===sent&&tabs.at(-1).closed,'late denial reused earlier snapshot');
 detailError=401;reset();await press('HTML 预览');check(submits.length===sent&&tabs.at(-1).closed,'401 exported revoked data');
 detailError=503;reset();await press('HTML 预览');check(counts()==='version,private-detail'&&limited(submits.at(-1)),'unavailable supplement hidden or fabricated');
 detailError=404;reset();await press('HTML 预览');check(counts()==='version,private-detail,version'&&limited(submits.at(-1)),'not-found supplement did not recheck frozen ACL');
 hideRecheckedSources=true;reset();await press('HTML 预览');check(counts()==='version,private-detail,version'&&!submits.at(-1).includes('id="vega-ref-1"')&&submits.at(-1).includes('未能核对同一版本另存的验证记录'),'reauthorization reused stale source grants');hideRecheckedSources=false;
 denyRecheck=true;reset();let before=submits.length;await press('HTML 预览');check(submits.length===before&&tabs.at(-1).closed,'404 revocation hidden as an allowed export');
 denyRecheck=false;detailError=0;
 loaderOn.value=false;await wait();reset();await press('HTML 预览');check(counts()==='version'&&limited(submits.at(-1)),'no scoped detail loader was not honest');
 loaderOn.value=true;readerEmployee.value='different-bot';await wait();reset();await press('HTML 预览');check(counts()==='version'&&limited(submits.at(-1)),'wrong-bot private loader was queried');
 readerEmployee.value='sqlite-bot';await wait();hold=true;reset();before=submits.length;await press('HTML 预览');check(queued.length===1&&counts()==='version,private-detail','expected pending exact supplement');
 viewer.value='reader-b';await wait();check(queued[0].signal.aborted&&tabs.at(-1).closed,'viewer switch did not cancel supplemental read or popup');
 queued.shift().resolve(full);await wait();check(submits.length===before,'stale viewer appendix published');
 reset();await press('HTML 预览');check(queued.length===1,'expected next pending supplement');message.value=row(v2);task.value=compactNewer;await wait();
 check(queued[0].signal.aborted&&tabs.at(-1).closed,'version switch did not cancel pending appendix');queued.shift().resolve(full);await wait();check(submits.length===before,'old appendix published after switching');
 hold=false;payload=newer;reset();await press('HTML 预览');check(submits.at(-1).includes(newerCompletion)&&!submits.at(-1).includes(completion)&&counts()==='version,private-detail','new exact version did not get its own validation');
 // Group uses only the existing scoped group detail route, not the private
 // task loader, even when that function also happens to be present.
 message.value=row(v1);group.value='group-a';task.value={...compact,group:{groupId:'group-a'}};payload={...full,group:{groupId:'group-a'}};await wait();reset();
 await press('HTML 预览');check(counts()==='version,group-detail'&&calls.every(c=>c.path.startsWith('/groups/group-a/tasks/sqlite-bot/sqlite-task'))&&good(submits.at(-1)),'group appendix escaped original authorized scope');
 payload={...full,group:{groupId:'group-b'}};reset();await press('HTML 预览');check(counts()==='version,group-detail'&&limited(submits.at(-1)),'cross-group detail accepted');
 apiOn.value=false;await wait();reset();before=submits.length;await press('HTML 预览');check(!calls.length&&submits.length===before,'missing group API fell back to private task loader');
 document.querySelector('#result').textContent='PASS';
})().catch(e=>document.querySelector('#result').textContent=String(e.stack||e)).finally(()=>{app.unmount();window.open=open;HTMLFormElement.prototype.submit=submit;URL.createObjectURL=create;HTMLAnchorElement.prototype.click=click;HTMLBodyElement.prototype.appendChild=append;});
