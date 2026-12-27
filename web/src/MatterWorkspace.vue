<script setup vapor>
import {computed,nextTick,onBeforeUnmount,ref,shallowRef,watch} from "vue";
import Icon from "./Icon.vue";
import EmployeeAvatar from "./EmployeeAvatar.vue";
import {useOutbox,sharedOutboxStore} from "./use-outbox.js";
import MessageText from "./MessageText.vue";
import ReportReading from "./ReportReading.vue";
import {shortTime} from "./task-status.js";
import {filesArchiveBase} from "./markdown.js";
const props=defineProps({employeeId:String,name:String,avatar:String,api:Function,tasks:Array,preferredTaskId:String,readOnly:Boolean});
const emit=defineEmits(["open-task","select-anchor","close","open-chat"]);
const listing=ref(false),directory=shallowRef([]),directoryCursor=ref(""),selected=ref("");
const title=ref(""),cards=shallowRef([]),cursor=ref(""),detail=shallowRef(null),inline=shallowRef(null),problem=ref(""),busy=ref(false),busyDetail=ref(false),loaded=ref(false);
const archive=shallowRef([]),archiveCursor=ref(""),archiveOpen=ref(false);
const choice=computed(()=>directory.value.find(item=>item.id===selected.value));
const directoryRows=computed(()=>[...directory.value].sort((a,b)=>(b.recent?.at||b.createdAt||0)-(a.recent?.at||a.createdAt||0)));
const chronological=computed(()=>[...cards.value].reverse());
const detailScroll=ref(null),directoryScroll=ref(null),menu=ref(false),drafts=ref({}),replyNotice=ref("");
let directoryPosition=0,detailPosition=0;
const draft=computed({get:()=>drafts.value[selected.value]||"",set:value=>{drafts.value[selected.value]=value;}});
const outbox=useOutbox({key:()=>props.employeeId?`emp:${props.employeeId}`:"",store:sharedOutboxStore,readonly:()=>props.readOnly,
 send:message=>props.api("/employees/"+E(message._employeeId)+"/messages","POST",{text:message.text,clientMessageId:message.clientMessageId,matterReply:message.matterReply}),
 onSent:async(message,_result,ctx)=>{if(!ctx.isAlive())return;if(ctx.isCurrent()&&!dead){replyNotice.value="已发送，可在对话中继续查看回复。";void list(false,props.preferredTaskId,false);}
  try{const page=await props.api("/employees/"+E(message._employeeId)+"/chat?limit=20","GET");sharedOutboxStore.reconcile(ctx.key,page.messages,{active:page.running,markUnconfirmedOnIdle:false});}catch{}}
});
const pendingReplies=computed(()=>outbox.items.value.filter(m=>m.matterReply?.matterId===selected.value&&m.sendStatus!=="sent"));
const confirmedReply=ref(false),rsiHistory=ref(false);
const replyAvailable=computed(()=>!props.readOnly&&choice.value?.canReply===true&&confirmedReply.value);
async function sendMatterReply(){const c=choice.value,content=draft.value.trim();if(!c||!replyAvailable.value||!content)return;replyNotice.value="";
 try{const sent=outbox.enqueue({text:content,_employeeId:props.employeeId,matterReply:{matterId:c.id,anchorTaskId:c.anchor}});draft.value="";await sent;}catch(e){replyNotice.value=e?.message||"暂时无法发送。";}}
const outcomeLabel=item=>({report:item?.previous?"结论已更新":"结论报告已发布",step:item?.previous?"产物已更新":"产物已发布",intent:item?.current?"当前意图已确认":"意图有调整",clarification:"你补充了要求",decision:"等待你的决定"})[item?.kind]||"暂无已记录的进展";
const oneLine=(v,limit=48)=>typeof v==="string"&&v.trim()&&!/[\r\n]/.test(v)&&Array.from(v.trim()).length<=limit?v.trim():"";
function preview(item){if(!item)return "";return oneLine(item.text,compact.value?36:48)|| (item.kind==="step"?oneLine(item.title)||outcomeLabel(item):item.kind==="intent"?oneLine(item.title)||outcomeLabel(item):outcomeLabel(item));}
function latest(item){return cards.value.find(c=>c.kind!=="intent"||c.current)||item?.recent;}
function summary(item){const entry=item?.recent;return entry?(shortTime(entry.at)?shortTime(entry.at)+"：":"")+preview(entry):item?.historical?"历史成果与原始记录可查看":statusLabel(item);}
function relative(at){const diff=Math.max(0,Date.now()-Number(at));if(diff<60000)return "刚刚";if(diff<3600000)return Math.floor(diff/60000)+" 分钟前";if(diff<86400000)return Math.floor(diff/3600000)+" 小时前";if(diff<7*86400000)return Math.floor(diff/86400000)+" 天前";return shortTime(at);}
function entryTitle(item){if(item.kind==="step")return item.title||outcomeLabel(item);if(item.kind==="intent")return item.title||outcomeLabel(item);return outcomeLabel(item);}
function nodeDone(item){return ["report","step","clarification"].includes(item.kind)||item.kind==="intent"&&!item.current;}
function openEntry(item){if(item.historical){void showArchive();return;}detailPosition=detailScroll.value?.scrollTop||0;void open(item.key);}
async function closeEntry(){detail.value=null;inline.value=null;await nextTick();if(detailScroll.value)detailScroll.value.scrollTop=detailPosition;}

