import { createServer, connect } from "node:net";
import { mkdir, chmod } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CloudSupervisor, validateOwner, system, directory } from "./cloud-supervisor.mjs";
import { WORKER_SOCKET, WORKER_RELAY, relayName } from "../shared/owner-docker.mjs";

// This fixed entry point runs as root inside the *one-owner* container.
// Untrusted tools cannot connect to the root-only control socket, and
// still run through the original non-root capability-clearing supervisor.
export class OwnerWorker extends CloudSupervisor {
  constructor(identity) {
    super("/unused", "/workspace", WORKER_SOCKET);
    this.identity = identity;
    this.relays = new Map();this.relayPending=new Map();
  }
  ensure(owner) {
    if(owner !== this.identity.owner) throw Error("Owner mismatch");
    return Promise.resolve(this.identity);
  }
  async start() {
    const i = this.identity;
    validateOwner(i.owner);
    if(process.getuid()!==0 || !Number.isInteger(i.uid)||i.uid<10001||i.uid>=60000)
      throw Error("Invalid worker identity");
    // The guard itself is root-owned and not writable by the tenant.
    // Like the legacy allocator, restore the three top-level modes; never
    // reassign ownership or follow a symbolic link.
    for(const path of [i.home,i.cwd,i.tmp])await directory(path,i.uid,i.uid,0o700);
    await system("/usr/sbin/groupadd",["--gid",String(i.uid),i.name]);
    await system("/usr/sbin/useradd",["--uid",String(i.uid),"--gid",String(i.uid),"--no-create-home","--home-dir",i.home,"--shell","/usr/sbin/nologin",i.name]);
    await mkdir(dirname(this.socket), { recursive:true,mode:0o700 });
    await chmod(dirname(this.socket),0o700);
    this.server=createServer(socket=>this.accept(socket));
    await new Promise((yes,no)=>{this.server.once("error",no);this.server.listen(this.socket,yes);});
    await chmod(this.socket,0o600);
  }
  async loopback(request) {
    const {name}=request;
    if(!relayName(name))throw Error("Invalid owner loopback relay");
    const previous=this.relayPending.get(name)||Promise.resolve();
    const task=previous.catch(()=>{}).then(()=>this.bindLoopback(request));
    this.relayPending.set(name,task);
    try{await task;}finally{if(this.relayPending.get(name)===task)this.relayPending.delete(name);}
  }
  async bindLoopback({name,port}) {
    if(!relayName(name)||!Number.isInteger(port)||port<1024||port>65535)
      throw Error("Invalid owner loopback relay");
    const current=this.relays.get(name);
    if(current?.port===port) return;
    if(current) {this.relays.delete(name);for(const s of current.sockets)s.destroy();await new Promise(r=>current.server.close(r));}
    const sockets=new Set();
    const server=createServer(incoming=>{
      if(sockets.size>=256){incoming.destroy();return;}
      // Only the fixed endpoint mounted from this owner's control-volume
      // subpath; never a caller-provided address or Unix path.
      const outgoing=connect(join(WORKER_RELAY,name+".sock"));
      sockets.add(incoming);
      const end=()=>{sockets.delete(incoming);incoming.destroy();outgoing.destroy();};
      incoming.on("error",end).on("close",end);
      outgoing.on("error",end).on("close",end);
      incoming.pipe(outgoing);outgoing.pipe(incoming);
    });
    await new Promise((yes,no)=>{server.once("error",no);server.listen(port,"127.0.0.1",yes);});
    server.on("error",()=>{for(const s of sockets)s.destroy();});
    this.relays.set(name,{port,server,sockets});
  }
  async close() {
    await Promise.allSettled([...this.relayPending.values()]);
    for(const {server,sockets} of this.relays.values()){for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));}
    this.relays.clear();
    await super.close();
  }
}

const [owner,rawUid]=process.argv.slice(2);
validateOwner(owner);
const uid=Number(rawUid),root="/workspace/.vega-users/"+owner;
const worker=new OwnerWorker({owner,uid,name:"vega_u"+uid,home:join(root,"home"),cwd:join(root,"workspace"),tmp:join(root,"tmp")});
try {
  await worker.start();
  const stop=()=>{void worker.close().finally(()=>process.exit(0));};
  process.once("SIGINT",stop);process.once("SIGTERM",stop);
} catch(error) { console.error("[Vega owner worker]",error.message);process.exitCode=1; }
