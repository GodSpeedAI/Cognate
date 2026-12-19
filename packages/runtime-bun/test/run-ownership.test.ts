// Two-process run-write ownership journeys (docs/contracts/run-write-ownership.md). Two
// runtimes against one store (PostgreSQL and SQLite for the journey that must hold on both): a worker whose lease expires is fenced at its next
// write; the recovering worker never re-performs the interrupted external effect under
// `ambiguousSteps: "wait"`, records the ambiguity and completes only from an explicit
// reconciliation; the default `reexecute` mode preserves the historical single-process
// restart behavior. These fail, never skip, without the development database.
import { expect, test } from "bun:test";
import { openPostgresStore } from "@godspeedai/cognate-store-postgres";
import type { AgentDefinition, RuntimeService } from "@godspeedai/cognate-runtime-api";
import { RunOwnershipHeldError, type DurableStore, type Json } from "@godspeedai/cognate-events";
import { openSqliteStore } from "@godspeedai/cognate-store-sqlite";
import { createMemoryStore } from "@godspeedai/cognate-store-memory";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "../src/index.ts";

const url = process.env.COGNATE_TEST_POSTGRES_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/postgres";

{
  try {
    const probe = await openPostgresStore({ url, schema: `cognate_probe_${Date.now()}`, pollMs: 0 });
    await probe.dropSchema();
    await probe.close();
  } catch (cause) {
    throw new Error(`run-ownership journeys need PostgreSQL (just db-up); ${url} unreachable`, { cause });
  }
}

const caller = { actor: { id: "alice", kind: "user" as const }, tenant: "tenant-a" };
const allow = {
  policy: { authorize: () => ({ allow: true, policyId: "p", reason: "ok" }) },
  actions: { authorize: () => ({ allow: true, reason: "ok" }) },
};

/** Shared handler state: both runtimes mount the same component definition, so the counter and
 * the gate are shared across the two "processes" of the journey. `release` interrupts the
 * handler abort-style; `finish` lets it complete normally. */
interface Gate {
  /** Resolves only when the handler actually starts its blocked stretch (a true deferred —
   * initializing an already-resolved promise would let `await gate.started` race past the run). */
  started: Promise<void>;
  start(): void;
  finishers: (() => void)[];
  aborters: (() => void)[];
}
function makeGate(): Gate {
  let start!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  return { started, start: () => start(), finishers: [], aborters: [] };
}
function blockedTool(gate: Gate) {
  let calls = 0;
  const component = {
    id: "blocked-provider",
    provides: [{ id: "tool.blocked", version: "1.0.0" }],
    activate: (fiber: { provide: (contract: { id: string; version: string }, handler: (input: unknown, ctx: { signal: AbortSignal }) => Promise<unknown>) => void }) => {
      fiber.provide({ id: "tool.blocked", version: "1.0.0" }, async (input, ctx) => {
        calls += 1;
        await (ctx as { progress?: (payload: unknown) => Promise<void> }).progress?.({ started: true });
        gate.start();
        await new Promise<unknown>((resolve, reject) => {
          const abort = () => reject((ctx.signal as AbortSignal & { reason?: Error }).reason ?? new DOMException("aborted", "AbortError"));
          if (ctx.signal.aborted) abort();
          else ctx.signal.addEventListener("abort", abort, { once: true });
          gate.finishers.push(() => resolve(undefined));
          gate.aborters.push(() => abort());
        });
        return { done: true, input };
      });
    },
  };
  return { component, count: () => calls };
}

const workerAgent: AgentDefinition = {
  id: "agent.worker",
  version: "1.0.0",
  run: async (input: Json, ctx: { invoke: (capability: string, input: Json) => Promise<Json> }) => ({ outcome: await ctx.invoke("tool.blocked", input) }),
};

async function awaitStatus(service: RuntimeService, runId: string, status: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = await service.getRun(caller, { runId });
    if (run.status === status) return run;
    if (["completed", "failed", "cancelled"].includes(run.status) && run.status !== status) throw new Error(`run reached ${run.status} while waiting for ${status}`);
    if (Date.now() >= deadline) throw new Error(`timed out waiting for run status ${status} (at ${run.status})`);
    await Bun.sleep(20);
  }
}

