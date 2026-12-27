// Read-only publication projection. Only an exact version response may supply citations.
// No tool ordering, fuzzy matching, source discovery or semantic adjudication here.
import {isReportStatementSurface,isRichReportStatementSurface,reportCitationSourceAllowed,reportCitationScopeAllowed,validReportCitationGap,reportCitationGapLabels} from "../../shared/host-delivery-proof";
import {exactReportStatementUnit,plainReportStatementUnits,richReportStatementUnits,findRichReportStatement,renderMarkdown} from "./markdown.js";
import {looksLikePrivateOrCredential} from "./report-source-safety.js";
import {hostCoverageDisplay,hostDeliveryIssues} from "./host-coverage-display.js";
import {hostProofDisplay} from "./host-proof-display.js";

const proofRef=r=>typeof r==="string"&&/^pr-[a-f0-9]{64}$/.test(r);
const bounded=q=>typeof q==="string"&&q.trim()&&Array.from(q).length<=320;
const unique=(whole,text)=>{let at=whole.indexOf(text);return at<0||whole.indexOf(text,at+1)!==-1?-1:at;};
// Report Markdown text in a link destination or raw comment is not a visible
// short quote. Project only rendered text, never attributes or hidden proof.
function renderedReportText(text){
  const unhidden=text.replace(/<!--[^]*?(?:-->|$)/g,"");
  return renderMarkdown(unhidden,{report:true}).html
    .replace(/<(?:br\b|\/(?:p|li|td|tr|blockquote|pre|h[1-6]|div|section)\b)[^>]*>/gi,"\n")
    .replace(/<[^>]*>/g,"")
    .replace(/&(lt|gt|quot|amp|#39|#x27);/g,(_,n)=>({lt:"<",gt:">",quot:'"',amp:"&","#39":"'","#x27":"'"}[n]));
}
function visibleQuote(q,text,visible){
  return bounded(q)&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(q)&&
    !looksLikePrivateOrCredential(q)&&text.includes(q)&&visible().includes(q)?q:undefined;
}
export function visibleShortQuoteReader(text){
  let rendered;const body=String(text||"");
  return q=>visibleQuote(q,body,()=>rendered??=renderedReportText(body));
}
const grades={native_observation:"原始记录",tool_output:"采集返回",typed_condition:"条件核对",typed_mismatch:"条件不符"};
export function reportReadingModel(version,id) {
  const body=version?.text,s=version?.hostAcceptance;
  if(!id||version?.id!==id||typeof body!=="string"||body.length>524288||!s?.digest||s.semantic!=="not_performed"||s.factsVersion!==1)return;
  const display=hostCoverageDisplay(s), issues=hostDeliveryIssues(s,version.hostCoverageIssues);
  // No operation graph supplied: this model only uses actual published result relations.
  const results=hostProofDisplay(display,issues,undefined,version.hostRequirementSources,version.hostRequirementClaims,version.hostRequirementAssertions).results;
  const rows=results.groups.flatMap(g=>g.items).filter(r=>r.claim);
  {
    for(const c of (Array.isArray(version.hostReportCitations)?version.hostReportCitations:[]).slice(0,48)){
      if(!c||!/^r-[a-f0-9]{64}$/.test(c.claimId)||!proofRef(c.proofRef)||!reportCitationSourceAllowed(s,c.proofRef,c.supplementary===true)||!isReportStatementSurface(c.surface)||!["native_observation","tool_output"].includes(c.citationState))continue;
      rows.push({key:c.claimId,claim:c.text,surface:c.surface,raw:c.raw,linked:true,ref:{...c,reportCitation:true},quote:c.evidenceText,premises:[]});
    }
  }
  if(reportCitationScopeAllowed(s,true))for(const g of (Array.isArray(version.hostReportCitationGaps)?version.hostReportCitationGaps:[]).slice(0,64)){
    if(!validReportCitationGap(g))continue;
    rows.push({key:g.claimId,claim:g.text,surface:g.surface,raw:g.raw,linked:false,premises:[],unverified:g.reason});
  }
  if(!rows.length)return;
  const units=plainReportStatementUnits(body,{legacyListItems:true}), entries=[],keys=new Map(),places=new Map();
  let rich;
  for(const row of rows){
    if(row.inlineOmitted===true||!bounded(row.claim))continue;
    const isRich=isRichReportStatementSurface(row.surface);
    if(isRich&&!bounded(row.raw))continue;
    const u=isRich?findRichReportStatement(rich??=richReportStatementUnits(body),row.claim,row.raw,row.surface):
      exactReportStatementUnit(units,unique(body,row.claim),row.claim);
    const at=isRich?u?.start:unique(body,row.claim);
    if(!u||row.surface&&u.surface!==row.surface)continue;
    // A legacy per-requirement claim was already frozen at a verified
    // statement boundary. A structured surface from the newer sidecar
    // must never be reinterpreted as something else.
    if(u.surface==="legacy_list_item"&&row.surface)continue;
    const e={row,start:at,surface:u.surface,text:row.claim,...(isRich&&{raw:row.raw})};
    entries.push(e);keys.set(row.key,keys.has(row.key)?null:e);places.set(at,places.has(at)?null:e);
  }
  const clean=entries.filter(e=>keys.get(e.row.key)===e&&places.get(e.start)===e).sort((a,b)=>a.start-b.start);
  const refs=new Map(), items=[];const visibleShortQuote=visibleShortQuoteReader(body);
  for(const e of clean){
    const r=e.row, ref=r.ref;
    if(ref?.issue?.reason==="invalidated"){e.invalid=true;continue;}
    if(!r.linked||!proofRef(ref?.proofRef)||!Object.hasOwn(grades,ref.citationState)||r.basedOn?.length)continue;
    // A receipt can contain multiple excerpts and even different evidence grades.
    // Number the exact published binding, not the underlying transport record.
    const identity=JSON.stringify([ref.proofRef,ref.reportCitation?"report":ref.claimId?"assertion":"requirement",
      ref.factId||ref.id||null,ref.claimId||null,ref.citationState]);
    const n=refs.get(identity)||refs.size+1;refs.set(identity,n);
    e.note={n,kind:grades[ref.citationState],ref:ref.proofRef,claimId:ref.claimId,factId:ref.factId||ref.id,
      reportCitation:ref.reportCitation===true,quote:visibleShortQuote(r.quote),
      limit:r.stale?"仅反映记录当时，当前状态未确认。":ref.citationState==="tool_output"?"这是采集时返回的内容，未经独立核实。":
        ref.citationState==="typed_mismatch"?"指定条件不符，不代表整份报告被否定。":
        ref.citationState==="typed_condition"?"只核对了指定条件，不代表整句判断已获验证。":
        "可核对引文出处，不代表整句判断已获独立验证。"};
  }
  for(const e of clean){
    const row=e.row,prem=row.premises||[];
    if(row.unverified){
      items.push({start:e.start,text:e.text,surface:e.surface,...(e.raw&&{raw:e.raw}),bases:[],unverified:row.unverified,claimId:row.key,gap:reportCitationGapLabels[row.unverified]});continue;
    }
    const bases=prem.map(r=>keys.get(r.key));
    const derived=!e.note&&bases.length>0&&bases.every(p=>p?.note&&!p.row.stale&&!p.invalid)&&new Set(bases).size===bases.length;
    const gap=!e.note&&!derived&&(!row.linked||row.basedOn?.length||e.invalid);
    if(!e.note&&!derived&&!gap)continue;
    items.push({start:e.start,text:e.text,surface:e.surface,...(e.raw&&{raw:e.raw}),note:e.note,
      bases:derived?bases.map(p=>({text:p.text,note:p.note})):[],gap:gap?(e.invalid?"先前依据已失效，不能证明当前结果。":row.basedOn?.length?"推断所需的前提未全部对应到本版原文。":"本版没有这句话可核对的直接依据。"):undefined});
  }
  return items.length?{body,items,...(rich&&{richUnits:rich})}:undefined;
}

// The visible text must be the whole canonical publication or a unique contiguous
// excerpt at a line boundary. Re-index its own Markdown context (not just offsets).
export function readingView(model,text) {
  if(!model||typeof text!=="string"||!text)return;
  const body=model.body,base=body===text?0:unique(body,text);
  if(base<0||base&& !/[\r\n]/.test(body[base-1])||base+text.length<body.length&&!/[\r\n]/.test(body[base+text.length]))return;
  const units=plainReportStatementUnits(text,{legacyListItems:true}),items=[],unverified=[],marks=new Map(),sources=new Map();
  let rich=body===text?model.richUnits:undefined;
  const visibleShortQuote=visibleShortQuoteReader(text);
  const source=(note,idx,claim,surface)=>({n:note.n,kind:note.kind,limit:note.limit,idx,text:claim,surface,quote:visibleShortQuote(note.quote)});
  for(const i of model.items){
    const isRich=isRichReportStatementSurface(i.surface),at=i.start-base;
    const u=isRich?findRichReportStatement(rich??=richReportStatementUnits(text),i.text,i.raw,i.surface):exactReportStatementUnit(units,at,i.text);
    if(!u||u.surface!==i.surface||isRich&&u.start!==at||text.slice(at,at+u.chars)!==(isRich?i.raw:i.text))continue;
    if(i.unverified){
      unverified.push({claimId:i.claimId,text:i.text,surface:i.surface,...(i.raw&&{raw:i.raw}),reason:i.unverified});continue;
    }
    // Include a derivation only if all premises are verifiable in this same frozen version;
    // they need not all be in this particular excerpt.
    const idx=items.length;items.push(i);
    const numbers=i.note?[i.note.n]:i.bases.map(p=>p.note.n);
    marks.set(at,{idx,...(isRich&&{surface:i.surface}),numbers:[...new Set(numbers)],kind:i.note?"source":i.bases.length?"inference":"gap"});
    if(i.note&&!sources.has(i.note.n))sources.set(i.note.n,source(i.note,idx,i.text,i.surface));
    for(const b of i.bases)if(!sources.has(b.note.n))sources.set(b.note.n,source(b.note,idx,b.text));
  }
  return items.length||unverified.length?{items,marks,sources:[...sources.values()].sort((a,b)=>a.n-b.n),...(unverified.length&&{unverified})}:undefined;
}

// A matter can contain several executions publishing the very same words.
// The caller supplies only the selected publication's model; never search
// sibling versions, match a substring, or turn another sentence's note into proof.
export function publishedSummaryItem(model,text){
  if(!bounded(text)||!model||!Array.isArray(model.items))return;
  const matches=model.items.filter(item=>item.text===text);
  return matches.length===1?matches[0]:undefined;
}

export function exactSourceExcerpt(page,note){
  if(typeof page?.result!=="string")return "";
  const list=note.reportCitation?page.reportCitationExcerpts:note.claimId?page.assertionExcerpts:page.requirementExcerpts;
  const matches=Array.isArray(list)?list.filter(x=>x&&(note.reportCitation?x.claimId===note.claimId:
    note.claimId?x.factId===note.factId&&x.claimId===note.claimId:!!note.factId&&x.factId===note.factId)):[];
  return matches.length===1&&bounded(matches[0].text)?matches[0].text:"";
}

// Keep authenticated routes, raw responses, and grant IDs out of exported HTML.
export function staticReading(model,text){
  if(!model||typeof text!=="string"||!text||text.length>524288)return;
  let v=readingView(model,text);
  if(!v&&model.body!==text){
    const offset=unique(text,model.body);
    if(offset<0||offset&&!/[\r\n]/.test(text[offset-1])||offset+model.body.length<text.length&&!/[\r\n]/.test(text[offset+model.body.length]))return;
    v=readingView({body:text,items:model.items.filter(i=>unique(text,i.raw||i.text)===i.start+offset).map(i=>({...i,start:i.start+offset}))},text);
  }
  if(v)return {marks:v.marks,sources:v.sources.map(({n,kind,limit,text:claim,quote,surface})=>({n,kind,limit,surface,text:text.includes(claim)||v.items.some(i=>i.raw&&i.text===claim)?claim:"",...(quote?{quote}:{})})),
    ...(v.unverified?.length&&{unverified:v.unverified})};
}

// Display only the saved bounded count; do not print unsupported input or
// mistake a missing locator for a verdict or a coverage gap.
export function reportLocationNotice(version,id){
  const n=version?.hostReportCitationLocationMisses;
  return version?.id===id&&version?.hostAcceptance?.digest&&Number.isSafeInteger(n)&&n>0&&n<=64?
    `另有 ${n} 条已提交引用未能精确定位到本版完整结论，未显示依据编号。`:"";
}
