import { writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Wait for the actual fixture result in Chromium. In contrast to --dump-dom
 * with a virtual-time budget, this waits for real browser task scheduling:
 * cross-frame loads, BroadcastChannel messages, and timers can race a virtual
 * clock even when the product works. A pending or missing result is an error,
 * never a pass. Use one bounded, private Chrome profile per fixture.
 */
export async function browserFixtureResult(
  browser: string, url: string, profile: string,
  opts: { width?: number; height?: number; timeoutMs?: number; screenshot?: string; touch?: boolean; screenshotPath?: string; allowPopups?: boolean; reducedMotion?: boolean; allowFixtureEscape?: boolean; allowFixtureTab?: boolean; allowFixtureTap?: boolean; allowFixtureKey?: boolean; matterDiagnostics?: boolean } = {},
): Promise<string> {
  const address = new URL(url);
  if (address.protocol !== "http:" || address.hostname !== "127.0.0.1")
    throw Error("Browser fixtures must use a loopback HTTP URL");
  const width = opts.width ?? 1024, height = opts.height ?? 960;
  const deadline = Date.now() + (opts.timeoutMs ?? 45_000);
  const child = spawn(browser, [
    "--headless", "--no-sandbox", "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-dev-shm-usage",
    // Only explicit multi-window fixtures may allow popups. Full Chrome blocks script-created
    // tabs without a user gesture; Chromium Headless Shell need not, so set the test contract.
    ...(opts.allowPopups ? ["--disable-popup-blocking"] : []),
    "--disable-background-networking", "--remote-debugging-pipe", "--user-data-dir=" + profile,
    "--window-size=" + width + "," + height, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], windowsHide: true });
  const input = child.stdio[3] as Writable, output = child.stdio[4] as Readable;
  let stderr = "", buffer = "", seq = 0, closed: Error | undefined;
  let lastMethod = "spawn", lastSnapshot = "no fixture snapshot";
  const pending = new Map<number, { resolve: (value: any) => void; reject: (reason: Error) => void }>();
  const fail = (error: Error) => {
    closed ??= error;
    for (const wait of pending.values()) wait.reject(error);
    pending.clear();
  };
  const exited = new Promise<void>(resolve => {
    child.once("error", error => { fail(error); resolve(); });
    child.once("exit", (code, signal) => {
      fail(Error("Chromium exited before fixture completion (" + (code ?? signal) + "): " + stderr));
      resolve();
    });
  });
  child.stderr?.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
  input.on("error", fail);
  output.on("error", fail);
  output.setEncoding("utf8");
  output.on("data", chunk => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf("\0")) >= 0) {
      const raw = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      try {
        const reply = JSON.parse(raw);
        const wait = pending.get(reply.id);
        if (wait) {
          pending.delete(reply.id);
          if (reply.error) wait.reject(Error(reply.error.message || "Chromium protocol error"));
          else wait.resolve(reply.result);
        }
      } catch (error) { fail(error instanceof Error ? error : Error(String(error))); }
    }
  });
  function call(method: string, params: object = {}, sessionId?: string): Promise<any> {
    lastMethod = method;
    if (closed) return Promise.reject(closed);
    return new Promise((resolve, reject) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) { reject(Error(method + " exceeded fixture deadline")); return; }
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(Error(method + " timed out")); }, remaining);
      pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      input.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
    });
  }
  try {
    const { targetId } = await call("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
    await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
    if (opts.touch) await call("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 }, sessionId);
    if (opts.reducedMotion) await call("Emulation.setEmulatedMedia", {features:[{name:"prefers-reduced-motion",value:"reduce"}]},sessionId);
    let pressedEscape = false;
    const pressedTabs=new Set<string>();
    const navigation = await call("Page.navigate", { url }, sessionId);
    if (navigation.errorText) throw Error(navigation.errorText);
    if (opts.allowPopups && opts.matterDiagnostics) await call("Page.bringToFront", {}, sessionId);
    while (Date.now() < deadline) {
      try {
        const evaluation = await call("Runtime.evaluate", {
          // Only the synthetic matter fixture opts in. Record a bounded
          // snapshot of phase/route/counters, never credentials, bodies or query text.
          expression: opts.matterDiagnostics
            ? "(()=>({result:document.getElementById('result')?.textContent,trace:{route:location.pathname.slice(0,160),ready:document.readyState,visibility:document.visibilityState,hasResult:!!document.getElementById('result'),stage:String(window.__matterFixtureStage||'').slice(0,160),error:String(window.__matterFixtureError||'').slice(0,80),requests:window.__matterFixtureDiagnostic?.()}}))()"
            : "document.getElementById('result')?.textContent", returnByValue: true,
        }, sessionId);
        const value = evaluation.result?.value;
        if (opts.matterDiagnostics) lastSnapshot = JSON.stringify(value?.trace ?? {evaluation: evaluation.exceptionDetails?.text ?? "no value"}).slice(0, 1200);
        const result = opts.matterDiagnostics ? value?.result : value;
        if (opts.allowFixtureEscape && result === "press-escape") {
          if (!pressedEscape) {
            pressedEscape=true;
            for (const type of ["rawKeyDown","keyUp"]) await call("Input.dispatchKeyEvent",{type,key:"Escape",code:"Escape",windowsVirtualKeyCode:27},sessionId);
          }
        } else if(opts.allowFixtureTap&&opts.touch&&typeof result==="string"&&/^tap-fixture:[0-9]{1,4},[0-9]{1,4}$/.test(result)){
          if(!pressedTabs.has(result)){
            pressedTabs.add(result);const [x,y]=result.slice("tap-fixture:".length).split(",").map(Number);
            if(x<0||x>=width||y<0||y>=height)throw Error("fixture tap outside emulated viewport");
            await call("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x,y}]},sessionId);
            await call("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]},sessionId);
          }
        } else if(opts.allowFixtureTab&&typeof result==="string"&&/^press-tab:[a-z0-9-]+$/.test(result)){
          if(!pressedTabs.has(result)){
            pressedTabs.add(result);
            for(const type of ["rawKeyDown","keyUp"])await call("Input.dispatchKeyEvent",{type,key:"Tab",code:"Tab",windowsVirtualKeyCode:9},sessionId);
          }
        } else if(opts.allowFixtureKey&&typeof result==="string"&&/^press-key:(ArrowLeft|ArrowRight|Home|End|Enter):[a-z0-9-]+$/.test(result)){
          if(!pressedTabs.has(result)){pressedTabs.add(result);const key=result.split(":")[1],code=key;
            const keys:Record<string,number>={ArrowLeft:37,ArrowRight:39,Home:36,End:35,Enter:13};
            // Enter's native button activation requires a keyDown character,
            // unlike directional keys which are raw navigation. Keep the
            // opt-in fixture protocol limited to these exact named keys.
            if(key==="Enter"){
              await call("Input.dispatchKeyEvent",{type:"keyDown",key,code,windowsVirtualKeyCode:13,nativeVirtualKeyCode:13,text:"\r",unmodifiedText:"\r"},sessionId);
              await call("Input.dispatchKeyEvent",{type:"keyUp",key,code,windowsVirtualKeyCode:13,nativeVirtualKeyCode:13},sessionId);
            }else for(const type of ["rawKeyDown","keyUp"])await call("Input.dispatchKeyEvent",{type,key,code,windowsVirtualKeyCode:keys[key]},sessionId);
          }
        } else if(opts.allowPopups&&opts.matterDiagnostics&&typeof result==="string"&&/^foreground-after-preview:[1-9]\d*$/.test(result)){
          // Restore focus to the actual opener, not an artificial timer or
          // a fabricated visibility state. The fixture observes visibility
          // and continues only after the real popup has been verified/closed.
          await call("Page.bringToFront",{},sessionId);
          await call("Runtime.evaluate",{expression:"(()=>{const r=document.getElementById('result');if(r?.textContent==="+JSON.stringify(result)+")r.textContent='pending';})()"},sessionId);
        } else if (typeof result === "string" && result.trim() && result !== "pending") {
          // The report fixture requests a passing screenshot; the toolbar also
          // records the failing baseline for visual comparison. Keep both.
          const paths = [opts.screenshotPath, result === "PASS" ? opts.screenshot : undefined].filter((path): path is string => Boolean(path));
          if (paths.length) {
            const shot = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, sessionId);
            const image = Buffer.from(shot.data, "base64");
            for (const path of new Set(paths)) await writeFile(path, image);
          }
          return result;
        }
      } catch (error) {
        // Navigation can briefly replace the blank document's execution context.
        // No fixture error, protocol timeout or browser shutdown is ignored.
        if (!(error instanceof Error) || !/Execution context was destroyed|Cannot find context with specified id|Cannot find default execution context/i.test(error.message)) throw error;
      }
      await sleep(50);
    }
    throw Error("Browser fixture did not complete within the real-time deadline: " + stderr);
  } catch (error) {
    if (opts.matterDiagnostics)
      throw new Error((error instanceof Error ? error.message : String(error)) + "\nMatter fixture diagnostic: " + JSON.stringify({lastMethod,lastSnapshot}), {cause:error});
    throw error;
  } finally {
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      child.kill("SIGTERM");
      if (!await Promise.race([exited.then(() => true), sleep(2000).then(() => false)])) {
        child.kill("SIGKILL");
        await exited;
      }
    }
  }
}
