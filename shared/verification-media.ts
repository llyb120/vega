/** Media labels and receipt metadata. Only the host may create a bound asset. */
export type VerificationMedia = {
  sourceUrl: string;
  digest: string;
  size: number;
  frame: string;
  durationSec: number;
  captioned?: boolean;
};

export type VersionVerificationMedia = Pick<VerificationMedia,"sourceUrl" | "digest" | "size"> & {index:number};

export const verificationVideoLabel = (label: string) => /^(?:视频|video)(?:\s*[:：][\s\S]*)?$/i.test(label.trim());
export const verificationVideoDigest = (url: string) =>
  /^\/api\/files\/employees\/[^/?#\s]+\/[^/?#\s]+\/media\/verification-([a-f0-9]{64})\.mp4$/.exec(url)?.[1];

/** Scan precisely the inline Markdown video-marker syntax supported by the
 * renderer. Ignore fenced and inline code, and escaped Markdown markers. */
export function verificationVideoAnchors(body: string): string[] {
  const out: string[] = [];
  let fence = "";
  for (const raw of body.split(/\r?\n/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
    if (mark) {
      if (!fence) fence = mark[1];
      else if (mark[1][0] === fence[0] && mark[1].length >= fence.length) fence = "";
      continue;
    }
    if (fence) continue;
    const line = raw.replace(/(`+)[^`\n]*\1/g, "\0");
    for (const m of line.matchAll(/!\[([^\]\n]*)\]\(\s*(?:<([^>\n]+)>|([^\s()]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g)) {
      let at = m.index!;
      while (at && line[at - 1] === "\\") at--;
      if ((m.index! - at) % 2 || !verificationVideoLabel(m[1])) continue;
      out.push(m[2] || m[3]);
    }
  }
  return out;
}
