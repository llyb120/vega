# Current-frame evidence query sessions

Delivery review keeps original tool observations separate from the material
presented to a model. The execution host records oversized, already-redacted
tool results before its normal inline-preview compaction. A captured source
is bound to its exact task/session/owner/group, tool call, stored preview and
content hash. Its immutable text is chunked and deduplicated within that source
scope. It does not grant file-system, browser, execution, or arbitrary-path
access to the reviewer.

The review session accepts one line at a time:

- `LIST 0`: list the current authorized receipt/report/attachment directory, continuing at `next`.
- `READ main#42 0`: get a receipt range and continue at `next`. `READ P2 0` and `READ F1 0` read a report section or captured textual attachment.
- `FIND keyword` and `FIND NEXT <cursor>`: search authorized receipts in pages. `FIND IN F1 keyword` or `FIND IN P2 keyword` searches a particular textual attachment or report section.
- `READ BATCH ["READ main#42 0","FIND keyword"]`: combine 2–4 independent read commands in one model round.
- `LIST READS 0`: enumerate the durable record of previously supplied source ranges and hashes. `NOTE main#42 100 literal short quotation` records an exact already-read quotation for later context. These are retrieval records, **not approved conclusions**.

The query protocol has a bounded response/page and batch size, not a fixed
cumulative read count or accumulated-character cap. The host retains actual
source references/ranges and rotates the visible model history with the
selected model's context capacity. A model's existing output/context,
cancellation, account token/cost controls, current-frame permissions,
verification criteria, and final independent verdict rules remain binding.
Repeated invalid commands or a series of attempts with no meaningful new
material/query progress stop instead of consuming unbounded requests.
Micro-offset changes and the metadata they create do not constitute new
substantive evidence.

A captured source is the **exact output received by the execution host**. It
does not restore portions that a tool or upstream service itself omitted,
nor make a page screenshot or a file path proof of an unobserved fact.
Upstream partial outputs, historical inline previews lacking an immutable
capture, sensitive omissions and missing/changed chunks are explicitly
identified. The host never follows an archive path supplied by the model
or embedded in a historical textual preview. Every cited captured source
must retain its exact content identity and authorized source row.

Full read checkpoints are scoped to the exact proposal, task frame and
source identities. Previously retrieved ranges and literal quotations do
not imply a passed review. Previously approved sections continue to use
the existing independent review checkpoint rules. Session history cleanup
or task retirement removes/invalidate the corresponding capture/query
objects; changed task ownership or source identity cannot reuse them.

The existing human-facing expert diagnostic archive is separate from this
evidence store. Its export/transport limits do not limit the authorized
evidence that the review model can query.
