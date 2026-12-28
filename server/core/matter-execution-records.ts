import type { Auth, User } from "./auth";
import type { Store } from "./store";

type Source = { task:string; title:string; at?:number };
type Kind = "work"|"computer"|"previous";
export interface ExecutionTarget { task:string; session:string; kind:Kind; title:string; at?:number }

// Called only after HistoryCatalog verified each source belongs to this exact
// accessible matter. A readable task or report is NOT a grant to its transcript.
export async function matterExecutionTargets(store:Store,auth:Auth,user:User,employee:string,sources:Source[]){
  const links:{source:Source;id:string;kind:Kind}[]=[];
  for(const source of sources){
    const row=await store.employeeTask(source.task);
    if(!row||row.employee!==employee||row.task.id!==source.task||(row.task.employeeId&&row.task.employeeId!==employee))continue;
    const t=row.task, seen=new Set<string>();
    const add=(id:unknown,kind:Kind)=>{
      if(typeof id==="string"&&id&&!seen.has(id)){seen.add(id);links.push({source,id,kind});}
    };
    add(t.workSession,"work");add(t.computerSession,"computer");add(t.legacyWorkSession,"previous");
    if(Array.isArray(t.previousSessions))for(const id of t.previousSessions)add(id,"previous");
  }
  const available=await store.sessionsByIds(links.map(x=>x.id)),records:ExecutionTarget[]=[];
  for(const {source,id,kind} of links){
    const s=available.get(id);
    if(!s||s.id!==id||s.taskId!==source.task||(s.employeeId&&s.employeeId!==employee)||s.botUserId||s.phaseRole||("agentChild" in s&&s.agentChild))continue;
    if(await auth.canRead(user,s))records.push({task:source.task,title:source.title,at:s.createdAt||source.at,session:id,kind});
  }
  return records;
}
