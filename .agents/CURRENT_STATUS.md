# Current status

**Status revision:** 90

**Stage:** SEA receipt observation projection

**Summary:** Preserve validated final settled or rejected SEA receipt projections in the durable observation outbox when they match the Workbench event.

## Verified

- Cross-checked glossary targets, source links and the eleven semantic scenarios.
- Merged origin/main into the vocabulary branch; only the status files conflicted, and main's history is kept.
- assignment-lifecycle 48/48 (4 failed against cbb3857 sources), assignment 25, assignment-streaming 2, assignment-multiruntime-postgres 3, service-postgres alone 28/28, runtime-api assignment 74, protocol-connect assignment-wire 2, realitytrace interaction-event 14 and assignment-at17 4; typecheck clean; check 81/81; the one-command runtime-bun suite was not run on this head (left to a quiet window)
- New packages/runtime-bun/test/assignment-lifecycle.test.ts (14 tests, 1 test.failing known gap) and assignment-multiruntime-postgres.test.ts: against b4f2195 sources 8 of 12 lifecycle tests and the multi-runtime test failed; after the change all pass
- bun run typecheck clean; bun run check substrate 81/81
- Each run alone: runtime-bun assignment 25, assignment-streaming 2, assignment-lifecycle 14, service 53, rlm 15, observation 11, cognition 2; with isolated PostgreSQL (pg0 port 5438): shutdown-recovery 2, run-ownership 3, concurrency 11, service-postgres 28, assignment-multiruntime-postgres 1; runtime-api assignment 74; protocol-connect assignment-wire 2; realitytrace interaction-event 14, assignment-at17 4
- Persisted SQLite observation outbox preserves the validated receipt projection after reopen; malformed and mismatched bindings produce no receipt field (2 tests).
- Existing RealityTrace memory and SQLite delivery tests passed 10/10; semantic envelope tests 9/9; semantic-to-observation integration 1/1.
- Three focused receipt tests passed: persisted settled and rejected projections, mismatch controls and nonfinal omission; rejected persistence failed before the change.

## Limits

- The observation ordering coordinate of a progress event reads the lifecycle length at its guard; a control committing between that read and the commit can tie with it (not decreasing across controls read consistently)
- Not run against Cognate Workbench's browser journey; the fix reaches it only after a release and dependency bump
- Full bun test packages/runtime-bun not run as one command; files were run individually
- DEBT-034: resume re-runs the agent body, so effects outside a completed step repeat (known gap, exact double-effect test)
- Mixed-version fleets are unsupported for assignment runs (drain, then upgrade); no version fence
- Workbench receipt events must supply independent worldRef and decisionEnvelopeId; producer wiring is pending.
- Pinned RealityTrace 0.4.0 CLI unavailable locally; trace-backed SXR delivery currently sends the trace and correlation extensions, not the outbox receipt projection.
- Full workspace typecheck and just verify remain pending; this checkout uses reused offline dependencies.

## Next

Land the producer event bindings and validate the integrated Workbench-to-outbox path and pinned RealityTrace delivery.

## Evidence

- `GLOSSARY.md`
- `packages/runtime-bun/src/assignment.ts (readLifecycle, foldAssignment, append, finalizeStoppedRun)`
- `packages/runtime-bun/src/executor.ts (durableGuard, terminal commit loop)`
- `packages/runtime-bun/src/service.ts (cancelRun)`
- `packages/runtime-bun/src/fold.ts (assignmentControlStream)`
- `packages/runtime-bun/test/assignment-lifecycle.test.ts`
- `packages/runtime-bun/test/assignment-multiruntime-postgres.test.ts`
- `.agents/DEBT.md DEBT-033, DEBT-034`
- `packages/realitytrace/src/sea-settlement-receipt.ts`
- `packages/realitytrace/test/receipt-observation.test.ts`


Spec: `.agents/specs/software-design-spec-cognate.-frameworkmd`. Ledger: `requirements/ledger.yaml`.
