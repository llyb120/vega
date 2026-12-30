<script setup vapor>
import {computed,nextTick,onBeforeUnmount,onMounted,ref,shallowRef,watch} from "vue";
import IntentAnnotatedDetail from "./IntentAnnotatedDetail.vue";
import TaskChainItem from "./TaskChainItem.vue";
import MatterDecisionActions from "./MatterDecisionActions.vue";
import MatterExecutionRecords from "./MatterExecutionRecords.vue";
import TaskSearchModal from "./TaskSearchModal.vue";
import Icon from "./Icon.vue";
import RsiMatterStatus from "./RsiMatterStatus.vue";
import RevisionButtons from "./RevisionButtons.vue";
import {useOutbox,sharedOutboxStore} from "./use-outbox.js";
import MessageText from "./MessageText.vue";
import ReportReading from "./ReportReading.vue";
import OriginalArtifactFile from "./OriginalArtifactFile.vue";
import PublicationActions from "./PublicationActions.vue";
import {shortTime} from "./task-status.js";
import {filesArchiveBase} from "./markdown.js";
import {coalescedViewportRead,refreshVisiblePages,transientRefreshError} from "./stable-viewport-refresh.js";
const props=defineProps({employeeId:String,api:Function,tasks:Array,preferredTaskId:String,routeAnchor:String,taskFocus:Object,readOnly:Boolean,sidePanel:Boolean,liveRevision:Number,recordRevision:Number,admin:Boolean,active:{type:Boolean,default:true}});
const emit=defineEmits(["open-task","inspect-session","select-anchor","navigate-anchor","open-artifacts","invalid-anchor","close","open-chat","seen-update"]);
const recordSearch=ref(false), recordOrigin=shallowRef(null);
let recordScroll=0,recordOpener,explicitSecondaryEpoch=0;
function showExecutions(event,task){
 const c=choice.value;if(!c||!props.active)return;
 explicitSecondaryEpoch++;
 rememberPosition();recordScroll=detailScroll.value?.scrollTop||0;recordOpener=event?.currentTarget;
 recordOrigin.value={id:c.id,anchor:c.anchor,bot:props.employeeId,task};
}
function openActivity(task){showExecutions({currentTarget:document.activeElement},task);}
function closeExecutions(){
 recordOrigin.value=null;
 nextTick(()=>{if(detailScroll.value)detailScroll.value.scrollTop=recordScroll;recordOpener?.focus?.({preventScroll:true});});
}
const searchEntries=computed(()=>(props.tasks||[]).map(task=>({task})));
async function searchRemote(q,status,_member,includeSilent,signal){const params=new URLSearchParams({q,status:status||"all"});if(includeSilent)params.set("includeSilent","1");return props.api("/employees/"+encodeURIComponent(props.employeeId)+"/tasks/search?"+params,"GET",undefined,{signal});}
watch(()=>props.active,active=>{if(!active)recordSearch.value=false;});
const listing=ref(false),directory=shallowRef([]),directoryCursor=ref(""),selected=ref("");
const title=ref(""),cards=shallowRef([]),cursor=ref(""),detail=shallowRef(null),inline=shallowRef(null),problem=ref(""),busy=ref(false),busyDetail=ref(false),passiveBusy=ref(false),loaded=ref(false),retryTimeline=ref(false);
const rsiStatuses=shallowRef([]);
const archive=shallowRef([]),archiveCursor=ref(""),archiveOpen=ref(false);
const choice=computed(()=>directory.value.find(item=>item.id===selected.value));
const changingAttention=ref(false),attentionError=ref("");
async function removeLegacyPreference(){
 const item=choice.value,bot=props.employeeId,readonly=props.readOnly;
 if(!item?.attention?.token||!item.attention.marked||changingAttention.value||!props.active)return;
 changingAttention.value=true;attentionError.value="";
 try {
  await props.api("/employees/"+encodeURIComponent(bot)+"/matter-attention","POST",{matter:item.id,marked:false,token:item.attention.token});
  // Never install a response optimistically; a different device may have
  // changed the mark, or this tab could now belong to a different grant.
  if(!dead&&props.active&&bot===props.employeeId&&readonly===props.readOnly)await list(false,props.preferredTaskId,false);
 }catch(e){
  if(!dead&&props.active&&bot===props.employeeId&&readonly===props.readOnly){
   attentionError.value=e?.status===409?"旧收藏状态已变化，已重新读取。":"未能移除旧收藏，请重试。";
   await list(false,props.preferredTaskId,false);
  }
 }finally{if(!dead&&bot===props.employeeId)changingAttention.value=false;}
}
watch(selected,()=>{attentionError.value="";});
const attentionRank=item=>item?.attention?.requests?.length?1:0;
const attentionTone=item=>attentionRank(item)?"human":"";
const attentionText=item=>{
 const req=item?.attention?.requests||[],input=req.some(r=>r.kind==="input"),approval=req.some(r=>r.kind==="approval");
 return req.some(r=>r.kind==="resume")?"需要你处理":input&&approval?"待补充及确认":approval?"待你确认":input?"待你补充":"";
};
const compactStatus=item=>({working:"进行中",waiting:"等待中",queued:"排队中",quiet:item?.historical?"历史":"暂无运行",unknown:"待确定"})[item?.activity]||"";
const directoryRank=item=>({working:3,waiting:2,queued:1})[item?.activity]||0;
const directoryRows=computed(()=>[...directory.value].sort((a,b)=>attentionRank(b)-attentionRank(a)||directoryRank(b)-directoryRank(a)||(b.recent?.at||b.createdAt||0)-(a.recent?.at||a.createdAt||0)||(a.id===b.id?0:a.id<b.id?-1:1)));
// Current original controls are carried by the authorized feed, not by a local
// task cache. Resolve an older current request by its source, never by its title.
const intentNoteNotice=ref("");
const outsideDecisions=shallowRef({}),outsideActivities=shallowRef({}),decisionPosting=ref(""),decisionNotice=ref(""),settledRequests=shallowRef({});
const pendingRequest=task=>(choice.value?.attention?.requests||[]).find(r=>r.task===task&&settledRequests.value[r.task]!==r.stamp);
const matchingDecision=(c,r)=>!!r&&r.kind!=="resume"&&settledRequests.value[r.task]!==r.stamp&&c?.kind==="decision"&&c.task===r.task&&c.current!==false&&c.requestStamp===r.stamp;
const decisionFor=r=>Object.values(outsideDecisions.value).find(c=>matchingDecision(c,r))||
 cards.value.find(c=>matchingDecision(c,r));
const decisionTasks=computed(()=>[...new Set((choice.value?.attention?.requests||[]).filter(r=>r.kind!=="resume"&&settledRequests.value[r.task]!==r.stamp).map(r=>r.task))]);
const decisionScope=computed(()=>[props.employeeId,selected.value,props.active,props.readOnly,loaded.value,props.liveRevision,
  ...(choice.value?.attention?.requests||[]).map(r=>r.task+":"+r.stamp),...cards.value.map(c=>c.key+":"+(c.activity?.status||"")),
  ...decisionTasks.value].join("|"));
watch(decisionScope,async(_key,_old,onCleanup)=>{
 const c=choice.value,bot=props.employeeId,req=new AbortController();onCleanup(()=>req.abort());
 if(!c||props.readOnly||!props.active||!loaded.value){outsideDecisions.value={};outsideActivities.value={};return;}
 const found={};
 const tasks=decisionTasks.value;
 for(let i=0;i<tasks.length;i+=32){
  const query=new URLSearchParams({current:"1"});for(const id of tasks.slice(i,i+32))query.append("task",id);
  try{
   const page=await props.api("/employees/"+E(bot)+"/tasks/"+E(c.anchor)+"/matter-decisions?"+query,"GET",undefined,{signal:req.signal});
   if(req.signal.aborted)return;
   if(page.matterId===c.id&&Array.isArray(page.cards))for(const item of page.cards)if(item.key&&item.task&&item.current===true)found[item.key]=item;
  }catch{if(req.signal.aborted)return;}
 }
 if(req.signal.aborted)return;outsideDecisions.value=found;outsideActivities.value={};
 const missing=(c.attention?.requests||[]).filter(r=>r.kind!=="resume"&&settledRequests.value[r.task]!==r.stamp&&!decisionFor(r));
 for(const r of missing){
  // Old native indexed questions still work when the original DM is absent.
  if(!c.historical)try{
   const page=await props.api("/employees/"+E(bot)+"/tasks/"+E(c.anchor)+"/matter-feed?lane=timeline&decisionTask="+E(r.task),"GET",undefined,{signal:req.signal});
   if(req.signal.aborted)return;if(page.matterId===c.id&&page.card?.task===r.task)outsideDecisions.value={...outsideDecisions.value,[page.card.key]:page.card};
  }catch{if(req.signal.aborted)return;}
  if(!cards.value.some(x=>x.activity?.task===r.task)){
   try{const page=await props.api("/employees/"+E(bot)+"/matters?view=records&lane=activity&anchor="+E(c.anchor)+"&task="+E(r.task),"GET",undefined,{signal:req.signal});
    if(req.signal.aborted)return;const a=page?.id===c.id&&page.records?.find(x=>x.task===r.task);
    if(a&&Number.isFinite(a.at))outsideActivities.value={...outsideActivities.value,[r.task]:{kind:"activity",key:"attention:"+r.task,at:a.at,task:r.task,title:a.title,activity:a}};
   }catch{if(req.signal.aborted)return;}
  }
 }
});
watch(()=>[selected.value,props.employeeId,props.readOnly,props.active],()=>{intentNoteNotice.value="";decisionNotice.value="";decisionPosting.value="";outsideDecisions.value={};outsideActivities.value={};settledRequests.value={};});
async function decide(card,action,payload){
 const c=choice.value,bot=props.employeeId,d=card?.decision;
 const request=pendingRequest(card?.task);
 if(!props.active||props.readOnly||!c||!d||decisionPosting.value||!matchingDecision(card,request))return;
 const stillHere=()=>!dead&&props.active&&!props.readOnly&&bot===props.employeeId&&choice.value?.id===c.id;
 decisionPosting.value=d.binding;decisionNotice.value="";
 try{
  await props.api("/employees/"+E(bot)+"/control","POST",{id:card.task,action,...(action==="approve"?{approved:payload}:payload),matterDecision:{matter:c.id,anchor:c.anchor,event:card.key,binding:d.binding}});
  if(stillHere()){settledRequests.value={...settledRequests.value,[card.task]:request.stamp};decisionNotice.value="";if(detail.value?.card.key===card.key)await closeEntry();}
 }catch(e){if(stillHere())decisionNotice.value=e?.status===409?"原问题或权限已变化，未重复提交。":"未能确认回复，正在刷新原问题。";}
 finally{if(stillHere())await list(false,props.preferredTaskId,true);if(decisionPosting.value===d.binding)decisionPosting.value="";}
}
const pausedWork=computed(()=>props.readOnly?[]:rsiStatuses.value.flatMap(s=>s.pausedWork||[]).filter(w=>w.matter===choice.value?.id));
const pausedWorkFor=task=>pausedWork.value.find(w=>w.task===task);
async function continuePausedWork(task){
 const w=pausedWorkFor(task),c=choice.value,bot=props.employeeId;
 if(!w||!c||!props.active||props.readOnly||decisionPosting.value)return;
 const stillHere=()=>!dead&&props.active&&!props.readOnly&&bot===props.employeeId&&choice.value?.id===c.id;
 decisionPosting.value=w.token;decisionNotice.value="";
 try{
  await props.api("/employees/"+E(bot)+"/rsi-continue-work","POST",{plan:w.plan,matter:w.matter,task:w.task,token:w.token});
  if(stillHere())decisionNotice.value="已安排续做原工作。";
 }catch(e){if(stillHere())decisionNotice.value=e?.status===409?"原工作或授权已变化，请刷新事项。":"未能确认续做，正在刷新原事项。";}
 finally{if(stillHere())await list(false,props.preferredTaskId,true);if(decisionPosting.value===w.token)decisionPosting.value="";}
}
const taskFocusRow=shallowRef(null);
const chronological=computed(()=>{
 const extra=[...Object.values(outsideActivities.value).filter(c=>!cards.value.some(x=>x.activity?.task===c.task)),...Object.values(outsideDecisions.value).filter(Boolean)];
 const all=[...new Map([...cards.value,...extra].map(c=>[c.key,c])).values()].filter(c=>
  c.kind!=="decision_reply"&&!(c.kind==="clarification"&&c.answerNotice)&&
  (c.kind!=="decision"||matchingDecision(c,pendingRequest(c.task))));
 if(taskFocusRow.value&&!all.some(x=>(x.activity?.task||x.task)===taskFocusRow.value.task))all.push(taskFocusRow.value);
 // A resolved/replaced request never becomes a historical question node.
 // Actual original messages and answers remain available in the conversation.
 for(const w of pausedWork.value)if(!all.some(c=>c.kind==="activity"&&c.activity?.task===w.task))
  all.push({kind:"activity",key:"paused-work:"+w.task,at:w.at,task:w.task,title:w.title,activity:{task:w.task,title:w.title,status:"review_paused",at:w.at,when:"progress"}});
 const created=choice.value?.createdAt;
 if(!cursor.value&&created>0){
  const title=choice.value.historical?"原记录建立":all.some(c=>c.at<created)?"登记事项":"事项开始";
  all.push({kind:"start",at:created,key:"",title});
 }
 const activity=new Map(all.filter(c=>c.activity).map(c=>[c.activity.task,c.activity]));
 const decisions=new Set(all.filter(c=>c.kind==="decision"&&c.current!==false).map(c=>c.task));
 return all.map(c=>c.kind==="activity"&&decisions.has(c.task)&&["waiting","approval"].includes(c.activity?.status)?
   {...c,questionOnTimeline:true}:c.kind==="decision"&&c.current!==false&&activity.has(c.task)?{...c,activity:activity.get(c.task)}:c)
  .sort((a,b)=>b.at-a.at||((Number.isSafeInteger(b.conversationOrder)?b.conversationOrder:0)-(Number.isSafeInteger(a.conversationOrder)?a.conversationOrder:0))||(a.key===b.key?0:a.key<b.key?1:-1));
});
const stateTone=c=>{
 const status=c.activity?.status;if(c.kind==="decision"&&c.current===false||c.kind==="decision_reply")return "done";if(c.questionOnTimeline)return "";if(c.kind==="decision"||["waiting","approval","review_pending","review_paused","blocked"].includes(status))return "waiting";
 if(["failed","cancelled","stopped","sealed"].includes(status))return status==="failed"?"failed":"stopped";
 if(["running","recovering","in_progress"].includes(status))return "working";
 return nodeDone(c)||["done","completed"].includes(status)?"done":"";
};
const stateText=c=>c.activity?.partial?"部分交付":({done:"已完成",completed:"已完成",failed:"失败",stopped:"已停止",cancelled:"已取消",sealed:"已封存",waiting:"待你补充",approval:"待确认",running:"执行中",recovering:"恢复中",queued:"排队中",pending:"排队中",review_pending:"核验中",review_paused:"等待核验"})[c.activity?.status]||"";
const eventIcons={intent:"target",clarification:"edit",revision:"clock",decision_reply:"chat",report:"file",step:"file",archive_report:"archive",archive_step:"archive",decision:"hand"};
function eventLabel(item){
 switch(item.kind){
  case "start":return item.title;
  case "intent":return (item.current?"当前意图":"历史意图")+(item.intentVersion?" V"+item.intentVersion:"");
  case "activity":return ({finished:"执行结束",progress:"事项进展",created:"建立任务"})[item.activity.when]||"事项进展";
  case "decision":return item.current===false?"原问题":"需要你决定";
  case "decision_reply":return item.title||"你已回复";
  case "clarification":return item.title==="意图批注"?"意图批注":"你补充了要求";
  case "report":return item.previous?"结论已更新":"发布结论";
  case "step":return item.previous?"更新产物":"发布产物";
  case "revision":return "历史版本";
  default:return label(item);
 }
}
const timestamp=new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",hourCycle:"h23",hour:"2-digit",minute:"2-digit",second:"2-digit"});
const calendar=new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",year:"numeric",month:"long",day:"numeric"});
const day=at=>calendar.format(at);
const sameDay=(a,b)=>b&&day(a)===day(b);

