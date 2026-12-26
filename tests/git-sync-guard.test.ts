import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import {
  extractGitSshCommand,
  inspectGitSyncOperations,
} from "../server/core/shell-policy";
import {
  captureGitRepoSnapshots,
  evaluateGitSyncPreflight,
  formatChainGitSnapshotContext,
  isFeatureOrWorkBranchName,
  isMainlineBranchName,
  isSharedIntegrationBranchName,
  type GitRunner,
} from "../server/core/git-sync-guard";

const IS_WIN = process.platform === "win32";

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

const localRunGit: GitRunner = (dir, args, opts) =>
  new Promise((resolve) => {
    execFile(
      "git",
      ["-C", dir, ...args],
      {
        encoding: "utf8",
        timeout: opts?.timeoutMs ?? 6000,
        windowsHide: true,
        env: { ...process.env, ...(opts?.env || {}), GIT_TERMINAL_PROMPT: "0" },
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as any).code === "number" ? (err as any).code : 1) : 0;
        resolve({
          ok: !err && code === 0,
          exitCode: code,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
        });
      },
    );
  });

async function createMultiCloneFixture() {
  const root = await mkdtemp(join(tmpdir(), "vega-git-sync-"));
  const remoteDir = join(root, "origin.git");
  const aiDir = join(root, "ai-workspace");
  const userDir = join(root, "user-local");

  gitSync(root, ["init", "--bare", remoteDir]);
  gitSync(root, ["clone", remoteDir, aiDir]);
  gitSync(aiDir, ["config", "user.email", "ai@vega.local"]);
  gitSync(aiDir, ["config", "user.name", "Vega AI"]);

  // Mainline `release`
  await writeFile(join(aiDir, "app.ts"), "export const version = 'r1';\n", "utf8");
  gitSync(aiDir, ["add", "app.ts"]);
  gitSync(aiDir, ["commit", "-m", "release init"]);
  gitSync(aiDir, ["branch", "-M", "release"]);
  gitSync(aiDir, ["push", "-u", "origin", "release"]);
  gitSync(remoteDir, ["symbolic-ref", "HEAD", "refs/heads/release"]);

  // Shared integration `dev` diverged from `release` with others' unreleased work
  gitSync(aiDir, ["checkout", "-b", "dev", "release"]);
  await writeFile(join(aiDir, "other-team.ts"), "export const other = 1;\n", "utf8");
  gitSync(aiDir, ["add", "other-team.ts"]);
  gitSync(aiDir, ["commit", "-m", "other team dev commit 1"]);
  await writeFile(join(aiDir, "other-team.ts"), "export const other = 2;\n", "utf8");
  gitSync(aiDir, ["add", "other-team.ts"]);
  gitSync(aiDir, ["commit", "-m", "other team dev commit 2"]);
  gitSync(aiDir, ["push", "-u", "origin", "dev"]);

  // Clone user's independent local copy
  gitSync(root, ["clone", remoteDir, userDir]);
  gitSync(userDir, ["config", "user.email", "user@vega.local"]);
  gitSync(userDir, ["config", "user.name", "Human User"]);
  gitSync(userDir, ["fetch", "origin"]);

  return {
    root,
    remoteDir,
    aiDir,
    userDir,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function createE2EFixture() {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(
    store,
    new Catalog(store, new Subscriptions(store, "")),
    new Chrome(store, new ChromeBridge(), ""),
  );
  engine.employee.closed = true;
  await store.put("config", {
    contextMode: "acp",
    scenes: {
      lightweight: ["fixture/light"],
      coding: ["fixture/strong"],
      computer: ["fixture/light"],
    },
    provider: {
      fixture: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: {
          light: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
          strong: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
        },
      },
    },
  });
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "u1", "owner", "unused", "operator", 0, Date.now(), 0);
  const close = async () => {
    await engine.close();
    await store.close();
  };
  return { store, engine, close };
}

test("branch role classification and command parser stay workflow-agnostic", () => {
  // Mainline
  for (const name of ["main", "master", "release", "trunk", "stable", "prod", "release/v2", "version/261211/release"]) {
    assert.equal(isMainlineBranchName(name), true, `mainline: ${name}`);
    assert.equal(isSharedIntegrationBranchName(name), false, `not integration: ${name}`);
  }
  // Shared integration/env branches
  for (const name of ["dev", "develop", "test", "staging", "qa", "sit", "uat", "pre", "integration", "version/261211/test", "env/staging"]) {
    assert.equal(isSharedIntegrationBranchName(name), true, `integration: ${name}`);
    assert.equal(isFeatureOrWorkBranchName(name), false, `not feature: ${name}`);
  }
  // Feature / fix branches — even when containing "test" or "dev" in feature name
  for (const name of ["feat/test", "feat/add-dev-mode", "fix/staging-bug", "version/261211/feat/ai-native-123", "version/261211/feat/test", "hotfix/dev"]) {
    assert.equal(isFeatureOrWorkBranchName(name), true, `feature: ${name}`);
    assert.equal(isSharedIntegrationBranchName(name), false, `not integration: ${name}`);
  }

  // Command inspection & SSH command extraction
  const ops = inspectGitSyncOperations(
    `export GIT_SSH_COMMAND="ssh -i '/tmp/k' -o BatchMode=yes"; cd /ws/be && git fetch origin dev && git switch -c feat/new origin/release && git merge --no-ff origin/dev`,
  );
  assert.deepEqual(
    ops.map((o) => [o.op, o.dir, o.newBranch || "", o.baseRef || "", o.refs.join(",")]),
    [
      ["fetch", "/ws/be", "", "", "dev"],
      ["branch_create", "/ws/be", "feat/new", "origin/release", "origin/release"],
      ["merge", "/ws/be", "", "", "origin/dev"],
    ],
  );
  assert.equal(
    extractGitSshCommand(`export GIT_SSH_COMMAND="ssh -i '/tmp/k' -o BatchMode=yes"; git fetch origin`),
    "ssh -i '/tmp/k' -o BatchMode=yes",
  );
  assert.equal(
    extractGitSshCommand(`git -c core.sshCommand="ssh -i /tmp/k2" ls-remote origin`),
    "ssh -i /tmp/k2",
  );
});

