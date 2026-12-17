import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "vite";
import { formatBuildMeta, injectHtmlTitleVersion } from "../web/src/build-info.js";

test("formatBuildMeta formats Beijing (UTC+8) build timestamps as YYMMDDHHmmss and handles day boundaries", () => {
  // 2026-12-27 10:05:09 Beijing time
  assert.deepEqual(formatBuildMeta(new Date("2026-12-27T10:05:09+08:00")), {
    version: "261227100509",
    timestamp: "2026-12-27 10:05:09",
    title: "构建时间 2026-12-27 10:05:09",
  });

  // 2026-12-26 16:30:45 UTC is already 2026-12-27 00:30:45 in Beijing time
  assert.deepEqual(formatBuildMeta(new Date("2026-12-26T16:30:45Z")), {
    version: "261227003045",
    timestamp: "2026-12-27 00:30:45",
    title: "构建时间 2026-12-27 00:30:45",
  });

  // Single-digit month, day, hour, minute, second are zero-padded
  assert.deepEqual(formatBuildMeta("2026-01-05T03:09:07+08:00"), {
    version: "260105030907",
    timestamp: "2026-01-05 03:09:07",
    title: "构建时间 2026-01-05 03:09:07",
  });

  // Numeric epoch ms and invalid input fallback
  const epoch = Date.parse("2026-11-09T23:59:58+08:00");
  assert.equal(formatBuildMeta(epoch).version, "261109235958");
  assert.match(formatBuildMeta("not-a-date").version, /^\d{12}$/);
});

test("injectHtmlTitleVersion appends build version to HTML title idempotently", () => {
  const html = "<!doctype html><html><head><title>Vega · 织女星计划</title></head></html>";
  const withVersion = injectHtmlTitleVersion(html, "261227184509");
  assert.equal(
    withVersion,
    "<!doctype html><html><head><title>Vega · 织女星计划 · 261227184509</title></head></html>",
  );
  assert.equal(injectHtmlTitleVersion(withVersion, "261227184509"), withVersion);
  assert.equal(injectHtmlTitleVersion(html, ""), html);
  assert.equal(
    injectHtmlTitleVersion("<title></title>", "261227184509"),
    "<title>261227184509</title>",
  );
});

test("Vite injects build version into build-info.js and HTML title in dev mode", async (t) => {
  const saved = process.env.VEGA_BUILD_TIME;
  process.env.VEGA_BUILD_TIME = "2026-12-27T18:45:09+08:00";
  const publicDir = mkdtempSync(join(tmpdir(), "vega-build-info-"));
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
    if (saved === undefined) delete process.env.VEGA_BUILD_TIME;
    else process.env.VEGA_BUILD_TIME = saved;
  });

  const envModule = await server.transformRequest("/@vite/env");
  assert.ok(envModule?.code, "expected transformed /@vite/env module");
  assert.match(envModule.code, /"__VEGA_BUILD_VERSION__":\s*"261227184509"/);
  assert.match(envModule.code, /"__VEGA_BUILD_TIME__":\s*"2026-12-27 18:45:09"/);
  assert.equal(server.config.define?.__VEGA_BUILD_VERSION__, JSON.stringify("261227184509"));
  assert.equal(server.config.define?.__VEGA_BUILD_TIME__, JSON.stringify("2026-12-27 18:45:09"));

  const transformedHtml = await server.transformIndexHtml("/", readFileSync("web/index.html", "utf8"));
  assert.match(transformedHtml, /<title>Vega · 织女星计划 · 261227184509<\/title>/);
});

test("Homepage sidebar and login logos render the subtle build version without breaking rail hiding", () => {
  const sidebar = readFileSync("web/src/AppSidebar.vue", "utf8");
  assert.match(sidebar, /import \{ BUILD_TITLE, BUILD_VERSION \} from "\.\/build-info\.js";/);
  assert.match(sidebar, /class="brand-text nav-label"/);
  assert.match(sidebar, /class="brand-version"[\s\S]*?BUILD_VERSION/);
  const sidebarStyle = sidebar.slice(sidebar.indexOf("<style scoped>"));
  assert.doesNotMatch(
    sidebarStyle,
    /\.sidebar-brand\s+\.brand-text\b/,
    "keep .brand-text single-class so global .sidebar:not(.mobile-open) .nav-label { display: none } wins in rail mode",
  );

  const app = readFileSync("web/src/App.vue", "utf8");
  assert.match(app, /import \{ BUILD_TITLE, BUILD_VERSION \} from "\.\/build-info\.js";/);
  assert.match(app, /class="login-brand-version"[\s\S]*?BUILD_VERSION/);
});
