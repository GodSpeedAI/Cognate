# Cognate API reference (for application developers)

Read from source. Paths are relative to the Cognate repository: `packages/<name>/src/` is npm
`@godspeedai/cognate-<name>`, and `profiles/<name>/src/` is `@godspeedai/cognate-profile-<name>`.
Installed packages ship the same files under `node_modules/@godspeedai/cognate-<name>/src/`. If a
reference and the source disagree, the source wins.

Every `ts` block here is typechecked against the workspace packages
(`scripts/check-skill-examples.ts`, part of `bun run typecheck`). The `Record<keyof X, string>`
blocks are member tables: they stop compiling when a member is added or removed.

## 1. Mental model

The durable event log is the truth; run status, UI views and cognitive indexes are derived from it.
A **run** is the durable execution of one `AgentDefinition`. On every re-entry (resume, crash,
retry) the function runs again from the top, and each `RunContext` call returns its recorded result
instead of repeating the work. So clocks, randomness, I/O and model output must go through a
`RunContext` call.

**No model or agent loop is required.** `AgentDefinition` is a durable, deterministic program, not
necessarily an LLM agent. Model providers are ordinary optional capabilities
(`packages/capabilities/src/model.ts`), and `packages/runtime-bun` depends on no provider package.
An application can be:

- capabilities only (`agents: []`, call `runtime.service.invoke`),
- durable workflows with approvals and no model,
- or LLM agents (the `copilot` and `harness` profiles).

## 2. An application with no agent or LLM

```ts
import { allowCapabilities, type CapabilityContract, type Component } from "@godspeedai/cognate-kernel-api";
import type { AgentDefinition } from "@godspeedai/cognate-runtime-api";
import { createClient } from "@godspeedai/cognate-client";
import { createRuntime } from "@godspeedai/cognate-runtime-bun";

const rate: CapabilityContract = { id: "tax.rate", version: "1.0.0" };
const quote: CapabilityContract = { id: "billing.quote", version: "1.0.0", attributes: { currency: "usd" } };

const tax: Component = {
  id: "tax",
  provides: [rate],
  activate(fiber) {
    fiber.provide(rate, () => ({ rate: 0.2 }));
  },
};

const billing: Component = {
  id: "billing",
  requires: { tax: { capability: "tax.rate", version: "1.0.0" } }, // a record keyed by dependency name
  provides: [quote],
  activate(fiber) {
    fiber.provide(quote, async (input, context) => {
      const result = await fiber.dependencies.tax!.invoke({}, context);
      if (!result.ok) throw new Error(`tax unavailable: ${result.failure.kind}`);
      const { amount } = input as { amount: number };
      const { rate } = result.value as { rate: number };
      return { total: amount * (1 + rate) };
    });
  },
};

// A durable workflow with a human decision. No model anywhere.
const refund: AgentDefinition = {
  id: "workflow.refund",
  version: "1.0.0",
  async run(input, ctx) {
    const { amount } = input as { amount: number };
    const priced = (await ctx.invoke("billing.quote", { amount })) as { total: number };
    const decision = (await ctx.waitFor("approve", {
      type: "refund-approval",
      condition: { kind: "human_approval" },
      payload: { total: priced.total },
    })) as { approved: boolean };
    return { approved: decision.approved, total: priced.total };
  },
};

const runtime = await createRuntime({
  store: ":memory:", // use a file path, e.g. "./app.sqlite", to keep state
  policy: allowCapabilities("app", ["billing.quote", "tax.rate"]),
  actions: { authorize: () => ({ allow: true, reason: "local development only" }) },
  agents: [refund],
  components: [tax, billing],
});
const caller = { actor: { id: "alice", kind: "user" }, tenant: "tenant-a" } as const;
const client = createClient({ service: runtime.service, caller });

const direct = await client.invoke("billing.quote", { amount: 100 }); // no run, no run events
const { runId } = await client.startRun("workflow.refund", { amount: 100 });
await runtime.idle();
const [open] = await runtime.service.listContinuations(caller, { runId, status: "OPEN" });
if (open) await client.resolveContinuation(open.id, "resume", { approved: true });
await runtime.idle();
console.log(direct, (await runtime.service.getRun(caller, { runId })).status);
await client.close();
await runtime.close();
```