const recentResult=computed(()=>cards.value.find(c=>c.kind==="report"||c.kind==="step")?.key);
const hasCurrentIntent=computed(()=>cards.value.some(c=>c.kind==="intent"&&c.current));
const media=typeof window!=="undefined"?window.matchMedia("(max-width: 760px)"):null;
const compact=ref(!!media?.matches),mobileDetail=ref(!!props.preferredTaskId);
const showingDetail=computed(()=>!compact.value||mobileDetail.value);
const updateViewport=e=>{const was=showingDetail.value;compact.value=e.matches;if(!was&&showingDetail.value&&choice.value&&!loaded.value)void load();};
media?.addEventListener("change",updateViewport);
const statusLabel=item=>({working:"正在推进",waiting:"等待处理",queued:"尚待开始",quiet:"暂无进行中工作",unknown:"状态待确定"})[item?.activity]||"状态待确定";
let generation=0,directoryGeneration=0,directoryAbort=null,abort=null,detailAbort=null,dead=false;
const E=encodeURIComponent;
function invalidate(){confirmedReply.value=false;rsiHistory.value=false;++generation;abort?.abort();detailAbort?.abort();busyDetail.value=false;detail.value=null;inline.value=null;}
function clear(){cards.value=[];cursor.value="";title.value="";loaded.value=false;problem.value="";archive.value=[];archiveCursor.value="";archiveOpen.value=false;}
async function list(more=false,preferred=props.preferredTaskId,reload=true){
 const seq=++directoryGeneration,bot=props.employeeId;directoryAbort?.abort();if(!bot){listing.value=false;return;}
 const req=directoryAbort=new AbortController();listing.value=true;
 const pref=props.tasks?.find(t=>t.id===preferred)?.matterId,focus=selected.value||pref;
 const query=new URLSearchParams({view:"directory"});if(more&&directoryCursor.value)query.set("before",directoryCursor.value);
 // An authorized old canonical anchor can gain a genuine real matter on
 // its first host write. Preserve what the user selected, not its obsolete
 // display-only ID. The server resolves the actual row and scope again.
 const resolveOld=focus?.startsWith("old.")&&choice.value?.anchor;
 if(resolveOld)query.set("from",resolveOld);else if(focus)query.set("focus",focus);else if(preferred)query.set("from",preferred);
 try{
 const val=await props.api("/employees/"+E(bot)+"/matters"+(query.size?"?"+query:""),"GET",undefined,{signal:req.signal,priority:"high"});
 if(dead||seq!==directoryGeneration||bot!==props.employeeId)return;
 if(focus&&!resolveOld&&val.focused!==null&&val.focused?.id!==focus)throw Error("stale matter focus");
 const page=[...(more?directory.value.map(i=>i.id===focus?val.focused:i).filter(Boolean):[]),...val.items];
 // When the chosen matter is on an older page, the backend returns its
 // exact, currently authorized entry (one extra PK lookup) alongside the page.
 // Do not retain stale, unauthorized old selector entries on refresh.
 if(val.focused&&!page.some(i=>i.id===val.focused.id))page.push(val.focused);
 directory.value=[...new Map(page.map(i=>[i.id,i])).values()];directoryCursor.value=val.before||"";
 const candidate=val.focused||directory.value.find(i=>i.id===pref)||directory.value[0];
 if(!candidate){invalidate();clear();busy.value=false;selected.value="";loaded.value=true;return;}
 const changed=selected.value!==candidate.id;selected.value=candidate.id;
 if(showingDetail.value&&(changed||!more&&reload)){emit("select-anchor",candidate.anchor);await load();}
 else if(changed){invalidate();clear();busy.value=false;}

 }catch{if(seq===directoryGeneration&&!dead){invalidate();clear();directory.value=[];directoryCursor.value="";busy.value=false;problem.value="暂时无法打开事项。";}}
 finally{if(seq===directoryGeneration&&!dead)listing.value=false;}
}
async function readArchive(c,bot,token,append=false){
 const q=new URLSearchParams({view:"records",anchor:c.anchor,lane:"outcomes"});if(append&&archiveCursor.value)q.set("before",archiveCursor.value);
 const v=await props.api("/employees/"+E(bot)+"/matters?"+q,"GET",undefined,{signal:abort?.signal});
 if(dead||token!==generation)return;
 if(v.id!==c.id||!Array.isArray(v.records))throw Error("stale archive");
 archive.value=[...new Map([...(append?archive.value:[]),...v.records].map(r=>[r.task,r])).values()];archiveCursor.value=v.before||"";archiveOpen.value=true;
}
async function showArchive(more=false){
 const c=choice.value;if(!c)return;
 const token=generation;busyDetail.value=true;
 try{await readArchive(c,props.employeeId,token,more);}catch{if(token===generation)problem.value="暂时无法读取原记录。";}
 finally{if(token===generation)busyDetail.value=false;}
}
async function load(more=false){
 const c=choice.value;if(!c)return;
 const oldCursor=more?cursor.value:null,oldHeight=more?detailScroll.value?.scrollHeight||0:0,oldTop=more?detailScroll.value?.scrollTop||0:0;invalidate();const token=generation,mode="timeline",bot=props.employeeId;
 const req=abort=new AbortController();busy.value=true;if(!more)clear();else problem.value="";
 try{
 if(c.historical){
   // Old records have real original IDs but no proven publication-time matter
   // binding. Never claim their drafts or machine progress were publications.
   const q=new URLSearchParams({view:"records",anchor:c.anchor,lane:"intents"});if(oldCursor)q.set("before",oldCursor);
   const v=await props.api("/employees/"+E(bot)+"/matters?"+q,"GET",undefined,{signal:req.signal});
   if(dead||token!==generation)return;
   if(v.id!==c.id||!Array.isArray(v.records))throw Error("stale historical intent");
   const next=v.records.map(r=>({key:r.key,at:r.at,kind:"intent",title:r.goal,text:r.acceptance,current:true,historical:true}));
   cards.value=[...new Map([...(more?cards.value:[]),...next].map(r=>[r.key,r])).values()];cursor.value=v.before||"";
   title.value=c.title;loaded.value=true;await nextTick();if(more&&detailScroll.value)detailScroll.value.scrollTop=oldTop+Math.max(0,detailScroll.value.scrollHeight-oldHeight);return;
 }
 const q=new URLSearchParams({lane:mode});if(oldCursor)q.set("before",oldCursor);
 const v=await props.api("/employees/"+E(bot)+"/tasks/"+E(c.anchor)+"/matter-feed?"+q,"GET",undefined,{signal:req.signal});
 if(dead||token!==generation)return;
 if(v.matterId!==c.id||v.lane!==mode||!Array.isArray(v.cards))throw Error("stale");
 confirmedReply.value=v.canReply===true;rsiHistory.value=v.replyMode==="rsi_history";title.value=v.title;cards.value=[...new Map([...(more?cards.value:[]),...v.cards].map(i=>[i.key,i])).values()];cursor.value=v.before||"";loaded.value=true;await nextTick();if(more&&detailScroll.value)detailScroll.value.scrollTop=oldTop+Math.max(0,detailScroll.value.scrollHeight-oldHeight);
 }catch{if(!dead&&token===generation){clear();problem.value="这份事项记录暂时不可查看。";}}
 finally{if(!dead&&token===generation)busy.value=false;}
}
async function open(key,summary=false){
 inline.value=null;
 const req=(detailAbort?.abort(),detailAbort=new AbortController()),c=choice.value,bot=props.employeeId,mode="timeline",token=generation;
 if(!c)return;busyDetail.value=true;problem.value="";
 try{
 const q=new URLSearchParams({lane:mode,exact:key}),base="/employees/"+E(bot)+"/tasks/";
 const v=await props.api(base+E(c.anchor)+"/matter-feed?"+q,"GET",undefined,{signal:req.signal});
 if(token!==generation||req.signal.aborted)return;
 if(v.matterId!==c.id||v.card?.key!==key)throw Error("stale");
 const card=v.card;
 let report;
 if(card.kind==="report"){
  report=await props.api(base+E(card.task)+"/delivery-versions/"+E(card.version),"GET",undefined,{signal:req.signal});
  if(report?.id!==card.version)throw Error("stale report");
 }
 if(!dead&&token===generation&&!req.signal.aborted){
  if(summary){
   const shown=cards.value.find(x=>x.key===key);
   if(!card.inspectSummary||!shown||card.text!==shown.text||card.version!==shown.version||card.task!==shown.task)throw Error("changed summary");
   inline.value={card,report};
  }else{detail.value={card,report};await nextTick();if(detailScroll.value)detailScroll.value.scrollTop=0;}
 }
 }catch{if(!dead&&token===generation&&!req.signal.aborted){detail.value=null;problem.value="该版本已不可查看，请刷新事项。";}}
 finally{if(token===generation&&!req.signal.aborted)busyDetail.value=false;}
}
async function openArchivedReport(r){
 inline.value=null;
 const req=(detailAbort?.abort(),detailAbort=new AbortController()),token=generation;
 busyDetail.value=true;
 try{const report=await props.api("/employees/"+E(props.employeeId)+"/tasks/"+E(r.task)+"/delivery-versions/"+E(r.version),"GET",undefined,{signal:req.signal});
 if(report?.id!==r.version)throw Error("stale report");
 if(!dead&&token===generation&&!req.signal.aborted)detail.value={card:{kind:"report",title:r.title,at:r.at,task:r.task,version:r.version},report};
 }catch{if(token===generation&&!req.signal.aborted)problem.value="该版本已不可查看。";}
 finally{if(token===generation&&!req.signal.aborted)busyDetail.value=false;}
}
function switchTo(id){directoryPosition=directoryScroll.value?.scrollTop||0;++directoryGeneration;directoryAbort?.abort();listing.value=false;selected.value=id;mobileDetail.value=true;menu.value=false;replyNotice.value="";emit("select-anchor",choice.value?.anchor);void load().then(()=>{if(detailScroll.value)detailScroll.value.scrollTop=0;});}
async function backToDirectory(){mobileDetail.value=false;invalidate();clear();busy.value=false;menu.value=false;emit("select-anchor","");await nextTick();if(directoryScroll.value)directoryScroll.value.scrollTop=directoryPosition;}
const membership=computed(()=>JSON.stringify((props.tasks||[]).map(t=>[t.id,t.matterId,t.status,t.revision,t.requirementHistory?.at(-1)?.version,t.stepOutputCount,t.deliveryVersions?.at(-1)?.id,t.attentionSeq])));
const signature=computed(()=>JSON.stringify((props.tasks||[]).filter(t=>t.matterId===selected.value||!t.matterId).map(t=>
 [t.id,t.status,t.revision,t.requirementHistory?.at(-1)?.at,t.requirementHistory?.at(-1)?.version,t.requirementAlignment,!!t.supplementPending,t.stepOutputCount,t.deliveryVersions?.at(-1)?.id,t.deliveryVersions?.at(-1)?.ownerOnly,t.attentionSeq])));
