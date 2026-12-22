export type TaskSearchStatusFilter = "all" | "active" | "attention" | "waiting" | "ended";

export interface TaskSearchEntry {
  task: Record<string, any>;
  memberId?: string;
  memberName?: string;
}

export interface TaskSearchHit {
  id: string;
  memberId?: string;
  memberName?: string;
  title: string;
  status: string;
  createdAt: number;
  finishedAt?: number;
  chainSeq?: number;
  requesterName?: string;
  scheduleTemplateId?: string;
  runSeq?: number;
  silent?: boolean;
  isScheduleTemplate?: boolean;
  hitField: string;
  snippet: string;
  score: number;
  task: Record<string, any>;
}

const RUNNING_STATUSES = new Set(["running", "recovering"]);
const ATTENTION_STATUSES = new Set(["waiting", "approval"]);
const WAITING_STATUSES = new Set(["queued", "deferred", "review_paused"]);
const ENDED_STATUSES = new Set(["done", "stopped", "failed", "cancelled", "incomplete", "sealed"]);

function cleanLine(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

export function taskSearchTitle(task: Record<string, any>): string {
  const title = cleanLine(task?.title);
  if (title) return title;
  const text = cleanLine(task?.text);
  if (!text) return String(task?.id || "");
  return text.length > 90 ? text.slice(0, 89) + "…" : text;
}

export function matchesStatusFilter(status: string, filter: TaskSearchStatusFilter = "all"): boolean {
  if (!filter || filter === "all") return true;
  if (filter === "active") return RUNNING_STATUSES.has(status);
  if (filter === "attention") return ATTENTION_STATUSES.has(status);
  if (filter === "waiting") return WAITING_STATUSES.has(status);
  if (filter === "ended") return ENDED_STATUSES.has(status);
  return true;
}

function statusRank(status: string): number {
  if (ATTENTION_STATUSES.has(status)) return 0;
  if (RUNNING_STATUSES.has(status)) return 1;
  if (WAITING_STATUSES.has(status)) return 2;
  return 3;
}

function tokenizeQuery(query: string): string[] {
  return cleanLine(query).toLowerCase().split(" ").filter(Boolean);
}

function requesterNameOf(task: Record<string, any>): string {
  const req = task?.requester || task?.group?.requester;
  if (!req) return "";
  return req.kind === "employee" ? `热心市民「${req.name || ""}」` : String(req.name || "");
}

function buildSnippet(text: string, terms: string[], maxLen = 110): string {
  const normalized = cleanLine(text);
  if (!normalized) return "";
  if (!terms.length) return normalized.length > maxLen ? normalized.slice(0, maxLen - 1) + "…" : normalized;
  const lower = normalized.toLowerCase();
  let firstIdx = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (firstIdx < 0 || idx < firstIdx)) firstIdx = idx;
  }
  if (firstIdx < 0) return normalized.length > maxLen ? normalized.slice(0, maxLen - 1) + "…" : normalized;
  const lead = 28;
  const start = Math.max(0, firstIdx - lead);
  const end = Math.min(normalized.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < normalized.length ? "…" : "";
  return prefix + normalized.slice(start, end).trim() + suffix;
}

interface SearchBucket {
  label: string;
  weight: number;
  texts: string[];
}

function collectBuckets(entry: TaskSearchEntry): SearchBucket[] {
  const t = entry.task || {};
  const title = taskSearchTitle(t);
  const stepTexts: string[] = [];
  if (Array.isArray(t.stepOutputs)) {
    for (const s of t.stepOutputs) {
      if (!s) continue;
      if (s.label) stepTexts.push(String(s.label));
      if (s.text) stepTexts.push(String(s.text));
      if (s.preview?.title) stepTexts.push(String(s.preview.title));
      if (Array.isArray(s.files)) {
        for (const f of s.files) if (f?.name) stepTexts.push(String(f.name));
      }
    }
  }
  const progressTexts: string[] = [];
  if (Array.isArray(t.progress)) {
    for (const p of t.progress) if (p?.text) progressTexts.push(String(p.text));
  }
  const planTexts: string[] = [];
  if (Array.isArray(t.plan)) {
    for (const p of t.plan) {
      if (p?.title) planTexts.push(String(p.title));
      if (p?.text) planTexts.push(String(p.text));
    }
  }
  const fileTexts: string[] = [];
  if (Array.isArray(t.deliverableFiles)) {
    for (const f of t.deliverableFiles) if (f?.name) fileTexts.push(String(f.name));
  }
  if (t.preview?.title) fileTexts.push(String(t.preview.title));

  const idTexts = [String(t.id || "")];
  if (typeof t.chainSeq === "number") idTexts.push(`#${t.chainSeq}`);
  if (typeof t.runSeq === "number") idTexts.push(`#${t.runSeq}`);
  if (t.branchLabel) idTexts.push(String(t.branchLabel));

  const buckets: SearchBucket[] = [
    { label: "标题", weight: 100, texts: [title, ...(t.templateTitle ? [String(t.templateTitle)] : [])] },
    ...(t.chainTitle ? [{ label: "需求名", weight: 95, texts: [String(t.chainTitle)] }] : []),
    { label: "任务 ID", weight: 90, texts: idTexts },
    { label: "需求内容", weight: 70, texts: [String(t.text || "")] },
    { label: "交付结果", weight: 60, texts: [String(t.summary || ""), String(t.result || ""), String(t.completion || "")] },
    { label: "待处理", weight: 55, texts: [String(t.waiting || ""), String(t.approval || ""), String(t.queueReason || ""), String(t.checkpoint || ""), String(t.error || "")] },
    { label: "步骤产出", weight: 45, texts: stepTexts },
    { label: "进度动态", weight: 35, texts: progressTexts },
    { label: "执行计划", weight: 30, texts: planTexts },
    { label: "交付文件", weight: 30, texts: fileTexts },
    { label: "发起人", weight: 25, texts: [requesterNameOf(t)] },
  ];
  if (entry.memberName) buckets.push({ label: "热心市民", weight: 20, texts: [entry.memberName] });
  return buckets;
}

