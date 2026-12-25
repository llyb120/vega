import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../server/core/store";
import { translate } from "../server/core/mysql";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { BOT_SHARE, type BotShare } from "../server/core/bot-sharing";
import { DELIVERY_REVIEW_DEFAULT_OFF_MIGRATION, migrateDeliveryReviewDefaultOff } from "../server/core/delivery-review-policy";

async function engineFor(store: Store) {
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  // Exercise the real pre-scheduler startup; no task runs or provider requests.
  engine.employee.closed = true;
  return engine;
}

test("upgrade startup turns every owned/shared legacy Bot off once; re-enable, new Bot and copy survive real database restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "vega-delivery-review-default-"));
  const path = join(dir, "vega.sqlite");
  let store = await Store.open(path);
  let engine: Engine | undefined;
  t.after(async () => {
    await engine?.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  for (const [user, role] of [["admin", "admin"], ["member", "operator"], ["reader", "viewer"]])
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", user, user, "unused", role, 0, Date.now(), 0);
  const profile = (id: string, ownerId: string, setting?: boolean) => ({
    id, ownerId, name: id, instruction: "保留原有工作原则", avatar: "pixel:coder:blue",
    enabled: true, sleeping: false, public: false, workStart: "00:00", workEnd: "00:00",
    experimentalAlignment: true, idleMinutes: 10, takeoverSeconds: 15, desktopAskAfter: 0,
    cwd: dir, memories: [], orbit: [], ...(setting === undefined ? {} : { deliveryReviewEnabled: setting }),
  });
  const legacy = profile("default", "admin", true);
  const ownedTrue = profile("owned", "admin", true);
  const sharedUnset = profile("shared", "member");
  const ownedFalse = profile("already-off", "member", false);
  await store.put("employee", legacy);
  for (const p of [ownedTrue, sharedUnset, ownedFalse]) await store.save("employee", p.id, p);
  for (const p of [legacy, ownedTrue, sharedUnset, ownedFalse])
    await store.upsertEmployeeMeta({ id: p.id, ownerId: p.ownerId, name: p.name, createdAt: Date.now() });
  const sharing: BotShare = {
    employeeId: sharedUnset.id, ownerId: sharedUnset.ownerId, sources: [],
    members: [{ userId: "admin", access: "use", settings: true }, { userId: "reader", access: "read" }],
  };
  await store.save(BOT_SHARE, sharedUnset.id, sharing);
  const task = {
    id: "pending-delivery", owner: {}, title: "既有任务", text: "已有草稿", status: "running", createdAt: 100,
    revision: 2, deliveryVersions: [{ id: "old-version", status: "reviewing", number: 1 }],
  };
  const completed = {
    id: "previous-completion", owner: {}, title: "既有交付", text: "已验证", status: "done", createdAt: 80, finishedAt: 90,
    deliveryQuality: "full", summary: "已交付", deliveryVersions: [{ id: "final-version", number: 1, status: "final" }],
  };
  await store.putEmployeeTask(sharedUnset.id, task.id, true, task.createdAt, JSON.stringify(task));
  await store.putEmployeeTask(ownedTrue.id, completed.id, false, completed.createdAt, JSON.stringify(completed));
  const session = await store.newSession({ employeeId: sharedUnset.id, ownerId: sharedUnset.ownerId, taskId: task.id });
  for (const [id, frozen] of [["on", true], ["off", false], ["historical-missing", undefined]] as const) {
    await store.append(session.id, {
      role: "assistant", calls: [{ id, name: "task_complete", arguments: { summary: "已有待处理提案" } }],
      ...(frozen !== undefined && { deliveryReviewEnabled: frozen }),
    });
  }
  const historyBefore = await store.messages(session.id);
  assert.equal(await store.get(DELIVERY_REVIEW_DEFAULT_OFF_MIGRATION, false), false);
  await store.close();

  store = await Store.open(path);
  engine = await engineFor(store);
  assert.equal(await store.get(DELIVERY_REVIEW_DEFAULT_OFF_MIGRATION, false), true);
  assert.deepEqual(await store.get("employee", undefined), { ...legacy, deliveryReviewEnabled: false });
  for (const p of [ownedTrue, sharedUnset, ownedFalse]) {
    assert.deepEqual(await store.object("employee", p.id), { ...p, deliveryReviewEnabled: false });
    assert.equal((await (await engine.employee.for(p.id)).profile()).deliveryReviewEnabled, false);
  }
  assert.deepEqual(await store.object(BOT_SHARE, sharedUnset.id), sharing);
  assert.deepEqual((await store.employeeTask(task.id))?.task, task);
  assert.deepEqual((await store.employeeTask(completed.id))?.task, completed);
  assert.deepEqual(await store.messages(session.id), historyBefore, "frozen policies and unknown historical proposals unchanged");

  const owner = await engine.employee.for(ownedTrue.id);
  await owner.control({ action: "settings", deliveryReviewEnabled: true }, undefined, true, undefined,
    { source: "ui_control", actorId: "admin" });
  const shared = await engine.employee.for(sharedUnset.id);
  await assert.rejects(shared.control({ action: "settings", deliveryReviewEnabled: true }, undefined, true, undefined,
    { source: "ui_control", actorId: "admin" }), /管理权限/);
  assert.equal((await shared.profile()).deliveryReviewEnabled, false);

  const created = await engine.employee.create({ name: "New Bot", cwd: dir, deliveryReviewEnabled: true }, "admin");
  assert.equal((await (await engine.employee.for(created.id)).profile()).deliveryReviewEnabled, false);
  const copied = await engine.copyEmployee({ id: "admin", role: "admin" }, ownedTrue.id,
    { name: "Copy Bot", targetUserId: "member", includeSkills: false, includeMcp: false, includeMemories: false, bypassQuota: true });
  assert.equal((await (await engine.employee.for(copied.employee.id)).profile()).deliveryReviewEnabled, false,
    "even an opted-in source Bot does not spread the preference to new copies");
  await engine.close(); engine = undefined; await store.close();

  store = await Store.open(path);
  engine = await engineFor(store);
  assert.equal((await (await engine.employee.for(ownedTrue.id)).profile()).deliveryReviewEnabled, true,
    "a later restart may not erase explicit user opt-in");
  for (const id of ["default", sharedUnset.id, ownedFalse.id, created.id, copied.employee.id])
    assert.equal((await (await engine.employee.for(id)).profile()).deliveryReviewEnabled, false);
  assert.deepEqual(await store.messages(session.id), historyBefore);
});

test("the migration marker and preference changes roll back together on failure", async t => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  await store.put("employee", { id: "default", deliveryReviewEnabled: true });
  await store.save("employee", "malformed", null);
  await assert.rejects(migrateDeliveryReviewDefaultOff(store), /Invalid Bot profile/);
  assert.equal(await store.get(DELIVERY_REVIEW_DEFAULT_OFF_MIGRATION, false), false);
  assert.deepEqual(await store.get("employee", null), { id: "default", deliveryReviewEnabled: true });
  await store.remove("employee", "malformed");
  await migrateDeliveryReviewDefaultOff(store);
  assert.equal(await store.get(DELIVERY_REVIEW_DEFAULT_OFF_MIGRATION, false), true);
  assert.deepEqual(await store.get("employee", null), { id: "default", deliveryReviewEnabled: false });
});


