import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { chromiumArguments } from "../docker/start.mjs";
import { connected, apiAddress } from "../docker/healthcheck.mjs";
import { tenantEnvironment } from "../docker/cloud-supervisor.mjs";
import { HeadlessBrowser } from "../server/core/headless";
import { isolatedBrowserPresence } from "../server/core/presence";
import { Store } from "../server/core/store";
import { Vault } from "../server/core/vault";
import { Employee } from "../server/core/employee";

test("container Chromium automatically loads the fixed extension in its private persistent profile without opening CDP", () => {
  const args = chromiumArguments("/data/chromium", "/app/extension", "0");
  assert(args.includes("--headless=new"));
  assert(args.includes("--user-data-dir=/data/chromium"));
  assert(args.includes("--load-extension=/app/extension"));
  assert(args.includes("--disable-extensions-except=/app/extension"));
  assert(args.includes("--silent-debugger-extension-api"));
  assert(args.includes("--disable-dev-shm-usage"));
  assert(args.includes("--disable-background-timer-throttling"));
  assert(args.includes("--disable-backgrounding-occluded-windows"));
  assert(args.includes("--disable-renderer-backgrounding"));
  assert(
    args.includes(
      "--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests",
    ),
  );
  assert(
    !args.some((arg: string) =>
      /no-sandbox|disable.*sandbox|remote-debugging|ignore-certificate|disable-web-security/.test(
        arg,
      ),
    ),
  );
  assert(
    chromiumArguments("/data/chromium", "/app/extension", "1").includes(
      "--no-sandbox",
    ),
  );
  assert.throws(() =>
    chromiumArguments("/data/chromium", "/app/extension", "yes"),
  );
});

test("externally supervised Chromium prevents Nitro from spawning a competing instance", async () => {
  const mode = process.env.VEGA_BROWSER_MODE,
    external = process.env.VEGA_CHROMIUM_EXTERNAL;
  process.env.VEGA_BROWSER_MODE = "isolated";
  process.env.VEGA_CHROMIUM_EXTERNAL = "1";
  try {
    const browser = new HeadlessBrowser();
    await browser.start("/data/vega.db");
    assert.equal(browser.child, undefined);
    assert.equal(browser.dir, undefined);
  } finally {
    if (mode === undefined) delete process.env.VEGA_BROWSER_MODE;
    else process.env.VEGA_BROWSER_MODE = mode;
    if (external === undefined) delete process.env.VEGA_CHROMIUM_EXTERNAL;
    else process.env.VEGA_CHROMIUM_EXTERNAL = external;
  }
});

test("container health requires authenticated extension pairing, not merely an alive HTTP server", async () => {
  let paired = false,
    isolated = false,
    ready = true,
    status = 200,
    calls = 0;
  const token = "test-only-docker-access-token";
  const server = createServer((req, res) => {
    calls++;
    assert.equal(req.url, "/api/health");
    assert.equal(req.headers.authorization, "Bearer " + token);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ connected: paired, ready, isolated }));
  });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  const env = {
    NITRO_PORT: String((server.address() as any).port),
    VEGA_TOKEN: token,
  };
  try {
    assert.equal(await connected(env), false);
    paired = true;
    assert.equal(await connected(env), true);
    status = 401;
    assert.equal(await connected(env), false);
    assert.throws(() => apiAddress({ ...env, VEGA_TOKEN: "short" }));
    assert.throws(() => apiAddress({ ...env, NITRO_PORT: "0" }));
    assert.throws(() => apiAddress({ ...env, NITRO_PORT: "not-a-port" }));
    status = 200; paired = false; isolated = true;
    const cloud = { ...env, VEGA_CLOUD_ISOLATION: "1" };
    assert.equal(await connected(cloud), true, "cloud health does not require a shared browser");
    ready = false;
    assert.equal(await connected(cloud), false, "identity executor failure is not healthy");
    ready = true; isolated = false;
    assert.equal(await connected(cloud), false, "a legacy shared process is not an isolated executor");
    assert.equal(calls, 6);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((yes) => server.close(() => yes()));
  }
});

