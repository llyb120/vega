import { isEnded, taskDisplayStatus, taskLabel, needsAttention, isRunningTask, isScheduleTemplate } from "./task-status.js";

const clean = value => typeof value === "string" ? value.trim() : "";
const at = value => Number.isFinite(value) && value > 0 && Number.isFinite(new Date(value).getTime()) ? value : 0;
const FIELDS = ["goal","acceptance","constraints","assumptions","counterexample","finding","preview"];
const short = (value, max=320) => {
  const raw=clean(value), text=raw.slice(0,2048).replace(/\s+/g," ");
  const chars=Array.from(text);return chars.length>max?chars.slice(0,max).join("")+"…":raw.length>2048?text+"…":text;
};

/** Use only current authorized task-list identities. A missing matterId is
 * always a singleton legacy task, even when a title or execution chain matches.
 * The server's matter title is fetched only for the chosen anchor. */
export function matterChoices(employeeId, tasks) {
  if(!employeeId || !Array.isArray(tasks))return [];
  const rows=new Map();
  for(const t of tasks){
    if(!t||typeof t.id!=="string"||!t.id||t.employeeId&&t.employeeId!==employeeId)continue;
    if(!rows.has(t.id))rows.set(t.id,t);
  }
  const groups=new Map();
  for(const task of rows.values()){
    // employee.tasks contains ALL active tasks. Never revive an off-list focused
    // detail (it may have been closed, deleted, or is no longer visible).
    if(isEnded(task.status)||task.status==="deleted"||isScheduleTemplate(task))continue;
    const id=clean(task.matterId),key=id?"matter:"+id:"task:"+task.id;
    const order=at(task.createdAt),title=short(clean(task.title)||clean(task.text),80)||"未命名任务";
    const current=groups.get(key);
    // Selector metadata is only visible task-list data, not a computed matter intent.
    const member={id:task.id,title,order,attention:needsAttention(task),running:isRunningTask(task),stamp:[
      task.id,task.revision||0,task.requirementHistory?.at(-1)?.version||0,
      task.requirementHistory?.at(-1)?.revision||0,task.status||"",task.finishedAt||0,
      Array.isArray(task.progress)?task.progress.at(-1)?.at||0:task.progress?.at||0,
    ]};
    if(current)current.members.push(member);
    else groups.set(key,{key,matterId:id||null,legacy:!id,members:[member]});
  }
  return [...groups.values()].map(group=>{
    const members=group.members.sort((a,b)=>b.order-a.order||a.id.localeCompare(b.id));
    return {...group,anchor:members[0].id,title:members[0].title,
      order:members[0].order,attention:members.some(m=>m.attention),running:members.some(m=>m.running),
      signature:JSON.stringify([...members].sort((a,b)=>a.id.localeCompare(b.id)).map(m=>m.stamp))};
  }).sort((a,b)=>Number(b.attention)-Number(a.attention)||Number(b.running)-Number(a.running)||b.order-a.order||a.key.localeCompare(b.key));
}

/** Strictly bind the returned page to the selected authenticated Bot/anchor
 * and its actual identity. Reject the entire unexpected or stale projection;
 * never join a different matter, even if a malicious row has a matching title. */
export function matterResponse(employeeId, choice, anchor, value, previousCursor) {
  if(!employeeId||!choice?.members.some(m=>m.id===anchor)||!value||typeof value.registered!=="boolean"||
    !Array.isArray(value.tasks)||value.tasks.length>50||typeof value.hasMore!=="boolean")throw Error("事项信息已变化，请刷新后查看。");
  const expected=choice.matterId||null;
  if(value.view!=="active"||value.registered!==!!expected||value.matterId!==expected||
    value.hasMore&&(!clean(value.nextBefore)||value.nextBefore===previousCursor)||
    !value.hasMore&&!!value.nextBefore)throw Error("事项信息已变化，请刷新后查看。");
  const seen=new Set();
  for(const task of value.tasks){
    if(!task||typeof task.id!=="string"||!task.id||task.employeeId!==employeeId||
      (task.matterId||null)!==expected||seen.has(task.id)||isEnded(task.status)||task.status==="deleted")throw Error("事项信息已变化，请刷新后查看。");
    seen.add(task.id);
  }
  if(!expected&&(previousCursor||value.hasMore||value.tasks.length>1||(value.tasks.length===1&&value.tasks[0].id!==anchor)))
    throw Error("历史事项记录已变化，请刷新后查看。");
  return {key:choice.key,employeeId,matterId:expected,legacy:!expected,
    title:expected?clean(value.title)||"未命名事项":short(value.tasks[0]?.title)||"未归属任务",
    createdAt:at(value.createdAt),tasks:value.tasks,hasMore:value.hasMore,nextBefore:value.nextBefore||null};
}

