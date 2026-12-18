## Scope & Hypothesis

- **Session / Step:**
- **Problem:**
- **Smallest behavior change:**
- **Rejected alternatives:**

## Architectural & Protected-Path Check

- [ ] Does this change alter semantics, authority, schema/migrations, capability contracts, sandbox/egress, evaluator/promoter, or CI?
- [ ] If yes: matching `specs/` or `docs/decisions/ADR-XXX.md` updated and relevant invariant/contract tests added.
- [ ] Kernel nonblank production line count impact (if applicable): `N/A` or `<before> -> <after> / 2000`.

## Invariants & Failure Atlas

- **Affected invariants (`I01`–`I15`):**
- **Covered unhappy paths (`U01`–`U20`):**

## Verification (Actual Commands & Results)

```bash
npm run check
```

- Observed result (including any skips or environment blockers):
- Benchmark / cost impact (if applicable):

## Recovery, Rollback & Limitations

- **Rollback path:**
- **Explicit non-guarantees / limitations:**

## Maintainer Sign-Off

- [ ] Code walked through and understood; no unreviewed architectural changes, secrets, or local state committed.
