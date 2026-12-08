import { computed, getCurrentScope, isRef, onScopeDispose, reactive, watch } from "vue";
import { revokeAttachmentPreviews } from "./attachments.js";

/** Generate a cryptographically random clientMessageId safe over plain HTTP (no randomUUID required). */
export function generateClientMessageId() {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return [...bytes].map((n) => n.toString(16).padStart(2, "0")).join("");
}

/** Merge optimistic outbox entries into seq-sorted server messages according to each item's `afterSeq`. */
export function mergeOutboxMessages(rows, outboxItems) {
  if (!outboxItems?.length) return rows;
  const merged = [...(rows || [])];
  for (const message of outboxItems) {
    const afterSeq = Number(message.afterSeq) || 0;
    const next = merged.findIndex((row) => !row.sendStatus && row.seq > afterSeq);
    merged.splice(next < 0 ? merged.length : next, 0, message);
  }
  return merged;
}

function revokeEntryPreviews(entry) {
  if (!entry) return;
  if (Array.isArray(entry.images)) revokeAttachmentPreviews(entry.images);
  if (Array.isArray(entry.files)) revokeAttachmentPreviews(entry.files);
}

/**
 * Target-keyed optimistic outbox store that persists across tab switches and component unmounts.
 * Call `clearAll()` on logout / account reset to invalidate any in-flight or queued sends.
 */
export function createOutboxStore() {
  const buckets = new Map();

  function getBucket(key) {
    const k = String(key || "");
    let entry = buckets.get(k);
    if (!entry) {
      entry = { key: k, items: reactive([]), queue: Promise.resolve(), generation: 0 };
      buckets.set(k, entry);
    }
    return entry;
  }

  function reconcile(key, serverMessages, options = {}) {
    const entry = buckets.get(String(key || ""));
    if (!entry || !entry.items.length) return;
    const rows = Array.isArray(serverMessages) ? serverMessages : [];
    const active = Boolean(options.active);
    const markUnconfirmedOnIdle = options.markUnconfirmedOnIdle !== false;
    const delivered = new Map();
    for (const msg of rows) {
      if (msg?.clientMessageId) delivered.set(msg.clientMessageId, msg.seq);
    }
    let anchor = 0;
    for (let i = 0; i < entry.items.length;) {
      const message = entry.items[i];
      message.afterSeq = Math.max(Number(message.afterSeq) || 0, anchor);
      if (delivered.has(message.clientMessageId)) {
        anchor = Math.max(anchor, Number(delivered.get(message.clientMessageId)) || 0);
        revokeEntryPreviews(message);
        entry.items.splice(i, 1);
        continue;
      }
      if (markUnconfirmedOnIdle && !active && message.sendStatus === "sent") {
        message.sendStatus = "failed";
        message.sendError = "本轮已结束，但尚未确认这条消息；可安全重发";
      }
      i++;
    }
  }

  function clear(key) {
    const entry = buckets.get(String(key || ""));
    if (!entry) return;
    entry.generation++;
    for (const msg of entry.items) revokeEntryPreviews(msg);
    entry.items.splice(0, entry.items.length);
  }

  function clearAll() {
    for (const entry of buckets.values()) {
      entry.generation++;
      for (const msg of entry.items) revokeEntryPreviews(msg);
      entry.items.splice(0, entry.items.length);
    }
  }

  function size(key) {
    if (key !== undefined) return buckets.get(String(key || ""))?.items.length || 0;
    let total = 0;
    for (const entry of buckets.values()) total += entry.items.length;
    return total;
  }

  return {
    bucket: getBucket,
    items: (key) => getBucket(key).items,
    reconcile,
    clear,
    clearAll,
    size,
  };
}

export const sharedOutboxStore = createOutboxStore();

/** Clear every target's outbox and cancel all queued sends (e.g. on logout). */
export function clearAllOutboxes() {
  sharedOutboxStore.clearAll();
}

function resolveValue(source) {
  if (typeof source === "function") return source();
  if (isRef(source)) return source.value;
  return source;
}

/**
 * Reusable optimistic send + FIFO target-scoped queue + one-click retry composable.
 * In-flight and queued sends survive tab switches / component unmounts because queues live in `store`.
 */