test("Scenario A (AI wrong, User right): detects remote rebuild of polluted branch -> likely_remote_cleaner", async () => {
  const fx = await createMultiCloneFixture();
  try {
    // AI mistakenly cut feat/x from `dev` (polluted!) and pushed it.
    gitSync(fx.aiDir, ["checkout", "-b", "feat/x", "origin/dev"]);
    await writeFile(join(fx.aiDir, "feat.ts"), "export const feat = 'ai-v1';\n", "utf8");
    gitSync(fx.aiDir, ["add", "feat.ts"]);
    gitSync(fx.aiDir, ["commit", "-m", "feat: implement from wrong base"]);
    gitSync(fx.aiDir, ["push", "-u", "origin", "feat/x"]);

    // Capture Task 1 snapshot before out-of-band rebuild.
    const snap = await captureGitRepoSnapshots(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" push -u origin feat/x`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );

    // User notices feat/x was cut from wrong base `dev`; user rebuilds feat/x cleanly from `release` locally and force-pushes!
    gitSync(fx.userDir, ["checkout", "-B", "feat/x", "origin/release"]);
    await writeFile(join(fx.userDir, "user-clean.ts"), "export const clean = true;\n", "utf8");
    gitSync(fx.userDir, ["add", "user-clean.ts"]);
    gitSync(fx.userDir, ["commit", "-m", "feat: clean rebuild from release"]);
    gitSync(fx.userDir, ["push", "-f", "origin", "feat/x"]);

    // AI starts next turn: first, before fetching, preflight catches stale remote ref!
    const beforeFetch = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" commit -m "more work"`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN, snapshots: snap },
    );
    assert.equal(beforeFetch.ok, false);
    if (!beforeFetch.ok && beforeFetch.mode === "divergence_check_required") {
      assert.equal(beforeFetch.diagnosis.anomaly, "stale_remote_ref");
    } else {
      assert.fail("expected stale_remote_ref before fetch");
    }

    // AI fetches with explicit refspec (forced update into refs/remotes/origin/feat/x)
    gitSync(fx.aiDir, ["fetch", "--no-tags", "--prune", "origin", "+refs/heads/feat/x:refs/remotes/origin/feat/x"]);

    // Now AI tries to merge origin/feat/x or commit on stale local feat/x -> blocked with symmetric diagnosis!
    const afterFetch = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" merge origin/feat/x`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN, snapshots: snap },
    );
    assert.equal(afterFetch.ok, false);
    if (!afterFetch.ok && afterFetch.mode === "divergence_check_required") {
      assert.equal(afterFetch.diagnosis.anomaly, "remote_rewritten");
      assert.equal(afterFetch.diagnosis.assessment, "likely_remote_cleaner");
      assert.equal(afterFetch.diagnosis.localSide.integrationPolluted, true);
      assert.equal(afterFetch.diagnosis.remoteSide.integrationPolluted, false);
      assert.ok(afterFetch.diagnosis.localSide.missingOnOtherCount >= 1);
    } else {
      assert.fail("expected divergence_check_required after fetch");
    }
  } finally {
    await fx.cleanup();
  }
});

test("Scenario B (AI right, User wrong!): warns proactively when user force-pushed a polluted or regressed branch -> likely_local_cleaner", async () => {
  const fx = await createMultiCloneFixture();
  try {
    // AI cleanly cuts feat/y from `release`, commits verified work, pushes.
    gitSync(fx.aiDir, ["checkout", "-b", "feat/y", "origin/release"]);
    await writeFile(join(fx.aiDir, "verified.ts"), "export const verified = 42;\n", "utf8");
    gitSync(fx.aiDir, ["add", "verified.ts"]);
    gitSync(fx.aiDir, ["commit", "-m", "feat: verified clean fix"]);
    gitSync(fx.aiDir, ["push", "-u", "origin", "feat/y"]);

    const snap = await captureGitRepoSnapshots(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" push -u origin feat/y`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );

    // User MISTAKENLY rebuilds feat/y from `dev` (polluted!) and drops AI's verified commit, force-pushing remote!
    gitSync(fx.userDir, ["checkout", "-B", "feat/y", "origin/dev"]);
    await writeFile(join(fx.userDir, "oops.ts"), "export const oops = true;\n", "utf8");
    gitSync(fx.userDir, ["add", "oops.ts"]);
    gitSync(fx.userDir, ["commit", "-m", "rebuilt from wrong branch"]);
    gitSync(fx.userDir, ["push", "-f", "origin", "feat/y"]);

    gitSync(fx.aiDir, ["fetch", "--no-tags", "--prune", "origin", "+refs/heads/feat/y:refs/remotes/origin/feat/y"]);

    // AI attempts to work on feat/y -> preflight MUST NOT tell AI to blindly reset to remote!
    // Instead it flags `likely_local_cleaner` with reverse warning!
    const res = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" commit -m "next step"`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN, snapshots: snap },
    );
    assert.equal(res.ok, false);
    if (!res.ok && res.mode === "divergence_check_required") {
      assert.equal(res.diagnosis.anomaly, "remote_rewritten");
      assert.equal(res.diagnosis.assessment, "likely_local_cleaner");
      assert.equal(res.diagnosis.localSide.integrationPolluted, false);
      assert.equal(res.diagnosis.remoteSide.integrationPolluted, true);
      assert.equal(res.diagnosis.localSide.missingOnOtherCount, 1);
      assert.match(res.diagnosis.summary, /反向预警/);
      assert.ok(res.diagnosis.localSide.uniqueCommits.some((c) => c.includes("verified clean fix")));
    } else {
      assert.fail("expected likely_local_cleaner reverse warning");
    }

    // Safe non-destructive escape: pushing AI's clean local branch to a brand-new remote branch name is ALLOWED!
    const safeNewPush = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" push -u origin HEAD:feat/y-clean`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN, snapshots: snap },
    );
    assert.equal(safeNewPush.ok, true);
  } finally {
    await fx.cleanup();
  }
});

