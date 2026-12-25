import { createHash } from "node:crypto";
import { STICKER_KINDS, type StickerKind } from "../../shared/employee-stickers";

// A turn identifier, not a credential. Never inferred from model/user supplied text.
export function stickerTurnKey(session: string, actor: string, seq: number) {
  return createHash("sha256").update(JSON.stringify([session, actor, seq])).digest("hex").slice(0, 10);
}
export function stickerTurnHint(key: string) {
  return `[仅限本轮普通私聊·可选贴纸] 先正常回答，像朋友一样按语境、性格和心情酌情附图；文字足够就不发，直接索要时也可选。选项：thanks致谢、cheer庆祝（包括真正完成的任务）、laugh共笑、cozy安心、hello问候、ok收到、think思索、surprise惊讶、confused疑惑、sorry轻松致歉、sweat尴尬冒汗、cry玩笑式委屈、angry对事气鼓鼓（绝不对用户）、proud小得意、shy害羞、hug抱抱、comfort温柔安慰、tired困倦、goodbye道别、busy忙碌。只选符合当前语境的动作，不假装情绪或已完成工作。要发就在正文最后另起一行写 [[rx:${key}:cheer]]（cheer换成所选英文类型），只写一个标记。不要为派单、进度、出错、纠正、严肃倾诉或讨论标记本身发贴纸。`;
}

const prefix = "[[rx:";
const complete = /^\[\[rx:([a-f0-9]{10}):([a-z]+)\]\]$/;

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
