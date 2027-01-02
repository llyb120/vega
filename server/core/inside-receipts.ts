import type {Message} from "./store";

// Only a host-authored pre-upgrade, unexecuted gate receipt is eligible for
// legacy pairing. Its contents are never verifier evidence.
export const legacyInsideRefusal=(r:Readonly<Message>)=>r.role==="tool" && r.name==="split_work" &&
  r.codingGate===true && r.error===true && r.insideWaveSeq===undefined && Array.isArray(r.insideChanged) &&
  !r.insideChanged.length && !!r.callId && !!r.seq && !r.privateResultRef && !r.skillReplayHash &&
  !r.historicalRead && !r.retiredContextReceipt;

// A provider may recycle a tool-call ID across turns. Keep each outstanding
// admission by its durable author sequence; a later join cannot close it.
// Old receipts have no sequence binding: accept only an unambiguous pair.
export class InsideAdmissions {
  private open=new Map<number,string>();
  private seen=new Set<string>();
  private legacy?:{seq:number;id:string};
  get first(){return this.open.keys().next().value;}
  observe(r:Readonly<Message>) {
    if(r.role==="assistant"){
      this.legacy=undefined;
      for(const c of r.calls||[]){
        if(c.name!=="split_work")continue;
        if(r.insideWave && r.seq){
          this.open.set(r.seq,c.id);
          if(r.insideWaveSeq===undefined && r.calls?.length===1 && !this.seen.has(c.id))this.legacy={seq:r.seq,id:c.id};
        }
        this.seen.add(c.id);
      }
    }else if(r.role==="tool" && r.name==="split_work" && Array.isArray(r.insideChanged) &&
        !r.privateResultRef && !r.skillReplayHash && !r.historicalRead && !r.retiredContextReceipt && r.seq && r.callId){
      // Old hosts also marked a gate refusal as an empty join. Recognize only
      // the adjacent, unambiguous legacy pair, never prose or a new admission.
      if(r.codingGate || (r.error && !r.insideChanged.length && r.insideWaveSeq===undefined)){
        if(!legacyInsideRefusal(r) || !this.legacy || this.legacy.seq+1!==r.seq)return false;
      }
      const seq=r.insideWaveSeq ?? (this.legacy?.id===r.callId?this.legacy.seq:undefined);
      if(seq && seq<r.seq && this.open.get(seq)===r.callId)return this.open.delete(seq);
    }
    return false;
  }
}
