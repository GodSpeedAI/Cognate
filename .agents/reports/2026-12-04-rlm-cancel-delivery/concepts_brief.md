# RLM provider-stop delivery: at-least-once delivery, idempotent effect

* **Author:** Sam Prime (agent-assisted, EGM brainstorm)
* **Date:** 2026-12-04
* **Mode:** EGM BRAINSTORM. Reviewers dispatched directly (this harness cannot nest subagents), personas read from `elephant-goldfish-model/agents/`.
* **Reviewer status:** `design_critic` run · `codebase_details` **not run** (facts pre-verified by the author; see Evidence) · `zoom_out` run · `comprehension` **not run** · `implementation_readiness` run · `structural` run. Un-run lenses are not counted as zero-finding reviews.

## Overview

One defect: a provider stop (`RlmProvider.cancel`) is delivered twice for one RLM invocation. It shows up as a cancel count of 4 where a fixture expects 2 (`rlm-model.test.ts:1287`, Postgres store) and 2 where the Cognate Workbench expects 1 (`test/J-RLM-child-run.test.ts`, CI only).

Three fixes have been attempted or proposed: durably claiming the delivery inside the aggregate (attempted, reverted), an outbox topic drained by a second dispatcher, and requiring an idempotency identity from the provider port.

The lenses converge on a fourth answer, which is cheaper and consistent with the code: **the requirement is wrong**. `RlmProvider.cancel` is already specified as *"Stop the invocation; idempotent"* with `runId` named as *"the stable recovery key"* (`packages/runtime-api/src/rlm.ts:321-335` [VERIFIED]). Delivery is therefore **at-least-once** and the **effect** is exactly-once by contract. The real gap is that nothing enforces that contract, and no test models the case that produces the duplicate.

## Analysis

### The contract already answers the question

`cancel(runId, reason)` carries no idempotency parameter because `runId` *is* the key — stated in the same doc block that defines `inspect(runId)` as answering "after `invoke` threw" (`runtime-api/src/rlm.ts:321-329` [VERIFIED]). By contrast the child-run cancel beside it passes an explicit `idempotencyKey` (`runtime-bun/src/rlm.ts:355` [VERIFIED]), which is why the asymmetry looked like an omission and is not one.

Cost asymmetry decides the direction: a **missed** stop leaves a remote provider running, spending budget, unrecoverable without an operator, and violates I7. A **duplicate** stop is a no-op against a terminal `runId` that the provider is contractually obliged to absorb.

### I7 is already outcome-shaped; only hand-written examples count calls

`checkCancelDelivery` uses existence checks (`rlm-model.test.ts:573-601` [VERIFIED]) — "some cancel was active after the cancellation" — never a count. The counting assertions are in the named examples (`:804`, `:1287`, `:1341`, `:1355` [VERIFIED]) and in the Workbench's `provider.cancels` assertions. The property test is stricter about the thing that matters.


### Why duplicates actually occur, and why no test catches it

`effectRunner.reconcile` runs from the commit listener's `setTimeout`, the restart scan, and inline from the `rlm.cancel` handler; `tried` is per call, not per invocation (`rlm.ts:314-318`, callers at `:478-481`, `:484-496`, `:662`, `:672` [VERIFIED]). Two overlapping passes both pass `!confirmed` and both call the provider at `:368` [VERIFIED]. Neither serialization nor the outbox closes this by itself, because settlement is committed *after* the effect.

The scenario that produces the duplicate — **`cancel` succeeds, the `SettleCancel` commit fails or is lost** — has no test. `:1287` is the only assertion permitting two calls, and only because the first throws (`failCancel`, `:1279-1287` [VERIFIED]). Every other cancel assertion demands zero.

### Two of the three proposed fixes are machinery for a contract gap

- A durable claim inside the aggregate is unrepresentable in the state: no append is atomic with a process kill. The attempted version (owner + 30 s lease) also violated I7, because a restarted worker would not deliver while the dead worker's lease stood. Reverted.
- An outbox topic becomes a second durable record of an intent the control stream already holds (`rlm.cancel.requested`), whose `delivered` state can disagree with the aggregate's `settled`. `OutboxDispatcher` is at-least-once and *requires the target to dedupe by `item.id`* (`packages/events/src/dispatcher.ts:22-23` [VERIFIED]) — so it depends on the port contract anyway, while adding `TOPICS`/`quiescent()`/`close()` integration (`runtime.ts:26`, `:589-596`, `:650` [VERIFIED]), a poison path for a safety-critical stop, and an admission decision against `run.execute` starvation.
- Making `cancelDeliveryId` *optional* would turn a MUST into an opt-in and leave a non-deduping adapter type-compatible. If a delivery identity is ever added it must be required and derived from durable state (`invocationId` + `attempt`, or the child `runId`), for the restart case it exists for.

### The withdrawn recommendation

An earlier draft claimed `const dispatched = a.phase === "dispatching" && !a.aborted` (`rlm.ts:350` [VERIFIED]) was a defect and that dropping `!a.aborted` would stop providers for aborted-after-intent attempts. That is wrong. `rlm.dispatch.aborted` is recorded only as positive evidence the provider was **never** called — at the unavailable-provider fence, on a withdrawn intent, and immediately before `invoke` (`rlm.ts:851`, `:856`, `:884` [VERIFIED]) — and `isReleased` and `SettleCancel` depend on that meaning (`rlm-invocation.ts:299`, `:493` [VERIFIED]). Dropping the guard would cancel providers that never started. The predicate stays. The withdrawal is recorded so the next reader does not re-derive it.


