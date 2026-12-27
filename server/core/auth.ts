import {
  randomBytes,
  scrypt as derive,
  timingSafeEqual,
  createHash,
} from "node:crypto";
import { activeBotMember, canReadArchiveMedia, BOT_ARCHIVE, BOT_SHARE } from "./bot-sharing";
import { EventEmitter } from "node:events";
import type { Store, Session } from "./store";
import { ACTIONS, LESSON_IDS, normalizeOnboarding, newOnboarding, transitionOnboarding, type OnboardingAction, type OnboardingState } from "../../shared/onboarding";
export type Role = "admin" | "operator" | "viewer";
export type User = {
  id: string;
  username: string;
  role: Role;
  disabled: boolean;
  createdAt: number;
  lastLogin: number;
};
export type Principal = {
  user: User;
  hash: string;
  csrf: string;
  expiresAt: number;
};
export class AuthError extends Error {
  // Nitro 的响应文案取 statusMessage：缺了它，任何 check() 失败在网页上都只显示 "Server Error"，
  // 真正的原因（Invalid MCP name、只有创建者可以修改……）留在 body.message 里没人看得到。
  readonly statusMessage: string;
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
    this.statusMessage = message;
  }
}
export function check(
  ok: unknown,
  status: number,
  message: string,
): asserts ok {
  if (!ok) throw new AuthError(status, message);
}
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export const equal = (left: string, right: string) => {
  const a = Buffer.from(left),
    b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};
const TTL = 7 * 24 * 60 * 60 * 1000;
const RESOLVE_CACHE_TTL_MS = 8000;
const RESOLVE_CACHE_MAX = 2048;
const clonePrincipal = (p: Principal): Principal => ({ ...p, user: { ...p.user } });
/** Consecutive wrong passwords that lock an account, and how long the lock holds. */
// Shortcut: the lock is per username, so knowing a name is enough to lock it out for a day; an admin password reset unlocks sooner.
const LOCK = 3,
  LOCK_MS = 24 * 60 * 60 * 1000;
type Lock = { failures: number; until: number };
const dummy =
  "scrypt1:" +
  Buffer.alloc(16).toString("hex") +
  ":" +
  Buffer.alloc(64).toString("hex");
