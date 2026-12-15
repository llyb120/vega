import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mutate } from "../server/core/tools";
import { Tools } from "../server/core/tools";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Vault } from "../server/core/vault";
import { textMultiSlice } from "../server/core/file-read";
import { runGlob, runGrep, extractOutline } from "../server/core/code-search";
import {
  formatPolarisText,
  MAX_ASSEMBLED_BYTES,
  parseExactDefinitionName,
  parsePolarisStep,
  POLARIS_DISABLED_NOTE,
  POLARIS_ENABLED_NOTE,
  polarisLowThinkingModel,
  polarisThinkingOffModel,
  rejectsLowEffort,
  rejectsThinkingOff,
  resetPolarisThinkingCache,
  runPolaris,
  samePolarisModel,
  sanitizeJsonObject,
  truncateBriefOnBoundary,
} from "../server/core/polaris";
import { compactBrowserResult, governToolText } from "../server/core/history";
import { sessionFrozenToolRules } from "../server/core/prompt";
import { Context, formatContextToolText } from "../server/core/context";
import { RepetitionGuard } from "../server/core/provider";
import { completeBashJob, createBashJob, resetBashJobs, takeFinishedBashAll } from "../server/core/bash-jobs";
import { buildCodeCheckpointLedger, extractPhaseEvidence, specialistSystemPrompt } from "../server/core/agent-phase";
import { CODING_RULES, EMPLOYEE_MEMORY_RULES } from "../server/core/prompt";
import { timelineOf, processLiveLines, toolKind, toolCaption, groupToolSteps } from "../web/src/conversation.js";

