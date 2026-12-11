import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
    await store.close();
    for (const command of ["upgrade-schema", "repair-group-tasks"]) {
      const result = run(command, "--apply");
      assert.equal(result.status, 0, result.stderr);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
