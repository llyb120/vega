// A reference names a location, not an access grant. Validate membership on every read.
import type { Message, Session } from "./store";
import type { Redactor } from "./util";
import { redactMessageForViewer } from "./user-config";

const prefix = "sqlite:message/";
export function archivePath(source: string, seq: number, projected = false) {
  return prefix + (projected ? "view/" : "session/") + encodeURIComponent(source) + "/" + seq;
}

export function parseArchivePath(path: string): { kind: "legacy" | "session" | "view"; source?: string; seq: number } | undefined {
  const match = /^sqlite:message\/(?:(session|view)\/([A-Za-z0-9_-]{1,128})\/)?(\d+)$/.exec(path);
  if (!match) return;
  const seq = Number(match[3]);
  if (!Number.isSafeInteger(seq) || seq < 1) return;
  return { kind: match[1] === "session" ? "session" : match[1] === "view" ? "view" : "legacy", source: match[2], seq };
}

// Phase creation inherits these audience fields. If a task is shared/reassigned later,
// a stable ID must not keep a grant that its current audience no longer has.
export function inArchiveScope(caller: Session, source: Session) {
  const root = caller.phaseParent || caller.id;
  return caller.ownerId === source.ownerId && caller.employeeId === source.employeeId &&
    caller.taskId === source.taskId && caller.groupId === source.groupId && caller.taskGroupId === source.taskGroupId &&
    (caller.readerIds || []).every(id => id === source.ownerId || source.readerIds?.includes(id)) &&
    (source.id === root || (source.phaseParent === root && !!source.phaseRole));
}

export function visibleArchiveRow(m: Readonly<Message>) {
  return ["user", "assistant", "tool"].includes(m.role) && m.runtime !== "dynamic" && !m.privateResultRef &&
    !m.skillReplayHash && !(m.role === "tool" && m.name === "vault_get");
}

// An archive is historical *content*. Do not forward private runtime/provider fields,
// embedded tool grants, binary attachment handles or raw credential arguments.
export function archiveContent(m: Readonly<Message>, viewerIsAdmin: boolean, ownerId?: string, redactors: (Redactor | undefined)[] = [], localFiles = false) {
  if (!visibleArchiveRow(m)) return;
  const safe = redactMessageForViewer(m, viewerIsAdmin, { ownerId, viewerId: ownerId });
  const view: Message = {
    seq: safe.seq, role: safe.role,
    ...(safe.name && { name: safe.name }), ...(safe.text !== undefined && { text: safe.text }),
    ...(localFiles && safe.files?.length && { files: safe.files }),
    ...(localFiles && safe.images?.length && { images: safe.images.map(({data, ...ref}) => ref) }),
    ...(safe.model && { model: safe.model }), ...(safe.error && { error: true }),
    ...(safe.calls?.length && { calls: safe.calls.map(c => ({ id: c.id, name: c.name,
      arguments: c.name.startsWith("vault_") ? {} : c.arguments })) }),
  };
  return [...new Set(redactors)].reduce<Message>((result, r) => r ? r.value(result) : result, view);
}
