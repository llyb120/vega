// 400 and 120 characters are guidance, not delivery gates. Much higher
// limits protect storage/rendering without making models count ordinary answers.
export const DELIVERY_SUMMARY_MAX = 8000;
export const DELIVERY_NEXT_ACTION_MAX = 1000;
export const validDeliverySummary = value => typeof value === "string" && !!value.trim() && [...value].length <= DELIVERY_SUMMARY_MAX;

/** Only standalone receipts. "已核实 A …" or "未完成 …" can carry real information. */
export function isDeliveryStatusOnly(text) {
  const value = text.trim();
  if (/^(?:完整交付物)?(?:详见|见|请查看)任务详情[。！!.]*$/.test(value)) return true;
  return /^(?:(?:任务|报告|方案|清单)?(?:已|已经)?(?:全部)?(?:完成|交付|处理完毕|搞定)|(?:已|已经)(?:核实|修正|验证|核对)|done|completed)(?:[，,。！!\s]+(?:详见|见|请查看)任务详情)?[。！!.]*$/i.test(value);
}

/** Author-provided complete overview at the actual publication boundary.
 * A line in a paragraph, list or table cannot acquire overview authority. */
export function wholePublicationOverview(publication, candidate) {
  if(typeof publication!=="string"||typeof candidate!=="string"||!candidate.trim()||candidate!==candidate.trim())return false;
  return publication.trim()===candidate||publication.startsWith(candidate+"\n\n");
}

const clean = value => typeof value === "string" ? value.replace(/\r\n?/g, "\n").trim() : "";

/** Older accepted tasks may have caveats or a waiver but no quality field. */
export function isPartialDelivery(task) {
  return task?.deliveryQuality === "partial" || (task?.status === "done" &&
    (task.hadApprovedPartial === true || (Array.isArray(task.caveats) && task.caveats.some(item => clean(item)))));
}

// Only unwrap the exact suffix generated from this task's structured caveats.
// A similar heading in a report or a pasted example is ordinary Markdown.
export function withoutCaveats(raw, caveats) {
  if (!raw || !caveats.length) return raw;
  const block = "[注意事项 / 未验证项]\n" + caveats.map((text, i) => `${i + 1}. ${text}`).join("\n");
  const at = raw.lastIndexOf(block);
  if (at < 0 || (at && raw[at - 1] !== "\n")) return raw;
  const after = raw.slice(at + block.length);
  return !after || /^\n\[宿主 Git 审计\] [^\n]+$/.test(after) ? (raw.slice(0, at) + after).trim() : raw;
}

