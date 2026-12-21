import { toRaw } from "vue";
import { stepSummary } from "../../shared/step-output.js";

const DATABASE = "vega-chat-messages";
const DB_VERSION = 2;
export const DEFAULT_MAX_CONVERSATIONS = 40;
export const DEFAULT_MAX_MESSAGES_PER_CONVERSATION = 300;

let connection;
const revisions = new Map();
const keyOf = (user, conversation) => JSON.stringify(conversation === undefined ? [user] : [user, conversation]);
const revision = (key) => revisions.get(key) || 0;
function invalidate(key) { revisions.set(key, revision(key) + 1); }
const range = (user, conversation) => IDBKeyRange.bound(
  conversation === undefined ? [user] : [user, conversation],
  conversation === undefined ? [user, []] : [user, conversation, []],
);
const metaRange = (user) => IDBKeyRange.bound([user], [user, []]);

/** Build a stable cache key for a group chat (optionally scoped to a topic or bot view). */
export function groupCacheKey(groupId, scope = "") {
  if (!groupId) return "";
  return scope ? `group:${groupId}:${scope}` : `group:${groupId}`;
}

/** Pure helper: select oldest conversation keys to evict when count exceeds `maxConversations`. */
export function selectLruEvictions(entries, maxConversations = DEFAULT_MAX_CONVERSATIONS) {
  if (!Array.isArray(entries) || maxConversations <= 0 || entries.length <= maxConversations) return [];
  const sorted = [...entries].sort((a, b) => (a.touchedAt || 0) - (b.touchedAt || 0));
  return sorted.slice(0, entries.length - maxConversations).map((entry) => entry.key);
}

/**
 * Pure helper: determine whether a cached conversation key should be pruned.
 * Without an explicit `prefix`, employee-list pruning preserves namespaced keys (e.g. `group:*`).
 */
export function shouldPruneKey(conversationKey, allowedSet, prefix = "") {
  if (!conversationKey) return false;
  if (prefix) return conversationKey.startsWith(prefix) && !allowedSet.has(conversationKey);
  const allowedHasNamespaced = [...allowedSet].some((k) => String(k).includes(":"));
  if (!allowedHasNamespaced && String(conversationKey).includes(":")) return false;
  return !allowedSet.has(conversationKey);
}

function openDatabase() {
  if (connection) return connection;
  connection = new Promise((resolve) => {
    let request, settled = false;
    const finish = (db) => { if (!settled) { settled = true; clearTimeout(timer); resolve(db); } else db?.close(); };
    const timer = setTimeout(() => finish(null), 1000);
    try {
      request = indexedDB.open(DATABASE, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("messages")) {
          const store = db.createObjectStore("messages", { keyPath: ["user", "employee", "seq"] });
          store.createIndex("conversation", ["user", "employee"]);
        }
        if (!db.objectStoreNames.contains("meta")) {
          const meta = db.createObjectStore("meta", { keyPath: ["user", "employee"] });
          meta.createIndex("byUserTouch", ["user", "touchedAt"]);
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); connection = undefined; };
        finish(db);
      };
      request.onerror = request.onblocked = () => finish(null);
    } catch { finish(null); }
  });
  return connection;
}

// This is a disposable read cache: blocked storage, quotas and private mode must never block chat.
async function access(mode, storeNames, job) {
  const db = await openDatabase();
  if (!db) return;
  const names = Array.isArray(storeNames) ? storeNames : [storeNames];
  const existing = names.filter((name) => db.objectStoreNames.contains(name));
  if (!existing.length) return;
  return new Promise((resolve) => {
    let tx, value;
    const timer = setTimeout(() => { try { tx?.abort(); } catch {} resolve(undefined); }, 1000);
    const finish = (result) => { clearTimeout(timer); resolve(result); };
    try {
      tx = db.transaction(existing, mode);
      tx.oncomplete = () => finish(value);
      tx.onabort = tx.onerror = () => finish(undefined);
      const stores = Object.fromEntries(existing.map((name) => [name, tx.objectStore(name)]));
      job(existing.length === 1 ? stores[existing[0]] : stores, (result) => { value = result; });
    } catch { try { tx?.abort(); } catch {} finish(undefined); }
  });
}

