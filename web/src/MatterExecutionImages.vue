<script setup vapor>
import {computed,ref,shallowRef,watch,onBeforeUnmount} from "vue";
import {shortTime} from "./task-status.js";
import {formatRoute} from "./router.js";
const props=defineProps({api:Function,employee:String,matter:String,anchor:String,records:Array,attached:Boolean});
const choices=computed(()=>(props.records||[]).filter(r=>r.recordCount>0));
const open=ref(false),task=ref(""),rows=shallowRef([]),before=ref(""),busy=ref(false),error=ref(""),failed=ref({}),dialog=ref(null),selected=ref(null);
const e=encodeURIComponent;
const path=()=>"/employees/"+e(props.employee)+"/tasks/"+e(task.value)+"/execution-images?anchor="+e(props.anchor);
const imgUrl=r=>"/api"+path()+"&image="+e(r.key);
const recordUrl=r=>formatRoute({view:"employee",employee:props.employee,session:r.session});
const source=r=>({browser_agent:"浏览器专家",ui_polish_agent:"界面专家",work:"工作记录",computer:"电脑记录",previous:"历史记录"}[r.kind]||"执行记录")+" · #"+r.seq;
let version=0,request;
function closeImage(){if(dialog.value?.open)dialog.value.close();selected.value=null;}
function clear(){++version;request?.abort();busy.value=false;rows.value=[];before.value="";error.value="";failed.value={};closeImage();}
function toggle(){open.value=!open.value;if(!open.value){clear();return;}task.value=choices.value[0]?.task||"";if(task.value)void load();}
function choose(t){if(t!==task.value){clear();task.value=t;void load();}}
function expand(r){selected.value=r;dialog.value?.showModal();}
async function load(more=false){
 const seq=++version;request?.abort();request=new AbortController();const signal=request.signal;
 const matter=props.matter,t=task.value;busy.value=true;error.value="";
 try{const v=await props.api(path()+(more&&before.value?"&before="+e(before.value):""),"GET",undefined,{signal});
  if(seq!==version||signal.aborted)return;
  if(!v||v.task!==t||v.matter!==matter||!Array.isArray(v.images))throw Error("未能核对截图归属");
  rows.value=[...new Map([...(more?rows.value:[]),...v.images].map(r=>[r.key,r])).values()];before.value=v.before||"";
 }catch{if(seq===version){clear();error.value="暂时无法查看这些执行截图。";}}
 finally{if(seq===version)busy.value=false;}
}
watch([()=>props.employee,()=>props.matter,()=>props.anchor],()=>{clear();open.value=false;task.value="";});
watch(choices,c=>{if(open.value&&!c.some(r=>r.task===task.value)){clear();open.value=false;task.value="";}});
// Screenshots are a user-requested snapshot. Streamed progress must not reset pagination.
onBeforeUnmount(clear);
</script>
<template>
 <section v-if="choices.length" class="matter-execution-images" aria-label="事项执行截图">
  <button type="button" class="ghost shots-trigger" :aria-expanded="open" @click="toggle">{{open?'收起执行截图':'查看执行截图'}}</button>
  <div v-if="open" class="shots-content">
   <p>来自浏览器执行记录。未被报告引用的截图不会自动加入产物。</p>
   <label v-if="choices.length>1">所属执行 <select :value="task" @change="choose($event.target.value)"><option v-for="c in choices" :key="c.task" :value="c.task">{{c.title}}</option></select></label>
   <small v-else-if="!attached">{{choices[0]?.title}}</small> <button type="button" class="ghost" :disabled="busy" @click="clear();load()">刷新截图</button>
   <p v-if="error" role="alert">{{error}} <button type="button" class="ghost" @click="load()">重试</button></p>
   <p v-else-if="busy&&!rows.length" role="status">正在查找截图…</p>
   <p v-else-if="!rows.length&&!before" role="status">这次执行没有可查看的浏览器截图。</p>
   <p v-else-if="!rows.length&&before" role="status">本页没有可查看的截图，可以继续翻页。</p>
   <ul v-if="rows.length"><li v-for="r in rows" :key="r.key">
    <button v-if="!failed[r.key]" type="button" class="shot-open" :aria-label="'放大截图：'+source(r)" @click="expand(r)"><img :src="imgUrl(r)" alt="浏览器执行截图" loading="lazy" @error="failed={...failed,[r.key]:true}"/></button>
    <small v-else class="missing">原图暂不可用</small>
    <a :href="recordUrl(r)" target="_blank" rel="noopener noreferrer" :title="'打开这张截图的执行记录：'+source(r)">{{source(r)}}</a>
    <time v-if="r.at">{{shortTime(r.at)}}</time>
   </li></ul>
   <button v-if="before" type="button" class="ghost" :disabled="busy" @click="load(true)">更多截图</button>
   <dialog ref="dialog" aria-label="执行截图原图" @close="selected=null" @cancel.prevent="closeImage">
    <template v-if="selected"><header><strong>{{source(selected)}}</strong><button type="button" class="ghost" @click="closeImage">关闭</button></header><img v-if="!failed[selected.key]" :src="imgUrl(selected)" alt="执行截图原图" @error="failed={...failed,[selected.key]:true}"/><p v-else>原图暂不可用</p></template>
   </dialog>
  </div>
 </section>
</template>
<style scoped>
.matter-execution-images{font-size:13px;margin:.35rem 0;color:var(--muted)}.shots-trigger{min-height:40px;color:var(--accent);font:inherit}
.shots-content{border-inline-start:2px solid var(--border);padding:.2rem .65rem}.shots-content p{margin:.2rem 0 .5rem}.shots-content label{display:flex;gap:.5em;align-items:center}
.shots-content select{min-width:0;max-width:100%}.shots-content ul{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(126px,100%),1fr));gap:10px;list-style:none;padding:0;margin:.7rem 0}
.shots-content li{display:grid;gap:3px;align-content:start;min-width:0}.shot-open{margin:0;padding:0;border:0;cursor:zoom-in;background:var(--surface);border-radius:5px;overflow:hidden}.shot-open img{display:block;width:100%;height:76px;object-fit:contain}
.shots-content a{text-decoration:underline;overflow-wrap:anywhere}.missing{padding:1em .3em}.shots-content dialog{max-width:94vw;max-height:90dvh;padding:12px;background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:8px}.shots-content dialog::backdrop{background:#10182688}
.shots-content dialog header{display:flex;align-items:center;justify-content:space-between;gap:1rem}.shots-content dialog img{display:block;max-width:100%;max-height:72dvh;object-fit:contain}
</style>