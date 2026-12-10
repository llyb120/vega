import { test } from "node:test";
import assert from "node:assert/strict";
import { explicitShellDirectory, isReadOnlyShellProbe } from "../server/core/shell-policy";
import { Store } from "../server/core/store";
import { Vault } from "../server/core/vault";
import { Employee } from "../server/core/employee";
import { Tools } from "../server/core/tools";

const OWNER = "276c13400141ac65d832194c03ee3b46";
const CLOUD_ROOT = `/device/workspace/.vega-users/${OWNER}/workspace`;
const CHAIN_A = `${CLOUD_ROOT}/bots/default/chains/tbef5dedb5de5425e8f96a2873718dd22`;
const CHAIN_B = `${CLOUD_ROOT}/bots/e83fe1b873b9d4b7c964306cc308f42db/chains/tcea9ffbeaa3f4a89b5cdfa9202c2a355`;
const SHARED_REPO = `${CLOUD_ROOT}/StoreRank/MarketCount`;

function mockCloud(owner = OWNER, root = CLOUD_ROOT) {
  return {
    owner,
    rootCwd: async () => root,
    fs: { realpath: async (p: string) => p },
  };
}

async function createEmployeeFixture() {
  const store = await Store.open(":memory:");
  const vault = new Vault(store);
  const root = new Employee(store, vault, {
    async config() { return { model: "p/m", provider: {} } as any; },
    async run() {},
    cancel() {},
    isRunning() { return false; },
    emit() {},
  });
  root.closed = true;
  return { store, root };
}

test("explicitShellDirectory resolves leading variable assignments for Session B and general POSIX patterns", () => {
  // Exact Session B patterns: WS=<chainDir>; cd $WS/shots && ...
  assert.equal(
    explicitShellDirectory(
      `WS=${CHAIN_B}; cd $WS/shots && curl -fsSL https://example.test/walkthrough.png -o walkthrough_1207.png`,
      false,
      CHAIN_B,
    ),
    CHAIN_B,
  );
  assert.equal(
    explicitShellDirectory(
      `WS=${CHAIN_B}; cd $WS/shots && rm -f t.png && curl -fsSL https://example.test/t.png -o t.png && cp t.png a.png`,
      false,
      CHAIN_B,
    ),
    CHAIN_B,
  );
  // Double-quoted, single-quoted, braced, and exported variable bindings
  assert.equal(
    explicitShellDirectory(`D="/abs/path" && cd "$D"/sub && npm test`, false, CHAIN_B),
    "/abs/path/sub",
  );
  assert.equal(
    explicitShellDirectory(`D='/abs/path'\ncd "\${D}/sub" && npm test`, false, CHAIN_B),
    "/abs/path/sub",
  );
  assert.equal(
    explicitShellDirectory(`export WS=/abs/path; cd $WS/shots && npm test`, false, CHAIN_B),
    "/abs/path/shots",
  );
  assert.equal(
    explicitShellDirectory(`# switch into repo\nexport WS=/abs/path\ncd "$WS"/shots && git fetch`, false, CHAIN_B),
    "/abs/path/shots",
  );
  // Leading `mkdir -p $D/shots && cd $D/shots` resolves to /root/task_... (NOT scopeCwd, NOT null)
  const rootTaskCmd = "D=/root/task_t1598e8c; mkdir -p $D/shots && cd $D/shots && pwd";
  const rootTaskResolved = explicitShellDirectory(rootTaskCmd, false, CHAIN_B);
  assert.equal(rootTaskResolved, "/root/task_t1598e8c/shots");
  assert.notEqual(rootTaskResolved, CHAIN_B);
  assert.equal(
    explicitShellDirectory("D=/root/task_t1598e8c; mkdir -p $D/shots && cd $D && pwd", false, CHAIN_B),
    "/root/task_t1598e8c",
  );
  // Session B messages[18] pattern: preamble + read-only echo/ls + mkdir -p $WS/shots && cd $WS/shots && curl -o ...
  assert.equal(
    explicitShellDirectory(
      `WS=${CHAIN_B}; echo "=== check ==="; ls $WS; mkdir -p $WS/shots && cd $WS/shots && curl -fsSL https://example.test/a.png -o a.png`,
      false,
      CHAIN_B,
    ),
    CHAIN_B,
  );
  // Path traversal out of a chain dir via `..` must NOT falsely stay normalized to the chain dir
  assert.equal(
    explicitShellDirectory(`WS=${CHAIN_B}; cd $WS/../../shared/repo && git fetch`, false, CHAIN_B),
    `${CLOUD_ROOT}/bots/e83fe1b873b9d4b7c964306cc308f42db/shared/repo`,
  );
  // Unresolved / variable-expanded / dynamic `cd` commands return null safely instead of throwing
  for (const cmd of [
    "cd $UNKNOWN/foo && ls",
    "export WS=rel; cd $WS/shots && ls",
    "WS=/a; cd $OTHER/b && ls",
    "WS=rel/dir; cd $WS && ls",
    "D=$(mktemp -d); cd $D && touch a",
    "D=$(mktemp -d); mkdir -p $D/shots && cd $D/shots && ls",
    "D=relative; mkdir -p $D && cd $D && touch a",
    "mkdir -p /tmp/foo && cd sub && touch a",
  ]) {
    assert.equal(explicitShellDirectory(cmd, false, CHAIN_B), null, cmd);
    assert.equal(explicitShellDirectory(cmd, false), null, cmd);
  }
  // `mkdir -p ... && cd <relative>` followed only by read-only `ls` also never throws (null without scopeCwd; confined write target with scopeCwd)
  assert.equal(explicitShellDirectory("D=relative; mkdir -p $D && cd $D && ls", false), null);
  assert.equal(explicitShellDirectory("D=relative; mkdir -p $D && cd $D && ls", false, CHAIN_B), CHAIN_B);
  assert.equal(explicitShellDirectory("mkdir -p /tmp/foo && cd sub && ls", false), null);
  assert.equal(explicitShellDirectory("mkdir -p /tmp/foo && cd sub && ls", false, CHAIN_B), "/tmp/foo");
  // Literal relative / wrong-platform leading `cd` still enforces the absolute-path rule
  assert.throws(() => explicitShellDirectory("cd rel/dir && ls", false, CHAIN_B), /绝对路径/);
  assert.throws(() => explicitShellDirectory("export NODE_ENV=test && cd ../other && ls", false, CHAIN_B), /绝对路径/);
});

