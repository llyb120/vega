import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { effectScope, getCurrentInstance, getCurrentScope, nextTick, ref, shallowReactive, shallowRef } from "vue";
import { mergeChatSnapshot, useUnread } from "../web/src/unread.js";
import { createOutboxStore, useOutbox } from "../web/src/use-outbox.js";
import { useStickBottom } from "../web/src/use-stick-bottom.js";
import { useAttachmentInput } from "../web/src/attachments.js";

const flush = async (turns = 6) => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
  await nextTick();
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

function deferred<T = any>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: any) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeDom(initialHidden = false) {
  const docListeners = new Map<string, Set<Function>>();
  const winListeners = new Map<string, Set<Function>>();

  const addTo = (map: Map<string, Set<Function>>, type: string, fn: Function) => {
    let set = map.get(type);
    if (!set) { set = new Set(); map.set(type, set); }
    set.add(fn);
  };
  const removeFrom = (map: Map<string, Set<Function>>, type: string, fn: Function) => {
    map.get(type)?.delete(fn);
  };
  const dispatchOn = (map: Map<string, Set<Function>>, type: string) => {
    for (const fn of [...(map.get(type) || [])]) fn({ type });
  };

  const fakeDocument = {
    hidden: initialHidden,
    addEventListener: (type: string, fn: Function) => addTo(docListeners, type, fn),
    removeEventListener: (type: string, fn: Function) => removeFrom(docListeners, type, fn),
    dispatch: (type: string) => dispatchOn(docListeners, type),
    listenerCount: (type: string) => docListeners.get(type)?.size || 0,
  };
  const fakeWindow = {
    addEventListener: (type: string, fn: Function) => addTo(winListeners, type, fn),
    removeEventListener: (type: string, fn: Function) => removeFrom(winListeners, type, fn),
    dispatch: (type: string) => dispatchOn(winListeners, type),
    listenerCount: (type: string) => winListeners.get(type)?.size || 0,
  };

  const prevDocument = (globalThis as any).document;
  const prevWindow = (globalThis as any).window;
  (globalThis as any).document = fakeDocument;
  (globalThis as any).window = fakeWindow;

  const restore = () => {
    if (prevDocument === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDocument;
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
  };

  return { fakeDocument, fakeWindow, restore };
}

function makeUnreadState(opts: {
  api?: (path: string, method?: string, body?: any) => Promise<any>;
  employees?: Array<{ id: string; unread: number; chatSession: string }>;
  selectedEmployee?: string;
  creatingEmployee?: boolean;
  employeeTab?: string;
  view?: string;
  employee?: any;
} = {}) {
  const calls: string[] = [];
  const errors: any[] = [];
  const rows = (opts.employees || [
    { id: "a", unread: 2, chatSession: "chat-a" },
    { id: "b", unread: 3, chatSession: "chat-b" },
  ]).map((r) => shallowReactive({ ...r }));
  const selected = opts.selectedEmployee ?? "a";
  const state: any = {
    calls,
    errors,
    api: opts.api || (async (path: string, method = "GET") => {
      calls.push(`${method} ${path}`);
      return {};
    }),
    view: ref(opts.view ?? "employee"),
    creatingEmployee: ref(opts.creatingEmployee ?? false),
    employeeSession: ref(""),
    employeeTab: ref(opts.employeeTab ?? "chat"),
    selectedEmployee: ref(selected),
    employees: shallowRef(rows),
    employee: ref(opts.employee !== undefined ? opts.employee : { chatSession: rows.find((r) => r.id === selected)?.chatSession || "" }),
    groups: shallowRef([]),
    background: (p: Promise<unknown>) => p.catch((err) => { errors.push(err); }),
  };
  return state;
}

test("Vapor composables and EmployeeChat no longer rely on getCurrentInstance()", async () => {
  for (const file of [
    "web/src/unread.js",
    "web/src/attachments.js",
    "web/src/use-outbox.js",
    "web/src/use-stick-bottom.js",
    "web/src/EmployeeChat.vue",
  ]) {
    const src = await readFile(file, "utf8");
    assert.doesNotMatch(src, /\bgetCurrentInstance\b/, `${file} must not rely on getCurrentInstance() (always null in Vue 3.6 Vapor)`);
  }
  for (const file of [
    "web/src/unread.js",
    "web/src/attachments.js",
    "web/src/use-outbox.js",
    "web/src/use-stick-bottom.js",
  ]) {
    const src = await readFile(file, "utf8");
    assert.match(src, /\bgetCurrentScope\b/, `${file} should check getCurrentScope()`);
    assert.match(src, /\bonScopeDispose\b/, `${file} should clean up via onScopeDispose()`);
  }
  const empChat = await readFile("web/src/EmployeeChat.vue", "utf8");
  assert.match(empChat, /\bonWake\b/, "EmployeeChat.vue should detect @wake via props.onWake in Vapor");
});

test("useUnread inside effectScope (Vapor-equivalent: getCurrentInstance() === null) tracks hidden <-> visible and cleans up on dispose", async () => {
  const { fakeDocument, fakeWindow, restore } = createFakeDom(true);
  const scope = effectScope();
  try {
    const state = makeUnreadState({
      employees: [{ id: "a", unread: 2, chatSession: "chat-a" }],
      selectedEmployee: "a",
    });

    let instanceInsideScope: any = "unset";
    let scopeInsideScope: any = null;
    const unread = scope.run(() => {
      instanceInsideScope = getCurrentInstance();
      scopeInsideScope = getCurrentScope();
      return useUnread(() => state, { incremental: true });
    })!;

    assert.equal(instanceInsideScope, null, "simulates Vapor where getCurrentInstance() is null");
    assert.ok(scopeInsideScope, "getCurrentScope() is active inside Vapor setup / effectScope");
    assert.equal(fakeDocument.listenerCount("visibilitychange"), 1, "visibilitychange registered without getCurrentInstance()");
    assert.equal(fakeWindow.listenerCount("pageshow"), 1);
    assert.equal(fakeWindow.listenerCount("focus"), 1);

    await flush();
    assert.deepEqual(state.calls, [], "must not mark read while tab starts hidden");
    assert.equal(state.employees.value[0].unread, 2);

    // Incoming message_end while hidden increments unread instead of marking read.
    unread.onEvent({ type: "message_end", session: "chat-a" });
    await flush();
    assert.deepEqual(state.calls, []);
    assert.equal(state.employees.value[0].unread, 3);

    // Tab becomes visible -> visibilitychange fires -> marks read and clears badge.
    fakeDocument.hidden = false;
    fakeDocument.dispatch("visibilitychange");
    await flush();
    assert.deepEqual(state.calls, ["POST /employees/a/chat/read"]);
    assert.equal(state.employees.value[0].unread, 0);

    // Hide tab again -> incoming message increments badge instead of silently marking read.
    state.calls.length = 0;
    fakeDocument.hidden = true;
    fakeDocument.dispatch("visibilitychange");
    await flush();
    unread.onEvent({ type: "message_end", session: "chat-a" });
    await flush();
    assert.deepEqual(state.calls, [], "hidden tab must not mark incoming messages read");
    assert.equal(state.employees.value[0].unread, 1);

    // Return via pageshow/focus -> marks read and clears badge.
    fakeDocument.hidden = false;
    fakeWindow.dispatch("pageshow");
    await flush();
    assert.deepEqual(state.calls, ["POST /employees/a/chat/read"]);
    assert.equal(state.employees.value[0].unread, 0);

    // Dispose scope -> removes all listeners cleanly.
    scope.stop();
    assert.equal(fakeDocument.listenerCount("visibilitychange"), 0, "visibilitychange removed on scope dispose");
    assert.equal(fakeWindow.listenerCount("pageshow"), 0, "pageshow removed on scope dispose");
    assert.equal(fakeWindow.listenerCount("focus"), 0, "focus removed on scope dispose");
  } finally {
    scope.stop();
    restore();
  }
});

test("useUnread rapid A -> B switch during in-flight POST marks both employees cleanly without dropping B", async () => {
  const scope = effectScope();
  try {
    const pending = new Map<string, ReturnType<typeof deferred>[]>();
    const state = makeUnreadState({
      employees: [
        { id: "a", unread: 2, chatSession: "chat-a" },
        { id: "b", unread: 3, chatSession: "chat-b" },
      ],
      selectedEmployee: "a",
      api: (path: string, method = "GET") => {
        state.calls.push(`${method} ${path}`);
        const d = deferred<any>();
        const list = pending.get(path) || [];
        list.push(d);
        pending.set(path, list);
        return d.promise;
      },
    });

    scope.run(() => useUnread(() => state, { incremental: true }))!;
    await flush();
    assert.deepEqual(state.calls, ["POST /employees/a/chat/read"]);
    assert.equal(state.employees.value[0].unread, 2, "not cleared before POST resolves");

    // Rapidly switch to B while A's POST is still in-flight.
    state.selectedEmployee.value = "b";
    state.employee.value = { chatSession: "chat-b" };
    await flush();
    assert.deepEqual(
      state.calls,
      ["POST /employees/a/chat/read", "POST /employees/b/chat/read"],
      "B's markEmployee must not be dropped by A's in-flight POST",
    );

    // Resolve both in-flight POSTs.
    pending.get("/employees/a/chat/read")![0].resolve({});
    pending.get("/employees/b/chat/read")![0].resolve({});
    await flush();
    assert.equal(state.employees.value[0].unread, 0, "A cleared once its POST succeeds");
    assert.equal(state.employees.value[1].unread, 0, "B cleared once its POST succeeds");
  } finally {
    scope.stop();
  }
});

test("useUnread does not wipe a new unread message on A when A's stale in-flight POST resolves after switching to B", async () => {
  const scope = effectScope();
  try {
    const pendingA: ReturnType<typeof deferred>[] = [];
    const state = makeUnreadState({
      employees: [
        { id: "a", unread: 1, chatSession: "chat-a" },
        { id: "b", unread: 0, chatSession: "chat-b" },
      ],
      selectedEmployee: "a",
      api: (path: string, method = "GET") => {
        state.calls.push(`${method} ${path}`);
        if (path === "/employees/a/chat/read") {
          const d = deferred<any>();
          pendingA.push(d);
          return d.promise;
        }
        return Promise.resolve({});
      },
    });

    const unread = scope.run(() => useUnread(() => state, { incremental: true }))!;
    await flush();
    assert.equal(pendingA.length, 1);

    // Switch away to B while A's POST is in-flight, then A receives a new reply.
    state.selectedEmployee.value = "b";
    state.employee.value = { chatSession: "chat-b" };
    await flush();
    unread.onEvent({ type: "message_end", session: "chat-a" });
    await flush();
    assert.ok(state.employees.value[0].unread > 0);

    // Stale POST for A now resolves: must NOT clobber A's newly arrived unread count.
    pendingA[0].resolve({});
    await flush();
    assert.ok(state.employees.value[0].unread > 0, "stale POST must not wipe unread arrived after leaving A");

    // Switching back to A sends a fresh POST and clears A's badge.
    state.selectedEmployee.value = "a";
    state.employee.value = { chatSession: "chat-a" };
    await flush();
    assert.equal(pendingA.length, 2);
    pendingA[1].resolve({});
    await flush();
    assert.equal(state.employees.value[0].unread, 0);
  } finally {
    scope.stop();
  }
});

test("useUnread mid-flight message_end triggers one coalesced follow-up POST to advance server read cursor", async () => {
  const scope = effectScope();
  try {
    const gates: ReturnType<typeof deferred>[] = [];
    const state = makeUnreadState({
      employees: [{ id: "a", unread: 1, chatSession: "chat-a" }],
      selectedEmployee: "a",
      api: (path: string, method = "GET") => {
        state.calls.push(`${method} ${path}`);
        const d = deferred<any>();
        gates.push(d);
        return d.promise;
      },
    });

    const unread = scope.run(() => useUnread(() => state, { incremental: true }))!;
    await flush();
    assert.equal(gates.length, 1, "initial open starts POST #1");

    // Multiple message_end events arrive while POST #1 is in-flight.
    unread.onEvent({ type: "message_end", session: "chat-a" });
    unread.onEvent({ type: "message_end", session: "chat-a" });
    await flush();
    assert.equal(gates.length, 1, "still waiting for POST #1 before sending follow-up");

    // Finish POST #1 -> exactly one coalesced follow-up POST #2 starts.
    gates[0].resolve({});
    await flush();
    assert.equal(gates.length, 2, "coalesced follow-up POST #2 fires after POST #1");
    assert.deepEqual(state.calls, ["POST /employees/a/chat/read", "POST /employees/a/chat/read"]);

    // Finish POST #2 -> no POST #3, unread is 0.
    gates[1].resolve({});
    await flush();
    assert.equal(gates.length, 2);
    assert.equal(state.employees.value[0].unread, 0);
  } finally {
    scope.stop();
  }
});

test("useUnread onEvent marks viewed employee read even if employee.value.chatSession is not hydrated yet", async () => {
  const scope = effectScope();
  try {
    const state = makeUnreadState({
      employees: [{ id: "a", unread: 0, chatSession: "chat-a" }],
      selectedEmployee: "a",
      employee: {},
    });
    const unread = scope.run(() => useUnread(() => state, { incremental: true }))!;
    await flush();
    assert.deepEqual(state.calls, []);

    unread.onEvent({ type: "message_end", session: "chat-a" });
    await flush();
    assert.deepEqual(state.calls, ["POST /employees/a/chat/read"]);
    assert.equal(state.employees.value[0].unread, 0);
  } finally {
    scope.stop();
  }
});

test("useUnread watches creatingEmployee toggle and marks read when leaving create-employee view", async () => {
  const scope = effectScope();
  try {
    const state = makeUnreadState({
      employees: [{ id: "a", unread: 2, chatSession: "chat-a" }],
      selectedEmployee: "a",
      creatingEmployee: true,
    });
    const unread = scope.run(() => useUnread(() => state, { incremental: true }))!;
    await flush();
    assert.deepEqual(state.calls, [], "must not mark read while on create-employee screen");
    assert.equal(state.employees.value[0].unread, 2);

    unread.onEvent({ type: "message_end", session: "chat-a" });
    await flush();
    assert.deepEqual(state.calls, []);
    assert.equal(state.employees.value[0].unread, 3);

    // Cancel create-employee -> returns to viewing employee A -> immediately marks read.
    state.creatingEmployee.value = false;
    await flush();
    assert.deepEqual(state.calls, ["POST /employees/a/chat/read"]);
    assert.equal(state.employees.value[0].unread, 0);
  } finally {
    scope.stop();
  }
});

test("useUnread retries markEmployee when employees list is replaced with a fresh row carrying identical unread > 0", async () => {
  const scope = effectScope();
  try {
    let attempt = 0;
    const state = makeUnreadState({
      employees: [{ id: "a", unread: 2, chatSession: "chat-a" }],
      selectedEmployee: "a",
      api: async (path: string, method = "GET") => {
        state.calls.push(`${method} ${path}`);
        attempt++;
        if (attempt === 1) throw Object.assign(Error("transient network error"), { network: true });
        return {};
      },
    });

    scope.run(() => useUnread(() => state, { incremental: true }))!;
    await flush();
    assert.equal(attempt, 1);
    assert.equal(state.employees.value[0].unread, 2, "failed POST leaves unread intact");

    // Simulate applyEmployeesData / loadEmployee replacing employees.value with a new object that still has unread: 2.
    state.employees.value = [shallowReactive({ id: "a", unread: 2, chatSession: "chat-a" })];
    await flush();
    assert.equal(attempt, 2, "replacing employees.value triggers retry even when numeric unread is unchanged");
    assert.equal(state.employees.value[0].unread, 0);
  } finally {
    scope.stop();
  }
});

test("useOutbox marks unmounted on scope dispose even when getCurrentInstance() is null (Vapor)", async () => {
  const scope = effectScope();
  const store = createOutboxStore();
  const gate = deferred<void>();
  let capturedCtx: any = null;
  let sendCalled = false;

  const outbox = scope.run(() => {
    assert.equal(getCurrentInstance(), null);
    assert.ok(getCurrentScope());
    return useOutbox({
      key: () => "emp:a",
      store,
      send: async (_msg: any, ctx: any) => {
        sendCalled = true;
        capturedCtx = ctx;
        await gate.promise;
        return { ok: true };
      },
    });
  })!;

  const pending = outbox.enqueue({ text: "hello" });
  await flush();
  assert.equal(sendCalled, true);
  assert.equal(capturedCtx.isCurrent(), true, "isCurrent() is true while mounted/active");

  scope.stop();
  assert.equal(capturedCtx.isCurrent(), false, "isCurrent() flips false after scope dispose (Vapor unmount)");

  gate.resolve();
  await pending;
});

test("useStickBottom unbinds scroll/wheel/touch listeners on scope dispose even when getCurrentInstance() is null (Vapor)", async () => {
  const scope = effectScope();
  const listeners = new Map<string, Set<Function>>();
  const el: any = {
    scrollTop: 500,
    scrollHeight: 1000,
    clientHeight: 500,
    addEventListener(type: string, fn: Function) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: Function) {
      listeners.get(type)?.delete(fn);
    },
  };
  const container = ref<any>(el);

  scope.run(() => {
    assert.equal(getCurrentInstance(), null);
    assert.ok(getCurrentScope());
    return useStickBottom(container);
  })!;

  for (const ev of ["scroll", "wheel", "touchstart", "touchmove"]) {
    assert.equal(listeners.get(ev)?.size, 1, `${ev} listener bound`);
  }

  scope.stop();
  for (const ev of ["scroll", "wheel", "touchstart", "touchmove"]) {
    assert.equal(listeners.get(ev)?.size, 0, `${ev} listener removed on scope dispose`);
  }
});