The `ui-astryx` `Approvals` component lists continuations whose condition kind is `human_approval`
or whose type contains `approval`, and resolves them with `{ approved }`.

## 3. `AgentDefinition` and `RunContext`

`packages/runtime-api/src/types.ts`; replay keys in `packages/runtime-bun/src/executor.ts`.

```ts
import type { AgentDefinition, RunContext } from "@godspeedai/cognate-runtime-api";

const definition: Record<keyof AgentDefinition, string> = {
  id: "capability id, e.g. agent.refund",
  version: "string",
  records: "optional true: recorder lane, no steps/capabilities/waits; host lists it in execution.recorders",
  run: "(input: Json, context: RunContext) => Promise<Json>",
};

const context: Record<keyof RunContext, string> = {
  runId: "constant",
  agent: "constant",
  tenant: "constant",
  scopeId: "constant",
  correlationId: "constant",
  actor: "constant",
  signal: "aborted on cancellation",
  step: "record a nondeterministic unit's result once; the callback is at-least-once",
  emit: "record a run fact; run.*, assignment.* and observation.* are reserved",
  invoke: "call a capability through policy; recorded",
  artifact: "durable artifact, returns its id",
  waitFor: "suspend on a continuation, returns the resolution input",
  recall: "cognitive recall; status 'degraded' when unavailable or not configured",
  state: "run shared state, recorded at read",
  sharedState: "state shared by the runs of one correlation id",
  updateSharedState: "atomic write to it",
  remoteOffers: "live remote capability offers",
  invokeRemoteOffer: "call one, as a durable continuation",
};
```

The methods in use:

```ts
import type { AgentDefinition } from "@godspeedai/cognate-runtime-api";

export const agent: AgentDefinition = {
  id: "agent.tour",
  version: "1.0.0",
  async run(_input, ctx) {
    const ticket = await ctx.step("ticket", () => `T-${Math.floor(Math.random() * 1e6)}`);
    await ctx.emit("state.changed", { snapshot: { ticket } });
    await ctx.invoke("billing.quote", { amount: 1 }, { version: "1.0.0", authorityClaims: { ticket } });
    const artifactId = await ctx.artifact({ name: "r.txt", mediaType: "text/plain", bytes: new TextEncoder().encode(ticket), readers: [ctx.actor.id] });
    await ctx.waitFor("approve", { type: "approval", condition: { kind: "human_approval" }, payload: { artifactId }, expiresAt: 4_102_444_800_000 });
    const memory = await ctx.recall("prior", { text: "refunds", k: 3 });
    const own = await ctx.state("now");
    const shared = await ctx.sharedState("thread");
    const updated = await ctx.updateSharedState("thread-write", { patch: [{ op: "add", path: "/ticket", value: ticket }] });
    const offers = await ctx.remoteOffers("offers");
    const first = offers[0];
    if (first) await ctx.invokeRemoteOffer("open", first.id, {}, { expiresAt: first.expiresAt });
    return { own, shared, version: updated.version, memory: memory.status };
  },
};
```

`step` replays a recorded result, but a crash after the callback and before that record runs the
callback again. Give an external effect inside it an idempotent target, or send it through
`CommitmentService`.

A failed `invoke` throws `InvocationFailedError`; a cancelled or expired wait throws
`ContinuationClosedError`.

`spawnSubagent` needs `subagent.start` mounted and a watcher that completes the wait. `createHarness`
does both. A hand-composed `createRuntime` app calls
`runtime.kernel.mount(subagentStartComponent(runtime))` and `watchSubagentCompletions(runtime, caller)`,
both from `@godspeedai/cognate-profile-harness` (`profiles/harness/src/index.ts`). With the harness:

