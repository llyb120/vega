import type { Auth, User } from "./auth";
import type { Store, Session } from "./store";

type Source = { task:string; title:string; at?:number };
type Kind = "work"|"computer"|"previous";
export interface ExecutionTarget { task:string; session:string; kind:Kind; title:string; at?:number }

// Called only after HistoryCatalog verified each source belongs to this exact
// accessible matter. A readable task or report is NOT a grant to its transcript.
export async function matterExecutionTargets(store:Store,auth:Auth,user:User,employee:string,sources:Source[]){
  if(!sources.length)return [];
  const fields=(names:string[])=>"JSON_OBJECT("+names.map(n=>"'"+n+"',JSON_EXTRACT(data,'$."+n+"')").join(",")+")";
  // Listing compact progress must not materialize task bodies, old reports,
  // frozen session prompts or any transcript contents just to count links.
  const ids=[...new Set(sources.map(s=>s.task))],taskRows=await store.all("SELECT id,employee,"+
    fields(["id","employeeId","workSession","legacyWorkSession","computerSession","previousSessions"])+" AS doc FROM employee_tasks WHERE employee=? AND id IN ("+ids.map(()=>"?").join(",")+")",employee,...ids);
  const tasks=new Map(taskRows.map(r=>[r.id,{employee:r.employee,task:typeof r.doc==="string"?JSON.parse(r.doc):r.doc}]));
  const links:{source:Source;id:string;kind:Kind}[]=[];
  for(const source of sources){
    const row=tasks.get(source.task);
    if(!row||row.employee!==employee||row.task.id!==source.task||(row.task.employeeId&&row.task.employeeId!==employee))continue;
    const t=row.task, seen=new Set<string>();
    const add=(id:unknown,kind:Kind)=>{
      if(typeof id==="string"&&id&&!seen.has(id)){seen.add(id);links.push({source,id,kind});}
    };
    add(t.workSession,"work");add(t.computerSession,"computer");add(t.legacyWorkSession,"previous");
    if(Array.isArray(t.previousSessions))for(const id of t.previousSessions)add(id,"previous");
  }
  const available=new Map<string,Session>(),sessionIds=[...new Set(links.map(l=>l.id))];
  for(let i=0;i<sessionIds.length;i+=200){
    const chunk=sessionIds.slice(i,i+200),rows=await store.all("SELECT id,"+
      fields(["id","employeeId","taskId","ownerId","groupId","botUserId","phaseRole","agentChild","createdAt"])+" AS doc FROM sessions WHERE id IN ("+chunk.map(()=>"?").join(",")+")",...chunk);
    for(const row of rows)available.set(row.id,typeof row.doc==="string"?JSON.parse(row.doc):row.doc);
  }
  const records:ExecutionTarget[]=[];
  for(const {source,id,kind} of links){
    const s=available.get(id);
    if(!s||s.id!==id||s.taskId!==source.task||(s.employeeId&&s.employeeId!==employee)||s.botUserId||s.phaseRole||("agentChild" in s&&s.agentChild))continue;
    if(await auth.canRead(user,s))records.push({task:source.task,title:source.title,at:s.createdAt||source.at,session:id,kind});
  }
  return records;
}
