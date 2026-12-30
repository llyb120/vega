<script setup vapor>
import {computed,nextTick,onBeforeUnmount,onMounted,ref,shallowRef,watch} from "vue";
import Icon from "./Icon.vue";
import {generateClientMessageId} from "./use-outbox.js";
import RsiMatterStatus from "./RsiMatterStatus.vue";
import RevisionButtons from "./RevisionButtons.vue";
import IntentAnnotatedDetail from "./IntentAnnotatedDetail.vue";
import MessageText from "./MessageText.vue";
import ReportReading from "./ReportReading.vue";
import OriginalArtifactFile from "./OriginalArtifactFile.vue";
import PublicationActions from "./PublicationActions.vue";
import {shortTime,taskLabel} from "./task-status.js";
import {filesArchiveBase} from "./markdown.js";
import {coalescedViewportRead,refreshVisiblePages,transientRefreshError} from "./stable-viewport-refresh.js";

const props=defineProps({employeeId:String,api:Function,tasks:Array,focus:Object,readOnly:Boolean,sidePanel:Boolean,mode:{type:String,default:"artifacts"},liveRevision:Number});
const emit=defineEmits(["clear-focus","open-matter","open-task","close","seen-update"]);
const rows=shallowRef([]),cursor=ref(""),indexing=ref(false),loading=ref(false),loaded=ref(false),problem=ref(""),slot=ref(""),detail=shallowRef(null),reading=ref(false);
const E=encodeURIComponent;
const correctionDraft=ref(""),correctionKey=ref(""),correctionSending=ref(false),correctionNotice=ref(""),correctionError=ref("");
const annotationDraft=shallowRef(null);
let correctionRetry,pendingCorrectionDraft,currentIntentRead;
const canCorrect=computed(()=>intent.value&&!props.readOnly&&detail.value?.card.current&&detail.value.card.canCorrect===true&&Number.isSafeInteger(detail.value.card.correctionRevision)&&typeof detail.value.card.correctionFence==="string");
function clearCorrection(){annotationDraft.value=null;correctionDraft.value="";correctionKey.value="";correctionError.value="";correctionRetry=undefined;}
function preserveCorrection(){
 const card=detail.value?.card;
 if(!canCorrect.value||correctionSending.value)return;
 if(annotationDraft.value){pendingCorrectionDraft={key:card.key,fence:card.correctionFence,task:card.task,slot:card.slot,annotation:annotationDraft.value};return;}
 if(correctionKey.value!==card?.key)return;
 const input=artifactRoot.value?.querySelector('[aria-label="纠正当前意图"]');
 pendingCorrectionDraft={key:card.key,fence:card.correctionFence,task:card.task,slot:card.slot,text:correctionDraft.value,
  focus:input===document.activeElement,from:input?.selectionStart,to:input?.selectionEnd,retry:correctionRetry};
}

function startCorrection(){
 if(!canCorrect.value)return;
 clearCorrection();correctionKey.value=detail.value.card.key;
 correctionNotice.value="";
}
// The server may emit the revision update before the POST response arrives,
 // unmounting the old exact card. Acknowledge only in the same parent scope.
async function submitIntentNotes(path,method,request){
 const bot=props.employeeId,mode=props.mode,focus=props.focus?.id;
 if(!canCorrect.value||method!=="POST"||request.key!==detail.value?.card.key)throw Error("意图已变化，请刷新。");
 const result=await props.api(path,method,request);
 if(result?.ok&&!dead&&!props.readOnly&&props.employeeId===bot&&props.mode===mode&&props.focus?.id===focus){
  pendingCorrectionDraft=undefined;currentIntentRead=undefined;clearCorrection();correctionNotice.value="批注已发送，正在按新要求更新理解。";void load();
 }
 return result;
}
async function sendCorrection(){
 const card=detail.value?.card,text=correctionDraft.value.trim();
 if(!canCorrect.value||!card||correctionKey.value!==card.key||!text||correctionSending.value)return;
 const bot=props.employeeId,mode=props.mode,scope=props.focus?.id;
 const live=()=>!dead&&props.employeeId===bot&&props.mode===mode&&props.focus?.id===scope&&!props.readOnly;
 const request=correctionRetry?.text===text&&correctionRetry.key===card.key&&correctionRetry.revision===card.correctionRevision&&correctionRetry.fence===card.correctionFence?correctionRetry:
  {key:card.key,slot:card.slot,task:card.task,matterId:card.matter.id,anchorTaskId:card.matter.anchor,revision:card.correctionRevision,fence:card.correctionFence,text,clientMessageId:generateClientMessageId()};
 correctionRetry=request;correctionSending.value=true;correctionError.value="";
 try{
  const result=await props.api("/employees/"+E(bot)+"/active-intents/correct","POST",request);
  if(!result?.ok)throw Error("未能更正意图，请刷新。");
  if(live()){clearCorrection();correctionNotice.value="更正已发送，正在按新要求更新理解。";void load();}
 }catch(err){
  if(live()&&correctionKey.value===request.key){correctionError.value=err?.message||"暂时无法发送，请重试。";}
 }finally{if(live())correctionSending.value=false;}
}

