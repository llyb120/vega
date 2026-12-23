// These are private review hints, never receipts, public facts or pass decisions.
export type ReviewedClaim = { text: string; refs: string[] };
export const claimLines = (value: string) => value.split(/\n|(?<=[。！？])|(?<=[.!?])\s+/u)
  .map(line => line.trim()).filter(Boolean);

export const CLAIM_GUIDE = "可在 verifiedClaims 中单列已独立核实且与缺口无关的结论，每条 {text,refs}。text 原样复制报告中完整的一句或一行，含标点。refs 只列直接支持该句全部内容的成功回执 cite。不要填写推断、部分核实、存在冲突或有疑问的结论。";

// Never match by shared keywords, edited numbers or an excerpt of a longer
// sentence. Repeated labels (e.g. identical rows under two headings) are ambiguous.
export function reviewedClaims(input: unknown, report: string, allowed: ReadonlySet<string>): ReviewedClaim[] {
  if (!Array.isArray(input) || !input.length || !allowed.size) return [];
  const counts = new Map<string, number>();
  for (const s of claimLines(report)) counts.set(s, (counts.get(s) || 0) + 1);
  const claims: ReviewedClaim[] = [];
  for (const item of input) {
    if (typeof item?.text !== "string" || item.text.length < 4 || item.text.length > 480 ||
        counts.get(item.text) !== 1 || !Array.isArray(item.refs) || !item.refs.length ||
        !item.refs.every((ref: unknown) => typeof ref === "string" && allowed.has(ref))) continue;
    counts.delete(item.text);
    claims.push({ text: item.text, refs: [...new Set<string>(item.refs)] });
  }
  return claims;
}
