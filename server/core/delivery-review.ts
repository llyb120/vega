import { createHash } from "node:crypto";
import { parseTree, type ParseError } from "jsonc-parser";
import type { HostCoverageLink } from "../../shared/host-delivery-proof";
import { posix, win32 } from "node:path";
import { CHAIN_TMP_DIR, isChainWorkspace } from "./cloud";
import { isSuccessfulObservation, isUiSandboxUrl, checkCoverage } from "./agent-phase";
import { buildCoverageSummary, coverageAnchors, receiptDigest, EVIDENCE_GUIDE, type Coverage, type CoverageSummary } from "./coverage";
import { indexedReceipt, insideReadbacks } from "./frame-receipt-index";
import { containsSensitiveEnvelope } from "./review-evidence-store";
import { isSource, focusedExcerpt, linkEvidence, pageExcerpt, renderedPage, type ReviewFile } from "./delivery-evidence";
import { checkedExcerpt, type CheckedExcerpt } from "./interim-delivery";
import { type GapList } from "./review-gaps";
import { ReviewDecisionError } from "./review-requests";
import { type ReviewReferences } from "./review-references";
import { parseReviewText } from "./review-text";
import { isPinnedGitAttempt } from "./coding-receipt-scope";
import type { Task } from "./employee";
import type { Criterion } from "./coding-design";
import type { Message, Session } from "./store";
import { parseShellSegmentsForWriteCheck } from "./shell-policy";
import { clip, type Redactor } from "./util";
import { reviewAnswer } from "./review-input";
import { browserEvalQuoteStatus } from "./task-requirements";
export { addReviewReminder, reviewAnswer } from "./review-input";

// Coordination, bookkeeping and rereading an old receipt cannot prove new work.
const META = new Set([
  "split_work", "consult", "delegate", "send_message", "ask_parent", "phase_context", "context_budget", "acp_status",
  "compress", "decompress", "recall", "search_context", "coverage", "employee_status", "browser_video",
]);

function isWorkTool(row: Readonly<Message>) {
  return row.role === "tool" && !!row.name && !row.retiredContextReceipt && !row.codingGate && !row.historicalRead && !row.privateResultRef && !row.skillReplayHash &&
    !META.has(row.name) && !/^(task_|memory_|vault_|employee_)/.test(row.name);
}

export function isWorkReceipt(row: Readonly<Message>) {
  return isWorkTool(row) && isSuccessfulObservation(row, true);
}

export function isNewWork(row: Readonly<Message>) {
  return isWorkReceipt(row) || (row.role === "user" && !!row.phaseWork?.stage && !!row.phaseObservation);
}

export type HostDeliveryProposal = {
  evidence: string; summary: string; body: string; files: ReviewFile[];
  caveats?: string[]; waived: string[]; waivedStages?: string[]; prospectivePartial?: true;
  /** Host authorization/fence permits asking for an exact, incomplete version. */
  allowFixedPartial?: true;
  /** Optional exact submission associations; not an acceptance condition. */
  coverage?:readonly HostCoverageLink[];
};
export type Proof = {
  ref: string; tool: string; ok: boolean; target?: string; result: string;
  pinnedGit?: {commit:string;tree:string};
  covers?: { id: string; quote?: string }[];
  readBackOf?: string;
  processExit?: number;
  compound?: true;
  checksDelivery?: boolean;
  probes?: string[];
  lastSeenUrl?: string;
  completedFor?: string[];
  requestedUrls?: string[];
  receivedAt?: string;
  navigationError?: string;
  geometry?: { cssViewport?: number[]; cropRect?: number[]; imagePixelSize?: number[] };
  temporaryStylePatch?: true;
  offlineSandbox?: true;
};
export type Exclusion = { id: string; quote: string };
export type ScopeResolution = { id: string; refs: string[] };
type ClaimRepair = { missing: string; quote: string };
type Decision = { gapList?: GapList; repairs?: ClaimRepair[]; retractable?: number[]; interim?: CheckedExcerpt; cached?: boolean; excluded?: Exclusion[]; resolved?: ScopeResolution[]; approvedMemories?: string[]; passed: boolean; basis: "receipts" | "answer"; refs: string[]; missing: string[] };

// Existing plans had no browser basis. Only reinterpret explicit page checks,
// and keep any local test/build obligation even in a mixed legacy item.
export function auditCriterion(c: Criterion): Criterion {
  if (c.basis !== "verification") return c;
  const text = c.decision + " " + c.acceptance;
  const page = /浏览器|网页|截图|页面实测|页面验收|\b(?:browser|screenshots?|DOM)\b/i.test(text);
  const local = /本地|命令|编译|构建|单元测试|单测|退出码|\b(?:npm|pnpm|yarn|bun|cargo|pytest|tsc|jest|vitest|build|lint|cli|shell|playwright test|unit tests?|exit code|run tests?|go test|node --test|git diff)\b/i.test(text);
  return page && !local ? { ...c, basis: "browser" } : c;
}

export function isSandboxObservation(p: Proof, raw: Map<Proof, string>): boolean {
  if (isUiSandboxUrl(p.lastSeenUrl)) return true;
  const text = raw.get(p);
  if (!text) return false;
  try {
    const data = JSON.parse(text);
    return isUiSandboxUrl(data?.pageUrl) || isUiSandboxUrl(data?.url);
  } catch {
    return false;
  }
}

