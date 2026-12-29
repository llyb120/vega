import {renderMarkdown} from "../web/src/markdown.js";
// Coordinates count UTF-16 text units within one field's rendered text nodes,
// not the Markdown source or a content search (which would lose duplicates).
export const INTENT_LABELS={goal:"目标",acceptance:"验收标准",constraints:"限制条件",assumptions:"前提假设",counterexample:"反例（不应这样做）",change:"本次调整"} as const;
export type IntentField=keyof typeof INTENT_LABELS;
export type IntentAnchor={field:IntentField;start:number;length:number};
export type IntentNote={field:IntentField;start:number;quote:string;comment:string};
export const NOTE_LIMIT=20,QUOTE_LIMIT=1200,COMMENT_LIMIT=1000;
const unescapeText=(html:string)=>html.replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&quot;/g,'"').replace(/&amp;/g,"&");
const visible=(html:string)=>unescapeText(html.replace(/<[^>]*>/g,""));
export function intentAnnotationDocument(md:string):{html:string;plain:string}{
 const {html}=renderMarkdown(md,{report:true});
 const body=html.replace(/<div class="code-head">[\s\S]*?<\/div>/g,"").replace(/<details class="code-fold"><summary>.*?<\/summary>/g,"<details open>");
 return {html:body,plain:visible(body)};
}
type Source=Partial<Record<IntentField,string|undefined>> & {version?:number;revision?:number};
type Block={raw:string;plain:string;start:number;end:number};
// Split ONLY trusted output from the application Markdown renderer. Structural
// boundaries, including a sibling with exactly the same text, retain position.
function layout(md:string){
 const {html,plain}=intentAnnotationDocument(md),blocks:Block[]=[];
 let skeleton="",pos=0;
 for(const [i,raw] of html.split(/(<\/?(?:p|li|pre|h[1-6]|blockquote|tr|br|td|th)\b[^>]*>)/gi).entries()){
  const value=i%2?"":visible(raw);
  if(!value){skeleton+=raw;continue;}
  skeleton+="\x00";blocks.push({raw,plain:value,start:pos,end:pos+value.length});pos+=value.length;
 }
 return {plain,blocks,skeleton};
}
export function intentCorrectionSummary(notes:IntentNote[],source?:Source){
 const docs=new Map<IntentField,ReturnType<typeof layout>>();
 const coordinates=(n:IntentNote)=>{
  const md=source?.[n.field],end=n.start+n.quote.length,span="UTF-16 ["+n.start+", "+end+")";
  if(typeof md!=="string")return span;
  let doc=docs.get(n.field);if(!doc){doc=layout(md);docs.set(n.field,doc);}
  const first=doc.blocks.findIndex(b=>b.end>n.start),last=doc.blocks.findIndex(b=>b.end>=end);
  let nth=1,i=-1;while((i=doc.plain.indexOf(n.quote,i+1))>=0&&i<n.start)nth++;
  return "第"+(first+1)+(last===first?"":"至"+(last+1))+"段，所引原文第"+nth+"处，"+span;
 };
 return (source?"意图 V"+source.version+"（任务修订 "+source.revision+"）":"意图")+"批注：仅更正下面标出的原文，未批注的要求保持不变。保留原有条目顺序，位置以该字段渲染后的可见文字计。\n"+notes.map((n,i)=>(i+1)+". "+INTENT_LABELS[n.field]+"（"+coordinates(n)+"） · 原文："+JSON.stringify(n.quote)+"\n   更正："+n.comment).join("\n");
}
export function parseIntentNotes(raw:unknown):IntentNote[]|undefined{
 if(!Array.isArray(raw)||!raw.length||raw.length>NOTE_LIMIT)return;
 const seen=new Set<string>(),notes:IntentNote[]=[];
 for(const n of raw){
  if(!n||typeof n!=="object"||Array.isArray(n)||Object.keys(n).length!==4||typeof n.field!=="string"||!Object.hasOwn(INTENT_LABELS,n.field)||
    !Number.isSafeInteger(n.start)||n.start<0||typeof n.quote!=="string"||!n.quote.trim()||n.quote.length>QUOTE_LIMIT||
    typeof n.comment!=="string"||!n.comment.trim()||n.comment.length>COMMENT_LIMIT)return;
  const k=JSON.stringify([n.field,n.start,n.quote]);if(seen.has(k))return;seen.add(k);
  notes.push({field:n.field,start:n.start,quote:n.quote,comment:n.comment.trim()});
 }
 return intentCorrectionSummary(notes).length<=8000?notes:undefined;
}
export function intentNoteAnchorsMatch(source:Partial<Record<IntentField,string|undefined>>|undefined,notes:IntentNote[]){
 if(!source)return false;const docs=new Map<IntentField,string>();
 return notes.every(n=>{const md=source[n.field];if(typeof md!=="string"||!md.trim())return false;
  if(!docs.has(n.field))docs.set(n.field,intentAnnotationDocument(md).plain);
  return docs.get(n.field)!.slice(n.start,n.start+n.quote.length)===n.quote;
 });
}

