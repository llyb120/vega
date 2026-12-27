import { isReportStatementSurface } from "../../shared/host-delivery-proof";
// Human-readable statements from one immutable authorized delivery version.
// Every connection below is an exact saved factId/proofRef or validated causal
// edge. No association is inferred from a matching label, text, or chronology.
import {resultModel} from "./host-results.js";
import {causalDisplay} from "./host-causal-display.js";

const relationshipText = {
  read_after_write: {
    title:"写入后又读取了同一路径",
    limit:"路径相同不证明文件身份或内容正确。",
  },
  same_tab_observed_later: {
    title:"操作后再次查看了同一页面",
    limit:"页面有变化时，仍需核实变化原因。",
  },
  job_completed: {
    title:"后台任务有了结束记录",
    limit:"任务结束不代表结果正确。",
  },
  check_launched_after_edit: {
    title:"修改后发起了检查",
    limit:"发起检查不代表检查通过。",
  },
};
const unavailable = value=>value==="sensitive_omitted" || value==="archive_unavailable" || value==="preview_only";
const shortText=value=>typeof value==="string"&&value.trim()&&Array.from(value).length<=320?value:undefined;

export function hostProcessText(processResult) {
  if(processResult?.kind==="running")return "进程仍在运行，没有结束结果";
  if(processResult?.kind==="exit" && Number.isSafeInteger(processResult.code)){
    return processResult.code===0?"进程退出码 0（正常退出，不等于验证通过）":
      "进程退出码 "+processResult.code+"（非正常退出）";
  }
  return "";
}

function relationSummary(causalIndex) {
  const display=causalDisplay(causalIndex);
  const relations=[];
  let missing=0;
  const node=({key,label,order,state})=>({key,label,order,state});
  for(const group of display?.groups||[]){
    for(const event of group.events){
      for(const edge of event.edges){
        if(!edge.target){missing++;continue;}
        const invalidated=edge.kind==="invalidated";
        const meaning=invalidated?{
          title:"后续操作使早先的记录失效",
          limit:"此前观察不能证明现在的状态。",
        }:Object.hasOwn(relationshipText,event.relation)?relationshipText[event.relation]:null;
        if(!meaning)continue;
        const process=hostProcessText(event.processResult);
        let limit=meaning.limit;
        if(!invalidated){
          if(event.state==="failure"){limit="执行失败或未完成，不能证明检查通过或结果正确。";}
          else if(event.state==="unknown"){limit="后续结果待确认，不能认定成功。";}
          else if(event.state==="invalidated"){limit="不能据此前观察确认当前状态。";}
        }
        if(process){
          // An actual typed process state is stronger than merely launching it.
          // Retain the limits of other relationship types and contradictory/invalidated states.
          const terminalCheck=event.state==="observed_at" && !invalidated &&
            ["check_launched_after_edit","job_completed"].includes(event.relation);
          limit=process+"。"+(terminalCheck?"":limit);
        }
        // The saved "after" link points backward. Invalidation points forward.
        // Present both as earlier → later, without joining adjacent events.
        const first=invalidated?event:edge.target, last=invalidated?edge.target:event;
        let title=meaning.title;
        if (!invalidated && event.state!=="observed_at") title=edge.label;
        if (!invalidated && event.relation==="job_completed" &&
            (event.state!=="observed_at" || event.processResult?.kind==="running")) title="后台任务的后续记录";
        relations.push({key:event.key+":"+edge.kind,proofRef:event.proofRef,
          title, group:group.label,
          nodes:[node(first),node(last)], limit, requirements:[]});
      }
    }
  }
  return {display,relations,missing};
}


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
export function hostProofDisplay(display,issues,causalIndex,requirementSources,requirementClaims,assertions) {
  const causal=relationSummary(causalIndex), cards=[], facts=[], shownEvidence=new Map();
  const sources=uniqueByFact(requirementSources,source=>["main","expert"].includes(source.source));
  const claims=uniqueByFact(requirementClaims,claim=>!!shortText(claim.text)&&citationStates.has(claim.citationState));
  const grouped=new Map(),seenAssertions=new Set(),validRows=Array.isArray(assertions?.items)?assertions.items.slice(0,48):[];
  const grants=new Set([...(display?.requirements||[]),...(display?.execution||[])].map(f=>f.proofRef).filter(Boolean));
  const fragmentRefs=new Set();
  for(const a of validRows){
    if(!a?.factId||!/^a-[a-f0-9]{64}$/.test(a.claimId)||seenAssertions.has(a.claimId)||!shortText(a.text)||
      !["unlinked","tool_output","native_observation"].includes(a.citationState)||!isReportStatementSurface(a.surface))continue;
    seenAssertions.add(a.claimId);
    const group=grouped.get(a.factId)||[];if(group.length>=8)continue;
    const proofRef=a.citationState!=="unlinked"&&/^pr-[a-f0-9]{64}$/.test(a.proofRef)&&grants.has(a.proofRef)?a.proofRef:undefined;
    // Malformed/missing grants cannot turn a raw quote into a displayed link.
    group.push({factId:a.factId,claimId:a.claimId,text:a.text,surface:a.surface,raw:a.raw,basedOn:a.basedOn,citationState:proofRef?a.citationState:"unlinked",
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
    // Operation diagnostics can list the affected requirements. They never
    // supply an inference, verdict or source for a report statement.
    const relationRefs=new Set(meaningful&&fact.proofRef?[fact.proofRef]:[]);
    for(const a of fragments)if(a.proofRef)relationRefs.add(a.proofRef);
    if(fragments.length)for(const ref of relationRefs)fragmentRefs.add(ref);
    const related=causal.relations.filter(r=>relationRefs.has(r.proofRef));
    for (const relation of related) relation.requirements.push(fact.label);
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
      citationState:citation, evidenceText:quote, freshness:source?.freshness, notDisclosed:source?.notDisclosed===true, basedOn:claim?.basedOn,
      claimLinked:!!compatibleClaim,evidence,evidenceQuote,evidenceQuoteLabel,
      // Avoid repeating an exact sentence that is already both report and source.
      quoteIsClaim:!!quote&&!existing&&!!compatibleClaim&&claim.text===quote,
      sourceText,hasExcerpt:source?.hasExcerpt===true,relationCount:related.length,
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
  return {results:resultModel(facts),cards,facts,unresolved,pending,fragmentRefs:[...fragmentRefs],
    graph:causal.display,relations:causal.relations,relationCount:causal.relations.length,missingRelations:causal.missing};
}