test("explicitShellDirectory distinguishes write targets from read-only external cd/reads (Session A patterns)", () => {
  // Exact Session A pattern 1: write to $TMPDIR (inside chainCwd/.tmp), then read-only cd + node in /app/.output/server
  const sessionATmpdirCmd = [
    "cat > $TMPDIR/q.mjs <<'EOF'",
    "import fs from 'fs';",
    "const env = fs.readFileSync('/app/.env', 'utf8');",
    "console.log(env.length > 0);",
    "EOF",
    "cd /app/.output/server && node $TMPDIR/q.mjs 2>&1 | head -40",
  ].join("\n");
  assert.equal(isReadOnlyShellProbe(sessionATmpdirCmd, { windows: false }), false);
  assert.equal(explicitShellDirectory(sessionATmpdirCmd, false, CHAIN_A), CHAIN_A);

  // Exact Session A pattern 2: write to /tmp/an.mjs, then read-only cd + node in /app/.output/server
  const sessionATmpFileCmd = [
    "cat > /tmp/an.mjs <<'EOF'",
    "const p = '/app/.env';",
    "console.log(p);",
    "EOF",
    "cd /app/.output/server && node /tmp/an.mjs 2>&1 | tail -20",
  ].join("\n");
  assert.equal(isReadOnlyShellProbe(sessionATmpFileCmd, { windows: false }), false);
  assert.equal(explicitShellDirectory(sessionATmpFileCmd, false, CHAIN_A), "/tmp/an.mjs");

  // In-place sed edit on a single /tmp script scopes to that /tmp file
  assert.equal(
    explicitShellDirectory("sed -i 's/foo/bar/g' /tmp/an.mjs", false, CHAIN_A),
    "/tmp/an.mjs",
  );

  // Mutating command AFTER external `cd` must still NOT be treated as confined to CHAIN_A
  const mutAfterExternalCd = [
    "cat > $TMPDIR/q.mjs <<'EOF'",
    "console.log('ok');",
    "EOF",
    "cd /app/.output/server && npm run build",
  ].join("\n");
  assert.equal(explicitShellDirectory(mutAfterExternalCd, false, CHAIN_A), null);

  // Unquoted heredoc containing command substitution fails conservatively
  const unsafeHeredoc = [
    "cat > $TMPDIR/q.mjs <<EOF",
    "$(rm -rf /workspace/other)",
    "EOF",
  ].join("\n");
  assert.equal(explicitShellDirectory(unsafeHeredoc, false, CHAIN_A), null);

  // Dynamic preamble / unexpanded parameter ops / mid-script var reassignment / key=/abs args must NOT falsely confine to scopeCwd
  for (const cmd of [
    "D=$(echo /shared/repo); touch $D/evil",
    "D=$(rm -rf /shared/repo); echo hi",
    'X=/shared/repo; rm -rf "${X%/}/a"',
    "OUT=$TMPDIR/ok; echo start; OUT=$OTHER; touch $OUT",
    "echo start; TMPDIR=/shared/repo; touch $TMPDIR/evil",
    "dd of=/shared/repo/x if=/dev/zero count=1",
  ]) {
    assert.equal(explicitShellDirectory(cmd, false, CHAIN_A), null, cmd);
  }
});