test("edit preserves BOM and CRLF, supports fuzzy matching without altering untouched lines, and returns unified context diff", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-edit-parity-"));
  try {
    // 1. BOM + CRLF preserved when model sends LF oldText/newText
    const crlfFile = join(dir, "crlf.txt");
    await writeFile(crlfFile, "\ufeffline1\r\nhello\r\nworld\r\ntail\r\n", "utf8");
    const res1 = await mutate(dir, "edit", {
      path: crlfFile,
      edits: [{ oldText: "hello\nworld", newText: "hola\nmundo" }],
    });
    const raw1 = await readFile(crlfFile, "utf8");
    assert.equal(raw1, "\ufeffline1\r\nhola\r\nmundo\r\ntail\r\n");
    assert.match(res1.message || "", /Successfully replaced 1 block/);
    assert.equal(res1.firstChangedLine, 2);
    assert.match(res1.diff || "", /-2 hello/);
    assert.match(res1.diff || "", /\+2 hola/);
    assert.match(res1.diff || "", / 1 line1/);

    // 2. Fuzzy match (smart quotes + trailing spaces) preserves untouched lines verbatim
    const fuzzyFile = join(dir, "fuzzy.txt");
    await writeFile(fuzzyFile, "keep   \nquote(“old”);   \ntail\n", "utf8");
    const res2 = await mutate(dir, "edit", {
      path: fuzzyFile,
      edits: [{ oldText: 'quote("old");', newText: 'quote("new");' }],
    });
    assert.equal(res2.fuzzyMatched, true);
    assert.equal(await readFile(fuzzyFile, "utf8"), 'keep   \nquote("new");\ntail\n');

    // 3. Not-found error reports bigram Dice closest line with > marker and does not modify disk
    const cssFile = join(dir, "a.css");
    await writeFile(cssFile, ".a { color: red; }\n.b { color: blue; }\n.c { color: green; }\n", "utf8");
    await assert.rejects(
      () => mutate(dir, "edit", { path: cssFile, edits: [{ oldText: ".b { color: blu; }", newText: ".b { color: navy; }" }] }),
      (err: any) => {
        assert.match(err.message, /Closest existing match is line 2/);
        assert.match(err.message, /> 2 \| \.b \{ color: blue; \}/);
        assert.match(err.message, /do not re-read the whole file/);
        return true;
      },
    );
    assert.match(await readFile(cssFile, "utf8"), /color: blue/);

    // 4. Duplicate error lists all starting line numbers
    const dupFile = join(dir, "dup.txt");
    await writeFile(dupFile, "x\nsame\ny\nsame\n", "utf8");
    await assert.rejects(
      () => mutate(dir, "edit", { path: dupFile, edits: [{ oldText: "same", newText: "z" }] }),
      /Found 2 occurrences.*starting at lines: 2, 4/,
    );

    // 5. Overlap error identifies exact edit indices
    const ovFile = join(dir, "ov.txt");
    await writeFile(ovFile, "alpha\nbeta\ngamma\n", "utf8");
    await assert.rejects(
      () =>
        mutate(dir, "edit", {
          path: ovFile,
          edits: [
            { oldText: "alpha\nbeta", newText: "first" },
            { oldText: "beta\ngamma", newText: "second" },
          ],
        }),
      /edits\[0\] and edits\[1\] overlap/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("glob, grep, and multi-range read enforce absolute paths, ignore noise dirs, and handle 0-match cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-search-"));
  try {
    await mkdir(join(dir, "src"), { recursive: true });
    await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
    const appPath = join(dir, "src", "app.ts");
    const utilPath = join(dir, "src", "util.ts");
    await writeFile(
      appPath,
      Array.from({ length: 40 }, (_, i) =>
        i === 4
          ? "export function computeTotal(a: number, b: number) {"
          : i === 5
            ? "  return helperCall(a + b);"
            : i === 29
              ? "export const TARGET_KEY = 'hello(world)';"
              : `// filler line ${i + 1}`,
      ).join("\n"),
      "utf8",
    );
    await writeFile(utilPath, "export function helperCall(n: number) { return n * 2; }\n", "utf8");
    await writeFile(join(dir, "node_modules", "pkg", "ignored.ts"), "export function computeTotal() {}\n", "utf8");

    const signal = new AbortController().signal;

    // Strictly reject relative paths
    await assert.rejects(() => runGlob({ cwd: dir, path: "src", signal }), /绝对路径/);
    await assert.rejects(() => runGrep({ cwd: dir, path: "src", pattern: "computeTotal", signal }), /绝对路径/);

    // glob skips node_modules and returns absolute paths
    const globbed = await runGlob({ cwd: dir, path: dir, pattern: "**/*.ts", signal });
    assert.deepEqual(globbed.files.sort(), [appPath, utilPath].sort());

    // grep literal match handles regex metacharacters like `hello(world)` safely and returns context
    const literal = await runGrep({ cwd: dir, path: dir, pattern: "hello(world)", context: 1, signal });
    assert.equal(literal.total, 1);
    assert.equal(literal.matches[0].path, appPath);
    assert.equal(literal.matches[0].line, 30);
    assert.equal(literal.matches[0].before?.length, 1);
    assert.equal(literal.matches[0].after?.length, 1);

    // grep 0-match returns empty list without throwing
    const empty = await runGrep({ cwd: dir, path: dir, pattern: "NON_EXISTENT_SYMBOL_XYZ", signal });
    assert.equal(empty.total, 0);
    assert.deepEqual(empty.matches, []);

    // extractOutline finds TS functions and exported consts
    const outline = extractOutline(await readFile(appPath, "utf8"), appPath);
    assert(outline.some((o) => o.name === "computeTotal" && o.line === 5));
    assert(outline.some((o) => o.name === "TARGET_KEY" && o.line === 30));

    // multi-range read slices non-contiguous line ranges in one call
    const multi = textMultiSlice(await readFile(appPath, "utf8"), [
      { offset: 5, limit: 2 },
      { offset: 30, limit: 1 },
    ]);
    assert.match(multi.text, /--- lines 5-6 ---/);
    assert.match(multi.text, /5\|export function computeTotal/);
    assert.match(multi.text, /--- lines 30-30 ---/);
    assert.match(multi.text, /30\|export const TARGET_KEY/);
    assert.equal(multi.slices.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("polaris runs multi-turn parallel exploration and assembles disk-verified source with absolute paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-polaris-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  let calls = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    calls++;
    const payload =
      calls === 1
        ? JSON.stringify({
            grep: [{ q: "calculateScore" }],
            outline: ["src/score.ts"],
            done: false,
          })
        : JSON.stringify({
            select: [{ file: "src/score.ts", symbols: ["calculateScore"] }],
            brief: "Found calculateScore in src/score.ts",
            done: true,
          });
    res.setHeader("Content-Type", "text/event-stream");
    res.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: payload }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    await mkdir(join(dir, "src"), { recursive: true });
    const scoreFile = join(dir, "src", "score.ts");
    await writeFile(
      scoreFile,
      [
        "export const FACTOR = 3;",
        "",
        "export function calculateScore(x: number) {",
        "  return x * FACTOR + 1;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    const cfg: any = {
      scenes: { lightweight: ["fixture/light"], coding: ["fixture/coder"] },
      provider: {
        fixture: {
          api: "openai-completions",
          baseURL: url,
          models: {
            light: { limit: { context: 128000, output: 4096 }, modalities: { input: ["text"] } },
            coder: { limit: { context: 128000, output: 4096 }, modalities: { input: ["text"] } },
          },
        },
      },
    };
    await store.put("config", cfg);
    const session = await store.newSession({ cwd: dir, scene: "coding", model: "fixture/coder" });
    const tools = await Tools.create(engine, session, cfg, new AbortController().signal, () => {});
    const model = await engine.catalog.resolve(cfg, "fixture/coder");

    // Polaris strictly requires absolute root
    await assert.rejects(
      () => tools.execute({ id: "p0", name: "polaris", arguments: { root: "src", task: "find calculateScore" } }, model),
      /绝对路径/,
    );

    const out = await tools.execute(
      { id: "p1", name: "polaris", arguments: { root: dir, task: "locate calculateScore implementation" } },
      model,
    );
    assert.equal(out.error, undefined);
    assert.equal(out.value.root, dir);
    assert.equal(out.value.turns, 2);
    assert.deepEqual(out.value.files, [scoreFile]);
    assert.match(out.value.content, /=== .*score\.ts/);
    assert.match(out.value.content, /3\|export function calculateScore/);
    assert.match(out.value.content, /4\|  return x \* FACTOR \+ 1;/);

    // Tools.read supports multi-range slicing directly
    const multiRead = await tools.execute(
      { id: "r1", name: "read", arguments: { path: scoreFile, ranges: [{ offset: 1, limit: 1 }, { offset: 3, limit: 2 }] } },
      model,
    );
    assert.match(multiRead.value.text, /1\|export const FACTOR = 3;/);
    assert.match(multiRead.value.text, /3\|export function calculateScore/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("UI conversation helpers recognize polaris/grep/glob and annotate multi-call parallel batches", () => {
  assert.equal(toolKind("polaris"), "search");
  assert.equal(toolKind("grep"), "search");
  assert.equal(toolKind("glob"), "search");
  assert.match(toolCaption({ name: "polaris", arguments: { task: "find auth flow", root: "/repo" } }), /polaris · find auth flow/);

  const groups = timelineOf([
    {
      seq: 1,
      role: "assistant",
      calls: [
        { id: "c1", name: "grep", arguments: { path: "/repo", pattern: "foo" } },
        { id: "c2", name: "glob", arguments: { path: "/repo", pattern: "*.ts" } },
      ],
    },
    { seq: 2, role: "tool", callId: "c1", name: "grep", text: "{}" },
    { seq: 3, role: "tool", callId: "c2", name: "glob", text: "{}" },
    {
      seq: 4,
      role: "assistant",
      calls: [
        { id: "c3", name: "read", arguments: { path: "/repo/a.ts" } },
        { id: "c4", name: "read", arguments: { path: "/repo/b.ts" } },
      ],
    },
    { seq: 5, role: "tool", callId: "c3", name: "read", text: "a" },
    { seq: 6, role: "tool", callId: "c4", name: "read", text: "b" },
    {
      seq: 7,
      role: "assistant",
      calls: [{ id: "c5", name: "bash", arguments: { command: "git status" } }],
    },
    { seq: 8, role: "tool", callId: "c5", name: "bash", text: "clean" },
  ]);
  const proc: any = groups.find((g) => g.kind === "process");
  assert(proc);
  assert.equal(proc.items[0].batchSize, 2);
  assert.equal(proc.items[1].batchSize, 2);
  assert.equal(proc.items[0].batchId, proc.items[1].batchId);
  assert.notEqual(proc.items[0].batchId, proc.items[2].batchId, "consecutive same-size batches must keep distinct batchId");
  assert.equal(proc.items[2].batchId, proc.items[3].batchId);
  assert.equal(proc.items[4].batchSize, undefined);

  const grouped = groupToolSteps(proc.items);
  assert.equal(grouped.length, 3);
  assert.equal(grouped[0].parallel, true);
  assert.equal(grouped[0].batchSize, 2);
  assert.equal(grouped[0].items.length, 2);
  assert.equal(grouped[1].parallel, true);
  assert.equal(grouped[1].batchSize, 2);
  assert.equal(grouped[1].items.length, 2);
  assert.equal(grouped[2].parallel, false);
  assert.equal(grouped[2].items.length, 1);

  const legacyGrouped = groupToolSteps([
    { role: "tool", id: "l1", name: "read", batchSize: 2, active: true },
    { role: "tool", id: "l2", name: "read", batchSize: 2 },
    { role: "tool", id: "l3", name: "read", batchSize: 2 },
    { role: "tool", id: "l4", name: "read", batchSize: 2 },
  ]);
  assert.equal(legacyGrouped.length, 2);
  assert.equal(legacyGrouped[0].active, true);
  assert.equal(legacyGrouped[1].active, false);

  const live = processLiveLines([
    { role: "tool", name: "grep", active: true, arguments: { pattern: "foo" } },
    { role: "tool", name: "read", active: true, arguments: { path: "/repo/a.ts" } },
  ]);
  assert.match(live[0], /并发进行中 \(2 项\)/);
});

test("Nova-aligned plain-text tool outcomes, 3MiB polaris inline budget, and 60/40 .txt archive governance", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-text-parity-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  const redact = { text: (s: string) => s, value: <T>(v: T) => v } as any;
  try {
    const file = join(dir, "demo.ts");
    await writeFile(file, "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n", "utf8");
    const cfg: any = {
      scenes: { lightweight: ["fixture/light"], coding: ["fixture/light"] },
      provider: {
        fixture: {
          api: "openai-completions",
          baseURL: "http://127.0.0.1:1",
          models: { light: { limit: { context: 128000, output: 4096 }, modalities: { input: ["text"] } } },
        },
      },
    };
    await store.put("config", cfg);
    const session = await store.newSession({ cwd: dir, scene: "coding", model: "fixture/light" });
    const tools = await Tools.create(engine, session, cfg, new AbortController().signal, () => {});
    const model = await engine.catalog.resolve(cfg, "fixture/light");

    // 1. glob/grep are not exposed as standalone LLM tools (Nova parity: use polaris + bash rg); read/write/edit/bash emit plain text
    const defs = await tools.definitions(model);
    assert(!defs.some((d) => d.name === "glob" || d.name === "grep"), "glob/grep should not be exposed in tool definitions");
    assert(defs.some((d) => d.name === "polaris"));

    const rOut = await tools.execute({ id: "t-read", name: "read", arguments: { path: file, offset: 1, limit: 2 } }, model);
    assert.equal(typeof rOut.text, "string");
    assert.match(rOut.text!, /^1\|export const a = 1;\n2\|export const b = 2;/);
    assert.match(rOut.text!, /2 more lines in file\. Use offset=3 to continue\./);

    const wPath = join(dir, "created.txt");
    const wOut = await tools.execute({ id: "t-write", name: "write", arguments: { path: wPath, content: "hello\nworld\n" } }, model);
    assert.match(wOut.text!, /^已写入 .*created\.txt（12 字节）$/);

    const eOut = await tools.execute(
      { id: "t-edit", name: "edit", arguments: { path: wPath, edits: [{ oldText: "world", newText: "vega" }] } },
      model,
    );
    assert.match(eOut.text!, /^Successfully replaced 1 block\(s\) in .*created\.txt\./);
    assert.match(eOut.text!, /-2 world/);
    assert.match(eOut.text!, /\+2 vega/);

    const bOut = await tools.execute({ id: "t-bash", name: "bash", arguments: { command: "echo hi-plain" } }, model);
    assert.equal(typeof bOut.text, "string");
    assert.match(bOut.text!, /hi-plain/);
    assert(!bOut.text!.trim().startsWith("{"), "bash output must be plain text, not JSON");

    // 2. Engine.outcome persists plain text verbatim & keeps 40KiB polaris inline (not archived at 32KiB)
    const bigPolaris = "Polaris 耗时：50ms（轮次=1，文件=1，片段=1）\n" + "line\n".repeat(9000); // ~45 KiB > 32 KiB
    await engine.outcome(session.id, { id: "c-pol", name: "polaris", arguments: { root: dir, task: "big" } }, { value: { root: dir }, text: bigPolaris }, () => {}, redact, false);
    const msgs1 = await store.messages(session.id);
    const polMsg = msgs1.find((m) => m.callId === "c-pol");
    assert.equal(polMsg?.text, bigPolaris, "polaris > 32KiB must remain inline within POLARIS_OUTPUT_MAX_BYTES");

    // 3. Ordinary plain-text tool > 32KiB archives to .txt with 60%/40% head+tail and is readable via tools.read
    const headMarker = "HEAD_MARKER_ALPHA\n";
    const tailMarker = "\nTAIL_MARKER_OMEGA";
    const bigBash = headMarker + "middle-line-payload\n".repeat(2500) + tailMarker;
    await engine.outcome(session.id, { id: "c-bigbash", name: "bash", arguments: { command: "big" } }, { value: { exitCode: 0, output: bigBash }, text: bigBash }, () => {}, redact, false);
    const msgs2 = await store.messages(session.id);
    const bashMsg = msgs2.find((m) => m.callId === "c-bigbash");
    assert(bashMsg?.text?.includes("HEAD_MARKER_ALPHA"), "60% head preserved");
    assert(bashMsg?.text?.includes("TAIL_MARKER_OMEGA"), "40% tail preserved");
    const archiveMatch = /archived at ([^;]+);/.exec(bashMsg?.text || "");
    assert(archiveMatch, `expected archive path notice, got: ${bashMsg?.text?.slice(0, 300)}`);
    assert(archiveMatch[1].endsWith(".txt"), "plain-text tool archive should use .txt extension");
    const readBack = await tools.read({ path: archiveMatch[1], offset: 1, limit: 2 });
    assert.match(readBack.text!, /1\|HEAD_MARKER_ALPHA/);

    // 4. Structured tools (context_budget / acp_status / workspace_probe) remain valid JSON
    const cbOut = await tools.execute({ id: "t-cb", name: "context_budget", arguments: {} }, model);
    assert.equal(cbOut.text, undefined);
    await engine.outcome(session.id, { id: "c-cb", name: "context_budget", arguments: {} }, cbOut, () => {}, redact, false);
    const cbMsg = (await store.messages(session.id)).find((m) => m.callId === "c-cb");
    assert.equal(typeof JSON.parse(cbMsg?.text || "null"), "object");

    // 5. ACP text formatting helpers
    assert.match(
      formatContextToolText("compress", { blocks: [{ id: "b1", start: 2, end: 5, tier: 1 }], status: { used: 100, window: 1000 } })!,
      /Compressed 1 block\(s\): b1 \(m2-m5, 4 messages, T1\)/,
    );
    assert.match(
      formatContextToolText("decompress", { restored: "b1", messages: 4, reactivated: ["b0"] })!,
      /Restored b1: 4 messages are visible again\. Its earlier blocks are active again: b0\./,
    );
    assert.equal(formatContextToolText("context_budget", {}), undefined);
    assert.equal(formatContextToolText("acp_status", {}), undefined);

    // 6. governToolText UTF-8 safety on multi-byte Chinese characters
    const cjk = "你好世界测试文本\n".repeat(500);
    const governed = governToolText(cjk, 400, "/tmp/out.txt");
    assert(Buffer.byteLength(governed, "utf8") <= 400);
    assert(!governed.includes("\uFFFD"), "UTF-8 truncation must never split multi-byte characters");
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Polaris sanitizer preserves strings, strips comments/trailing commas, retries invalid JSON, and preserves partial selections on error", async () => {
  // 1. String-aware comment and trailing comma repair
  const parsed = sanitizeJsonObject(`结果如下：
\`\`\`json
{
  // line comment
  "grep": [{"q": "a, b, } // keep", "path": "src",}], /* block comment */
  "select": ["src/a.ts:10-20",],
  "done": true,
}
\`\`\``);
  assert(parsed);
  assert.equal(parsed.grep[0].q, "a, b, } // keep");
  assert.deepEqual(parsed.select, ["src/a.ts:10-20"]);
  assert.equal(parsed.done, true);

  // 2. Parse retry on turn 1 + partial selection recovery when turn 2 errors
  const dir = await mkdtemp(join(tmpdir(), "vega-polaris-recover-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    calls++;
    if (calls === 1) {
      // Invalid non-JSON -> triggers single parse retry
      res.setHeader("Content-Type", "text/event-stream");
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "not json at all" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    if (calls === 2) {
      // Valid turn with shorthand select + probe (done=false)
      const payload = JSON.stringify({
        select: ["src/core.ts:1-3"],
        grep: ["coreFn"],
        done: false,
      });
      res.setHeader("Content-Type", "text/event-stream");
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: payload }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    // Turn 2 errors (HTTP 500) -> Polaris retries up to 2x (3 attempts) before returning turn 1's accumulated selection
    res.statusCode = 500;
    res.end(JSON.stringify({ error: { message: "transient upstream error" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    await mkdir(join(dir, "src"), { recursive: true });
    const coreFile = join(dir, "src", "core.ts");
    await writeFile(coreFile, "export function coreFn() {\n  return 42;\n}\n", "utf8");
    const cfg: any = {
      scenes: { lightweight: ["fixture/light"], coding: ["fixture/coder"] },
      provider: {
        fixture: {
          api: "openai-completions",
          baseURL: url,
          models: {
            light: { limit: { context: 128000, output: 4096 }, modalities: { input: ["text"] } },
            coder: { limit: { context: 128000, output: 4096 }, modalities: { input: ["text"] } },
          },
        },
      },
    };
    await store.put("config", cfg);
    const session = await store.newSession({ cwd: dir, scene: "coding", model: "fixture/coder" });
    const tools = await Tools.create(engine, session, cfg, new AbortController().signal, () => {});
    const model = await engine.catalog.resolve(cfg, "fixture/coder");

    const out = await tools.execute({ id: "p-rec", name: "polaris", arguments: { root: dir, task: "分析 coreFn 的调用与错误处理" } }, model);
    assert.equal(out.error, undefined);
    // 1 invalid JSON + 1 valid turn-1 + 3 attempts (initial + 2 bounded retries) on HTTP 500
    assert.equal(calls, 5);
    assert.deepEqual(out.value.files, [coreFile]);
    assert.match(out.text!, /Polaris 耗时/);
    assert.match(out.text!, /1\|export function coreFn\(\)/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("agent-phase extracts evidence and checkpoint ledger from plain-text bash receipts", () => {
  // agent-phase extracts evidence and checkpoint ledger from plain-text bash/edit messages
  const stageMessages: any[] = [
    {
      role: "assistant",
      calls: [
        { id: "e1", name: "edit", arguments: { path: "/repo/src/a.ts", edits: [] } },
        { id: "b1", name: "bash", arguments: { command: "npm test" } },
        { id: "b2", name: "bash", arguments: { command: "npm run build" } },
      ],
    },
    { role: "tool", callId: "e1", name: "edit", text: "Successfully replaced 1 block(s) in /repo/src/a.ts.\n+1 ok" },
    { role: "tool", callId: "b1", name: "bash", text: "all 10 tests passed" },
    { role: "tool", callId: "b2", name: "bash", text: "TS2322 type error\n[exit code: 2]", error: true },
  ];
  const ev = extractPhaseEvidence("code_agent", stageMessages);
  const codeEv = ev.evidence as any;
  assert.deepEqual(codeEv.filesChanged, ["/repo/src/a.ts"]);
  assert.equal(codeEv.failedCommands, 1);
  assert.equal(codeEv.commands[0].exitCode, 0);
  assert.equal(codeEv.commands[1].exitCode, 2);

  const ledger = buildCodeCheckpointLedger(stageMessages);
  assert.equal(ledger.filesChanged.length, 1);
  assert.equal(ledger.passedChecks.length, 1);
  assert.equal(ledger.failedChecks.length, 1);
  assert.match(ledger.failedChecks[0], /exit=2/);
});

test("Polaris thinking-off probe caches rejection, expands 1-hop helpers, falls back to preflight, and supports compact delivery", async () => {
  assert.equal(rejectsThinkingOff('HTTP 400: Unsupported value "none" for reasoning_effort'), true);
  assert.equal(rejectsThinkingOff("CodeBuddy 模型不支持此思考档位"), true);
  assert.equal(rejectsThinkingOff("HTTP 429 Too Many Requests: reasoning_effort"), false);
  assert.equal(rejectsThinkingOff("HTTP 503 Service Unavailable"), false);

  const brief = "1. 入口：src/a.ts:1-10。\n\n2. 主链路：src/b.ts:20-40 负责调度。\n3. 尾部：未读 c.ts。";
  const cut = truncateBriefOnBoundary(brief, 85);
  assert(Buffer.byteLength(cut, "utf8") <= 85);
  assert(cut.endsWith("。"), `expected clean sentence cut, got: ${cut}`);

  resetPolarisThinkingCache();
  const dir = await mkdtemp(join(tmpdir(), "vega-polaris-adv-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  const seenBodies: any[] = [];
  let mode: "probe" | "preflight" | "compact" = "probe";
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    seenBodies.push(body);
    if (mode === "probe" && seenBodies.length === 1) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: "Unsupported value: 'none' for reasoning_effort" } }));
      return;
    }
    res.setHeader("Content-Type", "text/event-stream");
    const payload =
      mode === "probe"
        ? JSON.stringify({ select: [{ file: "src/main.ts", symbols: ["computeMain"] }], brief: "Located computeMain.", done: true })
        : mode === "preflight"
          ? JSON.stringify({ select: [], brief: "", done: true })
          : JSON.stringify({
              select: [
                { file: "tests/noise.test.ts", full: true },
                { file: "src/main.ts", symbols: ["computeMain"] },
              ],
              brief: "Compact brief结论。",
              done: true,
            });
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: payload }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    await mkdir(join(dir, "src"), { recursive: true });
    await mkdir(join(dir, "tests"), { recursive: true });
    const mainFile = join(dir, "src", "main.ts");
    await writeFile(
      mainFile,
      [
        "export function helperNormalize(v: number) {",
        "  return Math.max(0, v);",
        "}",
        "",
        ...Array.from({ length: 20 }, (_, i) => `// spacer ${i}`),
        "",
        "export function computeMain(x: number) {",
        "  return helperNormalize(x) * 2;",
        "}",
      ].join("\n"),
      "utf8",
    );
    await writeFile(join(dir, "tests", "noise.test.ts"), "test('x', () => { computeMain(1); });\n".repeat(120), "utf8");
    const cfg: any = {
      scenes: { lightweight: ["fixture/reason"], coding: ["fixture/reason"] },
      provider: {
        fixture: {
          api: "openai-completions",
          baseURL: url,
          models: {
            reason: {
              reasoning: true,
              limit: { context: 128000, output: 4096 },
              modalities: { input: ["text"] },
              options: { reasoningEffort: "high" },
            },
          },
        },
      },
    };
    await store.put("config", cfg);
    const model = await engine.catalog.resolve(cfg, "fixture/reason");
    assert.equal(polarisThinkingOffModel(model)?.options?.reasoningEffort, "none");

    // 1. Thinking-off rejected once -> retried & cached; 1-hop auto-expands helperNormalize
    const res1 = await runPolaris({
      engine,
      config: cfg,
      currentModel: model,
      cwd: dir,
      root: dir,
      task: "find `computeMain` implementation",
      signal: new AbortController().signal,
    });
    assert.equal(seenBodies.length, 2);
    assert.equal(seenBodies[0].reasoning_effort, "none");
    assert.equal(seenBodies[1].reasoning_effort, "low");
    assert.match(res1.content, /export function computeMain/);
    assert.match(res1.content, /export function helperNormalize/, "1-hop same-file helper must be auto-expanded");

    // 2. Subsequent query skips thinking-off probe (cached) and falls back to preflight anchor hits when model returns empty select
    mode = "preflight";
    const res2 = await runPolaris({
      engine,
      config: cfg,
      currentModel: model,
      cwd: dir,
      root: dir,
      task: "inspect `computeMain` behavior",
      signal: new AbortController().signal,
    });
    assert.equal(seenBodies.length, 3, "cached thinking-off rejection must not re-probe");
    assert.equal(seenBodies[2].reasoning_effort, "low");
    assert.deepEqual(res2.files, [mainFile]);

    // 3. Compact mode excludes test files and stays within 10 KiB
    mode = "compact";
    const res3 = await runPolaris({
      engine,
      config: cfg,
      currentModel: model,
      cwd: dir,
      root: dir,
      task: "分析 src/main.ts 的核心逻辑",
      signal: new AbortController().signal,
      compact: true,
    });
    assert(!res3.files.some((f: string) => f.includes("noise.test.ts")), "compact mode excludes tests when task does not ask for tests");
    assert(Buffer.byteLength(res3.content, "utf8") < 10 * 1024);
  } finally {
    resetPolarisThinkingCache();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("takeFinishedBashAll drains all finished jobs non-blockingly while leaving running jobs for cooperative yielding", () => {
  resetBashJobs();
  try {
    const j1 = createBashJob({ session: "s-bg", waitable: true, timeoutSecs: 60, kill: () => {} });
    const j2 = createBashJob({ session: "s-bg", waitable: true, timeoutSecs: 60, kill: () => {} });
    const j3 = createBashJob({ session: "s-bg", waitable: true, timeoutSecs: 60, kill: () => {} });
    completeBashJob(j1, { exitCode: 0, output: "first done", truncated: false });
    completeBashJob(j2, { exitCode: 1, output: "second failed", truncated: false });
    // j3 is still running!
    const batch = takeFinishedBashAll("s-bg");
    assert(batch);
    assert.match(batch, /后台任务 1 已完成/);
    assert.match(batch, /first done/);
    assert.match(batch, /后台任务 2 执行失败/);
    assert.match(batch, /还有 1 个后台任务仍在运行/);
    assert.equal(takeFinishedBashAll("s-bg"), undefined, "running j3 must not block or drain early");
  } finally {
    resetBashJobs();
  }
});

test("RepetitionGuard, ACP emergency LLM summary, distinct context_budget, and compactBrowserResult", async () => {
  // 1. RepetitionGuard catches 8 KiB exact cycle loops and allows normal text
  const g1 = new RepetitionGuard();
  assert.equal(g1.push("Normal varied prose and code lines.\n".repeat(400)), true); // exact 36-byte cycle > 8 KiB!
  const g2 = new RepetitionGuard();
  const varied = Array.from({ length: 400 }, (_, i) => `line ${i}: value=${i * 17}\n`).join("");
  assert.equal(g2.push(varied), false);

  // 2. ACP emergency LLM summary preflight + distinct context_budget breakdown
  const store = await Store.open(":memory:");
  try {
    const session = await store.newSession();
    const ctx = await Context.open(store, session.id);
    await ctx.configure(12000, 1000, 500, "p/m", 200);
    await store.append(session.id, { role: "user", text: "Goal" });
    for (let i = 0; i < 6; i++) {
      await store.append(session.id, { role: "assistant", calls: [{ id: `c${i}`, name: "read", arguments: { path: `/f${i}` } }] });
      await store.append(session.id, { role: "tool", callId: `c${i}`, name: "read", text: `short-${i}` });
      await store.append(session.id, { role: "assistant", text: `long analysis ${i} ` + "detail ".repeat(400) });
    }
    await store.append(session.id, { role: "user", text: "latest turn" });

    const budget: any = await ctx.tool("context_budget", {});
    const status: any = await ctx.tool("acp_status", {});
    assert(budget.breakdown && typeof budget.breakdown.assistantMessages === "number", "context_budget must include detailed breakdown");
    assert.equal(status.breakdown, undefined, "acp_status stays focused on ACP blocks/ranges");

    const receipt = await ctx.emergency(true, async () => "Verified LLM emergency summary preserving exact paths, findings, and open steps without hallucination.");
    assert.equal(receipt.status, "applied");
    assert.equal(receipt.mechanical, false, "LLM summary preflight should produce a non-mechanical block");
    assert.match(receipt.reason, /Emergency LLM summary/);
  } finally {
    await store.close();
  }

  // 3. compactBrowserResult keeps valid JSON, metadata, and accurate table counts under 32 KiB
  const hugeBrowser = {
    snapshotId: "snap-1",
    status: "executed",
    tabTag: "T1",
    images: [{ imageId: "snap-1-0", pixelWidth: 1600, pixelHeight: 900 }],
    pages: [
      {
        text: "Revenue data row ".repeat(4000),
        items: Array.from({ length: 200 }, (_, i) => ({ ref: i, name: "item-".repeat(40) + i })),
        tables: [{ headers: ["Units"], returnedRows: 20, totalRows: 100, rows: Array.from({ length: 20 }, () => Array(12).fill("12345")) }],
      },
    ],
  };
  const compactedText = compactBrowserResult(hugeBrowser, 32 * 1024, "/tmp/out.json");
  assert(Buffer.byteLength(compactedText, "utf8") <= 32 * 1024);
  const compacted = JSON.parse(compactedText);
  assert.equal(compacted.contextCompacted, true);
  assert.equal(compacted.snapshotId, "snap-1");
  assert.equal(compacted.archivePath, "/tmp/out.json");
  assert.deepEqual(compacted.images, hugeBrowser.images);
  assert.equal(compacted.pages[0].tables[0].totalRows, 100);
  assert.equal(compacted.pages[0].tables[0].returnedRows, compacted.pages[0].tables[0].rows.length);
});

test("Polaris workspace rules forbid unverified /root or cross-user paths and pre-validate root with workspace hints", async () => {
  // 1. Prompts & schema guide verifying per-user isolated workspace before calling polaris
  assert.match(CODING_RULES, /独立隔离的工作区/);
  assert.match(CODING_RULES, /严禁凭猜测或直接照搬 \/root\/\.\.\./);
  assert.match(EMPLOYEE_MEMORY_RULES, /旧记忆中记录的仓库或目录路径/);
  const codePrompt = specialistSystemPrompt("code_agent");
  assert.match(codePrompt, /不同用户\/任务链拥有各自隔离的工作区/);
  assert.match(codePrompt, /严禁猜测或照搬 \/root\/\.\.\./);

  const dir = await mkdtemp(join(tmpdir(), "vega-polaris-root-check-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const file = join(dir, "only-file.ts");
    await writeFile(file, "export const x = 1;\n", "utf8");
    const cfg: any = { scenes: { lightweight: [], coding: [] }, provider: {} };
    const session = await store.newSession({ cwd: dir, scene: "coding" });
    const tools = await Tools.create(engine, session, cfg, new AbortController().signal, () => {});
    const polarisDef = (await tools.definitions()).find((d) => d.name === "polaris");
    assert(polarisDef);
    assert.match(polarisDef.description, /isolated workspace/i);
    assert.match(polarisDef.description, /never guess `\/root\/\.\.\.`/i);
    assert.match(sessionFrozenToolRules(session, { hasWorkspaceProbe: true }), /严禁猜测或照搬 \/root\/\.\.\./);

    // 2. Non-existent root fails fast with ENOENT + current workspace hint
    const missing = join(dir, "missing-repo");
    await assert.rejects(
      () => tools.execute({ id: "p-miss", name: "polaris", arguments: { root: missing, task: "locate code" } }, {} as any),
      (err: any) => {
        assert.equal(err.code, "ENOENT");
        assert.match(err.message, /目标目录不存在/);
        assert(err.message.includes(dir), `expected current workspace hint ${dir}, got: ${err.message}`);
        return true;
      },
    );

    // 3. File path passed as root fails fast with guidance to pass a directory or use read
    await assert.rejects(
      () => tools.execute({ id: "p-file", name: "polaris", arguments: { root: file, task: "locate code" } }, {} as any),
      /必须是目录绝对路径.*read/,
    );
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Polaris aligns with Nova develop: tool priority, optional root, 220KiB budget, same-model gate, dynamic status, and read-file dedup", async () => {
  assert.equal(MAX_ASSEMBLED_BYTES, 220 * 1024);
  assert.equal(
    samePolarisModel(
      { provider: "opendesign", id: "deepseek-v4.1-flash", selection: "opendesign/deepseek-v4.1-flash/variant/niu-m" } as any,
      { provider: "opendesign", id: "deepseek-v4.1-flash", selection: "opendesign/deepseek-v4.1-flash" } as any,
    ),
    true,
    "same provider + id with different variant must still be treated as same model",
  );
  assert.equal(
    samePolarisModel(
      { provider: "opendesign", id: "deepseek-v4.1-flash" } as any,
      { provider: "opendesign", id: "gemini-flash-lite" } as any,
    ),
    false,
  );

  const dir = await mkdtemp(join(tmpdir(), "vega-polaris-nova-align-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  let serverCalls = 0;
  let lastUserPrompt = "";
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    serverCalls++;
    lastUserPrompt = String(body.messages?.find((m: any) => m.role === "user")?.content || "");
    const payload = JSON.stringify({
      // Deliberately list already-read file first and fresh file second to verify assembly reorders fresh files ahead of already-read ones.
      select: [
        { file: "src/already.ts", full: true },
        { file: "src/fresh.ts", full: true },
      ],
      done: true,
    });
    res.setHeader("Content-Type", "text/event-stream");
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: payload }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    await mkdir(join(dir, "src"), { recursive: true });
    const alreadyFile = join(dir, "src", "already.ts");
    const freshFile = join(dir, "src", "fresh.ts");
    await writeFile(alreadyFile, "export const ALREADY = 1;\n", "utf8");
    await writeFile(freshFile, "export const FRESH = 2;\n", "utf8");

    const cfg: any = {
      scenes: { lightweight: ["fixture/light"], coding: ["fixture/coder"] },
      provider: {
        fixture: {
          api: "openai-completions",
          baseURL: url,
          models: {
            light: { limit: { context: 128000, output: 4096 }, modalities: { input: ["text"] }, variants: { "niu-m": {} } },
            coder: { limit: { context: 128000, output: 4096 }, modalities: { input: ["text"] } },
          },
        },
      },
    };
    await store.put("config", cfg);

    // 1. Tool priority & optional root schema (Nova polaris-tool.json & tools.rs parity)
    const phaseSession = await store.newSession({ cwd: dir, scene: "coding", model: "fixture/coder", phaseRole: "code_agent" });
    const phaseTools = await Tools.create(engine, phaseSession, cfg, new AbortController().signal, () => {});
    const coderModel = await engine.catalog.resolve(cfg, "fixture/coder");
    const lightModel = await engine.catalog.resolve(cfg, "fixture/light");
    const lightEpicModel = await engine.catalog.resolve(cfg, "fixture/light/variant/niu-m");

    const defs = await phaseTools.definitions(coderModel);
    const polarisIdx = defs.findIndex((d) => d.name === "polaris");
    const readIdx = defs.findIndex((d) => d.name === "read");
    assert(polarisIdx >= 0 && readIdx >= 0 && polarisIdx < readIdx, "polaris must appear before read in tool definitions");
    assert.deepEqual(defs[polarisIdx].parameters.required, ["task"]);

    // 2. Dynamic [Polaris 状态] reflects model comparison in phase sessions too
    const enabledRules = await phaseTools.rules(coderModel);
    assert(enabledRules.includes(POLARIS_ENABLED_NOTE), `expected POLARIS_ENABLED_NOTE in rules: ${enabledRules}`);
    const disabledRules = await phaseTools.rules(lightEpicModel);
    assert(disabledRules.includes(POLARIS_DISABLED_NOTE), `expected POLARIS_DISABLED_NOTE when same model (different variant): ${disabledRules}`);

    // 3. Same-model gate blocks polaris execution without making any provider request
    const blocked = await phaseTools.execute({ id: "p-same", name: "polaris", arguments: { task: "locate fresh" } }, lightModel);
    assert.equal(blocked.error, true);
    assert.match(blocked.text || "", /轻量模型与当前模型相同/);
    assert.equal(serverCalls, 0, "same-model gate must short-circuit before calling provider");

    // 4. Omitting root defaults to session.cwd, and already-read files are deprioritized behind fresh files
    await store.append(phaseSession.id, {
      role: "assistant",
      calls: [{ id: "r-old", name: "read", arguments: { path: alreadyFile } }],
    });
    const out = await phaseTools.execute({ id: "p-ok", name: "polaris", arguments: { task: "locate fresh implementation" } }, coderModel);
    assert.equal(out.error, undefined);
    assert.equal(serverCalls, 1);
    assert.equal(out.value.root, dir);
    assert(lastUserPrompt.includes("src/already.ts"), "already-read file hint should be passed to polaris");
    assert.deepEqual(out.value.files, [freshFile, alreadyFile], "fresh files must be assembled before already-read files");

    // 5. Editing a previously-read file clears its deprioritized status
    await store.append(phaseSession.id, {
      role: "assistant",
      calls: [{ id: "e-mod", name: "edit", arguments: { path: alreadyFile, edits: [] } }],
    });
    const out2 = await phaseTools.execute({ id: "p-ok2", name: "polaris", arguments: { task: "re-check after edit" } }, coderModel);
    assert.equal(out2.error, undefined);
    assert(!lastUserPrompt.includes("上游会话已读过以下文件"), "edited file should no longer be marked already-read");
    assert.deepEqual(out2.value.files, [alreadyFile, freshFile]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Polaris Nova cb2aadf optimizations: exact-definition fast-path, [#id] candidates, ignored-off -> low -> default cascade, caller preservation, and compact focus windows", async () => {
  resetPolarisThinkingCache();
  // 1. Unit checks for exact-definition parser, numbered select filtering, and rejectsLowEffort
  assert.equal(parseExactDefinitionName("查找 polaris_fixture_symbol 的定义"), "polaris_fixture_symbol");
  assert.equal(parseExactDefinitionName("find computeMain"), "computeMain");
  assert.equal(parseExactDefinitionName("分析 polaris_fixture_symbol 的调用链"), undefined);
  assert.equal(parseExactDefinitionName("find plainword"), undefined);

  const stepWithIds = parsePolarisStep(
    JSON.stringify({ select: [0, 99, -1, 1, "src/b.ts:5-8"], done: true }),
    [{ file: "src/a.ts", symbols: ["alphaFn"] }],
  );
  assert(stepWithIds);
  assert.equal(stepWithIds.select.length, 2);
  assert.equal(stepWithIds.select[0].file, "src/a.ts");
  assert.deepEqual(stepWithIds.select[0].symbols, ["alphaFn"]);
  assert.equal(stepWithIds.select[1].file, "src/b.ts");
  assert.equal(stepWithIds.select[1].lines, "5-8");

  assert.equal(rejectsLowEffort("Unsupported value: 'low' for reasoning_effort"), true);
  assert.equal(rejectsLowEffort("HTTP 429 Too Many Requests: invalid reasoning_effort"), false);
  assert.equal(rejectsLowEffort("CodeBuddy 模型不支持此思考档位"), true);

  const dir = await mkdtemp(join(tmpdir(), "vega-polaris-cb2aadf-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;

  type MockBehavior = (body: any, idx: number, res: any) => void;
  let behavior: MockBehavior = (_body, _idx, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: JSON.stringify({ select: [1], done: true }) }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  };
  const seenBodies: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    seenBodies.push(body);
    behavior(body, seenBodies.length - 1, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    await mkdir(join(dir, "src"), { recursive: true });
    const coreLines = [
      "export function recover_failed_call() {",
      "  return 'repaired';",
      "}",
      "",
      "export function run_target_task() {",
      ...Array.from({ length: 80 }, (_, i) => `  step(${i});`),
      "  const ok = recover_failed_call(); // 关键分支",
      ...Array.from({ length: 60 }, (_, i) => `  after(${i});`),
      "  return ok;",
      "}",
    ];
    await writeFile(join(dir, "src", "core.ts"), coreLines.join("\n") + "\n", "utf8");
    await writeFile(join(dir, "src", "caller.ts"), "import { run_target_task } from './core';\nexport function invoke_entry() { return run_target_task(); }\n", "utf8");

    const cfg: any = {
      scenes: { lightweight: ["fixture/reason"], coding: ["fixture/reason"] },
      provider: {
        fixture: {
          api: "openai-completions",
          baseURL: url,
          models: {
            reason: {
              reasoning: true,
              limit: { context: 128000, output: 4096 },
              modalities: { input: ["text"] },
              options: { reasoningEffort: "high" },
            },
          },
        },
      },
    };
    await store.put("config", cfg);
    const model = await engine.catalog.resolve(cfg, "fixture/reason");

    // 2. Exact single-symbol definition skips lightweight model completely (0 model requests)
    const directRes = await runPolaris({
      engine,
      config: cfg,
      currentModel: model,
      cwd: dir,
      root: dir,
      task: "查找 run_target_task 的定义",
      signal: new AbortController().signal,
    });
    assert.equal(seenBodies.length, 0, "unambiguous single-symbol lookup must skip model");
    assert.equal(directRes.modelRequests, 0);
    assert.equal(directRes.turns, 0);
    assert.match(directRes.content, /export function run_target_task/);
    assert.match(directRes.content, /export function recover_failed_call/, "direct lookup still expands 1-hop helper");
    assert.match(formatPolarisText(directRes as any), /模型请求=0/);

    // 3. Ignored thinking-off (returns reasoning_content despite none) keeps 1st response, then switches to low
    behavior = (_body, idx, res) => {
      res.setHeader("Content-Type", "text/event-stream");
      const delta = idx === 0
        ? { reasoning_content: "still thinking...", content: JSON.stringify({ select: [1], done: true }) }
        : { content: JSON.stringify({ select: [1], done: true }) };
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    };
    const r1 = await runPolaris({
      engine,
      config: cfg,
      currentModel: model,
      cwd: dir,
      root: dir,
      task: "分析 run_target_task 的调用方",
      signal: new AbortController().signal,
    });
    assert.equal(seenBodies.length, 1);
    assert.equal(seenBodies[0].reasoning_effort, "none");
    assert.ok(r1.thinkingChars > 0);
    assert.match(String(seenBodies[0].messages[1].content), /\[#1\]/, "seed prompt must include numbered candidates");
    assert.match(r1.content, /export function run_target_task/);
    assert.match(r1.content, /export function invoke_entry/, "caller query preserves call site alongside definition");

    const r2 = await runPolaris({
      engine,
      config: cfg,
      currentModel: model,
      cwd: dir,
      root: dir,
      task: "分析 run_target_task 的错误处理",
      signal: new AbortController().signal,
    });
    assert.equal(seenBodies.length, 2);
    assert.equal(seenBodies[1].reasoning_effort, "low", "ignored thinking-off must switch subsequent requests to low");
    assert.equal(r2.modelRequests, 1);

    // 4. Compact mode focus windowing preserves late branch matching task terms + 1-hop helper within 10 KiB
    const compactRes = await runPolaris({
      engine,
      config: cfg,
      currentModel: model,
      cwd: dir,
      root: dir,
      task: "分析 run_target_task 中 recover_failed_call 的关键分支",
      signal: new AbortController().signal,
      compact: true,
    });
    assert.ok(Buffer.byteLength(compactRes.content, "utf8") <= 10 * 1024);
    assert.match(compactRes.content, /## 源码地图/);
    assert.match(compactRes.content, /export function run_target_task/);
    assert.match(compactRes.content, /recover_failed_call\(\); \/\/ 关键分支/);
    assert.match(compactRes.content, /export function recover_failed_call\(\)/);

    // 5. Budget-only endpoint reduces reasoning.max_tokens without inventing reasoning_effort or mutating original
    const budgetModel = {
      ...model,
      options: {
        thinkingFormat: "openrouter",
        supportsReasoningEffort: false,
        reasoning: { max_tokens: 8192 },
      },
    } as any;
    const reduced = polarisLowThinkingModel(budgetModel);
    assert(reduced);
    assert.equal(reduced.options.reasoning.max_tokens, 1024);
    assert.equal(reduced.options.reasoningEffort, undefined);
    assert.equal(budgetModel.options.reasoning.max_tokens, 8192, "original model options must not be mutated");
  } finally {
    resetPolarisThinkingCache();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
