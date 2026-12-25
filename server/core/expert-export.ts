import { Readable } from "node:stream";
import { createGzip } from "node:zlib";
import { FLOW_MAX, readFlowCalls, type FlowCall } from "./flow-calls";
import { exactAuditAttempt, flowAuditKind, hostAuditVerdict, indexAuditAttempts, type FlowAuditStored } from "./flow-audit";
import { REVIEW_FAILURES } from "./review-requests";
import type { Session, Store } from "./store";
import { safeExportFilename } from "./session-export";

export const expertExportName = (id: string) => safeExportFilename(id).replace(/^vega-session-/, "vega-experts-");
const MAX_BODY_BYTES = 8 * 1024 * 1024, MAX_TURNS = 32, ADVISER_CHARS = 12000;
const ATTEMPT_ROWS = 64, ATTEMPTS_PER_ROW = 128;
const natural = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
const choice = <T extends string>(s: unknown, choices: readonly T[]) => choices.find(x => x === s);
const id = (s: unknown) => typeof s === "string" && /^(?:[a-f0-9]{32}|[0-9a-f-]{36}|[0-9a-z]{11}-[0-9a-z]{8}-[a-f0-9-]{36}|(?:audit-)?receipt-\d+(?:-\d+)?)$/i.test(s) ? s : undefined;
const unavailable = (reason: string) => ({ coverage: "unavailable", reason });
// Only plain visible user/assistant bodies enter here. Omit rather than try to extract
// private blocks/secrets from mixed text, e.g. copied headers, model envelopes or data URIs.
const sensitive = /(?:-----BEGIN [^\r\n]{0,50}PRIVATE KEY|\b(?:basic|bearer)\s+[\w+/.=~-]+|\b(?:password|passwd|authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|token|secret)\b["']?\s*[:=]|(?:\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|vmcp_|AKIA)[\w-]{6,})|\beyJ[\w-]{6,}\.[\w-]+\.[\w-]+|data:\s*[^,\r\n]{0,120}(?:base64|image\/)|(?:<\/?(?:think(?:ing)?|analysis|reasoning|system|developer)(?:\s|>)|["']role["']\s*:\s*["'](?:system|developer)["']|["']?(?:frozenSystem|systemPrompt|system_prompt|promptCacheKey|reasoning_content|thinking|adminError|opaque|vault|headers)["']?\s*[:=]))/i;
// Recognize explicit secret fields (including nested/escaped JSON, environment
// assignments, Markdown and YAML) and copied password-vault tool envelopes.
// Do not remove a paragraph merely because it discusses cryptography or vault_get.
const secretField = /(?:^|[^a-z\d])(?:private[ _-]?key|secret[ _-]?(?:access[ _-]?)?key|signing[ _-]?key|ssh[ _-]?key|(?:api|access|auth|bearer|refresh|session|client|github|aws|db)[ _-]?(?:key|secret|token|password)|passphrase)\b[\s\\'"`]*[:=：]/i;
const vaultEnvelope = /\b(?:tool(?:[-_ ]?name)?|name|action|function|method|command|recipient|op)\b[\s\\'"`]*[:=：][\s\\'"`]*(?:[\w.-]{1,64}\.)?vault[-_](?:get|list)\b|\bvault[-_](?:get|list)\b[\s\\'"`]*[:=：]/i;
const vaultReceipt = /\bvault[-_](?:get|list)\b/i;
const receiptField = /\b(?:result|output|response|receipt|secret|data)\b[\s\\'"`]*[:=：]|(?:工具结果|返回值|回执|密钥)[\s\\'"`]*[:=：]/i;
const clean = (value: unknown, cap: number) => {
  if (typeof value !== "string" || !value.trim()) return undefined;
  if (/(?:密码|密钥|令牌|凭据|授权码|验证码|系统提示词)\s*[:：=]|[A-Za-z0-9+/]{180,}={0,2}/.test(value) || /(?:<\|(?:im_start|start)\|>\s*(?:system|developer|analysis)|-----BEGIN (?:SYSTEM|DEVELOPER) PROMPT-----|(?:^|\n)\s*\[?(?:system|developer) (?:prompt|instructions)\]?\s*[:：])/i.test(value) || sensitive.test(value) || secretField.test(value) || vaultEnvelope.test(value) || (vaultReceipt.test(value) && receiptField.test(value))) return { omitted: "sensitive_content" };
  const persistedClip = value.endsWith("\n[truncated]");
  const clipped = value.length > cap || persistedClip;
  const text = value
    .replace(/\b(?:https?|file|ssh|s3|ftp|mongodb(?:\+srv)?|postgres(?:ql)?|mysql):\/\/[^\s"'<>)\]]+/gi, "[link]")
    // Consume maximal address-like tokens exactly once. Searching for an optional
    // '@' after an unanchored greedy local part repeatedly scanned entire Markdown
    // rules (e.g. thousands of '-') when no address existed.
    .replace(/[\w.+%@-]+/g, token => {
      const at = token.indexOf("@");
      return at > 0 && token.indexOf(".", at + 1) > at + 1 ? "[email]" : token;
    })
    .replace(/(?:[a-z]:[\\/]|\\\\[^\s\\/]+[\\/]|(?:^|(?<=[\s"'(=:\[]))\/(?!\/))[^\s"'<>)\]]+/gim, "[path]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[address]")
    .replace(/(?:^|(?<![\w]))\+?\d[\d ()-]{7,}\d(?!\w)/g, "[number]");
  return { text: text.slice(0, cap), ...(clipped && { truncated: true }) };
};
const modelName = (s: unknown) => typeof s === "string" && s.length <= 128 &&
  /^[a-z\d][a-z\d._ /-]*$/i.test(s) && !sensitive.test(s) ? s : undefined;

function auditDetail(row?: FlowAuditStored) {
  if (!row) return unavailable("no_exact_call_record");
  const p = row.parsedReply;
  const errorCode = Object.entries(REVIEW_FAILURES).find(([,text]) => text === row.userError)?.[0];
  const parsed = p?.kind === "verdict" ? { kind: "verdict", passed: p.passed === true,
    basis: choice(p.basis, ["answer","receipts"] as const), referenceCount: Array.isArray(p.refs) ? p.refs.length : undefined }
    : p?.kind === "preview" ? { kind: "preview", safe: p.safe === true }
    : p ? { kind: choice(p.kind, ["read_request","reference_repair"] as const) } : undefined;
  const history = Array.isArray(row.history) ? row.history.slice(-16).filter(x => x?.role === "assistant" || x?.role === "user")
    .map(x => ({ role: x.role, content: clean(x.text, 12000) })) : [];
  const usage = row.usage && { input: natural(row.usage.input), output: natural(row.usage.output),
    cacheRead: natural(row.usage.cacheRead), cacheWrite: natural(row.usage.cacheWrite), totalTokens: natural(row.usage.totalTokens) };
  return { coverage: "persisted_visible_snapshot", source: "exact_root_and_call_id", model: modelName(row.model),
    mode: choice(row.mode, ["review","read_continuation","reference_repair","preview"] as const),
    section: natural(row.section), totalSections: natural(row.totalSections), readStep: natural(row.readStep),
    retry: row.retry === true, backup: row.backup === true, emptyRecovery: row.emptyRecovery === true,
    input: clean(row.input, 48000), history, reply: clean(row.reply, 32000), parsed, usage, errorCode,
    replyState: row.reply?.trim() ? "recorded" : "no_final_text_recorded" };
}
async function advisorDetail(store: Store, root: Session, call: FlowCall, canRead: (child: Session) => Promise<boolean>) {
  if (!call.sessionId || !call.runId || !call.startMsgSeq) return unavailable("no_exact_run_link");
  // Read the high-water mark first; a concurrently resumed verifier may append rows
  // between loading the phase metadata and reading what was the planner's last run.
  const permits = (child: Session) => child.id === call.sessionId && child.stageSource === root.id && child.phaseParent === root.id &&
    child.ownerId === root.ownerId && child.employeeId === root.employeeId && child.taskId === root.taskId &&
    child.groupId === root.groupId && child.taskGroupId === root.taskGroupId && child.botUserId === root.botUserId &&
    (child.phaseRole === "planner" || child.phaseRole === "verifier") && canRead(child);
  const first = await store.session(call.sessionId).catch(() => undefined);
  if (!first || !await permits(first)) return unavailable("no_authorized_run");
  const watermark = await store.lastSeq(first.id);
  const child = await store.session(first.id).catch(() => undefined);
  if (!child || !await permits(child)) return unavailable("no_authorized_run");
  const runs = child.phaseRuns;
  if (!Array.isArray(runs) || !runs.length || runs.some((r, i) => !Number.isSafeInteger(r?.startMsgSeq) ||
    r.startMsgSeq! <= (i ? runs[i-1].startMsgSeq! : 0))) return unavailable("ambiguous_run_boundaries");
  const i = runs.findIndex((r,index) => r.startMsgSeq === call.startMsgSeq &&
    (r.role ?? (index === 0 ? child.phaseRole : undefined)) === call.role &&
    (index === 0 ? child.id : child.id + "::run:" + index) === call.runId);
  if (i < 0) return unavailable("no_matching_run");
  const start = runs[i].startMsgSeq!, end = Math.min(runs[i+1]?.startMsgSeq ?? Number.MAX_SAFE_INTEGER, watermark + 1);
  const rows = await store.diagnosticAdvisorRows(child.id, start, end, MAX_TURNS, ADVISER_CHARS);
  const turns = rows.slice(0, MAX_TURNS).map(r => ({ seq: Number(r.seq), role: choice(r.role, ["user","assistant"] as const),
    model: r.role === "assistant" ? modelName(r.model) : undefined, content: clean(r.text, ADVISER_CHARS) }));
  return { coverage: "visible_run_messages", source: "explicit_child_and_run", childId: id(child.id), runIndex: i,
    startSeq: start, beforeSeq: Number.isSafeInteger(runs[i+1]?.startMsgSeq) ? end : undefined,
    turns, truncated: rows.length > MAX_TURNS, replyState: turns.some(r => r.role === "assistant" && r.content)
      ? "assistant_text_recorded" : (rows.length > MAX_TURNS ? "unknown_beyond_limit" : "no_final_text_recorded") };
}
function attempt(a: any) {
  if (!a || typeof a !== "object") return {};
  return { flowCallId: id(a.flowCallId), section: natural(a.section), readStep: natural(a.read), retry: a.retry === true, backup: a.backup === true,
    model: modelName(a.model), failure: typeof a.failure === "string" && Object.hasOwn(REVIEW_FAILURES, a.failure) ? a.failure as string : undefined,
    outcome: choice(a.outcome, ["received","reused","failed","cancelled","first_output","idle","total","handoff","upstream_timeout"]),
    verdict: choice(a.verdict, ["passed","gaps"]), finishReason: choice(a.finishReason, ["stop","length","end_turn","max_tokens","tool_calls","content_filter"]),
    inputChars: natural(a.inputChars), outputBudget: natural(a.outputBudget), outputTokens: natural(a.outputTokens),
    elapsedMs: natural(a.elapsedMs), firstOutputMs: natural(a.firstOutputMs), firstTextMs: natural(a.firstTextMs), thinkingMs: natural(a.thinkingMs), httpStatus: natural(a.httpStatus) };
}

// Shared, bounded JSON stream: request the same redacted records in either export format.
export async function* expertExportChunks(store: Store, root: Session, canRead: (child: Session) => Promise<boolean>, signal: AbortSignal) {
  signal.throwIfAborted();
  if (root.phaseParent || root.stageSource) throw Error("Root session required");
  const { calls, truncated } = await readFlowCalls(store, root.id);
  const selected = calls.filter(c => c.role === "planner" || c.role === "verifier" || c.role === "audit");
  // Link only persisted, explicit attempt IDs (or exact legacy receipt
  // indices). Export remains bounded and never uses nearest-call guesses.
  const evidence = await store.flowReceiptRows(root.id, Number.MAX_SAFE_INTEGER, ATTEMPT_ROWS + 1);
  const attemptsByRow = evidence.slice(0, ATTEMPT_ROWS).flatMap(r => {
    try {
      const attempts = JSON.parse(r.reviews || "[]");
      return Array.isArray(attempts) && attempts.length ? [{ seq: Number(r.seq), attempts: attempts.slice(0, ATTEMPTS_PER_ROW),
        truncated: attempts.length > ATTEMPTS_PER_ROW }] : [];
    } catch { return []; }
  });
  const attemptIndex = indexAuditAttempts(attemptsByRow);
  let bytes = 0, budgetOmissions = 0, unavailableCalls = 0;
  yield JSON.stringify({ schema: "vega.expert-diagnostics", version: 1, rootSessionId: id(root.id),
    coverage: { kind: "bounded_persisted_records_not_provider_replay", callIndexLimit: FLOW_MAX, callIndexTruncated: truncated,
      auditInputChars: 48000, auditReplyChars: 32000, auditHistoryTurns: 16, auditHistoryTotalChars: 36000,
      advisorTurnsPerRun: MAX_TURNS, advisorCharsPerMessage: ADVISER_CHARS, detailByteLimit: MAX_BODY_BYTES,
      omitted: ["private_reasoning","system_prompts","provider_payloads","tool_parameters","files_and_images"],
      notice: "仅含已保存且可归属的可见内容；parsed 表示模型原始判定，hostVerdict 表示可确切归属的宿主判定。unknown 不代表通过或失败；旧记录可能缺失或截断。不保证业务内容匿名，分享前请检查。" } }).slice(0,-1) + ',"calls":[';
  for (const [index, c] of selected.entries()) {
    signal.throwIfAborted();
    let detail;
    let traceStatus: FlowAuditStored["status"] | undefined;
    if (bytes >= MAX_BODY_BYTES) detail = unavailable("export_detail_budget");
    else if (c.receipt) detail = unavailable("historical_receipt_only");
    else if (c.role === "audit") {
      const row = await store.object<FlowAuditStored>(flowAuditKind(root.id), c.id);
      const exactTrace = row?.role === "audit" && row.id === c.id ? row : undefined;
      traceStatus = exactTrace?.status;
      detail = auditDetail(exactTrace);
    } else detail = await advisorDetail(store, root, c, canRead);
    const size = Buffer.byteLength(JSON.stringify(detail));
    if (bytes + size > MAX_BODY_BYTES) { detail = unavailable("export_detail_budget"); bytes = MAX_BODY_BYTES; }
    else bytes += size;
    if (detail.coverage === "unavailable") unavailableCalls++;
    if ("reason" in detail && detail.reason === "export_detail_budget") budgetOmissions++;
    const exact = c.role === "audit" ? exactAuditAttempt(c, attemptIndex) : undefined;
    const hostVerdict = c.role === "audit" ? hostAuditVerdict(c, exact?.attempt, traceStatus) : undefined;
    yield (index ? "," : "") + JSON.stringify({ index, callId: id(c.id), role: c.role,
      ...(hostVerdict ? { hostVerdict, ...(exact ? { hostAttempt: { parentSeq: exact.seq, attemptIndex: exact.index } } : {}) } : {}),
      at: natural(c.at), parentSeq: natural(c.anchor), endedAt: natural(c.endedAt),
      elapsedMs: c.endedAt && c.endedAt >= c.at ? c.endedAt-c.at : undefined, retry: c.retry === true,
      status: choice(c.status, ["running","returned","failed","stopped","no_result","planned","reviewed","gaps"]), detail });
  }
  signal.throwIfAborted();
  // Receipts do not always contain call IDs. Keep independent exact root/seq references, never pair by time.
  const receipts = attemptsByRow.map(row => ({
    parentSeq: row.seq, attempts: row.attempts.map(attempt), truncated: row.truncated,
  }));
  yield '],"submissionReceipts":' + JSON.stringify(receipts) + ',"summary":' + JSON.stringify({ indexedCalls: selected.length,
    unavailableCalls, budgetOmissions, receiptRowsLimit: ATTEMPT_ROWS, receiptRowsTruncated: evidence.length > ATTEMPT_ROWS }) + '}';
}

export function createExpertExport(store: Store, root: Session, canRead: (child: Session) => Promise<boolean>, gzip = false) {
  const aborter = new AbortController();
  const src = Readable.from(expertExportChunks(store, root, canRead, aborter.signal), { objectMode: false });
  const stream = gzip ? src.pipe(createGzip()) : src;
  if (stream !== src) src.on("error", e => stream.destroy(e));
  return { stream, abort() { aborter.abort(); src.destroy(); if (stream !== src) stream.destroy(); } };
}
