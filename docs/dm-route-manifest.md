# Recovering a split private message after an interruption

A plain owner DM can produce several independent, immediate task-create calls in
one existing model turn. Before dispatch, the host stores their **entire** planned
set in the same transaction as the assistant proposal. It reuses that row and
the one original user message; it does not duplicate their text, insert extra
chat bubbles, or ask another model to route the message.

A host item ID binds the employee, owner, actor, dialog, source sequence and
digest to an exact non-overlapping source range and the new-matter operation.
The plan also pins the original assistant batch and arguments, history generation
and allowed scope. Before entering a call and in the task writer, the host checks
the current grant and source. The authoritative task/matter receipt and the new
task commit together. A matching completed item is not dispatched again.

On service restart, only an unentered item in this exact local-enqueue capability
can resume. An entered item without a receipt is **uncertain**, not an invitation
to try again. New human input, a reset, stop, revoked rights or an altered plan
never grant further execution. No GET can initiate recovery; deleting or clearing
the private session deletes its route records. Manifests are not a new public API.

This is deliberately **not** a general tool replayer or a new intent classifier.
Recognition precedes validation and the route-mode choice: when a plain local
multi-create proposal contains an item reference, every sibling must pass the
actual offered public tool schema, existing argument mapping (including mutually
exclusive scheduling fields), and batch-dependency check before any enqueue.
Only successfully normalized, effective extension arguments select the existing
extended dispatch path. An invalid title or schedule cannot opt the group out of
preflight. The extension path still uses its existing runtime business checks;
it does not acquire the restricted D1 replay grant. Wholly unreferenced proposals
and genuine mixed-tool batches retain their prior routing.

In the narrow D1 path, malformed source references and references that collide
under the existing whitespace-normalized dispatch receipt reject the entire
proposal, even if their raw source spans differ. The model can correct them with
distinct full source phrases. This preserves legacy dispatch identity rather
than creating a competing dedupe rule. Ordinary single-message behavior is
unchanged. Shared DMs, topic references,
quoted history, attachments, scheduled work, existing-task edits and RSI grants
are outside this initial domain.

Tests: `tests/dm-route-preflight.test.ts` exercises malformed and colliding
siblings against the real engine and SQLite; `tests/dm-route-recovery.test.ts` uses a real terminated process and a
persistent SQLite image; `tests/dm-route-app-browser.test.ts` exercises the
production H3 handlers and real App with a deterministic provider, a synthetic
local account, and one original chat bubble for two distinct matters.

Future acceptance (not implemented here): quoted multi-item receipts that share
an identical abbreviated preview but reverse the authoritative item order must
route a follow-up referring to “the second item” to the correct matter in each
case. The selected original receipt anchors the target; a recent unrelated
matter or the old quoted price must not substitute for fresh scoped evidence.
