// A seal is not approval. It binds the complete rejected question and the exact
// prior observations, including material the earlier reviewer did NOT cite.
import type { Proof } from "./delivery-review";
import { isSource } from "./delivery-evidence";

export type AppendSeal = { version: 1; question: string; count: number; old: string; pages: string };
type Hash = (v: unknown) => string;

// MVP: one current-frame chronology, only well-identified file reads or direct
// browser captures. Writes, expert summary records and ambiguous paths/states
// fall through to the normal gate. An origin or filename match is deliberately
// conservative: same URL does not imply same rendered state.
function resource(p: Proof, raw: Map<Proof,string>) {
  if (!isSource(p) || p.navigationError || !/^main#[1-9]\d*$/.test(p.ref)) return;
  if (p.tool === "read") {
    const path = p.target;
    if (!path || path.length >= 160 || /[\x00-\x1f…]/u.test(path)) return;
    const name = path.replace(/\\/g, "/").split("/").pop()?.normalize("NFC").toLowerCase();
    if (name && name !== "." && name !== "..") return "file:" + name;
  } else if (p.tool === "browser_view" || p.tool === "browser_eval") {
    try {
      const data = JSON.parse(raw.get(p) || "");
      if (typeof data.url !== "string" || !/^https?:\/\//i.test(data.url) || data.viewError ||
          !(typeof data.text === "string" && data.text.trim())) return;
      return "web:" + new URL(data.url).hostname.toLowerCase();
    } catch { return; }
  }
}

export function sealAppend(question: string, sections: unknown, proofs: Proof[],
  fingerprints: Map<Proof,string>, raw: Map<Proof,string>, hash: Hash): AppendSeal | undefined {
  if (!proofs.length || proofs.length > 256 || !proofs.every(p => resource(p,raw))) return;
  return {version:1,question,count:proofs.length,old:hash(proofs.map(p=>fingerprints.get(p))),pages:hash(sections)};
}

export function appendSources(seal: AppendSeal | undefined, question: string, sections: unknown,
  proofs: Proof[], fingerprints: Map<Proof,string>, raw: Map<Proof,string>, hash: Hash) {
  if (!seal || seal.version !== 1 || seal.question !== question || !Number.isSafeInteger(seal.count) ||
      seal.count < 1 || seal.count > 256 || proofs.length <= seal.count || proofs.length > seal.count + 4 ||
      seal.pages !== hash(sections)) return;
  const before = proofs.slice(0,seal.count), added = proofs.slice(seal.count);
  if (seal.old !== hash(before.map(p=>fingerprints.get(p)))) return;
  const seen = new Set(before.map(p=>resource(p,raw)));
  const last = Number(before.at(-1)!.ref.split("#")[1]);
  let bytes = 0;
  for (const p of added) {
    const id = resource(p,raw), txt = raw.get(p);
    if (!id || seen.has(id) || Number(p.ref.split("#")[1]) <= last || !txt ||
        (bytes += txt.length) > 8000 || txt.length > 4000) return;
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
