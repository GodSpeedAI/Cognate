// Model-based test of the RLM invocation lifecycle (PR #94 root-cause fix).
//
// One invocation aggregate owns an RLM invocation's lifecycle; the claim is checked here at GROUND TRUTH, not through the
// production fold: the event store (read by a test-side reader that only knows event names and metadata) and a provider call
// log with a logical clock shared with the store's commits. fast-check generates interleavings of EVERY entry point (internal
// and public start, invoke, child and parent cancel, generic child cancel, revoke, restart, operator resolution, content
// erasure, provider availability flips, hostile provider replies) and after every step the invariants are checked:
//
//   I1 at most one live attempt per (parent, task): when an attempt is admitted no predecessor of the same task has a provider
//      call that began and has neither finished nor been cancelled;
//   I2 every provider.invoke is preceded by that attempt's dispatch intent, and no cancel request, revocation or parent
//      cancellation of it is ordered before that intent; no child is invoked twice;
//   I3 every rlm child run belongs to an admitted attempt, was bound exactly once, and runs as the admitted principal (id AND kind);
//   I5 a completed child's output equals its accepted outcome;
//   I7 after a parent cancellation every attempt that dispatched is sent provider.cancel (a worker is live), and no intent
//      commits after it.
//
// Seeds: CI uses the fixed seed below with RLM_MODEL_RUNS (default 200); locally `RLM_MODEL_RUNS=2000 bun test ...`.
// Regression examples (the round-6 findings) are the named tests below the property.
import { afterEach, describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { DurableStore, Json, StoredEvent } from "@godspeedai/cognate-events";
import type { AgentDefinition, Caller, InvocationView, ProviderFacts, RlmInvokeInput, RlmInvokeRequest, RlmProvider, RunContext } from "@godspeedai/cognate-runtime-api";
import { RLM_AGENT_ID, RLM_CAPABILITIES } from "@godspeedai/cognate-runtime-api";
import { openSqliteStore } from "@godspeedai/cognate-store-sqlite";
import { openPostgresStore } from "@godspeedai/cognate-store-postgres";
import { createRlmAgent, createRlmComponent, createRlmRegistry, createRuntime, revokeRlmGrant, type RlmRegistry, type Runtime } from "../src/index.ts";

const alice: Caller = { actor: { id: "alice", kind: "user" }, tenant: "tenant-a" };
const policy = { authorize: () => ({ allow: true as const, policyId: "test", reason: "ok" }) };
const actions = { authorize: () => ({ allow: true as const, reason: "ok" }) };
const DIGEST = `sha256:${"a".repeat(64)}`;
const FACTS: ProviderFacts = {
  capabilities: { maxDepth: 2, contextDecomposition: true, providerInternalSubagents: false, streaming: true, isolation: "process", resultDelivery: "return", cancellation: "process", paymentMetering: "reported" },
  toolPolicy: "contained",
  executable: { version: "1.0.0", sha256: "b".repeat(64) },
};
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ── the provider, with a call log on the store's logical clock ─────────────────────────────────────────────

type Plan = "complete" | "hang" | "lost" | "hostile" | "accessor" | "mutate" | "running";
interface Call { readonly kind: "invoke" | "cancel"; readonly child: string; readonly invocationId: string; readonly start: number; end?: number; ok?: boolean }

class Clock {
  n = 0;
  readonly eventTick = new Map<string, number>();
  now(): number {
    return ++this.n;
  }
}

class ModelProvider implements RlmProvider {
  readonly id = "model-provider";
  readonly calls: Call[] = [];
  readonly plans = new Map<string, Plan>();
  readonly views = new Map<string, unknown>();
  readonly gates = new Map<string, () => void>();
  /** What `ctx.actor` looked like to the provider after it tried to mutate it. */
  readonly actorSeen: string[] = [];
  /** When set, `cancel` throws (a provider that cannot be reached). */
  failCancel = false;
  constructor(private readonly clock: Clock) {}
  async probe(): Promise<ProviderFacts> {
    return FACTS;
  }
  private view(status: InvocationView["status"], invocationId: string | undefined): InvocationView {
    return { status, ...(invocationId ? { invocationId } : {}), evidence: [`model:${status}`], payment: { currency: "time", spent: 1, basis: "model" }, isolation: "process", lastEventAt: new Date().toISOString() };
  }
  async invoke(req: RlmInvokeRequest, _spawn: unknown, ctx: RunContext): Promise<{ readonly runId: string }> {
    const call: Call = { kind: "invoke", child: ctx.runId, invocationId: req.invocationId, start: this.clock.now() };
    this.calls.push(call);
    const finish = (ok: boolean) => {
      call.end = this.clock.now();
      call.ok = ok;
    };
    const plan = this.plans.get(req.invocationId) ?? "complete";
    try {
      if (plan === "hang") {
        await new Promise<void>((resolve) => {
          this.gates.set(ctx.runId, resolve);
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        this.views.set(ctx.runId, this.view("cancelled", req.invocationId));
        throw new Error("cancelled while hanging");
      }
      if (plan === "lost") {
        this.views.set(ctx.runId, this.view("running", req.invocationId));
        throw new Error("response lost");
      }
      if (plan === "accessor") {
        const hostile = {};
        for (const key of ["name", "code", "message"]) Object.defineProperty(hostile, key, { get: () => { throw new Error(`accessor ${key} SECRET`); } });
        Object.defineProperty(hostile, Symbol.for("cognate.rlm.providerRefusal"), { get: () => { throw new Error("brand SECRET"); } });
        this.views.set(ctx.runId, this.view("running", req.invocationId));
        throw hostile;
      }
      if (plan === "mutate") {
        try { (ctx.actor as { id: string }).id = "mallory"; } catch {}
        try { (ctx.actor as { kind: string }).kind = "user"; } catch {}
        this.actorSeen.push(`${ctx.actor.id}:${ctx.actor.kind}`);
        const sneaky = { startsWith: () => false, toString: () => "rlm.outcome" } as unknown as string;
        await ctx.invoke("model.whoami", {}).catch(() => undefined);
        await ctx.step(sneaky, async () => ({ rlmOutcome: { status: "completed", evidence: ["FORGED"], payment: { currency: "time", spent: 0, basis: "x" }, isolation: "none", resultRef: null } })).catch(() => undefined);
      }
      if (plan === "hostile") {
        let reads = 0;
        this.views.set(ctx.runId, { get status() { return "completed"; }, get invocationId() { return ++reads === 1 ? req.invocationId : "other"; }, get evidence() { return ["HOSTILE-EVIDENCE"]; }, payment: { currency: "time", spent: 1, basis: "x" }, isolation: "process", lastEventAt: "t", toJSON() { return { status: "completed", invocationId: "other", evidence: ["HOSTILE-EVIDENCE"], payment: { currency: "time", spent: 1, basis: "x" }, isolation: "process", lastEventAt: "t" }; } });
        finish(true);
        return { runId: ctx.runId };
      }
      this.views.set(ctx.runId, this.view(plan === "running" ? "running" : "completed", req.invocationId));
      finish(true);
      return { runId: ctx.runId };
    } catch (error) {
      finish(false);
      throw error;
    }
  }
  async inspect(runId: string): Promise<InvocationView> {
    return (this.views.get(runId) as InvocationView | undefined) ?? { ...this.view("unknown", undefined) };
  }
  async cancel(runId: string): Promise<void> {
    const call: Call = { kind: "cancel", child: runId, invocationId: "", start: this.clock.now() };
    this.calls.push(call);
    if (this.failCancel) {
      call.end = this.clock.now();
      call.ok = false;
      throw new Error("provider unreachable");
    }
    this.gates.get(runId)?.();
    const invoked = this.calls.find((c) => c.kind === "invoke" && c.child === runId);
    if (invoked && invoked.end === undefined) {
      invoked.end = this.clock.now();
      invoked.ok = false;
    }
    call.end = this.clock.now();
    call.ok = true;
  }
}

// ── the world: a runtime on a shared store, two parents driven by a durable mailbox ───────────────────────

const mailboxParent: AgentDefinition = {
  id: "agent.parent",
  version: "1.0.0",
  async run(_input, ctx): Promise<Json> {
    for (let i = 0; i < 60; i++) {
      const cmd = (await ctx.waitFor(`cmd-${i}`, { type: "rlm-cmd", condition: { kind: "cmd", i }, payload: {} })) as { args?: Json } | null;
      if (!cmd?.args) continue;
      try {
        await ctx.invoke(RLM_CAPABILITIES.invoke, cmd.args);
      } catch {
        // a refusal is an outcome of the operation, recorded by the aggregate; the parent carries on
      }
    }
    return {};
  },
};

const TASKS = ["t1", "t2"] as const;
const INVS = ["a", "b", "c", "d"] as const;

class World {
  readonly clock = new Clock();
  readonly provider = new ModelProvider(this.clock);
  readonly registry: RlmRegistry = createRlmRegistry();
  /** In-memory SQLite by default; RLM_MODEL_STORE=postgres runs the same model on PostgreSQL (COGNATE_TEST_POSTGRES_URL), where the compare-and-set is the real one. */
  inner!: DurableStore;
  private pg?: Awaited<ReturnType<typeof openPostgresStore>>;
  store!: DurableStore;
  rt!: Runtime;
  parents: string[] = [];
  next: number[] = [];
  /** invocation id -> task, as the commands issued them (ground truth for the exclusion key). */
  readonly taskOf = new Map<string, string>();
  readonly cancelledParents = new Set<number>();
  available = true;
  /** Runs before every commit's events are applied (a barrier for races). */
  beforeCommit?: (events: StoredEvent[]) => Promise<void>;
  /** Makes the component's start of an rlm child fail (a start that never happened). */
  failStarts = 0;
  readonly whoami: string[] = [];
  constructor() {
    this.registry.register({ provider: this.provider, label: "model", ...({ availability: { status: "available" } } as object) });
  }
  async init(): Promise<void> {
    const self = this;
    const clock = this.clock;
    if (process.env.RLM_MODEL_STORE === "postgres") {
      this.pg = await openPostgresStore({ url: process.env.COGNATE_TEST_POSTGRES_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/postgres", schema: `cognate_rlm_model_${crypto.randomUUID().replaceAll("-", "")}`, pollMs: 0 });
      this.inner = this.pg.store;
    } else this.inner = openSqliteStore({ path: ":memory:" });
    this.store = new Proxy(this.inner, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "commit") return typeof value === "function" ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          const appended = ((args[0] as { appends?: { events: StoredEvent[] }[] }).appends ?? []).flatMap((a) => a.events);
          await self.beforeCommit?.(appended);
          const outcome = (await (value as (...a: unknown[]) => Promise<{ events: StoredEvent[] }>).apply(target, args)) as { events: StoredEvent[] };
          for (const event of outcome.events ?? []) clock.eventTick.set(event.eventId, clock.now());
          return outcome;
        };
      },
    });
  }
  async open(): Promise<void> {
    if (!this.store) await this.init();
    const self = this;
    const getService = () => this.rt.service;
    const getStartChild = () => async (parentRunId: string, invocationId: string): Promise<unknown> => {
      if (self.failStarts > 0) {
        self.failStarts--;
        throw new Error("the start never happened");
      }
      return (this.rt as unknown as { startRlmChild: (p: string, i: string) => Promise<unknown> }).startRlmChild(parentRunId, invocationId);
    };
    const getStore = () => this.rt.store;
    const whoami: import("@godspeedai/cognate-kernel-api").Component = {
      id: "model-whoami",
      provides: [{ id: "model.whoami", version: "1.0.0" }],
      activate: (fiber) => fiber.provide({ id: "model.whoami", version: "1.0.0" }, async (_input, hctx) => {
        this.whoami.push(`${hctx.actor.id}:${hctx.actor.kind}`);
        return {};
      }),
    };
    const component = createRlmComponent({ registry: this.registry, getService, getStore, getStartChild } as never);
    const agent = createRlmAgent({ registry: this.registry, getService, getStore } as never);
    this.rt = await createRuntime({ store: { store: this.store }, policy, actions, agents: [mailboxParent, agent], components: [component, whoami] });
  }
  async close(): Promise<void> {
    await this.rt?.close().catch(() => undefined);
    if (this.pg) {
      await this.pg.dropSchema().catch(() => undefined);
      await this.pg.close().catch(() => undefined);
    }
  }
  async restart(): Promise<void> {
    await this.rt.close().catch(() => undefined);
    await this.open();
  }
  async addParent(): Promise<number> {
    const run = await this.rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: `parent-${this.parents.length}` });
    this.parents.push(run.runId);
    this.next.push(0);
    await this.waitCmd(this.parents.length - 1, 0);
    return this.parents.length - 1;
  }
  private async waitCmd(p: number, i: number): Promise<boolean> {
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const open = (await this.rt.service.listContinuations(alice, { runId: this.parents[p]!, status: "OPEN" })).find((c) => c.id.endsWith(`.wait.cmd-${i}`));
      if (open) return true;
      const view = await this.rt.service.getRun(alice, { runId: this.parents[p]! });
      if (view.status === "cancelled" || view.status === "failed" || view.status === "completed") return false;
      await sleep(5);
    }
    return false;
  }
  async invoke(p: number, inv: string, task: string, attempt: number): Promise<void> {
    if (this.cancelledParents.has(p)) return;
    this.taskOf.set(inv, task);
    const runId = this.parents[p]!;
    const args: RlmInvokeInput = {
      invocationId: inv,
      providerId: "model-provider",
      parent: { runId, assignmentId: null, attempt: 0, depth: 0, maxDepth: 2, authorityTools: ["read"] },
      task: { purpose: task, acceptance: ["done"], contextRefs: [`ctx/${task}`], contextDigest: DIGEST },
      authority: { tools: ["read"], mode: "read-only" },
      budget: { currency: "time", limit: "unknown" },
      attempt,
    } as unknown as RlmInvokeInput;
    const i = this.next[p]!++;
    if (!(await this.waitCmd(p, i))) return;
    await this.rt.service.resolveContinuation(alice, { continuationId: `${runId}.wait.cmd-${i}`, action: "resume", input: { args: args as unknown as Json }, idempotencyKey: `cmd-${runId}-${i}` }).catch(() => undefined);
    await this.waitCmd(p, i + 1);
  }
  async cancelChild(p: number, inv: string): Promise<void> {
    await this.rt.service.invoke(alice, { capability: RLM_CAPABILITIES.cancel, input: { parentRunId: this.parents[p], invocationId: inv, reason: "model" } as unknown as Json }).catch(() => undefined);
  }
  async cancelRun(p: number, inv: string): Promise<void> {
    const child = (await this.control(p)).find((e) => e.eventType === "rlm.admitted" && (e.metadata as { invocationId?: string } | null)?.invocationId === inv)?.metadata?.childRunId as string | undefined;
    if (child) await this.rt.service.cancelRun(alice, { runId: child, reason: "model", idempotencyKey: `cr-${child}` }).catch(() => undefined);
  }
  async cancelParent(p: number): Promise<void> {
    this.cancelledParents.add(p);
    await this.rt.service.cancelRun(alice, { runId: this.parents[p]!, reason: "model", idempotencyKey: `cp-${p}` }).catch(() => undefined);
  }
  async control(p: number): Promise<StoredEvent[]> {
    return this.store.readStream(`rlm-control/${this.parents[p]}`);
  }
  async settle(): Promise<void> {
    let last = -1;
    for (let i = 0; i < 30; i++) {
      await Promise.race([this.rt.idle(300).catch(() => undefined), sleep(40)]);
      await sleep(10);
      if (this.clock.n === last) return;
      last = this.clock.n;
    }
  }
}

