import {posix} from "node:path";
import type { Message } from "./store";
import { isSuccessfulObservation } from "./agent-phase";
import { coverageAnchors, EVIDENCE_GUIDE, receiptDigest, type CoverageItem, type CoverageAnchor } from "./coverage";
import type { Redactor } from "./util";
import type { FrameRecoverySource } from "./phase-context";
import { containsSensitiveEnvelope } from "./review-evidence-store";

// Only primary observations. Agent summaries, UI actions/writes, screenshots
// without a textual observation, and replayed/private tool results are excluded.
const READS = new Set(["read","browser_view","browser_eval","browser_act","browser_tabs",
  "ui_capture_element","ui_inspect_styles","ui_spec_check","ui_sample_pixels","ui_visual_diff","appuse_view","appuse_elements"]);
const SANDBOX_OR_ERROR_URL_RE = /^(?:about:blank|chrome-error:)|\/(?:ui-sandbox|s)\/sb-/i;
export function indexedReceipt(m:Readonly<Message>) {
  if (!(m.role==="tool" && !!m.seq && READS.has(m.name||"") && !!m.text &&
    !m.privateResultRef && !m.skillReplayHash && !m.retiredContextReceipt && !m.codingGate && !m.historicalRead &&
    !/chrome-error:\/\//.test(m.text || "") &&
    isSuccessfulObservation(m,true))) return false;
  if (m.name?.startsWith("ui_") || m.name?.startsWith("browser_")) {
    try {
      const data = JSON.parse(m.text);
      const pageUrl = typeof data?.pageUrl === "string" ? data.pageUrl : typeof data?.url === "string" ? data.url : "";
      if (pageUrl && SANDBOX_OR_ERROR_URL_RE.test(pageUrl)) return false;
    } catch {}
  }
  return true;
}
// A crash can leave real edits without a join. No subsequent local file read
// is independent evidence until the host can account for the changed paths.
export function insideReadbacks(rows:readonly Readonly<Message>[]) {
  const result=new Map<Readonly<Message>,number>();
  if(!rows.some(m=>m.insideWave || m.insideChanged))return result;
  const calls=new Map<string,Record<string,unknown>>(),open=new Map<string,number>(),changed=new Map<string,number>();
  const canon=(path:string)=>posix.normalize(path.replace(/\\/g,"/")).normalize("NFC").toLowerCase();
  for(const row of rows){
    for(const c of row.calls||[]){
      if(row.role==="assistant" && row.insideWave && c.name==="split_work")open.set(c.id,row.seq||0);
      calls.set(c.id,c.arguments);
    }
    if(row.role!=="tool" || !row.seq)continue;
    if(row.name==="split_work" && row.insideChanged){
      if(row.callId)open.delete(row.callId);
      for(const p of row.insideChanged)changed.set(canon(p),row.seq);
    }
    if(row.name!=="read")continue;
    const args=calls.get(row.callId||"");
    if(args?.clientId || args?.target==="client")continue;
    const path=typeof args?.path==="string"?canon(args.path):"";
    const relative=path && !/^(?:[a-z]:)?\//.test(path);
    const known=changed.get(path) ?? (relative?[...changed].find(([p])=>p.endsWith("/"+path))?.[1]:undefined);
    const boundary=known ?? open.values().next().value ??
      ((!path || relative && path.startsWith(".."))?changed.values().next().value:undefined);
    if(boundary!==undefined)result.set(row,boundary);
  }
  return result;
}
export function originalFrameRows(rows:readonly Readonly<Message>[]) {
  const calls=new Map<string,Record<string,unknown>>(), changed=new Set<string>();
  const branchReads=insideReadbacks(rows);
  let unknownWrite=false;
  const key=(args:Record<string,unknown>|undefined)=>typeof args?.path==="string"?
    args.path.replace(/\\/g,"/").normalize("NFC").toLowerCase():undefined;
  return rows.filter(row=>{
    for(const c of row.calls||[]) calls.set(c.id,c.arguments);
    const path=key(calls.get(row.callId||""));
    if(branchReads.has(row))return false;
    if(row.role==="tool" && (row.name==="write"||row.name==="edit") && !row.error){
      if(path)changed.add(path);else unknownWrite=true;
    }
    if(row.name==="read" && (unknownWrite || path&&changed.has(path))) return false;
    return true;
  });
}
// Newly discoverable projections must not expose an unknown auth envelope
// or credential-bearing URL. Registered secrets are redacted on whole rows
// before matching, not merely after a 600-character excerpt is cut.
function sensitiveProjection(text:string){
  return containsSensitiveEnvelope(text) ||
    /https?:\/\/[^\s"'<>{}]*[?&](?:token|access_token|refresh_token|auth|authorization|api[_-]?key|code|password|secret|signature|sig|session|jwt)=[^\s&#"'<>{}]+/i.test(text) ||
    /https?:\/\/[^\s/:@]+:[^\s/@]+@/i.test(text);
}
export type FrameReceiptItem = {ref:string;tool:string;target?:string;state:string;excerpt:string;checks:{id:string;quote?:string}[];
  candidateOnly?:true;phaseStatus?:string;verificationStatus?:string;pendingIds?:string[];
  localReferenceOnly?:true};
type FrameReceiptOptions = { localRefs?: ReadonlySet<number>; candidateRedact?:Redactor; recovery?:FrameRecoverySource };
export function frameReceiptItems(rows:readonly Readonly<Message>[], source:string, items:CoverageItem[], query:string,
  redact:Redactor|undefined, offset=0, limit=16, opts:FrameReceiptOptions={}) {
  const checks=new Map<string,(CoverageAnchor&{id:string})[]>();
  for(const item of items) if(item.status==="verified") for(const a of coverageAnchors(item)) {
    const ref=a.ref||source+"#"+a.seq;
    if(!checks.has(ref)) checks.set(ref,[]);
    checks.get(ref)!.push({...a,id:item.id});
  }
  const found:FrameReceiptItem[]=[];
  // Every matching new candidate contributes to total, even outside the
  // visible page. The caller must revalidate them before disclosing counts.
  const candidateRefs:string[]=[];
  const calls=new Map<string,Record<string,unknown>>();
  let skipped=0, budget=2*1024*1024, limited=false;
  for(const m of rows) for(const c of m.calls||[]) calls.set(c.id,c.arguments);
  const original=originalFrameRows(rows);
  for(let i=original.length-1;i>=0 && budget>0;i--) {
    const row=original[i];
    const indexed=indexedReceipt(row);
    const local=source==="main" && !indexed && !!row.seq && opts.localRefs?.has(row.seq)===true;
    if((!indexed&&!local) || !row.text) continue;
    const candidate=local||!!opts.recovery;
    if(candidate&&!opts.candidateRedact)continue;
    const guard=candidate?opts.candidateRedact:redact;
    if(row.text.length>budget){limited=true;continue;}
    budget-=row.text.length;
    const ref=source+"#"+row.seq, digest=receiptDigest(row), args=calls.get(row.callId||"");
    const text=guard?.text(row.text)??row.text;
    if(candidate&&sensitiveProjection(text))continue;
    // No raw args or command strings in the projection. URL/tab state is an
    // observation, not durable identity across navigation; retain per-ref digest.
    let target:string|undefined;
    try {
      const data=JSON.parse(row.text!);
      if (typeof data?.pageUrl === "string" && data.pageUrl) target = data.pageUrl;
      else if (typeof data?.url === "string") target = data.url;
    } catch {}
    if(!target && row.name==="read" && typeof args?.path==="string") target=args.path;
    const linked=(checks.get(ref)||[]).filter(c=>!c.receiptDigest || c.receiptDigest===digest).map(c=>({id:c.id,quote:c.evidence?.slice(0,EVIDENCE_GUIDE),...(c.evidence&&c.evidence.length>EVIDENCE_GUIDE&&{quoteTruncated:true})}));
    const safeTarget=target && (guard?.text(target)??target);
    if(candidate && safeTarget && sensitiveProjection(safeTarget))continue;
    const safeChecks=opts.recovery?[]:guard?.value(linked)??linked;
    const q=query.toLowerCase(), at=text.toLowerCase().indexOf(q);
    const exactRef=/^(?:main|[a-f0-9]{32})#[1-9]\d*$/.test(q);
    if(exactRef ? ref.toLowerCase()!==q : q && at<0 && ![ref,safeTarget,...safeChecks.map(c=>c.id)].some(t=>t?.toLowerCase().includes(q))) continue;
    if(candidate)candidateRefs.push(ref);
    if(skipped++<offset || found.length>=limit) continue;
    found.push({ref,tool:row.name!,target:safeTarget?.slice(0,320),state:digest,
      excerpt:text.slice(Math.max(0,at-180),Math.max(0,at-180)+600),checks:safeChecks,
      ...(local&&{localReferenceOnly:true as const}),
      ...(opts.recovery&&{candidateOnly:true as const,phaseStatus:opts.recovery.phaseStatus,
        verificationStatus:opts.recovery.verificationStatus||"unknown",
        ...(opts.recovery.pendingIds.length&&{pendingIds:guard?.value(opts.recovery.pendingIds)??opts.recovery.pendingIds})})});
  }
  return {total:skipped,items:found,limited:limited || budget<=0,candidateRefs};
}
