import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";

test("RSI is opt-in per bot and only the active owner can save a boolean in settings", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "vega-rsi-settings-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => {
    await engine.close();
    await store.close();
    await rm(cwd, { recursive: true, force: true });
  });
  for (const id of ["owner", "other"])
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", id, id, "unused", "operator", 0, Date.now(), 0);
  const profile = await engine.employee.create({ name: "测试", cwd, rsiEnabled: true }, "owner");
  const bot = await engine.employee.for(profile.id);
  const save = (rsiEnabled: unknown, actorId = "owner") => bot.control(
    { action: "settings", rsiEnabled }, undefined, true, undefined, { source: "ui_control", actorId },
  );
  const stored = () => store.object<Record<string, unknown>>("employee", profile.id);
  assert.equal((await bot.profile()).rsiEnabled, undefined);
  await assert.rejects(save("false"), /布尔值/);
  await assert.rejects(save(true, "other"), /管理权限/);
  await assert.rejects(bot.control({ action: "settings", rsiEnabled: true }), /管理权限/);
  await store.run("UPDATE web_users SET disabled=1 WHERE id=?", "owner");
  await assert.rejects(save(true), /管理权限/);
  await store.run("UPDATE web_users SET disabled=0 WHERE id=?", "owner");
  assert.equal((await stored())?.rsiEnabled, undefined);

  await save(true);
  await bot.control({ action: "settings", name: "更新名称" });
  assert.equal((await stored())?.rsiEnabled, true);
  await save(false);
  assert.equal((await stored())?.rsiEnabled, undefined);
  assert.equal((await bot.profile()).name, "更新名称");
});
