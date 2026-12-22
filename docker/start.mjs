import { spawn } from "node:child_process";
import { mkdir, access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { prepareHeadlessDownloads } from "../shared/headless-downloads.mjs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { apiAddress, connected } from "./healthcheck.mjs";

export const DEFAULT_SHUTDOWN_GRACE_MS = 25000;
export const DEFAULT_NITRO_SHUTDOWN_TIMEOUT_MS = 10000;

export function shutdownGraceMs(env = process.env) {
  const raw = env.VEGA_SHUTDOWN_GRACE_MS?.trim();
  if (!raw) return DEFAULT_SHUTDOWN_GRACE_MS;
  const parsed = Math.floor(Number(raw));
  return Number.isFinite(parsed) && parsed >= 1000 ? parsed : DEFAULT_SHUTDOWN_GRACE_MS;
}

export function nitroShutdownTimeout(env = process.env) {
  const explicit = env.NITRO_SHUTDOWN_TIMEOUT?.trim();
  if (explicit) {
    const parsed = Math.floor(Number(explicit));
    if (Number.isFinite(parsed) && parsed > 0) return String(parsed);
  }
  const graceMs = shutdownGraceMs(env);
  // Keep Nitro's timeout strictly shorter than start.mjs's SIGKILL timer (at most half so HTTP drain + close hook fit).
  return String(Math.min(DEFAULT_NITRO_SHUTDOWN_TIMEOUT_MS, Math.max(1000, Math.floor(graceMs / 2))));
}

export function superviseEnvironment(env = process.env) {
  return {
    ...env,
    NITRO_HOST: "0.0.0.0",
    NITRO_SHUTDOWN_TIMEOUT: nitroShutdownTimeout(env),
    VEGA_CHROME_PORT: "47753",
    VEGA_BROWSER_MODE: "isolated",
    VEGA_CHROMIUM_EXTERNAL: "1",
    ...(env.VEGA_DB?.trim() ? {} : { VEGA_DB: "/data/vega.db" }),
  };
}

export function chromiumArguments(profile, extension, sandbox = "0") {
  if (!["0", "1"].includes(sandbox))
    throw Error("VEGA_CHROMIUM_NO_SANDBOX must be 0 or 1");
  return [
    "--headless=new",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1440,900",
    "--password-store=basic",
    "--disable-dev-shm-usage",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    // Cloud/VPC smart DNS can resolve same-region COS/OSS domains to internal IPs, triggering Chromium LNA/PNA blocks on http:// pages in direct mode.
    "--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests",
    // No debugging bar resizing the viewport on attach; only the Vega extension runs in this profile.
    "--silent-debugger-extension-api",
    `--user-data-dir=${profile}`,
    `--disable-extensions-except=${extension}`,
    `--load-extension=${extension}`,
    ...(sandbox === "1" ? ["--no-sandbox"] : []),
    "about:blank",
  ];
}

export async function supervise() {
  if (process.platform !== "linux")
    throw Error("This launcher is for the Linux Docker image");
  process.umask(0o077);
  const app = fileURLToPath(new URL("../", import.meta.url));
  const env = superviseEnvironment(process.env);
  const graceMs = shutdownGraceMs(env);
  const address = apiAddress(env);
  const profile = "/data/chromium",
    extension = join(app, "extension");
  const args = chromiumArguments(
    profile,
    extension,
    env.VEGA_CHROMIUM_NO_SANDBOX || "0",
  );
  const manifest = JSON.parse(
    await readFile(join(extension, "manifest.json"), "utf8"),
  );
  if (manifest.manifest_version !== 3 || !manifest.key)
    throw Error("Bundled Chrome extension manifest/key missing");
  for (const path of ["/data", profile, "/data/downloads", "/workspace"]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await access(path, constants.W_OK);
  }
  if (args.includes("--no-sandbox"))
    console.warn(
      "[Vega] Chromium sandbox explicitly disabled. Do not expose this container to untrusted users or mount host credentials.",
    );
  const children = [];
  const stop = new AbortController();
  const requestStop = () => stop.abort();
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, requestStop);
  const launch = (name, command, args) => {
    const child = spawn(command, args, {
      cwd: "/workspace",
      env,
      stdio: "inherit",
      detached: true,
    });
    const state = { name, child, exit: null, done: null };
    state.done = new Promise((resolve) => {
      child.once("error", (error) => {
        state.exit = 1;
        console.error(`[Vega] ${name}: ${error.message}`);
        resolve(1);
      });
      child.once("exit", (code, signal) => {
        state.exit = code ?? 1;
        if (!stop.signal.aborted)
          console.error(`[Vega] ${name} exited (${code ?? signal})`);
        resolve(state.exit);
      });
    });
    children.push(state);
    return state;
  };
  const alive = () => {
    const failed = children.find((child) => child.exit !== null);
    if (failed)
      throw Error(
        `${failed.name} stopped. Check the logs above. Chromium requires a working Linux sandbox; no automatic --no-sandbox fallback is performed.`,
      );
    stop.signal.throwIfAborted();
  };
  let stopped;
  try {
    stopped = new Promise((resolve) =>
      stop.signal.addEventListener("abort", () => resolve(0), { once: true }),
    );
    launch("Nitro", process.execPath, [join(app, ".output/server/index.mjs")]);
    let ready = false;
    for (const deadline = Date.now() + 30000; Date.now() < deadline; ) {
      alive();
      try {
        const response = await fetch(address, {
          headers: { Authorization: `Bearer ${env.VEGA_TOKEN}` },
          signal: AbortSignal.timeout(1000),
        });
        ready = response.ok;
        await response.body?.cancel();
      } catch {}
      if (ready) break;
      await delay(250, undefined, { signal: stop.signal });
    }
    if (!ready)
      throw Error("Nitro did not become ready within the startup budget");
    if (env.VEGA_CLOUD_ISOLATION === "1") {
      if (await connected(env).catch(() => false)) console.info("[Vega] Per-user cloud execution ready; private browsers start on demand.");
      else console.error("[Vega] Cloud execution unavailable. Web service remains online; no shared browser or executor fallback.");
      const result = await Promise.race([stopped, ...children.map((child) => child.done)]);
      return stop.signal.aborted ? 0 : result || 1;
    }
    await prepareHeadlessDownloads(profile, "/data/downloads");
    launch("Chromium", "/usr/bin/chromium", args);
    let paired = false;
    for (const deadline = Date.now() + 50000; Date.now() < deadline; ) {
      alive();
      try {
        paired = await connected(env);
      } catch {}
      if (paired) break;
      await delay(500, undefined, { signal: stop.signal });
    }
    if (!paired)
      throw Error(
        "Chrome extension did not pair within the startup budget; inspect Chromium/extension logs",
      );
    console.info(
      `[Vega] Chromium extension ${manifest.version} loaded and paired. Open the published web port; no debugger or bridge port is exposed.`,
    );
    const result = await Promise.race([
      stopped,
      ...children.map((child) => child.done),
    ]);
    return stop.signal.aborted ? 0 : result || 1;
  } catch (error) {
    if (stop.signal.aborted) return 0;
    throw error;
  } finally {
    stop.abort();
    for (const { child } of children)
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {}
      }
    const kill = setTimeout(() => {
      for (const { child } of children)
        if (child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {}
        }
    }, graceMs);
    try {
      await Promise.all(children.map((child) => child.done));
    } finally {
      clearTimeout(kill);
    }
    for (const signal of ["SIGTERM", "SIGINT"])
      process.off(signal, requestStop);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    process.exitCode = await supervise();
  } catch (error) {
    console.error(`[Vega] Container startup failed: ${error.message}`);
    process.exitCode = 1;
  }
}
