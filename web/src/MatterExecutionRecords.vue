<script setup vapor>
import {defineVaporAsyncComponent,nextTick,onBeforeUnmount,onMounted,ref,shallowRef,watch} from "vue";
import Icon from "./Icon.vue";
import {shortTime} from "./task-status.js";
const Record=defineVaporAsyncComponent(()=>import("./EmployeeSessionView.vue"));
const props=defineProps({api:Function,employee:String,matter:String,anchor:String,task:String,admin:Boolean,revision:Number,catalogRevision:Number});
const emit=defineEmits(["back","inspect"]);
const rows=shallowRef([]), selected=shallowRef(null), session=ref(""), cursor=ref(""), loading=ref(false), error=ref("");
const listElement=ref(null);
let serial=0,controller,dead=false,loadedPages=1,initialized=false,choicePage=false,entryPath="",listTop=0;
const token="mr:"+Date.now()+":"+Math.random();
const typeLabel={work:"工作记录",computer:"电脑记录",previous:"历史记录"};
const path=()=>location.pathname+location.search;
function mark(level){history.pushState({...history.state,matterRecord:{token,level}},"",location.href);}
function openRow(row,fromChoice){
 if(!rows.value.some(r=>r.session===row.session&&r.task===row.task))return;
 if(fromChoice){listTop=listElement.value?.scrollTop||0;mark(2);}
 selected.value=row;session.value=row.session;emit("inspect",session.value);
}
function dismiss(){selected.value=null;session.value="";emit("inspect","");}
function back(){
 if(history.state?.matterRecord?.token===token&&path()===entryPath){history.back();return;}
 emit("back");
}
function popped(event){
 if(path()!==entryPath)return; // App handles navigation to a different route.
 event.stopImmediatePropagation();
 if(event.state?.matterRecord?.token===token&&event.state.matterRecord.level===1&&choicePage){
   dismiss();nextTick(()=>{if(listElement.value)listElement.value.scrollTop=listTop;});return;
 }
 emit("back");
}
async function load(mode){
 const n=++serial;controller?.abort();controller=new AbortController();const signal=controller.signal;
 const original=selected.value, previous=rows.value, pages=mode==="refresh"?loadedPages:1;
 const valid=()=>!dead&&n===serial&&!signal.aborted;
 loading.value=true;error.value="";
 try{
  let before=mode==="more"?cursor.value:"", found=mode==="more"?[...previous]:[],count=0;
  do{
   const q=new URLSearchParams({view:"records",anchor:props.anchor,lane:"executions"});if(props.task)q.set("task",props.task);if(before)q.set("before",before);
   const page=await props.api("/employees/"+encodeURIComponent(props.employee)+"/matters?"+q,"GET",undefined,{signal});
   if(!valid())return;
   if(page?.id!==props.matter||!Array.isArray(page.records))throw Error("记录不可用");
   found.push(...page.records);count++;before=page.before||"";
  }while(before&&count<pages);
  rows.value=[...new Map(found.map(r=>[r.session,r])).values()];cursor.value=before;
  loadedPages=(mode==="more"?loadedPages:0)+count;
  if(!initialized||mode==="initial"){
   initialized=true;choicePage=!!before||rows.value.length!==1;
   if(!choicePage)openRow(rows.value[0],false);
  }else if(original&&!rows.value.some(r=>r.session===original.session&&r.task===original.task)){dismiss();choicePage=true;}
 }catch(e){if(valid()){dismiss();rows.value=[];cursor.value="";error.value="暂时无法查看此事项的执行记录。";}}
 finally{if(valid())loading.value=false;}
}
function openStage(id){if(selected.value&&typeof id==="string"&&id){session.value=id;emit("inspect",id);}}
onMounted(()=>{entryPath=path();mark(1);window.addEventListener("popstate",popped,true);void load("initial");});
watch(()=>props.catalogRevision,()=>{if(!dead)void load("refresh");});
onBeforeUnmount(()=>{dead=true;controller?.abort();window.removeEventListener("popstate",popped,true);emit("inspect","");});
</script>
<template>
 <section class="matter-execution-pane" aria-label="事项执行记录">
  <Record v-if="selected" :key="session" :api="api" :employee-id="employee" :task-id="selected.task" :session-id="session" :admin="admin" :revision="revision" :back-label="choicePage?'返回执行记录列表':'返回事项'" @back="back" @open="openStage"/>
  <template v-else>
   <header><button type="button" class="ghost record-back" @click="back"><Icon name="back" :size="16"/>返回事项</button><h3>执行记录</h3></header>
   <div class="record-options" ref="listElement">
    <p v-if="error" role="alert">{{error}} <button type="button" class="ghost" @click="load('initial')">重试</button></p>
    <p v-else-if="!rows.length" role="status">{{loading?'正在查找执行记录…':cursor?'本页没有可查看的执行记录。':'暂无可查看的执行记录。'}}</p>
    <button v-for="r in rows" :key="r.session" type="button" class="record-option" @click="openRow(r,true)"><span><strong>{{r.title}}</strong><small>{{typeLabel[r.kind]}}<template v-if="r.at"> · {{shortTime(r.at)}}</template></small></span><Icon name="right" :size="15"/></button>
    <button v-if="cursor" type="button" class="ghost" :disabled="loading" @click="load('more')">更早的记录</button>
   </div>
  </template>
 </section>
</template>
<style scoped>
.matter-execution-pane{display:flex;flex:1;flex-direction:column;min-height:0;min-width:0;height:100%;overflow:hidden}
.matter-execution-pane>header{border-bottom:1px solid var(--border);display:flex;align-items:center;gap:12px;padding:8px 12px}.matter-execution-pane h3{font-size:16px;margin:0}
.record-back,.record-option{display:flex;align-items:center;gap:5px;min-height:44px}
.record-options{padding:0 14px;overflow:auto}.record-options p,.record-option small{font-size:13px;color:var(--muted)}
.record-option{width:100%;justify-content:space-between;white-space:normal;text-align:left;background:none;border:0;border-bottom:1px solid var(--border);border-radius:0;padding:8px 0;color:var(--text)}.record-option span{display:grid;gap:2px}.record-option strong{font-size:14px;font-weight:500}.record-option:hover{background:var(--surface)}
</style>
