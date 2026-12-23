import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BOT_ARCHIVE, migrateBotGroups } from "../server/core/bot-sharing";
import { BOT_RESTORED, botMigration } from "../server/core/bot-group-migration";
import { Store } from "../server/core/store";

test("offline maintenance requires --apply and an existing database, and never starts the server", { skip: process.env.DB_TYPE === "mysql" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-maintenance-"));
  const target = join(dir, "test.db");
  const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "scripts/db-maintain.ts", ...args], {
    env: { ...process.env, DB_TYPE: "sqlite", VEGA_DB: target }, encoding: "utf8", timeout: 15000,
  });
  try {
    assert.match(run("upgrade-schema").stderr, /Usage/);
    assert.notEqual(run("upgrade-schema", "--apply").status, 0);
    const store = await Store.open(target);
    const session = await store.newSession({ ownerId: "owner", groupId: "old" });
    const group = { id: "old", name: "记录", session: session.id, users: ["owner"], employees: [] };
    await store.save("group", group.id, group);
    await migrateBotGroups(store);
    await store.close();
    for (const command of ["upgrade-schema", "repair-group-tasks"]) {
      const result = run(command, "--apply");
      assert.equal(result.status, 0, result.stderr);
    }
    const command = "rollback-bot-groups";
    const preview = run(command);
    assert.equal(preview.status, 0, preview.stderr);
    const report = JSON.parse(preview.stdout);
    assert.equal(report.status, "preview");
    assert.equal(report.groups, 1);
    assert.ok(report.batchId);
    assert.match(run(command, "--apply").stderr, /Usage/);
    assert.notEqual(run(command, "--apply", "wrong").status, 0);
    assert.deepEqual(JSON.parse(run(command).stdout), report);
    const applied = run(command, "--apply", report.batchId);
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(JSON.parse(applied.stdout).status, "rolled-back");
    const reopened = await Store.open(target, "existing");
    try {
      await migrateBotGroups(reopened);
      assert.ok((await botMigration(reopened))?.rolledBackAt);
      assert.equal(await reopened.object(BOT_ARCHIVE, group.id), undefined);
      assert.equal((await reopened.object(BOT_RESTORED, group.id)).migration.id, report.batchId);
      assert.deepEqual(await reopened.object("group", group.id), group);
      assert.ok(await reopened.hasSession(session.id));
    } finally {
      await reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
