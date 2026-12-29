import type {Store,Session} from "./store";
import type {Auth,User} from "./auth";
import {HistoryCatalog} from "./historical-matters";
import {matterExecutionTargets} from "./matter-execution-records";

// Only host browser paths capable of producing a capture, including retired tool names.
const captureTools=["browser_view","browser_act","browser_tabs","browser_eval","browser_download","chrome_screenshot","chrome_navigate","chrome_act","chrome_tab_control",
 "chrome_inspect","chrome_tabs","chrome_evaluate","chrome_run"];
const ID=/^[\w-]{1,128}$/;
const NAME=/^([a-f\d]{32}(?:-\d+)?)(?:-som)?\.(webp|png|jpe?g)$/i;
export const privateCapturePath=(p:string[])=>p.length===4&&p[0]==="employees"&&NAME.test(p[3]);
const PAGE=12;
type Position={session:string;seq:number;slot:number};
const key=(p:Position)=>[p.session,p.seq,p.slot].join(":");
export function shotPosition(k:string):Position|undefined{
 const m=/^([\w-]{1,128}):([1-9]\d{0,14}):(0|[1-9]\d{0,6})$/.exec(k);
 return m?{session:m[1],seq:Number(m[2]),slot:Number(m[3])}:undefined;
}
type Found={type:"page";matter:string;task:string;images:(Position&{key:string;at?:number;kind:string})[];before?:string}|{type:"file";file:string;parts:string[]};
/** This is a private transcript projection, not a publication index. No model,
 * write, directory enumeration, frozen prompt, tool text or inline bytes. */
