import { normalizeReasoningEfforts, privateModelRoute, stripDateSnapshotSuffix, type EffortCapability } from "../../shared/reasoning-efforts";
import type { Obj } from "./util";

export function ecoBase(id: string) {
  const rolling = stripDateSnapshotSuffix(id) ?? id;
  return /[^/]-eco$/i.test(rolling) ? rolling.slice(0, -4) : undefined;
}
function family(id: string) {
  return (ecoBase(id) ?? stripDateSnapshotSuffix(id) ?? id).split("/").at(-1)!.toLowerCase();
}
function exactIndex(obj: Obj) {
  const index = new Map<string, Obj | null>();
  for (const [id, row] of Object.entries(obj)) {
    const key = id.toLowerCase();
    index.set(key, index.has(key) ? null : row);
  }
  return (id: string): Obj | undefined => (Object.hasOwn(obj,id) ? obj[id] : index.get(id.toLowerCase())) || undefined;
}

type Evidence = { row: Obj; source: EffortCapability["source"]; normalized?: boolean };
function readEfforts(row: Obj, normalized: boolean, openRouter: boolean) {
  if (row.reasoning === false || row.options?.supportsReasoningEffort === false) return [];
  if (Array.isArray(row.reasoning_options)) return normalizeReasoningEfforts(
    row.reasoning_options.find((option: Obj) => option?.type === "effort")?.values);
  // OpenRouter documents null as the full set; absent and [] are distinct.
  if (openRouter && row.reasoning?.supported_efforts === null)
    return ["max","xhigh","high","medium","low","minimal",...(row.reasoning.mandatory?[]:["none"])];
  if (Array.isArray(row.reasoning?.supported_efforts)) return normalizeReasoningEfforts(row.reasoning.supported_efforts)
    .filter(key => key !== "none" || !row.reasoning.mandatory);
  if (normalized && row.variants && typeof row.variants === "object" && !Array.isArray(row.variants))
    // Do not bring arbitrary variant options, transformed aliases or per-variant routing across SKUs.
    return normalizeReasoningEfforts(Object.keys(row.variants).filter(key => key === row.variants[key]?.reasoningEffort));
  return undefined;
}

