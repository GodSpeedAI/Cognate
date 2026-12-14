# @godspeedai/cognate-runtime-bun

The Cognate reference runtime for Bun: durable agent runs, human-in-the-loop continuations,
artifacts, projections, and optional cognition, composed in-process behind a single
`RuntimeService`. Point it at a SQLite file and your application's history survives restarts; point it at PostgreSQL (or a pg0-managed local instance) and multiple processes share the same history safely.

**When to use this package:** to run agents for real — in a server, a worker, or a script. Pair it
with [`@godspeedai/cognate-client`](https://www.npmjs.com/package/@godspeedai/cognate-client) to
consume it from the same process, or with a transport adapter to serve it over the network.

## Installation

```sh
bun add @godspeedai/cognate-runtime-bun
```

Requires [Bun](https://bun.sh) >= 1.4.0 (the default store uses Bun's built-in `bun:sqlite`).

## Quick start

```ts
import { createRuntime } from "@godspeedai/cognate-runtime-bun";
import type { AgentDefinition } from "@godspeedai/cognate-runtime-api";

const agent: AgentDefinition = {
  id: "agent.order",
  version: "1.0.0",
  async run(_input, ctx) {
    // Shared state: a snapshot, then JSON Patch deltas — clients derive the same state.
    await ctx.emit("state.changed", { snapshot: { order: { id: "o-1", status: "open", total: 0 } } });
    await ctx.emit("state.changed", { patch: [{ op: "replace", path: "/order/status", value: "paid" }] });
    await ctx.emit("state.changed", { patch: [{ op: "replace", path: "/order/total", value: 42 }] });
    return { done: true };
  },
};

const caller = { actor: { id: "alice", kind: "user" }, tenant: "tenant-a" } as const;

const runtime = await createRuntime({
  store: "./app.sqlite", // a durable file; use ":memory:" for an ephemeral runtime
  // policy authorizes capability invocations; actions authorizes run/continuation actions.
  policy: { authorize: () => ({ allow: true, policyId: "p", reason: "allowed" }) },
  actions: { authorize: () => ({ allow: true, reason: "allowed" }) },
  agents: [agent],
});

const started = await runtime.service.startRun(caller, {
  agent: "agent.order",
  input: {},
  idempotencyKey: "order-1", // repeating the key returns the same run, never a duplicate
});

await runtime.idle(); // background work queued so far has been processed

const run = await runtime.service.getRun(caller, { runId: started.runId });
console.log(run.status, run.output); // completed { done: true }

await runtime.close();
```

## Suspending on a durable continuation

`ctx.waitFor` suspends the run until someone resolves the continuation it opens. The run's progress
is durable: it can sit waiting through restarts.

```ts
const refundAgent: AgentDefinition = {
  id: "agent.refund",
  version: "1.0.0",
  async run(input, ctx) {
    const { amount } = input as { amount: number };
    const decision = (await ctx.waitFor("approve", {
      type: "refund-approval",
      condition: { kind: "human_approval" },
      payload: { amount },
    })) as { approved: boolean };
    return { amount, approved: decision.approved };
  },
};

const waiting = await runtime.service.startRun(caller, {
  agent: "agent.refund",
  input: { amount: 75 },
  idempotencyKey: "refund-1",
});

// Meanwhile — from a webhook, an admin UI, a shell — list and resolve open continuations.
const [continuation] = await runtime.service.listContinuations(caller, {
  runId: waiting.runId,
  status: "OPEN",
});
await runtime.service.resolveContinuation(caller, {
  continuationId: continuation!.id,
  action: "resume",
  input: { approved: true },
  idempotencyKey: "approve-1",
});
```

The run re-enters the agent from the top, receives the recorded decision, and completes. Replays
never repeat recorded work: every `ctx.step`, `emit`, `invoke`, `artifact`, and `waitFor` result is
an event on the run's stream, and re-entry returns those results instead of re-executing.

## What you get from `createRuntime`

The returned `Runtime` exposes:

- `service` — the full `RuntimeService`: start/get/cancel/list runs, a reconnectable event stream
  (`service.events(caller, { follow: true })`), continuations, direct capability `invoke`,
  `getArtifact`, public projection reads, and shared run/thread state reads and updates.
- `store` — the underlying `DurableStore`, if you need direct access to the event log.
- `kernel` — the embedded capability kernel.
- `inspect(correlationId)` — the causal chain for a correlation id: runs, events, invocations,
  artifacts, observations.
- `erase(eventId, reason, actor)` — erase an event's payload; derived views and the cognitive index
  drop it too.
- `rebuildCognition()`, `pollApprovals()`, `idle(timeoutMs?)`, and `close()`.

Notable options beyond the quick start: `components` (capability-providing kernel components your
agents can `ctx.invoke`), `projections` ([`@godspeedai/cognate-projections`](https://www.npmjs.com/package/@godspeedai/cognate-projections)
kept current automatically), `cognition` (index completed runs and recall them via `ctx.recall`),
`outboxFor` (extra outbox intents committed atomically with each run event), `governance`, and
`tickMs` (background loop interval, default 10 ms).

## Verified settlement receipts (SEA-Forge)

Bun cannot read the peer credentials of a Unix socket it connects to, so `SeaForgeAuthority` cannot tell a real SEA-Forge server from any process that owns the socket path. Settlement receipts are therefore accepted only through the native `sea-forge receipt-relay`, which checks the server's uid (SO_PEERCRED) before it sends anything. Two environment variables enable it; they are parsed by `governanceFromEnv` and must be set together:

| Variable | Meaning |
| --- | --- |
| `COGNATE_SEA_FORGE_RECEIPT_RELAY` | Absolute path of the `sea-forge` binary. |
| `COGNATE_SEA_FORGE_SERVER_UID` | Decimal uid of the SEA-Forge server. Account names are not accepted (no lookup through `PATH`); resolve the uid at provisioning time, e.g. `id -u godspeed-sea-forge`. |

```sh
COGNATE_GOVERNANCE=sea-forge
COGNATE_WORLD_REF=world:<name>@sha256:<64 hex>
COGNATE_SEA_FORGE_SOCKET=/run/godspeed-sea-forge/sea-forge.sock
COGNATE_SEA_FORGE_RECEIPT_RELAY=/usr/local/bin/sea-forge
COGNATE_SEA_FORGE_SERVER_UID=997   # id -u godspeed-sea-forge
```

Neither set: `settleReceipt` refuses with `receipt_peer_unverified`, as before. Only one set, or either set but empty: startup configuration error, never a silent fallback. The relay must run as a uid different from the server's (it refuses otherwise), so Cognate must not run as `godspeed-sea-forge`. A nonzero exit, timeout, oversized or malformed output, or a projection for another operation, world or status is a refusal (`receipt_relay_failed`, `response_too_large`, `malformed_response`, `invalid_receipt`). A failure after the relay connected is ambiguous: the settlement may be committed, so do not retry it automatically. Before spawning, the relay path is resolved with `realpath` and must be a regular file, owned by root or the current user and not group or other writable, and every directory above it up to `/` must meet the same rule (like ssh StrictModes); otherwise constructing `SeaForgeAuthority` (and so `governanceFromEnv`) throws a `RelayUntrustedError`. There is no sticky-directory exception. Only a result with `peerVerified: true` (from `settleReceipt`) is an authentic SEA-Forge receipt; `settle()` over the direct socket returns `peerVerified: false` and is a governed attempt. The relay is a single-request child process; the server binds the actor from the relay's peer uid; the projection is bound to the operation and world (the relay does not yet echo `request_id`; that needs a later SEA-side change). Only the receipt exchange uses the relay; every other verb keeps the direct socket exchange. The relay is Linux only.

Receipt proof (SEA-Forge#117): with `ledgerTrust` configured (the same TOFU-pinned gateway ledger key used for decision proofs), `settleReceipt` also verifies the response `proof` (`{entry, checkpoint, inclusion, mmr}`), a proof of the `settlement_receipt` attestation entry whose payload is exactly the receipt projection: the checkpoint ed25519 signature under the pinned key, the inclusion path to the signed root, `entry.record_kind == settlement_receipt`, `entry.ledger_id == receipt.ledger_id`, and canonical(entry.payload) == canonical(receipt), so any altered receipt field fails. A receipt stands (`verified: true`) only if `peerVerified` AND `proofVerified`; a missing, `proof_unavailable`, untrusted or failing proof leaves `proofVerified: false` with a typed `proofRefusal` (`proof_missing`, `proof_unavailable`, `proof_trust_not_configured`, `proof_trust_unavailable`, `proof_invalid`). Every result carries `requestId`. To make the handle durable before the send, mint it with `mintSettleReceiptRequestId(operationId)`, persist it, then call `settleReceipt(operationId, worldRef, { requestId })`; the id must have the `settle:<operation id>:<uuid>` shape for that same operation, otherwise the call is refused as `invalid_input` without any exchange. `recoverReceipt(requestId, worldRef)` retrieves an already committed receipt through the relay (`receipt-relay --recover <request-id>`, a status read, never a second settlement) and verifies it exactly like a first-call receipt; only the admitting actor gets one.

`SeaForgeAuthority.settle(operationId, worldRef, criterionEvidence?, comparisonEvidence?)` optionally presents a criterion evidence chain (`CriterionEvidenceChain`, SEA-Forge's frozen wire field names) as `criterion_evidence` on the `authority_settle` request; a value whose serialized form is not a non-empty JSON object fails closed (`invalid_input`) before anything is sent, and the validated serialized snapshot (not the caller's live object) is what is sent. SEA-Forge's separate criterion decision then rides the receipt as the additive `criterionDecision` field — `{ kind: "decision", decision }` or `{ kind: "refused", refusal }` — absent when SEA-Forge reported none or the field was malformed. The receipt fields themselves are unchanged.

The fourth argument, `comparisonEvidence` (`ComparisonEvidenceChain`, mirroring SEA-Forge's frozen `ComparisonRequest` wire field names: the frozen `ExperimentDeclaration`, its `declaration_digest`, the `criterion_digest` bound at allow, the tagged `ComparisonInputs`, exclusions and lineage), is presented the same way as `comparison_evidence`. The two evidences are independent on SEA-Forge's route — either or both may ride one settle call. SEA-Forge's separate comparison settlement then rides the receipt as the additive `comparisonSettlement` field — `{ kind: "settlement", settlement }` (the route projection: `version`, `settlement_id`, `comparison`, `rule`, `outcome`, `eligible`, `decision`, `independent_unit`, `lineage`, `exclusions`, `unresolved`) or `{ kind: "refused", refusal }` — absent when SEA-Forge reported none or the field was malformed. When neither evidence argument is given, the request and the receipt are exactly as before.

`SeaForgeAuthority.requestDecision(envelope)` is the generic send for a caller-shaped `AuthorityRequestEnvelope` (`AuthorityRequestProfileExtension` fields, plus any others verbatim) that `decide()`/`requestWorldTransition()` cannot build: the SDK stamps the `authority_request` verb, its configured actor and the envelope's operation id, sends the envelope unchanged over the same socket exchange, and returns the same `GovernanceDecision` `decide()` returns — an escalation surfaces its `approvalId` for `resolveApproval()`, and an `approval_id` carried in the extension binds the decision just as `decide()`'s approval argument does. An envelope that cannot name its envelope id, operation or world is `unknown` before anything is sent, and a transport failure is `unknown`, never a fallback. Prefer `decide()` where it can shape the request.

Trace correlation: a run started with a valid `traceparent` (the optional `startRun` field in-process, or the header over Connect) freezes its trace-id part as `traceId` on `run.started`, stamped on the run's events; governed operations from that run carry it to SEA-Forge as the `trace_id` extension field, and a valid `trace_id` echoed in a decision is recorded as the decision's `traceId`. Absent or malformed, nothing is sent or recorded and behaviour is unchanged.

**Threat model.** The path chain to the relay binary and the relay itself are trusted; other OS users are not, which is why the whole chain must be closed to them. Code and configuration inside the Cognate process are trusted by definition. The server's peer uid is verified by the relay (SO_PEERCRED), not by Bun. The chain is checked once at startup, and the resolved path is stored and spawned for every request; after that it can only be changed by root or the Cognate user, who are trusted. The receipt envelope id is matched exactly against the server's format.

## Limitations

- **One runtime execution owner per store.** PostgreSQL supports multiple durable-store writers;
  that does not establish distributed run ownership. Run execution defaults to serial. Opt-in
  `execution.maxConcurrentRuns` admits bounded independent runs in one process and requires a
  trusted `execution.resourceKeys` eligibility policy above one. Shared resource keys serialize;
  callers must canonicalize aliases. Do not start competing runtimes against the same runnable work.
- **Steps are at-least-once.** A step that was in flight during a crash re-executes after restart.
  Keep steps idempotent, and use native commitment receipts and explicit reconciliation for external
  actions. A continuation or permission gate alone does not establish exactly-once physical effects.
- **Polling, not pushing, inside the process.** Background work (run execution, resume delivery,
  continuation expiry) runs on a loop every `tickMs`.
- **Erasure has copies.** `runtime.erase` removes an event's payload from the log, derived views,
  and the cognitive index — but content copied into continuation payloads, idempotency snapshots,
  or recall results stays.
- **Public projections are tenant-partitioned.** Register projections that key their state
  `<tenant>/<key>`; `service.readProjection` returns only the caller's tenant partition.
- **Denied means invisible.** Reading an artifact you are not allowed to see returns the same
  "not found" as a missing one.
- **Recall degrades gracefully.** Without a `cognition` configuration, `ctx.recall` returns
  `{ status: "degraded" }` instead of failing the run.

## Related packages

- [`@godspeedai/cognate-client`](https://www.npmjs.com/package/@godspeedai/cognate-client) — the
  headless client for consuming this runtime; derives live run state for you.
- [`@godspeedai/cognate-runtime-api`](https://www.npmjs.com/package/@godspeedai/cognate-runtime-api) —
  the service and agent-authoring contract this package implements.
- [`@godspeedai/cognate-store-sqlite`](https://www.npmjs.com/package/@godspeedai/cognate-store-sqlite) —
  the durable store behind `store: "<path>"`.
- [`@godspeedai/cognate-store-memory`](https://www.npmjs.com/package/@godspeedai/cognate-store-memory) —
  bring your own ephemeral store via `store: { store }`.
- [`@godspeedai/cognate`](https://www.npmjs.com/package/@godspeedai/cognate) — the SDK umbrella;
  one install for the runtime and the client together.

## License

Apache-2.0
