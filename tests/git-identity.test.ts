import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectGitIdentityOperations } from "../server/core/shell-policy";
import {
  DEFAULT_BOT_GIT_EMAIL,
  DEFAULT_BOT_GIT_NAME,
  buildGitFallbackConfigEnv,
  formatBotGitAuthorName,
  parseGitIdentityConfigOutput,
  probeGitConfiguredIdentity,
  resolveGitIdentityFallbackEnv,
  wrapLocalCommandWithEnv,
} from "../server/core/git-identity";
import { CODING_RULES } from "../server/core/prompt";
import { specialistSystemPrompt } from "../server/core/agent-phase";
import { Store } from "../server/core/store";
import { Vault } from "../server/core/vault";
import { Tools } from "../server/core/tools";

function gitSync(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: env ?? process.env,
  }).trim();
}

function withIsolatedGitConfig(t: test.TestContext, globalConfigPath: string) {
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  const prevAuthorName = process.env.GIT_AUTHOR_NAME;
  const prevAuthorEmail = process.env.GIT_AUTHOR_EMAIL;
  const prevCommitterName = process.env.GIT_COMMITTER_NAME;
  const prevCommitterEmail = process.env.GIT_COMMITTER_EMAIL;
  const prevConfigCount = process.env.GIT_CONFIG_COUNT;

  process.env.GIT_CONFIG_GLOBAL = globalConfigPath;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  delete process.env.GIT_AUTHOR_NAME;
  delete process.env.GIT_AUTHOR_EMAIL;
  delete process.env.GIT_COMMITTER_NAME;
  delete process.env.GIT_COMMITTER_EMAIL;
  delete process.env.GIT_CONFIG_COUNT;

  t.after(() => {
    const restore = (k: string, v: string | undefined) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    };
    restore("GIT_CONFIG_GLOBAL", prevGlobal);
    restore("GIT_CONFIG_NOSYSTEM", prevNoSystem);
    restore("GIT_AUTHOR_NAME", prevAuthorName);
    restore("GIT_AUTHOR_EMAIL", prevAuthorEmail);
    restore("GIT_COMMITTER_NAME", prevCommitterName);
    restore("GIT_COMMITTER_EMAIL", prevCommitterEmail);
    restore("GIT_CONFIG_COUNT", prevConfigCount);
  });
}

test("formatBotGitAuthorName formats Vega[<botName>] safely without double wrapping", () => {
  assert.equal(formatBotGitAuthorName("bota"), "Vega[bota]");
  assert.equal(formatBotGitAuthorName("研发助手"), "Vega[研发助手]");
  assert.equal(formatBotGitAuthorName("  Bot Alpha  "), "Vega[Bot Alpha]");
  assert.equal(formatBotGitAuthorName("Vega[bota]"), "Vega[bota]");
  assert.equal(formatBotGitAuthorName("bad<name>\n\r>"), "Vega[bad name]");
  assert.equal(formatBotGitAuthorName(""), DEFAULT_BOT_GIT_NAME);
  assert.equal(formatBotGitAuthorName("   <>  "), DEFAULT_BOT_GIT_NAME);
  assert.equal(formatBotGitAuthorName(undefined), DEFAULT_BOT_GIT_NAME);
  assert.equal(formatBotGitAuthorName(null), DEFAULT_BOT_GIT_NAME);
});

