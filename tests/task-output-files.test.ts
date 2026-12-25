import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import ts from "typescript";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools, markdownHasInternalImages } from "../server/core/tools";
import { Auth } from "../server/core/auth";
import { ATTACHMENT_BYTES } from "../server/core/attachments";
import { Redactor } from "../server/core/util";
import { DeliveryReview } from "../server/core/delivery-review";

const owner = { id: "u1", role: "operator" } as any;
const guest = { id: "u2", role: "operator" } as any;
const outsider = { id: "u3", role: "operator" } as any;
const clientId = "d".repeat(32);

async function fixture(t: TestContext, client = false) {
  const cwd = await mkdtemp(join(tmpdir(), "vega-step-files-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", { scenes: { lightweight: ["fixture/model"] }, provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test", models: { model: { limit: { context: 128000, output: 8192 } } } } } });
  for (const user of [owner, guest, outsider]) await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", user.id, user.id, "x", "operator", 0, Date.now(), 0);
  const employee = await engine.employee.for((await engine.employee.create({ name: "Builder", cwd }, owner.id)).id);
  await employee.updateProfile(p => { p.deliveryReviewEnabled = true; });
  const chat = await employee.chat(owner.id);
  const created = await employee.execute("", { action: "add", kind: "todo", text: "生成步骤产物并继续" });
  if (client) engine.localAgents.connect(owner.id, { clientId, instance: "a".repeat(32), name: "本机", cwd: "C:\\work", platform: "windows" });
  const session = await store.newSession({ employeeId: employee.employeeId, taskId: created.value.id, ownerId: owner.id, cwd: client ? "C:\\work" : cwd, scene: "lightweight", ...(client ? { localAgent: true, clientId, localPlatform: "windows" } : {}) });
  await employee.update((state) => { Object.assign(employee.task(state, created.value.id), { status: "running", workSession: session.id, plan: [{ content: "生成可交付产物", status: "completed" }, { content: "继续工作", status: "in_progress" }] }); });
  employee.busy.set(created.value.id, { session: session.id, computer: false });
  const tools = await Tools.create(engine, session, await engine.config(), new AbortController().signal, () => {});
  const auth = new Auth(store, "fixture-token-at-least-16-bytes");
  let seq = 0;
  const invoke = async (stepOutput: any) => {
    const call = { id: "output-" + ++seq, name: "task_progress", arguments: { message: "产物已生成，继续工作", stepOutput } };
    await store.append(session.id, { role: "assistant", model: "fixture/model", text: "", calls: [call] });
    return { call, result: await tools.execute(call, {} as any) };
  };
  t.after(async () => { employee.busy.clear(); await engine.close(); await store.close(); await rm(cwd, { recursive: true, force: true }); });
  return { cwd, store, engine, employee, chat, session, job: created.value.id, tools, auth, invoke };
}

test("生成文件作为独立产物保存快照，工作继续且重复回执不会重复发文件", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.cwd, "dist"));
  const path = join(f.cwd, "dist", "build.zip"), original = Buffer.from([0, 1, 2, 255, 42]);
  await writeFile(path, original);
  const { call, result } = await f.invoke({ step: 1, paths: [path] });
  assert.equal(result.value.stepOutput.duplicate, false);
  const task = (await f.employee.findTask(f.job))!;
  assert.equal(task.status, "running");
  assert.equal(task.stepOutputs.length, 1);
  const output = task.stepOutputs[0], file = output.files[0];
  assert.equal(output.text, "", "仅交付文件时不把同条助手消息当作产物文本");
  assert.deepEqual([file.name, file.size, file.mime], ["build.zip", original.length, "application/octet-stream"]);
  const message = (await f.store.messages(f.chat.id)).find((item) => item.stepOutput)!;
  assert.equal(message.text, "产物已生成，继续工作");
  assert.equal(typeof message.stepOutput === "object" && message.stepOutput.files?.[0].url, file.url);
  const parsed = f.store.files.parseUrl(file.url)!;
  assert(await f.auth.canFile(owner, parsed.parts));
  assert(!await f.auth.canFile(outsider, parsed.parts));
  assert.equal(Number((await f.store.one("SELECT count(*) n FROM blobs"))!.n), 0);
  await writeFile(path, "later change");
  assert.deepEqual((await f.store.readArchiveFile(file))!.data, original, "原文件变化后下载仍是交付时的快照");
  await writeFile(path, original);
  assert.equal((await f.tools.execute(call, {} as any)).value.stepOutput.duplicate, true);
  assert.equal((await f.employee.findTask(f.job))!.stepOutputs.length, 1);
  assert.equal((await f.store.messages(f.chat.id)).filter((item) => item.stepOutput).length, 1);
});

