# Exact quoted-item continuation (narrow first slice)

Quote preview text is for display, not identity. When a user submits a reply to
an assistant receipt containing several cards, the server pins its original
order/digest by the exact quote sequence. An exclusive affirmative ordinal
selection (for example “只更新第二项的现价，第一项别动”) can identify a single
ordinary, completed, same-owner and same-dialog matter. A numbered prose list
must agree with the cards. The host recognizes ordinary Arabic/Chinese,
full-width, parenthesized and common Markdown numbering (including clear
ordinal labels and numbered table rows). Clearly project-labelled table rows,
even without explicit numbers, must also match the card order; unrelated tables
are not guessed to be project order. Numbering normalization does not equate
resource names: each matching row must contain the real literal title, not a
name made equivalent by stripping underscores or folding Unicode. Explicit
unrecognized, conflicting, inline or non-unique list forms are not treated as
unnumbered card order; plain explanatory prose does retain that original order. Deleted/filtered cards cannot
be renumbered. An affirmative clause that joins multiple targets, is a question,
or explicitly defers/forbids execution is outside this single immediate grant;
multiple fields of the same selected item remain valid. Unknown, conflicting or
unauthorized selections never fall back to the newest task.

The host supplies the selected ID to the same chat model turn, without a routing
model call. A single local follow-up is saved before dispatch in the existing
route manifest with the original user source, exact selected span, quote digest,
registered matter membership, and current target revision/publication fence.
Task creation and the receipt commit together; a crash only resumes an unentered
local enqueue. A committed result is reconciled, not repeated. A new input,
changed order, changed revision, missing grant, or different active execution
cannot silently authorize the old pending proposal. The existing D1 plain-input
manifest digest and ordinary single-card quote path are unchanged.

The worker receives the original current human request and host-identified item,
not an expansion of the model's proposed instructions. The cross-item old quote
body is not reinjected into the worker; any scoped predecessor context remains
historical only. Fresh price/state assertions need fresh observations. The old
source message and quote remain unchanged; the current request appears once.

Not a general language parser or a universal routing graph: this slice supports
one explicit ordinal follow-up on a completed canonical owner-DM matter. It does
not grant execution for ordinary ambiguous multi-card prose, active-session
resume, shared/foreign actor targets, attachments, mixed mutations or arbitrary
external side effects. Those need separately scoped per-item plans in the next
stage. Neither reading an old receipt nor a matching title grants new authority.
