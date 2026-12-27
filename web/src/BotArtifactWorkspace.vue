<script setup vapor>
import {computed,onBeforeUnmount,ref,shallowRef,watch} from "vue";
import Icon from "./Icon.vue";
import MessageText from "./MessageText.vue";
import ReportReading from "./ReportReading.vue";
import {shortTime} from "./task-status.js";
import {filesArchiveBase} from "./markdown.js";

const props=defineProps({employeeId:String,api:Function,tasks:Array,focus:Object});
const emit=defineEmits(["clear-focus","open-matter","open-task"]);
const rows=shallowRef([]),cursor=ref(""),indexing=ref(false),loading=ref(false),loaded=ref(false),problem=ref(""),slot=ref(""),detail=shallowRef(null),reading=ref(false);
const E=encodeURIComponent;
let dead=false,epoch=0,pageAbort,detailAbort,timer;
const currentSignature=computed(()=>JSON.stringify((props.tasks||[]).map(t=>[t.id,t.matterId,t.status,t.stepOutputCount,t.deliveryVersions?.at(-1)?.id])));
function invalid(){
 ++epoch;pageAbort?.abort();detailAbort?.abort();clearTimeout(timer);
 rows.value=[];cursor.value="";detail.value=null;slot.value="";reading.value=false;loaded.value=false;loading.value=false;problem.value="";indexing.value=false;
}
function query(exact,before){
 const q=new URLSearchParams();
 if(props.focus?.id)q.set("matter",props.focus.id);
 if(exact)q.set("exact",exact);else{q.set("limit","20");if(before)q.set("before",before);}
 return "/employees/"+E(props.employeeId)+"/artifact-feed?"+q;
}
async function load(more=false){
 if(dead||!props.employeeId||loading.value||more&&!cursor.value)return;
 if(!more)invalid();
 const token=epoch,bot=props.employeeId,focus=props.focus?.id,c=pageAbort=new AbortController();loading.value=true;
 try{
  const page=await props.api(query(undefined,more?cursor.value:""),"GET",undefined,{signal:c.signal,priority:"high"});
  if(dead||token!==epoch||c.signal.aborted||bot!==props.employeeId||focus!==props.focus?.id)return;
  if(!Array.isArray(page.cards)||page.cards.some(x=>!x.key||!x.matter?.anchor||focus&&x.matter.id!==focus))throw Error("invalid artifact page");
  rows.value=[...new Map([...(more?rows.value:[]),...page.cards].map(x=>[x.key,x])).values()];cursor.value=page.before||"";indexing.value=!!page.indexing;loaded.value=true;
  // Upgrade-only index progress. Never dispatch work or query each matter.
  if(indexing.value&&!rows.value.length&&!more)timer=setTimeout(()=>void load(),1700);
 }catch{
  if(!dead&&token===epoch&&!c.signal.aborted){rows.value=[];cursor.value="";detail.value=null;slot.value="";loaded.value=true;problem.value="暂时无法读取产物，或当前已无权访问。";}
 }finally{if(!dead&&token===epoch&&!c.signal.aborted)loading.value=false;}
}
function close(){
 detailAbort?.abort();detail.value=null;slot.value="";reading.value=false;
}
async function open(card,key=card.key){
 if(dead||!rows.value.some(x=>x.key===card.key))return;
 detailAbort?.abort();const c=detailAbort=new AbortController(),token=epoch,bot=props.employeeId,focus=props.focus?.id;
 slot.value=card.key;reading.value=true;problem.value="";detail.value=null;
 try{
  const v=await props.api(query(key),"GET",undefined,{signal:c.signal});
  if(dead||token!==epoch||c.signal.aborted||bot!==props.employeeId||focus!==props.focus?.id||slot.value!==card.key)return;
  const actual=v.card;
  // A version transition must stay on this actual task/matter and original
  // artifact type. The server's exact authorized neighbor is the only link.
  if(actual?.key!==key||actual.task!==card.task||actual.kind!==card.kind||actual.matter?.id!==card.matter.id)throw Error("stale artifact version");
  let report;
  if(actual.kind==="report"){
   report=await props.api("/employees/"+E(bot)+"/tasks/"+E(actual.task)+"/delivery-versions/"+E(actual.version),"GET",undefined,{signal:c.signal});
   if(report?.id!==actual.version)throw Error("stale report version");
  }
  if(!dead&&token===epoch&&!c.signal.aborted&&bot===props.employeeId&&focus===props.focus?.id&&slot.value===card.key)detail.value={card:actual,report};
 }catch{if(!dead&&token===epoch&&!c.signal.aborted){detail.value=null;slot.value="";problem.value="这版产物已不可查看，请刷新。";}}
 finally{if(!dead&&token===epoch&&!c.signal.aborted)reading.value=false;}
}
watch([()=>props.employeeId,()=>props.focus?.id,currentSignature],()=>{invalid();void load()},{immediate:true});
onBeforeUnmount(()=>{dead=true;invalid();});
const dateKey=at=>{const d=new Date(at);return Number.isFinite(d.getTime())?d.toLocaleDateString("zh-CN",{year:"numeric",month:"long",day:"numeric"}):"未知日期";};
const fileURL=(card,i)=>"/api/employees/"+E(props.employeeId)+"/tasks/"+E(card.task)+"/delivery-versions/"+E(card.version)+"/files/"+i;
</script>
<template>
 <section class="bot-artifacts" aria-label="产物">
  <div class="artifact-column">
   <header class="artifact-toolbar">
    <div><h2>{{focus?.title||"产物"}}</h2><p>{{focus?"此事项的报告与文件":"报告与文件，按实际产出时间排列"}}</p></div>
    <button v-if="focus" type="button" class="ghost" @click="emit('clear-focus')">全部产物</button>
    <button type="button" class="artifact-icon" aria-label="刷新产物" :disabled="loading" @click="load()"><Icon name="refresh" :size="18"/></button>
   </header>
   <p v-if="indexing" class="artifact-notice" role="status">正在整理已有归档；已完成的产物可直接查看。</p>
   <p v-if="problem" class="artifact-notice" role="alert">{{problem}}</p>
   <p v-if="loading&&!loaded" class="artifact-notice" role="status">正在读取产物…</p>
   <p v-else-if="loaded&&!rows.length&&!problem" class="artifact-notice">还没有可查看的产物。</p>
   <ol v-if="rows.length" class="artifact-list">
    <li v-for="(card,index) in rows" :key="card.key" :data-artifact-key="card.key" :data-artifact-kind="card.kind">
     <h3 v-if="index===0||dateKey(card.at)!==dateKey(rows[index-1].at)" class="artifact-date">{{dateKey(card.at)}}</h3>
     <div class="artifact-row">
      <span class="artifact-symbol"><Icon :name="card.kind==='report'?'archive':'layers'" :size="19"/></span>
      <div class="artifact-item">
       <button type="button" class="artifact-opening" :aria-expanded="slot===card.key" @click="slot===card.key?close():open(card)">
        <span class="artifact-title">{{card.title}}<Icon name="right" :size="15"/></span>
        <span v-if="card.text" class="artifact-summary">{{card.text}}</span>
        <span v-else-if="card.kind==='report'" class="artifact-summary">查看原报告</span>
        <span v-else class="artifact-summary">查看原产物</span>
       </button>
       <div class="artifact-meta"><button type="button" class="artifact-matter" @click="emit('open-matter',card.matter)">{{card.matter.title}}</button><span>{{shortTime(card.at)}}</span><span v-if="card.archived" class="archived-label">归档</span></div>
       <div v-if="slot===card.key" class="artifact-opened">
        <p v-if="reading" role="status" class="artifact-notice">正在读取这一版…</p>
        <template v-if="detail">
         <div class="artifact-pager" aria-label="产物版本">
          <button type="button" aria-label="上一版" :disabled="!detail.card.older||reading" @click="open(card,detail.card.older)"><Icon name="back" :size="16"/>上一版</button>
          <span aria-live="polite">{{detail.card.key===card.key?"当前显示":"历史版本"}} · {{shortTime(detail.card.at)}}</span>
          <button type="button" aria-label="下一版" :disabled="!detail.card.newer||reading" @click="open(card,detail.card.newer)">下一版<Icon name="right" :size="16"/></button>
         </div>
         <ReportReading v-if="detail.report" :key="detail.card.key" :text="detail.report.body||detail.report.text" :detail="detail.report" :version-id="detail.card.version" :employee-id="employeeId" :task-id="detail.card.task" :archive-base="filesArchiveBase(employeeId,detail.card.task)" :api="api"/>
         <MessageText v-else-if="detail.card.detail||detail.card.text" :text="detail.card.detail||detail.card.text" :archive-base="filesArchiveBase(employeeId,detail.card.task)" report/>
         <p v-if="detail.card.previewUnavailable" class="artifact-notice">此版原网页预览已无法读取。<button type="button" class="ghost" @click="emit('open-task',detail.card.task)">查看原记录</button></p>
         <p v-else-if="!detail.report&&!detail.card.detail&&!detail.card.text&&!detail.card.urls?.length" class="artifact-notice">原文未留存。</p>
         <div v-if="detail.card.urls?.length||detail.report?.files?.length" class="artifact-files">
          <a v-for="file in detail.card.urls||[]" :key="file.url" :href="file.url" target="_blank" rel="noopener noreferrer"><Icon name="archive" :size="15"/>{{file.url.startsWith("/preview/")?"打开原网页预览 · "+file.name:file.name}}</a>
          <a v-for="(file,i) in detail.report?.files||[]" :key="i" :href="fileURL(detail.card,i)" target="_blank" rel="noopener noreferrer"><Icon name="archive" :size="15"/>{{detail.report.previewArchive?.index===i?"下载原版网页（ZIP） · "+file.name:file.name}}</a>
         </div>
        </template>
       </div>
      </div>
     </div>
    </li>
   </ol>
   <button v-if="cursor" type="button" class="ghost artifact-more" :disabled="loading" @click="load(true)">{{loading?"正在读取…":"更早的产物"}}<Icon name="down" :size="15"/></button>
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
.archived-label{padding:2px 6px;border-radius:5px;background:var(--surface-2)}
.artifact-opened{padding:8px 0 12px;min-width:0;overflow-wrap:anywhere;line-height:1.55}
.artifact-pager{display:flex;align-items:center;justify-content:space-between;gap:5px;min-width:0;margin:6px 0 12px;border-block:1px solid var(--border-light,var(--border));color:var(--muted);font-size:12px}
.artifact-pager button{background:transparent;border:0;color:var(--accent-text);font-size:12px;gap:3px;padding:0 5px;min-height:44px;white-space:nowrap}
.artifact-pager span{text-align:center;overflow-wrap:anywhere}.artifact-files{display:grid;gap:4px;margin:12px 0}.artifact-files a{display:flex;align-items:center;gap:6px;min-height:44px;color:var(--accent-text);overflow-wrap:anywhere}
.artifact-notice{font-size:13px;color:var(--muted);padding:15px 0;margin:0}.artifact-more{display:flex;align-items:center;margin:14px auto;min-height:44px}
@media(max-width:767px){.artifact-column{padding:0 16px calc(22px + env(safe-area-inset-bottom,0px))}.artifact-toolbar{min-height:58px}.artifact-toolbar h2{font-size:18px}.artifact-toolbar p{font-size:12px}.artifact-row{grid-template-columns:30px minmax(0,1fr);gap:8px;padding:7px 0}.artifact-symbol{width:30px;height:30px}.artifact-opening{min-height:40px}.artifact-matter{min-height:36px}.artifact-meta{margin-top:0;gap:6px}}
</style>
