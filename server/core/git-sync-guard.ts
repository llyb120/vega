import type { GitGuardHit, GitSyncOp } from "./shell-policy";

/**
 * General-purpose, workflow-agnostic Git branch sync & divergence guard.
 *
 * Solves the symmetric workspace-vs-remote mismatch problem without hardcoding any team's
 * branch naming or assuming either side is always right:
 * 1. Detects non-fast-forward remote rewrites (`remote_rewritten`), vanished remote branches
 *    (`remote_branch_deleted`), stale local base refs (`stale_base_ref`), and suspected
 *    cross-baseline rewrites (`diverged_rewrite_suspected`).
 * 2. Performs a symmetric Local vs Remote audit (mainline lineage, shared integration-branch
 *    pollution, and patch-id equivalence via `git cherry`) so it catches BOTH:
 *    - Workspace wrong / Remote right (e.g. user rebuilt a clean branch on remote while
 *      the workspace still sits on a polluted/stale branch), AND
 *    - Workspace right / Remote wrong (e.g. user accidentally rebuilt remote from a polluted
 *      or outdated base, or dropped verified commits from the workspace).
 * 3. Detects cross-baseline reverse merges (`reverse_integration_merge`) using live DAG
 *    topology (zero false positives on pure GitFlow, trunk-based, or syncing a shared branch).
 */

export interface GitRunResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type GitRunner = (
  dir: string,
  args: string[],
  opts?: { env?: Record<string, string>; timeoutMs?: number },
) => Promise<GitRunResult>;

export interface GitRepoSnapshot {
  dir: string;
  remote?: string;
  branch?: string;
  headSha?: string;
  baseBranch?: string;
  baseSha?: string;
  /** Last known `<remote>/<branch>` -> full commit SHA observed on remote/tracking refs. */
  remoteRefs: Record<string, string>;
  /** Remote branches (`<remote>/<branch>`) known to have been pushed in this task chain. */
  pushedBranches?: string[];
  /** Transient `<remote>/<branch>` entries explicitly deleted in the latest push op (stripped on persist). */
  removedRemoteBranches?: string[];
  updatedAt: number;
}

export type GitDivergenceAnomaly =
  | "remote_rewritten"
  | "remote_branch_deleted"
  | "stale_base_ref"
  | "stale_remote_ref"
  | "diverged_rewrite_suspected";

export type GitDivergenceAssessment =
  | "likely_remote_cleaner"
  | "likely_local_cleaner"
  | "clean_equivalent_rebase"
  | "already_merged_into_mainline"
  | "remote_deleted_unmerged"
  | "stale_ref_needs_fetch"
  | "ambiguous_both_sides";

export interface GitSideAudit {
  ref: string;
  sha?: string;
  exists: boolean;
  mainlineRef?: string;
  mainlineBaseSha?: string;
  aheadOfMainline?: number;
  integrationPolluted: boolean;
  pollutingBranches: string[];
  integrationCommitCount: number;
  /** Human-readable summaries (`<shortSha> <subject>`) of unique work commits on this side. */
  uniqueCommits: string[];
  /** Number of non-equivalent (`+`) work commits missing from the other side (via `git cherry`). */
  missingOnOtherCount: number;
  /** Number of patch-equivalent (`-`) commits already present on the other side with different SHA. */
  equivalentOnOtherCount: number;
}

export interface GitDivergenceDiagnosis {
  anomaly: GitDivergenceAnomaly;
  assessment: GitDivergenceAssessment;
  dir: string;
  remote: string;
  targetBranch: string;
  fingerprint: string;
  localSide: GitSideAudit;
  remoteSide: GitSideAudit;
  summary: string;
  safeAlternative: string;
  guidance: string;
}

export type GitSyncPreflightResult =
  | { ok: true }
  | {
      ok: false;
      mode: "approval_required";
      hit: GitGuardHit;
    }
  | {
      ok: false;
      mode: "divergence_check_required";
      hit: GitGuardHit;
      diagnosis: GitDivergenceDiagnosis;
    };

export interface GitPreflightCacheEntry {
  at: number;
  heads: Record<string, string>;
}

export interface GitSyncPreflightContext {
  runGit: GitRunner;
  windows?: boolean;
  defaultDir?: string;
  sshCommand?: string;
  /** Snapshots from the current task and ancestor tasks in the same chain, keyed by normalized dir. */
  snapshots?: Record<string, GitRepoSnapshot>;
  /** Short-TTL `ls-remote` cache shared within a session/tool runner. */
  remoteCache?: Map<string, GitPreflightCacheEntry>;
  /** Cache TTL in milliseconds (default 30s). */
  remoteCacheTtlMs?: number;
  /** Fingerprints already acknowledged by the user in the current task revision. */
  isAcknowledged?: (fingerprint: string) => Promise<boolean> | boolean;
  /** Fingerprints already explicitly approved via `task_request_approval(actionId)`. */
  isApproved?: (fingerprint: string) => Promise<boolean> | boolean;
}

const MAINLINE_EXACT_RE = /^(?:main|master|trunk|release|stable|prod|production)$/i;
const MAINLINE_PATTERN_RE = /^(?:releases?\/.+|rel\/.+|.+\/release)$/i;

const FEATURE_PREFIX_RE = /^(?:feat|feature|fix|bugfix|hotfix|chore|refactor|docs|perf|style|ci|build|wip|users?|personal)\//i;
const FEATURE_SEGMENT_RE = /\/(?:feat|feature|fix|bugfix|hotfix|chore|refactor|wip)\//i;

const INTEGRATION_EXACT_RE = /^(?:dev|develop|development|test|testing|qa|sit|uat|staging|stage|pre|preprod|pre-prod|integration|int)$/i;
const INTEGRATION_SUFFIX_RE = /\/(?:dev|develop|development|test|testing|qa|sit|uat|staging|stage|pre|preprod|pre-prod|integration|int)$/i;

const MAINLINE_PRIORITY = ["release", "main", "master", "prod", "production", "trunk", "stable"];
const REMOTE_CACHE_TTL_DEFAULT_MS = 30_000;
const HEX_SHA_RE = /^[0-9a-f]{40}$/i;

export function normalizeGitDir(dir: string | undefined, windows = false): string | undefined {
  if (!dir) return undefined;
  let norm = dir.trim().replaceAll("\\", "/");
  if (!norm) return undefined;
  if (norm.length > 1 && !/^[a-zA-Z]:\/$/.test(norm)) norm = norm.replace(/\/+$/, "");
  if (windows && /^[A-Z]:/.test(norm)) norm = norm[0].toLowerCase() + norm.slice(1);
  return norm || undefined;
}

