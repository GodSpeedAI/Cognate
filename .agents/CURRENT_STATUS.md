# Current status

**Status revision:** 111

**Stage:** SEA-Forge#214 Cognate PR #124 review fixes: binding on direct writes, authority-binding check, fingerprint normalization, direct-write standing

**Summary:** Three CodeRabbit threads on PR #124 (base 41ff020d) plus the direct-write standing defect Workbench 0.17 enforcement exposed. (1) The frozen #214 `admissionBinding` now rides every direct store commit that bypasses the executor `append` seam and belongs to the bound run: the agent's `ctx.updateSharedState` `state.changed`, the budget-stopped `run.failed`/`run.completed`, assignment controls (`spend`/`interrupted`/`resumed`/`failed`), cancel writes (`run.cancelled`, `assignment.cancelled`), the assignment lifecycle events at start, the caller-seeded state, and service `updateState`. (2) `Governor.interpret` refuses a decision whose returned `criterionBinding` is malformed or differs from the resolved binding in any approved field (criterion, approval, invocation/attempt, scope) — `admission_binding_mismatch`/`admission_binding_invalid`, and the mismatched binding never propagates; the authority may still stamp `principal` from its authenticated identity. The service recording seam re-checks before freezing. `SeaForgeAuthority`'s exact-echo check is unchanged. (3) The `run.start` fingerprint hashes `canonicalApprovedBinding` (wire-normalized approved fields; qualified refs unadorned, empty `relies_on` dropped, invocation/attempt/principal excluded), so a resolver that spells the same approved binding without `qualification` or with `relies_on: []` on retry replays the existing run instead of false `already_exists`, while approval/revision changes stay significant. (4) Standing on direct writes: service-origin `state.changed` (seed at start, `updateState`, thread `updateSharedState`) and all service/assignment lifecycle direct writes stamp `enforcement`; the executor agent-origin thread write stamps `claim` (an agent never grants establishment to itself); `erasure.recorded` tombstones in store-memory/sqlite/postgres stamp `enforcement`. Enforced projection runners now apply the service-written `state.changed` events and see agent writes as claims.

**Verified:**

- bun run typecheck: exit 0
- bun test governed-operation + event-authority: 63 pass / 0 fail (new: swapped-authority-binding refusal at Governor and at start with nothing recorded, principal-only stamp permitted, fingerprint normalization replay under the same key, bound agent direct write carries frozen binding as claim, lifecycle/control/budget-stop/cancel direct writes carry binding + enforcement, service state writes enforcement reaching an enforced runner's `apply`, agent write as claim reaching `record` only)
- bun test service/assignment/assignment-lifecycle/assignment-streaming/event-authority/governed-operation/append-path-conformance + projections admission/standing: 214 pass / 0 fail
- bun test sea-forge-authority/authority-decision-proof/erasure-recovery + store-memory + store-sqlite + projections + client + ag-ui thread-state: 215 pass / 0 fail (2 skip)
- Full local batch (runtime-bun + store-memory + store-sqlite + projections): 673 pass / 18 skip / 8 fail / 5 errors — every failure a PostgreSQL-connectivity timeout in named pg tests or pg-gated suite preconditions (no pg server locally); not claimed as pg evidence
- remote job 20261210-124439-95317b (rb.sh; `bun install --frozen-lockfile` && typecheck && the seam suites above incl. projections admission and store-memory/sqlite conformance): succeeded, exit 0

**Limits:**

- PostgreSQL suites NOT_RUN (pg0 absent on worker and locally unconfigured). The store-postgres erasure-tombstone change is typechecked only; its conformance assertion (standing on `erasure.recorded`, in events conformance) runs only where a pg server exists.
- RLM control events (`buildControlEvents`) and `observation.recorded` are unchanged: RLM children do not re-resolve a binding (the parent's is not the child's) and observations are not run-scoped; both still carry no standing and an enforced runner refuses/counts them until a lane owns their standing. Continuation-package transition events likewise unchanged (outside the executor/service/assignment seams).
- The start fingerprint's canonical form differs from the pre-fix raw-object hash: an idempotency record written before this fix will not replay-match under the same key after upgrade.
- The Governor now refuses (`unknown`) any decision that carries a malformed/mismatched `criterionBinding`, including deny/escalate dispositions that happen to carry one; still refused, with the binding reason.
- Assignment-admission verified-assignment resolution remains the host resolver's deferred input (wp23 not on main).

**Next:** PR #124 re-review; Workbench lane consumes `claim`/`enforcement` standings as-is. RLM-control and observation standing vocabulary is a follow-up if enforced runners must fold them.

**Evidence:** `packages/runtime-bun/src/criterion-binding.ts`, `packages/runtime-bun/src/governed-operation.ts`, `packages/runtime-bun/src/service.ts`, `packages/runtime-bun/src/executor.ts`, `packages/runtime-bun/src/assignment.ts`, `packages/runtime-bun/src/index.ts`, `packages/store-memory/src/index.ts`, `packages/store-sqlite/src/index.ts`, `packages/store-postgres/src/index.ts`, `packages/events/src/conformance.ts`, `packages/runtime-bun/test/governed-operation.test.ts`, `packages/runtime-bun/test/event-authority.test.ts`
