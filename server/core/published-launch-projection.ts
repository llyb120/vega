// A publication overview is determined at the actual author boundary, not by
// matching an arbitrary paragraph sub-line, table cell, or example.
import { isDeliveryStatusOnly,wholePublicationOverview } from "../../shared/task-delivery.js";
import { sanitizeUserFacingPhaseAuditText } from "../../shared/phase-audit-display";

export type FrozenLaunchPublication={lead?:string;limits:string[];limitsComplete:boolean};
type FrozenText={text:string;body?:string;reportCaveats?:string[];launchPublication?:FrozenLaunchPublication};
type LaunchProjection={text:string;excerptOnly:boolean;lead?:string;limits:string[];richText:string;publicationNotes?:string;
  unconfirmedLimits?:true;needsFullVersionRead?:true;richNeedsFullVersionRead?:true;initialPublicationExcerpt?:string;publicationChars?:number};
const clean=(v:unknown)=>typeof v==="string"?v.trim():"";

/** Precisely identify only the paragraph-separated wrapper generated around
 * the immutable body. Do not search arbitrary headings or strip prose out of
 * a table: an ambiguous wrapper remains ordinary report content. */
function envelope(text:string,body:string) {
  if(!body)return;
  const i=text.indexOf(body);
  if(i<0||text.indexOf(body,i+1)>=0)return;
  const before=text.slice(0,i),after=text.slice(i+body.length);
  if(before&&!before.endsWith("\n\n")||after&&!after.startsWith("\n\n"))return;
  const lead=before.trim(),notes=after.trim();
  if(notes&&!/^(?:注意事项|附件)\n/.test(notes))return;
  return {lead,notes};
}

const usable=(s:string)=>!!s&&s.length<=1000&&!isDeliveryStatusOnly(s);
const unique=(a:string[])=>[...new Set(a.filter(Boolean))];

/** Capture the author fields at the actual immutable snapshot write. Once a
 * report exists, later mutations of task.summary/caveats must never become
 * its author fields. If a legacy formatter cannot bind a limit to the
 * publication, retain uncertainty rather than claiming all limits verified. */
export function captureLaunchPublication(row:FrozenText,author:{summary?:unknown;caveats?:unknown},trustedAuthor:boolean):FrozenLaunchPublication {
  const text=clean(row.text),candidate=clean(author.summary);
  const lead=trustedAuthor&&usable(candidate)&&wholePublicationOverview(text,candidate)?candidate:undefined;
  const structured=Array.isArray(row.reportCaveats)?row.reportCaveats.map(clean).filter(Boolean):[];
  const declared=Array.isArray(author.caveats)?author.caveats.map(clean).filter(Boolean):[];
  // An explicitly passed same-call host author envelope is stronger than a
  // guessed match in prose. Its structured limits are the actual author list,
  // including ones already embedded in the report. A legacy/inferred caller
  // cannot upgrade an arbitrary matching sentence into an authored caveat.
  return {...(lead&&{lead}),limits:unique([...structured,...(trustedAuthor?declared:[])]),
    limitsComplete:trustedAuthor||declared.every(c=>structured.includes(c))&&Array.isArray(row.reportCaveats)};
}

/** The exact immutable publication text (the raw body separately retained by
 * a legacy snapshot if needed) and explicit same-version author limits. This
 * is not a transcript or a reconstruction from current live task fields. */
export function publishedReadDocument(row:FrozenText) {
  const text=sanitizeUserFacingPhaseAuditText(clean(row.text)),body=sanitizeUserFacingPhaseAuditText(clean(row.body));
  const complete=(!body||envelope(text,body)||text===body)?(text||body):[text,body].filter(Boolean).join("\n\n");
  const limits=unique([...(row.reportCaveats||[]).map(clean),...(row.launchPublication?.limits||[]).map(clean)]);
  return complete+(limits.length?"\n\n[本版明确限制（冻结作者字段）]\n"+limits.map(c=>"- "+c).join("\n"):"");
}
/** One frozen result projection for compact and rich launch paths. The latter
 * may still load legacy chain metadata, but must not replace an exact result
 * with mutable task fields or silently drop any stored publication caveats. */
export function projectPublishedLaunch(row:FrozenText,currentLimits:unknown):LaunchProjection {
  const text=clean(row.text),body=clean(row.body),sanitized=sanitizeUserFacingPhaseAuditText(body);
  const wrapper=envelope(text,sanitized),notes=wrapper?.notes||"";
  const archived=Array.isArray(row.reportCaveats)?row.reportCaveats.map(clean).filter(Boolean):[];
  const current=Array.isArray(currentLimits)?currentLimits.map(clean).filter(Boolean):[];
  // Old versions did not freeze author fields. The full immutable envelope is
  // still authoritative. Current mutable summaries are categorically excluded;
  // current mutable limits can be shown only with a whole exact frozen match.
  const captured=row.launchPublication;
  const limits=unique([...archived,...(captured?.limits||[])]);
  // Mutable current notes are not proof of what was originally published.
  // Do not identify arbitrary report sub-lines/cells as author caveats.
  const unknownLimits=!!captured&&!captured.limitsComplete||current.some(c=>!limits.includes(c));
  const lead=captured?.lead&&usable(captured.lead)&&wholePublicationOverview(text,captured.lead)?captured.lead:undefined;
  const full=(!body||wrapper||text===body)?(text||body):[text,body].filter(Boolean).join("\n\n");
  // If the complete publication is short, transfer it intact (including its
  // lead and footer). Longer reports use a positively captured lead only if
  // authored explicit limits are complete. No opener is promoted to summary.
  const common={limits,richText:full.length<=16000?full:(lead||"本版原文较长，需按实际问题读取完整版本。"),...(full.length>16000&&{richNeedsFullVersionRead:true as const}),...(notes&&{publicationNotes:notes}),...(unknownLimits&&{unconfirmedLimits:true as const})};
  if(full.length<=1000&&full)return {...common,text:full,excerptOnly:false,lead};
  if(lead&&captured?.limitsComplete&&!unknownLimits)return {...common,text:lead,excerptOnly:true,lead};
  // The older/ambiguous archive itself can be sufficient. Keep all immutable
  // text up to the bounded full-read budget rather than guessing a conclusion.
  if(full&&full.length<=16000)return {...common,text:full,excerptOnly:false,lead};
  const document=publishedReadDocument(row);
  return {...common,text:lead||"本版完整原文较长，尚不能安全提取一个独立结论。",excerptOnly:true,lead,
    // Offer honest original context without forcing another request for facts
    // that happen to be in the first page. Never call this a conclusion.
    initialPublicationExcerpt:document.slice(0,document.charCodeAt(1600)>=0xDC00&&document.charCodeAt(1600)<=0xDFFF?1599:1600),publicationChars:document.length,
    needsFullVersionRead:true as const,unconfirmedLimits:true as const};
}