export function stripRefNamespace(ref: string, remote = "origin"): string {
  let clean = ref.trim().replace(/^\+/, "");
  clean = clean.replace(/^refs\/heads\//, "");
  const remotePrefix = `refs/remotes/${remote}/`;
  if (clean.startsWith(remotePrefix)) clean = clean.slice(remotePrefix.length);
  else if (clean.startsWith(`${remote}/`)) clean = clean.slice(remote.length + 1);
  return clean;
}

export function isMainlineBranchName(shortName: string): boolean {
  const s = shortName.trim();
  if (!s) return false;
  if (FEATURE_PREFIX_RE.test(s) || FEATURE_SEGMENT_RE.test(s)) return false;
  return MAINLINE_EXACT_RE.test(s) || MAINLINE_PATTERN_RE.test(s);
}

export function isSharedIntegrationBranchName(shortName: string): boolean {
  const s = shortName.trim();
  if (!s) return false;
  if (isMainlineBranchName(s)) return false;
  if (FEATURE_PREFIX_RE.test(s) || FEATURE_SEGMENT_RE.test(s)) return false;
  return INTEGRATION_EXACT_RE.test(s) || INTEGRATION_SUFFIX_RE.test(s);
}

export function isFeatureOrWorkBranchName(shortName: string): boolean {
  const s = shortName.trim();
  if (!s) return false;
  return !isMainlineBranchName(s) && !isSharedIntegrationBranchName(s);
}

function shortSha(sha: string | undefined): string {
  return sha ? sha.slice(0, 9) : "(none)";
}

interface RepoState {
  topLevel: string;
  normDir: string;
  headSha: string;
  currentBranch?: string;
  remote?: string;
  upstreamBranch?: string;
  defaultBranch?: string;
  remoteRefs: Map<string, string>; // shortName (without remote/) -> sha
  localBranches: Map<string, string>; // shortName -> sha
}

async function readRepoState(
  rawDir: string,
  runGit: GitRunner,
  windows: boolean,
): Promise<RepoState | undefined> {
  const topRes = await runGit(rawDir, ["rev-parse", "--show-toplevel"]);
  if (!topRes.ok || !topRes.stdout.trim()) return undefined;
  const topLevel = topRes.stdout.trim().split(/\r?\n/)[0].trim();
  const normDir = normalizeGitDir(topLevel, windows) || topLevel;

  const headRes = await runGit(topLevel, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!headRes.ok || !HEX_SHA_RE.test(headRes.stdout.trim())) return undefined;
  const headSha = headRes.stdout.trim();

  const branchRes = await runGit(topLevel, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const currentBranch = branchRes.ok ? branchRes.stdout.trim() || undefined : undefined;

  let remote: string | undefined;
  let upstreamBranch: string | undefined;
  if (currentBranch) {
    const [remRes, mergeRes] = await Promise.all([
      runGit(topLevel, ["config", "--get", `branch.${currentBranch}.remote`]),
      runGit(topLevel, ["config", "--get", `branch.${currentBranch}.merge`]),
    ]);
    if (remRes.ok && remRes.stdout.trim()) remote = remRes.stdout.trim();
    if (mergeRes.ok && mergeRes.stdout.trim()) {
      upstreamBranch = mergeRes.stdout.trim().replace(/^refs\/heads\//, "");
    }
  }
  if (!remote) {
    const remotesRes = await runGit(topLevel, ["remote"]);
    if (remotesRes.ok && remotesRes.stdout.trim()) {
      const list = remotesRes.stdout.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (list.includes("origin")) remote = "origin";
      else if (list.length > 0) remote = list[0];
    }
  }

  const remoteRefs = new Map<string, string>();
  const localBranches = new Map<string, string>();
  let defaultBranch: string | undefined;

  const refsArgs = remote
    ? ["for-each-ref", "--format=%(refname)\t%(objectname)\t%(symref)", "refs/heads/", `refs/remotes/${remote}/`]
    : ["for-each-ref", "--format=%(refname)\t%(objectname)\t%(symref)", "refs/heads/"];
  const refsRes = await runGit(topLevel, refsArgs);
  if (refsRes.ok && refsRes.stdout.trim()) {
    const remotePrefix = remote ? `refs/remotes/${remote}/` : "";
    for (const line of refsRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [refname, sha, symref] = line.split("\t");
      if (!refname) continue;
      if (refname.startsWith("refs/heads/") && HEX_SHA_RE.test(sha || "")) {
        localBranches.set(refname.slice("refs/heads/".length), sha);
      } else if (remotePrefix && refname === `${remotePrefix}HEAD` && symref) {
        if (symref.startsWith(remotePrefix)) {
          defaultBranch = symref.slice(remotePrefix.length);
        }
      } else if (remotePrefix && refname.startsWith(remotePrefix) && HEX_SHA_RE.test(sha || "")) {
        remoteRefs.set(refname.slice(remotePrefix.length), sha);
      }
    }
  }

  return {
    topLevel,
    normDir,
    headSha,
    currentBranch,
    remote,
    upstreamBranch,
    defaultBranch,
    remoteRefs,
    localBranches,
  };
}

async function isAncestor(runGit: GitRunner, dir: string, ancestor: string, descendant: string): Promise<boolean> {
  if (!ancestor || !descendant) return false;
  if (ancestor === descendant) return true;
  const res = await runGit(dir, ["merge-base", "--is-ancestor", ancestor, descendant]);
  return res.ok && res.exitCode === 0;
}

async function mergeBase(runGit: GitRunner, dir: string, a: string, b: string): Promise<string | undefined> {
  const res = await runGit(dir, ["merge-base", a, b]);
  const out = res.ok ? res.stdout.trim().split(/\r?\n/)[0]?.trim() : undefined;
  return out && HEX_SHA_RE.test(out) ? out : undefined;
}

async function revListCount(runGit: GitRunner, dir: string, args: string[]): Promise<number> {
  const res = await runGit(dir, ["rev-list", "--count", ...args]);
  if (!res.ok) return 0;
  const n = Number.parseInt(res.stdout.trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

async function commitExists(runGit: GitRunner, dir: string, sha: string): Promise<boolean> {
  if (!HEX_SHA_RE.test(sha)) return false;
  const res = await runGit(dir, ["cat-file", "-e", `${sha}^{commit}`]);
  return res.ok && res.exitCode === 0;
}

async function resolveCommitSha(runGit: GitRunner, dir: string, ref: string): Promise<string | undefined> {
  const res = await runGit(dir, ["rev-parse", "--verify", `${ref}^{commit}`]);
  const out = res.ok ? res.stdout.trim() : undefined;
  return out && HEX_SHA_RE.test(out) ? out : undefined;
}

function findSnapshotForDir(
  snapshots: Record<string, GitRepoSnapshot> | undefined,
  normDir: string,
): GitRepoSnapshot | undefined {
  if (!snapshots) return undefined;
  if (snapshots[normDir]) return snapshots[normDir];
  const lower = normDir.toLowerCase();
  for (const [key, val] of Object.entries(snapshots)) {
    if (key.toLowerCase() === lower) return val;
  }
  return undefined;
}

async function probeLiveRemoteHeads(
  state: RepoState,
  branches: string[],
  ctx: GitSyncPreflightContext,
): Promise<{ reachable: boolean; heads: Record<string, string> }> {
  if (!state.remote || !branches.length) return { reachable: false, heads: {} };
  const unique = [...new Set(branches.filter(Boolean))];
  const cacheKey = `${state.normDir}\0${state.remote}\0${unique.slice().sort().join(",")}`;
  const ttl = ctx.remoteCacheTtlMs ?? REMOTE_CACHE_TTL_DEFAULT_MS;
  const cached = ctx.remoteCache?.get(cacheKey);
  if (cached && Date.now() - cached.at < ttl) {
    return { reachable: true, heads: cached.heads };
  }

  const refArgs = unique.map((b) => `refs/heads/${b}`);
  const env = ctx.sshCommand ? { GIT_SSH_COMMAND: ctx.sshCommand } : undefined;
  const res = await ctx.runGit(
    state.topLevel,
    ["ls-remote", "--heads", state.remote, ...refArgs],
    { env, timeoutMs: 6000 },
  );
  if (!res.ok) return { reachable: false, heads: {} };

  const heads: Record<string, string> = {};
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2 && HEX_SHA_RE.test(parts[0]) && parts[1].startsWith("refs/heads/")) {
      heads[parts[1].slice("refs/heads/".length)] = parts[0];
    }
  }
  ctx.remoteCache?.set(cacheKey, { at: Date.now(), heads });
  return { reachable: true, heads };
}

/**
 * Discovers mainline candidates dynamically from the repo's own refs + optional chain snapshot.
 * Never assumes a hardcoded workflow name if the repo uses another convention.
 */
function discoverMainlineCandidates(
  state: RepoState,
  snapshot: GitRepoSnapshot | undefined,
  excludeBranch?: string,
): Array<{ shortName: string; fullRef: string; sha: string }> {
  const candidates: Array<{ shortName: string; fullRef: string; sha: string; rank: number }> = [];
  const seen = new Set<string>();
  const add = (shortName: string, fullRef: string, sha: string, rank: number) => {
    if (!shortName || shortName === excludeBranch || seen.has(shortName)) return;
    seen.add(shortName);
    candidates.push({ shortName, fullRef, sha, rank });
  };

  if (snapshot?.baseBranch && state.remote) {
    const baseShort = stripRefNamespace(snapshot.baseBranch, state.remote);
    if (!isSharedIntegrationBranchName(baseShort)) {
      const sha = state.remoteRefs.get(baseShort) || state.localBranches.get(baseShort);
      if (sha) {
        const fullRef = state.remoteRefs.has(baseShort) ? `${state.remote}/${baseShort}` : baseShort;
        add(baseShort, fullRef, sha, 0);
      }
    }
  }

  if (state.defaultBranch && state.remote && !isSharedIntegrationBranchName(state.defaultBranch)) {
    const sha = state.remoteRefs.get(state.defaultBranch);
    if (sha) add(state.defaultBranch, `${state.remote}/${state.defaultBranch}`, sha, 1);
  }

  if (state.remote) {
    for (let i = 0; i < MAINLINE_PRIORITY.length; i++) {
      const name = MAINLINE_PRIORITY[i];
      const sha = state.remoteRefs.get(name);
      if (sha) add(name, `${state.remote}/${name}`, sha, 10 + i);
    }
    for (const [shortName, sha] of state.remoteRefs.entries()) {
      if (isMainlineBranchName(shortName)) {
        add(shortName, `${state.remote}/${shortName}`, sha, 50);
      }
    }
  }

  for (let i = 0; i < MAINLINE_PRIORITY.length; i++) {
    const name = MAINLINE_PRIORITY[i];
    const sha = state.localBranches.get(name);
    if (sha) add(name, name, sha, 100 + i);
  }

  candidates.sort((a, b) => a.rank - b.rank);
  return candidates.map(({ shortName, fullRef, sha }) => ({ shortName, fullRef, sha }));
}

function discoverSharedIntegrationRefs(
  state: RepoState,
  excludeMainlineNames: ReadonlySet<string>,
): Array<{ shortName: string; fullRef: string; sha: string }> {
  const out: Array<{ shortName: string; fullRef: string; sha: string }> = [];
  const seen = new Set<string>();
  if (state.remote) {
    for (const [shortName, sha] of state.remoteRefs.entries()) {
      if (excludeMainlineNames.has(shortName)) continue;
      if (isSharedIntegrationBranchName(shortName)) {
        seen.add(shortName);
        out.push({ shortName, fullRef: `${state.remote}/${shortName}`, sha });
      }
    }
  }
  for (const [shortName, sha] of state.localBranches.entries()) {
    if (seen.has(shortName) || excludeMainlineNames.has(shortName)) continue;
    if (isSharedIntegrationBranchName(shortName)) {
      out.push({ shortName, fullRef: shortName, sha });
    }
  }
  return out;
}

/**
 * Picks the mainline ref closest to `commitSha` (fewest commits ahead of that mainline).
 */
async function pickClosestMainline(
  state: RepoState,
  runGit: GitRunner,
  commitSha: string,
  candidates: Array<{ shortName: string; fullRef: string; sha: string }>,
): Promise<{ shortName: string; fullRef: string; sha: string; baseSha: string; ahead: number } | undefined> {
  let best: { shortName: string; fullRef: string; sha: string; baseSha: string; ahead: number } | undefined;
  for (const c of candidates.slice(0, 6)) {
    const mb = await mergeBase(runGit, state.topLevel, commitSha, c.sha);
    if (!mb) continue;
    const ahead = await revListCount(runGit, state.topLevel, [`${mb}..${commitSha}`]);
    if (!best || ahead < best.ahead) {
      best = { ...c, baseSha: mb, ahead };
    }
  }
  return best;
}

const MERGE_INTEGRATION_MSG_RE =
  /\bmerge\b.*(?:into\s+['"]?(?:[\w.-]+\/)*(?:dev|develop|development|test|testing|qa|sit|uat|staging|stage|integration)['"]?|remote-tracking\s+branch\s+['"]?[^/\s'"]+\/(?:[\w.-]+\/)*(?:dev|develop|development|test|testing|qa|sit|uat|staging|stage|integration)['"]?|branch\s+['"]?(?:[\w.-]+\/)*(?:dev|develop|development|test|testing|qa|sit|uat|staging|stage|integration)['"]?\s+into)/i;

/**
 * Audits one side (`local` or `remote`) symmetrically:
 * - Mainline base & distance
 * - Shared integration-branch pollution (commits from dev/test/staging not in mainline)
 * - Patch-id comparison via `git cherry` against the other side
 */
async function auditOneSide(
  state: RepoState,
  runGit: GitRunner,
  opts: {
    ref: string;
    sha?: string;
    otherSha?: string;
    mainlineCandidates: Array<{ shortName: string; fullRef: string; sha: string }>;
    integrationRefs: Array<{ shortName: string; fullRef: string; sha: string }>;
    targetBranch: string;
  },
): Promise<GitSideAudit> {
  if (!opts.sha) {
    return {
      ref: opts.ref,
      exists: false,
      integrationPolluted: false,
      pollutingBranches: [],
      integrationCommitCount: 0,
      uniqueCommits: [],
      missingOnOtherCount: 0,
      equivalentOnOtherCount: 0,
    };
  }

  const targetIsIntegration = isSharedIntegrationBranchName(opts.targetBranch);
  const closest = await pickClosestMainline(state, runGit, opts.sha, opts.mainlineCandidates);
  const pollutingBranches: string[] = [];
  let maxPollutionCount = 0;

  // Check whether this side carries commits from a foreign shared integration branch that are NOT in mainline.
  if (!targetIsIntegration && closest) {
    for (const intRef of opts.integrationRefs.slice(0, 8)) {
      if (intRef.shortName === opts.targetBranch) continue;
      const mbInt = await mergeBase(runGit, state.topLevel, opts.sha, intRef.sha);
      if (!mbInt) continue;
      const mbInMainline = await isAncestor(runGit, state.topLevel, mbInt, closest.sha);
      if (!mbInMainline) {
        const foreignCount = await revListCount(runGit, state.topLevel, [
          "--no-merges",
          `${closest.sha}..${mbInt}`,
        ]);
        if (foreignCount > 0) {
          const firstParentForeign = await revListCount(runGit, state.topLevel, [
            "--first-parent",
            `${closest.sha}..${intRef.sha}`,
          ]);
          const mbOnIntFirstParent = firstParentForeign > 0
            ? await isOnFirstParentChain(runGit, state.topLevel, mbInt, intRef.sha, closest.sha)
            : false;
          if (mbOnIntFirstParent) {
            pollutingBranches.push(intRef.fullRef);
            if (foreignCount > maxPollutionCount) maxPollutionCount = foreignCount;
          }
        }
      }
    }
    // Secondary proof when an integration branch itself was deleted/rebuilt out-of-band:
    // inspect merge commit subjects in `<mainline>..<sha>` for integration-branch merge history.
    if (!pollutingBranches.length && closest.ahead > 1) {
      const mergeLog = await runGit(state.topLevel, [
        "log",
        "--merges",
        "--max-count=20",
        "--format=%s",
        `${closest.sha}..${opts.sha}`,
      ]);
      if (mergeLog.ok && mergeLog.stdout.trim()) {
        const matched = mergeLog.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => MERGE_INTEGRATION_MSG_RE.test(s));
        if (matched.length > 0) {
          pollutingBranches.push("integration-history");
          maxPollutionCount = Math.max(maxPollutionCount, matched.length);
        }
      }
    }
  }

  let missingOnOtherCount = 0;
  let equivalentOnOtherCount = 0;
  let uniqueCommits: string[] = [];

  if (opts.otherSha && opts.otherSha !== opts.sha) {
    // Use `git cherry <other> <this> [<limit>]` so mainline base commits don't pollute patch comparison.
    const cherryArgs = closest?.baseSha
      ? ["cherry", "-v", opts.otherSha, opts.sha, closest.baseSha]
      : ["cherry", "-v", opts.otherSha, opts.sha];
    const cherryRes = await runGit(state.topLevel, cherryArgs);
    if (cherryRes.ok && cherryRes.stdout.trim()) {
      for (const line of cherryRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith("+ ")) {
          missingOnOtherCount++;
          if (uniqueCommits.length < 6) {
            const body = trimmed.slice(2).trim();
            const space = body.indexOf(" ");
            const sha = space > 0 ? body.slice(0, 9) : body.slice(0, 9);
            const subj = space > 0 ? body.slice(space + 1).trim() : "";
            uniqueCommits.push(subj ? `${sha} ${subj}` : sha);
          }
        } else if (trimmed.startsWith("- ")) {
          equivalentOnOtherCount++;
        }
      }
    }
  } else if (!opts.otherSha && closest) {
    // Remote deleted: inspect unmerged commits relative to mainline.
    const cherryRes = await runGit(state.topLevel, ["cherry", "-v", closest.sha, opts.sha]);
    if (cherryRes.ok && cherryRes.stdout.trim()) {
      for (const line of cherryRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith("+ ")) {
          missingOnOtherCount++;
          if (uniqueCommits.length < 6) {
            const body = trimmed.slice(2).trim();
            const space = body.indexOf(" ");
            const sha = space > 0 ? body.slice(0, 9) : body.slice(0, 9);
            const subj = space > 0 ? body.slice(space + 1).trim() : "";
            uniqueCommits.push(subj ? `${sha} ${subj}` : sha);
          }
        } else if (trimmed.startsWith("- ")) {
          equivalentOnOtherCount++;
        }
      }
    }
  }

  return {
    ref: opts.ref,
    sha: opts.sha,
    exists: true,
    ...(closest
      ? {
          mainlineRef: closest.fullRef,
          mainlineBaseSha: closest.baseSha,
          aheadOfMainline: closest.ahead,
        }
      : {}),
    integrationPolluted: pollutingBranches.length > 0,
    pollutingBranches,
    integrationCommitCount: maxPollutionCount,
    uniqueCommits,
    missingOnOtherCount,
    equivalentOnOtherCount,
  };
}

/**
 * Checks whether `candidateSha` lies on `integrationTip`'s first-parent spine after `mainlineSha`.
 * This cleanly distinguishes:
 * - "feature branch was cut from dev / merged dev into feature" -> `mbInt` IS on dev's first-parent spine (TRUE, polluted!)
 * - "clean feature branch was normally merged into dev via --no-ff" -> `mbInt` is on the 2nd-parent feature side (FALSE, clean!)
 */
async function isOnFirstParentChain(
  runGit: GitRunner,
  dir: string,
  candidateSha: string,
  integrationTip: string,
  mainlineSha: string,
): Promise<boolean> {
  if (candidateSha === integrationTip) return true;
  const res = await runGit(dir, [
    "rev-list",
    "--first-parent",
    "--max-count=300",
    `${mainlineSha}..${integrationTip}`,
  ]);
  if (!res.ok || !res.stdout.trim()) return false;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.trim() === candidateSha) return true;
  }
  return false;
}