test("独立文本产物能在明确引用时成为最终正文", async (t) => {
  const f = await fixture(t);
  const { result } = await f.invoke({ step: 1, text: "独立步骤方案" });
  await f.employee.update((state) => { f.employee.task(state, f.job).plan[1].status = "completed"; });
  await f.employee.execute(f.job, { action: "complete", text: "工作已验证", summary: "已完成", deliverableRef: [result.value.stepOutput.ref] });
  assert.equal((await f.employee.findTask(f.job))!.deliverable, "独立步骤方案");
});

test("产物只读取工作区内普通文件，拒绝常见凭据、超限及本轮凭据，不留下半成品", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.cwd, "safe.txt"), "safe");
  await writeFile(join(f.cwd, ".env"), "private");
  const large = await open(join(f.cwd, "large.bin"), "w");
  await large.truncate(ATTACHMENT_BYTES + 1); await large.close();
  await assert.rejects(f.invoke({ step: 1, paths: ["../outside"] }));
  await assert.rejects(f.invoke({ step: 1, paths: [".env"] }), /凭据文件/);
  await assert.rejects(f.invoke({ step: 1, paths: [join(f.cwd, "large.bin")] }), /25MiB/);
  const outside = await mkdtemp(join(tmpdir(), "vega-step-outside-"));
  t.after(async () => { await rm(outside, { recursive: true, force: true }); });
  await writeFile(join(outside, "secret.txt"), "outside");
  try {
    await symlink(join(outside, "secret.txt"), join(f.cwd, "link.txt"));
    await assert.rejects(f.invoke({ step: 1, paths: [join(f.cwd, "link.txt")] }), /within the working directory/);
  } catch (error: any) { if (!["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) throw error; }
  const redactor = new Redactor(); redactor.add("private-test-token"); f.engine.redactors.set(f.session.id, redactor);
  await writeFile(join(f.cwd, "safe.txt"), "artifact private-test-token");
  await assert.rejects(f.invoke({ step: 1, paths: [join(f.cwd, "safe.txt")] }), /含有本轮凭据/);
  await assert.rejects(f.invoke({ step: 1, text: "private-test-token" }), /密码本凭据/);
  assert.equal((await f.employee.findTask(f.job))!.stepOutputs, undefined);
  assert.equal(Number((await f.store.one("SELECT count(*) n FROM blobs"))!.n), 0);
  assert(!(await f.store.messages(f.chat.id)).some((message) => message.stepOutput));
});

test("客户端产物在绑定客户端校验后读取，不静默改用服务端文件", async (t) => {
  const f = await fixture(t, true), operations: string[] = [];
  (f.engine.localAgents as any).request = async (_agent: unknown, op: string, args: any) => {
    assert.equal(op, "file"); operations.push(args.op);
    if (args.op === "read_workspace") return { path: "C:\\work\\dist\\agent.zip", content: Buffer.from("client bytes").toString("base64") };
    throw Error("unexpected operation");
  };
  const path = "C:/work/dist/agent.zip";
  const { result } = await f.invoke({ step: 1, paths: [path] });
  assert.equal(result.value.ok, true);
  assert.deepEqual(operations, ["read_workspace"]);
  const file = (await f.employee.findTask(f.job))!.stepOutputs[0].files[0];
  assert.equal(file.name, "agent.zip");
  assert.equal((await f.store.readArchiveFile(file))!.data.toString(), "client bytes");
  (f.engine.localAgents as any).request = async () => ({ error: "Unknown file operation" });
  await assert.rejects(f.invoke({ step: 2, paths: [path] }), /升级客户端/);
  assert.equal((await f.employee.findTask(f.job))!.stepOutputs.length, 1, "旧客户端不退回到不安全的两次读取");
  f.engine.localAgents.disconnect(owner.id, "a".repeat(32));
  const unavailable = await f.invoke({ step: 2, paths: [path] });
  assert.equal(unavailable.result.error, true);
  assert.equal((await f.employee.findTask(f.job))!.stepOutputs.length, 1);
});

test("云端隔离文件按租户文件系统读取", async (t) => {
  const f = await fixture(t), calls: string[] = [];
  await writeFile(join(f.cwd, "artifact.txt"), "cloud result");
  const fs = await import("node:fs/promises");
  // Artifact reads use the resolved endpoint's filesystem, including for cloud tasks.
  const endpoint = await f.tools.resolveEndpoint();
  f.tools.resolveEndpoint = async () => ({ ...endpoint, cloud: { fs: {
    realpath: async (path: string) => { calls.push("realpath"); return fs.realpath(path); },
    stat: async (path: string) => { calls.push("stat"); return fs.stat(path); },
    readFile: async (path: string) => { calls.push("readFile"); return fs.readFile(path); },
  } } as any });
  await f.invoke({ step: 1, paths: [join(f.cwd, "artifact.txt")] });
  assert(calls.includes("realpath") && calls.includes("stat") && calls.includes("readFile"));
  const file = (await f.employee.findTask(f.job))!.stepOutputs[0].files[0];
  assert.equal((await f.store.readArchiveFile(file))!.data.toString(), "cloud result");
});

test("群成员只取得本群产物文件；原生客户端下载同样校验 blob 权限", async (t) => {
  const f = await fixture(t);
  const group = await f.engine.groups.create(owner, { name: "产物群", users: [guest.id], employees: [f.employee.employeeId] });
  await f.employee.update((state) => { f.employee.task(state, f.job).group = { groupId: group.id, name: "产物群", hop: 0, requester: { kind: "user", id: guest.id, name: "u2" }, byOwner: false }; });
  await writeFile(join(f.cwd, "output.bin"), Buffer.from([1, 2, 255]));
  await f.invoke({ step: 1, text: "单独说明", paths: [join(f.cwd, "output.bin")] });
  const groupSession = (await f.engine.groups.get(group.id))!.session;
  const message = (await f.store.messages(groupSession)).find((row) => row.stepOutput)!;
  assert.equal(message.text, "产物已生成，继续工作");
  assert.equal(typeof message.stepOutput === "object" && message.stepOutput.text, "单独说明");
  const file = (message.stepOutput as any).files[0];
  const parsed = f.store.files.parseUrl(file.url)!;
  assert(await f.auth.canFile(guest, parsed.parts));
  assert(!await f.auth.canFile(outsider, parsed.parts));
  const shared = (await f.engine.groups.tasks(guest, group.id)).members.find((m) => m.id === f.employee.employeeId)!.tasks[0] as any;
  assert.equal(shared.stepOutputs[0].files[0].url, file.url);
  assert.equal(shared.stepOutputs[0].session, undefined);
  assert.equal(shared.stepOutputs[0].fingerprint, undefined);
  const source = await readFile("server/routes/api/[...path].ts", "utf8");
  const fragment = source.slice(source.indexOf("async function clientChat("), source.indexOf("/** 群聊 (groups.ts)"));
  const javascript = ts.transpileModule(fragment, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const clientChat = new Function("app", "assert", "ATTACHMENT_BYTES", javascript + "\nreturn clientChat;")(() => ({ engine: f.engine, store: f.store, auth: f.auth }), assert, ATTACHMENT_BYTES);
  const response = await clientChat("file", { url: file.url }, guest.id);
  assert.deepEqual(Buffer.from(response.data, "base64"), Buffer.from([1, 2, 255]));
  await assert.rejects(clientChat("file", { url: file.url }, outsider.id), /File not found/);
  await assert.rejects(clientChat("file", { url: "/api/files/../other" }, owner.id), /File not found/);
  await f.engine.groups.removeUser(owner, group.id, guest.id);
  assert(!await f.auth.canFile(guest, parsed.parts), "退出群聊后不能继续下载群产物");
  await assert.rejects(clientChat("file", { url: file.url }, guest.id), /File not found/);
});

test("云端隔离允许上传用户 home/tmp 内交付文件，task_complete.files 直接生成可下载附件并随交付推送（含 outlineReviewRetry）", async (t) => {
  const f = await fixture(t);
  const home = await mkdtemp(join(tmpdir(), "vega-cloud-home-"));
  const tmp = await mkdtemp(join(tmpdir(), "vega-cloud-tmp-"));
  const foreign = await mkdtemp(join(tmpdir(), "vega-cloud-other-"));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(tmp, { recursive: true, force: true });
    await rm(foreign, { recursive: true, force: true });
  });
  const fs = await import("node:fs/promises");
  (f.tools as any).cloud = {
    identity: async () => ({ cwd: f.cwd, home, tmp }),
    fs: { realpath: fs.realpath, stat: fs.stat, readFile: fs.readFile, readdir: fs.readdir },
  };
  await mkdir(join(home, "projects", "quiz"), { recursive: true });
  const zipPath = join(home, "projects", "quiz", "finance-quiz.zip");
  const zipBytes = Buffer.from([80, 75, 3, 4, 10, 20]);
  await writeFile(zipPath, zipBytes);
  const tmpNote = join(tmp, "notes.txt");
  await writeFile(tmpNote, "release note");
  const outsideFile = join(foreign, "secret.zip");
  await writeFile(outsideFile, "nope");

  await assert.rejects(f.invoke({ step: 1, paths: [outsideFile] }), /within the working directory/);

  await f.employee.update((state) => {
    const task = f.employee.task(state, f.job);
    task.plan = [{ content: "构建网页", status: "completed" }, { content: "打包交付", status: "completed" }];
    task.outlineReviewRequired = true;
    task.outlineReferences = ["构建网页", "打包交付"];
  });

  const completeCall = {
    id: "complete-files-1",
    name: "task_complete",
    arguments: {
      evidence: "已完成打包",
      summary: "交付压缩包",
      deliverableRefs: [],
      files: [zipPath, tmpNote],
      outlineReview: [{ requirement: "构建网页", status: "met", evidence: "ok" }],
    },
  };
  const first = await f.tools.execute(completeCall, {} as any);
  assert.equal(first.value.code, "outline_review_incomplete");
  const retryToken = first.value.outlineReviewRetry;
  assert(retryToken);

  const retried = await f.tools.execute({
    id: "complete-files-2",
    name: "task_complete",
    arguments: {
      outlineReviewRetry: retryToken,
      outlineReview: [{ changedStep: 1, status: "met", evidence: "ok" }],
    },
  }, {} as any);
  assert.equal(retried.value.ok, true);

  const task = (await f.employee.findTask(f.job))!;
  assert.equal(task.deliverableFiles.length, 2);
  assert.deepEqual(task.deliverableFiles.map((x: any) => x.name), ["finance-quiz.zip", "notes.txt"]);
  assert.deepEqual((await f.store.readArchiveFile(task.deliverableFiles[0]))!.data, zipBytes);
  const delParsed = f.store.files.parseUrl(task.deliverableFiles[0].url)!;
  assert(await f.auth.canFile(owner, delParsed.parts));
  assert(!await f.auth.canFile(outsider, delParsed.parts));
  assert.equal(Number((await f.store.one("SELECT count(*) n FROM blobs"))!.n), 0);
});

