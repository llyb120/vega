import { createHash } from "node:crypto";
import * as filesystem from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { Task } from "./employee";
import type { ExecutionEndpoint } from "./execution-router";
import { CHAIN_TMP_DIR } from "./cloud";
import { assert, type Obj } from "./util";

export const FROM_STEP = {
  type: "object", additionalProperties: false,
  description: "按 indexOnly 返回的版本在当前服务端工作区 .tmp 新建 .md 或 .txt，不传 content。只同步正文，不执行、不发布。",
  properties: {
    taskId: { type: "string", minLength: 1 }, step: { type: "integer", minimum: 1, maximum: 50 },
    version: { type: "string", pattern: "^[a-f0-9]{64}$" },
  }, required: ["taskId", "step", "version"],
};

/** A handle is a version selector, not an access grant. Call only on an
 * already-authorized task, including when resolving a previously issued id. */
export function stepVersions(task: Task, step: number) {
  const outputs: Obj[] = task.stepOutputs || [];
  const entries = outputs.filter(o => o.step === step && typeof o.text === "string" && o.text.length);
  assert(entries.length, "该步骤没有可转存的文本。");
  const variants = entries.map((o, index) => ({
    version: createHash("sha256").update(JSON.stringify([task.id, task.runSeq, task.revision, step,
      index, o.session, o.ref, o.at, o.fingerprint, o.label, o.text, task.artifactReviews])).digest("hex"),
    label: String(o.label || "").slice(0,120),
    bytes: Buffer.byteLength(o.text),
    body: o.text as string,
  }));
  // A step may have several distinct outputs. Never implicitly pick the
  // last one or concatenate unrelated texts without an explicit selection.
  if (variants.length > 1) {
    const body = variants.map(o => o.body).join("\n\n");
    variants.push({version:createHash("sha256").update(JSON.stringify(variants.map(o => o.version))).digest("hex"),
      label:"全部正文（按目录顺序，空行分隔）", bytes:Buffer.byteLength(body), body});
  }
  return variants;
}

// Write through the selected owner's filesystem, never via the server when a worker
// is selected. The ordinary write tool has already checked permission and acquired
// its workspace claim. Do not overwrite even if a caller races a different version.
export async function transferStep(endpoint: ExecutionEndpoint, path: string, load: () => Promise<string>, signal: AbortSignal) {
  assert(!endpoint.agent && endpoint.cwd, "仅支持当前服务端工作区，不跨执行端转存。");
  const dir = join(resolve(endpoint.cwd), CHAIN_TMP_DIR);
  assert(dirname(path) === dir && resolve(path) === path && /^[^./\\:\x00-\x1f][^/\\:\x00-\x1f]*\.(?:md|txt)$/i.test(basename(path)),
    "请选择当前工作区 .tmp 下的普通 .md 或 .txt 文件名。");
  const fs = endpoint.cloud?.fs || filesystem;
  const root = await fs.realpath(endpoint.cwd);
  const body = await load();
  const data = Buffer.from(body);
  assert(data.length <= 8 * 1024 * 1024, "该步骤文本过大，未转存。");
  signal.throwIfAborted();
  await fs.mkdir(dir, { recursive:true, mode:0o700 });
  const folder = await fs.lstat(dir);
  assert(folder.isDirectory() && !folder.isSymbolicLink() && await fs.realpath(dir) === join(root, CHAIN_TMP_DIR),
    "临时目录不属于当前工作区。");
  assert(await load() === body, "步骤版本已变化。");
  signal.throwIfAborted();
  let reused = false;
  try {
    await fs.writeFile(path, data, { flag:"wx", mode:0o600 });
  } catch (e: any) {
    if (e.code !== "EEXIST") throw e;
    const st = await fs.lstat(path);
    assert(st.isFile() && !st.isSymbolicLink() && st.size === data.length &&
      (await fs.readFile(path)).equals(data), "目标已存在且内容不一致，未覆盖。");
    reused = true;
  }
  return { path, bytes:data.length, sha256:createHash("sha256").update(data).digest("hex"), reused };
}
