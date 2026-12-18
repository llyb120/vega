/** One policy for the memory panel, search results and automatic prompt selection.
 * Old "corroborated" stats counted mere exposure, so they are not proof of use.
 */
type MemoryAccess = {
  status: string;
  pinned?: boolean;
  source?: string;
  lastVerifiedAt?: number;
  ttl?: number;
  provenance?: { verifiedBy?: string; validatedAt?: number; tainted?: readonly string[] };
  audit?: { verdict?: string };
};

export function isUserVerifiedMemory(m: MemoryAccess) {
  return Boolean(m.pinned || m.lastVerifiedAt != null || m.source === "user" || m.source === "ui" ||
    m.provenance?.verifiedBy === "user" || m.provenance?.verifiedBy === "ui");
}

export function memoryRecallMode(m: MemoryAccess, now = Date.now()) {
  if (m.status !== "active" || (m.ttl != null && now >= m.ttl) ||
      m.audit?.verdict === "quarantined" || m.audit?.verdict === "archived") return "off";
  if (m.pinned) return "pinned";
  if (isUserVerifiedMemory(m)) return "relevant";
  if (m.provenance?.tainted?.length) return "off";
  if (m.provenance?.validatedAt && m.audit?.verdict !== "pending") return "relevant";
  // Older records without an origin remain topic-gated. Generated claims need independent support.
  return m.source === "model" || m.source === "extract" ? "search" : "relevant";
}
