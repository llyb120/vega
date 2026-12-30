import type {Message} from "./store";
import {assert} from "./util";

export type WatchRequest={pr:string;base:string;commit:string;phase:"checks"|"merge"|"deploy";workflow?:string};
export type RsiWatch=WatchRequest & {
  session:string;revision:number;tree:string;started:number;polls:number;errors:number;
  status:"pending"|"passed"|"failed"|"changed"|"unavailable";
  note:string;merge?:string;run?:number;
  history?:{phase:WatchRequest["phase"];commit:string;status:string;note:string;at:number}[];
};
const sha=/^[a-f0-9]{40}$/;
const target=/^https:\/\/github\.com\/([a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99})\/pull\/([1-9]\d{0,9})$/;

export function observedHead(rows:readonly Readonly<Message>[],after:number) {
  const fresh=(m:Readonly<Message>)=>(m.seq || 0)>after && !m.error && !m.historicalRead && !m.runtime &&
    !m.phaseWork && !m.retiredContextReceipt && !m.privateResultRef && !m.codingGate;
  const result=rows.findLast(m=>fresh(m) && m.role==="tool" && m.name==="bash" &&
    m.commandReceipt?.exit===0 && !m.commandReceipt.running && m.commandReceipt.git && !m.commandReceipt.git.pinned);
  if(!result?.callId)return;
  const source=rows.findLast(m=>m.role==="assistant" && m.seq!<result.seq! && m.calls?.some(c=>c.id===result.callId));
  if(!source || !fresh(source) || !source.calls?.some(c=>c.id===result.callId && c.name==="bash"))return;
  return result.commandReceipt?.git;
}
export function watchRequest(req:WatchRequest,scope:string,rows:readonly Readonly<Message>[],after:number,session:string,revision:number,old?:RsiWatch):RsiWatch{
  const {pr,base,commit,phase,workflow}=req;
  const match=target.exec(pr);
  assert(match && scope.toLowerCase().split(/[^a-z0-9_./-]+/).some(part=>
    [match[1].toLowerCase(),"//github.com/"+match[1].toLowerCase()].some(name=>part===name||part===name+".git"||part.startsWith(name+"/"))),
    "只支持用户原文点名的公开 GitHub 仓库。其他来源沿用原工具核实");
  assert(sha.test(commit) && /^[a-zA-Z0-9_.\/-]{1,120}$/.test(base) && ["checks","merge","deploy"].includes(phase),"请固定完整提交和目标分支");
  assert(phase==="deploy" ? workflow && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99}\.ya?ml$/.test(workflow) : !workflow,"仅部署等待须填写工作流文件名");
  const head=observedHead(rows,after);
  assert(head?.commit===commit && sha.test(head.tree),"请先在本工作会话执行 git rev-parse HEAD 核对候选版本");
  const history=old && old.revision===revision ? [...(old.history || []).slice(-4),
    {phase:old.phase,commit:old.commit,status:old.status,note:old.note,at:Date.now()}] : [];
  if(old && old.revision===revision){
    assert(old.pr===pr && old.base===base,"请沿用原 PR 和目标分支，变更范围须用户确认");
    if(old.phase==="checks" && !old.merge && phase!=="checks")
      assert(old.status==="passed" && old.commit===commit,"请先核实当前提交的检查结果");
    if(old.merge)assert(old.commit===commit && phase==="deploy","已合入的版本仅可跟进发布");
    if(old.phase==="deploy")assert(old.workflow===workflow,"请沿用原发布工作流");
  }
  return {pr,base,commit,phase,workflow,history,merge:old?.revision===revision ? old.merge : undefined,tree:head.tree,session,revision,started:Date.now(),polls:0,errors:0,
    status:"pending",note:"等待远端回执"};
}

// Public metadata only. No cookies, application credentials, redirects, model
// supplied endpoints, log text or arbitrary response strings enter the worker.
async function github(path:string,signal:AbortSignal){
  const res=await fetch("https://api.github.com/repos/"+path,{redirect:"error",credentials:"omit",signal,
    headers:{"User-Agent":"Vega-RSI","Accept":"application/vnd.github+json"}});
  if(!res.ok || !res.body || /\brel\s*=\s*"?next\b/i.test(res.headers.get("link")||""))throw Error("incomplete");
  const reader=res.body.getReader(),chunks:Uint8Array[]=[];
  let length=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      if((length+=value.length)>4_000_000)throw Error("size");
      chunks.push(value);
    }
  }finally{await reader.cancel();}
  return JSON.parse(Buffer.concat(chunks).toString());
}

