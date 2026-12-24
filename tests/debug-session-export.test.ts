import { liveRead } from "../web/src/live-read.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import vm from "node:vm";
import { computed, ref } from "vue";
import { phaseIndex } from "../web/src/agent-phases.js";
import { Store } from "../server/core/store";
import { createSessionExportStream, PhaseIndexTracker } from "../server/core/session-export";

const source = readFileSync("web/src/EmployeeSessionView.vue", "utf8");
const appSource = readFileSync("web/src/App.vue", "utf8");

function mount(
  api: (path: string) => Promise<any>,
  options: {
    debug?: boolean;
    admin?: boolean;
    failure?: "" | "click" | "network";
    headStatus?: number;
    onFetch?: (url: string, init: any) => Promise<any>;
  } = {},
) {
  const { debug = true, admin = false, failure = "", headStatus = 200, onFetch } = options;
  const props = { api, debug, admin, sessionId: "session-fixture", revision: 0 };
  const links: any[] = [];
  const fetches: { url: string; init: any }[] = [];
  const state = vm.runInNewContext(
    source.slice(source.indexOf("const props ="), source.indexOf("</script>")) +
      "\n({ refresh, loadOlder, exportSession, record, messages, hasMore, raw, busy, exporting, error })",
    {
      ref, liveRead,
      computed,
      CHAT_PAGE_SIZE: 60,
      mergeMessages: (a: any[], b: any[]) => [...a, ...b],
      nextTick: async () => {},
      encodeURIComponent,
      defineProps: () => props,
      defineEmits: () => () => {},
      watch: () => {},
      onBeforeUnmount: () => {},
      fetch: async (url: string, init: any) => {
        fetches.push({ url, init });
        if (onFetch) return await onFetch(url, init);
        if (failure === "network") throw Error("network down");
        return {
          ok: headStatus >= 200 && headStatus < 300,
          status: headStatus,
          statusText: headStatus === 403 ? "Forbidden" : headStatus === 404 ? "Not Found" : "OK",
        };
      },
      document: {
        createElement: (tag: string) => {
          assert.equal(tag, "a");
          const link = {
            href: "",
            download: "",
            attached: false,
            clicked: false,
            removed: false,
            click() {
              if (failure === "click") throw Error("download blocked");
              this.clicked = true;
            },
            remove() {
              this.removed = true;
              this.attached = false;
            },
          };
          links.push(link);
          return link;
        },
        body: {
          append: (link: any) => {
            link.attached = true;
          },
        },
      },
    },
  );
  return { ...state, props, links, fetches };
}

const fixture = () => ({
  session: {
    scenes: { lightweight: ["provider/model"], coding: ["provider/model"], computer: ["provider/model"] },
    id: "session-fixture",
    title: "调试 / 会话",
    employeeId: "employee-fixture",
    taskId: "task-fixture",
    cwd: "D:/work",
    model: "provider/model",
    scene: "computer",
  },
  messages: [
    ...Array.from({ length: 120 }, (_, i) => ({ seq: i + 1, role: i % 2 ? "assistant" : "user", text: "消息 " + i })),
    {
      seq: 121,
      role: "assistant",
      text: "原始输入",
      displayText: "整理视图",
      thinking: "思考过程",
      calls: [{ id: "call-fixture", name: "read", arguments: { path: "D:/work/file" } }],
      usage: { input: 100, output: 20 },
    },
    {
      seq: 122,
      role: "tool",
      callId: "call-fixture",
      name: "read",
      error: true,
      text: "原始错误",
      images: [{ mime: "image/png", blobId: "blob-fixture" }],
    },
  ],
  folds: [{ id: "fold-fixture", summary: "折叠摘要", start: 1, end: 2 }],
  context: { mode: "acp", tokens: 1234 },
  running: true,
  canWrite: false,
});

