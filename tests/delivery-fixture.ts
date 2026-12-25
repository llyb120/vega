import { fixturePacket, fixtureReview } from "./model-text-fixture";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../server/core/catalog";
import { chatHistory } from "../server/core/chat-page";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";

// Synthetic source documents. The worker and reviewer are scripted. File reads,
// task_complete, acceptance, persistence and both read paths are real.
export const sources = ["https://a.example.test/report?year=1&unit=pct#returns", "https://b.example.test/report?year=1&unit=pct#returns"];
export const lead = "看现金分红和经营效率，A 领先。把股息和回购合起来看，B 领先。";
export const unknown = "B 明年是否继续回购还未知，若停止，领先地位可能反转。";
export const gap = "缺少 B 的实际回购金额，无法判断谁的股息加回购更高。";
const cash = "现金股息率 A 为 5%，B 为 3%。营业利润率 A 为 18%，B 为 12%。";
const total = "计入回购后，A 为 6%，B 为 8%。";

type Mode = "full" | "partial" | "legacy" | "refused" | "failure" | "timeout" | "skipped";

export interface DeliveryFixture {
  text: string;
  documents: string;
  summary: string;
  nextAction?: string;
  evidence: string;
  body?: string;
  caveats?: string[];
  reviewMissing?:string[];
}

export async function runComparison(mode: Mode) {
  const partial = mode === "partial", legacy = mode === "legacy";
  const documents = [
    "A 第一年，现金股息率 5%，回购率 1%，合计 6%，营业利润率 18%，海外收入占比 30%。",
    "B 第一年，现金股息率 3%，" + (partial ? "实际回购金额未披露，" : "回购率 5%，合计 8%，") +
      "营业利润率 12%，海外资产占比 40%，次年回购未定。",
    "股息和实际回购均除以年初市值。营业利润率按营业利润除以收入计算。",
    ...sources,
  ].join("\n");
  const answer = [partial ? "A 的现金分红和经营效率领先，综合回报还不能排名。" : lead,
    cash + (partial ? "" : total), partial ? "" : unknown].filter(Boolean).join("\n\n");
  const links = sources.map((url, i) => `[${i ? "B" : "A"} 年报](${url})`).join("、");
  const table = "| 指标 | A | B |\n| --- | --- | --- |\n| 现金股息率 | 5% | 3% |" +
    (partial ? "" : "\n| 实际回购率 | 1% | 5% |");
  const body = [
    ...(legacy ? [table] : []),
    "## A 的现金股息率更高",
    "第一年按年初市值计算，A 的现金股息率高出两个百分点。" + links,
    ...(legacy ? [] : [table]),
    partial ? "## 总回报证据不足" : "## 回购使 B 反超",
    (partial ? gap : total + "两项均按第一年实际金额除以年初市值。" + unknown) + links,
    "## A 的经营效率更高",
    "用营业利润除以当年收入，A 为 18%，B 为 12%。" + links,
    "## 海外占比不能直接比较",
    "A 的 30% 是收入占比，B 的 40% 是资产占比，分母不同，无法据此排名。" + links,
  ].join("\n\n");
  // An older worker put the answer in evidence and opened the report with a table.
  const summary = legacy ? "已交付。" : answer;
  const evidence = (legacy ? answer + "\n\n" : "") + "逐项核对第一年年报的股息、实际回购与营业利润口径。" + links;

  const text = "按这两份虚构年报比较第一年的现金分红、经营效率和含回购的回报，证据不足请列明。";
  return runDelivery({ text, documents, summary, evidence, body, caveats: partial ? [gap] : undefined }, mode);
}

