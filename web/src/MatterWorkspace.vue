<script setup vapor>
import {computed,onBeforeUnmount,ref,shallowRef,watch} from "vue";
import Icon from "./Icon.vue";
import MessageText from "./MessageText.vue";
import ReportReading from "./ReportReading.vue";
import {shortTime} from "./task-status.js";
import {filesArchiveBase} from "./markdown.js";
const props=defineProps({employeeId:String,api:Function,tasks:Array,preferredTaskId:String,readOnly:Boolean});
const emit=defineEmits(["open-task","select-anchor"]);
const listing=ref(false),directory=shallowRef([]),directoryCursor=ref(""),selected=ref("");
const title=ref(""),cards=shallowRef([]),cursor=ref(""),detail=shallowRef(null),inline=shallowRef(null),problem=ref(""),busy=ref(false),busyDetail=ref(false),loaded=ref(false);
const archive=shallowRef([]),archiveCursor=ref(""),archiveOpen=ref(false);
const choice=computed(()=>directory.value.find(item=>item.id===selected.value));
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
function invalidate(){++generation;abort?.abort();detailAbort?.abort();busyDetail.value=false;detail.value=null;inline.value=null;}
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
 const oldCursor=more?cursor.value:null;invalidate();const token=generation,mode="timeline",bot=props.employeeId;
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
   title.value=c.title;loaded.value=true;return;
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
function switchTo(id){++directoryGeneration;directoryAbort?.abort();listing.value=false;selected.value=id;mobileDetail.value=true;emit("select-anchor",choice.value?.anchor);void load();}
function backToDirectory(){mobileDetail.value=false;invalidate();clear();busy.value=false;emit("select-anchor","");}
const membership=computed(()=>JSON.stringify((props.tasks||[]).map(t=>[t.id,t.matterId,t.status])));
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
  <header><button v-if="compact&&mobileDetail&&choice" type="button" class="ghost directory-back" @click="backToDirectory()"><Icon name="back" :size="16"/>返回事项列表</button><div v-else><h2>事项</h2><span>持续推进的事情与已经取得的成果</span></div><button type="button" class="ghost refresh" aria-label="刷新事项" @click="list()"><Icon name="refresh" :size="18"/></button></header>
  <div class="matter-grid" :class="{'detail-visible':mobileDetail&&choice}">
   <aside class="matter-directory" aria-label="事项列表">
    <ol v-if="directory.length" class="directory-list">
     <li v-for="m in directory" :key="m.id"><button class="matter-directory-item" :data-matter-id="m.id" :aria-current="m.id===selected&&showingDetail?'true':undefined" @click="switchTo(m.id)">
      <span class="entry-title">{{m.title||'未命名事项'}}</span>
      <span class="matter-status" :data-state="m.activity">{{statusLabel(m)}}</span>
     </button></li>
    </ol>
    <p v-else-if="listing" role="status">正在打开事项…</p>
    <p v-else-if="problem" role="alert">{{problem}}</p>
    <p v-else class="empty">{{directoryCursor?'可继续查看更早的事项。':'暂无已登记事项。'}}</p>
    <button v-if="directoryCursor" class="ghost more" @click="list(true)">更多事项</button>
   </aside>
   <div v-if="choice&&showingDetail" class="matter-detail" aria-label="事项详情">
    <div class="matter-heading"><h2>{{title||choice.title||'未命名事项'}}</h2><span class="matter-status" :data-state="choice.activity">{{statusLabel(choice)}}</span></div>

  <p v-if="problem" role="alert">{{problem}}</p>
  <p v-else-if="busy&&!cards.length" role="status">正在读取…</p>
  <p v-else-if="loaded&&!cards.length&&!cursor" class="empty">还没有已登记的产物。当前没有已记录的进行中意图。</p>
  <article v-if="detail" class="opened">
   <button type="button" class="ghost" @click="detail=null">返回时间线</button><small>{{label(detail.card)}} · {{shortTime(detail.card.at)}}</small><h3>{{detail.card.title}}</h3>
   <ReportReading v-if="detail.report" :text="detail.report.body||detail.report.text" :detail="detail.report" :version-id="detail.card.version" :employee-id="employeeId" :task-id="detail.card.task" :archive-base="filesArchiveBase(employeeId,detail.card.task)" :api="api"/>
   <MessageText v-else :text="detail.card.detail||detail.card.text||''" report/>
   <a v-for="link in detail.card.urls||[]" :key="link.url" :href="link.url" target="_blank" rel="noopener noreferrer">{{link.name}}</a>
   <a v-for="(file,idx) in detail.report?.files||[]" :key="idx" target="_blank" rel="noopener noreferrer" :href="'/api/employees/'+encodeURIComponent(employeeId)+'/tasks/'+encodeURIComponent(detail.card.task)+'/delivery-versions/'+encodeURIComponent(detail.card.version)+'/files/'+idx">{{file.name}}</a>
   <button v-if="detail.card.older" class="ghost" :disabled="busyDetail" @click="open(detail.card.older)">上一版</button>
  </article>
  <template v-else-if="cards.length">
   <h3 class="timeline-heading">事项时间线</h3>
   <ol aria-label="事项时间线" class="feed">
   <li v-for="item in cards" :key="item.key" :class="{'recent-result':item.key===recentResult}">
    <div class="meta"><strong>{{item.key===recentResult?'最新成果 · ':''}}{{label(item)}}</strong><time :datetime="new Date(item.at).toISOString()">{{shortTime(item.at)}}</time></div>
    <h3 v-if="item.title!==item.text&&!(item.kind==='report'&&item.text)&&item.kind!=='decision'&&item.kind!=='clarification'">{{item.title}}</h3><p v-if="item.text">{{item.text}}</p>
    <small v-if="item.kind==='report'&&!item.text">无可独立展示的结论概述，完整内容请查看原报告。</small>
    <template v-if="item.kind==='report'&&item.text">
     <ReportReading v-if="inline?.card.key===item.key" :key="item.key" :summary="item.text" :detail="inline.report" :version-id="item.version" :employee-id="employeeId" :task-id="item.task" :api="api"/>
     <button v-else-if="item.inspectSummary" type="button" class="matter-citation" :disabled="busyDetail" @click="open(item.key,true)">结论依据</button>
     <small v-else-if="item.wholeSummary">本版没有可直接对应这句话的依据。</small>
     <small v-else>未留存这段概述与出处的逐句对应。</small>
    </template>
    <div v-if="item.previous" class="revision-change" aria-label="同一成果的前后版本">
     <div class="revision-meta"><strong>上一版</strong><time>{{shortTime(item.previous.at)}}</time></div>
     <p v-if="item.previous.text">{{item.previous.text}}</p><p v-else class="muted">未留存可直接比较的短文，仍可查看原版。</p>
     <button type="button" class="ghost" :disabled="busyDetail" @click="open(item.previous.key)">查看上一版原文</button>
    </div>
    <small v-if="item.kind==='clarification'&&!item.text">已收到用户补充，原文未在时间线展开。</small>
    <div class="actions"><button v-if="item.kind!=='decision'&&item.kind!=='clarification'&&!item.historical" class="ghost" :disabled="busyDetail" @click="open(item.key)">{{item.kind==='intent'?'查看意图':'查看原文'}}</button>
    <button v-if="item.older&&!item.previous&&item.kind!=='intent'&&item.kind!=='decision'" class="ghost" :disabled="busyDetail" @click="open(item.older)">上一版</button>
    <button v-if="item.kind==='decision'&&item.task&&!readOnly" class="ghost" @click="emit('open-task',item.task)">回复</button></div>
   </li>
  </ol>
  </template>
  <div v-if="!detail&&loaded" class="archive">
   <div class="archive-heading"><strong>相关原始资料与执行记录</strong><small>可查看内部执行、历史版本、附件及其依据。</small></div>
   <p v-if="choice.historical&& !archiveOpen" class="empty">历史成果仍保留在原始资料中，可按实际版本查看。</p>
   <button v-if="!archiveOpen" type="button" class="ghost" :disabled="busyDetail" @click="showArchive()">查看相关原记录</button>
   <template v-if="archiveOpen">
    <ol><li v-for="r in archive" :key="r.task"><div><strong>{{r.title}}</strong><button v-if="r.version" type="button" class="ghost" @click="openArchivedReport(r)">查看当时的原报告</button><button type="button" class="ghost" @click="emit('open-task',r.task)">打开原记录</button></div><time v-if="r.at">{{shortTime(r.at)}}</time></li></ol>
    <button v-if="archiveCursor" type="button" class="ghost" :disabled="busyDetail" @click="showArchive(true)">更早的原记录</button>
   </template>
  </div>

  <p v-if="!detail&&loaded&&cards.length&&!cursor&&!hasCurrentIntent" class="empty">当前没有已记录的进行中意图。</p>
  <button v-if="!detail&&cursor" :disabled="busy" class="ghost" @click="load(true)">更早的记录</button>
   </div>
  </div>
 </section>
