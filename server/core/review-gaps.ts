// Execution advice, not audit evidence: identify and batch the read-only work
// before suggesting another observation. Never authorize or launch work here.
import { createHash } from "node:crypto";
import { gapExcerpts, isSource } from "./delivery-evidence";
import type { Proof } from "./delivery-review";
import type { Redactor } from "./util";

export type GapList = {
  items: { id:string; number:number; requirements:string[]; fields:string[];
    status:"inspect_existing"|"not_located"; candidates:string[] }[];
  batches: { source:string; workId?:string; refs:string[]; gaps:string[] }[];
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
      const batch = batches.get(source) || {source,...(workIds.has(source) && {workId:workIds.get(source)}),refs:[],gaps:[]};
      if (!batch.refs.includes(p.ref)) batch.refs.push(p.ref);
      if (!batch.gaps.includes(id)) batch.gaps.push(id);
      batches.set(source,batch);
    }
    return {id,number:i+1,requirements,fields,status:candidate.length?"inspect_existing" as const:"not_located" as const,
      candidates:candidate.map(p=>p.ref)};
  });
  return {items,batches:[...batches.values()]};
}
