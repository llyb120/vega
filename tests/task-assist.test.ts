import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { ArgumentError, checkArgs, employeeTools, toInternal, type ToolContext } from "../server/core/public-tools";
import { formatAssistAnswer, inferAssistFromText, looksLikePartialDeliveryOption, safeExternalUrl, type TaskAssist } from "../shared/task-assist";

const taskCtx: ToolContext = { kind: "task" };
const askSchema = () => employeeTools(taskCtx).find((t) => t.name === "task_ask_user")!.parameters;

test("formatAssistAnswer handles choices, SETTLE_CHOICE, multiSelect, forms, verification codes, and limits", () => {
  const settleAssist: TaskAssist = {
    kind: "choice",
    options: [
      { label: "接受当前已有结论作为最终交付", value: "1", recommended: true },
      { label: "继续完成剩余步骤", value: "2", needsDetail: true },
    ],
    allowCustom: true,
  };
  assert.deepEqual(formatAssistAnswer(settleAssist, { selectedOptions: [0] }), { ok: true, text: "接受当前已有结论作为最终交付" });
  assert.equal(formatAssistAnswer(settleAssist, { selectedOptions: [1] }).ok, false, "needsDetail requires custom text");
  assert.deepEqual(
    formatAssistAnswer(settleAssist, { selectedOptions: [1], customText: "补完第 3 步" }),
    { ok: true, text: "选择：继续完成剩余步骤\n补充说明：补完第 3 步" },
  );

  const multiAssist: TaskAssist = {
    kind: "choice",
    multiSelect: true,
    options: [{ label: "导出 PDF" }, { label: "同步飞书", value: "feishu" }],
  };
  assert.deepEqual(
    formatAssistAnswer(multiAssist, { selectedOptions: [0, 1] }),
    { ok: true, text: "选择：导出 PDF；同步飞书" },
  );

  const formAssist: TaskAssist = {
    kind: "form",
    fields: [
      { key: "env", label: "目标环境", type: "select", required: true, options: ["staging", "prod"] },
      { key: "token", label: "临时口令", type: "code", required: false },
      { key: "notify", label: "完成后通知我", type: "checkbox", required: true },
    ],
  };
  assert.equal(formatAssistAnswer(formAssist, { fieldValues: { env: "prod", notify: false } }).ok, false);
  assert.deepEqual(
    formatAssistAnswer(formAssist, { fieldValues: { env: "prod", token: "8848", notify: true } }),
    { ok: true, text: "目标环境：prod\n临时口令：8848\n完成后通知我：是" },
  );

  assert.deepEqual(
    formatAssistAnswer({ kind: "verification" }, { verificationCode: "123456" }),
    { ok: true, text: "123456" },
  );
  assert.equal(formatAssistAnswer(undefined, { customText: "x".repeat(8001) }).ok, false);
  assert.equal(safeExternalUrl("javascript:alert(1)"), undefined);
  assert.equal(safeExternalUrl("https://user:pass@example.com/a"), undefined);
  assert.equal(safeExternalUrl("https://example.com/login?a=1"), "https://example.com/login?a=1");
});

test("inferAssistFromText infers QR login, verification, browser action, and settings shortcuts conservatively", () => {
  assert.deepEqual(
    inferAssistFromText("当前 computer 场景未配置模型，请前往设置补充"),
    { kind: "settings", settingsRoute: "scenes", settingsLabel: "前往配置电脑场景模型" },
  );
  assert.deepEqual(
    inferAssistFromText("请去密码本添加该站点的登录账号"),
    { kind: "settings", settingsRoute: "vault", settingsLabel: "前往密码本配置" },
  );
  assert.deepEqual(
    inferAssistFromText("请使用微信扫码登录该页面", { tabTag: "T1", url: "https://wx.test/login" }),
    { kind: "qr_login" },
  );
  assert.deepEqual(
    inferAssistFromText("请输入手机收到的短信验证码"),
    { kind: "verification" },
  );
  assert.deepEqual(
    inferAssistFromText("请在浏览器标签页手动完成人机验证后继续", { tabTag: "T2", url: "https://site.test" }),
    { kind: "browser_action" },
  );
  assert.deepEqual(inferAssistFromText("请补充项目编号"), {});
});