/**
 * Inspects reflog of `refs/remotes/<remote>/<branch>` to detect whether the remote-tracking ref
 * experienced a non-fast-forward rewrite (forced update) that local `localSha` has not aligned to.
 */
async function detectReflogRewrite(
  state: RepoState,
  runGit: GitRunner,
  remoteBranch: string,
  localSha: string,
  remoteSha: string,
): Promise<{ rewritten: boolean; prevSha?: string }> {
  if (!state.remote) return { rewritten: false };
  const trackingRef = `refs/remotes/${state.remote}/${remoteBranch}`;
  const res = await runGit(state.topLevel, ["reflog", "show", "--format=%H\t%gs", "-n", "6", trackingRef]);
  if (!res.ok || !res.stdout.trim()) return { rewritten: false };
  const entries = res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [sha, ...rest] = line.split("\t");
      return { sha: sha?.trim() || "", msg: rest.join("\t") };
    })
    .filter((e) => HEX_SHA_RE.test(e.sha));
  if (entries.length < 2) return { rewritten: false };

  for (let i = 0; i < entries.length - 1; i++) {
    const newer = entries[i];
    const older = entries[i + 1];
    if (newer.sha === older.sha) continue;
    const isFF = await isAncestor(runGit, state.topLevel, older.sha, newer.sha);
    if (!isFF) {
      // Remote ref was non-FF rewritten from `older.sha` -> `newer.sha`.
      // Only treat as active conflict if local has NOT aligned cleanly to `remoteSha`:
      // either `remoteSha` is not an ancestor of `localSha` (diverged), OR `localSha` still carries `older.sha`
      // (the discarded commit that remote rolled back).
      const remoteInLocal = await isAncestor(runGit, state.topLevel, remoteSha, localSha);
      const discardedInLocal = await isAncestor(runGit, state.topLevel, older.sha, localSha);
      if (!remoteInLocal || discardedInLocal) {
        return { rewritten: true, prevSha: older.sha };
      }
      return { rewritten: false };
    }
  }
  return { rewritten: false };
}

