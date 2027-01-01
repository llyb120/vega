import type { Message } from "./store";

// Only projections of the host's ambient task directory, never task records,
// delivery receipts, quotes, authorization rules or the user's messages.
export const DM_DIRECTORY_PREFIX = "\n[当前任务索引] ";
export const DM_DIRECTORY_END = "\n不要对 done 任务使用 resume；追问结果优先 employee_task_inspect，仅当确属同一任务的后续延伸时才用 parentTaskId 建链，独立新需求或原任务已删除后请省略 parentTaskId 直接新建独立任务。\n";
const groups = ["active", "recentDone", "other"] as const;
type Entry = Record<string, any>;

/** The directory is for locating tasks. Keep the qualification, counts and
 * recorded gaps; the potentially large individual proof DTOs belong in the
 * selected task's detail. Never infer a verdict from an omitted fact. */
export function dmDirectoryEntry(item: Entry): Entry {
  const proof = item.hostAcceptance;
  if (!Array.isArray(proof?.facts) || !proof.facts.length ||
      (proof.facts.length <= 2 && JSON.stringify(proof.facts).length < 512)) return item;
  const {facts, ...summary} = proof;
  return {...item, hostAcceptance: {...summary, factDetails: facts.length,
    detail: "逐项证据请按任务 ID 查详情，不据此判断已全部验证。"}};
}

/** One forward pass over the actual *surviving* host snapshots. References
 * never depend on a folded-away/deleted row, another session or a
 * request. Adding turns does not edit yesterday's on-wire prefix. */
export function dmDirectoryProjection() {
  const prior = new Map<string, string>();
  return (row: Message): Message => {
    const s = row.text;
    if (row.name || row.role !== "user" || row.runtime !== "dynamic" || !s?.startsWith(DM_DIRECTORY_PREFIX)) return row;
    const end = s.indexOf("\n", DM_DIRECTORY_PREFIX.length);
    if (end < 0 || !s.startsWith(DM_DIRECTORY_END, end)) return row;
    let index: Record<string, Entry[]>;
    try { index = JSON.parse(s.slice(DM_DIRECTORY_PREFIX.length,end)); } catch { return row; }
    // Strict legacy host envelope. Do not guess at unknown or future formats.
    if (!index || Object.keys(index).length !== groups.length ||
        !groups.every(k => Array.isArray(index[k]) && index[k].every(v => v && typeof v.id === "string" && typeof v.status === "string"))) return row;
    let reused = false, changed = false;
    const current = new Map<string,string>();
    for (const group of groups) index[group] = index[group].map(value => {
      const compact = dmDirectoryEntry(value), bytes = JSON.stringify(value);
      current.set(value.id, bytes);
      if (compact !== value) changed = true;
      // Retain small rows verbatim; don't pay for an indirection when it
      // buys nothing. Reappearing or changed records get a fresh full row.
      if (prior.get(value.id) === bytes && (compact === value ? bytes.length : JSON.stringify(compact).length) > 256) {
        reused = true;
        return {id:value.id, status:value.status, ...(value.title && {title:value.title}), unchanged:true};
      }
      return compact;
    });
    prior.clear(); for (const [id, bytes] of current) prior.set(id, bytes);
    if (!reused && !changed) return row;
    return {...row, text: DM_DIRECTORY_PREFIX + JSON.stringify(index) + s.slice(end) +
      (reused ? "\n索引中 unchanged=true 的任务，其余字段与上次同 ID 索引完全相同；本轮分组和状态以上表为准，详情按 ID 查。" : "")};
  };
}
