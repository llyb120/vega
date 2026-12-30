import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { proveGoDependencies } from "../server/core/polaris-go";
import type { PolarisDependencyRequest } from "../server/core/polaris-dependency-contract";

const mod = "module synthetic.local/repo\n\ngo 1.23\n";
const entry = "package svc\n\nimport helper \"synthetic.local/repo/helper\"\n\nfunc Entry() int {\n    return helper.Resolve()\n}\n";
const implementation = "package internalname\n\nfunc Resolve() int {\n    return 1729\n}\n";
async function fixture(t: TestContext, files: Record<string, string>, file: string, opts: Partial<PolarisDependencyRequest> & { deny?: string[] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "vega-go-proof-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, source] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), source);
  }
  const seed = { file, text: await readFile(join(root, file), "utf8") };
  const reads: string[] = [], allowed = new Set(Object.keys(files));
  let bytes = 0, inflight = 0, peak = 0;
  const request: PolarisDependencyRequest = {
    task: "explain actual Go call",
    seed, ranges: [[1, seed.text.split("\n").length]],
    catalog: Object.keys(files), catalogComplete: true,
    maxFiles: 12, maxSourceBytes: 65536, maxTargets: 6,
    read: async path => {
      assert(allowed.has(path), "no read outside admitted physical fixture: " + path);
      assert(!reads.includes(path), "repeat source read: " + path);
      reads.push(path);
      if (opts.deny?.includes(path)) return null;
      inflight++; peak = Math.max(peak, inflight);
      try {
        const text = await readFile(join(root, path), "utf8");
        bytes += Buffer.byteLength(text); return text;
      } finally { inflight--; }
    },
    ...opts,
  };
  const result = await proveGoDependencies(request);
  assert(reads.length <= request.maxFiles);
  const bodies = [];
  for (const target of result.targets) {
    assert(allowed.has(target.file));
    const source = await readFile(join(root, target.file), "utf8");
    bodies.push(source.split(/\r?\n/).slice(target.start - 1, target.end).join("\n"));
  }
  return { result, reads, bytes, peak, bodies };
}
const helperFiles = {
  "go.mod": mod,
  "svc/entry.go": entry,
  "helper/impl.go": implementation,
  "helper/impl_test.go": "package helper_test\nfunc Resolve() int { return 9998 }\n",
  "nothelper/impl.go": "package unrelated\nfunc Resolve() int { return 9999 }\n",
};
test("Go exact local-module alias resolves the real differently named package, never basename decoys", async t => {
  const got = await fixture(t, helperFiles, "svc/entry.go");
  assert.deepEqual(got.result.targets, [{ file: "helper/impl.go", start: 3, end: 5 }]);
  assert.deepEqual(got.bodies, ["func Resolve() int {\n    return 1729\n}"]);
  assert(got.result.suppressLocalNames.includes("Resolve"));
  assert.deepEqual(got.reads.sort(), ["go.mod", "helper/impl.go"]);
  assert.equal(got.bytes, Buffer.byteLength(mod + implementation));
  console.log("GO_ALIAS", got.result.targets, "reads", got.reads, "bytes", got.bytes);
});
test("Go default import requires exact declared package and module path", async t => {
  const files = { ...helperFiles,
    "svc/entry.go": entry.replace('import helper "', 'import "'),
    "helper/impl.go": implementation.replace("internalname", "helper"),
  };
  const positive = await fixture(t, files, "svc/entry.go");
  assert.equal(positive.result.targets[0]?.file, "helper/impl.go");
  const wrong = await fixture(t, { ...files, "helper/impl.go": implementation }, "svc/entry.go");
  assert.deepEqual(wrong.result.targets, []);
  assert(wrong.result.suppressLocalNames.includes("Resolve"));
});
test("Go same-package direct call: exact body, selected ranges, one-hop, different package/dir ignored", async t => {
  const files = {
    "pkg/entry.go": "package pkg\nfunc Entry() int {\n    return First() + Second()\n}\nfunc Other() int {\n    return Unselected()\n}\n",
    "pkg/first.go": "package pkg\nfunc First() int {\n    return Third()\n}\n",
    "pkg/second.go": "package pkg\nfunc Second() int { return 73 }\nfunc Third() int { return 91 }\nfunc Unselected() int { return 82 }\n",
    "unrelated/first.go": "package unrelated\nfunc First() int {return 9999}\n",
  };
  const got = await fixture(t, files, "pkg/entry.go", { ranges: [[3, 3]] });
  assert.deepEqual(got.result.targets, [
    { file: "pkg/first.go", start: 2, end: 4 },
    { file: "pkg/second.go", start: 2, end: 2 },
  ]);
  assert(!got.bodies.some(x => /91|82|9999/.test(x)));
  assert.deepEqual(got.reads.sort(), ["pkg/first.go", "pkg/second.go"]);
  assert.equal(got.peak, 2);
  console.log("GO_ONE_HOP", got.result.targets, "reads", got.reads, "parallel", got.peak);
});
test("Go exact same-file free helper preserves existing ordinary call without fetching seed", async t => {
  const got = await fixture(t, { "main.go": "package main\nfunc Entry() int {\n return Helper()\n}\nfunc Helper() int {\n return 7\n}\n" }, "main.go", { ranges: [[3, 3]] });
  assert.deepEqual(got.result.targets, [{ file: "main.go", start: 5, end: 7 }]);
  assert.deepEqual(got.reads, []);
  assert(got.result.suppressLocalNames.includes("Helper"));
});
test("Go explicit GOOS/GOARCH/CGO selects only correct filename/build expression target", async t => {
  const files = {
    "main.go": "package main\nfunc Entry() int { return Resolve() }\n",
    "resolve_linux_amd64.go": "//go:build linux && amd64 && !cgo\n\npackage main\nfunc Resolve() int { return 1729 }\n",
    "resolve_linux_arm64.go": "package main\nfunc Resolve() int { return 9998 }\n",
    "resolve_windows_amd64.go": "package main\nfunc Resolve() int { return 9999 }\n",
    "resolve_test.go": "package main_test\nfunc Resolve() int { return 8888 }\n",
  };
  const linux = await fixture(t, files, "main.go", { task: "GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build" });
  assert.deepEqual(linux.result.targets, [{ file: "resolve_linux_amd64.go", start: 4, end: 4 }]);
  assert.deepEqual(linux.reads, ["resolve_linux_amd64.go"]);
  const win = await fixture(t, files, "main.go", { task: "GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build" });
  assert.deepEqual(win.result.targets, [{ file: "resolve_windows_amd64.go", start: 2, end: 2 }]);
  assert.deepEqual(win.reads, ["resolve_windows_amd64.go"]);
  for (const task of ["explain", "GOOS=linux", "GOOS=linux GOARCH=amd64", "GOOS=windows GOARCH=amd64 GOOS=linux", "GOOS=linux -tags enterprise", "GOOS=\x24TARGET", "GOOS=darwin GOARCH=arm64"]) {
    const unknown = await fixture(t, files, "main.go", { task });
    assert.deepEqual(unknown.result.targets, [], task);
    assert(unknown.result.suppressLocalNames.includes("Resolve"));
  }
});
test("Go unknown/custom/legacy constraints and C import never choose a merely unique platform path", async t => {
  const main = "package main\nfunc Entry() int { return Resolve() }\n";
  for (const text of [
    "//go:build linux || windows\n\npackage main\nfunc Resolve() int { return 1 }\n",
    "//go:build company\n\npackage main\nfunc Resolve() int { return 1 }\n",
    "// +build linux\n\npackage main\nfunc Resolve() int { return 1 }\n",
    "//go:build linux\npackage main\nfunc Resolve() int { return 1 }\n",
    "package main\nimport \"C\"\nfunc Resolve() int { return 1 }\n",
  ]) {
    const got = await fixture(t, { "main.go": main, "impl.go": text }, "main.go", { task: "GOOS=linux GOARCH=amd64" });
    assert.deepEqual(got.result.targets, []);
  }
});
test("Go target-independent import refuses ambiguous build variant and inactive source", async t => {
  const got = await fixture(t, { ...helperFiles, "helper/impl_linux.go": "package internalname\nfunc Resolve() int { return 9999 }\n" }, "svc/entry.go");
  assert.deepEqual(got.result.targets, []);
  const importedKnown = await fixture(t, { ...helperFiles, "helper/impl_linux.go": "package internalname\nfunc Resolve() int { return 9999 }\n" }, "svc/entry.go", { task: "GOOS=windows GOARCH=amd64" });
  assert.deepEqual(importedKnown.result.targets, [], "imported body must be target-neutral");
  const inactive = await fixture(t, { "entry_windows.go": "package pkg\nfunc Entry() int { return Resolve() }\n", "impl.go": "package pkg\nfunc Resolve() int { return 1 }\n" }, "entry_windows.go", { task: "GOOS=linux" });
  assert.deepEqual(inactive.result.targets, []);
  assert.deepEqual(inactive.reads, []);
});
test("Go external, vendor, nested module, workfile, replace and unsafe catalog do not expand reads", async t => {
  const external = await fixture(t, { ...helperFiles, "svc/entry.go": entry.replace("synthetic.local/repo/helper", "external.example/foreign/helper") }, "svc/entry.go");
  assert.deepEqual(external.result.targets, []);
  assert.deepEqual(external.reads, ["go.mod"]);
  const standard = await fixture(t, { ...helperFiles, "svc/entry.go": entry.replace("synthetic.local/repo/helper", "fmt") }, "svc/entry.go");
  assert.deepEqual(standard.result.targets, []); assert.deepEqual(standard.reads, []);
  const moduleBoundaries: Record<string, string>[] = [
    { "helper/go.mod": "module unrelated\n" },
    { "go.work": "go 1.23\nuse ./external\n" },
    { "go.mod": mod + "\nreplace external.example/x => ../outside\n" },
  ];
  for (const extra of moduleBoundaries) {
    const got = await fixture(t, { ...helperFiles, ...extra }, "svc/entry.go");
    assert.deepEqual(got.result.targets, []);
    assert(!got.reads.some(x => x.endsWith("impl.go") || x === "go.work"));
  }
  const vendor = await fixture(t, { ...helperFiles, "svc/entry.go": entry.replace("synthetic.local/repo/helper", "synthetic.local/repo/vendor/helper") }, "svc/entry.go", {
    catalog: [...Object.keys(helperFiles), "vendor/helper/impl.go", "../outside.go", "/outside.go", "helper/../secrets.go"],
  });
  assert.deepEqual(vendor.result.targets, []);
  assert(!vendor.reads.some(x => x.includes("outside") || x.includes("vendor")));
});
test("Go narrow range sees earlier local bindings, parameter, method selector and dot import", async t => {
  const shadowed = "package svc\nimport helper \"synthetic.local/repo/helper\"\nfunc UseImport() int { return helper.Resolve() }\nfunc Entry(helper interface{ Resolve() int }) int {\n return helper.Resolve()\n}\n";
  const local = await fixture(t, { ...helperFiles, "svc/entry.go": shadowed }, "svc/entry.go", { ranges: [[5, 5]] });
  assert.deepEqual(local.result.targets, []);
  assert.deepEqual(local.reads, []);
  assert(local.result.suppressLocalNames.includes("Resolve"));
  const short = await fixture(t, { "main.go": "package main\nfunc Entry() int {\n Resolve := func() int { return 2 }\n return Resolve()\n}\nfunc Resolve() int { return 1 }\n" }, "main.go", { ranges: [[4,4]] });
  assert.deepEqual(short.result.targets, []); assert(short.result.suppressLocalNames.includes("Resolve"));
  const selector = await fixture(t, { "main.go": "package main\nfunc Entry(x X) int { return x.Resolve() }\ntype X struct{}\nfunc (x X) Resolve() int { return 2 }\nfunc Resolve() int { return 9999 }\n" }, "main.go", { ranges: [[2,2]] });
  assert.deepEqual(selector.result.targets, []);
  assert(selector.result.suppressLocalNames.includes("Resolve"));
  const dot = await fixture(t, { "main.go":"package main\nimport . \"external.example/helpers\"\nfunc Entry() int {return Resolve()}\n", "other.go":"package main\nfunc Resolve() int {return 1}\n" }, "main.go");
  assert.deepEqual(dot.result.targets, []); assert.deepEqual(dot.reads, []);
});
test("Go comments/raw strings, ambiguous definitions and denied package evidence do not hallucinate helpers", async t => {
  const comments = await fixture(t, { "main.go": "package main\nfunc Entry() string {\n // Helper()\n return \x60Helper() { } \x60\n}\nfunc Helper() int {return 1}\n" }, "main.go", { ranges: [[3,4]] });
  assert.deepEqual(comments.result.targets, []);
  assert(comments.result.suppressLocalNames.includes("Helper"));
  const dupe = await fixture(t, { ...helperFiles, "helper/duplicate.go":"package internalname\nfunc Resolve() int {return 99}\n" }, "svc/entry.go");
  assert.deepEqual(dupe.result.targets, []);
  const denied = await fixture(t, { ...helperFiles, "helper/unknown.go":"package internalname\nfunc Resolve() int {return 99}\n" }, "svc/entry.go", { deny: ["helper/unknown.go"] });
  assert.deepEqual(denied.result.targets, []);
  assert(denied.reads.includes("helper/unknown.go"));
});
test("Go incomplete catalog or capped file/target budgets never invent uniqueness", async t => {
  const incomplete = await fixture(t, helperFiles, "svc/entry.go", { catalogComplete: false });
  assert.deepEqual(incomplete.result.targets, []); assert.deepEqual(incomplete.reads, []);
  const count = await fixture(t, helperFiles, "svc/entry.go", { maxFiles: 1 });
  assert.deepEqual(count.result.targets, []); assert.deepEqual(count.reads, ["go.mod"]);
  const none = await fixture(t, helperFiles, "svc/entry.go", { maxTargets: 0 });
  assert.deepEqual(none.result.targets, []); assert.deepEqual(none.reads, []);
  const output = await fixture(t, { "main.go": "package main\nfunc Entry() int {return Helper()}\nfunc Helper() int {return 723456789}\n" }, "main.go", { ranges: [[2,2]], maxSourceBytes: 10 });
  assert.deepEqual(output.result.targets, []); assert.deepEqual(output.reads, []);
});
