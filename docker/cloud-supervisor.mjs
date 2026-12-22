import { createServer } from "node:net";
import { execFile, spawn } from "node:child_process";
import { mkdir, chmod, chown, lstat, readdir, readlink, symlink, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, isAbsolute, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { frames, send, decode, encode, DEFAULT_CLOUD_SOCKET } from "../shared/cloud-wire.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ownerPattern = /^[a-zA-Z0-9_-]{1,100}$/;
export function validateOwner(owner) {
  if (typeof owner !== "string" || !ownerPattern.test(owner)) throw Error("Cloud execution requires an authenticated owner");
}
export function serviceEnvironment(env = process.env) {
  // setpriv changes UID/GID, not HOME; CLI discovery must use the service account's home.
  return { ...env, HOME: "/home/node", USER: "node", LOGNAME: "node" };
}
export function tenantEnvironment(identity, extra = {}) {
  // In particular, never inherit the service's database, vault, provider or Kubernetes credentials.
  const env = { PATH: `${join(identity.home, ".local/bin")}:/usr/local/bin:/usr/bin:/bin`, LANG: "C.UTF-8", HOME: identity.home, USER: identity.name,
    LOGNAME: identity.name, TMPDIR: identity.tmp, XDG_CONFIG_HOME: join(identity.home, ".config"),
    XDG_CACHE_HOME: join(identity.home, ".cache"), GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1" };
  for (const [key, value] of Object.entries(extra)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string" || value.includes("\0")) throw Error("Invalid execution environment");
    env[key] = value;
  }
  return env;
}
const dropPrivileges = (identity) => ["--reuid=" + identity.uid, "--regid=" + identity.uid, "--clear-groups", "--no-new-privs", "--bounding-set=-all", "--inh-caps=-all", "--ambient-caps=-all", "--"];
export function execCommand(command, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { encoding: "utf8", killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, ...options },
      (error, stdout = "", stderr = "") => {
        if (!error) return resolve({ status: 0, stdout, stderr, error: undefined });
        if (typeof error.code === "number" && !error.killed && !error.signal) {
          return resolve({ status: error.code, stdout, stderr, error: undefined });
        }
        resolve({ status: null, stdout, stderr, error });
      },
    );
  });
}
async function system(command, args, run = execCommand) {
  const result = await run(command, args, { timeout: 10000, env: { PATH: "/usr/sbin:/usr/bin:/bin", LANG: "C.UTF-8" } });
  if (result.error || result.status !== 0) throw Error(`${command} failed: ${result.error?.message || result.stderr}`);
  return result.stdout;
}
async function lookup(kind, key, run = execCommand) {
  const result = await run("/usr/bin/getent", [kind, String(key)], { timeout: 10000 });
  if (result.error || (result.status !== 0 && result.status !== 2)) throw Error("Cannot inspect system identities");
  return result.status === 0 ? result.stdout.trim().split(":") : undefined;
}
async function directory(path, uid, gid, mode) {
  let created = false;
  try { await mkdir(path, { mode }); created = true; } catch (error) { if (error.code !== "EEXIST") throw error; }
  const st = await lstat(path);
  if (!st.isDirectory() || st.isSymbolicLink() || (!created && (st.uid !== uid || st.gid !== gid))) throw Error("Unsafe cloud directory or lost identity mapping: " + path);
  await chown(path, uid, gid); await chmod(path, mode);
  const locked = await lstat(path);
  if (locked.uid !== uid || locked.gid !== gid || (locked.mode & 0o777) !== mode) throw Error("Cloud volumes must enforce POSIX ownership and permissions: " + path);
}

