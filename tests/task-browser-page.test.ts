import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { taskBrowserTabs, openTaskBrowserTab } from "../server/core/browser-preview";
import type { Task } from "../server/core/employee";

class FakeBridge extends ChromeBridge {
  tabs: any[] = [];
  online = true;
  serial = 0;
  override status() { return { ...super.status(), connected: this.online, browser: "Chromium" }; }
  override async start() {}
  override async request(operation: string, args: any) {
    if (!this.online) throw Error("offline");
    if (operation === "tabs") return { tabs: this.tabs.map((tab) => ({ ...tab })) };
    if (operation === "open" || operation === "new_tab") {
      const tab = { tag: "new-" + ++this.serial, title: args.url || "新标签页", url: args.url || "about:blank", active: true, controllable: true };
      this.tabs.push(tab);
      return { tabTag: tab.tag, tabs: this.tabs.map((item) => ({ ...item })) };
    }
    throw Error("unexpected operation: " + operation);
  }
}

async function setup(t: TestContext) {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  const owner = { id: "u-owner", role: "operator" };
  const requester = { id: "u-req", role: "operator" };
  const member = { id: "u-mem", role: "operator" };
  const viewer = { id: "u-view", role: "viewer" };
  for (const user of [owner, requester, member, viewer]) {
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", user.id, "name-" + user.id, "unused", user.role, 0, Date.now(), 0);
  }
  const employee = await engine.employee.for((await engine.employee.create({ name: "浏览器助手" }, owner.id)).id);
  const bridge = new FakeBridge();
  const chrome = new Chrome(store, bridge, "");
  t.after(async () => { await engine.close(); await store.close(); });
  return { store, engine, employee, bridge, chrome, owner, requester, member, viewer };
}

test("taskBrowserTabs returns disconnected without starting browser when chrome is absent or offline", async (t) => {
  const { engine, bridge, chrome } = await setup(t);
  const resAbsent = await taskBrowserTabs(undefined, { id: "t-1" }, engine.taskTabs);
  assert.equal(resAbsent.connected, false);
  assert.deepEqual(resAbsent.tabs, []);
  assert.equal(resAbsent.scope, "task");

  bridge.online = false;
  const resOffline = await taskBrowserTabs(chrome, { id: "t-1" }, engine.taskTabs);
  assert.equal(resOffline.connected, false);
  assert.deepEqual(resOffline.tabs, []);
});

test("taskBrowserTabs filters strictly to task tabs, transitive openerTag popups, and waitingAssist fallback while excluding other protected tasks", async (t) => {
  const { store, engine, employee, bridge, chrome, owner } = await setup(t);
  const taskA: Task = {
    id: "task-a",
    text: "任务A",
    status: "running",
    createdAt: 1,
    profile: "computer",
    cwd: process.cwd(),
    owner: { token: "", name: "owner" },
  };
  const taskB: Task = {
    id: "task-b",
    text: "任务B",
    status: "waiting",
    createdAt: 2,
    profile: "computer",
    cwd: process.cwd(),
    owner: { token: "", name: "owner" },
    waitingAssist: {
      kind: "browser_action",
      browser: { tabTag: "missing-tag", url: "https://assist.test/login?step=1", title: "登录页" },
    },
  };
  await employee.update((state) => { state.tasks.push(taskA, taskB); });

  const sessionA = await store.newSession({ ownerId: owner.id, employeeId: employee.employeeId, taskId: taskA.id, title: "A" });
  const sessionB = await store.newSession({ ownerId: owner.id, employeeId: employee.employeeId, taskId: taskB.id, title: "B" });
  await engine.taskTabs.opened(sessionA, "tab-a1");
  await engine.taskTabs.opened(sessionB, "tab-b1");

  bridge.tabs = [
    { tag: "tab-unrelated", title: "无关页", url: "https://mail.private.test/", controllable: true, active: false },
    { tag: "tab-a1", title: "A主页", url: "https://app-a.test/", controllable: true, active: true },
    { tag: "tab-a2", title: "A弹窗", url: "https://app-a.test/popup", openerTag: "tab-a1", controllable: true, active: false },
    { tag: "tab-a3", title: "A二级弹窗", url: "https://app-a.test/oauth", openerTag: "tab-a2", controllable: true, active: false },
    { tag: "tab-b1", title: "B主页", url: "https://app-b.test/", controllable: true, active: false },
    { tag: "tab-b-assist", title: "登录页", url: "https://assist.test/login?step=2", controllable: true, active: false },
  ];

  // Task A sees tab-a1 + transitive openerTag children (tab-a2, tab-a3), never tab-b1 or tab-unrelated.
  const listA = await taskBrowserTabs(chrome, taskA, engine.taskTabs);
  assert.equal(listA.connected, true);
  assert.equal(listA.totalTabs, 6);
  assert.deepEqual(listA.tabs.map((item) => item.tag), ["tab-a1", "tab-a2", "tab-a3"]);

  // Task B sees tab-b1 (its tracked tab) and does NOT see task A's tabs.
  const listB = await taskBrowserTabs(chrome, taskB, engine.taskTabs);
  assert.deepEqual(listB.tabs.map((item) => item.tag), ["tab-b1"]);

  // If task B's tracked tab closes, waitingAssist.browser.url matches by origin+pathname (ignoring query).
  bridge.tabs = bridge.tabs.filter((item) => item.tag !== "tab-b1");
  const listBFallback = await taskBrowserTabs(chrome, taskB, engine.taskTabs);
  assert.deepEqual(listBFallback.tabs.map((item) => item.tag), ["tab-b-assist"]);

  // If another task owns tab-a2, openerTag expansion must NOT pull it into task A.
  await engine.taskTabs.opened(sessionB, "tab-a2");
  // Reset ownership explicitly to task B as if B owned it while active.
  await store.save("task-browser-tab", "tab-a2", { taskId: taskB.id, tag: "tab-a2", session: sessionB });
  const listAAfterBlock = await taskBrowserTabs(chrome, taskA, engine.taskTabs);
  assert.deepEqual(listAAfterBlock.tabs.map((item) => item.tag), ["tab-a1"]);
});