// Each UTF-16 unit is paired with its inline markup. For example an old
// link outside the selection may not silently point at a different URL.
function richUnits(raw:string){
 const stack:string[]=[],units:string[]=[],opaque:string[]=[];
 let style="";
 for(const part of raw.match(/<[^>]*>|[^<]+/g)||[]){
  if(part[0]==="<"){
   if(/^<\//.test(part))stack.pop();
   else if(/\/>$|^<(?:img|hr|input|source|wbr)\b/i.test(part)){opaque.push(part);continue;}
   else stack.push(part);
   style=JSON.stringify(stack);continue;
  }
  const text=unescapeText(part);for(let i=0;i<text.length;i++)units.push((style||"[]")+"\x00"+text[i]);
 }
 return {units,opaque:JSON.stringify(opaque)};
}
// Bounded monotone search for each immutable run between two selections.
// Prefix and suffix are not searches: they must remain at their own edge.
function findRun(hay:string[],needle:string[],start:number,limit:number){
 if(!needle.length)return start;
 const pi=Array<number>(needle.length).fill(0);
 for(let i=1,j=0;i<needle.length;i++){while(j&&needle[i]!==needle[j])j=pi[j-1];if(needle[i]===needle[j])j++;pi[i]=j;}
 for(let i=start,j=0;i<limit;i++){while(j&&hay[i]!==needle[j])j=pi[j-1];if(hay[i]===needle[j])j++;if(j===needle.length)return i-j+1;}
 return -1;
}
export function preservesUnannotatedBlocks(before:string,after:string,ranges:IntentAnchor[]){
 const old=layout(before),next=layout(after);
 if(old.skeleton!==next.skeleton||old.blocks.length!==next.blocks.length)return false;
 return old.blocks.every((block,i)=>{
  const other=next.blocks[i];
  if(block.raw===other.raw)return true;
  const holes:{start:number;end:number}[]=[];
  for(const range of [...ranges].sort((a,b)=>a.start-b.start)){
   const start=Math.max(0,range.start-block.start),end=Math.min(block.plain.length,range.start+range.length-block.start);
   if(start>=end)continue;
   const last=holes.at(-1);if(last&&start<=last.end)last.end=Math.max(last.end,end);else holes.push({start,end});
  }
  if(!holes.length)return false;
  const a=richUnits(block.raw),b=richUnits(other.raw);if(a.opaque!==b.opaque)return false;
  const prefix=holes[0].start,suffix=a.units.length-holes.at(-1)!.end,limit=b.units.length-suffix;
  if(prefix+suffix>b.units.length)return false;
  for(let j=0;j<prefix;j++)if(a.units[j]!==b.units[j])return false;
  for(let j=0;j<suffix;j++)if(a.units[a.units.length-suffix+j]!==b.units[limit+j])return false;
  let pos=prefix;
  for(let j=1;j<holes.length;j++){
   const keep=a.units.slice(holes[j-1].end,holes[j].start),at=findRun(b.units,keep,pos,limit);
   if(at<0)return false;pos=at+keep.length;
  }
  return true;
 });
}