```ts
import { createHarness, LOCAL_OPERATOR, spawnSubagent } from "@godspeedai/cognate-profile-harness";
import type { AgentDefinition } from "@godspeedai/cognate-runtime-api";

const parent: AgentDefinition = {
  id: "agent.parent",
  version: "1.0.0",
  run: (input, ctx) => spawnSubagent(ctx, "child-1", "agent.child", input),
};
const child: AgentDefinition = { id: "agent.child", version: "1.0.0", run: async (input) => input };

const harness = await createHarness({ store: ":memory:", agents: [parent, child] });
const { runId } = await harness.runtime.service.startRun(LOCAL_OPERATOR, { agent: "agent.parent", input: {}, idempotencyKey: "k1" });
// `startRun` returns while the run is still going; closing now would stop the watcher.
let view = await harness.runtime.service.getRun(LOCAL_OPERATOR, { runId });
while (view.status === "running" || view.status === "waiting") {
  await new Promise((resolve) => setTimeout(resolve, 20));
  view = await harness.runtime.service.getRun(LOCAL_OPERATOR, { runId });
}
await harness.close();
```

## 4. Components, contracts and policy

`packages/kernel-api/src/types.ts`, `compat.ts`, `policy.ts`. A `Component` has **no version**;
versions belong to the `CapabilityContract`s it provides.

```ts
import type { CapabilityContract, Component, InvocationFailure, Requirement } from "@godspeedai/cognate-kernel-api";
import { denyAll, isCompatible, rulePolicy } from "@godspeedai/cognate-kernel-api";

const component: Record<keyof Component, string> = {
  id: "string",
  requires: "Record<name, Requirement>; leases appear as fiber.dependencies[name]",
  provides: "CapabilityContract[]; publish each with fiber.provide(contract, handler)",
  semanticRef: "SemanticRef",
  retry: "{ maxAttempts, baseDelayMs, maxDelayMs }",
  activationTimeoutMs: "default 30000",
  activate: "(fiber: FiberContext) => void | Promise<void>",
};
const failures: Record<InvocationFailure["kind"], string> = {
  unavailable: "no provider",
  denied: "policy refused",
  deadline_exceeded: "deadline",
  cancelled: "cancelled",
  failed: "handler threw",
};

const need: Requirement = { capability: "billing.quote", version: "1.2.0", attributes: { currency: "usd" } };
const offered: CapabilityContract = { id: "billing.quote", version: "1.3.0", attributes: { currency: "usd" } };
const eligible: boolean = isCompatible(need, offered); // same major, minor/patch >= required, attributes equal

const policy = rulePolicy("app", [
  (request) => (request.actor.kind === "user" ? { allow: true, policyId: "app", reason: "users" } : undefined),
]);
void [denyAll, policy, eligible, component, failures];

// @ts-expect-error a Component has no version
const wrong: Component = { id: "x", version: "1.0.0", activate() {} };
```

Two separate gates, both required options of `createRuntime`:

- `policy` (kernel `Policy`) decides every capability invocation. Start from default deny.
- `actions` (`ActionPolicy`, `packages/runtime-bun/src/index.ts`) decides run, continuation, state,
  observation, remote offer, assignment and event actions.

Resolving a capability grants no authority.

## 5. `createRuntime` and `Runtime`

`packages/runtime-bun/src/index.ts` (also re-exported by `@godspeedai/cognate`).

```ts
import type { Runtime, RuntimeOptions } from "@godspeedai/cognate-runtime-bun";

const options: Record<keyof RuntimeOptions, string> = {
  store: "path | ':memory:' | { store } | { sqlite: { path } } | { postgres: { url, schema? } } | { postgresPg0 }",
  policy: "required",
  actions: "required",
  agents: "required, may be empty",
  components: "providers mounted in the root scope",
  cognition: "{ index, embedder, extract?, persistent }",
  projections: "[{ projection, public }]",
  outboxFor: "extra outbox intents per run event",
  eventAuthority: "'enforce' gates every run append through actions",
  governance: "default { mode: 'off' }",
  criterionBindingResolver: "approved criterion bindings for managed starts",
  seaAssignmentAdmission: "verifies assigned starts",
  assignmentPacing: "test seam",
  tickMs: "safety-net interval, default 250",
  execution: "maxConcurrentRuns (default 1; >1 needs resourceKeys), recorders, runOwnership",
  system: "system Principal",
};

const runtime: Record<keyof Runtime, string> = {
  service: "RuntimeService",
  eventAuthority: "'enforce' | 'off'",
  assignments: "interrupt, resume, spend",
  kernel: "mount, resolve, observe",
  store: "DurableStore",
  startRlmChild: "runtime-internal",
  admitAndStartRlmChild: "runtime-internal",
  inspect: "causal chain of a correlation id",
  rebuildCognition: "rebuild the index from events",
  erase: "erase an event payload",
  pollApprovals: "check governance approval waits",
  idle: "wait for queued work (tests, shutdown)",
  close: "close",
};
```

