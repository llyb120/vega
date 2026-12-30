import assert from "node:assert/strict";
import test from "node:test";
import { formatTaskLead, taskReplyParts } from "../web/src/task-reply.js";

const trace = "核查记录\n\n" + "构建记录、调用参数和接口回包。".repeat(15);
const terminal = { terminal: true };

test("the chat projection reflows prose without breaking a clause, inline code or emphasis", () => {
  const answer = "版本没有问题。";
  const reason = "标题读取源事件；手动改日期只更新本地记录，因此没有显示延迟标签。";
  const status = "修复已在开发环境验证，**还未上线**。";
  const text = answer + reason + status;
  const bold = "**版本没有问题。手动改日期后没有同步到 `events` 表，所以标题没有更新。**";
  assert.equal(formatTaskLead(bold + " " + status), bold + "\n\n" + status);
  assert.equal(formatTaskLead(text), [answer, reason, status].join("\n\n"));
  assert.equal(formatTaskLead(answer+"\n\n"+status), answer+"\n\n"+status);
  assert.equal(formatTaskLead("已修复。还未上线。"), "已修复。还未上线。");
  assert.equal(formatTaskLead(reason.replace("源事件","`event`") + status), reason.replace("源事件","`event`") + "\n\n" + status);
  for (const sample of [
    "**"+text+"**", "`"+text+"`", "原文为“"+text+"”", "[原文](https://example.org)"+text,
    "> "+text, "- "+text, "标题 | 版本"+text+"\n---|---\nA|B", "```txt\n"+text+"\n```",
  ]) assert.equal(formatTaskLead(sample), sample);
});

test("keep complete compact answers and choice context ahead of diagnostics", () => {
  const header = "**需要你处理**\n\n";
  const summary = "希望怎么修复？\n\n- 日期没有同步。\n- 删除线已修好，**正式环境还未发布**。";
  const notice = header + summary + "\n\n" + trace;
  const pending = taskReplyParts(notice, { waiting:true, hasChoices:true });
  assert.equal(pending.lead, summary);
  assert.equal(pending.details, trace);
  assert.equal(taskReplyParts(notice, {}).lead, notice);
  const lead="本地日期未同步。\n\n开发环境验证通过。\n\n正式环境尚未发布。";
  const next="**下一步**：确认发布窗口。";
  assert.deepEqual(taskReplyParts([lead,trace,next].join("\n\n"), terminal), {lead,details:trace,tail:next});
  const longList="- 排查证据记录。\n".repeat(18).trim();
  const details=taskReplyParts(lead+"\n\n"+longList, terminal);
  assert.equal(details.details, longList);
  assert.equal(details.lead, lead);
});