test("Scenario C (Clean equivalent rebase by user): git cherry detects 0 lost commits -> clean_equivalent_rebase", async () => {
  const fx = await createMultiCloneFixture();
  try {
    // AI cleanly branches feat/z from `release`, commits C1, pushes.
    gitSync(fx.aiDir, ["checkout", "-b", "feat/z", "origin/release"]);
    await writeFile(join(fx.aiDir, "module.ts"), "export const mod = 1;\n", "utf8");
    gitSync(fx.aiDir, ["add", "module.ts"]);
    gitSync(fx.aiDir, ["commit", "-m", "feat: add module"]);
    gitSync(fx.aiDir, ["push", "-u", "origin", "feat/z"]);

    // Mainline `release` advances by 1 commit on user side, user cleanly rebases feat/z onto newer `release` & force-pushes.
    gitSync(fx.userDir, ["checkout", "release"]);
    await writeFile(join(fx.userDir, "rel2.ts"), "export const r2 = true;\n", "utf8");
    gitSync(fx.userDir, ["add", "rel2.ts"]);
    gitSync(fx.userDir, ["commit", "-m", "release advance"]);
    gitSync(fx.userDir, ["push", "origin", "release"]);

    gitSync(fx.userDir, ["fetch", "origin"]);
    gitSync(fx.userDir, ["checkout", "-b", "feat/z", "origin/feat/z"]);
    gitSync(fx.userDir, ["rebase", "release"]);
    gitSync(fx.userDir, ["push", "-f", "origin", "feat/z"]);

    gitSync(fx.aiDir, ["fetch", "--no-tags", "--prune", "origin"]);

    // Merging origin/feat/z into old local feat/z would duplicate the commit -> caught as `clean_equivalent_rebase`!
    const mergeAttempt = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" merge origin/feat/z`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    assert.equal(mergeAttempt.ok, false);
    if (!mergeAttempt.ok && mergeAttempt.mode === "divergence_check_required") {
      assert.equal(mergeAttempt.diagnosis.anomaly, "remote_rewritten");
      assert.equal(mergeAttempt.diagnosis.assessment, "clean_equivalent_rebase");
      assert.equal(mergeAttempt.diagnosis.localSide.missingOnOtherCount, 0);
      assert.equal(mergeAttempt.diagnosis.localSide.equivalentOnOtherCount, 1);
    } else {
      assert.fail("expected clean_equivalent_rebase diagnosis");
    }

    // Switching cleanly to a new branch from origin/feat/z is ALLOWED (non-destructive escape hatch)!
    const switchNew = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" switch -c feat/z-synced origin/feat/z`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    assert.equal(switchNew.ok, true);
  } finally {
    await fx.cleanup();
  }
});

test("Scenario D (Remote branch deleted): distinguishes unmerged deletion vs already-merged cleanup", async () => {
  const fx = await createMultiCloneFixture();
  try {
    // 1. Unmerged branch deleted on remote (exact incident pattern from the session!)
    gitSync(fx.aiDir, ["checkout", "-b", "feat/deleted-unmerged", "origin/dev"]);
    await writeFile(join(fx.aiDir, "lost.ts"), "export const lost = 1;\n", "utf8");
    gitSync(fx.aiDir, ["add", "lost.ts"]);
    gitSync(fx.aiDir, ["commit", "-m", "feat: work on deleted branch"]);
    gitSync(fx.aiDir, ["push", "-u", "origin", "feat/deleted-unmerged"]);

    // User deletes it on remote
    gitSync(fx.userDir, ["push", "origin", ":feat/deleted-unmerged"]);

    // Even BEFORE AI runs `git fetch --prune`, Tier B `ls-remote` catches `remote_branch_deleted` immediately!
    const unmergedRes = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" commit -m "continue on deleted branch"`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    assert.equal(unmergedRes.ok, false);
    if (!unmergedRes.ok && unmergedRes.mode === "divergence_check_required") {
      assert.equal(unmergedRes.diagnosis.anomaly, "remote_branch_deleted");
      assert.equal(unmergedRes.diagnosis.assessment, "remote_deleted_unmerged");
      assert.equal(unmergedRes.diagnosis.localSide.integrationPolluted, true);
      assert.ok(unmergedRes.diagnosis.localSide.missingOnOtherCount >= 1);
    } else {
      assert.fail("expected remote_deleted_unmerged");
    }

    // 2. Branch already merged into `release` and then cleaned up on remote
    gitSync(fx.aiDir, ["checkout", "-b", "feat/merged-done", "origin/release"]);
    await writeFile(join(fx.aiDir, "shipped.ts"), "export const shipped = 1;\n", "utf8");
    gitSync(fx.aiDir, ["add", "shipped.ts"]);
    gitSync(fx.aiDir, ["commit", "-m", "feat: shipped work"]);
    gitSync(fx.aiDir, ["push", "-u", "origin", "feat/merged-done"]);

    gitSync(fx.userDir, ["fetch", "origin"]);
    gitSync(fx.userDir, ["checkout", "release"]);
    gitSync(fx.userDir, ["merge", "--no-ff", "origin/feat/merged-done", "-m", "merge shipped"]);
    gitSync(fx.userDir, ["push", "origin", "release"]);
    gitSync(fx.userDir, ["push", "origin", ":feat/merged-done"]);
    gitSync(fx.aiDir, ["fetch", "--no-tags", "--prune", "origin"]);

    const mergedRes = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" commit -m "late commit"`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    assert.equal(mergedRes.ok, false);
    if (!mergedRes.ok && mergedRes.mode === "divergence_check_required") {
      assert.equal(mergedRes.diagnosis.anomaly, "remote_branch_deleted");
      assert.equal(mergedRes.diagnosis.assessment, "already_merged_into_mainline");
    } else {
      assert.fail("expected already_merged_into_mainline");
    }
  } finally {
    await fx.cleanup();
  }
});

