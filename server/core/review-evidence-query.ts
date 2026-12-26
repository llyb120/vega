import { createHash } from "node:crypto";
import type { Proof } from "./delivery-review";
import type { Store, Session, Message } from "./store";
import type { Redactor } from "./util";
import { containsSensitiveEnvelope, openReviewEvidence, type OpenReviewEvidence } from "./review-evidence-store";
import type { ReviewFile } from "./delivery-evidence";

const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
export type EvidencePage={start:number;result:string;next?:number;rangeHash:string;sourceHash:string;sourceChars:number;sourceCoverage?:"host_received_partial"|"host_received_complete";/** Existing host-proof ACL only, exact frozen locators. */ requirementExcerpts?:{factId:string;text:string}[];reportCitationExcerpts?:{claimId:string;text:string}[]};
export type EvidenceUnavailable={unavailable:"not_captured"|"sensitive_omitted"|"archive_unavailable"|"out_of_scope";sourceChars?:number};
export type QueryPage=EvidencePage|EvidenceUnavailable;
export function isLegacyEvidencePreview(text:string){
  // Legacy host-governed results lack immutable full-result identity.
  // Recognize the exact host notices/fields, never infer a path grant or
  // accidentally classify ordinary prose mentioning an archive as compacted.
  if(/(?:^|\n)\s*…\[elided tool result — \d+ bytes(?: archived at [^\r\n]*; use read with offset\/limit to inspect it)?[^\r\n]*\](?:\n|$)/.test(text))return true;
  try{
    const row=JSON.parse(text);
    if(row&&typeof row==="object"&&!Array.isArray(row)){
      return row.truncated===true&&(
        typeof row.archivePath==="string"||typeof row.archivedToolOutput==="string"||
        (row.resultArchived===true&&typeof row.resultArchivePath==="string")||
        row.contextCompacted===true||row.evidenceOmitted===true
      )||row.previewTruncated===true||row.inlineTruncated===true;
    }
  }catch{}
  return false;
}
function inlinePage(text:string,start:number,width:number,digest?:string):QueryPage|undefined{
  if(start>=text.length)return;
  if(start&&/[\uDC00-\uDFFF]/.test(text[start]!))start--;
  let end=Math.min(text.length,start+width);
  if(end<text.length&&/[\uD800-\uDBFF]/.test(text[end-1]!))end--;
  const result=text.slice(start,end);
  return {start,result,...(end<text.length&&{next:end}),rangeHash:hash(result),sourceHash:digest||hash(text),sourceChars:text.length};
}
export function isEvidencePage(p:QueryPage):p is EvidencePage { return "result" in p; }

/** Only the already validated set of current-frame source rows is indexed.
 * The review model sees ref/page IDs, never a path or session selector. */
