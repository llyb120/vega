import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import {
  requestedTime,
  nextFixed,
  workSlot,
  Employee,
} from "../server/core/employee";
import { Vault } from "../server/core/vault";
import { beijingDateTime, formatBeijing } from "../shared/time";

test("employee times are Beijing regardless of server timezone, including midnight,year rollover and overnight duty", () => {
  const before = process.env.TZ;
  try {
    for (const zone of ["UTC", "America/Los_Angeles", "Asia/Shanghai"]) {
      process.env.TZ = zone;
      const now = Date.parse("2026-12-31T23:30:00Z");
      assert.equal(beijingDateTime(now), "2027-01-01 07:30");
      assert.equal(
        nextFixed(["09:00"], now),
        Date.parse("2027-01-01T01:00:00Z"),
      );
      assert.equal(
        workSlot("09:00", "18:00", now),
        Date.parse("2027-01-01T01:00:00Z"),
      );
      assert.equal(
        workSlot("22:00", "06:00", Date.parse("2027-01-01T15:00:00Z")),
        Date.parse("2027-01-01T15:00:00Z"),
      );
      assert.equal(
        workSlot("22:00", "06:00", Date.parse("2027-01-01T22:00:00Z")),
        Date.parse("2027-01-02T14:00:00Z"),
      );
      assert.equal(
        requestedTime({ nextAt: "2027-01-01 09:00" }, now),
        Date.parse("2027-01-01T01:00:00Z"),
      );
      assert.throws(() => requestedTime({ nextAt: "2027-02-30 09:00" }, now));
      assert(formatBeijing(now).includes("07:30"));
    }
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

test("retired subscriptions are never opened or refreshed", async () => {
  const store = await Store.open(":memory:"), auth = new Subscriptions(store);
  try {
    await store.put("subscription:devin", { obsolete: true });
    await assert.rejects(auth.loginStart("devin"), /Unknown subscription/);
    await assert.rejects(auth.load("devin"), /Unknown subscription/);
    assert.equal(auth.pending.size, 0);
  } finally { await store.close(); }
});

test("remote CodeBuddy polling preserves its site/source and accepts only official login domains", async () => {
  const store = await Store.open(":memory:"),
    auth = new Subscriptions(store, "");
  const urls: string[] = [];
  auth.loginRequest = async (url) => {
    urls.push(url);
    if (url.includes("/auth/state"))
      return {
        data: {
          state: "state-fixture",
          authUrl: "https://auth.codebuddy.cn/login?state=state-fixture",
        },
      };
    if (url.includes("/auth/token?"))
      return {
        data: { accessToken: "private-token-fixture", expiresIn: 3600 },
      };
    return { code: 0, data: { uid: "fixture-user" } };
  };
  try {
    const start = await auth.loginStart("codebuddy", "cn", {
      owner: "admin",
    });
    assert(start.url.startsWith("https://auth.codebuddy.cn/"));
    await assert.rejects(() =>
      auth.loginPoll("workbuddy", start.state, "admin"),
    );
    assert.equal(
      await auth.loginPoll("codebuddy", start.state, "admin"),
      true,
    );
    const calls = urls.length;
    assert.equal(
      await auth.loginPoll("codebuddy", start.state, "admin"),
      true,
    );
    assert.equal(urls.length, calls);
    assert(urls.every((url) => url.startsWith("https://www.codebuddy.cn/")));
    const saved = await auth.saved("codebuddy");
    assert.equal(saved.auth.accessToken, "private-token-fixture");
    assert.equal(saved.site, "cn");
    auth.loginRequest = async () => ({
      data: {
        state: "bad",
        authUrl: "https://www.codebuddy.cn.evil.test/login",
      },
    });
    await assert.rejects(() => auth.loginStart("codebuddy", "cn"));
  } finally {
    auth.close();
    await store.close();
  }
});

test("removed Orbit is not exposed to the website or scheduler; prior data is retained without firing old subscriptions", async () => {
  const store = await Store.open(":memory:"),
    employee = new Employee(store, new Vault(store), {
      run: async () => {
        throw Error("must not run");
      },
      cancel: () => {},
      isRunning: () => false,
      emit: () => {},
      config: () => ({}),
    });
  employee.closed = true;
  try {
    const state = await employee.state();
    (state as any).duties = [{
      id: "legacy",
      text: "old star workflow",
      enabled: true,
      events: ["orbit.added"],
      eventAt: 1,
      pending: ["old event"],
    }];
    state.orbit.push({ id: "retained", text: "legacy data" });
    await store.put("employee", state);
    const loaded = await employee.state();
    assert.equal("duties" in loaded, false);
    employee.closed = false;
    await employee.tick();
    employee.closed = true;
    assert.equal((await employee.state()).tasks.length, 0);
    await assert.rejects(() =>
      employee.execute("", { action: "orbit_add", text: "x" }),
    );
    assert.equal((await store.get<any>("employee", {})).orbit[0].id, "retained");
  } finally {
    employee.close();
    await store.close();
  }
});

test("UI keeps all pages Vapor, settings for every role, separate experiences, no whole-page bounce and no directory/config JSON inputs", () => {
  const app = readFileSync("web/src/App.vue", "utf8"),
    css = readFileSync("web/src/style.css", "utf8"),
    sidebar = readFileSync("web/src/AppSidebar.vue", "utf8"),
    nav = sidebar.slice(sidebar.indexOf("const adminNav ="), sidebar.indexOf("\n", sidebar.indexOf("const adminNav =")));
  // 经验图谱和设置向所有角色开放，只有调试会话需要管理员权限。
  const [personal, admin] = sidebar.slice(sidebar.indexOf('<nav class="sidebar-nav"'), sidebar.indexOf("</nav>")).split('<template v-if="isAdmin">');
  assert.deepEqual([...personal.matchAll(/emit\('navigate', '([^']+)'\)/g)].map((match) => match[1]), ["workspace", "resources", "usage", "experiences", "settings"]);
  assert(admin.includes("in adminNav") && nav.includes('"debug"') && nav.includes('"调试会话"'));
  assert(!nav.includes('"settings"') && !nav.includes('"experiences"'));
  assert(!app.includes("星轨"));
  assert(!app.includes("热心市民工作目录"));
  assert(!app.includes("模型配置 JSON"));
  assert(!app.includes("Nitro · SQLite"));
  assert(!app.includes("T1/T2/T3"));
  assert.match(
    css,
    /html,\s*body,\s*#app\s*\{[^}]*overscroll-behavior:\s*none/,
  );
  assert.doesNotMatch(
    css,
    /\*\s*\{[^}]*overscroll-behavior/,
    "nested truncation/scroll containers must not block touch scroll chaining",
  );
  assert(
    !readFileSync("web/src/ProviderSettings.vue", "utf8").includes(
      "WorkBuddy.exe",
    ),
  );
});