test("openTaskBrowserTab opens a new tab and binds it to the task as shared", async (t) => {
  const { store, engine, employee, bridge, chrome, owner } = await setup(t);
  const task: Task = {
    id: "task-open",
    text: "新建标签测试",
    status: "running",
    createdAt: 1,
    profile: "computer",
    cwd: process.cwd(),
    owner: { token: "", name: "owner" },
  };
  await employee.update((state) => { state.tasks.push(task); });
  const session = await store.newSession({ ownerId: owner.id, employeeId: employee.employeeId, taskId: task.id, title: "Open" });

  const created = await openTaskBrowserTab(chrome, session, engine.taskTabs, "https://example.test/page");
  assert.equal(created.connected, true);
  assert.equal(created.tabTag, "new-1");
  assert.equal(created.tab.url, "https://example.test/page");
  assert.deepEqual(await engine.taskTabs.tagsFor(task.id), ["new-1"]);

  const listed = await taskBrowserTabs(chrome, task, engine.taskTabs);
  assert.deepEqual(listed.tabs.map((item) => item.tag), ["new-1"]);

  // Invalid non-HTTP URLs are rejected.
  await assert.rejects(openTaskBrowserTab(chrome, session, engine.taskTabs, "javascript:alert(1)"), /HTTP/);
});

