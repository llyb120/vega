import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, relative } from "node:path";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
assert.equal(process.env.VEGA_TEST_IMAGE_SMOKE, "1");
const [base, mode, phase, stateFile] = process.argv.slice(2);
assert(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(base));
assert(["sqlite", "mysql"].includes(mode) && ["initial", "restored"].includes(phase));
const safePath = relative(resolve(process.env.RUNNER_TEMP), resolve(stateFile));
assert(safePath && !safePath.startsWith("..") && !safePath.startsWith("/") && !safePath.includes("\\"));
const token = process.env.VEGA_IMAGE_FIXTURE_TOKEN;
assert(token?.startsWith("vega-image-ci-"));
const username = "image-smoke-admin", password = "fixture-only-image-admin-password";
let cookie = "", csrf = "";
async function request(path, method = "GET", body, headers = {}) {
  const res = await fetch(base + path, {
    method, signal: AbortSignal.timeout(15000),
    headers: { ...(cookie ? { Cookie: cookie, "X-CSRF-Token": csrf } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json", Origin: base }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return res;
}
async function json(path, method, body) {
  const res = await request("/api" + path, method, body);
  assert.equal(res.status, 200, `${method || "GET"} ${path}: HTTP ${res.status}`);
  const setCookie = res.headers.get("set-cookie");
  const value = await res.json();
  if (setCookie) cookie = setCookie.split(";")[0];
  if (value.csrfToken) csrf = value.csrfToken;
  return value;
}
const healthResponse = await request("/api/health?ready=1", "GET", undefined, { Authorization: "Bearer " + token });
assert.equal(healthResponse.status, 200);
const health = await healthResponse.json();
assert.equal(health.ready, true);
assert.equal(health.isolated, true);
const html = await request("/");
assert.equal(html.status, 200); assert.match(await html.text(), /assets\/index/);
const extension = await request("/extension/vega-chrome/manifest.json");
assert.equal(extension.status, 200); assert((await extension.json()).version);
const withoutLogin = await request("/api/bootstrap", "GET", undefined, { Authorization: "Bearer " + token });
assert.equal(withoutLogin.status, 401, "health/setup token cannot bypass login");
const before = await json("/auth/me");
if (phase === "initial") {
  assert.equal(before.setupRequired, true);
  const signed = await json("/auth/setup", "POST", { setupToken: token, username, password });
  assert.equal(signed.user.role, "admin"); assert(cookie && csrf);
  await json("/bootstrap");
  const employee = await json("/employees", "POST", { name: "Image smoke fixture", instruction: "Synthetic test; do not execute work." });
  assert(employee.id);
  await writeFile(stateFile, JSON.stringify({ userId: signed.user.id, employeeId: employee.id }), { mode: 0o600, flag: "wx" });
} else {
  assert.equal(before.setupRequired, false);
  const expected = JSON.parse(await readFile(stateFile, "utf8"));
  const signed = await json("/auth/login", "POST", { username, password });
  assert.equal(signed.user.id, expected.userId);
  assert(cookie && csrf);
  const employees = await json("/employees");
  assert(employees.some(e => e.id === expected.employeeId && e.name === "Image smoke fixture"),
    "same persisted BOT must be present after container replacement");
}
console.log(`PASS: ${mode} ${phase} real app HTTP health, frontend, extension and authorized database data`);