const workspaceRoot=ref(null),detailHeading=ref(null),detailScroll=ref(null),directoryScroll=ref(null),menu=ref(false),drafts=ref({}),replyNotice=ref("");
let directoryPosition=0,detailPosition=0,resumeAnchor="",observer;
const detailPositions=new Map();
const selectedButton=()=>[...(directoryScroll.value?.querySelectorAll(".matter-directory-item")||[])].find(e=>e.dataset.matterId===selected.value);
function rememberDirectoryScroll(){if(props.active&&!listing.value&&directoryScroll.value?.getClientRects().length)directoryPosition=directoryScroll.value.scrollTop;}
function rememberDetailScroll(){if(props.active&&loaded.value&&!busy.value&&!detail.value&&!archiveOpen.value&&selected.value&&detailScroll.value?.getClientRects().length)detailPositions.set(selected.value,detailScroll.value.scrollTop);}
function rememberPosition(){
 if(directoryScroll.value?.getClientRects().length)directoryPosition=directoryScroll.value.scrollTop;
 if(detailScroll.value?.getClientRects().length&&selected.value) detailPositions.set(selected.value,detail.value||archiveOpen.value?detailPosition:detailScroll.value.scrollTop);
}
function restorePosition(id,token){
 if(dead||!props.active||token!==generation||selected.value!==id)return;
 if(detailScroll.value)detailScroll.value.scrollTop=detailPositions.get(id)||0;
 if(directoryScroll.value?.getClientRects().length)directoryScroll.value.scrollTop=directoryPosition;
}
const draft=computed({get:()=>drafts.value[selected.value]||"",set:value=>{drafts.value[selected.value]=value;}});
const outbox=useOutbox({key:()=>props.employeeId?`emp:${props.employeeId}`:"",store:sharedOutboxStore,readonly:()=>props.readOnly,
 send:message=>props.api("/employees/"+E(message._employeeId)+"/messages","POST",{text:message.text,clientMessageId:message.clientMessageId,matterReply:message.matterReply}),
 onSent:async(message,_result,ctx)=>{if(!ctx.isAlive())return;if(ctx.isCurrent()&&!dead){replyNotice.value="已发送，可在对话中继续查看回复。";void list(false,props.preferredTaskId,false);}
  try{const page=await props.api("/employees/"+E(message._employeeId)+"/chat?limit=20","GET");sharedOutboxStore.reconcile(ctx.key,page.messages,{active:page.running,markUnconfirmedOnIdle:false});}catch{}}
});
const pendingReplies=computed(()=>outbox.items.value.filter(m=>m.matterReply?.matterId===selected.value&&m.sendStatus!=="sent"));
const confirmedReply=ref(false),rsiHistory=ref(false),rsiRegrant=ref(false),rsiCadence=ref(false);
const replyAvailable=computed(()=>!props.readOnly&&choice.value?.canReply===true&&confirmedReply.value);
async function sendMatterReply(){const c=choice.value,content=draft.value.trim();if(!c||!replyAvailable.value||!content)return;replyNotice.value="";
 try{const sent=outbox.enqueue({text:content,_employeeId:props.employeeId,matterReply:{matterId:c.id,anchorTaskId:c.anchor}});draft.value="";await sent;}catch(e){replyNotice.value=e?.message||"暂时无法发送。";}}
const outcomeLabel=item=>({history_edge:item?.title||"历史续作",archive_report:"归档报告",archive_step:"归档产物",report:item?.previous?"结论已更新":"结论报告已发布",step:item?.previous?"产物已更新":"产物已发布",intent:item?.current?"当前意图已确认":"意图有调整",clarification:"你补充了要求",decision:"等待你的决定"})[item?.kind]||"暂无已记录的进展";
const oneLine=(v,limit=48)=>typeof v==="string"&&v.trim()&&!/[\r\n]/.test(v)&&Array.from(v.trim()).length<=limit?v.trim():"";
function preview(item){if(!item)return "";if(item.kind==="archive_report"||item.kind==="history_edge")return oneLine(item.title,compact.value?36:48)||outcomeLabel(item);return oneLine(item.text,compact.value?36:48)|| (item.kind==="step"?oneLine(item.title)||outcomeLabel(item):item.kind==="intent"?oneLine(item.title)||outcomeLabel(item):outcomeLabel(item));}
function summary(item){const entry=item?.recent;return entry?(shortTime(entry.at)?shortTime(entry.at)+"：":"")+preview(entry):item?.historical?"历史成果与原始记录可查看":statusLabel(item);}
function entryTitle(item){
 if((item.kind==="report"||item.kind==="clarification")&&item.text)return item.text;
 return item.title||outcomeLabel(item);
}
function nodeDone(item){return ["report","step","clarification","history_edge","archive_report","archive_step","start"].includes(item.kind)||item.kind==="intent"&&!item.current;}
function openEntry(item){if(item.historical){void showArchive();return;}detailPosition=detailScroll.value?.scrollTop||0;void open(item.key);}
async function closeEntry(){detailAbort?.abort();busyDetail.value=false;detailRootKey="";detail.value=null;inline.value=null;await nextTick();if(detailScroll.value)detailScroll.value.scrollTop=detailPosition;}
async function backToTimeline(){
 const key=detailRootKey||detail.value?.card.key;
 if(detail.value){await closeEntry();}
 else{archiveOpen.value=false;await nextTick();}
 const row=[...(detailScroll.value?.querySelectorAll("[data-timeline-key]")||[])].find(el=>el.dataset.timelineKey===key);
 (row?.querySelector(".milestone-link")||detailHeading.value)?.focus({preventScroll:true});
}


const recentResult=computed(()=>cards.value.find(c=>c.kind==="report"||c.kind==="archive_report"||c.kind==="step")?.key);

