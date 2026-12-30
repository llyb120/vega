// Private reading preference, not a task action, unread receipt or grant.
import {createHash,randomUUID} from "node:crypto";
import type {Store} from "./store";

const digest=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
export type AttentionScope={id:string;writable:boolean};
export type AttentionRequest={kind:"input"|"approval"|"resume";task:string;title:string;stamp:string};
export function decisionAttentionStamp(matter:string,task:string,kind:"input"|"approval",seq:unknown,revision:unknown,action:unknown){
 return digest([matter,task,kind,seq??0,revision??0,action??null]);
}
export type PersonalMatterMark={matter:string;anchor:string;source?:string;version:string;marked:boolean;at:number};
export type MatterAttention={marked:boolean;requests:AttentionRequest[];token:string};
export function personalAttentionScope(employee:string,owner:string,user:string,mine:boolean,role:string,writable:boolean,epoch:string|undefined,access:string|undefined):AttentionScope{
 return {id:digest(["matter-attention-v1",employee,owner,user,mine,role,writable,mine?null:epoch??null,mine?null:access??null]),writable};
}
const stateKind=(scope:AttentionScope)=>"matter-attention-state:"+scope.id;
const activeKind=(scope:AttentionScope)=>"matter-attention-active:"+scope.id;
const markId=(matter:string)=>digest(matter);
function validMark(x:PersonalMatterMark|undefined,matter?:string):x is PersonalMatterMark{
 return !!x&&typeof x.matter==="string"&&(!matter||x.matter===matter)&&typeof x.anchor==="string"&&typeof x.version==="string"&&typeof x.marked==="boolean"&&Number.isSafeInteger(x.at);
}
export function attentionToken(scope:AttentionScope,matter:string,mark?:PersonalMatterMark){
 return digest([scope.id,matter,mark?.matter??matter,mark?.version??"initial",mark?.marked??false]);
}
export async function personalMatterStates(store:Store,scope:AttentionScope,matters:string[]){
 const rows=await store.objectsByIds<PersonalMatterMark>(stateKind(scope),matters.map(markId));
 return new Map(matters.flatMap(m=>{const row=rows.get(markId(m));return validMark(row,m)?[[m,row] as const]:[];}));
}
export async function personalActiveMarks(store:Store,scope:AttentionScope){
 // The active index contains only deliberately followed matters. Old unmark
 // tombstones are kept separately for cross-device CAS, never history-scanned.
 const rows=await store.all("SELECT id,data FROM objects WHERE kind=? ORDER BY id",activeKind(scope));
 if(!rows.length)return [];
 const states=await store.objectsByIds<PersonalMatterMark>(stateKind(scope),rows.map(r=>r.id));
 return rows.flatMap(r=>{const p=JSON.parse(r.data),mark=states.get(r.id);
  return validMark(mark)&&mark.marked&&markId(mark.matter)===r.id&&p===mark.version?[mark]:[];
 });
}
/** Caller resolves the current authorized catalogue entry, including any
 * proven old→registered migration, and holds an authenticated writer tx.
 * A deleted/regranted scope or a late retry cannot overwrite a newer mark. */
export async function setPersonalMatterMark(store:Store,scope:AttentionScope,matter:string,anchor:string,source:string|undefined,prior:PersonalMatterMark|undefined,token:string,marked:boolean){
 const storageMatter=prior?.matter??matter,id=markId(storageMatter),kind=stateKind(scope);
 const initial={matter:storageMatter,anchor,source,version:"initial",marked:false,at:0};
 await store.run("INSERT OR IGNORE INTO objects(kind,id,data) VALUES(?,?,?)",kind,id,JSON.stringify(initial));
 const row=await store.one("SELECT data FROM objects WHERE kind=? AND id=?"+(store.db.dialect==="mysql"?" FOR UPDATE":""),kind,id);
 const state=row&&JSON.parse(row.data) as PersonalMatterMark;
 if(!validMark(state,storageMatter)||attentionToken(scope,matter,state)!==token)return false;
 if(state.marked===marked)return true;
 const next:PersonalMatterMark={...state,version:randomUUID(),marked,at:Date.now()};
 await store.save(kind,id,next);
 if(marked)await store.save(activeKind(scope),id,next.version);else await store.remove(activeKind(scope),id);
 return true;
}
