import { ReviewDecisionError } from "./review-requests";

export const CLAIM_TEXT_GUIDE = "可在 VERIFIED_CLAIM 记录中单列已独立核实且与缺口无关的结论，每条按文本协议记录原句和回执。text 原样复制报告中完整的一句或一行，含标点。refs 只列直接支持该句全部内容的成功回执 cite。不要填写推断、部分核实、存在冲突或有疑问的结论。";

export const REVIEW_TEXT_FORMAT = [
  "严格只输出纯文本协议，不使用 JSON、Markdown、代码围栏或解释。每行一个记录，字段以真实 TAB 分隔；正文中的反斜线、换行、回车和制表符依次用 \\\\、\\n、\\r、\\t 表示；其余不可见控制字符用 \\uXXXX 表示。",
  "首行 REVIEW\tPASS 或 REVIEW\tFAIL。第二行 BASIS\treceipts 或 BASIS\tanswer。第三行 REFS（后接零或多个 TAB 分隔的引用编号）。FAIL 至少一条 MISSING\t具体缺口，PASS 不得有 MISSING。",
  "可选记录（每项单独一行，不适用则省略）：EXCLUDED\t缺口id\t补充原文；RESOLVED\t缺口id\tR编号（可追加 TAB R编号）；REPAIR\t缺口序号\t正文原文；ACCEPT_LIMIT\tkey；APPROVE_MEMORY\tid；VERIFIED_REF\tR编号；VERIFIED_CLAIM\t完整句子\tR编号（可追加 TAB R编号）；FACT\t局部事实\tR编号（可追加 TAB R编号）；LIMIT\t遗漏序号\t影响说明。",
  "最后一行必须为 END。不要输出其他记录；缺口序号从1开始，引用必须是当前批次 cite。FACT/LIMIT 对应 interim，拒绝时才可附；VERIFIED_REF 仅用于预审中的独立已核实回执。",
].join("\n");

export const PREVIEW_TEXT_FORMAT = "严格只输出纯文本协议，不使用 JSON、Markdown 或解释。真实 TAB 分隔字段。正文反斜线、换行、回车、制表符依次用 \\\\、\\n、\\r、\\t 表示；其余不可见控制字符用 \\uXXXX 表示。首行 PREVIEW\tSAFE 或 PREVIEW\tUNSAFE。SAFE 时每条事实一行 FACT\t局部事实\tR编号（可追加 TAB R编号），每条限制一行 LIMIT\t遗漏序号\t影响说明。UNSAFE 不附任何记录。最后一行必须为 END。";
export const REPAIR_TEXT_FORMAT = "严格只输出纯文本协议：首行 REFERENCES，每个分组一行 GROUP 后接 TAB 分隔的 R 编号，最后一行 END。含义不明只返回 REFERENCES\nEND，不输出其他内容。";