async function readStreamToBuffer(stream: NodeJS.ReadableStream): Promise<{ buffer: Buffer; firstChunkMs: number }> {
  const started = Date.now();
  let firstChunkMs = -1;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    if (firstChunkMs < 0) firstChunkMs = Date.now() - started;
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return { buffer: Buffer.concat(chunks), firstChunkMs };
}

test("frontend export uses native streaming download endpoint without props.api or Blob buffering", async () => {
  const payload = fixture(), paths: string[] = [];
  const state = mount(async (path) => {
    paths.push(path);
    return { ...payload, messages: payload.messages.slice(-60), hasMore: true };
  });
  await state.refresh();
  assert.equal(state.messages.value.length, 60);
  await state.exportSession();
  assert.deepEqual(paths, ["/debug/sessions/session-fixture?limit=60"], "export must not invoke 30s-bounded props.api");
  assert.equal(state.fetches.length, 1);
  assert.equal(state.fetches[0].url, "/api/debug/sessions/session-fixture/export?check=1");
  assert.equal(state.fetches[0].init.method, "GET");
  assert.equal(state.fetches[0].init.credentials, "same-origin");
  assert.equal(state.links.length, 1);
  assert.equal(state.links[0].href, "/api/debug/sessions/session-fixture/export");
  assert.equal(state.links[0].download, "vega-session-session-fixture.json");
  assert.equal(state.links[0].clicked, true);
  assert.equal(state.links[0].removed, true);
  assert.equal(state.exporting.value, false);
  assert.equal(state.messages.value.length, 60, "export does not alter displayed messages");
});

test("expert diagnostics explicitly use their own preflight, attachment and download name", async () => {
  const state = mount(async () => fixture());
  await state.refresh();
  await state.exportSession("experts");
  assert.equal(state.fetches[0].url, "/api/debug/sessions/session-fixture/export?diagnostics=1&check=1");
  assert.equal(state.links[0].href, "/api/debug/sessions/session-fixture/export?diagnostics=1");
  assert.equal(state.links[0].download, "vega-experts-session-fixture.json");
  assert.equal(state.links[0].clicked, true);
  assert.match(source, /aria-label="导出专家诊断（JSON）"/);
});

test("frontend export state is isolated from refresh busy state during live SSE updates", async () => {
  const payload = fixture();
  let releaseHead!: () => void;
  const headPending = new Promise<void>((resolve) => { releaseHead = resolve; });
  const state = mount(
    async () => ({ ...payload, messages: payload.messages.slice(-60), hasMore: true }),
    {
      onFetch: async () => {
        await headPending;
        return { ok: true, status: 200, statusText: "OK" };
      },
    },
  );
  await state.refresh();
  // Start exporting while running session receives SSE revision refresh.
  const exportTask = state.exportSession();
  assert.equal(state.exporting.value, true);
  assert.equal(state.busy.value, false);
  await state.refresh();
  assert.equal(state.busy.value, false);
  assert.equal(state.exporting.value, true, "refresh completion must not clear exporting flag");
  releaseHead();
  await exportTask;
  assert.equal(state.exporting.value, false);
  assert.equal(state.links[0].clicked, true);
});

test("export is admin/debug-only, disabled until loaded, and reports HTTP/click/network errors cleanly", async () => {
  const state = mount(async () => fixture());
  await state.exportSession();
  assert.equal(state.links.length, 0);
  await state.refresh();
  state.props.debug = false;
  state.props.admin = false;
  await state.exportSession();
  assert.equal(state.links.length, 0);
  assert.match(source, /<button v-if="debug \|\| admin"[^>]*:disabled="exporting \|\| !record"[^>]*aria-label="导出会话（JSON）"[^>]*@click="exportSession"/);
  assert.match(source, /<template v-if="debug \|\| admin">导出该会话截至导出时的全部原始消息、阶段索引、工具参数与本地路径，分享前请脱敏；图片仅保留引用。<\/template>/);
  assert.match(appSource, /<EmployeeSessionView[^>]*:admin="isAdmin"/);

  for (const [label, opts, expected] of [
    ["403", { headStatus: 403 }, /需要管理员权限/],
    ["404", { headStatus: 404 }, /未找到该会话记录/],
    ["network", { failure: "network" as const }, /network down/],
    ["click", { failure: "click" as const }, /download blocked/],
  ] as const) {
    const s = mount(async () => fixture(), opts);
    await s.refresh();
    await s.exportSession();
    assert.match(s.error.value, expected, `error case ${label}`);
    assert.equal(s.exporting.value, false);
    if (s.links.length) assert.equal(s.links[0].removed, true);
  }
});

