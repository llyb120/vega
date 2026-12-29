import {createHash} from "node:crypto";
import type {Task} from "./employee";
import {parseShellSegmentsForWriteCheck} from "./shell-policy";
import type {Store,Message} from "./store";

// Resolve only repository names written by the owner. A dispatch can select
// among them, never supply a filesystem path or borrow a different grant.
function repositories(text:string){
  const urls=text.matchAll(/(?:^|[^\w.@/-])(?:https?:\/\/)?github\.com\/([a-z0-9][\w-]{0,38}\/[\w-][\w.-]{0,99})(?![\w.-])/gi);
  return [...new Set(Array.from(urls,m=>m[1].toLowerCase().replace(/\.git$/,"")))];
}
export function projectScope(plan:Task|undefined){
  if(plan?.rsi?.kind!=="plan" || plan.rsi.planId!==plan.id || plan.group)return [];
  return repositories([plan.text,plan.rsi.handoff?.context?.scopeText].join("\n"));
}
export function projectFor(plan:Task|undefined,instructions:string,coding:boolean){
  const scope=projectScope(plan), mentioned=repositories(instructions);
  if(!scope.length || mentioned.length>1)return;
  if(mentioned.length)return scope.includes(mentioned[0]) ? mentioned[0] : undefined;
  if(coding && scope.length===1)return scope[0];
}
export function projectWorkspace(plan:string,project:string){
  return "rsi-"+createHash("sha256").update(JSON.stringify([plan,project])).digest("hex").slice(0,32);
}

// Only report host-recorded outcomes, never command strings, stdout, paths or
// rejected tool calls. A scheduled scan and a planner have different tools.
function activity(rows:readonly Message[],launch:Message){
  const source=launch.callId && rows.findLast(m=>m.role==="assistant" && m.seq!<launch.seq! &&
    m.calls?.some(c=>c.id===launch.callId && c.name==="bash"));
  const command=source && source.calls?.find(c=>c.id===launch.callId)?.arguments?.command;
  if(typeof command!=="string" || command.length>8192)return;
  const labels:Record<string,string>={"ls-remote":"查询远端分支",clone:"克隆仓库",fetch:"更新远端引用",
    status:"检查工作区",log:"核对提交",diff:"比较代码变更","rev-parse":"确认基线"};
  const segments=parseShellSegmentsForWriteCheck(command);
  for(const tokens of segments || []){
    let i=0;
    while(/^\w+=/.test(tokens[i]))i++;
    if(tokens[i]==="timeout" && /^\d+[smhd]?$/.test(tokens[i+1]))i+=2;
    if(tokens[i]==="git"){
      i++;
      while(["-C","-c"].includes(tokens[i]))i+=2;
      if(Object.hasOwn(labels,tokens[i]))return labels[tokens[i]];
    }else if(["npm","pnpm","yarn","go","cargo"].includes(tokens[i])){
      const sub=tokens[i+1]==="run"?tokens[i+2]:tokens[i+1];
      if(sub==="test")return "运行测试";
      if(sub==="build")return "构建项目";
    }
  }
}

export function shellProgress(rows:readonly Message[],boundary:number){
  const fresh=rows.filter(m=>(m.seq||0)>boundary && !m.historicalRead && !m.codingGate && !m.phaseWork &&
    !m.privateResultRef && !m.retiredContextReceipt);
  for(let i=fresh.length-1;i>=0;i--){
    const m=fresh[i], r=m.commandReceipt;
    if(m.role==="user" && m.backgroundJobs?.length){
      for(const job of m.backgroundJobs){
        const launch=job.identity && fresh.findLast(row=>row.seq!<m.seq! && row.role==="tool" && row.name==="bash" &&
          row.commandReceipt?.running && row.commandReceipt.identity===job.identity && row.commandReceipt.job===job.id);
        if(launch)return {at:m.at,seq:m.seq,activity:activity(fresh,launch),command:"后台命令已返回",exit:job.exit};
      }
    }
    if(m.role==="tool" && (m.name==="bash" || m.name==="bash_poll") && r && (r.running || Number.isInteger(r.exit)))
      return {at:m.at,seq:m.seq,activity:activity(fresh,m),command:r.running?"已启动后台命令，尚未确认结果":"命令已执行",exit:r.exit};
  }
}
export async function rsiProgress(store:Store,employee:string,owner:string,anchor:Task){
  const binding=anchor.rsi;
  const owned=(t:Task)=>!t.group && t.creatorId===owner && t.owner?.token===owner && (!t.execution?.ownerId || t.execution.ownerId===owner);
  if(!owner || !binding || !owned(anchor))return;
  const row=await store.employeeTask(binding.planId);
  if(row?.employee!==employee || row.task.rsi?.kind!=="plan" || !owned(row.task))return;
  const tasks=(await store.employeeTickTasks(employee)).map(r=>JSON.parse(r.data) as Task)
    .filter(t=>t.rsi?.planId===binding.planId && t.rsi.kind==="work" && owned(t));
  const work=await Promise.all(tasks.slice(-10).map(async t=>{
    const session=t.workSession && await store.session(t.workSession).catch(()=>undefined);
    const valid=session && session.employeeId===employee && session.ownerId===owner && session.taskId===t.id &&
      session.rsiGrant===binding.planId && session.rsiWork && !session.phaseRole && !session.readOnly;
    const receipt=valid && session ? shellProgress((await store.messagePage(session.id,{limit:32})).messages,
      Math.max(t.cycleBoundarySeq||0,session.checkpointSeq||0)) : undefined;
    return {id:t.id,status:t.status,goal:(t.title||t.text).slice(0,110),receipt,remote:t.rsi?.watch?.note};
  }));
  return {plan:binding.planId,paused:!!row.task.rsi.control?.paused,work,
    guidance:"这是持续委托。巡查只负责核查派单，规划器只读，具体执行看 work。只依据工作项回执报告进展，退出码非零不代表命令被禁用。没有回执时说明尚未确认，不推断权限、成功或失败。"};
}

// Return configuration facts only. A generic relay may use the server's
// direct route first. Do not report it as an enforced GitHub proxy.
export async function githubProxyInfo(
  relay: Pick<import("./network-relay").NetworkRelay,"route"|"enabled">|undefined,
  owner:string, isolated:boolean, git:()=>Promise<{ok:boolean;stdout:string;exitCode:number}>
){
  const route=relay && owner ? await relay.route(owner,"github.com",443)
    .then(r=>r?"configured":"none").catch(()=>"blocked") : "unknown";
  const relayAvailable=!!(relay && owner && await relay.enabled(owner).catch(()=>false));
  const result=await git().catch(()=>undefined);
  const gitProxy=result?.ok ? (result.stdout.trim()?"configured":"disabled") : result?.exitCode===1?"none":"unknown";
  const environment=!isolated && !!(process.env.https_proxy||process.env.HTTPS_PROXY||process.env.all_proxy||process.env.ALL_PROXY);
  return {target:"github.com:443",route,relayAvailable,gitProxy,environment,
    note:"配置不证明连通。route=configured 表示指定中继，blocked 表示规则暂不可用。仅有备用中继不能保证走代理。需要代理而无可用配置时，不要猜端口、输出凭据或改用直连。"};
}