watch(()=>props.employeeId,()=>{invalidate();clear();selected.value="";directory.value=[];directoryCursor.value="";mobileDetail.value=!!props.preferredTaskId;void list();},{immediate:true});
watch(membership,(_,old)=>{if(old!==undefined)void list(false,props.preferredTaskId,false);});
watch(signature,(n,p)=>{if(showingDetail.value&&choice.value&&n!==p&&p!=="[]"){
 // Membership update handles old→current canonical resolution. Avoid a
 // second stale archived read while that exact replacement is in flight.
 if(choice.value.historical&&props.tasks?.some(t=>t.id===choice.value.anchor&&t.matterId))return;
 const keep=detail.value?.card.key;
 void load().then(()=>{if(keep&&!problem.value)void open(keep);});}});
onBeforeUnmount(()=>{media?.removeEventListener("change",updateViewport);dead=true;directoryGeneration++;directoryAbort?.abort();invalidate();});
const label=card=>card.kind==="intent"?(card.current?"当前意图":"意图变更"):({step:"产物",report:"结论",decision:"等你决定",clarification:"你补充了要求"}[card.kind]||"记录");
</script>
<template>
 <section class="matter-workspace" aria-label="事项">
  <div class="matter-grid" :class="{'detail-visible':mobileDetail&&choice}">
   <aside ref="directoryScroll" class="matter-directory" aria-label="事项列表">
    <header class="directory-heading">
     <button class="circle-control directory-close" type="button" aria-label="返回对话" @click="emit('close')"><Icon name="close" :size="20"/></button>
     <div class="directory-avatar"><EmployeeAvatar :employee-id="employeeId" :name="name" :avatar="avatar"/></div>
     <button class="circle-control directory-refresh" type="button" aria-label="刷新事项" @click="list()"><Icon name="refresh" :size="18"/></button>
     <h2>{{name||'事项'}}</h2>
    </header>
    <ol v-if="directoryRows.length" class="directory-list">
     <li v-for="m in directoryRows" :key="m.id"><button class="matter-directory-item" :data-matter-id="m.id" :aria-current="m.id===selected&&showingDetail?'true':undefined" @click="switchTo(m.id)">
      <span class="entry-copy"><span class="entry-title">{{m.title||'未命名事项'}}</span><span class="entry-preview">{{summary(m)}}</span></span>
      <span class="entry-icon" :data-state="m.activity" :aria-label="statusLabel(m)"><Icon :name="m.activity==='waiting'?'clock':m.historical?'archive':'tasks'" :size="22"/></span>
     </button></li>
    </ol>
    <p v-else-if="listing" class="empty" role="status">正在打开事项…</p>
    <p v-else-if="problem" class="empty" role="alert">{{problem}}</p>
    <p v-else class="empty">{{directoryCursor?'可继续查看更早的事项。':'暂无已登记事项。'}}</p>
    <button v-if="directoryCursor" class="ghost more" @click="list(true)">更多事项</button>
   </aside>
   <div v-if="choice&&showingDetail" class="matter-detail" aria-label="事项详情">
    <div ref="detailScroll" class="detail-scroll">
     <div class="detail-column">
      <div class="detail-nav">
       <button v-if="compact" type="button" class="circle-control directory-back" aria-label="返回事项列表" @click="backToDirectory()"><Icon name="back" :size="22"/></button>
       <span v-else></span><span class="matter-symbol" :data-state="choice.activity"><Icon :name="choice.activity==='waiting'?'clock':choice.historical?'archive':'tasks'" :size="28"/></span>
       <div class="menu-position"><button type="button" class="circle-control" aria-label="事项菜单" :aria-expanded="menu" @click="menu=!menu"><Icon name="more" :size="22"/></button>
        <div v-if="menu" class="detail-menu"><button type="button" @click="menu=false;list()"><Icon name="refresh" :size="16"/>刷新事项</button><button type="button" @click="menu=false;showArchive()"><Icon name="archive" :size="16"/>相关原记录</button></div>
       </div>
      </div>
      <div v-if="!detail&&!archiveOpen" class="matter-heading"><h2>{{title||choice.title||'未命名事项'}}</h2><p class="headline-summary">{{latest(choice)?shortTime(latest(choice).at)+'：'+preview(latest(choice)):summary(choice)}}</p><span class="matter-status" :data-state="choice.activity">{{statusLabel(choice)}}</span></div>
      <p v-if="problem" role="alert" class="empty">{{problem}}</p>
      <p v-else-if="busy&&!cards.length" role="status" class="empty">正在读取…</p>
      <article v-if="detail" class="opened">
       <button type="button" class="ghost return-record" @click="closeEntry()"><Icon name="back" :size="16"/>返回时间线</button><small>{{label(detail.card)}} · {{shortTime(detail.card.at)}}</small><h3>{{detail.card.title}}</h3>
       <div v-if="detail.card.kind==='report'&&detail.card.text" class="detail-summary">
        <strong>结论概述</strong><p>{{detail.card.text}}</p>
        <ReportReading v-if="inline?.card.key===detail.card.key" :key="detail.card.key" :summary="detail.card.text" :detail="inline.report" :version-id="detail.card.version" :employee-id="employeeId" :task-id="detail.card.task" :api="api"/>
        <button v-else-if="detail.card.inspectSummary" type="button" class="matter-citation" :disabled="busyDetail" @click="open(detail.card.key,true)">结论依据</button>
        <small v-else-if="detail.card.wholeSummary">本版没有可直接对应这句话的依据。</small>
        <small v-else>未留存这段概述与出处的逐句对应。</small>
       </div>
       <ReportReading v-if="detail.report" :text="detail.report.body||detail.report.text" :detail="detail.report" :version-id="detail.card.version" :employee-id="employeeId" :task-id="detail.card.task" :archive-base="filesArchiveBase(employeeId,detail.card.task)" :api="api"/>
       <MessageText v-else :text="detail.card.detail||detail.card.text||'本项原文未在事项中展开。'" report/>
       <a v-for="link in detail.card.urls||[]" :key="link.url" :href="link.url" target="_blank" rel="noopener noreferrer">{{link.name}}</a>
       <a v-for="(file,idx) in detail.report?.files||[]" :key="idx" target="_blank" rel="noopener noreferrer" :href="'/api/employees/'+encodeURIComponent(employeeId)+'/tasks/'+encodeURIComponent(detail.card.task)+'/delivery-versions/'+encodeURIComponent(detail.card.version)+'/files/'+idx">{{file.name}}</a>
       <button v-if="detail.card.older" class="ghost" :disabled="busyDetail" @click="open(detail.card.older)">上一版</button>
       <button v-if="detail.card.kind==='decision'&&detail.card.task&&!readOnly" class="ghost" @click="emit('open-task',detail.card.task)">查看并回复决定</button>
      </article>
      <section v-else-if="archiveOpen" class="archive">
       <button type="button" class="ghost return-record" @click="archiveOpen=false"><Icon name="back" :size="16"/>返回时间线</button>
       <h3>相关原始资料与执行记录</h3><small>按需查看内部执行、历史版本、附件及其依据。</small>
       <ol><li v-for="r in archive" :key="r.task"><div><strong>{{r.title}}</strong><button v-if="r.version" type="button" class="ghost" @click="openArchivedReport(r)">查看当时的原报告</button><button type="button" class="ghost" @click="emit('open-task',r.task)">打开原记录</button></div><time v-if="r.at">{{shortTime(r.at)}}</time></li></ol>
       <button v-if="archiveCursor" type="button" class="ghost" :disabled="busyDetail" @click="showArchive(true)">更早的原记录</button>
      </section>
      <template v-else-if="loaded">
       <h3 class="timeline-heading">进展</h3>
       <button v-if="cursor" :disabled="busy" class="ghost earlier" @click="load(true)">更早的进展</button>
       <ol aria-label="事项时间线" class="feed">
        <li v-if="!cursor&&choice.createdAt>0" class="start-row"><span class="milestone-dot done"><Icon name="check" :size="15"/></span><div class="milestone-content"><h3>{{choice.historical?'原记录建立':'事项开始'}}</h3><time :title="shortTime(choice.createdAt)">{{relative(choice.createdAt)}}</time></div></li>
        <li v-for="item in chronological" :key="item.key" :data-kind="item.kind" :class="{'recent-result':item.key===recentResult}">
         <span class="milestone-dot" :class="{done:nodeDone(item),waiting:item.kind==='decision'}"><Icon v-if="nodeDone(item)" name="check" :size="15"/></span>
         <button class="milestone-content milestone-link" type="button" :aria-label="entryTitle(item)+' · 查看详情'" :disabled="busyDetail" @click="openEntry(item)">
          <span class="milestone-title"><span>{{entryTitle(item)}}</span><Icon name="right" :size="15"/></span>
          <span v-if="item.kind==='intent'" class="intent-context">{{label(item)}}</span>
          <span v-if="oneLine(item.text,compact?36:48)" class="milestone-preview">{{item.text}}</span><span v-else-if="item.kind!=='intent'&&item.kind!=='step'" class="milestone-preview">{{outcomeLabel(item)===entryTitle(item)?'查看原始记录':outcomeLabel(item)}}</span>
          <time :datetime="new Date(item.at).toISOString()" :title="shortTime(item.at)">{{relative(item.at)}}</time>
         </button>
        </li>
       </ol>
       <p v-if="!cards.length&&!cursor" class="empty">还没有已登记的产物。当前没有已记录的进行中意图。</p>
       <p v-else-if="!cursor&&!hasCurrentIntent" class="empty small-state">当前没有已记录的进行中意图。</p>
       <button v-if="!archiveOpen" class="ghost original-link" :disabled="busyDetail" @click="showArchive()">查看相关原记录 <Icon name="right" :size="14"/></button>
      </template>
     </div>
    </div>
    <footer v-if="!detail&&!archiveOpen" class="matter-reply-footer">
     <div class="reply-section" v-if="replyAvailable">
      <div v-if="replyNotice" class="reply-notice" role="status">{{replyNotice}} <button class="ghost" type="button" @click="emit('open-chat')">查看对话</button></div>
      <div v-for="r in pendingReplies" :key="r.clientMessageId" class="reply-status" role="status"><span>{{r.sendStatus==='failed'?(r.sendError||'未送达'): '正在发送…'}}</span><button v-if="r.sendStatus==='failed'" type="button" class="ghost" @click="outbox.retry(r)">重试</button><button v-if="r.sendStatus==='failed'" type="button" class="ghost" @click="outbox.remove(r)">移除</button></div>
      <form class="matter-reply" @submit.prevent="sendMatterReply"><textarea v-model="draft" rows="1" aria-label="回复此事项" placeholder="回复此事项…"></textarea><button type="submit" :disabled="!draft.trim()" aria-label="发送事项回复"><Icon name="send" :size="20"/></button></form>
     </div>
     <p v-else-if="rsiHistory&&!readOnly" class="reply-notice">持续委托记录；调整委托请在对话中说明。<button type="button" class="ghost" @click="emit('open-chat')">返回对话</button></p>
     <p v-else class="reply-notice">{{readOnly?'此事项仅供查看。':busy?'正在确认可回复范围…':'无法确认此事项属于当前对话，仍可查看原记录。'}}</p>
    </footer>
   </div>
  </div>
 </section>