test("switching to a session that fails to load cannot export the previous session", async () => {
  let fail = false;
  const state = mount(async () => {
    if (fail) throw Error("not found");
    return fixture();
  });
  await state.refresh();
  state.props.sessionId = "other-session";
  fail = true;
  await state.refresh();
  await state.exportSession();
  assert.equal(state.record.value, null);
  assert.equal(state.links.length, 0);
  assert.equal(state.error.value, "not found");
});

test("PhaseIndexTracker matches web phaseIndex() across modern, parallel, and legacy phase transcripts", () => {
  const messages: any[] = [
    { seq: 1, role: "user", text: "audit" },
    {
      seq: 2,
      role: "assistant",
      calls: [
        { id: "c1", name: "code_agent", arguments: { task: "run tests" } },
        { id: "b1", name: "browser_agent", arguments: { task: "check pricing" } },
      ],
    },
    {
      seq: 3,
      role: "tool",
      agentPhase: { seq: 2, name: "code_agent", callId: "c1" },
      name: "code_agent",
      callId: "c1",
      text: JSON.stringify({ executor: "codex", phaseSession: "phase-c1", result: "all green" }),
    },
    {
      seq: 4,
      role: "tool",
      agentPhase: { seq: 2, name: "browser_agent", callId: "b1" },
      name: "browser_agent",
      callId: "b1",
      text: JSON.stringify({
        status: "blocked",
        executor: "model/p/vision",
        phaseSession: "phase-b1",
        evidence: { visitedUrls: [{ url: "https://example.test" }] },
      }),
    },
    { seq: 5, role: "assistant", calls: [{ id: "leg1", name: "code_agent", arguments: { task: "legacy" } }] },
    { seq: 6, role: "tool", name: "code_agent", callId: "leg1", text: JSON.stringify({ scene: "coding" }) },
    { seq: 7, role: "assistant", toolScene: "coding", text: "working" },
    { seq: 8, role: "assistant", text: "final answer" },
    { seq: 9, role: "user", text: "[Runtime: scene result is completed data, ok]" },
  ];

  const tracker = new PhaseIndexTracker();
  for (const m of messages) tracker.push(m, m.seq);
  assert.deepEqual(tracker.finish(), phaseIndex(messages));
});