## Goals vs. Non-Goals

**In scope**

- A failing test that models the real duplicate: `cancel` succeeds, settlement fails, the stop stays effective and the invocation eventually settles.
- A provider-conformance kit for `RlmProvider` (idempotent `cancel`, sticky-before-start), modelled on `packages/events/src/conformance.ts`, because no in-repo package implements `RlmProvider` — consumers do.
- Replacing call-count assertions with outcome assertions in `rlm-model.test.ts` (`:804`, `:1287`, `:1341`, `:1355`) and in the Workbench's `J-RLM-child-run` cancel test, justified only once the conformance kit enforces the idempotency the count was standing in for.
- A one-sentence contract statement in `runtime-api` and this brief: delivery is at-least-once; the effect must be idempotent on `runId`.

**Out of scope**

- A new aggregate event or a claim-lease in `ParentState`.
- A topic per component, or any RLM-shaped coupling in the generic runtime (`TOPICS`, `quiescent`, admission).
- A change to the `RlmProvider` signature.
- "Exactly once" wording anywhere.

## Alternatives Weighed

| Option | Verdict | Reason |
| :-- | :-- | :-- |
| **Durable claim in the aggregate** (owner + lease; attempted) | Rejected | Unrepresentable in state; violated I7 on restart; required a new event the I1–I7 model does not carry. |
| **Outbox topic `rlm.cancel`** + second dispatcher | Rejected for now | Second durable authority for one intent; at-least-once anyway and depends on target dedupe; needs `TOPICS`/quiescence/shutdown/admission integration; poison path for a safety-critical stop. Revisit only if per-stop delivery observability is needed for its own sake. |
| **Required `cancelDeliveryId` on the port** | Rejected | The durable identity already exists (`runId`); an optional field would weaken the contract. |
| **Serialize `reconcile` per parent run** (promise-join map) | Rejected as a correctness claim | Process-local only; returns before this request's settle, so the capability's `providerCancel` read goes stale (`rlm.ts:672-675` [VERIFIED]); the timer-scheduled pass is not tracked in `runtime.deliveries`. Acceptable later as a scheduler optimization. |
| **Enforce the existing contract** (witness test + conformance kit + outcome assertions) | **Chosen** | Matches the written contract, removes the duplicate's harm, costs one test kit and four assertion edits, adds no runtime machinery. |

## What the chosen path does and does not buy

It does not prevent two `provider.cancel` attempts in an overlap. It makes them harmless by contract and proves the contract, and it removes assertions that encoded a stronger promise than the port makes. If single delivery on the wire is later required, the outbox option is the only one that approaches it — and it must then be specified as at-most-one-in-flight, with the deliver→settle residue documented.


## Key Decisions & Staging for Next Steps

1. **D1** — Requirement restated: at-least-once delivery, idempotent effect keyed on `runId`. Wording lands in `runtime-api` and this brief.
2. **D2** — No aggregate event, no claim lease, no outbox topic, no port signature change.
3. **D3** — First code change is the witness test: `provider.cancel` succeeds, the `SettleCancel` commit is made to fail, and the assertion is on outcome (invocation settles, provider saw the stop at least once), never on a count.
4. **D4** — Ship `rlmProviderConformance` beside the existing store conformance kit; the Workbench runs it for its registered provider. This is what makes relaxing the counts legitimate rather than convenient.
5. **D5** — Replace counting assertions (`rlm-model.test.ts:804,1287,1341,1355`; Workbench `provider.cancels`) with `checkCancelDelivery`-style outcome assertions in the same change as D4.
6. **D6** — Re-vendor `runtime-bun` into the Workbench only after D4/D5 land, then re-run `J-RLM-child-run` and the Postgres model suite.

## Evidence

- `packages/runtime-api/src/rlm.ts:321-335` — the contract (*idempotent*, *sticky*, `runId` as the stable key).
- `packages/runtime-bun/src/rlm.ts:344-375` — the cancel branch; `:350` predicate; `:355` the child-run idempotency key; `:368` the provider call.
- `packages/runtime-bun/src/rlm.ts:314-318`, `:478-481`, `:484-496`, `:662`, `:672` — the four reconcile callers and the per-call `tried` set.
- `packages/runtime-bun/src/rlm-invocation.ts:299`, `:493`, `:592-598` — `isReleased`, `SettleCancel`'s guard, `commitControl`'s `extra`.
- `packages/runtime-bun/test/rlm-model.test.ts:573-601`, `:804`, `:1279-1287`, `:1341`, `:1355` — I7 as outcome checks; the counting assertions; the failCancel fixture.
- `packages/events/src/conformance.ts` — the precedent for a consumer-run conformance kit.
- `packages/events/src/dispatcher.ts:22-23`, `:15-18` — at-least-once and the target-dedupe obligation; admission is not ownership fencing.
- Observed: `RLM_MODEL_STORE=postgres RLM_MODEL_RUNS=50 bun test packages/runtime-bun/test/rlm-model.test.ts` → cancel count 4 where the fixture expects 2; Workbench CI `test (shard 3/4)` → 2 where the test expects 1.

## Residual uncertainty

- No in-repo package implements `RlmProvider`; whether the Workbench's registered provider is idempotent today is unknown. The conformance kit converts the contract from a claim into a checked property.
- The deliver→settle residue (at-least-once) is real and permanent under this decision; the brief states it rather than hiding it.
- If a consumer needs per-stop delivery metrics, the outbox option returns — with its costs accepted explicitly.
