<script setup vapor>
import {computed,ref,watch} from "vue";
import Icon from "./Icon.vue";
import {shortTime} from "./task-status.js";
const props=defineProps({status:Object,employeeId:String,api:Function,readOnly:Boolean,showDirection:Boolean});
const emit=defineEmits(["refresh"]);
const menu=ref(false),stopping=ref(false),busy=ref(false),problem=ref("");
const labels={waiting_origin:"等待原事项交付",checking:"正在检查",working:"本批正在处理",waiting_scan:"等待复扫",paused:"已暂停",needs_owner:"需要你处理",stopped:"已停止",authority_invalid:"授权已失效",waiting_capacity:"等待调度资源",global_off:"自动运行已关闭或休眠"};
const state=computed(()=>labels[props.status?.state]||"状态待确定");
const cadence=computed(()=>props.status?.cadence?.kind==="fixed"?"每批完成后等待 "+props.status.cadence.minutes+" 分钟":"自动调整复扫周期");
const time=n=>Number.isFinite(n)&&n>0?shortTime(n):"";
const last=computed(()=>{const c=props.status?.lastCheck;if(!c||!time(c.at))return "";return "上次检查 "+time(c.at)+" · "+({found:"发现 "+c.count+" 项新工作",empty:"无新事项",failed:"检查未完成",waiting:"等待外部结果",blocked:"暂时无法核实",unknown:"未收到检查结论"}[c.outcome]||"结果待确认");});
const next=computed(()=>props.status?.state==="waiting_scan"&&time(props.status.nextCheckAt)?"下次检查 "+time(props.status.nextCheckAt):"");
const controls=computed(()=>!props.readOnly&&props.status?.controls);
watch(()=>[props.status?.plan,props.status?.controls?.token,props.employeeId,props.readOnly],()=>{menu.value=false;stopping.value=false;problem.value="";});
async function act(action){
 const s=props.status,bot=props.employeeId,control=controls.value;if(busy.value||!control?.[action])return;
 if(action==="stop"&&!stopping.value){stopping.value=true;return;}
 busy.value=true;menu.value=false;stopping.value=false;
 try{await props.api("/employees/"+encodeURIComponent(bot)+"/rsi-control","POST",{plan:s.plan,matter:s.matter,token:control.token,action});}
 catch{if(props.employeeId===bot&&props.status?.plan===s.plan)problem.value="委托状态已变化，已刷新。";}
 finally{busy.value=false;if(props.employeeId===bot&&props.status?.plan===s.plan)emit("refresh");}
}
</script>
<template>
 <section v-if="status" class="rsi-state" :data-rsi-state="status.state" aria-label="持续委托">
  <div class="rsi-row"><span class="rsi-dot" aria-hidden="true"></span><strong>{{state}}</strong><span class="rsi-cadence">{{cadence}}</span>
   <div v-if="controls" class="rsi-menu">
    <button type="button" class="rsi-more" aria-label="持续委托操作" :aria-expanded="menu" :disabled="busy" @click="menu=!menu;stopping=false"><Icon name="more" :size="18"/></button>
    <div v-if="menu" class="rsi-actions">
     <button v-if="controls.pause" type="button" @click="act('pause')">暂停</button>
     <button v-if="controls.resume" type="button" @click="act('resume')">继续</button>
     <button v-if="controls.stop" type="button" @click="act('stop')">{{stopping?"确认停止":"停止…"}}</button>
     <small v-if="stopping">停止后需要新的明确委托才能重新开始。</small>
     <button v-if="stopping" type="button" @click="stopping=false">取消</button>
    </div>
   </div>
  </div>
  <div v-if="showDirection&&status.direction" class="rsi-direction" :title="status.direction">{{status.direction}}</div>
  <details v-if="status.goalGap||status.progress?.length" class="rsi-focus">
   <summary>目标与验收进展<span v-if="status.progress?.length"> · {{status.progress.length}} 项</span></summary>
   <div v-if="status.goalGap">{{status.goalGap}}</div>
   <div v-for="(entry,i) in status.progress" :key="i"><strong>{{entry.state}}</strong> · {{entry.acceptance}}</div>
  </details>
  <details v-if="status.focus" class="rsi-focus">
   <summary>上次查到什么，接下来查什么</summary>
   <div>{{status.focus.observation}}</div>
   <div>下次核查 · {{status.focus.next}}</div>
  </details>
  <div v-if="last||next" class="rsi-checks"><span v-if="last">{{last}}</span><span v-if="next">{{next}}</span></div>
  <small v-if="problem" role="status">{{problem}}</small>
 </section>
</template>
<style scoped>
.rsi-state{color:var(--text-2);font-size:12px;line-height:1.45;min-width:0;margin:5px 0 6px;padding:4px 0}
.rsi-row{position:relative;display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}
.rsi-row strong{font-size:13px;font-weight:550;color:var(--text);white-space:nowrap}
.rsi-cadence{color:var(--muted);min-width:0}
.rsi-dot{background:var(--accent);width:7px;height:7px;border-radius:50%;flex:none}
.rsi-state[data-rsi-state="paused"] .rsi-dot,.rsi-state[data-rsi-state="global_off"] .rsi-dot,.rsi-state[data-rsi-state="stopped"] .rsi-dot,.rsi-state[data-rsi-state="authority_invalid"] .rsi-dot{background:var(--muted)}
.rsi-state[data-rsi-state="needs_owner"] .rsi-dot{background:#b56a13}
.rsi-direction{margin-left:13px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--text-2)}
.rsi-focus{margin:3px 0 3px 13px;overflow-wrap:anywhere}.rsi-focus summary{cursor:pointer;color:var(--text-2)}.rsi-focus div{margin-top:4px}
.rsi-checks{display:flex;gap:3px 12px;flex-wrap:wrap;color:var(--muted);margin-left:13px}
.rsi-menu{margin-left:auto;position:relative;flex:none}
.rsi-more{display:grid;place-items:center;width:36px;height:32px;background:transparent;border:0;color:var(--text-2);border-radius:7px;cursor:pointer}
.rsi-more:hover{background:var(--surface-2)}
.rsi-actions{position:absolute;right:0;top:100%;z-index:6;width:155px;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:4px;box-shadow:0 6px 20px #0002;display:grid}
.rsi-actions button{background:transparent;text-align:left;border:0;color:var(--text);min-height:38px;padding:5px 10px;cursor:pointer;border-radius:5px}
.rsi-actions button:hover{background:var(--surface-2)}.rsi-actions small{padding:5px 10px;color:var(--muted);font-size:12px}
</style>