// Actual pane width, not the browser/window width. A split screen or
// side panel can make a desktop window genuinely compact.
const compact=ref(true),mobileDetail=ref(!!props.preferredTaskId);
const showingDetail=computed(()=>!compact.value||mobileDetail.value);
function measureWorkspace(){
 if(dead||!props.active)return;
 const width=workspaceRoot.value?.getBoundingClientRect().width||0;
 if(width<=0)return; // v-show hidden tabs emit zero-width observations.
 const next=width<760;if(next===compact.value)return;
 const was=showingDetail.value,focus=document.activeElement;
 const directoryFocused=directoryScroll.value?.contains(focus),detailFocused=detailScroll.value?.contains(focus);
 rememberPosition();if(next&&was&&(detail.value||archiveOpen.value||inline.value))mobileDetail.value=true;compact.value=next;
 void nextTick().then(()=>{
  if(dead||!props.active)return;
  if(!was&&showingDetail.value&&choice.value){
   if(!loaded.value&&!busy.value){const pending=load(),token=generation,id=selected.value;void pending.then(()=>restorePosition(id,token));}
   else restorePosition(selected.value,generation);
  }else if(!showingDetail.value){
   if(directoryScroll.value)directoryScroll.value.scrollTop=directoryPosition;
   if(detailFocused)selectedButton()?.focus({preventScroll:true});
  }else if(next&&directoryFocused&&!directoryScroll.value?.getClientRects().length)detailHeading.value?.focus({preventScroll:true});
 });
}
onMounted(()=>{measureWorkspace();if(typeof ResizeObserver!=="undefined"){observer=new ResizeObserver(measureWorkspace);if(workspaceRoot.value)observer.observe(workspaceRoot.value);}});
const statusLabel=item=>({working:"正在推进",waiting:"等待处理",queued:"尚待开始",quiet:item?.historical?"历史事项":"当前未运行",unknown:"状态待确定"})[item?.activity]||"状态待确定";
let generation=0,directoryGeneration=0,directoryAbort=null,abort=null,detailAbort=null,dead=false,refreshPending=false,intentReadFence=0,projectionEpoch=0,archiveEpoch=0,detailRootKey="";
const background=coalescedViewportRead(refreshCurrent);
const E=encodeURIComponent;
function invalidate(){background.cancel();passiveBusy.value=false;refreshPending=false;detailRootKey="";projectionEpoch++;archiveEpoch++;confirmedReply.value=false;rsiHistory.value=false;rsiRegrant.value=false;rsiCadence.value=false;++generation;abort?.abort();detailAbort?.abort();busyDetail.value=false;detail.value=null;inline.value=null;}
function clear(){retryTimeline.value=false;rsiStatuses.value=[];recordOrigin.value=null;cards.value=[];cursor.value="";title.value="";loaded.value=false;problem.value="";archive.value=[];archiveCursor.value="";archiveOpen.value=false;}
// A new directory head can be projected while a compact detail hides
// the directory. Retain that exact receipt only for the newest successful
// scoped directory read; acknowledge when the actual directory is shown.
let directoryPresentation;
function flushDirectoryPresentation(){
 const p=directoryPresentation;
 if(!p||dead||!props.active||p.seq!==directoryGeneration||p.bot!==props.employeeId||p.readOnly!==props.readOnly||!directoryScroll.value?.getClientRects().length)return;
 directoryPresentation=undefined;emit("seen-update","intent",p.receipt,p.bot);
}
watch([compact,mobileDetail],()=>{void nextTick(flushDirectoryPresentation);});
watch(()=>props.readOnly,()=>{directoryPresentation=undefined;rsiStatuses.value=[];},{flush:"sync"});
async function list(more=false,preferred=props.preferredTaskId,reload=true,retry=true){
 if(!props.active)return;
 directoryPresentation=undefined;
 const seq=++directoryGeneration,bot=props.employeeId,readOnly=props.readOnly;directoryAbort?.abort();if(!bot){listing.value=false;return;}
 const req=directoryAbort=new AbortController();listing.value=true;
 const pref=props.tasks?.find(t=>t.id===preferred)?.matterId,focus=selected.value||pref;
 const query=new URLSearchParams({view:"directory"});if(more&&directoryCursor.value)query.set("before",directoryCursor.value);
 // An authorized old canonical anchor can gain a genuine real matter on
 // its first host write. Preserve what the user selected, not its obsolete
 // display-only ID. The server resolves the actual row and scope again.
 const resolveOld=focus?.startsWith("old.")&&(choice.value?.anchor||resumeAnchor);
 if(resolveOld)query.set("from",resolveOld);else if(focus)query.set("focus",focus);else if(preferred)query.set("from",preferred);
 try{
 const val=await props.api("/employees/"+E(bot)+"/matters"+(query.size?"?"+query:""),"GET",undefined,{signal:req.signal,priority:"high"});
 if(dead||seq!==directoryGeneration||bot!==props.employeeId)return;
 if(focus&&!resolveOld&&val.focused!==null&&val.focused?.id!==focus)throw Error("stale matter focus");
 const continuing=more&&!val.reset;
 const page=[...(continuing?directory.value.map(i=>i.id===focus?val.focused:i).filter(Boolean):[]),...val.items];
 // When the chosen matter is on an older page, the backend returns its
 // exact, currently authorized entry (one extra PK lookup) alongside the page.
 // Do not retain stale, unauthorized old selector entries on refresh.
 if(val.focused&&!page.some(i=>i.id===val.focused.id))page.push(val.focused);
 directory.value=[...new Map(page.map(i=>[i.id,i])).values()];directoryCursor.value=val.before||"";
 if(props.routeAnchor&&preferred===props.routeAnchor&&!directory.value.some(i=>i.anchor===props.routeAnchor)){
  invalidate();clear();selected.value="";resumeAnchor="";mobileDetail.value=false;busy.value=false;
  emit("invalid-anchor");return;
 }
 const candidate=val.focused||directory.value.find(i=>i.id===pref)||directory.value[0];
 if(!candidate){invalidate();clear();busy.value=false;selected.value="";loaded.value=true;return;}
 const previous=selected.value,changed=previous!==candidate.id;
 if(changed&&resolveOld&&val.focused?.id===candidate.id&&resolveOld===candidate.anchor){
  if(drafts.value[previous]&&!drafts.value[candidate.id])drafts.value[candidate.id]=drafts.value[previous];
  if(detailPositions.has(previous))detailPositions.set(candidate.id,detailPositions.get(previous));
 }
 selected.value=candidate.id;resumeAnchor=candidate.anchor;
 // A task-membership refresh may supersede the first directory request
 // after returning from another tab. It may not skip loading the selected
 // detail just because that stable matter ID is unchanged.
 if(showingDetail.value&&(changed||!continuing&&reload||!loaded.value&&!busy.value)){emit("select-anchor",candidate.anchor);if(!changed&&loaded.value)queueRefresh();else{const pending=load(),token=generation;await pending;restorePosition(candidate.id,token);}}
 else if(changed){invalidate();clear();busy.value=false;}
 if(directoryScroll.value?.getClientRects().length)directoryScroll.value.scrollTop=directoryPosition;
 await nextTick();
 if(val.updateReceipt&&!dead&&props.active&&seq===directoryGeneration&&bot===props.employeeId&&readOnly===props.readOnly&&!req.signal.aborted){
  directoryPresentation={receipt:val.updateReceipt,seq,bot,readOnly};flushDirectoryPresentation();
 }

 }catch(e){if(seq===directoryGeneration&&!dead){
  if(e?.status===409&&retry&&props.active&&bot===props.employeeId&&readOnly===props.readOnly){await list(false,preferred,reload,false);return;}
  if(transientRefreshError(e)&&directory.value.length)problem.value="暂时无法刷新，仍显示上次已读取的事项。";
  else{invalidate();clear();directory.value=[];directoryCursor.value="";busy.value=false;problem.value="暂时无法打开事项。";}
 }}
 finally{if(seq===directoryGeneration&&!dead)listing.value=false;}
}
async function readArchive(c,bot,token,append=false){
 const q=new URLSearchParams({view:"records",anchor:c.anchor,lane:"outcomes"});if(append&&archiveCursor.value)q.set("before",archiveCursor.value);
 const v=await props.api("/employees/"+E(bot)+"/matters?"+q,"GET",undefined,{signal:abort?.signal});
 if(dead||token!==generation)return;
 if(v.id!==c.id||!Array.isArray(v.records))throw Error("stale archive");
 archive.value=[...new Map([...(append?archive.value:[]),...v.records].map(r=>[r.task,r])).values()];archiveCursor.value=v.before||"";archiveOpen.value=true;archiveEpoch++;
}
async function showArchive(more=false){
 const c=choice.value;if(!c)return;
 explicitSecondaryEpoch++;
 const token=generation;busyDetail.value=true;
 try{await readArchive(c,props.employeeId,token,more);}catch{if(token===generation)problem.value="暂时无法读取原记录。";}
 finally{if(token===generation)busyDetail.value=false;}
}
const timelineChanged=e=>e?.status===409&&e.code==="matter_timeline_changed";
async function readTimelinePage(c,bot,signal,before){
 const seen=new Set();
 // Sparse older pages can consist entirely of retired/private/legacy
 // reply rows. Follow their real cursor, without consuming a user click
 // or mistaking an empty projection for the end of recorded progress.
 for(let i=0;;i++){
  if(signal.aborted)throw Error("aborted");
  if(before)seen.add(before);
  const q=new URLSearchParams({lane:"timeline",unified:"1"});if(before)q.set("before",before);
  const v=await props.api("/employees/"+E(bot)+"/tasks/"+E(c.anchor)+"/matter-feed?"+q,"GET",undefined,{signal});
  if(v.matterId!==c.id||v.lane!=="timeline"||!Array.isArray(v.cards))throw Error("stale timeline");
  if(v.cards.length||!v.before||i>=7)return v;
  if(seen.has(v.before))throw Error("stale timeline cursor");
  before=v.before;
 }
}
// A stale activity cursor is not an access denial and must not be appended.
// Reacquire the previously read range from one authorized head, optionally
// including the older page the user requested. Bound retries in busy matters.
async function stableTimelineWindow(read,tail,live,append=false){
 for(let attempt=0;attempt<2;attempt++){
  try{
   let updateReceipt;
   const checkedRead=async before=>{const v=await read(before);if(v.updateReceipt)updateReceipt=v.updateReceipt;return v;};
   const page=await refreshVisiblePages(checkedRead,tail,live);if(!page||!live())return;
   if(append&&page.before){const next=await checkedRead(page.before);if(!live())return;page.rows.push(...next.cards);page.before=next.before||"";}
   return {...page,updateReceipt};
  }catch(e){if(!live())return;if(!timelineChanged(e)||attempt===1)throw e;}
 }
}
function readingAnchor(){
 const scroll=detailScroll.value,edge=scroll&&scroll.scrollTop>20?Array.from(scroll.querySelectorAll("[data-timeline-key]")).find(el=>el.getBoundingClientRect().bottom>scroll.getBoundingClientRect().top):null;
 return {scroll,key:edge?.dataset.timelineKey,task:edge?.dataset.activityTask,top:edge?.getBoundingClientRect().top,pixel:scroll?.scrollTop||0};
}
function restoreReading(anchor){
 if(!anchor?.scroll||anchor.scroll!==detailScroll.value||detail.value||archiveOpen.value)return;
 const nodes=Array.from(anchor.scroll.querySelectorAll("[data-timeline-key]"));
 const n=nodes.find(el=>el.dataset.timelineKey===anchor.key)||anchor.task&&nodes.find(el=>el.dataset.activityTask===anchor.task);
 if(n&&anchor.top!==undefined)anchor.scroll.scrollTop+=n.getBoundingClientRect().top-anchor.top;
 else anchor.scroll.scrollTop=anchor.pixel;
}
function showTimelineError(e){
 clear();retryTimeline.value=timelineChanged(e);
 problem.value=retryTimeline.value?"事项进展仍在变化，请重新读取。":"这份事项记录暂时不可查看。";
}
async function load(more=false){
 const c=choice.value;if(!props.active||!c)return;
 const oldCursor=more?cursor.value:null,oldCards=cards.value,anchor=more?readingAnchor():null;invalidate();const token=generation,bot=props.employeeId;
 const req=abort=new AbortController();busy.value=true;if(!more)clear();else problem.value="";
 const current=()=>!dead&&token===generation&&props.active&&!req.signal.aborted;
 const read=before=>readTimelinePage(c,bot,req.signal,before);
 try{
  let v,rows,before;
  try{v=await read(oldCursor);rows=[...(more?oldCards:[]),...v.cards];before=v.before||"";}
  catch(e){
   if(!current()||!timelineChanged(e))throw e;
   const page=await stableTimelineWindow(read,more?oldCards.at(-1)?.key:undefined,current,more);if(!page||!current())return;
   v=page.first;rows=page.rows;before=page.before||"";
  }
  if(!current())return;
  confirmedReply.value=v.canReply===true;rsiHistory.value=v.replyMode==="rsi_history";rsiRegrant.value=v.replyMode==="rsi_regrant";rsiCadence.value=v.replyMode==="rsi_cadence";title.value=v.title;rsiStatuses.value=v.rsiStatuses||[];cards.value=[...new Map(rows.map(i=>[i.key,i])).values()];cursor.value=before;loaded.value=true;projectionEpoch++;await nextTick();if(more&&current())restoreReading(anchor);
  if(v.updateReceipt&&props.active&&token===generation&&bot===props.employeeId&&showingDetail.value&&!detail.value&&!archiveOpen.value)emit("seen-update","intent",v.updateReceipt,bot);
 }catch(e){if(current())showTimelineError(e);}
 finally{if(!dead&&token===generation){busy.value=false;if(refreshPending){refreshPending=false;queueRefresh();}}}
}
function refreshRsi(ok,submitted){
 // The title menu unmounts on success. A rapid reopen must not submit
 // the token just consumed, even when the timeline refresh is still in flight.
 if(ok){
  if(submitted)rsiStatuses.value=rsiStatuses.value.map(s=>s.controls?.token===submitted?{...s,controls:undefined}:s);
  menu.value=false;
 }
 queueRefresh();
}
function queueRefresh(){
 if(dead||!props.active||!showingDetail.value||!choice.value)return;
 if(busy.value){refreshPending=true;return;}
 if(!loaded.value){void load();return;}
 background.request();
}
async function submitMatterIntentNotes(path,method,request){
 const c=choice.value,bot=props.employeeId,original=detail.value?.activeIntent;
 if(!c||!props.active||props.readOnly||method!=="POST"||!original?.current||original.canCorrect!==true||request.key!==original.key||
    request.task!==original.task||request.matterId!==c.id||request.anchorTaskId!==c.anchor)throw Error("意图或权限已变化，请刷新原事项。");
 const result=await props.api(path,method,request);
 if(result?.ok&&!dead&&props.active&&!props.readOnly&&props.employeeId===bot&&choice.value?.id===c.id&&choice.value?.anchor===c.anchor){
  intentNoteNotice.value="批注已发送，原事项正在更新理解。";queueRefresh();
 }
 return result;
}
async function readExactCard(c,bot,key,signal){
 const base="/employees/"+E(bot)+"/tasks/",q=new URLSearchParams({lane:"timeline",exact:key,unified:"1"});
 const v=await props.api(base+E(c.anchor)+"/matter-feed?"+q,"GET",undefined,{signal});
 if(v.matterId!==c.id||v.card?.key!==key)throw Error("stale exact matter card");
 const card=v.card;let report,activeIntent;
 if(card.kind==="intent"&&card.current&&card.intentKey&&!props.readOnly){
  try{const res=await props.api("/employees/"+E(bot)+"/active-intents?exact="+E(card.intentKey),"GET",undefined,{signal});
   if(res.card?.current&&res.card.key===card.intentKey&&res.card.matter?.id===c.id&&res.card.matter?.anchor===c.anchor)activeIntent=res.card;
  }catch{if(signal.aborted)throw Error("aborted");}
 }
 if(signal.aborted)throw Error("aborted");
 if(card.kind==="report"||card.kind==="archive_report"){
  report=await props.api(base+E(card.task)+"/delivery-versions/"+E(card.version),"GET",undefined,{signal});
  if(report?.id!==card.version)throw Error("stale report version");
 }
 return {card,report,activeIntent};
}
async function refreshCurrent(signal,live){
 const c=choice.value,bot=props.employeeId,token=generation,opened=detail.value,summary=inline.value,validity=intentReadFence,rootKey=detailRootKey;
 if(!c||!props.active||!loaded.value)return;
 const current=()=>live()&&!dead&&props.active&&token===generation&&props.employeeId===bot&&choice.value?.id===c.id&&choice.value.anchor===c.anchor;
 passiveBusy.value=true;
 try{
  const tail=cards.value.at(-1)?.key;
  const page=await stableTimelineWindow(before=>readTimelinePage(c,bot,signal,before),tail,current);
  if(!page||!current())return;
  // The original-record view is a separate already visited authorized
  // range, not an alternative task identity or a guessed current report.
  let originals;
  const priorArchive=archive.value;
  if(archiveOpen.value){
   originals=await refreshVisiblePages(async before=>{
    const q=new URLSearchParams({view:"records",anchor:c.anchor,lane:"outcomes"});if(before)q.set("before",before);
    const v=await props.api("/employees/"+E(bot)+"/matters?"+q,"GET",undefined,{signal});
    if(v.id!==c.id||!Array.isArray(v.records))throw Error("stale original records");return v;
   },priorArchive.at(-1)?.task,current,v=>v.records,(rows,last)=>rows.some(r=>r.task===last)||rows.length>=priorArchive.length+30);
  }
  if(!current())return;
  let nextDetail,nextSummary,detailUnavailable=false,summaryUnavailable=false;
  if(opened&&detail.value===opened){
   try{
    if(opened.card.key)nextDetail=await readExactCard(c,bot,opened.card.key,signal);
    else if(originals?.rows.some(r=>r.task===opened.card.task)){
     const report=await props.api("/employees/"+E(bot)+"/tasks/"+E(opened.card.task)+"/delivery-versions/"+E(opened.card.version),"GET",undefined,{signal});
     if(report?.id!==opened.card.version)throw Error("stale original version");
     nextDetail={card:opened.card,report};
    }else throw Error("original membership unavailable");
   }catch(e){if(!current())return;if(!transientRefreshError(e))detailUnavailable=true;}
  }
  if(summary&&inline.value===summary){
   try{
    const shown=page.rows.find(x=>x.key===summary.card.key);
    const v=nextDetail?.card.key===summary.card.key?nextDetail:await readExactCard(c,bot,summary.card.key,signal);
    if(!v.card.inspectSummary||!shown||shown.task!==v.card.task||shown.version!==v.card.version||shown.text!==v.card.text)throw Error("changed summary");
    nextSummary=v;
   }catch(e){if(!current())return;if(!transientRefreshError(e))summaryUnavailable=true;}
  }
  if(!current())return;
  // Apply the newly authorized range atomically. Keep the chosen report
  // and scroll position in place; never reopen after a user explicitly
  // closes it or selects another version while this background read runs.
  const reading=!opened&&!archiveOpen.value?readingAnchor():null;
  confirmedReply.value=page.first.canReply===true;rsiHistory.value=page.first.replyMode==="rsi_history";rsiRegrant.value=page.first.replyMode==="rsi_regrant";rsiCadence.value=page.first.replyMode==="rsi_cadence";title.value=page.first.title;rsiStatuses.value=page.first.rsiStatuses||[];
  cards.value=[...new Map(page.rows.filter(i=>validity===intentReadFence||i.kind!=="intent").map(i=>[i.key,i])).values()];cursor.value=page.before;problem.value="";projectionEpoch++;
  if(originals&&archiveOpen.value&&archive.value===priorArchive){archive.value=[...new Map(originals.rows.map(r=>[r.task,r])).values()];archiveCursor.value=originals.before;archiveEpoch++;}
  const visibleSource=key=>!!key&&cards.value.some(x=>x.key===key);
  const archiveSource=card=>archiveOpen.value&&archive.value.some(r=>r.task===card.task);
  if(detail.value===opened&&opened){
   if(nextDetail&&(validity===intentReadFence||nextDetail.card.kind!=="intent")){
    detail.value=nextDetail;
    // A current server exact read may confirm a valid older original even
    // when its latest visible family head changed. Never infer the new
    // source by title or task similarity.
    const v=nextDetail.card;
    detailRootKey=visibleSource(rootKey)?rootKey:[v.key,v.older,v.newer].find(visibleSource)||"";
   }else if(detailUnavailable||!(opened.card.key?visibleSource(rootKey)||visibleSource(opened.card.key):archiveSource(opened.card))){
    detailRootKey="";detail.value=null;inline.value=null;problem.value="该版本已不可查看，请刷新事项。";
   }
  }else if(detail.value&&!(detail.value.card.key?visibleSource(detailRootKey)||visibleSource(detail.value.card.key):archiveSource(detail.value.card))){
   // A user exact read may have finished while this newer authorized page
   // was pending. A removed source cannot survive simply because it was
   // not yet open when the background read began.
   detailAbort?.abort();busyDetail.value=false;detailRootKey="";detail.value=null;inline.value=null;
  }
  if(inline.value===summary&&summary){if(nextSummary&&detail.value)inline.value=nextSummary;else if(summaryUnavailable||!detail.value)inline.value=null;}
  await nextTick();if(current())restoreReading(reading);if(page.updateReceipt&&current()&&showingDetail.value&&!detail.value&&!archiveOpen.value&&validity===intentReadFence)emit("seen-update","intent",page.updateReceipt,bot);
 }catch(e){if(current()){
  if(transientRefreshError(e))problem.value="暂时无法刷新，仍显示上次已读取的事项。";
  else{invalidate();showTimelineError(e);}
 }}finally{if(current())passiveBusy.value=false;}
}
// Only source identity and the exact current authorized publication
// neighbors are witnesses. Ordinary running/queued/waiting transitions or
// updates to an unrelated task do not invalidate a freshly read old version.
function exactIdentity(card){
 return JSON.stringify([card.key,card.kind,card.task||null,card.version||null,card.stepSource||null]);
}
function publicationWitness(source,card){
 const keys=[...new Set([source,card.key,card.older,card.newer].filter(Boolean))].sort();
 const visible=keys.map(key=>{
  const c=cards.value.find(x=>x.key===key);
  return c?[key,exactIdentity(c),c.older||null,c.newer||null]:[key,null];
 });
 const t=card.task&&(props.tasks||[]).find(x=>x.id===card.task);
 const saved=t?.deliveryVersions?.find(v=>v.id===card.version);
 return JSON.stringify([visible,t?[t.id,t.matterId||null,t.status==="deleted",t.stepOutputCount??null,
  saved?[saved.id,saved.status,saved.ownerOnly||null]:null]:null]);
}
async function open(key,summary=false){
 explicitSecondaryEpoch++;
 inline.value=null;
 const req=(detailAbort?.abort(),detailAbort=new AbortController()),c=choice.value,bot=props.employeeId,token=generation,validity=intentReadFence,startProjection=projectionEpoch;
 if(!c)return;busyDetail.value=true;problem.value="";
 const current=()=>!dead&&props.active&&token===generation&&!req.signal.aborted&&props.employeeId===bot&&choice.value?.id===c.id&&choice.value.anchor===c.anchor;
 // History links carry no publication identity. A late exact response
 // still needs the original authorization recheck after a refresh.
 const visible=source=>!!source&&cards.value.some(x=>x.key===source&&x.kind!=="revision");
 let source=visible(key)?key:detailRootKey;
 try{
 let result=await readExactCard(c,bot,key,req.signal);
 if(!current()||result.card.kind==="intent"&&validity!==intentReadFence)return;
 // A held HTTP 200 is not authority after a newer matter projection
 // removed that source. If the exact old key is not in the new verified
 // feed, re-read it once; this also allows genuine earlier versions of a
 // still authorized family. Do not chase continually changing snapshots.
 if(startProjection!==projectionEpoch&&!visible(key)){
  const original=exactIdentity(result.card);
  for(let attempt=0;attempt<2;attempt++){
   const witness=publicationWitness(source,result.card);
   const fresh=await readExactCard(c,bot,key,req.signal);
   if(!current()||fresh.card.kind==="intent"&&validity!==intentReadFence)return;
   if(exactIdentity(fresh.card)!==original)throw Error("changed exact source");
   result=fresh;
   if(visible(key)||publicationWitness(source,result.card)===witness)break;
   // A real source/neighbor change during the fresh read requires one
   // additional bounded authorization check. Do not chase endless updates
   // or discard a valid old version just because a normal status changed.
   if(attempt===1){problem.value="该版本来源刚发生变化，请重试。";return;}
  }
 }
 const {card,report}=result;
 if(current()){
  if(summary){
   const shown=cards.value.find(x=>x.key===key);
   if(!card.inspectSummary||!shown||card.text!==shown.text||card.version!==shown.version||card.task!==shown.task)throw Error("changed summary");
   inline.value={card,report};
  }else{
   source=visible(source)?source:[card.key,card.older,card.newer].find(visible)||"";
   detailRootKey=source;detail.value=result;await nextTick();if(current()&&detailScroll.value)detailScroll.value.scrollTop=0;
  }
 }
 }catch{if(current()){detailRootKey="";detail.value=null;problem.value="该版本已不可查看，请刷新事项。";}}
 finally{if(token===generation&&!req.signal.aborted)busyDetail.value=false;}
}
async function openArchivedReport(r){
 explicitSecondaryEpoch++;
 inline.value=null;
 const req=(detailAbort?.abort(),detailAbort=new AbortController()),token=generation,startArchive=archiveEpoch,bot=props.employeeId;
 busyDetail.value=true;
 const current=()=>!dead&&props.active&&token===generation&&!req.signal.aborted&&props.employeeId===bot&&archiveOpen.value;
 const source=()=>archive.value.some(row=>row.task===r.task);
 const read=()=>props.api("/employees/"+E(bot)+"/tasks/"+E(r.task)+"/delivery-versions/"+E(r.version),"GET",undefined,{signal:req.signal});
 try{let report=await read();
 if(!current()||!source())return;
 if(startArchive!==archiveEpoch){const recheck=archiveEpoch;report=await read();if(!current()||!source()||archiveEpoch!==recheck)return;}
 if(report?.id!==r.version)throw Error("stale report");
 if(current()&&source()){detailRootKey="";detail.value={card:{kind:"report",title:r.title,at:r.at,task:r.task,version:r.version},report};}
 }catch{if(current())problem.value="该版本已不可查看。";}
 finally{if(token===generation&&!req.signal.aborted)busyDetail.value=false;}
}
function switchTo(id){
 rememberPosition();directoryPresentation=undefined;++directoryGeneration;directoryAbort?.abort();listing.value=false;
 selected.value=id;mobileDetail.value=true;menu.value=false;replyNotice.value="";resumeAnchor=choice.value?.anchor||"";
 emit("select-anchor",resumeAnchor);emit("navigate-anchor",resumeAnchor);
 const loading=load(),token=generation;void loading.then(()=>restorePosition(id,token));
 if(compact.value)void nextTick().then(()=>{if(selected.value===id&&props.active)detailHeading.value?.focus({preventScroll:true});});
}
async function backToDirectory(notify=true){if(notify&&props.routeAnchor){emit("navigate-anchor","");return;}rememberPosition();mobileDetail.value=false;invalidate();clear();busy.value=false;menu.value=false;emit("select-anchor","");if(notify)emit("navigate-anchor","");await nextTick();selectedButton()?.focus({preventScroll:true});if(directoryScroll.value)directoryScroll.value.scrollTop=directoryPosition;}
watch(()=>props.routeAnchor,(anchor,prior)=>{
 if(!props.active||anchor===prior)return;
 if(anchor){
  if(choice.value?.anchor===anchor&&showingDetail.value)return;
  rememberPosition();invalidate();clear();selected.value="";resumeAnchor=anchor;mobileDetail.value=true;
  void list(false,anchor,true);
 }else if(prior){
  if(compact.value&&mobileDetail.value)void backToDirectory(false);
  else if(!compact.value){rememberPosition();selected.value="";invalidate();clear();void list(false,"",true);}
 }
});
// One-shot, authorized source navigation. Passive timeline updates and
// ordinary browsing must keep their existing read position. For a source
// outside the loaded page, read only its exact activity from this matter.
let completedTaskFocus=0;
const focusScope=computed(()=>JSON.stringify([props.employeeId,selected.value,props.readOnly,props.active,props.liveRevision,props.taskFocus?.tick,
 (props.tasks||[]).filter(t=>t.id===props.taskFocus?.task).map(t=>[t.id,t.matterId,t.creatorId,t.status,t.revision,t.attentionSeq])]));