function fallbackPreview(task: Record<string, any>): string {
  const candidate =
    task?.status === "waiting" || task?.status === "review_paused" ? task.waiting
      : task?.status === "approval" ? task.approval
      : task?.summary || task?.result || task?.progress?.at?.(-1)?.text || task?.queueReason || task?.text || "";
  return buildSnippet(String(candidate || ""), [], 100);
}

export function searchTasks(
  entries: readonly TaskSearchEntry[],
  query: string,
  options: { status?: TaskSearchStatusFilter; memberId?: string; limit?: number; includeSilent?: boolean } = {},
): TaskSearchHit[] {
  const statusFilter = options.status || "all";
  const memberFilter = options.memberId || "";
  const limit = options.limit ?? 50;
  const includeSilent = options.includeSilent === true;
  const terms = tokenizeQuery(query);
  const hits: TaskSearchHit[] = [];

  for (const entry of entries) {
    const task = entry.task;
    if (!task?.id) continue;
    if (!includeSilent && task.scheduleTemplateId && task.silent === true) continue;
    if (memberFilter && entry.memberId !== memberFilter) continue;
    if (!matchesStatusFilter(task.status, statusFilter)) continue;

    const title = taskSearchTitle(task);
    const requesterName = requesterNameOf(task);
    const scheduleMeta = {
      ...(typeof task.scheduleTemplateId === "string" && task.scheduleTemplateId ? { scheduleTemplateId: task.scheduleTemplateId } : {}),
      ...(typeof task.runSeq === "number" ? { runSeq: task.runSeq } : {}),
      ...(task.silent === true ? { silent: true } : {}),
      ...(task.schedule?.repeat && !task.scheduleTemplateId ? { isScheduleTemplate: true } : {}),
    };

    if (!terms.length) {
      hits.push({
        id: task.id,
        memberId: entry.memberId,
        memberName: entry.memberName,
        title,
        status: task.status,
        createdAt: Number(task.createdAt) || 0,
        finishedAt: task.finishedAt ? Number(task.finishedAt) : undefined,
        chainSeq: typeof task.chainSeq === "number" ? task.chainSeq : undefined,
        requesterName: requesterName || undefined,
        ...scheduleMeta,
        hitField: "",
        snippet: fallbackPreview(task),
        score: 0,
        task,
      });
      continue;
    }

    const buckets = collectBuckets(entry);
    const corpus = buckets.flatMap((b) => b.texts).join("\n").toLowerCase();
    if (!terms.every((term) => corpus.includes(term))) continue;

    let bestScore = 0;
    let bestField = "";
    let bestText = "";

    for (const bucket of buckets) {
      let bucketMatched = false;
      for (const raw of bucket.texts) {
        if (!raw) continue;
        const lower = raw.toLowerCase();
        let matchedTerms = 0;
        let exactBonus = 0;
        for (const term of terms) {
          if (lower.includes(term)) {
            matchedTerms++;
            if (lower === term) exactBonus += 40;
            else if (lower.startsWith(term)) exactBonus += 15;
          }
        }
        if (matchedTerms > 0) {
          const score = bucket.weight + matchedTerms * 12 + exactBonus;
          if (score > bestScore) {
            bestScore = score;
            bestField = bucket.label;
            bestText = raw;
          }
          bucketMatched = true;
        }
      }
      if (bucketMatched && bucket.weight >= 90) bestScore += 10;
    }

    // If best match was only the title, still show a helpful content snippet beneath it.
    const snippet =
      bestField === "标题"
        ? fallbackPreview(task)
        : buildSnippet(bestText, terms, 110);

    hits.push({
      id: task.id,
      memberId: entry.memberId,
      memberName: entry.memberName,
      title,
      status: task.status,
      createdAt: Number(task.createdAt) || 0,
      finishedAt: task.finishedAt ? Number(task.finishedAt) : undefined,
      chainSeq: typeof task.chainSeq === "number" ? task.chainSeq : undefined,
      requesterName: requesterName || undefined,
      ...scheduleMeta,
      hitField: bestField,
      snippet,
      score: bestScore,
      task,
    });
  }

  hits.sort((a, b) => {
    if (terms.length && b.score !== a.score) return b.score - a.score;
    const ra = statusRank(a.status);
    const rb = statusRank(b.status);
    if (ra !== rb) return ra - rb;
    return (b.finishedAt || b.createdAt || 0) - (a.finishedAt || a.createdAt || 0);
  });

  return hits.slice(0, limit);
}

export function highlightParts(text: string, query: string): Array<{ text: string; match: boolean }> {
  const source = String(text || "");
  if (!source) return [];
  const terms = tokenizeQuery(query).filter((t) => t.length > 0);
  if (!terms.length) return [{ text: source, match: false }];
  const escaped = [...new Set(terms)].sort((a, b) => b.length - a.length).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(${escaped.join("|")})`, "ig");
  const out: Array<{ text: string; match: boolean }> = [];
  let last = 0;
  for (const m of source.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) out.push({ text: source.slice(last, idx), match: false });
    if (m[0]) out.push({ text: m[0], match: true });
    last = idx + m[0].length;
  }
  if (last < source.length) out.push({ text: source.slice(last), match: false });
  return out;
}
