import { randomUUID } from "node:crypto";
import type { Store } from "./store";
import { assert } from "./util";

import { check } from "./auth";
import {
  MAX_PRINCIPLE_ITEMS, WORK_PRINCIPLES_MAX, mergePrinciples, principleItems,
  principleIssue, samePrinciples, type PrincipleItem,
} from "../../shared/work-principles";
export { WORK_PRINCIPLES_MAX };
const KIND = "user-work-principles";
type VersionHead = { id: string; active: number; latest: number };
type Document = { items: PrincipleItem[]; workPrinciples: string; revision?: number; versions?: VersionHead[] };
type Version = { number: number; title: string; content: string };
const historyKind = (owner: string, id: string) => "principle-v:" + JSON.stringify([owner,id]);
const versionKey = (n: number) => String(n).padStart(16,"0");
const conflict = "工作原则已在其他地方修改，请重新加载后再编辑";
export const revisionOf = (doc: Document) => doc.revision ?? 0;
export const versionHeads = (doc: Document): VersionHead[] => doc.versions ?? doc.items.map(({ id }) => ({ id, active: 1, latest: 1 }));
export function requireRevision(doc: Document, n: unknown) {
  check(Number.isSafeInteger(n) && n === revisionOf(doc), 409, conflict);
}
export function parsePrinciples(raw: unknown): PrincipleItem[] {
  check(Array.isArray(raw) && raw.length <= MAX_PRINCIPLE_ITEMS, 400, "工作原则须为不超过 100 项的列表");
  const seen = new Set<string>();
  const items = raw.map(item => {
    check(item && typeof item.id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(item.id) && !seen.has(item.id),
      400, "工作原则标识重复或无效");
    seen.add(item.id);
    check(typeof item.title === "string" && item.title.length <= 80 && !/[\r\n]/.test(item.title)
      && typeof item.content === "string" && item.content.length <= WORK_PRINCIPLES_MAX
      && (item.enabled === undefined || typeof item.enabled === "boolean"), 400, "标题最多 80 字，正文最多 8000 字");
    return { id: item.id, title: item.title.trim(), content: item.content.trim(), enabled: item.enabled !== false };
  });
  const issue = principleIssue(items);
  check(!issue, 400, issue);
  return items;
}

export function verifyPrincipleBase(current: PrincipleItem[], expected: unknown) {
  if (expected !== undefined) check(samePrinciples(parsePrinciples(current), parsePrinciples(expected)),
    409, "工作原则已在其他地方修改，请重新加载后再编辑");
}