// Extra point-read projections are only a transient result of an explicit
// click, never a cached access grant or a substitute for a refreshed feed.
watch(focusScope,()=>{taskFocusRow.value=null;},{flush:"sync"});
watch([focusScope,()=>loaded.value,()=>choice.value?.anchor,()=>showingDetail.value],async(_v,_old,onCleanup)=>{
 const focus=props.taskFocus,c=choice.value,bot=props.employeeId;
 if(!focus||focus.tick===completedTaskFocus||!props.active||!loaded.value||!showingDetail.value||
  focus.employee!==bot||focus.anchor!==c?.anchor)return;
 completedTaskFocus=focus.tick;
 const scope=focusScope.value,epoch=explicitSecondaryEpoch,token=generation,req=new AbortController();onCleanup(()=>req.abort());
 const same=()=>!req.signal.aborted&&!dead&&props.active&&props.employeeId===bot&&choice.value?.id===c.id&&props.taskFocus?.tick===focus.tick&&scope===focusScope.value&&epoch===explicitSecondaryEpoch&&token===generation;
 // Clicking the source is explicit navigation even if its matter was already
 // selected beside a report, old archive or execution-record detail. Return
 // to the original timeline; a newer user-requested secondary view wins.
 if(recordOrigin.value)closeExecutions();
 if(detail.value||inline.value||busyDetail.value)await closeEntry();
 if(!same())return;
 if(archiveOpen.value)archiveOpen.value=false;
 const current=()=>same()&&!recordOrigin.value&&!detail.value&&!archiveOpen.value&&!busyDetail.value;
 // Let existing load/restore scroll settle first; this explicit click wins.
 await nextTick();await new Promise(r=>requestAnimationFrame(r));if(!current())return;
 const find=()=>[...(detailScroll.value?.querySelectorAll('li[data-timeline-task]')||[])].find(n=>n.dataset.timelineTask===focus.task);
 if(!find()){
  try{const page=await props.api("/employees/"+E(bot)+"/matters?view=records&lane=activity&anchor="+E(c.anchor)+"&task="+E(focus.task),"GET",undefined,{signal:req.signal});
   if(!current())return;
   const a=page?.id===c.id&&page.records?.find(x=>x.task===focus.task);
   if(a&&Number.isFinite(a.at)){taskFocusRow.value={kind:"activity",key:"focus-task:"+a.task,at:a.at,task:a.task,title:a.title,activity:a};await nextTick();}
  }catch{if(!current())return;}
 }
 if(!current())return;
 const row=find(),pane=detailScroll.value;if(row&&pane){const r=row.getBoundingClientRect(),p=pane.getBoundingClientRect();pane.scrollTop+=r.top-p.top-(pane.clientHeight-r.height)/2;row.querySelector('button')?.focus({preventScroll:true});}
});
const membership=computed(()=>JSON.stringify((props.tasks||[]).map(t=>[t.id,t.matterId,t.status,t.tag,t.revision,t.requirementHistory?.at(-1)?.version,t.stepOutputCount,t.deliveryVersions?.at(-1)?.id,t.attentionSeq])));
const signature=computed(()=>JSON.stringify((props.tasks||[]).filter(t=>t.matterId===selected.value||!t.matterId).map(t=>
 [t.id,t.status,t.finishedAt,t.progress?.at(-1)?.at,t.revision,t.requirementHistory?.at(-1)?.at,t.requirementHistory?.at(-1)?.version,t.requirementAlignment,!!t.supplementPending,t.stepOutputCount,t.deliveryVersions?.at(-1)?.id,t.deliveryVersions?.at(-1)?.ownerOnly,t.attentionSeq])));