export function useOutbox(options = {}) {
  const {
    key,
    send,
    onSent,
    onError,
    maxPending = 16,
    readonly = false,
    canSend,
    messages,
    running,
    markUnconfirmedOnIdle = Boolean(running),
    store = sharedOutboxStore,
  } = options;

  if (typeof send !== "function") throw Error("useOutbox requires a `send` function");

  let unmounted = false;
  if (getCurrentScope()) {
    onScopeDispose(() => { unmounted = true; });
  }

  const currentKey = computed(() => String(resolveValue(key) || ""));
  const currentBucket = computed(() => store.bucket(currentKey.value));
  const items = computed(() => currentBucket.value.items);
  const hasPending = computed(() => items.value.some((m) => m.sendStatus === "pending" || m.sendStatus === "sending"));
  const hasFailed = computed(() => items.value.some((m) => m.sendStatus === "failed"));

  if (messages) {
    watch(
      [
        currentKey,
        () => resolveValue(messages),
        () => (running ? Boolean(resolveValue(running)) : false),
      ],
      ([bucketKey, rows, active]) => {
        if (!bucketKey) return;
        store.reconcile(bucketKey, rows, { active, markUnconfirmedOnIdle });
      },
      { flush: "post" },
    );
  }

  function retry(message, targetKeyOverride) {
    if (!message || resolveValue(readonly)) return Promise.resolve(false);
    if (message.sendStatus === "sending" || message.sendStatus === "sent") return Promise.resolve(false);
    const targetKey = String(targetKeyOverride ?? message._outboxKey ?? currentKey.value);
    const bucket = store.bucket(targetKey);
    const startGeneration = bucket.generation;

    message.sendStatus = "sending";
    message.sendError = "";

    const ctx = {
      key: targetKey,
      isAlive: () => bucket.generation === startGeneration && !resolveValue(readonly) && (canSend ? Boolean(canSend(targetKey)) : true),
      isCurrent: () => !unmounted && bucket.generation === startGeneration && currentKey.value === targetKey,
    };

    const submit = async () => {
      if (!bucket.items.includes(message)) return { sent: false, dropped: true };
      try {
        if (!ctx.isAlive()) throw Error("发送已取消，请确认当前账号状态后重发");
        const result = await send(message, ctx);
        if (bucket.items.includes(message)) message.sendStatus = "sent";
        return { sent: true, result };
      } catch (err) {
        if (bucket.items.includes(message)) {
          message.sendStatus = "failed";
          message.sendError = err?.message || String(err);
        }
        try { onError?.(err, message, ctx); } catch {}
        return { sent: false, error: err };
      }
    };

    const run = bucket.queue.then(submit, submit);
    bucket.queue = run.catch(() => {});
    return run.then(async (outcome) => {
      if (outcome?.sent && onSent) {
        try { await onSent(message, outcome.result, ctx); } catch {}
      }
      return Boolean(outcome?.sent);
    });
  }

  function enqueue(draftMessage = {}) {
    if (resolveValue(readonly)) return Promise.resolve(false);
    const targetKey = currentKey.value;
    const bucket = store.bucket(targetKey);
    if (bucket.items.length >= maxPending) {
      throw Error(`请先重发未送达的消息（最多保留${maxPending}条）`);
    }
    const entry = reactive({
      role: "user",
      ...draftMessage,
      clientMessageId: draftMessage.clientMessageId || generateClientMessageId(),
      afterSeq: Number(draftMessage.afterSeq) || 0,
      at: draftMessage.at ?? Date.now(),
      sendStatus: "pending",
      sendError: "",
      _outboxKey: targetKey,
    });
    bucket.items.push(entry);
    return retry(entry, targetKey);
  }

  function retryAllFailed() {
    const targetKey = currentKey.value;
    const failed = items.value.filter((m) => m.sendStatus === "failed");
    return Promise.all(failed.map((m) => retry(m, targetKey)));
  }

  function remove(target) {
    const bucket = currentBucket.value;
    const id = typeof target === "string" ? target : target?.clientMessageId;
    const idx = bucket.items.findIndex((m) => m === target || (id && m.clientMessageId === id));
    if (idx < 0) return false;
    const [removed] = bucket.items.splice(idx, 1);
    revokeEntryPreviews(removed);
    return true;
  }

  function reconcile(serverMessages, active = false) {
    store.reconcile(currentKey.value, serverMessages, { active, markUnconfirmedOnIdle });
  }

  function merge(rows) {
    return mergeOutboxMessages(rows, items.value);
  }

  function clear() {
    store.clear(currentKey.value);
  }

  return {
    items,
    hasPending,
    hasFailed,
    enqueue,
    retry,
    retryAllFailed,
    remove,
    reconcile,
    merge,
    clear,
    store,
  };
}