test("Scenario E (Reverse integration merge): blocks cross-baseline dev->feat merge while keeping GitFlow, trunk-based, and detached cherry-pick green", async () => {
  const fx = await createMultiCloneFixture();
  try {
    // 1. Clean feature branch anchored on `release` tries `git merge origin/dev` -> BLOCKED!
    gitSync(fx.aiDir, ["checkout", "-b", "feat/clean-rel", "origin/release"]);
    await writeFile(join(fx.aiDir, "clean.ts"), "export const c = 1;\n", "utf8");
    gitSync(fx.aiDir, ["add", "clean.ts"]);
    gitSync(fx.aiDir, ["commit", "-m", "feat: clean"]);

    const revMerge = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" merge --no-ff origin/dev`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    assert.equal(revMerge.ok, false);
    if (!revMerge.ok && revMerge.mode === "approval_required") {
      assert.equal(revMerge.hit.kind, "reverse_integration_merge");
      assert.match(revMerge.hit.safeAlternative, /--detach/);
      assert.match(revMerge.hit.safeAlternative, /cherry-pick/);
    } else {
      assert.fail("expected reverse_integration_merge approval_required");
    }

    // 2. Merging mainline `origin/release` into `feat/clean-rel` -> ALLOWED!
    const mainlineMerge = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" merge origin/release`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    assert.equal(mainlineMerge.ok, true);

    // 3. Detached HEAD integration (`checkout --detach origin/dev` + `cherry-pick` + `push HEAD:dev`) -> ALLOWED!
    const featSha = gitSync(fx.aiDir, ["rev-parse", "HEAD"]);
    gitSync(fx.aiDir, ["checkout", "--detach", "origin/dev"]);
    const cpCheck = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" cherry-pick ${featSha}`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    assert.equal(cpCheck.ok, true);

    // 4. Pure GitFlow: feature branch genuinely cut from `origin/dev` (ahead of `release`) merging newer `origin/dev` -> ALLOWED (0 false positives!)
    gitSync(fx.aiDir, ["checkout", "-b", "feat/gitflow-from-dev", "origin/dev"]);
    gitSync(fx.userDir, ["checkout", "dev"]);
    await writeFile(join(fx.userDir, "dev-more.ts"), "export const d3 = 3;\n", "utf8");
    gitSync(fx.userDir, ["add", "dev-more.ts"]);
    gitSync(fx.userDir, ["commit", "-m", "dev advance"]);
    gitSync(fx.userDir, ["push", "origin", "dev"]);
    gitSync(fx.aiDir, ["fetch", "origin", "+refs/heads/dev:refs/remotes/origin/dev"]);

    const gitflowMerge = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" merge origin/dev`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    assert.equal(gitflowMerge.ok, true, "pure GitFlow feature branched from dev must not false-positive");

    // 5. Syncing `dev` itself (`HEAD=dev`, `git merge origin/dev`) -> ALLOWED!
    gitSync(fx.aiDir, ["checkout", "dev"]);
    const selfSync = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" merge origin/dev`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    assert.equal(selfSync.ok, true);
  } finally {
    await fx.cleanup();
  }
});

test("Scenario F (Normal daily dev & stale local base ref): zero false positives on normal collaboration, catches stale base on branch_create", async () => {
  const fx = await createMultiCloneFixture();
  try {
    // 1. Normal same-branch collaboration (remote advances FF, local adds another commit):
    //    `R_old` IS ancestor of `R_new`, both clean, 0 duplicate patches -> ALLOWED!
    gitSync(fx.aiDir, ["checkout", "-b", "feat/collab", "origin/release"]);
    await writeFile(join(fx.aiDir, "a.ts"), "export const a = 1;\n", "utf8");
    gitSync(fx.aiDir, ["add", "a.ts"]);
    gitSync(fx.aiDir, ["commit", "-m", "ai init collab"]);
    gitSync(fx.aiDir, ["push", "-u", "origin", "feat/collab"]);

    // User pushes a normal fast-forward commit on feat/collab
    gitSync(fx.userDir, ["fetch", "origin"]);
    gitSync(fx.userDir, ["checkout", "-b", "feat/collab", "origin/feat/collab"]);
    await writeFile(join(fx.userDir, "b.ts"), "export const b = 2;\n", "utf8");
    gitSync(fx.userDir, ["add", "b.ts"]);
    gitSync(fx.userDir, ["commit", "-m", "user collab commit"]);
    gitSync(fx.userDir, ["push", "origin", "feat/collab"]);

    // AI fetches normally and also makes a local commit -> normal merge must be ALLOWED!
    gitSync(fx.aiDir, ["fetch", "origin"]);
    await writeFile(join(fx.aiDir, "c.ts"), "export const c = 3;\n", "utf8");
    gitSync(fx.aiDir, ["add", "c.ts"]);
    gitSync(fx.aiDir, ["commit", "-m", "ai parallel commit"]);

    const normalMerge = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" merge origin/feat/collab`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    assert.equal(normalMerge.ok, true, "normal same-branch FF collaboration must never false-positive");

    // 2. Brand-new unpushed local branch -> ALLOWED!
    gitSync(fx.aiDir, ["checkout", "-b", "feat/local-only", "origin/release"]);
    const localOnlyCommit = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" commit -m "wip"`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    assert.equal(localOnlyCommit.ok, true);

    // 3. Stale base ref on `git switch -c feat/from-stale release` when remote `release` moved ahead!
    gitSync(fx.userDir, ["checkout", "release"]);
    await writeFile(join(fx.userDir, "rel-new.ts"), "export const rn = 1;\n", "utf8");
    gitSync(fx.userDir, ["add", "rel-new.ts"]);
    gitSync(fx.userDir, ["commit", "-m", "release hotfix"]);
    gitSync(fx.userDir, ["push", "origin", "release"]);

    const staleBase = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" switch -c feat/from-stale release`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    assert.equal(staleBase.ok, false);
    if (!staleBase.ok && staleBase.mode === "divergence_check_required") {
      assert.equal(staleBase.diagnosis.anomaly, "stale_base_ref");
    } else {
      assert.fail("expected stale_base_ref when local release is behind live remote");
    }
  } finally {
    await fx.cleanup();
  }
});

