<script setup vapor>
import {computed,onBeforeUnmount,ref,shallowRef,watch} from "vue";
import Icon from "./Icon.vue";
import MessageText from "./MessageText.vue";
import ReportReading from "./ReportReading.vue";
import {shortTime} from "./task-status.js";
import {filesArchiveBase} from "./markdown.js";
const props=defineProps({employeeId:String,api:Function,tasks:Array,preferredTaskId:String,readOnly:Boolean});
const emit=defineEmits(["open-task","select-anchor"]);
const listing=ref(false),directory=shallowRef([]),directoryCursor=ref(""),selected=ref(""),lane=ref("outcomes");
const title=ref(""),cards=shallowRef([]),cursor=ref(""),detail=shallowRef(null),inline=shallowRef(null),problem=ref(""),busy=ref(false),busyDetail=ref(false),loaded=ref(false);
const archive=shallowRef([]),archiveCursor=ref(""),archiveOpen=ref(false);
const choice=computed(()=>directory.value.find(item=>item.id===selected.value));
let generation=0,directoryGeneration=0,directoryAbort=null,abort=null,detailAbort=null,dead=false;
const E=encodeURIComponent;
function invalidate(){++generation;abort?.abort();detailAbort?.abort();busyDetail.value=false;detail.value=null;inline.value=null;}
function clear(){cards.value=[];cursor.value="";title.value="";loaded.value=false;problem.value="";archive.value=[];archiveCursor.value="";archiveOpen.value=false;}
async function list(more=false,preferred=props.preferredTaskId){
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
 if(changed||!more){emit("select-anchor",candidate.anchor);await load();}
 }catch{if(seq===directoryGeneration&&!dead){invalidate();clear();directory.value=[];directoryCursor.value="";busy.value=false;problem.value="暂时无法打开事项。";}}
 finally{if(seq===directoryGeneration&&!dead)listing.value=false;}
}
async function readArchive(c,bot,token,append=false){
 const q=new URLSearchParams({view:"records",anchor:c.anchor,lane:lane.value});if(append&&archiveCursor.value)q.set("before",archiveCursor.value);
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
 const oldCursor=more?cursor.value:null;invalidate();const token=generation,mode=lane.value,bot=props.employeeId;
 const req=abort=new AbortController();busy.value=true;if(!more)clear();else problem.value="";
 try{
 if(c.historical){
   // Old records have real original IDs but no proven publication-time matter
   // binding. Never claim their drafts or machine progress were publications.
   await readArchive(c,bot,token);
   if(!dead&&token===generation){title.value=c.title;loaded.value=true;}return;
 }
 const q=new URLSearchParams({lane:mode});if(oldCursor)q.set("before",oldCursor);
 const v=await props.api("/employees/"+E(bot)+"/tasks/"+E(c.anchor)+"/matter-feed?"+q,"GET",undefined,{signal:req.signal});
 if(dead||token!==generation)return;
 if(v.matterId!==c.id||v.lane!==mode||!Array.isArray(v.cards))throw Error("stale");
 title.value=v.title;cards.value=[...new Map([...(more?cards.value:[]),...v.cards].map(i=>[i.key,i])).values()];cursor.value=v.before||"";loaded.value=true;
 }catch{if(!dead&&token===generation){clear();problem.value="这份事项记录暂时不可查看。";}}
 finally{if(!dead&&token===generation)busy.value=false;}
}
async function open(key,summary=false){
 inline.value=null;
 const req=(detailAbort?.abort(),detailAbort=new AbortController()),c=choice.value,bot=props.employeeId,mode=lane.value,token=generation;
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
  }else detail.value={card,report};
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
function switchTo(id){++directoryGeneration;directoryAbort?.abort();listing.value=false;selected.value=id;emit("select-anchor",choice.value?.anchor);void load();}
function switchLane(value){if(value!==lane.value){lane.value=value;void load();}}
const membership=computed(()=>JSON.stringify((props.tasks||[]).map(t=>[t.id,t.matterId])));
const signature=computed(()=>JSON.stringify((props.tasks||[]).filter(t=>t.matterId===selected.value||!t.matterId).map(t=>
 [t.id,t.status,t.revision,t.requirementHistory?.at(-1)?.at,t.requirementHistory?.at(-1)?.version,t.requirementAlignment,!!t.supplementPending,t.stepOutputCount,t.deliveryVersions?.at(-1)?.id,t.deliveryVersions?.at(-1)?.ownerOnly,t.attentionSeq])));
