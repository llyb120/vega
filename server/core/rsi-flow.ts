import type {Task} from "./employee";
import type {Store} from "./store";
import {assert} from "./util";

export type RsiObjective = {
  acceptance:string;
  reason:string;
  priority?:1|2|3;
  lane?:string;
  dependsOn?:string[];
};

function samePlan(t:Task|undefined, parent:Task):t is Task {
  return !!t && t.rsi?.kind==="work" && t.rsi.planId===parent.rsi?.planId &&
    t.creatorId===parent.creatorId && t.owner.token===parent.owner.token && !t.group;
}

// Edges can only point to existing work and are immutable on duplicate dispatch.
// A model cannot create cycles, attach another grant, or waive an acceptance check.
export function objectiveFor(scan:Task, tasks:Task[], spec:RsiObjective|undefined) {
  if(!spec)return;
  const {reason,acceptance,lane,priority,dependsOn}=spec;
  assert(typeof reason==="string" && reason.trim() && reason.length<=200 &&
    typeof acceptance==="string" && acceptance.trim() && acceptance.length<=400,"请说明选取依据和可核验的结果");
  assert(priority===undefined || [1,2,3].includes(priority),"优先级应为 1 到 3");
  assert(lane===undefined || typeof lane==="string" && lane.trim() && lane.length<=100,"请提供有效的互斥资源名");
  assert(dependsOn===undefined || Array.isArray(dependsOn) && dependsOn.length<=5 &&
    dependsOn.every(id=>tasks.some(t=>t.id===id && samePlan(t,scan))),"只能依赖本委托已有的工作项");
  return {reason:reason.trim(),acceptance:acceptance.trim(),priority,lane:lane?.trim(),dependsOn:dependsOn && [...new Set(dependsOn)]};
}

export const workPriority=(task:Task)=>task.rsi?.objective?.priority ?? 2;
const started=(t:Task)=>!!t.workSession || t.status==="running";
const terminal=(t:Task)=>["done","stopped","failed","cancelled","sealed","deleted"].includes(t.status);
export function accepted(t:Task) {
  const version=t.deliveryVersions?.at(-1);
  return t.status==="done" && !t.hadApprovedPartial && t.deliveryQuality!=="partial" &&
    version?.hostAcceptance?.kind==="host_checked" && ["host_checked","final","accepted"].includes(version.status);
}

// The hot scheduler snapshot omits completed rows. Fetch only referenced IDs,
// and recompute inside the claim transaction rather than trusting the probe.
export async function rsiFlow(tasks:Task[],store:Store,employee:string) {
  const blocked=new Map<string,"waiting"|"failed">();
  const pending=tasks.filter(t=>t.rsi?.kind==="work" && !terminal(t) && (t.rsi.objective || t.rsi.project))
    .sort((a,b)=>Number(started(b))-Number(started(a)) || workPriority(a)-workPriority(b)
      || a.createdAt-b.createdAt || a.id.localeCompare(b.id));
  if(!pending.length)return blocked;
  const known=new Map(tasks.map(t=>[t.id,t]));
  const lanes=new Set<string>();
  for(const t of pending) {
    if(!started(t))for(const id of t.rsi!.objective?.dependsOn || []) {
      if(!known.has(id)){
        const row=await store.employeeTask(id);
        if(row?.employee===employee)known.set(id,row.task as Task);
      }
      const dep=known.get(id);
      if(!samePlan(dep,t) || terminal(dep) && !accepted(dep)){
        blocked.set(t.id,"failed");
        break;
      }
      if(!accepted(dep))blocked.set(t.id,"waiting");
    }
    if(blocked.has(t.id))continue;
    // Allocate both constraints together. A blocked waiter never reserves a
    // second resource ahead of the runnable task it depends on.
    const {project,planId,objective}=t.rsi!;
    const keys=[project && JSON.stringify([planId,"repo",project]),
      objective?.lane && JSON.stringify([planId,"lane",objective.lane])].filter((k):k is string=>!!k);
    if(keys.some(key=>lanes.has(key)))blocked.set(t.id,"waiting");
    else for(const key of keys)lanes.add(key);
  }
  return blocked;
}

export function prerequisiteResults(t:Task,tasks:Task[]){
  return (t.rsi?.objective?.dependsOn || []).map(id=>{
    const dep=tasks.find(d=>d.id===id);
    return samePlan(dep,t) && accepted(dep)
      ? {id,version:dep.deliveryVersions?.at(-1)?.id,result:String(dep.summary || dep.result || "").slice(0,400)}
      : {id,missing:true};
  });
}
