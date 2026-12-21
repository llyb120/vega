import { createHmac, timingSafeEqual } from "node:crypto";
import type { User } from "./auth";
import type { Task } from "./employee";
import type { Engine } from "./engine";
import {type ExternalMcpRecord} from "./external-mcp";
import {effectiveNovaGrant, ensure, explicitNovaGrant} from "./nova-git";
import type { Obj } from "./util";

const statuses = new Set(["all","paused","queued","running","recovering","deferred","waiting","approval","stopped",
  "done","failed","cancelled","sealed"]);
type Source = {type:"employee"|"group"; id:string; name:string};
type Row = { seq:number; created:number; id:string; employee:string; group_id?:string|null; status?:string; data:string };
type Position = [number, number];

export const novaGroupCatalogKind = (configId:string,groupId:string) => "nova-group-catalog:"+configId+":"+groupId;
export const novaReasons = {
  group_unsupported:"群聊任务可查看；群聊工作区补丁不能接回",
  group_ambiguous:"此仓库在群内有多个可用验证者，无法自动决定由谁执行",
  group_no_executor:"群内没有你可管理且已绑定该仓库的验证者",
  not_manageable:"当前连接没有对应的发送或接回权限",
  workspace_unavailable:"没有找到匹配且归属明确的 Git 仓库；请先在现有 Bot 工作区准备该仓库",
  task_running:"任务正在写入、等待审批或仍有后台操作",
  task_ineligible:"仅支持未封存、停在安全节点的个人 Git 任务",
  needs_preview:"预览时检查 Git 仓库和候选变更",
} as const;
const failure = (reasonCode:keyof typeof novaReasons) => ({reasonCode, reason:novaReasons[reasonCode]});
export function safeNovaLabel(value: unknown, max=120) {
  return String(value || "").split(/\r?\n/,1)[0]
    .replace(/(?:https?:\/\/)[^\s/]+@/gi,"[凭据已隐藏]@")
    .replace(/(?:^|[\s"'(=：:\x60\[])(?:file:\/\/|[A-Za-z]:[\\/]|\\\\|\/(?!\/))[^\s，。"'、)]+/g," [路径已隐藏]")
    .replace(/(?:Bearer\s+|(?:token|password|secret)\s*[:=]\s*)[^\s]+|(?:vmcp_|gh[pousr]_|sk-)[\w-]{10,}/gi,"[凭据已隐藏]")
    .trim().slice(0,max);
}
const normalized = (s:string) => s.normalize("NFKC").toLocaleLowerCase();
function cursorKey(record:ExternalMcpRecord, query:string, status:string) {
  return JSON.stringify(["nova-catalog-v1",record.id,record.ownerId,query,status]);
}
function signature(record:ExternalMcpRecord, scope:string, body:string) {
  return createHmac("sha256",record.tokenHash!).update(scope+"\n"+body).digest();
}
function encode(record:ExternalMcpRecord,scope:string,pos:Position) {
  const body=Buffer.from(JSON.stringify(pos)).toString("base64url");
  return body+"."+signature(record,scope,body).toString("base64url");
}
function decode(record:ExternalMcpRecord,scope:string,cursor: unknown):Position|undefined {
  if (!cursor) return;
  ensure(typeof cursor==="string" && /^[a-zA-Z0-9_-]{2,100}\.[a-zA-Z0-9_-]{43}$/.test(cursor), "任务列表游标无效");
  const [body,mac]=cursor.split("."), proof=Buffer.from(mac,"base64url");
  ensure(proof.length===32 && timingSafeEqual(proof,signature(record,scope,body)), "任务列表已变化，请重新搜索");
  const loc:unknown=JSON.parse(Buffer.from(body,"base64url").toString());
  ensure(Array.isArray(loc) && loc.length===2 && loc.every(n=>Number.isSafeInteger(n) && n>=0), "任务列表游标无效");
  return loc as Position;
}
async function novaSources(engine:Engine,user:User,record:ExternalMcpRecord):Promise<Source[]> {
  const visible:Source[]=[];
  for (const id of record.employees) {
    const profile=id==="default" ? await engine.store.get<{id?:string;ownerId?:string;name?:string}>("employee",{}) :
      await engine.store.object<{id:string;ownerId?:string;name?:string}>("employee",id);
    if (profile?.ownerId===user.id) visible.push({type:"employee",id,name:profile.name||id});
  }
  for (const id of record.groups) {
    const group=await engine.groups.get(id);
    if (group?.users.includes(user.id)) visible.push({type:"group",id,name:group.name});
  }
  return visible;
}
export async function groupNovaExecutor(engine:Engine,user:User,record:ExternalMcpRecord,groupId:string,
  repo?:string, pinned?:string) {
  ensure(user.role!=="viewer" && record.groups.includes(groupId),"当前连接未绑定该群聊或没有发送权限");
  const group=await engine.groups.mine(user,groupId);
  const managed=group.employees.filter(e=>e.ownerId===user.id && (!pinned || e.id===pinned));
  const candidates=[];
  for(const member of managed.slice(0,25)) {
    try {
      const employee=await engine.employee.for(member.id);
      ensure(!employee.deleting && !employee.resetting && await employee.manageable(user),"验证者不可用");
      const forGroup={...record,employees:[...new Set([...record.employees,member.id])]};
      const grant=await effectiveNovaGrant(engine.store,forGroup,member.id,{repo});
      if(grant.actions.includes("read") && grant.actions.includes("verify"))
        candidates.push({group,employee,grant,member: {id:member.id,name:safeNovaLabel((await employee.profile()).name)},record:forGroup});
    } catch { /* The group can use only verified, managed members; degrade independently. */ }
  }
  ensure(candidates.length===1 && (pinned || managed.length<=25),candidates.length>1 || managed.length>25
    ? novaReasons.group_ambiguous : novaReasons.group_no_executor);
  return candidates[0];
}

export async function novaCatalog(engine:Engine,user:User,record:ExternalMcpRecord,input:Obj) {
  const query=normalized(String(input.query || "").trim()), status=String(input.status || "all");
  ensure(query.length<=128 && statuses.has(status),"搜索关键字或任务状态不正确");
  const limit=Number(input.limit ?? 30);
  ensure(Number.isInteger(limit) && limit>=1 && limit<=60,"每页任务数须为 1 至 60");
  const scope=cursorKey(record,query,status), after=decode(record,scope,input.cursor);
  return engine.store.transaction(async()=>{
    const visible=await novaSources(engine,user,record);
    const bots=new Map<string,Source>(), groups=new Map<string,Source>(), groupMembers=new Map<string,Set<string>>();
    const manageable=new Set<string>();
    for (const target of visible) {
      if (target.type==="group") {
        const group=await engine.groups.get(target.id);
        if (group?.users.includes(user.id)) {
          groups.set(target.id,target);
          groupMembers.set(target.id,new Set(group.employees.map(e=>e.id)));
        }
        continue;
      }
      try {
        const explicit=explicitNovaGrant(record,target.id);
        if (explicit && !explicit.actions.includes("read")) continue;
        bots.set(target.id,target);
        if (user.role!=="viewer" && (!explicit || explicit.actions.includes("take"))) manageable.add(target.id);
      } catch { /* A hidden or revoked Bot need not erase other results. */ }
    }
    const clauses:string[]=[], params:(string|number)[]=[];
    for (const [column,ids] of [["employee",[...bots.keys()]],["group_id",[...groups.keys()]]] as const) {
      if (!ids.length) continue;
      clauses.push("("+column+" IN ("+ids.map(()=>"?").join(",")+")"+(column==="employee"?" AND group_id IS NULL":"")+")");
      params.push(...ids);
    }
    if(groups.size) {
      const kinds=[...groups.keys()].map(id=>novaGroupCatalogKind(record.id,id));
      clauses.push("id IN (SELECT id FROM objects WHERE kind IN ("+kinds.map(()=>"?").join(",")+"))");
      params.push(...kinds);
    }
    if (!clauses.length) return {tasks:[]};
    let where="("+clauses.join(" OR ")+")";
    if (after) { where+=" AND (created < ? OR (created = ? AND seq < ?))";params.push(after[0],after[0],after[1]); }
    if (status==="paused") where+=" AND status IN ('waiting','stopped','approval')";
    else if (status!=="all") {where+=" AND status=?";params.push(status);}
    const scan=query ? 300 : 120;
    const rows=await engine.store.all("SELECT seq,created,id,employee,group_id,status,data FROM employee_tasks WHERE "+where+
      " ORDER BY created DESC,seq DESC LIMIT ?",...params,scan+1) as Row[];
    const tasks=[];
    const employees=new Map((await engine.employee.all()).map(e=>[e.employeeId,e]));
    let pos:Position|undefined, consumed=0;
    for (const row of rows.slice(0,scan)) {
      if (tasks.length===limit) break;
      consumed++;
      pos=[Number(row.created),Number(row.seq)];
      let task:Task;
      try { task=JSON.parse(row.data); } catch { continue; }
      if (!task || task.silent || task.id!==row.id) continue;
      const groupProof=task.novaVerify?.groupId ? task.novaVerify : undefined;
      const groupId=groupProof?.groupId || task.group?.groupId;
      const source=groupId ? groups.get(groupId) : bots.get(row.employee);
      if (!source || (groupId ? !groupMembers.get(groupId)?.has(row.employee) ||
        (groupProof ? groupProof.configId!==record.id || task.owner?.token!==user.id : row.group_id!==groupId) : !!row.group_id)) continue;
      const title=groupProof ? "Nova 精确版本验证" : safeNovaLabel(task.title || task.chainTitle || task.text) || "未命名任务";
      if (query && !normalized([title,task.id,safeNovaLabel(source.name),task.novaVerify?.sha||"",
        /^(?:https:\/\/|git@)/.test(task.novaVerify?.repo||"") ? task.novaVerify.repo : ""].join(" ")).includes(query)) continue;
      const emp=employees.get(row.employee);
      const reason=groupId ? failure("group_unsupported") : !manageable.has(row.employee) ? failure("not_manageable") :
        task.schedule || task.scheduleTemplateId || task.spawnedFromScheduleTemplateId || task.execution?.localAgent ||
          task.execution?.localBrowser || task.novaTaken ? failure("task_ineligible") :
        !["done","waiting","failed","stopped"].includes(task.status) || task.backgroundWait || task.pendingActionApproval ||
          task.approvedActions?.length || emp?.busy.has(task.id) || engine.handoffs.hasRunningWork(task) ? failure("task_running") : undefined;
      const proof=task.novaVerify;
      tasks.push({taskId:task.id,title,status:task.status,target:source.id,targetName:safeNovaLabel(source.name),source:source.type,
        createdAt:pos[0],canPreview:!reason,canTake:false,...(reason||failure("needs_preview")),
        ...(proof && {sha:/^[a-f0-9]{40}$/.test(proof.sha) ? proof.sha : undefined, ref:/^refs\/heads\/[a-zA-Z0-9_./-]+$/.test(proof.ref) ? proof.ref : undefined}),
        ...(proof && /^(?:https:\/\/|git@)[a-zA-Z0-9.-]+[/:][a-zA-Z0-9_./-]+$/.test(proof.repo) && {repo:proof.repo}),
        ...(!groupId && task.summary && {summary:safeNovaLabel(task.summary,300)}),
      });
    }
    return {tasks,...(pos && consumed<rows.length && {nextCursor:encode(record,scope,pos)})};
  });
}

export async function novaDestinations(engine:Engine,user:User,record:ExternalMcpRecord,repo?:string) {
  const visible=await novaSources(engine,user,record), targets=[];
  for (const target of visible) {
    if (target.type==="group") {
      const entry={...target,name:safeNovaLabel(target.name)};
      if (!repo) {
        targets.push({...entry,canVerify:user.role!=="viewer",...(user.role==="viewer" && failure("not_manageable"))});
        continue;
      }
      try {
        const route=await groupNovaExecutor(engine,user,record,target.id,repo);
        targets.push({...entry,canVerify:true,executor:route.member.id,executorName:route.member.name,
          repo:route.grant.repo,checks:route.grant.checks||[]});
      } catch (e) {
        targets.push({...entry,canVerify:false,...failure(String((e as Error).message)===novaReasons.group_ambiguous
          ? "group_ambiguous":"group_no_executor")});
      }
      continue;
    }
    const entry={...target,name:safeNovaLabel(target.name)};
    try {
      const bot=await engine.employee.for(target.id);
      if (!await bot.manageable(user)) {targets.push({...entry,canVerify:false,...failure("not_manageable")});continue;}
      const explicit=explicitNovaGrant(record,target.id);
      if (explicit && !explicit.actions.includes("verify")) {targets.push({...entry,canVerify:false,...failure("not_manageable")});continue;}
      if (!repo) {targets.push({...entry,canVerify:true});continue;}
      const grant=await effectiveNovaGrant(engine.store,record,target.id,{repo});
      if (!grant.actions.includes("read") || !grant.actions.includes("verify")) {targets.push({...entry,canVerify:false,...failure("not_manageable")});continue;}
      targets.push({...entry,canVerify:true,repo:grant.repo,checks:grant.checks||[]});
    } catch {targets.push({...entry,canVerify:false,...failure("workspace_unavailable")});}
  }
  return {targets};
}