/**
 * Checks whether a `merge` / `pull` command reverse-merges a foreign shared integration/env branch
 * into a clean feature/fix branch using live DAG topology.
 */
async function checkReverseIntegrationMerge(
  op: GitSyncOp,
  state: RepoState,
  snapshot: GitRepoSnapshot | undefined,
  ctx: GitSyncPreflightContext,
): Promise<GitGuardHit | undefined> {
  if (op.op !== "merge" && op.op !== "pull") return undefined;
  if (!state.currentBranch || !isFeatureOrWorkBranchName(state.currentBranch)) return undefined;

  const remote = op.remote || state.remote || "origin";
  const rawTargets: string[] = [];
  if (op.op === "merge") {
    if (op.refs.length) rawTargets.push(...op.refs);
    else if (state.upstreamBranch) rawTargets.push(`${remote}/${state.upstreamBranch}`);
  } else {
    if (op.refs.length) {
      for (const r of op.refs) {
        const clean = r.includes(":") ? r.split(":")[0] : r;
        rawTargets.push(clean.includes("/") && state.remoteRefs.has(stripRefNamespace(clean, remote)) ? clean : `${remote}/${clean}`);
      }
    } else if (state.upstreamBranch) {
      rawTargets.push(`${remote}/${state.upstreamBranch}`);
    }
  }

  for (const rawRef of rawTargets) {
    const targetShort = stripRefNamespace(rawRef, remote);
    if (!targetShort || targetShort === state.currentBranch) continue;
    if (!isSharedIntegrationBranchName(targetShort)) continue;

    // If the task snapshot explicitly recorded that this feature branch WAS cut from `targetShort`, allow it.
    if (snapshot?.baseBranch && stripRefNamespace(snapshot.baseBranch, remote) === targetShort) {
      continue;
    }

    const targetSha =
      (await resolveCommitSha(ctx.runGit, state.topLevel, rawRef)) ||
      state.remoteRefs.get(targetShort) ||
      state.localBranches.get(targetShort);
    if (!targetSha) continue;

    const mainlineCandidates = discoverMainlineCandidates(state, snapshot, targetShort);
    // Pure single-branch or GitFlow repo where the integration branch IS the repo default and no distinct mainline exists.
    if (!mainlineCandidates.length) continue;

    const closestMainline = await pickClosestMainline(state, ctx.runGit, state.headSha, mainlineCandidates);
    const mainline = closestMainline || mainlineCandidates[0];
    if (!mainline) continue;

    const foreignInTarget = await revListCount(ctx.runGit, state.topLevel, [`${mainline.sha}..${targetSha}`]);
    const newToHead = await revListCount(ctx.runGit, state.topLevel, [`${state.headSha}..${targetSha}`]);
    if (foreignInTarget === 0 || newToHead === 0) continue;

    // Universal DAG proof:
    // 1. If snapshot explicitly anchored this branch on mainline (not targetShort) -> PROVEN.
    // 2. Otherwise check `merge-base(HEAD, targetSha)`: if it is an ancestor of `mainline.sha`,
    //    then `HEAD` carries ZERO foreign commits from `targetShort` (it was cut from mainline, not from `targetShort`).
    //    In pure GitFlow (`feat` cut from `develop` ahead of `main`), `merge-base(HEAD, develop)` is NOT an ancestor of `main`,
    //    so GitFlow passes with zero false positives!
    const snapshotAnchoredElsewhere =
      Boolean(snapshot?.baseBranch) && stripRefNamespace(snapshot!.baseBranch!, remote) !== targetShort;
    let anchoredCleanlyOnMainline = snapshotAnchoredElsewhere;
    if (!anchoredCleanlyOnMainline) {
      const mb = await mergeBase(ctx.runGit, state.topLevel, state.headSha, targetSha);
      if (mb && (await isAncestor(ctx.runGit, state.topLevel, mb, mainline.sha))) {
        anchoredCleanlyOnMainline = true;
      }
    }
    if (!anchoredCleanlyOnMainline) continue;

    const fingerprint = `git:reverse_integration_merge:${state.normDir}:${state.currentBranch}<-${targetShort}`;
    if (ctx.isApproved && (await ctx.isApproved(fingerprint))) continue;

    const displayTarget = rawRef.includes("/") ? rawRef : `${remote}/${targetShort}`;
    return {
      kind: "reverse_integration_merge",
      fingerprint,
      targetRef: displayTarget,
      dir: state.normDir,
      segment: op.segment,
      summary: `将共享集成/环境分支 ${displayTarget}（含 ${foreignInTarget} 个未进入 ${mainline.fullRef} 的提交）反向合入功能分支 ${state.currentBranch}（会污染功能分支基线）`,
      safeAlternative: `保持功能分支 ${state.currentBranch} 锚定原基线 ${mainline.fullRef} 不动；如需将本次提交合入 ${displayTarget}，请先拉取最新 ${displayTarget}，改用 git checkout --detach ${displayTarget} 或 git worktree add --detach <临时目录> ${displayTarget} 后仅 cherry-pick 本次任务提交并正常推送，完成后清理临时 worktree。`,
    };
  }

  return undefined;
}

