import type { Proof } from "./delivery-review";

type Match = {terms:string[];excerpt:string};
type Link = {line:number; named?:string[]; matches?:string[]; unavailable?:number};
const tokens = (s:string) => [...new Set(s.toLowerCase().replace(/(?:[\w-]+#\d+|\bm\d+\b)/gi," ")
  .match(/[a-z][a-z\d_.-]{2,47}|\d+(?:[.:/-]\d+)+|\d+(?:\.\d+)?[%％]|[“「`"]([^”」`"\n]{2,36})[”」`"]/g) || [])]
  .map(v=>v.replace(/^[“「`"]|[”」`"]$/g,"")).slice(0,16);

// Link to observations, never to new proofs. Both sides of an outcome can be
// relevant. Relative ranks only order the packet; no link grants a citation.
export function reviewFirstPacket(evidence:string, group:Proof[], raw:Map<Proof,string>, existing:Map<Proof,Match>) {
  const rows = evidence.split(/\r?\n/);
  if (rows.length > 24 || evidence.length > 8000 || !group.length || group.length > 128) return;
  const refs = new Map(group.map(p=>[p.ref,p]));
  const links:Link[] = [];
  const focus = new Map<Proof,Set<string>>();
  const scans = new Map<Proof,string>(), termsIndex = new Map<string,Proof[]>();
  // Search a bounded view only. A truncated scan cannot establish absence.
  const matching = (word:string) => {
    const cached = termsIndex.get(word);
    if (cached) return cached;
    if (termsIndex.size >= 48) return [];
    const hits:Proof[]=[];
    for (const p of group) {
      let scan=scans.get(p);
      if (scan===undefined) {
        const full=raw.get(p) ?? p.result;
        scan=(full.length>8192 ? full.slice(0,4096)+"\n"+full.slice(-4096) : full).toLowerCase();
        scans.set(p,scan);
      }
      if(scan.includes(word)) hits.push(p);
    }
    termsIndex.set(word,hits);
    return hits;
  };
  for (const [i,line] of rows.entries()) {
    if (!line.trim()) continue;
    const named = new Set<Proof>();
    let unavailable=0;
    for (const hit of line.matchAll(/(?<![\w#./-])(?:(main|[a-f0-9]{8,64})#(\d{1,10})|m(\d{5,10}))(?![\w#])/g)) {
      const id=hit[3] ? "main#"+Number(hit[3]) : hit[1]+"#"+hit[2];
      const p=refs.get(id);
      if (p) named.add(p); else unavailable++;
    }
    if (named.size>12) return; // A dense bibliography belongs on the general path.
    const words=tokens(line);
    const scores = new Map<Proof,number>();
    if (!named.size && !unavailable) {
      for (const word of words) {
        const hits=matching(word);
        if(hits.length<=Math.min(8,Math.max(2,Math.ceil(group.length/3))))
          for(const p of hits) scores.set(p,(scores.get(p)||0)+1/hits.length);
      }
      for (const [p,m] of existing) if (m.terms.some(t=>line.includes(t))) scores.set(p,(scores.get(p)||0)+2);
    }
    const matched=[...scores.keys()].sort((a,b)=>scores.get(b)!-scores.get(a)!).slice(0,3);
    for (const p of [...named,...matched]) {
      const terms=focus.get(p)||new Set<string>(); focus.set(p,terms);
      for (const w of words) if (terms.size<24) terms.add(w);
      for (const w of existing.get(p)?.terms||[]) if (terms.size<24) terms.add(w.toLowerCase());
    }
    if (focus.size>24) return;
    if (matched.length || named.size || unavailable) links.push({line:i+1, ...(unavailable && {unavailable}),
      ...(named.size && {named:[...named].map(p=>p.ref)}), ...(matched.length && {matches:matched.map(p=>p.ref)})});
  }
  return links.length ? {links,focus} : undefined;
}

// Verbatim windows and original offsets. Do not synthesize aggregate counts,
// classify a preview as an effect, infer omitted fields, or execute a request.
export function receiptWindows(text:string, terms:Set<string>, originalHit?:string) {
  if(text.length<=1536) return;
  const lower=text.slice(0,24000).replace(/[A-Z]/g,c=>c.toLowerCase()), positions:number[]=[0];
  if (originalHit) {
    const at = text.slice(0,24000).indexOf(originalHit); if(at>=0) positions.push(at+Math.min(150,Math.floor(originalHit.length/2)));
  }
  for(const term of terms) {
    const at=lower.indexOf(term);
    if(at>=0 && positions.every(p=>Math.abs(p-at)>180)) positions.push(at);
    if(positions.length>=4) break;
  }
  // Preserve directly observed scope/qualifications even if not mentioned in
  // the claim. These are text anchors only, not a provider-specific schema.
  for (const m of lower.matchAll(/(?:truncated|partial|dry[_-]?run|preview[_-]?only|sampled|filtered|has[_-]?more|not sent|未发送|仅预览|已截断)/g)) {
    if (positions.every(p=>Math.abs(p-m.index)>180)) positions.push(m.index);
    if(positions.length>=6) break;
  }
  positions.push(text.length-1);
  const spans:{start:number;end:number}[]=[];
  for(const at of positions.sort((a,b)=>a-b)) {
    const start=Math.max(0,at-120),end=Math.min(text.length,at+240),prev=spans.at(-1);
    if(prev && start<=prev.end) prev.end=Math.max(prev.end,end);
    else spans.push({start,end});
  }
  return {length:text.length, excerpts:spans.map(({start,end})=>({offset:start,text:text.slice(start,end)}))};
}

export const FIRST_PACKET_GUIDE = "按 proposal.evidence 行号定位：named 为主控标注，matches 仅词面命中，不代表核实；unavailable 是未在本段定位的明确编号，不能以近似结果替代。以同条 receipts 原文及其范围、对象、时间判定。请求参数/演练不证明已发送，读取自写文件不证明外部事实；筛选或截断的样本不证明全量状态。材料足够就本轮给完整判定，证据仍不足须说明具体缺口，不得降低标准。";