export function mergeMatterPages(current, next) {
  if(!current||current.key!==next.key||current.employeeId!==next.employeeId||
      current.matterId!==next.matterId||current.title!==next.title)throw Error("事项信息已变化，请刷新后查看。");
  // Prefer the latest returned row if the same task appears across a concurrent page
  // boundary. Never append duplicate event histories or cross-matter tasks.
  const tasks=[...new Map([...current.tasks,...next.tasks].map(t=>[t.id,t])).values()];
  return {...next,tasks};
}

const validVersion = v => !!(v&&Number.isSafeInteger(v.version)&&v.version>0&&Number.isSafeInteger(v.revision)&&v.revision>=0&&at(v.at));
function versionRecords(task){
  return (Array.isArray(task.requirementHistory)?task.requirementHistory:[]).filter(validVersion);
}
function fields(version){return Object.fromEntries(FIELDS.map(key=>[key,clean(version?.[key])]).filter(([,value])=>value));}

/** Current means the latest complete version for this task's host revision.
 * No task version number is compared against another task's version number.
 * Only exactly identical saved interpretations may share a display card. */
export function matterIntentState(matter){
  const tasks=matter?.tasks||[], cards=new Map(),pending=[],events=[];
  const add=(event)=>{if(at(event.at))events.push(event);};
  for(const task of tasks){
    const title=clean(task.title)||"未命名任务", enabled=task.requirementAlignment!==false, versions=enabled?versionRecords(task):[];
    const lastVisible=versions.at(-1);
    // A null/absent pointer is authoritative: never promote an old visible
    // version merely because the actual latest could not be projected.
    const latest=lastVisible&&lastVisible.version===task.currentIntentVersion?lastVisible:undefined;
    const currentQuestion=latest&&latest.revision===(task.revision||0)?clean(latest.question):"";
    const current=latest&&latest.revision===(task.revision||0)&&!currentQuestion?latest:undefined;
    const currentFields=current&&fields(current);
    if(currentFields?.goal&&currentFields?.acceptance&&currentFields?.counterexample){
      const key=JSON.stringify(currentFields), existing=cards.get(key);
      const source={id:task.id,title,version:current.version,at:current.at};
      if(existing)existing.sources.push(source);else cards.set(key,{...currentFields,key:task.id+":"+current.version,sources:[source]});
    }else pending.push({id:task.id,title,status:taskLabel(task),actionable:enabled&&!isEnded(task),reason:!enabled?"需求对齐已关闭，未展示意图记录":currentQuestion?"待确认":versions.length?"最新意图尚未完整记录":"尚无已记录意图",question:currentQuestion});
    add({id:task.id+":created",taskId:task.id,title,kind:"任务创建",tone:"neutral",at:task.createdAt,text:""});
    for(const version of versions){
      const key=task.id+":intent:"+version.version+":"+version.revision;
      add({id:key,taskId:task.id,title,kind:version===current?"当前意图":version===latest&&currentQuestion?"待确认意图":"历史意图",tone:version===current?"info":"neutral",at:version.at,text:short(version.change||version.goal||version.question),version:version.version});
    }
    const progress=Array.isArray(task.progress)?task.progress.at(-1):task.progress;
    if(progress&&clean(progress.text))add({id:task.id+":progress",taskId:task.id,title,kind:"最新进展",tone:"info",at:progress.at,text:short(progress.text)});
    if(isEnded(task)&&at(task.finishedAt)){
      const done=taskDisplayStatus(task)==="done", partial=done&&task.partial===true, unknown=done&&typeof task.partial!=="boolean";
      add({id:task.id+":result",taskId:task.id,title,kind:partial?"部分交付":unknown?"已结束":taskLabel(task),
        tone:partial?"warn":done&&!unknown?"ok":taskDisplayStatus(task)==="failed"?"danger":"neutral",
        at:task.finishedAt,text:short(task.summary)+(task.summaryTruncated?"（摘要节选）":"")});
    }
  }
  return {cards:[...cards.values()],pending,events:events.sort((a,b)=>b.at-a.at||a.id.localeCompare(b.id)),running:tasks.filter(isRunningTask).length,attention:tasks.filter(needsAttention).length,ended:tasks.filter(isEnded).length,total:tasks.length};
}
