import { createHash,randomUUID } from "node:crypto";
import { outsideTransaction,Sqlite } from "./db";
import { mkdir,lstat,realpath,chmod } from "node:fs/promises";
import { join,resolve } from "node:path";
import { historyPublicationGrant,taskConversationUser } from "./bot-sharing";
import { retiredContext } from "./retired-task-history";
import type { Store,Session } from "./store";
import { RawCapture,type RawCollector,type RawMeta,type RawRecord,type RawScope } from "./provider-raw-tap";
import { ProviderRawScanner } from "./provider-raw-scanner";
import { privateDiagnosticStorage } from "./provider-raw-storage";

const TTL=24*60*60*1000;
const sha=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const safeId=(s:string,secrets:readonly string[])=> /^[\w.:[\]+/-]{1,256}$/.test(s)&&!secrets.some(v=>s.includes(v))?s:"unknown";
type Entry={meta:RawMeta;bytes:number};
type Stored={meta:RawMeta;bodyBase64?:string};
type Limits={response:number;memory:number;userMemory:number;pending:number;disk:number;userDisk:number;rows:number;userRows:number};
const defaults:Limits={response:1<<20,memory:16<<20,userMemory:4<<20,pending:32,disk:32<<20,userDisk:8<<20,rows:128,userRows:32};

/** Exact, current private diagnostic authority. BOT owner is NOT the shared DM actor.
 * Shared-created tasks are deliberately excluded: their existing task diagnostic ACL
 * does not establish that their private provider stream belongs to the BOT owner. */
export async function rawScope(store:Store,id:string,turn:string):Promise<RawScope|undefined>{
  const s=await store.session(id).catch(()=>undefined);
  if(!s?.ownerId||s.groupId||s.taskGroupId||s.readOnly)return;
  const cut=await retiredContext(store,id);if(cut?.whole)return;
  const epoch=await store.object<string>("provider-raw-session-epoch-v1",id);
  const actor=s.botUserId||s.ownerId;
  const user=await store.one("SELECT role,disabled,createdAt FROM web_users WHERE id=?",actor);
  if(!user||user.disabled||user.role==="viewer")return;
  let grant="",rootCut:string|undefined,rootEpoch:string|undefined,taskCreator:string|undefined;
  if(s.employeeId){
    const p=s.employeeId==="default"?await store.get<any>("employee",undefined):await store.object<any>("employee",s.employeeId);
    if(!p||p.ownerId!==s.ownerId)return;
    if(s.taskId){
      if(s.botUserId)return;
      const row=await store.employeeTask(s.taskId),t=row?.task;
      if(row?.employee!==s.employeeId||!t||t.group||taskConversationUser(t,p.ownerId)!==actor)return;
      taskCreator=actor;
      const roots=[t.workSession,t.computerSession].filter(Boolean);
      if(!roots.includes(s.id)){
        if(!s.phaseRole||!s.phaseParent||s.phaseParent!==s.stageSource||!roots.includes(s.phaseParent))return;
        const root=await store.session(s.phaseParent).catch(()=>undefined);
        if(!root||root.ownerId!==s.ownerId||root.employeeId!==s.employeeId||root.taskId!==s.taskId||root.groupId||root.taskGroupId)return;
        const rc=await retiredContext(store,root.id);if(rc?.whole)return;rootCut=rc?.generation;rootEpoch=await store.object<string>("provider-raw-session-epoch-v1",root.id);
      }
    }else{
      if(s.phaseRole||s.stageSource||s.phaseParent)return;
      if(!s.botUserId&&p.chatSession!==s.id)return;
    }
    grant=(await historyPublicationGrant(store,s.employeeId,s.ownerId,actor,s.botUserId?s.id:undefined))||"";
    if(!grant)return;
  }else if(s.botUserId||s.taskId||s.phaseRole||s.stageSource||s.phaseParent)return;
  else grant=String(user.role);
  // No grant token or source text is persisted; only its exact incarnation digest.
  return {actor,owner:s.ownerId,session:s.id,employee:s.employeeId,task:s.taskId,generation:cut?.generation,turn,
    stamp:sha([s.id,s.createdAt,s.ownerId,s.employeeId,s.taskId,s.botUserId,s.stageSource,s.phaseParent,user.createdAt,actor,taskCreator,grant,cut?.generation,rootCut,epoch,rootEpoch])};
}
const same=(a:RawScope,b:RawScope|undefined)=>!!b&&a.actor===b.actor&&a.session===b.session&&a.stamp===b.stamp;