test("concurrent SQLite startup claims the unique marker once and preserves a later manual opt-in", async t => {
  const dir = await mkdtemp(join(tmpdir(), "vega-delivery-review-race-"));
  const path = join(dir, "vega.sqlite");
  const first = await Store.open(path), second = await Store.open(path);
  t.after(async () => {
    await first.close(); await second.close(); await rm(dir, { recursive: true, force: true });
  });
  const legacy = { id: "default", deliveryReviewEnabled: true };
  await first.put("employee", legacy);
  await Promise.all([migrateDeliveryReviewDefaultOff(first), migrateDeliveryReviewDefaultOff(second)]);
  assert.deepEqual(await first.get("employee", null), { ...legacy, deliveryReviewEnabled: false });
  assert.equal(await second.get(DELIVERY_REVIEW_DEFAULT_OFF_MIGRATION, false), true);
  await first.put("employee", legacy);
  await migrateDeliveryReviewDefaultOff(second);
  assert.deepEqual(await first.get("employee", null), legacy);
});

test("a losing claim must not scan or overwrite any profiles, including a stale MySQL initial read", async () => {
  let reads = 0, claims = 0;
  // MySQL's portable SQL translator maps the same unique-key claim to
  // INSERT IGNORE. Simulate the losing transaction after another server
  // has committed. This is not a real MySQL connection.
  const stale = {
    get: async (key: string) => {
      assert.equal(key, DELIVERY_REVIEW_DEFAULT_OFF_MIGRATION);
      return ++reads > 1;
    },
    transaction: async (run: () => Promise<void>) => run(),
    run: async (sql: string, marker: string, value: string) => {
      assert.equal(translate(sql), "INSERT IGNORE INTO settings(name,value) VALUES(?,?)");
      assert.equal(marker, DELIVERY_REVIEW_DEFAULT_OFF_MIGRATION);
      assert.equal(value, "true"); claims++;
      return { changes: 0, lastId: 0 };
    },
    all: async () => assert.fail("losing migration must not read profiles"),
    save: async () => assert.fail("losing migration must not save profiles"),
    put: async () => assert.fail("losing migration must not mutate settings"),
  } as unknown as Store;
  await migrateDeliveryReviewDefaultOff(stale);
  assert.equal(claims, 1);
  assert.equal(reads, 2);
});