/** One durable store both runtimes of a journey open, and how to remove it. */
const STORES = {
  postgres: () => {
    const schema = `cognate_own_rt_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    return {
      store: { postgres: { url, schema } },
      remove: async () => {
        const cleaner = await openPostgresStore({ url, schema, pollMs: 0 });
        await cleaner.dropSchema();
        await cleaner.close();
      },
    };
  },
  sqlite: () => {
    const dir = mkdtempSync(join(tmpdir(), "cognate-own-rt-"));
    return { store: { sqlite: { path: join(dir, "cognate.sqlite") } }, remove: async () => rmSync(dir, { recursive: true, force: true }) };
  },
} as const;

for (const kind of ["postgres", "sqlite"] as const) test(`${kind}: the recovering worker reconciles the ambiguous effect without repeating it`, async () => {
  const { store, remove } = STORES[kind]();
  const gate = makeGate();
  const tool = blockedTool(gate);
  const make = () => createRuntime({
    store,
    agents: [workerAgent],
    components: [tool.component],
    execution: { runOwnership: { leaseMs: 250, ambiguousSteps: "wait" } },
    ...allow,
  });
  const runtimeA = await make();
  let runtimeB;
  try {
    // Worker A claims the run and starts the external effect (progress recorded under its
    // generation), then dies mid-effect: the cooperative shutdown abort unwinds the handler
    // through the executor's guard, so no invocation outcome is recorded, and A's execution
    // pass releases its ownership.
    const start = await runtimeA.service.startRun(caller, { agent: "agent.worker", input: { hi: 1 }, idempotencyKey: "fence-1" });
    await gate.started;
    await runtimeA.close();

    // Worker B recovers the killed run and claims a fresh generation.
    runtimeB = await make();
    await awaitStatus(runtimeB.service, start.runId, "waiting");

    // The interrupted effect is marked ambiguous: B did not re-perform it, and the killed
    // owner never recorded an outcome.
    expect(tool.count()).toBe(1);
    let ambiguous = 0;
    let lateInvocations = 0;
    for await (const event of runtimeB.service.events(caller, { runId: start.runId })) {
      if (event.eventType === "run.invocation.ambiguous") ambiguous += 1;
      if (event.eventType === "run.invocation") lateInvocations += 1;
    }
    expect(ambiguous).toBe(1);
    expect(lateInvocations).toBe(0);

    // Reconciliation supplies the observed outcome; the run completes from it, not from a repeat.
    const [continuation] = (await runtimeB.service.listContinuations(caller, { runId: start.runId, status: "OPEN" })).filter((c) => c.type === "ambiguous-invocation");
    expect(continuation).toBeDefined();
    await runtimeB.service.resolveContinuation(caller, { continuationId: continuation!.id, action: "resume", input: { result: { reconciled: true } }, idempotencyKey: "reconcile-1" });
    const completed = await awaitStatus(runtimeB.service, start.runId, "completed");
    expect((completed.output as { outcome: { reconciled: boolean } }).outcome).toEqual({ reconciled: true });
    expect(tool.count()).toBe(1);
  } finally {
    for (const abort of gate.aborters) abort();
    await Bun.sleep(100);
    await runtimeA.close().catch(() => {});
    await runtimeB?.close().catch(() => {});
    await remove();
  }
}, 45_000);

/** The run.started event and intent a worker leaves behind, plus any later events of the run. */
async function seedRun(store: DurableStore, runId: string, later: readonly { eventType: string; payload: Json; metadata: { [key: string]: Json } }[] = []) {
  const event = (eventType: string, payload: Json, metadata: { [key: string]: Json }) => ({
    eventType, schemaVersion: 1, occurredAt: new Date().toISOString(), tenant: caller.tenant, correlationId: runId, causationId: null, runId, scopeId: "test-scope", payload, metadata,
  });
  await store.commit({
    appends: [{ streamId: `run-${runId}`, expectedVersion: 0, events: [
      event("run.started", { input: {} }, { agent: "agent.worker", agentVersion: "1.0.0", startedBy: caller.actor.id, startedByKind: caller.actor.kind }),
      ...later.map((e) => event(e.eventType, e.payload, e.metadata)),
    ] }],
    records: [{ collection: "runs", id: runId, expectedVersion: 0, value: { tenant: caller.tenant, agent: "agent.worker", correlationId: runId, startedBy: caller.actor.id, scopeId: "test-scope" } }],
    outbox: [{ id: `run.execute:${runId}`, topic: "run.execute", payload: { runId } }],
  });
}

/** A SQLite store on a fresh file, closed and removed afterwards. */
async function withSqlite(use: (store: DurableStore, path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "cognate-own-rt-"));
  const path = join(dir, "cognate.sqlite");
  const store = openSqliteStore({ path });
  try { await use(store, path); } finally { await store.close(); rmSync(dir, { recursive: true, force: true }); }
}

test("a step that outlasts its lease keeps the run, and the next step still happens", () => withSqlite(async (store) => {
  const gate = makeGate();
  const tool = blockedTool(gate);
  const twoSteps: AgentDefinition = { ...workerAgent, run: async (_input, ctx) => { await ctx.invoke("tool.blocked", { step: 1 }); return ctx.invoke("tool.blocked", { step: 2 }); } };
  const runtime = await createRuntime({ store: { store }, agents: [twoSteps], components: [tool.component], execution: { runOwnership: { leaseMs: 200, ambiguousSteps: "wait" } }, ...allow });
  try {
    const { runId } = await runtime.service.startRun(caller, { agent: "agent.worker", input: {}, idempotencyKey: "long" });
    await gate.started;
    await Bun.sleep(700);
    await expect(store.claimRunOwnership!({ runId, ownerId: "other", now: Date.now(), leaseMs: 200 })).rejects.toThrow(RunOwnershipHeldError);
    gate.finishers[0]!();
    while (gate.finishers.length < 2) await Bun.sleep(10);
    gate.finishers[1]!();
    expect((await awaitStatus(runtime.service, runId, "completed")).output).toEqual({ done: true, input: { step: 2 } });
    expect(tool.count()).toBe(2);
  } finally { for (const abort of gate.aborters) abort(); await runtime.close(); }
}), 20_000);

test("a lease that lapsed while nobody else wanted the run is taken up again", () => withSqlite(async (store) => {
  // A host that slept: every renewal finds the lease already expired.
  const slept: DurableStore = { ...store, renewRunOwnership: async () => false };
  const gate = makeGate();
  const tool = blockedTool(gate);
  const runtime = await createRuntime({ store: { store: slept }, agents: [workerAgent], components: [tool.component], execution: { runOwnership: { leaseMs: 200 } }, ...allow });
  try {
    const { runId } = await runtime.service.startRun(caller, { agent: "agent.worker", input: {}, idempotencyKey: "slept" });
    await gate.started;
    gate.finishers[0]!();
    await awaitStatus(runtime.service, runId, "completed");
  } finally { for (const abort of gate.aborters) abort(); await runtime.close(); }
}), 20_000);

test("a run taken over while a step was recording is finished once the new owner is gone", () => withSqlite(async (store) => {
  let calls = 0;
  let runId = "";
  const component = {
    id: "reporting-provider",
    provides: [{ id: "tool.reports", version: "1.0.0" }],
    activate: (fiber: { provide: (contract: { id: string; version: string }, handler: (input: unknown, ctx: { progress?: (payload: Json) => Promise<void> }) => Promise<unknown>) => void }) => {
      fiber.provide({ id: "tool.reports", version: "1.0.0" }, async (_input, ctx) => {
        calls += 1;
        if (calls === 1) {
          // Another worker takes the run and dies at once; this pass finds out at its next write, not at a renewal.
          await store.claimRunOwnership!({ runId, ownerId: "passer-by", now: Date.now() + 700, leaseMs: 100 });
        }
        await ctx.progress?.({ call: calls });
        return { calls };
      });
    },
  };
  const agent: AgentDefinition = { ...workerAgent, run: async (_input, ctx) => { runId = ctx.runId; return ctx.invoke("tool.reports", {}); } };
  const runtime = await createRuntime({ store: { store }, agents: [agent], components: [component], execution: { runOwnership: { leaseMs: 600 } }, ...allow });
  try {
    const started = await runtime.service.startRun(caller, { agent: "agent.worker", input: {}, idempotencyKey: "taken" });
    expect((await awaitStatus(runtime.service, started.runId, "completed")).output).toEqual({ calls: 2 });
  } finally { await runtime.close(); }
}), 20_000);

test("a configured owner name is not enough to share a run", () => withSqlite(async (store) => {
  const gate = makeGate();
  const tool = blockedTool(gate);
  const runtime = await createRuntime({ store: { store }, agents: [workerAgent], components: [tool.component], execution: { runOwnership: { ownerId: "shared" } }, ...allow });
  try {
    const { runId } = await runtime.service.startRun(caller, { agent: "agent.worker", input: {}, idempotencyKey: "shared" });
    await gate.started;
    // A second runtime given the same name must not be let in as if it were the first.
    await expect(store.claimRunOwnership!({ runId, ownerId: "shared", now: Date.now(), leaseMs: 1_000 })).rejects.toThrow(RunOwnershipHeldError);
    gate.finishers[0]!();
    await awaitStatus(runtime.service, runId, "completed");
  } finally { for (const abort of gate.aborters) abort(); await runtime.close(); }
}), 20_000);

test("progress recorded before the store owned runs is held, not repeated", () => withSqlite(async (store) => {
  const runId = `legacy-${crypto.randomUUID()}`;
  await seedRun(store, runId, [{ eventType: "run.invocation.progress", payload: { started: true }, metadata: { stepId: "invoke:1", capability: "tool.blocked", attempt: 0, seq: 0 } }]);
  const gate = makeGate();
  const tool = blockedTool(gate);
  const runtime = await createRuntime({ store: { store }, agents: [workerAgent], components: [tool.component], execution: { runOwnership: { ambiguousSteps: "wait" } }, ...allow });
  try {
    await awaitStatus(runtime.service, runId, "waiting");
    expect(tool.count()).toBe(0);
  } finally { for (const abort of gate.aborters) abort(); await runtime.close(); }
}), 20_000);

test("holding ambiguous steps is refused on a store that cannot own a run", async () => {
  await expect(createRuntime({
    store: { store: createMemoryStore() },
    agents: [workerAgent],
    execution: { runOwnership: { ambiguousSteps: "wait" } },
    ...allow,
  })).rejects.toThrow(/run-write ownership/);
});

test("default ambiguousSteps reexecute keeps the historical single-process restart behavior", async () => {
  const schema = `cognate_own_rt_${Date.now().toString(36)}_2`;
  const gate = makeGate();
  const tool = blockedTool(gate);
  const make = () => createRuntime({
    store: { postgres: { url, schema } },
    agents: [workerAgent],
    components: [tool.component],
    execution: { runOwnership: { leaseMs: 250 } },
    ...allow,
  });
  const runtimeA = await make();
  let runtimeB;
  try {
    const start = await runtimeA.service.startRun(caller, { agent: "agent.worker", input: { hi: 2 }, idempotencyKey: "fence-2" });
    await gate.started;
    await runtimeA.close();

    // The killed worker left the effect started but unrecorded. The recovering worker holds a
    // fresh generation and, in the default mode, re-executes the interrupted handler under a
    // fresh attempt number instead of gating on reconciliation — the historical single-process
    // restart behavior.
    runtimeB = await make();
    const deadline = Date.now() + 10_000;
    // Wait for the recovering worker's re-execution to register its own finisher, then let only
    // that second execution complete; the killed worker's call stays interrupted.
    while (gate.finishers.length < 2 && Date.now() < deadline) await Bun.sleep(20);
    gate.finishers[1]!();
    const completed = await awaitStatus(runtimeB.service, start.runId, "completed");
    expect((completed.output as { outcome: { done: boolean; input: unknown } }).outcome).toEqual({ done: true, input: { hi: 2 } });
    expect(tool.count()).toBe(2);
    let ambiguous = 0;
    for await (const event of runtimeB.service.events(caller, { runId: start.runId })) if (event.eventType === "run.invocation.ambiguous") ambiguous += 1;
    expect(ambiguous).toBe(0);
  } finally {
    // Abandon any still-blocked call so execution chains can settle for close.
    for (const abort of gate.aborters) abort();
    await Bun.sleep(100);
    await runtimeA.close().catch(() => {});
    await runtimeB?.close().catch(() => {});
    const cleaner = await openPostgresStore({ url, schema, pollMs: 0 });
    await cleaner.dropSchema();
    await cleaner.close();
  }
}, 45_000);

test("a held-lease back-off re-arms the run and recovers after the lease can lapse", async () => {
  const schema = `cognate_own_rt_${Date.now().toString(36)}_3`;
  const gate = makeGate();
  const tool = blockedTool(gate);
  const url = process.env.COGNATE_TEST_POSTGRES_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/postgres";
  const database = await openPostgresStore({ url, schema, maxConnections: 4, pollMs: 0 });
  // Seed a killed worker's residue: a non-terminal run, its pending run.execute intent, and a
  // still-live ownership lease whose holder no longer exists. The recovering worker must refuse
  // the live lease, re-arm itself, and take the run over once the lease can have lapsed.
  const runId = `held-${crypto.randomUUID()}`;
  await seedRun(database.store, runId);
  await database.store.claimRunOwnership!({ runId, ownerId: "dead-worker", now: Date.now(), leaseMs: 5_000 });
  let runtime;
  try {
    runtime = await createRuntime({
      store: { store: database.store },
      agents: [workerAgent],
      components: [tool.component],
      execution: { runOwnership: { leaseMs: 500 } },
      ...allow,
    });
    // Before the fix this stranded forever: the held back-off consumed the only recovery
    // trigger. Now the run completes only after the seeded lease lapsed and the recovery
    // re-armed itself — and the killed worker's lease genuinely refused the first claim.
    const deadline = Date.now() + 20_000;
    while (gate.finishers.length < 1 && Date.now() < deadline) await Bun.sleep(20);
    expect(tool.count()).toBe(1);
    gate.finishers[0]!();
    const completed = await awaitStatus(runtime.service, runId, "completed");
    expect((completed.output as { outcome: { done: boolean; input: unknown } }).outcome).toEqual({ done: true, input: {} });
  } finally {
    for (const abort of gate.aborters) abort();
    await Bun.sleep(100);
    await runtime?.close().catch(() => {});
    await database.close();
    const cleaner = await openPostgresStore({ url, schema, pollMs: 0 });
    await cleaner.dropSchema();
    await cleaner.close();
  }
}, 45_000);
