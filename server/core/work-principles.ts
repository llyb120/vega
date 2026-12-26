import type { Store } from "./store";
import { assert } from "./util";

import { check } from "./auth";
import {
  MAX_PRINCIPLE_ITEMS, WORK_PRINCIPLES_MAX, mergePrinciples, principleItems,
  principleIssue, samePrinciples, type PrincipleItem,
} from "../../shared/work-principles";
export { WORK_PRINCIPLES_MAX };
const KIND = "user-work-principles";
type Document = { items: PrincipleItem[]; workPrinciples: string };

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

export async function workPrincipleDocument(store: Store, ownerId: string): Promise<Document> {
  const saved = await store.object<string | Document>(KIND, ownerId) ?? "";
  return typeof saved === "string" ? { items: principleItems(saved), workPrinciples: saved } : saved;
}

export async function getWorkPrinciples(store: Store, ownerId?: string) {
  return ownerId ? (await workPrincipleDocument(store, ownerId)).workPrinciples : "";
}

export async function savePrincipleItems(store: Store, ownerId: string, raw: unknown, expected?: unknown) {
  const items = parsePrinciples(raw);
  return store.transaction(async () => {
    const previous = await workPrincipleDocument(store, ownerId);
    verifyPrincipleBase(previous.items, expected);
    const next = { items, workPrinciples: mergePrinciples(items) };
    await store.save(KIND, ownerId, next);
    return next;
  });
}

export async function setWorkPrinciples(store: Store, ownerId: string, value: unknown) {
  assert(typeof value === "string" && value.length <= WORK_PRINCIPLES_MAX, "公共工作原则须为不超过 8000 字的文本");
  const text = value.trim();
  // An older client re-saving the same flattened text must not discard titles or paused items.
  await store.transaction(async () => {
    const saved = await store.object<string | Document>(KIND, ownerId);
    if (typeof saved !== "object" || saved.workPrinciples !== text) await store.save(KIND, ownerId, text);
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
