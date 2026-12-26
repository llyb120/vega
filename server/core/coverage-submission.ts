import type { HostCoverageLink } from "../../shared/host-delivery-proof";
import { containsSensitiveEnvelope } from "./review-evidence-store";

export const FINAL_COVERAGE_LIMIT=64;
export const FINAL_COVERAGE_EXCERPT_LIMIT=4000;
export const FINAL_COVERAGE_CLAIM_LIMIT=320;
export const FINAL_PREMISE_LIMIT=4;
/** Dynamic delivery guidance only: never add to the frozen system prefix or
 * make optional associations a reason to acquire more observations. */
export const COMPLETION_ASSOCIATION_GUIDE=
  '本次 task_complete.coverage 优先同时记录已登记各项的实际结论：[{id:"<实际登记ID>",claim:"<本版 summary 或正文逐字完整短句>",ref:"<已有原始ref>",evidence:"<同回执连续原文>"}]（仅格式示例）。同批回执各有编号，逐条使用原文所在回执的 main#序号 或专家 observations.ref，勿共用批首编号。同一回执可供多个结论，各填自己的真实原文。claim逐字保留完整结论（含否定、条件、单位），优先单独成行或完整表格单元，不超过320字。read 原文不含行号前缀。未确认也可填报告中的未确认句子，无确切来源不要填ref/evidence。没有登记项但有明确独立问题且当前派单有唯一安全原文短句时，可用requirementQuote随本次提交软登记；不是用户全集。若结论由本次其他已有直接来源的结论推得，可在该条 basedOn 逐字列出这些 claim（1–4 条）。无登记项且只标报告出处时，可用自定名称配对现有来源，不计入覆盖率；链接另列。没有适用项则省略，不为此新增调用、补证或重试。';

const REF=/^(?:main|[a-f0-9]{32})#[1-9]\d*$/;
const keys=new Set(["id","ref","evidence","claim","requirementQuote","outcome","basedOn"]);
const outcomes=new Set(["observed","unconfirmed","not_disclosed"]);
export function validReportPremises(input:unknown):input is string[] {
  return Array.isArray(input)&&input.length>=1&&input.length<=FINAL_PREMISE_LIMIT&&new Set(input).size===input.length&&
    Array.from(input).every(p=>typeof p==="string"&&p.trim()&&p.length<=FINAL_COVERAGE_CLAIM_LIMIT&&
      !/[\x00-\x1f\x7f]/.test(p)&&!containsSensitiveEnvelope(p));
}
/** Optional display-only associations never make an otherwise valid report
 * fail its tool-argument validation. Keep valid exact excerpts intact, omit
 * malformed/oversized/sensitive links; never invent or truncate evidence. */
export function normalizeCompletionCoverage(input:unknown,redact?:(value:string)=>string):HostCoverageLink[]|undefined {
  if(!Array.isArray(input))return;
  const links:HostCoverageLink[]=[],seen=new Map<string,HostCoverageLink>(),withheld=new Set<string>();
  let chars=0,complete=input.length<=FINAL_COVERAGE_LIMIT;
  for(const raw of input.slice(0,FINAL_COVERAGE_LIMIT*4)){
    if(links.length>=FINAL_COVERAGE_LIMIT)break;
    if(!raw||typeof raw!=="object"||Array.isArray(raw)||!Object.keys(raw).every(k=>keys.has(k)))continue;
    const {id,ref,evidence,claim,requirementQuote,outcome}=raw;
    if(typeof id!=="string"||!id.trim()||id.length>120||/[\x00-\x1f\x7f]/.test(id)||
      requirementQuote!==undefined&&(typeof requirementQuote!=="string"||!requirementQuote.trim()||requirementQuote.length>1000))continue;
    const validClaim=typeof claim==="string"&&claim.trim()&&claim.length<=FINAL_COVERAGE_CLAIM_LIMIT&&
      !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(claim);
    const validSource=typeof ref==="string"&&REF.test(ref)&&Number.isSafeInteger(Number(ref.slice(ref.lastIndexOf("#")+1)))&&
      typeof evidence==="string"&&evidence.trim()&&evidence.length<=FINAL_COVERAGE_EXCERPT_LIMIT&&
      (outcome===undefined||outcomes.has(outcome));
    // A malformed/missing source link never fabricates a citation and never
    // discards an independently valid reported statement. No mandatory retry.
    if(!validClaim&&!validSource)continue;
    const link:HostCoverageLink={id:id.trim(),...(validClaim&&{claim}),...(validSource&&{ref,evidence,...(outcome&&{outcome})}),...(requirementQuote&&{requirementQuote})};
    const canonical=JSON.stringify(link);
    // A premise cannot consume an ordinary association's budget or cause its redaction.
    const prior=seen.get(canonical);
    if(!prior&&chars+canonical.length>128*1024){complete=false;continue;}
    if(containsSensitiveEnvelope(canonical)){if(link.claim)withheld.add(link.claim);continue;}
    const premises=raw.basedOn;
    if(validClaim&&validReportPremises(premises)&&(!redact||premises.every(p=>redact(p)===p)))link.basedOn=[...premises];
    if(prior){
      if(JSON.stringify(prior.basedOn)!==JSON.stringify(link.basedOn))delete prior.basedOn;
      continue;
    }
    seen.set(canonical,link);chars+=canonical.length;links.push(link);
  }
  const safe=redact?links.filter(({basedOn,...ordinary})=>{
    const text=JSON.stringify(ordinary);
    if(redact(text)===text)return true;
    if(ordinary.claim)withheld.add(ordinary.claim);
    return false;
  }):links;
  // Uninspected rows may contain another binding for the same premise.
  for(const link of safe)if(link.basedOn&&(!complete||withheld.has(link.claim!)||link.basedOn.some(p=>withheld.has(p))))delete link.basedOn;
  return safe.length?safe:undefined;
}