test("PhaseIndexTracker and phaseIndex() share exact parity for paused_for_lock, legacy queued, resumedBySeq, checkpointed, and budgetStats", () => {
  const messages: any[] = [
    { seq: 1, role: "user", text: "run phases" },
    { seq: 2, role: "assistant", calls: [{ id: "p1", name: "code_agent", arguments: { task: "edit a.ts" } }] },
    {
      seq: 3,
      role: "tool",
      agentPhase: { seq: 2, name: "code_agent" },
      name: "code_agent",
      callId: "p1",
      text: JSON.stringify({
        status: "paused_for_lock",
        executor: "model/p/code",
        phaseSession: "stage-lock-1",
        verificationStatus: "unverified",
        unmetChecks: ["no_check_command_after_edit"],
      }),
    },
    { seq: 4, role: "assistant", calls: [{ id: "p2", name: "code_agent", arguments: { task: "resume edit a.ts", resumePhase: "stage-lock-1" } }] },
    {
      seq: 5,
      role: "tool",
      agentPhase: { seq: 4, name: "code_agent" },
      name: "code_agent",
      callId: "p2",
      text: JSON.stringify({
        status: "completed",
        executor: "model/p/code",
        phaseSession: "stage-lock-1",
        checkpointed: true,
        checkpointTrigger: "tokens",
        budgetStats: { elapsedMs: 600_000, effectiveTokens: 1_550_000, rawTotalTokens: 6_200_000, extensionsUsed: 1 },
        verificationStatus: "unverified",
        unmetChecks: ["phase_checkpointed"],
        result: "checkpointed progress",
      }),
    },
    { seq: 6, role: "assistant", calls: [{ id: "q1", name: "code_agent", arguments: { task: "legacy queued" } }] },
    {
      seq: 7,
      role: "tool",
      agentPhase: { seq: 6, name: "code_agent" },
      name: "code_agent",
      callId: "q1",
      error: true,
      text: JSON.stringify({ status: "queued", executor: "model/p/code", phaseSession: "stage-legacy-q" }),
    },
    // In-flight resume referencing legacy queued phaseSession via call.arguments.resumePhase (no tool receipt yet)
    { seq: 8, role: "assistant", calls: [{ id: "q2", name: "code_agent", arguments: { task: "resume queued", resumePhase: "stage-legacy-q" } }] },
  ];

  const tracker = new PhaseIndexTracker();
  for (const m of messages) tracker.push(m, m.seq);
  const exported = tracker.finish();
  const web = phaseIndex(messages);
  assert.deepEqual(exported, web);

  assert.equal(exported[0].status, "paused_for_lock");
  assert.equal(exported[0].resumedBySeq, 4);
  assert.equal(exported[0].verificationStatus, undefined);
  assert.equal(exported[0].unmetChecks, undefined);

  assert.equal(exported[1].status, "returned");
  assert.equal(exported[1].checkpointed, true);
  assert.equal(exported[1].checkpointTrigger, "tokens");
  assert.deepEqual(exported[1].budgetStats, {
    elapsedMs: 600_000,
    effectiveTokens: 1_550_000,
    rawTotalTokens: 6_200_000,
    extensionsUsed: 1,
  });
  assert.deepEqual(exported[1].unmetChecks, ["phase_checkpointed"]);

  assert.equal(exported[2].status, "queued");
  assert.equal(exported[2].resumedBySeq, 8);
  assert.equal(exported[3].status, "unconfirmed");
});

