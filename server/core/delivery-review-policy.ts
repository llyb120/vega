import type { Store } from "./store";

/** This release opts every existing Bot out exactly once, at server startup. */
export const DELIVERY_REVIEW_DEFAULT_OFF_MIGRATION = "migration:delivery-review-default-off-v1";

/** Only reset Bot profile preferences. Never reinterpret a task, version, or
 * an already frozen assistant tool batch. The new preference is independent
 * of the host preflight, the coding planner/verifier and user approvals. */
export async function migrateDeliveryReviewDefaultOff(store: Store): Promise<void> {
  if (await store.get(DELIVERY_REVIEW_DEFAULT_OFF_MIGRATION, false)) return;
  await store.transaction(async () => {
    // Claim the settings primary key before reading/updating any Bot.
    // SQLite serializes BEGIN IMMEDIATE; MySQL translates INSERT OR IGNORE
    // to INSERT IGNORE, and the unique key serializes competing claims even
    // without relying on the server-wide singleton lock. A losing claimant
    // cannot reset a setting manually re-enabled after the winning commit.
    // The marker is invisible until this transaction commits, and rolls
    // back with these writes on any error.
    const claim = await store.run("INSERT OR IGNORE INTO settings(name,value) VALUES(?,?)",
      DELIVERY_REVIEW_DEFAULT_OFF_MIGRATION, "true");
    if (!claim.changes) {
      if (!await store.get(DELIVERY_REVIEW_DEFAULT_OFF_MIGRATION, false))
        throw new Error("Invalid delivery review preference migration marker");
      return;
    }
    const reset = (profile: unknown) => {
      if (!profile || typeof profile !== "object" || Array.isArray(profile))
        throw new Error("Invalid Bot profile during delivery review preference migration");
      const record = profile as Record<string, unknown>;
      return record.deliveryReviewEnabled === false ? undefined : { ...record, deliveryReviewEnabled: false };
    };
    // The legacy built-in Bot is stored in settings, not in objects.
    if (!await store.get("employee:default-deleted", false)) {
      const legacy = await store.get<Record<string, unknown> | undefined>("employee", undefined);
      if (legacy !== undefined) {
        const next = reset(legacy);
        if (next) await store.put("employee", next);
      }
    }
    for (const row of await store.all("SELECT id,data FROM objects WHERE kind=?", "employee")) {
      const next = reset(JSON.parse(row.data));
      if (next) await store.save("employee", row.id, next);
    }
    // Marker and profile changes are committed together by the transaction.
  });
}
