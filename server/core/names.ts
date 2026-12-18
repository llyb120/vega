import type { Employee } from "./employee";
import { assert } from "./util";

/** Names compare case- and width-insensitively ("ABC" = "abc" = "ＡＢＣ"). */
export const nameKey = (name: string) => name.trim().normalize("NFKC").toLowerCase();

/**
 * An employee name must be unique among its owner's employees, so the owner (and `@名称` in a group, where only
 * names show) can always tell them apart. Group chats additionally check names against every member (groups.ts).
 * Call inside the write transaction.
 */
export async function assertNameFree(root: Employee, name: string, who: { id: string; ownerId: string }) {
  const key = nameKey(name);
  for (const other of await root.all()) {
    if (other.employeeId === who.id) continue;
    const p = await other.profile();
    assert(!(nameKey(p.name) === key && p.ownerId === who.ownerId), `名称「${name.trim()}」已被你名下的另一位热心市民（${p.id}）使用，请换一个名称`);
  }
}

export type Mention = { index: number; length: number; id: string; name: string };
/**
 * `@名称` in a message: the longest known name right after "@" (names may contain spaces, Chinese text has no word
 * breaks). An "@" right after a letter or digit (an email address) is not a mention.
 */
export function parseMentions<T extends { id: string; name: string }>(text: string, people: T[]) {
  const byLength = [...people].filter((p) => nameKey(p.name)).sort((a, b) => b.name.length - a.name.length);
  const found: (Mention & { person: T })[] = [];
  for (let i = text.indexOf("@"); i >= 0; i = text.indexOf("@", i + 1)) {
    if (i > 0 && /[\p{L}\p{N}_]/u.test(text[i - 1])) continue;
    const tail = text.slice(i + 1);
    const explicit = /^\{([^}]+)\}/.exec(tail);
    const key = tail.normalize("NFKC").toLowerCase();
    const hit = explicit ? people.find(p => p.id === explicit[1]) : byLength.find(p => key.startsWith(nameKey(p.name)));
    if (!hit) continue;
    const rest = key.slice(nameKey(hit.name).length);
    // A typo or unknown longer name must not address a shorter employee. Allow common unspaced CJK requests.
    if (!explicit && /^[\p{L}\p{N}_.-]/u.test(rest) && !/^(?:请|麻烦|帮|你|能否|看看|看下|继续|在吗|你好|处理|检查|核验|验收|整理)/u.test(rest)) continue;
    found.push({ index: i, length: 1 + (explicit?.[0].length ?? hit.name.trim().length), id: hit.id, name: hit.name, person: hit });
  }
  return found;
}
