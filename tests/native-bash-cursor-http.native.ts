// Explicit native integration gate; normal Node-only npm test does not build Go.
// The designated CI command must supply the compiled fixture. Missing binary is a failure.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { createApp, createRouter, createError, defineEventHandler, getHeader, setHeader, toNodeListener } from "h3";
import ts from "typescript";
import { Auth } from "../server/core/auth";
import { Store } from "../server/core/store";
import { CLIENT_SOCKET_LIMIT, ClientSockets } from "../server/core/client-socket";
import { LocalAgents, localShell } from "../server/core/local-agent";
import { laneParams, openStream, wire, wireRequest } from "../server/core/sse";
import { bodyJSON } from "../server/core/http-auth-routes";
import { acknowledgeBashPeek, backgroundBashActivity, killBashJobAsync, pendingBashAll } from "../server/core/bash-jobs";

// Execute the real H3 socket handlers with only the application singleton
// replaced by the fresh SQLite controller. Authentication and SSE stay real.
async function route(file: string, application: unknown) {
  const source = await readFile("server/routes/api/local-agent/" + file, "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const module = { exports: {} as any };
  new Function("require", "module", "exports", code)((name: string) => {
    if (name === "h3") return { defineEventHandler, getHeader, setHeader, createError };
    if (name === "../../../core/application") return { app: () => application };
    if (name === "../../../core/sse") return { laneParams, openStream, wire, wireRequest };
    if (name === "../../../core/http-auth-routes") return { bodyJSON };
    if (name === "../../../core/client-socket") return { CLIENT_SOCKET_LIMIT };
    throw Error("Unexpected route dependency: " + name);
  }, module, module.exports);
  return module.exports.default;
}

async function fixture(t: TestContext) {
  const clientId = "c".repeat(32), instance = "a".repeat(32);
  const store = await Store.open(":memory:"), auth = new Auth(store, "native-fixture");
  const login = await auth.setup({ setupToken: "native-fixture", username: "fixture", password: "synthetic native fixture password" });
  const hub = new LocalAgents(), clientSockets = new ClientSockets(store, auth, hub, () => false);
  const paired = await clientSockets.pair({ ticket: hub.ticket(login.principal, instance).ticket, clientId });
  const application = { clientSockets }, app = createApp();
  app.use(createRouter()
    .get("/api/local-agent/socket", await route("socket.get.ts", application))
    .post("/api/local-agent/socket", await route("socket.post.ts", application)));
  const server = createServer(toNodeListener(app));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    clientSockets.closeAll(); hub.close(); server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r())); await store.close();
  });
  return { origin: "http://127.0.0.1:" + (server.address() as any).port,
    hub, clientId, owner: login.principal.user.id, token: paired.deviceToken };
}
async function waitUntil(check: () => boolean | Promise<boolean>, why: string) {
  const deadline = Date.now() + 12000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, why);
    await delay(10);
  }
}
const exists = (p: string) => access(p).then(() => true, () => false);

