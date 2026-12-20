import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatTaskNotification,
  notifyBrowserTaskEvent,
  shouldNotifyTaskEvent,
  syncNotificationState,
  toggleBrowserNotifications,
} from "../web/src/notifications.js";

function createFakeEnv({ permission = "default", nextPermission = "granted", secure = true } = {}) {
  const created: Array<{ title: string; options: any; closed: boolean; onclick?: () => void }> = [];
  let focused = 0;
  class FakeNotification {
    static permission = permission;
    static async requestPermission() {
      FakeNotification.permission = nextPermission;
      return nextPermission;
    }
    title: string;
    options: any;
    closed = false;
    onclick?: () => void;
    constructor(title: string, options: any) {
      this.title = title;
      this.options = options;
      created.push(this);
    }
    close() {
      this.closed = true;
    }
  }
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
  };
  const win = {
    Notification: FakeNotification,
    isSecureContext: secure,
    focus: () => { focused++; },
  };
  return { win, storage, created, FakeNotification, getFocused: () => focused };
}

test("formatTaskNotification formats private bot and group chat completion and assist notices", () => {
  const dmDone = formatTaskNotification({
    taskId: "t1",
    status: "done",
    scope: "employee",
    employeeId: "e1",
    employeeName: "情报产品",
    title: "核对游戏融合页逻辑",
    detail: "已整理完下钻路径与图标说明",
  });
  assert.ok(dmDone);
  assert.equal(dmDone.title, "情报产品完成了任务");
  assert.match(dmDone.body, /核对游戏融合页逻辑/);
  assert.equal(dmDone.requireInteraction, false);

  const partial = formatTaskNotification({
    taskId: "t3", status: "done", partial: true, employeeName: "小周", title: "核对记录",
    detail: "只查到目录，缺少原件读取权限。",
  });
  assert.match(partial!.title, /部分结果/);
  assert.match(partial!.body, /^只查到目录，缺少原件读取权限。/);

  const groupAssist = formatTaskNotification({
    taskId: "t2",
    status: "approval",
    scope: "group",
    groupId: "g1",
    groupName: "产品讨论群",
    employeeId: "e1",
    employeeName: "情报产品",
    title: "发布周报",
    detail: "确认是否推送到生产环境",
  });
  assert.ok(groupAssist);
  assert.equal(groupAssist.title, "群聊「产品讨论群」· 情报产品需要你确认");
  assert.match(groupAssist.body, /^待确认：/);
  assert.equal(groupAssist.requireInteraction, true);
  assert.equal(groupAssist.tag, "vega-task-t2");
});

test("shouldNotifyTaskEvent always notifies in background and suppresses active matching view in foreground", () => {
  const dm = { scope: "employee", employeeId: "e1", taskId: "t1", status: "done" };
  const grp = { scope: "group", groupId: "g1", employeeId: "e1", taskId: "t2", status: "waiting" };

  assert.equal(shouldNotifyTaskEvent(dm, { hidden: true, view: "employee", selectedEmployee: "e1" }), true);
  assert.equal(shouldNotifyTaskEvent(dm, { hidden: false, view: "employee", selectedEmployee: "e1" }), false);
  assert.equal(shouldNotifyTaskEvent(dm, { hidden: false, view: "employee", selectedEmployee: "e2" }), true);
  assert.equal(shouldNotifyTaskEvent(dm, { hidden: false, view: "group", selectedGroup: "g1" }), true);

  assert.equal(shouldNotifyTaskEvent(grp, { hidden: true, view: "group", selectedGroup: "g1" }), true);
  assert.equal(shouldNotifyTaskEvent(grp, { hidden: false, view: "group", selectedGroup: "g1" }), false);
  assert.equal(shouldNotifyTaskEvent(grp, { hidden: false, view: "group", selectedGroup: "g2" }), true);
  assert.equal(shouldNotifyTaskEvent(grp, { hidden: false, view: "employee", selectedEmployee: "e1" }), true);
});

test("toggleBrowserNotifications and notifyBrowserTaskEvent manage permission, persistence, and click routing", async () => {
  const env = createFakeEnv({ permission: "default", nextPermission: "granted" });
  syncNotificationState(env.win as any, env.storage as any);

  const enabled = await toggleBrowserNotifications({ win: env.win as any, storage: env.storage as any });
  assert.equal(enabled.active, true);
  assert.equal(enabled.permission, "granted");

  const clicked: any[] = [];
  const notice = notifyBrowserTaskEvent(
    {
      taskId: "t9",
      status: "waiting",
      scope: "group",
      groupId: "g9",
      groupName: "测试群",
      employeeId: "e9",
      employeeName: "助手A",
      title: "需要扫码登录",
    },
    {
      win: env.win as any,
      doc: { hidden: true } as any,
      context: { view: "group", selectedGroup: "g9" },
      onClick: (payload: any) => clicked.push(payload),
    },
  );
  assert.ok(notice);
  assert.equal(env.created.length, 1);
  env.created[0].onclick?.();
  assert.equal(env.getFocused(), 1);
  assert.equal(env.created[0].closed, true);
  assert.equal(clicked.length, 1);
  assert.equal(clicked[0].groupId, "g9");

  const disabled = await toggleBrowserNotifications({ win: env.win as any, storage: env.storage as any });
  assert.equal(disabled.active, false);
  const suppressed = notifyBrowserTaskEvent(
    { taskId: "t10", status: "done", scope: "employee", employeeId: "e9", employeeName: "助手A", title: "完成" },
    { win: env.win as any, doc: { hidden: true } as any },
  );
  assert.equal(suppressed, null);
});