test("inspectGitIdentityOperations detects commit-creating ops, dirs, and inline config writes accurately", () => {
  const c1 = inspectGitIdentityOperations("git commit -m 'feat: hello'", { defaultDir: "/ws/repo" });
  assert.equal(c1.needsIdentity, true);
  assert.deepEqual(c1.dirs, ["/ws/repo"]);
  assert.equal(c1.setsConfigName, false);
  assert.equal(c1.setsConfigEmail, false);

  // Read-only git commands and dry-runs never trigger identity injection.
  for (const cmd of [
    "git status",
    "git config user.name",
    "git config --get user.email",
    "git commit --dry-run -m test",
    "git merge --abort",
    "git cherry-pick --no-commit abc123",
    "git cherry-pick -n abc123",
    "git revert --abort",
    "git rebase --abort",
    "git stash list",
    "git stash pop",
    "git tag v1.0.0",
    "git tag -d v1.0.0",
    "git log -1",
    "git push origin main",
  ]) {
    const res = inspectGitIdentityOperations(cmd, { defaultDir: "/ws/repo" });
    assert.equal(res.needsIdentity, false, `should not require identity: ${cmd}`);
  }

  // Identity-requiring subcommands across commit/merge/cherry-pick/revert/rebase/pull/stash/annotated tag/notes.
  for (const cmd of [
    "git merge origin/main",
    "git merge --continue",
    "git cherry-pick abc123",
    "git revert abc123",
    "git rebase origin/main",
    "git pull origin main",
    "git am patch.mbox",
    "git stash",
    "git stash -m 'wip'",
    "git stash push -u",
    "git tag -a v1.0.0 -m 'release'",
    "git tag -sm 'signed' v1.0.1",
    "git notes add -m 'note'",
  ]) {
    const res = inspectGitIdentityOperations(cmd, { defaultDir: "/ws/repo" });
    assert.equal(res.needsIdentity, true, `should require identity: ${cmd}`);
  }

  // Static variable expansion for cd and -C.
  const cVar = inspectGitIdentityOperations('REPO=/ws/sub; cd "$REPO" && git commit -m "ok"', { defaultDir: "/ws" });
  assert.equal(cVar.needsIdentity, true);
  assert.equal(cVar.hasUnresolvedDir, false);
  assert.deepEqual(cVar.dirs, ["/ws/sub"]);

  // Dynamic unknown cd marks hasUnresolvedDir so we fail-safe instead of clobbering an unknown repo config.
  const cDyn = inspectGitIdentityOperations('cd "$(find_repo)" && git commit -m "ok"', { defaultDir: "/ws" });
  assert.equal(cDyn.needsIdentity, true);
  assert.equal(cDyn.hasUnresolvedDir, true);

  // Inline `git config user.name` in the same command prevents GIT_CONFIG_COUNT from shadowing it.
  const cInlineName = inspectGitIdentityOperations('git config user.name "Alice" && git commit -m "hi"', { defaultDir: "/ws/repo" });
  assert.equal(cInlineName.needsIdentity, true);
  assert.equal(cInlineName.setsConfigName, true);
  assert.equal(cInlineName.setsConfigEmail, false);

  const cInlineSet = inspectGitIdentityOperations('git config set --global user.email "a@b.com" && git commit -m "hi"', { defaultDir: "/ws/repo" });
  assert.equal(cInlineSet.setsConfigName, false);
  assert.equal(cInlineSet.setsConfigEmail, true);

  // Quoted commit message mentioning `.git/config` does not falsely trip config-write detection.
  const cQuoted = inspectGitIdentityOperations('git commit -m "fix > .git/config parser"', { defaultDir: "/ws/repo" });
  assert.equal(cQuoted.setsConfigName, false);
  assert.equal(cQuoted.setsConfigEmail, false);

  // Subcommand `-C` does not get mistaken for global `git -C`.
  const cMsgDashC = inspectGitIdentityOperations('cd "$UNKNOWN" && git commit -m "-C foo"', { defaultDir: "/ws" });
  assert.equal(cMsgDashC.hasUnresolvedDir, true);
});

test("parseGitIdentityConfigOutput handles scoped/unscoped entries, scope filters, and blank overrides", () => {
  const parsed = parseGitIdentityConfigOutput([
    "warning: unrelated stderr noise",
    "system\tuser.name Sys User",
    "global\tuser.name Global User",
    "global\tuser.email global@corp.com",
    "local\tuser.name ",
  ].join("\n"));
  assert.equal(parsed.hasName, false, "later blank local user.name clears global user.name");
  assert.equal(parsed.hasEmail, true);
  assert.equal(parsed.email, "global@corp.com");

  const globalOnly = parseGitIdentityConfigOutput(
    "global\tuser.email g@corp.com\nlocal\tuser.name LocalOnly\n",
    { scopes: new Set(["system", "global"]) },
  );
  assert.equal(globalOnly.hasName, false, "local scope excluded when filtering to system/global");
  assert.equal(globalOnly.hasEmail, true);
});