test("real native cursor sends progress before terminal; quiet wait and actual stop preserve one command and one receipt", { timeout: 60000 }, async t => {
  const binary = process.env.VEGA_NATIVE_CURSOR_PEER;
  assert.ok(binary, "native integration gate requires VEGA_NATIVE_CURSOR_PEER");
  await access(resolve(binary));
  const f = await fixture(t);
  const dir = await mkdtemp(join(tmpdir(), "native-cursor-job-")), home = await mkdtemp(join(tmpdir(), "native-cursor-home-"));
  const peer = spawn(resolve(binary), ["-test.run=^TestNativeCursorLoopbackPeer$", "-test.v"], {
    cwd: dir,
    env: {PATH: "/usr/bin:/bin", HOME:home, VEGA_CURSOR_TEST_ORIGIN:f.origin, VEGA_CURSOR_TEST_OWNER:f.owner, VEGA_CURSOR_TEST_TOKEN:f.token},
    stdio: ["pipe", "pipe", "pipe"],
  });
  let peerExited = false, peerError = "", logs = "";
  peer.stdout.on("data", d => logs += d);
  peer.stderr.on("data", d => logs += d);
  peer.on("error", e => peerError = e.message);
  peer.on("close", () => peerExited = true);
  const ctrl = new AbortController();
  try {
    await waitUntil(() => {
      assert.ok(!peerError && !peerExited, "native peer exited: " + peerError + " " + logs.slice(-600).replaceAll(f.token,"[redacted]"));
      return !!f.hub.active(f.owner, f.clientId);
    }, "native handshake unavailable");
    const agent = f.hub.active(f.owner, f.clientId)!;
    assert.equal(agent.capabilities?.bashOutputCursorV1, true);
    const request = f.hub.request.bind(f.hub), events: {op:string; args:any}[] = [];
    t.mock.method(f.hub, "request", (...args: Parameters<typeof request>) => {
      events.push({op:args[1], args:args[2]}); return request(...args);
    });
    const command = "echo once >> starts; while [ ! -f allow ]; do sleep 0.02; done; printf 'NATIVE-READY\\n'; touch ready; while [ ! -f finish ]; do sleep 0.02; done; printf 'PASS child step\\n'; printf 'native-exit-stderr\\n' >&2; exit 7";
    const sid = "native-cursor-ci";
    const launch = await localShell(f.hub, agent, dir,{command,timeout:45,background:true},ctrl.signal,sid);
    assert.equal(launch.value.running,true);
    assert.ok("bashPeek" in launch && launch.bashPeek);
    acknowledgeBashPeek(sid,launch.bashPeek);
    const handle=backgroundBashActivity(sid,true)!;
    assert.equal(backgroundBashActivity(sid+"-other",true),undefined);
    const progress=handle.wait(ctrl.signal);
    await waitUntil(()=>events.some(e=>e.op==="exec_poll"),"host did not hold a native lease");
    await writeFile(join(dir,"allow"),"yes");
    await waitUntil(()=>exists(join(dir,"ready")),"child never wrote READY");
    const start=Date.now(), first=await progress, readyMs=Date.now()-start;
    assert.match(first||"",/NATIVE-READY/); assert.ok(readyMs<2500,"READY waited for a terminal lease");
    assert.equal(handle.isProgress?.(),true); assert.deepEqual(handle.outcomes?.(),[]);
    handle.acknowledge?.();
    const second=backgroundBashActivity(sid,true)!;
    const terminal=second.wait(ctrl.signal);
    await waitUntil(()=>events.filter(e=>e.op==="exec_poll").length>=2,"host never rearmed");
    await delay(350); // allow the losing observation and its cancel to settle
    const polls=events.filter(e=>e.op==="exec_poll");
    assert(polls.every(e=>e.args.afterOutputCursor!==undefined),"negotiated poll must carry the exact cursor");
    let terminalSeen=false;void terminal.then(()=>terminalSeen=true);
    await delay(500);
    assert.equal(terminalSeen,false,"unchanged output produced another worker result");
    assert.equal(events.filter(e=>e.op==="exec_poll").length,polls.length,"quiet job spun the transport");
    const finish=Date.now();await writeFile(join(dir,"finish"),"yes");
    const result=await terminal, exitMs=Date.now()-finish;
    assert.match(result||"",/执行失败\] exit=7/);assert.match(result||"",/native-exit-stderr/);assert.match(result||"",/PASS child step/);
    assert.equal(second.isProgress?.(),false);assert.deepEqual(second.outcomes?.().map(x=>x.exit),[7]);
    assert.equal(await readFile(join(dir,"starts"),"utf8"),"once\n");assert(exitMs<2500);
    second.acknowledge?.();
    await waitUntil(()=>events.some(e=>e.op==="exec_ack"),"missing terminal acknowledgement");
    assert.equal(events.filter(e=>e.op==="exec").length,1);assert.equal(pendingBashAll(sid).length,0);

    // Real Stop, not just cancelling a long poll. If the shell remains alive
    // the release file would cause it to write a forbidden success marker.
    const stopSid="native-cursor-ci-stop";
    const stopLaunch=await localShell(f.hub,agent,dir,{
      command:"echo once >> stop-starts; while [ ! -f stop-release ]; do sleep 0.02; done; touch should-not-run",
      timeout:30,background:true},ctrl.signal,stopSid);
    assert.equal(stopLaunch.value.running,true); assert.ok("bashPeek" in stopLaunch && stopLaunch.bashPeek);
    acknowledgeBashPeek(stopSid,stopLaunch.bashPeek);
    await waitUntil(()=>exists(join(dir,"stop-starts")),"stop target never started");
    const stopWait=backgroundBashActivity(stopSid,true)!.wait(ctrl.signal);
    const stopped=await killBashJobAsync(stopSid,Number(stopLaunch.value.jobId));
    assert.equal(stopped.status,"finished");assert.equal(stopped.error,true);
    assert.equal(pendingBashAll(stopSid).length,0);
    await stopWait;
    await writeFile(join(dir,"stop-release"),"yes");await delay(250);
    assert.equal(await exists(join(dir,"should-not-run")),false);
    assert.equal(await readFile(join(dir,"stop-starts"),"utf8"),"once\n");
    assert.equal(events.filter(e=>e.op==="exec").length,2);
    assert.equal(events.filter(e=>e.op==="exec_kill").length,1);
    t.diagnostic(JSON.stringify({readyMs,exitMs,quietPolls:polls.length,starts:1,realExit:7,actualStop:true}));
  } finally {
    ctrl.abort();
    await writeFile(join(dir,"finish"),"cleanup").catch(()=>{});
    peer.stdin.end();
    if(!peerExited) {
      const closed=once(peer,"close").catch(()=>{});
      await Promise.race([closed,delay(500)]);
      if(!peerExited)peer.kill();
      await Promise.race([closed,delay(1000)]);
    }
    await rm(dir,{recursive:true,force:true});
    await rm(home,{recursive:true,force:true});
  }
});
