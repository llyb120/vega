function statement(fact, fragment) {
  const claim = fragment ? fragment.text : fact.claimText;
  const linked = fragment ? !!fragment.proofRef : fact.claimLinked;
  const source = fragment || fact;
  const cited = linked || (!claim && fact.meaningful);
  const citation = cited ? source.citationState : undefined;
  const quote = cited ? source.evidenceText : undefined;
  const same = !!quote && quote === claim;
  const stale = cited && source.freshness === "current_state_unconfirmed";
  const output = citation === "tool_output";
  // A check is about the exact requirement, never all the sentences under it.
  const checked = !fragment && cited && fact.evidenceState === "linked" &&
    ((!citation || citation === "typed_condition") && fact.state === "condition_met" ||
     (!citation || citation === "typed_mismatch") && fact.state === "failed");
  const undisclosed = !fragment && cited && citation === "native_observation" &&
    fact.notDisclosed && fact.state === "not_disclosed" && fact.evidenceState === "linked";
  if (!claim && !fact.meaningful) return;

  const finding = checked ? (fact.state === "failed" ? "未满足指定条件" : "满足指定条件")
    : undisclosed ? "来源明确未公开" : "";
  const result = {
    key: fragment?.claimId || fact.id, factId: fact.id, label: fact.label,
    claim, quote, same, linked, stale, output, finding, surface: fragment?.surface??fact.claimSurface, raw:fragment?.raw??fact.claimRaw,...(!fragment&&fact.claimInlineOmitted===true&&{inlineOmitted:true}),
    ref: cited ? source : undefined,
    title: claim || quote || fact.label,
    badge: "有引文，待核实", tone: "normal",
    limit: "", basis: output ? "返回内容" : "来源原文",
  };
  if (!cited) {
    result.badge = "缺少依据";
    result.tone = "warn";
    result.limit = fact.issue?.reason === "invalidated" ? "此前记录不能确认最新状态。" : "本版未提供这句话对应的来源。";
  } else if (finding && !claim) {
    result.badge = finding;
    result.tone = undisclosed ? "warn" : fact.state === "failed" ? "failed" : "met";
  } else if (output) {
    result.badge = "缺少独立验证";
    result.tone = "warn";
    result.limit = "只能确认当时返回了这些内容，实际情况还需独立核实。";
  } else if (stale) {
    result.badge = "仅限当时";
    result.tone = "warn";
    result.limit = "这份记录只反映当时的情况，当前状态仍待确认。";
  } else if (!claim && !quote) {
    result.badge = "有来源";
    result.limit = "本版未保存对应的报告原句，可单独查看这项要求的原始记录。";
  } else if (same || !claim) {
    result.badge = same ? "原文有此表述" : "原文摘录";
  } else {
    result.limit = "已核对引文出处，尚未核实它能否支持整句判断。";
  }
  if (undisclosed) result.limit = "这份来源未披露该信息，无法据此推断实际数值或范围。";
  return result;
}

export function resultModel(facts) {
  const groups = [];
  for (const fact of facts) {
    const items = (fact.assertions.length ? fact.assertions : [null])
      .map(fragment => statement(fact, fragment)).filter(Boolean);
    if (!items.length) continue;
    groups.push({id: fact.id, label: fact.label, items});
  }
  return {groups};
}
