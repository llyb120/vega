import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Context } from "../server/core/context";
import { resolveContextMode, validateConfig, type Config } from "../server/core/config";

test("legacy auto config loads as ACP and retired providers do not invalidate healthy scene selections", async t => {
  const config: Config = { contextMode: "auto", model: "old/foo", provider: {old: {api: "devin"}, p: {api:"openai-completions", baseURL:"https://example.invalid",models:{m:{}}}}, scenes:{coding:["old/foo", "p/m"]} };
  validateConfig(config);
  assert.equal(config.contextMode, "acp");
  assert.equal(resolveContextMode(config), "acp");
  assert.deepEqual(config.scenes?.coding, ["p/m"]);
  assert.deepEqual(Object.keys(config.provider), ["p"]);
  const store = await Store.open(":memory:"); t.after(() => store.close());
  const session = await store.newSession({ scene: "coding" });
  const ctx = await Context.open(store, session.id, "auto");
  assert.equal(ctx.mode, "acp");
  assert.equal((await ctx.budgetReport()).triggerTokens, ctx.emergencyAtTokens());
  assert.equal("stage" in ctx, false);
});
