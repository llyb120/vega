import { createHash } from "node:crypto";
import { STICKER_KINDS, type StickerKind } from "../../shared/employee-stickers";

// A turn identifier, not a credential. Never inferred from model/user supplied text.
export function stickerTurnKey(session: string, actor: string, seq: number) {
  return createHash("sha256").update(JSON.stringify([session, actor, seq])).digest("hex").slice(0, 10);
}
export function stickerTurnHint(key: string, standalone = false) {
  return `[仅限本轮普通私聊·可选分段与贴纸] 先正常回答：日常短闲聊若分两三句连发更像真人节奏，可在相邻两句之间另起独立一行写 [[bubble:${key}]]（最多分成三段，单句自然时不必拆；工作回复、技术排障、代码块、列表、长文说明或交付内容严禁拆段）。同时可像朋友一样按语境、性格和心情酌情附图；文字足够就不发，直接索要时也可选。选项：thanks致谢、cheer庆祝（包括真正完成的任务）、laugh共笑、cozy安心、hello问候、ok收到、think思索、surprise惊讶、confused疑惑、sorry轻松致歉、sweat尴尬冒汗、cry玩笑式委屈、angry对事气鼓鼓（绝不对用户）、proud小得意、shy害羞、hug抱抱、comfort温柔安慰、tired困倦、goodbye道别、busy忙碌。只选符合当前语境的动作，不假装情绪或已完成工作。要发贴纸就在整条回复最后另起一行写 [[rx:${key}:cheer]]（cheer换成所选英文类型），只写一个贴纸标记。${standalone ? "根据本轮完整语境判断：若一张贴纸就是对整条消息的完整回应，可以只写这一行，不必补正文。对方需要事实、解释、行动或交付时，须实际回答或调用相应工具，不能用贴纸代替。" : "必须保留回复正文，贴纸不能代替回答。"}不要为派单、进度、出错、纠正、严肃倾诉或讨论标记本身拆段或发贴纸。`;
}

const rxPrefix = "[[rx:";
const bubblePrefix = "[[bubble:";
const completeRx = /^\[\[rx:([a-f0-9]{10}):([a-z]+)\]\]$/;
const completeBubble = /^\[\[bubble:([a-f0-9]{10})\]\]$/;
const MAX_BUBBLES = 3;
const MAX_BUBBLE_SEGMENT_CHARS = 160;
const MAX_BUBBLE_TOTAL_CHARS = 300;

function isControlPrefix(probe: string): boolean {
  return rxPrefix.startsWith(probe) || bubblePrefix.startsWith(probe);
}

function isControlOpener(probe: string): boolean {
  return probe === rxPrefix || probe === bubblePrefix;
}