const sandbox = "/usr/local/libexec/vega-cloud-allowlist";
const unavailable = "Cloud filesystem allowlist unavailable; task not started (no fallback)";
export async function checkKernel(run = execCommand) {
  // This disposable unprivileged process actually installs an empty ruleset.
  // No runtime mount paths, permission checks or credentials are needed.
  const r = await run("/usr/bin/setpriv", [...dropPrivileges({uid: 1000}), sandbox, "--check-kernel"],
    { timeout: 5000, env: {} });
  if (r.error || r.status !== 0) return false;
  // Verify add_rule, openat2, enforcement and Node exec using only immutable
  // image resources and empty Vega-owned test roots. No tenant or host mounts.
  const probe = "/opt/vega-policy-check";
  const full = await run("/usr/bin/setpriv", [...dropPrivileges({uid:1000}), sandbox,
    ...["workspace","home","tmp"].map(n => join(probe,n)), process.execPath, "-e", "process.exit(0)"],
    { timeout: 5000, env: {} });
  return !full.error && full.status === 0;
}
function under(root, path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) return false;
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}
function accessDenied() { return Object.assign(Error("Path outside the tenant file allowlist"), { code: "EACCES" }); }
export function checkRequestPaths(identity, request) {
  const owned = (path) => [identity.cwd, identity.home, identity.tmp].some(root => under(root, path));
  if (request.kind === "exec") {
    if (request.cwd && !owned(request.cwd)) throw accessDenied();
    return;
  }
  if (request.kind !== "fs" || request.method === "signal") return;
  const [source, dest] = request.args || [];
  // Reject out-of-scope absolute names before even a stat/access. The bundled
  // extension is needed for the broker's private Chromium profile preparation.
  const reads = ["access", "readFile", "readRange", "stat", "lstat", "realpath", "readdir", "readlink", "cp"];
  if (!owned(source) && !(reads.includes(request.method) && under("/app/extension", source))) throw accessDenied();
  if (["cp", "rename"].includes(request.method) && !owned(dest)) throw accessDenied();
}

const metadataOps = new Set(["stat","lstat","access","realpath","readlink","chmod"]);
export function metadataArgs(identity, method, args) {
  if (!metadataOps.has(method)) return;
  const roots = [identity.cwd, identity.home, identity.tmp, "/app/extension"];
  const idx = roots.findIndex(root => under(root, args[0]));
  if (idx === -1 || (idx === 3 && method === "chmod")) throw accessDenied();
  const rel = relative(roots[idx], args[0]) || ".";
  const mode = method === "chmod" && typeof args[1] === "string" && /^[0-7]+$/.test(args[1]) ?
    parseInt(args[1], 8) : args[1] ?? (method === "chmod" ? -1 : 0);
  if (["chmod","access"].includes(method) && !Number.isInteger(mode)) throw Error("Invalid permission mode");
  return [method, String(idx), rel, ["chmod","access"].includes(method) ? String(mode) : "0"];
}

