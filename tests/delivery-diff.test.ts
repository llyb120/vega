import { test } from "node:test";
import assert from "node:assert/strict";
import { diffDeliveryText } from "../web/src/delivery-diff.js";

test("revisions count insertions and deletions and keep original 1-based line numbers", () => {
  const before = "第一节\n淘汰方案\n预算\n结尾";
  const after = "第一节\n预算\n风险甲\n风险乙\n结尾";
  const diff = diffDeliveryText(before, after);
  assert.deepEqual([diff.changed, diff.added, diff.removed], [true, 2, 1]);
  assert.deepEqual(diff.rows.map(r => [r.type, r.oldLine, r.newLine, r.text]), [
    ["equal", 1, 1, "第一节"], ["remove", 2, null, "淘汰方案"], ["equal", 3, 2, "预算"],
    ["add", null, 3, "风险甲"], ["add", null, 4, "风险乙"], ["equal", 4, 5, "结尾"],
  ]);
});

test("compares multiple edits in a Chinese paragraph without splitting emoji or combining accents", () => {
  const original = "交付由👩🏽‍💻负责，周三在 cafe\u0301 完成。";
  const revised = "交付由👨🏽‍💻负责，周五在 cafe 完成。";
  const { rows } = diffDeliveryText(original, revised);
  const changes = rows.map(row => row.parts.filter((part: { changed: boolean }) => part.changed).map((part: { text: string }) => part.text));
  assert.deepEqual(changes, [["👩🏽‍💻", "三", "e\u0301"], ["👨🏽‍💻", "五", "e"]]);
  for (const row of rows) assert.equal(row.parts.map((part: { text: string }) => part.text).join(""), row.text);
});

test("highlights a small edit next to an inserted paragraph", () => {
  const { rows } = diffDeliveryText("交付日期是周三。", "补充说明\n交付日期是周五。");
  assert.deepEqual(rows[1].parts, [{ text: "补充说明", changed: true }]);
  assert.deepEqual(rows[2].parts, [{ text: "交付日期是周", changed: false }, { text: "五", changed: true }, { text: "。", changed: false }]);
});

test("keeps Markdown and HTML source as text, preserves whitespace, and normalizes line-ending conventions", () => {
  assert.deepEqual(diffDeliveryText("前言\r\n正文\r", "前言\n正文\n"), { changed: false, added: 0, removed: 0, rows: [] });
  const html = '<img src=x onerror="alert(1)"> & **原稿** ';
  const added = diffDeliveryText("", html);
  assert.deepEqual(added.rows[0].parts, [{ text: html, changed: true }]);
  assert.equal(added.removed, 0);
  assert.equal(diffDeliveryText(html, "").added, 0);
  assert.equal(diffDeliveryText(html, html.trimEnd()).changed, true);
  assert.deepEqual(diffDeliveryText("草稿", "草稿\n").rows.at(-1), {
    type: "add", oldLine: null, newLine: 2, text: "", parts: [{ text: "", changed: true }],
  });
});

test("folds only matching ranges and preserves context surrounding separate edits", () => {
  const lines = Array.from({ length: 24 }, (_, index) => '第' + (index + 1) + '行');
  const revised = [...lines];
  revised[7] = "第一处修改";
  revised[16] = "第二处修改";
  const { rows } = diffDeliveryText(lines.join("\n"), revised.join("\n"));
  assert.deepEqual(rows.filter(row => row.type === "skip").map(row => [row.oldLine, row.newLine, row.count]), [[1, 1, 5], [11, 11, 4], [20, 20, 5]]);
  assert.deepEqual(rows.filter(row => row.type === "equal").map(row => row.oldLine), [6, 7, 9, 10, 15, 16, 18, 19]);
});

test("large repeated-line drafts align unchanged interior lines and preserve full replacement counts", () => {
  const repeated = "重复正文\n".repeat(30_000);
  const { added, removed, rows } = diffDeliveryText("旧标题\n" + repeated + "旧结语", "新标题\n" + repeated + "新结语");
  assert.deepEqual([removed, added], [2, 2]);
  assert.equal(rows.find(row => row.type === "skip").count, 29_996);
  assert.equal(rows.length, 9);
  const disjoint = diffDeliveryText("甲\n".repeat(6000), "乙\n".repeat(6000));
  assert.deepEqual([disjoint.added, disjoint.removed], [6000, 6000]);
});

test("added blank lines in a large report preserve the alignment of later paragraphs", () => {
  const paragraphs = Array.from({ length: 1500 }, (_, index) => "段落 " + index + "\n\n").join("");
  const diff = diffDeliveryText("旧标题\n" + paragraphs + "旧结论", "新标题\n\n" + paragraphs + "新结论");
  assert.deepEqual([diff.added, diff.removed], [3, 2]);
  assert.equal(diff.rows.filter(row => row.type === "skip").length, 1);
});

test("a tiny change in a very long line highlights full graphemes only", () => {
  const leading = "相同正文".repeat(25_000), trailing = "保留结语".repeat(25_000);
  const { rows } = diffDeliveryText(leading + "👩🏽‍💻" + trailing, leading + "👩🏻‍💻" + trailing);
  assert.deepEqual(rows[0].parts, [{ text: leading, changed: false }, { text: "👩🏽‍💻", changed: true }, { text: trailing, changed: false }]);
  assert.deepEqual(rows[1].parts, [{ text: leading, changed: false }, { text: "👩🏻‍💻", changed: true }, { text: trailing, changed: false }]);
});