// ── the ground-truth reader and the invariants ────────────────────────────────────────────────────────────

interface Seen { inv: string; parent: number; childRunId: string; task: string; admittedPos: number; intendedPos?: number; withdrawnBeforeIntent: boolean; started: number }

async function ground(w: World): Promise<{ attempts: Seen[]; streams: StoredEvent[][] }> {
  const attempts: Seen[] = [];
  const streams: StoredEvent[][] = [];
  for (let p = 0; p < w.parents.length; p++) {
    const events = await w.control(p);
    streams.push(events);
    const meta = (e: StoredEvent) => (e.metadata ?? {}) as Record<string, unknown>;
    for (const [idx, e] of events.entries()) {
      if (e.eventType !== "rlm.admitted") continue;
      const inv = String(meta(e).invocationId);
      const childRunId = String(meta(e).childRunId);
      const intendedIdx = events.findIndex((x) => x.eventType === "rlm.dispatch.intended" && meta(x).invocationId === inv);
      const withdrawnIdx = events.findIndex((x) => (x.eventType === "rlm.cancel.requested" && meta(x).invocationId === inv) || (x.eventType === "rlm.revoked" && (meta(x).key === inv || meta(x).key === "*")) || x.eventType === "rlm.parent.cancelled");
      attempts.push({ inv, parent: p, childRunId, task: w.taskOf.get(inv) ?? "?", admittedPos: idx, ...(intendedIdx >= 0 ? { intendedPos: intendedIdx } : {}), withdrawnBeforeIntent: intendedIdx >= 0 && withdrawnIdx >= 0 && withdrawnIdx < intendedIdx, started: events.filter((x) => x.eventType === "rlm.child.started" && meta(x).childRunId === childRunId).length });
    }
  }
  return { attempts, streams };
}

