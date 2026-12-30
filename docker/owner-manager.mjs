import { spawn } from "node:child_process";
import { join } from "node:path";
import { lstat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { CloudSupervisor, validateOwner, directory, execCommand } from "./cloud-supervisor.mjs";
import { decode, encode, frames, send } from "../shared/cloud-wire.mjs";
import { CONTROL_ROOT, MANAGER_SOCKET, ownerKey, relayName } from "../shared/owner-docker.mjs";

const DOCKER="/usr/local/bin/docker";
const labels={protocol:"io.vega.owner-protocol",deployment:"io.vega.owner-deployment",owner:"io.vega.owner-id"};
const volumeName=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,127}$/;
const identifier=/^[a-z0-9][a-z0-9-]{0,28}$/;
const imageId=/^sha256:[a-f0-9]{64}$/;
const containerId=/^[a-f0-9]{64}$/;
export function nativeGeneration(id,startedAt) {
  if(!containerId.test(id||"")||typeof startedAt!=="string"||!Number.isFinite(Date.parse(startedAt))||Date.parse(startedAt)<=0)
    throw Error("Invalid Docker native process generation");
  return createHash("sha256").update(id).update("\0").update(startedAt).digest("hex");
}
const dockerEnv={PATH:"/usr/local/bin:/usr/bin:/bin",LANG:"C.UTF-8",DOCKER_HOST:"unix:///var/run/docker.sock"};
function int(value, fallback, min, max) {
  if(value===undefined||value==="") return fallback;
  const n=Number(value);
  if(!Number.isInteger(n)||n<min||n>max)throw Error("Invalid owner Docker resource setting");
  return n;
}
export function managerSettings(env=process.env) {
  const workspace=env.VEGA_OWNER_WORKSPACE_VOLUME,control=env.VEGA_OWNER_CONTROL_VOLUME,data=env.VEGA_OWNER_DATA_VOLUME,
    deployment=env.VEGA_OWNER_DEPLOYMENT||"vega",image=env.VEGA_OWNER_WORKER_IMAGE;
  // Image is deployment-admin configuration, resolved once to immutable ID.
  // The private request protocol never accepts image, mount or network fields.
  if(!volumeName.test(workspace||"")||!volumeName.test(control||"")||!volumeName.test(data||"")||new Set([workspace,control,data]).size!==3||
     !identifier.test(deployment)||typeof image!=="string"||!image||image.length>250||image.startsWith("-")||/\s/.test(image))
    throw Error("Set distinct named workspace/control volumes, a deployment name and the matching owner worker image");
  return {workspace,control,data,deployment,image,
    memory:int(env.VEGA_OWNER_MEMORY_MB,2048,256,65536),
    cpus:int(env.VEGA_OWNER_CPU,2,1,64),
    pids:int(env.VEGA_OWNER_PIDS,512,64,4096),
    maxOwners:int(env.VEGA_OWNER_MAX_CONTAINERS,32,1,512)};
}
export function ownerContainerSpec(config, identity, hostname) {
  validateOwner(identity.owner);
  if(!imageId.test(config.image)||!identifier.test(config.deployment)||!volumeName.test(config.workspace)||
     !volumeName.test(config.control)||config.workspace===config.control||!/^vega-[a-f0-9]{24}$/.test(hostname)||
     !Number.isInteger(identity.uid)||identity.uid<10001||identity.uid>=60000) throw Error("Unsafe fixed owner container spec");
  const name=`vega-${config.deployment}-${ownerKey(identity.owner)}`, root="/workspace/.vega-users/"+identity.owner;
  return {name,args:[
    "create","--pull=never","--name",name,"--hostname",hostname,
    "--label",labels.protocol+"=1","--label",labels.deployment+"="+config.deployment,"--label",labels.owner+"="+identity.owner,
    "--network","none","--ipc","private","--cgroupns","private","--no-healthcheck","--restart","no",
    "--cap-drop","ALL",...["CHOWN","DAC_OVERRIDE","FOWNER","SETUID","SETGID","SETPCAP","KILL"].flatMap(c=>["--cap-add",c]),
    "--security-opt","no-new-privileges:true",
    "--memory",config.memory+"m","--memory-swap",config.memory+"m","--cpus",String(config.cpus),"--pids-limit",String(config.pids),
    "--shm-size","128m","--tmpfs","/tmp:rw,nosuid,nodev,size=64m","--tmpfs","/run/vega:rw,nosuid,nodev,size=16m",
    "--mount",`type=volume,src=${config.workspace},dst=${root},volume-subpath=.vega-users/${identity.owner},volume-nocopy`,
    "--mount",`type=volume,src=${config.control},dst=/run/vega-relay,volume-subpath=relay/${ownerKey(identity.owner)},readonly,volume-nocopy`,
    "--entrypoint","/usr/bin/tini","--workdir","/","--user","0:0",
    config.image,"--","node","/app/docker/owner-worker.mjs",identity.owner,String(identity.uid)
  ]};
}
export function validOwned(info, cfg, owner) {
  const l=info?.Config?.Labels||{};
  return containerId.test(info?.Id||"")&&l[labels.protocol]==="1"&&l[labels.deployment]===cfg.deployment&&l[labels.owner]===owner&&
    info.Name===`/vega-${cfg.deployment}-${ownerKey(owner)}`;
}
export function validOwnerMounts(info,cfg,owner) {
  if(!validOwned(info,cfg,owner))return false;
  const h=info.HostConfig||{},vols=h.Mounts||[];
  const expected=[
    [cfg.workspace,"/workspace/.vega-users/"+owner,".vega-users/"+owner,false],
    [cfg.control,"/run/vega-relay","relay/"+ownerKey(owner),true],
  ];
  return !(h.Binds||[]).length&&vols.length===2&&expected.every(([source,target,subpath,readOnly])=>vols.some(m=>
     m.Type==="volume"&&m.Source===source&&m.Target===target&&!!m.ReadOnly===readOnly&&
     m.VolumeOptions?.Subpath===subpath&&m.VolumeOptions?.NoCopy===true));
}
export function validWorkerSpec(info,cfg,identity) {
  if(!validOwnerMounts(info,cfg,identity.owner)||info.Image!==cfg.image)return false;
  const h=info.HostConfig||{};
  const cap=(h.CapAdd||[]).map(c=>c.replace(/^CAP_/,"")).sort().join(",");
  return h.Privileged===false&&h.NetworkMode==="none"&&["","private",undefined].includes(h.PidMode)&&
     h.IpcMode==="private"&&["","private",undefined].includes(h.UTSMode)&&h.CgroupnsMode==="private"&&["","private",undefined].includes(h.UsernsMode)&&!(h.Binds||[]).length&&!(h.Devices||[]).length&&
     !(h.DeviceRequests||[]).length&&!Object.keys(h.PortBindings||{}).length&&
     (h.CapDrop||[]).includes("ALL")&&cap===["CHOWN","DAC_OVERRIDE","FOWNER","KILL","SETGID","SETPCAP","SETUID"].join(",")&&
     (h.SecurityOpt||[]).some(s=>/^no-new-privileges(?::true|=true)?$/.test(s))&&
     h.Memory===cfg.memory*1024*1024&&h.MemorySwap===h.Memory&&h.NanoCpus===cfg.cpus*1e9&&h.PidsLimit===cfg.pids&&
     info.Config?.Entrypoint?.join(" ")==="/usr/bin/tini"&&
     info.Config?.Cmd?.join(" ")===["--","node","/app/docker/owner-worker.mjs",identity.owner,String(identity.uid)].join(" ");
}
export class OwnerManager extends CloudSupervisor {
  constructor(config=managerSettings(), options={}) {
    super("/data","/workspace",MANAGER_SOCKET,options);
    this.config=config;
    this.dockerRun=options.dockerRun||execCommand;
    this.dockerSpawn=options.dockerSpawn||spawn;
    this.containers=new Map();this.provisioning=new Map();this.transport=new Set();this.stopping=false;this.started=false;
  }
  async docker(args,missing=false,timeout=30000) {
    const r=await this.dockerRun(DOCKER,args,{timeout,env:dockerEnv});
    if(r.error||r.status!==0) {
      if(missing&&r.status===1&&/No such (object|container)/i.test(r.stderr||""))return undefined;
      throw Error("Owner Docker manager operation failed: "+args[0]+": "+String(r.error?.message||r.stderr||r.status).slice(0,360));
    }
    return r.stdout.trim();
  }
  async inspect(id) {
    const raw=await this.docker(["container","inspect",id],true);
    if(raw===undefined)return;
    const list=JSON.parse(raw);if(!Array.isArray(list)||list.length!==1)throw Error("Unexpected Docker inspect result");return list[0];
  }
  async start() {
    // Docker Engine API 1.45+ (26+) introduced volume-subpath, but require
    // 28+ / API1.48 to use the tested fixed-volume and isolation contract.
    const api=await this.docker(["version","--format","{{.Server.APIVersion}}"]);
    const version=/^(\d+)\.(\d+)$/.exec(api);
    if(!version||Number(version[1])!==1||Number(version[2])<48)throw Error("Owner Docker backend requires Docker Engine API >=1.48 (Engine 28+)");
    const me=await this.inspect(process.env.HOSTNAME||"");
    const mounted=(dest,name)=>me?.Mounts?.some(m=>m.Type==="volume"&&m.Destination===dest&&m.Name===name&&m.RW===true);
    if(!me||!mounted("/workspace",this.config.workspace)||!mounted(CONTROL_ROOT,this.config.control)||
       !mounted("/data",this.config.data))
      throw Error("Manager must mount the exact declared named volumes and original data volume");
    const image=JSON.parse(await this.docker(["image","inspect",this.config.image]));
    if(!Array.isArray(image)||image.length!==1||!imageId.test(image[0]?.Id||"")||
        image[0]?.Config?.Labels?.[labels.protocol]!=="1")throw Error("Matching Vega owner worker image is required");
    this.config={...this.config,image:image[0].Id};
    await directory(CONTROL_ROOT,0,0,0o711);
    await directory(join(CONTROL_ROOT,"relay"),0,0,0o711);
    // The manager image holds an exclusive flock on the control volume for
    // its entire lifetime. Any matching previous worker is a former manager
    // generation; stop it without deleting a volume or replaying a command.
    const stale=await this.docker(["ps","-aq","--filter","label="+labels.deployment+"="+this.config.deployment,
      "--filter","label="+labels.protocol+"=1"]);
    const staleIds=stale.split(/\s+/).filter(Boolean);
    if(staleIds.length) {
      // Labels alone are not authorization to remove a container. Read the
      // original protected identity DB, before changing it or a worker. All
      // stale candidates must prove this exact deployment's recorded ID and
      // owner + both volume subpaths before *any* removal is attempted.
      const meta="/data/.vega-identities",file=join(meta,"users.sqlite");
      const dir=await lstat(meta),dbFile=await lstat(file);
      if(!dir.isDirectory()||dir.isSymbolicLink()||dir.uid!==0||(dir.mode&0o777)!==0o700||
         !dbFile.isFile()||dbFile.isSymbolicLink()||dbFile.uid!==0)
        throw Error("Untrusted original owner identity database");
      const previous=new DatabaseSync(file,{readOnly:true});
      const proven=[];
      try {
        if(!previous.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_generations'").get())
          throw Error("Unrecorded previous owner containers; administrator review required");
        const generation=previous.prepare("SELECT owner FROM owner_generations WHERE id=?");
        for(const id of staleIds) {
          // Docker ps uses short IDs unless --no-trunc.
          if(!/^[a-f0-9]{12,64}$/.test(id))throw Error("Unexpected previous owner container ID");
          const prior=await this.inspect(id),owner=prior?.Config?.Labels?.[labels.owner];
          validateOwner(owner);
          if(!validOwnerMounts(prior,this.config,owner)||generation.get(prior.Id)?.owner!==owner)
            throw Error("Unrecorded or wrong-volume previous owner container; administrator review required");
          proven.push(prior.Id);
        }
      } finally {previous.close();}
      for(const id of proven)await this.docker(["rm","-f",id]);
    }
    // Existing identity allocator and owner paths remain authoritative.
    // No implicit data move or UID reuse occurs when switching modes.
    await super.start();
    this.db.exec("CREATE TABLE IF NOT EXISTS owner_generations(id TEXT PRIMARY KEY,owner TEXT NOT NULL);"+
      "CREATE TABLE IF NOT EXISTS owner_native_generations(generation TEXT PRIMARY KEY,container TEXT NOT NULL,owner TEXT NOT NULL,started_at TEXT NOT NULL)");
    this.started=true;

  }
  async getContainer(owner) {
    validateOwner(owner);
    if(this.stopping||!this.started)throw Error("Owner Docker manager is not ready");
    if(this.provisioning.has(owner))return this.provisioning.get(owner);
    if(!this.containers.has(owner)&&this.containers.size+[...this.provisioning.keys()].filter(k=>!this.containers.has(k)).length>=this.config.maxOwners)
      throw Error("Owner container capacity reached; administrator must drain unused workers");
    const task=this.provision(owner);
    this.provisioning.set(owner,task);
    try{return await task;}finally{if(this.provisioning.get(owner)===task)this.provisioning.delete(owner);}
  }
  async provision(owner) {
    const cached=this.containers.get(owner);
    const identity=await super.ensure(owner);
    const root=join("/workspace",".vega-users",owner),st=await lstat(root);
    if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==0||st.gid!==identity.uid||(st.mode&0o777)!==0o710)
      throw Error("Unsafe owner volume root");
    const relay=join(CONTROL_ROOT,"relay",ownerKey(owner));
    // Only app UID may create/unlink Unix sockets. Tenant gets one read-only
    // mount, cannot replace the owner directory, another owner's endpoint, or
    // the manager socket. This directory does not hold service secrets.
    await directory(relay,1000,1000,0o711);
    const name=`vega-${this.config.deployment}-${ownerKey(owner)}`;
    const existing=await this.inspect(name);
    if(existing) {
      if(!validOwnerMounts(existing,this.config,owner)||this.db.prepare("SELECT owner FROM owner_generations WHERE id=?").get(existing.Id)?.owner!==owner)throw Error("Unrecorded owner container name or volume collision; administrator review required");
      if(cached&&existing.Id===cached.id&&existing.State?.Running===true&&existing.State.StartedAt===cached.startedAt) {
        if(!validWorkerSpec(existing,this.config,identity))throw Error("Owner Docker isolation settings changed");
        return cached;
      }
      // Unknown prior generations cannot safely resume an operation with
      // uncertain side effects. Stop only our exact owned container, never
      // erase its volume; a fresh request may start a new generation.
      await this.docker(["rm","-f",existing.Id]);
    }
    this.containers.delete(owner);
    const hostname="vega-"+randomBytes(12).toString("hex");
    const spec=ownerContainerSpec(this.config,identity,hostname);
    const id=await this.docker(spec.args);
    if(!containerId.test(id))throw Error("Unexpected Docker container ID");
    try {
      this.db.prepare("INSERT INTO owner_generations(id,owner) VALUES(?,?)").run(id,owner);
      const created=await this.inspect(id);
      if(!validWorkerSpec(created,this.config,identity))throw Error("Docker did not apply fixed isolated owner container settings");
      await this.docker(["start",id]);
      let healthy=false;
      const deadline=Date.now()+15000;
      while(Date.now()<deadline) {
        try{await this.docker(["exec","--user","0:0",id,"node","/app/docker/owner-connector.mjs","--health"],false,1500);healthy=true;break;}catch{}
        await delay(250);
      }
      if(!healthy)throw Error("Owner worker did not become ready");
      const current=await this.inspect(id);
      if(!validWorkerSpec(current,this.config,identity)||current.State?.Running!==true)throw Error("Owner worker disappeared");
      const startedAt=current.State.StartedAt,generation=nativeGeneration(id,startedAt);
      this.db.prepare("INSERT INTO owner_native_generations(generation,container,owner,started_at) VALUES(?,?,?,?)").run(generation,id,owner,startedAt);
      const result={id,generation,startedAt,identity:{...identity,generation,hostname},leases:0};
      this.containers.set(owner,result);return result;
    } catch(error) {await this.docker(["rm","-f",id]).catch(()=>{});throw error;}
  }
  accept(socket) {
    this.sockets.add(socket);
    let requested=false,child,lease,closed=false;
    const close=()=>{
      if(closed)return;closed=true;this.sockets.delete(socket);
      if(lease)lease.leases--;
      if(child){child.stdin.end();const timer=setTimeout(()=>child.kill("SIGKILL"),3000);timer.unref();child.once("close",()=>clearTimeout(timer));}
    };
    socket.on("error",()=>{}).once("close",close);
    socket.setTimeout(30000,()=>{if(!requested)socket.destroy();});
    frames(socket,message=>{
      if(requested) {
        if(!child||![0,3].includes(message.fd)||(!message.end&&typeof message.data!=="string"))return socket.destroy();
        if(!send(child.stdin,message)){socket.pause();child.stdin.once("drain",()=>socket.resume());}
        return;
      }
      requested=true;
      void(async()=>{
        const request=decode(message);
        if(request.kind==="health"){
          const healthy=this.started&&!this.stopping&&await this.docker(["version","--format","{{.Server.APIVersion}}"],false,1500).then(v=>!!v,()=>false);
          send(socket,{healthy});return socket.end();
        }
        if(!this.started||this.stopping)throw Error("Owner Docker manager is not ready");
        if(request.kind==="generation-gone"){
          validateOwner(request.owner);
          const record=containerId.test(request.generation||"")?this.db.prepare("SELECT container,owner,started_at FROM owner_native_generations WHERE generation=?").get(request.generation):undefined;
          if(!record||record.owner!==request.owner)throw Error("Unknown owner worker generation");
          if(nativeGeneration(record.container,record.started_at)!==request.generation)throw Error("Invalid persisted native generation");
          const old=await this.inspect(record.container);
          if(!old){send(socket,{healthy:true});return socket.end();}
          if(!validOwnerMounts(old,this.config,request.owner))throw Error("Owner worker generation mismatch");
          if(old.State?.Running===false){send(socket,{healthy:true});return socket.end();}
          if(old.State?.Running!==true)throw Error("Unknown owner worker state; death not proven");
          // A missing or malformed StartedAt cannot prove death either.
          const liveGeneration=nativeGeneration(old.Id,old.State.StartedAt);
          send(socket,{healthy:liveGeneration!==request.generation});return socket.end();
        }
        validateOwner(request.owner);
        if(!["ensure","fs","exec","loopback"].includes(request.kind))throw Error("Invalid owner Docker operation");
        if(request.kind==="loopback"&&(!relayName(request.name)||!Number.isInteger(request.port)||request.port<1024||request.port>65535))throw Error("Invalid loopback relay");
        if(request.kind==="fs"&&request.method==="signal"&&!containerId.test(request.generation||""))throw Error("Owner worker generation is required for signals");
        let current;
        if(request.generation) {
          const known=this.containers.get(request.owner);
          if(!known||known.generation!==request.generation)throw Error("Owner worker generation changed; operation not replayed");
          const actual=await this.inspect(known.id);
          if(!validWorkerSpec(actual,this.config,known.identity)||actual.State?.Running!==true||actual.State.StartedAt!==known.startedAt||this.containers.get(request.owner)!==known)
            throw Error("Owner worker generation is no longer running; operation not replayed");
          // A bound operation cannot provision or change generations at all.
          // If the exact worker dies after inspect, exec fails on that ID.
          current=known;
        } else current=await this.getContainer(request.owner);
        if(socket.destroyed)return;
        if(request.generation && request.generation!==current.generation || request.kind==="fs"&&request.method==="signal"&&request.generation!==current.generation)
          throw Error("Owner worker generation changed; no old process is signalled");
        if(request.kind==="ensure"){send(socket,{identity:current.identity});return socket.end();}
        lease=current;lease.leases++;
        // Only these literal arguments cross the Docker API. Request command,
        // path, env, port and file data travel inside the existing protocol.
        child=this.dockerSpawn(DOCKER,["exec","-i","--user","0:0",current.id,"node","/app/docker/owner-connector.mjs"],{env:dockerEnv,stdio:["pipe","pipe","pipe"]});
        this.transport.add(child);
        child.stdin.on("error",()=>socket.destroy());
        child.stdout.on("error",()=>socket.destroy());
        child.stderr.on("data",()=>{}); // Do not disclose daemon/host details to a tenant.
        child.stdout.on("data",data=>{if(!socket.write(data)){child.stdout.pause();socket.once("drain",()=>child.stdout.resume());}});
        child.once("error",()=>socket.destroy());
        child.once("close",()=>{this.transport.delete(child);socket.end();});
        send(child.stdin,encode(request));
      })().catch(error=>{if(!socket.destroyed){send(socket,{error:error.message,code:error.code});socket.end();}});
    });
  }
  async close() {
    this.stopping=true;
    await Promise.allSettled([...this.provisioning.values()]);
    await super.close();
    // Explicit service/manager shutdown only. No idle reap of unknown
    // detached work; actual app interruption is retained by its own scheduler.
    await Promise.allSettled([...this.containers.values()].map(c=>this.docker(["stop","--time","10",c.id])));
    this.containers.clear();
  }
}
if(process.argv[1]?.endsWith("/owner-manager.mjs")) {
  try{
    const m=new OwnerManager();
    await m.start();
    console.info("[Vega] Owner Docker manager ready");
    let closing=false;
    const stop=()=>{if(closing)return;closing=true;void m.close().finally(()=>process.exit(0));};
    process.once("SIGTERM",stop);process.once("SIGINT",stop);
  }catch(error){console.error("[Vega] Owner Docker manager startup failed:",error.message);process.exitCode=1;}
}
