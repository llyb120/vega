/** Short local user-interaction admission for background formal commits.
 * Not a transaction lock, permission, model wait or session scheduler.
 * New foreground arrivals never extend a delivery ticket already waiting. */
type ForegroundLease={ended:boolean;end:()=>void};
type CommitTicket={blockers:readonly ForegroundLease[];finish:(error?:unknown)=>void};
const noLease=()=>{};
export const MAX_FOREGROUND_LOCAL=4;
export const MAX_FOREGROUND_LOCAL_MS=100;
const MAX_WAITING_PUBLICATIONS=128;
export class ForegroundCommitAdmission {
  private leases=new Map<string,ForegroundLease>();
  private queue:CommitTicket[]=[];
  private closed=false;
  constructor(private readonly leaseLimit=MAX_FOREGROUND_LOCAL,private readonly maxLeaseMs=MAX_FOREGROUND_LOCAL_MS){}
  /** Host-authenticated, already-arrived short local work only. Duplicates
   * never renew a lease. Deadline is a failure release, not a sleep. */
  begin(session:string,signal?:AbortSignal):()=>void {
    if(this.closed||!session||signal?.aborted||this.leases.has(session)||this.leases.size>=this.leaseLimit)return noLease;
    let timer:ReturnType<typeof setTimeout>|undefined;
    const lease:ForegroundLease={ended:false,end:()=>{
      if(lease.ended)return;
      lease.ended=true;
      if(timer!==undefined)clearTimeout(timer);
      signal?.removeEventListener("abort",lease.end);
      if(this.leases.get(session)===lease)this.leases.delete(session);
      this.drain();
    }};
    this.leases.set(session,lease);
    signal?.addEventListener("abort",lease.end,{once:true});
    timer=setTimeout(lease.end,this.maxLeaseMs);
    if(signal?.aborted)lease.end();
    return lease.end;
  }
  /** Before (never inside) the writer. FIFO tickets snapshot current
   * foreground phases. Cancellation removes a queued ticket. */
  beforePublication(signal:AbortSignal):Promise<void>{
    signal.throwIfAborted();
    if(this.closed)return Promise.reject(Error("Delivery admission closed"));
    if(!this.queue.length&&!this.leases.size)return Promise.resolve();
    return new Promise<void>((resolve,reject)=>{
      const ticket:CommitTicket={blockers:[...this.leases.values()],finish:error=>{
        signal.removeEventListener("abort",onAbort);
        error===undefined?resolve():reject(error);
      }};
      const onAbort=()=>{
        const i=this.queue.indexOf(ticket);if(i<0)return;
        this.queue.splice(i,1);ticket.finish(signal.reason||Error("Publication cancelled"));this.drain();
      };
      this.queue.push(ticket);
      signal.addEventListener("abort",onAbort,{once:true});
      if(signal.aborted){onAbort();return;}
      this.drain();
    });
  }
  private drain(){
    if(this.closed)return;
    // Bound waiting memory; progress the oldest publication under overload.
    while(this.queue.length){
      const head=this.queue[0]!;
      if(this.queue.length<=MAX_WAITING_PUBLICATIONS&&head.blockers.some(token=>!token.ended))return;
      this.queue.shift();head.finish();
    }
  }
  close(){
    if(this.closed)return;
    this.closed=true;
    for(const lease of this.leases.values())lease.end();
    for(const ticket of this.queue.splice(0))ticket.finish(Error("Delivery admission closed"));
  }
}