Stores: `packages/store-memory`, `store-sqlite` (`openSqliteStore({ path })`; triggers reject
`UPDATE`/`DELETE` on events; one runtime process per database file) and `store-postgres`
(`openPostgresStore({ url })`; several processes may share a database).

## 6. `RuntimeService`

`packages/runtime-api/src/types.ts`; implementation `packages/runtime-bun/src/service.ts`.

```ts
import type { RuntimeService, ServiceErrorCode } from "@godspeedai/cognate-runtime-api";

const service: Record<keyof RuntimeService, string> = {
  startRun: "agent, input, idempotencyKey; optional correlationId, state, scopeId, caseContext, assignment, traceparent",
  getRun: "RunView",
  cancelRun: "aborts ctx.signal, cancels open continuations",
  events: "AsyncIterable<StoredEvent>; resume with afterPosition",
  headPosition: "newest committed position",
  listContinuations: "by runId and/or status",
  resolveContinuation: "resume | cancel; outcome transitioned | duplicate | already_terminal",
  invoke: "call a capability outside a run",
  getArtifact: "bytes; denied, deleted and absent all read as not_found",
  readProjection: "{ rows, checkpoint } of a public projection",
  updateState: "write a non-terminal run's state",
  listRuns: "by correlationId and/or agent",
  readSharedState: "thread state",
  updateSharedState: "write thread state",
  observe: "record an observation; not on the Connect surface",
  publishRemoteOffer: "leased remote capability offer",
  listRemoteOffers: "offers for an agent",
  revokeRemoteOffer: "withdraw an offer",
};
const errors: Record<ServiceErrorCode, string> = {
  not_found: "",
  permission_denied: "",
  invalid_argument: "",
  failed_precondition: "",
  unavailable: "",
  deadline_exceeded: "",
  already_exists: "idempotency key reused for a different request",
  unauthenticated: "",
  resource_exhausted: "",
  invalid_cursor: "terminal; do not reconnect",
};

export async function calls(s: RuntimeService) {
  const caller = { actor: { id: "alice", kind: "user" }, tenant: "tenant-a" } as const;
  const { runId } = await s.startRun(caller, { agent: "a", input: {}, idempotencyKey: "k1", state: {}, correlationId: "thread-1" });
  await s.updateState(caller, { runId, update: { snapshot: {} }, idempotencyKey: "k2", expectedVersion: 0 });
  await s.resolveContinuation(caller, { continuationId: "c", action: "resume", input: {}, idempotencyKey: "k3" });
  await s.cancelRun(caller, { runId, reason: "done", idempotencyKey: "k4" });
  await s.updateSharedState(caller, { threadId: "thread-1", update: { snapshot: {} }, idempotencyKey: "k5" });
  await s.invoke(caller, { capability: "billing.quote", input: {}, deadline: 4_102_444_800_000 });
  await s.getArtifact(caller, { artifactId: "id" });
  const { rows, checkpoint } = await s.readProjection(caller, { name: "orders" });
  for await (const event of s.events(caller, { runId, afterPosition: 0, follow: false })) void event.position;
  return { rows, checkpoint, service, errors };
}
```

`Caller` comes from the transport's authenticator, never from the request body.
`expectedVersion` on `updateState` counts caller writes only; `ctx.emit` does not advance it.

## 7. Client and React

`packages/client/src/index.ts` (no React dependency), `packages/react/src/index.tsx`.

