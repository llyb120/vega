import { posix } from "node:path";
import type { PolarisDependencyRequest, PolarisDependencyResult, PolarisDependencyRange } from "./polaris-dependency-contract";

/** Bounded lexical proof, not runtime dispatch. No filesystem access: all
 * external source is supplied by the admitted catalog/read capability. */
const JS_EXT=new Set([".ts",".mts",".cts",".js",".mjs",".cjs"]);
const IMPORT_EXT=[...JS_EXT,".tsx",".jsx",".json",".vue",".d.ts"];
const MAX_FILE_BYTES=512*1024, MAX_SCOPE_BYTES=64*1024;
const ID=/^[A-Za-z_$][\w$]*$/;
const keywords=new Set(["if","for","while","switch","catch","return","throw","new","await","super","this","typeof","void","delete","function","class","import","export","async","let","const","var","in","of","instanceof","else","try","finally","do","eval","with","yield","break","continue","constructor"]);
const modNames=new Set(["public","private","protected","async","static","override","abstract","declare","readonly","get","set","accessor"]);
const plainMods=new Set(["public","private","protected","async"]);
const control=new Set(["if","for","while","switch","catch"]);
const rxOpen=new Set(["=","(","[","{",",",":",";","return","throw","case","=>","!","?","&&","||","??","==","===","!=","!==","~"]);
const assignments=new Set(["=","+=","-=","*=","/=","++","--","??=","&&=","||=","**=","%=","&=","|=","^="]);
const isIdent=(v:string|undefined):v is string=>!!v&&ID.test(v);
const bytes=(s:string)=>Buffer.byteLength(s,"utf8");
type Token={v:string;at:number;end:number;line:number;kind:"word"|"string"|"number"|"punct"|"opaque";parent:number;pair:number};
type Lex={tokens:Token[];text:string;lines:string[];offsets:number[]};
type Scope={name:string;start:number;nameAt:number;params:number;paramEnd:number;body:number;end:number;owner?:Owner;exported:boolean;plain:boolean};
type Owner={name:string;open:number;end:number;ordinary:boolean;members:Map<string,number>;methods:Scope[]};
type Binding={name:string;from:number;to:number};
type Imported={local:string;original:string;spec:string;valid:boolean};
type Program={lex:Lex;functions:Scope[];arrows:Scope[];owners:Owner[];scopes:Scope[];imports:Imported[];topBindings:Map<string,number>};
const safePath=(file:string)=>!!file&&!file.includes("\\")&&!file.includes("\0")&&!file.includes(":")&&!file.startsWith("/")&&file.split("/").every(p=>p&&p!=="."&&p!=="..")&&posix.normalize(file)===file;
const jsFile=(file:string)=>JS_EXT.has(posix.extname(file).toLowerCase());

