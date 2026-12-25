// A seal is not approval. It binds the complete rejected question and the exact
// prior observations, including material the earlier reviewer did NOT cite.
import type { Proof } from "./delivery-review";
import { isSource } from "./delivery-evidence";

export type AppendSeal = { version: 2; question:string; observations:[string,string][]; pages:string; bodies:string[] };
type Hash = (v: unknown) => string;

// Current-frame chronologies, only well-identified file reads or direct
// browser captures. Writes, expert summary records and ambiguous paths/states
// fall through to the normal gate. An origin or filename match is deliberately
// conservative: same URL does not imply same rendered state.
function resource(p: Proof, raw: Map<Proof,string>) {
  if (!isSource(p) || p.navigationError || !/^[-\w]+#[1-9]\d*$/.test(p.ref)) return;
  if (p.tool === "read") {
    const path = p.target;
    if (!path || path.length >= 160 || /[\x00-\x1f…]/u.test(path)) return;
    const name = path.replace(/\\/g, "/").split("/").pop()?.normalize("NFC").toLowerCase();
    if (name && name !== "." && name !== "..") return "file:" + name;
  } else if (p.tool === "browser_view" || p.tool === "browser_eval" || p.tool === "browser_act" || p.tool === "browser_tabs") {
    try {
      const data = JSON.parse(raw.get(p) || "");
      if (typeof data.url !== "string" || !/^https?:\/\//i.test(data.url) || data.viewError ||
          !(typeof data.text === "string" && data.text.trim())) return;
      return "web:" + new URL(data.url).hostname.toLowerCase();
    } catch { return; }
  }
}

export function sealAppend(question:string, sections:unknown, proofs:Proof[],
  fingerprints:Map<Proof,string>, raw:Map<Proof,string>, hash:Hash, bodies:string[]): AppendSeal|undefined {
  if (!proofs.length || proofs.length>256 || !proofs.every(p=>resource(p,raw))) return;
  return {version:2,question,observations:proofs.map(p=>[p.ref,fingerprints.get(p)!]),pages:hash(sections),bodies};
}
export function appendSources(seal:AppendSeal|undefined, question:string, sections:unknown,
  proofs:Proof[], fingerprints:Map<Proof,string>, raw:Map<Proof,string>, hash:Hash) {
  if (!seal || seal.version!==2 || seal.question!==question || !Array.isArray(seal.observations) ||
      seal.observations.length<1 || seal.observations.length>256 || proofs.length<seal.observations.length ||
      proofs.length>seal.observations.length+4 || seal.pages!==hash(sections) || !Array.isArray(seal.bodies)) return;
  const old=new Map(seal.observations);
  if(old.size!==seal.observations.length) return;
  const before=proofs.filter(p=>old.has(p.ref)), added=proofs.filter(p=>!old.has(p.ref));
  if(before.length!==old.size || before.some(p=>old.get(p.ref)!==fingerprints.get(p) || !resource(p,raw))) return;
  const seen=new Set(before.map(p=>resource(p,raw)));
  const cuts=new Map<string,number>();
  for(const p of before) {
    const [source,seq]=p.ref.split("#");
    cuts.set(source,Math.max(cuts.get(source)||0,Number(seq)));
  }
  let bytes=0;
  for(const p of added) {
    const id=resource(p,raw),txt=raw.get(p),[source,seq]=p.ref.split("#");
    // A new independently assigned phase changes the question seal; otherwise
    // source membership must already have been authenticated by the caller.
    if(!id || seen.has(id) || !cuts.has(source) || Number(seq)<=cuts.get(source)! ||
      !txt || (bytes+=txt.length)>8000 || txt.length>4000) return;
    seen.add(id);
  }
  return added;
}
// The last judge must be able to see a contradictory number buried anywhere.
// All text is provided, not a summary or a lexical-match sample. Compact only
// exact duplicate lines and consecutive identical line IDs (including blanks).
// If unique text is too large for a bounded final packet, reopen ordinary pages.
export function priorPageText(pages:readonly {body:string;file?:string}[]) {
  const dictionary:string[]=[], ids=new Map<string,number>(), sections:{page:number;file?:string;runs:(number|[number,number])[]}[]=[];
  let cost=0;
  for (const [i,page] of pages.entries()) {
    const runs:(number|[number,number])[]=[];
    for (const line of page.body.split("\n")) {
      let id=ids.get(line);
      if (id===undefined) {
        id=dictionary.length;
        ids.set(line,id); dictionary.push(line); cost+=line.length+8;
      }
      const prev=runs.at(-1);
      if (prev===id) runs[runs.length-1]=[id,2];
      else if (Array.isArray(prev) && prev[0]===id) prev[1]++;
      else { runs.push(id); cost+=8; }
      if (cost>48000) return;
    }
    sections.push({page:i+1,file:page.file,runs});
  }
  return {rule:"每页 runs 顺序给出 lines 的零基编号，[编号,次数]表示该行连续重复；各行之间仅加换行。这里是此前各页全部原文，没有摘要或省略。",lines:dictionary,pages:sections};
}