test("buildGitFallbackConfigEnv appends after existing GIT_CONFIG_COUNT and wrapLocalCommandWithEnv quotes safely", () => {
  const env = buildGitFallbackConfigEnv({
    name: "Vega[bota]",
    email: DEFAULT_BOT_GIT_EMAIL,
    baseEnv: { GIT_CONFIG_COUNT: "1" },
  });
  assert.deepEqual(env, {
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_1: "user.name",
    GIT_CONFIG_VALUE_1: "Vega[bota]",
    GIT_CONFIG_KEY_2: "user.email",
    GIT_CONFIG_VALUE_2: DEFAULT_BOT_GIT_EMAIL,
  });

  const posixWrapped = wrapLocalCommandWithEnv("git commit -m 'hi'", {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "Vega[O'Brien]",
  }, false);
  assert.match(posixWrapped, /^export GIT_CONFIG_COUNT='1' GIT_CONFIG_KEY_0='user\.name' GIT_CONFIG_VALUE_0='Vega\[O'\\''Brien\]'\ngit commit -m 'hi'$/);

  const winWrapped = wrapLocalCommandWithEnv("git commit -m 'hi'", {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "Vega[O'Brien]",
  }, true);
  assert.match(winWrapped, /^\$env:GIT_CONFIG_COUNT='1'; \$env:GIT_CONFIG_KEY_0='user\.name'; \$env:GIT_CONFIG_VALUE_0='Vega\[O''Brien\]'\ngit commit -m 'hi'$/);

  // Bot name containing a shell-policy keyword degrades safely to Vega[bot] on local client.
  const safeWrapped = wrapLocalCommandWithEnv("git commit -m ok", {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "Vega[puppeteer]",
  }, false);
  assert.match(safeWrapped, /Vega\[bot\]/);
});

test("probeGitConfiguredIdentity falls back to system/global scopes when target repo does not exist yet", async () => {
  const probed = await probeGitConfiguredIdentity(
    async (dir) => {
      if (dir === "/ws/newrepo") return { ok: false, exitCode: 128, stdout: "", stderr: "cannot change to '/ws/newrepo'" };
      // fallbackDir (/ws/existing) has its own local user.name, but global has only user.email
      return {
        ok: true,
        exitCode: 0,
        stdout: "global\tuser.email corp@example.com\nlocal\tuser.name OtherRepoLocal\n",
        stderr: "",
      };
    },
    ["/ws/newrepo"],
    "/ws/existing",
  );
  assert.deepEqual(probed, { ok: true, hasName: false, hasEmail: true });

  // Unexpected probe failure fails safe (does not inject).
  const failed = await probeGitConfiguredIdentity(
    async () => ({ ok: false, exitCode: -1, stdout: "", stderr: "timeout" }),
    ["/ws/repo"],
    "/ws/repo",
  );
  assert.deepEqual(failed, { ok: false, hasName: true, hasEmail: true });
});

test("resolveGitIdentityFallbackEnv skips probing for read-only commands and supports forceProbeDir", async () => {
  let probeCalls = 0;
  let botNameCalls = 0;
  const runGit = async () => {
    probeCalls++;
    return { ok: false, exitCode: 1, stdout: "", stderr: "" };
  };
  const noop = await resolveGitIdentityFallbackEnv({
    command: "git status && git log -1",
    windows: false,
    defaultDir: "/ws/repo",
    runGit,
    botName: async () => { botNameCalls++; return "bota"; },
  });
  assert.equal(noop, undefined);
  assert.equal(probeCalls, 0);
  assert.equal(botNameCalls, 0);

  const forced = await resolveGitIdentityFallbackEnv({
    command: "codex exec ...",
    windows: false,
    defaultDir: "/ws/repo",
    forceProbeDir: "/ws/repo",
    runGit,
    botName: async () => { botNameCalls++; return "bota"; },
  });
  assert.deepEqual(forced, {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "Vega[bota]",
    GIT_CONFIG_KEY_1: "user.email",
    GIT_CONFIG_VALUE_1: DEFAULT_BOT_GIT_EMAIL,
  });
  assert.equal(probeCalls, 1);
  assert.equal(botNameCalls, 1);
});