export async function runDelivery(fixture: DeliveryFixture, mode: Mode = "full") {
  const { text, documents, summary: rawSummary, nextAction, evidence, body = "", caveats } = fixture;
  const summary = rawSummary + (nextAction ? "\n\n**下一步**：" + nextAction : "");
  const store = await Store.open(":memory:");
  const dir = await mkdtemp(join(tmpdir(), "vega-delivery-case-"));
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const path = join(dir, "observations.txt");
    await writeFile(path, documents);
    await store.put("config", {
      model: "p/test", scenes: { lightweight: ["p/test"], coding: ["p/test"], computer: ["p/test"], audit_backup: ["p/backup"] },
      provider: { p: { api: "openai-completions", baseURL: "https://unused.test",
        models: { test: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } }, backup: {} } } },
    });
    const employee = await engine.employee.for((await engine.employee.create({ name: "样例" }, "owner")).id);
    // Legacy describes the report format. Every submission now requires an active owner and a review.
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, Date.now(), 0);
    assert.equal((await employee.profile()).deliveryReviewEnabled, false);
    if (mode !== "skipped") await employee.control({ action: "settings", deliveryReviewEnabled: true }, undefined, true, undefined, { source: "ui_control", actorId: "owner" });
    const chat = await employee.chat("owner");
    const id: string = (await employee.execute("", { action: "add", kind: "todo", text })).value.id;
    const old = "**部分交付**\n\n旧答复，仍缺凭证。[原文](" + sources[0] + ")";
    await store.append(chat.id, { role: "assistant", text: old, delivery: true });
    await store.append(chat.id, { role: "assistant", text: old });
    let turns = 0, workerRules = "", summaryRule = "";
    const reviews: any[] = [];
    const judges: string[] = [];
    engine.providers.chat = async (model, system, rows, defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
      if (scene === "delivery-review") {
        judges.push(model.selection);
        const input = fixturePacket(rows[0].text!);
        reviews.push(input);
        if (mode === "timeout") throw new DOMException("deadline", "TimeoutError");
        if (mode === "failure") return { role: "assistant", text: "{}" };
        return { role: "assistant", text: fixtureReview(rows[0].text!, { passed: mode !== "refused", basis: "receipts",
          refs: input.receipts.map((r: any) => r.ref), missing: mode === "refused" ? fixture.reviewMissing || ["原始依据不足"] : [] }) };
      }
      workerRules = system;
      summaryRule = defs.find(d => d.name === "task_complete")?.parameters.properties.summary.description || "";
      if (++turns === 1) return { role: "assistant", model: model.selection, calls: [{ id: "read", name: "read", arguments: { path } }] };
      if (turns > 4) throw Error("unexpected extra worker turn");
      return { role: "assistant", model: model.selection, text: turns === 2 ? body : "",
        calls: [{ id: "submit" + turns, name: "task_complete", arguments: { summary: rawSummary, ...(nextAction && { nextAction }), evidence, ...(caveats && { caveats }) } }] };
    };
    await employee.update(s => { employee.task(s, id).status = "running"; });
    employee.busy.set(id, { session: "", computer: false });
    await employee.run(employee.task(await employee.state(), id));
    const detail = (await employee.taskDetail(id, { stepSummaries: true }))!;
    const { messages } = await chatHistory(store, chat.id, new URLSearchParams("limit=5&stepSummaries=1"));
    assert.equal(messages[0].text, old);
    assert.equal(messages[1].text, old);
    const message = messages.at(-1)!;
    assert.equal(message.tasks?.[0]?.id, id, JSON.stringify(messages));
    const log = await store.messages(detail.workSession);

    assert.match(workerRules, /简单查询一句话/);
    assert.match(summaryRule, /直接回答|先说结果/);
    assert.doesNotMatch(workerRules + summaryRule, /两三个关键事实|分别说清谁占优/);
    assert.deepEqual(judges, mode === "skipped" ? [] : mode === "timeout" ? ["p/test", "p/backup"] : ["p/test"]);
    assert.equal(reviews.length, judges.length);
    for (const review of reviews) {
      assert.equal(review.proposal.summary, summary);
      if (nextAction) assert.match(review.summaryGuide, /下一步是建议或待办而非已执行或获授权/);
      assert.equal(review.proposal.body, body);
      assert.equal(review.proposal.evidence, evidence);
      assert.deepEqual(review.proposal.caveats, caveats);
      assert.equal(review.receipts.length, 1);
      assert.equal(review.receipts[0].tool, "read");
      for (const line of documents.split("\n")) assert.ok(review.receipts[0].result.includes(line), review.receipts[0].result);
    }
    const submissions = log.filter(row=>row.role==="tool" && row.name==="task_complete" && row.text?.includes("delivery_evidence_missing")).map(row=>JSON.parse(row.text!));
    return { submissions, readCount:log.filter(row=>row.role==="tool" && row.name==="read").length, detail, message, old: messages[0], ordinary: messages[1], conclusion: log.at(-1)?.text, summary, evidence, body, turns };
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
