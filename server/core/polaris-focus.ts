import { extname } from "node:path";
export type SourceRange=[number,number];
export function architectureQuery(task:string){return /架构|主链路|整体|工作原理|怎么实现|如何实现|入口|\boverview\b|\barchitecture\b/i.test(task);}
/** A code identifier such as implementationDesign is not an instruction
 * to return the implementation body. Location requests remain narrow unless
 * the user explicitly asks for the body or dependency trace as well. */
export function locationOnlyQuery(task:string){
  const location=/定位|位置|在哪|\bwhere\b|\blocations?\b/i.test(task);
  const expanded=/完整(?:实现|代码|函数|正文)|(?:展开|返回|查看|给出)(?:完整)?(?:实现|正文|函数体)|调用链|依赖实现|\b(?:full|complete)\s+(?:implementation|body)\b|\b(?:show|return|include)\s+(?:the\s+)?(?:implementation|body|dependencies)\b/i.test(task);
  // A change request may also ask where the behavior lives. Match an
  // affirmative instruction at a clause boundary, not identifiers or negations.
  const change=/(?:^|[。！？；，,;!\n])\s*(?:(?:请|帮我|请帮我|同时|并|再|直接)\s*){0,3}(?:修复|更改|改造|新增|修改|重构)(?!位置|点|处|记录|历史|说明)|(?:^|[.!?;\n])\s*(?:please\s+)?(?:fix|refactor|implement|modify|change)\s+\S/i.test(task);
  return location&&!expanded&&!change;
}
export function explicitCodeNames(task:string,limit=12):string[]|undefined{
  const names=new Set<string>();
  for(const m of task.matchAll(/[A-Za-z_$][\w$]{2,79}/g)){
    const start=m.index!,end=start+m[0].length;
    if(/[\w$./:\\-]/.test(task[start-1]||"")||/[\w$./:\\-]/.test(task[end]||""))continue;
    const quoted=task[start-1]==="`"&&task[end]==="`";
    if(!quoted&&!m[0].includes("_")&&!/[A-Z]/.test(m[0].slice(1)))continue;
    names.add(m[0]);if(names.size>limit)return;
  }
  return [...names];
}
// Conservative bounded ordinary function-body proof. Complex unsupported
// signatures retain the original heuristic range rather than guessed proof.
export function completeBodyEnd(lines:readonly string[],start:number,kind:string,file:string):number|undefined{
  const ext=extname(file).toLowerCase();
  if(!["fn","func","method","def"].includes(kind)||start<1||start>lines.length)return;
  const endAt=Math.min(lines.length,start+1999);
  let bytes=0;
  if(ext===".py"){
    const first=lines[start-1],base=first.match(/^\s*/)?.[0].length??0;if(!/^\s*(?:async\s+)?def\b.*:\s*$/.test(first))return;
    let end=start,seen=false;
    for(let n=start+1;n<=endAt;n++){const l=lines[n-1];bytes+=Buffer.byteLength(l)+1;if(bytes>64*1024||/"""|'{3}/.test(l))return;if(!l.trim())continue;
      if((l.match(/^\s*/)?.[0].length??0)<=base)return seen?end:undefined;seen=true;end=n;}
    return seen&&endAt===lines.length?end:undefined;
  }
  if(![".ts",".tsx",".js",".jsx",".mts",".cts",".mjs",".cjs",".rs",".go"].includes(ext))return;
  let quote="",block=0,raw="",escaped=false,paren=0,bracket=0,seenParams=false,opened=false,depth=0;
  for(let n=start;n<=endAt;n++){
    const l=lines[n-1];bytes+=Buffer.byteLength(l)+1;if(bytes>64*1024||!opened&&n>start+32)return;
    for(let i=0;i<l.length;i++){
      const ch=l[i],next=l[i+1];
      if(raw){if(l.startsWith(raw,i)){i+=raw.length-1;raw="";}continue;}
      if(block){if(ch==="*"&&next==="/"){block--;i++;}else if(ext===".rs"&&ch==="/"&&next==="*"){block++;i++;}continue;}
      if(quote){if(escaped){escaped=false;continue;}if(ch==="\\"&&!(ext===".go"&&quote==="`")){escaped=true;continue;}
        if(quote==="`"&&ext!==".go"&&ch==="$"&&next==="{")return;
        if(ch===quote)quote="";continue;}
      if(ch==="/"&&next==="/")break;
      if(ch==="/"&&next==="*"){block=1;i++;continue;}
      // The lightweight body proof does not infer regex/division grammar.
      // Leave complex JS/TS bodies on the truthful partial-range path.
      if(ch==="/"&&/^[.](?:[cm]?[jt]sx?)$/.test(ext))return;
      if(ext===".rs"&&ch==="r"&&!/[\w]/.test(l[i-1]||"")){
        const m=/^r(#{0,32})"/.exec(l.slice(i));if(m){raw='"'+m[1];i+=m[0].length-1;continue;}
      }
      if(ext===".rs"&&ch==="'"&&/^'[A-Za-z_]\w*/.test(l.slice(i))&&l[i+2]!=="'")continue;
      if(ch==="'"||ch==='"'||ch==="`"){quote=ch;continue;}
      if(!opened){
        if(ch==="("){paren++;seenParams=true;}else if(ch===")"){if(--paren<0)return;}
        else if(ch==="[")bracket++;else if(ch==="]"){if(--bracket<0)return;}
        else if(ch===";"&&paren===0&&bracket===0)return;
        else if(ch==="{"&&seenParams&&paren===0&&bracket===0){
          if(/^[.](?:[cm]?[jt]sx?)$/.test(ext)&&/[:<]\s*$/.test(l.slice(0,i)))return;
          if(ext===".go"&&/\b(?:struct|interface)\s*$/.test(l.slice(0,i)))return;
          opened=true;depth=1;
        }
        continue;
      }
      if(ch==="{")depth++;
      else if(ch==="}"&&--depth===0){if(!/^\s*;?\s*(?:\/\/.*)?$/.test(l.slice(i+1)))return;return n;}
    }
    if(quote&&quote!=="`")return;
  }
}
export function mergeOverlappingHelpers(primary:readonly SourceRange[],helpers:readonly SourceRange[]){
  const out=primary.map(r=>[...r] as SourceRange),separate:SourceRange[]=[];
  for(const helper of helpers){let [lo,hi]=helper;const overlaps:number[]=[];
    for(let i=0;i<out.length;i++)if(out[i][0]<=hi&&out[i][1]>=lo){overlaps.push(i);lo=Math.min(lo,out[i][0]);hi=Math.max(hi,out[i][1]);}
    if(overlaps.length){const first=overlaps[0];out[first]=[lo,hi];for(let i=overlaps.length-1;i>0;i--)out.splice(overlaps[i],1);}
    else separate.push([lo,hi]);
  }
  return {primary:out,helpers:separate};
}
export function subtractRanges(source:readonly SourceRange[],covered:readonly SourceRange[]):SourceRange[]{
  let result=source.map(r=>[...r] as SourceRange);
  for(const [lo,hi] of covered){const next:SourceRange[]=[];for(const [a,b] of result){
    if(b<lo||a>hi)next.push([a,b]);else{if(a<lo)next.push([a,lo-1]);if(b>hi)next.push([hi+1,b]);}}
    result=next;}
  return result;
}
