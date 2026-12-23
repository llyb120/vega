import assert from "node:assert/strict";

// Test-only independent reader for the packets presented to simulated models.
// Assertions inspect transmitted values, not the underlying host objects.
const decode = (s: string) => s.replace(/\\(\\|n|r|t|u[\da-f]{4})/gi, (_, ch) => ch === "\\" ? "\\" : ch === "n" ? "\n" : ch === "r" ? "\r" : ch === "t" ? "\t" : String.fromCharCode(parseInt(ch.slice(1),16)));
function scalar(s: string): any {
  if(s[0] === "'") return decode(s.slice(1));
  if(/^(?:true|false|null|\[\]|\{\}|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/i.test(s)) return JSON.parse(s);
  return decode(s);
}
export function fixturePacket(raw: string): any {
  if(raw.trimStart().startsWith("{")) return JSON.parse(raw);
  const lines = raw.split("\n");
  let i=0;
  const prefix = (depth: number) => " ".repeat(depth);
  function block(depth: number): any {
    const pad = prefix(depth);
    const first=lines[i]?.slice(depth);
    if(first?.startsWith("# ")) {
      const keys=first.slice(2).split("\t"); i++;
      const rows=[];
      while(lines[i]?.startsWith(pad+"| ")) {
        const values=lines[i++].slice(depth+2).split("\t");
        rows.push(Object.fromEntries(keys.flatMap((k,j)=>values[j] === "" ? [] : [[k,scalar(values[j])]])));
      }
      return rows;
    }
    const list=first === "-" || first?.startsWith("- ");
    const obj:any=list?[]:{};
    while(i<lines.length && lines[i].startsWith(pad) && !lines[i].startsWith(pad+" ")) {
      const line=lines[i++].slice(depth);
      const match=list?/^-(?: (.*))?$/.exec(line):/^([\w.-]+):(?: (.*))?$/.exec(line);
      assert(match,`malformed packet at ${line}`);
      const key=list?undefined:match[1];
      const value=list?match[1]:match[2];
      let parsed:any;
      if(value==="|") {
        const body=[];
        while(lines[i]?.startsWith(pad+" ")) body.push(decode(lines[i++].slice(depth+1)));
        parsed=body.join("\n");
      } else if(value!==undefined) parsed=scalar(value);
      else parsed=block(depth+1);
      if(list)obj.push(parsed); else obj[key!]=parsed;
    }
    return obj;
  }
  const result=block(0);
  assert.equal(i,lines.length,"model packet fully consumed");
  return result;
}

export function fixtureReview(raw: string, result: any): string {
  if(raw.trimStart().startsWith("{")) return JSON.stringify(result);
  const packet=fixturePacket(raw);
  const cite=(ref:string) => packet.receipts?.find((r:any)=>r.ref===ref)?.cite || ref;
  const row=(name:string,...values:any[])=>[name,...values].join("\t");
  if("safe" in result) return [row("PREVIEW",result.safe?"SAFE":"UNSAFE"),
    ...(result.facts||[]).map((f:any)=>row("FACT",f.text,...f.refs.map(cite))),
    ...(result.limits||[]).map((l:any)=>row("LIMIT",l.index,l.text)),"END"].join("\n");
  return [row("REVIEW",result.passed?"PASS":"FAIL"),row("BASIS",result.basis),row("REFS",...result.refs.map(cite)),
    ...(result.missing||[]).map((s:string)=>row("MISSING",s)),
    ...(result.approvedMemories||[]).map((s:string)=>row("APPROVE_MEMORY",s)),
    ...(result.interim?.facts||[]).map((f:any)=>row("FACT",f.text,...f.refs.map(cite))),
    ...(result.interim?.limits||[]).map((l:any)=>row("LIMIT",l.index,l.text)),
    "END"].join("\n");
}