export class ProviderRawJournal implements RawCollector{
  private pending:RawRecord[]=[];
  private reservations=new Map<string,number>();
  private reserved=0;private count=0;
  private recent=new Map<string,RawMeta>();
  private busy=false;private closed=false;private timer?:ReturnType<typeof setTimeout>;private janitor?:ReturnType<typeof setInterval>;
  private running?:Promise<void>;
  private database?:Promise<Sqlite>;
  private scanner=new ProviderRawScanner();
  private reading=0;
  private purgeRequested=false;
  private storagePaths(){const dir=join(this.store.files.root,".provider-raw-v1");return {dir,file:join(dir,"diagnostics.sqlite")};}
  private async privateStorage(){const {dir,file}=this.storagePaths();return privateDiagnosticStorage(dir,file);}
  constructor(private store:Store,private limits:Limits=defaults,private now=Date.now,readonly enabled=process.env.VEGA_RAW_PROVIDER_RESPONSES!=="off"){
    if(enabled)this.startJanitor();
    // Turning capture off does not keep old data around indefinitely. Never
    // create a fresh diagnostic DB for an otherwise disabled installation.
    else void outsideTransaction(()=>lstat(join(store.files.root,".provider-raw-v1","diagnostics.sqlite"))).then(s=>{if(!this.closed&&s.isFile()&&!s.isSymbolicLink())this.startJanitor();}).catch(()=>{});
  }
  private startJanitor(){this.schedule();this.janitor=outsideTransaction(()=>setInterval(()=>this.schedule(),10*60*1000));this.janitor.unref?.();}
  async prepare(s:Session){if(!this.enabled||this.closed)return;return outsideTransaction(()=>rawScope(this.store,s.id,randomUUID())).catch(()=>undefined);}
  private remember(m:RawMeta){
    this.recent.set(m.requestId,{...m,counts:{...m.counts}});
    while(this.recent.size>128)this.recent.delete(this.recent.keys().next().value!);
  }
  begin(scope:RawScope,requestId:string,provider:string,model:string,api:string,secrets:readonly string[]){
    if(!this.enabled||this.closed)return;
    const at=this.now(),m:RawMeta={...scope,requestId,provider:safeId(provider,secrets),model:safeId(model,secrets),api:safeId(api,secrets),at,expiresAt:at+TTL,state:"incomplete",observedBytes:0,eof:false,counts:{frames:0,textChars:0,reasoningChars:0,callFragments:0}};
    const used=this.reservations.get(scope.actor)||0,cap=this.limits.response;
    if(this.count>=this.limits.pending||this.reserved+cap>this.limits.memory||used+cap>this.limits.userMemory){
      m.state="dropped_capacity";this.remember(m);return;
    }
    this.count++;this.reserved+=cap;this.reservations.set(scope.actor,used+cap);
    try{return new RawCapture(m,secrets,cap,r=>{
      if(this.closed){this.release(r.meta.actor);return;}
      this.pending.push(r);this.schedule();
    });}catch{this.release(scope.actor);m.state="dropped_capacity";this.remember(m);}
  }
  private release(actor:string){this.count--;this.reserved-=this.limits.response;const used=(this.reservations.get(actor)||0)-this.limits.response;if(used>0)this.reservations.set(actor,used);else this.reservations.delete(actor);}
  private schedule(){
    if(this.closed||this.busy||this.timer)return;
    this.timer=outsideTransaction(()=>setTimeout(()=>{this.timer=undefined;this.busy=true;
      this.running=this.batch().catch(()=>{}).finally(()=>{this.busy=false;if(this.pending.length||this.purgeRequested)this.schedule();});
    },0));this.timer.unref?.();
  }
  private db(){
    return this.database??=outsideTransaction(async()=>{
      const root=this.store.files.root,{dir,file}=this.storagePaths();
      await mkdir(dir,{recursive:true,mode:0o700});
      const stat=await lstat(dir);
      if(!stat.isDirectory()||stat.isSymbolicLink()||resolve(await realpath(dir))!==resolve(await realpath(root),".provider-raw-v1"))throw Error("Invalid diagnostic directory");
      if(process.platform!=="win32"){if(process.getuid?.()!==stat.uid)throw Error("Invalid diagnostic owner");await chmod(dir,0o700);}
      for(const p of [file,file+"-wal",file+"-shm",file+"-journal"]){
        const existing=await lstat(p).catch(e=>{if(e.code==="ENOENT")return;throw e;});
        if(existing&&(!existing.isFile()||existing.isSymbolicLink()||process.platform!=="win32"&&process.getuid?.()!==existing.uid))throw Error("Invalid diagnostic file");
        if(existing&&process.platform!=="win32")await chmod(p,0o600);
      }
      const db=new Sqlite(file);
      try{
        await db.exec("PRAGMA secure_delete=ON");
        await db.exec("CREATE TABLE IF NOT EXISTS raw_response(id TEXT PRIMARY KEY,actor TEXT NOT NULL,at INTEGER NOT NULL,expires INTEGER NOT NULL,bytes INTEGER NOT NULL,meta TEXT NOT NULL,body TEXT)");
        if(process.platform!=="win32")for(const p of [file,file+"-wal",file+"-shm",file+"-journal"]){
          const current=await lstat(p).catch(e=>{if(e.code==="ENOENT")return;throw e;});
          if(!current)continue;
          if(!current.isFile()||current.isSymbolicLink()||process.getuid?.()!==current.uid)throw Error("Invalid diagnostic file");
          await chmod(p,0o600);
        }
        return db;
      }catch(e){await db.close().catch(()=>{});throw e;}
    });
  }
  private async batch(){
    const batch=this.pending.splice(0,4);this.purgeRequested=false;
    const prepared:{record:RawRecord;encoded?:string;digest?:string}[]=[];
    try{
      const db=await this.db();
      for(const record of batch){
        const m=record.meta;let encoded:string|undefined,digest:string|undefined;
        try{
          if(record.body&&m.eof&&m.state==="complete"&&(m.status||0)<400){
            const result=await this.scanner.scan(record.body,m.api,record.secrets);
            if(result.state==="ok"){encoded=result.encoded;digest=result.digest;if(encoded===undefined||!digest)m.state="incomplete";}
            else m.state=result.state;
          }else if(m.state==="complete"&&(m.status||0)>=400)m.state="incomplete";
          // The worker owns the transferred bytes; the writer gets only a
          // classified, bounded encoded body and its integrity digest.
          prepared.push({record,encoded,digest});
        }catch{m.state="writer_failed";this.remember(m);}
      }
      // Check the actual dedicated file ACL after scanning, immediately before
      // its transaction. If trust is lost, scrub older bodies too; the worker
      // never writes raw, and a failed ACL check never grants a raw read.
      const hasRetained=!!await db.get("SELECT 1 FROM raw_response WHERE body IS NOT NULL LIMIT 1");
      const privateStorage=!(hasRetained||prepared.some(v=>v.encoded!==undefined))||await this.privateStorage();
      await db.transaction(async()=>{
        const now=this.now();
        await db.run("DELETE FROM raw_response WHERE expires<=?",[now]);
        const index:Entry[]=(await db.all("SELECT meta,bytes FROM raw_response ORDER BY at,id")).map(r=>({meta:JSON.parse(r.meta),bytes:Number(r.bytes)}));
        if(!privateStorage)for(const e of index.filter(v=>v.meta.state==="complete")){
          e.meta.state="privacy_unverified";delete e.meta.bodySha256;
          const metadata=JSON.stringify(e.meta);e.bytes=Buffer.byteLength(metadata);
          await db.run("UPDATE raw_response SET body=NULL,meta=?,bytes=? WHERE id=?",[metadata,e.bytes,e.meta.requestId]);
        }
        const remove=async(e:Entry)=>{index.splice(index.indexOf(e),1);await db.run("DELETE FROM raw_response WHERE id=?",[e.meta.requestId]);};
        for(const {record,encoded,digest}of prepared){
          const m=record.meta;
          if(m.expiresAt<=now||!same(m,await rawScope(this.store,m.session,m.turn).catch(()=>undefined)))continue;
          // Count the full serialized diagnostic payload (metadata plus
          // base64 body), not just the original wire bytes. Row count bounds
          // the SQLite page/index overhead separately.
          let content=encoded;
          if(content!==undefined&&!privateStorage){content=undefined;m.state="privacy_unverified";}
          if(content!==undefined)m.bodySha256=digest;
          const budget=Math.min(this.limits.disk,this.limits.userDisk);
          let actual=Buffer.byteLength(JSON.stringify(m))+(content?.length||0);
          if(actual>budget&&content!==undefined){content=undefined;delete m.bodySha256;m.state="truncated";actual=Buffer.byteLength(JSON.stringify(m));}
          if(actual>budget){m.state="dropped_capacity";this.remember(m);continue;}
          const ownerRows=()=>index.filter(e=>e.meta.actor===m.actor);
          const size=(rows:Entry[])=>rows.reduce((n,e)=>n+e.bytes,0);
          while(ownerRows().length>=this.limits.userRows||size(ownerRows())+actual>this.limits.userDisk)await remove(ownerRows()[0]);
          while(index.length>=this.limits.rows||size(index)+actual>this.limits.disk)await remove(index[0]);
          await db.run("INSERT INTO raw_response(id,actor,at,expires,bytes,meta,body) VALUES(?,?,?,?,?,?,?)",[m.requestId,m.actor,m.at,m.expiresAt,actual,JSON.stringify(m),content??null]);
          index.push({meta:m,bytes:actual});
        }
      });
      // Secure deletion plus a checkpoint keeps expired body pages out of the
      // local diagnostic WAL. It cannot acquire the main application writer.
      await db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    }catch{for(const record of batch){record.meta.state="writer_failed";this.remember(record.meta);}}
    finally{for(const r of batch)this.release(r.meta.actor);}
  }
  async read(actor:string,session:string,requestId:string):Promise<Stored|undefined>{
    if(!/^[0-9a-f-]{36}$/i.test(requestId))return;
    if(!this.enabled)return;
    const db=await this.db().catch(()=>undefined);
    const row=await db?.get("SELECT meta,bytes FROM raw_response WHERE id=? AND actor=? AND expires>?",[requestId,actor,this.now()]).catch(()=>undefined);
    const m:RawMeta|undefined=row?JSON.parse(row.meta):this.recent.get(requestId);
    if(!m||m.actor!==actor||m.session!==session||m.expiresAt<=this.now()||!same(m,await rawScope(this.store,session,m.turn).catch(()=>undefined)))return;
    const meta={...m,counts:{...m.counts}};
    let bodyBase64:string|undefined;
    if(meta.state==="complete"){
      if(!row||this.reading>=2)meta.state="incomplete";
      else{
        this.reading++;
        try{
          if(!await this.privateStorage()){meta.state="privacy_unverified";this.purgeRequested=true;this.schedule();}
          else {
            const bodyRow=await db?.get("SELECT body FROM raw_response WHERE id=? AND actor=? AND expires>?",[requestId,actor,this.now()]).catch(()=>undefined);
            const encoded=bodyRow?.body;
            if(typeof encoded!=="string"||encoded.length>Math.ceil(this.limits.response/3)*4||!m.bodySha256||!await this.scanner.verify(encoded,m.observedBytes,m.bodySha256))meta.state="incomplete";
            else bodyBase64=encoded;
          }
        }catch{meta.state="incomplete";}finally{this.reading--;}
      }
    }
    if(!same(m,await rawScope(this.store,session,m.turn).catch(()=>undefined))||m.expiresAt<=this.now())return;
    if(meta.state!=="complete"){delete meta.bodySha256;bodyBase64=undefined;}
    return {meta,...(bodyBase64!==undefined?{bodyBase64}:{})};
  }
  async close(){
    this.closed=true;if(this.timer)clearTimeout(this.timer);if(this.janitor)clearInterval(this.janitor);
    for(const r of this.pending.splice(0))this.release(r.meta.actor);
    // Do not wait on queued diagnostic work during a running task. At orderly
    // shutdown only the currently active transaction is allowed to settle.
    await this.scanner.close();
    await this.running?.catch(()=>{});
    await (await this.database?.catch(()=>undefined))?.close().catch(()=>{});
  }
}
