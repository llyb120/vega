<script setup vapor>
import {computed,onBeforeUnmount,shallowRef,ref,watch} from "vue";
import MatterExecutionImages from "./MatterExecutionImages.vue";
import TaskChainItem from "./TaskChainItem.vue";
import Icon from "./Icon.vue";
import {activityPreview,publishedActivityNotes} from "./matter-activity-notes.js";
import {coalescedViewportRead} from "./stable-viewport-refresh.js";
const props=defineProps({api:Function,employee:String,matter:String,anchor:String,heading:String,revision:String,cards:Array});
const emit=defineEmits(["open"]);
const rows=shallowRef([]),cursor=ref(""),busy=ref(false),error=ref("");
let generation=0,abort,shownPages=1,dead=false;
const publishedNotes=computed(()=>publishedActivityNotes(props.cards));
function activity(item){return activityPreview(item,publishedNotes.value);}
async function read(mode){
 const seq=++generation;abort?.abort();abort=new AbortController();const signal=abort.signal,scope=[props.employee,props.matter,props.anchor].join(":");
 const valid=()=>!dead&&seq===generation&&!signal.aborted&&scope===[props.employee,props.matter,props.anchor].join(":");
 if(mode==="reset"){rows.value=[];cursor.value="";shownPages=1;}
 busy.value=true;error.value="";
 try{
  let found=mode==="more"?[...rows.value]:[],before=mode==="more"?cursor.value:"",count=0;
  const pages=mode==="refresh"?shownPages:1;
  do{
   const q=new URLSearchParams({view:"records",lane:"activity",anchor:props.anchor});if(before)q.set("before",before);
   const page=await props.api("/employees/"+encodeURIComponent(props.employee)+"/matters?"+q,"GET",undefined,{signal});
   if(!valid())return;if(page?.id!==props.matter||!Array.isArray(page.records))throw Error("stale activity");
   found.push(...page.records);count++;before=page.before||"";
  }while(before&&count<pages);
  rows.value=[...new Map(found.map(r=>[r.task,r])).values()];
  cursor.value=before;shownPages=(mode==="more"?shownPages:0)+count;
 }catch{if(valid()){rows.value=[];cursor.value="";error.value="暂时无法读取进展。";}}
 finally{if(valid())busy.value=false;}
}
const refresh=coalescedViewportRead(()=>read("refresh"));
watch([()=>props.employee,()=>props.matter,()=>props.anchor],()=>{refresh.cancel();if(props.matter&&props.anchor)void read("reset");},{immediate:true});
watch(()=>props.revision,()=>{if(!dead)refresh.request();});
onBeforeUnmount(()=>{dead=true;generation++;abort?.abort();refresh.cancel();});
</script>
<template>
 <section class="matter-activities" aria-label="事项执行进展">
  <ol v-if="rows.length" class="activity-rail">
   <li v-for="item in rows" :key="item.task" :data-activity-task="item.task" :data-status="item.status">
    <TaskChainItem :task="{id:item.task,title:item.title,status:item.status}" :status-heading="rows.length===1&&item.title===heading" :activity="activity(item)" :selectable="item.recordCount>0" @select="emit('open',$event)"/>
   </li>
  </ol>
  <MatterExecutionImages :api="api" :employee="employee" :matter="matter" :anchor="anchor" :records="rows"/>
  <p v-if="error" role="alert" class="activity-note">{{error}} <button type="button" class="ghost" @click="read('reset')">重试</button></p>
  <p v-else-if="!rows.length&&busy" role="status" class="activity-note">正在读取进展…</p>
  <p v-else-if="!rows.length" class="activity-note">暂无执行进展。</p>
  <button v-if="cursor" type="button" class="ghost activity-more" :disabled="busy" @click="read('more')">更早的执行进展 <Icon name="right" :size="14"/></button>
 </section>
</template>
<style scoped>
.matter-activities{container:task-chain / inline-size;min-width:0;max-width:100%}
.activity-rail{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:minmax(0,1fr);gap:2px}
.activity-rail li{position:relative;min-width:0}
.activity-rail li:not(:last-child)::after{content:"";position:absolute;top:27px;bottom:-4px;left:16px;width:1px;background:var(--border);pointer-events:none;z-index:1}
.activity-rail li+li{border-top:1px solid color-mix(in srgb,var(--border) 62%,transparent)}
.activity-note{font-size:13px;color:var(--muted);margin:5px 0}
.activity-more{min-height:40px;display:flex;align-items:center;gap:5px}
@container task-chain (max-width:460px){.activity-rail li:not(:last-child)::after{left:14.5px}}
</style>