test("useAttachmentInput cancels in-flight upload on scope dispose even when getCurrentInstance() is null (Vapor)", async () => {
  const scope = effectScope();
  const gate = deferred<void>();
  let activeSignal: AbortSignal | null = null;

  const input = scope.run(() => {
    assert.equal(getCurrentInstance(), null);
    assert.ok(getCurrentScope());
    return useAttachmentInput(async (_files: any[], ctx: any) => {
      activeSignal = ctx.signal;
      await new Promise<void>((resolve, reject) => {
        ctx.signal.addEventListener("abort", () => reject(Object.assign(Error("aborted"), { name: "AbortError", aborted: true })), { once: true });
        void gate.promise.then(resolve);
      });
    });
  })!;

  const file = new File(["abc"], "test.txt", { type: "text/plain" });
  const run = input.addFiles([file]);
  await flush();
  assert.ok(activeSignal, "upload handler started");
  assert.equal((activeSignal as AbortSignal).aborted, false);

  scope.stop();
  assert.equal((activeSignal as AbortSignal).aborted, true, "in-flight upload aborted on scope dispose");
  await run;
  assert.equal(input.uploading.value, false);
});

test("useUnread markEmployee does not wedge markInFlight when app().api() throws synchronously", async () => {
  const scope = effectScope();
  try {
    let calls = 0;
    const state = makeUnreadState({
      employees: [{ id: "a", unread: 2, chatSession: "chat-a" }],
      selectedEmployee: "a",
      api: (path: string, method = "GET") => {
        state.calls.push(`${method} ${path}`);
        calls++;
        if (calls === 1) throw Error("sync api failure");
        return Promise.resolve({});
      },
    });

    const unread = scope.run(() => useUnread(() => state, { incremental: true }))!;
    await flush();
    assert.equal(calls, 1);
    assert.equal(state.employees.value[0].unread, 2, "sync throw leaves unread intact");

    // Subsequent markEmployee must run normally (not stuck returning the rejected promise forever).
    await unread.markEmployee("a");
    assert.equal(calls, 2);
    assert.equal(state.employees.value[0].unread, 0);
  } finally {
    scope.stop();
  }
});

