import { receiptNamespaces } from "./delivery-evidence";
import { ReviewDecisionError } from "./review-requests";
import { renderModelText } from "./model-protocol";
import { parseReferenceText, REPAIR_TEXT_FORMAT } from "./review-text";

// Frozen JSON sessions must retain the original model prefix.
export const CITATION_RULE = "所有回执引用数组（含 refs、verifiedRefs 和局部事实）只填本批成功回执的 cite 短编号，如 R1。ref 是核对原文用的来源位置。不要合并多个编号，不引用其他批次的短编号。";
export const CITATION_TEXT_RULE = "所有回执引用数组（含 refs 和局部事实的引用）只填本批成功回执的 cite 短编号，如 R1。ref 是核对原文用的来源位置。不要合并多个编号，不引用其他批次的短编号。";
export const REFERENCE_REPAIR_RULES = "只整理回执编号。每项是一个格式不规范的引用。按原次序逐项提取所有明确引用的 R 编号，保留分组和重复项。含义不明时返回空对象。只返回 JSON，例如 {\"refs\":[[\"R1\",\"R2\"],[\"R3\"]]}。";

export const REFERENCE_REPAIR_TEXT_RULES = "只整理回执编号。每项是一个格式不规范的引用。按原次序逐项提取所有明确引用的 R 编号，保留分组和重复项。\n" + REPAIR_TEXT_FORMAT;

// Short names never enter the evidence ledger. Decode them in the section
// that issued them, then run the usual source, scope and freshness checks.
export class ReviewReferences {
  private aliases = new Map<string, string>();
  private ids = new Map<string, string>();

  constructor(rows: readonly { ref: string; ok?: boolean }[], private sources: ReturnType<typeof receiptNamespaces>, private phaseAliases?: ReadonlyMap<string,string>) {
    rows.forEach(({ ref, ok }, i) => {
      if (ok === false) return;
      const id = "R" + (i + 1);
      this.aliases.set(id, ref);
      this.ids.set(ref, id);
    });
  }

  // Allocate additional IDs after all initial rows, including failed rows.
  include(ref: string, ordinal: number) {
    const existing = this.ids.get(ref);
    if (existing) return existing;
    const id = "R" + ordinal;
    this.aliases.set(id, ref);
    this.ids.set(ref, id);
    return id;
  }

  label<T extends { ref: string }>(rows: T[]) {
    return rows.map(row => {
      const cite = this.ids.get(row.ref);
      return cite ? { ...row, cite } : row;
    });
  }

  private resolve(value: unknown) {
    if (typeof value !== "string" || value.length > 160) return;
    const token = value.trim().replace(/^\[([^\[\]]+)\]$/, "$1");
    if (this.ids.has(token)) return token;
    if (/^R[1-9]\d*$/i.test(token)) return this.aliases.get(token.toUpperCase());
    const match = token.match(/^(?:([\w-]+)(?:…|\.{3})?(?=#)|([\w-]+)[ \t]+(?=m))?([#m])(\d{1,10})$/);
    if (!match) return;
    const [, prefix, label, marker, digits] = match;
    const n = String(Number(digits));
    const exactMain = (prefix === "main" || label === "main") &&
      (this.ids.has("main#"+n) || this.phaseAliases?.has("main#"+n));
    const source = exactMain ? "main" : prefix || label ? this.sources.resolve(prefix || label)
      : marker === "m" && digits.length >= 5 ? "main" : this.sources.unique.get(n);
    const full = source + "#" + n;
    const canonical = this.phaseAliases?.get(full) || full;
    return source && this.ids.has(canonical) ? canonical : undefined;
  }

  normalize(refs: unknown): unknown {
    return Array.isArray(refs) ? refs.map(r => this.resolve(r) ?? r) : refs;
  }

  strictShortRefs(refs: unknown) {
    if (!Array.isArray(refs) || !refs.length || refs.some(r => typeof r !== "string" || !this.aliases.has(r)))
      throw new ReviewDecisionError("invalid_refs");
    return refs.map(r=>this.aliases.get(r)!);
  }

  normalizeItems(items: unknown, modelText = false) {
    if (Array.isArray(items)) for (const item of items) {
      if (Array.isArray(item?.refs)) item.refs = modelText ? this.strictShortRefs(item.refs) : this.normalize(item.refs);
    }
  }

  // Only an irregular *list* of positively identified receipts is repairable.
  // Never let a model reassign an unknown id, guess an ambiguous source, omit
  // an item, change a verdict or see the report again.
  async repair(refs: unknown[], valid: Set<string>, ask: (input: string) => Promise<string>, modelText = false) {
    const known = (r: unknown): r is string => typeof r === "string" && valid.has(r);
    const invalid = refs.filter(r => !known(r));
    if (!invalid.length) return refs;
    const fail = () => new ReviewDecisionError("invalid_refs");
    if (invalid.length > 12) throw fail();
    const expected: string[][] = [];
    const groups: string[] = [];
    for (const value of invalid) {
      if (typeof value !== "string" || value.length > 160) throw fail();
      const ids: string[] = [];
      const parts = value.split(/((?<![\w#.-])(?:R\d+|(?:[\w-]+(?:…|\.{3})?)?#\d+|m\d+)(?![\w#.-]))/i);
      const group = parts.map((token, i) => {
        if (i % 2 === 0) {
          if (!/^(?:[\s,，、;；:：+\/()（）\[\]【】]|回执|编号|引用|证据|以及|和|与|及|receipts?|refs?|and)*$/i.test(token)) throw fail();
          return token;
        }
        const ref = this.resolve(token);
        if (!ref || !valid.has(ref)) throw fail();
        const id = this.ids.get(ref)!;
        ids.push(id);
        return id;
      }).join("");
      if (!ids.length) throw fail();
      groups.push(group);
      expected.push(ids);
    }
    if (expected.flat().length > 24) throw fail();
    const raw = await ask(modelText ? renderModelText({ groups }) : JSON.stringify({ groups }));
    let parsed: any;
    try { parsed = modelText ? {refs:parseReferenceText(raw)} : JSON.parse(raw.trim()); } catch { throw fail(); }
    if (!parsed || Object.keys(parsed).length !== 1 || JSON.stringify(parsed.refs) !== JSON.stringify(expected)) throw fail();
    let index = 0;
    return refs.flatMap(ref => known(ref) ? [ref] : expected[index++].map(id => this.aliases.get(id)!));
  }
}