test("含站内截图或任务截图文件名的 Markdown 报告禁止作为 files/paths 附件交付，普通 Markdown 与代码样例不受影响", async (t) => {
  const f = await fixture(t);
  assert.equal(markdownHasInternalImages("report.md", Buffer.from("![图](/api/files/employees/e/t/a.jpg)")), true);
  assert.equal(markdownHasInternalImages("report.markdown", Buffer.from("![图](</api/blobs/blob-1234>)")), true);
  assert.equal(markdownHasInternalImages("report.md", Buffer.from("![图](sqlite:blob/blob-1234)")), true);
  assert.equal(markdownHasInternalImages("report.md", Buffer.from("![图](8f188f21cac741d7bacd76f5a91c121d.jpg)")), true);
  assert.equal(markdownHasInternalImages("report.md", Buffer.from('<img src="/api/files/employees/e/t/a.png" />')), true);
  assert.equal(markdownHasInternalImages("report.md", Buffer.from("![外链](https://example.com/a.png)\n![本地](./arch.png)")), false);
  assert.equal(markdownHasInternalImages("report.md", Buffer.from("示例：`![图](/api/files/employees/e/t/a.jpg)`\n```md\n![图](/api/files/employees/e/t/a.jpg)\n```")), false);
  assert.equal(markdownHasInternalImages("notes.txt", Buffer.from("![图](/api/files/employees/e/t/a.jpg)")), false);

  const badStepMd = join(f.cwd, "01-调研报告.md");
  await writeFile(badStepMd, "# 调研\n![现状](/api/files/employees/e/t/8f188f21cac741d7bacd76f5a91c121d.jpg)\n");
  await assert.rejects(f.invoke({ step: 1, paths: [badStepMd] }), /stepOutput\.text/);

  const badCompleteMd = join(f.cwd, "02-验收报告.md");
  await writeFile(badCompleteMd, "# 验收\n![验收图](8f188f21cac741d7bacd76f5a91c121d.jpg)\n");
  await f.employee.update((state) => {
    const task = f.employee.task(state, f.job);
    task.plan = [{ content: "验证并交付", status: "completed" }];
  });
  await assert.rejects(
    f.tools.execute({
      id: "complete-bad-md",
      name: "task_complete",
      arguments: { evidence: "已验证", summary: "完成", deliverableRefs: [], files: [badCompleteMd] },
    }, {} as any),
    /回复正文/,
  );

  const plainMd = join(f.cwd, "plain.md");
  await writeFile(plainMd, "# 说明\n纯文本与外部链接 ![logo](https://example.com/logo.png)\n");
  const ok = await f.invoke({ step: 1, paths: [plainMd] });
  assert.equal(ok.result.value.ok, true);
  assert.equal((await f.employee.findTask(f.job))!.stepOutputs.length, 1);
  assert.equal((await f.employee.findTask(f.job))!.stepOutputs[0].files[0].name, "plain.md");
});