test("useUnread onEvent ignores stale employee.value.chatSession when employee.value.id !== selectedEmployee", async () => {
  const scope = effectScope();
  try {
    // Simulates switching selectedEmployee to newly created/unlisted "b" while employee.value still holds "a".
    const state = makeUnreadState({
      employees: [{ id: "a", unread: 0, chatSession: "chat-a" }],
      selectedEmployee: "b",
      employee: { id: "a", chatSession: "chat-a" },
    });

    const unread = scope.run(() => useUnread(() => state, { incremental: true }))!;
    await flush();
    assert.deepEqual(state.calls, []);

    // message_end for A's session must increment A's unread and must NOT mark B read.
    unread.onEvent({ type: "message_end", session: "chat-a" });
    await flush();
    assert.deepEqual(state.calls, [], "must not POST /employees/b/chat/read for A's session");
    assert.equal(state.employees.value[0].unread, 1, "A receives its unread increment");
  } finally {
    scope.stop();
  }
});

test("useUnread viewing() tolerates missing creatingEmployee ref consistently", async () => {
  const scope = effectScope();
  try {
    const state = makeUnreadState({
      employees: [{ id: "a", unread: 1, chatSession: "chat-a" }],
      selectedEmployee: "a",
    });
    delete state.creatingEmployee;

    scope.run(() => useUnread(() => state, { incremental: true }))!;
    await flush();
    assert.deepEqual(state.calls, ["POST /employees/a/chat/read"]);
    assert.equal(state.employees.value[0].unread, 0);
  } finally {
    scope.stop();
  }
});

