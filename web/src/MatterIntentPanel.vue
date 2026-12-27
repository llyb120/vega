<script setup vapor>
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import Icon from "./Icon.vue";
import { shortTime } from "./task-status.js";
import { matterChoices, matterResponse, mergeMatterPages, matterIntentState } from "./matter-intent-view.js";

const props=defineProps({
  employeeId:String, api:Function, tasks:Array, focusedTask:Object, preferredTaskId:String,
  hasMoreTasks:Boolean, loadingMoreTasks:Boolean,
});
const emit=defineEmits(["open-task","select-anchor","load-more-tasks","refresh-list"]);
const choices=computed(()=>matterChoices(props.employeeId,props.tasks,props.focusedTask));
const selectedKey=ref(""), anchor=ref(""), current=shallowRef(null);
const loading=ref(false), loadingMore=ref(false), problem=ref(""), showAll=ref(false), showAllIntents=ref(false), showAllPending=ref(false), showHistoricalPending=ref(false);
const choice=computed(()=>choices.value.find(m=>m.key===selectedKey.value));
const state=computed(()=>matterIntentState(current.value));
let generation=0, controller=null, observedSignature="", disposed=false;
function cancel(clear=true){
  generation++;controller?.abort();controller=null;
  loading.value=false;loadingMore.value=false;
  if(clear)current.value=null;
}
function select(key,preferred){
  const next=choices.value.find(m=>m.key===key);
  if(!next){cancel();selectedKey.value="";anchor.value="";return;}
  const target=next.members.some(m=>m.id===preferred)?preferred:next.anchor;
  if(selectedKey.value===key&&anchor.value===target&&current.value)return;
  cancel();selectedKey.value=key;anchor.value=target;observedSignature=next.signature;
  problem.value="";showAll.value=false;showAllIntents.value=false;showAllPending.value=false;showHistoricalPending.value=false;
  emit("select-anchor",target);
  void load(false);
}
async function load(more=false){
  const selected=choice.value,bot=props.employeeId,task=anchor.value;
  if(disposed||!selected||!bot||!task||typeof props.api!=="function"||loading.value||loadingMore.value)return;
  const before=more?current.value?.nextBefore:null;
  if(more&&!before)return;
  cancel(!more);problem.value="";observedSignature=selected.signature;
  const token=generation, key=selected.key;
  const request=new AbortController();controller=request;
  if(more)loadingMore.value=true;else loading.value=true;
  const valid=()=>!disposed&&token===generation&&props.employeeId===bot&&selectedKey.value===key&&anchor.value===task&&choice.value?.members.some(m=>m.id===task);
  try{
    const query=new URLSearchParams({limit:"30"});if(before)query.set("before",before);
    const value=await props.api("/employees/"+encodeURIComponent(bot)+"/tasks/"+encodeURIComponent(task)+"/matter?"+query.toString(),"GET",undefined,{signal:request.signal});
    if(!valid())return;
    const page=matterResponse(bot,selected,task,value,before);
    current.value=more?mergeMatterPages(current.value,page):page;
    if(more)showAll.value=true;
  }catch(e){
    if(!valid()||e?.aborted||request.signal.aborted)return;
    // Do not retain any prior projection after a stale binding or access denial.
    current.value=null;
    problem.value=e?.status===403||e?.status===404||e?.status===401?"事项已不可查看，可能权限或任务状态已变化。":"暂时无法读取事项，请重试。";
  }finally{if(valid()){loading.value=false;loadingMore.value=false;controller=null;}}
}
function reconcile(){
  if(disposed)return;
  const all=choices.value;
  if(!all.length){cancel();selectedKey.value="";anchor.value="";problem.value="";return;}
  const existing=choice.value;
  if(existing?.members.some(m=>m.id===anchor.value)){
    // Refresh only when this selected matter's actual visible membership, status,
    // or recorded intent changes. No polling or per-task API fan-out.
    if(existing.signature!==observedSignature){cancel();observedSignature=existing.signature;void load(false);}
    return;
  }
  const preferred=props.preferredTaskId, next=all.find(m=>m.members.some(t=>t.id===preferred))||all[0];
  select(next.key, preferred);
}
watch(choices,reconcile,{immediate:true});
watch(()=>props.employeeId,()=>{cancel();selectedKey.value="";anchor.value="";observedSignature="";problem.value="";reconcile();});
onBeforeUnmount(()=>{disposed=true;cancel();});
function openTask(id){if(current.value?.tasks.some(t=>t.id===id))emit("open-task",id);}
const shownCards=computed(()=>showAllIntents.value?state.value.cards:state.value.cards.slice(0,2));
const shownEvents=computed(()=>showAll.value?state.value.events:state.value.events.slice(0,7));
const orderedPending=computed(()=>state.value.pending.filter(t=>t.actionable).sort((a,b)=>Number(!!b.question)-Number(!!a.question)));
const historicalPending=computed(()=>state.value.pending.filter(t=>!t.actionable));
const shownPending=computed(()=>showAllPending.value?orderedPending.value:orderedPending.value.slice(0,3));
</script>

