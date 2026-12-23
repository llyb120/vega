import type { BotShare } from "./bot-sharing";
import type { Group } from "./groups";
import type { Store } from "./store";
import { assert, id } from "./util";

export const BOT_SHARE = "bot-share";
export const BOT_ARCHIVE = "bot-group-archive";
export const BOT_MIGRATION = "migration:bot-groups-v1";
export const BOT_RESTORED = "bot-group-restored";

export type BotMigration = { version: 1; id: string; startedAt: number; groupCount: number; rolledBackAt?: number };
export type MigratedGrant = { userId: string; access: "use" | "read" };
export type Archive = {
  session: string; name: string; through: number; ownerDialogsIndexed?: boolean;
  // Original messages and tasks are never stamped in place. Record the boundary
  // and original task IDs here, so later work in the same chain stays separate.
  migration?: {
    id: string; at: number; groupId: string; taskIds: string[];
    bots: { employeeId: string; ownerId: string; linked: boolean; ownerSession?: string; dialogUsers: string[]; grants: MigratedGrant[] }[];
  };
};

export const botMigration = (store: Store) => store.get<BotMigration | undefined>(BOT_MIGRATION, undefined);

/** Called in the same transaction as each new archive, including on retries. */
export async function migrationForGroup(store: Store) {
  const existing = await botMigration(store);
  if (existing?.rolledBackAt) return existing;
  const batch: BotMigration = existing
    ? { ...existing, groupCount: existing.groupCount + 1 }
    : { version: 1, id: id("bg-"), startedAt: Date.now(), groupCount: 1 };
  await store.put(BOT_MIGRATION, batch);
  return batch;
}

/** Offline only. Omit the batch ID to preview. All writes, including the boot
 * guard, commit together. No deletion of sessions, tasks, files or messages. */
export async function rollbackBotGroups(store: Store, applyBatch?: string) {
  return store.transaction(async () => {
    const batch = await botMigration(store);
    const apply = applyBatch !== undefined;
    if (apply) assert(batch && applyBatch === batch.id, "Expected the exact batch ID from the rollback preview");
    const report = {
      status: !batch ? "not-migrated" : batch.rolledBackAt ? "already-rolled-back" : "preview",
      batchId: batch?.id, startedAt: batch?.startedAt, rolledBackAt: batch?.rolledBackAt,
      groups: 0, bots: 0, originalTasks: 0, ownerDialogs: 0, historyIndexes: 0,
      automaticGrants: 0, preservedMembers: 0, unmarkedGroups: 0, conflicts: 0,
    };
    const rows = await store.all("SELECT id,data FROM objects WHERE kind=?", BOT_ARCHIVE);
    const archives = rows.map(row => ({ key: String(row.id), record: JSON.parse(row.data) as Archive }));
    report.unmarkedGroups = archives.filter(({ record }) => !record.migration).length;
    if (!batch || batch.rolledBackAt) return report;
    const selected = archives.filter(({ record }) => record.migration?.id === batch.id);
    if (selected.length !== batch.groupCount || batch.version !== 1) report.conflicts++;
    const groups = await store.objectsByIds<Group>("group", selected.map(a => a.key));
    const links = new Map<string, { owner: string; groups: Set<string> }>();
    for (const { key, record } of selected) {
      const source = record.migration!;
      const group = groups.get(key);
      if (key !== source.groupId || !group || group.session !== record.session || !await store.hasSession(record.session))
        report.conflicts++;
      report.groups++;
      report.originalTasks += source.taskIds.length;
      for (const bot of source.bots) {
        if (bot.ownerSession) report.ownerDialogs++;
        report.historyIndexes += bot.dialogUsers.length;
        if (!bot.linked) continue;
        const entry = links.get(bot.employeeId) ?? { owner: bot.ownerId, groups: new Set<string>() };
        if (entry.owner !== bot.ownerId) report.conflicts++;
        entry.groups.add(key);
        links.set(bot.employeeId, entry);
      }
    }
    report.bots = links.size;
    const shares = await store.objectsByIds<BotShare>(BOT_SHARE, [...links.keys()]);
    for (const [employeeId, link] of links) {
      const share = shares.get(employeeId);
      if (!share || share.ownerId !== link.owner || share.employeeId !== employeeId) {
        report.conflicts++;
        continue;
      }
      if ([...link.groups].some(group => !share.sources.includes(group))) report.conflicts++;
      share.sources = share.sources.filter(group => !link.groups.has(group));
      for (const group of link.groups) delete share.sourceLabels?.[group];
      share.members = share.members.filter(member => {
        const origin = member.migration;
        // An explicit owner choice (even choosing the same level) removes the
        // migration stamp. Also fail closed on unexpected later changes.
        if (origin?.id === batch.id && (!origin.groups.length || origin.groups.some(group => !link.groups.has(group))))
          report.conflicts++;
        if (origin?.id !== batch.id || member.access !== origin.access || member.settings) {
          report.preservedMembers++;
          return true;
        }
        report.automaticGrants++;
        // Keep a private conversation addressable for a future explicit re-grant.
        if (!member.session) return false;
        member.access = "revoked";
        delete member.migration;
        return true;
      });
    }
    if (!apply) return report;
    assert(selected.length > 0 && !report.conflicts, "Missing or changed migration sources. No changes applied.");
    for (const [employeeId, share] of shares) {
      if (share.migrationId === batch.id && !share.members.length && !share.sources.length)
        await store.remove(BOT_SHARE, employeeId);
      else await store.save(BOT_SHARE, employeeId, share);
    }
    const rolledBackAt = Date.now();
    for (const { key, record } of selected) {
      // Keep the manifest for audit. The derived history/media indexes require
      // an active matching archive, so they are now inert.
      await store.save(BOT_RESTORED, key, { ...record, rolledBackAt });
      await store.remove(BOT_ARCHIVE, key);
    }
    await store.put(BOT_MIGRATION, { ...batch, rolledBackAt });
    return { ...report, status: "rolled-back", rolledBackAt };
  });
}