</template>
<style scoped>
.matter-workspace{width:100%;max-width:1220px;margin:0 auto;padding:8px 4px 16px;min-width:0;overflow-wrap:anywhere;color:var(--text)}
header{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:0 0 18px;padding:0 4px}
header h2,.matter-heading h2{margin:0;font-size:21px;font-weight:650;line-height:1.4}
header span{font-size:12px;color:var(--muted);display:block;margin-top:4px}
header .refresh{flex-shrink:0;min-width:40px;min-height:40px}
.matter-grid{display:grid;grid-template-columns:minmax(190px,260px) minmax(0,1fr);gap:20px;align-items:start;min-width:0}
.matter-directory,.matter-detail{min-width:0}
.matter-directory{padding:0 12px 5px 0;border-right:1px solid var(--border)}
.directory-list{display:grid;gap:5px;padding:0;margin:0;list-style:none;min-width:0}
.directory-list li{min-width:0}
.matter-directory-item{display:flex;align-items:flex-start;flex-direction:column;gap:6px;width:100%;min-width:0;text-align:left;white-space:normal;overflow-wrap:anywhere;padding:12px;border:1px solid transparent;border-radius:10px;color:var(--text);background:transparent;line-height:1.4}
.matter-directory-item[aria-current=true]{background:var(--surface);border-color:var(--border);box-shadow:inset 3px 0 var(--accent)}
.matter-directory-item:hover{background:var(--surface)}
.entry-title{font-size:14px;font-weight:600;min-width:0;max-width:100%;white-space:normal;overflow-wrap:anywhere}
.matter-status{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--muted);line-height:1.4;font-weight:500}
.matter-status:before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;flex-shrink:0}
.matter-status[data-state=working]{color:var(--accent-text)}
.matter-status[data-state=waiting]{color:var(--warn,#a16d18)}
.more{margin-top:8px}
.matter-detail{padding:2px 2px 10px;display:flex;flex-direction:column;gap:12px}
.directory-back{display:none}
.matter-heading{display:grid;gap:6px;min-width:0}
.matter-heading h2{font-size:22px;overflow-wrap:anywhere}
.meta,.actions{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.meta,.empty,small{color:var(--muted);font-size:12px}
.actions button{border:0;background:transparent;color:var(--text-2);padding:9px 0;border-radius:0}
.timeline-heading{font-size:13px;color:var(--muted);font-weight:600;margin:4px 0 0}
.feed{display:grid;gap:8px;list-style:none;min-width:0;padding:0 0 0 14px;margin:0 0 0 4px;border-left:1px solid var(--border)}
.feed li{position:relative;min-width:0;padding:10px 12px 8px;border:1px solid var(--border);border-radius:10px;background:var(--surface)}
.feed li:before{content:"";position:absolute;top:19px;left:-19px;width:7px;height:7px;background:var(--muted);border-radius:50%}
.feed li.recent-result:before{background:var(--accent)}
.feed li.recent-result{border-left-color:var(--accent)}
h3,p{margin:4px 0;line-height:1.55}
h3{font-size:15px}li p{white-space:pre-line;font-size:14px;color:var(--text-2)}
.meta{justify-content:space-between;row-gap:3px}.meta strong{color:var(--accent-text);font-weight:550}.meta time{font-size:11px}
.matter-citation{border:0;background:transparent;color:var(--accent-text);padding:4px 0;font-size:12px}.actions{gap:14px}.actions button{color:var(--accent-text);font-size:12px}
.opened{display:grid;gap:9px;min-width:0}.opened>a,.opened>button{justify-self:start}
.archive{border-top:1px solid var(--border);padding-top:12px;display:grid;gap:6px;min-width:0}
.archive-heading{display:grid;gap:3px;font-size:13px;color:var(--text-2)}
.archive > button{justify-self:start}
.archive ol{list-style:none;margin:.35rem 0;padding:0}
.archive li{display:flex;align-items:center;gap:.5rem;min-width:0;flex-wrap:wrap}
.archive li>div{min-width:0;flex:1}
.archive li strong{display:block;font-size:14px}
.archive li button{text-align:start;white-space:normal;overflow-wrap:anywhere}
.archive time,.archive small{color:var(--muted);font-size:.85em}
@media(max-width:760px){
 .matter-workspace{padding:4px 0 12px}
 header{margin-bottom:12px;padding:0}
 header h2{font-size:19px}
 .matter-grid{display:block}
 .matter-grid.detail-visible .matter-directory{display:none}
 .matter-directory{padding:0;border:0}
 .matter-directory-item{border-color:var(--border);background:var(--surface);padding:13px 12px}
 .directory-list{gap:8px}
 .matter-detail{padding:0;gap:11px}
 .directory-back{display:flex;align-items:center;gap:4px;min-height:36px;padding-left:0}
 .matter-heading h2{font-size:20px}
 .actions button,.matter-citation{min-height:36px}
 .feed li{padding:10px 9px 6px}
}
 .revision-change{padding:9px 12px;margin-top:8px;border-left:2px solid var(--border);background:var(--surface-2);border-radius:5px;min-width:0}
 .revision-change p{margin:6px 0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px}
 .revision-meta{display:flex;align-items:center;justify-content:space-between;gap:10px;color:var(--muted);font-size:12px;flex-wrap:wrap}
 .revision-change button{padding:3px 0;min-height:30px;color:var(--accent-text)}
</style>
