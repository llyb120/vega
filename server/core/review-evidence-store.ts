import { createHash } from "node:crypto";
import type { Message, Session, Store } from "./store";

/** Immutable text obtained by the host, before a tool's message is compacted.
 * This is separate from the diagnostic archive of what a model was sent.
 * No path, user/model supplied archive reference or arbitrary filesystem read
 * is ever used to open this evidence. */
const CHUNK = 16 * 1024;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export const evidenceSourceKind = (session: string) => "review-evidence-source:" + session;
export const evidenceChunkKind = (session: string) => "review-evidence-chunk:" + session;
const scope = (s: Session) => sha(JSON.stringify([s.id,s.ownerId,s.employeeId,s.taskId,s.groupId,s.taskGroupId,s.botUserId,s.phaseParent,s.stageSource]));
type Chunk = { key: string; start: number; chars: number };
type Manifest = { evidenceClass?:"counterevidence"; id:string; scope:string; call:string; tool:string; preview:string; digest:string; chars:number; partial?:true; chunks:Chunk[] };
export type ReviewEvidencePointer = { evidenceClass?:"counterevidence"; id:string; digest:string; chars:number; partial?:true; state:"captured"|"unavailable"|"sensitive_omitted" };

export function containsSensitiveEnvelope(text: string) {
  // Registered credentials have already been redacted by the execution host.
  // Do not persist an additional full copy of an unrecognized secret envelope
  // or hidden-reasoning block, even across a later chunk boundary.
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|<\/?(?:think|thinking|analysis)>|\bBearer\s+[A-Za-z0-9_./+=-]{12,}/i.test(text)) return true;
  const fields = /(?:["']?(?:password|passwd|api[_-]?key|secret|access[_-]?token|refresh[_-]?token|private[_-]?key|cookie)["']?)\s*[:=]\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s,;\]}]+))/gi;
  for (const m of text.matchAll(fields)) {
    const value=m[1]||m[2]||m[3]||"";
    if(value&&!/^(?:null|none|false|true|undefined|<redacted>|\[redacted\]|\[credential redacted\]|\*+|\[omitted\])$/i.test(value))return true;
  }
  return false;
}
function endAt(text:string,start:number) {
  let end=Math.min(text.length,start+CHUNK);
  if(end<text.length&&/[\uD800-\uDBFF]/.test(text[end-1]!))end--;
  return end;
}
export async function saveReviewEvidence(store:Store,source:Session,call:{id:string;name:string},raw:string,preview:string,upstreamPartial=false,evidenceClass?:"counterevidence"):Promise<ReviewEvidencePointer> {
  const id=sha(call.id), digest=sha(raw), chars=raw.length;
  // Exact received bytes can still describe a bounded upstream tool result.
  const partial=upstreamPartial||/\[truncated \d+ bytes\]|\[Showing lines \d+-\d+ of \d+[^\]]*limit\)|\[Output truncated at|\[Line \d+ exceeds \d+KiB/i.test(raw)?true as const:undefined;
  const failed={id,digest,chars,...(evidenceClass&&{evidenceClass}),...(partial&&{partial}),state:"unavailable" as const};
  if(!source.taskId||!source.employeeId||!source.ownerId)return failed;
  if(containsSensitiveEnvelope(raw))return {...failed,state:"sensitive_omitted"};
  const binding=scope(source), chunks:Chunk[]=[], values=new Map<string,string>();
  for(let start=0;start<raw.length;){
    const end=endAt(raw,start), text=raw.slice(start,end), key=binding+":"+sha(text);
    chunks.push({key,start,chars:text.length});values.set(key,text);start=end;
  }
  const manifest:Manifest={...(evidenceClass&&{evidenceClass}),id,scope:binding,call:call.id,tool:call.name,preview:sha(preview),digest,chars,...(partial&&{partial}),chunks};
  try{
    await store.transaction(async()=>{
      const live=await store.session(source.id).catch(()=>undefined);
      if(!live||scope(live)!==binding||await store.object("retired-task-history",source.taskId!))throw Error("evidence task retired");
      const prior=await store.object<Manifest>(evidenceSourceKind(source.id),id);
      if(prior){if(JSON.stringify(prior)!==JSON.stringify(manifest))throw Error("evidence call already captured");return;}
      const entries=[...values];
      for(let i=0;i<entries.length;i+=64){
        const batch=entries.slice(i,i+64);
        await store.run("INSERT OR IGNORE INTO objects(kind,id,data) VALUES"+batch.map(()=>"(?,?,?)").join(","),
          ...batch.flatMap(([key,text])=>[evidenceChunkKind(source.id),key,JSON.stringify(text)]));
      }
      await store.save(evidenceSourceKind(source.id),id,manifest);
    });
    return {id,digest,chars,...(evidenceClass&&{evidenceClass}),...(partial&&{partial}),state:"captured"};
  }catch{return failed;} // Never replay a completed operation for an archive failure.
}
export async function dropReviewEvidence(store:Store,session:string) {
  await store.run("DELETE FROM objects WHERE kind IN (?,?)",evidenceSourceKind(session),evidenceChunkKind(session));
}

/** The pointer itself is not authority. Verify exact persisted tool row,
 * source/session/task owner scope, call and immutable manifest. */
/** Definite host-recorded failure, not a model's assertion. */
export function isCounterEvidenceReceipt(row:Readonly<Message>) {
  return row.error===true||((row.name==="bash"||row.name==="bash_poll")&&
    !row.commandReceipt?.running&&Number.isInteger(row.commandReceipt?.exit)&&row.commandReceipt!.exit!==0);
}
export function openReviewEvidence(store:Store,source:Session,row:Readonly<Message>,signal:AbortSignal) {
  return openEvidence(store,source,row,signal,false);
}
/** Negative evidence can be read by the exact authorized host proof consumer,
 * never by the positive review/coverage catalogue. */
export function openCounterEvidence(store:Store,source:Session,row:Readonly<Message>,signal:AbortSignal) {
  return openEvidence(store,source,row,signal,true);
}
async function openEvidence(store:Store,source:Session,row:Readonly<Message>,signal:AbortSignal,negative:boolean) {
  signal.throwIfAborted();
  const pointer=row.reviewEvidence;
  if(!pointer||pointer.state!=="captured"||(pointer.evidenceClass==="counterevidence")!==negative||!row.seq||!row.callId||row.role!=="tool"||isCounterEvidenceReceipt(row)!==negative||row.privateResultRef||
    row.historicalRead||row.retiredContextReceipt||row.skillReplayHash||sha(row.callId)!==pointer.id)return;
  const verifyRow=async()=>{
    signal.throwIfAborted();
    const live=await store.session(source.id).catch(()=>undefined);
    if(!live||scope(live)!==scope(source)||await store.object("retired-task-history",source.taskId!))return false;
    const persisted=await store.message(source.id,row.seq!);
    return !!persisted&&persisted.role==="tool"&&isCounterEvidenceReceipt(persisted)===negative&&!persisted.privateResultRef&&!persisted.historicalRead&&
      !persisted.retiredContextReceipt&&!persisted.skillReplayHash&&persisted.name===row.name&&persisted.callId===row.callId&&
      persisted.text===row.text&&JSON.stringify(persisted.reviewEvidence)===JSON.stringify(pointer);
  };
  if(!await verifyRow())return;
  const manifest=await store.object<Manifest>(evidenceSourceKind(source.id),pointer.id);
  if(!manifest||manifest.id!==pointer.id||manifest.scope!==scope(source)||manifest.call!==row.callId||manifest.tool!==row.name||
    manifest.evidenceClass!==pointer.evidenceClass||manifest.preview!==sha(row.text||"")||manifest.digest!==pointer.digest||manifest.chars!==pointer.chars||manifest.partial!==pointer.partial)return;
  let offset=0;
  for(const c of manifest.chunks||[]){
    if(c.start!==offset||!Number.isSafeInteger(c.chars)||c.chars<=0||c.chars>CHUNK||
      !c.key.startsWith(manifest.scope+":")||!/[a-f0-9]{64}$/.test(c.key))return;
    offset+=c.chars;
  }
  if(offset!==manifest.chars)return;
  const manifestHash=sha(JSON.stringify(manifest));
  const accessed=new Set<string>();
  const chunk=async(c:Chunk)=>{
    signal.throwIfAborted();
    const text=await store.object<string>(evidenceChunkKind(source.id),c.key);
    if(typeof text!=="string"||text.length!==c.chars||manifest.scope+":"+sha(text)!==c.key)throw Error("evidence chunk missing or changed");
    return text;
  };
  const current=async(checkChunks=false)=>{
    if(!await verifyRow())return false;
    const latest=await store.object<Manifest>(evidenceSourceKind(source.id),pointer.id);
    if(!latest||sha(JSON.stringify(latest))!==manifestHash)return false;
    if(checkChunks)try{
      for(const c of manifest.chunks)if(accessed.has(c.key))await chunk(c);
    }catch{return false;}
    return true;
  };
  return {
    chars:manifest.chars,digest:manifest.digest,manifestHash,partial:manifest.partial,
    async read(start:number,width:number){
      if(!await current())throw Error("evidence scope changed");
      if(start<0||start>=manifest.chars||!Number.isSafeInteger(start)||!Number.isSafeInteger(width)||width<=0||width>CHUNK)throw Error("invalid evidence range");
      let text="",base=start,until=Math.min(manifest.chars,start+width);
      // Include at most one adjacent code unit, avoiding split Unicode pairs.
      for(const c of manifest.chunks){
        if(c.start+c.chars<=Math.max(0,start-1))continue;
        if(c.start>=until+1)break;
        const full=await chunk(c);accessed.add(c.key);
        const lo=Math.max(c.start,start-1,0),hi=Math.min(c.start+c.chars,until+1);
        if(!text)base=lo;
        text+=full.slice(lo-c.start,hi-c.start);
      }
      let lo=start-base,hi=Math.min(text.length,until-base);
      if(lo>0&&/[\uDC00-\uDFFF]/.test(text[lo]!))lo--;
      if(hi<text.length&&/[\uD800-\uDBFF]/.test(text[hi-1]!))hi--;
      const result=text.slice(lo,hi), actual=base+lo;
      return {start:actual,result,next:base+hi<manifest.chars?base+hi:undefined,rangeHash:sha(result)};
    },
    current,
    async verifyAll(redact?:import("./util").Redactor){
      if(!await current())return false;
      const digest=createHash("sha256");
      let tail="",overlap=0;if(redact)for(const value of redact.values)overlap=Math.max(overlap,value.length-1);
      for(const c of manifest.chunks){const text=await chunk(c);digest.update(text);accessed.add(c.key);
        if(redact){const joined=tail+text;if(redact.text(joined)!==joined)return false;tail=overlap?joined.slice(-overlap):"";}
      }
      return digest.digest("hex")===manifest.digest&&await current();
    },
  };
}
export type OpenReviewEvidence = NonNullable<Awaited<ReturnType<typeof openReviewEvidence>>>;