test("useUnread ignores unreadEligible=false events, deduplicates replayed messageSeq/seq, caps at 100, and resets on session clear", async () => {
  const scope = effectScope();
  try {
    const state = makeUnreadState({
      employees: [
        { id: "a", unread: 0, chatSession: "chat-a" },
        { id: "b", unread: 0, chatSession: "chat-b" },
      ],
      selectedEmployee: "a",
    });

    const unread = scope.run(() => useUnread(() => state, { incremental: true }))!;
    await flush();

    // Hidden tool-call / notice / progress message_end events on another employee must NOT inflate unread
    unread.onEvent({ type: "message_end", session: "chat-b", unreadEligible: false, messageSeq: 10, seq: 100 });
    unread.onEvent({ type: "message_end", session: "chat-b", unreadEligible: false, messageSeq: 11, seq: 101 });
    // Hidden message_end on currently viewed employee must NOT spam POST /chat/read
    unread.onEvent({ type: "message_end", session: "chat-a", unreadEligible: false, messageSeq: 5, seq: 102 });
    await flush();
    assert.equal(state.employees.value[1].unread, 0);
    assert.deepEqual(state.calls, []);

    // Visible final reply increments once; replayed duplicate messageSeq or seq does NOT double-count
    unread.onEvent({ type: "message_end", session: "chat-b", unreadEligible: true, messageSeq: 12, seq: 103 });
    unread.onEvent({ type: "message_end", session: "chat-b", unreadEligible: true, messageSeq: 12, seq: 103 });
    unread.onEvent({ type: "message_end", session: "chat-b", unreadEligible: true, messageSeq: 11, seq: 104 });
    await flush();
    assert.equal(state.employees.value[1].unread, 1);

    // Resetting session allows new messages starting from seq=1 again
    unread.resetSession("chat-b");
    unread.onEvent({ type: "message_end", session: "chat-b", unreadEligible: true, messageSeq: 1, seq: 105 });
    await flush();
    assert.equal(state.employees.value[1].unread, 2);

    // Local increments stop at UNREAD_MAX = 100
    for (let i = 2; i <= 150; i++) {
      unread.onEvent({ type: "message_end", session: "chat-b", unreadEligible: true, messageSeq: i, seq: 200 + i });
    }
    assert.equal(state.employees.value[1].unread, 100);

    // groupRead accepts optional remaining unread count (for scoped topic/bot reads)
    state.groups.value = [shallowReactive({ id: "g1", unread: 5 })];
    unread.groupRead("g1", 2);
    assert.equal(state.groups.value[0].unread, 2);
    unread.groupRead("g1");
    assert.equal(state.groups.value[0].unread, 0);
  } finally {
    scope.stop();
  }
});