test("new scheduler audits the collected attachment and retries only the judge within one task_complete", async t => {
  const f = await fixture(t);
  await f.employee.update(state => { f.employee.task(state, f.job).plan[1].status = "completed"; });
  const path = join(f.cwd, "report.md");
  const content = "# 交付报告\n" + "行内容\n".repeat(90) + "最后一行的关键结论";
  const write = { id: "write-report", name: "write", arguments: { path, content } };
  await f.store.append(f.session.id, { role: "assistant", model: "fixture/model", calls: [write] });
  await writeFile(path, content);
  await f.store.append(f.session.id, { role: "tool", name: "write", callId: write.id, text: "written" });
  const paths = [path, ...["a.txt", "b.txt", "c.txt"].map(name => join(f.cwd, name))];
  await Promise.all(paths.slice(1).map(filename => writeFile(filename, "appendix")));
  const fs = await import("node:fs/promises");
  const endpoint = await f.tools.resolveEndpoint();
  let active = 0, peak = 0, reads = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const timer = setTimeout(release, 3000);
  t.after(() => clearTimeout(timer));
  const read = async (filename: string) => {
    reads++;
    peak = Math.max(peak, ++active);
    if (peak === 3) release();
    await gate;
    const data = await fs.readFile(filename);
    active--;
    return data;
  };
  f.tools.resolveEndpoint = async () => ({ ...endpoint, cloud: {
    fs: { realpath: fs.realpath, stat: fs.stat, readFile: read },
  } as any });
  const sent: string[] = [];
  f.tools.deliveryReview = new DeliveryReview(f.store, f.session, new AbortController().signal, async input => {
    sent.push(input);
    if (sent.length === 1) throw new DOMException("timeout", "TimeoutError");
    return JSON.stringify({ passed: true, basis: "receipts", refs: [JSON.parse(input).receipts[0].ref], missing: [] });
  }, new Redactor());
  const result = await f.tools.execute({ name: "task_complete", id: "submit", arguments: {
    evidence: "报告已生成", summary: "交付报告", deliverableRefs: [], files: paths,
  } }, {} as any);
  assert.equal(result.value.ok, true, JSON.stringify(result.value));
  assert.equal(peak, 3);
  assert.equal(reads, paths.length);
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
  const file = JSON.parse(sent[0]).proposal.files[0];
  assert.equal(file.text, content);
  assert.equal(file.reviewPath, undefined);
  const task = (await f.employee.findTask(f.job))!;
  assert.deepEqual(task.deliverableFiles.map((item: any) => item.name), ["report.md", "a.txt", "b.txt", "c.txt"]);
  assert.equal((await f.store.readArchiveFile(task.deliverableFiles[0]))!.data.toString(), content);
});