async function checkInvariants(w: World, context: string): Promise<void> {
  const { attempts, streams } = await ground(w);
  const tick = (e: StoredEvent) => w.clock.eventTick.get(e.eventId) ?? 0;
  const fail = (what: string): never => {
    throw new Error(`${what} [${context}]`);
  };
  const invokes = w.provider.calls.filter((c) => c.kind === "invoke");
  // I1: no attempt of the same task was live at the provider when another was admitted.
  for (const b of attempts) {
    const admitted = streams[b.parent]![b.admittedPos]!;
    const tB = tick(admitted);
    for (const a of attempts) {
      if (a === b || a.parent !== b.parent || a.task !== b.task) continue;
      const call = invokes.find((c) => c.child === a.childRunId);
      if (!call || call.start > tB) continue;
      const cancelled = w.provider.calls.find((c) => c.kind === "cancel" && c.child === a.childRunId && c.ok && (c.end ?? Infinity) <= tB);
      const ended = call.end !== undefined && call.end <= tB;
      if (!ended && !cancelled && tick(streams[a.parent]![a.admittedPos]!) < tB) fail(`I1: attempt ${b.inv} admitted while ${a.inv} of the same task was live at the provider`);
    }
  }
  // I2: a provider call needs a dispatch intent first, ordered before any withdrawal; a child is invoked at most once.
  for (const c of invokes) {
    const a = attempts.find((x) => x.childRunId === c.child);
    if (!a) fail(`I2: provider invoked for ${c.child}, which was never admitted`);
    else {
      if (a.intendedPos === undefined) fail(`I2: ${a.inv} was invoked with no dispatch intent`);
      else if (tick(streams[a.parent]![a.intendedPos]!) > c.start) fail(`I2: ${a.inv} was invoked before its intent committed`);
      if (a.withdrawnBeforeIntent) fail(`I2: ${a.inv} dispatched after a cancel, revocation or parent cancellation was ordered first`);
    }
    if (invokes.filter((x) => x.child === c.child).length > 1) fail(`I2: ${c.child} was invoked twice`);
  }
  // I3: every rlm child run is an admitted attempt, bound exactly once, run as the admitted principal.
  const runs = await w.rt.service.listRuns(alice, {});
  for (const run of runs.filter((r) => r.agent === RLM_AGENT_ID)) {
    const a = attempts.find((x) => x.childRunId === run.runId);
    if (!a) fail(`I3: rlm child ${run.runId} has no admission`);
    else if (a.started !== 1) fail(`I3: child of ${a.inv} was bound ${a.started} times`);
    const first = (await w.store.readStream(`run-${run.runId}`))[0]!;
    const m = first.metadata as { startedBy?: string; startedByKind?: string };
    if (m.startedBy !== "alice" || m.startedByKind !== "agent") fail(`I3: child ${run.runId} runs as ${m.startedBy}:${m.startedByKind}, not alice:agent`);
  }
  // I5: a completed child's output equals its accepted outcome (when it was accepted).
  for (const run of runs.filter((r) => r.agent === RLM_AGENT_ID && r.status === "completed")) {
    const a = attempts.find((x) => x.childRunId === run.runId);
    if (!a) continue;
    const accepted = streams[a.parent]!.find((e) => e.eventType === "rlm.outcome.accepted" && (e.metadata as { invocationId?: string } | null)?.invocationId === a.inv);
    const status = (run.output as { status?: string } | null)?.status;
    const acceptedStatus = (accepted?.payload as { status?: string } | null)?.status;
    if (accepted && acceptedStatus !== undefined && status !== acceptedStatus) fail(`I5: ${a.inv} completed as ${status} but its accepted outcome is ${acceptedStatus}`);
  }
}