function lexSource(text:string):Lex|undefined{
  if(bytes(text)>MAX_FILE_BYTES)return;
  const tokens:Token[]=[],stack:number[]=[],lines=text.split(/\r?\n/),offsets=[0];
  for(let i=0;i<text.length;i++)if(text[i]==="\n")offsets.push(i+1);
  let i=0,line=1;
  const add=(v:string,start:number,end:number,kind:Token["kind"],ln:number)=>{
    const n=tokens.length;
    tokens.push({v,at:start,end,line:ln,kind,parent:stack.at(-1)??-1,pair:-1});
    if(kind!=="punct")return true;
    if(["(","[","{"].includes(v))stack.push(n);
    else if([")","]","}"].includes(v)){
      const open=stack.pop();
      if(open===undefined||tokens[open].v!==({")":"(","]":"[","}":"{"} as Record<string,string>)[v])return false;
      tokens[open].pair=n;tokens[n].pair=open;tokens[n].parent=tokens[open].parent;
    }return true;
  };
  const advance=(to:number)=>{while(i<to){if(text[i]==="\n")line++;i++;}};
  function stringEnd(start:number,quote:string):number{
    for(let k=start+1;k<text.length;k++){
      if(text[k]==="\\"){k++;continue;}
      if(text[k]===quote)return k+1;
      if(text[k]==="\n"||text[k]==="\r")return -1;
    }return -1;
  }
  function regexEnd(start:number):number{
    let k=start+1,inside=false;
    for(;k<text.length;k++){
      if(text[k]==="\n"||text[k]==="\r")return -1;
      if(text[k]==="\\"){k++;continue;}
      if(text[k]==="[")inside=true;else if(text[k]==="]")inside=false;
      else if(text[k]==="/"&&!inside)break;
    }
    if(k>=text.length)return -1;
    k++;while(/[A-Za-z]/.test(text[k]??""))k++;return k;
  }
  // Templates are opaque; balance nested interpolation only. Ordinary
  // division follows a definite operand; regex requires a definite opener.
  function templateEnd(start:number,depth=0):number{
    if(depth>12)return -1;
    for(let k=start+1;k<text.length;k++){
      if(text[k]==="\\"){k++;continue;}
      if(text[k]==="\x60")return k+1;
      if(text[k]==="$"&&text[k+1]==="{"){
        let braces=1,last="{";const parens:boolean[]=[];k+=2;
        for(;k<text.length&&braces;k++){
          const c=text[k];
          if(/\s/.test(c))continue;
          if(c==="'"||c==='"'){const e=stringEnd(k,c);if(e<0)return -1;k=e-1;last="operand";}
          else if(c==="\x60"){const e=templateEnd(k,depth+1);if(e<0)return -1;k=e-1;last="operand";}
          else if(c==="/"&&text[k+1]==="/"){const e=text.indexOf("\n",k);if(e<0)return -1;k=e-1;}
          else if(c==="/"&&text[k+1]==="*"){const e=text.indexOf("*/",k+2);if(e<0)return -1;k=e+1;}
          else if(c==="/"){
            if(rxOpen.has(last)){const e=regexEnd(k);if(e<0)return -1;k=e-1;last="operand";}
            else if(last==="operand"||last===")"||last==="]")last="/";else return -1;
          }else if(c==="\\")return -1;
          else if(c==="("){parens.push(control.has(last));last=c;}
          else if(c===")"){if(!parens.length)return -1;last=parens.pop()?";":c;}
          else if(c==="{"){braces++;last=c;}
          else if(c==="}"){braces--;last=c;}
          else if(/[A-Za-z0-9_$]/.test(c)){let e=k+1;while(/[A-Za-z0-9_$]/.test(text[e]??""))e++;
            const word=text.slice(k,e);last=rxOpen.has(word)||control.has(word)?word:"operand";k=e-1;}
          else last=c;
        }if(braces||parens.length)return -1;k--;
      }
    }return -1;
  }
  while(i<text.length){
    if(tokens.length>200000)return;
    const c=text[i],n=text[i+1],start=i,ln=line;
    if(/\s/.test(c)){advance(i+1);continue;}
    if(c==="/"&&n==="/"){const e=text.indexOf("\n",i+2);advance(e<0?text.length:e);continue;}
    if(c==="/"&&n==="*"){const e=text.indexOf("*/",i+2);if(e<0)return;advance(e+2);continue;}
    if(c==="'"||c==='"'){const end=stringEnd(i,c);if(end<0)return;advance(end);add(text.slice(start,end),start,end,"string",ln);continue;}
    if(c==="\x60"){const end=templateEnd(i);if(end<0)return;advance(end);add("<template>",start,end,"opaque",ln);continue;}
    if(c==="/"){
      const p=tokens.at(-1),controlClose=p?.v===")"&&p.pair>=0&&control.has(tokens[p.pair-1]?.v??"");
      if(!p||rxOpen.has(p.v)||controlClose){const k=regexEnd(i);if(k<0)return;advance(k);add("<regex>",start,k,"opaque",ln);continue;}
      if(p.v==="}"||!(p.kind==="word"||p.kind==="number"||p.kind==="string"||p.kind==="opaque"||p.v==="]"||p.v===")"))return;
    }
    if(/[A-Za-z_$]/.test(c)){i++;while(/[A-Za-z0-9_$]/.test(text[i]??""))i++;add(text.slice(start,i),start,i,"word",ln);continue;}
    if(/[0-9]/.test(c)){i++;while(/[A-Za-z0-9_.]/.test(text[i]??""))i++;add(text.slice(start,i),start,i,"number",ln);continue;}
    if(c.charCodeAt(0)>127||c==="\\"){advance(i+1);add("<unknown>",start,i,"opaque",ln);continue;}
    const punct=["?.","=>","...","===","!==","==","!=","&&=","||=","??=","**=","&&","||","??","++","--","+=","-=","*=","/=","%=","&=","|=","^="].find(v=>text.startsWith(v,i))||c;
    advance(i+punct.length);if(!add(punct,start,i,"punct",ln))return;
  }return stack.length?undefined:{tokens,text,lines,offsets};
}
const prev=(ts:Token[],i:number)=>ts[i-1]?.v;
const qualified=(ts:Token[],i:number)=>[".","?.","#"].includes(prev(ts,i)??"");
function onOwnLine(lex:Lex,start:number,end:number):boolean{
  const a=lex.tokens[start],b=lex.tokens[end];if(!a||!b)return false;
  return /^\s*$/.test(lex.text.slice(lex.offsets[a.line-1],a.at))&&/^\s*;?\s*(?:\/\/[^\r\n]*)?\s*$/.test(lex.text.slice(b.end,lex.offsets[b.line]??lex.text.length));
}
function startsLine(lex:Lex,i:number):boolean{const t=lex.tokens[i];return !!t&&/^\s*$/.test(lex.text.slice(lex.offsets[t.line-1],t.at));}
function ordinaryPrefix(lex:Lex,i:number):boolean{
  if(!startsLine(lex,i))return false;
  const ts=lex.tokens;let scanned=0;
  for(let k=i-1;k>=0;k--){
    if(++scanned>256)return false;
    if([";","{","}"].includes(ts[k].v))break;
    if(ts[k].v==="@")return false;
    if([")","]"].includes(ts[k].v)&&ts[k].pair>=0)k=ts[k].pair;
  }return true;
}
function parseBody(lex:Lex,start:number,nameAt:number,params:number,exported:boolean,plain:boolean,owner?:Owner):Scope|undefined{
  const ts=lex.tokens,paramEnd=ts[params]?.pair;if(ts[params]?.v!=="("||paramEnd===undefined||paramEnd<=params)return;
  let i=paramEnd+1;
  if(ts[i]?.v===":"){
    const typeStart=++i;if(!isIdent(ts[i]?.v))return;
    let angle=0;
    for(;i<ts.length&&ts[i].v!=="{";i++){
      const t=ts[i];
      if(t.kind==="opaque"||t.kind==="string"||!(/^[\w.$]+$/.test(t.v)||["<",">","[","]","|","&","?",",","."].includes(t.v)))return;
      if(t.v==="<")angle++;if(t.v===">"){angle--;if(angle<0)return;}if(i-typeStart>100)return;
    }if(angle!==0||[".",",","<","|","&","?"].includes(prev(ts,i)??""))return;
  }
  if(ts[i]?.v!=="{"||ts[i].pair<=i)return;
  const end=ts[i].pair,name=ts[nameAt]?.v;if(!isIdent(name))return;
  if(bytes(lex.text.slice(ts[start].at,ts[end].end))>MAX_SCOPE_BYTES)plain=false;
  if(ts.slice(params+1,paramEnd).some(t=>t.v==="this"||t.kind==="opaque"))plain=false;
  if(!onOwnLine(lex,start,end)||!ordinaryPrefix(lex,start))plain=false;
  return {name,start,nameAt,params,paramEnd,body:i,end,owner,exported,plain};
}
function parseImports(l:Lex):Imported[]{
  const out:Imported[]=[],t=l.tokens;
  for(let i=0;i<t.length;i++){
    if(t[i].parent!==-1||t[i].v!=="import")continue;
    let j=i+1,valid=true;if(t[j]?.v==="type"){valid=false;j++;}
    const parsed:Imported[]=[];
    if(isIdent(t[j]?.v)&&t[j].v!=="from"){parsed.push({local:t[j++].v,original:"default",spec:"",valid:false});if(t[j]?.v===",")j++;}
    if(t[j]?.v==="*"&&t[j+1]?.v==="as"&&isIdent(t[j+2]?.v)){parsed.push({local:t[j+2].v,original:"*",spec:"",valid:false});j+=3;}
    if(t[j]?.v==="{"&&t[j].pair>j){
      const close=t[j].pair;j++;
      while(j<close){
        let okay=valid;if(t[j].v==="type"&&t[j+1]?.v!==","&&t[j+1]?.v!=="as"){okay=false;j++;}
        if(!isIdent(t[j]?.v)){valid=false;break;}
        const original=t[j++].v;let local=original;
        if(t[j]?.v==="as"){j++;if(!isIdent(t[j]?.v)){valid=false;break;}local=t[j++].v;}
        parsed.push({local,original,spec:"",valid:okay});
        if(j===close)break;if(t[j++].v!==","){valid=false;break;}
      }j=close+1;
    }
    if(t[j]?.v!=="from"||t[j+1]?.kind!=="string")continue;
    const raw=t[j+1].v,spec=raw.slice(1,-1);
    if(raw.includes("\\")||!/^\.\.?\/[A-Za-z0-9_.$/ -]+$/.test(spec))valid=false;
    out.push(...parsed.map(p=>({...p,spec,valid:p.valid&&valid})));
  }return out;
}
function parseProgram(lex:Lex):Program{
  const ts=lex.tokens,owners:Owner[]=[],functions:Scope[]=[],arrows:Scope[]=[],topBindings=new Map<string,number>();
  const bump=(m:Map<string,number>,s:string)=>m.set(s,(m.get(s)||0)+1);
  const imports=parseImports(lex);
  const reassigned=new Set<string>();
  for(let i=0;i<ts.length;i++)if(ts[i].kind==="word"&&!qualified(ts,i)&&assignments.has(ts[i+1]?.v??"")&&!["const","let","var"].includes(prev(ts,i)??""))reassigned.add(ts[i].v);
  for(const it of imports)bump(topBindings,it.local);
  for(let i=0;i<ts.length;i++){
    if(ts[i].parent!==-1)continue;
    if(["const","let","var","enum","namespace"].includes(ts[i].v)&&isIdent(ts[i+1]?.v)){
      bump(topBindings,ts[i+1].v);
      // Explicit immutable exported ordinary expression arrow, one line,
      // no nested declaration, assignment, dynamic receiver or expression block.
      if(ts[i].v==="const"&&prev(ts,i)==="export"&&ts[i-1].line===ts[i].line){
        const start=i-1,nameAt=i+1,params=i+3,paramEnd=ts[params]?.pair??-1;
        if(ts[i+2]?.v==="="&&ts[params]?.v==="("&&paramEnd>params&&ts[paramEnd+1]?.v==="=>"&&ordinaryPrefix(lex,start)){
          let end=paramEnd+2;while(end<ts.length&&ts[end].line===ts[start].line&&!(ts[end].v===";"&&ts[end].parent===-1))end++;
          const unsupported=(x:Token)=>["function","class","eval","with","this","=>"].includes(x.v)||assignments.has(x.v)||x.kind==="opaque"||x.v==="{";
          const paramUnsafe=ts.slice(params+1,paramEnd).some(x=>unsupported(x)||x.v==="[");
          const expressionUnsafe=ts.slice(paramEnd+2,end).some(x=>unsupported(x)||x.v===","&&x.parent===-1);
          const name=ts[nameAt].v;
          if(end>paramEnd+2&&ts[end]?.v===";"&&onOwnLine(lex,start,end)&&!paramUnsafe&&!expressionUnsafe&&!reassigned.has(name))
            arrows.push({name,start,nameAt,params,paramEnd,body:paramEnd+2,end,exported:true,plain:true});
        }
      }
      if(["const","let","var"].includes(ts[i].v))for(let j=i+2;j<ts.length;j++){
        if(ts[j].parent!==-1)continue;if(ts[j].v===";"||ts[j].line>ts[i].line+8)break;
        if(ts[j].v===","&&isIdent(ts[j+1]?.v))bump(topBindings,ts[j+1].v);
      }
    }
    if(ts[i].v==="class"&&isIdent(ts[i+1]?.v)){
      const name=ts[i+1].v;let k=i+2;
      for(;k<ts.length&&ts[k].parent===-1&&ts[k].v!=="{"&&ts[k].v!==";"&&k-i<100;k++){}
      if(ts[k]?.v!=="{"||ts[k].pair<=k)continue;
      let declaration=i;while(["export","default","abstract"].includes(prev(ts,declaration)??"")&&ts[declaration-1].line===ts[i].line)declaration--;
      const ordinary=k===i+2&&ordinaryPrefix(lex,declaration)&&ts.slice(declaration,i).every(t=>t.v==="export"||t.v==="default");
      bump(topBindings,name);owners.push({name,open:k,end:ts[k].pair,ordinary,members:new Map(),methods:[]});
    }
    if(ts[i].v==="function"&&isIdent(ts[i+1]?.v)){
      let start=i;while(["export","default","async","declare"].includes(prev(ts,start)??"")&&ts[start-1].line===ts[i].line)start--;
      if(!startsLine(lex,start)&&![";","}"].includes(prev(ts,start)??""))continue;
      const name=ts[i+1].v;bump(topBindings,name);const mods=ts.slice(start,i).map(t=>t.v);
      const f=parseBody(lex,start,i+1,i+2,mods.includes("export")&&!mods.includes("default"),!mods.includes("declare")&&!reassigned.has(name));if(f)functions.push(f);
    }
  }
  for(const owner of owners)for(let i=owner.open+1;i<owner.end;i++){
    if(ts[i].parent!==owner.open)continue;
    if(ts[i].v==="@"){owner.ordinary=false;continue;}
    const boundary=startsLine(lex,i)||i===owner.open+1||(["}",";"].includes(prev(ts,i)??"")&&ts[i-1]?.parent===owner.open);
    if(!boundary)continue;
    let possibleName=i;
    while(modNames.has(ts[possibleName]?.v??"")&&["word","string","punct"].includes(ts[possibleName+1]?.kind??"")){
      if(!isIdent(ts[possibleName+1]?.v)&&ts[possibleName+1]?.v!=="["&&ts[possibleName+1]?.kind!=="string")break;
      possibleName++;
    }
    if(ts[possibleName]?.v==="["||ts[possibleName]?.kind==="string"){owner.ordinary=false;continue;}
    let nameAt=i;const modifiers:string[]=[];
    while(modNames.has(ts[nameAt]?.v??"")&&isIdent(ts[nameAt+1]?.v))modifiers.push(ts[nameAt++].v);
    const name=ts[nameAt]?.v;if(!isIdent(name)||ts[nameAt]?.parent!==owner.open||!["(",":","=",";","?","!","<"].includes(ts[nameAt+1]?.v??""))continue;
    bump(owner.members,name);
    const method=parseBody(lex,i,nameAt,nameAt+1,false,name!=="constructor"&&modifiers.every(x=>plainMods.has(x)),owner);
    if(method){owner.methods.push(method);i=method.end;}
  }
  return {lex,functions,arrows,owners,scopes:[...functions,...owners.flatMap(o=>o.methods)],imports,topBindings};
}
function includesLine(r:readonly [number,number][],n:number){return r.some(([a,b])=>a<=n&&n<=b);}
function covers(r:readonly [number,number][],a:number,b:number){return r.some(([lo,hi])=>lo<=a&&hi>=b);}
function rangeOf(s:Scope,lex:Lex):[number,number]{return [lex.tokens[s.start].line,lex.tokens[s.end].line];}
function ordinaryBrace(ts:Token[],i:number):boolean{
  if(prev(ts,i)===")"){const open=ts[i-1].pair;return open>=0&&control.has(prev(ts,open)??"");}
  return ["else","try","finally","do",";","{","}"].includes(prev(ts,i)??"");
}
function containingCurly(ts:Token[],i:number):number{for(let p=ts[i]?.parent??-1;p>=0;p=ts[p].parent)if(ts[p].v==="{")return p;return -1;}
function directBlock(ts:Token[],i:number,body:number):boolean{
  for(let p=ts[i].parent;p>=0;p=ts[p].parent){if(p===body)return true;if(ts[p].v==="{"&&!ordinaryBrace(ts,p))return false;}return false;
}
function directCall(ts:Token[],i:number):boolean{return ts[i+1]?.v==="("&&!["new","function","class","get","set"].includes(prev(ts,i)??"")&&!keywords.has(ts[i].v);}
function scopeBindings(s:Scope,ts:Token[]):{bindings:Binding[];opaque:[number,number][];unknown:boolean}{
  const bindings:Binding[]=[],opaque:[number,number][]=[];let unknown=false;
  const add=(name:number,from:number,to:number)=>{if(isIdent(ts[name]?.v))bindings.push({name:ts[name].v,from,to});};
  const paramList=(open:number,end:number,from:number,to:number)=>{
    let expect=true;
    for(let j=open+1;j<end;j++){
      if(ts[j].parent!==open)continue;
      if(ts[j].v===","){expect=true;continue;}
      if(!expect||["public","private","protected","readonly","..."].includes(ts[j].v))continue;
      if(ts[j].v==="{"||ts[j].v==="["){unknown=true;expect=false;continue;}
      if(isIdent(ts[j].v)){add(j,from,to);expect=false;}else unknown=true;
    }
  };
  paramList(s.params,s.paramEnd,s.body+1,s.end);
  for(let i=s.body+1;i<s.end;i++){
    const t=ts[i];if(t.kind==="opaque")continue;
    if(["eval","with"].includes(t.v)&&!qualified(ts,i)&&directBlock(ts,i,s.body))unknown=true;
    if(t.v==="=>"){
      const parent=t.parent;let end=ts[i+1]?.v==="{"?ts[i+1].pair+1:s.end;
      if(ts[i+1]?.v!=="{")for(let j=i+1;j<s.end;j++){
        if(ts[j].parent===parent&&[",",";"].includes(ts[j].v)){end=j;break;}
        if(parent>=0&&j===ts[parent].pair){end=j;break;}
      }opaque.push([i+1,end]);continue;
    }
    if(t.v==="catch"&&ts[i+1]?.v==="("){const p=ts[i+1].pair,body=p+1;if(ts[body]?.v==="{")paramList(i+1,p,body+1,ts[body].pair);}
    if(["const","let","var","function","class"].includes(t.v)&&!qualified(ts,i)&&directBlock(ts,i,s.body)){
      const b=containingCurly(ts,i);
      if(!isIdent(ts[i+1]?.v)){if(["const","let","var"].includes(t.v))unknown=true;continue;}
      if(t.v==="var")add(i+1,s.body+1,s.end);else if(b>=s.body)add(i+1,b+1,ts[b].pair);
      if(["const","let","var"].includes(t.v))for(let j=i+2;j<s.end;j++){
        if(ts[j].parent!==t.parent)continue;if(ts[j].v===";"||ts[j].v==="}"||ts[j].line>t.line+8)break;
        if(ts[j].v===","&&isIdent(ts[j+1]?.v)){if(t.v==="var")add(j+1,s.body+1,s.end);else if(b>=s.body)add(j+1,b+1,ts[b].pair);}
      }
    }
  }return {bindings,opaque,unknown};
}
function importCandidates(seed:string,spec:string,catalog:Set<string>):string[]{
  if(!/^\.\.?\//.test(spec)||/[\\:%?#]/.test(spec))return [];
  const base=posix.normalize(posix.join(posix.dirname(seed),spec));if(!safePath(base))return [];
  if(posix.extname(base))return catalog.has(base)?[base]:[];
  return [base,...IMPORT_EXT.flatMap(ext=>[base+ext,base+"/index"+ext])].filter(name=>catalog.has(name));
}

/** One-hop source-range proof. A missed/ambiguous proof cannot allow the
 * spelling-based local fallback to substitute another owner's declaration. */
export async function proveTsDependencies(request:PolarisDependencyRequest):Promise<PolarisDependencyResult>{
  const empty:PolarisDependencyResult={targets:[],suppressLocalNames:[]};
  const {seed,ranges}=request,extension=posix.extname(seed.file).toLowerCase();
  if(!safePath(seed.file)||(!jsFile(seed.file)&&extension!==".tsx"&&extension!==".jsx")||!ranges.length||bytes(seed.text)>MAX_FILE_BYTES)return empty;
  const selected=ranges.filter(([a,b])=>Number.isInteger(a)&&Number.isInteger(b)&&a>=1&&b>=a).sort((x,y)=>x[0]-y[0]);
  const merged:[number,number][]=[];
  for(const [a,b] of selected){const last=merged.at(-1);if(last&&a<=last[1]+1)last[1]=Math.max(last[1],b);else merged.push([a,b]);}
  const lex=jsFile(seed.file)?lexSource(seed.text):undefined;
  const scopedText=seed.text.split(/\r?\n/).filter((_,i)=>includesLine(merged,i+1)).join("\n");
  const qualifiedRaw=new Set<string>();
  // Anchor at identifier boundaries: no quadratic retry inside long words.
  for(const m of scopedText.matchAll(/(?<![\w$])(?:[A-Za-z_$][\w$]*\s*(?:\.|\?\.)\s*|this\s*\.\s*#)([A-Za-z_$][\w$]*)/g))qualifiedRaw.add(m[1]);
  for(const m of scopedText.matchAll(/(?<![\w$])[A-Za-z_$][\w$]*\s*(?:\?\.)?\s*\[\s*(?:["']([A-Za-z_$][\w$]*)["']|([A-Za-z_$][\w$]*))\s*\]/g))qualifiedRaw.add(m[1]||m[2]);
  for(const m of scopedText.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*\?\.\s*\(/g))qualifiedRaw.add(m[1]);
  if(!lex)return {targets:[],suppressLocalNames:[...qualifiedRaw].sort()};
  const program=parseProgram(lex),ts=lex.tokens;
  const suppressed=new Set<string>(),ordinaryObserved=new Set<string>(),observedNames=new Set<string>(),qualifiedSeen=new Set<string>(qualifiedRaw);
  const localMethods=new Map<string,number>();
  for(const o of program.owners)for(const [name,count] of o.members)localMethods.set(name,(localMethods.get(name)||0)+count);
  for(let i=0;i<ts.length;i++){const t=ts[i];if(t.kind!=="word"||!includesLine(merged,t.line))continue;observedNames.add(t.v);if(qualified(ts,i))qualifiedSeen.add(t.v);}
  for(const name of observedNames)if((localMethods.get(name)||0)>1||(program.topBindings.get(name)||0)>1||((localMethods.get(name)||0)>0&&(program.topBindings.get(name)||0)>0))suppressed.add(name);
  const imports=new Map<string,Imported[]>();for(const v of program.imports){const old=imports.get(v.local)||[];old.push(v);imports.set(v.local,old);}
  const targets:PolarisDependencyRange[]=[],seen=new Set<string>();
  const maxTargets=Math.max(0,Math.min(32,Math.floor(request.maxTargets)||0));
  const maxFiles=Math.max(0,Math.min(64,Math.floor(request.maxFiles)||0));
  const maxBytes=Math.max(0,Math.min(8*1024*1024,Math.floor(request.maxSourceBytes)||0));
  let targetBytes=0,readBytes=0;
  const catalog=new Set(request.catalog.filter(safePath)),cached=new Map<string,Program|null>();
  const addTarget=(file:string,target:Scope,source:Lex,name:string)=>{
    suppressed.add(name);const [start,end]=rangeOf(target,source),key=file+":"+start+":"+end;
    if(seen.has(key)||file===seed.file&&covers(merged,start,end))return;
    const size=bytes(source.text.slice(source.offsets[start-1],source.offsets[end]??source.text.length));
    if(targets.length>=maxTargets||targetBytes+size>maxBytes)return;
    seen.add(key);targetBytes+=size;targets.push({file,start,end});
  };
  for(const scope of program.scopes){
    const [start,end]=rangeOf(scope,lex);if(!covers(merged,start,end)||!scope.plain)continue;
    const {bindings,opaque,unknown}=scopeBindings(scope,ts);
    const direct=(i:number)=>directBlock(ts,i,scope.body)&&!opaque.some(([a,b])=>a<=i&&i<b);
    const shadowed=(name:string,i:number)=>bindings.some(b=>b.name===name&&b.from<=i&&i<b.to);
    let receiverSafe=!!scope.owner?.ordinary&&program.owners.filter(o=>o.name===scope.owner!.name).length===1&&program.topBindings.get(scope.owner!.name)===1&&scope.owner!.members.get(scope.name)===1;
    const uncertain=new Set<string>(),ownCalls:{name:string;at:number}[]=[];
    for(let i=scope.body+1;i<scope.end;i++){
      const t=ts[i];if(t.kind==="opaque"||["function","class","eval","with"].includes(t.v)){receiverSafe=false;continue;}
      if(t.v!=="this"||qualified(ts,i))continue;
      const m=ts[i+2]?.v;
      if(ts[i+1]?.v!=="."||!isIdent(m)){receiverSafe=false;continue;}
      if(ts[i+3]?.v!=="(")uncertain.add(m);
      else if(prev(ts,i)!=="new"&&direct(i))ownCalls.push({name:m,at:i+2});
    }
    if(receiverSafe)for(const {name} of ownCalls){
      suppressed.add(name);if(uncertain.has(name)||scope.owner!.members.get(name)!==1)continue;
      const target=scope.owner!.methods.find(m=>m.name===name&&m!==scope&&m.plain);if(target)addTarget(seed.file,target,lex,name);
    }
    for(let i=scope.body+1;i<scope.end;i++){
      const t=ts[i],name=t.v;if(t.kind!=="word"||!directCall(ts,i)||qualified(ts,i))continue;
      if(!direct(i)||unknown||shadowed(name,i)){suppressed.add(name);continue;}
      ordinaryObserved.add(name);const im=imports.get(name);
      if(im){
        suppressed.add(name);
        if(im.length!==1||!im[0].valid||program.topBindings.get(name)!==1||request.catalogComplete===false||targets.length>=maxTargets)continue;
        const paths=importCandidates(seed.file,im[0].spec,catalog);
        if(paths.length!==1||paths[0]===seed.file||!jsFile(paths[0]))continue;
        const file=paths[0];let remote=cached.get(file);
        if(remote===undefined){
          if(cached.size>=maxFiles||readBytes>=maxBytes)continue;
          cached.set(file,null);let text:string|null=null;try{text=await request.read(file);}catch{}
          if(typeof text!=="string")continue;
          readBytes+=bytes(text);if(readBytes>maxBytes)continue;
          const l=lexSource(text);if(!l)continue;remote=parseProgram(l);cached.set(file,remote);
        }
        if(!remote||remote.topBindings.get(im[0].original)!==1)continue;
        const target=[...remote.functions,...remote.arrows].filter(f=>f.name===im[0].original&&f.exported&&f.plain);
        if(target.length===1)addTarget(file,target[0],remote.lex,name);
      }else if(program.topBindings.get(name)===1){
        const local=[...program.functions,...program.arrows].filter(f=>f.name===name&&f.plain&&f!==scope);if(local.length===1)addTarget(seed.file,local[0],lex,name);
      }else if(localMethods.has(name))suppressed.add(name);
    }
  }
  for(const name of qualifiedSeen)if(!ordinaryObserved.has(name))suppressed.add(name);
  for(const name of observedNames)if(imports.has(name))suppressed.add(name);
  return {targets,suppressLocalNames:[...suppressed].sort()};
}