test("server streaming export emits complete compatible JSON with child phaseTranscripts, gzip, and sub-second TTFB", async (t) => {
  const store = await Store.open(":memory:");
  t.after(async () => await store.close());
  const main = await store.newSession({ cwd: process.cwd(), title: "Main Session", employeeId: "emp-1", taskId: "task-1" });
  const child = await store.newSession({
    cwd: process.cwd(),
    title: "Browser Phase",
    stageSource: main.id,
    phaseParent: main.id,
    phaseRole: "browser_agent",
    phaseSeq: 1,
  });

  await store.append(main.id, { role: "user", text: "verify prototype" });
  await store.append(main.id, {
    role: "assistant",
    calls: [{ id: "b1", name: "browser_agent", arguments: { task: "open tapd" } }],
  });
  await store.append(main.id, {
    role: "tool",
    agentPhase: { seq: 2, name: "browser_agent" },
    name: "browser_agent",
    callId: "b1",
    text: JSON.stringify({ status: "completed", executor: "model/p/vision", phaseSession: child.id, result: "done" }),
  });
  await store.append(child.id, { role: "user", text: "open tapd" });
  await store.append(child.id, { role: "assistant", text: "done" });
  await store.run("INSERT INTO folds VALUES(?,?,?)", main.id, "f1", JSON.stringify({ id: "f1", summary: "fold", start: 1, end: 2 }));

  // Wrap store.all to simulate slow paginated message cursor queries and confirm sub-second TTFB.
  const origAll = store.all.bind(store);
  const delayedStore = Object.create(store, {
    all: {
      value: async (sql: string, ...params: unknown[]) => {
        if (sql.includes("FROM messages WHERE session=? AND seq>?")) {
          await new Promise((r) => setTimeout(r, 80));
        }
        return origAll(sql, ...params);
      },
    },
  });

  const engine: any = {
    store: delayedStore,
    active: new Set([main.id]),
    config: async () => ({ contextMode: "auto" }),
  };

  // Plain streaming export: header flushes immediately before delayed message batches finish.
  const plain = createSessionExportStream(engine, main, { canWrite: false, gzip: false, batchSize: 1 });
  const plainOut = await readStreamToBuffer(plain.stream);
  assert.ok(plainOut.firstChunkMs < 50, `TTFB should be immediate (<50ms), got ${plainOut.firstChunkMs}ms`);
  const exported = JSON.parse(plainOut.buffer.toString("utf8"));
  assert.ok(Number.isFinite(Date.parse(exported.exportedAt)));
  assert.equal(exported.session.id, main.id);
  assert.equal(exported.running, true);
  assert.equal(exported.canWrite, false);
  assert.equal(exported.messages.length, 3);
  assert.equal(exported.agentPhases.length, 1);
  assert.equal(exported.agentPhases[0].phaseSession, child.id);
  assert.deepEqual(exported.agentPhases[0].messageSeqs, [2, 3]);
  assert.equal(exported.phaseTranscripts[child.id].length, 2);
  assert.equal(exported.folds.length, 1);
  assert.ok(exported.context && typeof exported.context === "object");

  // Gzip streaming export produces identical JSON.
  const gz = createSessionExportStream(engine, main, { canWrite: false, gzip: true, batchSize: 2 });
  const gzOut = await readStreamToBuffer(gz.stream);
  const inflated = JSON.parse(gunzipSync(gzOut.buffer).toString("utf8"));
  delete exported.exportedAt;
  delete inflated.exportedAt;
  assert.deepEqual(inflated, exported);
});

test("streaming export handles large >50MiB sessions in batches without OOM and skips heavy context rescan", async (t) => {
  const store = await Store.open(":memory:");
  t.after(async () => await store.close());
  const main = await store.newSession({ cwd: process.cwd(), title: "Huge Session", employeeId: "emp-1", taskId: "task-big" });
  const child = await store.newSession({
    cwd: process.cwd(),
    title: "Code Phase",
    stageSource: main.id,
    phaseParent: main.id,
    phaseRole: "code_agent",
    phaseSeq: 1,
  });

  // 42 MiB in main + 12 MiB in child = >54 MiB total raw JSON.
  const bigChunk = "A".repeat(1 << 20); // 1 MiB
  for (let i = 0; i < 42; i++) {
    await store.append(main.id, { role: "tool", name: "bash", text: `${i}:${bigChunk}` });
  }
  for (let i = 0; i < 12; i++) {
    await store.append(child.id, { role: "tool", name: "read", text: `c${i}:${bigChunk}` });
  }

  const engine: any = {
    store,
    active: new Set(),
    config: async () => ({ contextMode: "auto" }),
  };

  const { stream } = createSessionExportStream(engine, main, {
    canWrite: false,
    gzip: true,
    batchSize: 5,
    contextMaxMessages: 10,
  });
  const { buffer, firstChunkMs } = await readStreamToBuffer(stream);
  assert.ok(firstChunkMs < 500, `large export TTFB must be <500ms, got ${firstChunkMs}ms`);
  const jsonText = gunzipSync(buffer).toString("utf8");
  assert.ok(Buffer.byteLength(jsonText) > 50 << 20, "raw JSON must exceed 50 MiB");
  const parsed = JSON.parse(jsonText);
  assert.equal(parsed.messages.length, 42);
  assert.equal(parsed.phaseTranscripts[child.id].length, 12);
  assert.equal(parsed.context.skipped, true);
  assert.equal(parsed.context.messageCount, 42);
});