test("confirmed read markers wait for the visible body and never clear a newer unread on a slow POST", async () => {
  const requests: any[] = [];
  const first = deferred();
  const state = makeUnreadState({ api: async (_path, _method, body) => {
    requests.push(body);
    return requests.length === 1 ? first.promise : { seq: body.through };
  } });
  const scope = effectScope();
  const unread = scope.run(() => useUnread(() => state, { incremental: true, confirmRead: true }))!;
  try {
    unread.onEvent({ type: "message_end", session: "chat-a", messageSeq: 5 });
    await flush();
    assert.equal(requests.length, 0);
    unread.received("a", "chat-a", 5);
    unread.onEvent({ type: "message_end", session: "chat-a", messageSeq: 6 });
    first.resolve({ seq: 5 });
    await flush();
    assert(state.employees.value[0].unread > 0);
    unread.received("a", "chat-a", 6);
    await flush();
    assert.deepEqual(requests, [{ session: "chat-a", through: 5 }, { session: "chat-a", through: 6 }]);
    assert.equal(state.employees.value[0].unread, 0);
  } finally { scope.stop(); }
});

test("a late sidebar snapshot can fill a sequence gap without resurrecting read messages", () => {
  const afterGap = { lastSeq: 1, readSeq: 3, unread: 0, lastText: "one" };
  const late = { lastSeq: 3, readSeq: 1, unread: 2, lastText: "three" };
  assert.deepEqual(mergeChatSnapshot(afterGap, late), { ...late, readSeq: 3, unread: 0 });
  const live = { lastSeq: 4, readSeq: 3, unread: 1, lastText: "four", lastAt: 4000 };
  assert.deepEqual(mergeChatSnapshot(live, late), live);
  const reset = { ...late, chatSession: "new" };
  assert.equal(mergeChatSnapshot({ ...live, chatSession: "old" }, reset), reset);
});

