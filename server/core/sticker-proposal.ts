import { createHash } from "node:crypto";
import { STICKER_KINDS, type StickerKind } from "../../shared/employee-stickers";

// A turn identifier, not a credential. Never inferred from model/user supplied text.
export function stickerTurnKey(session: string, actor: string, seq: number) {
  return createHash("sha256").update(JSON.stringify([session, actor, seq])).digest("hex").slice(0, 10);
}
export function stickerTurnHint(key: string) {
  return `[仅限本轮普通私聊·可选贴纸] 先正常回答。像朋友一样，遇到值得一起庆祝（包括刚完成的任务）、致谢、一起笑或道晚安的时刻，可以随正文附一张角色贴纸；对方直接想要一张时也可以选，日常事务只回文字。结合性格和心情选合适的一种，和正文里用不用 emoji 无关。要发就另起最后一行原样选一项：[[rx:${key}:cheer]] 庆祝、[[rx:${key}:thanks]] 致谢、[[rx:${key}:laugh]] 共笑、[[rx:${key}:cozy]] 安心。只写选中的标记，不写标签说明。不为派单、进度、出错、纠正、严肃倾诉或讨论标记本身发贴纸。`;
}

const prefix = "[[rx:";
const complete = /^\[\[rx:([a-f0-9]{10}):(cheer|thanks|laugh|cozy)\]\]$/;

// One streaming projection for live deltas AND canonical final text. Holds only a
// possible introducer, bounded control frame and one line separator; never a whole reply.
export class StickerProjection {
  private probe = "";
  private frame = "";
  private closeBracket = false;
  private frames = 0;
  private candidate?: StickerKind;
  private anchored = false;
  private col = 0;
  private linePrefix = "";
  private fenced = "";
  private quote = false;
  private lineBlank = true;
  private previousNl = "";
  private cr = false;
  private body = false;
  private suppressedLine = false;
  constructor(private readonly key?: string) {}

  push(text: string): string {
    let out = "";
    const plain = (s: string) => {
      if (!s) return;
      out += this.previousNl + s;
      this.previousNl = "";
      if (/\S/u.test(s)) this.body = true;
    };
    const newline = (nl: string) => {
      if (this.frame) this.closeFrame(false);
      if (this.probe) { plain(this.probe); this.probe = ""; }
      // A reserved standalone line owns its preceding separator; keep surrounding prose.
      if (!this.suppressedLine) out += this.previousNl;
      this.previousNl = nl;
      const fence = /^ {0,3}(`{3,}|~{3,})/.exec(this.linePrefix)?.[1];
      if (fence) {
        if (!this.fenced) this.fenced = fence;
        else if (fence[0] === this.fenced[0] && fence.length >= this.fenced.length &&
                 !this.linePrefix.slice(this.linePrefix.indexOf(fence) + fence.length).trim() &&
                 this.col <= this.linePrefix.length) this.fenced = "";
      }
      this.quote = !this.lineBlank && (this.quote || /^ {0,3}>/.test(this.linePrefix));
      this.lineBlank = true;
      this.col = 0;
      this.linePrefix = "";
      this.suppressedLine = false;
    };
    for (const ch of text) {
      if (this.cr) {
        this.cr = false;
        newline(ch === "\n" ? "\r\n" : "\r");
        if (ch === "\n") continue;
      }
      if (ch === "\r") { this.cr = true; continue; }
      if (ch === "\n") { newline(ch); continue; }
      if (this.candidate) this.candidate = undefined; // non-terminal; no later frame can rescue it.
      if (this.linePrefix.length < 80) this.linePrefix += ch;
      if (!/\s/u.test(ch)) this.lineBlank = false;
      this.col++;
      if (this.frame) {
        // A malformed introducer must not eat the rest of a sentence/line. Suppress only
        // the bounded protocol alphabet; release the first non-protocol character immediately.
        if (this.frame.length >= 64 || !/^[a-zA-Z0-9_:\]\-]$/.test(ch)) {
          this.closeFrame(false);
          plain(ch);
          this.suppressedLine = false;
        } else {
          this.frame += ch;
          if (this.closeBracket && ch === "]") this.closeFrame(true);
          else this.closeBracket = ch === "]";
        }
        continue;
      }
      this.probe += ch;
      // A suffix may begin another opener, e.g. "[[[rx:…".
      while (this.probe && !prefix.startsWith(this.probe)) {
        plain(this.probe[0]);
        this.probe = this.probe.slice(1);
      }
      if (this.probe === prefix) {
        this.frames++;
        this.frame = this.probe;
        this.probe = "";
        this.anchored = this.col === prefix.length && !this.fenced && !this.quote;
        this.suppressedLine = this.col === prefix.length;
        this.closeBracket = false;
      }
    }
    return out;
  }

  private closeFrame(closed: boolean) {
    const match = closed && this.anchored && this.frames === 1 && complete.exec(this.frame);
    if (match && match[1] === this.key && this.body) {
      this.candidate = STICKER_KINDS.find(k => k === match[2]);
    }
    this.frame = "";
    this.closeBracket = false;
  }

  finish(): { tail: string; kind?: StickerKind } {
    // A raw final CR has the same separator semantics as CRLF, but preserve it literally.
    const wasCr = this.cr;
    const before = wasCr ? this.push("\n") : "";
    if (wasCr && this.previousNl === "\r\n") this.previousNl = "\r";
    // Genuine partial reserved prefixes are not displayed, but ordinary "[" / "[[" survive.
    const partial = this.probe.length >= 3;
    const tail = before + (this.suppressedLine || (partial && this.col === this.probe.length) ||
      (this.candidate && !this.col) ? "" : this.previousNl) + (partial ? "" : this.probe);
    return { tail, kind: this.frames === 1 ? this.candidate : undefined };
  }
}


// Only inspect public text fields; never try to inspect encrypted or redacted thinking.
// If a signed block exposes protocol metadata, omit the entire block rather than
// altering a signature-bound payload and making the next provider call invalid.
export function opaqueHasStickerText(block: { type?: string; [key: string]: any }): boolean {
  if (block.type === "thinking") return typeof block.thinking === "string" && block.thinking.includes("[[rx:");
  if (block.type !== "reasoning") return false;
  return [block.summary, block.content].some(parts => Array.isArray(parts) &&
    parts.some(item => typeof item?.text === "string" && item.text.includes("[[rx:")));
}
