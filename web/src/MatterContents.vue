<script setup vapor>
import {computed,onBeforeUnmount,ref,shallowRef,watch} from "vue";
import Icon from "./Icon.vue";
import {shortTime} from "./task-status.js";
const props=defineProps({api:Function,employee:String,matter:Object,kind:String,cards:Array,moreTimeline:Boolean,revision:String,readOnly:Boolean,busy:Boolean,rsi:Boolean,historicalIntent:Boolean});
const emit=defineEmits(["open"]);
const intent=computed(()=>props.kind==="intent"),section=computed(()=>intent.value?"意图":"产物");
const shown=ref(false),separate=ref(false),reading=ref(false),failed=ref(false),before=ref(""),scoped=shallowRef([]);
let generation=0,request,dead=false;
const pastOpen=ref(false),pastPage=shallowRef([]),pastBefore=ref(""),pastBusy=ref(false),pastError=ref(false);
let pastSeq=0,pastRequest;
function clearPast(){++pastSeq;pastRequest?.abort();pastPage.value=[];pastBefore.value="";pastBusy.value=false;pastError.value=false;}
async function past(more=false){
 if(!intent.value||!props.historicalIntent||!pastOpen.value||pastBusy.value)return;
 const b=props.employee,m=props.matter,seq=++pastSeq;pastRequest?.abort();pastRequest=new AbortController();const {signal}=pastRequest;
 const still=()=>seq===pastSeq&&!signal.aborted&&!dead&&props.employee===b&&props.matter?.id===m.id&&props.historicalIntent&&pastOpen.value;
 const q=new URLSearchParams({lane:"intent-records",limit:"10"});if(more&&pastBefore.value)q.set("before",pastBefore.value);
 pastBusy.value=true;pastError.value=false;
 try{const v=await props.api("/employees/"+encodeURIComponent(b)+"/tasks/"+encodeURIComponent(m.anchor)+"/matter-feed?"+q,"GET",undefined,{signal});
  if(!still())return;if(v.matterId!==m.id||!Array.isArray(v.cards)||!v.cards.every(c=>c.kind==="intent"&&c.current===false))throw Error("history changed");
  pastPage.value=[...new Map([...(more?pastPage.value:[]),...v.cards].map(c=>[c.key,c])).values()];pastBefore.value=v.before||"";
 }catch{if(still())pastError.value=true;}finally{if(still())pastBusy.value=false;}
}
function togglePast(){pastOpen.value=!pastOpen.value;clearPast();if(pastOpen.value)void past();}
watch([()=>props.employee,()=>props.matter?.id,()=>props.matter?.anchor,()=>props.historicalIntent,()=>props.readOnly],()=>{pastOpen.value=false;clearPast();});
watch(()=>props.revision,()=>{clearPast();if(pastOpen.value)void past();});
const isItem=c=>intent.value?c.kind==="intent"&&c.current:["step","report","archive_report","archive_step"].includes(c.kind);
const timeline=computed(()=>props.cards?.filter(isItem)||[]);
const rows=computed(()=>separate.value?scoped.value:timeline.value);
const count=computed(()=>intent.value?1:2),display=computed(()=>shown.value?rows.value:rows.value.slice(0,count.value));
const expandLabel=computed(()=>shown.value?"收起":intent.value?"另有 "+(rows.value.length-1)+" 项意图":"查看其余 "+(rows.value.length-2)+" 份");
function reset(){++generation;request?.abort();separate.value=false;reading.value=false;failed.value=false;scoped.value=[];before.value="";}
async function read(more=false){
 const bot=props.employee,m=props.matter;
 if(!m?.id||reading.value||!props.moreTimeline)return;
 const seq=++generation;request?.abort();request=new AbortController();const {signal}=request;
 const valid=()=>!dead&&!signal.aborted&&seq===generation&&props.employee===bot&&props.matter?.id===m.id;
 const q=new URLSearchParams({limit:"12"});if(more&&before.value)q.set("before",before.value);
 // A mixed timeline can bury every publication / active intent behind other events.
 // Read only its authorized source, not a global bot listing or raw task history.
 const path=intent.value?("/employees/"+encodeURIComponent(bot)+"/tasks/"+encodeURIComponent(m.anchor)+"/matter-feed"):("/employees/"+encodeURIComponent(bot)+"/artifact-feed");
 if(intent.value)q.set("lane",m.historical?"timeline":"intents");else q.set("matter",m.id);
 failed.value=false;reading.value=true;
 try{
  const res=await props.api(path+"?"+q,"GET",undefined,{signal});if(!valid())return;
  if(!Array.isArray(res.cards)||intent.value&&res.matterId!==m.id)throw Error("stale matter");
  let page;
  if(intent.value)page=res.cards.filter(c=>c.current&&c.kind==="intent");
  else{if(res.cards.some(c=>!c.key||c.matter?.id!==m.id||c.matter.anchor!==m.anchor||!["report","step"].includes(c.kind)))throw Error("invalid product scope");
   page=res.cards.map(c=>({...c,key:c.archived?c.key:c.nativeKey,kind:c.archived?"archive_"+c.kind:c.kind})).filter(c=>c.key);}
  const result=[...new Map([...(more?scoped.value:[]),...page].map(c=>[c.key,c])).values()];
  if(res.indexing&&!intent.value){for(const c of timeline.value)if(!result.some(x=>x.key===c.key||c.version&&x.version===c.version))result.push(c);result.sort((a,b)=>b.at-a.at);}
  before.value=res.before||"";scoped.value=result;separate.value=true;
 }catch{if(valid())failed.value=true;}
 finally{if(valid())reading.value=false;}
}
watch([()=>props.employee,()=>props.matter?.id,()=>props.matter?.anchor,()=>props.kind,()=>props.readOnly],()=>{shown.value=false;reset();});
watch([()=>props.revision,()=>props.moreTimeline,()=>props.cards],()=>{const reload=separate.value||reading.value||shown.value;reset();if(props.moreTimeline&&(reload||!timeline.value.length))void read();},{immediate:true});
function more(){shown.value=true;void read(separate.value);}
onBeforeUnmount(()=>{dead=true;reset();clearPast();});
const title=c=>intent.value?c.title:c.kind==="report"?"结论报告":c.title||"已发布产物";
</script>
<template>
 <section class="overview-section" :class="intent?'matter-intents':'matter-products'" :aria-label="'事项'+section">
  <div class="section-head"><h3>{{section}}</h3><button v-if="rows.length>count" type="button" class="section-action" :aria-expanded="shown" @click="shown=!shown">{{expandLabel}}</button></div>
  <ul v-if="display.length" class="content-list">
   <li v-for="item in display" :key="item.key" :data-content-key="item.key">
    <button type="button" :class="intent?'intent-link':'content-link'" :disabled="busy" @click="emit('open',item)">
     <span v-if="intent" class="intent-current">当前</span><Icon v-else :name="item.kind.endsWith('report')?'archive':'file'" :size="17"/>
     <span class="content-copy"><strong>{{title(item)}}</strong><span v-if="!intent&&item.text&&item.text!==title(item)" class="content-preview">{{item.text}}</span></span>
     <time v-if="!intent">{{shortTime(item.at)}}</time><Icon name="right" :size="13"/>
    </button>
   </li>
  </ul>
  <p v-else-if="reading" class="section-empty" role="status">正在读取{{section}}…</p>
  <p v-else-if="failed" class="section-empty">未能读取{{section}}。<button class="section-action" type="button" @click="read()">重试</button></p>
  <p v-else class="section-empty">{{intent?(rsi?'按本事项的持续委托推进。':'暂无生效中的意图。'):'暂无已发布的产物。'}}</p>
  <button v-if="moreTimeline&&(separate?before:rows.length)" type="button" class="section-action" :disabled="reading" @click="more()">{{reading?'正在读取…':'查看更早的'+section}}</button>
  <div v-if="intent&&historicalIntent" class="past-intents">
   <button type="button" class="section-action" :aria-expanded="pastOpen" @click="togglePast">{{pastOpen?'收起过往意图':'查看过往意图'}}</button>
   <template v-if="pastOpen"><ul v-if="pastPage.length" class="past-list"><li v-for="item in pastPage" :key="item.key"><details><summary>{{item.title}}</summary><p>{{item.text}}</p><small>历史记录 · {{shortTime(item.at)}}</small></details></li></ul>
    <p v-if="pastError" class="section-empty">过往记录暂不可用。<button type="button" class="section-action" @click="past(!!pastPage.length)">重试</button></p>
    <p v-else-if="pastBusy" class="section-empty" role="status">正在读取过往意图…</p>
    <p v-else-if="!pastPage.length&&!pastBefore" class="section-empty">没有更早的意图记录。</p>
    <button v-if="pastBefore&&!pastBusy" type="button" class="section-action" @click="past(true)">更早记录</button>
   </template>
  </div>
 </section>