test("cloud chain tasks fall back null directory to their own chain dir without cross-bot locking, while preserving shared-repo and same-chain locks", async (t) => {
  const { store, root } = await createEmployeeFixture();
  t.after(async () => { root.close(); await store.close(); });

  const botAProfile = await root.create({ name: "bot-a" }, OWNER);
  const botBProfile = await root.create({ name: "bot-b" }, OWNER);
  const botA = await root.for(botAProfile.id);
  const botB = await root.for(botBProfile.id);

  const taskAId = (await botA.execute("", { action: "add", kind: "todo", text: "task A" })).value.id;
  const taskBId = (await botB.execute("", { action: "add", kind: "todo", text: "task B" })).value.id;
  const taskBChildId = (await botB.execute("", { action: "add", kind: "todo", text: "task B child", parentTaskId: taskBId, relation: "subtask" })).value.id;

  await botA.update((s) => { botA.task(s, taskAId).status = "running"; });
  await botB.update((s) => {
    botB.task(s, taskBId).status = "running";
    botB.task(s, taskBChildId).status = "running";
  });

  const sA = await store.newSession({ ownerId: OWNER, employeeId: botAProfile.id, taskId: taskAId, scene: "coding" });
  const sB = await store.newSession({ ownerId: OWNER, employeeId: botBProfile.id, taskId: taskBId, scene: "coding" });
  const sBChild = await store.newSession({ ownerId: OWNER, employeeId: botBProfile.id, taskId: taskBChildId, scene: "coding" });
  sA.cwd = CHAIN_A;
  sB.cwd = CHAIN_B;
  sBChild.cwd = CHAIN_B;

  const cloud = mockCloud();
  const epA = { side: "cloud" as const, cwd: CHAIN_A, cloud, windows: false };
  const epB = { side: "cloud" as const, cwd: CHAIN_B, cloud, windows: false };

  // 1. Opaque bash (directory=null) on two different bots in distinct chain workspaces do NOT block each other.
  assert.equal(await botA.claimWorkspace(sA, true, null, { endpoint: epA }), true);
  assert.equal(await botB.claimWorkspace(sB, true, null, { endpoint: epB }), true);
  assert.equal(root.writers.has(`server:${OWNER}\0`), false, "must not create owner-wide wildcard lock");
  assert.ok(root.writers.has(`server:${OWNER}\0${CHAIN_A}`));
  assert.ok(root.writers.has(`server:${OWNER}\0${CHAIN_B}`));

  // 2. Sibling subtask sharing the SAME chain workspace (CHAIN_B) STILL collides on opaque fallback.
  assert.equal(await botB.claimWorkspace(sBChild, true, null, { endpoint: epB }), false);
  const waitingChild = await botB.findTask(taskBChildId);
  assert.ok(waitingChild?.workspaceWait);
  assert.match(waitingChild?.queueReason || "", new RegExp(taskBId));
  botA.releaseWorkspace(taskAId);
  botB.releaseWorkspace(taskBId);
  await botB.update((s) => {
    const task = botB.task(s, taskBChildId);
    task.status = "running";
    delete task.workspaceWait;
  });

  // 3. Real Session A vs Session B collision check:
  //    Bot B holds persistent shared-repo lock (StoreRank/MarketCount) AND runs WS=...; cd $WS/shots -> CHAIN_B;
  //    Bot A runs $TMPDIR/q.mjs + cd /app/.output/server AND cat > /tmp/an.mjs + cd /app/.output/server -> ZERO contention!
  assert.equal(await botB.claimWorkspace(sB, true, SHARED_REPO, { endpoint: epB }), true);
  const bShotsDir = explicitShellDirectory(`WS=${CHAIN_B}; cd $WS/shots && curl -fsSL https://x.test/a.png -o a.png`, false, CHAIN_B);
  assert.equal(bShotsDir, CHAIN_B);
  assert.equal(await botB.claimWorkspace(sB, false, bShotsDir, { endpoint: epB, transientIfContainer: true }), true);

  const aTmpdirDir = explicitShellDirectory(
    "cat > $TMPDIR/q.mjs <<'EOF'\nconsole.log('/app/.env');\nEOF\ncd /app/.output/server && node $TMPDIR/q.mjs 2>&1 | head -40",
    false,
    CHAIN_A,
  );
  assert.equal(aTmpdirDir, CHAIN_A);
  assert.equal(await botA.claimWorkspace(sA, true, aTmpdirDir, { endpoint: epA, transientIfContainer: true }), true);

  const aTmpFileDir = explicitShellDirectory(
    "cat > /tmp/an.mjs <<'EOF'\nconsole.log(1);\nEOF\ncd /app/.output/server && node /tmp/an.mjs",
    false,
    CHAIN_A,
  );
  assert.equal(aTmpFileDir, "/tmp/an.mjs");
  assert.equal(await botA.claimWorkspace(sA, true, aTmpFileDir, { endpoint: epA, transientIfContainer: true }), true);

  // Bot B writing a DIFFERENT /tmp file runs concurrently without colliding with Bot A's /tmp/an.mjs.
  assert.equal(await botB.claimWorkspace(sB, true, "/tmp/other.mjs", { endpoint: epB, transientIfContainer: true }), true);
  // Bare `/tmp` container lock does not cascade onto `/tmp/an.mjs` or `/tmp/tapd-imgs`.
  assert.equal(await botB.claimWorkspace(sBChild, true, "/tmp", { endpoint: epB, transientIfContainer: true }), true);

  // 4. Two different bots explicitly targeting the SAME shared repo STILL collide and serialize!
  const aSharedDir = explicitShellDirectory(`WS=${SHARED_REPO}; cd $WS && git commit -m test`, false, CHAIN_A);
  assert.equal(aSharedDir, SHARED_REPO);
  assert.equal(await botA.claimWorkspace(sA, true, aSharedDir, { endpoint: epA }), false);
  const waitingA = await botA.findTask(taskAId);
  assert.ok(waitingA?.workspaceWait);
  assert.match(waitingA?.queueReason || "", new RegExp(taskBId));
  assert.match(waitingA?.queueReason || "", /StoreRank\/MarketCount/);

  botA.releaseWorkspace(taskAId, false, undefined, true);
  botB.releaseWorkspace(taskBId, false, undefined, true);
  botB.releaseWorkspace(taskBChildId, false, undefined, true);
  assert.equal(root.writers.size, 0);
});

