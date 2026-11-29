# Current status

**Status revision:** 92

**Recorded at:** 2026-11-29T13:28:12Z

**Stage:** PR #94: invariants I3, I5 and I6 checked in full at ground truth; defects fixed in decide and the store (ticket #113)

**Summary:** Root-cause redesign: an RLM invocation now has one owner, the aggregate in rlm-invocation.ts. evolve and decide are pure; execute is the only function that appends to rlm-control/<parentRunId> (fold, decide, compare-and-set append, re-fold on a lost race). Effects (start child, provider.invoke, provider.cancel) run only after the licensing transition commits; release is derived from state; every entry point (invoke, inspect, cancel, revoke, parent cancel, child cancel, start, replay, reconcile) is a command; legacy attempts are evidence only (ImportLegacy) and never driven; the provider boundary is one frozen facade and one guarded snapshot. rlm-control.ts is deleted and rlm.ts is rewritten around the aggregate. A public startRun of agent.rlm is refused; the internal startRlmChild starts the admitted child. cancelRun of a protocol-2 child routes to RequestCancel; cancelRun of any run appends CancelParent atomically with run.cancelled, and the effect runner delivers provider.cancel to every dispatching attempt. Invariants I1 to I7 are checked at ground truth (event store plus provider call log) by a fast-check model over interleavings of every entry point (rlm-model.test.ts), seed 20261128. The 16 named round-6 regressions were red on 534b694 (commit d0f8480) and are green. DEBT-035 and DEBT-036 resolved; DEBT-037 remains the one declared residual. BREAKING: a direct start of agent.rlm is refused, getStartChild and getStore are required, revokeRlmGrant takes the runtime, state-bound rlm bindings are no longer read, mixed-version fleets are unsupported. Round 7 (ground-truth invariants): I3 checks the child's run.started actor id and kind and its input against the admitted principal and request; I5 replays a fresh runtime at crash points with zero provider.invoke calls and the accepted status; I6 is a differential of decide on the history as written, as stored and fully erased, with erasure commands in the model. Defects found, each a named regression red on a61347a: an operator result while the provider runs accepted the outcome and requested the stop in two transitions (#26; AcceptOutcome now carries the stop request, decided in decide), legacy import lost revocation reasons and released records (#20, #21), a legacy cancel could touch another parent's child (#22), a closed runtime still delivered effects (#23), replay needed the provider after the outcome was accepted (#24), an erased step result crashed replay (#25), and a child cancel by another tenant wrote a request (#27). PostgreSQL: concurrent erasures of one event raised the append-only trigger; erasePayload is idempotent under a row lock. The model property now fails if fast-check stops early.

## Verified

- Green on pg0 cogasg port 5433, each file alone: runtime-bun rlm.test.ts 97/97; rlm-model.test.ts 25/25 (200 runs, seed 20261128); rlm-recovery.test.ts 8/8; runtime-api rlm.test.ts 18/18; service 53/53; shutdown-recovery 2/2; run-ownership 3/3; concurrency 11/11; service-postgres 28/28; assignment 25/25; assignment-lifecycle 48/48; assignment-multiruntime-postgres 3/3; assignment-streaming 2/2; store-postgres commit-order 7/7
- Model property, seed 20261128: 2000 runs on sqlite (all 2000 executed, 1185 s); 50 runs on PostgreSQL (pg0 port 5433)
- One-process bun test packages/runtime-bun on pg0: 441 pass, 17 skip (CEP_REPO and the live SEA-Forge binary are unset), 0 fail
- Mutation checks (temporary, reverted): admitted principal kind changed at child start (I3 failed), child input altered (I3), accepted status altered on replay (I5), replay calling the provider (caught as I2 invoked twice), revocation read from erasable payload (I6 failed)
- Red on a61347a: regressions #20 to #24, #26, #27 and the concurrent-erasure test
- bun run typecheck clean; bun run check: substrate check passed, 81 requirements (81 implemented, 0 blocked, 0 candidate)

## Limits

- The observation ordering coordinate of a progress event reads the lifecycle length at its guard; a control committing between that read and the commit can tie with it (not decreasing across controls read consistently)
- Not run against Cognate Workbench's browser journey; the fix reaches it only after a release and dependency bump
- DEBT-034: resume re-runs the agent body, so effects outside a completed step repeat (known gap, exact double-effect test)
- Mixed-version fleets are unsupported for assignment runs (drain, then upgrade); no version fence
- The PR #94 reviews were non-independent Sonnet sessions
- DEBT-037: the runtime cannot verify a declared contextDigest (no resolver for context references); attempt exclusion uses a runtime-computed task key
- Mixed-version fleets are unsupported for rlm invocations: an older node does not know the control stream
- The PR #94 reviews were non-independent Sonnet sessions; the delta-5 review was a blind Sol review of f867337
- DEBT-037: the runtime cannot verify a declared contextDigest; the task key is a fingerprint of purpose, acceptance and context references
- The window between the dispatch intent's commit and the provider call remains: a provider's cancel for a run it has not started must be sticky (EGM.md)
- The effect runner has no per-parent queue; effects are idempotent and may repeat provider.cancel
- The aggregate was implemented by Sonnet sessions and the invariant checks completed by an Opus session; no independent review yet
- The sqlite store still records a second erasure tombstone for an event erased twice (PostgreSQL is idempotent); the runtime's check-then-erase is benign there

## Next

Review and merge PR #94 after hosted CI and CodeRabbit, release Cognate (breaking), then the SEA-Forge half of ticket #113.

## Evidence

- packages/runtime-bun/src/rlm-invocation.ts (the aggregate: evolve, decide, execute)
- packages/runtime-bun/test/rlm-model.test.ts (ground-truth model of I1 to I7 and the named regressions)
- packages/runtime-bun/src/rlm.ts (component and agent on the control stream)
- packages/runtime-bun/src/service.ts (startRun gate, cancelRun parent event)
- packages/runtime-bun/test/rlm.test.ts, rlm-recovery.test.ts, fixtures/rlm-crash-runtime.ts
- .github/workflows/verify.yml (rlm.test.ts and runtime-api rlm.test.ts in the hosted run)
- .agents/DEBT.md DEBT-035, DEBT-036, DEBT-037
- packages/runtime-bun/src/EGM.md
- packages/store-postgres/src/index.ts (erasePayload idempotent), packages/store-postgres/test/commit-order.test.ts

Spec: `.agents/specs/software-design-spec-cognate.-frameworkmd`. Ledger: `requirements/ledger.yaml`.