watch(()=>props.employeeId,()=>{directoryPresentation=undefined;++directoryGeneration;directoryAbort?.abort();invalidate();clear();selected.value="";directory.value=[];directoryCursor.value="";resumeAnchor="";mobileDetail.value=!!props.preferredTaskId;drafts.value={};detailPositions.clear();directoryPosition=0;if(props.active)void list();},{immediate:true});
watch(()=>props.active,async visible=>{
 if(!visible){
  // Preserve only local selection, scroll and authored draft. Invalidate
  // in-flight reads and drop all fetched sensitive content while hidden.
  rememberPosition();resumeAnchor=choice.value?.anchor||resumeAnchor;
  directoryPresentation=undefined;++directoryGeneration;directoryAbort?.abort();listing.value=false;invalidate();clear();directory.value=[];directoryCursor.value="";busy.value=false;menu.value=false;
  return;
 }
 if(props.preferredTaskId&&resumeAnchor&&props.preferredTaskId!==resumeAnchor){selected.value="";mobileDetail.value=true;}
 await nextTick();if(!props.active||dead)return;measureWorkspace();void list(false,props.preferredTaskId,true);
});
watch(membership,(_,old)=>{if(props.active&&old!==undefined)void list(false,props.preferredTaskId,false);});
const intentValidity=computed(()=>JSON.stringify((props.tasks||[]).filter(t=>t.matterId===selected.value||!t.matterId).map(t=>[
 t.id,["queued","running","recovering","deferred","waiting","approval","review_paused","review_pending","paused","blocked"].includes(t.status),t.revision,t.requirementAlignment,!!t.supplementPending,t.requirementHistory?.at(-1)?.version,t.deliveryVersions?.at(-1)?.ownerOnly])));