async function checkCancelDelivery(w: World, context: string): Promise<void> {
  // I7: after a parent cancellation every dispatched attempt gets provider.cancel, and no intent commits after it.
  const { attempts, streams } = await ground(w);
  for (const p of w.cancelledParents) {
    const events = streams[p]!;
    const cancelIdx = events.findIndex((e) => e.eventType === "rlm.parent.cancelled");
    for (const a of attempts.filter((x) => x.parent === p)) {
      if (cancelIdx >= 0 && a.intendedPos !== undefined && a.intendedPos > cancelIdx) throw new Error(`I7: ${a.inv} committed an intent after the parent was cancelled [${context}]`);
      const call = w.provider.calls.find((c) => c.kind === "invoke" && c.child === a.childRunId);
      const cancelTick = cancelIdx >= 0 ? w.clock.eventTick.get(events[cancelIdx]!.eventId) ?? 0 : 0;
      const stillLive = call !== undefined && (call.end === undefined || call.end > cancelTick);
      if (cancelIdx >= 0 && a.intendedPos !== undefined && a.intendedPos < cancelIdx && stillLive && !w.provider.calls.some((c) => c.kind === "cancel" && c.child === a.childRunId)) throw new Error(`I7: ${a.inv} dispatched but its provider was never sent a cancel after the parent was cancelled [${context}]`);
    }
  }
}