function buildSymmetricDiagnosis(opts: {
  anomaly: GitDivergenceAnomaly;
  dir: string;
  remote: string;
  targetBranch: string;
  localSide: GitSideAudit;
  remoteSide: GitSideAudit;
  localBaseNewer?: boolean;
  remoteBaseNewer?: boolean;
}): GitDivergenceDiagnosis {
  const { anomaly, dir, remote, targetBranch, localSide, remoteSide, localBaseNewer, remoteBaseNewer } = opts;
  const fpLocal = shortSha(localSide.sha);
  const fpRemote = shortSha(remoteSide.sha);
  const fingerprint = `git:branch_divergence_conflict:${dir}:${targetBranch}:${anomaly}:${fpLocal}..${fpRemote}`;

  let assessment: GitDivergenceAssessment = "ambiguous_both_sides";
  let summary = "";
  let safeAlternative = "";
  let guidance = "";

  if (anomaly === "remote_branch_deleted") {
    if (localSide.missingOnOtherCount === 0 && localSide.mainlineRef) {
      assessment = "already_merged_into_mainline";
      summary = `远端分支 ${remote}/${targetBranch} 已不存在，但本地分支 ${localSide.ref}（${fpLocal}）的改动均已包含在 ${localSide.mainlineRef} 中（属于已合入清理场景）。`;
      safeAlternative = `不要重推已结束生命周期的旧分支 ${targetBranch}；请先拉取最新 ${localSide.mainlineRef}，基于最新主干/发版基线新建功能分支继续。`;
      guidance = `远端分支已被清理且本地无未合入改动；若确认开启新开发，直接从最新 ${localSide.mainlineRef} 新建分支即可，若怀疑误删请向用户确认。`;
    } else {
      assessment = "remote_deleted_unmerged";
      const pollutionNote = localSide.integrationPolluted
        ? `；且本地分支混入了共享集成分支提交（${localSide.pollutingBranches.join("、")}）`
        : "";
      summary = `远端分支 ${remote}/${targetBranch} 已消失，但本地工作区分支 ${localSide.ref}（${fpLocal}）仍有 ${localSide.missingOnOtherCount} 个未合入主干的提交${pollutionNote}。`;
      safeAlternative = `切勿盲目把旧本地分支重推回远端，也不要直接删除本地分支；请保留本地快照（git branch backup/${targetBranch.replaceAll("/", "-")}-local HEAD）并通过 task_ask_user 向用户核实：远端是被废弃/准备换基线重建，还是误删？`;
      guidance = `请通过 task_ask_user 附上本地未合入提交清单与基线状态，让用户确认：① 废弃旧分支并基于新基线重做（可选是否迁移指定提交）；② 远端为误删，恢复或另建新分支推送。`;
    }
  } else if (anomaly === "stale_base_ref" || anomaly === "stale_remote_ref") {
    assessment = "stale_ref_needs_fetch";
    summary = `本地引用 ${localSide.ref}（${fpLocal}）与远端实时状态 ${remote}/${targetBranch}（${fpRemote}）不一致，尚未拉取最新远端对象，无法判断是正常快进还是非快进重建。`;
    safeAlternative = `先执行显式拉取并检查退出码：git fetch --no-tags --prune ${remote} +refs/heads/${targetBranch}:refs/remotes/${remote}/${targetBranch}（拉取失败须先解决凭据/网络问题，严禁基于陈旧缓存引用建分支或合并）。`;
    guidance = `先使用显式 refspec 刷新远端追踪引用后再继续；刷新后宿主将自动判别是正常快进还是远端历史重建。`;
  } else {
    // `remote_rewritten` or `diverged_rewrite_suspected`
    if (
      !remoteSide.integrationPolluted &&
      localSide.missingOnOtherCount === 0 &&
      (localSide.integrationPolluted || remoteBaseNewer || localSide.equivalentOnOtherCount > 0)
    ) {
      assessment = "clean_equivalent_rebase";
      summary = `远端 ${remote}/${targetBranch}（${fpRemote}）已非快进重建，但与本地 ${localSide.ref}（${fpLocal}）逐提交 patch-id 对比显示：本地 0 个独有改动丢失（${localSide.equivalentOnOtherCount} 个提交已在远端等价存在），且远端基线干净。`;
      safeAlternative = `不要把 ${remote}/${targetBranch} 反向 merge 到旧本地分支（会导致提交重复或带回旧基线）；建议先保留本地只读备份（git branch backup/${targetBranch.replaceAll("/", "-")}-local HEAD），再基于 ${remote}/${targetBranch}（${fpRemote}）新建分支或 worktree 继续（如需原地重置同名分支再走审批）。`;
      guidance = `远端属于无损重建/rebase，优先切换到基于 ${remote}/${targetBranch} 的新分支/worktree 继续并同步告知用户；切勿原地 merge 污染历史。`;
    } else if (localSide.integrationPolluted && !remoteSide.integrationPolluted) {
      assessment = "likely_remote_cleaner";
      summary = `远端 ${remote}/${targetBranch}（${fpRemote}）发生了非快进重建。双向体检显示：本地分支混入了共享集成分支提交（${localSide.pollutingBranches.join("、")}），远端分支基线更干净（${remoteSide.mainlineRef || "主干"}）；本地另有 ${localSide.missingOnOtherCount} 个独有提交未在远端出现。`;
      safeAlternative = `严禁把远端 merge 进被污染的本地分支，也严禁直接强推覆盖远端。请保留本地只读备份，通过 task_ask_user 附上两边对比请用户确认：① 以远端干净基线新建分支/工作树并仅迁移本地本需求提交；② 以远端为准重做（不迁移旧提交）；③ 保留本地分支。`;
      guidance = `本地大概率基线有污染、远端更干净，但仍须向用户确认是否迁移本地独有提交（避免把用户刻意废弃的实现重新搬回去）。`;
    } else if (
      (!localSide.integrationPolluted && remoteSide.integrationPolluted) ||
      (!localSide.integrationPolluted &&
        !remoteSide.integrationPolluted &&
        Boolean(localBaseNewer) &&
        localSide.missingOnOtherCount > 0)
    ) {
      assessment = "likely_local_cleaner";
      const remoteIssue = remoteSide.integrationPolluted
        ? `远端混入了共享集成分支提交（${remoteSide.pollutingBranches.join("、")}）`
        : `远端基于更旧的主干基线（${shortSha(remoteSide.mainlineBaseSha)} vs 本地 ${shortSha(localSide.mainlineBaseSha)}）`;
      summary = `【反向预警】远端 ${remote}/${targetBranch}（${fpRemote}）发生了非快进重建，但双向体检显示本地工作区分支（${fpLocal}）反而更干净：${remoteIssue}，且远端缺失本地 ${localSide.missingOnOtherCount} 个提交。`;
      safeAlternative = `切勿盲目重置本地或跟随远端错误基线继续开发，也不要未经授权强推覆盖远端；请立即通过 task_ask_user 向用户展示本地 vs 远端基线与丢失提交清单，确认是否是远端重建选错了基线/漏了提交。`;
      guidance = `很可能是本地正确、远端重建有误！请务必通过 task_ask_user 亮出双向对比证据提醒用户拍板：① 以本地干净分支为准（另推新分支或由用户授权同步）；② 远端是刻意调整，改按远端继续（先备份本地旧分支）。`;
    } else {
      assessment = "ambiguous_both_sides";
      summary = `本地 ${localSide.ref}（${fpLocal}）与远端 ${remote}/${targetBranch}（${fpRemote}）存在非快进重建分叉：本地独有 ${localSide.missingOnOtherCount} 个提交，远端独有 ${remoteSide.missingOnOtherCount} 个提交，单凭基线无法自动判定哪一侧为准。`;
      safeAlternative = `切勿擅自重置本地或把两边直接 merge/强推；请通过 task_ask_user 列出本地独有提交与远端独有提交清单，由用户拍板以哪一侧为基准，切换前先保留本地备份分支。`;
      guidance = `双方均存在独有改动，请通过 task_ask_user 双向呈现证据请用户选择基准方案。`;
    }
  }

  return {
    anomaly,
    assessment,
    dir,
    remote,
    targetBranch,
    fingerprint,
    localSide,
    remoteSide,
    summary,
    safeAlternative,
    guidance,
  };
}

/**
 * Resolves the remote branch name that genuinely serves as `state.currentBranch`'s remote counterpart.
 * When `git checkout -b <feat> origin/release` (or `origin/dev`) runs with Git's default
 * `branch.autoSetupMerge=true`, Git sets `branch.<feat>.merge` to the base mainline/integration branch.
 * That base branch is the fork point, NOT the feature branch's own remote counterpart.
 */
function resolveTrackedRemoteBranch(state: RepoState): string | undefined {
  if (!state.upstreamBranch) return undefined;
  if (state.upstreamBranch === state.currentBranch) return state.upstreamBranch;
  if (
    state.currentBranch &&
    isFeatureOrWorkBranchName(state.currentBranch) &&
    !isFeatureOrWorkBranchName(state.upstreamBranch)
  ) {
    return undefined;
  }
  return state.upstreamBranch;
}

/**
 * Checks whether the current local branch (or the `baseRef` of `branch_create`) has experienced
 * a remote non-FF rewrite, remote deletion, stale remote ref, or suspected cross-baseline rebuild.
 */