export async function pollWatch(old:RsiWatch,read=github):Promise<RsiWatch>{
  const w={...old,polls:old.polls+1,errors:0};
  const result=(status:RsiWatch["status"],note:string)=>({...w,status,note});
  const targetParts=target.exec(w.pr);
  if(!targetParts || !sha.test(w.commit))return result("unavailable","无法确认目标");
  const [,repo,num]=targetParts,signal=AbortSignal.timeout(12000);
  const get=(path:string)=>read(repo+"/"+path,signal);
  const pending=(note:string)=>Date.now()-w.started>=24*3600000 ? result("unavailable","等待超过一天，需重新核实") : result("pending",note);
  const pull=()=>get("pulls/"+num);
  const matches=(p:any)=>p.number===Number(num) && p.base?.repo?.full_name?.toLowerCase()===repo.toLowerCase() &&
    p.base.ref===w.base && sha.test(p.base.sha) && p.head?.sha===w.commit && typeof p.merged==="boolean";
  try{
    const p=await pull();
    if(!matches(p))return result("changed","PR 版本或目标有变化，重新核对差异与验收");
    if(p.merged){
      if(!sha.test(p.merge_commit_sha) || old.merge && old.merge!==p.merge_commit_sha)return result("changed","合入版本不匹配");
      w.merge=p.merge_commit_sha;
      if(w.phase==="checks")return result("changed","PR 已合入，需另行核实检查记录");
      if(w.phase==="merge")return result("passed","已确认合入，发布待核实");
      const data=await get("actions/runs?event=push&head_sha="+w.merge+"&per_page=100");
      if(!Array.isArray(data.workflow_runs) || data.total_count!==data.workflow_runs.length)throw Error("incomplete");
      const runs=data.workflow_runs.filter((r:any)=>r.head_sha===w.merge && r.event==="push" && r.head_branch===w.base &&
        r.path===".github/workflows/"+w.workflow && Number.isSafeInteger(r.id));
      if(!runs.length)return pending("已合入，等待发布工作流");
      if(runs.length!==1)return result("unavailable","发现多个发布记录，需核实实际版本");
      const run=runs[0];
      w.run=run.id;
      if(run.status!=="completed")return pending("已合入，发布工作流运行中");
      return run.conclusion==="success" ? result("passed","发布工作流成功，仍须核对实际版本和健康或资产回执") :
        result("failed","已合入但发布工作流未通过");
    }
    if(p.state!=="open")return result("failed","PR 已关闭，未合入");
    if(w.phase==="deploy")return result("changed","尚未合入，无法核实发布");
    if(w.phase==="merge")return pending("等待合入");
    const [checks,status]=await Promise.all(["check-runs","status"].map(path=>get("commits/"+w.commit+"/"+path+"?per_page=100")));
    const runs=checks.check_runs;
    if(!Array.isArray(runs)||checks.total_count!==runs.length || runs.some((r:any)=>r.head_sha!==w.commit) ||
      status.sha!==w.commit || !Array.isArray(status.statuses) || status.total_count!==status.statuses.length)throw Error("incomplete");
    const latest=await pull();
    if(!matches(latest)||latest.base.sha!==p.base.sha||latest.merged||latest.state!=="open")
      return result("changed","检查期间 PR 或基线变化，重新核验");
    if(runs.some((r:any)=>r.status==="completed" && !["success","neutral","skipped"].includes(r.conclusion)) ||
       ["error","failure"].includes(status.state))return result("failed","CI 未通过，请读取失败日志并在原 PR 修复");
    if(runs.some((r:any)=>r.status!=="completed") || status.total_count && status.state!=="success" ||
       !runs.some((r:any)=>r.conclusion==="success") && !status.total_count || p.mergeable!==true || p.draft!==false ||
       !["clean","has_hooks"].includes(p.mergeable_state))
      return pending("等待检查或合入条件");
    return result("passed","当前可见检查通过，合入前须复查保护规则及目标版本");
  }catch{
    w.errors=old.errors+1;
    return w.errors>=3 ? result("unavailable","无法取得完整回执，改用已授权渠道核实") : pending("远端回执暂不可用");
  }
}
export const watchDelay=(w:RsiWatch)=>Math.min(600000,60000*2**Math.min(w.polls,4));

// Discovery shares the anonymous, bounded reader used by existing watches.
// A branch tip is context only. Work is identified by an issue/PR or check
// object, so two failures on one commit are not collapsed into one job.
export async function publicProjectSources(repo:string,signal:AbortSignal,read=github,record?:(value:unknown)=>void) {
  assert(/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_-][a-z0-9_.-]{0,99}$/.test(repo),"仓库名无效");
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(8000)]);
  const get=(path:string)=>read(repo+"/"+path,deadline);
  const [tip,items]=await Promise.all([get("commits/HEAD"),get("issues?state=open&per_page=100")]);
  // A full first page without an independently verified end is ambiguous,
  // even if a proxy stripped Link. Do not infer closure from missing rows.
  assert(sha.test(tip.sha)&&Array.isArray(items)&&items.length<100,"来源不完整");
  const checks=await get("commits/"+tip.sha+"/check-runs?per_page=100");
  assert(Array.isArray(checks.check_runs)&&checks.total_count===checks.check_runs.length,"检查不完整");
  const sources:import("./rsi-observation").ObservationSource[]=[];
  const resource="https://github.com/"+repo;
  sources.push({resource,project:repo,object:"HEAD",version:tip.sha,state:"context"});
  const seen=new Set<number>();
  for(const item of items){
    assert(item.state==="open"&&Number.isSafeInteger(item.number)&&item.number>0&&
      item.repository_url?.toLowerCase()==="https://api.github.com/repos/"+repo&&
      Number.isFinite(Date.parse(item.updated_at))&&!seen.has(item.number),"来源不匹配");
    seen.add(item.number);
    sources.push({project:repo,resource,object:(item.pull_request?"pull/":"issues/")+item.number,
      version:item.updated_at,state:"open",title:String(item.title||"").slice(0,160)});
  }
  const ids=new Set<number>();
  for(const run of checks.check_runs){
    assert(run.head_sha===tip.sha&&Number.isSafeInteger(run.id)&&run.id>0&&!ids.has(run.id),"检查版本不匹配");
    ids.add(run.id);
    if(run.status==="completed"&&["success","neutral","skipped"].includes(run.conclusion))continue;
    sources.push({project:repo,resource,object:"check/"+run.id,version:tip.sha,
      state:run.status==="completed"?"open":"pending",title:String(run.name||"").slice(0,160)});
  }
  record?.([tip,items,checks]);
  return sources;
}
