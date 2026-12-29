import { planDeliveryGuardRows, readDeliveryGuardRows } from "./retired-task-history";
import { createHash } from "node:crypto";
import type { Message, Session, Store } from "./store";
import type { Proof } from "./delivery-review";
import { scopedFramePhase } from "./frame-evidence";
import { isSource } from "./delivery-evidence";

/** A projection alias is a route to the original child receipt, not proof in
 * its own right. Never authorize by matching a summary or guessed sequence. */
export type PhaseReceiptAlias = { projection: string; ref: string };
type Entry = { stage: Session; stageRows: readonly Readonly<Message>[]; stageProofs: readonly Proof[] };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
// Match the same receipt syntax as citedSources. A qualified child "id
// m00136" is not a main message, nor is a path or a PR reference.
const citePattern=/(?<![\w#.-])(?:([\w-]+)(?:…|\.{3})?(?=#)|([a-fA-F0-9]{4,}|main)[ \t]+(?=m\d))?([#m])(\d{1,10})(?!\w)/g;
export function requestedMainRefs(texts:readonly string[]) {
  const refs=new Set<number>();
  for(const text of texts) {
    let priorEnd=-1,priorMain=false;
    for(const m of text.matchAll(citePattern)) {
      const [,prefix,label,marker,digits]=m,begin=m.index!,n=Number(digits);
      const grouped=priorEnd>=0&&/^[ \t]*[\/+、,，][ \t]*$/.test(text.slice(priorEnd,begin));
      const before=text.slice(Math.max(0,begin-72),begin);
      const external=(before.endsWith("/")&&!grouped)||/^(?:PR|MR|issue|RFC)$/i.test(prefix||"")||
        /(?:\b(?:PR|MR|issue|RFC)|pull request)\s*$/i.test(before);
      const main:boolean=!external&&(prefix==="main"||label==="main"||(!prefix&&!label&&((marker==="m"&&digits.length>=5)||(grouped&&priorMain))));
      if(main&&positive(n))refs.add(n);
      priorEnd=begin+m[0].length;priorMain=main;
    }
  }
  return refs;
}
function projection(row: Readonly<Message>|undefined,boundary:number) {
  const w=row?.phaseWork,p=w?.phase;
  if(!row||row.role!=="user"||row.error||row.runtime||row.retiredContextReceipt||row.historicalRead||row.privateResultRef||
    !positive(row.seq)||row.seq<=boundary||!positive(row.phaseObservation)||!w?.stage||!w.id||
    !p?.callId||!positive(p.seq)||p.seq<=boundary||p.seq>=row.seq||
    !["browser_agent","code_agent","ui_polish_agent"].includes(p.name)||
    row.agentPhase?.seq!==p.seq||row.agentPhase?.name!==p.name||row.agentPhase?.callId!==p.callId)return;
  return {seq:row.seq,stage:w.stage,obs:row.phaseObservation,phase:p,id:w.id};
}
function dispatch(row:Readonly<Message>|undefined,p:NonNullable<ReturnType<typeof projection>>) {
  if(!row||row.seq!==p.phase.seq||row.role!=="assistant"||row.error||row.runtime||row.retiredContextReceipt)return;
  const calls=row.calls?.filter(c=>c.id===p.phase.callId&&["delegate","send_message",p.phase.name].includes(c.name))||[];
  return calls.length===1?calls[0]:undefined;
}
function inRun(stage:Session,p:NonNullable<ReturnType<typeof projection>>,boundary:number) {
  if(stage.id!==p.stage||stage.phaseRole!==p.phase.name||p.obs<=(stage.checkpointSeq||0)||p.phase.seq<=boundary)return false;
  const runs=stage.phaseRuns;
  if(!runs?.length||runs.some((r,i)=>!positive(r.seq)||!positive(r.startMsgSeq)||
    (i>0&&(r.seq<=runs[i-1]!.seq||r.startMsgSeq!<=runs[i-1]!.startMsgSeq!))))return false;
  const found=runs.findIndex(r=>r.seq===p.phase.seq&&r.callId===p.phase.callId);
  return found>=0&&p.obs>=runs[found]!.startMsgSeq!&&p.obs<(runs[found+1]?.startMsgSeq??Number.MAX_SAFE_INTEGER);
}
const usable=(p:Proof)=>isSource(p)&&!p.navigationError&&!p.temporaryStylePatch&&!p.offlineSandbox;

export async function phaseReceiptAliases(store:Store,root:Session,boundary:number,rows:readonly Readonly<Message>[],
  entries:readonly (Entry|undefined)[],proofs:readonly Proof[],raw:ReadonlyMap<Proof,string>,wanted:ReadonlySet<number>,waived:readonly string[]|undefined) {
  const aliases=new Map<string,string>();
  const bindings:{p:NonNullable<ReturnType<typeof projection>>;dispatchHash:string;receiptHash:string}[]=[];
  // Inspect only explicitly cited projections, bounded, indexed by seq.
  const targets=rows.flatMap(r=>{
    const p=wanted.has(r.seq||0)&&projection(r,boundary);
    return p?[p]:[];
  }).slice(0,256);
  const stored=new Map<number,Message>();
  const seqs=[...new Set(targets.flatMap(p=>[p.seq,p.phase.seq]))];
  for(let i=0;i<seqs.length;i+=200)for(const r of await store.messagesBySeqs(root.id,seqs.slice(i,i+200)))stored.set(r.seq!,r);
  for(const p of targets) {
    const persisted=projection(stored.get(p.seq),boundary),call=dispatch(stored.get(p.phase.seq),p);
    if(!persisted||hash(persisted)!==hash(p)||!call||waived?.includes(p.stage))continue;
    const candidates=entries.filter(e=>e?.stage.id===p.stage&&inRun(e.stage,p,boundary));
    const entry=candidates[0];
    if(!entry||!scopedFramePhase(root,entry.stage)||candidates.some(e=>e&&hash(e.stage.phaseRuns)!==hash(entry.stage.phaseRuns)))continue;
    const child=entry.stageRows.filter(r=>r.seq===p.obs&&r.role==="tool"&&!r.error&&!r.retiredContextReceipt&&!r.historicalRead&&!r.privateResultRef);
    if(child.length!==1)continue;
    const ref=p.stage+"#"+p.obs;
    const proof=entry.stageProofs.find(q=>q.ref===ref&&usable(q)&&raw.get(q));
    if(!proof||!proofs.some(q=>q.ref===ref&&usable(q)))continue;
    const projectionRef="main#"+p.seq;
    if(proofs.some(q=>q.ref===projectionRef)||aliases.has(projectionRef))continue;
    aliases.set(projectionRef,ref);
    bindings.push({p,dispatchHash:hash(call),receiptHash:hash(child[0])});
  }
  const mappings:PhaseReceiptAlias[]=[...aliases].map(([projection,ref])=>({projection,ref}));
  async function current() {
    // Re-read precise provenance before any acceptance, including retry and
    // asynchronously returned decisions. The existing scope fence is separate.
    if(!bindings.length)return true;
    const plan=planDeliveryGuardRows(bindings.flatMap(({p})=>[
      {session:root.id,seqs:[p.seq,p.phase.seq]},{session:p.stage,seqs:[p.obs]}]));
    const live=plan?await readDeliveryGuardRows(store,plan,bindings.map(({p})=>p.stage)):undefined;
    for(const b of bindings) {
      const {p}=b;
      const [rootRow,author,stage,receipt]=live?[
        live.get(root.id)?.rows.get(p.seq),live.get(root.id)?.rows.get(p.phase.seq),
        live.get(p.stage)?.source,live.get(p.stage)?.rows.get(p.obs),
      ]:await Promise.all([
        store.message(root.id,p.seq),store.message(root.id,p.phase.seq),
        store.session(p.stage).catch(()=>undefined),store.message(p.stage,p.obs),
      ]);
      const actual=projection(rootRow,boundary),call=dispatch(author,p);
      if(!actual||hash(actual)!==hash(p)||!call||hash(call)!==b.dispatchHash||
        !stage||!scopedFramePhase(root,stage)||!inRun(stage,p,boundary)||!receipt||hash(receipt)!==b.receiptHash)return false;
    }
    return true;
  }
  return {aliases,mappings,current};
}