</template>
<style scoped>
.matter-workspace{height:100%;min-height:0;min-width:0;flex:1;overflow:hidden;background:var(--surface);color:var(--text);overflow-wrap:anywhere}
.matter-grid{height:100%;min-height:0;display:grid;grid-template-columns:minmax(250px,330px) minmax(0,1fr);min-width:0}
.matter-directory{min-width:0;min-height:0;overflow:auto;border-right:1px solid var(--border);scrollbar-width:thin}
.directory-heading{position:relative;text-align:center;padding:24px 14px 18px;display:flex;flex-direction:column;align-items:center;gap:9px}
.directory-avatar{width:62px;height:62px;border-radius:20px;overflow:hidden;display:grid;place-items:center}
.directory-heading h2{font-size:22px;font-weight:650;line-height:1.35;margin:0;max-width:100%}
.circle-control{width:38px;height:38px;border-radius:50%;border:1px solid var(--border);background:var(--surface);color:var(--text);display:grid;place-items:center;flex:none;padding:0;cursor:pointer}
.directory-close,.directory-refresh{position:absolute;top:20px}.directory-close{left:16px}.directory-refresh{right:16px}
.directory-list{list-style:none;padding:0;margin:0;min-width:0}
.directory-list li{min-width:0;border-bottom:1px solid var(--border)}
.matter-directory-item{display:grid;grid-template-columns:minmax(0,1fr) 44px;align-items:center;gap:14px;padding:20px 16px;width:100%;min-width:0;border:0;background:transparent;color:var(--text);text-align:start;white-space:normal;cursor:pointer;border-radius:0}
.matter-directory-item:hover,.matter-directory-item[aria-current=true]{background:var(--surface-2)}
.entry-copy{min-width:0;display:grid;gap:8px}.entry-title{font-size:17px;line-height:1.4;font-weight:620;min-width:0;white-space:normal;overflow-wrap:anywhere}
.entry-preview{color:var(--muted);font-size:15px;line-height:1.5;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.entry-icon,.matter-symbol{display:grid;place-items:center;border-radius:12px;background:var(--surface-2);color:var(--text-2);flex:none;position:relative;width:44px;height:44px}
.entry-icon[data-state=working]:after,.matter-symbol[data-state=working]:after{content:"";position:absolute;right:5px;bottom:5px;width:7px;height:7px;background:var(--accent);border:2px solid var(--surface-2);border-radius:50%}
.entry-icon[data-state=waiting],.matter-symbol[data-state=waiting]{color:var(--warn,#a16d18)}
.matter-detail{min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--surface)}
.detail-scroll{min-width:0;min-height:0;flex:1;overflow:auto;scrollbar-width:thin}
.detail-column{max-width:700px;padding:22px clamp(16px,4vw,32px) 22px;margin:0 auto;min-width:0}
.detail-nav{display:grid;grid-template-columns:40px minmax(0,1fr) 40px;align-items:start;gap:8px;margin-bottom:15px}
.matter-symbol{justify-self:center;width:54px;height:54px;border-radius:15px}.menu-position{position:relative;justify-self:end}.detail-menu{position:absolute;z-index:5;right:0;top:44px;min-width:155px;border:1px solid var(--border);border-radius:12px;background:var(--surface);box-shadow:0 6px 20px #0001;padding:5px;display:grid}
.detail-menu button{display:flex;gap:8px;align-items:center;white-space:nowrap;min-height:37px;text-align:left;border:0;background:transparent;color:var(--text);padding:8px}
.matter-heading{text-align:center;border-bottom:1px solid var(--border);padding:0 0 19px;min-width:0}
.matter-heading h2{font-size:clamp(23px,3vw,29px);line-height:1.35;font-weight:650;margin:0 0 18px;white-space:normal;overflow-wrap:anywhere}.headline-summary{font-size:16px;line-height:1.55;color:var(--muted);text-align:left;margin:0 0 9px}.matter-status{color:var(--muted);font-size:12px;display:inline-flex;align-items:center;gap:5px}.matter-status[data-state=working]{color:var(--accent-text)}.matter-status[data-state=waiting]{color:var(--warn,#a16d18)}
.timeline-heading{font-size:18px;font-weight:650;line-height:1.4;margin:22px 0 18px}
.feed{list-style:none;padding:0;margin:0;display:grid;gap:0;position:relative;min-width:0}
.feed li{position:relative;display:grid;grid-template-columns:28px minmax(0,1fr);column-gap:13px;min-width:0;padding:0 0 24px;background:none;border:0;border-radius:0}
.feed li:not(:last-child):before{content:"";position:absolute;left:12px;top:22px;bottom:-2px;width:1.5px;background:var(--border)}
.milestone-dot{width:26px;height:26px;border-radius:50%;border:2px solid var(--text);background:var(--surface);color:var(--surface);display:grid;place-items:center;align-self:start;position:relative;z-index:1;box-sizing:border-box}.milestone-dot.done{background:var(--text);border-color:var(--text)}.milestone-dot.waiting{border-color:var(--warn,#a16d18)}
.milestone-content{min-width:0;text-align:left;color:var(--text);display:grid;gap:6px;padding:0;background:transparent;border:0;border-radius:0;white-space:normal;line-height:1.5;justify-items:start;justify-content:start;overflow-wrap:anywhere}
.milestone-link{cursor:pointer;width:100%;margin:0}.milestone-link:hover .milestone-title{text-decoration:underline;text-underline-offset:3px}.milestone-title{display:flex;align-items:center;gap:5px;min-width:0;max-width:100%;font-size:17px;font-weight:520;line-height:1.4;white-space:normal}.milestone-title>span{min-width:0;overflow-wrap:anywhere}.milestone-title svg{flex:none;color:var(--muted)}
.milestone-content h3{font-size:17px;font-weight:520;line-height:1.4;margin:0}.milestone-preview{font-size:15px;line-height:1.55;color:var(--muted);white-space:normal;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;max-width:100%}.intent-context{font-size:12px;color:var(--muted)}.milestone-content time{font-size:13px;color:var(--muted)}.recent-result .milestone-title{font-weight:650}
.empty{color:var(--muted);font-size:14px;margin:16px;line-height:1.5}.small-state{font-size:12px;margin:2px 0 14px}.original-link,.earlier,.more{margin:4px 0;color:var(--muted);font-size:13px;border:0;background:transparent;display:inline-flex;align-items:center;gap:4px}.more{margin:12px 16px}
.opened,.archive{display:grid;gap:11px;min-width:0}.opened h3,.archive h3{font-size:20px;margin:0;line-height:1.45}.opened small,.archive small,.archive time{font-size:13px;color:var(--muted)}.opened>a,.opened>button,.archive>button{justify-self:start}.return-record{color:var(--text-2);display:inline-flex;align-items:center;gap:4px}.detail-summary{border-bottom:1px solid var(--border);padding:0 0 10px}.detail-summary p{white-space:pre-wrap;margin:4px 0}.matter-citation{color:var(--accent-text);border:0;background:transparent;font-size:13px;padding:4px 0}
.archive ol{list-style:none;margin:.4rem 0;padding:0}.archive li{display:flex;align-items:start;gap:8px;min-width:0;flex-wrap:wrap;border-bottom:1px solid var(--border);padding:12px 0}.archive li>div{min-width:0;flex:1}.archive li strong{display:block;font-size:15px}.archive li button{white-space:normal;text-align:left;overflow-wrap:anywhere}
.matter-reply-footer{flex:none;background:var(--surface);border-top:1px solid var(--border);padding:10px 18px max(10px,env(safe-area-inset-bottom));min-width:0}.reply-section,.reply-notice{max-width:700px;margin:0 auto}.matter-reply{display:flex;align-items:flex-end;gap:8px;border:1px solid var(--border);background:var(--bg);border-radius:24px;min-width:0;padding:5px 6px 5px 13px}.matter-reply textarea{border:0;border-radius:0;background:transparent;padding:8px 0;min-width:0;flex:1;resize:none;color:var(--text);min-height:34px;max-height:130px;font-size:15px;line-height:1.4}.matter-reply button{width:38px;height:38px;flex:none;border-radius:50%;display:grid;place-items:center;background:var(--text);color:var(--surface);border:0;padding:0}.matter-reply button:disabled{opacity:.35}.reply-status,.reply-notice{font-size:12px;color:var(--muted);padding:3px 0;line-height:1.5}.reply-status button,.reply-notice button{font-size:12px;color:var(--accent-text);border:0;background:none;min-height:25px;padding:2px 4px}
@media(max-width:760px){
 .matter-grid{display:block}.matter-directory,.matter-detail{height:100%;min-height:0;border:0}.matter-grid.detail-visible .matter-directory{display:none}
 .directory-heading{padding:19px 18px 18px}.directory-avatar{width:72px;height:72px}.directory-heading h2{font-size:23px}.matter-directory-item{padding:20px 20px;grid-template-columns:minmax(0,1fr) 46px;gap:12px}.entry-title{font-size:17px}.entry-preview{font-size:15px}
 .detail-column{padding:14px 19px 20px}.matter-heading h2{font-size:24px}.detail-nav{margin-bottom:13px}.headline-summary{font-size:15px}.timeline-heading{margin:20px 0 18px}.feed li{column-gap:11px;padding-bottom:23px}.milestone-title,.milestone-content h3{font-size:16px}.milestone-preview{font-size:14px}.matter-reply-footer{padding:9px 14px max(10px,env(safe-area-inset-bottom))}
}
</style>
