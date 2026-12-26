// Only calculate from the immutable, explicitly recorded requirement metrics.
// Neither the bounded list of tool receipts nor legacy observation counts are a
// reliable numerator for a requirement's evidence or program verification rate.
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const requirementStates = {
  condition_met: "确定性条件满足", observed: "已有观察", pending: "依据未关联",
  failed: "未满足 / 检查失败", unknown: "依据无法确定", not_disclosed: "明确未公开", waived: "明确免除",
};
const executionStates = {
  observed: "已记录回执", condition_met: "执行条件满足", pending: "仍在运行",
  failed: "操作失败 / 未完成", unknown: "结果待确认", waived: "已免除", not_disclosed: "回执未公开",
};
const evidenceStates = {linked:"已关联有效结果证据", unconfirmed:"结果证据待确认", none:"尚未关联结果证据"};
const requirementSources = {user_explicit:"用户明确要求", model_registered:"执行方登记"};

export function hostCoverageDisplay(acceptance) {
  if (acceptance?.factsVersion !== 1 || acceptance.semantic !== "not_performed") return null;
  const required = count(acceptance.requiredCount);
  const scope = ["closed","registered","unknown"].includes(acceptance.scope) ? acceptance.scope : "unknown";
  const metrics = acceptance.coverage?.version === 1 ? acceptance.coverage : undefined;
  const candidate = count(metrics?.denominator);
  const evidence = count(metrics?.evidenceCount), verified = count(metrics?.programVerifiedCount);
  const investigated = count(metrics?.investigatedCount), notDisclosed = count(metrics?.notDisclosedCount);
  const associationMetrics = !!metrics && (Object.hasOwn(metrics,"sourceAssociationCount") || Object.hasOwn(metrics,"toolOutputAssociationCount"));
  const sourceAssociations = count(metrics?.sourceAssociationCount), toolAssociations = count(metrics?.toolOutputAssociationCount);
  // A program-verified condition necessarily has eligible result evidence,
  // and evidence necessarily belongs to an investigated requirement.
  // Inconsistent frozen metrics must not produce a reassuring percentage.
  const expectedDenominator = scope === "unknown" || required === 0 ? null : required;
  const metricsValid = !!metrics && required !== null &&
    metrics.denominator === expectedDenominator &&
    verified !== null && evidence !== null && investigated !== null && notDisclosed !== null &&
    verified <= evidence && evidence <= investigated && investigated <= required &&
    (associationMetrics
      ? sourceAssociations !== null && toolAssociations !== null &&
        evidence <= sourceAssociations && sourceAssociations <= investigated && toolAssociations <= investigated &&
        notDisclosed <= sourceAssociations
      : notDisclosed <= evidence && notDisclosed <= evidence - verified);
  const denominator = metricsValid && candidate !== null && candidate > 0 ? candidate : null;
  // Floor to tenths to avoid displaying 100% for an incomplete large set, or
  // claiming tiny missing fractions don't exist (exact n/d is always shown).
  function ratio(value, suffix) {
    const n = count(value);
    if (denominator === null || n === null || n > denominator) return {percent:null, fraction:null, suffix};
    const percent = n === denominator ? 100 : Math.floor(n / denominator * 1000) / 10;
    return {percent,fraction:n+" / "+denominator,suffix};
  }
  const stateCounts = Object.entries(requirementStates).flatMap(([state,label]) => {
    const n = count(acceptance.counts?.[state]);
    return n !== null && n > 0 && required !== null && n <= required ? [{state,label,count:n}] : [];
  });
  // A requirementId is the original frozen discriminator. A tool result or
  // unclassified historical fact never becomes a requirement by its label.
  const requirements=[],execution=[];
  for (const fact of Array.isArray(acceptance.facts)?acceptance.facts:[]) {
    if (!fact || typeof fact.id !== "string" || typeof fact.label !== "string") continue;
    const requirement = typeof fact.requirementId === "string" && !!fact.requirementId;
    const labels = requirement ? requirementStates : executionStates;
    const row = {
      ...fact,
      stateLabel:Object.hasOwn(labels,fact.state)?labels[fact.state]:(requirement?"无法确定":"结果待确认"),
      sourceLabel:requirement && Object.hasOwn(requirementSources,fact.requirementSource)?requirementSources[fact.requirementSource]:"",
      evidenceLabel:requirement && Object.hasOwn(evidenceStates,fact.evidenceState)?evidenceStates[fact.evidenceState]:"",
    };
    (requirement?requirements:execution).push(row);
  }
  return {
    scope, required, denominator, newMetrics:!!metrics, metricsInvalid:!!metrics && !metricsValid,
    coverage:ratio(metrics?.evidenceCount,associationMetrics?"程序可对应结果":"有有效结果证据"),
    verified:ratio(metrics?.programVerifiedCount,"确定性条件满足"),
    investigationCount:metricsValid?investigated:null,
    notDisclosedCount:metricsValid?notDisclosed:null,
    associationMetrics,
    sourceAssociationCount:metricsValid&&associationMetrics?sourceAssociations:null,
    toolOutputAssociationCount:metricsValid&&associationMetrics?toolAssociations:null,
    stateCounts, requirements, execution,
    omitted:count(acceptance.omittedCount),
  };
}

