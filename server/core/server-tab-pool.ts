// One broker per Vega server, above the separate private user profiles. Never store URLs,
// page contents, cookie data, credentials, or task/session text in its durable ledger.
import { createHash,randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { Store } from "./store";
import { Mutex } from "./db";

export function serverTabLimit(env = process.env): number | undefined {
  const raw = env.VEGA_SERVER_PREVIEW_TAB_LIMIT?.trim();
  if (!raw) return;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(+raw) || +raw <= 0 || +raw > 10000)
    throw Error("VEGA_SERVER_PREVIEW_TAB_LIMIT must be an integer between 1 and 10000");
  return +raw;
}
type Status = "queued" | "sending" | "live" | "cancelled" | "closed";
type Request = { key: string; owner: string; profile: string; signature?: string; state: Status; at: number; tag?: string };
type Profile = { key: string; tags: string[] };
type Ledger = { version: 1; last: string; requests: Request[]; profiles: Profile[] };
const digest = (values: string[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const empty = (): Ledger => ({version:1, last:"", requests:[], profiles:[]});
const count = (state: Ledger) => state.profiles.reduce((n,p)=>n+p.tags.length,0) + state.requests.filter(r=>r.state==="sending").length;
// Optional execution-scheduler hooks. A wakeup is not a reservation. resume() runs
// while the key has yielded its position as a grant candidate and holds no
// database/physical/profile lease: another authorized actor may still close/open.
// Called serially by this exact open(); release must cover only this actor's permits.
export type TabWaitLifecycle = {
  park(): void | Promise<void>;
  resume(signal: AbortSignal): void | Promise<void>;
};
export type NativeStartupFence=<T>(spawn:()=>T)=>Promise<T>;
export type PhysicalTabFence = <T>(send:()=>Promise<T>, beforeSend?:()=>void)=>Promise<T>;
export type PhysicalTabOpen = (fence:PhysicalTabFence)=>Promise<Record<string,any>>;
class CensusStaleBeforeSend extends Error {}
export type RuntimeTabAdmission = (signal:AbortSignal,run:PhysicalTabOpen)=>Promise<Record<string,any>>;
class BeforePhysicalCreate extends Error {
  constructor(readonly value:unknown,readonly isResult=false){super("Physical tab creation was not sent");}
}
export type RuntimeTabKey=Pick<Options,"owner"|"profile"|"request"|"scope"|"signature">;
type Options = { bootstrap?:true; resumeOnly?:true; lifecycle?: TabWaitLifecycle; owner: string; profile: string; request: string; scope: string; signature?: string; signal: AbortSignal; authorize: () => Promise<boolean> };
type Source = { inventory: () => Promise<string[]>; active: () => boolean; preparing?:()=>boolean };
// A host-side permission/caller withdrawal is not a native startup fault.
export class TabAdmissionCancelled extends Error {
  constructor(){super("本次新建标签请求已取消或权限已变化");}
}
const noAccess = () => new TabAdmissionCancelled();
const uncertain = () => Error("先前的新建请求可能已执行；不会重复创建标签");
const validate = (tags: unknown): tags is string[] =>
  Array.isArray(tags) && tags.every(s=>typeof s==="string" && !!s && s.length<=256) && new Set(tags).size===tags.length;

/**
 * The supported server is single-active (MySQL has the existing singleton lock).
 * All capacity decisions are persisted inside short writer transactions (SQLite BEGIN IMMEDIATE);
 * callbacks, Chrome I/O and waiting never take place in a Store transaction.
 * Other brokers on *different databases* are not a distributed host quota.
 */
export class ServerTabPool {
  readonly storageKey: string;
  private sources = new Map<string, Source>();
  private checked = new Map<string,number>();
  private locks = new Map<string, Mutex>();
  private version = 0;
  private listeners = new Set<() => void>();
  private waiting = new Set<string>();
  private resuming = new Set<string>();
  private stopped = false;
  private stopping = new AbortController();
  // Only inventory-affecting events change this token; queue activity must not
  // invalidate coalesced reads. Every newly attached source starts uncounted.
  private censusEpoch = 0;
  private reconciling?: Promise<number>;
  constructor(private store: Store, readonly limit: number, host = process.env.VEGA_SERVER_RESOURCE_HOST || hostname(), private refreshMs = 750) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw Error("Invalid server tab limit");
    this.storageKey = "browser-tab-capacity:" + digest([host]);
  }
  private lock(key:string) {
    let m = this.locks.get(key);
    if (!m) { m = new Mutex(); this.locks.set(key,m); }
    return m;
  }
  private transaction<T>(fn:(l:Ledger)=>T):Promise<T> {
    if (this.store.db.inTransaction) throw Error("Tab admission must run outside caller transactions");
    return this.store.transaction(async()=>{
      const l = await this.store.get(this.storageKey, empty());
      if (l.version!==1 || !Array.isArray(l.requests) || !Array.isArray(l.profiles)) throw Error("Unsupported tab capacity ledger");
      const before=JSON.stringify(l);
      const result=fn(l);
      if (JSON.stringify(l)!==before) await this.store.put(this.storageKey,l);
      return result;
    });
  }
  changed(profile?:string) {
    ++this.censusEpoch;
    if (profile) this.checked.delete(profile); else this.checked.clear();
    this.wake();
  }
  private wake() { this.version++; for(const fn of [...this.listeners]) fn(); }
  // For a permanently dead process only. Never infer death from a stopped task, a disconnected
  // extension, a close request, an empty cached tab list, or expiry of a heartbeat.
  async confirmedExit(profile:string, source: Source) {
    if (this.sources.get(profile)!==source) return;
    await this.lock(profile).run(async()=>{
      if (this.sources.get(profile)!==source) return;
      await this.transaction(l=>{
        l.profiles=l.profiles.filter(p=>p.key!==profile);
        for(const r of l.requests) if(r.profile===profile && (r.state==="live"||r.state==="sending"||r.state==="queued")) {
          r.state=r.state==="queued"?"cancelled":"closed"; r.at=Date.now();
        }
      });
      this.sources.delete(profile); this.changed(profile);
    });
    this.wake();
  }
  hasProfile(profile:string) { return this.sources.has(profile); }
  attach(profile:string, source:Source) {
    if (this.sources.has(profile) && this.sources.get(profile)!==source) throw Error("Browser profile already attached");
    if (this.sources.get(profile)===source) return;
    this.sources.set(profile,source);
    this.changed(profile);
  }
  private async read(profile:string, source:Source) {
    // Startup already owns its conservative sending charge. Other profiles
    // do not wait for a cold profile's process/extension while making grants.
    if(source.preparing?.())return;
    await this.lock(profile).run(async()=>{
      if (this.sources.get(profile)!==source) return;
      // A not-yet-started profile is not evidence that an old process died.
      // Retain prior charges. Its startup acquires a separate sending slot.
      if(source.preparing?.())return;
      if (!source.active()) throw Error("Managed browser inventory is unavailable");
      // Collapse heartbeat sweeps from simultaneous HTTP waiters. Native tab-change
      // notifications invalidate this entry immediately; HTTP-only clients fall back to
      // one shared census per interval, not a full sweep per queued user.
      if ((this.checked.get(profile) || 0) > Date.now()-this.refreshMs) return;
      const generation=this.version;
      const tags=await source.inventory();
      if (!source.active() || this.sources.get(profile)!==source || !validate(tags)) throw Error("Incomplete physical tab inventory");
      await this.transaction(l=>{
        const p=l.profiles.find(p=>p.key===profile);
        if (p) p.tags=tags; else l.profiles.push({key:profile,tags});
        for (const r of l.requests) if(r.profile===profile && r.state==="live" && !tags.includes(r.tag!)) {
          r.state="closed"; r.at=Date.now();
        }
      });
      if(generation===this.version)this.checked.set(profile,Date.now());
    });
  }
  async refresh() {
    // An in-flight list of sources is a snapshot, not proof about a profile that
    // attached since the sweep started. Reuse reads for unchanged profiles.
    for(;;) {
      this.stopping.signal.throwIfAborted();
      if(!this.reconciling) this.reconciling=(async()=>{
        // A missed sample is not an empty profile; disconnected profiles remain charged.
        const epoch=this.censusEpoch;
        await Promise.all([...this.sources].map(([k,s])=>this.read(k,s)));
        return epoch;
      })().finally(()=>{this.reconciling=undefined});
      const checked=await this.reconciling;
      if(checked===this.censusEpoch) return checked;
    }
  }
  private async pause(signal:AbortSignal, version:number) {
    if (version!==this.version) return;
    signal.throwIfAborted();
    await new Promise<void>((resolve,reject)=>{
      const done=()=>{cleanup();resolve();}, abort=()=>{cleanup();reject(signal.reason);};
      const timer=setTimeout(done,this.refreshMs);
      const cleanup=()=>{clearTimeout(timer);this.listeners.delete(done);signal.removeEventListener("abort",abort);};
      this.listeners.add(done); signal.addEventListener("abort",abort,{once:true});
      if(signal.aborted) abort();
    });
  }
  private disposition(l:Ledger,key:string):string|boolean {
    const r=l.requests.find(row=>row.key===key);
    if(!r) throw noAccess();
    if(r.state==="live") return r.tag!;
    if(r.state==="sending") throw uncertain();
    if(r.state!=="queued") throw noAccess();
    const q=l.requests.filter(x=>x.state==="queued" && this.waiting.has(x.key) && !this.resuming.has(x.key));
    const owners=[...new Set(q.map(x=>x.owner))];
    const nextOwner=owners[(owners.indexOf(l.last)+1)%owners.length];
    return count(l)<this.limit && q.find(x=>x.owner===nextOwner)?.key===key;
  }
  private queueKey(o:RuntimeTabKey){return digest([o.owner,o.profile,o.scope,o.request]);}
  // Capability discovery for trusted recovery code only. A positive lookup is
  // NOT authority to re-execute; resumeOnly and the caller's live auth guard
  // must still hold at actual dispatch. Never disclose another request's state.
  async knownUnsent(o:RuntimeTabKey):Promise<boolean>{
    const key=this.queueKey(o);
    if(this.stopped || this.waiting.has(key) || !o.signature)return false;
    const ledger=await this.store.get(this.storageKey,empty());
    const entry=ledger.version===1 && Array.isArray(ledger.requests) && ledger.requests.find(row=>row.key===key);
    return !!entry && entry.state==="queued" && entry.signature===o.signature && entry.at>=Date.now()-86400000;
  }
  // The actual assistant invocation can exist before a cold browser is
  // ready. Keep that original operation durably queued without consuming any
  // physical capacity. Only the independent native startup takes a permit.
  // An existing ambiguous/sent/cancelled request is never made replayable.
  async registerOriginal(o:RuntimeTabKey,signal:AbortSignal,authorize:()=>Promise<boolean>,resumeOnly=false){
    signal.throwIfAborted();
    if(this.stopped || !o.signature || !await authorize())throw noAccess();
    signal.throwIfAborted();
    await this.transaction(l=>{
      if(this.stopped||this.waiting.has(this.queueKey(o)))throw noAccess();
      const key=this.queueKey(o),old=l.requests.find(r=>r.key===key);
      if(old){
        if(old.state!=="queued"||old.signature!==o.signature||resumeOnly&&old.at<Date.now()-86400000)throw uncertain();
      }else{
        if(resumeOnly)throw noAccess();
        l.requests.push({key,owner:digest([o.owner]),profile:o.profile,signature:o.signature,state:"queued",at:Date.now()});
      }
    });
  }
  async cancelOriginal(o:RuntimeTabKey){
    const key=this.queueKey(o);
    await this.transaction(l=>{
      const r=l.requests.find(x=>x.key===key);
      if(r?.state==="queued" && r.signature===o.signature && !this.waiting.has(key)){
        r.state="cancelled";r.at=Date.now();
      }
    });this.wake();
  }
  async open(opts:Options, create:(assertCurrent:()=>void)=>Promise<string|string[]>):Promise<string> {
    if(this.stopped) throw noAccess();
    const signal=AbortSignal.any([opts.signal,this.stopping.signal]);
    const source=this.sources.get(opts.profile);
    if(!source) throw Error("Managed browser profile unavailable");
    const key=this.queueKey(opts), owner=digest([opts.owner]);
    const check=async()=>{ signal.throwIfAborted(); if (this.sources.get(opts.profile)!==source||!await opts.authorize()) throw noAccess(); signal.throwIfAborted(); };
    let registered=false, admitted=false, parked=false;
    const park=async()=>{
      if(opts.lifecycle && !parked){await opts.lifecycle.park();parked=true;}
    };
    try {
      await check();
      // Only connected consumers take part in scheduling. A persisted queue entry can be
      // reattached by the same authorized request; no retained instruction is run unattended.
      if(this.waiting.has(key)) throw Error("同一新建请求已在等待中");
      this.waiting.add(key); registered=true;
      await this.transaction(l=>{
        const expiry=Date.now()-86400000;
        l.requests=l.requests.filter(r=>!((r.state==="cancelled"||r.state==="closed"||r.state==="queued"&&!this.waiting.has(r.key))&&r.at<expiry));
        const old=l.requests.find(r=>r.key===key);
        if(opts.resumeOnly && (!old || old.state!=="queued" || !opts.signature || old.signature!==opts.signature || old.at<expiry)) throw noAccess();
        if(old && old.signature!==opts.signature) throw Error("新建请求参数已变化，不能重放");
        if (!old) l.requests.push({key,owner,profile:opts.profile,signature:opts.signature,state:"queued",at:Date.now()});
      });
      admitted=true;
      let lastAuthorityCheck=0;
      for(;;) {
        signal.throwIfAborted();
        if(Date.now()-lastAuthorityCheck>=1000){await check();lastAuthorityCheck=Date.now();}
        const generation=this.version;
        let checked:number;
        try { checked=await this.refresh(); } catch {
          // Unknown physical occupancy is a reason to keep waiting, not a model failure/retry.
          // The authorized caller may still cancel; no write lock is retained.
          await park();await this.pause(signal,generation); continue;
        }
        if(parked) {
          const canResume=await this.transaction(l=>this.disposition(l,key));
          if(canResume===false){await this.pause(signal,generation);continue;}
          this.resuming.add(key);this.wake();
          try {await opts.lifecycle!.resume(signal);parked=false;}
          finally {this.resuming.delete(key);this.wake();}
          await check();
          // Occupancy, the queue and this profile may have changed during resume.
          // Never dispatch from a wakeup or bypass the final atomic grant.
          continue;
        }
        const result=await this.lock(opts.profile).run(async()=>{
          signal.throwIfAborted();
          const granted=await this.transaction(l=>{
            if(checked!==this.censusEpoch) return false;
            const decision=this.disposition(l,key);
            if(decision!==true) return decision;
            const r=l.requests.find(row=>row.key===key)!;
            r.state="sending"; r.at=Date.now(); l.last=owner;
            return true;
          });
          if (granted!==true) return granted;
          // If cancelled before physical send, this particular lease is known unsent.
          try { await check(); } catch(error) {
            await this.transaction(l=>{const r=l.requests.find(r=>r.key===key)!;r.state="cancelled";r.at=Date.now();});
            throw error;
          }
          // Authorization may have awaited outside the transaction. A new source
          // or a native tab event in that gap invalidates the census too. We
          // know this dispatch hasn't been issued: requeue the same request.
          if(checked!==this.censusEpoch) {
            await this.transaction(l=>{const r=l.requests.find(r=>r.key===key)!;r.state="queued";r.at=Date.now();});
            return false;
          }
          let opened:string|string[];
          try {opened=await create(()=>{
            if(checked!==this.censusEpoch) throw new CensusStaleBeforeSend();
            signal.throwIfAborted();
          });} catch(error) {
            if(error instanceof CensusStaleBeforeSend){
              await this.transaction(l=>{const r=l.requests.find(row=>row.key===key)!;r.state="queued";r.at=Date.now();});
              return false;
            }
            if (error instanceof BeforePhysicalCreate)
              await this.transaction(l=>{const r=l.requests.find(r=>r.key===key)!;r.state="cancelled";r.at=Date.now();});
            // Only our non-user-constructible sentinel proves pre-wire failure.
            // An external bridge or renderer error never frees an ambiguous slot.
            throw error;
          }
          const tags=Array.isArray(opened)?opened:[opened];
          if((Array.isArray(opened)!==!!opts.bootstrap)||!validate(tags))throw uncertain();
          const tag=tags[0];
          await this.transaction(l=>{
            const r=l.requests.find(row=>row.key===key)!;
            r.tag=tag; r.state=tags.length?"live":"closed"; r.at=Date.now();
            const p=l.profiles.find(p=>p.key===opts.profile);
            if(!p)l.profiles.push({key:opts.profile,tags:[...tags]});
            else if(opts.bootstrap)p.tags=[...tags];
            else if(!p.tags.includes(tag))p.tags.push(tag);
          });
          // A startup census, never an ordinary Create, can prove zero pages.
          return tag||"";
        });
        if(result!==false) { await check(); return result; }
        await park();await this.pause(signal,generation);
      }
    } finally {
      if(registered) {
        this.waiting.delete(key);
        // Never free a request that may already have created a page.
        if(admitted)await this.transaction(l=>{const r=l.requests.find(r=>r.key===key);if(r?.state==="queued" && (!this.stopped || opts.signal.aborted)) {r.state="cancelled";r.at=Date.now();}});
        this.wake();
      }
    }
  }
  // A cold process can create a default tab before its extension connects.
  // Reserve one physical slot *before* spawning it; immediately replace that
  // charge with the complete native census (which can prove no page). Never
  // auto-replay unknown boot requests or use absent extension data as proof.
  async startProfile(profile:string,source:Source,signal:AbortSignal,authorize:()=>Promise<boolean>,
    start:(spawnFence:NativeStartupFence)=>Promise<string[]>):Promise<void>{
    this.attach(profile,source);
    let sent=false;
    try{
      await this.open({owner:profile,profile,scope:tabScope("native-profile-start",profile),request:randomUUID(),
        bootstrap:true,signal,authorize},async assertCurrent=>{
        try{
          const pages=await start(async send=>{
            // Profile preparation can take seconds after the earlier grant.
            // Reauthorize at the same coroutine edge as the native spawn.
            if(!await authorize())throw noAccess();
            signal.throwIfAborted();assertCurrent();sent=true;return send();
          });
          if(!sent)throw Error("Managed startup never reached its physical spawn");
          return pages;
        }catch(error){
          if(!sent && !(error instanceof CensusStaleBeforeSend))throw new BeforePhysicalCreate(error);
          throw error;
        }
      });
    }catch(error){if(error instanceof BeforePhysicalCreate)throw error.value;throw error;}
    finally{
      // A queued/cancelled startup has no live profile to leave behind; do not
      // clear any old durable physical charges merely because launch was cancelled.
      if(!sent && this.sources.get(profile)===source){this.sources.delete(profile);this.changed(profile);}
    }
  }
  // Run normalized Chrome.create under the same broker as task previews. Entering
  // the original Chrome gates is delayed until capacity is available. Only a
  // verified marker at the actual bridge call distinguishes pre-send from possibly-sent.
  runtime(opts:Omit<Options,"signal">):RuntimeTabAdmission {
    return async(signal,run)=>{
      let result: Record<string,any>|undefined, sent=false;
      try {
        const tag=await this.open({...opts,signal},async(assertCurrent)=>{
          sent=false;result=undefined;
          try {
            result=await run(async (send,beforeSend)=>{
              signal.throwIfAborted();
              if(!await opts.authorize()) throw noAccess();
              assertCurrent();beforeSend?.();sent=true;return send();
            });
          } catch(error) {if(!sent && !(error instanceof CensusStaleBeforeSend)) throw new BeforePhysicalCreate(error);throw error;}
          if(!sent) throw new BeforePhysicalCreate(result,true);
          return String(result.tabTag || result.tab || "");
        });
        return result ?? {tab:tag,tabTag:tag,alreadyOpened:true};
      } catch(error) {
        if(error instanceof BeforePhysicalCreate){
          if(error.isResult) return error.value as Record<string,any>;
          throw error.value;
        }
        throw error;
      }
    };
  }
  close() { this.stopped=true; this.stopping.abort(noAccess()); this.wake(); }
}

// The scope hash prevents a reused id from creating a tab for a different task/URL.
// It is not a browser profile key and contains no reversible URL or principal secret.
export const tabScope = (...values:string[]) => digest(values);
