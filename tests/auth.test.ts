import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../server/core/store";
import { Auth, AuthError, digest } from "../server/core/auth";
const secret = "auth-test-only-initialization-token";
const password = "Correct horse fixture battery";
test("initial administrator is one-time and passwords/cookie tokens are not stored in plaintext", async () => {
  const store = await Store.open(":memory:"),
    auth = new Auth(store, secret);
  try {
    await assert.rejects(
      () => auth.setup({ setupToken: "wrong", username: "admin", password }),
      { statusCode: 401 },
    );
    const { principal, token } = await auth.setup({
      setupToken: secret,
      username: "Admin",
      password,
    });
    assert.equal(principal.user.username, "admin");
    assert.equal(principal.user.role, "admin");
    assert.equal((await auth.authenticate(token))?.user.id, principal.user.id);
    assert.equal(await auth.hasUsers(), true);
    await assert.rejects(
      () => auth.setup({ setupToken: secret, username: "second", password }),
      { statusCode: 409 },
    );
    const persisted = JSON.stringify(
      await store.all("SELECT * FROM web_users"),
    );
    assert(!persisted.includes(password));
    assert(persisted.includes("scrypt1:"));
    assert(
      !JSON.stringify(
        await store.all("SELECT * FROM web_sessions"),
      ).includes(token),
    );
    const login = await auth.login({ username: "ADMIN", password });
    assert.equal(login.principal.user.id, principal.user.id);
    await assert.rejects(
      () => auth.login({ username: "ADMIN", password: "wrong-password" }),
      { statusCode: 401 },
    );
    await assert.rejects(() => auth.login({ username: "missing", password }), {
      statusCode: 401,
    });
    assert.equal(await auth.authenticate("invalid"), undefined);
    await auth.logout(login.principal.hash);
    assert.equal(await auth.authenticate(login.token), undefined);
  } finally {
    await store.close();
  }
});
test("each successful login starts a fresh seven-day period, not the first login date", async (t) => {
  const store = await Store.open(":memory:"), auth = new Auth(store, secret);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  try {
    const first = await auth.setup({ setupToken: secret, username: "seven-days", password });
    assert.equal(first.principal.expiresAt, now + 7 * 24 * 60 * 60 * 1000);
    now += 3 * 24 * 60 * 60 * 1000;
    const latest = await auth.login({ username: "seven-days", password });
    assert.equal(latest.principal.expiresAt, now + 7 * 24 * 60 * 60 * 1000);
    now = first.principal.expiresAt;
    assert.equal(await auth.authenticate(first.token), undefined);
    assert(await auth.authenticate(latest.token));
    now = latest.principal.expiresAt - 1;
    assert(await auth.authenticate(latest.token));
    now++;
    assert.equal(await auth.authenticate(latest.token), undefined);
  } finally { await store.close(); }
});

