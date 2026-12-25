// Execution advice, not audit evidence: identify and batch the read-only work
// before suggesting another observation. Never authorize or launch work here.
import { createHash } from "node:crypto";
import { gapExcerpts, isSource } from "./delivery-evidence";
import type { Proof } from "./delivery-review";
import type { Redactor } from "./util";

export type GapList = {
  items: { id:string; number:number; requirements:string[]; fields:string[];
    status:"inspect_existing"|"not_located"; candidates:string[] }[];
  batches: { source:string; workId?:string; refs:string[]; gaps:string[]; id?:string; fingerprints?:[string,string][] }[];
};
// Keep live status and earlier observations distinct. An omitted gap has not
// been certified fixed; do not report it as verified from its disappearance.
export function trackGapStatus(previous:{id:string;status:string}[], list:GapList) {
  const live = list.items.map(({id,status})=>({id,status}));
  const ids=new Set(live.map(i=>i.id));
  return [...live,...previous.filter(i=>!ids.has(i.id)).map(i=>({id:i.id,status:"not_reported"}))].slice(0,24);
}
const hash = (v:unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0,24);
const words = (s:string) => s.normalize("NFC").trim().replace(/\s+/gu," ").replace(/[。！!.]+$/u,"");
export function locateGaps(frame:string, missing:string[], body:string, proofs:Proof[], raw:Map<Proof,string>, redact:Redactor,
  coverageIds:string[], workIds:Map<string,string>) : GapList {
  const batches = new Map<string,GapList["batches"][number]>();
  const sources = proofs.filter(p=>isSource(p) && !p.navigationError);
  const items = missing.slice(0,12).map((gap,i) => {
    const requirements = coverageIds.filter(k=>k.length>1 && gap.includes(k)).slice(0,4).sort();
    const fields = [...new Set([...gap.matchAll(/[「“"`]([^「」“”"`\n]{2,96})[」”"`]/gu)]
      .map(x=>x[1]).filter(x=>body.includes(x)))].slice(0,4).sort();
    // A shared field is not a shared obligation. Preserve case, units, IDs,
    // dates and decimals; only order and cosmetic spacing/punctuation may vary.
    const id = "G-" + hash([frame,requirements,fields,words(gap)]);
    const linked = requirements.length ? sources.filter(p=>p.covers?.some(c=>requirements.includes(c.id))) : [];
    const hits = i < 6 ? gapExcerpts([gap],body,sources,raw,redact) : new Map<Proof,string>();
    const candidate = [...new Set([...linked,...hits.keys()])].filter(p => !requirements.length ||
      !p.covers?.length || p.covers.some(c=>requirements.includes(c.id))).slice(0,3);
    for (const p of candidate) {
      const source = p.ref.split("#")[0];
      let object=p.tool==="read"?p.target:undefined;
      if(p.tool.startsWith("browser_")) try {
        const data=JSON.parse(raw.get(p)||"");
        if(typeof data.url==="string") object=data.url;
      }catch{}
      const bucket=source+"|"+(object ? hash(object) : "");
      const batch = batches.get(bucket) || {source,...(workIds.has(source) && {workId:workIds.get(source)}),refs:[],gaps:[]};
      if (!batch.refs.includes(p.ref)) batch.refs.push(p.ref);
      if (!batch.gaps.includes(id)) batch.gaps.push(id);
      batches.set(bucket,batch);
    }
    return {id,number:i+1,requirements,fields,status:candidate.length?"inspect_existing" as const:"not_located" as const,
      candidates:candidate.map(p=>p.ref)};
  });
  const original=new Map(sources.map(p=>[p.ref,p]));
  return {items,batches:[...batches.values()].map(batch=>{
    const fingerprints=batch.refs.map(ref=>[ref,hash(raw.get(original.get(ref)!)??null)] as [string,string]);
    return {...batch,id:"B-"+hash([frame,batch.source,batch.gaps.slice().sort(),fingerprints]),fingerprints};
  })};
}

// Resolve one host-built, current refusal batch into an ordinary continuation.
// Use full raw receipts for the fence; no caller-provided source or message is
// trusted. This deliberately never dispatches fresh navigation or writes.
export function planGapContinuation(
  list:GapList, missing:string[], key:string, target:string, source:string,
  current:ReadonlyMap<string,string>, open:ReadonlySet<string>,
) {
  const batch=list.batches.find(b=>b.id===key && b.workId===target && b.source===source);
  if(!batch?.fingerprints || !batch.refs.length || !batch.gaps.length ||
      batch.refs.length!==batch.fingerprints.length || batch.fingerprints.some(([ref,seal])=>
        !batch.refs.includes(ref) || !current.has(ref) || hash(current.get(ref))!==seal)) return;
  const pending=batch.gaps.map(id=>list.items.find(i=>i.id===id && open.has(id)));
  if(pending.some(i=>!i || i.status!=="inspect_existing" || !missing[i.number-1])) return;
  return {key,source,target,message:[
    "复核补证批次 "+key+"。仅阅读和核对本会话已返回的原始回执，不进行导航、写入、推送或下载；不要重放操作。若确实缺证据或需新的外部操作，先说明对象、状态、缺失字段和原因，由主控按当前授权决定。",
    "原始编号："+batch.refs.join("、"),
    ...pending.map(i=>i!.id+"："+missing[i!.number-1])
  ].join("\n").slice(0,8000)};
}
export type GapContinuation = NonNullable<ReturnType<typeof planGapContinuation>>;