export function validBubbleSegments(parts: readonly string[]): string[] | undefined {
  if (parts.length < 2 || parts.length > MAX_BUBBLES) return undefined;
  const trimmed = parts.map((p) => p.trim());
  let total = 0;
  for (const seg of trimmed) {
    if (!seg || seg.length > MAX_BUBBLE_SEGMENT_CHARS) return undefined;
    // Never split code fences, headings, tables or ordered/unordered lists across casual bubbles.
    if (/(?:^|\n) {0,3}(?:`{3,}|~{3,}|#{1,6}\s|\|.+\||[-*+]\s+\S|\d{1,3}[.)]\s+\S)/m.test(seg)) return undefined;
    total += seg.length;
  }
  return total <= MAX_BUBBLE_TOTAL_CHARS ? trimmed : undefined;
}

// One streaming projection for live deltas AND canonical final text. Holds only a
// possible introducer, bounded control frame and one line separator; never a whole reply.
export class StickerProjection {
  private probe = "";
  private frame = "";
  private frameProtected = false;
  private closeBracket = false;
  private rxFrames = 0;
  private bubbleFrames = 0;
  private candidate?: StickerKind;
  private pendingBubble = false;
  private bubbleInvalid = false;
  private segments: string[] = [];
  private currentSegment = "";
  private skipSegmentNl = false;
  private anchored = false;
  private col = 0;
  private linePrefix = "";
  private fenced = "";
  private quote = false;
  private tickRun = 0;
  private openTicks = 0;
  private lineBlank = true;
  private previousNl = "";
  private cr = false;
  private body = false;
  private suppressedLine = false;
  constructor(private readonly key?: string, private readonly standalone = false) {}

  private isBubbleProtected(): boolean {
    return Boolean(
      this.fenced ||
      this.quote ||
      /^ {0,3}>/.test(this.linePrefix) ||
      /^ {4,}|\t/.test(this.linePrefix) ||
      this.openTicks > 0,
    );
  }

  private appendSegment(nl: string, text: string) {
    if (this.skipSegmentNl) {
      this.skipSegmentNl = false;
      this.currentSegment += text;
    } else {
      this.currentSegment += nl + text;
    }
  }

  push(text: string): string {
    let out = "";
    const plain = (s: string) => {
      if (!s) return;
      const nl = this.previousNl;
      out += nl + s;
      this.appendSegment(nl, s);
      this.previousNl = "";
      if (/\S/u.test(s)) this.body = true;
    };
    const newline = (nl: string) => {
      if (this.frame) {
        const released = this.closeFrame(false);
        if (released) {
          plain(released);
          this.suppressedLine = false;
        }
      }
      if (this.probe) { plain(this.probe); this.probe = ""; }
      if (this.pendingBubble) {
        this.segments.push(this.currentSegment);
        this.currentSegment = "";
        this.pendingBubble = false;
        this.skipSegmentNl = true;
      }
      // A reserved standalone line owns its preceding separator; keep surrounding prose.
      if (!this.suppressedLine) {
        out += this.previousNl;
        if (this.previousNl) this.appendSegment(this.previousNl, "");
      }
      this.previousNl = nl;
      const fence = /^ {0,3}(`{3,}|~{3,})/.exec(this.linePrefix)?.[1];
      if (fence) {
        if (!this.fenced) this.fenced = fence;
        else if (fence[0] === this.fenced[0] && fence.length >= this.fenced.length &&
                 !this.linePrefix.slice(this.linePrefix.indexOf(fence) + fence.length).trim() &&
                 this.col <= this.linePrefix.length) this.fenced = "";
      }
      this.quote = !this.lineBlank && (this.quote || /^ {0,3}>/.test(this.linePrefix));
      this.tickRun = 0;
      this.openTicks = 0;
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
      if (this.pendingBubble) {
        // Trailing characters on the same line invalidate a standalone bubble divider.
        this.pendingBubble = false;
        this.bubbleInvalid = true;
      }
      if (ch === "`") {
        if (!this.fenced) this.tickRun++;
      } else if (this.tickRun > 0) {
        if (!(this.openTicks === 0 && this.tickRun >= 3 && /^ {0,3}`+$/.test(this.linePrefix))) {
          if (this.openTicks === 0) this.openTicks = this.tickRun;
          else if (this.openTicks === this.tickRun) this.openTicks = 0;
        }
        this.tickRun = 0;
      }
      if (this.linePrefix.length < 80) this.linePrefix += ch;
      if (!/\s/u.test(ch)) this.lineBlank = false;
      this.col++;
      if (this.frame) {
        // A malformed introducer must not eat the rest of a sentence/line. Suppress only
        // the bounded protocol alphabet; release the first non-protocol character immediately.
        if (this.frame.length >= 64 || !/^[a-zA-Z0-9_:\]\-]$/.test(ch)) {
          const released = this.closeFrame(false);
          if (released) plain(released);
          plain(ch);
          this.suppressedLine = false;
        } else {
          this.frame += ch;
          if (this.closeBracket && ch === "]") {
            const released = this.closeFrame(true);
            if (released) {
              plain(released);
              this.suppressedLine = false;
            }
          } else {
            this.closeBracket = ch === "]";
          }
        }
        continue;
      }
      this.probe += ch;
      // A suffix may begin another opener, e.g. "[[[rx:…" or "[[[bubble:…".
      while (this.probe && !isControlPrefix(this.probe)) {
        plain(this.probe[0]);
        this.probe = this.probe.slice(1);
      }
      if (isControlOpener(this.probe)) {
        const openerLen = this.probe.length;
        const isRx = this.probe === rxPrefix;
        const protectedBubble = !isRx && this.isBubbleProtected();
        if (isRx) this.rxFrames++;
        else if (!protectedBubble) this.bubbleFrames++;
        this.frame = this.probe;
        this.frameProtected = protectedBubble;
        this.probe = "";
        this.anchored = this.col === openerLen && !this.fenced && !this.quote && !protectedBubble;
        this.suppressedLine = this.col === openerLen;
        this.closeBracket = false;
      }
    }
    return out;
  }

  private closeFrame(closed: boolean): string {
    const raw = this.frame;
    const wasProtected = this.frameProtected;
    this.frame = "";
    this.frameProtected = false;
    this.closeBracket = false;
    if (raw.startsWith(rxPrefix)) {
      const match = closed && this.anchored && this.rxFrames === 1 && completeRx.exec(raw);
      if (match && match[1] === this.key && (this.body || (this.standalone && !this.bubbleFrames))) {
        this.candidate = STICKER_KINDS.find(k => k === match[2]);
      }
      return "";
    }
    if (raw.startsWith(bubblePrefix)) {
      if (wasProtected) {
        this.bubbleInvalid = true;
        const match = closed && completeBubble.exec(raw);
        if (this.key && match && match[1] === this.key) return "";
        return raw;
      }
      const match = closed && this.anchored && completeBubble.exec(raw);
      if (match && match[1] === this.key && this.body && !this.bubbleInvalid && this.bubbleFrames < MAX_BUBBLES) {
        this.pendingBubble = true;
      } else {
        this.bubbleInvalid = true;
      }
    }
    return "";
  }

  finish(): { tail: string; kind?: StickerKind; bubbles?: string[] } {
    // A raw final CR has the same separator semantics as CRLF, but preserve it literally.
    const wasCr = this.cr;
    const before = wasCr ? this.push("\n") : "";
    if (wasCr && this.previousNl === "\r\n") this.previousNl = "\r";
    let flushedFrame = "";
    if (this.frame) {
      const released = this.closeFrame(false);
      if (released) {
        flushedFrame = this.previousNl + released;
        this.appendSegment(this.previousNl, released);
        this.previousNl = "";
        this.suppressedLine = false;
      }
    }
    // Genuine partial reserved prefixes are not displayed, but ordinary "[" / "[[" and
    // protected code/quote bubble prefixes survive verbatim.
    const protectedPartialBubble = !rxPrefix.startsWith(this.probe) && this.isBubbleProtected();
    const partial = this.probe.length >= 3 && !protectedPartialBubble;
    const trailingNl = (this.suppressedLine || (partial && this.col === this.probe.length) ||
      (this.candidate && !this.col) || (this.pendingBubble && !this.col) ? "" : this.previousNl);
    const trailingProbe = partial ? "" : this.probe;
    const tail = before + flushedFrame + trailingNl + trailingProbe;
    if (trailingNl || trailingProbe) {
      this.appendSegment(trailingNl, trailingProbe);
    }
    let bubbles: string[] | undefined;
    if (this.pendingBubble) {
      // A trailing [[bubble:key]] with no following segment fails closed.
      this.bubbleInvalid = true;
      this.pendingBubble = false;
    }
    if (!this.bubbleInvalid && this.bubbleFrames >= 1 && this.bubbleFrames < MAX_BUBBLES && this.segments.length === this.bubbleFrames) {
      bubbles = validBubbleSegments([...this.segments, this.currentSegment]);
    }
    return {
      tail,
      kind: this.rxFrames === 1 ? this.candidate : undefined,
      ...(bubbles ? { bubbles } : {}),
    };
  }
}

function textHasControlMarker(text: string): boolean {
  return text.includes(rxPrefix) || text.includes(bubblePrefix);
}

// Only inspect public text fields; never try to inspect encrypted or redacted thinking.
// If a signed block exposes protocol metadata, omit the entire block rather than
// altering a signature-bound payload and making the next provider call invalid.
export function opaqueHasStickerText(block: { type?: string; [key: string]: any }): boolean {
  if (block.type === "thinking") return typeof block.thinking === "string" && textHasControlMarker(block.thinking);
  if (block.type !== "reasoning") return false;
  return [block.summary, block.content].some(parts => Array.isArray(parts) &&
    parts.some(item => typeof item?.text === "string" && textHasControlMarker(item.text)));
}