test("task_ask_user schema preserves plain question mapping and validates structured assist fields", () => {
  const plain = toInternal("task_ask_user", checkArgs(askSchema(), { question: "code?" }), taskCtx);
  assert.deepEqual(plain, { tool: "employee", args: { action: "help", text: "code?" } });

  const rich = toInternal("task_ask_user", checkArgs(askSchema(), {
    question: "请扫码登录工作台，或选择跳过该站点。",
    kind: "qr_login",
    title: "微信扫码登录",
    hint: "二维码 2 分钟后过期",
    options: [
      { label: "我已扫码完成", value: "done", recommended: true },
      { label: "改用其他方式", needsDetail: true },
    ],
    images: [{ url: "qr.webp", caption: "登录二维码", volatile: true }],
    browser: { tabTag: "tab-1", url: "https://work.test/login", title: "工作台登录" },
    quickActions: [{ label: "我已扫码", reply: "已扫码" }],
    externalUrl: { url: "https://work.test/help", label: "登录帮助" },
    settingsRoute: "vault",
  }), taskCtx);

  assert.equal(rich.args.action, "help");
  assert.equal(rich.args.assist.kind, "qr_login");
  assert.equal(rich.args.assist.options.length, 2);
  assert.equal(rich.args.assist.browser.tabTag, "tab-1");
  assert.equal(rich.args.assist.settingsRoute, "vault");

  const withPartial = toInternal("task_ask_user", checkArgs(askSchema(), {
    question: "导出读取受阻，请选择处理方式。",
    kind: "choice",
    options: [
      { label: "协助提供文件", value: "assist", needsDetail: true },
      { label: "接受当前结果交付", value: "partial_delivery", partialDelivery: true, waiveSteps: ["按测试用例逐场景验证并截图"] },
    ],
  }), taskCtx);
  assert.equal(withPartial.args.assist.options[1].partialDelivery, true);
  assert.deepEqual(withPartial.args.assist.options[1].waiveSteps, ["按测试用例逐场景验证并截图"]);

  assert.equal(looksLikePartialDeliveryOption({ label: "任意文案", partialDelivery: true }), true);
  assert.equal(looksLikePartialDeliveryOption({ label: "接受当前结果交付", value: "partial_delivery" }), true);
  assert.equal(looksLikePartialDeliveryOption({ label: "接受部分交付" }), true);
  assert.equal(looksLikePartialDeliveryOption({ label: "接受当前结果交付", needsDetail: true, partialDelivery: true }), false);
  assert.equal(looksLikePartialDeliveryOption({ label: "不接受部分交付" }), false);
  assert.equal(looksLikePartialDeliveryOption({ label: "继续完成剩余步骤", value: "continue" }), false);

  assert.throws(
    () => checkArgs(askSchema(), { question: "hi", kind: "unknown_kind" }),
    ArgumentError,
  );
  assert.throws(
    () => checkArgs(askSchema(), { question: "hi", settingsRoute: "invalid" }),
    ArgumentError,
  );
});

test("Files.resolveTaskImageUrl resolves task-scoped screenshots, -som clean paths, and blobs while rejecting external/traversal paths", async () => {
  const store = await Store.open(":memory:");
  try {
    const files = store.files;
    const session = await store.newSession({ cwd: process.cwd(), employeeId: "e1", taskId: "t1" });
    const name = "a".repeat(32) + "-0.webp";
    const somName = "a".repeat(32) + "-0-som.webp";
    const cleanPath = await files.write(session, name, "clean");
    await files.write(session, somName, "som");
    const expectedUrl = files.url(cleanPath);

    assert.equal(await files.resolveTaskImageUrl(session, name), expectedUrl);
    assert.equal(await files.resolveTaskImageUrl(session, files.url(join(files.task("e1", "t1"), somName))), expectedUrl);
    assert.equal(await files.resolveTaskImageUrl(session, "sqlite:blob/blob-" + "b".repeat(32)), "/api/blobs/blob-" + "b".repeat(32));
    assert.equal(await files.resolveTaskImageUrl(session, "https://evil.test/qr.png"), undefined);
    assert.equal(await files.resolveTaskImageUrl(session, "../other/qr.png"), undefined);
    assert.equal(await files.resolveTaskImageUrl(session, "javascript:alert(1)"), undefined);
  } finally {
    await store.close();
  }
});