let dead=false,epoch=0,pageAbort,detailAbort,timer,refreshPending=false;
const background=coalescedViewportRead(refreshCurrent);
const intent=computed(()=>props.mode==="intentions"),label=computed(()=>intent.value?"意图":"产物");
const rowKey=card=>intent.value?card.slot:card.key;
const artifactRoot=ref(null),artifactDirectory=ref(null),artifactWide=ref(false),artifactDetailScroll=ref(null);
const selectedArtifact=computed(()=>!intent.value?rows.value.find(c=>rowKey(c)===slot.value):undefined);
let artifactObserver,artifactDirectoryTop=0,autoOpened=false;
function measureArtifact(){
 if(dead||intent.value)return;
 const w=artifactRoot.value?.getBoundingClientRect().width||0;
 if(w>0)artifactWide.value=w>=760;
}
onMounted(()=>{measureArtifact();if(typeof ResizeObserver!=="undefined"&&artifactRoot.value){artifactObserver=new ResizeObserver(measureArtifact);artifactObserver.observe(artifactRoot.value);}});
watch([artifactWide,loaded],([wide,ready])=>{
 if(wide&&ready&&!intent.value&&!autoOpened&&rows.value.length){autoOpened=true;if(!slot.value)void open(rows.value[0]);}
});
async function returnToArtifactDirectory(){
 const source=selectedArtifact.value?.key;close();await nextTick();
 if(dead||!artifactDirectory.value)return;
 artifactDirectory.value.scrollTop=artifactDirectoryTop;
 if(source)[...artifactDirectory.value.querySelectorAll("li[data-artifact-key]")].find(el=>el.dataset.artifactKey===source)?.querySelector(".artifact-opening")?.focus({preventScroll:true});
}

const displayRows=computed(()=>{if(!intent.value)return rows.value;const groups=new Map();for(const card of rows.value){const id=card.matter.id;if(!groups.has(id))groups.set(id,[]);groups.get(id).push(card);}return [...groups.values()].flat();});
const currentSignature=computed(()=>JSON.stringify((props.tasks||[]).map(t=>intent.value?
 [t.id,t.matterId,t.status,t.tag,t.revision,t.requirementHistory?.at(-1),t.requirementAlignment,!!t.supplementPending,t.deliveryVersions?.at(-1)?.ownerOnly]:
 [t.id,t.matterId,t.status,t.tag,t.stepOutputCount,t.deliveryVersions?.at(-1)?.id])));
