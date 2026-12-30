import * as fs from "node:fs/promises";
import { readPolarisSource } from "../shared/polaris-source.mjs";
import { encode, decode, MAX_FRAME } from "../shared/cloud-wire.mjs";

// Only this fixed worker is used for filesystem RPC; it is already running with the tenant's UID.
const methods = new Set(["access", "readFile", "readRange", "readPolarisSource", "writeFile", "stat", "lstat", "mkdir", "rm", "realpath", "rename", "unlink", "chmod", "readdir", "cp", "mkdtemp", "readlink", "signal"]);
const MAX_RANGE_BYTES = 32 * 1024 * 1024;
try {
  if (process.platform !== "linux" || process.getuid() < 10001 || process.geteuid() !== process.getuid()) throw Error("User filesystem identity missing");
  process.umask(0o077);
  const parts = []; let size = 0;
  for await (const part of process.stdin) {
    size += part.length;
    if (size > MAX_FRAME) throw Error("Cloud request too large");
    parts.push(part);
  }
  const { method, args } = decode(JSON.parse(Buffer.concat(parts).toString("utf8")));
  if (!methods.has(method) || !Array.isArray(args)) throw Error("Unsupported filesystem operation");
  if (method === "readFile") {
    const st = await fs.stat(args[0]);
    if (!st.isFile() || st.size > 64 * 1024 * 1024) throw Error("Regular file up to 64MiB required");
  }
  let value;
  if (method === "readPolarisSource") {
    value = await readPolarisSource(...args);
  } else if (method === "readRange") {
    const [filePath, offset, length] = args;
    if (typeof filePath !== "string" || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0 || length > MAX_RANGE_BYTES) {
      throw Error("Invalid readRange arguments");
    }
    const st = await fs.stat(filePath);
    if (!st.isFile()) throw Error("Regular file required");
    const avail = Math.max(0, Math.min(length, st.size - offset));
    if (avail === 0) {
      value = Buffer.alloc(0);
    } else {
      const fh = await fs.open(filePath, "r");
      try {
        const buf = Buffer.allocUnsafe(avail);
        let filled = 0;
        while (filled < avail) {
          const { bytesRead } = await fh.read(buf, filled, avail - filled, offset + filled);
          if (!bytesRead) break;
          filled += bytesRead;
        }
        value = filled === avail ? buf : buf.subarray(0, filled);
      } finally {
        await fh.close();
      }
    }
  } else if (method === "signal") {
    if (!Number.isInteger(args[0]) || args[0] === 0 || ![0, "SIGTERM", "SIGKILL"].includes(args[1])) throw Error("Invalid process signal");
    value = process.kill(args[0], args[1]);
  } else value = await fs[method](...args);
  const describe = (entry) => ({ name: entry.name, size: entry.size, mode: entry.mode, uid: entry.uid, gid: entry.gid, mtimeMs: entry.mtimeMs,
    file: entry.isFile(), directory: entry.isDirectory(), symlink: entry.isSymbolicLink() });
  if (method === "stat" || method === "lstat") value = describe(value);
  if (method === "readdir" && args[1]?.withFileTypes) value = value.map(describe);
  process.stdout.write(JSON.stringify({ value: encode(value) }));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error.message, code: error.code }));
  process.exitCode = 1;
}
