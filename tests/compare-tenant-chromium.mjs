// One-shot diagnostic. Identical bytes on both images, via stdin; no external site or mounts.
import { mkdtemp, mkdir, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { connect } from 'node:net';
import { CloudSupervisor } from '/app/docker/cloud-supervisor.mjs';
import { cloudRequest, frames, send } from '/app/shared/cloud-wire.mjs';
const root = await mkdtemp('/tmp/vab-');
await chmod(root, 0o711);
const data=join(root,'d'), workspace=join(root,'w'), socket=join(root,'ipc','cloud.sock');
await mkdir(data); await mkdir(workspace);
const broker = new CloudSupervisor(data,workspace,socket);
try {
  await broker.start();
  const a=await cloudRequest(socket,{kind:'ensure',owner:'check_a'});
  if (!(a.uid>=10001)) throw new Error('test must execute as a private tenant');
  const args=['--headless=new','--no-first-run','--disable-background-networking','--disable-dev-shm-usage','--disable-gpu',
    '--user-data-dir='+join(a.home,'browser-test'),'--dump-dom','data:text/html,<title>VegaSmoke</title>'];
  const result=await new Promise((resolve,reject)=>{
    const channel=connect(socket),out=[],err=[];
    const timeout=setTimeout(()=>channel.destroy(Error('Chromium fixture timeout')),30000);
    channel.on('error',reject);
    channel.on('close',()=>clearTimeout(timeout));
    channel.on('connect',()=>send(channel,{kind:'exec',owner:'check_a',command:'/usr/bin/chromium',args,cwd:a.cwd,env:{},pipes:false}));
    frames(channel,m=>{
      if(m.error){channel.destroy();reject(Error(m.error));return;}
      if(m.ready) send(channel,{fd:0,end:true});
      if (m.fd===1) out.push(Buffer.from(m.data,'base64'));
      if (m.fd===2) err.push(Buffer.from(m.data,'base64'));
      if(m.exit!==undefined){channel.destroy();resolve({code:m.exit,stdout:Buffer.concat(out).toString(),stderr:Buffer.concat(err).toString()});}
    });
  });
  if (result.stderr) process.stderr.write(result.stderr);
  const dom=/<title>VegaSmoke<\/title>/.test(result.stdout);
  console.log(JSON.stringify({chromiumExit:result.code,hasSyntheticDOM:dom,tenantUid:a.uid,namespaceEPERM:/Failed to move to new namespace[^\n]*Operation not permitted/.test(result.stderr),procfsDenied:result.stderr.split('\n').some(l=>l.includes('/proc/')&&/permission denied/i.test(l))}));
  if(result.code!==0||!dom) process.exitCode=1;
} finally {await broker.close();await rm(root,{recursive:true,force:true});}
