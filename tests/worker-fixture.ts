import { fixturePacket, fixtureReview } from "./model-text-fixture";
import type { Engine } from "../server/core/engine";
import type { Store } from "../server/core/store";

/** A task can only start for an active, writable BOT owner. */
export async function workerOwner(store: Store, id = "owner") {
  await store.run("INSERT OR IGNORE INTO web_users VALUES(?,?,?,?,?,?,?)", id, id, "unused", "operator", 0, Date.now(), 0);
}

/** Keep scripted worker turns separate from independent audit requests. */
type Chat = Engine["providers"]["chat"];
export function withReviewer(worker: Chat): Chat {
  return async function (this: Engine["providers"], ...args) {
    if (args[10] !== "delivery-review") return worker.apply(this, args);
    const raw = args[2].at(-1)!.text!;
    const packet = fixturePacket(raw);
    const refs = packet.receipts.filter((r: { ok: boolean }) => r.ok).map((r: { ref: string }) => r.ref);
    return { role: "assistant", text: fixtureReview(raw, {
      passed: true, basis: refs.length ? "receipts" : "answer", refs, missing: [],
    }) };
  };
}
