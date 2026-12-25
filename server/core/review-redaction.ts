import { escapedModelText } from "./model-protocol";
import type { Redactor } from "./util";

/** Reapply the current credential registry to already-rendered visible review
 * messages. JSON and compact text escape special characters; literal string
 * replacement alone can miss an originally safe value registered later. */
export function redactReviewWireText(text:string,redact:Redactor):string {
  if(!redact.values.size)return text;
  let current=text;
  try{
    if(/^[\s]*[\[{]/.test(current)){
      const value=JSON.parse(current);
      const clean=(v:unknown):unknown=>typeof v==="string"?redact.text(v):Array.isArray(v)?v.map(clean):
        v&&typeof v==="object"?Object.fromEntries(Object.entries(v).map(([key,entry])=>[redact.text(key),clean(entry)])):v;
      const safe=clean(value);
      if(JSON.stringify(safe)!==JSON.stringify(value))current=JSON.stringify(safe);
    }
  }catch{/* Text-mode frames and ordinary prose are not JSON. */}
  const escapeJSON=(s:string)=>JSON.stringify(s).slice(1,-1);
  const variants=new Set<string>();
  for(const secret of redact.values){
    const model=escapedModelText(secret),json=escapeJSON(secret);
    for(const s of [secret,json,model,escapeJSON(model)])if(s)variants.add(s);
    // Compact-text multiline fields are rendered as indented blocks.
    if(secret.includes("\n")){
      const parts=secret.split("\n").map(escapedModelText);
      for(let indent=1;indent<=24;indent++)variants.add(parts.join("\n"+" ".repeat(indent)));
    }
  }
  for(const escaped of [...variants].sort((a,b)=>b.length-a.length))if(escaped)current=current.split(escaped).join("[credential redacted]");
  return current;
}
