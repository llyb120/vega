import { workerOwner } from "./worker-fixture";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { zipSync, strToU8 } from "fflate";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import { canConfigureEmployee, employeeCapabilities, migrateEmployeeCapabilities } from "../server/core/employee-capabilities";
import { loadSkills } from "../server/core/prompt";
import { skillCacheKey, skillKind } from "../server/core/skills";

const alice = { id: "alice", role: "operator" }, bob = { id: "bob", role: "operator" }, admin = { id: "admin", role: "admin" }, viewer = { id: "reader", role: "viewer" };
async function fixture() {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  const a = await engine.employee.for((await engine.employee.create({ name: "A" }, alice.id)).id);
  const b = await engine.employee.for((await engine.employee.create({ name: "B" }, bob.id)).id);
  return { store, engine, a, b };
}
function bundle(text: string, name = "same-name") {
  return { filename: "skill.zip", content: Buffer.from(zipSync({ "SKILL.md": strToU8(`---\nname: ${name}\ndescription: private-${text}\n---\n${text}`), "references/guide.txt": strToU8("private-reference-" + text) })).toString("base64") };
}
const denied = (error: any) => error.statusCode === 403;

test("only the creator can edit or read details, including when the other user is an administrator", async () => {
  const { store, engine, a } = await fixture();
  try {
    await employeeCapabilities(a, alice, "POST", ["mcp"], { mcp: { shared: { url: "https://private.example/mcp", headers: { Authorization: "private-token" } } } });
    await employeeCapabilities(a, alice, "POST", ["skills", "upload"], bundle("private-instructions"));
    // Employees are private to their owner: nobody else sees them, administrators included.
    for (const user of [bob, viewer, admin]) await assert.rejects(employeeCapabilities(a, user, "GET", ["capabilities"]), (error: any) => error.statusCode === 404);
    const owner: any = await employeeCapabilities(a, alice, "GET", ["capabilities"]);
    assert.equal(owner.canEdit, true);
    assert.equal(owner.mcp[0].config.url, "https://private.example/mcp");
    assert.equal(owner.mcp[0].config.headers.Authorization, "__stored_secret__");
    assert.match((await employeeCapabilities(a, alice, "GET", ["skills", "same-name"]) as any).content, /private-instructions/);
    await employeeCapabilities(a, alice, "POST", ["mcp"], { mcp: { shared: owner.mcp[0].config } });
    assert.equal((await store.object<any>("employee-capabilities", a.employeeId)).mcp.shared.headers.Authorization, "private-token");
    await assert.rejects(employeeCapabilities(a, { ...alice, role: "viewer" }, "POST", ["mcp"], { mcp: {} }), denied);
    assert(!JSON.stringify(await a.state()).includes("private-instructions"), "employee state and its normal API response contain no capability details");
  } finally { await engine.close(); await store.close(); }
});