const fail = ():never => { throw new ReviewDecisionError("invalid_shape"); };
const rows = (raw: string): string[][] => {
  const lines = raw.replace(/\r\n/g,"\n").replace(/\n$/,"").split("\n");
  if(lines.pop()!=="END" || !lines.length || lines.length>2048) return fail();
  return lines.map(line=>{
    if(/[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(line)) return fail();
    return line.split("\t");
  });
};
const fields = (parts:string[], count:number)=>{
  if(parts.length!==count || parts.some(s=>!s.trim())) fail();
};
const positive = (value:string)=>{
  if(!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) return fail();
  return Number(value);
};
const shortRefs = (parts:string[])=>{
  if(!parts.length || parts.some(s=>!/^R[1-9]\d*$/.test(s))) return fail();
  return parts;
};
const label = (value:string)=>{
  if(!value.trim() || value!==value.trim()) return fail();
  return value;
};
// Escaping is confined to free-text fields, not controls, IDs or citations.
const prose = (value:string)=>{
  if(!value.trim()) return fail();
  const result = value.replace(/\\(\\|n|r|t|u[0-9a-fA-F]{4}|.|$)/g,(_match,c)=>{
    switch(c){case "\\":return "\\";case "n":return "\n";case "r":return "\r";case "t":return "\t";}
    if(/^u[0-9a-fA-F]{4}$/.test(c)) return String.fromCharCode(parseInt(c.slice(1),16));
    return fail();
  });
  if(!result.trim()) return fail();
  return result;
};
const unique = <T>(items:T[], key:(item:T)=>string|number) => new Set(items.map(key)).size===items.length;
type Entry = {text:string;refs:string[]};
type Limit = {index:number;text:string};
const fact = (parts:string[]):Entry=>{
  if(!parts[0]?.trim() || !unique(parts.slice(1),x=>x)) return fail();
  return {text:prose(parts[0]),refs:shortRefs(parts.slice(1))};
};
const limit = (parts:string[]):Limit=>{
  fields(parts,2);
  return {index:positive(parts[0]),text:prose(parts[1])};
};

export function parseReviewText(raw:string, precheck=false):Record<string,any>{
  const [header,basis,refs,...extra]=rows(raw);
  if(!header || !basis || !refs) return fail();
  fields(header,2);fields(basis,2);
  if(header[0]!=="REVIEW" || !["PASS","FAIL"].includes(header[1]) ||
     basis[0]!=="BASIS" || !["receipts","answer"].includes(basis[1]) ||
     refs[0]!=="REFS" || refs.slice(1).some(r=>!r.trim())) return fail();
  const passed=header[1]==="PASS";
  const missing:string[]=[],excluded:{id:string;quote:string}[]=[],resolved:{id:string;refs:string[]}[]=[],
    repairs:{index:number;quote:string}[]=[],acceptedLimits:string[]=[],approvedMemories:string[]=[],
    verifiedRefs:string[]=[],verifiedClaims:Entry[]=[],facts:Entry[]=[],limits:Limit[]=[];
  for(const [type,...args] of extra) switch(type){
    case "MISSING":fields(args,1);missing.push(prose(args[0]));break;
    case "EXCLUDED":if(!passed||precheck)return fail();fields(args,2);excluded.push({id:label(args[0]),quote:prose(args[1])});break;
    case "RESOLVED":if(!passed||precheck)return fail();if(!unique(args.slice(1),x=>x))return fail();resolved.push({id:label(args[0]||""),refs:shortRefs(args.slice(1))});break;
    case "REPAIR":if(passed||precheck)return fail();fields(args,2);repairs.push({index:positive(args[0]),quote:prose(args[1])});break;
    case "ACCEPT_LIMIT":if(!passed||precheck)return fail();fields(args,1);acceptedLimits.push(label(args[0]));break;
    case "APPROVE_MEMORY":if(!passed||precheck)return fail();fields(args,1);approvedMemories.push(label(args[0]));break;
    case "VERIFIED_REF":if(!precheck||passed)return fail();fields(args,1);verifiedRefs.push(...shortRefs(args));break;
    case "VERIFIED_CLAIM":verifiedClaims.push(fact(args));break;
    case "FACT":if(passed||precheck)return fail();facts.push(fact(args));break;
    case "LIMIT":if(passed||precheck)return fail();limits.push(limit(args));break;
    default:return fail();
  }
  if(!unique(missing,x=>x) || !unique([...excluded,...resolved],x=>x.id) ||
     !unique(repairs,x=>x.index+"\t"+x.quote) || !unique(acceptedLimits,x=>x) || !unique(approvedMemories,x=>x) ||
     !unique(verifiedRefs,x=>x) || !unique(verifiedClaims,x=>x.text) || !unique(facts,x=>x.text) ||
     !unique(refs.slice(1),x=>x) || passed!==(missing.length===0) || repairs.some(r=>r.index>missing.length) ||
     limits.some((l,i)=>l.index!==i+1) || (!!facts.length!==!!limits.length) ||
     (limits.length && limits.length!==missing.length))return fail();
  return {passed,basis:basis[1],refs:refs.slice(1),missing,
    ...(excluded.length&&{excluded}),...(resolved.length&&{resolved}),
    ...(repairs.length&&{repairs}),...(acceptedLimits.length&&{acceptedLimits}),
    ...(approvedMemories.length&&{approvedMemories}),...(verifiedRefs.length&&{verifiedRefs}),
    ...(verifiedClaims.length&&{verifiedClaims}),...(facts.length&&{interim:{facts,limits}})};
}

export function parsePreviewText(raw:string){
  const [header,...extra]=rows(raw);
  fields(header,2);
  if(header[0]!=="PREVIEW"||!["SAFE","UNSAFE"].includes(header[1]))return fail();
  if(header[1]==="UNSAFE"){
    if(extra.length)return fail();
    return {safe:false};
  }
  const facts:Entry[]=[],limits:Limit[]=[];
  for(const [type,...args] of extra){
    if(type==="FACT")facts.push(fact(args));
    else if(type==="LIMIT")limits.push(limit(args));
    else return fail();
  }
  if(!unique(facts,x=>x.text)||!facts.length||facts.length>3||!limits.length||limits.some((l,i)=>l.index!==i+1))return fail();
  return {safe:true,facts,limits};
}

export function parseReferenceText(raw:string){
  const [header,...extra]=rows(raw);
  if(header.length!==1||header[0]!=="REFERENCES")return fail();
  return extra.map(([type,...args])=>{
    if(type!=="GROUP")return fail();
    return shortRefs(args);
  });
}
