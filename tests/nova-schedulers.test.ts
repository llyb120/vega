import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

for (const scheduler of ["stale-off", "default"]) {
  test("Nova text handoff with optional repo/branch and group support with scheduler settings " + scheduler, { timeout: 70000 }, async () => {
    const child = spawn(process.execPath, ["--import", "tsx", "tests/nova-fixture.ts"], {
      env: { ...process.env, VEGA_NOVA_FIXTURE_SCHEDULER: scheduler },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const exited = once(child, "exit");
    let diagnostics = "";
    child.stderr.on("data", (d) => {
      diagnostics = (diagnostics + d).slice(-2000);
    });
    const cli = new Client({ name: "Nova integration", version: "1" });
    try {
      const stream = createInterface({ input: child.stdout });
      const line = await Promise.race([
        once(stream, "line").then((r) => r[0]),
        exited.then(() => {
          throw Error("Fixture exited " + diagnostics);
        }),
      ]);
      const h = JSON.parse(line);
      await cli.connect(
        new StreamableHTTPClientTransport(new URL(h.url), {
          requestInit: { headers: { Authorization: "Bearer " + h.token } },
        }),
      );
      const call = async (name: string, args: Record<string, string>) => {
        const r = await cli.callTool({ name, arguments: args });
        const value = (r.content as any[])[0].text;
        assert(!r.isError, value + " " + diagnostics);
        return JSON.parse(value);
      };

      assert.equal((await cli.listTools()).tools.length, 8);
      const destinations = await call("nova_tasks", { mode: "destinations" });
      assert.equal(destinations.targets.find((t: any) => t.id === h.target).canVerify, true);
      assert.equal(destinations.targets.find((t: any) => t.id === h.noGitTarget).canVerify, true);
      assert.equal(destinations.targets.find((t: any) => t.id === h.groupId).canVerify, true);

      // Bot with optional repo & branch (partial with caveats + chat rollover).
      for (const mode of ["passed", "partial"] as const) {
        const requestId = "nova-text-" + scheduler + "-" + mode;
        const accepted = await call("nova_verify", {
          target: mode === "passed" ? h.noGitTarget : h.target,
          requestId,
          stage: "fixture",
          ...(mode === "partial" ? { repo: h.repo, branch: "main" } : {}),
          criteria: mode === "partial" ? "核对 sample.txt 并检查 Android" : "普通任务：总结发布说明",
        });
        let result = accepted;
        for (let n = 0; n < 200 && result.verdict === "pending"; n++) {
          await new Promise((r) => setTimeout(r, 100));
          result = await call("nova_result", {
            target: mode === "passed" ? h.noGitTarget : h.target,
            taskId: accepted.taskId,
            requestId,
          });
        }
        assert.equal(result.verdict, mode, JSON.stringify({ result, diagnostics }));
        assert.equal(createHash("sha256").update(result.log.text).digest("hex"), result.log.sha256);
        if (mode === "partial") {
          assert.equal(result.repo, h.repo);
          assert.equal(result.branch, "main");
          assert(result.unverified.some((s: string) => s.includes("Android")));
        }
      }

      // Group-only connection sends directly to group chat and receives reply.
      const groupOnly = new Client({ name: "Group-only Nova", version: "1" });
      await groupOnly.connect(
        new StreamableHTTPClientTransport(new URL(h.groupUrl), {
          requestInit: { headers: { Authorization: "Bearer " + h.groupToken } },
        }),
      );
      try {
        const grouped = async (name: string, args: Record<string, string>) => {
          const r = await groupOnly.callTool({ name, arguments: args });
          const text = (r.content as any[])[0].text;
          assert(!r.isError, text + " " + diagnostics);
          return JSON.parse(text);
        };
        const deniedPrivate = await groupOnly.callTool({ name: "nova_tasks", arguments: { target: h.target } });
        assert.equal(deniedPrivate.isError, true, "group authority does not grant direct MCP access to member Bot");
        const id = "real-nova-group-" + scheduler;
        const accepted = await grouped("nova_verify", {
          target: h.groupId,
          requestId: id,
          stage: "fixture-group",
          repo: h.repo,
          branch: "main",
          criteria: "在群里核对接口改动",
        });
        const retry = await grouped("nova_verify", {
          target: h.groupId,
          requestId: id,
          stage: "fixture-group",
          repo: h.repo,
          branch: "main",
          criteria: "在群里核对接口改动",
        });
        assert.equal(retry.taskId, accepted.taskId);
        let terminal = accepted;
        for (let i = 0; i < 200 && terminal.verdict === "pending"; i++) {
          await new Promise((r) => setTimeout(r, 65));
          terminal = await grouped("nova_result", { target: h.groupId, requestId: id });
        }
        assert.equal(terminal.verdict, "passed", JSON.stringify({ terminal, diagnostics }));
        assert.match(terminal.conclusion, /群聊已收到/);
      } finally {
        await groupOnly.close();
      }

      // Preview & take work for both Git Bot task (auto-detects repo & branch) and No-Git Bot task.
      const gitPreview = await call("nova_preview", { target: h.target, taskId: h.taskId });
      assert.equal(gitPreview.repo, h.repo);
      assert.equal(gitPreview.branch, "main");
      assert(!("patch" in gitPreview));
      const gitTaken = await call("nova_take", { target: h.target, taskId: h.taskId, requestId: "take-git-" + scheduler });
      assert.equal(gitTaken.taken, true);
      assert.deepEqual(await call("nova_take", { target: h.target, taskId: h.taskId, requestId: "take-git-" + scheduler }), gitTaken);

      const plainPreview = await call("nova_preview", { target: h.noGitTarget, taskId: h.noGitTaskId });
      assert.equal(plainPreview.repo, undefined);
      assert.equal(plainPreview.conclusion, "竞品调研已完成");
      const plainTaken = await call("nova_take", { target: h.noGitTarget, taskId: h.noGitTaskId, requestId: "take-plain-" + scheduler });
      assert.equal(plainTaken.taken, true);
    } finally {
      await cli.close();
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      await exited;
      clearTimeout(timer);
    }
  });
}