test("Employee.execute help auto-enriches waitingAssist from current-turn browser_agent evidence, clears on answer, and exposes it in groups", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "u1", "alice", "x", "operator", 0, Date.now(), 0);
    const created = await engine.employee.create({ name: "小助手" }, "u1");
    const emp = await engine.employee.for(created.id);
    const group = await engine.groups.create({ id: "u1", role: "operator" }, { name: "协作群", bulletin: "", employees: [created.id] });

    const { value: added } = await emp.execute("", { action: "add", kind: "todo", text: "登录内部系统并导出报表" });
    const workSession = await store.newSession({ cwd: process.cwd(), employeeId: created.id, taskId: added.id });
    const shotName = "c".repeat(32) + "-0.webp";
    const shotUrl = store.files.url(await store.files.write(workSession, shotName, "qr-bytes"));

    await emp.update((s) => {
      const task = emp.task(s, added.id);
      task.status = "running";
      task.workSession = workSession.id;
      task.group = { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: "u1", name: "alice" }, byOwner: true };
    });

    await store.append(workSession.id, { role: "user", text: "开始任务" });
    await store.append(workSession.id, {
      role: "tool",
      name: "browser_agent",
      callId: "call-browser-1",
      text: JSON.stringify({
        status: "blocked",
        evidence: {
          tabs: [{ tabTag: "TAB-QR", url: "https://sso.internal.test/qr", title: "内部工作台扫码登录" }],
          visitedUrls: [{ url: "https://sso.internal.test/qr", title: "内部工作台扫码登录" }],
          screenshots: [{ url: shotUrl }],
        },
      }),
    });

    emp.busy.set(added.id, { session: workSession.id } as any);
    try {
      await emp.execute(added.id, {
        action: "help",
        text: "需要扫码登录后才能继续，请扫码。",
      });
    } finally {
      emp.busy.delete(added.id);
    }

    let task = (await emp.state()).tasks.find((t) => t.id === added.id)!;
    assert.equal(task.status, "waiting");
    assert.equal(task.waitingAssist?.kind, "qr_login");
    assert.equal(task.waitingAssist?.browser?.tabTag, "TAB-QR");
    assert.equal(task.waitingAssist?.browser?.url, "https://sso.internal.test/qr");
    assert.equal(task.waitingAssist?.images?.[0]?.url, shotUrl);
    assert.equal(task.waitingAssist?.images?.[0]?.volatile, true);

    const groupView = await engine.groups.task({ id: "u1", role: "operator" }, group.id, created.id, added.id);
    assert.equal(groupView.waitingAssist?.kind, "qr_login");
    assert.equal(groupView.waitingAssist?.images?.[0]?.url, shotUrl);

    await emp.control({ id: added.id, action: "answer", text: "我已完成扫码登录，请继续原任务" });
    task = (await emp.state()).tasks.find((t) => t.id === added.id)!;
    assert.equal(task.status, "queued");
    assert.equal(task.waiting, "");
    assert.equal(task.waitingAssist, undefined);
  } finally {
    await engine.close();
    await store.close();
  }
});

