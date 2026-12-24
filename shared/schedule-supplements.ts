// Only a complete directive at the start of a stored template entry can
// replace earlier entries. Never infer revocation from quoted text, nested
// lines, a local run answer or an incomplete legacy snapshot.
const replacement = /^(?:(?:替换全部长期补充|覆盖全部长期补充)|长期补充[（(](?:覆盖|覆盖并汇总)(?:此前|之前)(?:全部|所有)(?:长期)?补充(?:[，,]以本条为准)?(?:[，,]每轮生效)?[）)])\s*[：:]\s*\S/u;

export function scheduleRules(entries: readonly string[] = []) {
  const start = entries.findLastIndex(entry => !entry.endsWith("\n[truncated]") && replacement.test(entry.trim()));
  const boundary = Math.max(0, start);
  return { active: entries.slice(boundary), archived: entries.slice(0, boundary) };
}

export function standingAnswer(entries: readonly string[]) {
  return entries.length ? "[定时模板长期补充]\n" + entries.join("\n") : "";
}

// Keep run-specific decisions and supplements byte-for-byte. Only replace
// the host-built prefix when it matches the original template snapshot.
export function updateStandingAnswer(answer: string, before: readonly string[], after: readonly string[]) {
  const prefix = standingAnswer(before);
  const local = prefix && (answer === prefix || answer.startsWith(prefix + "\n"))
    ? answer.slice(prefix.length) : answer;
  return standingAnswer(after) + (local && !local.startsWith("\n") ? "\n" : "") + local;
}