watch([selected,signature,intentValidity,()=>props.liveRevision],([id,n,valid,revision],[previous,p,oldValid,oldRevision])=>{
 if(id!==previous||!props.active||!showingDetail.value||!choice.value||p==="[]"&&revision===oldRevision||n===p&&revision===oldRevision)return;
 if(choice.value.historical&&props.tasks?.some(t=>t.id===choice.value.anchor&&t.matterId))return;
 // Local task metadata can invalidate live intent, never authorize one.
 // Preserve immutable publications; the actual current intent is re-read.
 if(oldValid!==valid||revision!==oldRevision)intentReadFence++;
 if(oldValid!==valid){cards.value=cards.value.filter(card=>card.kind!=="intent");if(detail.value?.card.kind==="intent"){detailAbort?.abort();detailRootKey="";detail.value=null;inline.value=null;busyDetail.value=false;}}
 queueRefresh();
});
onBeforeUnmount(()=>{observer?.disconnect();dead=true;directoryPresentation=undefined;directoryGeneration++;directoryAbort?.abort();invalidate();});
const label=card=>card.kind==="intent"?(card.current?"当前意图":"意图变更"):({step:"产物",report:"结论",decision:"等你决定",clarification:"你补充了要求",history_edge:"历史关联",archive_report:"归档",archive_step:"归档产物"}[card.kind]||"记录");
</script>
<template>
 <section ref="workspaceRoot" class="matter-workspace" :data-wide="!compact" :data-side-panel="sidePanel" :aria-busy="busy||passiveBusy" aria-label="事项">
  <MatterExecutionRecords v-if="recordOrigin&&active&&recordOrigin.id===selected&&recordOrigin.bot===employeeId" :key="recordOrigin.anchor" :api="api" :employee="employeeId" :matter="recordOrigin.id" :anchor="recordOrigin.anchor" :task="recordOrigin.task" :admin="admin" :catalog-revision="liveRevision" :revision="(liveRevision||0)+(recordRevision||0)" @inspect="emit('inspect-session',$event)" @back="closeExecutions"/>
  <div v-show="!recordOrigin" class="matter-grid" :class="{'detail-visible':mobileDetail&&choice}">
   <aside ref="directoryScroll" @scroll.passive="rememberDirectoryScroll" class="matter-directory" aria-label="事项列表">
    <header class="directory-heading">
     <h2>事项</h2>
     <div class="directory-actions"><button v-if="!readOnly" class="circle-control" type="button" aria-label="搜索原记录" title="搜索已保留的事项原记录" @click="recordSearch=true"><Icon name="search" :size="18"/></button><button class="circle-control directory-refresh" type="button" aria-label="刷新事项" @click="list()"><Icon name="refresh" :size="18"/></button><button v-if="sidePanel" class="circle-control" type="button" aria-label="关闭右侧工作区" title="收起右侧工作区" @click="emit('close')"><Icon name="close" :size="18"/></button></div>
    </header>
    <ol v-if="directoryRows.length" class="directory-list">
     <li v-for="m in directoryRows" :key="m.id"><button class="matter-directory-item" :data-matter-id="m.id" :data-activity="m.activity" :data-attention="attentionTone(m)" :aria-current="m.id===selected&&showingDetail?'true':undefined" @click="switchTo(m.id)">
      <span class="entry-copy"><span class="entry-title" :title="m.title">{{m.title||'未命名事项'}}</span><span class="entry-context"><span class="entry-status" :data-state="m.activity">{{compactStatus(m)}}</span><span v-if="attentionRank(m)" class="entry-attention" :title="'需要关注：'+attentionText(m)">{{attentionText(m)}}</span><span v-if="m.tag" class="item-tag" :title="'#'+m.tag">#{{m.tag}}</span><span v-if="m.recent||m.historical" class="entry-preview">{{summary(m)}}</span></span></span>
      <span class="entry-icon" :data-state="m.activity" :aria-label="attentionRank(m)?'需要关注：'+attentionText(m):statusLabel(m)"><Icon :name="attentionRank(m)?'hand':m.activity==='waiting'?'clock':m.historical||m.activity==='quiet'?'archive':'tasks'" :size="22"/></span>
     </button></li>
    </ol>
    <p v-else-if="listing" class="empty" role="status">正在打开事项…</p>
    <p v-else-if="problem" class="empty" role="alert">{{problem}}</p>
    <p v-else class="empty">{{directoryCursor?'可继续查看更早的事项。':'暂无已登记事项。'}}</p>
    <button v-if="directoryCursor" class="ghost more" @click="list(true)">更多事项</button>
   </aside>
   <div v-if="choice&&showingDetail" class="matter-detail" aria-label="事项详情">
    <div ref="detailScroll" @scroll.passive="rememberDetailScroll" class="detail-scroll">
     <div class="detail-column" :class="{'secondary-reading':detail||archiveOpen}">
      <div class="detail-header">
       <div class="detail-nav" :data-opened="!!(detail||archiveOpen)">
        <button v-if="compact||detail||archiveOpen" type="button" class="circle-control directory-back" :class="{'return-record':detail||archiveOpen}" :aria-label="detail||archiveOpen?'返回时间线':'返回事项列表'" :title="detail||archiveOpen?'返回时间线':'返回事项列表'" @click="detail||archiveOpen?backToTimeline():backToDirectory()"><Icon name="back" :size="20"/><span v-if="detail||archiveOpen" class="timeline-back-label">返回时间线</span></button>
        <span v-if="compact||!(detail||archiveOpen)" class="matter-symbol" :data-state="choice.activity"><Icon :name="choice.activity==='waiting'?'clock':choice.historical?'archive':'tasks'" :size="20"/></span>
        <div class="matter-heading"><h2 ref="detailHeading" tabindex="-1">{{title||choice.title||'未命名事项'}}</h2><span v-if="!rsiStatuses.length" class="matter-status" :data-state="choice.activity">{{attentionText(choice)||statusLabel(choice)}}</span><RsiMatterStatus v-for="status in rsiStatuses" :key="status.plan" :status="status" label-only/><span v-if="choice.tag" class="item-tag matter-tag">#{{choice.tag}}</span>
        </div>
        <div class="menu-position"><button type="button" class="circle-control" aria-label="事项菜单" :aria-expanded="menu" @click="menu=!menu"><Icon name="more" :size="20"/></button>
         <div v-if="menu" class="detail-menu"><button type="button" @click="menu=false;list()"><Icon name="refresh" :size="16"/>刷新事项</button><button type="button" @click="menu=false;showExecutions($event)"><Icon name="tasks" :size="16"/>执行记录</button><button type="button" @click="menu=false;showArchive()"><Icon name="archive" :size="16"/>历史原件</button><button type="button" @click="menu=false;emit('open-artifacts',choice)"><Icon name="archive" :size="16"/>查看此事项产物</button><button v-if="choice.attention?.marked" type="button" :disabled="changingAttention" @click="menu=false;removeLegacyPreference()">移除旧个人收藏</button><RsiMatterStatus v-for="status in rsiStatuses" :key="status.plan" :status="status" :employee-id="employeeId" :api="api" :read-only="readOnly" :show-direction="rsiStatuses.length>1" menu-only @refresh="refreshRsi"/></div>
        </div>
        <button v-if="sidePanel&&compact" class="circle-control" type="button" aria-label="关闭右侧工作区" title="收起右侧工作区" @click="emit('close')"><Icon name="close" :size="18"/></button>
       </div>

       <p v-if="attentionError" class="attention-error" role="status">{{attentionError}}</p>
      </div>
      <p v-if="intentNoteNotice" class="reply-notice" role="status">{{intentNoteNotice}}</p>
      <p v-if="decisionNotice" class="reply-notice" role="status">{{decisionNotice}}</p>
      <p v-if="problem" role="alert" class="empty">{{problem}} <button v-if="retryTimeline" type="button" class="ghost" @click="load()">重新读取</button></p>
      <p v-else-if="busy&&!cards.length" role="status" class="empty">正在读取…</p>
      <article v-if="detail" class="opened">
       <div v-if="detail.report||detail.card.stepSource" class="opened-publication-heading">
        <div class="opened-publication-copy"><div class="opened-entry-meta"><small>{{label(detail.card)}} · {{shortTime(detail.card.at)}} <span v-if="detail.card.tag&&detail.card.tag!==choice.tag" class="item-tag">#{{detail.card.tag}}</span></small><RevisionButtons :older="detail.card.older" :newer="detail.card.newer" :busy="busyDetail" label="切换产物版本" :caption="shortTime(detail.card.at)" @select="open($event)"/></div><h3>{{detail.card.title}}</h3></div>
        <PublicationActions :key="detail.card.key||detail.card.version" :employee-id="employeeId" :api="api"
         :card="detail.card" :report="detail.report" :read-only="readOnly" :exact-path="'/employees/'+E(employeeId)+'/tasks/'+E(choice.anchor)+'/matter-feed?lane=timeline&exact='+E(detail.card.key)"/>
       </div>
       <template v-else><div class="opened-entry-meta"><small>{{label(detail.card)}} · {{shortTime(detail.card.at)}} <span v-if="detail.card.tag&&detail.card.tag!==choice.tag" class="item-tag">#{{detail.card.tag}}</span></small><RevisionButtons :older="detail.card.older" :newer="detail.card.newer" :busy="busyDetail" label="切换产物版本" :caption="shortTime(detail.card.at)" @select="open($event)"/></div><h3>{{detail.card.title}}</h3></template>
       <MatterDecisionActions v-if="detail.card.decision&&!readOnly" :key="detail.card.decision.binding" :card="detail.card" show-question :busy="!!decisionPosting" @decide="decide"/>
       <div v-if="detail.card.kind==='report'&&detail.card.text" class="detail-summary">
        <strong>结论概述</strong><p>{{detail.card.text}}</p>
        <ReportReading v-if="inline?.card.key===detail.card.key" :key="detail.card.key" :summary="detail.card.text" :detail="inline.report" :version-id="detail.card.version" :employee-id="employeeId" :task-id="detail.card.task" :api="api"/>
        <button v-else-if="detail.card.inspectSummary" type="button" class="matter-citation" :disabled="busyDetail" @click="open(detail.card.key,true)">结论依据</button>
        <small v-else-if="detail.card.wholeSummary">本版没有可直接对应这句话的依据。</small>
        <small v-else>未留存这段概述与出处的逐句对应。</small>
       </div>
       <ReportReading v-if="detail.report" :text="detail.report.body||detail.report.text" :detail="detail.report" :version-id="detail.card.version" :employee-id="employeeId" :task-id="detail.card.task" :archive-base="filesArchiveBase(employeeId,detail.card.task)" :api="api"/>
       <IntentAnnotatedDetail v-else-if="detail.activeIntent" :key="detail.activeIntent.key" :card="detail.activeIntent" :api="submitMatterIntentNotes" :employee-id="employeeId" :read-only="readOnly"/>
       <MessageText v-else-if="!detail.card.decision" :text="detail.card.detail||detail.card.text||'本项原文未在事项中展开。'" report/>
       <OriginalArtifactFile v-for="link in detail.card.urls||[]" :key="link.url" :url="link.url" :name="link.name"/>
       <small v-if="detail.card.previewUnavailable">本版的原始预览暂不可查看。</small>
       <OriginalArtifactFile v-for="(file,idx) in detail.report?.files||[]" :key="detail.card.version+':'+idx" :url="'/api/employees/'+encodeURIComponent(employeeId)+'/tasks/'+encodeURIComponent(detail.card.task)+'/delivery-versions/'+encodeURIComponent(detail.card.version)+'/files/'+idx" :name="file.name" :zip="detail.report.previewArchive?.index===idx"/>
       <button v-if="detail.card.kind==='decision'&&detail.card.task&&!detail.card.decision&&!readOnly" class="ghost" @click="emit('open-task',detail.card.task)">打开原问题</button>
       <button v-if="detail.card.kind==='history_edge'&&detail.card.task" class="ghost" @click="emit('open-task',detail.card.task)">查看原任务</button>
       <button v-if="detail.card.kind==='archive_report'&&detail.card.task" class="ghost" @click="emit('open-task',detail.card.task)">查看报告所属任务</button>
      </article>
      <section v-else-if="archiveOpen" class="archive">
       <h3>历史原件</h3><small>查看保留的原任务和当时发布的报告。</small>
       <ol><li v-for="r in archive" :key="r.task"><div><strong>{{r.title}}</strong><button v-if="r.version" type="button" class="ghost" @click="openArchivedReport(r)">查看当时的原报告</button><button type="button" class="ghost" @click="emit('open-task',r.task)">查看原任务</button></div><time v-if="r.at">{{shortTime(r.at)}}</time></li></ol>
       <button v-if="archiveCursor" type="button" class="ghost" :disabled="busyDetail" @click="showArchive(true)">更早的原件</button>
      </section>
      <template v-else-if="loaded">
       <div class="timeline-toolbar"><h3 class="timeline-heading timeline-date">{{chronological.length?day(chronological[0].at):'时间线'}}</h3><button type="button" class="section-action" @click="showExecutions">全部执行记录 <Icon name="right" :size="13"/></button></div>
       <ol aria-label="事项时间线" class="feed unified-timeline">
        <li v-for="(item,index) in chronological" :key="item.key" :data-timeline-key="item.key" :data-timeline-task="item.activity?.task||item.task" :data-at="item.at"  :data-kind="item.kind" :data-current-intent="item.kind==='intent'&&item.current?'true':undefined" :data-record-only="item.recordOnly?'true':undefined" :data-activity-task="item.activity?.task" :data-status="item.activity?.status" :class="{'recent-result':item.key===recentResult}">
         <div v-if="index>0&&!sameDay(item.at,chronological[index-1]?.at)" class="timeline-date">{{day(item.at)}}</div>
         <span class="milestone-dot" :class="stateTone(item)" aria-hidden="true">
          <Icon v-if="eventIcons[item.kind]" :name="eventIcons[item.kind]" :size="13"/>
          <Icon v-else-if="stateTone(item)==='done'" name="check" :size="14"/>
          <Icon v-else-if="stateTone(item)==='failed'" name="close" :size="13"/>
          <Icon v-else-if="stateTone(item)==='stopped'" name="stop" :size="12"/>
          <span v-else class="dot-core"/>
         </span>
         <div class="milestone-content">
          <div class="event-label">
           <time :datetime="new Date(item.at).toISOString()" :title="day(item.at)">{{timestamp.format(item.at)}}</time>
           <strong>{{eventLabel(item)}}</strong>
           <span v-if="item.kind==='report'&&item.activity" class="completion-label" :class="stateTone(item)">{{stateText(item)}}</span>
          </div>
          <template v-if="item.kind==='activity'">
           <p v-if="item.questionOnTimeline" class="historical-task-title">{{item.title}}</p>
           <TaskChainItem v-else class="timeline-activity" hide-time :task="{id:item.activity.task,title:item.title,status:item.activity.status}" :activity="item.activity" :status-heading="item.title===(title||choice.title)" :selectable="item.activity.recordCount>0" @select="openActivity"/>
           <div v-if="pausedWorkFor(item.task)&&!readOnly" class="attention-request personal-requests" aria-label="原工作核查暂停">
            <span>核验尚未完成，原稿保留。</span>
            <button type="button" class="primary rsi-continue-work" :disabled="!!decisionPosting" @click="continuePausedWork(item.task)">继续完成剩余工作</button>
           </div>
           <div v-else-if="pendingRequest(item.task)&&!decisionFor(pendingRequest(item.task))&&pendingRequest(item.task).kind!=='resume'&&!readOnly" class="attention-request personal-requests" :aria-label="'需要关注：'+attentionText(choice)">
            <button type="button" class="special-decision" @click="emit('open-task',item.task)">{{pendingRequest(item.task).kind==='approval'?'查看原审批':'打开原问题'}} <Icon name="right" :size="13"/></button>
           </div>
          </template>
          <template v-else-if="item.kind==='decision'">
           <div v-if="!readOnly" class="personal-requests attention-request" :aria-label="'需要关注：'+attentionText(choice)">
            <MatterDecisionActions v-if="item.decision" :key="item.decision.binding" :card="item" show-question :busy="!!decisionPosting" @decide="decide"/>
            <template v-else><MessageText v-if="item.text" :text="item.text" class="historical-question" decision-tables /><button type="button" class="special-decision" @click="emit('open-task',item.task)">{{pendingRequest(item.task)?.kind==='approval'?'查看原审批':'打开原问题'}} <Icon name="right" :size="13"/></button></template>
           </div>
          </template>
          <template v-else-if="item.kind!=='start'">
           <button class="milestone-link" :class="{'content-link':['report','step','archive_report','archive_step'].includes(item.kind),'intent-link':item.kind==='intent'}" type="button" :aria-label="eventLabel(item)+' · '+entryTitle(item)+' · 查看详情'" :disabled="busyDetail" @click="openEntry(item)">
            <span class="milestone-title"><span>{{entryTitle(item)}}</span><Icon name="right" :size="14"/></span>
            <span v-if="item.activity&&item.activity.title!==(title||choice.title)" class="event-task-title">{{item.activity.title}}</span>
            <span v-if="item.text&&item.text!==entryTitle(item)" class="milestone-preview">{{item.text}}</span>
            <span v-if="item.tag&&item.tag!==choice.tag" class="item-tag milestone-tag">#{{item.tag}}</span>
           </button>
          </template>
          <div v-if="item.kind!=='activity'&&item.activity?.recordCount>0" class="event-actions">
           <button type="button" class="section-action event-record" @click="openActivity(item.activity.task)">执行记录 <Icon name="right" :size="12"/></button>
          </div>
         </div>
        </li>
       </ol>
       <button v-if="cursor" :disabled="busy" class="ghost earlier" @click="load(true)">更早的进展</button>
       <p v-if="!chronological.length&&!cursor&&!choice.createdAt" class="empty">暂无事项记录。</p>
      </template>
     </div>
    </div>
    <footer v-if="!detail&&!archiveOpen" class="matter-reply-footer">
     <div class="reply-section" v-if="replyAvailable">
      <div v-if="replyNotice" class="reply-notice" role="status">{{replyNotice}} <button class="ghost" type="button" @click="emit('open-chat')">查看对话</button></div>
      <div v-for="r in pendingReplies" :key="r.clientMessageId" class="reply-status" role="status"><span>{{r.sendStatus==='failed'?(r.sendError||'未送达'): '正在发送…'}}</span><button v-if="r.sendStatus==='failed'" type="button" class="ghost" @click="outbox.retry(r)">重试</button><button v-if="r.sendStatus==='failed'" type="button" class="ghost" @click="outbox.remove(r)">移除</button></div>
      <p v-if="rsiCadence" class="reply-notice">可调整持续跟进周期，原委托和当前工作保持不变。也可直接说暂停、恢复或停止。</p>
      <p v-else-if="rsiRegrant" class="reply-notice">旧委托已停止。如需继续，请明确新的持续跟进要求。</p>
      <form class="matter-reply" @submit.prevent="sendMatterReply"><textarea v-model="draft" rows="1" aria-label="回复此事项" :placeholder="rsiCadence?'调整周期、暂停或恢复…':rsiRegrant?'重新委托此事项…':'回复此事项…'"></textarea><button type="submit" :disabled="!draft.trim()" aria-label="发送事项回复"><Icon name="send" :size="20"/></button></form>
     </div>
     <p v-else-if="rsiHistory&&!readOnly" class="reply-notice">持续委托记录；调整委托请在对话中说明。<button type="button" class="ghost" @click="emit('open-chat')">返回对话</button></p>
     <p v-else class="reply-notice">{{readOnly?'此事项仅供查看。':busy?'正在确认可回复范围…':'无法确认此事项属于当前对话，仍可查看原记录。'}}</p>
    </footer>
   </div>
  </div>
  <TaskSearchModal v-if="!readOnly" :open="recordSearch" :entries="searchEntries" :search-remote="searchRemote" @close="recordSearch=false" @select="hit=>{recordSearch=false;emit('open-task',hit.taskId)}"/>
 </section>