watch(()=>props.employeeId,()=>{invalidate();clear();selected.value="";directory.value=[];directoryCursor.value="";void list();},{immediate:true});
watch(membership,(_,old)=>{if(old!==undefined)void list();});
watch(signature,(n,p)=>{if(choice.value&&n!==p&&p!=="[]"){
 // Membership update handles old→current canonical resolution. Avoid a
 // second stale archived read while that exact replacement is in flight.
 if(choice.value.historical&&props.tasks?.some(t=>t.id===choice.value.anchor&&t.matterId))return;
 const keep=detail.value?.card.key;
 void load().then(()=>{if(keep&&!problem.value)void open(keep);});}});
onBeforeUnmount(()=>{dead=true;directoryGeneration++;directoryAbort?.abort();invalidate();});
const label=card=>card.kind==="intent"?(card.current?"当前意图":"意图变更"):({step:"产物",report:"结论",decision:"等你决定"}[card.kind]||"记录");
</script>
<template>
 <section class="matter-workspace" aria-label="事项">
  <header><span>事项</span><button type="button" class="ghost" aria-label="刷新事项" @click="list()"><Icon name="refresh" :size="16"/></button></header>
  <label v-if="directory.length" class="choose"><span>当前事项</span><select aria-label="切换事项" :value="selected" @change="switchTo($event.target.value)"><option v-for="m in directory" :key="m.id" :value="m.id">{{m.title||'未命名事项'}}</option></select></label>
  <button v-if="directoryCursor" class="ghost" @click="list(true)">更多事项</button>
  <div v-if="choice" class="lane" aria-label="事项视图">
    <button type="button" :aria-pressed="lane==='outcomes'" @click="switchLane('outcomes')">产物与结论</button><button type="button" :aria-pressed="lane==='intents'" @click="switchLane('intents')">意图</button>
  </div>
  <p v-if="problem" role="alert">{{problem}}</p>
  <p v-else-if="listing&&!directory.length" role="status">正在打开事项…</p>
  <p v-else-if="!directory.length&&loaded">{{directoryCursor?'可继续查看更早的事项。':'暂无已登记事项。'}}</p>
  <p v-else-if="busy&&!cards.length" role="status">正在读取…</p>
  <p v-else-if="loaded&&!cards.length&&!(choice?.historical&&(lane==='outcomes'||archive.length))" class="empty">{{lane==='intents'?'当前没有已记录的进行中意图。':'还没有已登记的产物。未留存当时事项归属的历史版本，仍可在原记录查看。'}}</p>
  <article v-if="detail" class="opened">
   <button type="button" class="ghost" @click="detail=null">返回时间线</button><small>{{label(detail.card)}} · {{shortTime(detail.card.at)}}</small><h3>{{detail.card.title}}</h3>
   <ReportReading v-if="detail.report" :text="detail.report.body||detail.report.text" :detail="detail.report" :version-id="detail.card.version" :employee-id="employeeId" :task-id="detail.card.task" :archive-base="filesArchiveBase(employeeId,detail.card.task)" :api="api"/>
   <MessageText v-else :text="detail.card.detail||detail.card.text||''" report/>
   <a v-for="link in detail.card.urls||[]" :key="link.url" :href="link.url" target="_blank" rel="noopener noreferrer">{{link.name}}</a>
   <a v-for="(file,idx) in detail.report?.files||[]" :key="idx" target="_blank" rel="noopener noreferrer" :href="'/api/employees/'+encodeURIComponent(employeeId)+'/tasks/'+encodeURIComponent(detail.card.task)+'/delivery-versions/'+encodeURIComponent(detail.card.version)+'/files/'+idx">{{file.name}}</a>
   <button v-if="detail.card.older" class="ghost" :disabled="busyDetail" @click="open(detail.card.older)">上一版</button>
  </article>
  <ol v-else-if="cards.length" aria-label="事项时间线" class="feed">
   <li v-for="item in cards" :key="item.key">
    <div class="meta"><strong>{{label(item)}}</strong><time :datetime="new Date(item.at).toISOString()">{{shortTime(item.at)}}</time></div>
    <h3>{{item.title}}</h3><p v-if="item.text">{{item.text}}</p>
    <small v-if="item.kind==='report'&&!item.text">无可独立展示的结论概述，完整内容请查看原报告。</small>
    <template v-if="item.kind==='report'&&item.text">
     <ReportReading v-if="inline?.card.key===item.key" :key="item.key" :summary="item.text" :detail="inline.report" :version-id="item.version" :employee-id="employeeId" :task-id="item.task" :api="api"/>
     <button v-else-if="item.inspectSummary" type="button" class="matter-citation" :disabled="busyDetail" @click="open(item.key,true)">结论依据</button>
     <small v-else-if="item.wholeSummary">本版没有可直接对应这句话的依据。</small>
     <small v-else>未留存这段概述与出处的逐句对应。</small>
    </template>
    <div class="actions"><button v-if="item.kind!=='decision'" class="ghost" :disabled="busyDetail" @click="open(item.key)">{{item.kind==='intent'?'查看意图':'查看原文'}}</button>
    <button v-if="item.older&&item.kind!=='intent'&&item.kind!=='decision'" class="ghost" :disabled="busyDetail" @click="open(item.older)">上一版</button>
    <button v-if="item.kind==='decision'&&item.task&&!readOnly" class="ghost" @click="emit('open-task',item.task)">回复</button></div>
   </li>
  </ol>
  <div v-if="!detail&&choice&&lane==='outcomes'&&loaded" class="archive">
   <button v-if="!archiveOpen&&!choice.historical" type="button" class="ghost" :disabled="busyDetail" @click="showArchive()">查看相关原记录</button>
   <template v-if="archiveOpen"><small>原始记录 · 保留当时的交付与附件</small>
    <ol><li v-for="r in archive" :key="r.task"><div><strong>{{r.title}}</strong><button v-if="r.version" type="button" class="ghost" @click="openArchivedReport(r)">查看当时的原报告</button><button type="button" class="ghost" @click="emit('open-task',r.task)">打开原记录</button></div><time v-if="r.at">{{shortTime(r.at)}}</time></li></ol>
    <button v-if="archiveCursor" type="button" class="ghost" :disabled="busyDetail" @click="showArchive(true)">更早的原记录</button>
   </template>
  </div>
  <ol v-if="!detail&&lane==='intents'&&choice?.historical&&archive.length" class="feed"><li v-for="r in archive" :key="r.task"><strong>当前意图</strong><h3>{{r.goal}}</h3><p>{{r.acceptance}}</p></li></ol>
  <button v-if="!detail&&lane==='intents'&&choice?.historical&&archiveCursor" type="button" class="ghost" @click="showArchive(true)">更早的记录</button>
  <button v-if="!detail&&cursor" :disabled="busy" class="ghost" @click="load(true)">更早的记录</button>
 </section>