</template>
<style scoped>
.overview-section{padding:13px 0;border-bottom:1px solid var(--border-light,var(--border))}
.section-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:24px}
.section-head h3{font-size:14px;line-height:1.45;font-weight:600;letter-spacing:.015em;margin:0}
.section-action{min-height:34px;padding:2px 3px;display:inline-flex;align-items:center;justify-content:center;gap:3px;border:0;background:transparent;color:var(--accent-text);font-size:13px;font-weight:450;cursor:pointer}
.section-empty{margin:5px 0 0;color:var(--muted);font-size:13px;line-height:1.5}
.past-intents{margin-top:1px}.past-intents>.section-action{color:var(--muted);min-height:32px}.past-list{padding:0;margin:3px 0 0;list-style:none}.past-list li+li{border-top:1px solid var(--border-light,var(--border))}.past-list summary{cursor:pointer;font-size:14px;line-height:1.5;padding:6px 0}.past-list p{font-size:13px;color:var(--text-2);margin:4px 0}.past-list small{font-size:12px;color:var(--muted)}
.content-list{padding:0;margin:3px 0 0;list-style:none}.content-list li+li{border-top:1px solid var(--border-light,var(--border))}
.content-link,.intent-link{border:0;border-radius:5px;background:none;display:grid;grid-template-columns:auto minmax(0,1fr) auto auto;align-items:center;gap:9px;min-height:42px;height:auto;padding:5px 2px;width:100%;text-align:start;white-space:normal;color:var(--text-2)}
.content-copy{display:grid;min-width:0;gap:1px}.content-copy strong{font-size:14px;font-weight:500;color:var(--text);line-height:1.45;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere}
.content-preview{font-size:13px;color:var(--muted);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere;line-height:1.5}
.content-link time{font-size:12px;color:var(--muted);white-space:nowrap}.content-link>svg:first-child{color:var(--accent-text)}
.intent-link{grid-template-columns:auto minmax(0,1fr) auto}.intent-current{font-size:12px;font-weight:500;color:var(--ok);background:var(--ok-soft);padding:2px 6px;border-radius:4px;white-space:nowrap}
.content-link:hover:not(:disabled),.intent-link:hover:not(:disabled){background:var(--surface-2)}
</style>
