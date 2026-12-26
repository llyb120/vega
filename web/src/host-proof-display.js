// Human-readable statements from one immutable authorized delivery version.
// Every connection below is an exact saved factId/proofRef or validated causal
// edge. No association is inferred from a matching label, text, or chronology.
import {causalDisplay} from "./host-causal-display.js";

const relationshipText = {
  read_after_write: {
    title:"写入后再次读取同一目标",
    claim:"有记录证明写入后确实读取了同一个目标。",
    limit:"不证明写入的内容正确，也不证明当前状态仍相同。",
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
          title:"后续记录使此前观察失效",
          claim:"已记录使此前观察失效的后续事件。",
          limit:"此前观察不能证明现在的状态。",
        }:Object.hasOwn(relationshipText,event.relation)?relationshipText[event.relation]:null;
        if(!meaning)continue;
        const process=hostProcessText(event.processResult);
        let claim=meaning.claim,limit=meaning.limit;
        if(!invalidated){
          if(event.state==="failure"){claim="已记录关联的后续尝试，但执行失败或未完成。";limit="执行失败或未完成，不能证明检查通过或结果正确。";}
          else if(event.state==="unknown"){claim="已记录前后关联，后续实际结果尚未确定。";limit="后续结果待确认，不能认定成功。";}
          else if(event.state==="invalidated"){claim="有此前观察记录，但该观察后来失效。";limit="此前观察已失效，不能证明当前结果。";}
        }
        if(process){
          // An actual typed process state is stronger than merely launching it.
          // Retain the limits of other relationship types and contradictory/invalidated states.
          const terminalCheck=event.state==="observed_at" && !invalidated &&
            ["check_launched_after_edit","job_completed"].includes(event.relation);
          limit=process+"。"+(terminalCheck?"":limit);
        }
        const before=invalidated?event.label:edge.target.label,after=invalidated?edge.target.label:event.label;
        relations.push({key:event.key+":"+edge.kind,proofRef:event.proofRef,title:meaning.title,before,after,claim,limit});
      }
    }
  }
  return {available:!!display,relations,missing:missing.length};
}

function interpretation(fact,issue) {
  // These are explicitly typed host states, not model interpretations of prose.
  if(fact.state==="condition_met")return {badge:"条件已核实",summary:"仅确认本项明确检查条件满足。",finding:"已确认本项的明确检查条件满足。",limit:"不代表整篇报告已经语义复核。"};
  if(fact.state==="failed")return {badge:"条件未满足",summary:issue?.reasonLabel||"本项检查条件未满足。",finding:"本项明确检查条件未满足。",limit:issue?.reasonLabel||"不能据此推断其他要求也失败。"};
  if(fact.state==="not_disclosed")return {badge:"明确未公开",summary:"仅确认该来源未公开；不能推断实际数值、范围或不存在。",finding:"可以确认该来源明确未公开此项。",limit:"不能推断实际数值、范围或不存在。"};
  if(fact.state==="waived")return {badge:"已明确免除",summary:"不计为已证明。",finding:"本项明确免除，不计为已证明。",limit:""};
  if(fact.state==="observed"&&fact.evidenceState==="linked")return {badge:"有结果依据",summary:"有对应观察，不等于独立证明结论。",finding:"已取得与本项对应的结果记录。",limit:"这是观察支持，不等于独立证明结论正确。"};
  if(fact.state==="pending")return {badge:"尚未检查",summary:"本项尚无明确结果。",finding:"尚未取得本项的核查结果。",limit:"不能确认要求已完成。"};
  return {badge:"尚未证明",summary:issue?.reasonLabel?issue.reasonLabel+"，尚不足以证明本项。":"现有材料尚不足以证明本项。",finding:"现有材料还不足以证明本项。",limit:issue?.reasonLabel||"不能推断结论正确或已完成。"};
}

/** The primary presentation is organized by named requirements, not tools. */
export function hostProofDisplay(display,issues,causalIndex,requirementSources) {
  const causal=relationSummary(causalIndex), cards=[], usedRelations=new Set(), shownEvidence=new Map();
  const sources=new Map(), ambiguous=new Set();
  for(const source of Array.isArray(requirementSources)?requirementSources:[]){
    if(!source || typeof source.factId!=="string"||!source.factId || !["main","expert"].includes(source.source))continue;
    if(sources.has(source.factId)||ambiguous.has(source.factId)){sources.delete(source.factId);ambiguous.add(source.factId);}
    else sources.set(source.factId,source);
  }
  const knownIssues=new Map((issues?.items||[]).map(issue=>[issue.id,issue]));
  const providedFacts=display?.requirements||[];
  for(const fact of providedFacts){
    const matchingIssue=knownIssues.get(fact.id)||knownIssues.get(fact.requirementId);
    const source=sources.get(fact.id);
    const verdict=interpretation(fact,matchingIssue);
    const related=fact.proofRef?causal.relations.filter(r=>r.proofRef===fact.proofRef):[];
    // Display a saved relationship only once, nested with the first named item
    // whose exact proofRef grants that association. Other items refer to it.
    const newRelations=related.filter(r=>!usedRelations.has(r.key));
    newRelations.forEach(r=>usedRelations.add(r.key));
    const linked=fact.evidenceState==="linked";
    const quote=linked?shortText(source?.evidenceText):undefined;
    const sourceName=source?.source==="main"?"主控的原始记录":source?.source==="expert"?"专家的原始记录":"";
    const evidenceKey=fact.proofRef&&JSON.stringify([fact.proofRef,quote||""]);
    let evidence,existing;
    if(evidenceKey&&shownEvidence.has(evidenceKey))existing=shownEvidence.get(evidenceKey);
    else if(evidenceKey)shownEvidence.set(evidenceKey,fact.label);
    if(existing)evidence="与「"+existing+"」使用同一条已列依据。";
    else if(quote)evidence=quote;
    else if(fact.state==="not_disclosed"&&linked)evidence="留存明确未公开的记录；无可直接展示的原句。";
    else if(linked)evidence=(sourceName||"已保存的对应结果记录")+"；没有可直接展示的具体值。";
    else if(fact.evidenceState==="unconfirmed"||fact.investigated===true)evidence="已查找，未取得有效结果。";
    else if(fact.state==="condition_met"||fact.state==="failed")evidence="本版保留了明确的条件检查结果，具体值未单独留存。";
    else evidence="本版未留存本项可确认的结果。";
    if(!quote && unavailable(fact.availability)&&linked&&!existing)evidence="已有对应结果，但原始材料未完整留存或不可读取。";
    cards.push({...fact,...verdict,evidence,evidenceQuote:!!quote&&!existing,hasExcerpt:source?.hasExcerpt===true,
      related:newRelations,otherRelated:related.length-newRelations.length});
  }
  // Full saved unresolved items may include named requirements beyond the 48
  // displayed facts. Do not make up a proofRef/value or hide those real gaps.
  const known=new Set(cards.flatMap(f=>[f.id,f.requirementId]));
  for(const issue of issues?.items||[]){
    if(known.has(issue.id))continue;
    cards.push({...issue,...interpretation(issue,issue),evidence:"本版未保留该项可直接展示的具体证据。",
      evidenceQuote:false,related:[],otherRelated:0,issueOnly:true});
  }
  return {cards,relationships:causal.relations.filter(r=>!usedRelations.has(r.key)),
    relationCount:causal.relations.length,missingRelations:causal.missing,causalAvailable:causal.available};
}