test("E2E: Tools + Employee chain snapshot handoff, divergence block, task_ask_user unblock without deadlock, and reverse-merge approval", async () => {
  const { store, engine, close } = await createE2EFixture();
  const fx = await createMultiCloneFixture();
  try {
    const created = await engine.employee.create({ name: "泛用Git守护者" }, "u1");
    const emp = await engine.employee.for(created.id);

    // Task 1: AI cleanly creates feat/e2e from origin/release, commits, and pushes via Tools.
    const t1Res = await emp.execute("", { action: "add", kind: "todo", text: "开发 feat/e2e" });
    const t1Id = t1Res.value.id as string;
    const s1 = await store.newSession({
      cwd: fx.aiDir,
      scene: "lightweight",
      employeeId: emp.employeeId,
      taskId: t1Id,
      ownerId: "u1",
      title: "t1",
    });
    await emp.updateTask(t1Id, (t) => {
      t.status = "running";
      t.workSession = s1.id;
      t.cwd = fx.aiDir;
    });
    emp.busy.set(t1Id, { computer: false, session: s1.id });

    const cfg = await engine.config(s1);
    const model = await engine.catalog.resolve(cfg, "fixture/light");
    const tools1 = await Tools.create(engine, s1, cfg, new AbortController().signal, () => {});
    try {
      const createRes = await tools1.execute(
        { id: "t1-1", name: "bash", arguments: { command: `git -C "${fx.aiDir}" switch -c feat/e2e origin/release` } },
        model,
      );
      assert.ok(!createRes.error, `switch -c should succeed: ${JSON.stringify(createRes.value)}`);
      await writeFile(join(fx.aiDir, "e2e.ts"), "export const e2e = 1;\n", "utf8");
      const pushRes = await tools1.execute(
        {
          id: "t1-2",
          name: "bash",
          arguments: {
            command: IS_WIN
              ? `git -C "${fx.aiDir}" add e2e.ts; git -C "${fx.aiDir}" commit -m "feat: e2e v1"; git -C "${fx.aiDir}" push -u origin feat/e2e`
              : `git -C "${fx.aiDir}" add e2e.ts && git -C "${fx.aiDir}" commit -m "feat: e2e v1" && git -C "${fx.aiDir}" push -u origin feat/e2e`,
          },
        },
        model,
      );
      assert.ok(!pushRes.error, `commit+push should succeed: ${JSON.stringify(pushRes.value)}`);

      // Verify Task 1 persisted gitSnapshots!
      const t1 = (await emp.findTask(t1Id))!;
      assert.ok(t1.gitSnapshots && Object.keys(t1.gitSnapshots).length === 1, "Task 1 must persist gitSnapshots");
      const snapLine = formatChainGitSnapshotContext(t1.gitSnapshots);
      assert.match(snapLine, /feat\/e2e/);
      assert.match(snapLine, /origin\/release/);

      // Reverse-merging `origin/dev` into `feat/e2e` is blocked with git_approval_required!
      const revBlocked = await tools1.execute(
        { id: "t1-3", name: "bash", arguments: { command: `git -C "${fx.aiDir}" merge origin/dev` } },
        model,
      );
      assert.equal(revBlocked.error, true);
      assert.equal(revBlocked.value?.code, "git_approval_required");
      assert.equal(revBlocked.value?.kind, "reverse_integration_merge");
    } finally {
      await tools1.close();
      emp.releaseWorkspace(t1Id, false, undefined, true);
      emp.busy.delete(t1Id);
    }

    // Mark Task 1 done, then spawn follow-up Task 2 in the SAME chain!
    await emp.updateTask(t1Id, (t) => { t.status = "done"; });
    const t2Res = await emp.execute("", {
      action: "add",
      kind: "todo",
      text: "续做 feat/e2e",
      parentTaskId: t1Id,
      relation: "follow_up",
    });
    const t2Id = t2Res.value.id as string;
    const s2 = await store.newSession({
      cwd: fx.aiDir,
      scene: "lightweight",
      employeeId: emp.employeeId,
      taskId: t2Id,
      ownerId: "u1",
      title: "t2",
    });
    await emp.updateTask(t2Id, (t) => {
      t.status = "running";
      t.workSession = s2.id;
      t.cwd = fx.aiDir;
    });
    emp.busy.set(t2Id, { computer: false, session: s2.id });

    // Out-of-band: user mistakenly rebuilds `feat/e2e` from polluted `dev` and force-pushes remote!
    gitSync(fx.userDir, ["checkout", "-B", "feat/e2e", "origin/dev"]);
    await writeFile(join(fx.userDir, "bad-rebuild.ts"), "export const bad = true;\n", "utf8");
    gitSync(fx.userDir, ["add", "bad-rebuild.ts"]);
    gitSync(fx.userDir, ["commit", "-m", "bad rebuild from dev"]);
    gitSync(fx.userDir, ["push", "-f", "origin", "feat/e2e"]);

    // AI fetches via bash, then tries to commit in Task 2 -> blocked with `git_divergence_check_required` (`likely_local_cleaner`)!
    const tools2 = await Tools.create(engine, s2, cfg, new AbortController().signal, () => {});
    try {
      const fetchRes = await tools2.execute(
        {
          id: "t2-1",
          name: "bash",
          arguments: { command: `git -C "${fx.aiDir}" fetch --no-tags --prune origin +refs/heads/feat/e2e:refs/remotes/origin/feat/e2e` },
        },
        model,
      );
      assert.ok(!fetchRes.error, "git fetch itself must always be allowed");

      await writeFile(join(fx.aiDir, "e2e.ts"), "export const e2e = 2;\n", "utf8");
      const commitBlocked = await tools2.execute(
        {
          id: "t2-2",
          name: "bash",
          arguments: {
            command: IS_WIN
              ? `git -C "${fx.aiDir}" add e2e.ts; git -C "${fx.aiDir}" commit -m "feat: e2e v2"`
              : `git -C "${fx.aiDir}" add e2e.ts && git -C "${fx.aiDir}" commit -m "feat: e2e v2"`,
          },
        },
        model,
      );
      assert.equal(commitBlocked.error, true);
      assert.equal(commitBlocked.value?.code, "git_divergence_check_required");
      assert.equal(commitBlocked.value?.anomaly, "remote_rewritten");
      assert.equal(commitBlocked.value?.assessment, "likely_local_cleaner");

      // AI calls `task_ask_user` to warn user; user replies "你本地的是对的，先在本地继续提交".
      const askUser = await tools2.execute(
        { id: "t2-3", name: "task_ask_user", arguments: { question: "检测到远端 feat/e2e 混入了 dev 提交且丢失本地 e2e v1，请确认基准分支" } },
        model,
      );
      assert.equal(askUser.stop, true);
      emp.busy.delete(t2Id);

      await emp.control({ action: "answer", id: t2Id, text: "远端我建错了，以你本地干净分支为准先继续提交" });
      await emp.updateTask(t2Id, (t) => { t.status = "running"; });
      emp.busy.set(t2Id, { computer: false, session: s2.id });

      // After user answered, local commit on the acknowledged divergence state succeeds (NO deadlock)!
      const commitOk = await tools2.execute(
        {
          id: "t2-4",
          name: "bash",
          arguments: {
            command: IS_WIN
              ? `git -C "${fx.aiDir}" add e2e.ts; git -C "${fx.aiDir}" commit -m "feat: e2e v2"`
              : `git -C "${fx.aiDir}" add e2e.ts && git -C "${fx.aiDir}" commit -m "feat: e2e v2"`,
          },
        },
        model,
      );
      assert.ok(!commitOk.error, `commit after user acknowledgement should succeed: ${JSON.stringify(commitOk.value)}`);

      // Destructive `git push -f` STILL strictly requires `task_request_approval(actionId)`!
      const forcePushStillBlocked = await tools2.execute(
        { id: "t2-5", name: "bash", arguments: { command: `git -C "${fx.aiDir}" push -f origin feat/e2e` } },
        model,
      );
      assert.equal(forcePushStillBlocked.error, true);
      assert.equal(forcePushStillBlocked.value?.code, "git_approval_required");
      assert.equal(forcePushStillBlocked.value?.kind, "force_push");
    } finally {
      await tools2.close();
      emp.releaseWorkspace(t2Id, false, undefined, true);
      emp.busy.delete(t2Id);
    }
  } finally {
    await fx.cleanup();
    await close();
  }
});