function clonePlain(value, seen) {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === "string" || type === "boolean") return value;
  if (type === "number") return Number.isFinite(value) ? value : null;
  if (type !== "object") return undefined;
  const raw = toRaw(value);
  if (seen.has(raw)) throw new TypeError("Circular structure");
  if (typeof raw.toJSON === "function") {
    return clonePlain(raw.toJSON(), seen);
  }
  seen.add(raw);
  try {
    if (Array.isArray(raw)) {
      const len = raw.length;
      const out = new Array(len);
      for (let i = 0; i < len; i++) {
        const item = clonePlain(raw[i], seen);
        out[i] = item === undefined ? null : item;
      }
      return out;
    }
    const keys = Object.keys(raw);
    const out = {};
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = clonePlain(raw[k], seen);
      if (v !== undefined) out[k] = v;
    }
    return out;
  } finally {
    seen.delete(raw);
  }
}

/** Strip Vue reactive Proxies / non-cloneable fields safely before IndexedDB `put` without JSON stringify/parse churn. */
function toCloneable(value) {
  if (value === null || value === undefined || typeof value !== "object") return value;
  try {
    return clonePlain(value, new WeakSet());
  } catch {
    return undefined;
  }
}

function touchConversation(user, conversation, session, extra) {
  const plainExtra = extra !== undefined ? toCloneable(extra) : undefined;
  return access("readwrite", "meta", (metaStore) => {
    const req = metaStore.get([user, conversation]);
    req.onsuccess = () => {
      try {
        const prev = req.result || {};
        metaStore.put({
          ...prev,
          user,
          employee: conversation,
          session: session || prev.session || "",
          touchedAt: Date.now(),
          ...(plainExtra !== undefined ? { extra: plainExtra } : {}),
        });
      } catch {}
    };
  });
}

const evictingUsers = new Set();
function scheduleLruEviction(user, maxConversations = DEFAULT_MAX_CONVERSATIONS) {
  if (!user || maxConversations <= 0 || evictingUsers.has(user)) return;
  evictingUsers.add(user);
  void access("readwrite", ["messages", "meta"], (stores) => {
    if (!stores.meta || !stores.messages) return;
    const entries = [];
    const req = stores.meta.openCursor(metaRange(user));
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        const toEvict = selectLruEvictions(entries, maxConversations);
        for (const convKey of toEvict) {
          invalidate(keyOf(user, convKey));
          stores.messages.delete(range(user, convKey));
          stores.meta.delete([user, convKey]);
        }
        return;
      }
      entries.push({ key: cursor.value.employee, touchedAt: cursor.value.touchedAt || 0 });
      cursor.continue();
    };
  }).finally(() => { evictingUsers.delete(user); });
}

function trimConversation(store, user, conversation, maxMessages) {
  if (!maxMessages || maxMessages <= 0) return;
  const req = store.openKeyCursor(range(user, conversation), "prev");
  let skipped = false;
  req.onsuccess = () => {
    const cursor = req.result;
    if (!cursor) return;
    if (!skipped) {
      // Jump over the retained tail in one IDB operation instead of up to 300 JS callbacks per message.
      skipped = true;
      cursor.advance(maxMessages);
      return;
    }
    store.delete(IDBKeyRange.bound([user, conversation, 0], cursor.primaryKey));
  };
}

/**
 * Create a disposable IndexedDB read cache for any conversation key
 * (employee ID or namespaced key such as `group:<id>`).
 */