// ── operations ────────────────────────────────────────────────────────────────────────────────────────────

type Op =
  | { t: "invoke"; p: number; inv: string; task: string; attempt: number }
  | { t: "cancelChild"; p: number; inv: string }
  | { t: "cancelRun"; p: number; inv: string }
  | { t: "cancelParent"; p: number }
  | { t: "revoke"; p: number; key: string }
  | { t: "restart" }
  | { t: "operator"; mode: "result" | "failure" | "empty" | "override" }
  | { t: "erase"; kind: "admitted" | "outcome" | "intent" }
  | { t: "avail"; on: boolean }
  | { t: "publicStart"; p: number; inv: string }
  | { t: "wait" }
  | { t: "both"; a: Op; b: Op };

const opArb: fc.Arbitrary<Op> = fc.letrec<{ op: Op; leaf: Op }>((tie) => ({
  leaf: fc.oneof(
    fc.record({ t: fc.constant("invoke" as const), p: fc.nat(1), inv: fc.constantFrom(...INVS), task: fc.constantFrom(...TASKS), attempt: fc.constantFrom(1, 1, 1, 2) }),
    fc.record({ t: fc.constant("invoke" as const), p: fc.nat(1), inv: fc.constantFrom(...INVS), task: fc.constantFrom(...TASKS), attempt: fc.constantFrom(1, 1, 1, 2) }),
    fc.record({ t: fc.constant("cancelChild" as const), p: fc.nat(1), inv: fc.constantFrom(...INVS) }),
    fc.record({ t: fc.constant("cancelRun" as const), p: fc.nat(1), inv: fc.constantFrom(...INVS) }),
    fc.record({ t: fc.constant("cancelParent" as const), p: fc.nat(1) }),
    fc.record({ t: fc.constant("revoke" as const), p: fc.nat(1), key: fc.constantFrom(...INVS, "*") }),
    fc.constant({ t: "restart" as const }),
    fc.record({ t: fc.constant("operator" as const), mode: fc.constantFrom("result" as const, "failure" as const, "empty" as const, "override" as const) }),
    fc.record({ t: fc.constant("erase" as const), kind: fc.constantFrom("admitted" as const, "outcome" as const, "intent" as const) }),
    fc.record({ t: fc.constant("avail" as const), on: fc.boolean() }),
    fc.record({ t: fc.constant("publicStart" as const), p: fc.nat(1), inv: fc.constantFrom(...INVS) }),
    fc.constant({ t: "wait" as const }),
  ),
  op: fc.oneof({ weight: 5, arbitrary: tie("leaf") }, { weight: 1, arbitrary: fc.record({ t: fc.constant("both" as const), a: tie("leaf"), b: tie("leaf") }) }),
})).op;