```ts
import type { CognateClient } from "@godspeedai/cognate-client";
import * as react from "@godspeedai/cognate-react";

const client: Record<keyof CognateClient, string> = {
  status: "Readable connection status",
  terminalError: "Readable stream error that stopped the event loop",
  startRun: "(agent, input, options?)",
  cancelRun: "(runId, reason)",
  updateState: "(runId, update, options?)",
  run: "(runId) => Readable<RunState>",
  threadSharedState: "(threadId)",
  updateThreadSharedState: "(threadId, update, options?)",
  subscribe: "({ afterPosition?, runId? }, listener) => unsubscribe",
  projection: "(name) => Readable rows with refresh()",
  resolveContinuation: "(id, 'resume' | 'cancel', input?, options?)",
  provideCapability: "(name, handler) => unregister",
  offerCapability: "(offer, handler) => Promise<revoke>",
  invoke: "(capability, input)",
  artifact: "(id, representation?)",
  close: "",
};
const hooks: Record<keyof typeof react, string> = {
  CognateProvider: "",
  useCognate: "",
  useRun: "",
  useAgent: "{ start, runId, state }",
  useSharedState: "",
  useThreadSharedState: "",
  useProjection: "",
  useCapability: "frontend capability for the component's lifetime",
  useRemoteCapability: "",
  useRemoteCapabilityHistory: "",
  useContinuations: "{ open, resolve }",
  useArtifact: "",
  useConnectionStatus: "",
};
```

`packages/ui-astryx/src/index.tsx` is the reference renderer (`CognateShell`, `ChatPanel`,
`ApprovalCard`, `Approvals`, `ArtifactViewer`, `RunInspector`, `StateInspector`).

## 8. Protocol surfaces

All of them call `RuntimeService` with an authenticated caller.

```ts
import { createAgUiHandler, threadCorrelationId } from "@godspeedai/cognate-ag-ui";
import { createMcpServer } from "@godspeedai/cognate-mcp";
import { createA2AHandler } from "@godspeedai/cognate-a2a";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { connectTransport, devToken, devTokenAuthenticator, serveRuntime } from "@godspeedai/cognate-protocol-connect-bun";
import type { RuntimeService } from "@godspeedai/cognate-runtime-api";

export function surfaces(service: RuntimeService) {
  const caller = { actor: { id: "alice", kind: "user" }, tenant: "local" } as const;
  const server = serveRuntime({ service, authenticate: devTokenAuthenticator, port: 0 }); // dev-only authenticator
  const remote = createRemoteRuntimeService(connectTransport(server.url), () => devToken(caller));
  const agUi = createAgUiHandler({ service, authenticate: devTokenAuthenticator, defaultAgent: "agent.copilot" });
  const mcp = createMcpServer({ service, caller, tools: [{ capability: "billing.quote", description: "Quote", inputSchema: { type: "object" } }] });
  const a2a = createA2AHandler({
    service,
    agent: "agent.copilot",
    baseUrl: server.url,
    authenticate: devTokenAuthenticator,
    card: { name: "App", description: "App", version: "1.0.0", skills: [] },
  });
  return { remote, agUi, mcp, a2a, thread: threadCorrelationId("t1") };
}
```

## 9. Capability selection

`packages/capabilities/src/selector.ts`: every eligibility rule filters first, then an optional
ranker orders only the eligible providers. Ranker failure falls back to `providerId` order.

```ts
import { compatibilityRule, createOutcomeRanker, createSelector, outcomeProjection } from "@godspeedai/cognate-capabilities";
import type { DurableStore } from "@godspeedai/cognate-events";

export function select(store: DurableStore) {
  const selector = createSelector({ rules: [compatibilityRule], ranker: createOutcomeRanker(store) }); // UCB1
  void outcomeProjection(); // register it so the ranker has counts; write them with recordSelection / recordOutcome
  return selector.select({
    requirement: { capability: "billing.quote" },
    candidates: [{ providerId: "a", contract: { id: "billing.quote", version: "1.0.0" } }],
    principal: { id: "alice", kind: "user" },
    tenant: "local",
  });
}
```

Replace a provider live with `runtime.kernel.mount(component)` and `handle.dispose(reason)`
(`examples/capability-hot-swap/index.ts`).