test("non-chain bot-root, local-client, and hybrid client calls retain conservative opaque locking", async (t) => {
  const { store, root } = await createEmployeeFixture();
  t.after(async () => { root.close(); await store.close(); });

  const botAProfile = await root.create({ name: "bot-a" }, OWNER);
  const botBProfile = await root.create({ name: "bot-b" }, OWNER);
  const botA = await root.for(botAProfile.id);
  const botB = await root.for(botBProfile.id);

  const taskAId = (await botA.execute("", { action: "add", kind: "todo", text: "task A" })).value.id;
  const taskBId = (await botB.execute("", { action: "add", kind: "todo", text: "task B" })).value.id;
  await botA.update((s) => { botA.task(s, taskAId).status = "running"; });
  await botB.update((s) => { botB.task(s, taskBId).status = "running"; });

  const cloud = mockCloud();
  const botRootA = `${CLOUD_ROOT}/bots/${botAProfile.id}`;
  const botRootB = `${CLOUD_ROOT}/bots/${botBProfile.id}`;
  const sRootA = await store.newSession({ ownerId: OWNER, employeeId: botAProfile.id, taskId: taskAId, scene: "coding" });
  const sRootB = await store.newSession({ ownerId: OWNER, employeeId: botBProfile.id, taskId: taskBId, scene: "coding" });
  sRootA.cwd = botRootA;
  sRootB.cwd = botRootB;

  // Non-chain bot-root session still escalates directory=null to owner-wide wildcard lock.
  assert.equal(await botA.claimWorkspace(sRootA, true, null, { endpoint: { side: "cloud", cwd: botRootA, cloud, windows: false } }), true);
  assert.equal(root.writers.has(`server:${OWNER}\0`), true);
  assert.equal(await botB.claimWorkspace(sRootB, true, botRootB, { endpoint: { side: "cloud", cwd: botRootB, cloud, windows: false } }), false);
  botA.releaseWorkspace(taskAId, false, undefined, true);
  await botB.update((s) => { const task = botB.task(s, taskBId); task.status = "running"; delete task.workspaceWait; });

  // Hybrid target="client" from a cloud chain session does NOT fall back to cloud chain dir — stays client-scoped.
  const sChainA = await store.newSession({ ownerId: OWNER, employeeId: botAProfile.id, taskId: taskAId, scene: "coding" });
  const sChainB = await store.newSession({ ownerId: OWNER, employeeId: botBProfile.id, taskId: taskBId, scene: "coding" });
  sChainA.cwd = CHAIN_A;
  sChainB.cwd = CHAIN_B;
  const clientEp = { side: "client" as const, clientId: "c".repeat(32), cwd: "D:\\work", windows: true };
  assert.equal(await botA.claimWorkspace(sChainA, true, null, { endpoint: clientEp }), true);
  assert.equal(root.writers.has(`client:${"c".repeat(32)}\0`), true);
  assert.equal(await botB.claimWorkspace(sChainB, true, "D:\\work\\other", { endpoint: clientEp }), false);
  botA.releaseWorkspace(taskAId, false, undefined, true);
});

