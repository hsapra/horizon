# 0008. Approval and evidence for persistent goals

Proposed for owner review. This changes ADR 0001 for newly measured crews only.

The old daemon uses a mutable display ratio to decide whether to work. A session
can supply a number after an unrelated tool call. Neither the JSON store nor the
Workbench series binds it to an approved metric, a source window or a guard.
The V2 prototype adds those concepts but accepts missing guards and unverified
values. Its complete runtime is not safe to import.

For a measured goal the crew starts with one objective. Discovery can read
only a host-authorized source. The host supplies the available measurements,
their direction and aggregation. The model proposes a target, guard, sample
size and interval from the evidence. Only the owner can approve that revision
and its baseline. The interval also bounds the age of the newest observation.
Meeting a target keeps the monitor active. A finding cannot supply a reading,
change the contract, authorize a write or declare success.

Each distinct reading can start an investigation. A task can return a finding
or delegate questions. A task row is necessary to resume individual siblings
and enforce dependencies without replaying every model call. There is no
separate crew roster or workstream. The scheduler limits depth to two, work
to five tasks per reading and concurrent operations to three. Children have
only a bounded model turn on the same evidence and, when needed, a final
synthesis. All share the goal allowance. Whole-goal cancellation fences the
tree. No child can cancel a sibling or authorize an external action.

Use a versioned SQLite database in the control plane data directory. One
exclusive connection owns it. Persist an intent before I/O, settle independently
of cancellation and retain uncertain charges. Keep the source receipts, decision
history and approvals here. Read them through authenticated commands and queries
shared by Workbench and CLI. The old crew aggregate would require invented
fields (including a sales domain and a sandbox) and would trigger an unrestricted
daemon tick. Never insert measured goals there. No automatic import or dual
execution of old crews. Existing auth, vault and deployments stay in place.

This is a staged cutover. Stop the writer before backup or restore. Preserve the
entire data directory, including the vault key and any SQLite journals. Older
builds ignore measured goals. Reconcile unknown usage before reactivation.
