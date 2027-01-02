import { posix, win32 } from "node:path";
import type { Call, Session } from "./store";

const noEdges = (c: Call) => c.arguments._after === undefined || Array.isArray(c.arguments._after) && !c.arguments._after.length;
type Inputs = { scope: string; file: string; required: string[] };
export type PlanningReadActivity = { running: () => readonly Call[] | undefined; unreturned: (read: Call) => boolean };
export type PlanningWindow = { scope: string; reads: readonly Call[]; files: string[] };

// Model indicates purpose; only the host can establish which actual calls and
// returned source receipts belong to this frame. No persisted/replayed permits.
export class PlannerReadOverlap {
  private readonly side = new WeakMap<Call, Inputs>();
  private readonly approved = new WeakMap<Call, PlanningWindow>();
  constructor(private root: Session, private activity?: PlanningReadActivity) {}

  private file(c: Call) {
    const a = c.arguments, raw = a?.path;
    if (typeof raw !== "string" || !raw || raw.trim() !== raw || a.cwd !== undefined ||
        (a.target !== undefined && a.target !== (this.root.localAgent ? "client" : "cloud")) ||
        (a.clientId !== undefined && (!this.root.localAgent || !this.root.clientId || a.clientId !== this.root.clientId)) ||
        /[\x00-\x1f]|:\/\/|^(?:sqlite:|[\\/]{2})|(?:^|[\\/])(?:skills|\.\.|\.[^\\/]+|api[\\/](?:blobs|files))(?:[\\/]|$)/i.test(raw)) return;
    const path = this.root.localPlatform === "windows" || /^[A-Z]:[\\/]/i.test(this.root.cwd) ? win32 : posix;
    const rel = path.relative(this.root.cwd, path.resolve(this.root.cwd, raw)).replaceAll("\\", "/");
    if (!rel || /(?:^|\/)AGENTS\.md$/i.test(rel) || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel) || /[:\x00-\x1f]/.test(rel)) return;
    return rel;
  }

  capture(calls: Call[], scope: string, seq?: number) {
    const marked = calls.filter(c => Object.hasOwn(c.arguments, "_planUse"));
    if (!marked.length) return true;
    const valid = this.root.asyncCoordinator && this.root.codingDesignV2 && marked.every(c =>
      c.name === "read" && c.arguments._planUse === "separate_result");
    for (const c of marked) delete c.arguments._planUse; // never goes to an executor
    if (!valid) return false;
    if (!seq || marked.length === calls.length || calls.some(c => c.name !== "read" || !noEdges(c))) return true;
    const files = calls.map(c => this.file(c));
    if (files.some(f => !f) || new Set(files.map(f => f?.toLowerCase())).size !== files.length ||
        new Set(calls.map(c => c.id)).size !== calls.length) return true;
    const required = calls.filter(c => !marked.includes(c)).map(c => seq + ":" + c.id);
    for (const [i,c] of calls.entries()) if (marked.includes(c)) this.side.set(c,{scope, file:files[i]!, required});
    return true;
  }

  // Unknown/compound actions keep the old barrier. This is only a window to
  // ask the planner, never a permit for edits, verification or completion.
  window(scope: string, calls: Call[], receipts?: ReadonlyMap<string,boolean>) {
    const reads = this.activity?.running();
    if (!reads?.length) return;
    const files: string[] = [];
    for (const read of reads) {
      const info = this.side.get(read);
      if (info?.scope !== scope || (receipts && (!info.required.every(ref => receipts.has(ref)) || !info.required.some(ref => receipts.get(ref))))) return;
      files.push(info.file);
    }
    const consult = calls.length === 1 && calls[0].name === "consult" && calls[0].arguments.role === "planner";
    if (!consult && !calls.every(c => {
      const target = this.file(c);
      return (c.name === "edit" || c.name === "write") && noEdges(c) && target &&
        !files.some(f => f.toLowerCase() === target.toLowerCase());
    })) return;
    return {scope, reads, files};
  }
  outstanding(window: PlanningWindow) { return window.reads.some(r => this.activity?.unreturned(r)); }
  approve(call: Call, window: PlanningWindow) { this.approved.set(call,window); }
  approval(call: Call) { return this.approved.get(call); }
  live(window: PlanningWindow) {
    const now = this.activity?.running();
    return !!now && now.length === window.reads.length && now.every(r => window.reads.includes(r));
  }
  canPass(call: Call, read: Call) {
    const w = this.approval(call);
    return !!w && w.reads.includes(read) && this.live(w);
  }
}
