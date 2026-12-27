// A capacity-blocked browser call is a suspended host operation, not a model result.
// A permit can only be surrendered when no other tool from this phase is running.
import {AsyncLocalStorage} from "node:async_hooks";
import type {TabWaitLifecycle} from "./server-tab-pool";

export type TabTaskSeat = {park():boolean;resume(signal:AbortSignal):Promise<void>};
const current=new AsyncLocalStorage<TabStageLease>();
type Pending="unscheduled"|"running"|"waiting"|"done";

export class TabStageLease {
  private held=true;
  private acquiring?:Promise<void>;
  private clockEdges: ((held:boolean)=>void)[]=[];
  // Queue residence is not tool execution time. The phase watchdog still charges
  // a mixed batch until its last runnable sibling really gives up its slot.
  executionClock(raw:()=>number=Date.now) {
    let idle=0,stoppedAt:number|undefined=this.held?undefined:raw();
    this.clockEdges.push(held=>{
      if(held&&stoppedAt!==undefined){idle+=Math.max(0,raw()-stoppedAt);stoppedAt=undefined;}
      else if(!held&&stoppedAt===undefined)stoppedAt=raw();
    });
    return ()=> (stoppedAt??raw())-idle;
  }
  constructor(private readonly reacquire: (signal:AbortSignal)=>Promise<void>,private readonly release:()=>void) {}
  static active(){return current.getStore();}
  run<T>(fn:()=>Promise<T>){return current.run(this,fn);}
  private drop(){if(this.held){this.held=false;for(const notify of this.clockEdges)notify(false);this.release();}}
  private async take(signal:AbortSignal) {
    signal.throwIfAborted();
    if(this.held)return;
    this.acquiring??=this.reacquire(signal).then(()=>{this.held=true;for(const notify of this.clockEdges)notify(true);}).finally(()=>{this.acquiring=undefined;});
    await this.acquiring;
    signal.throwIfAborted();
  }
  batch(size:number) {
    const calls:Pending[]=Array.from({length:size},()=>"unscheduled");
    const consider=()=>{
      if(calls.includes("waiting") && !calls.includes("running")) this.drop();
    };
    const start=async(i:number,signal:AbortSignal)=>{
      calls[i]="running";
      try{await this.take(signal);}catch(error){calls[i]="done";consider();throw error;}
    };
    return {
      start,
      wait:(i:number):TabWaitLifecycle=>({
        park:()=>{calls[i]="waiting";consider();},
        resume:(signal)=>start(i,signal),
      }),
      finish:(i:number)=>{calls[i]="done";consider();},
      // No turn, timer, provider request or tool may continue under a surrendered phase permit.
      finishBatch:async(signal:AbortSignal)=>{if(!signal.aborted) await this.take(signal);},
    };
  }
}