## 10. Projections

`packages/projections/src/types.ts`, `runner.ts`.

```ts
import type { Projection } from "@godspeedai/cognate-projections";

const members: Record<keyof Projection, string> = {
  name: "",
  version: "a change requires a rebuild",
  apply: "(event, state, standing?) => writes, or a Promise of writes",
  record: "optional; evidence rows for claim-standing events under enforcement",
};

export const orders: Projection = {
  name: "orders",
  version: "1",
  async apply(event, state, standing) {
    if (event.eventType === "erasure.recorded") return [];
    // Refuse to establish state from a claim. `standing` is undefined for events without authority context.
    if (standing === "claim") return [];
    if (event.eventType !== "run.completed") return [];
    const key = `${event.tenant}/completed`; // public projections must be keyed by tenant
    return [{ key, value: Number(state.get(key) ?? 0) + 1 }]; // a null value deletes the key
  },
  record(event, _state, standing) {
    return [{ key: `${event.tenant}/claim/${event.eventId}`, value: { standing: standing ?? null, members } }];
  },
};
```

`apply` must depend only on the event and state. Register with
`projections: [{ projection: orders, public: true }]`; read with `client.projection("orders")`.
Standings are `decision`, `enforcement`, `observation`, `claim`, `legacy`. With `eventAuthority:
"enforce"`, a projection that establishes state should accept only `decision` and `enforcement`.
A projection that copies event content must delete its rows on `erasure.recorded`.

## 11. Artifacts, commitments, evidence

- Artifacts (`packages/artifacts/src/index.ts`): content-addressed bytes are stored before the
  record. From a run use `ctx.artifact`; read with `client.artifact(id)`.
- External effects (`packages/continuations/src/commitments.ts`): `CommitmentService` moves
  `INTENDED → DISPATCHING → SUCCEEDED | FAILED | UNKNOWN_RECONCILIATION_REQUIRED`, idempotent by
  key, with `reconcile` and `compensate`. State lives in the commitment record; it emits no
  `commitment.*` events.
- RealityTrace (`packages/realitytrace/src/index.ts`, optional): `observationIntent` plus
  `ObservationDelivery` through the outbox. A delivery receipt is neither evidence nor settlement.
  Its CLI comes from `just setup-realitytrace` (or set `SXR_BIN`).

## 12. Testing

- Application journeys: `createRuntime({ store: ":memory:", ... })` plus `createClient`, as in §2
  and `examples/`. Use SQLite on disk where restart behaviour matters.
- Your own `RuntimeService` or kernel must pass the shipped suites:
  `runtimeServiceConformance(name, factory, { persistent })` from
  `@godspeedai/cognate-runtime-api/conformance`; `contractSuite`, `lifecycleSuite`, `effectsSuite`,
  `dependenciesSuite`, `scopesSuite`, `authoritySuite` from
  `@godspeedai/cognate-kernel-api/conformance`; `storeConformance` in
  `packages/events/src/conformance.ts`.

```ts
import { alice, bob, kitAgents, mallory, runtimeServiceConformance } from "@godspeedai/cognate-runtime-api/conformance";
import { authoritySuite, contractSuite, fixtures } from "@godspeedai/cognate-kernel-api/conformance";
import { createMemoryStore } from "@godspeedai/cognate-store-memory";
import { openSqliteStore } from "@godspeedai/cognate-store-sqlite";

void [alice, bob, mallory, kitAgents, runtimeServiceConformance, authoritySuite, contractSuite, fixtures];
void [createMemoryStore, openSqliteStore];
```

## 13. Pitfalls

- A bare `Date.now()`, `Math.random()`, network or model call inside `run` breaks replay.
- `startRun`, `cancelRun`, `resolveContinuation`, `updateState` and `updateSharedState` require an
  idempotency key on the service (the client mints one).
- A new capability is unreachable until `policy` allows it, including capabilities that only other
  components call.
- A public projection not keyed `<tenant>/<key>` is unreadable by its tenant, and a shared key
  leaks across tenants.
- `dev*` authenticators trust the token text. Never use them in production.