export function pageObservation(p: Proof, raw: Map<Proof, string>, excludedRefs?: ReadonlySet<string>) {
  if (!isSource(p) || p.navigationError || excludedRefs?.has(p.ref)) return false;
  const text = raw.get(p);
  if (!text || isSandboxObservation(p, raw)) return false;
  if (p.tool === "browser_act" || p.tool === "browser_tabs") {
    const rendered = renderedPage(p.tool, text);
    return !!rendered && !isUiSandboxUrl(rendered.url);
  }
  if (!["browser_eval", "browser_view", "ui_capture_element", "ui_inspect_styles", "ui_spec_check", "ui_sample_pixels"].includes(p.tool)) {
    return false;
  }
  try {
    const data = JSON.parse(text);
    if (data == null || data.viewError || data.ok === false || data.error) return false;
    const obsUrl = typeof data.pageUrl === "string" ? data.pageUrl : typeof data.url === "string" ? data.url : "";
    if (/^(?:about:blank|chrome-error:)/i.test(obsUrl) || isUiSandboxUrl(obsUrl)) return false;
    if (p.tool === "ui_capture_element") {
      return typeof data.pageUrl === "string" && !!data.pageUrl && typeof data.url === "string" && !!data.url;
    }
    if (p.tool === "ui_inspect_styles") {
      return typeof data.pageUrl === "string" && !!data.pageUrl &&
        (data.found === true || (Array.isArray(data.items) && data.items.some((it: any) => it?.found === true)));
    }
    if (p.tool === "ui_spec_check") {
      return typeof data.pageUrl === "string" && !!data.pageUrl && Number(data.summary?.total) > 0;
    }
    if (p.tool === "ui_sample_pixels") {
      return typeof data.pageUrl === "string" && !!data.pageUrl && !data.image &&
        Boolean(data.summary || data.points?.length || data.rects?.length);
    }
    if (data && typeof data === "object" && !Array.isArray(data))
      return Object.keys(data).some(k => !["ok","tab","status","success","tabTag","completed"].includes(k) && data[k] != null && data[k] !== "");
  } catch { /* Some browser tools return a plain text snapshot. */ }
  return p.tool === "browser_eval" || p.tool === "browser_view" ? !!text.trim() : false;
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Only a persisted task input corresponding to a real supplement can reopen the scope question.
// Worker text, the proposed report, status changes and automatic recovery notes cannot do so.
export function priorCoverage(task: Task, rows: readonly Readonly<Message>[]) {
  const stages = new Map<string, string>();
  const stageSeqs = new Map<string, number>();
  const instruction: string = task.lastSupplement || "";
  const boundary = task.cycleBoundarySeq || 0;
  // A recovery hint may be appended to answer after the actual instruction. Use the first
  // input that carried each exact user supplement, not a later automated reminder.
  const recordedAnswer = task.answer?.replace(/\r\n?/g, "\n") || "";
  const answer = reviewAnswer(task).replace(/\r\n?/g, "\n");
  const marker = "\n用户补充：";
  const offsets: number[] = [];
  for (let pos = answer.indexOf(marker); pos >= 0; pos = answer.indexOf(marker, pos + marker.length)) {
    offsets.push(pos);
  }
  // The user can quote the marker inside their actual instruction. Match the
  // complete latest amendment; never fall back to one preceding a later amendment.
  const last = instruction ? offsets.findLastIndex(pos => {
    const tail = answer.slice(pos + marker.length).trimStart();
    return tail.startsWith(instruction) && !tail.includes(marker, instruction.length);
  }) : -1;
  const offset = offsets[last];
  const seq = instruction && task.revision && !task.supplementPending && offset !== undefined
    ? rows.find(m => {
      const input = m.taskInput?.answer?.replace(/\r\n?/g, "\n");
      return (m.seq || 0) > boundary && input && recordedAnswer.startsWith(input) &&
        input.slice(offset + marker.length).trimStart().startsWith(instruction) &&
        (m.role === "user" || (m.role === "tool" && m.name === "task_complete"));
    })?.seq : undefined;
  const supplements: { seq: number; text: string }[] = [];
  if (seq) {
    for (let i = 0; i <= last; i++) {
      const start = offsets[i] + marker.length;
      const text = i === last ? instruction : answer.slice(start, offsets[i + 1]).trim();
      if (!text) continue;
      const found = i === last ? seq : rows.find(m => {
        const input = m.taskInput?.answer?.replace(/\r\n?/g, "\n");
        return (m.seq || 0) > boundary && (m.seq || 0) <= seq && input && recordedAnswer.startsWith(input) &&
          input.slice(start).trimStart().startsWith(text) &&
          (m.role === "user" || (m.role === "tool" && m.name === "task_complete"));
      })?.seq;
      if (found) supplements.push({ seq: found, text });
    }
    for (const row of rows) {
      const work = row.phaseWork;
      if (row.role === "user" && work?.stage && work.coverage && work.phase.seq > boundary &&
          work.phase.seq < seq && (work.phase.name === "browser_agent" || work.readOnly)) {
        stages.set(work.stage, work.id);
        stageSeqs.set(work.stage, work.phase.seq);
      }
    }
  }
  return { stages, stageSeqs, supplements, instruction, seq };
}

function matchSupplementQuote(sources: readonly string[], rawQuote: string): string | undefined {
  const quote = rawQuote.trim();
  if (!quote) return undefined;
  const tryMatch = (candidate: string): string | undefined => {
    const trimmed = candidate.trim();
    if (trimmed.replace(/\s+/g, "").length < 2) return undefined;
    for (const src of sources) {
      if (src.includes(trimmed)) return trimmed;
    }
    const normCandidate = trimmed.replace(/\s+/g, " ");
    for (const src of sources) {
      if (src.replace(/\s+/g, " ").includes(normCandidate)) return normCandidate;
    }
    return undefined;
  };
  const direct = tryMatch(quote);
  if (direct) return direct;
  const unwrapped = quote.replace(/^(?:["'“「『《])([\s\S]+)(?:["'”」』》])$/, "$1");
  if (unwrapped !== quote) return tryMatch(unwrapped);
  return undefined;
}

export type ScopeGap = { id: string; reason: string; items?: string[]; quotes?: string[]; resolvingRefs?: ReadonlySet<string> };
export function decisionFields(raw: string, citations?: ReviewReferences, modelText = false) {
  let result: any;
  try { result = modelText ? parseReviewText(raw) : JSON.parse(raw.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/g, "")); }
  catch (e) { if (e instanceof ReviewDecisionError) throw e; throw new ReviewDecisionError("invalid_json"); }
  if (typeof result?.passed !== "boolean" || !["receipts","answer"].includes(result.basis) ||
      !Array.isArray(result.refs) || !Array.isArray(result.missing) ||
      !result.missing.every((v: unknown) => typeof v === "string" && v.trim()) ||
      result.passed !== (result.missing.length === 0)) throw new ReviewDecisionError("invalid_shape");
  if (modelText && result.passFacts && !citations) throw new ReviewDecisionError("invalid_refs");
  if (citations) {
    result.refs = citations.normalize(result.refs);
    if (modelText && result.passFacts) {
      // These explanations confer no authority. Only independently issued,
      // successful aliases also claimed in the overall decision are allowed.
      const declared = new Set(result.refs);
      for (const fact of result.passFacts) {
        fact.refs = citations.strictShortRefs(fact.refs);
        if (fact.refs.some((ref:string) => !declared.has(ref))) throw new ReviewDecisionError("invalid_refs");
      }
    }
    citations.normalizeItems(result.resolved, modelText);
    // Optional hints must not erase the mandatory refusal. Their individual
    // refs are filtered by checkedExcerpt and reviewedClaims.
    citations.normalizeItems(result.interim?.facts);
    citations.normalizeItems(result.verifiedClaims);
  }
  return result;
}

export function parseDecision(raw: string | Record<string, any>, valid: Set<string>, scope: ScopeGap[], instruction: string): Decision {
  const result = typeof raw === "string" ? decisionFields(raw) : raw;
  if (!result.refs.every((v: unknown) => typeof v === "string" && valid.has(v))) throw new ReviewDecisionError("invalid_refs");
  if (result.passed && result.basis === "receipts" && !result.refs.length)
    return { passed: false, basis: "receipts", refs: [], missing: ["操作类交付缺少可引用的成功执行回执。"] };
  const interim = !result.passed && result.basis === "receipts" && !scope.length
    ? checkedExcerpt(result.interim, valid, result.missing) : undefined;
  const excluded: Exclusion[] = [];
  const resolved: ScopeResolution[] = [];
  if (result.passed && scope.length) {
    const rawExcluded = result.excluded === undefined ? [] : result.excluded;
    const rawResolved = result.resolved === undefined ? [] : result.resolved;
    if (!Array.isArray(rawExcluded) || !Array.isArray(rawResolved)) throw new ReviewDecisionError("invalid_scope");
    const byId = new Map(scope.map(gap => [gap.id, gap]));
    const handled = new Set<string>();
    for (const item of rawExcluded) {
      const gap = typeof item?.id === "string" ? byId.get(item.id) : undefined;
      if (!gap || handled.has(gap.id) || typeof item?.quote !== "string") throw new ReviewDecisionError("invalid_scope");
      const matched = matchSupplementQuote(gap.quotes?.length ? gap.quotes : [instruction], item.quote);
      if (!matched) throw new ReviewDecisionError("invalid_scope");
      handled.add(gap.id);
      excluded.push({ id: gap.id, quote: matched });
    }
    for (const item of rawResolved) {
      const gap = typeof item?.id === "string" ? byId.get(item.id) : undefined;
      if (!gap || handled.has(gap.id) || !Array.isArray(item?.refs) || !item.refs.length) throw new ReviewDecisionError("invalid_scope");
      const allowed = gap.resolvingRefs;
      if (!allowed || !item.refs.every((ref: unknown) => typeof ref === "string" && valid.has(ref) && allowed.has(ref)))
        throw new ReviewDecisionError("invalid_scope");
      handled.add(gap.id);
      resolved.push({ id: gap.id, refs: [...new Set(item.refs as string[])].slice(0, 12) });
    }
    if (handled.size !== scope.length) throw new ReviewDecisionError("invalid_scope");
  }
  const mergedRefs = [...new Set([...result.refs, ...resolved.flatMap(r => r.refs)])].slice(0, 24);
  return { ...(interim && { interim }), ...(excluded.length ? { excluded } : {}), ...(resolved.length ? { resolved } : {}),
    passed: result.passed, basis: result.basis, refs: mergedRefs,
    ...(Array.isArray(result.approvedMemories) && { approvedMemories: result.approvedMemories }),
    missing: result.missing.map((s: string) => clip(s, 300)) };
}

// A wait or launch is not a receipt. Associate a host-delivered result only
// with jobs actually started in this session and cycle, never ordinary user text.
type RunningJob = { refs: string[]; command: string };

function completedJobs(row: Readonly<Message>, jobs: Map<string, RunningJob>) {
  if (row.role !== "user" || !row.backgroundReceipt || row.error || row.privateResultRef || row.skillReplayHash ||
      !row.text || !/^\[后台(?:结果|命令交付)\]\n[^\n]*\n\[后台任务 /.test(row.text)) return;
  const result: RunningJob[] = [];
  for (const [line] of row.text.matchAll(/^\[后台任务 [^\n]*/gm)) {
    const id = /^\[后台任务 (\d+) 已完成\] exit=0(?:（还有 \d+ 个后台任务仍在运行.*?）)?$/.exec(line)?.[1];
    const job = id && jobs.get(id);
    if (!job || result.includes(job)) return;
    result.push(job);
  }
  if (result.length) return result;
}

// Command arguments establish the requested source, never a successful fetch.
// Leave credentials, query strings and fragments out of these retrieval hints.
function requestUrls(commands: string[]) {
  const urls = new Set<string>();
  for (const command of commands) {
    for (const [value] of command.matchAll(/https?:\/\/[^\s"'<>|$()\\]+/gi)) {
      try {
        const url = new URL(value);
        if (!url.username && !url.password) urls.add((url.origin + url.pathname).slice(0, 320));
      } catch { /* e.g. shell interpolation */ }
      if (urls.size >= 12) break;
    }
  }
  return [...urls].slice(0, 12);
}

// Compact geometry survives receipt excerpts. Old exports never described the
// CSS layout viewport when the screenshot was cropped; do not guess it.
function screenshotGeometry(page: any, cropRequested: boolean): Proof["geometry"] {
  const numbers = (value: unknown, count: number, positiveFrom = 0): number[] | undefined =>
    Array.isArray(value) && value.length === count && value.every((n, i) =>
      typeof n === "number" && Number.isFinite(n) && (i < positiveFrom || n > 0)) ? value : undefined;
  const image = Array.isArray(page?.images) && page.images.length === 1 ? page.images[0] : undefined;
  const cssViewport = numbers(page?.cssViewport, 2);
  const imagePixelSize = numbers(page?.imagePixelSize, 2) ?? numbers([image?.pixelWidth, image?.pixelHeight], 2);
  const cropRect = numbers(page?.cropRect, 4, 2) ??
    (cropRequested && imagePixelSize ? numbers([image?.x, image?.y, image?.width, image?.height], 4, 2) : undefined);
  return cssViewport || cropRect || imagePixelSize ? { cssViewport, cropRect, imagePixelSize } : undefined;
}

export function receipts(rows: readonly Readonly<Message>[], source: string, after: number, raw: Map<Proof, string>, files: ReviewFile[], pins?: ReadonlySet<string>,
  identity?: Map<string, string>) {
  const calls = new Map<string, Record<string, any>>();
  const proofs: Proof[] = [];
  const writes = new Map<string, string>();
  const pages = new Map<string, string>();
  const jobs = new Map<string, RunningJob>();
  const branchReads=insideReadbacks(rows);
  for (const row of rows) {
    if ((row.seq || 0) <= after) continue;
    for (const call of row.calls || []) calls.set(call.id, call.arguments);
    if (!row.seq) continue;
    const ref = source + "#" + row.seq;
    const completed = completedJobs(row, jobs);
    if (!completed && !isWorkTool(row)) continue;
    const a = row.callId ? calls.get(row.callId) : undefined;
    if (row.name==="bash" && typeof a?.command==="string" && isPinnedGitAttempt(a.command)) {
      const meta=row.commandReceipt, git=meta?.git;
      const ok=!!(row.error!==true && git?.pinned && pins?.has(git.commit) &&
        meta?.exit===0 && meta.scope?.assigned && git.workspace===meta.scope.workspace);
      // Raw command stdout from the wrong ref/endpoint is neither validated
      // object identity nor generic bash success backing a historical claim.
      proofs.push({ref,tool:"git_pinned_object",ok,
        result:ok ? "Host observed this exact local commit and tree." : "Current frame did not verify an authorized pinned Git object.",
        ...(ok && git ? {pinnedGit:{commit:git.commit,tree:git.tree}} : {})});
      continue;
    }
    const target = a && (a.path || a.command || a.selector || (Array.isArray(a.selectors) ? a.selectors[0] : undefined) || a.tab || a.tool);
    const ok = !!completed || isWorkReceipt(row);
    let linked = completed;
    if (!ok && row.name === "bash" && !row.error && typeof a?.command === "string") {
      const job = /^(?:命令仍在运行，已转到后台|已按 background=true 在后台启动)：job_id=(\d+)\b/.exec(row.text || "");
      if (job) jobs.set(job[1], { refs: [ref], command: a.command });
    }
    if (row.name === "bash_poll" && !row.error && !a?.kill) {
      const job = jobs.get(String(a?.job_id));
      if (job && ok) linked = [job];
      else if (job && row.text?.startsWith("已交给运行时按事件等待（job_id=")) job.refs.push(ref);
    }
    const completedFor = linked?.flatMap(job => job.refs);
    const requestedUrls = requestUrls(linked ? linked.map(job => job.command) : row.name === "bash" && typeof a?.command === "string" ? [a.command] : []);
    if (linked) for (const [id, job] of jobs) if (linked.includes(job)) jobs.delete(id);
    let navigationError: string | undefined;
    let lastSeenUrl: string | undefined;
    let geometry: Proof["geometry"];
    if (row.name?.startsWith("browser_") && row.text && row.text.length <= 64000) {
      try {
        const page = JSON.parse(row.text);
        if (ok && row.name === "browser_view") geometry = screenshotGeometry(page,
          !!a?.zoom && typeof a.zoom === "object" && Object.values(a.zoom).some(n => typeof n === "number" && n > 0));
        if (ok && page?.url === "chrome-error://chromewebdata/" && typeof page.text === "string")
          navigationError = page.text.slice(0, 480);
        if (typeof page?.tab === "string") {
          if (!ok || page.viewError || (page.url && (typeof page.url !== "string" || !/^https?:\/\//i.test(page.url)))) pages.delete(page.tab);
          else if (page.url) pages.set(page.tab, page.url.slice(0, 320));
          if (ok && row.name === "browser_eval") lastSeenUrl = pages.get(page.tab);
        }
      } catch { /* Plain text tool output has no tab metadata. */ }
    }
    const path = a && typeof a.path === "string" && a.path ? JSON.stringify([a.target, a.clientId, a.path]) : undefined;
    if (path && ok && (row.name === "write" || row.name === "edit")) writes.set(path, ref);
    const branch=branchReads.get(row);
    const readBackOf = branch!==undefined ? source+"#"+branch : row.name==="read" && path ? writes.get(path) : undefined;
    const checksDelivery = typeof target === "string" && (row.name === "bash" || row.name === "read") &&
      files.some(f => f.text && target.includes(f.name));
    const probes = row.name === "browser_eval" && a && typeof a.code === "string"
      ? a.code.slice(0, 12000).match(/\b(?:includes|indexOf|startsWith|endsWith)\(\s*(['"])[^'"\n]{1,80}\1\s*\)/g)?.slice(0, 6)
      : undefined;
    proofs.push({ ref, tool: completed ? "bash_result" : row.name!, ok,
      ...(completedFor && { completedFor }),
      ...(requestedUrls?.length && { requestedUrls }),
      ...(navigationError && { navigationError }),
      ...((completedFor || navigationError) && row.at && { receivedAt: new Date(row.at).toISOString() }),
      ...(readBackOf ? { readBackOf } : {}), ...(checksDelivery && { checksDelivery }),
      ...(Number.isInteger(row.commandReceipt?.exit) && { processExit: row.commandReceipt!.exit }),
      ...(row.name === "bash" && typeof a?.command === "string" && /[;|&\n]/.test(a.command) && { compound: true as const }),
      ...(probes && { probes }),
      ...(lastSeenUrl && { lastSeenUrl }),
      ...(geometry && { geometry }),
      ...(typeof target === "string" ? { target: clip(target, 160) } : {}),
      result: (row.text?.length || 0) > 320 ? row.text!.slice(0, 210) + "…" + row.text!.slice(-110) : row.text || "" });
    if (ok && row.text) raw.set(proofs.at(-1)!, row.text);
    if (ok && identity && (a || linked || row.commandReceipt?.scope))
      identity.set(ref, digest([a, linked?.map(job => job.command), row.commandReceipt?.scope]));
  }
  return proofs;
}

// Keep one strong visible passage and one independent extraction per URL.
// A tab can change state (e.g. active -> archived) during the same visit.
export function pageEvidence(sources: Proof[], raw: Map<Proof, string>, query: string, urls?: Set<string>) {
  type Passage = { proof: Proof; url: string; text: string; score: number };
  const pages = new Map<string, { rendered?: Passage; extraction?: Passage }>();
  const excerpt = focusedExcerpt(query);
  for (const proof of sources) {
    if (!isSource(proof) || !proof.tool.startsWith("browser_")) continue;
    const full = raw.get(proof);
    if (!full || full.length > 64000) continue;
    const page = renderedPage(proof.tool, full);
    const url = page?.url || proof.lastSeenUrl;
    if (!url || (urls && !urls.has(url))) continue;
    let visible = page?.text;
    if (!visible && proof.tool === "browser_eval") {
      try {
        const value = JSON.parse(full).value;
        if (typeof value === "string") visible = value;
        else if (value && typeof value === "object") visible = JSON.stringify(value);
      } catch { continue; }
    }
    if (!visible?.trim()) continue;
    const snippet = excerpt(visible);
    const group = pages.get(url) ?? {};
    const field = page ? "rendered" : "extraction";
    const old = group[field];
    if (!old || snippet.score > old.score || (snippet.score === old.score && snippet.text.length > old.text.length))
      group[field] = { proof, url, ...snippet };
    pages.set(url, group);
  }
  const primary: Passage[] = [], secondary: Passage[] = [];
  for (const { rendered, extraction } of pages.values()) {
    const ordered = [rendered, extraction].filter((x): x is Passage => !!x).sort((a, b) => b.score - a.score);
    primary.push(ordered[0]);
    if (ordered[1] && ordered[1].text !== ordered[0].text) secondary.push(ordered[1]);
  }
  return [...primary, ...secondary];
}

/** Only a standalone explicit, same-stage receipt number with a short
 * authored quotation is a candidate for preview priority. Text proximity,
 * topic matching, foreign references and model-provided source identity grant
 * nothing. The original receipt is checked below; this is not acceptance. */
function explicitHandoffQuotes(result:string,stage:string){
  const matches=new Map<number,string[]>();
  let count=0,fenced=false;
  const lines=result.slice(0,32000).split(/\r?\n/u);
  if(result.length>32000)lines.pop(); // never invent a line boundary by clipping
  for(const line of lines){
    if(/^\s*(?:```|~~~)/.test(line)){fenced=!fenced;continue;}
    if(fenced)continue;
    const pair=/^\s*(?:[-*]\s+)?(?:\[(m\d{1,10}|[a-f0-9]{32}#[1-9]\d{0,9})\]|(m\d{1,10}|[a-f0-9]{32}#[1-9]\d{0,9}))\s+(?:原文|quote)\s*[：:]\s*(?:“([^”\r\n]+)”|「([^」\r\n]+)」|"([^"\r\n]+)")\s*$/iu.exec(line);
    if(!pair)continue;
    const ref=pair[1]||pair[2],quote=pair[3]||pair[4]||pair[5];
    if(!ref||!quote||quote.length<3||Array.from(quote).length>EVIDENCE_GUIDE||handoffSensitive(quote))continue;
    const match=/^m(\d+)$/i.exec(ref),seq=match?Number(match[1]):ref.startsWith(stage+"#")?Number(ref.slice(stage.length+1)):NaN;
    if(!Number.isSafeInteger(seq)||seq<=0)continue;
    const values=matches.get(seq)||[];
    if(values.includes(quote))continue;
    values.push(quote);matches.set(seq,values);
    if(++count>=16)break;
  }
  return matches;
}
function handoffSensitive(text:string){
  return containsSensitiveEnvelope(text)||
    /https?:\/\/[^\s"'<>{}]*[?&][^\s"'<>{}&=]*%[0-9a-f]{2}[^\s"'<>{}&=]*=/i.test(text)||
    /https?:\/\/[^\s"'<>{}]*\\/i.test(text)||
    /https?:\/\/[^\s"'<>{}]*[?&](?:token|access_token|refresh_token|auth|authorization|api[_-]?key|code|password|secret|signature|sig|session|jwt)=[^\s&#"'<>{}]+/i.test(text)||
    /https?:\/\/[^\s/:@]+:[^\s/@]+@/i.test(text);
}
/** Detect secret envelopes after JSON escape decoding too. Fail closed
 * only for this optional preview priority, never change old source indexing. */
function handoffDecodedSensitive(value:unknown){
  const stack=[value];let count=0;
  while(stack.length){
    const item=stack.pop();
    if(++count>4096)return true;
    if(typeof item==="string"){if(handoffSensitive(item))return true;}
    else if(item&&typeof item==="object"){
      if(!Array.isArray(item)&&Object.keys(item).some(k=>/^(?:password|passwd|api[_-]?key|secret|access[_-]?token|refresh[_-]?token|private[_-]?key|cookie|authorization)$/i.test(k)))return true;
      const values=Array.isArray(item)?item:Object.values(item);
      if(values.length+stack.length+count>4096)return true;
      stack.push(...values);
    }
  }
  return false;
}
function unambiguousHandoffEnvelope(raw:string){
  const errors:ParseError[]=[];
  const tree=parseTree(raw,errors,{allowTrailingComma:false,disallowComments:true});
  if(tree?.type!=="object"||errors.length)return false;
  const stack=[tree];let count=0;
  while(stack.length){
    const node=stack.pop()!;
    if(++count>4096)return false;
    if(node.type==="object"){
      const keys=(node.children||[]).map(p=>p.children?.[0]?.value);
      if(!keys.every(k=>typeof k==="string")||new Set(keys).size!==keys.length)return false;
    }
    if(node.children){
      if(stack.length+node.children.length+count>4096)return false;
      stack.push(...node.children);
    }
  }
  return true;
}
type HandoffQuote={quote:string;chars:number;visible?:string};
/** The existing excerpt budget is reallocated to include exact paired
 * statements; unchanged when there are no verified explicit pairs. Native
 * content is one contiguous window; never assemble multiple quoted passages. */
function handoffQuoteWindow(pair:HandoffQuote,width:number){
  if(!pair.visible)return pair.quote;
  const at=pair.visible.indexOf(pair.quote),free=Math.max(0,width-pair.chars);
  const before=Array.from(pair.visible.slice(0,at)),left=before.slice(Math.max(0,before.length-Math.floor(free/2)));
  const right=Array.from(pair.visible.slice(at+pair.quote.length)).slice(0,free-left.length);
  return left.join("")+pair.quote+right.join("");
}
export function browserObservations(rows: readonly Readonly<Message>[], stage: string, task: string, result: string,
  checks: Coverage["items"] = [], query = "") {
  const raw = new Map<Proof, string>();
  const sources = receipts(rows, stage, 0, raw, []).filter(p => p.tool.startsWith("browser_") && !p.navigationError && isSource(p));
  const pages = pageEvidence(sources, raw, task + "\n" + result);
  const byProof = new Map(pages.map(p => [p.proof, p]));
  const evals = sources.filter(p => p.tool === "browser_eval");
  const { matches } = linkEvidence(task, result, "", evals, raw);
  // Bound preview text, never the index. An older extraction may be the only
  // record of a fact even when a later visit to that URL scored higher.
  const indexed = new Map<string, { id: string; quote?: string; quoteTruncated?: true; quoteUnavailable?: true; quoteChars?: number; unconfirmed?: string }[]>();
  const sourceRows = new Map(rows.filter(r=>r.role==="tool").map(r=>[r.seq,r]));
  const queryCalls=new Set(rows.flatMap(row=>(row.calls||[]).filter(call=>
    (call.name==="browser_view"||(call.name==="browser_tabs"&&
      (call.arguments?.action==="open"||call.arguments?.action==="goto")&&
      !!call.arguments?.url&&call.arguments?.view!==false))&&
    typeof call.arguments?.query==="string"&&!!call.arguments.query.trim()).map(call=>call.id)));
  const queryPages=new Map<Readonly<Message>,{text:string}>();
  for(const row of sourceRows.values()){
    if(row.name!=="browser_view"&&row.name!=="browser_tabs")continue;
    const requested=!!row.callId&&queryCalls.has(row.callId);
    // An explicit query with an unreadable/partial receipt still must not
    // fall back to a raw JSON preview. A valid old query can be recognized
    // from its stored host metadata even if the issuing turn is unavailable.
    if(!requested&&!row.text?.includes('"queryText"'))continue;
    let value:any;
    if(row.text&&row.text.length<=64000)try{value=JSON.parse(row.text);}catch{}
    if(!requested&&value&&!Object.hasOwn(value,"queryText"))continue;
    const text=typeof value?.text==="string"&&value.queryText?.textDisabled!==true&&
      !containsSensitiveEnvelope(row.text||"")?value.text:"";
    queryPages.set(row,{text});
  }
  // These flags describe the handoff, not new evidence authority. A rendered
  // browser capture is only a native candidate; the final gate independently
  // checks current frame, source identity, self-produced state and actual text.
  const truncatedMarker=/\[truncated(?: \d+ bytes)?\]|\[Output truncated at|\[Showing lines |elided tool result/i;
  const partials=new Map<Readonly<Message>,boolean>();
  const partial=(row:Readonly<Message>|undefined)=>{
    if(!row)return false;
    if(partials.has(row))return partials.get(row)!;
    let limited=!!row.reviewEvidence?.partial ||
      (!!row.reviewEvidence && row.reviewEvidence.state!=="captured") || truncatedMarker.test(row.text||"");
    // Older receipts may have retained only the explicit tool flags.
    if(!limited&&row.text&&row.text.length<=64000)try{
      const value=JSON.parse(row.text);
      limited=value?.truncated===true||value?.previewTruncated===true||value?.inlineTruncated===true;
    }catch{}
    partials.set(row,limited);return limited;
  };
  // A native page receipt can include a title, URL, control labels and
  // snapshot metadata. Only its decoded page text can supply a body quote.
  const nativeTexts=new Map<Readonly<Message>,string>();
  const pageText=(row:Readonly<Message>)=>{
    if(!nativeTexts.has(row)){
      let text="";
      const full=row.text||"";
      if(full.length<=64000&&indexedReceipt(row)&&!containsSensitiveEnvelope(full)){
        try{
          const page=JSON.parse(full);
          if(renderedPage(row.name!,full)&&unambiguousHandoffEnvelope(full)&&!page.loadingHint&&
            page.queryText?.textDisabled!==true)text=page.text;
        }catch{}
      }
      nativeTexts.set(row,text);
    }
    return nativeTexts.get(row)!;
  };
  for (const item of checks) for (const anchor of coverageAnchors(item)) {
    if (!anchor.evidence || anchor.ref) continue;
    const origin=sourceRows.get(anchor.seq);
    if(anchor.receiptDigest && (!origin || receiptDigest(origin)!==anchor.receiptDigest))continue;
    const ref = stage + "#" + anchor.seq;
    const items = indexed.get(ref) || [];
    const quote=anchor.evidence,quoteChars=Array.from(quote).length;
    const incomplete=quoteChars>EVIDENCE_GUIDE||partial(origin)||truncatedMarker.test(quote);
    // A partial quote is never copy-ready. Non-page tools can still
    // reference their genuine tool results and image records.
    const native=origin&&["browser_view","browser_act","browser_tabs"].includes(origin.name||"");
    const literal=origin&&(native?pageText(origin).includes(quote):
      origin.text?.includes(quote)||origin.text?.includes(JSON.stringify(quote).slice(1,-1))||
      origin.images?.some(image=>image.url===quote));
    const safe=literal&&!containsSensitiveEnvelope(quote);
    items.push({id:item.id,...(incomplete?{quoteTruncated:true as const,quoteChars}:safe?{quote}:{quoteUnavailable:true as const}),
      ...(item.status === "unconfirmed" && { unconfirmed: item.reason })});
    indexed.set(ref, items);
  }
  const sourceRow=(p:Proof)=>sourceRows.get(Number(p.ref.slice(p.ref.lastIndexOf("#")+1)));
  const queryPage=(p:Proof)=>{const row=sourceRow(p);return row&&queryPages.get(row);};
  const index = [...new Set([...byProof.keys(), ...matches.keys(), ...evals.reverse(), ...sources])].filter(p => !query ||
    [p.ref, p.lastSeenUrl, queryPage(p)?.text??raw.get(p), JSON.stringify(indexed.get(p.ref))].some(s => s?.toLowerCase().includes(query)));
  // Only in the normal specialist handoff, never change the explicit
  // search path's query window. Keep all indexed refs and their original
  // order, and validate without another model call or archive read.
  const requested=query?new Map<number,string[]>():explicitHandoffQuotes(result,stage);
  const preferred=new Map<Proof,HandoffQuote[]>();
  if(requested.size){
    const authors=new Map<string,{seq:number;name:string;args:Record<string,any>}|null>();
    const toolCounts=new Map<string,number>(),seqCounts=new Map<number,number>();
    for(const row of rows){
      if(row.seq)seqCounts.set(row.seq,(seqCounts.get(row.seq)||0)+1);
      if(row.role==="tool"&&row.callId)toolCounts.set(row.callId,(toolCounts.get(row.callId)||0)+1);
      if(row.role!=="assistant"||!row.seq||row.error||row.privateResultRef||row.historicalRead||
        row.retiredContextReceipt||row.skillReplayHash||row.codingGate)continue;
      for(const call of row.calls||[])authors.set(call.id,authors.has(call.id)?null:{seq:row.seq,name:call.name,args:call.arguments});
    }
    for(const proof of index){
      const row=sourceRow(proof),full=raw.get(proof),candidates=row?.seq?requested.get(row.seq):undefined;
      const author=row?.callId&&authors.get(row.callId);
      if(!row||!full||!candidates?.length||!author||author.seq>=row.seq!||author.name!==row.name||
        toolCounts.get(row.callId!)!==1||seqCounts.get(row.seq!)!==1||row.name!==proof.tool||row.text!==full||!indexedReceipt(row)||
        full.length>64000||partial(row)||row.reviewEvidence&&row.reviewEvidence.chars!==full.length||
        handoffSensitive(full)||isSandboxObservation(proof,raw))continue;
      let visible:string|undefined;
      try{
        const v=JSON.parse(full);
        if(!unambiguousHandoffEnvelope(full)||handoffDecodedSensitive(v)||v?.executed===false||v?.ok===false)continue;
        const requestedTab=author.args?.tab;
        if(typeof requestedTab==="string"&&requestedTab!==v.tab){
          // Chrome attributes the snapshot to a new tab only for one
          // controllable tab actually opened by this successful action.
          const opened=proof.tool==="browser_act"&&v.ok===true&&Array.isArray(v.openedTabs)&&
            v.openedTabs.length===1&&v.openedTabs[0]?.tag===v.tab&&v.openedTabs[0]?.controllable!==false;
          const creating=proof.tool==="browser_tabs"&&author.args?.action==="open";
          if(!opened&&!creating&&(proof.tool!=="browser_eval"||v.tab!==undefined))continue;
        }
        if(proof.tool!=="browser_eval"){
          if(!renderedPage(proof.tool,full)||proof.tool==="browser_tabs"&&
            (!["open","goto"].includes(author.args?.action)||author.args?.view===false))continue;
          if(typeof v.tab!=="string"||!v.tab||typeof v.snapshotId!=="string"||!v.snapshotId||
            v.loadingHint||v.viewError||v.observationError||v.executed===false||v.ok===false||v.queryText?.textDisabled===true||
            typeof v.text!=="string")continue;
          visible=v.text;
        }
      }catch{continue;}
      for(const quote of candidates){
        if(truncatedMarker.test(quote))continue;
        // #190's strict whole decoded value/uniqueness/context policy is
        // reused; raw JSON keys, metadata and fabricated page properties
        // are never matching tool output.
        if(visible!==undefined){
          const at=visible.indexOf(quote);
          if(at<0||visible.indexOf(quote,at+1)>=0)continue;
        }else if(browserEvalQuoteStatus(row,quote)!=="literal_with_context")continue;
        const pairs=preferred.get(proof)||[];
        pairs.push({quote,chars:Array.from(quote).length,...(visible!==undefined&&{visible})});
        preferred.set(proof,pairs);
      }
    }
  }
  const oldWidth=Math.floor(16000/Math.max(1,index.length));
  return index.map(p => {
    const pairs=preferred.get(p)||[],width=oldWidth;
    const page = byProof.get(p);
    const full = raw.get(p) || "";
    const returned=queryPage(p);
    const searchable=returned?.text??full;
    const at = query ? searchable.toLowerCase().indexOf(query) : -1;
    const start=at>=0?Math.max(0,at-Math.floor(width/3)):0;
    const oldText = at >= 0 ? searchable.slice(start) : returned?.text ?? page?.text ?? matches.get(p)?.excerpt ?? p.result;
    // Retain the existing allocation and every already-visible paired
    // quotation. Prefer a contiguous new window only if it adds at least
    // one valid quotation without losing another already-visible one.
    // An over-budget or scattered quotation remains available by its ref.
    const preview=(v:string)=>{const cs=Array.from(v);return cs.length<=width?v:width?cs.slice(0,width-1).join("")+"…":"";};
    let text=oldText,pair:HandoffQuote|undefined;
    if(pairs.length){
      const baseline=preview(oldText),baselinePairs=pairs.filter(q=>baseline.includes(q.quote));
      let bestCount=baselinePairs.length;
      const oldChars=Array.from(oldText).length;
      for(const candidate of pairs){
        const budget=Math.min(width,EVIDENCE_GUIDE,Math.max(candidate.chars,oldChars));
        if(candidate.chars>budget)continue;
        const next=handoffQuoteWindow(candidate,budget);
        if(handoffSensitive(next))continue;
        if(!baselinePairs.every(q=>next.includes(q.quote)))continue;
        const count=pairs.filter(q=>next.includes(q.quote)).length;
        if(count>bestCount){text=next;pair=candidate;bestCount=count;}
      }
    }
    const chars = Array.from(text);
    const excerpt = chars.length <= width ? text : width ? chars.slice(0, width - 1).join("") + "…" : "";
    const nativePage=renderedPage(p.tool,full);
    const row=sourceRow(p);
    let nativeCandidate=false;
    let queryLimits: {scope:"viewport"|"all",scanLimited?:boolean,outputLimited?:boolean,unsupported?:true,textDisabled?:true}|undefined;
    const receiptPartial=partial(row);
    if((nativePage||p.tool==="browser_view"||(p.tool==="browser_tabs"&&returned)) && full.length<=64000 && row?.name===p.tool && row.text===full && indexedReceipt(row) &&
        !receiptPartial && !isSandboxObservation(p,raw) && !containsSensitiveEnvelope(full)) {
      try {
        const v=JSON.parse(full);
        const identified=typeof v.tab==="string"&&!!v.tab&&typeof v.snapshotId==="string"&&!!v.snapshotId&&
          !v.loadingHint&&v.executed!==false&&v.ok!==false;
        // A query describes the bounded visible-text search, not whether the
        // exact returned receipt was archived completely. No-match, omitted
        // frames and legacy unsupported clients do not prove absence.
        const q=(p.tool==="browser_view"||p.tool==="browser_tabs")&&identified?v.queryText:undefined;
        if(q&&(q.scope==="viewport"||q.scope==="all"))queryLimits={
          scope:q.scope,...(typeof q.scanLimited==="boolean"&&{scanLimited:q.scanLimited}),
          ...(typeof q.outputLimited==="boolean"&&{outputLimited:q.outputLimited}),
          ...(q.unsupported===true&&{unsupported:true as const}),
          ...(q.textDisabled===true&&{textDisabled:true as const}),
        };
        nativeCandidate=!!nativePage&&identified&&!queryLimits?.textDisabled;
      } catch{}
    }
    const sourceKind=p.tool==="browser_eval"?"tool_output":nativeCandidate?"native_page_candidate":"unclassified";
    // Even a complete tool receipt may intentionally be presented as a focused
    // window. Distinguish that bounded preview from a partial captured receipt.
    const excerptTruncated=chars.length>width||(pair ? pair.visible!==text : returned?start>0:text!==full&&text!==nativePage?.text);
    return { ref: p.ref, tool:p.tool, sourceKind, lastSeenUrl: page?.url || p.lastSeenUrl || nativePage?.url, excerpt, probes: p.probes,
      ...(excerptTruncated&&{excerptTruncated:true as const}),...(receiptPartial&&{receiptPartial:true as const}),
      ...(queryLimits&&{queryLimits}),...(indexed.has(p.ref) && { checks: indexed.get(p.ref) }) };
  });
}

// Only associate simple invocations with unambiguous paths. A file name in a
// comment, a cleanup command or another directory is not an execution receipt.
function scriptPaths(command: string, cwd: string) {
  const paths = new Set<string>();
  const vars = new Map([["TMPDIR", posix.join(cwd, CHAIN_TMP_DIR)]]);
  const expand = (s: string) => s.replace(/^\$(\w+)(?=\/|$)/, (token, key) => vars.get(key) ?? token);
  for (const [exe, arg, ...rest] of parseShellSegmentsForWriteCheck(command) || []) {
    const assignment = /^(\w+)=(.+)$/.exec(exe);
    if (assignment && !arg) {
      vars.set(assignment[1], expand(assignment[2]));
      continue;
    }
    if (exe === "cd") {
      if (!arg || rest.length || expand(arg).includes("$")) break;
      cwd = posix.resolve(cwd, expand(arg));
      continue;
    }
    const script = /^(?:python[23]?|node|bash|sh|ruby|perl)$/.test(posix.basename(exe)) ? arg : exe.includes("/") ? exe : "";
    if (script && !script.startsWith("-")) paths.add(posix.resolve(cwd, expand(script)));
  }
  return paths;
}

// Track each file's own last write. The clipped ledger and receipt previews are for
// display only: long paths can otherwise fail to match, or match a different file.
export function fileReview(rows: readonly Readonly<Message>[], session: Session, files: HostDeliveryProposal["files"], proofs: Proof[],
    readbacks?: Map<string, Proof>) {
  const calls = new Map<string, Record<string, any>>();
  const pending = new Map<string, { path: string; seq: number; helper?: string; use?: Proof }>();
  const successful = new Map(proofs.filter(p => p.ok).map(p => [p.ref, p]));
  const chain = !session.localAgent && isChainWorkspace(session.cwd, session.employeeId);
  for (const row of rows) {
    for (const call of row.calls || []) calls.set(call.id, call.arguments);
    if(row.role==="tool" && row.name==="split_work" && row.seq && row.insideChanged){
      for(const path of row.insideChanged){
        const key=JSON.stringify(["cloud",process.platform==="win32"?path.toLowerCase():path]);
        readbacks?.delete(key);pending.set(key,{path,seq:row.seq});
      }
    }
    const proof = successful.get("main#" + row.seq);
    if (!proof || !row.seq) continue;
    const args = (row.callId && calls.get(row.callId)) || {};
    const client = args.target ? args.target === "client" : !!(args.clientId || session.localAgent);
    if (row.name === "bash" && chain && !client && row.text?.trim() && typeof args.command === "string") {
      // This is context for the independent auditor, never an inferred passing test.
      let scripts: Set<string> | undefined;
      for (const f of pending.values()) {
        if (!f.helper || f.use || !args.command.includes(f.helper)) continue;
        scripts ??= scriptPaths(args.command, session.cwd);
        if (scripts.has(f.path)) f.use = proof;
      }
    }
    if (row.name !== "write" && row.name !== "edit" && row.name !== "read") continue;
    const path = typeof args.path === "string" && args.path ? args.path : undefined;
    // A Windows server can also review receipts from a POSIX workspace.
    const location = path && win32.isAbsolute(path) ? path : session.cwd;
    const windows = client ? session.localPlatform === "windows" || session.localPlatform === "win32"
      : process.platform === "win32" && !posix.isAbsolute(location);
    const api = windows ? win32 : posix;
    const resolved = path && (client === !!session.localAgent ? api.resolve(session.cwd, path) : api.normalize(path));
    const key = resolved ? JSON.stringify([client ? args.clientId || session.clientId || "client" : "cloud",
      windows ? resolved.toLowerCase() : resolved]) : "unknown#" + row.seq;
    if (row.name === "read") {
      const prior = pending.get(key);
      const write = prior ? "main#" + prior.seq : readbacks?.get(key)?.readBackOf;
      if (readbacks && write) {
        proof.readBackOf = write;
        readbacks.set(key, proof);
      }
      pending.delete(key);
      continue;
    }
    readbacks?.delete(key);
    // Only isolated chain scratch files actually referenced by a subsequent shell
    // observation can go to semantic review. Delivered files and project edits stay gated.
    const rel = resolved && chain && !client ? posix.relative(session.cwd, resolved) : "";
    const scratch = rel.startsWith(CHAIN_TMP_DIR + "/") || rel.startsWith("tmp/");
    const helper = scratch && row.name === "write" && !files.some(f => posix.basename(f.name) === posix.basename(rel))
      ? posix.basename(rel) : undefined;
    // The host just read the whole report for this submission. Only the final
    // successful write to this exact cloud path can match its actual bytes.
    const staged = !client && resolved && row.name === "write" && typeof args.content === "string" &&
      files.some(f => f.reviewPath === resolved && f.text && !f.truncated &&
        f.sha256 === createHash("sha256").update(args.content).digest("hex"));
    if (staged) pending.delete(key);
    else pending.set(key, { path: resolved || "路径未知", seq: row.seq, helper });
  }
  return [...pending.values()];
}

export function missingFileNote(missing: {seq:number; path:string}[], redact: Redactor) {
  const targets = missing.map(f => "#" + f.seq + " " + redact.text(f.path).slice(-240));
  return "以下文件各自最后一次修改后缺少有效验证：" + targets.join("、") +
    "。请单独运行对应检查，或用 read 并行读取列出的实际文件。读回可核对修改，但不能把读回编号作为独立原始证据引用。管道或复合命令的最终退出码不能证明各子命令成功。保留现有正文，无需重写报告或更新计划。";
}

export function checkInventory(
  coverage: Coverage, source: string, label: string, proofs: Proof[], gaps: string[], rows: readonly Readonly<Message>[],
  shared?: ReadonlyMap<string, Readonly<Message>>, hostAssigned?: true,
) {
  const counts:CoverageSummary={...buildCoverageSummary(coverage),
    ...(source!=="main"&&hostAssigned?{assignedItemsSettled:true as const}:{})};
  const byRef = new Map(proofs.filter(p => p.ok).map(p => [p.ref, p]));
  const bySeq=new Map(rows.filter(r=>r.role==="tool").map(r=>[r.seq,r]));
  let lookups = 0;
  for (const item of coverage.items) {
    if (item.status !== "verified" && item.status !== "unconfirmed") continue;
    const anchors = coverageAnchors(item);
    const valid = anchors.map(anchor => {
      const proof = byRef.get(anchor.ref ?? source + "#" + anchor.seq);
      const origin = anchor.ref && shared?.get(anchor.ref);
      const local = bySeq.get(anchor.seq);
      if (!proof || (!anchor.ref && anchor.receiptDigest && (!local || receiptDigest(local)!==anchor.receiptDigest)) ||
          (item.status === "unconfirmed" && (!item.optional || !item.reason || !anchor.evidence || !isSource(proof) || proof.navigationError)) ||
          (anchor.ref && (source !== "main" || !origin || origin.seq !== anchor.seq ||
           !(proof.tool.startsWith("browser_") || indexedReceipt(origin)) || proof.navigationError || !isSource(proof) || receiptDigest(origin) !== anchor.receiptDigest)))
        return;
      return { proof, anchor };
    });
    if (!valid.length || valid.some(v=>!v)) {
      gaps.push(item.id + " 缺少本轮有效的核查回执");
      continue;
    }
    // A multi-source item is covered only by ALL of its actual current
    // anchors. Do not promote a partly stale item via its first result.
    for(const match of valid) {
      const {proof,anchor:originalAnchor}=match!;
      const anchor = { id: clip(item.id, 60), ...(originalAnchor.evidence ? { quote: clip(originalAnchor.evidence, 120) } : {}) };
      const covers = proof.covers ??= [];
      if ((originalAnchor.ref || covers.length < 8) && !covers.some(c=>c.id===anchor.id&&c.quote===anchor.quote)) covers.push(anchor);
      const quote=originalAnchor.evidence;
      if (proof.readBackOf && quote && lookups++ < 8) {
        const earlier = rows.findLast(row => {
          if (!row.seq || row.seq <= coverage.since || row.seq >= originalAnchor.seq || row.role !== "tool") return false;
          const p = byRef.get(source + "#" + row.seq);
          return p && !p.readBackOf && p.tool !== "write" && p.tool !== "edit" && row.text?.includes(quote);
        });
        const original = earlier && byRef.get(source + "#" + earlier.seq);
        if (original && (original.covers ??= []).length < 8) original.covers.push(anchor);
      }
    }
  }
  if (checkCoverage(counts).length) gaps.push(label + " 覆盖检查未闭合，已核实 " + counts.verified + "/" + counts.total +
    "，待查 " + counts.pending + "，受阻 " + counts.blocked + (counts.reviewed ? "" : "，缺反向查漏") +
    " " + [...counts.next, ...counts.obstacles.map(o => o.id)].join("、"));
  return { ...counts, review: coverage.review };
}