// Only this endpoint's own exact entries and a uniquely identified first-party model
// can supply capabilities. Never use the general (cross-reseller) name/catalog lookup.
export function ecoEffortResolver(
  live: Obj, known: Obj, catalog: Obj | undefined,
  aliases: Readonly<Record<string, readonly string[]>>,
  findOwner: (catalog: Obj, owner: string, slug: string, canonical?: string) => {kind: string; model?: Obj},
  normalized = false,
  labs?: Obj,
  openRouter = false,
) {
  const field = (x: unknown) => typeof x === "string" ? x.trim().toLowerCase() : "";
  const lab = (x: unknown) => Object.hasOwn(aliases,field(x)) ? [...aliases[field(x)]].sort()[0] : undefined;
  const exactLive=exactIndex(live), exactKnown=exactIndex(known);
  const official = new Map<string,Set<string>>();
  const labRows = new Map<string,Obj|null>();
  for (const [key,row] of Object.entries(labs || {})) {
    if (row?.id !== key) continue;
    const parts = field(key).split("/");
    const name = lab(parts[0]);
    if (parts.length !== 2 || !name) continue;
    const qualified = name + "/" + parts[1];
    labRows.set(qualified,labRows.has(qualified) ? null : row);
    const origins = official.get(parts[1]) ?? new Set<string>();
    origins.add(name); official.set(parts[1],origins);
  }
  for (const [name,provider] of Object.entries(catalog || {})) {
    const owner=lab(name);
    if (!owner || !aliases[field(name)].includes(field(name))) continue;
    for (const [id,row] of Object.entries(provider?.models || {}) as [string,Obj][]) {
      const canonical=field(row?.canonical_model_id).split("/");
      for(const key of [field(id),...(canonical.length===2 && lab(canonical[0])===owner ? [canonical[1]]:[])]) {
        const labs=official.get(key) ?? new Set<string>(); labs.add(owner); official.set(key,labs);
      }
    }
  }
  function identity(id:string, rows:(Obj|undefined)[]) {
    const claims=new Set<string>(), families=new Set<string>();
    const claim=(v:unknown)=>{const l=lab(v);if(l) claims.add(l)};
    if (id.includes("/")) claim(id.split("/")[0]);
    for (const row of rows) if(row) {
      claim(row.owned_by); claim(row.original_lab); claim(row.metadata?.original_lab);
      const canonical=field(row.canonical_model_id);
      if (canonical) { if(canonical.includes("/")) claim(canonical.split("/")[0]); families.add(family(canonical)); }
    }
    return claims.size>1 || families.size>1 ? null : { lab:[...claims][0] as string|undefined, family:[...families][0] || family(id) };
  }
  function origin(id:string, owner?:string) {
    const qualified=id.includes("/"), slug=qualified ? id.slice(id.indexOf("/")+1) : id;
    const explicit=qualified ? lab(id.split("/")[0]) : owner;
    if (qualified && (!explicit || owner && explicit!==owner)) return;
    const candidates=official.get(field(slug));
    const native=explicit ?? (candidates?.size===1 ? [...candidates][0] : undefined);
    if (!native) return;
    const found=catalog && findOwner(catalog,native,slug,native+"/"+field(slug));
    const rows=[labRows.get(native+"/"+field(slug)),found?.kind==="hit" && found.model].filter((r):r is Obj=>!!r);
    if (!rows.length) return;
    const proven=identity(id,rows); return proven && (!proven.lab || proven.lab===native) ? {rows,lab:native,family:proven.family} : undefined;
  }
  return (id:string, exact:Obj):{cap:EffortCapability; interleaved:boolean} | undefined => {
    const base=ecoBase(id); if (!base) return;
    const own=exactKnown(id), subject=identity(id,[exact,own]), sources:Evidence[]=[];
    const push=(row:Obj|undefined,source:EffortCapability["source"],norm=false)=>{if(row)sources.push({row,source,normalized:norm});};
    // Only the explicit live declaration is usable even if its origin claims contradict each other.
    const explicitLocalDenial = exact.reasoning===false || exact.options?.supportsReasoningEffort===false;
    if (!normalized || explicitLocalDenial) push(exact, normalized ? "catalog" : "channel", normalized);
    let conflict=!subject;
    if (subject && !privateModelRoute(exact)) {
      push(own,"catalog");
      let owner=subject.lab;
      const addOrigin=(candidate:string,source:EffortCapability["source"])=>{
        const hit=origin(candidate,owner);
        if (hit && hit.family===subject.family && (!owner || hit.lab===owner)) {
          owner=hit.lab; for (const row of hit.rows) push(row,source);
        }
      };
      addOrigin(id,"catalog");
      const canonical=field(exact.canonical_model_id) || field(own?.canonical_model_id);
      if (canonical && canonical!==field(id)) addOrigin(canonical,"catalog");
      // Old saved variants can be a stale discovery, not a user-entered override.
      // Preserve them only after checking current exact provider/original restrictions.
      if (normalized && !explicitLocalDenial) push(exact,"family",true);
      const rolling=stripDateSnapshotSuffix(id);
      const candidates=rolling ? [base+id.slice(rolling.length),base] : [base];
      if(!rolling) {
        const alternatives=[...new Set([...Object.keys(live),...Object.keys(known)])].filter(k=>stripDateSnapshotSuffix(k)?.toLowerCase()===base.toLowerCase());
        if(alternatives.length===1) candidates.push(alternatives[0]);
      }
      for(const candidate of candidates) {
        const l=exactLive(candidate), k=exactKnown(candidate);
        const ident=identity(candidate,[l,k]);
        if((l||k) && (!ident || ident.family!==subject.family || (owner && ident.lab && owner!==ident.lab))) {
          conflict=true;
        } else if (ident && !privateModelRoute(l)) {
          owner??=ident.lab;push(l,"family",normalized);push(k,"family");
        }
        if (subject.family===family(candidate)) addOrigin(candidate,"family");
      }
    }
    if (normalized && privateModelRoute(exact) && !explicitLocalDenial) push(exact,"family",true);
    let interleaved=false, hasReasoning=false;
    for(const {row,source,normalized:norm} of sources) {
      hasReasoning ||= row.reasoning === true;
      if(row.reasoning!==false && (row.interleaved?.field==="reasoning_content" || norm && row.options?.requiresReasoningContentOnAssistantMessages===true)) interleaved=true;
      const values=readEfforts(row,!!norm,openRouter);
      if(values!==undefined) return {cap:{sku:id,source,values,...(!hasReasoning && row.reasoning===false?{disabled:true}:{})},interleaved};
    }
    return {cap:{sku:id,source:conflict?"conflict":"unknown",values:[]},interleaved:false};
  };
}