async function checkBranchSyncDivergence(
  op: GitSyncOp,
  state: RepoState,
  snapshot: GitRepoSnapshot | undefined,
  ctx: GitSyncPreflightContext,
): Promise<{ hit: GitGuardHit; diagnosis: GitDivergenceDiagnosis } | undefined> {
  if (op.op === "fetch") return undefined;
  if (!state.remote) return undefined;
  const remote = op.remote || state.remote;

  // Case A: `branch_create` (`git switch -c <new> <baseRef>` / `git checkout -b` / `git worktree add`)
  if (op.op === "branch_create") {
    if (!op.baseRef) {
      // Creating a branch from HEAD: allow pure local backup branches (e.g. `backup/...`) unconditionally!
      if (op.newBranch && /^(?:backup|bak|snapshot|save)[/-]/i.test(op.newBranch)) return undefined;
      // Otherwise fall through to inspect currentBranch below only if creating non-backup work branch from diverged HEAD.
    } else {
      const baseRef = op.baseRef.trim();
      if (HEX_SHA_RE.test(baseRef)) return undefined; // Explicit commit SHA is deterministic & intentional.
      const baseShort = stripRefNamespace(baseRef, remote);
      const isRemoteRefSyntax =
        baseRef.startsWith(`${remote}/`) || baseRef.startsWith(`refs/remotes/${remote}/`);
      const isLocalBranchRef = !isRemoteRefSyntax && state.localBranches.has(baseShort);
      if (!isRemoteRefSyntax && !isLocalBranchRef) return undefined;

      const localBaseSha = isLocalBranchRef
        ? state.localBranches.get(baseShort)
        : state.remoteRefs.get(baseShort);
      if (!localBaseSha) return undefined;

      const remoteTrackingSha = state.remoteRefs.get(baseShort);
      const prevSnapSha = snapshot?.remoteRefs?.[`${remote}/${baseShort}`];
      const liveProbe = await probeLiveRemoteHeads(state, [baseShort], ctx);
      const liveSha = liveProbe.reachable ? liveProbe.heads[baseShort] : undefined;

      const mainlineCandidates = discoverMainlineCandidates(state, snapshot, baseShort);
      const mainlineNames = new Set(mainlineCandidates.map((m) => m.shortName));
      const integrationRefs = discoverSharedIntegrationRefs(state, mainlineNames);

      // 1. Live remote says base branch was deleted!
      if (liveProbe.reachable && !liveSha && (remoteTrackingSha || prevSnapSha)) {
        const localSide = await auditOneSide(state, ctx.runGit, {
          ref: baseRef,
          sha: localBaseSha,
          mainlineCandidates,
          integrationRefs,
          targetBranch: baseShort,
        });
        const remoteSide = await auditOneSide(state, ctx.runGit, {
          ref: `${remote}/${baseShort}`,
          mainlineCandidates,
          integrationRefs,
          targetBranch: baseShort,
        });
        const diagnosis = buildSymmetricDiagnosis({
          anomaly: "remote_branch_deleted",
          dir: state.normDir,
          remote,
          targetBranch: baseShort,
          localSide,
          remoteSide,
        });
        if (await isCleared(diagnosis.fingerprint, ctx)) return undefined;
        return toDivergenceBlock(op, state, diagnosis);
      }

      // 2. Live remote has moved beyond localBaseSha
      if (liveProbe.reachable && liveSha && liveSha !== localBaseSha) {
        const liveInObjects = await commitExists(ctx.runGit, state.topLevel, liveSha);
        if (!liveInObjects) {
          // Local tracking/branch ref is stale vs live remote — require fresh fetch before cutting a branch from it!
          const localSide = await auditOneSide(state, ctx.runGit, {
            ref: baseRef,
            sha: localBaseSha,
            mainlineCandidates,
            integrationRefs,
            targetBranch: baseShort,
          });
          const remoteSide: GitSideAudit = {
            ref: `${remote}/${baseShort}`,
            sha: liveSha,
            exists: true,
            integrationPolluted: false,
            pollutingBranches: [],
            integrationCommitCount: 0,
            uniqueCommits: [],
            missingOnOtherCount: 0,
            equivalentOnOtherCount: 0,
          };
          const diagnosis = buildSymmetricDiagnosis({
            anomaly: "stale_base_ref",
            dir: state.normDir,
            remote,
            targetBranch: baseShort,
            localSide,
            remoteSide,
          });
          if (await isCleared(diagnosis.fingerprint, ctx)) return undefined;
          return toDivergenceBlock(op, state, diagnosis);
        }

        // `liveSha` exists locally: check whether localBaseSha is ancestor of liveSha (stale) or non-FF diverged (rewritten)!
        const localInLive = await isAncestor(ctx.runGit, state.topLevel, localBaseSha, liveSha);
        if (!localInLive) {
          return await buildAndMaybeReturnDivergence(
            op,
            state,
            remote,
            baseShort,
            baseRef,
            localBaseSha,
            liveSha,
            "remote_rewritten",
            mainlineCandidates,
            integrationRefs,
            ctx,
          );
        }
        // Local branch or tracking ref is strictly behind remote (`release` or `origin/release` behind live remote)
        const localSide = await auditOneSide(state, ctx.runGit, {
          ref: baseRef,
          sha: localBaseSha,
          otherSha: liveSha,
          mainlineCandidates,
          integrationRefs,
          targetBranch: baseShort,
        });
        const remoteSide = await auditOneSide(state, ctx.runGit, {
          ref: `${remote}/${baseShort}`,
          sha: liveSha,
          otherSha: localBaseSha,
          mainlineCandidates,
          integrationRefs,
          targetBranch: baseShort,
        });
        const diagnosis = buildSymmetricDiagnosis({
          anomaly: "stale_base_ref",
          dir: state.normDir,
          remote,
          targetBranch: baseShort,
          localSide,
          remoteSide,
        });
        if (await isCleared(diagnosis.fingerprint, ctx)) return undefined;
        return toDivergenceBlock(op, state, diagnosis);
      }

      // 3. Offline/no-live fallback: if using local branch `S`, compare against local `origin/S`
      if (isLocalBranchRef && remoteTrackingSha && remoteTrackingSha !== localBaseSha) {
        const localInRemote = await isAncestor(ctx.runGit, state.topLevel, localBaseSha, remoteTrackingSha);
        const remoteInLocal = await isAncestor(ctx.runGit, state.topLevel, remoteTrackingSha, localBaseSha);
        if (!localInRemote && !remoteInLocal) {
          return await buildAndMaybeReturnDivergence(
            op,
            state,
            remote,
            baseShort,
            baseRef,
            localBaseSha,
            remoteTrackingSha,
            "remote_rewritten",
            mainlineCandidates,
            integrationRefs,
            ctx,
          );
        }
      }
      return undefined;
    }
  }

  // Case B: Active local branch `currentBranch` on commit / merge / pull / rebase / cherry-pick / push
  if (!state.currentBranch) return undefined;
  const currentBranch = state.currentBranch;

  const trackedUpstream = resolveTrackedRemoteBranch(state);
  const targetBranch = trackedUpstream || currentBranch;

  // Safe non-destructive escape: pushing local work to a brand-new remote branch name distinct from `currentBranch` / `targetBranch`
  // (e.g., user chose "keep local clean branch and push under a new name").
  if (op.op === "push" && op.refs.length > 0) {
    const allNewDistinctRefs = op.refs.every((spec) => {
      const bare = spec.replace(/^\+/, "").trim();
      if (!bare || bare.startsWith(":")) return false;
      const colon = bare.indexOf(":");
      const rawDst = colon >= 0 ? bare.slice(colon + 1).trim() : bare;
      if (!rawDst || rawDst.startsWith("refs/tags/")) return false;
      const dst = rawDst === "HEAD" ? currentBranch : stripRefNamespace(rawDst, remote);
      return (
        Boolean(dst) &&
        dst !== currentBranch &&
        dst !== targetBranch &&
        !state.remoteRefs.has(dst) &&
        !snapshot?.pushedBranches?.includes(`${remote}/${dst}`)
      );
    });
    if (allNewDistinctRefs) return undefined;
  }

  const localSha = state.headSha;
  const trackingSha = state.remoteRefs.get(targetBranch);
  const snapKey = `${remote}/${targetBranch}`;
  const prevSnapSha = snapshot?.remoteRefs?.[snapKey];
  const wasPushedInFrame = Boolean(snapshot?.pushedBranches?.includes(snapKey));
  const hadRemoteRelationship = Boolean(trackingSha || trackedUpstream || prevSnapSha || wasPushedInFrame);

  const liveProbe = await probeLiveRemoteHeads(state, [targetBranch], ctx);
  const liveSha = liveProbe.reachable ? liveProbe.heads[targetBranch] : undefined;

  // Brand-new local-only branch with no remote counterpart anywhere -> zero false positives!
  if (!hadRemoteRelationship && !liveSha) return undefined;

  const mainlineCandidates = discoverMainlineCandidates(state, snapshot, targetBranch);
  const mainlineNames = new Set(mainlineCandidates.map((m) => m.shortName));
  const integrationRefs = discoverSharedIntegrationRefs(state, mainlineNames);

  // 1. Remote branch deleted!
  if (
    hadRemoteRelationship &&
    ((liveProbe.reachable && !liveSha) || (!liveProbe.reachable && !trackingSha && (Boolean(trackedUpstream) || wasPushedInFrame)))
  ) {
    const localSide = await auditOneSide(state, ctx.runGit, {
      ref: state.currentBranch,
      sha: localSha,
      mainlineCandidates,
      integrationRefs,
      targetBranch,
    });
    const remoteSide = await auditOneSide(state, ctx.runGit, {
      ref: `${remote}/${targetBranch}`,
      mainlineCandidates,
      integrationRefs,
      targetBranch,
    });
    const diagnosis = buildSymmetricDiagnosis({
      anomaly: "remote_branch_deleted",
      dir: state.normDir,
      remote,
      targetBranch,
      localSide,
      remoteSide,
    });
    if (await isCleared(diagnosis.fingerprint, ctx)) return undefined;
    return toDivergenceBlock(op, state, diagnosis);
  }

  // Determine the best remote SHA we can inspect locally
  let remoteSha = trackingSha;
  if (liveProbe.reachable && liveSha) {
    if (liveSha !== trackingSha) {
      const liveInObjects = await commitExists(ctx.runGit, state.topLevel, liveSha);
      if (liveInObjects) {
        remoteSha = liveSha;
      } else if (
        Boolean(trackingSha) ||
        Boolean(prevSnapSha) ||
        op.op === "push" ||
        op.op === "merge" ||
        op.op === "rebase"
      ) {
        // Remote moved since this workspace last fetched and objects aren't fetched yet.
        // Require a fresh explicit fetch before mutating so we can determine whether remote
        // fast-forwarded normally or was non-FF rewritten/rebuilt out-of-band.
        const localSide = await auditOneSide(state, ctx.runGit, {
          ref: state.currentBranch,
          sha: localSha,
          mainlineCandidates,
          integrationRefs,
          targetBranch,
        });
        const remoteSide: GitSideAudit = {
          ref: `${remote}/${targetBranch}`,
          sha: liveSha,
          exists: true,
          integrationPolluted: false,
          pollutingBranches: [],
          integrationCommitCount: 0,
          uniqueCommits: [],
          missingOnOtherCount: 0,
          equivalentOnOtherCount: 0,
        };
        const diagnosis = buildSymmetricDiagnosis({
          anomaly: "stale_remote_ref",
          dir: state.normDir,
          remote,
          targetBranch,
          localSide,
          remoteSide,
        });
        if (await isCleared(diagnosis.fingerprint, ctx)) return undefined;
        return toDivergenceBlock(op, state, diagnosis);
      }
    }
  }

  if (!remoteSha || remoteSha === localSha) return undefined;

  // 2. Cryptographic proof #1: Chain/task snapshot `prevSnapSha` is no longer an ancestor of `remoteSha`!
  let rewritten = false;
  if (prevSnapSha && prevSnapSha !== remoteSha && (await commitExists(ctx.runGit, state.topLevel, prevSnapSha))) {
    const snapInRemote = await isAncestor(ctx.runGit, state.topLevel, prevSnapSha, remoteSha);
    if (!snapInRemote) {
      const remoteInLocal = await isAncestor(ctx.runGit, state.topLevel, remoteSha, localSha);
      const discardedInLocal = await isAncestor(ctx.runGit, state.topLevel, prevSnapSha, localSha);
      if (!remoteInLocal || discardedInLocal) rewritten = true;
    }
  }

  // 3. Cryptographic proof #2: Tracking ref changed non-FF from `trackingSha` -> `liveSha`
  if (!rewritten && trackingSha && liveSha && trackingSha !== liveSha && remoteSha === liveSha) {
    const oldInNew = await isAncestor(ctx.runGit, state.topLevel, trackingSha, liveSha);
    if (!oldInNew) rewritten = true;
  }

  // 4. Cryptographic proof #3: Reflog of `refs/remotes/<remote>/<branch>` shows forced-update rewrite!
  if (!rewritten) {
    const reflogCheck = await detectReflogRewrite(state, ctx.runGit, targetBranch, localSha, remoteSha);
    if (reflogCheck.rewritten) rewritten = true;
  }

  if (rewritten) {
    return await buildAndMaybeReturnDivergence(
      op,
      state,
      remote,
      targetBranch,
      state.currentBranch,
      localSha,
      remoteSha,
      "remote_rewritten",
      mainlineCandidates,
      integrationRefs,
      ctx,
    );
  }

  // 5. Fallback proof #4 (no reflog & no prior snapshot): Local and remote diverged (`ahead > 0 && behind > 0`),
  //    check if there is asymmetric integration pollution OR patch-equivalent rewritten commits (`equivalentOnOtherCount > 0`).
  //    Normal same-branch collaboration has BOTH sides clean and 0 patch-equivalent rewritten commits -> ZERO false positives!
  const localInRemote = await isAncestor(ctx.runGit, state.topLevel, localSha, remoteSha);
  const remoteInLocal = await isAncestor(ctx.runGit, state.topLevel, remoteSha, localSha);
  if (!localInRemote && !remoteInLocal) {
    const [localSide, remoteSide] = await Promise.all([
      auditOneSide(state, ctx.runGit, {
        ref: state.currentBranch,
        sha: localSha,
        otherSha: remoteSha,
        mainlineCandidates,
        integrationRefs,
        targetBranch,
      }),
      auditOneSide(state, ctx.runGit, {
        ref: `${remote}/${targetBranch}`,
        sha: remoteSha,
        otherSha: localSha,
        mainlineCandidates,
        integrationRefs,
        targetBranch,
      }),
    ]);
    const asymmetricPollution = localSide.integrationPolluted !== remoteSide.integrationPolluted;
    const hasRebasedDuplicatePatches =
      localSide.equivalentOnOtherCount > 0 || remoteSide.equivalentOnOtherCount > 0;
    if (asymmetricPollution || hasRebasedDuplicatePatches) {
      const { localBaseNewer, remoteBaseNewer } = await compareMainlineFreshness(
        state,
        ctx.runGit,
        localSide,
        remoteSide,
      );
      const diagnosis = buildSymmetricDiagnosis({
        anomaly: "diverged_rewrite_suspected",
        dir: state.normDir,
        remote,
        targetBranch,
        localSide,
        remoteSide,
        localBaseNewer,
        remoteBaseNewer,
      });
      if (await isCleared(diagnosis.fingerprint, ctx)) return undefined;
      return toDivergenceBlock(op, state, diagnosis);
    }
  }

  return undefined;
}

