import { createHash, randomUUID } from "node:crypto";
import { check } from "./auth";
import type { Store } from "./store";
import { lockedPrinciples, parsePrinciples, requireRevision, writePrinciples } from "./work-principles";
import type { PrincipleItem } from "../../shared/work-principles";

const INDEX="principle-team-current", PACK="principle-team-snapshot";
const GENERATION="principle-team-generation";
type Publication = { current: Index | null; generation: number };
type Index = { id: string; at: number; count: number };
type Published = { owner: string; rules: Pick<PrincipleItem,"id"|"title"|"content">[] };
const listFields = ({id,at,count}:Index) => ({id,at,count});
// Do not inspect vaults or unrelated settings. Catch recognizable credential literals even when
// pasted into a principle. Freeform text can still be sensitive, so publication always has a preview.
const credentialLiteral = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----|\b(?:sk-(?:amr-|proj-|ant-api\d+-)[A-Za-z0-9_-]{20,}|github_pat_[A-Za-z0-9_]{40,}|gh[pousr]_[A-Za-z0-9]{36,}|xox[baprs]-\d[\w-]{18,}|AKIA[A-Z0-9]{16})\b/;
const publicRule = ({title,content}: Published["rules"][number]) => ({title,content});
const forUpdate = (store: Store,lock: boolean) => lock && store.db.dialect==="mysql" ? " FOR UPDATE" : "";
async function member(store: Store, owner: string, lock = false) {
  const row=await store.one("SELECT id,username,role FROM web_users WHERE id=? AND disabled=0"+forUpdate(store,lock),owner);
  check(row,403,"账号未获授权"); return row;
}
async function asObject<T>(store: Store, kind: string, id: string, lock=false): Promise<T|undefined> {
  const r=await store.one("SELECT data FROM objects WHERE kind=? AND id=?"+forUpdate(store,lock),kind,id);
  return r ? JSON.parse(r.data) : undefined;
}
async function publicationState(store: Store, userId: string, lock=false): Promise<Publication> {
  const current=await asObject<Index>(store,INDEX,userId,lock);
  const generation=await asObject<number>(store,GENERATION,userId,lock) ?? 0;
  return {generation,current:current?listFields(current):null};
}
export async function publishedStatus(store: Store, userId: string) {
  return store.transaction(async()=>{
    const u=await member(store,userId);
    return {...await publicationState(store,userId),canPublish:u.role==="admin" || u.role==="operator"};
  });
}
export async function publishPrinciples(store: Store, userId: string, revision: unknown, expected: unknown, expectedGeneration: unknown, withdraw=false): Promise<Publication> {
  return store.transaction(async()=>{
    // The owner row lock serializes publication and its durable generation (including null states).
    const u=await member(store,userId,true);
    check(withdraw || ["admin","operator"].includes(u.role),403,"该账号不能发布团队原则");
    const doc=await lockedPrinciples(store,userId); requireRevision(doc,revision);
    const state=await publicationState(store,userId,true),{current,generation}=state;
    check(Number.isSafeInteger(expectedGeneration) && generation===expectedGeneration &&
      (current?.id??null)===expected,409,"发布状态已更新，请重新加载");
    const rules=doc.items.filter(r=>r.enabled).map(({id,title,content})=>({id,title,content}));
    if (withdraw && !current) return state;
    if (!withdraw) {
      check(rules.length,400,"没有已启用的原则可发布");
      check(!rules.some(r=>credentialLiteral.test(r.title) || credentialLiteral.test(r.content)),400,"已启用原则中包含疑似凭据，请移除后再发布");
      if (current && JSON.stringify((await asObject<Published>(store,PACK,current.id,true))?.rules)===JSON.stringify(rules)) return state;
    }
    const nextGeneration=generation+1;
    check(Number.isSafeInteger(nextGeneration),409,"发布状态已更新，请重新加载");
    // Never delete/reset this generation. Neither the value nor historical snapshots are in the
    // directory, and an old null-preview cannot recreate a publication after withdrawal.
    await store.save(GENERATION,userId,nextGeneration);
    if (current) await store.remove(PACK,current.id);
    if (withdraw) { await store.remove(INDEX,userId); return {current:null,generation:nextGeneration}; }
    const next:Index={id:randomUUID(),at:Date.now(),count:rules.length};
    await store.save(PACK,next.id,{owner:userId,rules} satisfies Published);
    await store.save(INDEX,userId,next);
    return {current:next,generation:nextGeneration};
  });
}
export async function listPublishedPrinciples(store: Store, userId: string, offset=0) {
  await member(store,userId);
  check(Number.isSafeInteger(offset) && offset>=0 && offset<=100000,400,"无效的目录页");
  // This is an index of the currently published snapshots only. Never scan private settings/history.
  const rows=await store.all("SELECT i.data,u.username,u.id FROM objects i INNER JOIN web_users u ON i.id=u.id WHERE i.kind=? AND u.disabled=0 AND u.role IN ('admin','operator') ORDER BY u.username,u.id LIMIT 31 OFFSET ?",INDEX,offset);
  return { releases:rows.slice(0,30).map(r=>({...listFields(JSON.parse(r.data) as Index),publisher:r.username,mine:r.id===userId})),next:rows.length>30?offset+30:null };
}
function checkReleaseId(id: string) {
  check(typeof id==="string" && /^[a-f0-9-]{36}$/.test(id),404,"发布已撤下或不存在");
}
async function activePack(store: Store,id: string,lock=false) {
  checkReleaseId(id);
  const p=await asObject<Published>(store,PACK,id,lock);
  check(p,404,"发布已撤下或不存在");
  const idx=await asObject<Index>(store,INDEX,p.owner,lock);
  const u=await store.one("SELECT username FROM web_users WHERE id=? AND disabled=0 AND role IN ('admin','operator')"+forUpdate(store,lock),p.owner);
  check(idx?.id===id && u,404,"发布已撤下或不存在");
  return {p,idx,publisher:String(u.username)};
}
export async function readPublishedPrinciples(store: Store,userId: string,id: string) {
  return store.transaction(async()=>{
    await member(store,userId);
    const {p,idx,publisher}=await activePack(store,id);
    return {...listFields(idx),publisher,mine:userId===p.owner,rules:p.rules.map(publicRule)};
  });
}
export async function importPublishedPrinciples(store: Store,userId: string,id: string,revision: unknown) {
  return store.transaction(async()=>{
    if (store.db.dialect==="mysql") {
      // Consistent owner ordering across reciprocal imports and concurrent publish/withdraw. Read only
      // the routing owner first; activePack then rechecks the current snapshot with locking reads.
      await member(store,userId);
      checkReleaseId(id);
      const hint=await store.one("SELECT JSON_UNQUOTE(JSON_EXTRACT(data,'$.owner')) AS owner FROM objects WHERE kind=? AND id=?",PACK,id);
      check(hint,404,"发布已撤下或不存在");
      for (const owner of [...new Set([userId,String(hint.owner)])].sort()) {
        if (owner===userId) await member(store,owner,true);
        else check(await store.one("SELECT id FROM web_users WHERE id=? FOR UPDATE",owner),404,"发布已撤下或不存在");
      }
    } else await member(store,userId,true);
    const {p}=await activePack(store,id,true);
    check(userId!==p.owner,400,"不能导入自己的发布");
    const doc=await lockedPrinciples(store,userId);
    const importKind="principle-import:"+userId;
    if (await asObject(store,importKind,id,true)) return {doc,added:0,already:true};
    requireRevision(doc,revision);
    // Deduplicate an unchanged source revision on republish, even if the recipient has edited its
    // local copy. Changed source text always appends a separate copy; imports never update a live rule.
    const appended:PrincipleItem[]=[], markers:string[]=[];
    for (const r of p.rules) {
      const key=createHash("sha256").update(JSON.stringify([p.owner,r.id,r.title,r.content])).digest("hex");
      if (await asObject(store,importKind,key,true)) continue;
      appended.push({id:randomUUID(),...publicRule(r),enabled:true}); markers.push(key);
    }
    const next=await writePrinciples(store,userId,doc,parsePrinciples([...doc.items,...appended]));
    for (const key of markers) await store.save(importKind,key,true);
    await store.save(importKind,id,true);
    return {doc:next,added:appended.length,already:false};
  });
}
