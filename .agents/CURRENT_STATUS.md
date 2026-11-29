# Current status

**Status revision:** 91

**Recorded at:** 2026-11-29T03:37:20Z

**Stage:** PR #94: RLM invocation aggregate replaces the control-stream functions (ticket #113, root-cause redesign)

**Summary:** Root-cause redesign: an RLM invocation now has one owner, the aggregate in rlm-invocation.ts. evolve and decide are pure; execute is the only function that appends to rlm-control/<parentRunId> (fold, decide, compare-and-set append, re-fold on a lost race). Effects (start child, provider.invoke, provider.cancel) run only after the licensing transition commits; release is derived from state; every entry point (invoke, inspect, cancel, revoke, parent cancel, child cancel, start, replay, reconcile) is a command; legacy attempts are evidence only (ImportLegacy) and never driven; the provider boundary is one frozen facade and one guarded snapshot. rlm-control.ts is deleted and rlm.ts is rewritten around the aggregate. A public startRun of agent.rlm is refused; the internal startRlmChild starts the admitted child. cancelRun of a protocol-2 child routes to RequestCancel; cancelRun of any run appends CancelParent atomically with run.cancelled, and the effect runner delivers provider.cancel to every dispatching attempt. Invariants I1 to I7 are checked at ground truth (event store plus provider call log) by a fast-check model over interleavings of every entry point (rlm-model.test.ts), seed 20261128. The 16 named round-6 regressions were red on 534b694 (commit d0f8480) and are green. DEBT-035 and DEBT-036 resolved; DEBT-037 remains the one declared residual. BREAKING: a direct start of agent.rlm is refused, getStartChild and getStore are required, revokeRlmGrant takes the runtime, state-bound rlm bindings are no longer read, mixed-version fleets are unsupported.

## Verified

- Green, each file alone, pg0 port 5439: runtime-bun rlm.test.ts 97/97; rlm-model.test.ts 16/16 (200 runs, seed 20261128) and 16/16 on PostgreSQL with 50 runs; rlm-recovery.test.ts 8/8; runtime-api rlm.test.ts 18/18 and the runtime-api package 92/92; service 53/53; shutdown-recovery 2/2; run-ownership 3/3; concurrency 11/11; service-postgres 28/28; assignment 25/25; assignment-lifecycle 48/48; assignment-multiruntime-postgres 3/3; assignment-streaming 2/2
- Model property at 2000 runs, sqlite, seed 20261128: 1 pass 0 fail
- bun run typecheck clean; bun run check: substrate check passed, 81 requirements (81 implemented, 0 blocked, 0 candidate)
- Red evidence: the round-6 regressions and the model were red against 534b694 (commit d0f8480 holds them)

## Limits

- The observation ordering coordinate of a progress event reads the lifecycle length at its guard; a control committing between that read and the commit can tie with it (not decreasing across controls read consistently)
- Not run against Cognate Workbench's browser journey; the fix reaches it only after a release and dependency bump
- Full bun test packages/runtime-bun not run as one command; files were run individually
- DEBT-034: resume re-runs the agent body, so effects outside a completed step repeat (known gap, exact double-effect test)
- Mixed-version fleets are unsupported for assignment runs (drain, then upgrade); no version fence
- The PR #94 reviews were non-independent Sonnet sessions
- DEBT-037: the runtime cannot verify a declared contextDigest (no resolver for context references); attempt exclusion uses a runtime-computed task key
- Mixed-version fleets are unsupported for rlm invocations: an older node does not know the control stream
- The PR #94 reviews were non-independent Sonnet sessions; the delta-5 review was a blind Sol review of f867337
- Full bun test packages/runtime-bun not run as one command; files were run individually (the lead runs the one-process suite)
- DEBT-037: the runtime cannot verify a declared contextDigest; the task key is a fingerprint of purpose, acceptance and context references
- The window between the dispatch intent's commit and the provider call remains: a provider's cancel for a run it has not started must be sticky (EGM.md)
- The effect runner has no per-parent queue; effects are idempotent and may repeat provider.cancel
- The PR #94 aggregate was implemented by a Sonnet session; no independent review yet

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

Spec: `.agents/specs/software-design-spec-cognate.-frameworkmd`. Ledger: `requirements/ledger.yaml`.