</template>
<style scoped>
.archive ol{list-style:none;margin:.35rem 0;padding:0}.archive li{display:flex;align-items:center;gap:.5rem}.archive li button{text-align:start;white-space:normal;overflow-wrap:anywhere}.archive time,.archive small{color:var(--muted);font-size:.85em}

.matter-workspace{max-width:760px;margin:0 auto;padding:16px;display:grid;gap:12px;grid-template-columns:minmax(0,1fr);overflow-wrap:anywhere}
header,.choose,.lane,.meta,.actions{display:flex;align-items:center;gap:8px;min-width:0}
header{font-size:18px;font-weight:650;justify-content:space-between}.choose>span,.meta,.empty,small{color:var(--muted);font-size:12px}
.choose select{min-width:0;flex:1}.lane{border-bottom:1px solid var(--border);gap:16px}.lane button,.actions button{border:0;background:transparent;color:var(--text-2);padding:6px 0;border-radius:0}
.lane button[aria-pressed=true]{color:var(--accent-text);box-shadow:inset 0 -2px var(--accent)}
.feed{display:grid;list-style:none;min-width:0;padding:0 0 0 13px;margin:0 0 0 4px;border-left:1px solid var(--border)}
.feed li{position:relative;min-width:0;padding:4px 0 12px}.feed li:before{content:"";position:absolute;top:8px;left:-17px;width:7px;height:7px;background:var(--accent);border-radius:50%}
h3,p{margin:4px 0;line-height:1.55}h3{font-size:15px}li p{white-space:pre-line;font-size:14px;color:var(--text-2)}.meta{justify-content:space-between}.meta strong{color:var(--accent-text);font-weight:550}
.matter-citation{border:0;background:transparent;color:var(--accent-text);padding:4px 0;font-size:12px}.actions{gap:14px}.actions button{color:var(--accent-text);font-size:12px}.opened{display:grid;gap:9px;min-width:0}.opened>a,.opened>button{justify-self:start}
@media(max-width:480px){.matter-workspace{padding:12px}.lane button,.actions button{min-height:36px}}
</style>
