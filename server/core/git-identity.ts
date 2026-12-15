import type { GitRunner } from "./git-sync-guard";
import { assertShellCommand, inspectGitIdentityOperations } from "./shell-policy";

export const DEFAULT_BOT_GIT_NAME = "Vega[bot]";
export const DEFAULT_BOT_GIT_EMAIL = "vega-bot@vega.local";

const GLOBAL_SYSTEM_SCOPES = new Set(["system", "global"]);
const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const GIT_IDENTITY_PROBE_TIMEOUT_MS = 4000;

/**
 * Formats the default Git author/committer name for a bot: `Vega[<botName>]`,
 * falling back to `Vega[bot]` when no valid bot name is present (e.g. non-bot sessions).
 * Strips characters rejected or mangled by Git's ident parser (`<`, `>`, ASCII control chars).
 */
export function formatBotGitAuthorName(botName?: string | null): string {
  const cleaned = String(botName ?? "")
    .replace(/[\x00-\x1f\x7f<>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return DEFAULT_BOT_GIT_NAME;
  if (/^Vega\[.+\]$/.test(cleaned)) return cleaned;
  return `Vega[${cleaned}]`;
}

export interface ParsedGitIdentityConfig {
  hasName: boolean;
  hasEmail: boolean;
  name?: string;
  email?: string;
}

/**
 * Parses stdout of `git config --includes [--show-scope] --get-regexp '^user\.(name|email)$'`.
 * Processes lines in Git's natural scope order (lowest -> highest) so later overrides win.
 */
export function parseGitIdentityConfigOutput(
  output: string,
  opts?: { scopes?: ReadonlySet<string> },
): ParsedGitIdentityConfig {
  let name = "";
  let email = "";
  const allowedScopes = opts?.scopes;

  for (const rawLine of String(output || "").split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, "");
    if (!line) continue;

    const scoped = /^(system|global|local|worktree|command)\tuser\.(name|email)(?: (.*))?$/i.exec(line);
    if (scoped) {
      const scope = scoped[1].toLowerCase();
      if (allowedScopes && !allowedScopes.has(scope)) continue;
      const field = scoped[2].toLowerCase();
      const val = (scoped[3] ?? "").trim();
      if (field === "name") name = val;
      else email = val;
      continue;
    }

    if (allowedScopes) continue;
    const unscoped = /^user\.(name|email)(?: (.*))?$/i.exec(line);
    if (unscoped) {
      const field = unscoped[1].toLowerCase();
      const val = (unscoped[2] ?? "").trim();
      if (field === "name") name = val;
      else email = val;
    }
  }

  return {
    hasName: name.length > 0,
    hasEmail: email.length > 0,
    ...(name ? { name } : {}),
    ...(email ? { email } : {}),
  };
}

export interface ProbedGitIdentity {
  ok: boolean;
  hasName: boolean;
  hasEmail: boolean;
}

const PROBE_SCOPED_ARGS = ["config", "--includes", "--show-scope", "--get-regexp", "^user\\.(name|email)$"];
const PROBE_UNSCOPED_ARGS = ["config", "--includes", "--get-regexp", "^user\\.(name|email)$"];

async function probeSingleDir(
  runGit: GitRunner,
  dir: string | undefined,
  fallbackDir: string | undefined,
): Promise<ProbedGitIdentity> {
  const target = dir || fallbackDir;
  if (!target) return { ok: false, hasName: true, hasEmail: true };

  let res = await runGit(target, PROBE_SCOPED_ARGS, { timeoutMs: GIT_IDENTITY_PROBE_TIMEOUT_MS });
  if (res.exitCode === 129) {
    // Ancient Git (< 2.26) without --show-scope: retry unscoped in the target directory.
    res = await runGit(target, PROBE_UNSCOPED_ARGS, { timeoutMs: GIT_IDENTITY_PROBE_TIMEOUT_MS });
    if (res.exitCode === 0) {
      const parsed = parseGitIdentityConfigOutput(res.stdout);
      return { ok: true, hasName: parsed.hasName, hasEmail: parsed.hasEmail };
    }
    if (res.exitCode === 1) {
      return { ok: true, hasName: false, hasEmail: false };
    }
    return { ok: false, hasName: true, hasEmail: true };
  }

  if (res.exitCode === 0) {
    const parsed = parseGitIdentityConfigOutput(res.stdout);
    return { ok: true, hasName: parsed.hasName, hasEmail: parsed.hasEmail };
  }
  if (res.exitCode === 1) {
    return { ok: true, hasName: false, hasEmail: false };
  }

  // Target directory may not exist yet (e.g. `mkdir repo && cd repo && git init && git commit`):
  // probe fallbackDir and consider ONLY system + global scopes so an unrelated repo at cwd cannot leak local config.
  if (fallbackDir && dir && dir !== fallbackDir) {
    const fb = await runGit(fallbackDir, PROBE_SCOPED_ARGS, { timeoutMs: GIT_IDENTITY_PROBE_TIMEOUT_MS });
    if (fb.exitCode === 0) {
      const parsed = parseGitIdentityConfigOutput(fb.stdout, { scopes: GLOBAL_SYSTEM_SCOPES });
      return { ok: true, hasName: parsed.hasName, hasEmail: parsed.hasEmail };
    }
    if (fb.exitCode === 1) {
      return { ok: true, hasName: false, hasEmail: false };
    }
  }

  // Fail-safe on unexpected probe errors (e.g. git unavailable / timeout): never clobber unknown user config.
  return { ok: false, hasName: true, hasEmail: true };
}

/**
 * Probes one or more target directories to determine whether `user.name` and `user.email`
 * are already configured via system, global, local, or worktree Git config.
 */
export async function probeGitConfiguredIdentity(
  runGit: GitRunner,
  dirs: readonly (string | undefined)[],
  fallbackDir: string | undefined,
): Promise<ProbedGitIdentity> {
  const uniqueTargets: (string | undefined)[] = [];
  const seen = new Set<string>();
  const rawList = dirs.length ? dirs : [fallbackDir];
  for (const d of rawList) {
    const key = d ?? "__fallback__";
    if (!seen.has(key)) {
      seen.add(key);
      uniqueTargets.push(d);
    }
  }

  const results = await Promise.all(uniqueTargets.map((dir) => probeSingleDir(runGit, dir, fallbackDir)));
  if (results.some((r) => !r.ok)) {
    return { ok: false, hasName: true, hasEmail: true };
  }
  return {
    ok: true,
    hasName: results.some((r) => r.hasName),
    hasEmail: results.some((r) => r.hasEmail),
  };
}

/**
 * Builds `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_*` / `GIT_CONFIG_VALUE_*` env vars for fallback Git identity.
 * Preserves any existing `GIT_CONFIG_COUNT` entries in `baseEnv` by appending after them.
 */
export function buildGitFallbackConfigEnv(opts: {
  name?: string;
  email?: string;
  baseEnv?: Readonly<Record<string, string | undefined>>;
}): Record<string, string> {
  const entries: Array<[string, string]> = [];
  if (opts.name && !opts.name.includes("\0")) entries.push(["user.name", opts.name]);
  if (opts.email && !opts.email.includes("\0")) entries.push(["user.email", opts.email]);
  if (!entries.length) return {};

  const rawExisting = opts.baseEnv?.GIT_CONFIG_COUNT;
  const parsedExisting = rawExisting && /^\d+$/.test(rawExisting.trim()) ? Number(rawExisting.trim()) : 0;
  const startIdx = Number.isSafeInteger(parsedExisting) && parsedExisting >= 0 ? parsedExisting : 0;

  const env: Record<string, string> = {
    GIT_CONFIG_COUNT: String(startIdx + entries.length),
  };
  for (let i = 0; i < entries.length; i++) {
    const idx = startIdx + i;
    env[`GIT_CONFIG_KEY_${idx}`] = entries[i][0];
    env[`GIT_CONFIG_VALUE_${idx}`] = entries[i][1];
  }
  return env;
}

export interface ResolveGitIdentityFallbackOptions {
  command: string;
  windows: boolean;
  defaultDir: string | undefined;
  runGit: GitRunner;
  botName: () => Promise<string | undefined>;
  baseEnv?: Readonly<Record<string, string | undefined>>;
  /** When set (e.g. external coding CLI), skip shell parsing and directly probe this directory. */
  forceProbeDir?: string;
}

/**
 * Resolves fallback Git identity env vars (`GIT_CONFIG_COUNT` etc.) for a shell command.
 * Priority:
 * 1. Explicit flags/env/git-config in the command itself (`-c`, `--author`, `GIT_AUTHOR_*`, `git config ...`)
 * 2. Existing repo/worktree/global/system Git config (`user.name` and `user.email` checked independently)
 * 3. Fallback to executing bot's name (`Vega[<botName>]` / `Vega[bot]`) and `vega-bot@vega.local` (email only if unset).
 */
export async function resolveGitIdentityFallbackEnv(
  opts: ResolveGitIdentityFallbackOptions,
): Promise<Record<string, string> | undefined> {
  let needName = false;
  let needEmail = false;

  if (opts.forceProbeDir) {
    const probed = await probeGitConfiguredIdentity(opts.runGit, [opts.forceProbeDir], opts.defaultDir);
    if (!probed.ok) return undefined;
    needName = !probed.hasName;
    needEmail = !probed.hasEmail;
  } else {
    const inspected = inspectGitIdentityOperations(opts.command, {
      windows: opts.windows,
      defaultDir: opts.defaultDir,
    });
    if (!inspected.needsIdentity || inspected.setsGitConfigEnv || inspected.hasUnresolvedDir) {
      return undefined;
    }
    if (inspected.setsConfigName && inspected.setsConfigEmail) {
      return undefined;
    }
    const probed = await probeGitConfiguredIdentity(opts.runGit, inspected.dirs, opts.defaultDir);
    if (!probed.ok) return undefined;
    needName = !inspected.setsConfigName && !probed.hasName;
    needEmail = !inspected.setsConfigEmail && !probed.hasEmail;
  }

  if (!needName && !needEmail) return undefined;

  const name = needName ? formatBotGitAuthorName(await opts.botName()) : undefined;
  const email = needEmail ? DEFAULT_BOT_GIT_EMAIL : undefined;
  const env = buildGitFallbackConfigEnv({ name, email, baseEnv: opts.baseEnv });
  return Object.keys(env).length ? env : undefined;
}

function isPolicySafePreamble(preamble: string): boolean {
  try {
    assertShellCommand(preamble);
    return true;
  } catch {
    return false;
  }
}

/**
 * Prepends an environment-variable preamble for local-client shell execution so both
 * current and older `vega-local` binaries honor fallback Git config without mutating disk configs.
 */
export function wrapLocalCommandWithEnv(
  command: string,
  env: Readonly<Record<string, string>> | undefined,
  windows: boolean,
): string {
  if (!env) return command;
  const pairs = Object.entries(env).filter(([k, v]) => SAFE_ENV_KEY_RE.test(k) && typeof v === "string" && !v.includes("\0"));
  if (!pairs.length) return command;

  const buildPreamble = (items: ReadonlyArray<readonly [string, string]>) => {
    if (windows) {
      return items
        .map(([k, v]) => `$env:${k}='${v.replaceAll("'", "''")}'`)
        .join("; ");
    }
    return "export " + items
      .map(([k, v]) => `${k}='${v.replaceAll("'", "'\\''")}'`)
      .join(" ");
  };

  let preamble = buildPreamble(pairs);
  if (!isPolicySafePreamble(preamble)) {
    // Defensive guard: if a bot's display name somehow contains a shell-policy keyword, fall back to `Vega[bot]`
    // so the local client's policy check never falsely blocks a legitimate commit.
    const sanitized = pairs.map(([k, v]) => {
      if (/^GIT_CONFIG_VALUE_\d+$/.test(k) && !isPolicySafePreamble(buildPreamble([[k, v]]))) {
        return [k, DEFAULT_BOT_GIT_NAME] as const;
      }
      return [k, v] as const;
    });
    preamble = buildPreamble(sanitized);
    if (!isPolicySafePreamble(preamble)) return command;
  }

  return `${preamble}\n${command}`;
}