test("E2E via Tools.bash: real git commits honor precedence across bot, group, phase, existing git config, and explicit overrides", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "vega-git-identity-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const globalCfgPath = join(root, "global.gitconfig");
  withIsolatedGitConfig(t, globalCfgPath);

  const store = await Store.open(":memory:");
  t.after(async () => await store.close());

  const makeTools = async (opts: {
    cwd: string;
    employeeId?: string;
    botName?: string;
    taskId?: string;
    phaseRole?: "code_agent" | "ui_polish_agent";
    groupRequesterName?: string;
  }) => {
    const session = await store.newSession({
      cwd: opts.cwd,
      ...(opts.employeeId ? { employeeId: opts.employeeId } : {}),
      ...(opts.taskId ? { taskId: opts.taskId } : {}),
      ...(opts.phaseRole ? { phaseRole: opts.phaseRole } : {}),
      scene: "coding",
    });
    const fakeEmployee = {
      employeeId: opts.employeeId || "emp-1",
      async profile() {
        return { id: opts.employeeId || "emp-1", name: opts.botName ?? "bota", ownerId: "u-owner" };
      },
      async findTask() {
        return opts.groupRequesterName
          ? {
              id: opts.taskId || "t-1",
              group: {
                groupId: "g-1",
                name: "Dev Group",
                byOwner: false,
                requester: { kind: "employee", id: "emp-other", name: opts.groupRequesterName },
              },
            }
          : undefined;
      },
      async claimWorkspace() { return true; },
      async getChainGitSnapshots() { return {}; },
      async recordGitSnapshots() {},
      async consumeApprovedActions() { return false; },
      async isDivergenceAcknowledged() { return false; },
    };
    return await Tools.create(
      {
        store,
        vault: new Vault(store),
        mcpFor: () => ({}),
        employeeFor: async () => fakeEmployee,
        handoffs: { commandSide: async () => undefined },
        relay: { enabled: async () => false },
        localAgents: { active: () => undefined, list: () => [] },
      } as any,
      session,
      { model: "", provider: {} },
      new AbortController().signal,
      () => {},
    );
  };

  // 1. Fresh repo with no user.name / user.email -> bot `bota` commits as `Vega[bota] <vega-bot@vega.local>` without modifying .git/config.
  const repo1 = join(root, "repo-fresh");
  mkdirSync(repo1);
  gitSync(repo1, ["init", "-q"]);
  const beforeConfig = readFileSync(join(repo1, ".git", "config"), "utf8");

  const botTools = await makeTools({ cwd: repo1, employeeId: "emp-a", botName: "bota", taskId: "task-1" });
  const r1 = await botTools.execute(
    { id: "c1", name: "bash", arguments: { command: 'git commit --allow-empty -m "first commit"' } },
    {} as any,
  );
  assert.equal(r1.error, false, JSON.stringify(r1.value));
  assert.equal(gitSync(repo1, ["log", "-1", "--format=%an <%ae> | %cn <%ce>"]), `Vega[bota] <${DEFAULT_BOT_GIT_EMAIL}> | Vega[bota] <${DEFAULT_BOT_GIT_EMAIL}>`);
  assert.equal(readFileSync(join(repo1, ".git", "config"), "utf8"), beforeConfig, ".git/config must stay unmodified");

  // 2. Read-only `git config user.name` must NOT see injected fallback (remains empty when unset).
  const rCheck = await botTools.execute(
    { id: "c-check", name: "bash", arguments: { command: "git config user.name" } },
    {} as any,
  );
  assert.equal(rCheck.error, true, "git config user.name exits 1 when unset");
  assert.equal(String(rCheck.value?.output || "").trim(), "");

  // 3. Group chat task requested by another member (`boss`) still commits as the executing bot (`研发助手`).
  const groupBotTools = await makeTools({
    cwd: repo1,
    employeeId: "emp-cn",
    botName: "研发助手",
    taskId: "task-group",
    groupRequesterName: "boss",
  });
  const rGroup = await groupBotTools.execute(
    { id: "c-group", name: "bash", arguments: { command: 'git commit --allow-empty -m "group commit"' } },
    {} as any,
  );
  assert.equal(rGroup.error, false, JSON.stringify(rGroup.value));
  assert.equal(gitSync(repo1, ["log", "-1", "--format=%an <%ae>"]), `Vega[研发助手] <${DEFAULT_BOT_GIT_EMAIL}>`);

  // 4. Isolated phase session (`code_agent`) inherits the executing bot's name (`Vega[bota]`).
  const phaseTools = await makeTools({
    cwd: repo1,
    employeeId: "emp-a",
    botName: "bota",
    taskId: "task-1",
    phaseRole: "code_agent",
  });
  const rPhase = await phaseTools.execute(
    { id: "c-phase", name: "bash", arguments: { command: 'git commit --allow-empty -m "phase commit"' } },
    {} as any,
  );
  assert.equal(rPhase.error, false, JSON.stringify(rPhase.value));
  assert.equal(gitSync(repo1, ["log", "-1", "--format=%an <%ae>"]), `Vega[bota] <${DEFAULT_BOT_GIT_EMAIL}>`);

  // 5. Normal non-bot session (no employeeId) falls back to `Vega[bot]`.
  const normalTools = await makeTools({ cwd: repo1 });
  const rNormal = await normalTools.execute(
    { id: "c-normal", name: "bash", arguments: { command: 'git commit --allow-empty -m "normal commit"' } },
    {} as any,
  );
  assert.equal(rNormal.error, false, JSON.stringify(rNormal.value));
  assert.equal(gitSync(repo1, ["log", "-1", "--format=%an <%ae>"]), `Vega[bot] <${DEFAULT_BOT_GIT_EMAIL}>`);

  // 6. Explicit `-c user.name=...`, `--author`, and inline `git config user.name` all win over bot fallback.
  const rExplicitC = await botTools.execute(
    { id: "c-explicit-c", name: "bash", arguments: { command: 'git -c user.name="Manual Name" -c user.email="manual@corp.com" commit --allow-empty -m "explicit -c"' } },
    {} as any,
  );
  assert.equal(rExplicitC.error, false, JSON.stringify(rExplicitC.value));
  assert.equal(gitSync(repo1, ["log", "-1", "--format=%an <%ae>"]), "Manual Name <manual@corp.com>");

  const rExplicitAuthor = await botTools.execute(
    { id: "c-author", name: "bash", arguments: { command: 'git commit --allow-empty --author="Alice <alice@corp.com>" -m "explicit author"' } },
    {} as any,
  );
  assert.equal(rExplicitAuthor.error, false, JSON.stringify(rExplicitAuthor.value));
  assert.equal(gitSync(repo1, ["log", "-1", "--format=%an <%ae> | %cn <%ce>"]), `Alice <alice@corp.com> | Vega[bota] <${DEFAULT_BOT_GIT_EMAIL}>`);

  const repoInlineCfg = join(root, "repo-inline-cfg");
  mkdirSync(repoInlineCfg);
  gitSync(repoInlineCfg, ["init", "-q"]);
  const inlineTools = await makeTools({ cwd: repoInlineCfg, employeeId: "emp-a", botName: "bota", taskId: "task-inline" });
  const sep = process.platform === "win32" ? ";" : "&&";
  const rInline = await inlineTools.execute(
    { id: "c-inline", name: "bash", arguments: { command: `git config user.name "Inline User" ${sep} git commit --allow-empty -m "inline cfg"` } },
    {} as any,
  );
  assert.equal(rInline.error, false, JSON.stringify(rInline.value));
  assert.equal(gitSync(repoInlineCfg, ["log", "-1", "--format=%an <%ae>"]), `Inline User <${DEFAULT_BOT_GIT_EMAIL}>`);

  // 7. Existing repo `user.email` is preserved while missing `user.name` falls back to `Vega[bota]`.
  const repoEmailOnly = join(root, "repo-email-only");
  mkdirSync(repoEmailOnly);
  gitSync(repoEmailOnly, ["init", "-q"]);
  gitSync(repoEmailOnly, ["config", "user.email", "team@company.com"]);
  const emailOnlyTools = await makeTools({ cwd: repoEmailOnly, employeeId: "emp-a", botName: "bota", taskId: "task-email" });
  const rEmailOnly = await emailOnlyTools.execute(
    { id: "c-email-only", name: "bash", arguments: { command: 'git commit --allow-empty -m "keep email"' } },
    {} as any,
  );
  assert.equal(rEmailOnly.error, false, JSON.stringify(rEmailOnly.value));
  assert.equal(gitSync(repoEmailOnly, ["log", "-1", "--format=%an <%ae>"]), "Vega[bota] <team@company.com>");

  // 8. Existing repo `user.name` & `user.email` are BOTH preserved (never overridden by bot fallback).
  const repoConfigured = join(root, "repo-configured");
  mkdirSync(repoConfigured);
  gitSync(repoConfigured, ["init", "-q"]);
  gitSync(repoConfigured, ["config", "user.name", "Real Human"]);
  gitSync(repoConfigured, ["config", "user.email", "human@company.com"]);
  const configuredTools = await makeTools({ cwd: repoConfigured, employeeId: "emp-a", botName: "bota", taskId: "task-cfg" });
  const rConfigured = await configuredTools.execute(
    { id: "c-configured", name: "bash", arguments: { command: 'git commit --allow-empty -m "keep human"' } },
    {} as any,
  );
  assert.equal(rConfigured.error, false, JSON.stringify(rConfigured.value));
  assert.equal(gitSync(repoConfigured, ["log", "-1", "--format=%an <%ae>"]), "Real Human <human@company.com>");

  // 9. Brand-new not-yet-existing repo created inline from a configured repo cwd does NOT inherit the unrelated cwd's local config.
  const newRepoPath = join(root, "repo-created-inline");
  const createCmd = process.platform === "win32"
    ? `New-Item -ItemType Directory -Path '${newRepoPath}' | Out-Null; Set-Location '${newRepoPath}'; git init -q; git commit --allow-empty -m "created inline"`
    : `mkdir -p '${newRepoPath}' && cd '${newRepoPath}' && git init -q && git commit --allow-empty -m "created inline"`;
  const rCreatedInline = await configuredTools.execute(
    { id: "c-created-inline", name: "bash", arguments: { command: createCmd } },
    {} as any,
  );
  assert.equal(rCreatedInline.error, false, JSON.stringify(rCreatedInline.value));
  assert.equal(gitSync(newRepoPath, ["log", "-1", "--format=%an <%ae>"]), `Vega[bota] <${DEFAULT_BOT_GIT_EMAIL}>`);

  // 10. Existing global ~/.gitconfig `user.name` & `user.email` are preserved even in a fresh repo.
  writeFileSync(globalCfgPath, "[user]\n\tname = Global Human\n\temail = global@company.com\n", "utf8");
  const rGlobal = await botTools.execute(
    { id: "c-global", name: "bash", arguments: { command: 'git commit --allow-empty -m "keep global"' } },
    {} as any,
  );
  assert.equal(rGlobal.error, false, JSON.stringify(rGlobal.value));
  assert.equal(gitSync(repo1, ["log", "-1", "--format=%an <%ae>"]), "Global Human <global@company.com>");
});