export function createChatCache(user, conversation, options = {}) {
  const accountKey = keyOf(user), key = keyOf(user, conversation);
  const accountVersion = revision(accountKey), version = revision(key);
  const maxMessages = options.maxMessages ?? DEFAULT_MAX_MESSAGES_PER_CONVERSATION;
  const maxConversations = options.maxConversations ?? DEFAULT_MAX_CONVERSATIONS;
  revisions.set(key, version);
  const valid = () => !!user && !!conversation && accountVersion === revision(accountKey) && version === revision(key);
  return {
    key: conversation,
    valid,
    async read(before = Number.MAX_SAFE_INTEGER, limit = 60) {
      if (!valid()) return;
      const hit = await access("readonly", ["messages", "meta"], (stores, done) => {
        if (!valid()) return;
        const msgStore = stores.messages || stores;
        const metaStore = stores.meta;
        const rows = [];
        let metaExtra;
        let metaDone = !metaStore;
        let msgsDone = false;
        const maybeFinish = () => {
          if (!metaDone || !msgsDone) return;
          if (valid() && rows.length && rows.every((row) => row.session === rows[0].session && Number.isSafeInteger(row.message?.seq) && row.message.seq === row.seq)) {
            const payload = { session: rows[0].session, messages: rows.reverse().map((row) => stepSummary(row.message)) };
            if (metaExtra !== undefined) payload.meta = metaExtra;
            done(payload);
          }
        };
        if (metaStore) {
          const metaReq = metaStore.get([user, conversation]);
          metaReq.onsuccess = () => { metaExtra = metaReq.result?.extra; metaDone = true; maybeFinish(); };
          metaReq.onerror = () => { metaDone = true; maybeFinish(); };
        }
        const request = msgStore.openCursor(IDBKeyRange.bound([user, conversation, 0], [user, conversation, before], false, true), "prev");
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor || rows.length === limit) {
            msgsDone = true;
            maybeFinish();
            return;
          }
          rows.push(cursor.value);
          cursor.continue();
        };
      });
      if (hit && valid()) void touchConversation(user, conversation, hit.session);
      return hit;
    },
    put(session, messages, replace = false, meta = undefined) {
      if (!valid() || !session || (!replace && !messages?.length && meta === undefined)) return Promise.resolve();
      let created = false;
      const plainMessages = (messages || []).map((m) => toCloneable(m));
      // Never advance the on-disk cursor past a row that could not be serialized.
      if (plainMessages.some((row, i) => !row || (messages[i].text != null && row.text == null))) return Promise.resolve();
      const plainMeta = meta !== undefined ? toCloneable(meta) : undefined;
      return access("readwrite", ["messages", "meta"], (stores) => {
        if (!valid()) return;
        const msgStore = stores.messages || stores;
        const metaStore = stores.meta;
        if (replace) msgStore.delete(range(user, conversation));
        for (const message of plainMessages) {
          if (Number.isSafeInteger(message.seq) && message.seq > 0) {
            try { msgStore.put({ user, employee: conversation, session, seq: message.seq, message }); } catch {}
          }
        }
        if (metaStore) {
          const req = metaStore.get([user, conversation]);
          req.onsuccess = () => {
            try {
              created = !req.result;
              const prev = req.result || {};
              metaStore.put({
                ...prev,
                user,
                employee: conversation,
                session,
                touchedAt: Date.now(),
                ...(plainMeta !== undefined ? { extra: plainMeta } : {}),
              });
            } catch {}
          };
        }
        if (maxMessages > 0 && plainMessages.length > 0) {
          trimConversation(msgStore, user, conversation, maxMessages);
        }
      }).then(() => {
        if (valid() && (created || replace)) scheduleLruEviction(user, maxConversations);
      });
    },
    clear: () => clearChatCache(user, conversation),
  };
}

export function clearChatCache(user, conversation) {
  if (!user) return Promise.resolve();
  invalidate(keyOf(user, conversation));
  return access("readwrite", ["messages", "meta"], (stores) => {
    const msgStore = stores.messages || stores;
    msgStore.delete(range(user, conversation));
    if (stores.meta) {
      if (conversation === undefined) stores.meta.delete(metaRange(user));
      else stores.meta.delete([user, conversation]);
    }
  });
}

export function pruneChatCache(user, keys, options = {}) {
  if (!user) return Promise.resolve();
  const prefix = typeof options === "string" ? options : (options?.prefix || "");
  const allowed = new Set(keys || []);
  for (const key of revisions.keys()) {
    const [owner, conversation] = JSON.parse(key);
    if (owner === user && conversation && shouldPruneKey(conversation, allowed, prefix)) invalidate(key);
  }
  return access("readwrite", ["messages", "meta"], (stores) => {
    const msgStore = stores.messages || stores;
    const request = msgStore.index("conversation").openKeyCursor(range(user), "nextunique");
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const [, conversation] = cursor.key;
      if (shouldPruneKey(conversation, allowed, prefix)) {
        msgStore.delete(range(user, conversation));
        stores.meta?.delete([user, conversation]);
      }
      cursor.continue();
    };
  });
}

/** Prune stale `group:*` cache entries whose group ID is no longer in `groupIds`. */
export function pruneGroupChatCache(user, groupIds) {
  if (!user) return Promise.resolve();
  const allowedGroups = new Set(groupIds || []);
  const shouldDrop = (conversation) => {
    if (!String(conversation).startsWith("group:")) return false;
    const rest = String(conversation).slice(6);
    const sep = rest.indexOf(":");
    const id = sep < 0 ? rest : rest.slice(0, sep);
    return !allowedGroups.has(id);
  };
  for (const key of revisions.keys()) {
    const [owner, conversation] = JSON.parse(key);
    if (owner === user && conversation && shouldDrop(conversation)) invalidate(key);
  }
  return access("readwrite", ["messages", "meta"], (stores) => {
    const msgStore = stores.messages || stores;
    const request = msgStore.index("conversation").openKeyCursor(range(user), "nextunique");
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const [, conversation] = cursor.key;
      if (shouldDrop(conversation)) {
        msgStore.delete(range(user, conversation));
        stores.meta?.delete([user, conversation]);
      }
      cursor.continue();
    };
  });
}
