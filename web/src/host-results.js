// Only published statements and the bindings of this delivery can be nodes.
// A receipt, a similar label or the order in which things ran is never a premise.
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
    ref: cited ? source : undefined, basedOn: source.basedOn, premises: [],
    title: claim || quote || fact.label,
    checkOnly: !!finding && (!claim || same),
    // No edge from a bare topic or a receipt unrelated to the statement.
    path: linked || !!finding, edge: "报告引用", badge: "有引文，待核实", tone: "normal",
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
    result.edge = "逐字一致";
  } else {
    result.limit = "已核对引文出处，尚未核实它能否支持整句判断。";
  }
  if (result.checkOnly) result.edge = undisclosed ? "披露范围" : "条件核对";
  if (undisclosed) result.limit = "这份来源未披露该信息，无法据此推断实际数值或范围。";
  return result;
}

export function resultModel(facts) {
  const groups = [], rows = [], index = new Map();
  for (const fact of facts) {
    const items = (fact.assertions.length ? fact.assertions : [null])
      .map(fragment => statement(fact, fragment)).filter(Boolean);
    if (!items.length) continue;
    groups.push({id: fact.id, label: fact.label, items});
    for (const row of items) {
      rows.push(row);
      index.set(row.key, index.has(row.key) ? null : row);
    }
  }
  for (const row of rows) {
    const refs = row.basedOn;
    if (!row.claim || !Array.isArray(refs) || !refs.length || refs.length > 4) continue;
    const list = refs.map(ref => index.get(ref?.claimId ?? ref?.factId));
    // Resolve the entire set or none. Never omit an inconvenient premise,
    // borrow the parent record, follow a cycle, or upgrade a claim to proof.
    if (new Set(list).size !== refs.length || list.some((p, i) => !p || p === row ||
        p.factId !== refs[i].factId || p.ref?.claimId !== refs[i].claimId ||
        !p.linked || p.basedOn?.length)) continue;
    row.premises = list;
    row.path = true;
    row.checkOnly = false;
    row.edge = "报告推断";
    row.badge = "报告推断";
    row.tone = "normal";
    row.limit = "这项推断未经独立验证。";
  }
  const derived = row => row.premises.length > 0;
  // If a literal quote is already an input in the graph, don't also draw an
  // arrow between two copies of it. A separate check has its own result.
  const used = new Set(rows.flatMap(r => r.premises));
  const paths = rows.filter(r => r.path && !(used.has(r) && r.same && !r.finding)).sort((a,b) => Number(derived(b)) - Number(derived(a)));
  groups.sort((a,b) => Number(b.items.some(derived)) - Number(a.items.some(derived)));
  return {groups, paths, unsupported: rows.filter(row => row.claim && !row.path)};
}