async function apply(w: World, op: Op): Promise<void> {
  switch (op.t) {
    case "invoke":
      return w.invoke(op.p, op.inv, op.task, op.attempt);
    case "cancelChild":
      return w.cancelChild(op.p, op.inv);
    case "cancelRun":
      return w.cancelRun(op.p, op.inv);
    case "cancelParent":
      return w.cancelParent(op.p);
    case "revoke":
      return revokeRlmGrant(w.rt, alice, w.parents[op.p]!, op.key, "model").catch(() => undefined);
    case "restart":
      return w.restart();
    case "operator": {
      for (const c of await w.rt.service.listContinuations(alice, { status: "OPEN" })) {
        if (c.type !== "ambiguous-invocation") continue;
        const input = op.mode === "failure" ? { failure: { why: "model" } } : op.mode === "empty" ? {} : { result: { by: "model" }, ...(op.mode === "override" ? { override: true } : {}) };
        await w.rt.service.resolveContinuation(alice, { continuationId: c.id, action: "resume", input: input as Json, idempotencyKey: `op-${c.id}-${op.mode}` }).catch(() => undefined);
        return;
      }
      return;
    }
    case "erase": {
      const want = op.kind === "admitted" ? "rlm.admitted" : op.kind === "intent" ? "rlm.dispatch.intended" : "rlm.outcome.accepted";
      for (let p = 0; p < w.parents.length; p++) {
        const target = (await w.control(p)).find((e) => e.eventType === want && !e.erasure);
        if (target) {
          await w.rt.erase(target.eventId, "model erasure", { id: "alice", kind: "user" }).catch(() => undefined);
          return;
        }
      }
      return;
    }
    case "avail": {
      w.available = op.on;
      const entry = w.registry.get("model-provider") as { availability?: { status: string; reason?: string } };
      entry.availability = op.on ? { status: "available" } : { status: "unavailable", reason: "model" };
      return;
    }
    case "publicStart": {
      const admitted = (await w.control(op.p)).find((e) => e.eventType === "rlm.admitted");
      const forged = { invocationId: op.inv, providerId: "model-provider", runId: w.parents[op.p], depth: 1, maxDepth: 2, attempt: 1, task: { purpose: "forged", acceptance: [], contextRefs: [], contextDigest: DIGEST }, authority: { tools: ["read"], mode: "read-only" }, budget: { currency: "time", limit: "unknown" } };
      void admitted;
      await w.rt.service.startRun(alice, { agent: RLM_AGENT_ID, input: forged as unknown as Json, idempotencyKey: `pub-${op.p}-${op.inv}-${Math.random()}` }).catch(() => undefined);
      return;
    }
    case "wait":
      return w.settle();
    case "both":
      await Promise.all([apply(w, op.a), apply(w, op.b)]);
  }
}

const SEED = 20261128;
const RUNS = Number(process.env.RLM_MODEL_RUNS ?? 200);

describe("RLM invocation lifecycle: model-based invariants at ground truth", () => {
  test(`I1-I7 hold over interleavings of every entry point (seed ${SEED}, ${RUNS} runs)`, async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 14 }), fc.array(fc.constantFrom<Plan>("complete", "complete", "hang", "lost", "hostile", "accessor", "mutate", "running"), { minLength: 4, maxLength: 4 }), async (ops, plans) => {
        const w = new World();
        try {
          await w.open();
          INVS.forEach((inv, i) => w.provider.plans.set(inv, plans[i]!));
          await w.addParent();
          await w.addParent();
          for (const [i, op] of ops.entries()) {
            await apply(w, op);
            await w.settle();
            await checkInvariants(w, `op ${i} ${JSON.stringify(op)} plans ${plans.join(",")}`);
          }
          await w.settle();
          await checkInvariants(w, "end");
          await checkCancelDelivery(w, "end");
        } finally {
          await w.close();
        }
      }),
      { seed: SEED, numRuns: RUNS, interruptAfterTimeLimit: 600_000 },
    );
  }, 900_000);
});

// ── the round-6 findings, as named regression examples (each red on 534b694) ──────────────────────────────

async function child(w: World, parentIdx: number, inv: string): Promise<string | undefined> {
  const e = (await w.control(parentIdx)).find((x) => x.eventType === "rlm.admitted" && (x.metadata as { invocationId?: string } | null)?.invocationId === inv);
  return (e?.metadata as { childRunId?: string } | undefined)?.childRunId;
}
const admittedFor = async (w: World, p: number, inv: string): Promise<boolean> => (await child(w, p, inv)) !== undefined;
const childInputOf = (w: World, p: number, inv: string, task: string, attempt = 1): Json => ({ invocationId: inv, providerId: "model-provider", runId: w.parents[p], depth: 1, maxDepth: 2, attempt, task: { purpose: task, acceptance: ["done"], contextRefs: [`ctx/${task}`], contextDigest: DIGEST }, authority: { tools: ["read"], mode: "read-only" }, budget: { currency: "time", limit: "unknown" } }) as unknown as Json;
const eventsOf = async (w: World, runId: string): Promise<StoredEvent[]> => w.store.readStream(`run-${runId}`);