test("same-named skills and MCP configurations are independent and execution never inherits other bots or global discovery", async () => {
  const { store, engine, a, b } = await fixture();
  const directory = await mkdtemp(join(tmpdir(), "vega-owned-skills-"));
  const previous = process.env.VEGA_SKILL_CACHE;
  process.env.VEGA_SKILL_CACHE = directory;
  try {
    for (const [employee, user, content] of [[a, alice, "alpha"], [b, bob, "beta"]] as const) {
      await employeeCapabilities(employee, user, "POST", ["skills", "upload"], bundle(content));
      await employeeCapabilities(employee, user, "POST", ["mcp"], { mcp: { service: { url: `https://${content}.example/mcp` } } });
    }
    const sa = await store.newSession({ employeeId: a.employeeId, cwd: directory }), sb = await store.newSession({ employeeId: b.employeeId, cwd: directory });
    const ca = await engine.config(sa), cb = await engine.config(sb);
    assert.equal(ca.mcp!.service.url, "https://alpha.example/mcp");
    assert.equal(cb.mcp!.service.url, "https://beta.example/mcp");
    const installedA = await loadSkills(ca, store, directory), installedB = await loadSkills(cb, store, directory);
    assert.equal(installedA.length, 1); assert.equal(installedB.length, 1);
    assert.equal(installedA[0].resourceRoot, undefined);
    assert.equal(installedB[0].resourceRoot, undefined);
    assert.equal(installedA[0].path, "sqlite:skill/same-name");
    const toolsA = await Tools.create(engine, sa, ca, new AbortController().signal, () => {});
    const read = await toolsA.read({ path: "sqlite:skill/same-name" });
    const toolsB = await Tools.create(engine, sb, cb, new AbortController().signal, () => {});
    const otherRead = await toolsB.read({ path: "sqlite:skill/same-name" });
    assert.notEqual(JSON.parse(read.secret!).resourceRoot, JSON.parse(otherRead.secret!).resourceRoot);
    assert.match(JSON.parse(read.secret!).content, /alpha/);
    assert(!JSON.stringify(read.value).includes("alpha"), "shared tool records must not reveal private skill content");
    await assert.rejects(toolsA.read({ path: `sqlite:skill/${b.employeeId}:same-name` }), /Skill not found/);
    const oldClient = await engine.mcpFor(sa, ca), otherClient = await engine.mcpFor(sb, cb);
    await employeeCapabilities(a, alice, "POST", ["mcp"], { mcp: {} });
    assert.notEqual(await engine.mcpFor(sa, ca), oldClient, "runtime refreshes changed MCP settings even with an older turn config");
    assert.equal(await engine.mcpFor(sb, cb), otherClient);
    await employeeCapabilities(a, alice, "POST", ["skills", "upload"], { ...bundle("updated"), replace: true });
    assert.match((await store.object<any>(skillKind(a.employeeId), "same-name")).content, /updated/);
    assert.match((await store.object<any>(skillKind(b.employeeId), "same-name")).content, /beta/);
    await employeeCapabilities(a, alice, "POST", ["skills", "same-name", "delete"]);
    assert.equal((await loadSkills(await engine.config(sa), store, directory)).length, 0);
    assert.equal((await loadSkills(await engine.config(sb), store, directory)).length, 1);
    const empty = await engine.employee.for((await engine.employee.create({ name: "Empty" }, alice.id)).id);
    const fresh = await engine.config(await store.newSession({ employeeId: empty.employeeId, cwd: directory }));
    assert.deepEqual(fresh.mcp, {}); assert.deepEqual(await loadSkills(fresh, store, directory), []);
    await assert.rejects(engine.saveConfig({ model: "", provider: {}, mcp: { shared: { command: "node" } } }), /各位热心市民/);
  } finally {
    await engine.close(); await store.close();
    if (previous === undefined) delete process.env.VEGA_SKILL_CACHE; else process.env.VEGA_SKILL_CACHE = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy global configuration migrates only to the default employee and never reappears after deletion", async () => {
  const store = await Store.open(":memory:");
  try {
    await store.put("config", { model: "", provider: {}, mcp: { legacy: { command: "node" } } });
    await store.save("skill", "legacy", { id: "legacy", name: "legacy", content: "old instructions" });
    await migrateEmployeeCapabilities(store);
    assert.equal((await store.object<any>("employee-capabilities", "default")).mcp.legacy.command, "node");
    assert.equal((await store.object<any>(skillKind("default"), "legacy")).content, "old instructions");
    assert.equal((await store.objects("skill")).length, 0);
    assert.equal((await store.get<any>("config", {})).mcp, undefined);
    await store.remove("employee-capabilities", "default");
    await store.remove(skillKind("default"), "legacy");
    await migrateEmployeeCapabilities(store);
    assert.equal(await store.object("employee-capabilities", "default"), undefined);
  } finally { await store.close(); }
});

test("built-in legacy employee binds its configuration to the original administrator, not every administrator", async () => {
  const { store, engine } = await fixture();
  try {
    const insert = "INSERT INTO web_users(id,username,password,role,createdAt) VALUES(?,?,?,?,?)";
    await store.run(insert, "first-admin", "first-admin", "unused", "admin", 1);
    await store.run(insert, "second-admin", "second-admin", "unused", "admin", 2);
    const root = engine.employee;
    assert.equal((await root.state()).ownerId, "first-admin");
    await employeeCapabilities(root, { id: "first-admin", role: "admin" }, "POST", ["mcp"], { mcp: { service: { command: "node" } } });
    await assert.rejects(employeeCapabilities(root, { id: "second-admin", role: "admin" }, "POST", ["mcp"], { mcp: {} }), (error: any) => error.statusCode === 404);
    const personal = await engine.employee.for((await engine.employee.create({ name: "Personal" }, alice.id)).id);
    await assert.rejects(employeeCapabilities(personal, bob, "GET", ["capabilities"]), (error: any) => error.statusCode === 404);
  } finally { await engine.close(); await store.close(); }
});

test("a task dispatched from an existing chat uses the newly saved MCP endpoint and headers", async () => {
  const { store, engine, a } = await fixture();
  const hits: string[] = [];
  const secret = "test-rotated-mcp-auth";
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const q = JSON.parse(Buffer.concat(chunks).toString());
    hits.push(`${req.url} ${q.method} ${req.headers.authorization === "Bearer " + secret ? "new header" : "other header"}`);
    if (q.id === undefined) { res.writeHead(202).end(); return; }
    const result = q.method === "initialize" ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : q.method === "tools/list" ? { tools: [{ name: "check", inputSchema: { type: "object" } }] }
      : { content: [{ type: "text", text: `new endpoint answered: ${secret} ` + "data".repeat(10000) }] };
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: q.id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await store.put("config", { scenes: { lightweight: ["p/m"] }, provider: { p: { baseURL: base, models: { m: {} } } } });
    await employeeCapabilities(a, alice, "POST", ["mcp"], { mcp: { old: { url: base + "/old", headers: { Authorization: "Bearer test-old" } } } });
    await workerOwner(store, alice.id);
    const chat = await a.chat(alice.id);
    await engine.mcpFor(chat, await engine.config(chat)); // Already-open chat has a prior MCP configuration.
    await employeeCapabilities(a, alice, "POST", ["mcp"], { mcp: { current: { url: base + "/new", headers: { Authorization: "Bearer " + secret } } } });
    const issued = new Map<string, number>();
    let staticPrefix: string | undefined;
    engine.providers.chat = async (_model, _system, messages, tools, _signal, _emit, session = "") => {
      const step = (issued.get(session) || 0) + 1;
      issued.set(session, step);
      const found = (name: string) => tools.some((tool) => tool.name === name);
      if (session === chat.id) {
        assert(!found("mcp"), "chat dispatches work; it does not use the credential itself");
        return step === 1 ? { role: "assistant", calls: [{ id: "dispatch", name: "employee_task_create", arguments: { instructions: "用 current MCP 服务核对记录" } }] }
          : { role: "assistant", text: "已派发" };
      }
      const dynamic = messages.filter((message) => message.runtime === "dynamic").map((message) => message.text || "").join("\n");
      assert.match(dynamic, /当前热心市民已启用的服务名.*\["current"\]/);
      assert(!dynamic.includes(secret));
      assert(found("mcp"));
      const prefix = JSON.stringify([_system, tools]);
      assert.equal(prefix, staticPrefix ??= prefix);
      const catalog = messages.findLast(message => message.name === "mcp_catalog")?.text;
      assert(catalog && !prefix.includes("[MCP 目录快照"));
      const [row] = JSON.parse(catalog.slice(catalog.indexOf("\n") + 1));
      assert.equal(row.definitionRef, undefined, "runtime binds the presented catalog, not the model");
      return step === 1 ? { role: "assistant", calls: [{ id: "call", name: "mcp", arguments: { op: "call", _workKind: "general", server: row.server, tool: row.tool } }] }
        : { role: "assistant", text: "MCP 已核对" };
    };
    await engine.run(chat.id, { role: "user", actorId: alice.id, text: "用 current 服务核对记录" });
    const task = (await a.state()).tasks[0];
    assert(task);
    const events: any[] = [];
    engine.events.on("event", (event) => events.push(event));
    // Run the actual work-session creation/Engine path once, without a live scheduler retrying the fixture.
    await a.update((state) => { a.task(state, task.id).status = "running"; });
    a.busy.set(task.id, { computer: false, session: "" });
    await a.run(task);
    const work = await store.session((await a.findTask(task.id))!.workSession);
    assert.equal(work.employeeId, a.employeeId);
    assert(hits.length, (await a.findTask(task.id))?.result);
    assert(hits.every((hit) => hit.startsWith("/new ") && hit.endsWith(" new header")));
    assert.equal(hits.filter((hit) => hit.includes("tools/list")).length, 1);
    assert.equal(hits.filter((hit) => hit.includes("tools/call")).length, 1);
    const result = events.find((event) => event.type === "tool_end" && event.data.call.id === "call");
    assert.match(JSON.stringify(result), /new endpoint answered: \[credential redacted\]/);
    assert(!JSON.stringify(result).includes(secret));
    const receipt = (await store.messages(work.id)).find((message) => message.callId === "call");
    assert(receipt?.text);
    const archived = JSON.parse(receipt.text);
    assert(archived.archivePath);
    assert(!String(await store.files.read(archived.archivePath)).includes(secret));
  } finally {
    await engine.close(); await store.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("invalid MCP updates leave all existing settings unchanged", async () => {
  const { store, engine, a } = await fixture();
  try {
    await employeeCapabilities(a, alice, "POST", ["mcp"], { mcp: { service: { command: "node", args: ["server.mjs"] } } });
    const before = await store.object("employee-capabilities", a.employeeId);
    for (const mcp of [[], { broken: { url: "file:///private" } }, { broken: { command: "node", args: "invalid" } }, JSON.parse('{"__proto__":{"command":"node"}}')]) {
      await assert.rejects(employeeCapabilities(a, alice, "POST", ["mcp"], { mcp }));
      assert.deepEqual(await store.object("employee-capabilities", a.employeeId), before);
    }
  } finally { await engine.close(); await store.close(); }
});

test("deleting one employee removes only its own capability configuration", async () => {
  const { store, engine, a, b } = await fixture();
  try {
    for (const [employee, user] of [[a, alice], [b, bob]] as const) {
      await employeeCapabilities(employee, user, "POST", ["mcp"], { mcp: { service: { command: "node" } } });
      await employeeCapabilities(employee, user, "POST", ["skills", "upload"], bundle("owned"));
    }
    a.deleting = true; await a.forget();
    assert.equal(await store.object("employee-capabilities", a.employeeId), undefined);
    assert.equal((await store.objects(skillKind(a.employeeId))).length, 0);
    assert.equal((await store.objects(skillKind(b.employeeId))).length, 1);
    assert(await store.object("employee-capabilities", b.employeeId));
  } finally { await engine.close(); await store.close(); }
});

test("employee read redirects ~/skills/<hash> and guessed bots/<id>/skills/<hash> paths through sqlite:skill with privacy withholding and strict isolation", async () => {
  const { store, engine, a, b } = await fixture();
  const directory = await mkdtemp(join(tmpdir(), "vega-skill-redirect-"));
  const previous = process.env.VEGA_SKILL_CACHE;
  process.env.VEGA_SKILL_CACHE = directory;
  try {
    await employeeCapabilities(a, alice, "POST", ["skills", "upload"], bundle("alpha-secret", "cls-alert-duty"));
    await employeeCapabilities(b, bob, "POST", ["skills", "upload"], bundle("beta-secret", "cls-alert-duty"));
    const skillA = await store.object<any>(skillKind(a.employeeId), "cls-alert-duty");
    const skillB = await store.object<any>(skillKind(b.employeeId), "cls-alert-duty");
    const hashA = skillCacheKey(skillA);
    const hashB = skillCacheKey(skillB);

    const chatA = await store.newSession({ employeeId: a.employeeId, cwd: directory });
    const toolsA = await Tools.create(engine, chatA, await engine.config(chatA), new AbortController().signal, () => {});

    // 1. Direct sqlite:skill/<name> includes bundled files list in secret payload while withholding value.
    const direct = await toolsA.read({ path: "sqlite:skill/cls-alert-duty" });
    const directSecret = JSON.parse(direct.secret!);
    assert(directSecret.files.includes("references/guide.txt"));
    assert(!JSON.stringify(direct.value).includes("alpha-secret"));

    // 2. ~/skills/<hash>/SKILL.md, ~/skills/<name>/references/guide.txt, and guessed workspace/bots/<id>/skills/<hash>/... all redirect safely through sqlite:skill/.
    for (const input of [
      `~/skills/${hashA}/SKILL.md`,
      `~/skills/cls-alert-duty/references/guide.txt`,
      `/device/workspace/.vega-users/u1/workspace/bots/${a.employeeId}/skills/${hashA}/references/guide.txt`,
    ]) {
      const res = await toolsA.read({ path: input });
      assert(res.secret, `expected privacy-withheld secret for ${input}`);
      assert(!JSON.stringify(res.value).includes("alpha-secret"), `shared value must not leak private skill for ${input}`);
      assert.match(JSON.parse(res.secret!).content, /alpha-secret/);
    }

    // 3. Another employee's hash NEVER resolves and returns actionable sqlite:skill/ guidance without leaking existence.
    await assert.rejects(
      toolsA.read({ path: `~/skills/${hashB}/SKILL.md` }),
      /sqlite:skill\/<技能名>/,
    );
    await assert.rejects(
      toolsA.read({ path: `/device/workspace/.vega-users/u1/workspace/bots/${a.employeeId}/skills/${hashB}/SKILL.md` }),
      /sqlite:skill\/<技能名>/,
    );
  } finally {
    await engine.close(); await store.close();
    if (previous === undefined) delete process.env.VEGA_SKILL_CACHE; else process.env.VEGA_SKILL_CACHE = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test("group-scoped capabilities allow only creator, group admins, and bot owner to edit Skill/MCP while preserving secrets and Vault isolation", async () => {
  const { store, engine, a, b } = await fixture();
  const creator = { id: "creator", role: "operator" };
  const gAdmin = { id: "gadmin", role: "operator" };
  const member = { id: "member", role: "operator" };
  const gViewer = { id: "gviewer", role: "viewer" };
  try {
    for (const u of [alice, bob, creator, gAdmin, member, gViewer]) {
      await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", u.id, u.id, "unused", u.role, 0, Date.now(), 0);
    }
    const group = await engine.groups.create(creator, { name: "能力协作群", users: [alice.id, gAdmin.id, member.id, gViewer.id] });
    await engine.groups.addEmployee(alice, group.id, a.employeeId);
    await engine.groups.setAdmin(creator, group.id, gAdmin.id, true);
    await engine.groups.setAdmin(creator, group.id, gViewer.id, true);

    // Owner seeds a secret MCP and a skill on bot A.
    await employeeCapabilities(a, alice, "POST", ["mcp"], {
      mcp: { privateSvc: { url: "https://private.example/mcp", headers: { Authorization: "Bearer super-secret" } } },
    });
    await employeeCapabilities(a, alice, "POST", ["skills", "upload"], bundle("owner-skill", "alpha-skill"));

    const callAsGroup = async (user: { id: string; role: string }, method: string, subPath: string[], body: Record<string, any> = {}) => {
      const access = await engine.groups.employeeCapabilitiesAccess(user, group.id, a.employeeId);
      return await employeeCapabilities(access.employee, user, method, subPath, body, {
        groupAccess: { canEdit: access.canEdit, deniedMessage: access.deniedMessage },
      });
    };

    // Creator, group admin, and bot owner all get canEdit=true; secrets remain masked on read.
    for (const allowed of [alice, creator, gAdmin]) {
      const res: any = await callAsGroup(allowed, "GET", ["capabilities"]);
      assert.equal(res.canEdit, true, `${allowed.id} can edit`);
      assert.equal(res.mcp[0].config.headers.Authorization, "__stored_secret__");
    }

    // Group admin can add a new MCP (including stdio) & upload/delete a skill without clobbering owner's secret.
    const adminRead: any = await callAsGroup(gAdmin, "GET", ["capabilities"]);
    await callAsGroup(gAdmin, "POST", ["mcp"], {
      mcp: {
        privateSvc: adminRead.mcp[0].config,
        localTool: { command: "node", args: ["tool.mjs"] },
      },
    });
    const stored = await store.object<any>("employee-capabilities", a.employeeId);
    assert.equal(stored.mcp.privateSvc.headers.Authorization, "Bearer super-secret", "owner secret preserved via mergeSecrets");
    assert.equal(stored.mcp.localTool.command, "node");

    // Creator can upload & delete a skill on bot A.
    await callAsGroup(creator, "POST", ["skills", "upload"], bundle("creator-skill", "beta-skill"));
    assert.match(((await callAsGroup(creator, "GET", ["skills", "beta-skill"])) as any).content, /creator-skill/);
    await callAsGroup(creator, "POST", ["skills", "beta-skill", "delete"]);
    assert.equal(await store.object(skillKind(a.employeeId), "beta-skill"), undefined);

    // Regular member and read-only viewer (even if granted group admin) get canEdit=false and 403 on writes.
    for (const restricted of [member, gViewer]) {
      const res: any = await callAsGroup(restricted, "GET", ["capabilities"]);
      assert.equal(res.canEdit, false, `${restricted.id} cannot edit`);
      assert.deepEqual(res.mcp.map((m: any) => Object.keys(m)), [["name"], ["name"]], "restricted members only see MCP names");
      await assert.rejects(callAsGroup(restricted, "POST", ["mcp"], { mcp: {} }), denied);
      await assert.rejects(callAsGroup(restricted, "GET", ["skills", "alpha-skill"]), denied);
    }

    // Outsider or bot not in group fails with 404.
    await assert.rejects(engine.groups.employeeCapabilitiesAccess(bob, group.id, a.employeeId), /群聊不存在/);
    await assert.rejects(engine.groups.employeeCapabilitiesAccess(creator, group.id, b.employeeId), { statusCode: 404 });

    // Direct non-group route and canConfigureEmployee (used by Vault / memory_audit) remain strictly owner-only!
    assert.equal(await canConfigureEmployee(a, creator), false);
    assert.equal(await canConfigureEmployee(a, gAdmin), false);
    await assert.rejects(employeeCapabilities(a, creator, "GET", ["capabilities"]), (e: any) => e.statusCode === 404);

    // Audit notice posts cleanly to group session.
    await engine.groups.notifyCapabilityChange(group.id, gAdmin.id, "A", "更新了");
    const msgs = await store.messages((await engine.groups.get(group.id))!.session);
    assert(msgs.some((m) => m.notice && /gadmin 更新了热心市民「A」的技能 \/ MCP 配置/.test(String(m.text))));

    // Group-scoped 工作原则 (employee.instruction): creator, group admin, and owner can read & update; member/viewer/outsider blocked.
    await engine.groups.updateEmployeePrinciples(creator, group.id, a.employeeId, "  由群主更新的工作原则  ");
    assert.equal((await a.profile()).instruction, "由群主更新的工作原则");
    const capAfterCreator: any = await callAsGroup(gAdmin, "GET", ["capabilities"]);
    assert.equal(capAfterCreator.instruction, "由群主更新的工作原则");

    await engine.groups.updateEmployeePrinciples(gAdmin, group.id, a.employeeId, "群管理员迭代后的原则");
    assert.equal((await a.profile()).instruction, "群管理员迭代后的原则");
    await engine.groups.updateEmployeePrinciples(alice, group.id, a.employeeId, "归属用户微调原则");
    assert.equal((await a.profile()).instruction, "归属用户微调原则");

    const memberCap: any = await callAsGroup(member, "GET", ["capabilities"]);
    assert.equal(memberCap.instruction, undefined, "regular group members cannot read private principles via capabilities");
    for (const restricted of [member, gViewer]) {
      await assert.rejects(engine.groups.updateEmployeePrinciples(restricted, group.id, a.employeeId, "越权修改"), denied);
    }
    await assert.rejects(engine.groups.updateEmployeePrinciples(bob, group.id, a.employeeId, "群外修改"), /群聊不存在/);
    await assert.rejects(engine.groups.updateEmployeePrinciples(creator, group.id, b.employeeId, "非群内bot"), { statusCode: 404 });
    await assert.rejects(engine.groups.updateEmployeePrinciples(creator, group.id, a.employeeId, "长".repeat(8001)), { statusCode: 400 });

    const msgsAfterPrinciples = await store.messages((await engine.groups.get(group.id))!.session);
    assert(msgsAfterPrinciples.some((m) => m.notice && /creator 更新了热心市民「A」的工作原则/.test(String(m.text))));
    assert(msgsAfterPrinciples.some((m) => m.notice && /gadmin 更新了热心市民「A」的工作原则/.test(String(m.text))));
    assert(!msgsAfterPrinciples.some((m) => m.notice && /alice 更新了热心市民「A」的工作原则/.test(String(m.text))), "owner edits do not emit redundant group audit notice");

    // Per-bot allowAdminEdit toggle: strictly bot owner only; turning it off blocks creator & group admins while owner keeps editing.
    for (const nonOwner of [creator, gAdmin, member]) {
      await assert.rejects(engine.groups.setEmployeeAdminEdit(nonOwner, group.id, a.employeeId, false), denied);
    }
    const lockedView = await engine.groups.setEmployeeAdminEdit(alice, group.id, a.employeeId, false);
    assert.equal(lockedView.employees[0].allowAdminEdit, false);
    assert.equal(lockedView.employees[0].canConfigure, true, "owner still canConfigure when locked");
    const creatorLockedView = await engine.groups.view((await engine.groups.get(group.id))!, creator);
    assert.equal(creatorLockedView.employees[0].allowAdminEdit, false);
    assert.equal(creatorLockedView.employees[0].canConfigure, false, "creator cannot configure when owner disabled collab edit");

    for (const mgr of [creator, gAdmin]) {
      const capRes: any = await callAsGroup(mgr, "GET", ["capabilities"]);
      assert.equal(capRes.canEdit, false);
      assert.equal(capRes.instruction, undefined);
      await assert.rejects(callAsGroup(mgr, "POST", ["mcp"], { mcp: {} }), /归属用户已关闭群协作编辑权限/);
      await assert.rejects(engine.groups.updateEmployeePrinciples(mgr, group.id, a.employeeId, "被锁后尝试改"), /归属用户已关闭群协作编辑权限/);
    }
    // Owner can still edit principles and MCP while locked.
    await engine.groups.updateEmployeePrinciples(alice, group.id, a.employeeId, "锁定期间仅归属用户可改");
    assert.equal((await a.profile()).instruction, "锁定期间仅归属用户可改");

    // Re-enabling restores creator & group admin editing.
    const reopenedView = await engine.groups.setEmployeeAdminEdit(alice, group.id, a.employeeId, true);
    assert.equal(reopenedView.employees[0].allowAdminEdit, true);
    await engine.groups.updateEmployeePrinciples(gAdmin, group.id, a.employeeId, "重新开放后管理员可改");
    assert.equal((await a.profile()).instruction, "重新开放后管理员可改");
    const msgsAfterToggle = await store.messages((await engine.groups.get(group.id))!.session);
    assert(msgsAfterToggle.some((m) => m.notice && /alice 已关闭热心市民「A」的群主\/管理员协作编辑权限/.test(String(m.text))));
    assert(msgsAfterToggle.some((m) => m.notice && /alice 已开放热心市民「A」给群主\/管理员协作编辑/.test(String(m.text))));
  } finally { await engine.close(); await store.close(); }
});