test("Scenario G (Reflog-pruned fallback & older-base regression): catches AI-right/user-wrong older-release rebuild and reflogless asymmetric divergence", async () => {
  const fx = await createMultiCloneFixture();
  try {
    // Advance `release` from r1 -> r2
    const r1Sha = gitSync(fx.aiDir, ["rev-parse", "origin/release"]);
    gitSync(fx.aiDir, ["checkout", "release"]);
    await writeFile(join(fx.aiDir, "app.ts"), "export const version = 'r2';\n", "utf8");
    gitSync(fx.aiDir, ["add", "app.ts"]);
    gitSync(fx.aiDir, ["commit", "-m", "release r2"]);
    gitSync(fx.aiDir, ["push", "origin", "release"]);

    // 1. AI cleanly develops feat/newer on r2 with verified commit C1 and pushes.
    gitSync(fx.aiDir, ["checkout", "-b", "feat/newer", "origin/release"]);
    await writeFile(join(fx.aiDir, "v2-work.ts"), "export const ok = true;\n", "utf8");
    gitSync(fx.aiDir, ["add", "v2-work.ts"]);
    gitSync(fx.aiDir, ["commit", "-m", "feat: verified on r2"]);
    gitSync(fx.aiDir, ["push", "-u", "origin", "feat/newer"]);

    // User locally had stale r1, mistakenly rebuilt feat/newer from r1 (dropping C1!) and force-pushed.
    gitSync(fx.userDir, ["checkout", "-B", "feat/newer", r1Sha]);
    await writeFile(join(fx.userDir, "stale-work.ts"), "export const stale = true;\n", "utf8");
    gitSync(fx.userDir, ["add", "stale-work.ts"]);
    gitSync(fx.userDir, ["commit", "-m", "user rebuild from stale r1"]);
    gitSync(fx.userDir, ["push", "-f", "origin", "feat/newer"]);

    gitSync(fx.aiDir, ["fetch", "--no-tags", "--prune", "origin", "+refs/heads/feat/newer:refs/remotes/origin/feat/newer"]);
    const olderBaseRes = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" commit -m "more"`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    assert.equal(olderBaseRes.ok, false);
    if (!olderBaseRes.ok && olderBaseRes.mode === "divergence_check_required") {
      assert.equal(olderBaseRes.diagnosis.anomaly, "remote_rewritten");
      assert.equal(olderBaseRes.diagnosis.assessment, "likely_local_cleaner");
      assert.match(olderBaseRes.diagnosis.summary, /更旧的主干基线/);
      assert.equal(olderBaseRes.diagnosis.localSide.missingOnOtherCount, 1);
    } else {
      assert.fail("expected likely_local_cleaner when remote regressed to older release base");
    }

    // 2. Even with reflog completely expired and NO chain snapshot, asymmetric dev-pollution divergence is still caught!
    gitSync(fx.aiDir, ["checkout", "-b", "feat/no-reflog", "origin/dev"]);
    await writeFile(join(fx.aiDir, "p.ts"), "export const p = 1;\n", "utf8");
    gitSync(fx.aiDir, ["add", "p.ts"]);
    gitSync(fx.aiDir, ["commit", "-m", "feat: from dev"]);
    gitSync(fx.aiDir, ["push", "-u", "origin", "feat/no-reflog"]);

    gitSync(fx.userDir, ["fetch", "origin"]);
    gitSync(fx.userDir, ["checkout", "-B", "feat/no-reflog", "origin/release"]);
    await writeFile(join(fx.userDir, "clean2.ts"), "export const c2 = 1;\n", "utf8");
    gitSync(fx.userDir, ["add", "clean2.ts"]);
    gitSync(fx.userDir, ["commit", "-m", "feat: clean from release"]);
    gitSync(fx.userDir, ["push", "-f", "origin", "feat/no-reflog"]);

    gitSync(fx.aiDir, ["fetch", "--no-tags", "--prune", "origin", "+refs/heads/feat/no-reflog:refs/remotes/origin/feat/no-reflog"]);
    gitSync(fx.aiDir, ["reflog", "expire", "--expire=now", "--all"]);

    const refloglessRes = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" merge origin/feat/no-reflog`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    assert.equal(refloglessRes.ok, false);
    if (!refloglessRes.ok && refloglessRes.mode === "divergence_check_required") {
      assert.equal(refloglessRes.diagnosis.anomaly, "diverged_rewrite_suspected");
      assert.equal(refloglessRes.diagnosis.assessment, "likely_remote_cleaner");
    } else {
      assert.fail("expected diverged_rewrite_suspected even with expired reflog");
    }
  } finally {
    await fx.cleanup();
  }
});

