import assert from "node:assert/strict";
import { test } from "node:test";
import { Auth } from "../server/core/auth";
import { Store } from "../server/core/store";
import { newOnboarding, transitionOnboarding } from "../shared/onboarding";
const token = "synthetic-onboarding-initialization-token";
const password = "fixture-only-onboarding-password";

test("onboarding transitions are bounded, optional, revision-checked and replayable", () => {
  let s = newOnboarding();
  assert.equal(transitionOnboarding(s, "next", 0), s);
  assert.equal(transitionOnboarding(s, "back", 1), s);
  s = transitionOnboarding(s, "next", s.revision)!;
  s = transitionOnboarding(s, "pause", s.revision)!;
  assert.equal(s.step, 2); assert.equal(s.status, "paused");
  assert.equal(transitionOnboarding(s, "next", s.revision), s);
  s = transitionOnboarding(s, "resume", s.revision)!;
  s = transitionOnboarding(s, "next", s.revision)!;
  s = transitionOnboarding(s, "next", s.revision)!;
  s = transitionOnboarding(s, "next", s.revision)!;
  assert.deepEqual(s, { step: 4, status: "completed", revision: 7 });
  s = transitionOnboarding(s, "restart", s.revision)!;
  assert.equal(s.step, 1);
  s = transitionOnboarding(s, "skip", s.revision)!;
  assert.equal(s.status, "skipped");
  assert.equal(transitionOnboarding(s, "resume", s.revision), s);
  assert.equal(transitionOnboarding(null, "next", 0), null);
  assert.deepEqual(transitionOnboarding(null, "restart", 0), newOnboarding());
});

test("real Auth/SQLite enrolls only first sign-ins, persists progress across sessions and isolates users", async () => {
  const store = await Store.open(":memory:");
  try {
    const auth = new Auth(store, token);
    const admin = (await auth.setup({ setupToken: token, username: "admin", password })).principal.user;
    assert.deepEqual(await auth.onboarding(admin.id), newOnboarding());
    const newUser = await auth.add({ username: "new-user", role: "operator", password });
    const old = await auth.add({ username: "existing", role: "operator", password });
    const readonly = await auth.add({ username: "read-only", role: "viewer", password });
    // Simulate a pre-feature account, including one whose workspace is empty.
    await store.run("UPDATE web_users SET lastLogin=? WHERE id=?", Date.now() - 86400000, old.id);
    await auth.login({ username: "existing", password });
    assert.equal(await auth.onboarding(old.id), null);
    assert.equal(await auth.onboarding(newUser.id), null);
    await auth.login({ username: "new-user", password });
    await auth.login({ username: "read-only", password });
    assert.deepEqual(await auth.onboarding(newUser.id), newOnboarding());
    assert.deepEqual(await auth.onboarding(readonly.id), newOnboarding());
    const step2 = await auth.updateOnboarding(newUser.id, "next", 1);
    assert.equal(step2?.step, 2);
    const paused = await auth.updateOnboarding(newUser.id, "pause", 2);
    assert.equal(paused?.status, "paused");
    assert.deepEqual(await auth.updateOnboarding(newUser.id, "next", 2), paused);
    // Other accounts cannot accidentally share or change tutorial state, including a shared Bot member.
    assert.deepEqual(await auth.onboarding(readonly.id), newOnboarding());
    await auth.login({ username: "new-user", password });
    assert.deepEqual(await auth.onboarding(newUser.id), paused);
    const active = await auth.updateOnboarding(newUser.id, "resume", 3);
    const skipped = await auth.updateOnboarding(newUser.id, "skip", active!.revision);
    await auth.login({ username: "new-user", password });
    assert.deepEqual(await auth.onboarding(newUser.id), skipped);
    const replayed = await auth.updateOnboarding(newUser.id, "restart", skipped!.revision);
    assert.equal(replayed?.step, 1); assert.equal(replayed?.status, "active");
    assert.deepEqual(await auth.updateOnboarding(old.id, "restart", 0), newOnboarding());
    await assert.rejects(auth.updateOnboarding(newUser.id, "set-password", 0), { statusCode: 400 });
    await assert.rejects(auth.updateOnboarding(newUser.id, "next", -1), { statusCode: 400 });
    const records = await store.objects("user-onboarding");
    assert(records.every(record => Object.keys(record).sort().join(",") === "revision,status,step"));
  } finally { await store.close(); }
});