test("Tools.execute locks direct POSIX /tmp scratch write/edit per-file and transiently without blocking sibling /tmp files", async (t) => {
  const { store } = await createEmployeeFixture();
  t.after(async () => { await store.close(); });

  const claims: Array<{ hold: boolean; directory: string | null; transientIfContainer?: boolean }> = [];
  const fakeEmployee = {
    async findTask() { return undefined; },
    async claimWorkspace(_s: any, hold: boolean, directory: string | null, opts?: any) {
      claims.push({ hold, directory, transientIfContainer: opts?.transientIfContainer });
      return false; // Stop before hitting real filesystem; we are asserting the exact lock claim arguments.
    },
  };
  const session = await store.newSession({
    ownerId: OWNER,
    employeeId: "default",
    taskId: "t1",
    scene: "coding",
  });
  session.cwd = CHAIN_A;
  const tools = await Tools.create(
    {
      store,
      vault: new Vault(store),
      mcpFor: () => ({}),
      employeeFor: async () => fakeEmployee,
      handoffs: { commandSide: async () => undefined },
    } as any,
    session,
    { model: "", provider: {} },
    new AbortController().signal,
    () => {},
  );
  // Override resolveEndpoint to simulate Linux cloud execution deterministically on Windows or Linux.
  (tools as any).resolveEndpoint = async () => ({
    side: "cloud",
    cloud: mockCloud(),
    cwd: CHAIN_A,
    platform: "linux",
    windows: false,
    explicit: false,
  });

  await tools.execute({ id: "w-tmp", name: "write", arguments: { path: "/tmp/an.mjs", content: "console.log(1)\n" } }, {} as any);
  await tools.execute({ id: "w-sub", name: "write", arguments: { path: "/tmp/project-repo/app.ts", content: "export {}\n" } }, {} as any);
  await tools.execute({ id: "w-chain", name: "write", arguments: { path: `${CHAIN_A}/out.txt`, content: "hi\n" } }, {} as any);

  assert.deepEqual(claims, [
    { hold: true, directory: "/tmp/an.mjs", transientIfContainer: true },
    { hold: true, directory: "/tmp/project-repo", transientIfContainer: undefined },
    { hold: true, directory: CHAIN_A, transientIfContainer: undefined },
  ]);
});
