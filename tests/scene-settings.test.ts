import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync("web/src/SceneSettings.vue", "utf8");

test("scene model search filters names, ids and variants without weakening the vision requirement", () => {
  const start = source.indexOf("function matchingEntries("), end = source.indexOf("const incomplete =", start);
  assert(start >= 0 && end > start);
  const entries = { value: [
    { id: "alpha/chat", name: "Alpha · alpha/chat", images: false },
    { id: "beta/vision", name: "Vision · beta/vision", images: true },
    { id: "beta/vision/variant/high", name: "Vision · high · beta/vision", images: true },
  ] };
  const { matchingEntries, selectedLabel } = vm.runInNewContext(
    source.slice(start, end) + "\n({ matchingEntries, selectedLabel })",
    { entries, props: { personal: false }, stripUserPrefix: (s: string) => s.replace(/^user:/, "") },
  );
  const ids = (key: string, query: string) => Array.from(matchingEntries(key, query), (row: any) => row.id);
  assert.deepEqual(ids("scheduler_main", "  ALPHA "), ["alpha/chat"]);
  assert.deepEqual(ids("scheduler_main", "variant/high"), ["beta/vision/variant/high"]);
  assert.deepEqual(ids("computer", ""), ["beta/vision", "beta/vision/variant/high"]);
  assert.deepEqual(ids("computer", "alpha"), []);
  assert.deepEqual(ids("scheduler_main", "not found"), []);
  assert.equal(selectedLabel("scheduler_main", "alpha/chat"), "Alpha · alpha/chat");
  assert.equal(selectedLabel("computer", "alpha/chat"), "alpha/chat（暂不可用）");
  assert.equal(selectedLabel("scheduler_main", "gone"), "gone（暂不可用）");
  assert.match(source, /v-model="selection\.query"/);
  assert.match(source, /selection\.model && !matchingEntries\(key, selection\.query\)\.some/, "filtering must retain the selected value");
  assert.match(source, /没有匹配的模型/);
});

test("delivery audit uses inline + backup model UI capped at 2 rows while mapping row 2 to audit_backup without activating legacy audit[1]", () => {
  assert(!source.includes("交付审计备用模型"), "delivery audit backup must not render as a separate card");
  const start = source.indexOf("function asRow("), end = source.indexOf("const entries =", start);
  assert(start >= 0 && end > start);
  const choices = { value: { audit: [] as Array<{ model: string }> } };
  const { buildAuditChoices, auditSceneModels } = vm.runInNewContext(
    source.slice(start, end) + "\n({ buildAuditChoices, auditSceneModels })",
    { choices },
  );
  // Legacy extra entries in scenes.audit[1..] are ignored; only explicit audit_backup populates row 2.
  assert.deepEqual(Array.from(buildAuditChoices({ audit: ["a/primary", "a/legacy-unused"] }), (r: any) => r.model), ["a/primary"]);
  assert.deepEqual(
    Array.from(buildAuditChoices({ audit: ["a/primary"], audit_backup: ["b/backup"] }), (r: any) => r.model),
    ["a/primary", "b/backup"],
  );
  // Empty primary (auto-fallback to lightweight[0]) with explicit audit_backup preserves row positions.
  const fallbackWithBackup = Array.from(buildAuditChoices({ audit: [], audit_backup: ["b/backup"] }), (r: any) => ({ model: r.model }));
  assert.deepEqual(fallbackWithBackup, [{ model: "" }, { model: "b/backup" }]);
  choices.value.audit = fallbackWithBackup;
  assert.deepEqual(JSON.parse(JSON.stringify(auditSceneModels())), { audit: [], audit_backup: ["b/backup"] });

  choices.value.audit = [{ model: "a/primary" }, { model: "b/backup" }];
  assert.deepEqual(JSON.parse(JSON.stringify(auditSceneModels())), { audit: ["a/primary"], audit_backup: ["b/backup"] });
  assert.match(source, /const maxSceneModels = \(key\) => key === "audit" \? 2 : Infinity;/);
  assert.match(source, /v-if="choices\[key\]\.length < maxSceneModels\(key\)"/);
});