test("confirmed read clears selected bot badge using server unread=0 even when trailing non-unread rows make lastSeq > readSeq, and clears stale badges when readSeq >= seq", async () => {
  const requests: any[] = [];
  const state = makeUnreadState({
    employees: [{ id: "a", unread: 1, chatSession: "chat-a", lastSeq: 12, readSeq: 9 } as any],
    selectedEmployee: "a",
    api: async (_path, _method, body) => {
      requests.push(body);
      return { seq: body.through, unread: 0 };
    },
  });
  const scope = effectScope();
  const unread = scope.run(() => useUnread(() => state, { incremental: true, confirmRead: true }))!;
  try {
    // Message 10 was the visible unread reply; seq 11-12 are trailing tool/progress rows (server unread=0).
    unread.received("a", "chat-a", 10);
    await flush();
    assert.deepEqual(requests, [{ session: "chat-a", through: 10 }]);
    assert.equal(state.employees.value[0].readSeq, 10);
    assert.equal(state.employees.value[0].unread, 0, "server unread=0 clears badge even when lastSeq (12) > readSeq (10)");

    // Stale unread > 0 while readSeq already covers seq & lastSeq must clear without switching bots.
    state.employees.value[0].lastSeq = 10;
    state.employees.value[0].readSeq = 10;
    state.employees.value[0].unread = 1;
    unread.received("a", "chat-a", 10);
    await flush();
    assert.equal(state.employees.value[0].unread, 0, "stale unread clears immediately when readSeq >= lastSeq");
  } finally {
    scope.stop();
  }
});

