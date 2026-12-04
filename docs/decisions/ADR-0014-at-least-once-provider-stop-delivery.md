# At-least-once provider-stop delivery and an idempotent provider effect — 2026-12-04

## Decision

The runtime delivers an RLM provider stop **at least once**, and does not promise to deliver it once.

`RlmProvider.cancel(runId, reason)` must be **idempotent** and **sticky** on the child run id: a
repeated stop for a run that is already terminal is a no-op, and a stop recorded before a run starts
prevents it from starting. That obligation was written in the port's doc block and was enforced
nowhere; it becomes checkable through a conformance kit.

A settlement write that fails is **reported, not thrown**: the caller receives
`providerCancel: "pending"` instead of an error, because the provider may already have accepted the
stop.

## Context

Two suites observed a provider stop delivered twice for one invocation: the Postgres model run
reported four `provider.cancel` calls where a legacy fixture expected two, and the Cognate
Workbench's `J-RLM-CHILD-RUN` cancel journey reported two where it expected one, in CI only.

A durable claim inside the RLM aggregate (owner plus a lease) was implemented and reverted: it
violated the aggregate's own invariant I7, because after a restart the successor refused to deliver
while the dead worker's lease stood, and the property model enumerates the aggregate's transitions,
so an unmodelled event is rejected rather than absorbed.

## Design decisions (and why)

1. **The guarantee is at the effect, not on the wire.** A missed stop leaves a remote provider
   running and spending, unrecoverable without an operator, and violates I7. A duplicate stop is a
   no-op against a terminal run id that the provider is contractually obliged to absorb. The
   asymmetry is extreme, so delivery is at-least-once and the effect must be idempotent.
2. **No second durable record of the intent.** `rlm.cancel.requested` on the control stream is
   already the durable write-ahead intent, and the effect runner re-derives the work from a total
   fold. An outbox topic or a claim event would be a parallel truth whose `delivered` state can
   disagree with the aggregate's `settled`.
3. **Report, do not throw.** `rlm.cancel` awaits `effects.reconcile` with no catch, and `execute`
   rethrows any non-`ConcurrencyError`, so a lost settlement write currently turns a successful
   provider stop into an error the operator sees, while the background sweep quietly recovers.
   Settlement-write failures are recorded in the runner's existing error channel and surfaced as
   `pending`.
4. **The kit lives beside the store kit, and declares the port structurally.** `runtime-api`
   already imports from `events`, so a provider kit in `events` cannot import `RlmProvider` back
   without forming a package cycle. A type-level test in `runtime-api` keeps the structural type
   aligned with the real port.
5. **The runtime does not prevent a second stop.** Nothing in this decision adds delivery
   exclusivity. If a real duplicate is ever shown to cause harm, the escalation is an outbox topic
   with fenced leases, specified then as at-most-one-in-flight.

## Consequences

* Positive: the provider obligation becomes checkable by an integrator; the operator is told the
  truth when the runtime's own write fails; no new durable state and no new dispatch mechanism.
* Negative: duplicates remain possible and are now permitted in writing; the kit's only in-repo
  consumer is a test fake, so the obligation on real adapters rests on the contract and this record;
  `RlmCancelOutput.providerCancel` gains a member.
* Follow-up: the Workbench's positive-count assertions change in the same delivery as the re-vendor,
  because they cannot pass against the previous runtime.

## Alternatives considered

* A durable claim in the aggregate (attempted, reverted): unrepresentable in the state, violated I7.
* An outbox topic plus a second dispatcher: at-least-once anyway, second authority, runtime coupling.
* A required `cancelDeliveryId` on the port: the durable identity already exists (the child run id).
* Serialising `reconcile` per parent run: process-local, and it stales the capability's read.
* Documenting the obligation alone: leaves the CI failures because they assert a count the contract
  never promised.

## References

* Design report: `.agents/reports/2026-12-04-rlm-cancel-delivery/rlm-provider-stop-delivery.md`
* Contract: `packages/runtime-api/src/rlm.ts` (`RlmProvider.cancel`, `RlmCancelOutput`)
* Aggregate and runner: `packages/runtime-bun/src/rlm-invocation.ts`, `packages/runtime-bun/src/rlm.ts`
* Model suite: `packages/runtime-bun/test/rlm-model.test.ts` (I1–I7, `checkCancelDelivery`)