test("concurrent initial setup cannot create two initial administrators", async () => {
  const store = await Store.open(":memory:"),
    auth = new Auth(store, secret);
  try {
    const results = await Promise.allSettled([
      auth.setup({ setupToken: secret, username: "first", password }),
      auth.setup({ setupToken: secret, username: "second", password }),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal((await auth.users()).length, 1);
  } finally {
    await store.close();
  }
});
test("last enabled admin remains recoverable; demotion, disable and password reset revoke every login", async () => {
  const store = await Store.open(":memory:"),
    auth = new Auth(store, secret);
  try {
    const { principal, token } = await auth.setup({
      setupToken: secret,
      username: "admin",
      password,
    });
    await assert.rejects(
      () => auth.update(principal.user.id, { role: "viewer" }),
      { statusCode: 409 },
    );
    await assert.rejects(
      () => auth.update(principal.user.id, { disabled: true }),
      { statusCode: 409 },
    );
    const other = await auth.add({
      username: "second-admin",
      password,
      role: "admin",
    });
    let revoked = "";
    auth.events.on("revoke", (id) => (revoked = id));
    await auth.update(principal.user.id, { role: "operator" });
    assert.equal(revoked, principal.user.id);
    assert.equal(await auth.authenticate(token), undefined);
    assert((await auth.user(other.id))?.role === "admin");
    const firstLogin = await auth.login({ username: "admin", password }),
      secondLogin = await auth.login({ username: "admin", password });
    await auth.update(principal.user.id, {
      password: "new-valid-fixture-password",
    });
    assert.equal(await auth.authenticate(firstLogin.token), undefined);
    assert.equal(await auth.authenticate(secondLogin.token), undefined);
    await assert.rejects(() => auth.login({ username: "admin", password }), {
      statusCode: 401,
    });
    const fresh = await auth.login({
      username: "admin",
      password: "new-valid-fixture-password",
    });
    await auth.update(principal.user.id, { disabled: true });
    assert.equal(await auth.authenticate(fresh.token), undefined);
    await assert.rejects(
      () =>
        auth.login({
          username: "admin",
          password: "new-valid-fixture-password",
        }),
      { statusCode: 401 },
    );
    await assert.rejects(
      () => auth.add({ username: "bad user", password, role: "viewer" }),
      { statusCode: 400 },
    );
    await assert.rejects(
      () =>
        auth.add({ username: "short-pass", password: "short", role: "viewer" }),
      { statusCode: 400 },
    );
  } finally {
    await store.close();
  }
});
test("private ownership covers session descendants and screenshot blob access", async () => {
  const store = await Store.open(":memory:"),
    auth = new Auth(store, secret);
  try {
    const admin = (
        await auth.setup({ setupToken: secret, username: "admin", password })
      ).principal.user,
      operator = await auth.add({
        username: "runner",
        password,
        role: "operator",
      }),
      viewer = await auth.add({ username: "reader", password, role: "viewer" });
    const legacy = await store.newSession(),
      session = await store.newSession({ ownerId: operator.id });
    assert(await auth.canRead(admin, legacy));
    assert(!await auth.canRead(operator, legacy));
    assert(auth.canWrite(operator, session));
    assert(!await auth.canRead(viewer, session));
    assert(!await auth.canRead(admin, session));
    session.readerIds = [viewer.id];
    await store.saveSession(session);
    assert(!await auth.canRead(viewer, session));
    assert(!auth.canWrite(viewer, session));
    await assert.rejects(async () => await auth.session(viewer, session.id, true), {
      statusCode: 404,
    });
    await assert.rejects(async () => await auth.session(operator, legacy.id), { statusCode: 404 });
    const child = await store.stage(session.id),
      fork = await store.fork(session.id);
    assert.equal(child.ownerId, operator.id);
    assert.deepEqual(child.readerIds, [viewer.id]);
    assert.equal(fork.ownerId, operator.id);
    const blob = await store.blob("image/png", Buffer.from("fixture"));
    assert(!await auth.canBlob(viewer, blob));
    await store.grantBlob(blob, session.id);
    assert(!await auth.canBlob(viewer, blob));
    assert(!await auth.canBlob(admin, blob));
    assert(await auth.canBlob(operator, blob));
    session.readerIds = [];
    await store.saveSession(session);
    assert(!await auth.canBlob(viewer, blob));
    assert(await auth.canBlob(operator, blob));
    assert(!await auth.canBlob(admin, blob));
    await auth.update(operator.id, { role: "viewer" });
    assert(!auth.canWrite((await auth.user(operator.id))!, session));
  } finally {
    await store.close();
  }
});
test("consecutive wrong passwords lock the account for 24 hours until it expires or an admin resets the password", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-lock-")),
    path = join(dir, "lock.db");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let store = await Store.open(path),
    auth = new Auth(store, secret);
  const wrong = () => auth.login({ username: "admin", password: "wrong-password" });
  try {
    const admin = (
      await auth.setup({ setupToken: secret, username: "admin", password })
    ).principal.user;
    // Only failures in a row count: one successful sign-in clears the count.
    for (let i = 0; i < 2; i++) await assert.rejects(wrong, { statusCode: 401 });
    await auth.login({ username: "admin", password });
    for (let i = 0; i < 2; i++) await assert.rejects(wrong, { statusCode: 401 });
    await assert.rejects(wrong, { statusCode: 401 });
    // The right password is refused too, before any password work is done.
    await assert.rejects(() => auth.login({ username: "admin", password }), {
      statusCode: 423,
    });
    // The lock is stored, so a restart does not hand out fresh guesses.
    await store.close();
    store = await Store.open(path);
    auth = new Auth(store, secret);
    now += 24 * 60 * 60 * 1000 - 1;
    await assert.rejects(() => auth.login({ username: "admin", password }), {
      statusCode: 423,
    });
    now++;
    await auth.login({ username: "admin", password });
    // A finished lock starts a fresh count; one more typo must not lock again.
    await assert.rejects(wrong, { statusCode: 401 });
    await auth.login({ username: "admin", password });
    for (let i = 0; i < 3; i++) await assert.rejects(wrong, { statusCode: 401 });
    await assert.rejects(() => auth.login({ username: "admin", password }), {
      statusCode: 423,
    });
    // Resetting the password is how an admin lifts a lock.
    await auth.update(admin.id, { password: "new-valid-fixture-password" });
    await auth.login({ username: "admin", password: "new-valid-fixture-password" });
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("cookie sessions survive restart but expire and disappear on password change; rate limiting is bounded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-auth-")),
    path = join(dir, "auth.db");
  let store = await Store.open(path);
  try {
    let auth = new Auth(store, secret);
    const created = await auth.setup({
      setupToken: secret,
      username: "admin",
      password,
    });
    await store.close();
    store = await Store.open(path);
    auth = new Auth(store, "rotated-setup-token-is-not-login");
    assert.equal(
      (await auth.authenticate(created.token))?.user.id,
      created.principal.user.id,
    );
    await store.run("UPDATE web_sessions SET expiresAt=? WHERE hash=?", Date.now() - 1, digest(created.token));
    assert.equal(await auth.authenticate(created.token), undefined);
    const login = await auth.login({ username: "admin", password });
    await assert.rejects(
      () =>
        auth.changePassword(
          login.principal.user.id,
          "wrong",
          "new-long-enough-password",
        ),
      { statusCode: 401 },
    );
    await auth.changePassword(
      login.principal.user.id,
      password,
      "new-long-enough-password",
    );
    assert.equal(await auth.authenticate(login.token), undefined);
    for (let i = 0; i < 12; i++) auth.rate("client", "name");
    assert.throws(() => auth.rate("client", "name"), { statusCode: 429 });
    auth.running = 4;
    await assert.rejects(() => auth.crypto(async () => true), {
      statusCode: 429,
    });
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("admin one-click impersonation logs out current admin session and signs in as the target user", async () => {
  const store = await Store.open(":memory:");
  try {
    const auth = new Auth(store, secret);
    const adminSession = await auth.setup({ setupToken: secret, username: "admin", password });
    const operator = await auth.add({ username: "alice", password, role: "operator" });
    const disabledUser = await auth.add({ username: "inactive", password, role: "viewer" });
    await auth.update(disabledUser.id, { disabled: true });
    const operatorLogin = await auth.login({ username: "alice", password });

    // Non-admin cannot impersonate.
    await assert.rejects(
      () => auth.impersonate(operatorLogin.principal, adminSession.principal.user.id),
      { statusCode: 403 },
    );

    // Self, missing, and disabled targets fail without invalidating the admin's active session.
    await assert.rejects(() => auth.impersonate(adminSession.principal, adminSession.principal.user.id), { statusCode: 400 });
    await assert.rejects(() => auth.impersonate(adminSession.principal, "missing-user"), { statusCode: 404 });
    await assert.rejects(() => auth.impersonate(adminSession.principal, disabledUser.id), { statusCode: 400 });
    assert.equal((await auth.authenticate(adminSession.token))?.user.id, adminSession.principal.user.id);

    // Valid target: issues target session and revokes the admin's current session (other sessions of target remain intact).
    let loggedOutHash = "";
    auth.events.once("logout", (hash: string) => { loggedOutHash = hash; });
    const switched = await auth.impersonate(adminSession.principal, operator.id);
    assert.equal(switched.principal.user.id, operator.id);
    assert.equal(switched.principal.user.username, "alice");
    assert.equal(loggedOutHash, adminSession.principal.hash);
    assert.equal(await auth.authenticate(adminSession.token), undefined, "previous admin session is logged out");
    assert.equal((await auth.authenticate(switched.token))?.user.id, operator.id, "new target user session is active");
    assert.equal((await auth.authenticate(operatorLogin.token))?.user.id, operator.id, "target user's existing sessions are unaffected");
  } finally {
    await store.close();
  }
});
