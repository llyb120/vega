import { isReportStatementSurface } from "../../shared/host-delivery-proof";
// Human-readable statements from one immutable authorized delivery version.
// Use only the exact saved fact and receipt IDs.
import {resultModel} from "./host-results.js";
const unavailable = value=>value==="sensitive_omitted" || value==="archive_unavailable" || value==="preview_only";
const shortText=value=>typeof value==="string"&&value.trim()&&Array.from(value).length<=320?value:undefined;
const citationStates=new Set(["unlinked","tool_output","native_observation","typed_condition","typed_mismatch"]);
function uniqueByFact(items,valid){
  const result=new Map(),ambiguous=new Set();
  for(const item of Array.isArray(items)?items:[]){
    if(!item || typeof item.factId!=="string" || !item.factId || !valid(item))continue;
    if(result.has(item.factId)||ambiguous.has(item.factId)){result.delete(item.factId);ambiguous.add(item.factId);}
    else result.set(item.factId,item);
  }
  return result;
}

function interpretation(fact,citation,source){
  // An exact author claim is report content; a saved receipt is evidence about
  // what was observed, never a semantic verdict on the claim.
  if(citation==="typed_mismatch" || !citation && fact.state==="failed" && fact.evidenceState==="linked")
    return {badge:"指定条件未满足",tone:"failed"};
  if(citation==="typed_condition" || !citation && fact.state==="condition_met" && fact.evidenceState==="linked")
    return {badge:"指定条件已满足",tone:"condition_met"};
  if(citation==="native_observation" && source?.notDisclosed===true && fact.state==="not_disclosed" && fact.evidenceState==="linked")
    return {badge:"来源未公开",tone:"unknown",summary:"来源未公开这项信息，不能推断实际数值或范围。"};
  if(citation==="tool_output")return {badge:"引用工具输出",tone:"unknown",summary:"仅核对到工具返回内容，报告结论仍待核实。"};
  if(source?.freshness==="current_state_unconfirmed")
    return {badge:"仅限当时",tone:"unknown",summary:"可核对当时观察，不能确认当前状态。"};
  if(citation==="native_observation")
    return {badge:"有原始记录"};
  return {badge:"已关联记录",summary:"已找到对应记录，结论仍需核实。"};
}

/** A proof card needs a saved, useful basis. A missing host association is
 * NOT a statement that the delivered report did not answer the requirement.
 * Report claims, source quotes and deterministic receipts are different fields.
 * An unlinked author claim remains readable in the compact unresolved detail. */