// Old workers sometimes wrapped a standalone receipt in a heading or bold
// markup. Normalize only the summary field. Never search a report for commands
// or try to extract a conclusion from one of its headings.
function normalizeSummary(original) {
  const unhead = text => text.replace(/^#{1,6}[ \t]+(?=\S)/, "");
  const text = unhead(original);
  const first = text.split("\n", 1)[0].trim();
  const label = first.replace(/^\*\*(.+)\*\*$/, "$1");
  if (isDeliveryStatusOnly(label)) return unhead(text.slice(first.length).trim()) || label;
  return text.replace(/^(?:已交付|已核实|已修正|已完成)[。！!]\s*(?=\S)/, "");
}

// Keep a whole accepted answer. A Markdown table need not have outer pipes.
function shortAnswer(text, maxChars = 400) {
  if (!text || text.length > maxChars * 2 || [...text].length > maxChars || isDeliveryStatusOnly(text)) return "";
  if (/^(?:#{1,6}\s|!\[)/.test(text) || /^[ \t]*(?:```|~~~|>|\|)/m.test(text)) return "";
  if (/^[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?$/m.test(text)) return "";
  return text;
}

/** Shared by the receipt, task report and final task-session message. */
export function deliveryAnswer(task) {
  const caveats = [...new Set((Array.isArray(task?.caveats) ? task.caveats : []).map(clean).filter(Boolean))];
  const partial = isPartialDelivery(task) || caveats.length > 0;
  const original = clean(task?.summary);
  const summary = normalizeSummary(original);
  const body = clean(task?.deliverable);
  const evidence = withoutCaveats(clean(task?.completion), caveats);
  const answer = shortAnswer(summary, DELIVERY_SUMMARY_MAX) || shortAnswer(body) || shortAnswer(evidence) ||
    (!body && !evidence && (!summary || isDeliveryStatusOnly(summary)) ? shortAnswer(clean(task?.result)) : "");
  return { answer, partial, caveats, summary, original };
}

// Historical receipts used this exact host placeholder when neither the
// summary nor the whole report fitted the original shortAnswer heuristic.
export const EMPTY_DELIVERY_RECEIPT = "完整报告请在任务详情中查看。";

const conclusionHeading = /^(?:结论|最终结论|核心结论|关键结论|主要结论|总体结论|真实结论|实际结论|摘要|执行摘要|总结|conclusions?|executive summary)$/i;
const pointsHeading = /^(?:短要点|简要结论|结论概述|关键要点|主要要点|报告要点|key findings|key takeaways)$/i;
const resultTableHeading = /^(?:结果|调查结果|调研结果|核查结果|检查结果|结果汇总|调查结论|调研结论|findings|results)$/i;
const actionHeading = /^(?:下一步(?:怎么做|行动|建议)?|后续(?:建议|行动|安排)|next steps?)$/i;
const exampleHeading = /示例|样例|反例|示范|引用|假设|演示|\b(?:examples?|samples?|template|counterexample|hypothetical|quoted?)\b/i;
const receiptHeading = value => value.trim().replace(/[：:]\s*$/, "");
// Trim only blank lines: leading four spaces or a tab may be Markdown code.
const receiptBlock = value => typeof value === "string" ? value.replace(/\r\n?/g,"\n").replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g,"") : "";
const statusBlock = text => text.trim().split(/\n\s*\n/).every(part =>
  part.trim() === EMPTY_DELIVERY_RECEIPT || isDeliveryStatusOnly(part.trim().replace(/^\*\*(.+)\*\*$/, "$1")));

// Display projection of the author's accepted text, not a new answer or
// verification. Only global report headings are candidates; a conclusion
// inside a sample, nested subsection, code or quotation is not a verdict.
function receiptSections(raw, legacy = false) {
  const sections = [], parents = [];
  let current = { title: "", level: 0, path: [], global: true, markdown: false, lines: [] }, fence = "", seenHeading = false, exampleLabel = false;
  const flush = () => { sections.push(current); };
  for (const line of receiptBlock(raw).split("\n")) {
    const opening = /^[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+)?(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (opening && opening[0] === fence[0] && opening.length >= fence.length && /^[ \t]*(?:`+|~+)\s*$/.test(line)) fence = "";
      continue;
    }
    if (opening) { fence = opening; current.lines.push("\u0000"); continue; }
    if (/^[ \t]*</.test(line)) { current.lines.push("\u0000"); break; }
    const match = /^(#{1,6})[ \t]+(.+?)\s*#*\s*$/.exec(line);
    const label = /^\*\*(.+?)\*\*\s*[：:]?\s*(.*)$/.exec(line)
      || /^([^\s：:][^：:\n]{0,39})[：:]\s*(.*)$/.exec(line);
    const title = receiptHeading(match?.[2] || label?.[1] || "");
    if(!legacy && label && exampleHeading.test(title))exampleLabel=true;
    if(match)exampleLabel=false;
    if (match || (label && (conclusionHeading.test(title) || actionHeading.test(title) || !legacy && pointsHeading.test(title)))) {
      flush();
      const level = match ? match[1].length : (parents.at(-1)?.level || 0) + 1;
      if (match) while (parents.length && parents.at(-1).level >= level) parents.pop();
      const global = !exampleLabel && (!parents.length || parents.length === 1 && parents[0].rootTitle) &&
        ![title,...parents.map(p=>p.title)].some(p=>exampleHeading.test(p));
      const rootTitle = !!match && !seenHeading && level === 1 && !exampleHeading.test(title);
      current = {title,level,path:parents.map(p=>p.title),global,markdown:!!match,lines:!match && label?.[2] ? [label[2]] : []};
      if(match){parents.push({title,level,rootTitle});seenHeading=true;}
    } else current.lines.push(line);
  }
  flush();
  return sections;
}

function safeReceiptBlock(text, max) {
  // Keep complete authored prose/ordinary lists, not tables, HTML, embeds,
  // or instructions quoted as examples. Inline citations/code remain intact.
  if (!text.trim() || text.length > max * 2 || [...text].length > max || statusBlock(text)
      || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f<>]|!\[|data:/i.test(text)
      || /^(?: {4,}|[ \t]*\t)|^[ \t]*(?:>|\||~~~|#{1,6}[ \t]|(?:[-+*]|\d+[.)])[ \t]+#{1,6}[ \t])/m.test(text)
      || /\|/.test(text)) return "";
  return text;
}
const sectionBlock = part => receiptBlock(part.lines.join("\n"));
const firstParagraph = part => sectionBlock(part).split(/\n\s*\n/, 1)[0];
function exactSection(sections, heading, max, visible) {
  const hits = sections.filter(part => part.global && heading.test(part.title));
  if (hits.length !== 1) return ""; // competing conclusions/alternatives
  const part=hits[0],at=sections.indexOf(part);
  if (part.markdown && sections[at + 1]?.level > part.level) return ""; // child sections would be omitted
  const text=safeReceiptBlock(sectionBlock(part),max);
  return text && visible(part,text,false) ? text : "";
}
function openingExcerpt(sections, visible, legacy = false) {
  const first=sections.find(part=>part.lines.some(line=>line.trim()));
  if(!first?.global || conclusionHeading.test(first.title) || actionHeading.test(first.title) || !legacy && pointsHeading.test(first.title))return ""; // no bypass of a refused conclusion
  // Include the whole first paragraph or nothing, not an isolated sentence.
  const text=safeReceiptBlock(firstParagraph(first),600);
  return text && visible(first,text,true) ? text : "";
}
const quoteReceipt = text => text.split("\n").map(line => "> " + line).join("\n");
// The table itself must unambiguously name subjects and conclusions. Preserve
// whole authored cells; never guess a verdict from an arbitrary data/example
// table or drop a separate caveat/status column. A source column is optional.
const topicColumn = /^(?:项目|事项|主题|核查项|核查项目|调查项|问题|类别|维度|需求|指标|item|topic|question|category)$/i;
const resultColumn = /^(?:结论|调查结论|调研结论|核查结论|核心结论|结论值|官网当前口径|官方当前口径|官方口径|当前口径|查证结果|调查结果|调研结果|核查结果|结果|finding|findings|conclusion|conclusions|result|results)$/i;
const sourceColumn = /^(?:出处|来源|原文出处|出处与原文|来源与原文|原文来源|数据来源|证据来源|source|sources|reference|references)$/i;
function tableCells(line) {
  if (!line.includes("|") || /^[ \t]|[\x00-\x1f\x7f<>]|!\[|data:/i.test(line)) return;
  // GFM uses an odd backslash count to escape a pipe, even inside code.
  // Keep the exact authored escape; only a genuinely unescaped pipe splits
  // a cell. Never treat a malformed or extra column as a result.
  const input=line.trimEnd(), cells=[];let cell="",slashes=0;
  for(const ch of input){
    if(ch==="|" && slashes%2===0){cells.push(cell);cell="";}
    else cell+=ch;
    slashes=ch==="\\"?slashes+1:0;
  }
  cells.push(cell);
  if(input.startsWith("|"))cells.shift();
  if(cells.at(-1)==="")cells.pop();
  for(let i=0;i<cells.length;i++)cells[i]=cells[i].trim();
  if (cells.some(v=>!v || (v.match(/`/g)||[]).length%2 || (v.match(/\[/g)||[]).length !== (v.match(/\]/g)||[]).length)) return;
  return cells;
}
// Inside a parsed cell, every pipe is escaped, so it cannot introduce
// another column or table. Evaluate the other prose safety rules unchanged.
const safeTableCell=(value,max)=>[...value].length<=max&&safeReceiptBlock(value.replace(/\\\|/g,"∣"),max);
function resultTable(sections, visible) {
  const hits=[];
  const explicit=sections.filter(part=>part.global&&conclusionHeading.test(part.title));
  if(explicit.length>1)return "";
  for(const part of sections){
    if(!part.global || part.title && !conclusionHeading.test(part.title) && !resultTableHeading.test(part.title) && !pointsHeading.test(part.title))continue;
    if(explicit.length && explicit[0]!==part)continue;
    if(part.lines.some(line=>line.includes("\u0000")))continue; // never bypass a refused explicit conclusion
    if(part.markdown && sections[sections.indexOf(part)+1]?.level>part.level)continue;
    for(let i=0;i<part.lines.length-1;i++){
      const header=tableCells(part.lines[i]), rule=tableCells(part.lines[i+1]);
      if(!header || !rule || header.length!==rule.length || ![2,3].includes(header.length) || !rule.every(x=>/^:?-{3,}:?$/.test(x)) || !topicColumn.test(header[0]) || !resultColumn.test(header[1]) || header.length===3&&!sourceColumn.test(header[2]))continue;
      // A table announced as an example, template or quote, or following
      // skipped embedded material, must never become the report's conclusions.
      if(part.lines.slice(0,i).some(line=>exampleHeading.test(line)||/\u0000|^[ \t]*(?:>|(?:[-+*]|\d+[.)])[ \t]+(?:#{1,6}|```|~~~))/.test(line)))continue;
      const rows=[];let j=i+2, valid=true;
      for(;j<part.lines.length&&part.lines[j].trim()&&part.lines[j].includes("|");j++){
        const cells=tableCells(part.lines[j]);
        if(!cells || cells.length!==header.length || cells.some(c=>!safeTableCell(c,1600))){valid=false;break;}
        rows.push(cells);
      }
      // Refuse ambiguous trailing non-blank material on the same Markdown
      // table; separate paragraphs and recognized headings remain intact.
      if(!valid || !rows.length || rows.length>20 || j<part.lines.length&&part.lines[j].trim())continue;
      // Historical quotation must validate the entire original section, not
      // merely a matching cell which may belong to a different version.
      if(!visible(part,sectionBlock(part),false))continue;
      const text=rows.map(c=>`- ${c[0]}：${c[1]}`).join("\n");
      if(!safeTableCell(text,2400))continue;
      hits.push({text,hasSource:header.length===3});
    }
  }
  return hits.length===1?hits[0]:undefined;
}

/** Recover a receipt from accepted author text only. For old snapshots,
 * require the exact complete body to exist in the published snapshot or,
 * if other parts were resolved/sanitized, the same whole structural section
 * (or opening paragraph) under the same heading ancestry. An identical word
 * or sentence in an unrelated section cannot authorize a new quotation. */
export function reportReceiptExcerpt(raw, visibleSource, legacy = false) {
  const body=receiptBlock(raw),sections=receiptSections(body,legacy);
  const published=receiptBlock(visibleSource);
  if(visibleSource!==undefined&&!published.trim())return "";
  const visibleParts=visibleSource!==undefined&&!published.includes(body)?receiptSections(published,legacy):undefined;
  const visible=(part,text,opening)=>{
    if(!visibleParts)return true;
    const peers=visibleParts.filter(p=>p.global&&p.level===part.level&&p.title===part.title&&JSON.stringify(p.path)===JSON.stringify(part.path));
    return peers.length===1&&(opening?firstParagraph(peers[0]):sectionBlock(peers[0]))===text;
  };
  const conclusion=exactSection(sections,conclusionHeading,1600,visible);
  const explicit=sections.some(part=>part.global&&conclusionHeading.test(part.title));
  const table=!legacy&&!conclusion?resultTable(sections,visible):undefined;
  const points=!legacy&&!explicit?exactSection(sections,pointsHeading,1600,visible):"";
  const opening=conclusion||table?.text||points||openingExcerpt(sections,visible,legacy);
  if(!opening)return "";
  const action=exactSection(sections,actionHeading,DELIVERY_NEXT_ACTION_MAX,visible);
  const title=conclusion?"报告结论（原文）":table?"报告要点（结论列原文）":points?"报告要点（原文）":"正文开头（原文节选）";
  const answer="**"+title+"**\n\n"+quoteReceipt(opening)+(table?.hasSource?"\n\n出处详见完整报告。":"");
  const additional=table&&points&&!opening.includes(points)?"\n\n**报告补充要点（原文）**\n\n"+quoteReceipt(points):"";
  return answer+additional+(action&&action!==opening&&!opening.includes(action)&&!additional.includes(action)
    ?"\n\n**下一步**：报告原文\n\n"+quoteReceipt(action):"");
}

/** Keep the accepted structured summary exactly as before. If the model
 * omitted it or supplied only a status/unsupported formatting, the published
 * report can still have an explicit conclusion. This fallback never changes
 * the summary used by validation, proof or immutable report versions. */
export function deliveryChatAnswer(task) {
  const existing = deliveryAnswer(task);
  if (existing.summary !== EMPTY_DELIVERY_RECEIPT && shortAnswer(existing.summary, DELIVERY_SUMMARY_MAX)) return existing.answer;
  const fromSummary = reportReceiptExcerpt(existing.original);
  const fromReport = reportReceiptExcerpt(task?.deliverable);
  // Prefer explicit authored conclusions to a short description of evidence.
  // A generic opening is only used in place of the old empty receipt.
  const explicit = /^\*\*报告(?:结论（原文）|要点（(?:结论列)?原文）)\*\*\n\n/;
  return [fromSummary, fromReport].find(text => text.startsWith("**报告结论（原文）**\n\n")) || [fromSummary, fromReport].find(text => explicit.test(text)) ||
    (existing.answer === EMPTY_DELIVERY_RECEIPT ? deliveryAnswer({ ...task, summary: "" }).answer : existing.answer) || fromSummary || fromReport || "";
}

/** Use a bounded, explicitly labelled excerpt when no complete short answer
 * exists. Never turn a fragment into a verdict or put embedded media, raw HTML
 * or an incomplete table on the chat timeline. Full Markdown stays on demand. */
export function reportExcerpt(raw) {
  const text = clean(raw);
  if (!text || isDeliveryStatusOnly(text)) return "";
  const lines = text.slice(0, 1200).split("\n");
  const heading = /^#{1,6}\s+(.+)$/;
  const title = lines[0].match(heading)?.[1];
  const fallback = title && title.length <= 150 && !/[<>]|!\[|data:/i.test(title) ? "**正文标题**\n\n> " + title : "";
  const start = lines.findIndex(line => line.trim() && !heading.test(line));
  if (start < 0) return fallback;
  const first = lines[start], rule = lines[start + 1] || "";
  const image = /^!\[([^<>[\]\n]{1,120})\]\(/.exec(first);
  if (image && !/data:|https?:/i.test(image[1])) return "**附图**\n\n> " + image[1];
  if (first.includes("|") && rule.includes("|") && /^[ |:-]+$/.test(rule)) {
    const rows = [first, rule];
    for (const line of lines.slice(start + 2, start + 4)) {
      if (!line.includes("|") || /!\[|<|data:/i.test(line) || rows.join("\n").length + line.length > 320) break;
      rows.push(line);
    }
    return rows.length > 2 && !/<|!\[|data:/i.test(first) ? "**表格节选**\n\n" + rows.join("\n") : fallback;
  }
  if (/^\s*(?:```|~~~)/.test(first)) {
    const snippet = [];
    for (const line of lines.slice(start + 1, start + 7)) {
      if (/```|~~~|data:|<|!\[/i.test(line) || snippet.join("\n").length + line.length > 280) break;
      snippet.push(line);
    }
    return snippet.join("").trim() ? "**代码节选**\n\n```\n" + snippet.join("\n") + "\n```" : fallback;
  }
  const paragraph = lines.slice(start).join("\n").split(/\n\s*\n/)[0].trim();
  if (/^\s*(?:```|~~~|>|\|)|!\[|<|data:/im.test(paragraph) || first.includes("|")) return fallback;
  // An unbroken first sentence is explicitly a fragment. Never cut through
  // a Markdown link, a URL or an inline code span.
  let excerpt = paragraph;
  if (paragraph.length > 300) {
    const prefix = [...paragraph.slice(0, 600)].slice(0, 280).join("").split(/\[|`|https?:\/\//i)[0];
    const stop = Math.max(prefix.lastIndexOf("。"), prefix.lastIndexOf(". "), prefix.lastIndexOf("！"), prefix.lastIndexOf("？"));
    if (!prefix.trim()) return fallback;
    excerpt = stop >= 0 ? prefix.slice(0, stop + 1) : prefix.trimEnd() + "…";
  }
  return "**正文节选**\n\n" + excerpt.split("\n").map(line => "> " + line).join("\n");
}