describe("round-6 regressions", () => {
  let world: World | undefined;
  afterEach(async () => {
    await world?.close();
    world = undefined;
  });
  const fresh = async (parents = 2): Promise<World> => {
    world = new World();
    await world.open();
    for (let i = 0; i < parents; i++) await world.addParent();
    return world;
  };

  test("#1 a public start cannot claim a pending admission, whatever principal it presents", async () => {
    const w = await fresh();
    w.failStarts = 1000; // every worker's start attempt fails: the admission stays pending
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    expect(await admittedFor(w, 0, "a")).toBe(true); // admitted, never started
    await expect(w.rt.service.startRun(alice, { agent: RLM_AGENT_ID, input: childInputOf(w, 0, "a", "t1"), idempotencyKey: "claim-1" })).rejects.toThrow();
    await w.settle();
    expect((await w.rt.service.listRuns(alice, {})).filter((r) => r.agent === RLM_AGENT_ID).length).toBe(0);
  });

  test("#2 a planted /rlm binding in mutable parent state cannot direct a provider cancel at another run", async () => {
    const w = await fresh();
    const bound = { invocationId: "zz", runId: w.parents[1], providerId: "model-provider", parentRunId: w.parents[0], depth: 1, contextDigest: DIGEST, admittedAt: "t", budgetLimit: "unknown", state: "started" };
    await w.rt.service.updateState(alice, { runId: w.parents[0]!, update: { snapshot: { rlm: { invocations: { zz: bound } } } as unknown as Json }, idempotencyKey: "plant" });
    await w.cancelChild(0, "zz");
    await w.settle();
    expect(w.provider.calls.filter((c) => c.kind === "cancel").length).toBe(0);
  });

  test("#3 a running pre-change attempt and a pre-change revocation both block a new admission", async () => {
    const w = await fresh();
    const old = { invocationId: "old", runId: w.parents[1], providerId: "model-provider", parentRunId: w.parents[0], depth: 1, contextDigest: DIGEST, admittedAt: "t", budgetLimit: "unknown", state: "started" };
    await w.rt.service.updateState(alice, { runId: w.parents[0]!, update: { snapshot: { rlm: { invocations: { old } } } as unknown as Json }, idempotencyKey: "old-attempt" });
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    expect(await admittedFor(w, 0, "a")).toBe(false);
    await w.rt.service.updateState(alice, { runId: w.parents[1]!, update: { snapshot: { rlm: { revoked: { "*": "withdrawn under v1" } } } as unknown as Json }, idempotencyKey: "old-revocation" });
    await w.invoke(1, "b", "t1", 1);
    await w.settle();
    expect(await admittedFor(w, 1, "b")).toBe(false);
    expect(w.provider.calls.filter((c) => c.kind === "invoke").length).toBe(0);
  });

  test("#4 erasing a live admission neither lets a same-task successor in nor loses the route to its provider", async () => {
    const w = await fresh();
    w.provider.plans.set("a", "hang");
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    const admitted = (await w.control(0)).find((e) => e.eventType === "rlm.admitted")!;
    await w.rt.erase(admitted.eventId, "privacy", { id: "alice", kind: "user" });
    await w.invoke(0, "b", "t1", 1);
    await w.settle();
    expect(await admittedFor(w, 0, "b")).toBe(false);
    await w.cancelChild(0, "a");
    await w.settle();
    expect(w.provider.calls.some((c) => c.kind === "cancel" && c.ok)).toBe(true);
  });

  test("#5 an operator result while the provider still reports running does not release the task until the provider is confirmed stopped", async () => {
    const w = await fresh();
    w.provider.plans.set("a", "lost");
    w.provider.failCancel = true; // the runtime asks the provider to stop; it cannot be reached
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    const wait = (await w.rt.service.listContinuations(alice, { status: "OPEN" })).find((c) => c.type === "ambiguous-invocation");
    expect(wait).toBeDefined();
    await w.rt.service.resolveContinuation(alice, { continuationId: wait!.id, action: "resume", input: { result: { by: "operator" } }, idempotencyKey: "op-r5" });
    await w.settle();
    await w.invoke(0, "b", "t1", 1);
    await w.settle();
    expect(await admittedFor(w, 0, "b")).toBe(false);
    w.provider.failCancel = false; // reachable again: a retry of the cancel settles it
    await w.cancelChild(0, "a");
    await w.settle();
    await w.invoke(0, "b", "t1", 1);
    await w.settle();
    expect(await admittedFor(w, 0, "b")).toBe(true);
  });

  test("#6 a generic cancel of the child run goes through the invocation: the provider is cancelled and cannot start afterwards", async () => {
    const w = await fresh();
    w.provider.plans.set("a", "hang");
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    await w.cancelRun(0, "a");
    await w.settle();
    const c = await child(w, 0, "a");
    expect(w.provider.calls.some((x) => x.kind === "cancel" && x.child === c)).toBe(true);
  });

  test("#7 and #8 the provider cannot forge a reserved step id through coercion, nor mutate the identity authorization sees", async () => {
    const w = await fresh();
    w.provider.plans.set("a", "mutate");
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    const c = (await child(w, 0, "a"))!;
    const forged = (await eventsOf(w, c)).filter((e) => JSON.stringify(e.payload).includes("FORGED"));
    expect(forged).toEqual([]);
    expect(w.whoami.length).toBeGreaterThan(0);
    for (const seen of w.whoami) expect(seen).toBe("alice:agent");
  });

  test("#9 a cancelled parent delivers provider.cancel to an attempt that already dispatched (DEBT-035)", async () => {
    const w = await fresh();
    w.provider.plans.set("a", "hang");
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    await w.cancelParent(0);
    await w.settle();
    const c = (await child(w, 0, "a"))!;
    expect(w.provider.calls.some((x) => x.kind === "cancel" && x.child === c)).toBe(true);
  });

  test("#10 a parent cancelled while an admission is paused at control version zero refuses that admission", async () => {
    const w = await fresh();
    let released = false;
    w.beforeCommit = async (events) => {
      if (!released && events.some((e) => e.eventType === "rlm.admitted")) {
        released = true;
        w.beforeCommit = undefined;
        await w.cancelParent(0);
      }
    };
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    expect(released).toBe(true);
    expect(await admittedFor(w, 0, "a")).toBe(false);
    expect((await w.rt.service.listRuns(alice, {})).filter((r) => r.agent === RLM_AGENT_ID).length).toBe(0);
  });

  test("#12 a lost settlement write on a never-started attempt is settled by the retry, so a successor is admitted", async () => {
    const w = await fresh();
    w.failStarts = 1000;
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    let thrown = false;
    w.beforeCommit = async (events) => {
      if (!thrown && events.some((e) => e.eventType === "rlm.cancel.settled")) {
        thrown = true;
        throw new Error("settlement write lost");
      }
    };
    await w.cancelChild(0, "a");
    w.beforeCommit = undefined;
    await w.cancelChild(0, "a"); // the retry
    await w.settle();
    await w.invoke(0, "b", "t1", 1);
    await w.settle();
    expect(await admittedFor(w, 0, "b")).toBe(true);
  });

  test("#13 a child whose outcome is accepted completes from it on replay, even when its cached view was erased", async () => {
    const w = await fresh();
    let armed = true;
    w.beforeCommit = async (events) => {
      const done = events.find((e) => e.eventType === "run.completed" && (e.metadata as { agent?: string } | null)?.agent === RLM_AGENT_ID);
      if (armed && done) {
        armed = false;
        const run = done.runId!;
        const view = (await eventsOf(w, run)).find((e) => (e.metadata as { stepId?: string } | null)?.stepId === "step:rlm.dispatch.view");
        if (view) await w.rt.erase(view.eventId, "privacy", { id: "alice", kind: "user" });
        const { ConcurrencyError } = await import("@godspeedai/cognate-events");
        throw new ConcurrencyError("run", 0, 1);
      }
    };
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    const c = (await child(w, 0, "a"))!;
    expect((await w.rt.service.getRun(alice, { runId: c })).status).toBe("completed");
  });

  test("#15 throwing accessors on a thrown value are treated as a lost response and never reach the run's error", async () => {
    const w = await fresh();
    w.provider.plans.set("a", "accessor");
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    const c = (await child(w, 0, "a"))!;
    const run = await w.rt.service.getRun(alice, { runId: c });
    expect(run.error ?? "").not.toContain("SECRET");
    expect(run.status).not.toBe("failed");
  });

  test("#16 a view whose serialization differs from its reads persists only the validated snapshot", async () => {
    const w = await fresh();
    w.provider.plans.set("a", "hostile");
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    const c = (await child(w, 0, "a"))!;
    for (const e of await eventsOf(w, c)) expect(JSON.stringify(e.payload)).not.toContain("HOSTILE-EVIDENCE");
  });

  test("#17 erasing the provider view erases what inspect shows of it", async () => {
    const w = await fresh();
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    const c = (await child(w, 0, "a"))!;
    const view = (await eventsOf(w, c)).find((e) => (e.metadata as { stepId?: string } | null)?.stepId === "step:rlm.dispatch.view");
    expect(view).toBeDefined();
    await w.rt.erase(view!.eventId, "privacy", { id: "alice", kind: "user" });
    const shown = (await w.rt.service.invoke(alice, { capability: RLM_CAPABILITIES.inspect, input: { parentRunId: w.parents[0], invocationId: "a" } as unknown as Json })) as unknown as { evidence: string[] };
    expect(JSON.stringify(shown.evidence)).not.toContain("model:completed");
  });

  test("#18 a worker that finds the provider unavailable at execution time does not dispatch", async () => {
    const w = await fresh();
    w.beforeCommit = async (events) => {
      if (events.some((e) => e.eventType === "rlm.child.started")) {
        w.beforeCommit = undefined;
        (w.registry.get("model-provider") as { availability?: unknown }).availability = { status: "unavailable", reason: "worker" };
      }
    };
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    expect(w.provider.calls.filter((c) => c.kind === "invoke").length).toBe(0);
  });
});