export async function matterBrowserShots(store:Store,auth:Auth,user:User,
 scope:{employee:string;task:string;anchor:string},options:{image?:string;before?:string}={}):Promise<Found|undefined>{
 const {employee,task,anchor}=scope;
 const sqlite=store.db.dialect==="sqlite",val=(data:string,field:string)=>sqlite?`json_extract(${data},'$.${field}')`:`JSON_UNQUOTE(JSON_EXTRACT(${data},'$.${field}'))`;
 if(![task,employee,anchor].every(v=>ID.test(v)))return;
 const owner=employee==="default"?(await store.get<any>("employee",{})).ownerId:(await store.object<any>("employee",employee))?.ownerId;
 if(!owner||owner!==user.id||user.disabled)return;
 // Joining a shared Bot grants access to publications, not raw screenshots.
 const catalog=new HistoryCatalog(store,{employee,owner,user:user.id,mine:true});
 const matter=await catalog.activity(anchor,undefined,task);
 if(!matter||!matter.records.some(s=>s.task===task))return;
 const roots=await matterExecutionTargets(store,auth,user,employee,matter.records.filter(s=>s.task===task));
 const pos=shotPosition(options.image||options.before||"");
 if((options.image||options.before)&&!pos)return;
 const relevant=options.image&&pos?[...new Set([pos.session,...roots.map(r=>r.session)])]:[];
 const sqliteRow=(n:string)=>val("s.data",n);
 const fields=["id","employeeId","taskId","ownerId","phaseRole","phaseParent","stageSource","groupId","taskGroupId","botUserId","agentChild"];
 const runsType=sqlite?"json_type(s.data,'$.phaseRuns')":"JSON_TYPE(JSON_EXTRACT(s.data,'$.phaseRuns'))";
 const runsLength=sqlite?"json_array_length(s.data,'$.phaseRuns')":"JSON_LENGTH(JSON_EXTRACT(s.data,'$.phaseRuns'))";
 // Only request compact source metadata, not phase run prompts or bodies.
 const legacyFormat=`CASE WHEN ${runsType} IS NULL OR (LOWER(${runsType})='array' AND ${runsLength}=0) THEN 1 ELSE 0 END`;
 const candidates=await store.all("SELECT s.id AS row_id,s.employee AS row_employee,s.owner AS row_owner,s.source AS row_source,"+legacyFormat+" AS legacy_format,"+fields.map(f=>sqliteRow(f)+" AS "+f).join(",")+
   " FROM sessions s WHERE s.task=? AND NOT EXISTS (SELECT 1 FROM objects cut WHERE cut.kind='retired-session-context' AND cut.id=s.id)"+(relevant.length?" AND s.id IN ("+relevant.map(()=>"?").join(",")+")":""),task,...relevant);
 type SourceSession=Session&{row_owner:string|null,row_source:string|null,legacy_format:number|string};
 const valid=new Map<string,SourceSession>();for(const row of candidates){
   if(row.row_id===row.id&&(!row.row_employee||row.row_employee===employee)&&(!row.row_owner||row.row_owner===owner)&&ID.test(row.id)&&row.taskId===task&&(!row.employeeId||row.employeeId===employee)&&!row.groupId&&!row.taskGroupId&&!row.botUserId&&!row.agentChild&&
       (!row.ownerId||row.ownerId===owner))valid.set(row.id,row as SourceSession);
 }
 // A retained child may accidentally occur in previousSessions: it is not a root.
 const rootsById=new Map(roots.filter(r=>{
   const s=valid.get(r.session);
   return s&&s.phaseRole==null&&s.phaseParent==null&&s.stageSource==null&&s.row_source==null;
 }).map(r=>[r.session,r.kind]));
 const sources=new Map<string,string>(rootsById);
 for(const s of valid.values()){
   const parent=s.phaseParent&&rootsById.has(s.phaseParent)?valid.get(s.phaseParent):undefined;
   if(!parent||s.id===parent.id||!["browser_agent","ui_polish_agent"].includes(s.phaseRole||"")||
       s.employeeId!==employee||s.ownerId!==owner||s.employeeId!==parent.employeeId||s.ownerId!==parent.ownerId)continue;
   // Match the host frame-evidence lineage rule. A modern expert writes both parent
   // fields. Permit only the documented pre-phaseRuns, private phaseParent-only
   // format when both durable source fields are absent. An indexed contradiction
   // is never repaired by the title or the file URL.
   const indexedSourceMatches=s.row_source==null||s.row_source===parent.id;
   const exactSource=s.stageSource===parent.id&&indexedSourceMatches;
   const historicalSource=s.stageSource==null&&s.row_source==null&&Number(s.legacy_format)===1;
   if((exactSource||historicalSource)&&await auth.canRead(user,s))sources.set(s.id,s.phaseRole!);
 }
 // Require the real phase grant too, even if the root happens to be visible.
 if(options.image&&(!pos||!sources.has(pos.session)))return;
 const page:Found={type:"page",matter:matter.id,task,images:[]};
 // Strict host image attachments only. Never parse text that imitates a tool or promote user uploads.
 // msg primary key (session,seq) bounds each query. At most 12 image locations are returned;
 // page startup, matter updates and the model's hot path never run this projection.
 if(!sources.size)return options.image?undefined:page;
 const join=sqlite?"json_each(m.data,'$.images') im":"JSON_TABLE(m.data,'$.images[*]' COLUMNS(ord FOR ORDINALITY, url VARCHAR(1000) PATH '$.url' NULL ON EMPTY NULL ON ERROR)) im";
 const slot=sqlite?"CAST(im.key AS INTEGER)":"im.ord-1",url=sqlite?"CASE WHEN im.type='object' THEN json_extract(im.value,'$.url') END":"im.url";
 const filter=["role","name","error","historicalRead","privateResultRef","retiredContextReceipt"].map(f=>val("m.data",f));
 const [role,name,error,hist,priv,retired]=filter;
 const extra=options.image?` AND m.session=? AND m.seq=? AND ${slot}=?`:pos?` AND (m.session>? OR (m.session=? AND (m.seq<? OR (m.seq=? AND ${slot}>?))))`:"";
 const args:unknown[]=[...sources.keys(),...captureTools,...(!pos?[]:options.image?[pos.session,pos.seq,pos.slot]:[pos.session,pos.session,pos.seq,pos.seq,pos.slot])];
 const rows=await store.all(`SELECT m.session,m.seq,${slot} AS slot,${val("m.data","at")} AS at,${url} AS url
   FROM messages m CROSS JOIN ${join} WHERE m.session IN (${[...sources].map(()=>"?").join(",")}) AND ${role}='tool' AND ${name} IN (${captureTools.map(()=>"?").join(",")})
   AND COALESCE(${error},'0') NOT IN ('true','1',1) AND COALESCE(${hist},'0') NOT IN ('true','1',1) AND ${priv} IS NULL AND COALESCE(${retired},'0') NOT IN ('true','1',1)
   AND ${url} IS NOT NULL ${extra} ORDER BY m.session,m.seq DESC,${slot} LIMIT ${options.image?1:PAGE+1}`,...args);
 const window=rows.slice(0,PAGE);
 for(const row of window){
   if(typeof row.url!=="string")continue;
   const prefix="/api/files/employees/"+encodeURIComponent(employee)+"/"+encodeURIComponent(task)+"/";
   if(!row.url.startsWith(prefix))continue;
   const capture=NAME.exec(row.url.slice(prefix.length));if(!capture)continue;
   // Chromium stores the exact clean capture next to its model-only overlays.
   // If the clean bytes are gone, fail rather than guessing another screenshot.
   const location=store.files.fromHttpParts(["employees",employee,task,capture[1]+"."+capture[2]]);
   if(options.image)return await auth.canFile(user,location.parts)?{type:"file",file:location.file,parts:location.parts}:undefined;
   const p={session:String(row.session),seq:Number(row.seq),slot:Number(row.slot)};
   page.images.push({...p,key:key(p),kind:sources.get(p.session)!,...(Number(row.at)>0?{at:Number(row.at)}:{})});
 }
 if(options.image)return;
 if(rows.length>PAGE){const last=window.at(-1)!;page.before=key({session:last.session,seq:Number(last.seq),slot:Number(last.slot)});}
 return page;
}