test("group taskBrowserAccess allows all group members to view and grants operate to owner, requester, creator, group admin, and site admin (non-viewer)", async (t) => {
  const { store, engine, employee, owner, requester, member, viewer } = await setup(t);
  const groupAdmin = { id: "u-gadmin", role: "operator" };
  const siteAdmin = { id: "u-sadmin", role: "admin" };
  const outsider = { id: "u-out", role: "admin" };
  const otherMember = { id: "u-other", role: "operator" };
  for (const user of [groupAdmin, siteAdmin, outsider, otherMember]) {
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", user.id, "name-" + user.id, "unused", user.role, 0, Date.now(), 0);
  }
  // `member` is the group creator (群主)
  const group = await engine.groups.create(member, {
    name: "浏览器协作群",
    users: [owner.id, requester.id, viewer.id, groupAdmin.id, siteAdmin.id, otherMember.id],
  });
  await engine.groups.setAdmin(member, group.id, groupAdmin.id, true);
  await engine.groups.addEmployee(owner, group.id, employee.employeeId);

  const groupTask: Task = {
    id: "task-group-1",
    text: "群聊浏览器任务",
    status: "running",
    createdAt: 1,
    profile: "computer",
    cwd: process.cwd(),
    owner: { token: "", name: "owner" },
    group: { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: requester.id, name: "req" }, byOwner: false },
  };
  const privateTask: Task = { ...groupTask, id: "task-private-1", group: undefined };
  await employee.update((state) => { state.tasks.push(groupTask, privateTask); });

  // Owner, requester, creator (member), group admin, and site admin in group can both view and operate.
  for (const operator of [owner, requester, member, groupAdmin, siteAdmin]) {
    const granted = await engine.groups.taskBrowserAccess(operator, group.id, employee.employeeId, groupTask.id);
    assert.equal(granted.task.id, groupTask.id);
    assert.equal(granted.canView, true);
    assert.equal(granted.canOperate, true, `${operator.id} should be allowed to operate`);
    const taskView = await engine.groups.task(operator, group.id, employee.employeeId, groupTask.id);
    assert.equal(taskView.canViewBrowser, true);
    assert.equal(taskView.canOperateBrowser, true, `${operator.id} taskView should allow browser operation`);
  }

  // Regular non-requester group members and read-only viewers can view, but cannot operate.
  for (const watcher of [otherMember, viewer]) {
    const granted = await engine.groups.taskBrowserAccess(watcher, group.id, employee.employeeId, groupTask.id);
    assert.equal(granted.task.id, groupTask.id);
    assert.equal(granted.canView, true);
    assert.equal(granted.canOperate, false, `${watcher.id} should be view-only`);
    const taskView = await engine.groups.task(watcher, group.id, employee.employeeId, groupTask.id);
    assert.equal(taskView.canViewBrowser, true);
    assert.equal(taskView.canOperateBrowser, false, `${watcher.id} taskView should be read-only`);
  }

  // Non-members (even site admins) and private non-group tasks are always denied.
  await assert.rejects(
    engine.groups.taskBrowserAccess(outsider, group.id, employee.employeeId, groupTask.id),
    /群聊不存在或你已不在群中/,
  );
  await assert.rejects(
    engine.groups.taskBrowserAccess(owner, group.id, employee.employeeId, privateTask.id),
    { statusCode: 404 },
  );
});

test("UI wires task browser page in both normal tasks (EmployeeTasks / WorkPanel) and group chats (GroupChat / GroupWork)", () => {
  const detail = readFileSync("web/src/TaskDetail.vue", "utf8");
  const browser = readFileSync("web/src/BrowserView.vue", "utf8");
  const tasks = readFileSync("web/src/EmployeeTasks.vue", "utf8");
  const panel = readFileSync("web/src/WorkPanel.vue", "utf8");
  const groupWork = readFileSync("web/src/GroupWork.vue", "utf8");
  const groupChat = readFileSync("web/src/GroupChat.vue", "utf8");
  const app = readFileSync("web/src/App.vue", "utf8");
  const api = readFileSync("server/routes/api/[...path].ts", "utf8");

  assert.match(
    detail,
    /(?:import BrowserView from "\.\/BrowserView\.vue"|const BrowserView = defineVaporAsyncComponent\(\(\) => import\("\.\/BrowserView\.vue"\)\))/,
  );
  assert.match(detail, /role="tablist" aria-label="任务页面"/);
  assert.match(detail, /\/groups\/\$\{encodeURIComponent\(props\.groupId\)\}\/tasks\//);
  assert.match(detail, /\/employees\/\$\{encodeURIComponent\(props\.employeeId\)\}\/tasks\//);
  assert.match(browser, /openNewTab/);
  assert.match(browser, /status\?\.localBrowser/);
  assert.match(tasks, /:api="api" :csrf="csrf"/);
  assert.match(panel, /:api="api"/);
  assert.match(panel, /:csrf="csrf"/);
  assert.match(groupWork, /:api="api" :csrf="csrf"/);
  assert.match(groupChat, /:csrf="csrf"/);
  assert.match(app, /<GroupChat[^>]*:csrf="csrfToken"/);
  assert.doesNotMatch(app, /<WorkPanel/,"primary chat no longer mounts duplicate work panel");
  assert.match(app, /<EmployeeTasks[\s\S]*?:api="api"[\s\S]*?:csrf="csrfToken"/);
  assert.match(api, /path\[2\] === "tasks" && path\[4\] === "chrome"/);
  assert.match(api, /path\[2\] === "tasks" && path\[5\] === "chrome"/);
});