async function compareMainlineFreshness(
  state: RepoState,
  runGit: GitRunner,
  localSide: GitSideAudit,
  remoteSide: GitSideAudit,
): Promise<{ localBaseNewer: boolean; remoteBaseNewer: boolean }> {
  const lb = localSide.mainlineBaseSha;
  const rb = remoteSide.mainlineBaseSha;
  if (!lb || !rb || lb === rb) return { localBaseNewer: false, remoteBaseNewer: false };
  const [rbInLb, lbInRb] = await Promise.all([
    isAncestor(runGit, state.topLevel, rb, lb),
    isAncestor(runGit, state.topLevel, lb, rb),
  ]);
  return {
    localBaseNewer: rbInLb && !lbInRb,
    remoteBaseNewer: lbInRb && !rbInLb,
  };
}

async function buildAndMaybeReturnDivergence(
  op: GitSyncOp,
  state: RepoState,
  remote: string,
  targetBranch: string,
  localRefName: string,
  localSha: string,
  remoteSha: string,
  anomaly: GitDivergenceAnomaly,
  mainlineCandidates: Array<{ shortName: string; fullRef: string; sha: string }>,
  integrationRefs: Array<{ shortName: string; fullRef: string; sha: string }>,
  ctx: GitSyncPreflightContext,
): Promise<{ hit: GitGuardHit; diagnosis: GitDivergenceDiagnosis } | undefined> {
  const [localSide, remoteSide] = await Promise.all([
    auditOneSide(state, ctx.runGit, {
      ref: localRefName,
      sha: localSha,
      otherSha: remoteSha,
      mainlineCandidates,
      integrationRefs,
      targetBranch,
    }),
    auditOneSide(state, ctx.runGit, {
      ref: `${remote}/${targetBranch}`,
      sha: remoteSha,
      otherSha: localSha,
      mainlineCandidates,
      integrationRefs,
      targetBranch,
    }),
  ]);
  const { localBaseNewer, remoteBaseNewer } = await compareMainlineFreshness(
    state,
    ctx.runGit,
    localSide,
    remoteSide,
  );
  const diagnosis = buildSymmetricDiagnosis({
    anomaly,
    dir: state.normDir,
    remote,
    targetBranch,
    localSide,
    remoteSide,
    localBaseNewer,
    remoteBaseNewer,
  });
  if (await isCleared(diagnosis.fingerprint, ctx)) return undefined;
  return toDivergenceBlock(op, state, diagnosis);
}

async function isCleared(fingerprint: string, ctx: GitSyncPreflightContext): Promise<boolean> {
  if (ctx.isApproved && (await ctx.isApproved(fingerprint))) return true;
  if (ctx.isAcknowledged && (await ctx.isAcknowledged(fingerprint))) return true;
  return false;
}

function toDivergenceBlock(
  op: GitSyncOp,
  state: RepoState,
  diagnosis: GitDivergenceDiagnosis,
): { hit: GitGuardHit; diagnosis: GitDivergenceDiagnosis } {
  const hit: GitGuardHit = {
    kind: "branch_divergence_conflict",
    fingerprint: diagnosis.fingerprint,
    targetRef: `${diagnosis.remote}/${diagnosis.targetBranch}`,
    dir: state.normDir,
    segment: op.segment,
    summary: diagnosis.summary,
    safeAlternative: diagnosis.safeAlternative,
  };
  return { hit, diagnosis };
}

/**
 * Evaluates all Git sync/mutation operations in a shell command before execution.
 * Order of checks:
 * 1. Reverse integration merge (`merge`/`pull` of a foreign shared integration branch into a feature branch)
 * 2. Branch sync / rebuild / deletion divergence (`commit`/`merge`/`pull`/`rebase`/`cherry-pick`/`push`/`branch_create`)
 */
export async function evaluateGitSyncPreflight(
  ops: readonly GitSyncOp[],
  ctx: GitSyncPreflightContext,
): Promise<GitSyncPreflightResult> {
  if (!ops.length) return { ok: true };
  const windows = Boolean(ctx.windows);
  const stateCache = new Map<string, RepoState | null>();

  const getState = async (dir: string | undefined): Promise<RepoState | undefined> => {
    const targetDir = dir || ctx.defaultDir;
    if (!targetDir) return undefined;
    const key = normalizeGitDir(targetDir, windows) || targetDir;
    if (stateCache.has(key)) return stateCache.get(key) || undefined;
    const st = await readRepoState(targetDir, ctx.runGit, windows).catch(() => undefined);
    stateCache.set(key, st || null);
    return st;
  };

  for (const op of ops) {
    if (op.op === "fetch") continue;
    const state = await getState(op.dir);
    if (!state) continue;
    const snapshot = findSnapshotForDir(ctx.snapshots, state.normDir);

    // 1. Cross-baseline reverse merge check
    const reverseHit = await checkReverseIntegrationMerge(op, state, snapshot, ctx);
    if (reverseHit) {
      return { ok: false, mode: "approval_required", hit: reverseHit };
    }

    // 2. Symmetric local-vs-remote divergence / rebuild / deletion check
    const divBlock = await checkBranchSyncDivergence(op, state, snapshot, ctx);
    if (divBlock) {
      return {
        ok: false,
        mode: "divergence_check_required",
        hit: divBlock.hit,
        diagnosis: divBlock.diagnosis,
      };
    }
  }

  return { ok: true };
}

/**
 * Captures compact read-only Git repo snapshots (branch, HEAD SHA, base branch, tracked remote SHAs)
 * after successful mutating Git operations so the same task retains its
 * exact baseline & remote anchor `R_old` to detect out-of-band remote rebuilds or deletions.
 */
