import type { HostCoverageLink } from "../../shared/host-delivery-proof";
import { containsSensitiveEnvelope } from "./review-evidence-store";

export const FINAL_COVERAGE_LIMIT=64;
export const FINAL_COVERAGE_EXCERPT_LIMIT=4000;
export const FINAL_COVERAGE_CLAIM_LIMIT=320;
const REF=/^(?:main|[a-f0-9]{32})#[1-9]\d*$/;
const keys=new Set(["id","ref","evidence","claim","requirementQuote","outcome"]);
const outcomes=new Set(["observed","unconfirmed","not_disclosed"]);
/** Optional display-only associations never make an otherwise valid report
 * fail its tool-argument validation. Keep valid exact excerpts intact, omit
 * malformed/oversized/sensitive links; never invent or truncate evidence. */
export function normalizeCompletionCoverage(input:unknown,redact?:(value:string)=>string):HostCoverageLink[]|undefined {
  if(!Array.isArray(input))return;
  const links:HostCoverageLink[]=[],seen=new Set<string>();
  let chars=0;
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
    if(seen.has(canonical)||chars+canonical.length>128*1024||containsSensitiveEnvelope(canonical)||
        redact&&redact(canonical)!==canonical)continue;
    seen.add(canonical);
    chars+=canonical.length;
    links.push(link);
  }
  return links.length?links:undefined;
}