const roles: Role[] = ["admin", "operator", "viewer"];
function username(value: unknown) {
  check(
    typeof value === "string" &&
      /^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,63}$/.test(value),
    400,
    "Username must be 3–64 letters, digits, dot, underscore or hyphen",
  );
  return value.toLowerCase();
}
function password(value: unknown) {
  check(
    typeof value === "string" &&
      [...value].length >= 12 &&
      Buffer.byteLength(value) <= 256,
    400,
    "Password must contain at least12 characters and at most256 UTF-8 bytes",
  );
  return value;
}
async function key(value: string, salt: Buffer) {
  return new Promise<Buffer>((yes, no) =>
    derive(
      value,
      salt,
      64,
      { N: 32768, r: 8, p: 3, maxmem: 64 << 20 },
      (error, bytes) => (error ? no(error) : yes(bytes)),
    ),
  );
}
async function encoded(value: string) {
  const salt = randomBytes(16);
  return (
    "scrypt1:" +
    salt.toString("hex") +
    ":" +
    (await key(value, salt)).toString("hex")
  );
}
async function verify(value: string, stored: string) {
  const [version, salt, hash] = stored.split(":");
  if (
    version !== "scrypt1" ||
    !/^\w{32}$/.test(salt) ||
    !/^\w{128}$/.test(hash)
  )
    return false;
  return equal(
    (await key(value, Buffer.from(salt, "hex"))).toString("hex"),
    hash,
  );
}
export class Auth {
  events = new EventEmitter();
  running = 0;
  attempts = new Map<string, { count: number; expires: number }>();
  private hashCache = new Map<string, { principal: Principal; until: number }>();
  private inflightResolve = new Map<string, Promise<Principal | undefined>>();
  private hashCacheGen = 0;
  constructor(
    public store: Store,
    public setupToken: string,
  ) {
    this.events.setMaxListeners(256);
    this.events.on("logout", (hash: string) => this.invalidateHash(hash));
    this.events.on("revoke", (userId: string) => this.invalidateUser(userId));
    if (typeof store?.run === "function") {
      const origRun = store.run.bind(store);
      store.run = (async (sql: string, ...params: unknown[]) => {
        const res = await origRun(sql, ...params);
        if (/\b(?:UPDATE|DELETE)\b/i.test(sql) && /\b(?:web_sessions|web_users)\b/i.test(sql)) {
          if (
            !/^\s*UPDATE\s+web_users\s+SET\s+lastLogin\s*=/i.test(sql) &&
            !/^\s*DELETE\s+FROM\s+web_sessions\s+WHERE\s+expiresAt\s*<=/i.test(sql)
          ) {
            if (/\bweb_sessions\b/i.test(sql) && /\bWHERE\s+hash\s*=\s*\?/i.test(sql) && typeof params[params.length - 1] === "string") {
              this.invalidateHash(params[params.length - 1] as string);
            } else if (/\bWHERE\s+(?:userId|id)\s*=\s*\?/i.test(sql) && typeof params[params.length - 1] === "string") {
              this.invalidateUser(params[params.length - 1] as string);
            } else {
              this.invalidateCache();
            }
          }
        }
        return res;
      }) as typeof store.run;
    }
  }
  invalidateHash(hash: string) {
    this.hashCacheGen++;
    this.hashCache.delete(hash);
    this.inflightResolve.delete(hash);
  }
  invalidateUser(userId: string) {
    this.hashCacheGen++;
    for (const [hash, entry] of this.hashCache) {
      if (entry.principal.user.id === userId) this.hashCache.delete(hash);
    }
    this.inflightResolve.clear();
  }
  invalidateCache() {
    this.hashCacheGen++;
    this.hashCache.clear();
    this.inflightResolve.clear();
  }
  async hasUsers() {
    return (
      Number(
        (await this.store.one("SELECT count(*) n FROM web_users") as any)
          .n,
      ) > 0
    );
  }
  async user(id: string): Promise<User | undefined> {
    const row = await this.store.one("SELECT id,username,role,disabled,createdAt,lastLogin FROM web_users WHERE id=?", id) as any;
    return row ? { ...row, disabled: !!row.disabled } : undefined;
  }
  async users() {
    return (
      await this.store.all("SELECT id,username,role,disabled,createdAt,lastLogin FROM web_users ORDER BY createdAt,id") as any[]
    ).map((row) => ({ ...row, disabled: !!row.disabled })) as User[];
  }
  async crypto<T>(fn: () => Promise<T>) {
    check(this.running < 4, 429, "Too many login requests; try again shortly");
    this.running++;
    try {
      return await fn();
    } finally {
      this.running--;
    }
  }
  rate(ip: string, name: string) {
    const now = Date.now();
    for (const [key, value] of this.attempts)
      if (value.expires <= now) this.attempts.delete(key);
    check(this.attempts.size < 2048, 429, "Login temporarily rate limited");
    for (const [key, limit] of [
      ["ip:" + ip, 40],
      ["user:" + digest(name), 12],
    ] as [string, number][]) {
      const bucket = this.attempts.get(key) || {
        count: 0,
        expires: now + 15 * 60 * 1000,
      };
      check(
        bucket.count < limit,
        429,
        "Too many login attempts; try again in15 minutes",
      );
      bucket.count++;
      this.attempts.set(key, bucket);
    }
  }
  /** When an active lock ends, or 0. Persisted, so a restart does not hand out five fresh guesses. */
  async lockedUntil(userId: string) {
    const lock = await this.store.object<Lock>("login-lock", userId);
    return lock && lock.until > Date.now() ? lock.until : 0;
  }
  /** Count one failure; the account locks until LOCK_MS from now on the LOCK-th in a row. */
  async failed(userId: string) {
    await this.store.transaction(async () => {
      const lock = await this.store.object<Lock>("login-lock", userId),
        // A finished lock starts a fresh count, or one more typo would re-lock for another day.
        spent = !!lock && lock.until > 0 && lock.until <= Date.now(),
        failures = (spent ? 0 : lock?.failures || 0) + 1;
      await this.store.save("login-lock", userId, {
        failures,
        until: failures >= LOCK ? Date.now() + LOCK_MS : 0,
      });
    });
  }
  async onboarding(userId: string): Promise<OnboardingState | null> {
    const raw = await this.store.object<Partial<OnboardingState>>("user-onboarding", userId);
    return raw ? normalizeOnboarding(raw) : null;
  }
  /** Idempotent on all sign-ins and on restoration of pre-feature sessions. */
  async ensureOnboarding(userId: string) {
    const existing = await this.onboarding(userId);
    if (existing) return existing;
    await this.store.run("INSERT OR IGNORE INTO objects(kind,id,data) VALUES(?,?,?)", "user-onboarding", userId, JSON.stringify(newOnboarding()));
    return this.onboarding(userId);
  }
  async applyOnboarding(userId: string, action: unknown, revision: unknown, lessonId?: unknown) {
    check(ACTIONS.includes(action as OnboardingAction), 400, "Invalid onboarding action");
    check(typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0, 400, "Invalid onboarding revision");
    check(action === "go" ? typeof lessonId === "string" && LESSON_IDS.includes(lessonId) : lessonId === undefined, 400, "Invalid tutorial destination");
    const raw = await this.store.one("SELECT data FROM objects WHERE kind=? AND id=?", "user-onboarding", userId);
    const current = raw ? normalizeOnboarding(JSON.parse(raw.data)) : null;
    const next = transitionOnboarding(current, action as OnboardingAction, revision, lessonId as string | undefined);
    if (!next || next === current) return { onboarding:current, applied:false };
    // Both dialects compare and update in a single statement; a competing tab
    // can observe our winning revision but cannot mistake it for its own claim.
    const write = raw ? await this.store.run("UPDATE objects SET data=? WHERE kind=? AND id=? AND data=?", JSON.stringify(next), "user-onboarding", userId, raw.data)
      : await this.store.run("INSERT OR IGNORE INTO objects(kind,id,data) VALUES(?,?,?)", "user-onboarding", userId, JSON.stringify(next));
    return write.changes ? { onboarding:next, applied:true } : { onboarding:await this.onboarding(userId), applied:false };
  }
  async updateOnboarding(userId: string, action: unknown, revision: unknown) {
    return (await this.applyOnboarding(userId,action,revision)).onboarding;
  }
  async issue(user: User) {
    const token = randomBytes(32).toString("base64url"),
      hash = digest(token),
      csrf = randomBytes(32).toString("base64url"),
      expiresAt = Date.now() + TTL;
    await this.store.run("DELETE FROM web_sessions WHERE expiresAt<=?", Date.now());
    // Keep the newest 19 sessions plus this one.
    const older = await this.store.all("SELECT hash FROM web_sessions WHERE userId=? ORDER BY createdAt DESC", user.id) as { hash: string }[];
    for (const { hash: evicted } of older.slice(19)) {
      await this.store.run("DELETE FROM web_sessions WHERE hash=?", evicted);
      this.invalidateHash(evicted);
    }
    await this.store.run("INSERT INTO web_sessions VALUES(?,?,?,?,?)", hash, user.id, csrf, Date.now(), expiresAt);
    await this.store.run("UPDATE web_users SET lastLogin=? WHERE id=?", Date.now(), user.id);
    return {
      token,
      principal: { user: (await this.user(user.id))!, hash, csrf, expiresAt },
    };
  }
  async resolveHash(hash: string): Promise<Principal | undefined> {
    const now = Date.now();
    const hit = this.hashCache.get(hash);
    if (hit) {
      if (hit.until > now && hit.principal.expiresAt > now) {
        this.hashCache.delete(hash);
        this.hashCache.set(hash, hit);
        return clonePrincipal(hit.principal);
      }
      this.hashCache.delete(hash);
    }
    const pending = this.inflightResolve.get(hash);
    if (pending) {
      const resolved = await pending;
      return resolved ? clonePrincipal(resolved) : undefined;
    }
    const gen = this.hashCacheGen;
    const promise = (async (): Promise<Principal | undefined> => {
      const row = await this.store.one(
        "SELECT s.userId,s.csrf,s.expiresAt,u.username,u.role,u.disabled,u.createdAt,u.lastLogin FROM web_sessions s JOIN web_users u ON u.id=s.userId WHERE s.hash=?",
        hash,
      ) as any;
      const checkedAt = Date.now();
      if (!row || Number(row.expiresAt) <= checkedAt || row.disabled) return;
      const user: User = {
        id: row.userId,
        username: row.username,
        role: row.role,
        disabled: false,
        createdAt: Number(row.createdAt),
        lastLogin: Number(row.lastLogin),
      };
      const principal: Principal = { user, hash, csrf: row.csrf, expiresAt: Number(row.expiresAt) };
      if (this.hashCacheGen === gen) {
        if (this.hashCache.size >= RESOLVE_CACHE_MAX) {
          const oldest = this.hashCache.keys().next().value;
          if (oldest !== undefined) this.hashCache.delete(oldest);
        }
        this.hashCache.set(hash, {
          principal,
          until: Math.min(principal.expiresAt, checkedAt + RESOLVE_CACHE_TTL_MS),
        });
      }
      return principal;
    })();
    this.inflightResolve.set(hash, promise);
    try {
      const resolved = await promise;
      return resolved ? clonePrincipal(resolved) : undefined;
    } finally {
      if (this.inflightResolve.get(hash) === promise) this.inflightResolve.delete(hash);
    }
  }
  async authenticate(token: string | undefined) {
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return;
    return await this.resolveHash(digest(token));
  }
  async revoke(id: string) {
    this.invalidateUser(id);
    await this.store.run("DELETE FROM web_sessions WHERE userId=?", id);
    this.invalidateUser(id);
    // Listeners may clean up storage too; revocation completes when they have.
    await Promise.all(this.events.listeners("revoke").map((listener) => listener(id)));
  }
  async logout(hash: string) {
    this.invalidateHash(hash);
    await this.store.run("DELETE FROM web_sessions WHERE hash=?", hash);
    this.invalidateHash(hash);
    this.events.emit("logout", hash);
  }
  async setup(a: Record<string, any>, ip = "local") {
    check(!await this.hasUsers(), 409, "Initial administrator already exists");
    this.rate(ip, "initial-admin");
    check(
      typeof a.setupToken === "string" && equal(a.setupToken, this.setupToken),
      401,
      "Initial setup token invalid",
    );
    const name = username(a.username),
      pass = password(a.password),
      hash = await this.crypto(() => encoded(pass));
    return await this.store.transaction(async () => {
          check(!await this.hasUsers(), 409, "Initial administrator already exists");
          const id = randomBytes(16).toString("hex");
          await this.store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", id, name, hash, "admin", 0, Date.now(), 0);
          return await this.issue((await this.user(id))!);
        });
  }
  async login(a: Record<string, any>, ip = "local") {
    const name =
      typeof a.username === "string"
        ? a.username.toLowerCase().slice(0, 64)
        : "";
    const row = await this.store.one("SELECT id,password FROM web_users WHERE username=?", name) as any,
      lock = row ? await this.lockedUntil(row.id) : 0;
    if (lock)
      throw new AuthError(
        423,
        `Account locked; try again in ${Math.ceil((lock - Date.now()) / 60000)} minutes`,
      );
    this.rate(ip, name);
    check(
      typeof a.password === "string" && Buffer.byteLength(a.password) <= 256,
      401,
      "Invalid username or password",
    );
    const stored = row?.password || dummy;
    const valid = await this.crypto(() => verify(a.password, stored));
    const user = row && await this.user(row.id),
      current =
        row &&
        (await this.store.one("SELECT password FROM web_users WHERE id=?", row.id) as any);
    if (!(valid && user && !user.disabled && current?.password === stored)) {
      if (row) await this.failed(row.id);
      throw new AuthError(401, "Invalid username or password");
    }
    this.attempts.delete("user:" + digest(name));
    if (row) await this.store.remove("login-lock", row.id);
    return await this.issue(user);
  }
  /** Admin one-click login: issue a session for targetId and log out the admin's current session. */
  async impersonate(actor: Principal, targetId: string) {
    check(actor.user.role === "admin", 403, "Administrator permission required");
    check(typeof targetId === "string" && targetId.length > 0, 400, "Invalid user ID");
    check(targetId !== actor.user.id, 400, "当前已登录该账号");
    const target = await this.user(targetId);
    check(target, 404, "User not found");
    check(!target.disabled, 400, "该账号已停用，请先启用后再登录");
    const issued = await this.issue(target);
    await this.logout(actor.hash);
    return issued;
  }
  async add(a: Record<string, any>) {
    const name = username(a.username),
      pass = password(a.password);
    check(roles.includes(a.role), 400, "Invalid role");
    const hash = await this.crypto(() => encoded(pass));
    return await this.store.transaction(async () => {
          check((await this.users()).length < 100, 400, "Maximum100 users");
          check(
            !(await this.users()).some((u) => u.username === name),
            409,
            "Username already exists",
          );
          const id = randomBytes(16).toString("hex");
          await this.store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", id, name, hash, a.role, 0, Date.now(), 0);
          return (await this.user(id))!;
        });
  }
  async update(id: string, a: Record<string, any>) {
    check(
      Object.keys(a).every((k) => ["role", "disabled", "password"].includes(k)),
      400,
      "Only role,disabled orpassword can be updated",
    );
    if (a.role !== undefined)
      check(roles.includes(a.role), 400, "Invalid role");
    if (a.disabled !== undefined)
      check(typeof a.disabled === "boolean", 400, "disabled must be boolean");
    const hash =
      a.password !== undefined
        ? await this.crypto(() => encoded(password(a.password)))
        : undefined;
    const user = await this.store.transaction(async () => {
          const old = await this.user(id);
          check(old, 404, "User not found");
          const next = {
            ...old,
            role: a.role ?? old.role,
            disabled: a.disabled ?? old.disabled,
          };
          if (
            old.role === "admin" &&
            !old.disabled &&
            (next.disabled || next.role !== "admin")
          )
            check(
              (await this.users()).some(
                (u) => u.id !== id && u.role === "admin" && !u.disabled,
              ),
              409,
              "Cannot disable or demote the last enabled administrator",
            );
          await this.store.run("UPDATE web_users SET role=?,disabled=? WHERE id=?", next.role, next.disabled ? 1 : 0, id);
          if (hash) {
            await this.store.run("UPDATE web_users SET password=? WHERE id=?", hash, id);
            // A reset is also how an admin lifts a lock.
            await this.store.remove("login-lock", id);
          }
          return (await this.user(id))!;
        });
    await this.revoke(id);
    return user;
  }
  async changePassword(id: string, current: unknown, next: unknown) {
    const row = await this.store.one("SELECT password FROM web_users WHERE id=?", id) as any;
    check(row, 401, "Please sign in again");
    check(
      typeof current === "string" && Buffer.byteLength(current) <= 256,
      400,
      "Current password required",
    );
    const valid = await this.crypto(() => verify(current, row.password));
    check(valid, 401, "Current password invalid");
    const hash = await this.crypto(() => encoded(password(next)));
    const latest = await this.store.one("SELECT password FROM web_users WHERE id=?", id) as any;
    check(
      latest?.password === row.password,
      409,
      "Password changed concurrently; sign in again",
    );
    await this.store.run("UPDATE web_users SET password=? WHERE id=?", hash, id);
    await this.store.remove("login-lock", id);
    await this.revoke(id);
  }
  async canRead(user: User, session: Session) {
    if (session.botUserId) return session.botUserId === user.id && user.role !== "viewer" && !!session.employeeId &&
      await activeBotMember(this.store, session.employeeId, user.id, session.id);
    if (session.groupId && !session.taskId && await this.store.object(BOT_ARCHIVE, session.groupId)) return false;
    // A group chat's own session: everyone in the group (groups.ts).
    if (session.groupId && !session.employeeId)
      return !!(await this.store.object<{ users: string[] }>("group", session.groupId))?.users.includes(user.id);
    // An employee's chat and task sessions belong to that employee's owner alone.
    if (session.employeeId) {
      const employee = session.employeeId === "default"
        ? await this.store.get<any>("employee", {})
        : await this.store.object<any>("employee", session.employeeId);
      return !!employee && (employee.ownerId === user.id || (user.role === "admin" && !employee.ownerId));
    }
    return session.ownerId === user.id || (user.role === "admin" && !session.ownerId);
  }
  canWrite(user: User, session: Session) {
    return (
      !session.botUserId && user.role !== "viewer" &&
      (user.role === "admin" || session.ownerId === user.id)
    );
  }
  async session(user: User, id: string, write = false) {
    let session: Session;
    try {
      session = await this.store.session(id);
    } catch {
      throw new AuthError(404, "Session not found");
    }
    check(await this.canRead(user, session), 404, "Session not found");
    if (write)
      check(
        this.canWrite(user, session),
        403,
        "This session is read-only for your account",
      );
    return session;
  }
  /** A file under Files.root by its path segments (employees/<id>/…, groups/<id>/…, users/<id>/<session|uploads>/…, views/<user>/…). */
  async canFile(user: User, parts: string[]) {
    const [kind, owner, bucket] = parts;
    if (kind === "employees") {
      if (await this.canRead(user, { employeeId: owner } as Session)) return true;
      const linked = bucket && await this.store.employeeTask(bucket);
      if (!linked) {
        if (!bucket || !await this.store.hasSession(bucket)) return false;
        const session = await this.store.session(bucket);
        return session.employeeId === owner && !!session.botUserId && await this.canRead(user, session);
      }
      if (linked.employee !== owner) return false;
      if (await activeBotMember(this.store, owner, user.id)) return true;
      if (!linked.task.group?.groupId || await this.store.object(BOT_ARCHIVE, linked.task.group.groupId)) return false;
      const group = await this.store.object<{ users: string[]; employees: { id: string }[] }>("group", linked.task.group.groupId);
      return !!group?.users.includes(user.id) && group.employees.some((employee) => employee.id === owner);
    }
    if (kind === "groups") {
      if (!owner) return false;
      if (await this.store.object(BOT_ARCHIVE, owner))
        return canReadArchiveMedia(this.store, owner, "/api/files/" + parts.map(encodeURIComponent).join("/"), user);
      const group = await this.store.object<{ users: string[] }>("group", owner);
      return !!group?.users.includes(user.id);
    }
    if (kind === "views") return owner === user.id;
    if (kind !== "users") return false;
    if (bucket === "uploads") return owner === user.id;
    try { return await this.canRead(user, await this.store.session(bucket)); } catch { return false; }
  }
  async canBlob(user: User, id: string) {
    if (await this.store.one("SELECT 1 FROM blob_user_access WHERE blob_id=? AND user=?", id, user.id)) return true;
    const rows = await this.store.all("SELECT session FROM blob_access WHERE blob_id=?", id) as any[];
    for (const row of rows) {
      try {
        const session = await this.store.session(row.session);
        if (await this.canRead(user, session)) return true;
        if (session.groupId && await canReadArchiveMedia(this.store, session.groupId, "/api/blobs/" + id, user)) return true;
        if (session.employeeId && session.botUserId && session.ownerId === user.id) return true;
        if (session.employeeId && session.taskId && await activeBotMember(this.store, session.employeeId, user.id)) return true;
      } catch {}
    }
    return false;
  }
  async canDebugDialog(user: User, session: Session) {
    if (session.groupId && !session.taskId && await this.store.object(BOT_ARCHIVE, session.groupId)) return false;
    if (session.botUserId || (session.employeeId && !session.taskId && await this.store.object(BOT_SHARE, session.employeeId)))
      return !session.botUserId && await this.canRead(user, session);
    return true;
  }
  /** Read-only admin debug media access: covers employee/task/group archives while keeping other users' private sessions/views out of scope. */
  async canDebugFile(user: User, parts: string[]) {
    if (user.role !== "admin") return false;
    const [kind, owner] = parts;
    if (kind === "employees" && owner && await this.store.object(BOT_SHARE, owner)) return this.canFile(user, parts);
    if (kind === "groups" && owner && await this.store.object(BOT_ARCHIVE, owner)) return false;
    if ((kind === "employees" || kind === "groups") && owner) return true;
    return await this.canFile(user, parts);
  }
  async canDebugBlob(user: User, id: string) {
    if (user.role !== "admin") return false;
    if (await this.canBlob(user, id)) return true;
    const rows = await this.store.all("SELECT session FROM blob_access WHERE blob_id=?", id) as any[];
    for (const row of rows) {
      try {
        const session = await this.store.session(row.session);
        if ((session.employeeId || session.taskId || session.groupId) && await this.canDebugDialog(user, session)) return true;
      } catch {}
    }
    return false;
  }
}