test("isolated-browser presence applies to any platform with a private headless browser", () => {
  assert.equal(isolatedBrowserPresence("linux", undefined), undefined);
  assert.equal(isolatedBrowserPresence("win32", undefined), undefined);
  for (const platform of ["linux", "win32", "darwin"]) {
    const p = isolatedBrowserPresence(platform, "isolated", 10000)!;
    assert.equal(p.source, "isolated-chromium");
    assert(p.available && !p.locked);
    assert.equal(p.sampledAt! - p.idleMs, 0);
  }
});

test("dedicated container browser tasks start without claiming a physical desktop and retain normal task isolation", async () => {
  const store = await Store.open(":memory:");
  const sessions: string[] = [];
  let takeovers = 0;
  const employee = new Employee(store, new Vault(store), {
    run: async (session) => {
      sessions.push(session);
      // This fixture observes the computer turn's startup, not a successful delivery.
      // Stop further turns with the current scheduler gate; legacy enabled=false is ignored
      // and an empty mock run would otherwise trigger an immediate recovery turn.
      await employee.updateProfile((s) => {
        s.sleeping = true;
        s.sleepSource = "manual";
      });
    },
    cancel: () => {},
    isRunning: () => false,
    emit: (type) => {
      if (type === "employee_takeover") takeovers++;
    },
    config: () => ({ scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] }, model: "p/vision" }),
    presence: async () => isolatedBrowserPresence("linux", "isolated")!,
  });
  employee.closed = true;
  try {
    await employee.execute("", {
      action: "add",
      kind: "todo",
      text: "only control the private browser",
    });
    await employee.update((s) => {
      s.tasks[0].side = "computer";
    });
    employee.lastActivity = Date.now();
    employee.closed = false;
    assert.equal((await employee.tick()).claimed, 1);
    assert(await employee.waitIdle(5000), "computer turn must fully settle");
    const state = await employee.state(), task = state.tasks[0];
    assert(state.sleeping);
    // A further real scheduler tick must not execute our deliberately unfinished mock again.
    assert.equal((await employee.tick()).claimed, 0);
    assert.equal(sessions.length, 1);
    assert.equal(takeovers, 0);
    assert.equal(task.computerSession, sessions[0]);
    const session = await store.session(sessions[0]);
    assert.equal(session.taskId, task.id);
    assert.equal(session.relayComputer, true);
    assert.equal(task.workSession || "", "");
  } finally {
    employee.close();
    await employee.waitIdle(5000);
    await store.close();
  }
});

test("Docker image builds Linux-native artifacts, uses a restricted identity launcher and keeps bridge/debug ports private", () => {
  const docker = readFileSync("Dockerfile", "utf8"),
    ignore = readFileSync(".dockerignore", "utf8");
  assert.match(docker, /FROM node:24-bookworm-slim AS build/);
  assert.match(docker, /RUN npm ci/);
  assert.match(docker, /RUN npm run build/);
  assert.match(docker, /COPY --from=build \/app\/\.output \/app\/\.output/);
  assert.match(docker, /USER root/);
  assert.match(docker, /cloud-supervisor\.mjs/);
  assert.match(docker, /VEGA_CLOUD_ISOLATION=1/);
  const launcher = readFileSync("docker/cloud-supervisor.mjs", "utf8");
  assert.match(launcher, /dropPrivileges\(\{ uid: 1000 \}\)/);
  assert.match(launcher, /--clear-groups/);
  assert.match(launcher, /--no-new-privs/);
  assert.match(launcher, /--bounding-set=-all/);
  assert.match(docker, /chromium-sandbox/);
  assert.match(docker, /VEGA_CHROMIUM_NO_SANDBOX=0/);
  assert.deepEqual(docker.match(/^EXPOSE .+$/gm), ["EXPOSE 8080"]);
  assert.match(docker, /VOLUME \["\/data", "\/workspace"\]/);
  assert.match(ignore, /^\*\*$/m);
  assert(
    !/COPY \. /m.test(docker),
    "Do not copy host credentials or native .output artifacts",
  );
  const policy = JSON.parse(readFileSync("docker/chromium-policy.json", "utf8"));
  assert.equal(policy.PromptForDownloadLocation, false);
  assert.equal(policy.LocalNetworkAccessRestrictionsEnabled, false);
  assert.equal(policy.LocalNetworkAccessRestrictionsTemporaryOptOut, true);
  assert.deepEqual(policy.LocalNetworkAccessAllowedForUrls, ["*"]);
  assert.equal(policy.InsecurePrivateNetworkRequestsAllowed, true);
  assert.equal(policy.DownloadDirectory, undefined, "a machine-wide directory would override per-profile private paths");
});

