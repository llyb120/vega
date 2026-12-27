import {createHash} from "node:crypto";
import type {Task} from "./employee";
const text=(v:unknown)=>typeof v==="string"?v.trim():"";
const legal=(n:unknown):n is number=>Number.isSafeInteger(n)&&Number(n)>0;
export type RequirementVersion=NonNullable<Task["requirementHistory"]>[number];
export function validIntent(v:RequirementVersion|undefined):v is RequirementVersion {
 return !!v&&!text(v.question)&&legal(v.at)&&Number.isFinite(new Date(v.at).getTime())&&legal(v.version)&&
 Number.isSafeInteger(v.revision)&&v.revision>=0&&["goal","acceptance","counterexample"].every(k=>text((v as any)[k]));
}
export function effectiveIntent(t:Task) {
 const v=t.requirementHistory?.at(-1);
 return validIntent(v)&&v.revision===(t.revision??0)&&!t.supplementPending?v:undefined;
}
// Host can advance the revision of an unchanged understanding in place. The
// real stored version/time and content, not that moving fence, identify its
// one effective intent event.
export function intentId(v:RequirementVersion) {return createHash("sha256").update(JSON.stringify([v.version,v.at,v.goal,v.acceptance,v.constraints,v.counterexample,v.question,v.change,v.finding,v.assumptions,v.preview])).digest("hex");}
export function intentDetail(v:RequirementVersion){return [v.acceptance,v.constraints,v.assumptions,v.counterexample,v.change].map(text).filter(Boolean).join("\n\n");}
