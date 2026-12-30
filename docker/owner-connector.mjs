import { connect } from "node:net";
import { cloudRequest } from "../shared/cloud-wire.mjs";
import { WORKER_SOCKET } from "../shared/owner-docker.mjs";

// The manager always invokes this constant command via docker exec. This
// transport carries the trusted supervisor's existing multiplexed frames,
// including Chromium fd3/fd4. The user cannot open its root-only socket.
if(process.getuid()!==0) throw Error("Owner connector requires its private supervisor identity");
if(process.argv[2]==="--health") {
  try { if(!await cloudRequest(WORKER_SOCKET,{kind:"health"}))process.exitCode=1; }catch{process.exitCode=1;}
} else {
  const socket=connect(WORKER_SOCKET);
  let failed=false;
  const stop=()=>{process.stdin.pause();socket.destroy();};
  process.stdin.once("end",stop).once("error",stop);
  process.stdout.once("error",stop);
  socket.once("error",()=>{failed=true;stop();});
  socket.once("close",()=>{
    process.stdin.pause();
    process.stdout.write("",()=>process.exit(failed?1:0));
  });
  process.stdin.pipe(socket,{end:false});socket.pipe(process.stdout,{end:false});
}