<template>
  <section class="matter-intent-panel" aria-label="事项意图">
    <header class="matter-heading"><div><span class="matter-heading-icon"><Icon name="layers" :size="17" /></span><strong>事项意图</strong></div><span v-if="choices.length" class="matter-count">当前列表 {{ choices.length }} 项</span></header>
    <div v-if="!choices.length" class="matter-empty"><Icon name="inbox" :size="24" /><strong>{{ Array.isArray(tasks) ? '还没有可查看的事项' : '正在读取任务' }}</strong><span>记录明确事项归属后，可在此查看其当前意图和进展。</span></div>
    <template v-else>
      <label class="matter-selector"><span>当前事项</span><select :value="selectedKey" aria-label="切换事项" @change="select($event.target.value)"><option v-for="m in choices" :key="m.key" :value="m.key">{{ current?.key===m.key?current.title:m.title }}{{ m.legacy?'（未归属）':'' }}{{ m.members.length>1?' · '+m.members.length+' 项':'' }}</option></select><button type="button" class="matter-refresh" :disabled="loading||loadingMore" aria-label="刷新当前事项" @click="load(false)"><Icon name="refresh" :size="15" /></button></label>
      <button v-if="hasMoreTasks" class="matter-older-selector" :disabled="loadingMoreTasks" type="button" @click="emit('load-more-tasks')">{{ loadingMoreTasks?'正在读取更早事项…':'查找更早事项（按需加载）' }}</button>
      <div v-if="loading" class="matter-empty" role="status">正在读取当前事项…</div>
      <div v-else-if="problem&&!current" class="matter-empty" role="alert">{{ problem }}<button type="button" class="ghost" @click="load(false)">重试</button><button type="button" class="ghost" @click="emit('refresh-list')">刷新任务列表</button></div>
      <template v-else-if="current">
      <div class="matter-title-block"><h2>{{ current.title }}</h2><div class="matter-meta"><span>{{ state.total }} 项{{ current.hasMore?'已加载':'' }}执行</span><span v-if="state.running" class="matter-info">{{ state.running }} 进行中</span><span v-if="state.attention" class="matter-warn">{{ state.attention }} 待处理</span><span v-if="state.ended">{{ state.ended }} 已结束</span></div><p v-if="current.legacy" class="matter-caption">这条记录尚未登记事项，下方仅显示此任务，不推断其他记录的归属。</p><p v-else-if="current.hasMore" class="matter-caption">这里只展示已加载执行的最新意图；更早任务可在时间线继续加载。</p></div>
      <div class="matter-section-heading"><h3>当前记录的意图</h3><span v-if="state.cards.length">{{ state.cards.length }} 份</span></div>
      <p v-if="state.cards.length>1" class="matter-caption">各项最新理解独立保留，没有明确修订关系时不自动覆盖。</p>
      <div v-if="!state.cards.length" class="matter-caption">目前尚无可确认的当前理解。</div>
      <div v-for="card in shownCards" :key="card.key" class="intent-card">
        <strong>{{ card.goal }}</strong>
        <div v-if="card.acceptance" class="intent-line"><span>验收</span><p>{{ card.acceptance }}</p></div>
        <div v-if="card.constraints" class="intent-line"><span>约束</span><p>{{ card.constraints }}</p></div>
        <details v-if="card.assumptions||card.counterexample||card.finding||card.preview" class="intent-details"><summary>查看理解细节</summary><div v-if="card.finding" class="intent-line"><span>发现</span><p>{{ card.finding }}</p></div><div v-if="card.assumptions" class="intent-line"><span>假设</span><p>{{ card.assumptions }}</p></div><div v-if="card.counterexample" class="intent-line"><span>反例</span><p>{{ card.counterexample }}</p></div><div v-if="card.preview" class="intent-line"><span>预览</span><p>{{ card.preview }}</p></div></details>
        <div class="intent-sources"><span>对应执行</span><button v-for="source in card.sources" :key="source.id" type="button" :data-task-id="source.id" :title="source.title" @click="openTask(source.id)">{{ source.title }}</button></div>
      </div>
      <button v-if="state.cards.length>2" class="matter-more" type="button" :aria-expanded="showAllIntents" @click="showAllIntents=!showAllIntents">{{ showAllIntents?'收起其他意图':'查看其余意图' }}（{{ state.cards.length-2 }}）<Icon :name="showAllIntents?'down':'right'" :size="14" /></button>
      <section v-if="orderedPending.length" class="matter-pending" aria-label="未整理或待确认意图"><h3>待确认或待记录的意图</h3><button v-for="task in shownPending" :key="task.id" type="button" class="matter-pending-row" :data-task-id="task.id" @click="openTask(task.id)"><Icon name="alert" :size="14" /><span><strong>{{ task.reason }}</strong><span>{{ task.title }}<template v-if="task.question">：{{ task.question }}</template></span></span><Icon name="right" :size="13" /></button><button v-if="orderedPending.length>3" type="button" class="matter-more" :aria-expanded="showAllPending" @click="showAllPending=!showAllPending">{{ showAllPending?'收起':'查看其余记录' }}（{{ orderedPending.length-3 }}）<Icon :name="showAllPending?'down':'right'" :size="14" /></button></section>
      <div v-if="historicalPending.length" class="matter-neutral-records">
        <button type="button" class="matter-more" :aria-expanded="showHistoricalPending" @click="showHistoricalPending=!showHistoricalPending"><span>其他未展示意图的记录（{{ historicalPending.length }}）</span><Icon :name="showHistoricalPending?'down':'right'" :size="14" /></button>
        <div v-if="showHistoricalPending" class="matter-neutral-list"><button v-for="task in historicalPending" :key="task.id" type="button" class="matter-pending-row matter-neutral-row" :data-task-id="task.id" @click="openTask(task.id)"><Icon name="clock" :size="14" /><span><strong>{{ task.reason }}</strong><span>{{ task.title }}</span></span><Icon name="right" :size="13" /></button></div>
      </div>
      <div class="matter-section-heading timeline-heading"><h3>时间线</h3><span>最新在前</span></div>
      <ol class="matter-events" aria-label="事项时间线（最新在前）">
        <li v-for="event in shownEvents" :key="event.id"><button type="button" class="matter-event" :data-task-id="event.taskId" @click="openTask(event.taskId)"><span :class="['matter-event-mark',event.tone]"></span><span class="matter-event-main"><span class="matter-event-meta"><strong :class="event.tone">{{ event.kind }}</strong><time :datetime="new Date(event.at).toISOString()">{{ shortTime(event.at) }}</time></span><span class="matter-event-title">{{ event.title }}</span><span v-if="event.text" class="matter-event-text">{{ event.text }}</span></span><Icon name="right" :size="13" /></button></li>
      </ol>
      <p v-if="!state.events.length" class="matter-caption">尚无带时间的历史记录。</p>
      <button v-if="state.events.length>7" type="button" class="matter-more" :aria-expanded="showAll" @click="showAll=!showAll">{{ showAll?'收起早期记录':'查看更早记录' }}（{{ state.events.length-7 }}）<Icon :name="showAll?'down':'right'" :size="14" /></button>
      <button v-if="current.hasMore" type="button" class="matter-more" :disabled="loadingMore" @click="load(true)">{{ loadingMore?'正在读取更早执行…':'加载事项更早执行' }}<Icon name="down" :size="14" /></button>
      </template>
    </template>
  </section>