// A successfully projected directory may be hidden by a compact exact
// artifact detail. Keep only its latest receipt until the directory really
// renders. In a wide two-column panel the directory is visible even with an
// old exact version open; neither reading nor acknowledgement changes that
// selection, focus, or the adjacent chat.
let presentedUpdate;
function flushPresentedUpdate(){
 const p=presentedUpdate;
 if(!p||dead||p.epoch!==epoch||p.bot!==props.employeeId||p.mode!==props.mode||p.focus!==props.focus?.id||!artifactDirectory.value?.getClientRects().length)return;
 presentedUpdate=undefined;emit("seen-update",p.mode,p.receipt,p.bot);
}
function rememberPresentedUpdate(receipt){
 presentedUpdate=receipt?{receipt,epoch,bot:props.employeeId,mode:props.mode,focus:props.focus?.id}:undefined;
 flushPresentedUpdate();
}
watch([artifactWide,slot],()=>{void nextTick(flushPresentedUpdate);});
function invalid(){
 clearCorrection();
 presentedUpdate=undefined;
 background.cancel();refreshPending=false;++epoch;autoOpened=false;artifactDirectoryTop=0;pageAbort?.abort();detailAbort?.abort();clearTimeout(timer);
 rows.value=[];cursor.value="";detail.value=null;slot.value="";reading.value=false;loaded.value=false;loading.value=false;problem.value="";indexing.value=false;
}
function query(exact,before){
 const q=new URLSearchParams();
 if(props.focus?.id)q.set("matter",props.focus.id);
 if(exact)q.set("exact",exact);else{q.set("limit","20");if(before)q.set("before",before);}
 return "/employees/"+E(props.employeeId)+(intent.value?"/active-intents?":"/artifact-feed?")+q;
}
async function load(more=false){
 if(dead||!props.employeeId||loading.value||more&&!cursor.value)return;
 if(!more&&loaded.value&&!intent.value){queueRefresh();return;}
 if(!more)invalid();else background.cancel();
 const token=epoch,bot=props.employeeId,focus=props.focus?.id,c=pageAbort=new AbortController();loading.value=true;
 try{
  const page=await props.api(query(undefined,more?cursor.value:""),"GET",undefined,{signal:c.signal,priority:"high"});
  if(dead||token!==epoch||c.signal.aborted||bot!==props.employeeId||focus!==props.focus?.id)return;
  if(!Array.isArray(page.cards)||page.cards.some(x=>!x.key||!x.matter?.anchor||focus&&x.matter.id!==focus||intent.value&&(!x.slot||!x.current)))throw Error("invalid artifact page");
  rows.value=[...new Map([...(more?rows.value:[]),...page.cards].map(x=>[rowKey(x),x])).values()];cursor.value=page.before||"";indexing.value=!!page.indexing;loaded.value=true;
  await nextTick();if(!dead&&token===epoch&&!c.signal.aborted&&bot===props.employeeId&&focus===props.focus?.id)rememberPresentedUpdate(page.updateReceipt);
  // Upgrade-only index progress. Never dispatch work or query each matter.
  if(indexing.value&&!rows.value.length&&!more)timer=setTimeout(()=>void load(),1700);
  // Clear the old payload immediately on a live event. A user who has
  // just clicked a current row should not need a second tap when the
  // compact event also arrives while its first exact GET is in flight.
  // Only the three non-authorizing identifiers survive that cancellation.
  const wanted=currentIntentRead;
  if(intent.value&&!more&&wanted&&!slot.value){
   const card=rows.value.find(x=>x.key===wanted.key&&x.slot===wanted.slot&&x.task===wanted.task);
   const saved=pendingCorrectionDraft;
   if(!card){currentIntentRead=undefined;pendingCorrectionDraft=undefined;}
   else{
    const matching=saved?.key===card.key&&saved.slot===card.slot&&saved.task===card.task?saved:undefined;
    if(saved&&!matching)pendingCorrectionDraft=undefined;
    // Keep the saved draft pending through a second cancellation; open()
    // rechecks the returned canCorrect/fence before attaching any of it.
    void open(card,card.key,matching).finally(()=>{if(token===epoch&&matching===pendingCorrectionDraft)pendingCorrectionDraft=undefined;});
   }
  }

 }catch{
  if(!dead&&token===epoch&&!c.signal.aborted){if(intent.value){currentIntentRead=undefined;pendingCorrectionDraft=undefined;}rows.value=[];cursor.value="";detail.value=null;slot.value="";loaded.value=true;problem.value="暂时无法读取"+label.value+"，或当前已无权访问。";}
 }finally{if(!dead&&token===epoch&&!c.signal.aborted){loading.value=false;if(refreshPending){refreshPending=false;queueRefresh();}}}
}
function queueRefresh(){
 if(dead||!props.employeeId)return;
 if(loading.value){refreshPending=true;return;}
 if(!loaded.value){void load();return;}
 background.request();
}
function validatePage(page,focus){
 if(!Array.isArray(page.cards)||page.cards.some(x=>!x.key||!x.matter?.anchor||focus&&x.matter.id!==focus||intent.value&&(!x.slot||!x.current)))throw Error("invalid artifact page");
 return page;
}
async function exactCard(card,key,signal,bot){
 const v=await props.api(query(key),"GET",undefined,{signal});
 const actual=v.card;
 if(actual?.key!==key||actual.task!==card.task||actual.kind!==card.kind||intent.value&&actual.slot!==card.slot||actual.matter?.id!==card.matter.id)throw Error("stale artifact version");
 let report;if(signal.aborted)throw Error("aborted");
 if(actual.kind==="report"){
  report=await props.api("/employees/"+E(bot)+"/tasks/"+E(actual.task)+"/delivery-versions/"+E(actual.version),"GET",undefined,{signal});
  if(report?.id!==actual.version)throw Error("stale report version");
 }
 return {card:actual,report};
}
async function refreshCurrent(signal,live){
 const token=epoch,bot=props.employeeId,focus=props.focus?.id,mode=props.mode,opened=detail.value,selectedSlot=slot.value,prior=rows.value;
 const current=()=>live()&&!dead&&token===epoch&&props.employeeId===bot&&props.focus?.id===focus&&props.mode===mode;
 try{
  let updateReceipt;
  const page=await refreshVisiblePages(async before=>{const v=validatePage(await props.api(query(undefined,before),"GET",undefined,{signal,priority:"high"}),focus);if(v.updateReceipt)updateReceipt=v.updateReceipt;return v;},prior.at(-1)?.key,current);
  if(!page||!current())return;
  const fresh=[...new Map(page.rows.map(x=>[rowKey(x),x])).values()];
  let nextDetail,unavailable=false;
  if(opened&&detail.value===opened&&slot.value===selectedSlot){
   try{nextDetail=await exactCard(opened.card,opened.card.key,signal,bot);}
   catch(e){if(!current())return;if(!transientRefreshError(e))unavailable=true;}
  }
  if(!current())return;
  // Keep the existing exact selected slot while a same-scope read is in
  // flight. If a genuine new head replaced it, only an actual authorized
  // neighbor from the selected source can identify its successor.
  let target=fresh.find(x=>rowKey(x)===slot.value);
  if(!target&&nextDetail&&detail.value===opened&&slot.value===selectedSlot){
   const card=nextDetail.card,possible=new Set([card.key,card.older,card.newer]);
   target=fresh.find(x=>possible.has(x.key)&&x.task===card.task&&x.kind===card.kind&&x.matter.id===card.matter.id);
  }
  rows.value=fresh;cursor.value=page.before;indexing.value=!!page.first.indexing;problem.value="";
  if(opened&&detail.value===opened&&slot.value===selectedSlot){
   if(unavailable||!target){close();if(unavailable)problem.value="这版"+label.value+"已不可查看，请刷新。";}
   else{slot.value=rowKey(target);if(nextDetail)detail.value=nextDetail;}
  }else if(slot.value&&!target)close();
  await nextTick();if(current())rememberPresentedUpdate(updateReceipt);
 }catch(e){if(current()){
  if(transientRefreshError(e))problem.value="暂时无法刷新，仍显示上次已读取的"+label.value+"。";
  else{invalid();loaded.value=true;problem.value="暂时无法读取"+label.value+"，或当前已无权访问。";}
 }}
}
function close(){
 currentIntentRead=undefined;pendingCorrectionDraft=undefined;clearCorrection();detailAbort?.abort();detail.value=null;slot.value="";reading.value=false;
}
async function open(card,key=card.key,saved){
 if(dead||!rows.value.some(x=>x.key===card.key))return;
 currentIntentRead=intent.value&&key===card.key?{key:card.key,slot:card.slot,task:card.task}:undefined;
 clearCorrection();
 if(!saved)pendingCorrectionDraft=undefined;
 if(!intent.value&&slot.value!==rowKey(card)){artifactDirectoryTop=artifactDirectory.value?.scrollTop||0;autoOpened=true;void nextTick(()=>{if(artifactDetailScroll.value)artifactDetailScroll.value.scrollTop=0;});}
 detailAbort?.abort();const c=detailAbort=new AbortController(),token=epoch,bot=props.employeeId,focus=props.focus?.id;
 slot.value=rowKey(card);reading.value=true;problem.value="";detail.value=null;
 try{
  const result=await exactCard(card,key,c.signal,bot);
  if(!dead&&token===epoch&&!c.signal.aborted&&bot===props.employeeId&&focus===props.focus?.id&&slot.value===rowKey(card)&&rows.value.some(x=>rowKey(x)===rowKey(card)&&x.task===card.task&&x.kind===card.kind&&x.matter.id===card.matter.id)){
   detail.value=result;
   if(saved&&canCorrect.value&&result.card.key===saved.key&&result.card.correctionFence===saved.fence){
    if(saved.annotation){annotationDraft.value=saved.annotation;return;}
    correctionKey.value=saved.key;correctionDraft.value=saved.text;correctionRetry=saved.retry;
    if(saved.focus){await nextTick();if(!dead&&token===epoch&&detail.value===result){
      const input=artifactRoot.value?.querySelector('[aria-label="纠正当前意图"]');
      input?.focus({preventScroll:true});input?.setSelectionRange(saved.from??0,saved.to??0);
    }}
   }
  }
 }catch{if(!dead&&token===epoch&&!c.signal.aborted){currentIntentRead=undefined;pendingCorrectionDraft=undefined;detail.value=null;slot.value="";problem.value="这版"+label.value+"已不可查看，请刷新。";}}
 finally{if(!dead&&token===epoch&&!c.signal.aborted)reading.value=false;}
}
// Event receipt invalidates any held old detail immediately. Coalesce the
// accompanying compact task-summary refresh; never use it as authority to
// construct an intention or revive absent versions.
watch([()=>props.employeeId,()=>props.focus?.id,()=>props.mode,()=>props.readOnly],()=>{currentIntentRead=undefined;pendingCorrectionDraft=undefined;correctionNotice.value="";correctionSending.value=false;invalid();void load();},{immediate:true});
watch([()=>props.liveRevision,currentSignature],()=>{
 // Current-only intent remains fail-closed on a live state change: the
 // existing authority fence still discards late or ended intent versions.
 // Immutable artifact views instead preserve their already verified data
 // until a same-scope revalidation succeeds or explicitly denies access.
 if(intent.value){preserveCorrection();const wasLoaded=loaded.value;invalid();if(wasLoaded)timer=setTimeout(()=>void load(),100);else void load();}
 else queueRefresh();
});
onBeforeUnmount(()=>{currentIntentRead=undefined;pendingCorrectionDraft=undefined;artifactObserver?.disconnect();dead=true;invalid();});
// Keep a compact summary as a summary: a full Markdown list/table/code
// belongs only in the expanded immutable intent, not literal markup in a
// clickable row. Do not truncate a condition into a misleading claim.
function intentSynopsis(card){
 const text=String(card.text||"").trim();
 return !text?"展开查看验收标准":/[\r\n`*_<>{}\[\]]/.test(text)||Array.from(text).length>100?"展开查看验收标准与限制":text;
}
// Directory labels use only already-authorized publication metadata. A
// generic report kind is not its subject; a genuine artifact name wins.
const cleanTitle=value=>String(value||"").trim().replace(/\s+/g," ");
const genericArtifactTitle=value=>["","结论报告","归档报告","归档产物","报告","产物"].includes(cleanTitle(value));
function artifactDirectoryTitle(card){
 const title=cleanTitle(card.title);
 if(!genericArtifactTitle(title))return title;
 return [card.taskTitle,card.matter?.title].map(cleanTitle).find(x=>!genericArtifactTitle(x))||title||"产物";
}
function artifactDirectoryDescription(card){
 const title=artifactDirectoryTitle(card),kind=card.kind==="report"?"报告":"产物";
 const parts=[kind+(card.archived?" · 归档":""),dateKey(card.at)+" "+directoryTime(card.at)];
 for(const name of [card.matter?.title,card.taskTitle]){
  const value=cleanTitle(name);if(value&&value!==title&&!parts.includes(value))parts.push(value);
 }
 if(card.tag)parts.push("#"+card.tag);
 if(card.text)parts.push(String(card.text)); // preserve the currently published summary for hover/assistive reading
 return parts.join("\n");
}
const redundantMatter=card=>cleanTitle(card.matter?.title)===artifactDirectoryTitle(card);
// Align day groups with the existing Beijing-time shortTime convention.
const directoryDayFormat=new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",year:"numeric",month:"long",day:"numeric"});
const directoryTimeFormat=new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
const dateKey=at=>{const d=new Date(at);return Number.isFinite(d.getTime())?directoryDayFormat.format(d):"未知日期";};
const dateHeading=at=>{const full=dateKey(at),year=dateKey(Date.now()).split("年")[0];return full.startsWith(year+"年")?full.slice(year.length+1):full;};
const directoryTime=at=>{const d=new Date(at);return Number.isFinite(d.getTime())?directoryTimeFormat.format(d):"";};
const fileURL=(card,i)=>"/api/employees/"+E(props.employeeId)+"/tasks/"+E(card.task)+"/delivery-versions/"+E(card.version)+"/files/"+i;
</script>
<template>
 <section ref="artifactRoot" class="bot-artifacts" :class="{'bot-intentions':intent}" :data-wide="artifactWide" :data-artifact-open="!!selectedArtifact" :aria-label="label">
  <div class="artifact-grid">
  <div ref="artifactDirectory" class="artifact-column" v-show="intent||artifactWide||!selectedArtifact">
   <header class="artifact-toolbar">
    <div><h2>{{focus?.title||label}}</h2><p>{{intent?"只显示当前进行中的目标":focus?"此事项的报告与文件":"报告与文件，按实际产出时间排列"}}</p></div>
    <button v-if="focus" type="button" class="ghost" @click="emit('clear-focus')">全部产物</button>
    <button type="button" class="artifact-icon"  :aria-label="'刷新'+label" :disabled="loading" @click="load()"><Icon name="refresh" :size="18"/></button>
    <button v-if="sidePanel" type="button" class="artifact-icon" aria-label="关闭右侧工作区" title="收起右侧工作区" @click="emit('close')"><Icon name="close" :size="18"/></button>
   </header>
   <p v-if="indexing" class="artifact-notice" role="status">正在整理已有归档；已完成的产物可直接查看。</p>
   <p v-if="problem" class="artifact-notice" role="alert">{{problem}}</p>
   <p v-if="intent&&correctionNotice" class="artifact-notice" role="status">{{correctionNotice}}</p>
   <p v-if="loading&&!loaded" class="artifact-notice" role="status">正在读取{{label}}…</p>
   <p v-else-if="loaded&&!rows.length&&!problem" class="artifact-notice">{{intent?"暂无正在进行的有效意图。":"还没有可查看的产物。"}}</p>
   <ol v-if="rows.length" class="artifact-list">
    <li v-for="(card,index) in displayRows" :key="rowKey(card)" :data-artifact-key="card.key" :data-artifact-kind="card.kind" :data-intent-slot="intent?card.slot:undefined" :data-source-task="card.task">
     <h3 v-if="intent&&(index===0||card.matter.id!==displayRows[index-1].matter.id)" class="intent-matter-heading" :data-intent-matter="card.matter.id"><button type="button" class="artifact-matter" @click="emit('open-matter',card.matter)">{{card.matter.title}}</button></h3>
     <h3 v-else-if="!intent&&(index===0||dateKey(card.at)!==dateKey(displayRows[index-1].at))" class="artifact-date" :title="dateKey(card.at)">{{dateHeading(card.at)}}</h3>
     <div class="artifact-row">
      <span v-if="intent" class="intent-symbol" :data-status="card.status" aria-hidden="true"></span><span v-else class="artifact-symbol" aria-hidden="true"><Icon :name="card.kind==='report'?'archive':'layers'" :size="18"/></span>
      <div v-if="!intent" class="artifact-item artifact-directory-item">
       <button type="button" class="artifact-opening" :aria-current="slot===rowKey(card)?'true':undefined" :title="artifactDirectoryTitle(card)+'\n'+artifactDirectoryDescription(card)" :aria-label="artifactDirectoryTitle(card)" :aria-description="artifactDirectoryDescription(card)" @click="open(card)">
        <span class="artifact-title"><span class="artifact-title-text">{{artifactDirectoryTitle(card)}}</span><Icon :name="slot===rowKey(card)?'down':'right'" :size="14"/></span>
       </button>
       <div class="artifact-meta artifact-directory-meta">
        <span class="artifact-type">{{card.kind==='report'?'报告':'产物'}}</span>
        <span class="artifact-clock" :title="dateKey(card.at)+' '+directoryTime(card.at)">{{directoryTime(card.at)}}</span>
        <span v-if="card.archived" class="archived-label">归档</span>
        <span v-else-if="card.current===false" class="artifact-revision">历史</span>
        <span v-else-if="card.older" class="artifact-revision">修订</span>
        <span v-if="card.tag" class="item-tag" :title="'#'+card.tag">#{{card.tag}}</span>
        <button type="button" class="artifact-matter" :data-redundant="redundantMatter(card)" :title="'所属事项：'+card.matter.title" :aria-label="'查看所属事项：'+card.matter.title" @click="emit('open-matter',card.matter)">
         <span class="artifact-matter-label">{{card.matter.title}}</span><Icon v-if="redundantMatter(card)" name="external" :size="13"/>
        </button>
       </div>
      </div>
      <div v-else class="artifact-item">
       <button type="button" class="artifact-opening" :aria-expanded="slot===rowKey(card)" @click="slot===rowKey(card)?close():open(card)">
        <span class="artifact-title" :title="card.title">{{card.title}}<Icon :name="slot===rowKey(card)?'down':'right'" :size="15"/></span>
        <span v-if="slot!==rowKey(card)&&!card.rsiStatus" class="artifact-summary">{{intentSynopsis(card)}}</span>
       </button>
       <RsiMatterStatus v-if="card.rsiStatus" :status="card.rsiStatus" :employee-id="employeeId" :api="api" :read-only="readOnly" :show-direction="card.rsiStatus.direction!==card.title" @refresh="load()"/>
       <div class="artifact-meta"><span v-if="!card.rsiStatus" class="intent-live-status">{{taskLabel(card.status)}}</span><span v-if="card.taskTitle&&card.taskTitle!==card.matter.title" class="artifact-source">{{card.taskTitle}}</span><span v-if="!card.rsiStatus">{{shortTime(card.at)}}</span><span v-if="card.tag" class="item-tag">#{{card.tag}}</span><span v-if="card.archived" class="archived-label">归档</span><RevisionButtons v-if="slot===rowKey(card)&&detail" class="intent-inline-versions" :older="detail.card.older" :newer="detail.card.newer" :busy="reading" label="切换意图版本" :caption="detail.card.current?'当前':'历史'" @select="key=>open(card,key)"/></div>
       <div v-if="intent&&slot===rowKey(card)" class="artifact-opened">
        <p v-if="reading" role="status" class="artifact-notice">正在读取这一版…</p>
        <IntentAnnotatedDetail v-if="detail" :key="detail.card.key" :card="detail.card" :api="submitIntentNotes" :employee-id="employeeId" :read-only="readOnly||correctionKey===detail.card.key" :initial-draft="annotationDraft" @draft="d=>annotationDraft=d"/>
        <div v-if="canCorrect&&!annotationDraft" class="intent-correction">
         <button v-if="correctionKey!==detail.card.key" class="ghost intent-correct-button" type="button" :disabled="correctionSending" @click="startCorrection">整体补充</button>
         <form v-else class="intent-correct-form" @submit.prevent="sendCorrection">
          <textarea v-model="correctionDraft" rows="2" maxlength="8000" aria-label="纠正当前意图" placeholder="哪里理解错了？直接告诉我正确的要求…" :disabled="correctionSending"></textarea>
          <div class="intent-correct-actions"><button type="button" class="ghost" :disabled="correctionSending" @click="clearCorrection">取消</button><button type="submit" class="intent-correct-send" :disabled="correctionSending||!correctionDraft.trim()">{{correctionSending?"发送中…":"发送更正"}}</button></div>
          <p v-if="correctionError" class="artifact-notice" role="alert">{{correctionError}}</p>
         </form>
        </div>
        <div v-else-if="detail?.card.current&&detail.card.rsiGrant&&!readOnly" class="intent-correction">
         <p class="artifact-notice">这是持续委托的原始授权，不是模型理解。<button type="button" class="ghost intent-correct-button" @click="emit('open-matter',detail.card.matter)">在事项中调整复查周期</button></p>
        </div>
        <p v-else-if="detail?.card.current&&!readOnly&&['approval','review_paused','review_pending'].includes(detail.card.status)" class="artifact-notice">请先在原事项中处理当前决定。<button type="button" class="ghost intent-correct-button" @click="emit('open-matter',detail.card.matter)">打开事项</button></p>
       </div>
      </div>
     </div>
    </li>
   </ol>
   <button v-if="cursor" type="button" class="ghost artifact-more" :disabled="loading" @click="load(true)">{{loading?"正在读取…":"更早的"+label}}<Icon name="down" :size="15"/></button>
  </div>
  <div v-if="!intent&&(artifactWide||selectedArtifact)" ref="artifactDetailScroll" class="artifact-detail-panel" :data-selected-artifact-key="selectedArtifact?.key" aria-label="产物详情">
   <div v-if="selectedArtifact" class="artifact-detail-column artifact-opened">
    <header class="artifact-detail-heading">
     <button type="button" class="artifact-icon" aria-label="返回产物列表" :title="artifactWide?'收起产物详情':'返回产物列表'" @click="returnToArtifactDirectory"><Icon :name="artifactWide?'close':'back'" :size="20"/></button>
     <div class="artifact-detail-heading-main">
      <div class="artifact-detail-heading-copy"><h2>{{detail?.card.title||selectedArtifact.title}}</h2>
       <div class="artifact-meta"><button type="button" class="artifact-matter" @click="emit('open-matter',selectedArtifact.matter)">{{selectedArtifact.matter.title}}</button>
        <span v-if="selectedArtifact.tag" class="item-tag">#{{selectedArtifact.tag}}</span><span>{{shortTime(detail?.card.at||selectedArtifact.at)}}</span></div></div>
      <PublicationActions v-if="detail&&(detail.report||detail.card.stepSource)" :key="detail.card.key" :employee-id="employeeId" :api="api"
       :card="detail.card" :report="detail.report" :read-only="readOnly" :exact-path="query(detail.card.key)"/>
     </div>
     <button v-if="sidePanel&&!artifactWide" type="button" class="artifact-icon" aria-label="关闭右侧工作区" title="收起右侧工作区" @click="emit('close')"><Icon name="close" :size="18"/></button>
    </header>
       <div class="artifact-reading">
        <p v-if="reading" role="status" class="artifact-notice">正在读取这一版…</p>
        <template v-if="detail">
         <RevisionButtons class="artifact-pager" :older="detail.card.older" :newer="detail.card.newer" :busy="reading" :label="label+'版本'" :caption="(detail.card.key===selectedArtifact.key?'当前':'历史')+' · '+shortTime(detail.card.at)" @select="key=>open(selectedArtifact,key)"/>
         <ReportReading v-if="detail.report" :key="detail.card.key" :text="detail.report.body||detail.report.text" :detail="detail.report" :version-id="detail.card.version" :employee-id="employeeId" :task-id="detail.card.task" :archive-base="filesArchiveBase(employeeId,detail.card.task)" :api="api"/>
         <MessageText v-else-if="detail.card.detail||detail.card.text" :text="detail.card.detail||detail.card.text" :archive-base="filesArchiveBase(employeeId,detail.card.task)" report/>
         <p v-if="detail.card.previewUnavailable" class="artifact-notice">此版原网页预览已无法读取。<button type="button" class="ghost" @click="emit('open-task',detail.card.task)">查看原记录</button></p>
         <p v-else-if="!detail.report&&!detail.card.detail&&!detail.card.text&&!detail.card.urls?.length" class="artifact-notice">原文未留存。</p>
         <div v-if="detail.card.urls?.length||detail.report?.files?.length" class="artifact-files">
          <OriginalArtifactFile v-for="file in detail.card.urls||[]" :key="file.url" :url="file.url" :name="file.name"/>
          <OriginalArtifactFile v-for="(file,i) in detail.report?.files||[]" :key="detail.card.version+':'+i" :url="fileURL(detail.card,i)" :name="file.name" :zip="detail.report.previewArchive?.index===i"/>
         </div>
        </template>
       </div>
   </div>
   <p v-else class="artifact-notice">选择一项产物，查看准确原文、版本及附件。</p>
  </div>
  </div>
 </section>
</template>
<style scoped>
.bot-artifacts{flex:1;min-width:0;min-height:0;overflow:auto;background:var(--surface);color:var(--text);overscroll-behavior:contain}
.artifact-column{width:100%;max-width:850px;margin:0 auto;padding:0 22px 34px;box-sizing:border-box}
.artifact-toolbar{display:flex;gap:10px;align-items:center;min-height:66px;border-bottom:1px solid var(--border);padding:8px 0;box-sizing:border-box}
.artifact-toolbar>div{flex:1;min-width:0}.artifact-toolbar h2{font-size:20px;line-height:1.35;overflow-wrap:anywhere;margin:0}.artifact-toolbar p{font-size:13px;color:var(--muted);margin:3px 0 0}
.artifact-toolbar button{flex:none;min-height:44px}.artifact-icon{width:44px;background:transparent;border:0;color:var(--text-2)}
.artifact-list{list-style:none;padding:0;margin:0}.artifact-date{font-size:12px;font-weight:500;color:var(--muted);margin:18px 0 8px}
.artifact-row{display:grid;grid-template-columns:32px minmax(0,1fr);gap:11px;position:relative;padding:12px 0;border-bottom:1px solid var(--border-light,var(--border))}
.artifact-symbol{display:grid;place-items:center;width:32px;height:32px;background:var(--surface-2);color:var(--accent-text);border-radius:8px;flex:none}
.artifact-item{min-width:0}.artifact-opening{display:block;width:100%;height:auto;min-height:36px;background:transparent;border:0;border-radius:0;color:var(--text);padding:0;text-align:left;white-space:normal}
.artifact-title{display:flex;align-items:center;gap:4px;font-size:15px;line-height:1.5;font-weight:600;overflow-wrap:anywhere}.artifact-title .icon-svg{color:var(--muted);flex:none}
.artifact-summary{display:block;font-size:13px;line-height:1.5;color:var(--text-2);margin-top:2px;white-space:pre-wrap;overflow-wrap:anywhere}
.artifact-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--muted);margin-top:4px;min-height:24px}
.artifact-matter{border:0;background:transparent;color:var(--accent-text);text-align:left;padding:0;font-size:12px;white-space:normal;overflow-wrap:anywhere;max-width:100%;min-height:28px;height:auto}
.item-tag{font-size:12px;font-weight:500;color:var(--muted);overflow-wrap:anywhere;max-width:100%;line-height:1.35}.artifact-source{max-width:100%;overflow-wrap:anywhere;line-height:1.35}.intent-matter-heading{margin:14px 0 3px;font-size:13px;border-bottom:1px solid var(--border-light,var(--border));font-weight:600}.intent-matter-heading .artifact-matter{font-size:14px;font-weight:600;color:var(--text-2);min-height:36px}.intent-live-status{color:var(--accent-text);font-weight:500}.archived-label{padding:2px 6px;border-radius:5px;background:var(--surface-2)}
.artifact-opened{padding:8px 0 12px;min-width:0;overflow-wrap:anywhere;line-height:1.55}
.bot-intentions .artifact-row{grid-template-columns:12px minmax(0,1fr);gap:9px;padding:10px 0 9px}.intent-symbol{width:8px;height:8px;border:1px solid var(--accent);border-radius:100%;margin:8px 0 0 1px;background:var(--surface)}.intent-symbol[data-status="running"]{background:var(--accent)}.bot-intentions .artifact-opening{min-height:0}.bot-intentions .artifact-title{font-size:15px;line-height:1.5}.bot-intentions .artifact-summary{font-size:13px;margin-top:2px;color:var(--text-2)}.bot-intentions .artifact-meta{font-size:12px;gap:6px;margin-top:4px}.intent-inline-versions{margin:0 0 0 auto;flex:none;color:var(--muted)}.bot-intentions .artifact-opened{padding-top:3px;padding-bottom:4px}.bot-intentions .intent-matter-heading{margin:12px 0 0;font-size:14px;border-bottom:1px solid var(--border-light,var(--border))}.bot-intentions .artifact-toolbar h2{font-size:17px}.bot-intentions .artifact-toolbar p{font-size:12px}.artifact-pager{display:flex;justify-content:flex-end;width:max-content;max-width:100%;margin:0 0 0 auto}.artifact-files{display:grid;gap:4px;margin:12px 0}.artifact-files a{display:flex;align-items:center;gap:6px;min-height:44px;color:var(--accent-text);overflow-wrap:anywhere}
.artifact-notice{font-size:13px;color:var(--muted);padding:15px 0;margin:0}.artifact-more{display:flex;align-items:center;margin:14px auto;min-height:44px}
@media(max-width:767px){.artifact-column{padding:0 16px calc(22px + env(safe-area-inset-bottom,0px))}.artifact-toolbar{min-height:58px}.artifact-toolbar h2{font-size:18px}.artifact-toolbar p{font-size:12px}.artifact-row{grid-template-columns:30px minmax(0,1fr);gap:8px;padding:7px 0}.artifact-symbol{width:30px;height:30px}.artifact-opening{min-height:40px}.bot-intentions .artifact-row{grid-template-columns:12px minmax(0,1fr);gap:8px;padding:8px 0}.bot-intentions .artifact-opening{min-height:30px}.artifact-matter{min-height:36px}.artifact-meta{margin-top:0;gap:6px}}

.bot-artifacts:not(.bot-intentions){display:flex;overflow:hidden}
.bot-artifacts:not(.bot-intentions) .artifact-grid{flex:1;min-width:0;min-height:0;display:flex;overflow:hidden}
.bot-artifacts:not(.bot-intentions) .artifact-column{flex:1;min-width:0;min-height:0;max-width:none;padding:0 16px 20px;margin:0;overflow:auto;scrollbar-width:thin;overscroll-behavior:contain}
.bot-artifacts:not(.bot-intentions)[data-wide="true"] .artifact-grid{display:grid;grid-template-columns:clamp(230px,31%,300px) minmax(0,1fr)}
.bot-artifacts:not(.bot-intentions)[data-wide="true"] .artifact-column{border-right:1px solid var(--border);padding:0 12px 20px}
.bot-artifacts:not(.bot-intentions) .artifact-toolbar{position:sticky;top:0;background:var(--surface);z-index:2;min-height:53px;gap:6px;padding:8px 0}
.bot-artifacts:not(.bot-intentions) .artifact-toolbar h2{font-size:16px;font-weight:550}
.bot-artifacts:not(.bot-intentions) .artifact-toolbar p{font-size:12px;line-height:1.3}
.bot-artifacts:not(.bot-intentions)[data-wide="true"] .artifact-toolbar p{display:none}
/* A publication directory keeps exactly two readable lines. The original
   report/body and matter actions remain in their existing exact-version paths. */
.bot-artifacts:not(.bot-intentions) .artifact-date{margin:9px 0 3px;font-size:12px;line-height:17px;font-weight:500}
.bot-artifacts:not(.bot-intentions) .artifact-list>li:first-child>.artifact-date{margin-top:7px}
.bot-artifacts:not(.bot-intentions) .artifact-row{grid-template-columns:27px minmax(0,1fr);gap:8px;padding:3px 0}
.bot-artifacts:not(.bot-intentions) .artifact-symbol{width:27px;height:27px;border-radius:7px;margin-top:5px}
.artifact-directory-item>.artifact-opening{min-height:34px;padding:0}
.artifact-directory-item .artifact-title{font-size:14px;line-height:1.4;font-weight:500;justify-content:space-between;gap:4px}
.artifact-title-text{min-width:0;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.artifact-directory-meta{min-width:0;min-height:25px;gap:6px;margin:0;flex-wrap:nowrap;font-size:12px;line-height:1.4;white-space:nowrap}
.artifact-directory-meta>.artifact-type,.artifact-directory-meta>.artifact-clock,.artifact-directory-meta>.artifact-revision,.artifact-directory-meta>.archived-label{flex:none;white-space:nowrap}
.artifact-directory-meta>.artifact-clock{font-variant-numeric:tabular-nums}
.artifact-directory-meta>.artifact-type{color:var(--text-2)}
.artifact-directory-meta>.archived-label{padding:1px 4px;font-size:11px}
.artifact-directory-meta>.item-tag{min-width:0;max-width:6.5em;flex:0 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.artifact-directory-meta .artifact-matter{min-width:26px;min-height:25px;height:25px;flex:0 1 auto;display:flex;align-items:center;justify-content:flex-start;gap:3px;overflow:hidden;white-space:nowrap;font-size:12px;line-height:1.4}
.artifact-matter-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}
.artifact-directory-meta .artifact-matter[data-redundant="true"]{flex:0 0 26px;justify-content:center}
.artifact-directory-meta .artifact-matter[data-redundant="true"] .artifact-matter-label{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.artifact-directory-meta .artifact-matter:focus-visible,.artifact-directory-item>.artifact-opening:focus-visible{outline:2px solid var(--accent);outline-offset:-2px;border-radius:4px}
.bot-artifacts:not(.bot-intentions) .artifact-opening[aria-current="true"] .artifact-title{color:var(--accent-text)}
.bot-artifacts:not(.bot-intentions) .artifact-row:has(.artifact-opening[aria-current="true"]){background:var(--surface-2);border-radius:4px}
@media(max-width:767px){.artifact-directory-item>.artifact-opening{min-height:38px}.artifact-directory-meta{min-height:28px}.artifact-directory-meta .artifact-matter{min-height:28px;height:28px}}
.artifact-detail-panel{flex:1;min-width:0;min-height:0;overflow:auto;scrollbar-width:thin;overscroll-behavior:contain}
.artifact-detail-column{max-width:920px;margin:auto;padding:0 20px 28px;min-width:0}
.artifact-detail-heading{display:flex;align-items:center;gap:8px;border-bottom:1px solid var(--border);padding:12px 0 9px}
/* Use the detail pane's available width, rather than the viewport width.
   On compact/side-panel layouts the whole action group wraps under the title. */
.artifact-detail-heading-main{display:flex;flex:1;min-width:0;align-items:center;flex-wrap:wrap;gap:4px 12px}
/* Let the full title size the first flex line; metadata must wrap inside
   that title column rather than force even a short title's actions away. */
.artifact-detail-heading-copy{flex:1 1 auto;min-width:min(10rem,100%);max-width:100%}
.artifact-detail-heading-copy .artifact-meta{contain:inline-size}
.artifact-detail-heading h2{font-size:18px;font-weight:600;line-height:1.35;margin:0;overflow-wrap:anywhere}
.artifact-detail-heading .artifact-meta{margin:4px 0 0;gap:8px}
.artifact-detail-heading>.artifact-icon{width:40px;min-height:40px;flex:none;align-self:flex-start;margin-top:4px}
.artifact-detail-column>.artifact-reading{margin:12px 0 0;min-width:0;overflow-wrap:anywhere;line-height:1.55}
@media(max-width:767px){.artifact-detail-column{padding:0 14px 24px}}
.intent-correction{margin:8px 0 2px;min-width:0}.intent-correct-button{min-height:44px;font-size:13px;color:var(--accent-text);padding:0 8px}.intent-correct-form{display:grid;gap:6px}.intent-correct-form textarea{width:100%;box-sizing:border-box;min-height:64px;border:1px solid var(--border);border-radius:12px;background:var(--bg);color:var(--text);font:inherit;font-size:14px;padding:10px;resize:vertical}.intent-correct-actions{display:flex;justify-content:flex-end;gap:8px}.intent-correct-actions button{min-height:44px;padding:0 12px}.intent-correct-send{border:0;background:var(--text);color:var(--surface);border-radius:12px;font-size:13px}.intent-correct-actions button:disabled{opacity:.45}
</style>
