# RLM provider-stop delivery

*   **Author:** Sam Prime (agent-assisted, EGM draft)
*   **Status:** Proposed
*   **Date:** 2026-12-04
*   **Revised:** 2026-12-04 — after a design grilling: the witness test is the strong form and forces one production change; the Workbench no longer runs the kit; the assertion scope narrowed to the positive-count sites.

--------------------------------------------------------------------------------

## Overview

A recursive child run can be stopped twice. The runtime records one durable intent to stop it (`rlm.cancel.requested` on the parent's control stream), but it can attempt the provider call more than once, and it can attempt it zero times when the child run was cancelled after the provider was already entered.

Two suites see this today. The Postgres model run reports four `provider.cancel` calls where a legacy fixture expects two (`packages/runtime-bun/test/rlm-model.test.ts:1287`). The Cognate Workbench's `J-RLM-child-run` cancel test sees two where it expects one, in CI only. Both failures block the convergence pull requests: Cognate #98 and Cognate-Workbench #47.

The design does not try to make the provider call happen once. The provider port already requires `cancel` to be idempotent and keys it on the child run id (`packages/runtime-api/src/rlm.ts:321-335`), and the cost of a duplicate (a no-op against a terminal run id) is far below the cost of a miss (a remote provider that keeps running and spending). The design makes the contract true and testable, and removes assertions that encode a promise the port never made.

## The Problem

Three properties are mixed together and none of them is written down where the code enforces it:

1. **Licence.** The aggregate decides whether a stop is owed. That decision is durable and correct: `cancel.requested` is committed before any effect, and the effect runner re-reads the fold before acting (`src/rlm.ts:344-375`).
2. **Delivery.** The runtime performs the effect. This is where it breaks: `effectRunner.reconcile` is called from four sites (the commit listener's timer, the restart scan, and inline from the cancel and invoke handlers), each call builds its own `tried` set (`src/rlm.ts:314-318`; callers at `:478-481`, `:484-496`, `:662`, `:672`), and settlement is committed *after* the provider call. Two overlapping passes both pass the `!confirmed` gate and both call the provider at `:368`.
3. **The effect itself.** The provider must absorb a repeated stop. The port says it must; nothing tests it; no package in this repository implements the port, because the integrator supplies providers (`src/server.ts` builds the registry from options).

Because property 2 is unowned and property 3 is untested, the failure has no witness: no test models the case that actually produces the duplicate, which is a provider call that succeeds and a `SettleCancel` commit that fails. `:1287` is the only assertion in the suite that permits two calls, and it permits them only because the first one throws.

The fix therefore has three parts, in this order: a test that reproduces the real failure, a conformance kit that makes the provider obligation checkable, and only then the assertion changes that the obligation justifies.

## Goals

*   A test exists that fails today for the right reason: the provider stop succeeds, the settlement commit is lost, and the invocation is observed to settle correctly with the provider having received the stop at least once.
*   `RlmProvider.cancel` idempotency and stickiness are checkable by a consumer, using a conformance kit beside the store kit (`packages/events/src/conformance.ts`). The Workbench does **not** run it: its registry is a fake, and a fake passing a conformance kit would claim conformance it has not earned.
*   Every **positive**-count assertion on cancel delivery (`rlm-model.test.ts:1287` and the two Workbench sites) is replaced by an outcome assertion. Zero-cancel assertions stay: they check that no stop happens without a request.
*   The contract statement "delivery is at-least-once; the effect must be idempotent on `runId`" appears once, in `runtime-api` next to the port, so a future reader does not re-derive the argument.
*   A settlement write that fails is reported to the caller as `providerCancel: "pending"`, never thrown: an operator whose stop reached the provider is not told it failed.
*   No change to the aggregate's event set, no new durable claim, no new outbox topic, and no change to the `RlmProvider` method signature.

## Non-Goals

*   Exactly-once delivery on the wire. It is not achievable at a port that can be interrupted between the call and the settlement, and it is not needed: the provider absorbs duplicates.
*   A second durable record of the stop. The control stream's `cancel.requested` is the durable intent; an outbox item or a claim event would be a parallel truth that can disagree with `settled`.
*   Serialising `effectRunner.reconcile` per parent run. It is process-local, it returns before this caller's own settlement, and it would make the cancel capability report a stale `providerCancel`. Acceptable later as a scheduler optimisation, never as a correctness claim.
*   Any RLM-shaped coupling in the generic runtime (`TOPICS`, `quiescent()`, delivery admission).
*   A signature change to `RlmProvider.cancel`. The key already exists: the child `runId`.

## Open Questions

*   **Which provider does the failing CI test use, and is its `cancel` idempotent today?** — *Answered while drafting*: none. No package in this repository implements `RlmProvider`; the Workbench builds its registry from injected options (`src/server.ts:650`) and CI registers a fake whose `cancel` only records the call. The count assertions therefore measured a fake with no other side effect, not a provider at risk.
*   **Can a `SettleCancel` commit be failed without failing the provider call in the model harness?** `World.beforeCommit` is invoked with the appended events before the real commit (`packages/runtime-bun/test/rlm-model.test.ts:199,233`), which is the seam the witness test needs. Whether throwing there leaves the store in a state the next reconcile can recover from is unverified until the test is written.

## Critical User Journeys (CUJs)

### CUJ 1: The stop lands, the settlement is lost

*   **Given** an invocation that dispatched to a provider and a cancel requested for it.
*   **When** the provider accepts the stop and the `rlm.cancel.settled` append fails before it commits.
*   **Then** the next reconcile re-reads the fold, sees the cancel still unsettled, and delivers the stop again; the invocation reaches `cancelled`; the provider has received the stop at least once. No invocation is left permanently unsettled, and nothing asserts how many times the provider was called.

### CUJ 2: Two reconciles overlap on one pending cancel

*   **Given** a pending `cancel.requested` with no settlement.
*   **When** the commit listener's pass and an inline pass both run.
*   **Then** at least one stop is delivered, `cancel.settled` commits once (the loser loses the compare-and-set and does not overwrite a confirmed outcome), and the capability's reported `providerCancel` reflects the settled fold rather than a stale read. If the settlement write itself fails, the caller receives `providerCancel: "pending"` rather than an error.

### CUJ 3: The operator cancels a child from the Workbench

*   **Given** an Expert Assignment running a recursive child in the Workbench.
*   **When** the operator cancels the child run through the capability.
*   **Then** the child run ends `cancelled`, the parent resumes with the cancelled handoff, and the test asserts that outcome plus “the provider received the stop”, not a call count.

### CUJ 4: An integrator ships a provider

*   **Given** an integrator's `RlmProvider` implementation.
*   **When** they run the conformance kit against it.
*   **Then** the kit exercises `cancel` twice on one child run id and a cancel before `invoke`, and fails naming the method and the expectation when the implementation is not idempotent or not sticky.

## Technical Plan (Architecture)

The plan moves no durable state and adds no runtime mechanism. It converts a written obligation into a checked one, and it changes assertions only after the check exists.

```text
  aggregate (durable)            effect runner (at-least-once)         provider port (idempotent)
  ------------------            ----------------------------         --------------------------
  cancel.requested  ───────────► reconcile: fold, decide, commit
      │                              │  provider.cancel(runId, reason)  ──►  idempotent by contract
      │                              │      (may be attempted twice;         (checked by the kit)
      ▼                              ▼       the child run id is the key)
  cancel.settled  ◄───────────── settle (CAS; a confirmed outcome is never overwritten)

  Exactly-once is claimed only at the rightmost column. The middle column is at-least-once by design.
```

Five pieces, in dependency order (owner decision, 2026-12-04: red test before contract and kit):

1. **The witness test (red first).** In the model suite, using `World.beforeCommit` (`packages/runtime-bun/test/rlm-model.test.ts:199,233`) to throw on the `rlm.cancel.settled` append exactly once. The assertions are: the invocation eventually settles `cancelled`, and the provider received the stop at least once. No count. It fails before anything else changes, and it fails for the right reason.
2. **The contract statement.** One paragraph beside the port in `packages/runtime-api/src/rlm.ts`, stating that delivery is at-least-once and the effect must be idempotent and sticky on the child `runId`. This is documentation of what the interface already says, placed where a consumer reads it.
3. **The conformance kit.** `rlmProviderConformance`, added to the exported kit in `packages/events/src/conformance.ts` (owner decision 2026-12-04: beside the store kit, per the brief). It takes a provider-shaped port, calls `cancel` twice for one `runId`, calls `cancel` before `invoke`, and names each expectation when it fails. Because `runtime-api` already imports from `events`, the kit declares that port structurally instead of importing `RlmProvider`; a type-level test in `runtime-api` keeps the structural type honest.
4. **The isolate-and-report change.** A failed settlement write must not become the caller's error. `reconcile` already returns a map of start errors (`src/rlm.ts:314-318`); a failed `SettleCancel` is recorded there instead of thrown, and the capability reports `providerCancel: "pending"` rather than rejecting. Today `rlm.cancel` awaits `effects.reconcile` with no catch (`src/rlm.ts:661`, `:671`) and `execute` rethrows everything that is not a `ConcurrencyError` (`rlm-invocation.ts:613-615`), so a lost settlement write turns a successful stop into an error the operator sees.

5. **The assertion changes.** Only after 1-4: the positive-count assertions become outcome assertions. The list is enumerated in the implementation plan; the zero-cancel assertions stay, because they check that no stop happens without a request.

Two consequences the plan states rather than hides:

*   **No change to what the runtime delivers; one change to what it reports.** The runtime still may attempt the stop more than once. What changes is that a failed settlement write is reported to the caller as `pending` instead of thrown, so the operator is not told that a successful stop failed.
*   **The kit cannot be proven against a real provider in CI**, because no package in this repository implements `RlmProvider`; the Workbench builds its registry from injected options (`src/server.ts:650`) and CI registers a fake. The kit proves itself against that fake and is then available to integrators. The contract paragraph is what carries the obligation to them.

## Alternatives Considered

### Alternative A: A durable claim inside the aggregate

A new control event (`rlm.cancel.delivering`) records an owner and a lease before the provider call, and only the compare-and-set winner delivers.

*   **Pros**: excludes a second delivery across processes and across a restart, using the same shape as the child-start intent.
*   **Cons**: requires a new event type and a new phase in the aggregate, which the I1-I7 property model enumerates; every transition must be modelled or the property rejects the interleaving. An implemented version (owner plus a 30 s wall-clock lease) failed I7, because after a restart the successor would not deliver while the dead worker's lease stood, and the test that asserts delivery on restart failed with it. It also keeps a durable record of an effect that the control stream already implies.
*   **Reason for rejection**: it cannot represent "exactly once" (no append is atomic with a process kill), it costs a model change, and the lease reproduces the very restart failure it was meant to prevent.

### Alternative B: An outbox topic `rlm.cancel` drained by a second dispatcher

Commit an outbox intent atomically with `cancel.requested`, and drain it with the runtime's existing fenced `OutboxDispatcher`.

*   **Pros**: reuses tested machinery (fenced leases, backoff, poison, operator replay); delivery becomes observable per stop; a crash between effect and settlement resumes on its own.
*   **Cons**: creates a second durable record of an intent the control stream already holds, whose `delivered` state can disagree with the aggregate's `settled`. The dispatcher is at-least-once and *requires the target to deduplicate by `item.id`* (`packages/events/src/dispatcher.ts:22-23`), so it depends on the same provider obligation and does not remove it. It also needs integration in four places in the generic runtime (`TOPICS` at `src/runtime.ts:26`, `quiescent()` at `:589-596`, shutdown tracking at `:650`, and the shared delivery admission at `:49-54`), plus a poison policy for a safety-critical stop.
*   **Reason for rejection (for now)**: it buys a narrower duplicate window, not exactly-once, at the cost of a second authority and runtime coupling. It returns as a candidate only if per-stop delivery metrics are wanted for their own sake.

### Alternative C: A required `cancelDeliveryId` on the provider port

Add a delivery identity so an adapter can deduplicate deliberately.

*   **Pros**: names the identity explicitly; would make the obligation mechanical rather than prose.
*   **Cons**: the identity already exists and is already documented as stable across restarts and lost responses: the child `runId` (`packages/runtime-api/src/rlm.ts:321-335`). An *optional* parameter would turn a MUST into an opt-in and leave a non-deduplicating adapter type-compatible.
*   **Reason for rejection**: it adds contract surface without adding a guarantee. If an identity is ever added, it must be required and derived from durable state, not minted per call.

### Alternative D: Serialise `effectRunner.reconcile` per parent run

A promise-join map inside `createEffectRunner` so overlapping passes share one execution.

*   **Pros**: smallest possible change; no schema, topic or port change; collapses the systematic overlap in one process.
*   **Cons**: process-local only; the join returns before this caller's own settlement, so the cancel capability's `providerCancel` read goes stale (`src/rlm.ts:672-675`); the timer-scheduled pass is not registered in `runtime.deliveries`, so `idle()` and `close()` do not wait for an in-flight stop.
*   **Reason for rejection as a correctness claim**: it changes scheduling, not the guarantee, and it would be described as if it prevented duplicates. It remains acceptable later as an optimisation, stated as such.

### Alternative E: Document the obligation and change nothing else

The contract paragraph alone, no kit, no witness test, counts left as they are.

*   **Pros**: zero code movement; the written contract already says what is required.
*   **Cons**: nothing enforces it and nothing models the failure that produces the duplicate. The CI failures would remain, because they assert a count the contract never promised.
*   **Reason for rejection**: the obligation stays a claim. The chosen design differs from this alternative by exactly the kit and the witness test, which is the whole of its value.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Rollout and rollback.** The change is additive: a doc paragraph, one new exported kit function, one union member, and one error-handling path in the cancel runner. No durable state and no data migration, so rollback is a revert; the behavioural change is confined to what the caller is told when the runtime's own settlement write fails. The Workbench's assertion changes land only after the kit, and their revert restores the previous count assertions.
*   **Compatibility.** `rlmProviderConformance` is new, so no consumer breaks. The `./conformance` subpath is already exported (`packages/runtime-api/package.json`), so no manifest change is needed for consumers to import it.
*   **Security and privacy.** None. No new authority path, no new durable state, no secret handling.
*   **Performance and quota.** None. The kit runs in tests. No new runtime work, no new store queries.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify

**Execution order** (owner decision 2026-12-04: the witness test is written and seen red first):
4 → 1 → 2 → 3 → 4b → 5 → 6 → 7 → 8 → 9 → 10 → 11 → 12 → 13, using the entry numbers below as the catalogue. The catalogue is ordered by subject, not by execution.

#### 1. `packages/runtime-api/src/rlm.ts` (Modify)

*   **Type / Scope**: TypeScript contract module.
*   **Proposed Changes**: Extend the doc comment on `RlmProvider.cancel` to state the delivery guarantee explicitly: *delivery is at-least-once; `cancel` must be idempotent and sticky on the child run id, and a repeated stop for a run that is already terminal must be a no-op.* No signature change. Rationale: the obligation currently exists in the wording but not as a statement a consumer can act on, and the runtime's behaviour (retry after a lost settlement) is a consequence of it rather than a defect.
*   **Also in this file**: add `"pending"` to `RlmCancelOutput.providerCancel` (`:271`) and to the mirrored union at `:401`, and amend the line that documents the field as "present on `cancelled`", so a settlement write that failed is reported truthfully rather than as `not-dispatched` (the provider was called) or `failed` (it accepted). Additive change; the Workbench never reads this field, so no consumer breaks.

#### 2. `packages/events/src/conformance.ts` (Modify)

*   **Type / Scope**: TypeScript test kit, already exported as `@godspeedai/cognate-events/conformance` (`packages/events/package.json`).
*   **Proposed Changes**: Add `rlmProviderConformance(name, port, options?)` beside the store kit, following the module's existing shape: it registers `describe`/`test` blocks so the caller's suite runs them. Expectations: (a) `cancel(runId, reason)` called twice for one run id resolves both times; (b) `cancel` before the first `invoke` for that run id is sticky, so a later `invoke` does not start it; (c) `cancel` for an unknown run id resolves rather than throwing. Each failure message names the expectation.
*   **Constraint the owner's choice imposes**: `@godspeedai/cognate-runtime-api` already imports from `@godspeedai/cognate-events`, so the kit must not import `RlmProvider` back or the two packages form a cycle (`packages/events` currently depends only on `kernel-api`). The kit therefore declares the surface it needs structurally, e.g. `interface CancelPort { cancel(runId: string, reason: string): Promise<void> }`, and checks exactly that. Compile-time coupling to the real port is restored by item 3b.

#### 3. `packages/events/test/conformance-provider.test.ts` (Create)

*   **Type / Scope**: Unit test for the kit itself, in the package that owns it (`packages/events/test/` already holds `outbox-dispatcher.test.ts`).
*   **Proposed Changes**: A conforming fake passes; a fake whose `cancel` throws on the second call fails; a fake that is not sticky fails. Rationale: a kit that cannot fail is decoration, and this proves it has teeth without needing a real provider in CI.

#### 3b. `packages/runtime-api/test/rlm-provider-port.test.ts` (Create)

*   **Type / Scope**: Type-level compatibility test in the package that declares the port.
*   **Proposed Changes**: Import `rlmProviderConformance` from `@godspeedai/cognate-events/conformance`, run it against a minimal conforming `RlmProvider`, and assign that provider to the kit's structural `CancelPort` in a `satisfies`/assignment position. Rationale: this is what keeps the structural type in item 2 honest — if `RlmProvider.cancel`'s signature ever changes, this file stops compiling instead of the kit silently testing a stale shape.

#### 4. `packages/runtime-bun/test/rlm-model.test.ts` (Modify)

*   **Type / Scope**: Model-based suite for the RLM aggregate.
*   **Proposed Changes**: (a) Add the witness test for CUJ 1, using `World.beforeCommit` (`:199`, `:233`) to throw once on an append whose events include `rlm.cancel.settled`; assertions are that the invocation ends `cancelled` and that the provider received a cancel for the child run at least once — no count. (b) Replace the call-count assertions at `:804`, `:1287`, `:1341`, `:1355` with outcome assertions of the same shape used by `checkCancelDelivery` (`:573-601`). (c) Retitle the legacy retry fixture at `:1279-1287` so its name states the property ("a failed stop is retried until it settles") rather than the arithmetic. Rationale: the counts encode a promise the port does not make; the outcomes are the property I7 already tests at the property level.

#### 4b. `packages/runtime-bun/src/rlm.ts` (Modify)

*   **Type / Scope**: Effect runner and the `rlm.cancel` capability handler.
*   **Proposed Changes**: In the cancel-delivery branch, wrap the `SettleCancel` execute call so a failed settlement write is recorded in the map `reconcile` already returns (`:314-318`) instead of propagating; in the handler (`:661`, `:671`), read the unsettled fold after `reconcile` and report `providerCancel: "pending"` when the cancel is requested but unsettled, instead of letting the rejection escape. Do not change `execute`'s rethrow (`rlm-invocation.ts:613-615`) — a commit failure must stay visible where it happens. Rationale: today a lost settlement write turns a successful provider stop into an error the operator sees, while the background sweep quietly recovers; that asymmetry is the defect Round 2 accepted fixing.

#### 5. `test/J-RLM-child-run.test.ts` (Modify, Cognate Workbench)

*   **Type / Scope**: Journey test in the consumer repository.
*   **Proposed Changes**: Replace the `provider.cancels` count assertions (the operator-cancel journey and the parent-cancel journey) with: the child run ends `cancelled`, the parent's handoff carries a `cancelled` child outcome, and the provider received a cancel for that child at least once. Add a call to `rlmProviderConformance` for the fake provider the suite registers, so the consumer runs the kit it now relies on. Rationale: the same contract alignment as item 4, at the consumer boundary, and it makes the Workbench the kit's first consumer.

#### 6. `packages/events/package.json`, `packages/runtime-api/package.json`, `bun.lock` (Modify)

*   **Type / Scope**: Package metadata.
*   **Proposed Changes**: None expected: `./conformance` is already exported by both packages, and the kit adds no dependency. The files are listed so the implementer verifies rather than assumes, and so a needed `bun install` (lockfile) is accounted for.

#### 7. `package.json`, `bun.lock`, `.cognate/vendor/godspeedai-cognate-runtime-*.tgz` (Modify, Cognate Workbench)

*   **Type / Scope**: Consumer dependency wiring.
*   **Proposed Changes**: Re-pack `runtime-api` and `runtime-bun` from the Cognate branch and re-vendor them into the Workbench, then `bun install` so the lockfile and the vendored tarballs resolve the kit and the unchanged runtime. Rationale: the Workbench consumes tarballs, not workspace links (`.cognate/vendor/*.tgz` overrides in `package.json`), so the kit reaches it only through a re-pack. This is the last step, after items 1-5 pass in Cognate.

#### 8. `.agents/DEBT.md` (Modify, Cognate)

*   **Type / Scope**: Debt ledger.
*   **Proposed Changes**: Update the existing entry "A provider stop can be delivered twice when two reconciles overlap" with the resolution: delivery is at-least-once by contract; the duplicate is harmless when the port is idempotent; the kit enforces that; the call-count assertions were the real defect. Rationale: the entry currently names the claim-lease as the closure, which this design rejects; leaving it would send the next reader down the reverted path.

#### 9. `.agents/CURRENT_STATUS.yaml` and `.agents/CURRENT_STATUS.md` (Modify, Cognate)

*   **Type / Scope**: Status handoff (required by the repository's pre-commit gate).
*   **Proposed Changes**: One revision recording the contract statement, the kit, the witness test and the assertion changes, with the verified commands and the standing limit (no real provider in CI). Rationale: `scripts/check-agent-context.sh` blocks a commit that changes project files without a matching status update.

#### 10. `CURRENT_STATUS.md` and `.agents/CURRENT_STATUS.jsonl` (Modify, Cognate Workbench)

*   **Type / Scope**: Status handoff in the consumer repository.
*   **Proposed Changes**: One revision recording the assertion change, the kit invocation and the re-vendor, with the verified command output. Rationale: same gate, consumer side, and it is what `t1b`/`t3` did before it.

#### 11. `design_draft.md` → final design path (Create/Move)

*   **Type / Scope**: Design documentation.
*   **Proposed Changes**: Write the finished draft to the design directory chosen at finalisation, and register it in `SITEMAP.md` if that file exists. Rationale: the brainstorm artifact is dated evidence; the design document is the durable specification the implementation follows.

#### 12. `docs/decisions/ADR-0014-at-least-once-provider-stop-delivery.md` (Create)

*   **Type / Scope**: Architecture decision record, following `ADR-0013-postgresql-authoritative-store.md`'s shape and numbering.
*   **Proposed Changes**: Record the two clauses as one decision — delivery is at-least-once and the provider effect is idempotent on the child run id; a failed settlement write is reported as `pending`, not thrown — with the alternatives, the cost asymmetry, and the explicit statement that the runtime does not prevent a second stop. Rationale: the design report is dated evidence; the ADR is what a future engineer finds when asking why the runtime tolerates two stops.

#### 13. `GLOSSARY.md` (Modify)

*   **Type / Scope**: Domain vocabulary, root file (there is no `GLOSSARY-MAP.md`; the repository is a single context).
*   **Proposed Changes**: Add four entries in the file's existing `**Term**:` form with no implementation detail: *Provider stop* (the request that a provider cease an invocation, distinct from ending the child run), *Delivery vs effect* (delivery may repeat; the effect must not), *Sticky cancel* (a stop for a run that has not started still prevents it), *Pending* (a stop the runtime has asked for but has not yet recorded as settled). Rationale: the design turns on distinctions the glossary does not yet name, and the terms are reused across Cognate and its consumers.

### Verification Plan

*   **Cognate typecheck**: `cd cognate-int && bun run typecheck` — 0 errors.
*   **Kit teeth**: `bun test packages/events/test/conformance-provider.test.ts` — the conforming fake passes; the non-idempotent and non-sticky fakes fail with the kit's own messages.
*   **Port compatibility**: `bun test packages/runtime-api/test/rlm-provider-port.test.ts` — a real `RlmProvider` satisfies the kit's structural port, so a port signature change breaks compilation rather than the kit silently drifting.
*   **Witness test (must be red before item 4b, green after)**: `bun test packages/runtime-bun/test/rlm-model.test.ts -t "stop lands"`. The assertion is that the capability call resolves with `providerCancel: "pending"` after a failed settlement write and does not reject; today it rejects, which is the red.
*   **Reported value**: `bun test packages/runtime-api/test/rlm.test.ts` — the union accepts `"pending"` and the doc line matches.
*   **Consumer safety**: after the re-vendor, `cd Cognate-Workbench && bun run typecheck` still passes; the Workbench does not read `providerCancel`.
*   **Records**: the ADR exists at `docs/decisions/ADR-0014-at-least-once-provider-stop-delivery.md` and the four glossary entries resolve to definitions with no implementation detail.
*   **Model suite at scale, both stores**:
    *   `bun test packages/runtime-bun/test/rlm-model.test.ts` (memory)
    *   `RLM_MODEL_STORE=postgres RLM_MODEL_RUNS=50 COGNATE_POSTGRES_URL=... bun test packages/runtime-bun/test/rlm-model.test.ts`
    *   `RLM_MODEL_STORE=postgres RLM_MODEL_RUNS=2000 ...` — the I1-I7 property, to show the assertion changes did not loosen the model.
*   **Cognate verify**: `bun run verify` (check + typecheck + docs + the two named suites), and the release-publication suite that reads the package set.
*   **Consumer**: after re-vendoring, `cd Cognate-Workbench && bun test test/J-RLM-child-run.test.ts` and `bun run typecheck`.
*   **CI**: `test (shard 3/4)` on Cognate-Workbench #47 and `verify (ubuntu)` on Cognate #98 must both go green; the SEA-Forge and Horizon PRs are already merged and are unaffected.
*   **Falsifier: if the Workbench's registered provider fails the kit, stop.** That result means the consumer's adapter is not idempotent, the assumption behind relaxing its count is wrong, and the runtime must prevent the second delivery after all — which returns the design to Alternative B, with its costs accepted.

--------------------------------------------------------------------------------

<!-- Provenance: initial structural drafting via EGM. -->

*Drafted with EGM*

