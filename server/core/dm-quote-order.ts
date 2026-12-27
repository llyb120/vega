// Receipt order is a display fact, not a language-model guess. Recognize a
// bounded set of common explicit enumeration marks; an unrecognized visible
// sequence must not silently degrade to the order of stored cards.
const numerals="0-9一二三四五六七八九十两壹贰貳叁參肆伍陆陸柒捌玖拾";
const numeric=`[${numerals}]+`;
const chineseDigit:Record<string,string>={两:"二",壹:"一",贰:"二",貳:"二",叁:"三",參:"三",肆:"四",伍:"五",陆:"六",陸:"六",柒:"七",捌:"八",玖:"九",拾:"十"};
export function quoteOrdinalNumber(text:string){
  const n=text.normalize("NFKC").replace(/[两壹贰貳叁參肆伍陆陸柒捌玖拾]/g,c=>chineseDigit[c]||c);
  if(/^\d{1,2}$/.test(n))return Number(n);
  const digits="一二三四五六七八九",num=(x:string)=>x?digits.indexOf(x)+1:0;
  if(n.length===1)return n==="十"?10:num(n);
  const p=n.split("十");if(p.length!==2||p.some(x=>x.length>1)||p.some(x=>x&&!num(x)))return 0;
  return (num(p[0])||1)*10+(num(p[1])||0);
}
export const comparableQuoteText=(text:string)=>text.normalize("NFKC").replace(/\\([.、()[\]#*_-])/g,"$1").replace(/[*_`~]+/g,"").replace(/\s+/g," ").trim();
function literalName(plain:string,name:string){
  if(!name)return false;
  // ASCII names/IDs must appear as a literal token, not a substring of a
  // different resource name. Chinese labels remain exact literal matches.
  const escape=name.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
  const left=/^[A-Za-z0-9_]/.test(name)?"(?:^|[^A-Za-z0-9_])":"",right=/[A-Za-z0-9_]$/.test(name)?"(?=$|[^A-Za-z0-9_])":"";
  return new RegExp(left+escape+right,"u").test(plain);
}
export function mentionsQuoteLabel(text:string,label:string){
  return typeof label==="string"&&literalName(comparableQuoteText(text),comparableQuoteText(label));
}
// Numbering normalization may recognize display punctuation, but must never
// establish identity by folding underscores, compatibility characters or
// other meaningful characters of a resource name.
function exactQuoteLabel(raw:string,label:string){
  return typeof label==="string"&&literalName(raw,label.trim());
}
const markers=[
  new RegExp(`^第\\s*(${numeric})\\s*(?:项|条|个|点|题)\\s*[:、.]?\\s*(.*)$`),
  new RegExp(`^(?:项目|事项|条目|任务|选项|题)\\s*(${numeric})\\s*[:、.]\\s*(.*)$`),
  ...[["\\(","\\)"],["\\[","\\]"],["【","】"]].map(([a,b])=>new RegExp(`^${a}\\s*(${numeric})\\s*${b}\\s*[:、.]?\\s*(.*)$`)),
  new RegExp(`^(${numeric})\\s*[.、:)]\\s*(.*)$`),
];
// Unknown ordinal marks (letters, Roman numerals, unsupported numeral systems,
// alternate explicit separators or labels). These look ordered even though the
// supported grammar cannot certify a position. Never treat them as plain prose.
const suspicious=/^(?:第\s*[\p{N}一二三四五六七八九十零〇两廿卅百千甲乙丙丁壹贰貳叁參肆伍陆陸柒捌玖拾]+\s*(?:项|条|个|点|题|章|节)|(?:项目|事项|条目|任务|选项|题)\s*[\p{N}一二三四五六七八九十零〇两廿卅百千甲乙丙丁壹贰貳叁參肆伍陆陸柒捌玖拾]+\s*[:、.]|[\[(【]\s*(?:[\p{N}一二三四五六七八九十零〇两廿卅百千甲乙丙丁戊己庚辛壬癸壹贰貳叁參肆伍陆陸柒捌玖拾]+|(?:[A-Za-z]|[IVXLCDMivxlcdm]{2,6}))\s*[\])】]|(?:[\p{N}一二三四五六七八九十零〇两廿卅百千甲乙丙丁戊己庚辛壬癸壹贰貳叁參肆伍陆陸柒捌玖拾]+|(?:[A-Za-z]|[IVXLCDMivxlcdm]{2,6}))\s*[.、:)/\-\]】]|#\s*\d+\s|\p{No}|\p{Nl})/u;
function circled(text:string){
  return text.replace(/([0-9])\uFE0F?\u20E3/g,"($1)").replace(/[①-⑳㉑-㉟㊱-㊿❶-❿➀-➉➊-➓]/g,c=>{
    const code=c.codePointAt(0)!,normalized=c.normalize("NFKC");
    const n=/^\d+$/.test(normalized)?Number(normalized):code>=0x278a?code-0x278a+1:code>=0x2780?code-0x2780+1:code-0x2776+1;
    return `(${n})`;
  });
}
function visibleLine(raw:string){
  let text=circled(raw).normalize("NFKC").trim().replace(/^(?:>\s*)+/,"").replace(/^#{1,6}\s+/,"");
  let bullet=false;
  // Preserve the fact of an unordered list while stripping its Markdown
  // presentation. Bold markers around the number do not define a new order.
  while(/^[-+*•●▪◦]\s+/.test(text)){bullet=true;text=text.replace(/^[-+*•●▪◦]\s+/,"").trim();}
  return {text:comparableQuoteText(text),bullet};
}
type Entry={ordinal:number;body:string};
function prefixEntry(text:string,titles:readonly string[]):Entry|"unknown"|undefined{
  // A standalone decimal price is not a numbered heading. A dotted numeric
  // prefix of a card-labelled line may be a nested list: it needs clarification.
  if(/^\d+\.\d/.test(text))return titles.some(t=>mentionsQuoteLabel(text,t))||/^\d+\.\d+\./.test(text)?"unknown":undefined;
  if(/^\d{4}-\d{1,2}-\d{1,2}(?:\s|$|[。；;，,])/.test(text)||/^\d{1,2}:\d{2}(?:\s|$|[。；;，,])/.test(text))return;
  for(const pattern of markers){
    const m=pattern.exec(text);if(m)return {ordinal:quoteOrdinalNumber(m[1]),body:m[2]};
  }
  // A short bare number separated by space can still be a visible list when
  // it actually labels a card. Do not mistake unrelated numeric facts/dates
  // for an enumeration; labels with unknown numeral alphabets stay ambiguous.
  const spaced=/^(\d{1,2}|[一二三四五六七八九十两]{1,3})\s+(.+)$/.exec(text);
  if(spaced&&titles.some(t=>mentionsQuoteLabel(spaced[2],t)))return {ordinal:quoteOrdinalNumber(spaced[1]),body:spaced[2]};
  const other=/^([A-Za-z]|[IVXLCDMivxlcdm]{2,6}|[甲乙丙丁戊己庚辛壬癸]|[\p{No}\p{Nl}])\s+(.+)$/u.exec(text);
  if(other&&titles.some(t=>mentionsQuoteLabel(other[2],t)))return "unknown";
  return suspicious.test(text)?"unknown":undefined;
}
type DisplayRow={body:string;raw:string};
type TableRow=DisplayRow&{first:string;mark:Entry|"unknown"|undefined};
type VisibleTable={rows:TableRow[];ordinalHeader:boolean;projectHeader:boolean;header:boolean};
const ordinalHeader=/^(?:序号|编号|项目序号|No\.?|Index|#)$/i;
const projectHeader=/^(?:项目|事项|项目名|事项名|名称|商品|服务|对象|条目|任务|产品|item|project|name|product|service)$/i;
const tableCells=(line:string)=>line.slice(1).replace(/\|$/," ").split("|").map(s=>s.trim());
const tableSeparator=(cells:string[])=>cells.length>0&&cells.every(s=>/^:?-+:?$/.test(s));
export function compatibleQuoteOrder(text:string,titles:readonly string[]){
  if(/<\/?(?:ol|li)(?:\s[^>]*)?>/i.test(text))return false;
  const numbered:(Entry&{raw:string})[]=[],bullets:DisplayRow[]=[],plainNames:DisplayRow[]=[];
  const matches=(row:DisplayRow,i:number)=>!!titles[i]?.trim()&&mentionsQuoteLabel(row.body,titles[i])&&exactQuoteLabel(row.raw,titles[i])&&
    !titles.some((title,j)=>j!==i&&(mentionsQuoteLabel(row.body,title)||exactQuoteLabel(row.raw,title)));
  const hasName=(row:DisplayRow)=>titles.some(t=>mentionsQuoteLabel(row.body,t)||exactQuoteLabel(row.raw,t));
  let table:VisibleTable|undefined;
  const finishTable=()=>{
    if(!table)return true;
    const {rows,ordinalHeader,projectHeader,header}=table;table=undefined;
    // Non-project tables remain ordinary context. A real project table or a
    // table whose visible rows actually name the quoted cards establishes an
    // additional ordering constraint, even without a numbered first column.
    const exactNamedCell=rows.some(row=>row.raw.split("|").some(cell=>titles.some(title=>
      comparableQuoteText(cell)===comparableQuoteText(title)&&exactQuoteLabel(cell,title))));
    const completeNamedRows=rows.length===titles.length&&titles.every(title=>rows.filter(row=>exactQuoteLabel(row.raw,title)).length===1);
    if(!ordinalHeader&&!projectHeader&&!exactNamedCell&&!completeNamedRows)return true;
    if(rows.length!==titles.length||!rows.every(matches))return false;
    const hasOrdinal=ordinalHeader||rows.some(r=>r.mark!==undefined)||(!header&&rows.every(r=>new RegExp(`^${numeric}$`).test(r.first)));
    if(!hasOrdinal)return true;
    return rows.every((r,i)=>r.mark==="unknown"?false:r.mark?r.mark.ordinal===i+1:
      (ordinalHeader||!header)&&new RegExp(`^${numeric}$`).test(r.first)&&quoteOrdinalNumber(r.first)===i+1);
  };
  const lines=text.split(/\r?\n/);
  for(const [index,raw] of lines.entries()){
    const {text:line,bullet}=visibleLine(raw);
    if(line.startsWith("|")){
      const cells=tableCells(line),first=cells[0]||"";
      table??={rows:[],ordinalHeader:false,projectHeader:false,header:false};
      if(tableSeparator(cells))continue;
      const next=visibleLine(lines[index+1]||"").text;
      if(!table.rows.length&&!table.header&&(next.startsWith("|")&&tableSeparator(tableCells(next))||ordinalHeader.test(first)||cells.some(c=>projectHeader.test(c)))){
        table.ordinalHeader=ordinalHeader.test(first);table.projectHeader=cells.some(c=>projectHeader.test(c));table.header=true;
        continue;
      }
      const mark=prefixEntry(first,titles);
      table.rows.push({raw,body:mark&&mark!=="unknown"?[mark.body,...cells.slice(1)].join(" "):cells.join(" "),first,mark});
      continue;
    }
    if(!finishTable())return false;
    if(!line)continue;
    // An inline or nested numbered sequence is not a proved line-by-line
    // mapping. Detect visible enumeration after separators as ambiguity.
    if(line.split(/[:：；;，,]/).slice(1).some(part=>!!prefixEntry(part.trim(),titles)))return false;
    // Adjacent inline markers without punctuation are also ambiguous. Limit
    // examination to plausible structural prefixes, not every word of prose.
    for(const m of line.matchAll(/\s+(?=(?:第|[\p{N}一二三四五六七八九十零〇两廿卅甲乙丙丁壹贰貳叁參肆伍陆陸柒捌玖拾]+[.、:)\]】]|[\[(【][\p{N}一二三四五六七八九十]|[A-Za-z][.、)]))/gu)){
      if(prefixEntry(line.slice(m.index!+m[0].length),titles))return false;
    }
    const marked=prefixEntry(line,titles);
    if(marked==="unknown")return false;
    if(marked)numbered.push({...marked,raw});
    else if(bullet)bullets.push({body:line,raw});
    else if(titles.some(title=>comparableQuoteText(title)&&line.startsWith(comparableQuoteText(title))&&mentionsQuoteLabel(line,title)))plainNames.push({body:line,raw});
  }
  if(!finishTable())return false;
  const linkedBullets=bullets.filter(hasName);
  if(numbered.length&&(numbered.length!==titles.length||!numbered.every((entry,i)=>entry.ordinal===i+1&&matches(entry,i))))return false;
  if(linkedBullets.length&&(bullets.length!==titles.length||!bullets.every(matches)))return false;
  // Plain explanatory prose stays on the original card-order path. Only an
  // entire additional one-name-per-line list can contradict that order.
  if(plainNames.length===titles.length&&titles.every(title=>plainNames.filter(row=>mentionsQuoteLabel(row.body,title)).length===1)&&!plainNames.every(matches))return false;
  return true;
}
