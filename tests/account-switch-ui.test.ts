import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync("web/src/Accounts.vue", "utf8");

function slice(startMarker: string, endMarker: string) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert(start >= 0 && end > start, `expected ${startMarker} before ${endMarker}`);
  return source.slice(start, end);
}

function mount(api: (path: string, method: string, data: unknown) => Promise<unknown>) {
  const notices: [string, unknown][] = [];
  let reloads = 0;
  const context: any = {
    props: { api, user: { id: "admin", username: "admin" } },
    busy: { value: false },
    emit: (name: string, payload?: unknown) => notices.push([name, payload]),
    confirm: () => true,
    labels: { admin: "管理员", operator: "操作用户", viewer: "只读用户" },
    window: { location: { reload: () => { reloads++; } } },
  };
  const code = [
    slice("async function run(fn) {", "async function refresh() {"),
    slice("async function loginAs(u) {", "async function resetPassword() {"),
    "loginAs",
  ].join("\n");
  return {
    loginAs: vm.runInNewContext(code, context) as (user: any) => Promise<void>,
    context,
    notices,
    reloads: () => reloads,
  };
}

test("one-click login reloads with the target session even if the old page is already unmounted", async () => {
  let resolveLogin!: (value: unknown) => void;
  let request: any;
  let apiCalls = 0;
  const ui = mount((path, method, data) => {
    apiCalls++;
    request = { path, method, data: JSON.parse(JSON.stringify(data)) };
    return new Promise((resolve) => { resolveLogin = resolve; });
  });

  const pending = ui.loginAs({ id: "user/2", username: "libearxiong", role: "admin", disabled: false });
  assert.equal(ui.context.busy.value, true);
  assert.equal(apiCalls, 1);
  assert.deepEqual(request, { path: "/users/user%2F2/login", method: "POST", data: {} });
  assert.equal(ui.reloads(), 0, "must not navigate before the new session cookie is issued");

  // Revoking the old session closes its realtime stream; the parent resets auth and unmounts Accounts while the POST is pending.
  // An unmounted instance can no longer consume props or emit events, but its async continuation and global location still run.
  ui.context.props = null;
  ui.context.emit = () => { throw Error("unmounted Accounts must not be asked to emit the switch"); };
  resolveLogin({ user: { id: "user/2", username: "libearxiong", role: "admin" }, csrfToken: "target-csrf" });
  await pending;
  assert.equal(apiCalls, 1, "one click issues exactly one login request");
  assert.equal(ui.reloads(), 1, "reload re-reads /auth/me with the new target cookie instead of relying on an unmounted page's event");
  assert.equal(ui.context.busy.value, false);
  assert.deepEqual(ui.notices, []);
});

test("one-click login keeps the page on failure and reports the error", async () => {
  let rejectLogin!: (reason: Error) => void;
  const ui = mount(() => new Promise((_resolve, reject) => { rejectLogin = reject; }));

  const pending = ui.loginAs({ id: "inactive", username: "inactive", role: "operator", disabled: false });
  rejectLogin(Error("该账号已停用，请先启用后再登录"));
  await pending;

  assert.equal(ui.reloads(), 0);
  assert.equal(ui.context.busy.value, false);
  assert.deepEqual(ui.notices, [["error", "该账号已停用，请先启用后再登录"]]);
});
