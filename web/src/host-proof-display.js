// Human-readable statements from one immutable authorized delivery version.
// Every connection below is an exact saved factId/proofRef or validated causal
// edge. No association is inferred from a matching label, text, or chronology.
import {causalDisplay} from "./host-causal-display.js";

const relationshipText = {
  read_after_write: {
    title:"写入后，同一路径有读取记录",
    claim:"写入后，同一请求路径有实际读取记录。",
    limit:"不证明文件身份、内容正确或当前状态。",
  },
  same_tab_observed_later: {
    title:"操作后重新观察同一页面",
    claim:"同一已绑定页面有后续实际观察。",
    limit:"前后观察不是操作造成差异的证明。",
  },
  job_completed: {
    title:"后台作业实际结束",
    claim:"已记录与该作业对应的结束观察。",
    limit:"结束本身不证明业务结果正确。",
  },
  check_launched_after_edit: {
    title:"修改后发起了检查",
    claim:"有记录证明修改后确实发起检查。",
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
  const relations=[], missing=[];
  for(const group of display?.groups||[]){
    for(const event of group.events){
      for(const edge of event.edges){
        if(!edge.target){missing.push(edge);continue;}
        const invalidated=edge.kind==="invalidated";
        const meaning=invalidated?{
          title:"后续操作后，当前状态待确认",
          claim:"已记录可能改变状态的后续事件。",
          limit:"此前观察不能证明现在的状态。",
        }:Object.hasOwn(relationshipText,event.relation)?relationshipText[event.relation]:null;
        if(!meaning)continue;
        const process=hostProcessText(event.processResult);
        let claim=meaning.claim,limit=meaning.limit;
        if(!invalidated){
          if(event.state==="failure"){claim="已记录关联的后续尝试，但执行失败或未完成。";limit="执行失败或未完成，不能证明检查通过或结果正确。";}
          else if(event.state==="unknown"){claim="已记录前后关联，后续实际结果尚未确定。";limit="后续结果待确认，不能认定成功。";}
          else if(event.state==="invalidated"){claim="此前观察仍是当时记录；后续状态未确认。";limit="不能据此前观察确认当前状态。";}
        }
        if(process){
          // An actual typed process state is stronger than merely launching it.
          // Retain the limits of other relationship types and contradictory/invalidated states.
          const terminalCheck=event.state==="observed_at" && !invalidated &&
            ["check_launched_after_edit","job_completed"].includes(event.relation);
          limit=process+"。"+(terminalCheck?"":limit);
        }
        const before=invalidated?event.label:edge.target.label,after=invalidated?edge.target.label:event.label;
        relations.push({key:event.key+":"+edge.kind,proofRef:event.proofRef,title:meaning.title,before,after,claim,limit,process:!!process});
      }
    }
  }
  return {available:!!display,relations,missing:missing.length};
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
    return {badge:"程序条件不满足",summary:"仅确认指定检查条件不匹配。"};
  if(citation==="typed_condition" || !citation && fact.state==="condition_met" && fact.evidenceState==="linked")
    return {badge:"程序条件满足",summary:"仅确认指定检查条件满足。"};
  if(citation==="native_observation" && source?.notDisclosed===true && fact.state==="not_disclosed" && fact.evidenceState==="linked")
    return {badge:"来源明确未公开",summary:"只能确认该来源未公开；不能推断实际数值、范围或不存在。"};
  if(citation==="tool_output")return {badge:"工具回执",summary:"仅核对到工具返回内容，报告结论仍待核实。"};
  if(source?.freshness==="current_state_unconfirmed")
    return {badge:"当时的记录",summary:"可核对当时观察，不能确认当前状态。"};
  if(citation==="native_observation")
    return {badge:"原始观察",summary:"可核对当时的原始观察，不等于独立证明结论。"};
  return {badge:"已关联记录",summary:"有对应记录，不等于独立证明报告结论。"};
}

/** A proof card needs a saved, useful basis. A missing host association is
 * NOT a statement that the delivered report did not answer the requirement.
 * Report claims, source quotes and deterministic receipts are different fields.
 * An unlinked author claim remains readable in the compact unresolved detail. */
export function hostProofDisplay(display,issues,causalIndex,requirementSources,requirementClaims) {
  const causal=relationSummary(causalIndex), cards=[], facts=[], usedRelations=new Set(), shownEvidence=new Map();
  const sources=uniqueByFact(requirementSources,source=>["main","expert"].includes(source.source));
  const claims=uniqueByFact(requirementClaims,claim=>!!shortText(claim.text)&&citationStates.has(claim.citationState));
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
    const related=meaningful&&fact.proofRef?causal.relations.filter(r=>r.proofRef===fact.proofRef):[];
    const newRelations=related.filter(r=>!usedRelations.has(r.key));
    newRelations.forEach(r=>usedRelations.add(r.key));
    const evidenceKey=meaningful && fact.proofRef && JSON.stringify([fact.proofRef,quote||""]);
    let existing;
    if(evidenceKey&&shownEvidence.has(evidenceKey))existing=shownEvidence.get(evidenceKey);
    else if(evidenceKey)shownEvidence.set(evidenceKey,fact.label);
    const sourceText=source?shortText(source.label):undefined;
    const evidence=existing?"与「"+existing+"」使用同一条已列依据。":
      quote || sourceText || "留存的对应记录";
    const evidenceQuote=!!quote&&!existing;
    // The server exposes evidenceText for a certified reference only when the
    // same short source quote is already present in this frozen report. Without
    // an authored claim, explain that exact shared text, not a semantic verdict
    // or a newly inferred conclusion. Historical quotes without a citation
    // kind keep the original neutral source label.
    const evidenceQuoteLabel=evidenceQuote&&!claim&&certifiedSource
      ?sourceCitation==="tool_output"?"报告引用工具返回（待核实）":"本版报告引用原文（与原始记录逐字一致）"
      :"原始依据";
    const row={...fact,...interpretation(fact,citation,source),claimText:claim?.text,
      claimLinked:!!compatibleClaim,evidence,evidenceQuote,evidenceQuoteLabel,
      // Avoid repeating an exact sentence that is already both report and source.
      quoteIsClaim:!!quote&&!existing&&!!compatibleClaim&&claim.text===quote,
      sourceText,hasExcerpt:source?.hasExcerpt===true,related:newRelations,
      otherRelated:related.length-newRelations.length,meaningful,issue:matchingIssue};
    facts.push(row);
    factsById.set(fact.id,row);
    if(!factsById.has(fact.requirementId))factsById.set(fact.requirementId,row);
    if(meaningful)cards.push(row);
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
      reasonLabel:fact.claimText&&!fact.claimLinked?"报告陈述尚未与原始依据建立对应":"未建立可核对的结论与原始依据对应",fact,claimText:fact.claimText});
  }
  const pending=unresolved.filter(x=>!x.fact?.meaningful || x.claimText&&!x.fact?.claimLinked || !["not_disclosed","failed"].includes(x.state));
  const remainingRelations=causal.relations.filter(r=>!usedRelations.has(r.key));
  return {cards,facts,unresolved,pending,relationships:remainingRelations,
    relationCount:causal.relations.length,missingRelations:causal.missing,causalAvailable:causal.available};
}