export class ReviewEvidenceCatalog {
  private allowed=new Set<string>();
  private sources=new Map<string,{session:Session;row:Readonly<Message>}>();
  private opened=new Map<string,OpenReviewEvidence>();
  private archiveStates=new Map<string,EvidenceUnavailable["unavailable"]>();
  private touched=new Set<string>();
  private verified=new Set<string>();
  private redactionChecks=new Map<string,string>();
  // Concurrent batch commands/sections can overlap on one immutable source.
  // Keep that source's redaction, touched and unavailable transitions ordered;
  // unrelated sources continue concurrently, with no duplicate verification.
  private reading=new Map<string,Promise<void>>();
  private texts=new Map<string,{text:string;digest:string;preview:boolean}>();
  private fileTexts=new Map<string,{text:string;digest:string;name:string}>();
  constructor(private store:Store,private raw:Map<Proof,string>,private redact:Redactor,private signal:AbortSignal,
    sessions:readonly {session:Session;rows:readonly Readonly<Message>[]}[],private readonly proofs:readonly Proof[],files:readonly ReviewFile[]){
    this.allowed=new Set(proofs.map(p=>p.ref));
    for(const {session,rows} of sessions)for(const row of rows){
      if(!row.reviewEvidence||!row.seq||row.role!=="tool"||row.error||row.privateResultRef||row.skillReplayHash||
        row.retiredContextReceipt||row.historicalRead)continue;
      // Main is identified by the supplied root, not a caller/model string.
      const id=session.id===sessions[0]?.session.id?"main":session.id;
      this.sources.set(id+"#"+row.seq,{session,row});
    }
    files.forEach((f,i)=>{
      const value=f.queryText??f.report??(!f.truncated?f.text:undefined);
      if(value!==undefined&&!containsSensitiveEnvelope(redact.text(value)))this.fileTexts.set("F"+(i+1),{text:redact.text(value),digest:f.sha256,name:f.name});
    });
  }
  async initialize(){
    // Open metadata only for actual eligible proofs; do not load raw chunks.
    const sources=this.proofs.filter(p=>p.ok&&this.sources.has(p.ref));
    for(let i=0;i<sources.length;i+=16)await Promise.all(sources.slice(i,i+16).map(async p=>{
      this.signal.throwIfAborted();
      const {session,row}=this.sources.get(p.ref)!;
      const state=row.reviewEvidence!.state;
      if(state==="sensitive_omitted"){this.archiveStates.set(p.ref,"sensitive_omitted");return;}
      if(state==="captured"){
        const opened=await openReviewEvidence(this.store,session,row,this.signal).catch(()=>undefined);
        this.signal.throwIfAborted();
        if(opened){this.opened.set(p.ref,opened);return;}
      }
      this.archiveStates.set(p.ref,"archive_unavailable");
    }));
  }
  canQuery(p:Proof){return this.allowed.has(p.ref);}
  hasExpanded(){return this.opened.size>0||this.archiveStates.size>0;}
  identity(p:Proof){
    const opened=this.opened.get(p.ref);
    if(opened)return [opened.digest,opened.manifestHash];
    const state=this.archiveStates.get(p.ref);
    if(state)return [state,this.sources.get(p.ref)?.row.reviewEvidence?.digest];
    return undefined;
  }
  private inline(p:Proof){
    let v=this.texts.get(p.ref);
    if(!v){
      const text=this.redact.text(this.raw.get(p)??p.result);
      v={text,digest:hash(text),preview:isLegacyEvidencePreview(text)};
      this.texts.set(p.ref,v);
    }
    return v;
  }
  describe(p:Proof){
    if(!this.canQuery(p))return {ref:p.ref,tool:p.tool,completeness:"out_of_scope"};
    const archive=this.opened.get(p.ref),state=this.archiveStates.get(p.ref),inline=this.inline(p);
    return {ref:p.ref,tool:p.tool,chars:archive?.chars??inline.text.length,digest:archive?.digest??inline.digest,
      completeness:archive?(archive.partial?"captured_partial":"captured"):state??(inline.preview?"preview_only":"inline")};
  }
  files(){return [...this.fileTexts].map(([ref,f])=>({ref,name:f.name,chars:f.text.length,digest:f.digest}));}
  file(ref:string,start:number,width:number){const f=this.fileTexts.get(ref);
    if(!f)return;
    if(this.redact.text(f.text)!==f.text||containsSensitiveEnvelope(f.text))return {unavailable:"sensitive_omitted" as const,sourceChars:f.text.length};
    return inlinePage(f.text,start,width);}
  async read(p:Proof,start:number,width:number):Promise<QueryPage|undefined>{
    this.signal.throwIfAborted();
    if(!this.canQuery(p))return {unavailable:"out_of_scope"};
    const previous=this.reading.get(p.ref);
    const pending=(async()=>{
      if(previous)await previous;
      this.signal.throwIfAborted();
      return this.readSource(p,start,width);
    })();
    const tail=pending.then(()=>{},()=>{});
    this.reading.set(p.ref,tail);
    try{return await pending;}
    finally{if(this.reading.get(p.ref)===tail)this.reading.delete(p.ref);}
  }
  private async readSource(p:Proof,start:number,width:number):Promise<QueryPage|undefined>{
    this.signal.throwIfAborted();
    const archive=this.opened.get(p.ref),state=this.archiveStates.get(p.ref);
    if(state)return {unavailable:state,sourceChars:this.sources.get(p.ref)?.row.reviewEvidence?.chars};
    if(archive){
      if(start>=archive.chars)return;
      this.touched.add(p.ref);
      try{
        if(this.redact.values.size){const fingerprint=hash(JSON.stringify([...this.redact.values].sort()));
          if(this.redactionChecks.get(p.ref)!==fingerprint){
            if(!await archive.verifyAll(this.redact)){this.archiveStates.set(p.ref,"sensitive_omitted");this.touched.delete(p.ref);return {unavailable:"sensitive_omitted",sourceChars:archive.chars};}
            this.redactionChecks.set(p.ref,fingerprint);
          }
        }
        const page=await archive.read(start,width);
        if(this.redact.text(page.result)!==page.result||containsSensitiveEnvelope(page.result)){this.archiveStates.set(p.ref,"sensitive_omitted");this.touched.delete(p.ref);return {unavailable:"sensitive_omitted",sourceChars:archive.chars};}
        return {...page,sourceHash:archive.digest,sourceChars:archive.chars,sourceCoverage:archive.partial?"host_received_partial":"host_received_complete"};
      }
      catch{this.signal.throwIfAborted();this.archiveStates.set(p.ref,"archive_unavailable");this.touched.delete(p.ref);return {unavailable:"archive_unavailable",sourceChars:archive.chars};}
    }
    const inline=this.inline(p);
    if(inline.preview)return {unavailable:"not_captured",sourceChars:undefined};
    if(this.redact.text(inline.text)!==inline.text||containsSensitiveEnvelope(inline.text))return {unavailable:"sensitive_omitted",sourceChars:inline.text.length};
    return inlinePage(inline.text,start,width,inline.digest);
  }
  async current(checkChunks=false){
    for(const ref of new Set([...this.touched,...this.verified])){
      const archive=this.opened.get(ref);
      if(!archive||this.archiveStates.has(ref)||!await archive.current(checkChunks||this.verified.has(ref)))return false;
    }
    return true;
  }
  /** Reuse/commit requires every cited immutable archived source to still be
   * present. Re-read each captured chunk on first validation (no model call). */
  async verifyReferences(refs:readonly string[]){
    for(const ref of refs){
      this.signal.throwIfAborted();
      if(this.archiveStates.has(ref))return false;
      const opened=this.opened.get(ref);
      if(!opened)continue;
      const redactionKey=hash(JSON.stringify([...this.redact.values].sort()));
      if(!this.verified.has(ref)||this.redact.values.size&&this.redactionChecks.get(ref)!==redactionKey){
        try{if(!await opened.verifyAll(this.redact.values.size?this.redact:undefined))return false;}catch{return false;}
        this.verified.add(ref);this.redactionChecks.set(ref,redactionKey);
      }
      if(!await opened.current(true))return false;
    }
    return true;
  }
}