export async function captureGitRepoSnapshots(
  ops: readonly GitSyncOp[],
  opts: {
    runGit: GitRunner;
    windows?: boolean;
    defaultDir?: string;
    sshCommand?: string;
    existing?: Record<string, GitRepoSnapshot>;
  },
): Promise<Record<string, GitRepoSnapshot>> {
  interface PushCandidate {
    remote?: string;
    dstBranch: string;
    isDelete?: boolean;
  }

  const windows = Boolean(opts.windows);
  const dirs = new Set<string>();
  const createdBaseByDir = new Map<string, { branch?: string; baseRef?: string }>();
  const pushCandidatesByDir = new Map<string, PushCandidate[]>();

  for (const op of ops) {
    // Never overwrite snapshot remoteRefs on `fetch` alone so non-FF remote rewrites remain detectable against `R_old`.
    if (op.op === "fetch") continue;
    const dir = op.dir || opts.defaultDir;
    if (!dir) continue;
    const norm = normalizeGitDir(dir, windows) || dir;
    dirs.add(norm);
    if (op.op === "branch_create" && op.newBranch && op.baseRef) {
      createdBaseByDir.set(norm, { branch: op.newBranch, baseRef: op.baseRef });
    }
    if (op.op === "push") {
      const list = pushCandidatesByDir.get(norm) || [];
      const fallbackRemote = op.remote || "origin";
      if (op.refs.length) {
        for (const spec of op.refs) {
          const bare = spec.replace(/^\+/, "").trim();
          if (!bare) continue;
          if (bare.startsWith(":")) {
            const rawDel = bare.slice(1).trim();
            if (!rawDel || rawDel.startsWith("refs/tags/")) continue;
            const delDst = stripRefNamespace(rawDel, fallbackRemote);
            if (delDst && delDst !== "HEAD") {
              list.push({ remote: op.remote, dstBranch: delDst, isDelete: true });
            }
            continue;
          }
          const colon = bare.indexOf(":");
          const rawDst = colon >= 0 ? bare.slice(colon + 1).trim() : bare;
          if (!rawDst || rawDst.startsWith("refs/tags/")) continue;
          const dst = rawDst === "HEAD" ? "__CURRENT__" : stripRefNamespace(rawDst, fallbackRemote);
          if (dst) list.push({ remote: op.remote, dstBranch: dst });
        }
      } else {
        list.push({ remote: op.remote, dstBranch: "__CURRENT__" });
      }
      pushCandidatesByDir.set(norm, list);
    }
  }

  const out: Record<string, GitRepoSnapshot> = {};
  const now = Date.now();
  for (const dir of dirs) {
    const state = await readRepoState(dir, opts.runGit, windows).catch(() => undefined);
    if (!state) continue;
    const prev = findSnapshotForDir(opts.existing, state.normDir);
    const remote = state.remote || prev?.remote;
    const trackedUpstream = resolveTrackedRemoteBranch(state);
    const remoteRefs: Record<string, string> = { ...(prev?.remoteRefs || {}) };

    // Verify `git push` candidates against actual post-command refs instead of trusting shell exit code 0
    // (pipelines like `git push ... 2>&1 | tail -8` or `; echo ...` return 0 even when `git push` failed!).
    const pushedSet = new Set<string>(prev?.pushedBranches || []);
    const removedRemoteSet = new Set<string>();
    const verifiedPushBranchesOnDefaultRemote = new Set<string>();
    const verifiedLiveHeads = new Map<string, string>();
    const candidates = pushCandidatesByDir.get(dir) || pushCandidatesByDir.get(state.normDir) || [];

    if (candidates.length > 0) {
      const needsLiveVerifyByRemote = new Map<string, Set<string>>();
      for (const cand of candidates) {
        const pushRemote = cand.remote || remote;
        if (!pushRemote) continue;
        const dst =
          cand.dstBranch === "__CURRENT__"
            ? trackedUpstream || state.currentBranch
            : cand.dstBranch;
        if (!dst) continue;
        const key = `${pushRemote}/${dst}`;

        if (cand.isDelete) {
          const stillTracked =
            pushRemote === state.remote
              ? state.remoteRefs.has(dst)
              : Boolean(await resolveCommitSha(opts.runGit, state.topLevel, `refs/remotes/${pushRemote}/${dst}`));
          if (!stillTracked) {
            pushedSet.delete(key);
            delete remoteRefs[key];
            removedRemoteSet.add(key);
          }
          continue;
        }

        const localTrackingSha =
          pushRemote === state.remote
            ? state.remoteRefs.get(dst)
            : await resolveCommitSha(opts.runGit, state.topLevel, `refs/remotes/${pushRemote}/${dst}`);
        if (localTrackingSha) {
          pushedSet.add(key);
          removedRemoteSet.delete(key);
          if (pushRemote === remote) verifiedPushBranchesOnDefaultRemote.add(dst);
          else verifiedLiveHeads.set(key, localTrackingSha);
        } else {
          // Missing local `refs/remotes/<remote>/<branch>`: either `git push` failed behind a pipe,
          // or the repo is a `--single-branch` clone without a wildcard fetch refspec.
          const pending = needsLiveVerifyByRemote.get(pushRemote) || new Set<string>();
          pending.add(dst);
          needsLiveVerifyByRemote.set(pushRemote, pending);
        }
      }

      const env = opts.sshCommand ? { GIT_SSH_COMMAND: opts.sshCommand } : undefined;
      for (const [pushRemote, branchSet] of needsLiveVerifyByRemote.entries()) {
        const branches = [...branchSet];
        if (!branches.length) continue;
        const lsRes = await opts.runGit(
          state.topLevel,
          ["ls-remote", "--heads", pushRemote, ...branches.map((b) => `refs/heads/${b}`)],
          { env, timeoutMs: 6000 },
        ).catch(() => undefined);
        if (!lsRes?.ok || !lsRes.stdout.trim()) continue;
        for (const line of lsRes.stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const parts = trimmed.split(/\s+/);
          if (parts.length >= 2 && HEX_SHA_RE.test(parts[0]) && parts[1].startsWith("refs/heads/")) {
            const dst = parts[1].slice("refs/heads/".length);
            if (!branchSet.has(dst)) continue;
            const key = `${pushRemote}/${dst}`;
            pushedSet.add(key);
            removedRemoteSet.delete(key);
            verifiedLiveHeads.set(key, parts[0]);
          }
        }
      }
    }

    if (remote) {
      // Keep snapshot compact: store current branch, upstream, verified pushed branches, mainline & shared integration refs (cap 24).
      const interesting = new Set<string>();
      if (state.currentBranch) interesting.add(state.currentBranch);
      if (trackedUpstream) interesting.add(trackedUpstream);
      if (state.defaultBranch) interesting.add(state.defaultBranch);
      for (const b of verifiedPushBranchesOnDefaultRemote) interesting.add(b);
      for (const name of state.remoteRefs.keys()) {
        if (isMainlineBranchName(name) || isSharedIntegrationBranchName(name)) interesting.add(name);
      }
      for (const name of interesting) {
        const sha = state.remoteRefs.get(name);
        if (!sha) continue;
        const key = `${remote}/${name}`;
        const prevSha = remoteRefs[key];
        // Only advance recorded `remoteRefs[key]` when it is new, fast-forward from `prevSha`,
        // or matches current HEAD (explicitly aligned/pushed); preserve `prevSha` across unaligned non-FF rewrites.
        if (
          !prevSha ||
          prevSha === sha ||
          sha === state.headSha ||
          (await isAncestor(opts.runGit, state.topLevel, prevSha, sha))
        ) {
          remoteRefs[key] = sha;
        }
      }
      for (const [key, sha] of verifiedLiveHeads.entries()) {
        const prevSha = remoteRefs[key];
        if (
          !prevSha ||
          prevSha === sha ||
          sha === state.headSha ||
          (await isAncestor(opts.runGit, state.topLevel, prevSha, sha))
        ) {
          remoteRefs[key] = sha;
        }
      }
      // Trim to 24 entries keeping current/upstream first.
      const keys = Object.keys(remoteRefs);
      if (keys.length > 24) {
        const keep = new Set<string>([
          ...(state.currentBranch ? [`${remote}/${state.currentBranch}`] : []),
          ...(trackedUpstream ? [`${remote}/${trackedUpstream}`] : []),
          ...(state.defaultBranch ? [`${remote}/${state.defaultBranch}`] : []),
        ]);
        for (const k of keys) {
          if (keep.size >= 24) break;
          keep.add(k);
        }
        for (const k of keys) {
          if (!keep.has(k)) delete remoteRefs[k];
        }
      }
    }

    let baseBranch = prev?.branch === state.currentBranch ? prev?.baseBranch : undefined;
    let baseSha = prev?.branch === state.currentBranch ? prev?.baseSha : undefined;
    const createdInfo = createdBaseByDir.get(dir) || createdBaseByDir.get(state.normDir);
    if (createdInfo && createdInfo.baseRef && (!createdInfo.branch || createdInfo.branch === state.currentBranch)) {
      baseBranch = createdInfo.baseRef;
      baseSha = (await resolveCommitSha(opts.runGit, state.topLevel, createdInfo.baseRef)) || baseSha;
    }

    const pushedBranches = [...pushedSet].slice(-16);
    const removedRemoteBranches = [...removedRemoteSet];

    out[state.normDir] = {
      dir: state.normDir,
      ...(remote ? { remote } : {}),
      ...(state.currentBranch ? { branch: state.currentBranch } : {}),
      headSha: state.headSha,
      ...(baseBranch ? { baseBranch } : {}),
      ...(baseSha ? { baseSha } : {}),
      remoteRefs,
      ...(pushedBranches.length ? { pushedBranches } : {}),
      ...(removedRemoteBranches.length ? { removedRemoteBranches } : {}),
      updatedAt: now,
    };
  }

  return out;
}

/**
 * Formats historical snapshots as reference only. Never feed these values to the Git guard.
 */
export function formatChainGitSnapshotContext(
  snapshots: Record<string, GitRepoSnapshot> | undefined,
): string {
  if (!snapshots) return "";
  const list = Object.values(snapshots)
    .filter((s) => s && s.dir)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 6);
  if (!list.length) return "";
  const compact = list.map((s) => ({
    ...(s.branch ? { branch: s.branch } : {}),
    ...(s.headSha ? { head: s.headSha } : {}),
    ...(s.baseBranch ? { base: `${s.baseBranch}${s.baseSha ? `@${s.baseSha}` : ""}` } : {}),
    ...(s.pushedBranches?.length ? { pushed: s.pushedBranches.slice(-4) } : {}),
  }));
  return `历史 Git 记录（分支名可能已失效；SHA 只是定位提示，不是本轮核验回执）：${JSON.stringify(compact)}`;
}