test("Regression: failed piped git push (exit 0) never poisons pushedBranches, and autoSetupMerge on origin/release never false-positives", async () => {
  const { store, engine, close } = await createE2EFixture();
  const fx = await createMultiCloneFixture();
  try {
    const created = await engine.employee.create({ name: "推送快照校验员" }, "u1");
    const emp = await engine.employee.for(created.id);
    const tRes = await emp.execute("", { action: "add", kind: "todo", text: "首次推送新功能分支" });
    const tId = tRes.value.id as string;
    const sess = await store.newSession({
      cwd: fx.aiDir,
      scene: "lightweight",
      employeeId: emp.employeeId,
      taskId: tId,
      ownerId: "u1",
      title: "pipe-push-regression",
    });
    await emp.updateTask(tId, (t) => {
      t.status = "running";
      t.workSession = sess.id;
      t.cwd = fx.aiDir;
    });
    emp.busy.set(tId, { computer: false, session: sess.id });

    const cfg = await engine.config(sess);
    const model = await engine.catalog.resolve(cfg, "fixture/light");
    const tools = await Tools.create(engine, sess, cfg, new AbortController().signal, () => {});
    const newBranch = "version/270108/feat/ai-native-1120427644141328767";
    try {
      // 1. Cut brand-new feature branch from release@<sha> and make 1 local commit (never pushed to remote).
      const relSha = gitSync(fx.aiDir, ["rev-parse", "release"]);
      gitSync(fx.aiDir, ["checkout", "-b", newBranch, relSha]);
      await writeFile(join(fx.aiDir, "ai-native.ts"), "export const feature = true;\n", "utf8");
      gitSync(fx.aiDir, ["add", "ai-native.ts"]);
      gitSync(fx.aiDir, ["commit", "-m", "feat: ai-native first commit"]);

      // 2. Simulate first push attempt failing (e.g. broken URL / missing SSH key via --receive-pack=nonexistent)
      //    while a trailing pipe / echo swallows the non-zero exit code so bash returns exitCode 0!
      const swallowedFailCmd = IS_WIN
        ? `git -C "${fx.aiDir}" push --receive-pack=vega-nonexistent-pack -u origin HEAD:refs/heads/${newBranch}; $global:LASTEXITCODE = 0; Write-Output "=== remote branch ==="`
        : `git -C "${fx.aiDir}" push --receive-pack=vega-nonexistent-pack -u origin HEAD:refs/heads/${newBranch} 2>&1 | tail -8; echo "=== remote branch ==="`;
      assert.equal(
        inspectGitSyncOperations(swallowedFailCmd, { windows: IS_WIN }).some((op) => op.op === "push"),
        true,
      );
      const failAttempt = await tools.execute(
        { id: "p-1", name: "bash", arguments: { command: swallowedFailCmd } },
        model,
      );
      assert.ok(!failAttempt.error, `swallowed failed push must return exit 0: ${JSON.stringify(failAttempt.value)}`);

      const afterFailedPush = (await emp.findTask(tId))!;
      const snapAfterFail = Object.values(afterFailedPush.gitSnapshots || {})[0];
      assert.equal(
        Boolean(snapAfterFail?.pushedBranches?.includes(`origin/${newBranch}`)),
        false,
        "failed piped push must NOT record unpushed branch into pushedBranches",
      );

      // 3. Second push attempt (with valid remote access) MUST succeed without false approval!
      const realPushCmd = IS_WIN
        ? `git -C "${fx.aiDir}" push -u origin HEAD:refs/heads/${newBranch}`
        : `git -C "${fx.aiDir}" push -u origin HEAD:refs/heads/${newBranch} 2>&1 | tail -8`;
      const secondAttempt = await tools.execute(
        { id: "p-2", name: "bash", arguments: { command: realPushCmd } },
        model,
      );
      assert.ok(!secondAttempt.error, `real first push must not trigger branch_divergence_conflict: ${JSON.stringify(secondAttempt.value)}`);

      const afterRealPush = (await emp.findTask(tId))!;
      const snapAfterReal = Object.values(afterRealPush.gitSnapshots || {})[0];
      assert.equal(
        Boolean(snapAfterReal?.pushedBranches?.includes(`origin/${newBranch}`)),
        true,
        "genuine push must record branch into pushedBranches",
      );

      // 4. Now if the branch IS genuinely deleted on remote out-of-band, pushing `HEAD` or explicit refspec IS caught!
      gitSync(fx.userDir, ["push", "origin", `:${newBranch}`]);
      const headPushAfterDelete = await tools.execute(
        { id: "p-3", name: "bash", arguments: { command: `git -C "${fx.aiDir}" push origin HEAD` } },
        model,
      );
      assert.equal(headPushAfterDelete.error, true, "`git push origin HEAD` on deleted branch must not bypass preflight");
      assert.equal(headPushAfterDelete.value?.code, "git_divergence_check_required");
      assert.equal(headPushAfterDelete.value?.anomaly, "remote_branch_deleted");
    } finally {
      await tools.close();
      emp.releaseWorkspace(tId, false, undefined, true);
      emp.busy.delete(tId);
    }

    // 5. `git checkout -b <feat> origin/release` auto-sets `branch.<feat>.merge = refs/heads/release`.
    //    When `origin/release` advances on remote before `<feat>` is pushed, `<feat>` must NOT false-positive!
    gitSync(fx.aiDir, ["checkout", "-b", "feat/from-origin-release", "origin/release"]);
    await writeFile(join(fx.aiDir, "new-feat.ts"), "export const nf = 1;\n", "utf8");
    gitSync(fx.aiDir, ["add", "new-feat.ts"]);
    gitSync(fx.aiDir, ["commit", "-m", "feat: local work"]);

    gitSync(fx.userDir, ["checkout", "release"]);
    await writeFile(join(fx.userDir, "teammate-rel.ts"), "export const tr = 1;\n", "utf8");
    gitSync(fx.userDir, ["add", "teammate-rel.ts"]);
    gitSync(fx.userDir, ["commit", "-m", "teammate release merge"]);
    gitSync(fx.userDir, ["push", "origin", "release"]);

    const commitOnAutoMergeFeat = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" commit -m "feat: more local work"`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    assert.equal(commitOnAutoMergeFeat.ok, true, "advancing origin/release must not block unpushed feature branch cut from origin/release");

    const pushOnAutoMergeFeat = await evaluateGitSyncPreflight(
      inspectGitSyncOperations(`git -C "${fx.aiDir}" push -u origin HEAD:refs/heads/feat/from-origin-release`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    assert.equal(pushOnAutoMergeFeat.ok, true, "first push of feature branch cut from origin/release must not block when origin/release advanced");

    // 6. `--single-branch` clone (no wildcard fetch refspec, so push does not create local refs/remotes/origin/<feat>):
    //    fallback `ls-remote` verification still records `pushedBranches` when push actually landed on remote!
    const singleDir = join(fx.root, "single-branch-clone");
    gitSync(fx.root, ["clone", "--single-branch", "--branch", "release", fx.remoteDir, singleDir]);
    gitSync(singleDir, ["config", "user.email", "ai@vega.local"]);
    gitSync(singleDir, ["config", "user.name", "Vega AI"]);
    gitSync(singleDir, ["checkout", "-b", "feat/single-clone", "origin/release"]);
    await writeFile(join(singleDir, "sb.ts"), "export const sb = 1;\n", "utf8");
    gitSync(singleDir, ["add", "sb.ts"]);
    gitSync(singleDir, ["commit", "-m", "feat: single-branch work"]);
    gitSync(singleDir, ["push", "origin", "HEAD:refs/heads/feat/single-clone"]);

    const sbSnap = await captureGitRepoSnapshots(
      inspectGitSyncOperations(`git -C "${singleDir}" push origin HEAD:refs/heads/feat/single-clone`, { windows: IS_WIN }),
      { runGit: localRunGit, windows: IS_WIN },
    );
    const sbEntry = Object.values(sbSnap)[0];
    assert.ok(sbEntry?.pushedBranches?.includes("origin/feat/single-clone"), "single-branch clone push verified via ls-remote");
    assert.ok(sbEntry?.remoteRefs?.["origin/feat/single-clone"], "single-branch clone records verified live SHA");

    // 7. `git push --delete origin feat/single-clone` normalizes to `:feat/single-clone` and cleans up snapshot on merge.
    gitSync(singleDir, ["push", "--delete", "origin", "feat/single-clone"]);
    const delOps = inspectGitSyncOperations(`git -C "${singleDir}" push --delete origin feat/single-clone`, { windows: IS_WIN });
    assert.deepEqual(delOps[0]?.refs, [":feat/single-clone"]);
    const afterDelSnap = await captureGitRepoSnapshots(delOps, {
      runGit: localRunGit,
      windows: IS_WIN,
      existing: sbSnap,
    });
    const afterDelEntry = Object.values(afterDelSnap)[0];
    assert.equal(Boolean(afterDelEntry?.pushedBranches?.includes("origin/feat/single-clone")), false);
    assert.equal(afterDelEntry?.remoteRefs?.["origin/feat/single-clone"], undefined);
    assert.deepEqual(afterDelEntry?.removedRemoteBranches, ["origin/feat/single-clone"]);
  } finally {
    await fx.cleanup();
    await close();
  }
});
