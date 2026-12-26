import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { writeClientManifest } from "../scripts/client-manifest.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { unzipSync } from "fflate";
import { createServer } from "vite";

const docker = readFileSync("Dockerfile", "utf8");
const resources = readFileSync("web/src/ResourcesView.vue", "utf8");
const app = readFileSync("web/src/App.vue", "utf8");

test("Docker builds exactly the client platforms offered by Resources before bundling the frontend", () => {
  const script = resources.match(/const clients = \[[\s\S]*?\];/)![0];
  const clients = vm.runInNewContext(script + "\nclients") as { name: string; arch: string; file: string }[];
  const targets = docker.match(/for target in ([^;]+); do/)![1].trim().split(/\s+/);
  const expected = [
    "vega-local-windows-amd64.exe",
    "vega-local-linux-amd64",
    "vega-local-linux-arm64",
    "vega-local-darwin-amd64",
    "vega-local-darwin-arm64",
  ];
  assert.deepEqual(Array.from(clients, (client) => client.file).sort(), expected.sort());
  assert.deepEqual(targets.map((target) => "vega-local-" + target.replace("/", "-") + (target.startsWith("windows/") ? ".exe" : "")).sort(), expected);
  assert(clients.every((client) => client.name && client.arch));
  assert.match(docker, /FROM --platform=\$BUILDPLATFORM node:24-bookworm-slim AS web-build/);
  assert.match(docker, /RUN node scripts\/build-client-web\.mjs/);
  assert.match(docker, /FROM --platform=\$BUILDPLATFORM golang:1\.26-bookworm AS clients/);
  assert.match(docker, /COPY local\/go\.mod local\/go\.sum \.\/\s+RUN go mod download/);
  assert.match(docker, /COPY local\/\*\.go local\/\*\.js local\/\*\.syso local\/\*\.ico local\/VERSION \.\/\s+COPY --from=web-build \/app\/local\/resources\/web \.\/resources\/web\s+COPY local\/extension \.\/extension/);
  assert.match(docker, /RUN set -eu;/, "a failed cross-build must stop the image build");
  assert.match(docker, /CGO_ENABLED=0 GOOS="\$os" GOARCH="\$arch" go build -trimpath/);
  assert.match(docker, /if \[ "\$os" = windows \]; then flags="\$flags -H=windowsgui"; suffix="\.exe"; fi/);
  assert.match(docker, /-o "\/out\/vega-local-\$os-\$arch\$suffix"/);
  assert.match(docker, /COPY --from=clients \/out \.\/web\/public\/clients\s+RUN node scripts\/client-manifest\.mjs web\/public\/clients\s+RUN npm run build/);
  const ignore = readFileSync(".dockerignore", "utf8");
  for (const input of ["local/", "local/*.go", "local/go.mod", "local/go.sum", "local/icon.ico", "local/VERSION", "scripts/build-client-web.mjs"])
    assert(ignore.split(/\r?\n/).includes("!" + input));
  assert(!ignore.includes("grok"), "grok resources must not remain in .dockerignore");
  assert(ignore.split(/\r?\n/).includes("web/public/clients/"), "host binaries must not enter the build context");
  assert(!ignore.includes("!local/**"), "allow Go inputs, not local credentials or host executables");
});

test("the update manifest binds the native version to all five exact release files", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vega-client-manifest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(writeClientManifest(dir), /ENOENT/);
  for (const platform of ["windows-amd64", "linux-amd64", "linux-arm64", "darwin-amd64", "darwin-arm64"])
    writeFileSync(join(dir, `vega-local-${platform}${platform.startsWith("windows-") ? ".exe" : ""}`), platform);
  const manifest = await writeClientManifest(dir);
  assert.equal(manifest.version, readFileSync("local/VERSION", "utf8").trim());
  assert.equal(Object.keys(manifest.assets).length, 5);
  for (const [platform, asset] of Object.entries(manifest.assets) as [string, { file: string; size: number; sha256: string }][]) {
    assert.equal(asset.size, Buffer.byteLength(platform));
    assert.equal(asset.sha256, createHash("sha256").update(platform).digest("hex"));
    assert.equal(readFileSync(join(dir, asset.file), "utf8"), platform);
  }
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")), manifest);
});