test("Docker context makes an exact exception for tracked credential policy code only", () => {
  const patterns = readFileSync(".dockerignore", "utf8").split(/\r?\n/).filter(line => line && !line.startsWith("#"));
  const deny = patterns.lastIndexOf("**/credentials.*");
  assert(deny >= 0);
  assert.deepEqual(patterns.slice(deny + 1), ["!server/core/credentials.ts"]);
  // Keep every other sensitive extension/filename rule ahead of that single exact exception.
  for (const pattern of ["**/.env", "**/.env.*", "**/*.db", "**/*.db-wal", "**/*.db-shm", "**/*.key", "**/*.pem"]) {
    assert(patterns.includes(pattern), `Missing credential exclusion: ${pattern}`);
  }
});

test("Docker runtime provides target-platform Go and Python 3 on the isolated task PATH", () => {
  const paths = tenantEnvironment({ home: "/private/home", name: "vega_u10001", tmp: "/private/tmp" }).PATH.split(":");
  assert(paths.includes("/private/home/.local/bin"));
  assert(paths.includes("/usr/local/bin"));
  assert(paths.includes("/usr/bin"));
  for (const file of ["Dockerfile", "Dockerfile.mysql"]) {
    const runtime = readFileSync(file, "utf8").split("FROM node:24-bookworm-slim AS runtime")[1];
    assert(runtime, `${file} must have a runtime stage`);
    assert.match(runtime, /COPY --from=golang:1\.26-bookworm \/usr\/local\/go \/usr\/local\/go/);
    const packages = runtime.match(/apt-get install -y --no-install-recommends\s+\\([\s\S]*?)&&/)?.[1] || "";
    assert.match(packages, /\bpython3\b/);
    assert.match(packages, /\bpython3-pip\b/);
    assert.match(packages, /\bpython3-venv\b/);
    for (const tool of ["curl", "jq", "wget", "unzip", "zip", "procps", "file", "dnsutils", "ffmpeg"])
      assert.match(packages, new RegExp(`\\b${tool}\\b`), `${file} must install ${tool}`);
    assert.match(runtime, /break-system-packages = true.*\/etc\/pip\.conf/);
    assert.match(runtime, /ln -s \/usr\/local\/go\/bin\/go \/usr\/local\/go\/bin\/gofmt \/usr\/local\/bin\//);
    assert.match(runtime, /&& go version/);
    assert.match(runtime, /&& python3 --version/);
    assert.match(runtime, /&& python3 -m pip --version/);
    assert.match(runtime, /&& ffmpeg -version/);
  }
});

test("Dockerfile.mysql differs from Dockerfile only by its header comment and MySQL ENV defaults", () => {
  const strip = (text: string) =>
    text
      .replace(/\r\n/g, "\n")
      .split("\n")
      .filter((line) => !/^# (Vega 镜像|运行时传|  docker build -f)/.test(line))
      .join("\n")
      .replace(/ \\\n {4}DB_TYPE=mysql \\\n {4}MYSQL_USER=vega \\\n {4}MYSQL_DATABASE=vega\n/, "\n");
  const mysql = readFileSync("Dockerfile.mysql", "utf8");
  assert.match(mysql, /DB_TYPE=mysql/);
  assert.equal(strip(mysql), strip(readFileSync("Dockerfile", "utf8")));
});
