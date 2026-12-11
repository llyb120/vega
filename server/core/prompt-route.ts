import { createHash } from "node:crypto";

/** Prefix routing only: isolate tenants, but share four shards across related cold starts. */
export function promptRoute(family: string, owner: string, lineage: string) {
  const hash = (s: string) => createHash("sha256").update(s).digest();
  return `${family}:${hash(owner).toString("hex").slice(0, 16)}:${hash(lineage)[0] % 4}`;
}
