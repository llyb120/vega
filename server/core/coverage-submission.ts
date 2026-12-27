import type { HostCoverageLink } from "../../shared/host-delivery-proof";
import { containsSensitiveEnvelope } from "./review-evidence-store";

export const FINAL_COVERAGE_LIMIT=64;
export const FINAL_COVERAGE_EXCERPT_LIMIT=4000;
export const FINAL_COVERAGE_CLAIM_LIMIT=320;
export const FINAL_PREMISE_LIMIT=4;
/** Dynamic delivery guidance only: never add to the frozen system prefix or
 * make optional associations a reason to acquire more observations. */
export const COMPLETION_ASSOCIATION_GUIDE=
  '已有实际出处时，在同一次 task_complete.coverage 配对本版关键结论与对应原文。已有登记项用原 id；额外报告结论用 report:<自定ID>（不带 requirementQuote）仅标出处，不计入覆盖率：[{id:"<登记ID或report:自定ID>",claim:"<本版 summary 或正文逐字完整短句>",ref:"<已有原始ref>",evidence:"<同回执连续原文>"}]（仅格式示例）。同批回执各有编号，逐条使用原文所在回执的 main#序号 或专家 observations.ref，勿共用批首编号。同一回执可供多个结论，各填自己的真实原文。claim逐字保留完整结论（含否定、条件、单位），优先唯一可见的完整句（允许加粗、行内代码）、独立列表项，表格优先逐字复制完整原始数据行（含所有列，不复制单独价格或数字），不超过320字。read 原文不含行号前缀。额外关键结论即使找不到出处或尚未确认，也可用 report:<自定ID> 和 claim 填本版确切原句；无确切来源不要填ref/evidence，不计入需求覆盖率，不为此补查或重试。没有登记项但有明确独立问题且当前派单有唯一安全原文短句时，可用requirementQuote随本次提交软登记；不是用户全集。若结论由本次其他已有直接来源的结论推得，可在该条 basedOn 逐字列出这些 claim（1–4 条）。保留用户指定的链接、代码和格式；没有适用原句则省略，不为此新增调用、补证或重试。';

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