test("同一步骤多份独立产物与同名更新各自保留独立文件快照，相同提交保持幂等且不扩大访问权限", async (t) => {
  const f = await fixture(t);
  const specFile = join(f.cwd, "spec.csv");
  const casesFile = join(f.cwd, "cases.csv");
  await writeFile(specFile, "col1,col2\nv1,100\n");
  await writeFile(casesFile, "tc,expect\nTC-01,pass\n");

  const r1 = await f.invoke({ step: 1, label: "调研数据表", paths: [specFile] });
  assert.equal(r1.result.value.stepOutput.duplicate, false);

  // Exact retry with same label + file bytes is deduplicated
  const r1Dup = await f.invoke({ step: 1, label: "调研数据表", paths: [specFile] });
  assert.equal(r1Dup.result.value.stepOutput.duplicate, true);

  // Another independent artifact on the same step keeps its own file snapshot
  const r2 = await f.invoke({ step: 1, label: "测试用例表", paths: [casesFile] });
  assert.equal(r2.result.value.stepOutput.duplicate, false);

  // Overwrite spec.csv on disk and submit an updated version under the same label: v1 snapshot stays intact!
  await writeFile(specFile, "col1,col2\nv2,200\n");
  const r3 = await f.invoke({ step: 1, label: "调研数据表", paths: [specFile] });
  assert.equal(r3.result.value.stepOutput.duplicate, false);

  const task = (await f.employee.findTask(f.job))!;
  assert.equal(task.stepOutputs.length, 3);
  assert.equal((await f.store.readArchiveFile(task.stepOutputs[0].files[0]))!.data.toString(), "col1,col2\nv1,100\n");
  assert.equal((await f.store.readArchiveFile(task.stepOutputs[1].files[0]))!.data.toString(), "tc,expect\nTC-01,pass\n");
  assert.equal((await f.store.readArchiveFile(task.stepOutputs[2].files[0]))!.data.toString(), "col1,col2\nv2,200\n");

  for (const out of task.stepOutputs) {
    const parsed = f.store.files.parseUrl(out.files[0].url)!;
    assert(await f.auth.canFile(owner, parsed.parts));
    assert(!await f.auth.canFile(outsider, parsed.parts));
  }
});
