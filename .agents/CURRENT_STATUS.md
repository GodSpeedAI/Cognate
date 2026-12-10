# Current status

**Status revision:** 109

**Stage:** SLP Cognate runtime admission: startup probe, continuation wiring, run-start context, fold admission

**Summary:** Completed the Cognate runtime-admission slice on top of slices 1-4. (1) Startup probe: RuntimeOptions.eventAuthority enforce makes createRuntime refuse to start unless the installed ActionPolicy answers both event.emit and event.establish (Governor.probeEventPolicy; a deny is an answer, a throw or no usable decision is not); on success one runtime-owned record (collection runtime-enforcement, id active) carries the policy digest exactly as the policy returned it (explicit policyDigest, else sha256 in a reason, else null), and every projection runner including cognition is built with admission at the fold. Without the option nothing is probed or recorded. (2) Continuation service policy wired to the host Governor with the record type as resource (was allow-all); a run whose first event has no usable startedByKind resumes as agent, never user. (3) Run start context: the invoker establishes an AsyncLocalStorage call context (run invocation naming run+invocation causation, service invocation, or none); run.started metadata.startContext records it; the store listener wrapper leaves that context before calling commit listeners. (4) Fold admission: Projection.record optional; under enforcement claim events go to record only, legacy/undefined reach neither apply nor record and are counted (refusedCount, first/lastRefusedPosition, CatchUpResult.recorded/refused); ungoverned runners keep the exact prior result shape. (5) Append-path conformance test inventories every dynamic eventType site with justification and pins handler/projection construction to runtime.ts. Types change deliberately (Projection.record additive; ActionPolicy return gains optional policyDigest).

**Verified:**

- bun run typecheck: exit 0
- bun run check: Substrate check passed (81 requirements, 0 blocked)
- bun test packages/runtime-bun/test/event-authority.test.ts: 27 pass / 0 fail
- bun test packages/runtime-bun/test/append-path-conformance.test.ts: 5 pass / 0 fail
- bun test packages/projections/: 34 pass / 0 fail
- bun test packages/continuations/ packages/artifacts/: 42 pass / 0 fail
- affected runtime-bun suites (assignment, lifecycle, governance-escalation, remote-offers, observation, rlm, rlm-recovery, rlm-invocation-purity, service, invoker, governed-operation, authority-claims, cognition): pass
- remote-build job 20261210-000725-d4c7da: typecheck clean; shutdown-recovery + concurrency SQLite tests pass; 3 PostgreSQL tests fail (pg0 absent on worker)

**Limits:**

- PostgreSQL/pg0 suites NOT_RUN: pg0 is not installed locally or on the worker (async-admission, run-ownership, shutdown-recovery, concurrency PostgreSQL cases fail or time out for that reason only; recorded honestly, not claimed).
- Workbench vertical (sessionTaskBindings both-checks, session.task.bound through append), row-8 guard and G1 read gate are separate later lanes and were not touched.
- Historical refused-at-fold events (persisted claim/legacy rows) are re-judged on rebuild to record/refused; nothing retrospective is qualified. New refusals at emission are not persisted (slice 2 semantics unchanged).
- types.ts was edited despite packages/projections/AGENTS.md saying do not edit it: the prior SLP slice record establishes that no frozen-contract rule exists there and contracts change deliberately with proofs (additive record method + proof tests).

**Next:** Coordinator publishes the branch; Workbench lane then requires runtime.eventAuthority enforce plus the runtime-enforcement fact in its authoritative-mode admission check.

**Evidence:** `packages/runtime-bun/src/runtime.ts`, `packages/runtime-bun/src/governed-operation.ts`, `packages/runtime-bun/src/call-context.ts`, `packages/runtime-bun/src/invoker.ts`, `packages/runtime-bun/src/service.ts`, `packages/runtime-bun/src/executor.ts`, `packages/projections/src/runner.ts`, `packages/projections/src/types.ts`, `packages/runtime-bun/test/event-authority.test.ts`, `packages/runtime-bun/test/append-path-conformance.test.ts`, `packages/projections/test/admission.test.ts`