</template>
<style scoped>
.matter-workspace{--matter-content-width:760px;--matter-gutter:16px;height:100%;min-height:0;min-width:0;flex:1;overflow:hidden;background:var(--surface);color:var(--text);overflow-wrap:anywhere}
.matter-grid{height:100%;min-height:0;display:block;min-width:0}
.matter-directory,.matter-detail{min-width:0;min-height:0;height:100%}
.matter-directory{overflow:auto;scrollbar-width:thin}
.matter-grid.detail-visible .matter-directory{display:none}
.directory-heading{position:sticky;top:0;z-index:2;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:3px var(--matter-gutter);min-height:48px;background:var(--surface);border-bottom:1px solid var(--border)}
.directory-actions{display:flex;flex:none;gap:0}.item-tag{font-size:12px;font-weight:500;color:var(--muted);max-width:100%;overflow-wrap:anywhere;line-height:1.4}.entry-context{display:flex;align-items:baseline;gap:6px;min-width:0}.entry-context .item-tag{max-width:45%;flex:0 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.entry-context .entry-preview{flex:1;min-width:0}.matter-tag{margin-left:0}.milestone-tag{margin-left:8px}.directory-heading h2{font-size:16px;font-weight:650;line-height:1.35;margin:0;max-width:100%}
.circle-control{width:44px;height:44px;border:0;border-radius:50%;background:transparent;color:var(--text-2);display:grid;place-items:center;flex:none;padding:0;cursor:pointer}
.circle-control:hover{background:var(--surface-2);color:var(--text)}
.directory-list{list-style:none;padding:0;margin:0;min-width:0}
.directory-list li{min-width:0;border-bottom:1px solid var(--border)}
.matter-directory-item{display:grid;grid-template-columns:minmax(0,1fr) 32px;align-items:center;gap:11px;padding:10px var(--matter-gutter);width:100%;min-width:0;min-height:62px;border:0;background:transparent;color:var(--text);text-align:start;white-space:normal;cursor:pointer;border-radius:0}
.matter-directory-item:hover,.matter-directory-item[aria-current=true]{background:var(--surface-2)}
.entry-copy{min-width:0;display:grid;gap:4px}.entry-title{font-size:15px;line-height:1.4;font-weight:500;min-width:0;white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.entry-preview{color:var(--muted);font-size:13px;line-height:1.45;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.entry-icon,.matter-symbol{display:grid;place-items:center;border-radius:9px;background:var(--surface-2);color:var(--text-2);flex:none;position:relative;width:32px;height:32px}
.entry-icon[data-state=working]:after,.matter-symbol[data-state=working]:after{content:"";position:absolute;right:4px;bottom:4px;width:7px;height:7px;background:var(--accent);border:2px solid var(--surface-2);border-radius:50%}
.entry-icon[data-state=waiting],.matter-symbol[data-state=waiting]{color:var(--warn,#a16d18)}
.entry-status{font-size:11px;line-height:1.4;flex:none;font-weight:500;color:var(--muted);white-space:nowrap}
.entry-status[data-state=working]{color:var(--accent-text)}
.matter-directory-item[data-activity=quiet] .entry-title{font-size:14px;color:var(--text-2)}
.entry-attention{color:var(--warn);font-size:11px;font-weight:550;white-space:nowrap;flex:none}.matter-directory-item[data-attention=human] .entry-icon{color:var(--warn)}
.matter-directory-item[data-attention=human] .entry-title{font-weight:550;color:var(--text)}
.matter-directory-item[data-attention=human] .entry-icon{background:var(--warn-soft)}
.attention-error{font-size:12px;color:var(--warn);margin:4px 0}
.rsi-continue-work{min-height:44px;max-width:100%;white-space:normal}
.timeline-decision-actions{grid-column:2}.attention-request{flex-basis:100%;min-width:0}.personal-requests{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;color:var(--warn);margin-top:5px;min-width:0}
.personal-request-heading{display:flex;align-items:center;gap:5px;font-size:13px;font-weight:550}
.personal-requests .special-decision{display:inline-flex;align-items:center;gap:4px;min-height:40px;border:0;background:transparent;color:var(--accent-text);padding:0 4px;font-size:13px;min-width:0;max-width:100%;text-align:left}
.personal-requests .special-decision span{min-width:0;overflow-wrap:anywhere}

.matter-detail{display:flex;flex-direction:column;background:var(--surface)}
.detail-scroll{min-width:0;min-height:0;flex:1;overflow:auto;scrollbar-width:thin;scrollbar-gutter:stable}
.detail-column{width:100%;box-sizing:border-box;max-width:var(--matter-content-width);padding:10px var(--matter-gutter) 18px;margin:0 auto;min-width:0}
.detail-header{border-bottom:1px solid var(--border);padding-bottom:8px}
.detail-nav{display:grid;grid-template-columns:44px 34px minmax(0,1fr) 44px;align-items:center;gap:7px}
.directory-back{width:44px;justify-self:center}
.matter-symbol{width:34px;height:34px;border-radius:10px}
.menu-position{position:relative;justify-self:end}.detail-menu{position:absolute;z-index:5;right:0;top:44px;min-width:155px;max-width:calc(100vw - 24px);max-height:min(70dvh,480px);overflow:auto;border:1px solid var(--border);border-radius:12px;background:var(--surface);box-shadow:0 6px 20px #0001;padding:5px;display:grid}
.detail-menu button{display:flex;gap:8px;align-items:center;white-space:nowrap;min-height:44px;text-align:left;border:0;background:transparent;color:var(--text);padding:8px}
.matter-heading{text-align:left;min-width:0;display:flex;flex-wrap:wrap;align-items:center;gap:3px 8px}
.matter-heading h2{flex:0 0 100%;font-size:17px;line-height:1.45;font-weight:500;margin:0;white-space:normal;overflow-wrap:anywhere;min-width:0}
.matter-heading h2:focus{outline:none}
.headline-summary{font-size:13px;line-height:1.45;color:var(--muted);text-align:left;margin:6px 0 2px;overflow-wrap:anywhere}.matter-status{color:var(--muted);font-size:12px;display:inline-flex;align-items:center;gap:5px}.matter-status[data-state=working]{color:var(--accent-text)}.matter-status[data-state=waiting]{color:var(--warn,#a16d18)}
.timeline-heading.publication-heading{margin-top:18px;color:var(--text-2)}
.timeline-heading{font-size:16px;font-weight:650;line-height:1.4;margin:14px 0 10px}
.feed{list-style:none;padding:0;margin:0;display:grid;gap:0;position:relative;min-width:0}
.feed>li{position:relative;display:grid;grid-template-columns:20px minmax(0,1fr);column-gap:9px;min-width:0;padding:0 0 14px;background:none;border:0;border-radius:0}
.feed>li:not(:last-child):before{content:"";position:absolute;left:9px;top:17px;bottom:-2px;width:1.5px;background:var(--border)}
.milestone-dot{width:20px;height:20px;border-radius:50%;border:1.5px solid var(--text);background:var(--surface);color:var(--surface);display:grid;place-items:center;align-self:start;position:relative;z-index:1;box-sizing:border-box}.milestone-dot.done{background:var(--text);border-color:var(--text)}.milestone-dot.waiting{border-color:var(--warn,#a16d18)}
.milestone-content{min-width:0;text-align:left;color:var(--text);display:grid;gap:3px;padding:0;background:transparent;border:0;border-radius:0;white-space:normal;line-height:1.4;justify-items:start;justify-content:start;overflow-wrap:anywhere}
.milestone-link{cursor:pointer;width:100%;margin:0;min-height:44px}.milestone-link:hover .milestone-title{text-decoration:underline;text-underline-offset:3px}.milestone-title{display:flex;align-items:center;gap:5px;min-width:0;max-width:100%;font-size:15px;font-weight:520;line-height:1.4;white-space:normal}.milestone-title>span{min-width:0;overflow-wrap:anywhere}.milestone-title svg{flex:none;color:var(--muted)}
.milestone-content h3{font-size:15px;font-weight:520;line-height:1.4;margin:0}.milestone-preview{font-size:13px;line-height:1.45;color:var(--muted);white-space:normal;overflow-wrap:anywhere;display:block;max-width:100%}.intent-context{font-size:11px;color:var(--muted)}.milestone-content time{font-size:12px;color:var(--muted)}.recent-result .milestone-title{font-weight:550}
.empty{color:var(--muted);font-size:14px;margin:16px;line-height:1.5}.small-state{font-size:12px;margin:2px 0 10px}.original-link,.earlier,.more{margin:2px 0;color:var(--muted);font-size:13px;border:0;background:transparent;display:inline-flex;align-items:center;gap:4px;min-height:44px}.more{margin:6px var(--matter-gutter)}
.overview-progress{padding:12px 0;border-bottom:1px solid var(--border-light,var(--border))}.section-head{display:flex;align-items:center;justify-content:space-between;gap:8px}.section-head .timeline-heading{font-size:14px;line-height:1.45;font-weight:600;margin:0}.section-action{min-height:36px;border:0;background:none;color:var(--text-2);font-size:13px;display:inline-flex;align-items:center;gap:3px}

.personal-requests{border-inline-start:2px solid var(--warn-border);margin:9px 0 1px;padding:3px 0 3px 10px}
.personal-requests :deep(.assist-card.compact){border:0;background:none;padding:0;box-shadow:none}


.opened,.archive{display:grid;gap:10px;min-width:0;padding-top:12px}.opened h3,.archive h3{font-size:18px;margin:0;line-height:1.45}.opened small,.archive small,.archive time{font-size:13px;color:var(--muted)}.opened>a,.opened>button,.archive>button{justify-self:start}.detail-nav .return-record{position:relative}.timeline-back-label{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}.opened-entry-meta{display:flex;align-items:center;gap:2px 8px;flex-wrap:wrap;min-width:0;max-width:100%}.opened-entry-meta>small{min-width:0;overflow-wrap:anywhere}.detail-summary{border-bottom:1px solid var(--border);padding:0 0 10px}.detail-summary p{white-space:pre-wrap;margin:4px 0}.matter-citation{color:var(--accent-text);border:0;background:transparent;font-size:13px;padding:4px 0}
.opened-publication-heading{display:flex;align-items:center;flex-wrap:wrap;gap:4px 12px;min-width:0;border-bottom:1px solid var(--border);padding-bottom:8px}
.opened-publication-copy{flex:1 1 auto;min-width:min(10rem,100%);max-width:100%;overflow-wrap:anywhere}
.opened-publication-copy .opened-entry-meta{contain:inline-size}
.archive ol{list-style:none;margin:.4rem 0;padding:0}.archive li{display:flex;align-items:start;gap:8px;min-width:0;flex-wrap:wrap;border-bottom:1px solid var(--border);padding:12px 0}.archive li>div{min-width:0;flex:1}.archive li strong{display:block;font-size:15px}.archive li button{white-space:normal;text-align:left;overflow-wrap:anywhere}
.matter-reply-footer{flex:none;overflow:auto;scrollbar-width:thin;scrollbar-gutter:stable;background:var(--surface);border-top:1px solid var(--border);padding:6px var(--matter-gutter) max(6px,env(safe-area-inset-bottom));min-width:0}.reply-section,.reply-notice{max-width:calc(var(--matter-content-width) - 2 * var(--matter-gutter));margin:0 auto}.matter-reply{display:flex;align-items:flex-end;gap:8px;border:1px solid var(--border);background:var(--bg);border-radius:24px;min-width:0;padding:0 2px 0 12px}.matter-reply textarea{border:0;border-radius:0;background:transparent;padding:11px 0;min-width:0;flex:1;resize:none;color:var(--text);min-height:44px;max-height:130px;font-size:15px;line-height:1.4}.matter-reply button{width:44px;height:44px;flex:none;border-radius:50%;display:grid;place-items:center;background:var(--text);color:var(--surface);border:0;padding:0}.matter-reply button:disabled{opacity:.35}.reply-status,.reply-notice{font-size:12px;color:var(--muted);padding:3px 0;line-height:1.5}.reply-status button,.reply-notice button{font-size:12px;color:var(--accent-text);border:0;background:none;min-height:44px;padding:2px 4px}
.matter-workspace[data-wide="true"]{--matter-gutter:24px}
.matter-workspace[data-wide="true"] .matter-grid{display:grid;grid-template-columns:clamp(260px,27%,300px) minmax(0,1fr)}
.matter-workspace[data-wide="true"] .matter-directory{border-right:1px solid var(--border);display:block}
.matter-workspace[data-wide="true"] .directory-heading{min-height:50px;padding-inline:14px}
.matter-workspace[data-wide="true"] .matter-directory-item{padding:10px 14px}
.matter-workspace[data-wide="true"] .detail-column{padding-top:14px}
.matter-workspace[data-wide="true"] .detail-column.secondary-reading{max-width:920px}
.matter-workspace[data-wide="true"] .detail-nav{grid-template-columns:34px minmax(0,1fr) 44px;gap:10px}
.matter-workspace[data-wide="true"] .detail-nav[data-opened="true"]{grid-template-columns:44px minmax(0,1fr) 44px;gap:7px}
.matter-workspace[data-wide="true"] .matter-heading h2{font-size:18px}
.matter-workspace[data-wide="true"] .headline-summary{font-size:14px}
.matter-workspace[data-wide="true"] .timeline-heading{margin:15px 0 12px}
.matter-workspace[data-wide="true"] .feed>li{column-gap:11px;padding-bottom:14px}
.matter-workspace[data-wide="true"] .milestone-preview{font-size:13px}
/* On phones the status is already spelled out below the title. Reclaim
   the decorative icon's column rather than wrapping the new follow action
   into a third row. Keep the original label and a full touch target. */
@media(max-width:480px){
 .matter-workspace[data-wide="false"]:not([data-side-panel="true"]) .detail-nav{grid-template-columns:44px minmax(0,1fr) 44px;gap:6px}
 .matter-workspace[data-wide="false"]:not([data-side-panel="true"]) .matter-symbol{display:none}
 .matter-workspace[data-wide="false"]:not([data-side-panel="true"]) .matter-heading{gap:3px 5px}
 .matter-workspace[data-wide="false"]:not([data-side-panel="true"]) .personal-requests .special-decision{min-height:44px}
}
/* Compact desktop right pane keeps the existing authorized matter
   navigation and the same single-column controls at an actual small width. */
.matter-workspace[data-side-panel="true"][data-wide="false"] .detail-nav{grid-template-columns:40px 32px minmax(0,1fr) 40px 40px;gap:5px}
.matter-workspace[data-side-panel="true"][data-wide="false"] .detail-nav .circle-control{width:40px}

.timeline-toolbar{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 0 4px}
.timeline-toolbar .timeline-heading{margin:0;font-size:14px;font-weight:600;line-height:1.4}
.unified-timeline{margin:0;gap:0}
.unified-timeline>li{padding:7px 0;grid-template-columns:20px minmax(0,1fr);column-gap:9px}
.unified-timeline>li:not(:last-child):before{left:9.5px;width:1px;top:12px;bottom:-18px}
.unified-timeline .milestone-dot{width:20px;height:20px;border:1px solid var(--border-strong);margin:0;background:var(--surface);color:var(--muted)}
.unified-timeline .milestone-dot.done{color:var(--ok);background:var(--ok-soft);border-color:color-mix(in srgb,var(--ok) 30%,var(--border))}
.unified-timeline .milestone-dot.working{color:var(--accent-text);background:var(--accent-soft)}.unified-timeline .milestone-dot.waiting{color:var(--warn);background:var(--warn-soft)}.unified-timeline .milestone-dot.failed{color:var(--danger);background:var(--danger-soft,var(--surface-2))}
.dot-core{width:5px;height:5px;border-radius:50%;background:currentColor}
.unified-timeline .milestone-content{min-width:0;gap:3px;justify-items:stretch;justify-content:stretch}
.unified-timeline .milestone-link{position:relative;display:grid;border:0;background:none;border-radius:6px;text-align:start;padding:2px 0;gap:4px;width:100%;min-height:32px;color:var(--text);justify-content:stretch;justify-items:stretch;align-items:start;grid-template-columns:minmax(0,1fr);white-space:normal}
.unified-timeline .milestone-link:before{content:"";position:absolute;inset:-12px 0 0}
.unified-timeline .milestone-title{font-size:14px;font-weight:500;line-height:1.45}.unified-timeline .milestone-title>span{flex:1}
.unified-timeline .milestone-preview{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:13px;color:var(--text-2);line-height:1.45;overflow-wrap:anywhere}
.unified-timeline .timeline-date{position:relative;grid-column:1/-1;background:var(--surface);font-size:12px;font-weight:550;color:var(--text-2);padding:6px 0 10px}
.event-label{display:flex;align-items:baseline;min-height:20px;gap:3px 9px;flex-wrap:wrap;min-width:0;font-size:12px;color:var(--muted);line-height:20px}
.event-label time{white-space:nowrap;font-variant-numeric:tabular-nums}
.event-label strong{color:var(--text-2);font-weight:500}
.unified-timeline [data-kind=intent] .event-label strong{color:var(--accent-text)}
.unified-timeline [data-kind=intent] .milestone-dot{color:var(--accent-text);background:var(--accent-soft);border-color:var(--border)}
.unified-timeline [data-kind=decision] .event-label strong{color:var(--warn)}
.unified-timeline [data-kind=clarification] .milestone-dot{color:var(--text-2);background:var(--surface-2);border-color:var(--border)}
.unified-timeline .milestone-title>span{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.unified-timeline [data-kind=revision] .milestone-title{font-size:13px;color:var(--text-2)}
.event-task-title{font-size:12px;color:var(--muted);overflow-wrap:anywhere}
.completion-label{color:var(--muted);font-weight:500}.completion-label.done{color:var(--ok)}.completion-label.failed{color:var(--danger)}.completion-label.waiting{color:var(--warn)}
.unified-timeline .timeline-activity{grid-template-columns:minmax(0,1fr) 13px;padding:2px 0;border:0;background:none;min-height:44px}
.unified-timeline .timeline-activity :deep(.chain-status-icon){display:none}
.unified-timeline .timeline-activity :deep(.chain-item-content){gap:4px}.unified-timeline .timeline-activity :deep(.title){font-size:14px}
.event-actions{display:flex;flex-wrap:wrap;align-items:center;gap:0 14px;min-width:0}
.unified-timeline .event-record{justify-content:flex-start;min-height:36px;color:var(--accent-text);padding:2px 0;display:inline-flex}
@media(max-width:480px){.event-actions{gap:0 12px}.unified-timeline .event-record{min-height:44px}}
.unified-timeline .personal-requests{margin:4px 0 0;padding:5px 0 5px 9px;border-inline-start:2px solid var(--warn-border)}

.historical-question,.historical-task-title{white-space:pre-wrap;overflow-wrap:anywhere;margin:.25rem 0;color:var(--text-2);line-height:1.55;font-size:13px}.decision-answer{color:var(--text)}
.historical-question.decision-markdown{white-space:normal;min-width:0;max-width:100%;width:100%}
</style>
