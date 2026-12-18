# 0008. Approval and evidence for persistent goals

Proposed for owner review. This supersedes the fleet execution path in ADR 0001.

The retired daemon used a mutable display ratio to decide whether to work. A session
can supply a number after an unrelated tool call. Neither the JSON store nor the
Workbench series binds it to an approved metric, a source window or a guard.
The V2 prototype adds those concepts but accepts missing guards and unverified
values. Its complete runtime is not safe to import.

For a measured goal the crew starts with one objective. Discovery can read
only a host-authorized source. The host supplies the available measurements,
their direction and aggregation. The model proposes a target, guard, sample
size and interval from the evidence. Only the owner or an authorized steerer can
approve that revision and its baseline; changing access, cancelling, sharing a
copy, and sharing or withdrawing lessons remain owner-only. Private goals cannot
be shared in place and default to personal-then-company connections; shared goals
use company connections only. The interval also bounds the age of the newest observation.
Meeting a target keeps the monitor active. A finding cannot supply a reading,
change the contract, authorize a write or declare success.

The approved source pins the visible tool catalog. Unchanged earlier approvals
receive no new tools. The approved budget includes discovery and stays fixed
for the revision. Earlier approvals retain the original $5 ceiling. Each model
turn and priced operation reserves against the same ledger. Only a local
operator with an independently verified provider receipt may settle unknown
inference usage. Settling cost never authorizes a missing action.

Each assignment can read, delegate, suspend or report. The scheduler allows
five tasks, two levels of delegation, three concurrent calls and up to six tool
requests per assignment per reading. The lead retains its principal. A suspended
graph moves to the next distinct reading with the same task IDs, principals
and dependencies. Findings retain their original reading in the journal.
A changed assignment cannot confer new permissions. A lead may commit one
approved write per source window. Stable sample IDs and timestamps prevent
a new write slot on relabel, reorder or restart. Only simulations grant writes
today. An uncertain write blocks further dispatch and cancellation completion.

The existing journal stores exact host requests, receipts and hashes to
reconstruct a decision. Never supply credentials to that context. Historical
records that only contain request hashes cannot be reconstructed this way.

Use a versioned SQLite database in the control plane data directory. One
exclusive connection owns it. Persist an intent before I/O, settle independently
of cancellation and retain uncertain charges. Keep the source receipts, decision
history and approvals here. Read them through authenticated commands and queries
shared by Workbench and CLI. This feature has no legacy fleets to migrate.
Remove the second scheduler, mutable session metrics, ungoverned model
launchers and file outbox. Preserve the host authentication, vault and
deployment. Provider integrations must pass the same gateway before activation.

Stop the writer before backup or restore. Preserve the
entire data directory, including the vault key and any SQLite journals. Older
builds ignore measured goals. Reconcile unknown usage before reactivation.