test("Local client bash path wraps command with env preamble only when git identity is missing", async (t) => {
  const store = await Store.open(":memory:");
  t.after(async () => await store.close());

  const session = await store.newSession({
    cwd: "D:\\ws\\repo",
    ownerId: "u-1",
    employeeId: "emp-a",
    taskId: "t-1",
    localAgent: true,
    clientId: "client-1",
    localPlatform: "windows",
  });

  const sentExecs: string[] = [];
  let probeExitCode = 1;
  let probeOutput = "";
  const fakeAgent = {
    userId: "u-1",
    clientId: "client-1",
    name: "Dev PC",
    instance: "inst-1",
    cwd: "D:\\ws\\repo",
    platform: "windows",
    capabilities: { backgroundBash: false, bashIdempotentPoll: false, adaptiveYield: false },
  };
  const fakeLocalAgents = {
    active: () => fakeAgent,
    list: () => [fakeAgent],
    request: async (_agent: any, op: string, args: any) => {
      assert.equal(op, "exec");
      const cmd = String(args.command || "");
      if (cmd.includes("GIT_TERMINAL_PROMPT='0'")) {
        if (cmd.includes("'config'") && cmd.includes("'--get-regexp'")) {
          return { exitCode: probeExitCode, output: probeOutput };
        }
        return { exitCode: 1, output: "" };
      }
      sentExecs.push(cmd);
      return { exitCode: 0, output: "committed" };
    },
  };
  const fakeEmployee = {
    async profile() { return { id: "emp-a", name: "bota", ownerId: "u-1" }; },
    async findTask() { return undefined; },
    async claimWorkspace() { return true; },
    async getChainGitSnapshots() { return {}; },
    async recordGitSnapshots() {},
    async consumeApprovedActions() { return false; },
    async isDivergenceAcknowledged() { return false; },
  };

  const tools = await Tools.create(
    {
      store,
      vault: new Vault(store),
      mcpFor: () => ({}),
      employeeFor: async () => fakeEmployee,
      handoffs: { commandSide: async () => undefined },
      relay: { enabled: async () => false },
      localAgents: fakeLocalAgents,
    } as any,
    session,
    { model: "", provider: {} },
    new AbortController().signal,
    () => {},
  );

  // Case A: neither user.name nor user.email configured on local client -> PowerShell env preamble injected.
  probeExitCode = 1;
  probeOutput = "";
  const callArgs = { command: 'git commit -m "local test"' };
  const rUnset = await tools.execute({ id: "l1", name: "bash", arguments: callArgs }, {} as any);
  assert.equal(rUnset.error, false);
  assert.equal(callArgs.command, 'git commit -m "local test"', "must not mutate original call arguments");
  assert.equal(sentExecs.length, 1);
  assert.match(sentExecs[0], /^\$env:GIT_CONFIG_COUNT='2'; \$env:GIT_CONFIG_KEY_0='user\.name'; \$env:GIT_CONFIG_VALUE_0='Vega\[bota\]'; \$env:GIT_CONFIG_KEY_1='user\.email'; \$env:GIT_CONFIG_VALUE_1='vega-bot@vega\.local'\ngit commit -m "local test"$/);

  // Case B: user.name and user.email already configured on local client -> command sent untouched.
  probeExitCode = 0;
  probeOutput = "global\tuser.name Local Human\nglobal\tuser.email human@local.dev\n";
  const rConfigured = await tools.execute({ id: "l2", name: "bash", arguments: { command: 'git commit -m "local configured"' } }, {} as any);
  assert.equal(rConfigured.error, false);
  assert.equal(sentExecs.length, 2);
  assert.equal(sentExecs[1], 'git commit -m "local configured"');
});

test("Prompt rules document default bot git commit identity and precedence", () => {
  assert.match(CODING_RULES, /Git 提交身份规则.*Vega\[<bot名>\].*vega-bot@vega\.local/);
  assert.match(specialistSystemPrompt("code_agent"), /Vega\[<bot名>\].*vega-bot@vega\.local/);
  assert.match(specialistSystemPrompt("ui_polish_agent"), /Vega\[<bot名>\].*vega-bot@vega\.local/);
});