test("an option click resumes only its own waiting task; chat and worker receive the label, not the machine key", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  const { assistChoicePayload, resolveAssistChoice } = await import("../shared/task-assist");
  const { taskNoticeId } = await import("../server/core/employee");
  const { employeeChatMessages } = await import("../web/src/conversation.js");
  try {
    const emp = await engine.employee.for((await engine.employee.create({ name: "选项测试" }, "owner")).id);
    const chat = await emp.chat("owner");
    const taskIds: string[] = [];
    const question = "是否改用新基线继续？", label = "以新基线继续原任务", key = "continue_on_f2cf3a2";
    const setup = async (id: string, stamp: number) => emp.update(s => {
      const task = emp.task(s,id);
      task.status = "waiting"; task.waiting = question;
      task.waitingAssist = { kind: "choice", capturedAt: stamp, options: [{label, value:key},
        {label:"停止", value:"stop", needsDetail:true}] };
    });
    for (const name of ["预览修复", "无关任务"]) {
      const { value: { id } } = await emp.execute("", { action: "add", kind: "todo", text:name });
      taskIds.push(id); await setup(id,123);
    }
    const [id,other] = taskIds as [string,string];
    const task = (await emp.findTask(id))!;
    const receipt = await store.append(chat.id,{role:"assistant",text:question,delivery:true,
      taskNoticeId:taskNoticeId(emp.employeeId,task,"waiting"),tasks:[{id,title:task.text,status:"waiting"}]});
    await store.append(chat.id,{role:"assistant",delivery:true,text:"另一条已过时的回执",tasks:[{id,title:task.text,status:"done"}]});
    const choice = assistChoicePayload(task,{selectedOptions:[0]})!;
    const control = {id,action:"answer",text:key,assistChoice:choice};
    await assert.rejects(emp.control(control,{token:"wrong-member",name:"wrong"}),/Only the assigning member/);
    await assert.rejects(emp.control({...control,id:other}),/失效/);
    await assert.rejects(emp.control({...control,assistChoice:{...choice,prompt:"old"}}),/失效/);
    await assert.rejects(emp.control({...control,assistChoice:{...choice,refs:[{index:1,key}]}}),/失效/);
    await assert.rejects(emp.control({...control,assistChoice:{...choice,refs:[{index:1,key:"stop"}]}}),/补充具体说明/);
    const results = await Promise.allSettled([emp.control(control),emp.control(control)]);
    assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
    const resumed=(await emp.findTask(id))!, untouched=(await emp.findTask(other))!;
    assert.equal(resumed.status,"queued"); assert.equal(untouched.status,"waiting");
    assert.equal(resumed.answer,`你问：${question}\n用户答：${label}`); assert.equal(resumed.lastAssistChoice!.options[0].key,key);
    assert.deepEqual((await emp.state()).tasks.map(t=>t.id).sort(),[id,other].sort());
    const quotes=(await store.messages(chat.id)).filter(m=>m.role==="user" && m.quote?.seq===receipt.seq);
    assert.equal(quotes.length,1);assert.equal(quotes[0].text,label);assert.equal(quotes[0].topicTaskId,id);
    assert.deepEqual(quotes[0].assistChoice,resumed.lastAssistChoice);
    assert.ok(employeeChatMessages(await store.messages(chat.id)).some((m: {role: string; text?: string})=>m.role==="user" && m.text===label));
    // Labels may coincide; the selected option, not matching prose, decides which one was authorized.
    const sameLabel={...task,waitingAssist:{...task.waitingAssist,options:[{label,value:"proceed"},{label,value:"accept",partialDelivery:true,waiveSteps:["x"]}]}};
    const picked=resolveAssistChoice(sameLabel,assistChoicePayload(sameLabel,{selectedOptions:[0]})!);
    assert.equal(picked.single?.value,"proceed");assert.equal(picked.single?.partialDelivery,undefined);
    const multi={...task,waitingAssist:{multiSelect:true,options:[{label:"导出",value:"export"},{label:"保存",value:"save"}]}};
    assert.equal(resolveAssistChoice(multi,assistChoicePayload(multi,{selectedOptions:[0,1],customText:"放项目目录"})!).text,"选择：导出；保存\n补充说明：放项目目录");
    // A subsequent wait and a free-form reply remain independent of the previous click.
    await setup(id,456); await assert.rejects(emp.control(control),/失效/);
    await emp.control({id,action:"answer",text:"先不改基线，我提供原提交"});
    assert.match((await emp.findTask(id))!.answer!,/先不改基线，我提供原提交/);
    assert.equal((await emp.findTask(id))!.lastAssistChoice,undefined);
  } finally { await engine.close(); await store.close(); }
});
