// RLM component lifecycle (CognitiveOS convergence I1, design D1/D4/D5). Exercises the whole
// provider-neutral surface through the normal Invoker and the runtime's own run/continuation machinery:
// one `agent.rlm` child run per invocation, stable parent identity, and no second scheduler.
import { afterEach, describe, expect, test } from "bun:test";
import type { DurableStore, Json } from "@godspeedai/cognate-events";
import type { Component, Policy } from "@godspeedai/cognate-kernel-api";
import type {
  AgentDefinition,
  Caller,
  ContinuationView,
  InvocationView,
  ProviderFacts,
  RlmCancelOutput,
  RlmInspectOutput,
  RlmInvokeInput,
  RlmInvokeOutput,
  RlmInvokeRequest,
  RlmProvider,
  RlmProvidersOutput,
  RunContext,
  RunView,
  RuntimeService,
} from "@godspeedai/cognate-runtime-api";
import { foldState, RLM_AGENT_ID, RLM_CAPABILITIES, RlmProviderRefusal } from "@godspeedai/cognate-runtime-api";
import { ConcurrencyError } from "@godspeedai/cognate-events";
import { openSqliteStore } from "@godspeedai/cognate-store-sqlite";
import { buildControlEvents, commitControl, decide, emptyState, execute, foldParent, readParent, requestFingerprint, rlmControlStream, type Attempt, type Command } from "../src/rlm-invocation.ts";
import { createRlmAgent, createRlmComponent, createRlmRegistry, createRuntime, revokeRlmGrant, type RlmProviderRegistration, type RlmRegistry, type Runtime } from "../src/index.ts";

const alice: Caller = { actor: { id: "alice", kind: "user" }, tenant: "tenant-a" };
const policy: Policy = { authorize: () => ({ allow: true, policyId: "test", reason: "ok" }) };
const actions = { authorize: () => ({ allow: true, reason: "ok" }) };
const DIGEST = `sha256:${"a".repeat(64)}`;
const INV = "inv-1";

// ── test harness ────────────────────────────────────────────────────────────────

interface Deferred {
  readonly promise: Promise<void>;
  resolve: () => void;
}
const deferred = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

/**
 * `lost*`: the provider acted (recorded its own view) but the response never arrived, so `invoke` throws.
 * `lostCompleted|lostFailed|lostUnknown` name an invocation-tied view; `lostUntied` is a completed view that does not
 * say which invocation it belongs to; `lostNothing` recorded no view at all.
 */
/** A definite refusal carrying a bounded `code` (the verbatim message is never recorded). */
const refusal = (message: string, code: string): Error => new (RlmProviderRefusal as unknown as new (message: string, code?: string) => Error)(message, code);

type ProviderMode = "complete" | "fail" | "failThrow" | "duckRefusal" | "badCodeRefusal" | "mutatedRefusal" | "forgedStep" | "secretName" | "getterName" | "protoEmit" | "slowCancel" | "foreignView" | "returnRunning" | "untiedRunning" | "untiedTerminal" | "emitThenLost" | "lostRunning" | "timedOut" | "unknown" | "lostCompleted" | "lostFailed" | "lostUnknown" | "lostUntied" | "lostNothing";

interface ProviderOptions {
  readonly capabilities?: Partial<ProviderFacts["capabilities"]>;
  readonly toolPolicy?: ProviderFacts["toolPolicy"];
  readonly executable?: ProviderFacts["executable"];
  /** Awaited before the provider emits anything: the invocation stays "admitted". */
  readonly gateBeforeProgress?: Promise<void>;
  /** Whether the provider emits a progress event (so the invocation becomes "running"). */
  readonly progress?: boolean;
  /** Awaited before the provider records its outcome: the invocation stays "running". */
  readonly gateBeforeOutcome?: Promise<void>;
  /** After the first `inspect`, later ones report this status (tied to the invocation). */
  readonly laterStatus?: InvocationView["status"];
  /** The first N `cancel` calls throw. */
  readonly cancelFailures?: number;
  /** `cancel` waits on this before answering. */
  readonly cancelGate?: Promise<void>;
  /** `invoke` tries to emit reserved `rlm.outcome` / `rlm.dispatch.intended` events and records what happens. */
  readonly tryReservedEmit?: boolean;
}

interface TestProvider extends RlmProvider {
  readonly spawns: number;
  readonly cancels: number;
  readonly inspects: number;
  readonly reservedEmitErrors: readonly string[];
  readonly requests: readonly RlmInvokeRequest[];
}