// These explanations are host enums, never a model-supplied free-form reason.
// They describe limits of evidence, not an inferred verdict on the report.
const issueStates = {failed:"条件未满足",not_disclosed:"来源明确未公开",unknown:"依据待核对",pending:"依据未关联"};
const issueReasons = {
  missing_result:"未关联可核对的原始依据",
  ambiguous_result:"现有依据不足以核对结论",
  invalidated:"此前记录不能确认最新状态",
  self_produced:"缺少独立结果来源",
  condition_mismatch:"确定性条件不匹配",
  source_not_disclosed:"来源明确未公开",
};
function checkedIssueList(value) {
  const total=count(value?.total),omitted=count(value?.omitted);
  if(total===null || omitted===null || !Array.isArray(value?.items) || value.items.length+omitted!==total) return null;
  const items=[],ids=new Set();
  for(const f of value.items) {
    if(!f || typeof f.id!=="string" || !f.id || ids.has(f.id) ||
      typeof f.label!=="string" || !f.label.trim() || !Object.hasOwn(issueStates,f.state))return null;
    ids.add(f.id);
    items.push({id:f.id,label:f.label,state:f.state,reason:f.reason,stateLabel:issueStates[f.state],
      reasonLabel:Object.hasOwn(issueReasons,f.reason)?issueReasons[f.reason]:""});
  }
  return {total,omitted,items,unnamedCount:count(value.unnamedCount)};
}

/** Only the already published concrete requirement items, never tool failures
 * or inferred issues from the prose, global counters, or live task state. */
export function hostDeliveryIssues(acceptance,exactIssues) {
  if(acceptance?.factsVersion!==1 || acceptance.semantic!=="not_performed")return null;
  const compact=checkedIssueList(acceptance.coverage?.issues);
  const exact=checkedIssueList(exactIssues);
  if(exact && compact && exact.total===compact.total && exact.unnamedCount===compact.unnamedCount &&
    compact.items.every(f=>exact.items.some(i=>i.id===f.id && i.label===f.label && i.state===f.state && i.reasonLabel===f.reasonLabel)))return {...exact,exact:true};
  if(compact)return {...compact,exact:false};
  const items=[],seen=new Set();
  for(const f of Array.isArray(acceptance.facts)?acceptance.facts:[]){
    if(!f || typeof f.requirementId!=="string" || !f.requirementId || seen.has(f.requirementId) ||
      typeof f.label!=="string" || !f.label.trim())continue;
    const state=f.state==="observed" && ["unconfirmed","none"].includes(f.evidenceState)?"unknown":f.state;
    if(!Object.hasOwn(issueStates,state))continue;
    seen.add(f.requirementId);
    items.push({id:f.requirementId,label:f.label,state,stateLabel:issueStates[state],reasonLabel:""});
  }
  // Old snapshots did not record how many of the omitted facts were issues.
  // A positive state count is not a substitute for the concrete item label.
  return items.length?{items,total:null,omitted:null,unnamedCount:null,exact:false}:null;
}