</template>

<style scoped>
.matter-intent-panel { width: 100%; max-width: 840px; min-width: 0; margin: 0 auto; padding: 14px 16px 24px; display: grid; grid-template-columns: minmax(0,1fr); gap: 9px; color: var(--text); }
.matter-heading { display: flex; align-items: center; justify-content: space-between; min-width: 0; gap: 8px; margin-bottom: 2px; }
.matter-heading > div { display:flex; align-items:center; gap:8px; font-size:16px; }
.matter-heading-icon { display:grid; place-items:center; width:29px;height:29px;border-radius:8px;background:var(--accent-soft);color:var(--accent-text); }
.matter-count,.matter-caption { margin:0;color:var(--muted);font-size:12px;line-height:1.5;overflow-wrap:anywhere; }
.matter-selector { display:flex;align-items:center;gap:10px; min-width:0; font-size:12px;color:var(--muted); }
.matter-selector > span { flex:none; }
.matter-refresh { flex:none;display:grid;place-items:center;width:34px;height:34px;padding:0; }
.matter-older-selector { font-size:12px;min-height:28px;border:0;background:transparent;color:var(--accent-text);justify-self:end;white-space:normal;text-align:right;height:auto; }
.matter-selector select { flex:1; min-width:0; width:100%; max-width:100%;font-size:13px; height:35px; }
.matter-title-block { display:grid;gap:4px;min-width:0;padding:11px 0 8px;border-bottom:1px solid var(--border); }
.matter-title-block h2 { margin:0;font-size:17px;line-height:1.45;overflow-wrap:anywhere; }
.matter-meta { display:flex;gap:7px 10px;flex-wrap:wrap;color:var(--muted);font-size:12px; }
.matter-info,.matter-event-meta .info { color:var(--accent-text); }.matter-warn,.matter-event-meta .warn { color:var(--warn); }
.matter-section-heading { display:flex;align-items:center;justify-content:space-between;min-width:0;gap:6px;margin-top:3px;color:var(--muted);font-size:11px; }
.matter-section-heading h3,.matter-pending h3 { margin:0;font-size:14px;color:var(--text);font-weight:600; }
.intent-card { display:grid;gap:6px;padding:10px 12px;border:1px solid var(--border);border-radius:9px;background:var(--surface);min-width:0; }
.intent-card > strong { font-size:14px;line-height:1.45;overflow-wrap:anywhere; }
.intent-line { display:grid;grid-template-columns:34px minmax(0,1fr);gap:5px;line-height:1.5;min-width:0; }
.intent-line > span { color:var(--muted);font-size:12px; }
.intent-line p { margin:0;font-size:13px;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.5; }
.intent-details { border-top:1px solid var(--border);color:var(--text-2);font-size:12px;min-width:0;padding-top:5px; }
.intent-details summary { cursor:pointer;color:var(--muted);padding-block:3px; }
.intent-details[open] .intent-line { margin-block:5px; }
.intent-sources { display:flex;align-items:center;flex-wrap:wrap;gap:3px 7px;min-width:0; color:var(--muted);font-size:11px; }
.intent-sources button { display:inline-block;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:3px 6px;height:auto;min-height:25px;font-size:11px;color:var(--accent-text);background:var(--accent-softer);border:0; }
.matter-pending { display:grid;min-width:0;gap:4px;border:1px solid var(--warn-border);border-radius:9px;background:var(--warn-soft);padding:8px; }
.matter-pending h3 { color:var(--warn);font-size:13px;margin:0 3px; }
.matter-neutral-records { display:grid;gap:4px;min-width:0; }
.matter-neutral-list { display:grid;min-width:0;border:1px solid var(--border);border-radius:7px;padding:5px 8px; }
.matter-neutral-row { color:var(--muted) !important; }
.matter-neutral-row strong { font-weight:500; }
.matter-pending-row { display:grid;grid-template-columns:14px minmax(0,1fr) 13px;align-items:center;gap:8px;min-width:0;height:auto;min-height:32px;border:0;background:transparent;color:var(--warn);text-align:left;padding:5px 3px;white-space:normal; }
.matter-pending-row > span { display:grid;min-width:0;gap:2px;font-size:12px;overflow-wrap:anywhere; }
.matter-pending-row > span > span { color:var(--text-2); }
.timeline-heading { margin-top:6px; }
.matter-events { position:relative;display:grid;grid-template-columns:minmax(0,1fr);list-style:none;padding:0;margin:0;min-width:0; }
.matter-events::before { content:"";position:absolute;left:8px;top:16px;bottom:16px;width:1px;background:var(--border-strong); }
.matter-events > li { min-width:0; }
.matter-event { display:grid;grid-template-columns:17px minmax(0,1fr) 13px;align-items:start;gap:9px;text-align:left;padding:7px 3px 7px 0;width:100%;min-width:0;height:auto;min-height:40px;border:0;background:transparent;white-space:normal; }
.matter-event:hover:not(:disabled) { background:var(--surface-2); }
.matter-event-mark { position:relative;margin-top:5px;justify-self:center;width:11px;height:11px;background:var(--surface-2);border:2px solid var(--border-strong);border-radius:50%; }
.matter-event-mark.info { border-color:var(--accent);background:var(--accent-soft); }.matter-event-mark.ok { border-color:var(--ok);background:var(--ok-soft); }.matter-event-mark.warn { border-color:var(--warn);background:var(--warn-soft); }.matter-event-mark.danger { border-color:var(--danger);background:var(--danger-soft); }
.matter-event-main { display:grid;min-width:0;gap:2px; }
.matter-event-meta { display:flex;align-items:baseline;justify-content:space-between;gap:3px 8px;flex-wrap:wrap;font-size:11px;color:var(--muted); }
.matter-event-meta strong { font-weight:500; }.matter-event-meta .ok {color:var(--ok)}.matter-event-meta .danger {color:var(--danger)}
.matter-event-title { font-size:13px;line-height:1.4;overflow-wrap:anywhere;font-weight:500;color:var(--text); }
.matter-event-text { display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere;color:var(--text-2);font-size:12px;line-height:1.45; }
.matter-event > .icon-svg:last-child { align-self:center;color:var(--muted); }
.matter-more { display:flex;align-items:center;justify-content:space-between;gap:7px;border:0;border-radius:6px;background:var(--surface-2);color:var(--text-2);font-size:12px;font-weight:400;padding:5px 8px;height:auto;min-height:30px;white-space:normal; }
.matter-empty { text-align:center;display:grid;justify-items:center;gap:7px;margin:24px 0;color:var(--muted);font-size:12px; }
@media(max-width:480px) { .matter-intent-panel {padding:11px 12px 20px;gap:8px}.matter-heading > div{font-size:15px}.matter-title-block h2{font-size:16px}.intent-card{padding:9px 10px}.matter-more{min-height:34px} }
</style>