test("groupRead clears badge when trailing non-unread notices advance lastSeq past through, but preserves newer SSE unreadDelta", async () => {
  const state = makeUnreadState();
  state.groups.value = [
    shallowReactive({ id: "g1", lastSeq: 12, readSeq: 9, unread: 1, lastUnreadSeq: 10 }),
    shallowReactive({ id: "g2", lastSeq: 12, readSeq: 9, unread: 2, lastUnreadSeq: 12 }),
  ];
  const scope = effectScope();
  const unread = scope.run(() => useUnread(() => state, { incremental: true, confirmRead: true }))!;
  try {
    unread.groupRead("g1", 0, 10);
    assert.equal(state.groups.value[0].readSeq, 10);
    assert.equal(state.groups.value[0].unread, 0, "non-unread rows at seq 11-12 must not block clearing g1 badge");

    unread.groupRead("g2", 0, 10);
    assert.equal(state.groups.value[1].readSeq, 10);
    assert.equal(state.groups.value[1].unread, 2, "newer SSE unread at seq 12 must not be wiped by stale read(through=10)");
  } finally {
    scope.stop();
  }
});

test("keep-alive BOT and Group views reconcile unread badges without requiring a sidebar switch", async () => {
  const [appSrc, empSrc, groupSrc, routeSrc] = await Promise.all([
    readFile("web/src/App.vue", "utf8"),
    readFile("web/src/EmployeeChat.vue", "utf8"),
    readFile("web/src/GroupChat.vue", "utf8"),
    readFile("server/routes/api/[...path].ts", "utf8"),
  ]);
  assert.match(appSrc, /const targetOpen = !!selectedGroup\.value && \(!targetGroup \|\| targetGroup === selectedGroup\.value\);/);
  assert.match(appSrc, /if \(targetOpen\) groupMessageEvent\.value = event;/);
  assert.match(appSrc, /g\.lastUnreadSeq = Math\.max\(g\.lastUnreadSeq \|\| 0, seq\);/);
  assert.match(appSrc, /:summary="selectedEmployeeSummary"/);
  assert.match(empSrc, /function confirmedTailSeq\(\)/);
  assert.match(empSrc, /props\.summary\?\.lastSeq \|\| 0, props\.summary\?\.unread \|\| 0/);
  assert.match(groupSrc, /function markRead\(force = false\)/);
  assert.match(groupSrc, /props\.groupSummary\?\.lastSeq \|\| 0, props\.groupSummary\?\.unread \|\| 0/);
  assert.match(routeSrc, /const seq = profile\.chatSession \? await store\.markRead\(user\.id, profile\.chatSession, a\.through\) : 0;\s*const unread = profile\.chatSession && a\.through !== undefined/);
});