function normalize(saved?: string | Document): Document {
  if (typeof saved === "object") return saved;
  return { items: principleItems(saved || ""), workPrinciples: saved || "" };
}
export async function workPrincipleDocument(store: Store, ownerId: string): Promise<Document> {
  return normalize(await store.object<string | Document>(KIND, ownerId));
}
// All mutation paths lock the same per-owner primary key. MySQL locking reads see the latest
// committed value even when an enclosing approval transaction already read an older snapshot.
export async function lockedPrinciples(store: Store, ownerId: string): Promise<Document> {
  await store.run("INSERT OR IGNORE INTO objects(kind,id,data) VALUES(?,?,?)", KIND, ownerId, JSON.stringify(""));
  const row = await store.one("SELECT data FROM objects WHERE kind=? AND id=?" +
    (store.db.dialect === "mysql" ? " FOR UPDATE" : ""), KIND, ownerId);
  return normalize(JSON.parse(row!.data));
}
export async function getWorkPrinciples(store: Store, ownerId?: string) {
  return ownerId ? (await workPrincipleDocument(store, ownerId)).workPrinciples : "";
}
async function appendVersion(store: Store, owner: string, item: PrincipleItem, number: number) {
  const version: Version = { number, title:item.title, content:item.content };
  // INSERT, not upsert: historical contents are immutable even if a future caller passes a bad revision.
  await store.run("INSERT INTO objects(kind,id,data) VALUES(?,?,?)", historyKind(owner,item.id), versionKey(number), JSON.stringify(version));
}
export async function writePrinciples(store: Store, owner: string, current: Document, items: PrincipleItem[],
  selected?: ReadonlyMap<string,number>) {
  if (samePrinciples(current.items,items) && !selected?.size) return current;
  const heads = new Map(versionHeads(current).map(head => [head.id, head]));
  if (!current.versions) for (const item of current.items) await appendVersion(store,owner,item,1);
  const old = new Map(current.items.map(r => [r.id,r]));
  const versions: VersionHead[] = [];
  for (const item of items) {
    const prev = old.get(item.id), head = heads.get(item.id);
    if (!prev || !head) {
      check(!(await store.object(historyKind(owner,item.id),versionKey(1))),409,"已删除的原则标识不能复用，请重新新建");
      await appendVersion(store,owner,item,1);
      versions.push({ id:item.id,active:1,latest:1 });
    } else if (selected?.has(item.id)) {
      const number=selected.get(item.id)!;
      const v=await store.object<Version>(historyKind(owner,item.id),versionKey(number));
      check(v && v.number===number && v.title===item.title && v.content===item.content,409,"原有版本已不可用");
      versions.push({ ...head, active:number });
    } else if (prev.title !== item.title || prev.content !== item.content) {
      await appendVersion(store,owner,item,head.latest+1);
      versions.push({ id:item.id,active:head.latest+1,latest:head.latest+1 });
    } else versions.push(head);
  }
  const next: Document = { items, workPrinciples: mergePrinciples(items), revision:revisionOf(current)+1, versions };
  await store.save(KIND,owner,next);
  return next;
}
export async function savePrincipleItems(store: Store, ownerId: string, raw: unknown, expected?: unknown, revision?: unknown, restoring?: ReadonlyMap<string,number>) {
  const items = parsePrinciples(raw);
  return store.transaction(async () => {
    const current = await lockedPrinciples(store,ownerId);
    if (revision !== undefined) requireRevision(current,revision);
    verifyPrincipleBase(current.items,expected);
    return writePrinciples(store,ownerId,current,items,restoring);
  });
}
export async function ruleHistory(store: Store, owner: string, id: string, before = Number.MAX_SAFE_INTEGER) {
  const doc=await workPrincipleDocument(store,owner), item=doc.items.find(r=>r.id===id);
  const head=versionHeads(doc).find(r=>r.id===id);
  check(item && head,404,"找不到这条原则");
  check(Number.isSafeInteger(before) && before>0,400,"无效的版本页");
  const rows = doc.versions ? (await store.all("SELECT data FROM objects WHERE kind=? AND id<? ORDER BY id DESC LIMIT 11",
    historyKind(owner,id),versionKey(Math.min(before,head.latest+1)))).map(r=>JSON.parse(r.data) as Version)
    : before>1 ? [{ number:1,title:item.title,content:item.content }] : [];
  return {active:head.active, revision:revisionOf(doc), versions:rows.slice(0,10), before:rows.length>10?rows[9]!.number:null};
}
export async function selectRuleVersion(store: Store, owner: string, id: string, number: unknown, revision: unknown) {
  return store.transaction(async()=>{
    const doc=await lockedPrinciples(store,owner); requireRevision(doc,revision);
    const head=versionHeads(doc).find(r=>r.id===id);
    check(head && typeof number==="number" && Number.isSafeInteger(number) && number>=1 && number<=head.latest,404,"找不到这个版本");
    if (head.active===number) return doc;
    const v=await store.object<Version>(historyKind(owner,id),versionKey(number)); check(v && v.number===number,404,"找不到这个版本");
    const rows=parsePrinciples(doc.items.map(r=>r.id===id?{ ...r,title:v.title,content:v.content }:r));
    return writePrinciples(store,owner,doc,rows,new Map([[id,number]]));
  });
}
export async function setWorkPrinciples(store: Store, ownerId: string, value: unknown) {
  assert(typeof value === "string" && value.length <= WORK_PRINCIPLES_MAX, "公共工作原则须为不超过 8000 字的文本");
  const text=value.trim();
  await store.transaction(async()=>{
    const doc=await lockedPrinciples(store,ownerId);
    if (doc.workPrinciples===text) return;
    check(doc.items.length<=1 && doc.items.every(r=>r.enabled),409,"已有分项或停用的原则，请使用新版编辑器重新加载");
    const prior=doc.items[0];
    const id=prior?.id ?? ((await store.object(historyKind(ownerId,"original"),versionKey(1))) ? randomUUID() : "original");
    await writePrinciples(store,ownerId,doc,text?[{id,title:prior?.title??"原有原则",content:text,enabled:true}]:[]);
  });
  return text;
}

export async function migrateWorkPrinciples(store: Store) {
  await store.transaction(async () => {
    const { workPrinciples, ...config } = await store.get<Record<string, unknown>>("config", {});
    if (typeof workPrinciples !== "string" || !workPrinciples.trim()) return;
    // Like the legacy default employee, the old site setting belongs to the initializing admin, not every account.
    const owner = await store.one("SELECT id FROM web_users WHERE role='admin' ORDER BY createdAt,id LIMIT 1");
    if (!owner) return;
    if (await store.object<string>(KIND, owner.id) === undefined) await store.save(KIND, owner.id, workPrinciples.trim());
    await store.put("config", config);
  });
}

/**
 * Effective 工作原则 for one bot: its owner's shared text first, then that bot's private instruction.
 * Private text supplements the public text. It does not replace or drop it.
 * An empty side is left out. When the public text is empty, the private string is returned unchanged
 * so a bot with only its own principles keeps today's prompt.
 */
export function effectiveWorkPrinciples(shared?: unknown, own?: unknown): string {
  const pub = typeof shared === "string" ? shared.trim() : "";
  const priv = typeof own === "string" ? own : "";
  if (!pub) return priv;
  const privateText = priv.trim();
  if (!privateText) return pub;
  return `${pub}\n\n${privateText}`;
}