export function hostProofDisplay(display,issues,requirementSources,requirementClaims,assertions) {
  const cards=[], facts=[], shownEvidence=new Map();
  const sources=uniqueByFact(requirementSources,source=>["main","expert"].includes(source.source));
  const claims=uniqueByFact(requirementClaims,claim=>!!shortText(claim.text)&&citationStates.has(claim.citationState));
  const grouped=new Map(),seenAssertions=new Set(),validRows=Array.isArray(assertions?.items)?assertions.items.slice(0,48):[];
  const grants=new Set([...(display?.requirements||[]),...(display?.execution||[])].map(f=>f.proofRef).filter(Boolean));
  for(const a of validRows){
    if(!a?.factId||!/^a-[a-f0-9]{64}$/.test(a.claimId)||seenAssertions.has(a.claimId)||!shortText(a.text)||
      !["unlinked","tool_output","native_observation"].includes(a.citationState)||!isReportStatementSurface(a.surface))continue;
    seenAssertions.add(a.claimId);
    const group=grouped.get(a.factId)||[];if(group.length>=8)continue;
    const proofRef=a.citationState!=="unlinked"&&/^pr-[a-f0-9]{64}$/.test(a.proofRef)&&grants.has(a.proofRef)?a.proofRef:undefined;
    // Malformed/missing grants cannot turn a raw quote into a displayed link.
    group.push({factId:a.factId,claimId:a.claimId,text:a.text,surface:a.surface,raw:a.raw,citationState:proofRef?a.citationState:"unlinked",
      ...(proofRef&&{proofRef,evidenceText:shortText(a.evidenceText),freshness:a.freshness})});
    grouped.set(a.factId,group);
  }
  const knownIssues=new Map((issues?.items||[]).map(issue=>[issue.id,issue]));
  const factsById=new Map();
  for(const fact of display?.requirements||[]){
    // Source references come only from the frozen acceptance fact. A reported
    // claim by itself can never grant raw evidence access.
    const source=fact.proofRef?sources.get(fact.id):undefined;
    const claim=claims.get(fact.id);
    const sourceCitation=source&&citationStates.has(source.citationState)?source.citationState:undefined;
    const authoredCitation=claim?.citationState;
    const compatibleClaim=claim && source && authoredCitation!=="unlinked" &&
      sourceCitation===authoredCitation;
    const citation=sourceCitation || (compatibleClaim?authoredCitation:undefined);
    const linked=fact.evidenceState==="linked";
    const certifiedSource=!!sourceCitation && sourceCitation!=="unlinked";
    // A genuine native/typed reference or an exact tool output may now be
    // associated while still not counting as mechanical result evidence.
    const quote=source && (certifiedSource || linked && sourceCitation!=="unlinked")?shortText(source.evidenceText):undefined;
    const matchingIssue=knownIssues.get(fact.id)||knownIssues.get(fact.requirementId);
    const meaningful=!!fact.proofRef && (!!quote || !unavailable(fact.availability)) &&
      (linked && sourceCitation!=="unlinked" ||
        certifiedSource && (sourceCitation!=="tool_output" || !!quote || !!compatibleClaim));
    const fragments=grouped.get(fact.id)||[];
    const evidenceKey=meaningful && fact.proofRef && JSON.stringify([fact.proofRef,quote||""]);
    let existing;
    if(evidenceKey&&shownEvidence.has(evidenceKey))existing=shownEvidence.get(evidenceKey);
    else if(evidenceKey)shownEvidence.set(evidenceKey,fact.label);
    const sourceText=source?shortText(source.label):undefined;
    const evidence=existing?"与「"+existing+"」使用同一条已列依据。":
      quote || sourceText || "本版没有可直接对照的摘录。";
    const evidenceQuote=!!quote&&!existing;
    // The server exposes evidenceText for a certified reference only when the
    // same short source quote is already present in this frozen report. Without
    // an authored claim, explain that exact shared text, not a semantic verdict
    // or a newly inferred conclusion. Historical quotes without a citation
    // kind keep the original neutral source label.
    const evidenceQuoteLabel=evidenceQuote&&!claim&&certifiedSource
      ?sourceCitation==="tool_output"?"报告引用工具返回（待核实）":"本版报告引用原文（与原始记录逐字一致）"
      :"原始依据";
    const row={...fact,assertions:fragments,...interpretation(fact,citation,source),claimText:claim?.text,claimSurface:claim?.surface,claimRaw:claim?.raw,...(claim?.inlineOmitted===true&&{claimInlineOmitted:true}),
      citationState:citation, evidenceText:quote, freshness:source?.freshness, notDisclosed:source?.notDisclosed===true,
      claimLinked:!!compatibleClaim,evidence,evidenceQuote,evidenceQuoteLabel,
      // Avoid repeating an exact sentence that is already both report and source.
      quoteIsClaim:!!quote&&!existing&&!!compatibleClaim&&claim.text===quote,
      sourceText,hasExcerpt:source?.hasExcerpt===true,
      meaningful,issue:matchingIssue};
    facts.push(row);
    factsById.set(fact.id,row);
    if(!factsById.has(fact.requirementId))factsById.set(fact.requirementId,row);
    if(meaningful||fragments.length)cards.push(row);
  }

  // Preserve the complete saved issue inventory, including items beyond the
  // bounded fact slice. Never synthesize a source or a report statement.
  const unresolved=[],seen=new Set();
  for(const issue of issues?.items||[]){
    const fact=factsById.get(issue.id);
    unresolved.push({...issue,fact,claimText:fact?.claimText});
    seen.add(issue.id);if(fact){seen.add(fact.id);seen.add(fact.requirementId);}
  }
  // Historical snapshots may have no exact issues, and a claim-only item
  // may not have a corresponding source. Keep that item in the compact list.
  for(const fact of facts){
    if((fact.meaningful && (!fact.claimText || fact.claimLinked)) || fact.state==="waived" || seen.has(fact.id) || seen.has(fact.requirementId))continue;
    unresolved.push({id:fact.id,label:fact.label,state:fact.state,stateLabel:"依据待核对",
      reasonLabel:fact.claimText&&!fact.claimLinked?"这句话还没有对应的原始依据":"缺少可核对的原始依据",fact,claimText:fact.claimText});
  }
  const pending=unresolved.filter(x=>!x.fact?.meaningful || x.claimText&&!x.fact?.claimLinked || !["not_disclosed","failed"].includes(x.state));
  return {results:resultModel(facts),cards,facts,unresolved,pending};
}
