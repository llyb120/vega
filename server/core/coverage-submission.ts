import type { HostCoverageLink } from "../../shared/host-delivery-proof";
import { containsSensitiveEnvelope } from "./review-evidence-store";

export const FINAL_COVERAGE_LIMIT=64;
export const FINAL_COVERAGE_EXCERPT_LIMIT=4000;
const REF=/^(?:main|[a-f0-9]{32})#[1-9]\d*$/;
const keys=new Set(["id","ref","evidence","requirementQuote","outcome"]);
const outcomes=new Set(["observed","unconfirmed","not_disclosed"]);
/** Optional display-only associations never make an otherwise valid report
 * fail its tool-argument validation. Keep valid exact excerpts intact, omit
 * malformed/oversized/sensitive links; never invent or truncate evidence. */
export function normalizeCompletionCoverage(input:unknown):HostCoverageLink[]|undefined {
  if(!Array.isArray(input))return;
  const links:HostCoverageLink[]=[],seen=new Set<string>();let chars=0;
  for(const raw of input.slice(0,FINAL_COVERAGE_LIMIT*4)){
    if(links.length>=FINAL_COVERAGE_LIMIT)break;
    if(!raw||typeof raw!=="object"||Array.isArray(raw)||!Object.keys(raw).every(k=>keys.has(k)))continue;
    const {id,ref,evidence,requirementQuote,outcome}=raw;
    if(typeof id!=="string"||!id.trim()||id.length>120||/[\x00-\x1f\x7f]/.test(id)||typeof ref!=="string"||!REF.test(ref)||
      !Number.isSafeInteger(Number(ref.slice(ref.lastIndexOf("#")+1)))||typeof evidence!=="string"||!evidence.trim()||evidence.length>FINAL_COVERAGE_EXCERPT_LIMIT||
      requirementQuote!==undefined&&(typeof requirementQuote!=="string"||!requirementQuote.trim()||requirementQuote.length>1000)||
      outcome!==undefined&&!outcomes.has(outcome))continue;
    const link:HostCoverageLink={id:id.trim(),ref,evidence,...(requirementQuote&&{requirementQuote}),...(outcome&&{outcome})};
    const canonical=JSON.stringify(link);
    if(seen.has(canonical)||containsSensitiveEnvelope(canonical)||chars+canonical.length>128*1024)continue;
    seen.add(canonical);chars+=canonical.length;links.push(link);
  }
  return links.length?links:undefined;
}