test("rolling CI manifest requires exactly Win/Linux and never advertises stale macOS assets", async t => {
  const dir = mkdtempSync(join(tmpdir(), "vega-client-ci-manifest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workflow = readFileSync(".github/workflows/build-local-agent.yml", "utf8");
  const platforms = ["windows-amd64", "linux-amd64", "linux-arm64"];
  const filenames = platforms.map(platform => `vega-local-${platform}${platform.startsWith("windows-") ? ".exe" : ""}`);
  assert.deepEqual([...workflow.matchAll(/- \{ name: ([a-z0-9-]+), os:/g)].map(m => m[1]), platforms);
  assert.doesNotMatch(workflow, /os: macos|goos: darwin/);
  assert.match(workflow, /node scripts\/client-manifest\.mjs dist --ci/);
  const releaseFiles = workflow.match(/files: \|\r?\n((?:[ \t]+dist\/[^\r\n]+\r?\n)+)/)![1].trim().split(/\r?\n/).map(f => f.trim());
  assert.deepEqual(releaseFiles, [...filenames.map(f => "dist/" + f), "dist/manifest.json"]);
  await assert.rejects(writeClientManifest(dir, {ci:true}), /ENOENT/);
  for (const [index, file] of filenames.entries()) writeFileSync(join(dir, file), platforms[index]);
  // A CI run must succeed with only the three real artifacts.
  const manifest = await writeClientManifest(dir, {ci:true});
  assert.deepEqual(Object.keys(manifest.assets), platforms);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")), manifest);
  // Even if historical packages happen to exist locally, their hashes are
  // never advertised under a newly built version and their bytes are untouched.
  for (const arch of ["amd64", "arm64"]) writeFileSync(join(dir, "vega-local-darwin-" + arch), "old Mac artifact");
  assert.deepEqual(await writeClientManifest(dir, {ci:true}), manifest);
  assert.equal(readFileSync(join(dir, "vega-local-darwin-amd64"), "utf8"), "old Mac artifact");
  assert.equal(readFileSync(join(dir, "vega-local-darwin-arm64"), "utf8"), "old Mac artifact");
  for (const [platform, asset] of Object.entries(manifest.assets) as [string, { file: string; size: number; sha256: string }][]) {
    assert.equal(asset.size, Buffer.byteLength(platform));
    assert.equal(asset.sha256, createHash("sha256").update(platform).digest("hex"));
  }
  // The unchanged default is still the five-platform local/Docker contract.
  assert.equal(Object.keys((await writeClientManifest(dir)).assets).length, 5);
});

test("Resources offers a Chrome extension ZIP containing only the current runtime files", async (t) => {
  const publicDir = mkdtempSync(join(tmpdir(), "vega-resources-"));
  const server = await createServer({
    configFile: "web/vite.config.js",
    publicDir,
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0 },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(async () => {
    await server.close();
    rmSync(publicDir, { recursive: true, force: true });
  });
  await server.listen();
  const response = await fetch(new URL("clients/vega-chrome.zip", server.resolvedUrls!.local[0]));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type")!, /application\/zip/);
  const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
  const expected = ["manifest.json", "worker.js", "content.js", "popup.html", "popup.js"];
  assert.deepEqual(Object.keys(files).sort(), expected.sort());
  for (const file of expected)
    assert.deepEqual(Buffer.from(files[file]), readFileSync("local/extension/vega-chrome/" + file));
  assert.match(resources, /href="\/clients\/vega-chrome\.zip" download="vega-chrome\.zip"/);
  assert.match(resources, /aria-label="下载 Chrome 扩展 ZIP"/);
  assert.match(resources, /chrome:\/\/extensions/);
  assert.match(resources, /加载已解压的扩展程序/);
  assert.match(resources, /重新加载/);
});

test("Resources is available in desktop and mobile navigation with same-origin downloadable clients", () => {
  assert.match(app, /import ResourcesView from "\.\/ResourcesView\.vue"/);
  assert.match(app, /resources: "资源"/);
  const sidebar = readFileSync("web/src/AppSidebar.vue", "utf8");
  const button = sidebar.match(/<button[^>]*@click="emit\('navigate', 'resources'\)"[^>]*>[\s\S]*?<\/button>/)![0];
  assert.doesNotMatch(button, /v-if=/, "downloads are not admin-only");
  assert(sidebar.indexOf(button) < sidebar.indexOf('<template v-if="isAdmin">'));
  assert.match(button, /<span class="nav-label">资源<\/span>/);
  assert.match(resources, /<PageHeader title="资源"/);
  assert.match(readFileSync("web/src/PageHeader.vue", "utf8"), /aria-label="打开导航"/);
  assert.match(app, /<ResourcesView v-else-if="view === 'resources'" \/>/);
  assert.match(resources, /:href="'\/api\/clients\/' \+ client\.file \+ '\.zip'"/);
  assert.match(resources, /instance\.json/, "downloads must explain the per-site install package");
  assert.match(resources, /:aria-label="'下载 '/);
  assert.match(resources, /chmod \+x/);
  assert.match(resources, /未签名/);
  const config = readFileSync("nitro.config.ts", "utf8");
  assert.match(config, /"\/clients\/\*\*":\s*\{\s*headers: \{ "Content-Disposition": "attachment", "Cache-Control": "no-cache" \}/);
});

test("container memory tuning is confined to the server build stage", () => {
  const [build, runtime] = docker.split("FROM node:24-bookworm-slim AS runtime");
  assert.match(build.split("FROM node:24-bookworm-slim AS build")[1], /ENV VEGA_CONTAINER_BUILD=1 NODE_OPTIONS="--max-old-space-size=\$\{VEGA_BUILD_HEAP_MB\}"/);
  assert.doesNotMatch(runtime, /VEGA_CONTAINER_BUILD|VEGA_BUILD_HEAP_MB|NODE_OPTIONS/);
  assert.match(readFileSync("nitro.config.ts", "utf8"), /sourceMap:\s*process\.env\.VEGA_CONTAINER_BUILD !== "1"/);
});