export class CloudSupervisor {
  constructor(data = "/data", workspace = "/workspace", socket = DEFAULT_CLOUD_SOCKET, opts = {}) {
    this.data = data; this.workspace = workspace; this.socket = socket;
    this.browserTmpRoot = socket === DEFAULT_CLOUD_SOCKET ? "/opt/vega-tmp" : join(dirname(dirname(socket)), "browser-tmp");
    this.exec = opts.exec || execCommand;
    this.policyReady = false;
    this.spawn = opts.spawn || spawn;
    this.children = new Map(); this.cleanups = new Set(); this.sockets = new Set(); this.tail = Promise.resolve(); this.ready = new Map();
  }
  confined(identity, command, notify = false) {
    if (!this.policyReady) throw Error(unavailable);
    validateOwner(identity.owner);
    const dir = join(this.workspace, ".vega-users", identity.owner);
    return [...dropPrivileges(identity), sandbox, ...(notify ? ["--notify"] : []),
      join(dir, "workspace"), join(dir, "home"), join(dir, "tmp"), command];
  }
  async start() {
    if (process.platform !== "linux" || process.getuid() !== 0) throw Error("Docker cloud isolation requires the trusted root launcher; refusing shared-UID fallback");
    process.umask(0o077);
    this.policyReady = await checkKernel(this.exec);
    // Only Vega-owned roots: never walk, chown or chmod arbitrary old volume entries.
    for (const root of [this.data, this.workspace]) {
      const st = await lstat(root);
      if (!st.isDirectory() || st.isSymbolicLink() || ![0, 1000].includes(st.uid)) throw Error("Unsafe mounted directory: " + root);
      await chown(root, 1000, 1000); await chmod(root, 0o711);
    }
    await chmod("/home/node", 0o700);
    await directory(join(this.data, ".vega-identities"), 0, 0, 0o700);
    this.db = new DatabaseSync(join(this.data, ".vega-identities", "users.sqlite"));
    this.db.exec("CREATE TABLE IF NOT EXISTS users(owner TEXT PRIMARY KEY,uid INTEGER UNIQUE NOT NULL)");
    const userRoot = join(this.workspace, ".vega-users");
    await directory(userRoot, 0, 0, 0o711);
    const rows = this.db.prepare("SELECT owner,uid FROM users").all(), known = new Map(rows.map((row) => [row.owner, row.uid]));
    // Lost identity data must never allocate an old UID to a new owner after an image replacement.
    for (const name of await readdir(userRoot)) {
      const st = await lstat(join(userRoot, name));
      if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== 0 || known.get(name) !== st.gid) throw Error("Cloud identity mapping does not match existing workspaces; restore both volumes from the same backup");
    }
    // Fixed, image-owned directory: service group may traverse, never replace the socket.
    await directory(dirname(this.socket), 0, 1000, 0o710);
    await directory(this.browserTmpRoot, 0, 0, 0o711);
    await rm(this.socket, { force: true });
    // Rehydrate accounts lazily in ensure(). A saved tenant may be unavailable;
    // never prewarm an old worker (or make one tenant's failure abort the website).
    this.server = createServer((socket) => this.accept(socket));
    await new Promise((yes, no) => { this.server.once("error", no); this.server.listen(this.socket, yes); });
    await chown(this.socket, 1000, 1000); await chmod(this.socket, 0o600);
  }
  ensure(owner) {
    if (!this.policyReady) throw Error(unavailable);
    validateOwner(owner);
    const pending = this.ready.get(owner);
    if (pending) return pending;
    const task = this.tail.then(async () => {
      let row = this.db.prepare("SELECT uid FROM users WHERE owner=?").get(owner);
      if (!row) {
        let uid = Number(this.db.prepare("SELECT COALESCE(MAX(uid),10000)+1 AS uid FROM users").get().uid);
        while (uid < 60000 && ((await lookup("passwd", uid, this.exec)) || (await lookup("group", uid, this.exec)))) uid++;
        if (uid >= 60000) throw Error("Cloud UID range exhausted");
        this.db.prepare("INSERT INTO users VALUES(?,?)").run(owner, uid);
        row = { uid };
      }
      const uid = Number(row.uid);
      if (!Number.isInteger(uid) || uid < 10001 || uid >= 60000) throw Error("Invalid saved cloud UID");
      const name = "vega_u" + uid, guard = join(this.workspace, ".vega-users", owner);
      const identity = { owner, uid, name, home: join(guard, "home"), cwd: join(guard, "workspace"), tmp: join(guard, "tmp") };
      const [account, named, group, namedGroup] = await Promise.all([
        lookup("passwd", uid, this.exec),
        lookup("passwd", name, this.exec),
        lookup("group", uid, this.exec),
        lookup("group", name, this.exec),
      ]);
      if ((account && account[0] !== name) || (named && Number(named[2]) !== uid) || (group && group[0] !== name) || (namedGroup && Number(namedGroup[2]) !== uid)) throw Error("Saved cloud UID/GID conflicts with a system account");
      if (!group) await system("/usr/sbin/groupadd", ["--gid", String(uid), name], this.exec);
      if (!account) await system("/usr/sbin/useradd", ["--uid", String(uid), "--gid", String(uid), "--no-create-home", "--home-dir", identity.home, "--shell", "/usr/sbin/nologin", name], this.exec);
      else if (Number(account[3]) !== uid || account[5] !== identity.home || account[6] !== "/usr/sbin/nologin") throw Error("Saved cloud account attributes changed");
      // Root owns the guard: a task cannot expose its private directory by chmod'ing its own workspace.
      await directory(guard, 0, uid, 0o710);
      await directory(identity.home, uid, uid, 0o700);
      await directory(identity.cwd, uid, uid, 0o700);
      await directory(identity.tmp, uid, uid, 0o700);
      // Chromium's internal addresses are limited by sockaddr_un. This
      // root-controlled short name points to the already-granted private tmp;
      // no shared temp or extra filesystem capability is granted.
      const short = join(this.browserTmpRoot, String(uid));
      try { await symlink(identity.tmp, short); } catch (e) {
        if (e.code !== "EEXIST" || await readlink(short) !== identity.tmp) throw Error("Invalid private browser temp mapping");
      }
      const reset = await this.exec("/usr/bin/setpriv", [...this.confined(identity, "/usr/bin/python3"), "-ISB",
        join(here, "cloud-files.py"), identity.cwd, identity.home, identity.tmp, "--clear-keys"],
        {timeout:10000, env:{ PATH:"/usr/bin:/bin" }});
      if (reset.status === 125 || reset.status === 77 || reset.error) { this.policyReady = false; throw Error(unavailable); }
      if (reset.status !== 0) throw Error("Cannot prepare private tenant scratch space");
      return identity;
    });
    this.tail = task.catch(() => {});
    this.ready.set(owner, task);
    task.catch(() => this.ready.delete(owner));
    return task;
  }
  accept(socket) {
    this.sockets.add(socket);
    let requested = false, child, identity, executing = false, cleanupTask;
    const kill = () => {
      if (!child?.pid) return Promise.resolve();
      if (cleanupTask) return cleanupTask;
      const pid = child.pid;
      const target = child;
      const runCleanup = (async () => {
        try {
          // Fixed signal-only cleanup as the tenant UID (not a task launch).
          // Never require a working policy installer to stop an already running group.
          if (executing && identity) {
            await this.exec(
              "/usr/bin/setpriv",
              [...dropPrivileges(identity), "/usr/bin/kill", "-KILL", "--", String(-pid)],
              { env: { PATH: "/usr/bin:/bin" }, timeout: 5000, killSignal: "SIGKILL" },
            );
          }
        } catch {} finally {
          if (target.exitCode === null && target.signalCode === null) {
            try { target.kill("SIGKILL"); } catch {}
          }
        }
      })().finally(() => {
        this.cleanups.delete(runCleanup);
      });
      this.cleanups.add(runCleanup);
      cleanupTask = runCleanup;
      return runCleanup;
    };
    socket.on("error", () => {});
    socket.on("close", () => { this.sockets.delete(socket); void kill(); });
    socket.setTimeout(30000, () => { if (!requested) socket.destroy(); });
    frames(socket, (message) => {
      if (requested) {
        if (!child || ![0, 3].includes(message.fd)) return socket.destroy(Error("Invalid cloud input"));
        const stream = child.stdio[message.fd];
        if (message.end) stream?.end();
        else if (typeof message.data === "string" && message.data.length <= 2 * 1024 * 1024) {
          if (stream && !stream.write(Buffer.from(message.data, "base64"))) { socket.pause(); stream.once("drain", () => socket.resume()); }
        } else socket.destroy(Error("Invalid cloud input"));
        return;
      }
      requested = true;
      void (async () => {
        const request = decode(message);
        if (request.kind === "health") { send(socket, { healthy: this.policyReady }); return socket.end(); }
        if (!this.policyReady) throw Error(unavailable);
        identity = await this.ensure(request.owner);
        if (socket.destroyed) return;
        if (request.kind === "ensure") { send(socket, { identity }); return socket.end(); }
        if (!["fs", "exec"].includes(request.kind)) throw Error("Invalid cloud operation");
        checkRequestPaths(identity, request);
        const filesystem = request.kind === "fs";
        executing = !filesystem;
        const command = filesystem ? process.execPath : request.command;
        const args = filesystem ? [] : request.args || [];
        if (typeof command !== "string" || !command || command.includes("\0") || !Array.isArray(args) || args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) throw Error("Invalid cloud command");
        const env = tenantEnvironment(identity);
        if (!filesystem) {
          if (request.command === "/usr/bin/chromium") env.TMPDIR = join(this.browserTmpRoot, String(identity.uid));
          tenantEnvironment(identity, request.env); // Validate, but never give user variables to the privileged setpriv loader.
          env.VEGA_CLOUD_LAUNCH = JSON.stringify({ command, args, env: request.env || {} });
        }
        const meta = filesystem && metadataArgs(identity, request.method, request.args);
        const cwd = request.cwd || identity.cwd, roots = [identity.cwd, identity.home, identity.tmp];
        const cwdIndex = !filesystem ? roots.findIndex(p => under(p,cwd)) : -1;
        if (!filesystem && cwdIndex === -1) throw accessDenied();
        const launch = meta ? [...this.confined(identity, "--metadata", true), ...meta] :
          filesystem ? [...this.confined(identity, "/usr/bin/python3", true), "-ISB", join(here, "cloud-files.py"), identity.cwd, identity.home, identity.tmp] :
          [...this.confined(identity, "--chdir", true), String(cwdIndex), relative(roots[cwdIndex],cwd) || ".",
            process.execPath, join(here, "cloud-run.mjs")];
        child = this.spawn("/usr/bin/setpriv", launch, {
          cwd: "/", env, detached: true,
          stdio: ["pipe", "pipe", "pipe", "pipe", "pipe", "pipe"],
        });
        let installed = false;
        child.stdio[5].once("data", (data) => {
          if (data.length !== 1 || data[0] !== 1) return socket.destroy(Error("Invalid policy acknowledgement"));
          installed = true;
          if (!filesystem && !socket.destroyed) send(socket, { ready: true });
        });
        this.children.set(child, kill);
        for (const stream of child.stdio) stream?.on("error", () => {});
        for (const fd of [1, 2, 4]) child.stdio[fd].on("data", (data) => {
          if (!send(socket, { fd, data: data.toString("base64") })) { child.stdio[fd].pause(); socket.once("drain", () => child.stdio[fd].resume()); }
        });
        child.once("error", (error) => { send(socket, { error: error.message }); socket.end(); });
        child.once("close", (code) => {
          this.children.delete(child);
          if (!installed && (code === 125 || code === 77)) this.policyReady = false;
          void kill().finally(() => {
            if (!socket.destroyed && socket.writable) {
              send(socket, installed ? { exit: code ?? 1 } : code === 126 ?
                { error: "Cloud working directory outside allowed scope or unavailable", code: "EACCES" } : { error: unavailable });
              socket.end();
            }
          });
        });
        if (filesystem) child.stdin.end(meta ? undefined : JSON.stringify(encode({ method: request.method, args: request.args })));

      })().catch((error) => { send(socket, { error: error.message, code: error.code }); socket.end(); });
    });
  }
  async close() {
    for (const socket of this.sockets) socket.destroy();
    const kills = [...this.children.values()].map((kill) => kill());
    await Promise.allSettled([...kills, ...this.cleanups]);
    if (this.server) await new Promise((yes) => this.server.close(yes));
    this.db?.close();
  }
}

async function main() {
  const supervisor = new CloudSupervisor();
  await supervisor.start();
  // The web service remains UID 1000. Only this fixed launcher retains identity-management privileges.
  const app = spawn("/usr/bin/setpriv", [...dropPrivileges({ uid: 1000 }), process.execPath, join(here, "start.mjs")], {
    env: { ...serviceEnvironment(), VEGA_CLOUD_ISOLATION: "1", VEGA_CLOUD_SOCKET: supervisor.socket }, stdio: "inherit",
  });
  const stop = () => app.kill("SIGTERM");
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
  const code = await new Promise((yes) => { app.once("exit", (code) => yes(code ?? 1)); app.once("error", () => yes(1)); });
  await supervisor.close(); process.exitCode = code;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch((error) => { console.error("[Vega] cloud isolation startup failed:", error.message); process.exitCode = 1; });