function testProvider(id: string, mode: ProviderMode, options: ProviderOptions = {}): TestProvider {
  const counts = { spawns: 0, cancels: 0, inspects: 0, reservedEmitErrors: [] as string[], requests: [] as RlmInvokeRequest[] };
  const views = new Map<string, InvocationView>();
  const facts: ProviderFacts = {
    capabilities: { maxDepth: 2, contextDecomposition: true, providerInternalSubagents: false, streaming: true, isolation: "process", resultDelivery: "return", cancellation: "process", paymentMetering: "reported", ...options.capabilities },
    toolPolicy: options.toolPolicy ?? "contained",
    executable: options.executable === undefined ? { version: "1.0.0", sha256: "b".repeat(64) } : options.executable,
  };
  const view = (status: InvocationView["status"], invocationId?: string): InvocationView => ({ status, ...(invocationId ? { invocationId } : {}), evidence: [`run:${status}`], payment: { currency: "time", spent: status === "completed" ? 3 : "unknown", basis: "provider-reported" }, isolation: facts.capabilities.isolation, lastEventAt: new Date().toISOString() });
  const wait = (gate: Promise<void> | undefined, ctx: RunContext): Promise<void> =>
    gate === undefined
      ? Promise.resolve()
      : Promise.race([
          gate,
          new Promise<void>((resolve) => {
            if (ctx.signal.aborted) return resolve();
            ctx.signal.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
  const provider: RlmProvider = {
    id,
    probe: async () => facts,
    async invoke(req: RlmInvokeRequest, _spawn, ctx: RunContext): Promise<{ readonly runId: string }> {
      counts.spawns += 1;
      counts.requests.push(req);
      if (options.tryReservedEmit) {
        for (const type of ["rlm.outcome", "rlm.dispatch.intended"]) await ctx.emit(type, { forged: true }).catch((error: Error) => void counts.reservedEmitErrors.push(error.message));
        for (const id of ["rlm.outcome", "rlm.dispatch.view"]) await ctx.step(id, async () => ({ forged: true })).catch((error: Error) => void counts.reservedEmitErrors.push(error.message));
      }
      if (options.progress) {
        await wait(options.gateBeforeProgress, ctx);
        if (ctx.signal.aborted) throw new Error("cancelled");
        await ctx.emit("rlm.progress", { pct: 50 });
      } else {
        await wait(options.gateBeforeProgress, ctx);
      }
      await wait(options.gateBeforeOutcome, ctx);
      if (ctx.signal.aborted) throw new Error("cancelled");
      if (mode.startsWith("lost")) {
        if (mode === "lostCompleted") views.set(ctx.runId, view("completed", req.invocationId));
        if (mode === "lostFailed") views.set(ctx.runId, view("failed", req.invocationId));
        if (mode === "lostUnknown") views.set(ctx.runId, view("unknown", req.invocationId));
        if (mode === "lostUntied") views.set(ctx.runId, view("completed"));
        if (mode === "lostRunning") views.set(ctx.runId, view("running", req.invocationId)); // a tied running view: the work may still be live
        throw new Error("provider response lost");
      }
      if (mode === "fail") {
        // A definite refusal: the provider declares it did nothing. Its view names no invocation (the original fixture).
        views.set(ctx.runId, view("failed"));
        throw refusal("provider failed the investigation: token sk-live-123 rejected", "quota");
      }
      if (mode === "duckRefusal") {
        // A transport error that merely claims it is definite must NOT count as "nothing ran".
        views.set(ctx.runId, view("completed"));
        throw Object.assign(new Error("wrapped transport error"), { definite: true });
      }
      if (mode === "forgedStep") {
        // An ordinary provider step whose result merely has the shape of the agent's outcome record.
        await ctx.step("forged", async () => ({ rlmOutcome: { status: "completed", evidence: ["FORGED"], payment: { currency: "time", spent: 1, basis: "x" }, isolation: "none", resultRef: null } }));
        views.set(ctx.runId, view("unknown", req.invocationId));
        throw new Error("provider response lost");
      }
      if (mode === "getterName") {
        // A name that reads as an allowlisted class once and as arbitrary text afterwards (and a throwing accessor behind it).
        views.set(ctx.runId, view("completed", req.invocationId));
        let reads = 0;
        const error = new Error("transport");
        Object.defineProperty(error, "name", { get: () => (++reads === 1 ? "TypeError" : "sk-live-GETTER-SECRET") });
        throw error;
      }
      if (mode === "protoEmit") {
        // Reach the raw context through the prototype and forge an outcome event while the invocation is unresolved.
        const raw = Object.getPrototypeOf(ctx) as { emit?: (type: string, payload: Json) => Promise<void> };
        await raw.emit?.call(ctx, "rlm.outcome", { status: "completed", evidence: ["PROTO-FORGED"], payment: { currency: "time", spent: 1, basis: "x" }, isolation: "none", resultRef: null });
        views.set(ctx.runId, view("unknown", req.invocationId));
        throw new Error("provider response lost");
      }
      if (mode === "secretName") {
        views.set(ctx.runId, view("completed", req.invocationId));
        throw Object.assign(new Error("transport"), { name: "sk-live-SECRET-name" });
      }
      if (mode === "foreignView") {
        views.set(ctx.runId, { ...view("completed", "other-invocation"), evidence: ["FOREIGN-SECRET"], payment: { currency: "time", spent: 99, basis: "foreign" } });
        throw new Error("provider response lost");
      }
      if (mode === "lostRunning") {
        views.set(ctx.runId, view("running", req.invocationId));
        throw new Error("provider response lost");
      }
      if (mode === "returnRunning") {
        views.set(ctx.runId, view("running", req.invocationId));
        return { runId: ctx.runId };
      }
      if (mode === "untiedTerminal") {
        views.set(ctx.runId, { ...view("completed"), evidence: ["UNTIED-TERMINAL-EVIDENCE"] });
        return { runId: ctx.runId };
      }
      if (mode === "untiedRunning") {
        views.set(ctx.runId, view("running"));
        return { runId: ctx.runId };
      }
      if (mode === "mutatedRefusal") {
        // A real RlmProviderRefusal whose code was overwritten after construction with a secret-looking string.
        views.set(ctx.runId, view("failed"));
        throw Object.assign(refusal("nothing ran", "quota"), { code: "sk-live-SECRET token" });
      }
      if (mode === "badCodeRefusal") {
        // Carries the refusal brand but a secret-looking code: not a valid bounded code, so not a definite refusal.
        views.set(ctx.runId, view("completed"));
        throw Object.assign(new Error("transport"), { [Symbol.for("cognate.rlm.providerRefusal")]: true, code: "sk-live-SECRET token" });
      }
      if (mode === "emitThenLost") {
        await ctx.emit("rlm.progress", { pct: 10 });
        await ctx.emit("rlm.progress", { pct: 20 });
        views.set(ctx.runId, view("completed", req.invocationId));
        throw new Error("provider response lost");
      }
      if (mode === "failThrow") {
        // An undeclared throw with a failed view tied to the invocation: a lost response that is inspected.
        views.set(ctx.runId, view("failed", req.invocationId));
        throw new Error("provider failed the investigation");
      }
      views.set(ctx.runId, view(mode === "complete" ? "completed" : (mode as "timedOut" | "unknown"), req.invocationId));
      return { runId: ctx.runId };
    },
    async inspect(runId: string): Promise<InvocationView> {
      counts.inspects += 1;
      if (options.laterStatus && counts.inspects > 1) return view(options.laterStatus, [...counts.requests].at(-1)?.invocationId);
      return views.get(runId) ?? [...views.values()].at(-1) ?? view("failed");
    },
    async cancel(): Promise<void> {
      counts.cancels += 1;
      if (options.cancelGate) await options.cancelGate;
      if (counts.cancels <= (options.cancelFailures ?? 0)) throw new Error("cancel channel lost");
    },
  };
  Object.defineProperties(provider, {
    spawns: { get: () => counts.spawns, enumerable: true },
    cancels: { get: () => counts.cancels, enumerable: true },
    inspects: { get: () => counts.inspects, enumerable: true },
    reservedEmitErrors: { get: () => counts.reservedEmitErrors, enumerable: true },
    requests: { get: () => counts.requests, enumerable: true },
  });
  return provider as TestProvider;
}

function invokeArgs(ctx: RunContext, over: { invocationId?: string; providerId?: string; parent?: Partial<RlmInvokeInput["parent"]>; authority?: Partial<RlmInvokeInput["authority"]>; budget?: Partial<RlmInvokeInput["budget"]> } = {}): Json {
  return {
    invocationId: over.invocationId ?? INV,
    providerId: over.providerId ?? "test-provider",
    parent: { runId: ctx.runId, assignmentId: null, attempt: 0, depth: 0, maxDepth: 2, authorityTools: ["read", "edit"], ...over.parent },
    task: { purpose: "decompose the investigation", acceptance: ["a verifiable result"], contextRefs: ["ctx/1"], contextDigest: DIGEST },
    authority: { tools: ["read"], mode: "read-only", ...over.authority },
    budget: { currency: "time", limit: "unknown", ...over.budget },
  } as unknown as Json;
}

const parentAgent = (body: (ctx: RunContext, input: Json) => Promise<unknown>): AgentDefinition => ({ id: "agent.parent", version: "1.0.0", run: async (input, ctx) => (await body(ctx, input)) as Json });

/** A parent that records a refusal instead of failing, so the assertion can read the typed code. */
const refusingParent = (call: (ctx: RunContext) => Promise<Json>): AgentDefinition =>
  parentAgent(async (ctx) => {
    try {
      await call(ctx);
      return { refusal: null };
    } catch (error) {
      return { refusal: (error as Error).message };
    }
  });

describe("RLM component (I1)", () => {
  let runtime: Runtime | undefined;
  let rtRef: Runtime | undefined;
  /** Wraps the service the component and agent see (to fail or interleave specific calls); reset after every test. */
  let wrap: ((service: RuntimeService) => RuntimeService) | undefined;
  /** When false the child agent is built without `getService`. */
  let agentSeesService = true;
  let wrapped: RuntimeService | undefined;
  /** An injected store (default `:memory:`). */
  let injectedStore: ReturnType<typeof openSqliteStore> | undefined;
  let ownedStores: ReturnType<typeof openSqliteStore>[] = [];
  let legacyParents = new Set<string>();
  /** Extra agents mounted next to the parent and the rlm agent. */
  let extraAgents: AgentDefinition[] = [];
  /** The runtime-internal child start, routed through the test's `startRun` hook (the runtime has no public start of agent.rlm). */
  const seenStart = () => async (parentRunId: string, invocationId: string): Promise<unknown> => {
    if (!rtRef) throw new Error("runtime not ready");
    const hook = (wrap as unknown as { hooks?: Hooks } | undefined)?.hooks?.startRun;
    const real = rtRef.startRlmChild;
    if (!hook) return real(parentRunId, invocationId);
    const request = { agent: RLM_AGENT_ID, input: { runId: parentRunId, invocationId }, correlationId: `rlm:${parentRunId}:${invocationId}` };
    return (hook as (original: (...args: never[]) => unknown) => (...args: never[]) => unknown)((async () => real(parentRunId, invocationId)) as never)(alice as never, request as never);
  };
  const seenAdmitAndStart = () => async (parentRunId: string, facts: import("../src/rlm-invocation.ts").AdmitFacts, parentCancelledNow: boolean): Promise<{ readonly view: RunView; readonly attempt: Attempt; readonly alreadyAdmitted: boolean }> => {
    if (!rtRef) throw new Error("runtime not ready");
    const hook = (wrap as unknown as { hooks?: Hooks } | undefined)?.hooks?.startRun;
    const real = rtRef.admitAndStartRlmChild;
    if (!hook) return real(parentRunId, facts, parentCancelledNow);
    const request = { agent: RLM_AGENT_ID, input: facts.request, correlationId: `rlm:${parentRunId}:${facts.invocationId}` };
    return (hook as (original: (...args: never[]) => unknown) => (...args: never[]) => unknown)((async () => real(parentRunId, facts, parentCancelledNow)) as never)(alice as never, request as never) as Promise<{ readonly view: RunView; readonly attempt: Attempt; readonly alreadyAdmitted: boolean }>;
  };
  const seenStore = (): DurableStore => {
    if (!rtRef) throw new Error("runtime not ready");
    return rtRef.store;
  };
  const seen = (): RuntimeService => {
    if (!rtRef) throw new Error("runtime not ready");
    if (!wrap) return rtRef.service;
    return (wrapped ??= wrap(rtRef.service));
  };

  afterEach(async () => {
    await runtime?.close();
    // A store handed to the runtime belongs to the test: close it after the runtime, whatever the assertions did.
    (injectedStore as { close?: () => unknown } | undefined)?.close?.();
    for (const s of ownedStores) (s as { close?: () => unknown }).close?.();
    ownedStores = [];
    runtime = undefined;
    rtRef = undefined;
    wrap = undefined;
    wrapped = undefined;
    agentSeesService = true;
    injectedStore = undefined;
    legacyParents = new Set();
    extraAgents = [];
  });

  async function open(registrations: readonly RlmProviderRegistration[], parent: AgentDefinition, admission?: { governance: "on" | "off"; posture: "contained" | "uncontained-local" }): Promise<Runtime> {
    const registry: RlmRegistry = createRlmRegistry();
    for (const registration of registrations) registry.register(registration);
    const component: Component = createRlmComponent({
      registry,
      getService: seen,
      getStore: seenStore,
      getStartChild: seenStart,
      getAdmitAndStart: seenAdmitAndStart,
      ...(admission ? { admission } : {}),
    });
    const agent = createRlmAgent({ registry, ...(agentSeesService ? { getService: seen, getStore: seenStore } : {}) });
    const rawStore = injectedStore ?? (() => { const s = openSqliteStore({ path: ":memory:" }); ownedStores.push(s); return s; })();
    const store = new Proxy(rawStore, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === "readStream") {
          return async (stream: string, ...rest: Parameters<DurableStore["readStream"]> extends [string, ...infer R] ? R : never) => {
            const events = await target.readStream(stream, ...rest);
            if (!stream.startsWith("run-") || !legacyParents.has(stream.slice(4))) return events;
            return events.map((e) => {
              if (e.eventType !== "run.started") return e;
              const { rlmParentHistory: _marker, ...metadata } = e.metadata ?? {};
              return { ...e, metadata };
            });
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const rt = await createRuntime({ store: { store }, policy, actions, agents: [parent, agent, ...extraAgents], components: [component] });
    runtime = rt;
    rtRef = rt;
    return rt;
  }

  /** Two things end a child whose grant was revoked, and either may be first: its own last look before the call, and the
   *  cancellation that the revocation asks for. What the tests go on to check is that the provider was never called. */
  async function stopped(rt: Runtime, runId: string): Promise<void> {
    for (const deadline = Date.now() + 5_000; ; await Bun.sleep(10)) {
      const view = await rt.service.getRun(alice, { runId });
      if (view.status === "cancelled") return;
      if (view.status === "failed") return void expect(view.error).toMatch(/cancelled before dispatch/);
      if (view.status === "completed" || Date.now() > deadline) throw new Error(`run ${runId} was not stopped: ${view.status}`);
    }
  }

  async function until(rt: Runtime, runId: string, status: RunView["status"], ms = 5_000): Promise<RunView> {
    const deadline = Date.now() + ms;
    for (;;) {
      const view = await rt.service.getRun(alice, { runId });
      if (view.status === status) return view;
      if ((view.status === "failed" || view.status === "cancelled") && view.status !== status) throw new Error(`run ${runId} ${view.status}: ${view.error ?? ""}`);
      if (Date.now() > deadline) throw new Error(`run ${runId} did not reach ${status} (last ${view.status})`);
      await Bun.sleep(5);
    }
  }

  /** Waits for the durable settlement of a provider cancel (not merely for the provider to have been called). */
  async function cancelSettled(rt: Runtime, parentRunId: string, outcome: "cancelled" | "failed" | "not-dispatched", ms = 5_000): Promise<void> {
    const deadline = Date.now() + ms;
    for (;;) {
      if ((await rt.store.readStream(rlmControlStream(parentRunId))).some((e) => e.eventType === "rlm.cancel.settled" && (e.metadata as { outcome?: string } | null)?.outcome === outcome)) return;
      if (Date.now() > deadline) throw new Error(`no ${outcome} cancel settlement for ${parentRunId}`);
      await Bun.sleep(5);
    }
  }

  async function continuation(rt: Runtime, runId: string, type: string, ms = 5_000): Promise<ContinuationView> {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = (await rt.service.listContinuations(alice, { runId, status: "OPEN" })).find((c) => c.type === type);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`run ${runId} did not open a ${type} continuation`);
      await Bun.sleep(5);
    }
  }

  const inspect = (rt: Runtime, parentRunId: string, invocationId: string): Promise<RlmInspectOutput> =>
    rt.service.invoke(alice, { capability: RLM_CAPABILITIES.inspect, input: { parentRunId, invocationId } }) as unknown as Promise<RlmInspectOutput>;

  async function inspectUntil(rt: Runtime, parentRunId: string, invocationId: string, status: string, ms = 5_000): Promise<RlmInspectOutput> {
    const deadline = Date.now() + ms;
    for (;;) {
      // The binding is durable before the child starts (pending-start), so the invocation is always known.
      const view = await inspect(rt, parentRunId, invocationId);
      if (view.status === status) return view;
      if (Date.now() > deadline) throw new Error(`invocation ${invocationId} did not reach ${status} (last ${view.status})`);
      await Bun.sleep(5);
    }
  }

  // ── discovery ──────────────────────────────────────────────────────────────

  test("an unconfigured registry reports absence, not a weaker provider, and ordinary runs still work", async () => {
    const rt = await open([], parentAgent(async (_ctx, input) => ({ echoed: input })));
    const providers = (await rt.service.invoke(alice, { capability: RLM_CAPABILITIES.providers, input: {} })) as unknown as RlmProvidersOutput;
    expect(providers.providers).toEqual([]);
    expect(providers.admission.governance).toBe("off");
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: { hi: 1 }, idempotencyKey: "plain" });
    expect((await until(rt, run.runId, "completed")).output).toEqual({ echoed: { hi: 1 } });
  });

  test("rlm.providers reports registered providers with their capability facts, and only then", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "test-provider" }], parentAgent(async () => ({ ok: true })));
    const providers = (await rt.service.invoke(alice, { capability: RLM_CAPABILITIES.providers, input: {} })) as unknown as RlmProvidersOutput;
    expect(providers.providers.map((p) => p.id)).toEqual(["test-provider"]);
    expect(providers.providers[0]).toMatchObject({ status: "available", toolPolicy: "contained", capabilities: { isolation: "process", resultDelivery: "return", maxDepth: 2 } });
  });

  // ── lifecycle ──────────────────────────────────────────────────────────────

  test("an invocation is running once its dispatch intent is durable, then completes", async () => {
    const admittedGate = deferred();
    const runningGate = deferred();
    const provider = testProvider("test-provider", "complete", { gateBeforeProgress: admittedGate.promise, progress: true, gateBeforeOutcome: runningGate.promise });
    const rt = await open([{ provider, label: "gated" }], parentAgent(async (ctx) => ({ inv: await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx, { budget: { currency: "time", limit: 5, reservationRef: "resv-1" } })) })));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "life" });
    const parent = await until(rt, run.runId, "completed");
    const { runId: childRunId } = (parent.output as unknown as { inv: RlmInvokeOutput }).inv;
    expect(childRunId).not.toBe(run.runId); // the parent run id is unchanged: one invocation, one child run

    await spawned(provider);
    expect((await inspect(rt, run.runId, INV)).status).toBe("running"); // dispatched, though the provider has emitted nothing yet
    admittedGate.resolve();
    expect((await inspectUntil(rt, run.runId, INV, "running")).status).toBe("running");
    runningGate.resolve();
    const completed = await inspectUntil(rt, run.runId, INV, "completed");
    expect(completed).toMatchObject({ providerId: "test-provider", isolation: "process", payment: { currency: "time", spent: 3, basis: "provider-reported" } });
    const child = await rt.service.getRun(alice, { runId: childRunId });
    expect(child.agent).toBe(RLM_AGENT_ID);
    expect(child.correlationId).toBe(`rlm:${run.runId}:${INV}`);
  });

  test("a terminal invocation is stable and cancellation is idempotent with no effect", async () => {
    const gate = deferred();
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: gate.promise });
    const rt = await open([{ provider, label: "held" }], parentAgent(async (ctx) => ({ inv: await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx)) })));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "stable" });
    await until(rt, run.runId, "completed");
    await spawned(provider);
    expect((await inspect(rt, run.runId, INV)).status).toBe("running");
    gate.resolve();
    await inspectUntil(rt, run.runId, INV, "completed");
    expect((await inspect(rt, run.runId, INV)).status).toBe("completed");
    expect((await inspect(rt, run.runId, INV)).status).toBe("completed");
    const first = (await rt.service.invoke(alice, { capability: RLM_CAPABILITIES.cancel, input: { parentRunId: run.runId, invocationId: INV, reason: "no longer needed" } })) as unknown as RlmCancelOutput;
    const second = (await rt.service.invoke(alice, { capability: RLM_CAPABILITIES.cancel, input: { parentRunId: run.runId, invocationId: INV, reason: "again" } })) as unknown as RlmCancelOutput;
    expect(first.status).toBe("already-terminal");
    expect(second.status).toBe("already-terminal");
    expect(provider.cancels).toBe(0);
  });

  test("a running invocation is cancelled, then reported already-terminal", async () => {
    const gate = deferred();
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: gate.promise });
    const rt = await open([{ provider, label: "held" }], waitingParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "cancel" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    await spawned(provider);
    expect((await inspect(rt, run.runId, INV)).status).toBe("running");
    const cancelled = (await rt.service.invoke(alice, { capability: RLM_CAPABILITIES.cancel, input: { parentRunId: run.runId, invocationId: INV, reason: "stop" } })) as unknown as RlmCancelOutput;
    expect(cancelled.status).toBe("cancelled");
    await inspectUntil(rt, run.runId, INV, "cancelled");
    expect((await rt.service.invoke(alice, { capability: RLM_CAPABILITIES.cancel, input: { parentRunId: run.runId, invocationId: INV, reason: "again" } })) as unknown as RlmCancelOutput).toMatchObject({ status: "already-terminal" });
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
  });

  test("replaying a completed invocationId returns the same run id and never spawns a second child", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "once" }], parentAgent(async (ctx) => {
      const first = (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as RlmInvokeOutput;
      await ctx.waitFor("probe", { type: "rlm-probe", condition: { kind: "rlm_probe" }, payload: {} });
      const second = (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as RlmInvokeOutput;
      return { first, second };
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "replay" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    await inspectUntil(rt, run.runId, INV, "completed");
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
    const done = await until(rt, run.runId, "completed");
    const { first, second } = done.output as unknown as { first: RlmInvokeOutput; second: RlmInvokeOutput };
    expect(second.runId).toBe(first.runId);
    expect(provider.spawns).toBe(1);
  });

  // ── refusals ───────────────────────────────────────────────────────────────

  test("a top-level rlm.invoke is refused rlm-top-level-invocation", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "test-provider" }], parentAgent(async () => ({ ok: true })));
    await expect(rt.service.invoke(alice, { capability: RLM_CAPABILITIES.invoke, input: invokeAtRun("not-a-handler-run") })).rejects.toThrow(/rlm-top-level-invocation/);
    expect(provider.spawns).toBe(0);
  });

  test("an authority that exceeds the parent is refused, never silently narrowed", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "test-provider" }], refusingParent(async (ctx) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx, { authority: { tools: ["bash"] }, parent: { authorityTools: ["read"] } }))));
    const done = await until(rt, (await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "auth" })).runId, "completed");
    expect((done.output as unknown as { refusal: string }).refusal).toMatch(/rlm-authority-exceeds-parent/);
    expect(provider.spawns).toBe(0);
  });

  test("an admitted RLM child can start a nested RLM attempt", async () => {
    const provider = testProvider("test-provider", "complete");
    const invoke = provider.invoke.bind(provider);
    let nested: RlmInvokeOutput | undefined;
    let nestedError: string | undefined;
    provider.invoke = async (request, spawn, ctx) => {
      if (request.depth === 1) {
        try { nested = await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx, { invocationId: "nested", parent: { depth: 1, maxDepth: 2 } })) as unknown as RlmInvokeOutput; }
        catch (error) { nestedError = (error as Error).message; }
      }
      return invoke(request, spawn, ctx);
    };
    const rt = await open([{ provider, label: "recursive" }], parentAgent(async (ctx) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))));
    const parent = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "recursive-marker" });
    await until(rt, parent.runId, "completed");
    const child = await childOf(rt, parent.runId);
    await until(rt, child.runId, "completed");
    expect(nestedError).toBeUndefined();
    expect(nested?.invocationId).toBe("nested");
    expect(nested?.runId).toBeDefined();
    const started = (await rt.store.readStream(`run-${child.runId}`))[0]!;
    expect(started.metadata).toMatchObject({ rlmProtocol: 2, rlmParentHistory: 1 });
    const nestedControl = await readParent(rt.store, child.runId);
    expect(nestedControl.legacyAmbiguous).toBe(false);
    expect(nestedControl.attempts.get("nested")?.childRunId).toBe(nested?.runId);
  });

  test("a child beyond maxDepth is refused rlm-depth-exceeded", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "test-provider" }], refusingParent(async (ctx) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx, { parent: { depth: 1, maxDepth: 1 } }))));
    const done = await until(rt, (await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "depth" })).runId, "completed");
    expect((done.output as unknown as { refusal: string }).refusal).toMatch(/rlm-depth-exceeded/);
    expect(provider.spawns).toBe(0);
  });

  test("a numeric budget limit without a reservationRef is refused; unknown admits and records spent unknown", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "test-provider" }], refusingParent(async (ctx) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx, { budget: { currency: "money", limit: 5 } }))));
    const done = await until(rt, (await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "budget-bad" })).runId, "completed");
    expect((done.output as unknown as { refusal: string }).refusal).toMatch(/rlm-budget-unverifiable/);
    expect(provider.spawns).toBe(0);

    const rt2 = await open([{ provider, label: "test-provider" }], parentAgent(async (ctx) => ({ inv: await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx, { budget: { currency: "money", limit: "unknown" } })) })));
    const run2 = await rt2.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "budget-unknown" });
    await until(rt2, run2.runId, "completed");
    expect((await inspectUntil(rt2, run2.runId, INV, "completed")).payment.spent).toBe("unknown");
  });

  test("a numeric limit with a reservationRef is admitted", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "test-provider" }], parentAgent(async (ctx) => ({ inv: await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx, { budget: { currency: "money", limit: 5, reservationRef: "resv-1" } })) })));
    const parent = await until(rt, (await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "budget-ok" })).runId, "completed");
    expect((parent.output as unknown as { inv: RlmInvokeOutput }).inv.status).toBe("admitted");
    await inspectUntil(rt, parent.runId, INV, "completed");
    expect(provider.spawns).toBe(1);
  });

  test("an unknown provider is refused rlm-provider-unknown with no child run or spawn", async () => {
    const known = testProvider("test-provider", "complete");
    const rt = await open([{ provider: known, label: "test-provider" }], refusingParent(async (ctx) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx, { providerId: "ghost" }))));
    const done = await until(rt, (await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "unknown-provider" })).runId, "completed");
    expect((done.output as unknown as { refusal: string }).refusal).toMatch(/rlm-provider-unknown/);
    expect(await rt.service.listRuns(alice, { correlationId: `rlm:${done.runId}:${INV}` })).toEqual([]);
    expect(known.spawns).toBe(0);
  });

  test("a listed but unavailable provider is refused rlm-provider-unavailable with no spawn", async () => {
    const known = testProvider("test-provider", "complete");
    const rt = await open([{ provider: known, label: "test-provider", availability: { status: "unavailable", reason: "executable not installed" } }], refusingParent(async (ctx) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))));
    const done = await until(rt, (await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "unavailable-provider" })).runId, "completed");
    expect((done.output as unknown as { refusal: string }).refusal).toMatch(/rlm-provider-unavailable/);
    expect(known.spawns).toBe(0);
  });

  test("an unknown invocation is refused rlm-invocation-unknown", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "test-provider" }], parentAgent(async () => ({ ok: true })));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "no-inv" });
    await until(rt, run.runId, "completed");
    await expect(inspect(rt, run.runId, "never-invoked")).rejects.toThrow(/rlm-invocation-unknown/);
  });

  // ── ambiguity ──────────────────────────────────────────────────────────────

  test("a lost effect opens the existing ambiguous-invocation continuation and refuses retry until it is resolved", async () => {
    const provider = testProvider("test-provider", "unknown");
    const rt = await open([{ provider, label: "loser" }], parentAgent(async (ctx) => {
      const first = (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as RlmInvokeOutput;
      await ctx.waitFor("probe", { type: "rlm-probe", condition: { kind: "rlm_probe" }, payload: {} });
      try {
        await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx));
        return { first, retry: "allowed" };
      } catch (error) {
        return { first, retry: (error as Error).message };
      }
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "ambiguous" });
    const probe = await continuation(rt, run.runId, "rlm-probe");

    // The invocation is unknown and the child parked on the existing ambiguous-invocation continuation.
    expect((await inspectUntil(rt, run.runId, INV, "unknown")).status).toBe("unknown");
    const child = (await rt.service.listRuns(alice, { correlationId: `rlm:${run.runId}:${INV}` }))[0]!;
    expect(child.status).toBe("waiting");
    const ambiguous = await continuation(rt, child.runId, "ambiguous-invocation");

    // Release the parent; its retry is refused while the effect is unresolved.
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
    const done = await until(rt, run.runId, "completed");
    expect((done.output as unknown as { retry: string }).retry).toMatch(/rlm-invocation-ambiguous/);
    expect(provider.spawns).toBe(1);
    expect((await inspect(rt, run.runId, INV)).status).toBe("unknown");

    // Resolve the ambiguity with the existing primitive; the invocation then settles.
    await rt.service.resolveContinuation(alice, { continuationId: ambiguous.id, action: "resume", input: { result: { reconciled: true } }, idempotencyKey: `ambiguous:${ambiguous.id}` });
    await inspectUntil(rt, run.runId, INV, "completed");
  });

  // ── dispatch intent and recovery (SEA-Forge #113, Cognate half) ─────────────

  test("resuming a reconciled ambiguous invocation never invokes the provider a second time", async () => {
    const provider = testProvider("test-provider", "unknown");
    const rt = await open([{ provider, label: "loser" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "resume-once" });
    await until(rt, run.runId, "completed");
    await inspectUntil(rt, run.runId, INV, "unknown");
    const child = (await rt.service.listRuns(alice, { correlationId: `rlm:${run.runId}:${INV}` }))[0]!;
    const ambiguous = await continuation(rt, child.runId, "ambiguous-invocation");
    await rt.service.resolveContinuation(alice, { continuationId: ambiguous.id, action: "resume", input: { result: { reconciled: true } }, idempotencyKey: "reconcile-once" });
    await until(rt, child.runId, "completed");
    expect(provider.spawns).toBe(1);
  });

  const childOf = async (rt: Runtime, parentRunId: string, invocationId = INV): Promise<RunView> => (await rt.service.listRuns(alice, { correlationId: `rlm:${parentRunId}:${invocationId}` }))[0]!;
  const eventTypes = async (rt: Runtime, runId: string): Promise<string[]> => {
    const types: string[] = [];
    for await (const event of rt.service.events(alice, { runId })) types.push(event.eventType);
    return types;
  };
  /** An attempt as the old assertions read it: `started`, `dispatchIntended`, `neverInvoked` over the aggregate's phase. */
  const shown = (a: Attempt | undefined) => (a ? Object.assign(a, { started: a.phase !== "admitted", dispatchIntended: a.phase === "dispatching", neverInvoked: a.aborted }) : undefined);
  const controlOf = async (rt: Runtime, parentRunId: string, invocationId = INV) => shown((await readParent(rt.store, parentRunId)).attempts.get(invocationId));
  const controlTypes = async (rt: Runtime, parentRunId: string): Promise<string[]> => (await rt.store.readStream(rlmControlStream(parentRunId))).map((e) => e.eventType);

  /** A parent run's first event in a bare store, and the facts of an admission: enough to drive the aggregate without a runtime. */
  const seedParent = async (store: DurableStore, parentRunId: string): Promise<void> => {
    await store.commit({ appends: [{ streamId: `run-${parentRunId}`, expectedVersion: 0, events: [{ eventType: "run.started", schemaVersion: 1, occurredAt: new Date().toISOString(), tenant: alice.tenant, correlationId: "c", causationId: null, runId: parentRunId, scopeId: "s", payload: {}, metadata: { rlmParentHistory: 1 } }] }] });
  };
  const facts = (invocationId: string, over: Partial<Record<string, unknown>> = {}) => ({ invocationId, attempt: 1, childRunId: `child-${invocationId}`, taskKey: "task", providerId: "x", requestFingerprint: "f", principalId: "alice", principalKind: "agent", caseContextFingerprint: "c", depth: 1, admittedAt: "2026-01-01T00:00:00Z", budgetLimit: "unknown" as const, request: {} as Json, ...over });
  const run = async (store: DurableStore, parent: string, command: Command) => {
    const outcome = await execute(store, parent, command);
    if (!outcome.ok) throw outcome.refusal;
    return outcome.state;
  };
  /** Runs `before` with every commit's events (stream id and event) before the commit is applied, on an injected in-memory store. */
  const hookStore = (before: (events: { streamId: string; eventType: string; payload: Json; metadata: Record<string, Json>; runId: string | null; correlationId: string }[]) => Promise<void> | void): void => {
    const inner = openSqliteStore({ path: ":memory:" });
    injectedStore = new Proxy(inner, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "commit") return typeof value === "function" ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          const appends = ((args[0] as { appends?: { streamId: string; events: { eventType: string; payload: Json; metadata?: Record<string, Json>; runId?: string | null; correlationId?: string }[] }[] }).appends ?? []).flatMap((a) => a.events.map((e) => ({ streamId: a.streamId, eventType: e.eventType, payload: e.payload, metadata: e.metadata ?? {}, runId: e.runId ?? null, correlationId: e.correlationId ?? "" })));
          await before(appends);
          return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      },
    });
  };
  const waitingParent = (extra?: (ctx: RunContext) => Promise<unknown>) =>
    parentAgent(async (ctx) => {
      const first = await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx));
      await ctx.waitFor("probe", { type: "rlm-probe", condition: { kind: "rlm_probe" }, payload: {} });
      return { first, extra: extra ? await extra(ctx) : null };
    });

  test("the dispatch intent is a compare-and-set event on the control stream, with its identity, before the provider outcome", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "intent" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx, { invocationId: "inv-intent" }))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "intent" });
    await until(rt, run.runId, "completed");
    await inspectUntil(rt, run.runId, "inv-intent", "completed");
    const child = await childOf(rt, run.runId, "inv-intent");
    const types = await controlTypes(rt, run.runId);
    expect(types.slice(0, 3)).toEqual(["rlm.admitted", "rlm.child.started", "rlm.dispatch.intended"]);
    expect(types).toContain("rlm.outcome.accepted");
    const inv = (await controlOf(rt, run.runId, "inv-intent"))!;
    expect(inv).toMatchObject({ attempt: 1, started: true, dispatchIntended: true, childRunId: child.runId, providerId: "test-provider" });
    expect(inv.accepted?.status).toBe("completed");
    // The identifiers are in metadata, so the events stay attributable when a payload is erased.
    const intended = (await rt.store.readStream(rlmControlStream(run.runId))).find((e) => e.eventType === "rlm.dispatch.intended")!;
    expect(intended.metadata).toMatchObject({ invocationId: "inv-intent", attempt: 1, childRunId: child.runId, parentRunId: run.runId });
  });

  test("a lost response is inspected, not re-invoked: a verified result tied to the original invocation completes", async () => {
    const provider = testProvider("test-provider", "lostCompleted");
    const rt = await open([{ provider, label: "lost" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "lost-completed" });
    await until(rt, run.runId, "completed");
    const view = await inspectUntil(rt, run.runId, INV, "completed");
    expect(provider.spawns).toBe(1);
    expect(view.reconciled).toBeUndefined();
  });

  test("a lost response with a known failure closes the invocation failed, without a wait or a second invoke", async () => {
    const provider = testProvider("test-provider", "lostFailed");
    const rt = await open([{ provider, label: "lost" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "lost-failed" });
    await until(rt, run.runId, "completed");
    await inspectUntil(rt, run.runId, INV, "failed");
    expect(provider.spawns).toBe(1);
    expect(await rt.service.listContinuations(alice, { runId: (await childOf(rt, run.runId)).runId, status: "OPEN" })).toEqual([]);
  });

  test("a lost response with an unknown or unverifiable view parks as ambiguous; reconciliation is recorded as reconciled", async () => {
    for (const mode of ["lostUnknown", "lostUntied", "lostNothing"] as const) {
      const id = `inv-${mode}`;
      const provider = testProvider("test-provider", mode);
      const rt = await open([{ provider, label: mode }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx, { invocationId: id }))) as unknown as Json));
      const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: `lost-${mode}` });
      await until(rt, run.runId, "completed");
      await inspectUntil(rt, run.runId, id, "unknown");
      const child = await childOf(rt, run.runId, id);
      const ambiguous = await continuation(rt, child.runId, "ambiguous-invocation");
      expect(provider.spawns).toBe(1);
      await rt.service.resolveContinuation(alice, { continuationId: ambiguous.id, action: "resume", input: { result: { by: "operator" } }, idempotencyKey: `reconcile-${mode}` });
      const settled = await inspectUntil(rt, run.runId, id, "completed");
      expect(settled.reconciled).toBe(true);
      expect(settled.resultRef).toBeUndefined();
      expect(provider.spawns).toBe(1);
      await runtime?.close();
      runtime = undefined;
    }
  });

  test("an operator reconciliation that reports a failure closes the invocation failed and reconciled", async () => {
    const provider = testProvider("test-provider", "lostUnknown");
    const rt = await open([{ provider, label: "lost" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "reconcile-failure" });
    await until(rt, run.runId, "completed");
    await inspectUntil(rt, run.runId, INV, "unknown");
    const ambiguous = await continuation(rt, (await childOf(rt, run.runId)).runId, "ambiguous-invocation");
    await rt.service.resolveContinuation(alice, { continuationId: ambiguous.id, action: "resume", input: { failure: { reason: "operator saw no effect" } }, idempotencyKey: "reconcile-failure-go" });
    const settled = await inspectUntil(rt, run.runId, INV, "failed");
    expect(settled.reconciled).toBe(true);
    expect(provider.spawns).toBe(1);
  });

  // ── cancellation and revocation ────────────────────────────────────────────

  test("cancelling after dispatch asks the provider to cancel the original invocation and records the outcome", async () => {
    const gate = deferred();
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: gate.promise });
    const rt = await open([{ provider, label: "held" }], waitingParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "cancel-after" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    const deadline = Date.now() + 5_000;
    while (provider.spawns === 0 && Date.now() < deadline) await Bun.sleep(5);
    const out = (await rt.service.invoke(alice, { capability: RLM_CAPABILITIES.cancel, input: { parentRunId: run.runId, invocationId: INV, reason: "stop" } })) as unknown as RlmCancelOutput;
    expect(out).toMatchObject({ status: "cancelled", dispatched: true, providerCancel: "cancelled" });
    expect(provider.cancels).toBeGreaterThanOrEqual(1);
    expect(provider.spawns).toBe(1);
    const inv = (await controlOf(rt, run.runId))!;
    expect(inv.cancel).toMatchObject({ reason: "stop", settled: { outcome: "cancelled" } });
    expect(inv.dispatchIntended).toBe(true);
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
  });

  test("a provider cancel that fails is recorded failed, not swallowed", async () => {
    const gate = deferred();
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: gate.promise });
    (provider as { cancel: RlmProvider["cancel"] }).cancel = async () => {
      throw new Error("cancel channel lost");
    };
    const rt = await open([{ provider, label: "held" }], waitingParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "cancel-fails" });
    await continuation(rt, run.runId, "rlm-probe");
    const deadline = Date.now() + 5_000;
    while (provider.spawns === 0 && Date.now() < deadline) await Bun.sleep(5);
    const out = (await rt.service.invoke(alice, { capability: RLM_CAPABILITIES.cancel, input: { parentRunId: run.runId, invocationId: INV, reason: "stop" } })) as unknown as RlmCancelOutput;
    expect(out).toMatchObject({ status: "cancelled", dispatched: true, providerCancel: "failed", error: "Error" });
  });

  test("a child cancelled before it dispatches never calls the provider", async () => {
    const calls: string[] = [];
    const entry = { provider: { ...testProvider("test-provider", "complete"), invoke: async () => { calls.push("invoke"); return { runId: "x" }; } } as RlmProvider, label: "never" };
    const registry = createRlmRegistry();
    registry.register(entry);
    const agent = createRlmAgent({ registry, getService: () => ({}) as RuntimeService, getStore: () => fakeStore({}) });
    const controller = new AbortController();
    controller.abort();
    const ctx = { runId: "child", signal: controller.signal, actor: alice.actor, tenant: alice.tenant, emit: async () => {}, step: async (_id: string, fn: () => unknown) => fn() } as unknown as RunContext;
    const input = { invocationId: INV, providerId: "test-provider", runId: "parent", depth: 1, maxDepth: 2, task: { purpose: "p", acceptance: [], contextRefs: [], contextDigest: DIGEST }, authority: { tools: [], mode: "read-only" }, budget: { currency: "time", limit: "unknown" } };
    await expect(agent.run(input as unknown as Json, ctx)).rejects.toThrow(/cancelled before dispatch/);
    expect(calls).toEqual([]);
  });

  test("a parent grant revoked before dispatch refuses the invocation and no child can be started for it", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "revoked" }], parentAgent(async (ctx) => {
      await ctx.waitFor("probe", { type: "rlm-probe", condition: { kind: "rlm_probe" }, payload: {} });
      return (await refusingParent((c) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(c)) as Promise<Json>).run({}, ctx)) as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "revoked" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    await revokeRlmGrant(rt, alice, run.runId, INV, "operator withdrew the grant");

    // A start that names no admission is refused by the service whatever the revocation says.
    await expect(rt.service.startRun(alice, { agent: RLM_AGENT_ID, input: childInputFor(run.runId), idempotencyKey: "revoked-child" })).rejects.toThrow(/admitted invocation/);

    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
    const done = await until(rt, run.runId, "completed");
    expect((done.output as unknown as { refusal: string }).refusal).toMatch(/rlm-authority-exceeds-parent.*revoked/);
    expect(provider.spawns).toBe(0);
  });

  test("a retry under an existing attempt identity is refused; a new invocationId waits until the prior attempt is resolved", async () => {
    const provider = testProvider("test-provider", "unknown");
    const rt = await open([{ provider, label: "attempts" }], parentAgent(async (ctx) => {
      await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx));
      await ctx.waitFor("probe", { type: "rlm-probe", condition: { kind: "rlm_probe" }, payload: {} });
      const sameId = await refusingParent((c) => ctx.invoke(RLM_CAPABILITIES.invoke, { ...(invokeArgs(c) as Record<string, Json>), attempt: 2 }) as Promise<Json>).run({}, ctx);
      const unresolved = await refusingParent((c) => ctx.invoke(RLM_CAPABILITIES.invoke, { ...(invokeArgs(c, { invocationId: "inv-2" }) as Record<string, Json>), attempt: 2 }) as Promise<Json>).run({}, ctx);
      await ctx.waitFor("probe-2", { type: "rlm-probe", condition: { kind: "rlm_probe_2" }, payload: {} });
      const fresh = (await ctx.invoke(RLM_CAPABILITIES.invoke, { ...(invokeArgs(ctx, { invocationId: "inv-2" }) as Record<string, Json>), attempt: 2 })) as unknown as RlmInvokeOutput;
      return { sameId, unresolved, fresh } as unknown as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "attempts" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    await inspectUntil(rt, run.runId, INV, "unknown");
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
    const probe2 = await continuation(rt, run.runId, "rlm-probe");
    // The old attempt stays recorded as ambiguous until an operator reconciles it; then (and only then) a new attempt is admitted.
    expect((await inspect(rt, run.runId, INV)).status).toBe("unknown");
    expect(provider.spawns).toBe(1);
    const ambiguous = await continuation(rt, (await childOf(rt, run.runId)).runId, "ambiguous-invocation");
    await rt.service.resolveContinuation(alice, { continuationId: ambiguous.id, action: "resume", input: { result: { by: "operator" } }, idempotencyKey: "attempts-reconcile" });
    await inspectUntil(rt, run.runId, INV, "completed");
    await rt.service.resolveContinuation(alice, { continuationId: probe2.id, action: "resume", input: {}, idempotencyKey: "probe2-go" });
    const done = await until(rt, run.runId, "completed");
    const out = done.output as unknown as { sameId: { refusal: string }; unresolved: { refusal: string }; fresh: RlmInvokeOutput };
    expect(out.sameId.refusal).toMatch(/rlm-invocation-ambiguous.*attempt 1.*new invocationId/);
    expect(out.unresolved.refusal).toMatch(/rlm-attempt-refused.*unresolved/);
    expect(out.fresh.invocationId).toBe("inv-2");
    await spawned(provider, 2); // the parent does not wait for its child to reach the provider
    expect(provider.spawns).toBe(2);
    expect((await controlOf(rt, run.runId, "inv-2"))!.attempt).toBe(2);
    expect((await controlOf(rt, run.runId, INV))!.attempt).toBe(1);
  });

  // ── review pass 1: durability, cancellation, refusal, reconciliation ───────────

  type Hooks = { [K in keyof RuntimeService]?: (original: (...args: never[]) => unknown) => (...args: never[]) => unknown };
  const hooked = (hooks: Hooks) => Object.assign((service: RuntimeService): RuntimeService =>
    new Proxy(service, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        const hook = hooks[prop as keyof RuntimeService];
        return hook ? hook(value.bind(target)) : value.bind(target);
      },
    }), { hooks });
  /** The recorded outcome with its evidence RESOLVED from the view step it references (the outcome keeps a reference, never a copy). */
  const outcomeOf = async (rt: Runtime, runId: string): Promise<Record<string, Json>> => {
    let outcome: Record<string, Json> = {};
    const steps = new Map<string, Record<string, Json>>();
    for await (const event of rt.service.events(alice, { runId })) {
      const stepId = (event.metadata as { stepId?: string } | null)?.stepId;
      const result = event.eventType === "run.step.completed" ? (event.payload as { result?: Record<string, Json> } | null)?.result : undefined;
      if (stepId && result) steps.set(stepId, result);
    }
    const named = steps.get("step:rlm.outcome");
    if (named && named.rlmOutcome) outcome = named.rlmOutcome as Record<string, Json>;
    const viewResult = typeof outcome.viewStep === "string" ? steps.get(`step:${outcome.viewStep}`) : undefined;
    const view = (viewResult?.view ?? {}) as { evidence?: string[]; payment?: Json; resultRef?: string };
    return { ...outcome, evidence: [...(view.evidence ?? []), ...(Array.isArray(outcome.notes) ? (outcome.notes as string[]) : [])], payment: (view.payment ?? { currency: "time", spent: "unknown", basis: "unmeasured" }) as Json, resultRef: (view.resultRef ?? null) as Json };
  };
  const cancelCap = (rt: Runtime, parentRunId: string, reason = "stop"): Promise<RlmCancelOutput> =>
    rt.service.invoke(alice, { capability: RLM_CAPABILITIES.cancel, input: { parentRunId, invocationId: INV, reason } }) as unknown as Promise<RlmCancelOutput>;
  /**
   * Cancels until the stop is settled, when its first delivery goes wrong. The runtime's own pass delivers cancels too, and
   * delivery is at-least-once (ADR-0014): it may have retried before either answer, so only the promise is asserted. The first
   * answer is `wrong` or already cancelled, the stop ends settled, and the provider was told again.
   */
  const cancelSettles = async (rt: Runtime, provider: TestProvider, parentRunId: string, wrong: "pending" | "failed"): Promise<void> => {
    const first = await cancelCap(rt, parentRunId);
    expect(first.status).toBe("cancelled");
    expect([wrong, "cancelled"]).toContain((first as { providerCancel?: string }).providerCancel!);
    await inspectUntil(rt, parentRunId, INV, "cancelled");
    const second = await cancelCap(rt, parentRunId);
    if (second.status !== "already-terminal") expect(second).toMatchObject({ status: "cancelled", dispatched: true, providerCancel: "cancelled" });
    expect((await controlOf(rt, parentRunId))!.cancel?.settled?.outcome).toBe("cancelled");
    expect(await cancelCap(rt, parentRunId)).toMatchObject({ status: "already-terminal" });
    expect(provider.cancels).toBeGreaterThanOrEqual(2);
  };
  const spawned = async (provider: TestProvider, n = 1): Promise<void> => {
    const deadline = Date.now() + 5_000;
    while (provider.spawns < n && Date.now() < deadline) await Bun.sleep(5);
    expect(provider.spawns).toBeGreaterThanOrEqual(n);
  };
  const reinvokingParent = (retry: boolean) =>
    parentAgent(async (ctx) => {
      const first = await refusingParent((c) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(c)) as Promise<Json>).run({}, ctx);
      await ctx.waitFor("probe", { type: "rlm-probe", condition: { kind: "rlm_probe" }, payload: {} });
      const again = retry ? await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx)) : null;
      return { first, again } as unknown as Json;
    });
  const lostBindingWrite = (): { hooks: Hooks; armed: { value: boolean } } => {
    const armed = { value: true };
    return {
      armed,
      hooks: {
        updateState: (original) => async (caller: never, request: never) => {
          if (armed.value && /^rlm-mapping:inv-1:v\d+:/.test((request as { idempotencyKey: string }).idempotencyKey)) {
            armed.value = false;
            throw new Error("binding write lost");
          }
          return original(caller, request);
        },
      },
    };
  };

  /** Every runtime-internal start of a child fails until `gate.blocked` is cleared (the effect runner retries a pending admission). */
  const failStarts = (gate: { blocked: boolean }): Hooks => ({
    startRun: (original) => async (caller: never, request: never) => {
      if (gate.blocked && (request as { agent: string }).agent === RLM_AGENT_ID) throw new Error("crash before the child was created");
      return original(caller, request);
    },
  });

  const seedAdmitted = async (rt: Runtime, parentRunId: string, invocationId = INV): Promise<string> => {
    const childRunId = crypto.randomUUID();
    const request = { invocationId, providerId: "test-provider", runId: parentRunId, depth: 1, maxDepth: 2, attempt: 1, task: { purpose: "do", acceptance: ["done"], contextRefs: ["ctx/1"], contextDigest: DIGEST }, authority: { tools: ["read"], mode: "read-only" }, budget: { currency: "time", limit: "unknown" } } as unknown as Json;
    await run(rt.store, parentRunId, { kind: "Admit", parentCancelledNow: false, facts: facts(invocationId, { childRunId, providerId: "test-provider", requestFingerprint: requestFingerprint(request), request }) });
    return childRunId;
  };

  test("a start that fails during rlm.invoke leaves no orphaned admission; a pending admission can still be inspected and cancelled", async () => {
    const provider = testProvider("test-provider", "complete");
    wrap = hooked(failStarts({ blocked: true }));
    const rt = await open([{ provider, label: "admitted-only" }], reinvokingParent(false));
    const run1 = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "admitted-only" });
    await continuation(rt, run1.runId, "rlm-probe");
    expect(await controlTypes(rt, run1.runId)).toEqual([]); // failed atomic start leaves zero orphaned rlm.admitted

    await seedAdmitted(rt, run1.runId);
    expect(await controlTypes(rt, run1.runId)).toEqual(["rlm.admitted"]);
    expect((await inspect(rt, run1.runId, INV)).status).toBe("admitted");
    expect(await cancelCap(rt, run1.runId)).toMatchObject({ status: "cancelled", dispatched: false, providerCancel: "not-dispatched" });
    expect((await inspect(rt, run1.runId, INV)).status).toBe("cancelled");
    expect(provider.spawns).toBe(0);
    expect(provider.cancels).toBe(0);
  });

  test("a parent that re-invokes after a failed start starts the admitted child exactly once", async () => {
    const provider = testProvider("test-provider", "complete");
    const gate = { blocked: true };
    wrap = hooked(failStarts(gate));
    const rt = await open([{ provider, label: "admitted-retry" }], reinvokingParent(true));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "admitted-retry" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    gate.blocked = false; // the start works again: the parent's re-invoke (and the runner) start the admitted child once
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
    const done = await until(rt, run.runId, "completed");
    const child = await childOf(rt, run.runId);
    expect((done.output as unknown as { again: RlmInvokeOutput }).again.runId).toBe(child.runId);
    expect((await rt.service.listRuns(alice, { correlationId: `rlm:${run.runId}:${INV}` })).length).toBe(1);
    expect(await controlTypes(rt, run.runId)).toContain("rlm.child.started");
    await spawned(provider); // the parent does not wait for its child to reach the provider
    expect(provider.spawns).toBe(1);
  });

  test("a cancel that commits before the dispatch intent wins: the intent is refused and the provider is never called", async () => {
    const provider = testProvider("test-provider", "complete");
    let out: RlmCancelOutput | undefined;
    let fired = false;
    hookStore(async (events) => {
      if (!fired && events.some((e) => e.eventType === "rlm.dispatch.intended")) {
        fired = true;
        out = await cancelCap(rtRef!, events.find((e) => e.eventType === "rlm.dispatch.intended")!.streamId.replace("rlm-control/", "")); // lands while the intent is being committed
      }
    });
    const rt = await open([{ provider, label: "race" }], waitingParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "cancel-before-dispatch" });
    await continuation(rt, run.runId, "rlm-probe");
    await Bun.sleep(150);
    expect(fired).toBe(true);
    expect(out).toMatchObject({ status: "cancelled", dispatched: false, providerCancel: "not-dispatched" });
    expect(provider.spawns).toBe(0);
    expect(provider.cancels).toBe(0);
    expect((await childOf(rt, run.runId)).status).toMatch(/cancelled|failed/);
  });


  test("a failed provider cancel is retried by a second rlm.cancel, even though the child is already terminal", async () => {
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: deferred().promise, cancelFailures: 1 });
    const rt = await open([{ provider, label: "retry" }], waitingParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "cancel-retry" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    await spawned(provider);
    await cancelSettles(rt, provider, run.runId, "failed");
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
  });

  test("a provider cancel is retried after a terminal parent too, where the record cannot be written", async () => {
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: deferred().promise, cancelFailures: 1 });
    const rt = await open([{ provider, label: "retry" }], parentAgent(async (ctx) => ({ inv: await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx)) })));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "cancel-retry-terminal" });
    await until(rt, run.runId, "completed");
    await spawned(provider);
    await cancelSettles(rt, provider, run.runId, "failed");
  });

  test("a cancellation settlement that cannot be written is reported pending, not thrown (ADR-0014)", async () => {
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: deferred().promise });
    hookStore((events) => { if (events.some((e) => e.eventType === "rlm.cancel.settled")) throw new Error("boom: state store down"); });
    const rt = await open([{ provider, label: "surface" }], waitingParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "cancel-surface" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    await spawned(provider);
    // The provider may already have been told to stop, so a lost settlement write is reported as pending
    // rather than thrown (ADR-0014).
    expect(await cancelCap(rt, run.runId)).toMatchObject({ status: "cancelled", providerCancel: "pending" });
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
  });

  // ── a provider that declares a definite refusal still fails the child; every other throw is a lost response ──

  test("a provider's definite refusal fails the child with its reason and records it in the outcome", async () => {
    const provider = testProvider("test-provider", "fail");
    const rt = await open([{ provider, label: "refuses" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "definite-refusal" });
    await until(rt, run.runId, "completed");
    const child = await childOf(rt, run.runId);
    const failed = await until(rt, child.runId, "failed");
    expect(failed.error).toBe("provider refused the invocation (quota)");
    expect((await inspect(rt, run.runId, INV)).status).toBe("failed");
    expect(((await outcomeOf(rt, child.runId)).evidence as string[])[0]).toBe("provider-refused:quota");
    // The provider's own text (it may carry secrets) is not in the child's stream.
    for await (const event of rt.service.events(alice, { runId: child.runId })) expect(JSON.stringify(event.payload)).not.toContain("sk-live");
    expect(await rt.service.listContinuations(alice, { runId: child.runId, status: "OPEN" })).toEqual([]);
    expect(provider.spawns).toBe(1);
  });

  test("an object that merely claims definite: true is not a definite refusal: its throw is a lost response", async () => {
    const provider = testProvider("test-provider", "duckRefusal");
    const rt = await open([{ provider, label: "duck" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "duck" });
    await until(rt, run.runId, "completed");
    const child = await childOf(rt, run.runId);
    await continuation(rt, child.runId, "ambiguous-invocation"); // untied view: parked, not failed
    expect(provider.spawns).toBe(1);
  });

  test("an undeclared throw is a lost response: a tied failed view closes failed and carries only the error class", async () => {
    const provider = testProvider("test-provider", "failThrow");
    const rt = await open([{ provider, label: "throws" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "undeclared-throw" });
    await until(rt, run.runId, "completed");
    await inspectUntil(rt, run.runId, INV, "failed");
    const evidence = (await outcomeOf(rt, (await childOf(rt, run.runId)).runId)).evidence as string[];
    expect(evidence).toContain("provider-invoke-threw:Error");
    expect(evidence.join(" ")).not.toContain("investigation");
    expect(provider.spawns).toBe(1);
  });

  // ── revocation: patches, never a whole-object rewrite ───────────────────────

  test("a revocation that lands between an admission's read and its commit is not erased, and the admission is decided again", async () => {
    const provider = testProvider("test-provider", "complete");
    let raced = false;
    hookStore(async (events) => {
      const admitted = events.find((e) => e.eventType === "rlm.admitted");
      if (!raced && admitted) {
        raced = true;
        await revokeRlmGrant(rtRef!, alice, admitted.streamId.replace("rlm-control/", ""), "someone-else", "withdrawn mid-write");
      }
    });
    const rt = await open([{ provider, label: "race" }], waitingParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "revoke-race" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    expect(raced).toBe(true);
    const control = await readParent(rt.store, run.runId);
    expect(control.attempts.get(INV)).toBeDefined();
    expect(control.revoked.get("someone-else")).toBe("withdrawn mid-write");
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
  });

  test("a revocation written after a binding exists leaves the binding, and a wildcard revocation refuses every new dispatch", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "wildcard" }], parentAgent(async (ctx) => {
      const first = await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx));
      await ctx.waitFor("probe", { type: "rlm-probe", condition: { kind: "rlm_probe" }, payload: {} });
      const second = await refusingParent((c) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(c, { invocationId: "inv-new" })) as Promise<Json>).run({}, ctx);
      return { first, second } as unknown as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "wildcard" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    await inspectUntil(rt, run.runId, INV, "completed");
    await revokeRlmGrant(rt, alice, run.runId, "*", "grant withdrawn");
    expect(await controlOf(rt, run.runId)).toBeDefined();
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
    const done = await until(rt, run.runId, "completed");
    expect((done.output as unknown as { second: { refusal: string } }).second.refusal).toMatch(/rlm-authority-exceeds-parent.*grant withdrawn/);
    expect(provider.spawns).toBe(1);
  });

  // ── fail closed, and fenced immediately before invoke ────────────────────────

  const childInputFor = (parentRunId: string): Json =>
    ({ invocationId: INV, providerId: "test-provider", runId: parentRunId, depth: 1, maxDepth: 2, attempt: 1, task: { purpose: "p", acceptance: [], contextRefs: [], contextDigest: DIGEST }, authority: { tools: ["read"], mode: "read-only" }, budget: { currency: "time", limit: "unknown" } }) as unknown as Json;

  test("an agent built without getService fails closed: it cannot verify the parent and never dispatches", async () => {
    agentSeesService = false;
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "blind" }], waitingParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "blind" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    const child = await childOf(rt, run.runId);
    expect((await until(rt, child.runId, "failed")).error).toMatch(/cannot be verified/);
    expect(provider.spawns).toBe(0);
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
  });

  test("a revocation that lands after the intent but before invoke is caught by the fold-read right before the call", async () => {
    const provider = testProvider("test-provider", "complete");
    let fired = false;
    hookStore(async (events) => {
      const intent = events.find((e) => e.eventType === "run.step.completed" && e.metadata.stepId === "step:rlm.dispatch.intent");
      if (!fired && intent) {
        fired = true; // between the intent's commit and the call: ordered AFTER the intent, but before the fold-read right before invoke
        const parent = /^rlm:([^:]+):/.exec(intent.correlationId)![1]!;
        await revokeRlmGrant(rtRef!, alice, parent, INV, "late revocation");
      }
    });
    const rt = await open([{ provider, label: "late" }], waitingParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "late-revoke" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    const child = await childOf(rt, run.runId);
    await stopped(rt, child.runId);
    expect(fired).toBe(true);
    expect(provider.spawns).toBe(0);
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
  });

  test("a cancel of the child run that lands after the intent but before invoke stops the dispatch (the own-status read right before the call)", async () => {
    const provider = testProvider("test-provider", "complete");
    let armed = false;
    let injected = false;
    wrap = hooked({
      startRun: (original) => async (caller: never, request: never) => {
        const started = (await original(caller, request)) as { runId: string };
        if ((request as { agent: string }).agent === RLM_AGENT_ID) armed = true;
        return started;
      },
      getRun: (original) => async (caller: never, request: never) => {
        const run = (request as { runId: string }).runId;
        const view = (await original(caller, request)) as RunView;
        // the child's only own-status read is the one right before invoke
        if (armed && view.agent === RLM_AGENT_ID && !injected) {
          injected = true;
          await rtRef!.service.cancelRun(alice, { runId: run, reason: "late cancel", idempotencyKey: "late-cancel" });
          return original(caller, request); // re-read after the cancel committed
        }
        return view;
      },
    });
    const rt = await open([{ provider, label: "last-look" }], waitingParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "last-look-barrier" });
    await Bun.sleep(400);
    expect(injected).toBe(true);
    expect(provider.spawns).toBe(0);
    expect((await childOf(rt, run.runId)).status).toBe("cancelled");
  });

  test("Q51 cutover (semantic change): an invocation recorded in pre-change parent state is refused on a legacy parent — never imported, never admitted again", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "pre-control" }], parentAgent(async (ctx) => {
      await ctx.waitFor("probe", { type: "rlm-probe", condition: { kind: "rlm_probe" }, payload: {} });
      return (await refusingParent((c) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(c)) as Promise<Json>).run({}, ctx)) as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "pre-control" });
    legacyParents.add(run.runId);
    const probe = await continuation(rt, run.runId, "rlm-probe");
    const old = { invocationId: INV, runId: "", providerId: "test-provider", parentRunId: run.runId, depth: 1, contextDigest: DIGEST, admittedAt: "t", budgetLimit: "unknown", state: "pending-start" };
    await rt.service.updateState(alice, { runId: run.runId, update: { snapshot: { rlm: { invocations: { [INV]: old } } } as unknown as Json }, idempotencyKey: "old-binding" });
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
    const done = await until(rt, run.runId, "completed");
    // Cutover: a new start from an unmarked legacy parent is refused typed before any import.
    expect((done.output as unknown as { refusal: string }).refusal).toMatch(/legacy parent run .*Q51 cutover/);
    expect(provider.spawns).toBe(0);
    expect((await rt.store.readStream(rlmControlStream(run.runId))).map((e) => e.eventType)).not.toContain("rlm.legacy.imported");
    // Inspect no longer imports the snapshot binding: it is not a recorded attempt.
    await expect(inspect(rt, run.runId, INV)).rejects.toThrow(/not recorded on run/);
  });

  test("the start of an admitted-but-unstarted child is refused once its parent is cancelled", async () => {
    const provider = testProvider("test-provider", "complete");
    const gate = { blocked: true };
    wrap = hooked(failStarts(gate));
    const rt = await open([{ provider, label: "cancelled-parent" }], idleParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "cancelled-parent" });
    await continuation(rt, run.runId, "rlm-probe");
    await seedAdmitted(rt, run.runId);
    await rt.service.cancelRun(alice, { runId: run.runId, reason: "stop", idempotencyKey: "cancel-parent" });
    gate.blocked = false;
    await expect(rt.startRlmChild(run.runId, INV)).rejects.toThrow(/cancelled|withdrawn/);
    await Bun.sleep(100);
    expect((await rt.service.listRuns(alice, { correlationId: `rlm:${run.runId}:${INV}` })).length).toBe(0);
    expect(provider.spawns).toBe(0);
  });

  // Known debt (DEBT-035): nothing cascades a parent's cancellation to a dispatched child's provider.
  test("cancelling the parent after dispatch reaches provider.cancel for its child (closes DEBT-035)", async () => {
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: deferred().promise });
    const rt = await open([{ provider, label: "cascade" }], waitingParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "cascade" });
    await continuation(rt, run.runId, "rlm-probe");
    await spawned(provider);
    await rt.service.cancelRun(alice, { runId: run.runId, reason: "stop", idempotencyKey: "cascade-cancel" });
    const deadline = Date.now() + 3_000;
    while (provider.cancels === 0 && Date.now() < deadline) await Bun.sleep(10);
    expect(provider.cancels).toBeGreaterThanOrEqual(1);
  });

  // ── the executor's conflict-halt retry path ──────────────────────────────────

  test("a lost write race on the result-step append re-runs the pass without a second provider invoke", async () => {
    const inner = openSqliteStore({ path: ":memory:" });
    let losses = 0;
    injectedStore = new Proxy(inner, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "commit") return typeof value === "function" ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          const appends = ((args[0] as { appends?: { events: { metadata?: { stepId?: string } }[] }[] }).appends ?? []).flatMap((a) => a.events);
          if (losses === 0 && appends.some((event) => event.metadata?.stepId === "step:rlm.dispatch.result")) {
            losses += 1;
            throw new ConcurrencyError("run", 0, 1); // the write after invoke returned is lost to a race
          }
          return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      },
    });
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "race" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "conflict-retry" });
    await until(rt, run.runId, "completed");
    const child = await childOf(rt, run.runId);
    // The retried pass finds the intent and no result: it inspects (tied to the invocation, so it completes) and never invokes again.
    await until(rt, child.runId, "completed");
    expect(losses).toBe(1);
    expect(provider.spawns).toBe(1);
    expect((await inspect(rt, run.runId, INV)).status).toBe("completed");
  });


  // ── review pass 2 ──────────────────────────────────────────────────────────

  test("a cancel landing between the admission and the child's start is kept: the start is refused and no child ever exists", async () => {
    const provider = testProvider("test-provider", "complete");
    let cancelled: RlmCancelOutput | undefined;
    let fired = false;
    hookStore(async (events) => {
      const bound = events.find((e) => e.eventType === "rlm.child.started");
      if (!fired && bound) {
        fired = true; // the start's commit is in flight: the cancel commits first, so the start's compare-and-set fails
        cancelled = await cancelCap(rtRef!, bound.streamId.replace("rlm-control/", ""));
      }
    });
    const rt = await open([{ provider, label: "gap" }], idleParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "cancel-gap" });
    await continuation(rt, run.runId, "rlm-probe");
    await seedAdmitted(rt, run.runId);
    await expect(rt.startRlmChild(run.runId, INV)).rejects.toThrow(/cancelled|withdrawn/);
    expect(cancelled).toMatchObject({ status: "cancelled", dispatched: false, providerCancel: "not-dispatched" });
    const inv = (await controlOf(rt, run.runId))!;
    expect(inv.cancel?.settled?.outcome).toBe("not-dispatched");
    expect(inv.started).toBe(false);
    expect((await rt.service.listRuns(alice, { correlationId: `rlm:${run.runId}:${INV}` })).length).toBe(0);
    expect(provider.spawns).toBe(0);
  });

  test("a dispatch intent decided before a cancel request cannot commit after it: cancel and dispatch are ordered on one stream", async () => {
    const store = openSqliteStore({ path: ":memory:" });
    await seedParent(store, "p");
    await run(store, "p", { kind: "Admit", parentCancelledNow: false, facts: facts(INV) });
    await run(store, "p", { kind: "StartChild", invocationId: INV });
    const decidedAt = await readParent(store, "p"); // the child reads the stream here and finds nothing withdrawn
    await run(store, "p", { kind: "RequestCancel", invocationId: INV, reason: "stop" });
    const intent = decide(decidedAt, { kind: "IntendDispatch", invocationId: INV, requestFingerprint: "f", childRunId: `child-${INV}` });
    expect("events" in intent && intent.events.length).toBe(1); // on the stale state the intent looks fine ...
    await expect(commitControl(store, "p", decidedAt, "events" in intent ? intent.events : [])).rejects.toBeInstanceOf(ConcurrencyError); // ... and cannot commit
    const fresh = await run(store, "p", { kind: "IntendDispatch", invocationId: INV, requestFingerprint: "f", childRunId: `child-${INV}` }).catch((error) => error);
    expect(String(fresh)).toMatch(/cancelled before dispatch/); // decided again on the fresh state, it is refused
    expect((await readParent(store, "p")).attempts.get(INV)).toMatchObject({ phase: "started", cancel: { reason: "stop" } });
    store.close?.();
  });

  test("a provider cannot emit reserved rlm.outcome or rlm.dispatch events", async () => {
    const provider = testProvider("test-provider", "complete", { tryReservedEmit: true });
    const rt = await open([{ provider, label: "reserved" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "reserved" });
    await until(rt, run.runId, "completed");
    await inspectUntil(rt, run.runId, INV, "completed");
    expect(provider.reservedEmitErrors.length).toBe(4); // two emits and two steps
    expect(provider.reservedEmitErrors.filter((m) => /step/.test(m)).length).toBe(2);
    expect(provider.reservedEmitErrors.join(" ")).toMatch(/reserved/);
  });

  test("a refusal carrying the brand but an unbounded code is a lost response and its code never reaches the stream", async () => {
    const provider = testProvider("test-provider", "badCodeRefusal");
    const rt = await open([{ provider, label: "bad-code" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "bad-code" });
    await until(rt, run.runId, "completed");
    const child = await childOf(rt, run.runId);
    await continuation(rt, child.runId, "ambiguous-invocation"); // untied view: parked, not failed
    for await (const event of rt.service.events(alice, { runId: child.runId })) expect(JSON.stringify(event.payload)).not.toContain("SECRET");
  });

  test("a real refusal whose code was mutated to a secret is recorded with the fixed code refused", async () => {
    const provider = testProvider("test-provider", "mutatedRefusal");
    const rt = await open([{ provider, label: "mutated" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "mutated" });
    await until(rt, run.runId, "completed");
    const child = await childOf(rt, run.runId);
    expect((await until(rt, child.runId, "failed")).error).toBe("provider refused the invocation (refused)");
    for await (const event of rt.service.events(alice, { runId: child.runId })) expect(JSON.stringify(event.payload)).not.toContain("SECRET");
  });

  test("inspect reports an invocation cancelled before any child existed as cancelled, the same as the attempt scan", async () => {
    const provider = testProvider("test-provider", "complete");
    wrap = hooked(failStarts({ blocked: true }));
    const rt = await open([{ provider, label: "pre-start-inspect" }], idleParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "pre-start-inspect" });
    await continuation(rt, run.runId, "rlm-probe");
    await seedAdmitted(rt, run.runId);
    await cancelCap(rt, run.runId);
    expect((await inspect(rt, run.runId, INV)).status).toBe("cancelled");
    expect(await cancelCap(rt, run.runId)).toMatchObject({ status: "already-terminal" });
    expect(provider.spawns).toBe(0);
  });

  test("a crash between cancelRun and the provider cancel's settlement leaves the provider cancel to be retried", async () => {
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: deferred().promise });
    let crashSettle = true;
    hookStore((events) => {
      if (crashSettle && events.some((e) => e.eventType === "rlm.cancel.settled")) {
        crashSettle = false;
        throw new Error("process died after the provider cancel");
      }
    });
    const rt = await open([{ provider, label: "crash-record" }], reinvokingParent(false));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "crash-record" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    await spawned(provider);
    await cancelSettles(rt, provider, run.runId, "pending");
    expect(crashSettle).toBe(false);
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
  });

  test("a cancel before any child exists does not block a new attempt of the same task", async () => {
    const provider = testProvider("test-provider", "complete");
    const gate = { blocked: true };
    wrap = hooked(failStarts(gate));
    const rt = await open([{ provider, label: "pre-start" }], parentAgent(async (ctx) => {
      await ctx.waitFor("probe", { type: "rlm-probe", condition: { kind: "rlm_probe" }, payload: {} });
      const second = await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx, { invocationId: "inv-2" }));
      return { second } as unknown as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "pre-start-cancel" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    await seedAdmitted(rt, run.runId);
    await cancelCap(rt, run.runId);
    gate.blocked = false;
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
    const done = await until(rt, run.runId, "completed");
    expect((done.output as unknown as { second: RlmInvokeOutput }).second.invocationId).toBe("inv-2");
    await inspectUntil(rt, run.runId, "inv-2", "completed");
    expect(provider.spawns).toBe(1);
  });


  test("a provider that emitted before the response was lost still leaves exactly one outcome", async () => {
    const provider = testProvider("test-provider", "emitThenLost");
    const rt = await open([{ provider, label: "emits" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "emit-lost" });
    await until(rt, run.runId, "completed");
    await inspectUntil(rt, run.runId, INV, "completed");
    const child = await childOf(rt, run.runId);
    let outcomes = 0;
    for await (const event of rt.service.events(alice, { runId: child.runId })) {
      if (event.eventType === "rlm.outcome") outcomes += 1;
      if (event.eventType === "run.step.completed" && (event.payload as { result?: { rlmOutcome?: unknown } } | null)?.result?.rlmOutcome) outcomes += 1;
    }
    expect(outcomes).toBe(1);
    expect((await outcomeOf(rt, child.runId)).evidence).toContain("provider-invoke-threw:Error");
  });

  /** Lines up the first two `rlm.admitted` commits: neither proceeds until both have been decided (or a deadline passes). */
  const admissionBarrier = (): { arrivals: () => number } => {
    let arrivals = 0;
    const both = deferred();
    hookStore(async (events) => {
      if (events.some((e) => e.eventType === "rlm.admitted") && ++arrivals <= 2) {
        if (arrivals === 2) both.resolve();
        await Promise.race([both.promise, Bun.sleep(600)]);
      }
    });
    return { arrivals: () => arrivals };
  };

  test("two concurrent invokes of one task under different invocationIds dispatch exactly one", async () => {
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: deferred().promise });
    const barrier = admissionBarrier();
    const rt = await open([{ provider, label: "atomic" }], parentAgent(async (ctx) => {
      const results = await Promise.allSettled(["inv-a", "inv-b"].map((id) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx, { invocationId: id }))));
      return { results: results.map((r) => (r.status === "fulfilled" ? "ok" : String((r.reason as Error).message))) } as unknown as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "atomic" });
    const done = await until(rt, run.runId, "completed");
    expect(barrier.arrivals()).toBeGreaterThanOrEqual(2); // both decisions reached the commit before either proceeded
    const results = (done.output as unknown as { results: string[] }).results;
    expect(results.filter((r) => r === "ok").length).toBe(1);
    expect(results.filter((r) => /rlm-attempt-refused/.test(r)).length).toBe(1);
    await spawned(provider);
    expect(provider.spawns).toBe(1);
  });

  test("an operator result that contradicts the provider's fresh failed view is refused unless explicitly overridden", async () => {
    for (const override of [false, true]) {
      const provider = testProvider("test-provider", "lostUnknown", { laterStatus: "failed" });
      const rt = await open([{ provider, label: "contradiction" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
      const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: `contradiction-${override}` });
      await until(rt, run.runId, "completed");
      const child = await childOf(rt, run.runId);
      const ambiguous = await continuation(rt, child.runId, "ambiguous-invocation");
      await rt.service.resolveContinuation(alice, { continuationId: ambiguous.id, action: "resume", input: { result: { by: "operator" }, ...(override ? { override: true } : {}) }, idempotencyKey: `contradiction-go-${override}` });
      if (override) {
        const done = await until(rt, child.runId, "completed");
        expect(done.output).toMatchObject({ status: "completed", reconciled: true });
        expect((await outcomeOf(rt, child.runId)).evidence as string[]).toContain("operator override of provider-view:failed");
      } else {
        expect((await until(rt, child.runId, "failed")).error).toMatch(/contradicts the provider.*original resolution/);
        const outcome = await outcomeOf(rt, child.runId);
        expect(outcome).toMatchObject({ status: "failed", reconciled: true });
        expect(outcome.evidence as string[]).toContain("operator result contradicts provider-view:failed");
      }
      expect(provider.spawns).toBe(1);
      await runtime?.close();
      runtime = undefined;
    }
  });

  /** An in-memory stand-in for the store, enough for the agent's reads and compare-and-set appends. */
  const fakeStore = (streams: Record<string, unknown[]>): DurableStore =>
    ({
      readStream: async (id: string) => [...(streams[id] ?? [])],
      commit: async (request: { appends: { streamId: string; expectedVersion: number; events: unknown[] }[] }) => {
        for (const a of request.appends) {
          const current = streams[a.streamId] ?? [];
          if (current.length !== a.expectedVersion) throw new ConcurrencyError(a.streamId, a.expectedVersion, current.length);
          streams[a.streamId] = [...current, ...a.events];
        }
        return { events: [] };
      },
    }) as unknown as DurableStore;

  test("the agent re-reads its own run status as the last step before invoke: a cancel the local signal never saw stops it", async () => {
    const calls: string[] = [];
    let childReads = 0;
    const registry = createRlmRegistry();
    registry.register({ provider: { ...testProvider("test-provider", "complete"), invoke: async () => { calls.push("invoke"); return { runId: "x" }; } } as RlmProvider, label: "last-look" });
    const input = { invocationId: INV, providerId: "test-provider", runId: "parent-run", depth: 1, maxDepth: 2, attempt: 1, task: { purpose: "p", acceptance: [], contextRefs: [], contextDigest: DIGEST }, authority: { tools: [], mode: "read-only" }, budget: { currency: "time", limit: "unknown" } } as unknown as Json;
    const envelope = { tenant: alice.tenant, correlationId: "c", scopeId: "s", cause: "parent-started" };
    const store = fakeStore({
      "run-child-run": [{ eventType: "run.started", metadata: { rlmProtocol: 2 }, ...envelope }],
      "run-parent-run": [{ eventType: "run.started", metadata: {}, ...envelope }],
      [rlmControlStream("parent-run")]: buildControlEvents(envelope, "parent-run", [
        { eventType: "rlm.admitted", metadata: { invocationId: INV, attempt: 1, childRunId: "child-run", taskKey: "t", providerId: "test-provider", requestFingerprint: requestFingerprint(input), principalId: "alice", principalKind: "agent", protocolVersion: 2, depth: 1, admittedAt: "2026-01-01T00:00:00Z", budgetLimit: "unknown" }, payload: { request: input } },
        { eventType: "rlm.child.started", metadata: { invocationId: INV, attempt: 1, childRunId: "child-run" }, payload: {} },
      ], null),
    });
    const service = {
      // The child's own run is cancelled, a fact the local signal never saw (another process cancelled it): only the read right before invoke can stop it.
      getRun: async (_caller: Caller, request: { runId: string }) => { if (request.runId === "child-run") childReads++; return { status: request.runId === "child-run" ? "cancelled" : "running", startedBy: "alice" }; },
    } as unknown as RuntimeService;
    const agent = createRlmAgent({ registry, getService: () => service, getStore: () => store });
    const ctx = { runId: "child-run", actor: alice.actor, tenant: alice.tenant, signal: new AbortController().signal, emit: async () => {}, step: async (_id: string, fn: () => unknown) => fn() } as unknown as RunContext;
    await expect(agent.run(input, ctx)).rejects.toThrow(/this run was cancelled/);
    expect(calls).toEqual([]);
    expect(childReads).toBe(1); // the read right before invoke is the one that stopped it
  });


  test("revocation committed while the child status lookup waits prevents provider entry", async () => {
    const calls: string[] = [];
    let childReads = 0;
    const registry = createRlmRegistry();
    registry.register({ provider: { ...testProvider("test-provider", "complete"), invoke: async () => { calls.push("invoke"); return { runId: "x" }; } } as RlmProvider, label: "last-look" });
    const input = { invocationId: INV, providerId: "test-provider", runId: "parent-run", depth: 1, maxDepth: 2, attempt: 1, task: { purpose: "p", acceptance: [], contextRefs: [], contextDigest: DIGEST }, authority: { tools: [], mode: "read-only" }, budget: { currency: "time", limit: "unknown" } } as unknown as Json;
    const envelope = { tenant: alice.tenant, correlationId: "c", scopeId: "s", cause: "parent-started" };
    const store = fakeStore({
      "run-child-run": [{ eventType: "run.started", metadata: { rlmProtocol: 2 }, ...envelope }],
      "run-parent-run": [{ eventType: "run.started", metadata: {}, ...envelope }],
      [rlmControlStream("parent-run")]: buildControlEvents(envelope, "parent-run", [
        { eventType: "rlm.admitted", metadata: { invocationId: INV, attempt: 1, childRunId: "child-run", taskKey: "t", providerId: "test-provider", requestFingerprint: requestFingerprint(input), principalId: "alice", principalKind: "agent", protocolVersion: 2, depth: 1, admittedAt: "2026-01-01T00:00:00Z", budgetLimit: "unknown" }, payload: { request: input } },
        { eventType: "rlm.child.started", metadata: { invocationId: INV, attempt: 1, childRunId: "child-run" }, payload: {} },
      ], null),
    });
    const service = {
      getRun: async (_caller: Caller, request: { runId: string }) => {
        if (request.runId === "child-run") {
          childReads++;
          await execute(store, "parent-run", { kind: "Revoke", key: INV, reason: "withdrawn while reading child" });
        }
        return { status: "running", startedBy: "alice" };
      },
    } as unknown as RuntimeService;
    const agent = createRlmAgent({ registry, getService: () => service, getStore: () => store });
    const ctx = { runId: "child-run", actor: alice.actor, tenant: alice.tenant, signal: new AbortController().signal, emit: async () => {}, step: async (_id: string, fn: () => unknown) => fn() } as unknown as RunContext;
    await expect(agent.run(input, ctx)).rejects.toThrow(/cancelled before dispatch/);
    expect(calls).toEqual([]);
    expect(childReads).toBe(1);
  });


  // ── CodeRabbit threads on PR #94 ────────────────────────────────────────────

  test("a clean invoke return with a still-running tied view does not close the child: it parks for reconciliation", async () => {
    const provider = testProvider("test-provider", "returnRunning");
    const rt = await open([{ provider, label: "running" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "return-running" });
    await until(rt, run.runId, "completed");
    const child = await childOf(rt, run.runId);
    await continuation(rt, child.runId, "ambiguous-invocation");
    expect((await rt.service.getRun(alice, { runId: child.runId })).status).not.toBe("completed");
    expect(provider.spawns).toBe(1);
  });

  test("a recorded invoke return is not an uninterrupted invocation: a recovered pass never accepts an unnamed terminal view", async () => {
    const inner = openSqliteStore({ path: ":memory:" });
    let losses = 0;
    injectedStore = new Proxy(inner, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "commit") return typeof value === "function" ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          const appends = ((args[0] as { appends?: { events: { metadata?: { stepId?: string } }[] }[] }).appends ?? []).flatMap((a) => a.events);
          if (losses === 0 && appends.some((event) => event.metadata?.stepId === "step:rlm.dispatch.view")) {
            losses += 1;
            throw new ConcurrencyError("run", 0, 1); // interrupted after the result was recorded, before the view was
          }
          return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      },
    });
    const provider = testProvider("test-provider", "untiedTerminal");
    const rt = await open([{ provider, label: "recovered" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "recorded-return" });
    await until(rt, run.runId, "completed");
    const child = await childOf(rt, run.runId);
    await continuation(rt, child.runId, "ambiguous-invocation");
    // The rejected view's evidence is not in the recorded step either.
    for await (const event of rt.service.events(alice, { runId: child.runId })) expect(JSON.stringify(event.payload)).not.toContain("UNTIED-TERMINAL-EVIDENCE");
    expect(losses).toBe(1);
    expect(provider.spawns).toBe(1);
  });

  test("revokeRlmGrant with the reason \"keep\" really writes the revocation", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "keep" }], waitingParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "keep" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    await revokeRlmGrant(rt, alice, run.runId, "inv-keep", "keep");
    expect((await readParent(rt.store, run.runId)).revoked.get("inv-keep")).toBe("keep");
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
  });

  test("a revocation or an invocation id of __proto__ is stored, read back and honoured", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "proto" }], waitingParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "proto" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    await revokeRlmGrant(rt, alice, run.runId, "__proto__", "withdrawn");
    expect((await readParent(rt.store, run.runId)).revoked.get("__proto__")).toBe("withdrawn");
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
  });

  test("a step result that merely looks like an outcome is not read as the invocation's outcome", async () => {
    const provider = testProvider("test-provider", "forgedStep");
    const rt = await open([{ provider, label: "forged" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "forged" });
    await until(rt, run.runId, "completed");
    const child = await childOf(rt, run.runId);
    await continuation(rt, child.runId, "ambiguous-invocation");
    const view = await inspect(rt, run.runId, INV);
    expect(view.evidence).not.toContain("FORGED");
  });

  test("an omitted attempt means 1: it cannot take over a binding that holds another attempt", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "default-attempt" }], parentAgent(async (ctx) => {
      await ctx.invoke(RLM_CAPABILITIES.invoke, { ...(invokeArgs(ctx) as Record<string, Json>), attempt: 2 });
      return (await refusingParent((c) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(c)) as Promise<Json>).run({}, ctx)) as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "default-attempt" });
    const done = await until(rt, run.runId, "completed");
    expect((done.output as unknown as { refusal: string }).refusal).toMatch(/already holds attempt 2/);
  });

  test("two concurrent requests for one invocationId under different attempts: one child, the other refused", async () => {
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: deferred().promise });
    const barrier = admissionBarrier();
    const rt = await open([{ provider, label: "same-id" }], parentAgent(async (ctx) => {
      const results = await Promise.allSettled([1, 2].map((attempt) => ctx.invoke(RLM_CAPABILITIES.invoke, { ...(invokeArgs(ctx) as Record<string, Json>), attempt })));
      return { results: results.map((r) => (r.status === "fulfilled" ? "ok" : String((r.reason as Error).message))) } as unknown as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "same-id" });
    const done = await until(rt, run.runId, "completed");
    expect(barrier.arrivals()).toBeGreaterThanOrEqual(2);
    const results = (done.output as unknown as { results: string[] }).results;
    expect(results.filter((r) => r === "ok").length).toBe(1);
    expect(results.filter((r) => /already holds attempt/.test(r)).length).toBe(1);
  });



  test("a provider's Error.name is never persisted: a fixed class is recorded", async () => {
    const provider = testProvider("test-provider", "secretName");
    const rt = await open([{ provider, label: "secret-name" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "secret-name" });
    await until(rt, run.runId, "completed");
    await inspectUntil(rt, run.runId, INV, "completed");
    const child = await childOf(rt, run.runId);
    for await (const event of rt.service.events(alice, { runId: child.runId })) expect(JSON.stringify(event.payload)).not.toContain("SECRET");
    expect((await outcomeOf(rt, child.runId)).evidence).toContain("provider-invoke-threw:Error");
  });

  test("a view for another invocation is never written into the child's step history", async () => {
    const provider = testProvider("test-provider", "foreignView");
    const rt = await open([{ provider, label: "foreign-view" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "foreign-view" });
    await until(rt, run.runId, "completed");
    const child = await childOf(rt, run.runId);
    const ambiguous = await continuation(rt, child.runId, "ambiguous-invocation");
    await rt.service.resolveContinuation(alice, { continuationId: ambiguous.id, action: "resume", input: { result: { by: "operator" } }, idempotencyKey: "foreign-view-go" });
    await until(rt, child.runId, "completed");
    for await (const event of rt.service.events(alice, { runId: child.runId })) {
      expect(JSON.stringify(event.payload)).not.toContain("FOREIGN-SECRET");
      expect(JSON.stringify(event.payload)).not.toContain('"spent":99');
    }
  });

  test("the cancel error recorded for a failed provider cancel is its class, never its message", async () => {
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: deferred().promise, cancelFailures: 1000 });
    const rt = await open([{ provider, label: "cancel-class" }], waitingParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "cancel-class" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    await spawned(provider);
    const out = await cancelCap(rt, run.runId);
    expect(out).toMatchObject({ providerCancel: "failed", error: "Error" });
    expect(JSON.stringify(await rt.store.readStream(rlmControlStream(run.runId)))).not.toContain("cancel channel lost");
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
  });

  test("a new attempt of a task waits until the cancelled predecessor's provider cancel has settled", async () => {
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: deferred().promise, cancelFailures: 1000 }); // 1000: unreachable until the test says otherwise
    const rt = await open([{ provider, label: "settle-first" }], parentAgent(async (ctx) => {
      await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx));
      await ctx.waitFor("probe", { type: "rlm-probe", condition: { kind: "rlm_probe" }, payload: {} });
      const early = await refusingParent((c) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(c, { invocationId: "inv-2" })) as Promise<Json>).run({}, ctx);
      await ctx.waitFor("probe-2", { type: "rlm-probe", condition: { kind: "rlm_probe_2" }, payload: {} });
      const later = (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx, { invocationId: "inv-2" }))) as unknown as RlmInvokeOutput;
      return { early, later } as unknown as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "settle-first" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    await spawned(provider);
    expect(await cancelCap(rt, run.runId)).toMatchObject({ providerCancel: "failed" }); // the child is cancelled; the provider may still be running
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
    const probe2 = await continuation(rt, run.runId, "rlm-probe");
    (provider as { cancel: RlmProvider["cancel"] }).cancel = async () => {}; // the provider is reachable again
    expect(await cancelCap(rt, run.runId)).toMatchObject({ providerCancel: "cancelled" });
    await rt.service.resolveContinuation(alice, { continuationId: probe2.id, action: "resume", input: {}, idempotencyKey: "probe2-go" });
    const done = await until(rt, run.runId, "completed");
    expect((done.output as unknown as { early: { refusal: string } }).early.refusal).toMatch(/rlm-attempt-refused.*unresolved/);
    expect((done.output as unknown as { later: RlmInvokeOutput }).later.invocationId).toBe("inv-2");
  });

  test("the aggregate lets a later settlement replace an earlier failed one, and the first admission of an id is the only one", async () => {
    const store = openSqliteStore({ path: ":memory:" });
    await seedParent(store, "p");
    await run(store, "p", { kind: "Admit", parentCancelledNow: false, facts: facts(INV) });
    await run(store, "p", { kind: "StartChild", invocationId: INV });
    await run(store, "p", { kind: "IntendDispatch", invocationId: INV, requestFingerprint: "f", childRunId: `child-${INV}` });
    await run(store, "p", { kind: "RequestCancel", invocationId: INV, reason: "stop" });
    await run(store, "p", { kind: "SettleCancel", invocationId: INV, outcome: "failed", errorClass: "Error" });
    expect((await readParent(store, "p")).attempts.get(INV)!.cancel!.settled!.outcome).toBe("failed");
    await run(store, "p", { kind: "SettleCancel", invocationId: INV, outcome: "cancelled" });
    const state = await readParent(store, "p");
    expect(state.attempts.get(INV)).toMatchObject({ attempt: 1, childRunId: `child-${INV}`, phase: "dispatching", cancel: { settled: { outcome: "cancelled" } } });
    // a second admission of the same id for a different request is refused, and never replaces the first
    const again = await execute(store, "p", { kind: "Admit", parentCancelledNow: false, facts: facts(INV, { requestFingerprint: "other" }) });
    expect(again.ok).toBe(false);
    expect(foldParent(await store.readStream(rlmControlStream("p"))).revoked.size).toBe(0);
    store.close?.();
  });

  test("a foreign run that shares the correlation id is never taken for the pending child", async () => {
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: deferred().promise });
    wrap = hooked({
      startRun: (original) => async (caller: never, request: never) => {
        if ((request as { agent: string }).agent === RLM_AGENT_ID) {
          // Someone in the same tenant starts an unrelated run under the child's correlation id first (listRuns is oldest first).
          await rtRef!.service.startRun(alice, { agent: "agent.other", input: {}, correlationId: (request as { correlationId: string }).correlationId, idempotencyKey: "foreign-run" });
        }
        return original(caller, request);
      },
    });
    extraAgents = [{ id: "agent.other", version: "1.0.0", run: async () => ({ other: true }) }];
    const rt = await open([{ provider, label: "hijack" }], reinvokingParent(false));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "hijack" });
    await continuation(rt, run.runId, "rlm-probe");
    await spawned(provider);
    await Bun.sleep(100);
    expect((await inspect(rt, run.runId, INV)).status).toBe("running"); // the real child, not the foreign completed run
    expect(await cancelCap(rt, run.runId)).toMatchObject({ status: "cancelled", dispatched: true });
    expect(provider.cancels).toBeGreaterThanOrEqual(1);
  });



  // ── delta-5 (Sol, f867337): one boundary for RLM admission ────────────────────

  const idleParent = () => parentAgent(async (ctx) => { await ctx.waitFor("probe", { type: "rlm-probe", condition: { kind: "rlm_probe" }, payload: {} }); return {}; });

  test("a direct start of agent.rlm is refused: a child exists only for an admitted invocation (H1)", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "direct" }], idleParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "direct-parent" });
    await continuation(rt, run.runId, "rlm-probe");
    await expect(rt.service.startRun(alice, { agent: RLM_AGENT_ID, input: childInputFor(run.runId), idempotencyKey: "direct-1" })).rejects.toThrow();
    await expect(rt.service.startRun(alice, { agent: RLM_AGENT_ID, input: childInputFor(run.runId), idempotencyKey: "direct-2" })).rejects.toThrow();
    await Bun.sleep(150);
    expect(provider.spawns).toBe(0);
  });

  test("a parent cancelled after the intent but before invoke still stops the dispatch (H2)", async () => {
    const provider = testProvider("test-provider", "complete");
    let fired = false;
    hookStore(async (events) => {
      const intent = events.find((e) => e.eventType === "run.step.completed" && e.metadata.stepId === "step:rlm.dispatch.intent");
      if (!fired && intent) {
        fired = true; // between the intent's commit and the call: ordered AFTER the intent, but before the fold-read right before invoke
        const parent = /^rlm:([^:]+):/.exec(intent.correlationId)![1]!;
        await rtRef!.service.cancelRun(alice, { runId: parent, reason: "late parent cancel", idempotencyKey: "late-parent-cancel" });
      }
    });
    const rt = await open([{ provider, label: "parent-cancel" }], waitingParent());
    await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "parent-cancel-race" });
    await Bun.sleep(500);
    expect(fired).toBe(true);
    expect(provider.spawns).toBe(0);
  });

  test("a retry is not admitted while the predecessor's provider cancel is still in flight (H3)", async () => {
    const cancelGate = deferred();
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: deferred().promise, cancelGate: cancelGate.promise });
    const rt = await open([{ provider, label: "settling" }], parentAgent(async (ctx) => {
      await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx));
      await ctx.waitFor("probe", { type: "rlm-probe", condition: { kind: "rlm_probe" }, payload: {} });
      const early = await refusingParent((c) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(c, { invocationId: "inv-2" })) as Promise<Json>).run({}, ctx);
      return { early } as unknown as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "settling" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    await spawned(provider);
    const cancelling = cancelCap(rt, run.runId); // the child is cancelled, provider.cancel is blocked
    const child = await childOf(rt, run.runId);
    await until(rt, child.runId, "cancelled");
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
    const done = await until(rt, run.runId, "completed");
    expect((done.output as unknown as { early: { refusal: string } }).early.refusal).toMatch(/rlm-attempt-refused.*unresolved/);
    cancelGate.resolve();
    await cancelling;
  });

  test("reusing an invocationId and attempt for a different request is refused (H5)", async () => {
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: deferred().promise });
    const rt = await open([{ provider, label: "fingerprint" }], parentAgent(async (ctx) => {
      await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx));
      const other = invokeArgs(ctx) as unknown as { task: { purpose: string } };
      const changed = { ...(other as unknown as Record<string, Json>), task: { ...other.task, purpose: "a different job" } } as Json;
      return (await refusingParent(() => ctx.invoke(RLM_CAPABILITIES.invoke, changed) as Promise<Json>).run({}, ctx)) as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "fingerprint" });
    const done = await until(rt, run.runId, "completed");
    expect((done.output as unknown as { refusal: string | null }).refusal).toMatch(/rlm-invocation-ambiguous/);
  });

  test("an ordinary state snapshot on the parent cannot erase a revocation (H6)", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "snapshot" }], parentAgent(async (ctx) => {
      await ctx.waitFor("probe", { type: "rlm-probe", condition: { kind: "rlm_probe" }, payload: {} });
      return (await refusingParent((c) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(c)) as Promise<Json>).run({}, ctx)) as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "snapshot" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    await revokeRlmGrant(rt, alice, run.runId, INV, "withdrawn");
    await rt.service.updateState(alice, { runId: run.runId, update: { snapshot: {} }, idempotencyKey: "wipe" });
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
    const done = await until(rt, run.runId, "completed");
    expect((done.output as unknown as { refusal: string }).refusal).toMatch(/rlm-authority-exceeds-parent/);
    expect(provider.spawns).toBe(0);
  });

  test("two parents may use the same invocationId: the child-start key is scoped to the parent (M7)", async () => {
    const provider = testProvider("test-provider", "complete"); // one run executes at a time: a gated first child would starve the second
    const rt = await open([{ provider, label: "two-parents" }], parentAgent(async (ctx) => ({ inv: await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx)) })));
    const a = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "two-a" });
    const b = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "two-b" });
    expect((await until(rt, a.runId, "completed")).status).toBe("completed");
    expect((await until(rt, b.runId, "completed")).status).toBe("completed");
    await spawned(provider, 2);
  });

  test("a terminal view accepted in the fresh pass is not reopened by a replay after a crash before the outcome is recorded (M8)", async () => {
    const inner = openSqliteStore({ path: ":memory:" });
    let losses = 0;
    injectedStore = new Proxy(inner, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "commit") return typeof value === "function" ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          const appends = ((args[0] as { appends?: { events: { metadata?: { stepId?: string } }[] }[] }).appends ?? []).flatMap((a) => a.events);
          if (losses === 0 && appends.some((event) => event.metadata?.stepId === "step:rlm.outcome")) {
            losses += 1;
            throw new ConcurrencyError("run", 0, 1); // the pass dies after the view step, before the outcome is recorded
          }
          return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      },
    });
    const provider = testProvider("test-provider", "untiedTerminal");
    const rt = await open([{ provider, label: "accepted" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "accepted" });
    await until(rt, run.runId, "completed");
    const child = await childOf(rt, run.runId);
    expect((await until(rt, child.runId, "completed")).output).toMatchObject({ status: "completed" });
    expect(losses).toBe(1);
    expect(provider.spawns).toBe(1);
    expect(await rt.service.listContinuations(alice, { runId: child.runId, status: "OPEN" })).toEqual([]);
  });

  test("an Error.name accessor is read once: a getter cannot pass the allowlist and then store other text (M9)", async () => {
    const provider = testProvider("test-provider", "getterName");
    const rt = await open([{ provider, label: "getter" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "getter" });
    await until(rt, run.runId, "completed");
    await inspectUntil(rt, run.runId, INV, "completed");
    const child = await childOf(rt, run.runId);
    for await (const event of rt.service.events(alice, { runId: child.runId })) expect(JSON.stringify(event.payload)).not.toContain("GETTER-SECRET");
  });

  test("a second invocation of the same task cannot dodge attempt exclusion by declaring another contextDigest (M10)", async () => {
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: deferred().promise });
    const rt = await open([{ provider, label: "digest" }], parentAgent(async (ctx) => {
      await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx));
      const base = invokeArgs(ctx, { invocationId: "inv-2" }) as unknown as { task: Record<string, Json> };
      const dodge = { ...(base as unknown as Record<string, Json>), task: { ...base.task, contextDigest: `sha256:${"c".repeat(64)}` } } as Json;
      return (await refusingParent(() => ctx.invoke(RLM_CAPABILITIES.invoke, dodge) as Promise<Json>).run({}, ctx)) as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "digest" });
    const done = await until(rt, run.runId, "completed");
    expect((done.output as unknown as { refusal: string | null }).refusal).toMatch(/rlm-attempt-refused/);
  });

  test("a provider cannot forge an outcome through the context's prototype (M11)", async () => {
    const provider = testProvider("test-provider", "protoEmit");
    const rt = await open([{ provider, label: "proto-emit" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "proto-emit" });
    await until(rt, run.runId, "completed");
    const child = await childOf(rt, run.runId);
    await continuation(rt, child.runId, "ambiguous-invocation");
    expect((await inspect(rt, run.runId, INV)).evidence).not.toContain("PROTO-FORGED");
  });

  test("a child with no recorded protocol marker (a pre-change history, even run.started alone) never invokes: it goes to reconciliation (H4)", async () => {
    injectedStore = openSqliteStore({ path: ":memory:" });
    const provider = testProvider("test-provider", "complete");
    let rt = await open([{ provider, label: "legacy-silent" }], idleParent());
    const parent = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "legacy-parent" });
    await continuation(rt, parent.runId, "rlm-probe");
    await rt.close();
    runtime = undefined;
    const store = injectedStore as unknown as { readStream: (id: string) => Promise<{ scopeId: string }[]>; commit: (c: unknown) => Promise<unknown> };
    const scopeId = (await store.readStream(`run-${parent.runId}`))[0]!.scopeId;
    const legacyId = "legacy-child-silent";
    await store.commit({
      appends: [{
        streamId: `run-${legacyId}`,
        expectedVersion: 0,
        events: [{ eventId: "legacy-started", eventType: "run.started", schemaVersion: 1, occurredAt: new Date().toISOString(), tenant: alice.tenant, correlationId: `rlm:${parent.runId}:${INV}`, causationId: null, runId: legacyId, scopeId, payload: { input: childInputFor(parent.runId) }, metadata: { agent: RLM_AGENT_ID, agentVersion: "1.0.0", startedBy: "alice", startedByKind: "user" } }],
      }],
      records: [{ collection: "runs", id: legacyId, expectedVersion: 0, value: { tenant: alice.tenant, agent: RLM_AGENT_ID, correlationId: `rlm:${parent.runId}:${INV}`, startedBy: "alice", scopeId } }],
      outbox: [{ id: `run.execute:${legacyId}`, topic: "run.execute", payload: { runId: legacyId } }],
    });
    rt = await open([{ provider, label: "legacy-silent" }], idleParent());
    await Bun.sleep(800);
    expect(provider.spawns).toBe(0);
    await continuation(rt, legacyId, "ambiguous-invocation"); // it entered reconciliation: errors are not swallowed
  });


  // ── CodeRabbit threads on the control-stream head ────────────────────────────

  test("the aggregate keeps identifiers and flags after payload erasure, and an empty invocation id is a valid key", () => {
    const stored = (eventType: string, payload: unknown, metadata: Record<string, unknown>) => ({ eventType, payload, metadata, occurredAt: "t", eventId: `${eventType}-${Math.random()}` }) as unknown as import("@godspeedai/cognate-events").StoredEvent;
    const state = foldParent([
      stored("rlm.admitted", null, { invocationId: INV, attempt: 2, childRunId: "c1", taskKey: "task-1", providerId: "p", requestFingerprint: "fp", principalId: "alice", principalKind: "agent", protocolVersion: 2 }),
      stored("rlm.child.started", null, { invocationId: INV, childRunId: "c1" }),
      stored("rlm.dispatch.intended", null, { invocationId: INV }),
      stored("rlm.revoked", null, { key: "inv-x" }),
      stored("rlm.admitted", null, { invocationId: "", attempt: 1, childRunId: "c2", taskKey: "task-2", providerId: "p", requestFingerprint: "fp2" }),
    ]);
    // Routing and exclusion facts are metadata: erasing every payload changes nothing the aggregate decides on.
    expect(state.attempts.get(INV)).toMatchObject({ attempt: 2, childRunId: "c1", taskKey: "task-1", providerId: "p", requestFingerprint: "fp", phase: "dispatching" });
    expect(state.revoked.get("inv-x")).toBe("revoked");
    expect(state.attempts.has("")).toBe(true);
  });

  test("an empty invocationId is refused up front", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "empty-id" }], parentAgent(async (ctx) => (await refusingParent((c) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(c, { invocationId: "" })) as Promise<Json>).run({}, ctx)) as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "empty-id" });
    expect(((await until(rt, run.runId, "completed")).output as unknown as { refusal: string }).refusal).toMatch(/non-empty/);
    expect(provider.spawns).toBe(0);
  });

  test("control events chain their causation: each is caused by the one before it", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "causation" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "causation" });
    await until(rt, run.runId, "completed");
    await inspectUntil(rt, run.runId, INV, "completed");
    const events = await rt.store.readStream(rlmControlStream(run.runId));
    expect(events.length).toBeGreaterThanOrEqual(4);
    // the first control event is caused by the parent's own run.started; each later one by the one before it
    const parentStarted = (await rt.store.readStream(`run-${run.runId}`))[0]!;
    expect(events[0]!.causationId).toBe(parentStarted.eventId);
    for (let i = 1; i < events.length; i++) expect(events[i]!.causationId).toBe(events[i - 1]!.eventId);
  });

  test("Q51 cutover (semantic change): pre-change pending snapshot bindings are not recorded attempts — inspect refuses typed, whatever they say about cancellation", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "legacy-cancelled" }], idleParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "legacy-cancelled" });
    legacyParents.add(run.runId);
    await continuation(rt, run.runId, "rlm-probe");
    const base = { runId: "", providerId: "test-provider", parentRunId: run.runId, depth: 1, contextDigest: DIGEST, admittedAt: "t", budgetLimit: "unknown", state: "pending-start" };
    const invocations = { "old-live": { ...base, invocationId: "old-live" }, "old-cancelled": { ...base, invocationId: "old-cancelled", cancellation: { requestedAt: "t", reason: "stop", dispatched: false, providerCancel: "not-dispatched" } } };
    await rt.service.updateState(alice, { runId: run.runId, update: { snapshot: { rlm: { invocations } } as unknown as Json }, idempotencyKey: "old-bindings" });
    for (const id of ["old-live", "old-cancelled"]) {
      await expect(inspect(rt, run.runId, id)).rejects.toThrow(/not recorded on run/);
    }
    expect((await rt.store.readStream(rlmControlStream(run.runId))).map((e) => e.eventType)).not.toContain("rlm.legacy.imported");
  });

  test("Q51 cutover (semantic change): a pre-change snapshot attempt is never driven or imported: cancelling it touches no provider, whatever its binding names", async () => {
    const provider = testProvider("test-provider", "complete");
    extraAgents = [{ id: "agent.other", version: "1.0.0", run: async (_i, ctx) => { await ctx.waitFor("w", { type: "t", condition: { kind: "k" }, payload: {} }); return {}; } }];
    const rt = await open([{ provider, label: "ghost" }], idleParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "ghost" });
    legacyParents.add(run.runId);
    await continuation(rt, run.runId, "rlm-probe");
    const kid = await rt.service.startRun(alice, { agent: "agent.other", input: {}, idempotencyKey: "ghost-kid" });
    const old = { invocationId: INV, runId: kid.runId, providerId: "test-provider", parentRunId: run.runId, depth: 1, contextDigest: DIGEST, admittedAt: "t", budgetLimit: "unknown", state: "started" };
    await rt.service.updateState(alice, { runId: run.runId, update: { snapshot: { rlm: { invocations: { [INV]: old } } } as unknown as Json }, idempotencyKey: "ghost-binding" });
    await expect(cancelCap(rt, run.runId)).rejects.toThrow(/not recorded on run/);
    expect(provider.cancels).toBe(0);
    expect((await readParent(rt.store, run.runId)).attempts.get(INV)).toBeUndefined();
    expect((await rt.service.getRun(alice, { runId: kid.runId })).status).not.toBe("cancelled"); // an unrelated run is not touched through a planted binding
  });

  test("a revocation after the intent that stops the dispatch is positive evidence: a new attempt of the task is admitted", async () => {
    const provider = testProvider("test-provider", "complete");
    let fired = false;
    hookStore(async (events) => {
      const intent = events.find((e) => e.eventType === "run.step.completed" && e.metadata.stepId === "step:rlm.dispatch.intent");
      if (!fired && intent) {
        fired = true; // between the intent's commit and the call: ordered AFTER the intent, but before the fold-read right before invoke
        const parent = /^rlm:([^:]+):/.exec(intent.correlationId)![1]!;
        await revokeRlmGrant(rtRef!, alice, parent, INV, "only this invocation");
      }
    });
    const rt = await open([{ provider, label: "aborted" }], parentAgent(async (ctx) => {
      await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx));
      await ctx.waitFor("probe", { type: "rlm-probe", condition: { kind: "rlm_probe" }, payload: {} });
      return (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx, { invocationId: "inv-2" }))) as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "aborted" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    const child = await childOf(rt, run.runId);
    await stopped(rt, child.runId);
    expect(fired).toBe(true);
    expect((await controlOf(rt, run.runId))).toMatchObject({ dispatchIntended: true, neverInvoked: true });
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
    expect((await until(rt, run.runId, "completed")).output).toMatchObject({ invocationId: "inv-2" });
  });

  test("a late failed settlement never replaces a confirmed cancellation", async () => {
    const store = openSqliteStore({ path: ":memory:" });
    await seedParent(store, "p");
    await run(store, "p", { kind: "Admit", parentCancelledNow: false, facts: facts(INV) });
    await run(store, "p", { kind: "StartChild", invocationId: INV });
    await run(store, "p", { kind: "IntendDispatch", invocationId: INV, requestFingerprint: "f", childRunId: `child-${INV}` });
    await run(store, "p", { kind: "RequestCancel", invocationId: INV, reason: "stop" });
    await run(store, "p", { kind: "SettleCancel", invocationId: INV, outcome: "cancelled" });
    await run(store, "p", { kind: "SettleCancel", invocationId: INV, outcome: "failed", errorClass: "Error" });
    expect((await readParent(store, "p")).attempts.get(INV)!.cancel!.settled!.outcome).toBe("cancelled");
    store.close?.();
  });

  test("a failed acceptance write leaves the attempt unreleased until a cancel settles it (no recorded outcome is mistaken for release)", async () => {
    const provider = testProvider("test-provider", "complete");
    let failed = false;
    hookStore((events) => {
      if (!failed && events.some((e) => e.eventType === "rlm.outcome.accepted")) {
        failed = true;
        throw new Error("acceptance write lost");
      }
    });
    const rt = await open([{ provider, label: "accept-fails" }], parentAgent(async (ctx) => {
      await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx));
      await ctx.waitFor("probe", { type: "rlm-probe", condition: { kind: "rlm_probe" }, payload: {} });
      const early = await refusingParent((c) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(c, { invocationId: "inv-2" })) as Promise<Json>).run({}, ctx);
      await ctx.waitFor("probe-2", { type: "rlm-probe", condition: { kind: "rlm_probe_2" }, payload: {} });
      return { early, later: (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx, { invocationId: "inv-2" }))) as Json } as unknown as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "accept-fails" });
    const probe = await continuation(rt, run.runId, "rlm-probe");
    const child = await childOf(rt, run.runId);
    await until(rt, child.runId, "failed");
    expect(failed).toBe(true);
    await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: "probe-go" });
    const probe2 = await continuation(rt, run.runId, "rlm-probe");
    expect(await cancelCap(rt, run.runId)).toMatchObject({ status: "cancelled" }); // the retry settles it from facts
    await rt.service.resolveContinuation(alice, { continuationId: probe2.id, action: "resume", input: {}, idempotencyKey: "probe2-go" });
    const out = (await until(rt, run.runId, "completed")).output as unknown as { early: { refusal: string }; later: { invocationId: string } };
    expect(out.early.refusal).toMatch(/rlm-attempt-refused.*unresolved/);
    expect(out.later.invocationId).toBe("inv-2");
  });

  for (const stops of [true, false]) {
    test(`an empty reconciliation while the provider still runs ${stops ? "stops the provider and finishes the attempt" : "stays unresolved when the provider cannot be stopped"}`, async () => {
      const provider = testProvider("test-provider", "lostRunning", stops ? {} : { cancelFailures: 1000 }); // 1000: the provider stays unreachable
      const rt = await open([{ provider, label: `empty-${stops}` }], parentAgent(async (ctx) => {
        await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx));
        await ctx.waitFor("probe", { type: "rlm-probe", condition: { kind: "rlm_probe" }, payload: {} });
        return (await refusingParent((c) => ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(c, { invocationId: "inv-2" })) as Promise<Json>).run({}, ctx)) as Json;
      }));
      const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: `empty-${stops}` });
      const probe = await continuation(rt, run.runId, "rlm-probe");
      const child = await childOf(rt, run.runId);
      const ambiguous = await continuation(rt, child.runId, "ambiguous-invocation");
      await rt.service.resolveContinuation(alice, { continuationId: ambiguous.id, action: "resume", input: {}, idempotencyKey: `empty-go-${stops}` });
      await until(rt, child.runId, "failed");
      await cancelSettled(rt, run.runId, stops ? "cancelled" : "failed"); // the settlement is durable before the parent asks for a successor
      expect(provider.cancels).toBeGreaterThanOrEqual(1); // delivered from state by whichever worker saw the request first
      expect(JSON.stringify((await rt.store.readStream(`run-${child.runId}`)).map((e) => e.payload))).toContain("provider-view:running"); // reconciliation saw the tied running view
      await rt.service.resolveContinuation(alice, { continuationId: probe.id, action: "resume", input: {}, idempotencyKey: `probe-${stops}` });
      const refusal = ((await until(rt, run.runId, "completed")).output as unknown as { refusal?: string | null; invocationId?: string });
      if (stops) expect(refusal.refusal ?? null).toBeNull();
      else expect(refusal.refusal).toMatch(/rlm-attempt-refused.*unresolved/);
    });
  }

  test("the runtime starts an admitted child as the admitted principal; no public route starts one", async () => {
    const provider = testProvider("test-provider", "complete", { gateBeforeOutcome: deferred().promise });
    const rt = await open([{ provider, label: "principal" }], waitingParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "principal" });
    await continuation(rt, run.runId, "rlm-probe");
    const child = await childOf(rt, run.runId);
    const first = (await rt.store.readStream(`run-${child.runId}`))[0]!;
    expect(first.metadata).toMatchObject({ startedBy: "alice", startedByKind: "agent", rlmProtocol: 2 });
    expect(first.correlationId).toBe(`rlm:${run.runId}:${INV}`);
    for (const who of [alice.actor, { id: "mallory", kind: "user" as const }, { id: "alice", kind: "agent" as const }]) {
      await expect(rt.service.startRun({ actor: who, tenant: alice.tenant }, { agent: RLM_AGENT_ID, input: childInputFor(run.runId), idempotencyKey: `pub-${who.id}-${who.kind}`, correlationId: "elsewhere" })).rejects.toThrow(/only by the runtime/);
    }
  });

  test("a start that loses a compare-and-set to an unrelated control event is decided again and still starts", async () => {
    const provider = testProvider("test-provider", "complete");
    let raced = false;
    hookStore(async (events) => {
      const started = events.find((e) => e.eventType === "rlm.child.started");
      if (!raced && started) {
        raced = true;
        await revokeRlmGrant(rtRef!, alice, started.streamId.replace("rlm-control/", ""), "someone-else", "unrelated");
      }
    });
    const rt = await open([{ provider, label: "retry-start" }], parentAgent(async (ctx) => {
      return (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "retry-start" });
    await until(rt, run.runId, "completed");
    await inspectUntil(rt, run.runId, INV, "completed");
    expect(raced).toBe(true);
    expect(provider.spawns).toBe(1);
  });

  test("a cancel of a parent whose control stream is empty cannot slip past an admission that commits first", async () => {
    const provider = testProvider("test-provider", "complete");
    let raced = false;
    let parentId = "";
    hookStore(async (events) => {
      if (!raced && parentId && events.some((e) => e.eventType === "run.cancelled")) {
        raced = true;
        await execute(rtRef!.store, parentId, { kind: "Admit", parentCancelledNow: false, facts: facts("x") });
      }
    });
    const rt = await open([{ provider, label: "empty-guard" }], idleParent());
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "empty-guard" });
    parentId = run.runId;
    await continuation(rt, run.runId, "rlm-probe");
    await rt.service.cancelRun(alice, { runId: run.runId, reason: "stop", idempotencyKey: "cancel-empty-guard" });
    expect(raced).toBe(true);
    expect((await readParent(rt.store, run.runId)).parentCancelled).toBe("stop"); // the cancel decided again and recorded itself
  });

  // ── reconciliation ──────────────────────────────────────────────────────────

  test("a reconciled invocation says so in the child's output and ignores a foreign view's spend and evidence", async () => {
    const provider = testProvider("test-provider", "lostUntied");
    const rt = await open([{ provider, label: "foreign" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "foreign" });
    await until(rt, run.runId, "completed");
    const child = await childOf(rt, run.runId);
    const ambiguous = await continuation(rt, child.runId, "ambiguous-invocation");
    await rt.service.resolveContinuation(alice, { continuationId: ambiguous.id, action: "resume", input: { result: { by: "operator" } }, idempotencyKey: "foreign-go" });
    const done = await until(rt, child.runId, "completed");
    expect(done.output).toMatchObject({ status: "completed", reconciled: true });
    const outcome = await outcomeOf(rt, child.runId);
    expect(outcome.evidence).toEqual(["foreign view ignored", "provider-invoke-threw:Error"]);
    expect(outcome.payment).toMatchObject({ spent: "unknown" });
    expect(outcome.resultRef).toBeNull();
  });

  test("reconciliation asks the provider again and records what it says now", async () => {
    const provider = testProvider("test-provider", "lostUnknown", { laterStatus: "completed" });
    const rt = await open([{ provider, label: "fresh" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "fresh-view" });
    await until(rt, run.runId, "completed");
    const child = await childOf(rt, run.runId);
    const ambiguous = await continuation(rt, child.runId, "ambiguous-invocation");
    expect(provider.inspects).toBe(1);
    await rt.service.resolveContinuation(alice, { continuationId: ambiguous.id, action: "resume", input: { result: { by: "operator" } }, idempotencyKey: "fresh-go" });
    await until(rt, child.runId, "completed");
    expect(provider.inspects).toBe(2);
    const outcome = await outcomeOf(rt, child.runId);
    expect(outcome.evidence as string[]).toContain("provider-view:completed");
    expect(outcome.payment).toMatchObject({ spent: 3 });
    expect(provider.spawns).toBe(1);
  });

  test("a resume that states no outcome is refused: the invocation closes failed, reconciled, with the refusal recorded", async () => {
    const provider = testProvider("test-provider", "lostUnknown");
    const rt = await open([{ provider, label: "silent" }], parentAgent(async (ctx) => (await ctx.invoke(RLM_CAPABILITIES.invoke, invokeArgs(ctx))) as unknown as Json));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "silent" });
    await until(rt, run.runId, "completed");
    const child = await childOf(rt, run.runId);
    const ambiguous = await continuation(rt, child.runId, "ambiguous-invocation");
    await rt.service.resolveContinuation(alice, { continuationId: ambiguous.id, action: "resume", input: {}, idempotencyKey: "silent-go" });
    expect((await until(rt, child.runId, "failed")).error).toMatch(/explicit result or failure/);
    const view = await inspect(rt, run.runId, INV);
    expect(view).toMatchObject({ status: "failed", reconciled: true });
    expect(view.evidence).toContain("reconciliation stated no outcome");
    expect(provider.spawns).toBe(1);
  });

  test("an attempt that is not a positive integer is refused with no child and no dispatch", async () => {
    const provider = testProvider("test-provider", "complete");
    const rt = await open([{ provider, label: "attempt" }], parentAgent(async (ctx) => {
      const refusals: string[] = [];
      for (const [i, attempt] of [0, -1, 1.5, "2", null].entries()) {
        const out = (await refusingParent((c) => ctx.invoke(RLM_CAPABILITIES.invoke, { ...(invokeArgs(c, { invocationId: `inv-bad-${i}` }) as Record<string, Json>), attempt: attempt as Json }) as Promise<Json>).run({}, ctx)) as { refusal: string };
        refusals.push(out.refusal);
      }
      return { refusals } as unknown as Json;
    }));
    const run = await rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: "bad-attempts" });
    const done = await until(rt, run.runId, "completed");
    for (const refusal of (done.output as unknown as { refusals: string[] }).refusals) expect(refusal).toMatch(/rlm-attempt-refused.*positive integer/);
    expect(provider.spawns).toBe(0);
    expect((await rt.service.listRuns(alice, { correlationId: `rlm:${run.runId}:inv-bad-0` })).length).toBe(0);
  });
});

function invokeAtRun(runId: string): Json {
  return {
    invocationId: INV,
    providerId: "test-provider",
    parent: { runId, assignmentId: null, attempt: 0, depth: 0, maxDepth: 2, authorityTools: ["read"] },
    task: { purpose: "p", acceptance: [], contextRefs: [], contextDigest: DIGEST },
    authority: { tools: ["read"], mode: "read-only" },
    budget: { currency: "time", limit: "unknown" },
  } as unknown as Json;
}
