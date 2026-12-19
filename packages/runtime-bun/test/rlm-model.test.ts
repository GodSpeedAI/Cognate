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
//   I3 every rlm child run belongs to an admitted attempt, was bound exactly once (one rlm.child.started), runs as the admitted
//      principal (id AND kind) and starts from the admitted request;
//   I4 release only after an observed terminal, a confirmed cancel or not-dispatched (enforced in isReleased; seen through I1/I7);
//   I5 a completed child's output equals its accepted outcome; a fresh runtime over the same store (restart op, at arbitrary
//      points, also racing other ops) replays an accepted outcome with no provider call and the same status;
//   I6 erasure changes no decision: every next command is decided on the history as written, as stored and fully erased, and
//      the decisions and refusal codes must be identical (checkErasureInvariance, after every op);
//   I7 after a parent cancellation every attempt that dispatched is sent provider.cancel (a worker is live), and no intent
//      commits after it.
//
// Seeds: CI uses the fixed seed below with RLM_MODEL_RUNS (default 200); locally `RLM_MODEL_RUNS=2000 bun test ...`.
// Regression examples (the round-6 findings) are the named tests below the property.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
// Every round-6 example waits on a durable fact (a provider effect that the runtime delivers
// asynchronously). Bun's 5 s default per-test timeout is shorter than those waits under load, so the
// suite sets one default that covers the eventually() budget; the property test states its own.
setDefaultTimeout(60_000);
import fc from "fast-check";
import type { DurableStore, Json, StoredEvent } from "@godspeedai/cognate-events";
import type { AgentDefinition, Caller, InvocationView, ProviderFacts, RlmInvokeInput, RlmInvokeRequest, RlmProvider, RunContext } from "@godspeedai/cognate-runtime-api";
import { RLM_AGENT_ID, RLM_CAPABILITIES, RlmProviderRefusal } from "@godspeedai/cognate-runtime-api";
import { openSqliteStore } from "@godspeedai/cognate-store-sqlite";
import { openPostgresStore } from "@godspeedai/cognate-store-postgres";
import { decide, execute, foldParent, readParent, Refusal, type Command, type ParentState } from "../src/rlm-invocation.ts";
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
/** Polls a condition (for work that is delivered asynchronously after the runtime looks idle). */
async function eventually(what: string, check: () => Promise<boolean>, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

// ── the provider, with a call log on the store's logical clock ─────────────────────────────────────────────

type Plan = "refusal" | "complete" | "hang" | "lost" | "hostile" | "accessor" | "mutate" | "running";
interface Call { readonly kind: "invoke" | "cancel"; readonly child: string; readonly invocationId: string; readonly start: number; /** when `invoke` returned or threw */ end?: number; ok?: boolean; /** when the REMOTE work ended: the provider reached a terminal state or confirmed a cancel (a lost response ends `invoke`, not the work) */ remoteEnd?: number }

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
  inspectCalls = 0;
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
      if (ok) call.remoteEnd = call.end;
    };
    const plan = this.plans.get(req.invocationId) ?? "complete";
    try {
      if (plan === "refusal") throw new RlmProviderRefusal("private provider detail", "quota");
      if (plan === "hang") {
        await new Promise<void>((resolve) => {
          this.gates.set(ctx.runId, resolve);
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        this.views.set(ctx.runId, this.view("cancelled", req.invocationId));
        call.remoteEnd = this.clock.now();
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
    this.inspectCalls++;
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
    if (invoked && invoked.remoteEnd === undefined) invoked.remoteEnd = this.clock.now(); // a confirmed cancel ends the remote work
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
  registry: RlmRegistry = createRlmRegistry();
  /** In-memory SQLite by default; RLM_MODEL_STORE=postgres runs the same model on PostgreSQL (COGNATE_TEST_POSTGRES_URL), where the compare-and-set is the real one. */
  inner!: DurableStore;
  private pg?: Awaited<ReturnType<typeof openPostgresStore>>;
  store!: DurableStore;
  rt!: Runtime;
  parents: string[] = [];
  next: number[] = [];
  readonly cancelledParents = new Set<number>();
  readonly legacyParents = new Set<string>();
  available = true;
  /** Runs before every commit's events are applied (a barrier for races). */
  beforeCommit?: (events: StoredEvent[]) => Promise<void>;
  /** Makes the component's start of an rlm child fail (a start that never happened). */
  failStarts = 0;
  readonly whoami: string[] = [];
  /** Every committed event as first written (before any erasure): the un-erased side of the I6 differential. */
  readonly shadow = new Map<string, StoredEvent>();
  readonly committedBatches: StoredEvent[][] = [];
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
        if (prop === "readStream") {
          return async (stream: string, ...rest: Parameters<DurableStore["readStream"]> extends [string, ...infer R] ? R : never) => {
            const events = await target.readStream(stream, ...rest);
            if (!stream.startsWith("run-") || !self.legacyParents.has(stream.slice(4))) return events;
            return events.map((e) => {
              if (e.eventType !== "run.started") return e;
              const { rlmParentHistory: _marker, ...metadata } = e.metadata ?? {};
              return { ...e, metadata };
            });
          };
        }
        if (prop !== "commit") return typeof value === "function" ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          const appended = ((args[0] as { appends?: { events: StoredEvent[] }[] }).appends ?? []).flatMap((a) => a.events);
          await self.beforeCommit?.(appended);
          const outcome = (await (value as (...a: unknown[]) => Promise<{ events: StoredEvent[] }>).apply(target, args)) as { events: StoredEvent[] };
          self.committedBatches.push(outcome.events ?? []);
          for (const event of outcome.events ?? []) {
            clock.eventTick.set(event.eventId, clock.now());
            self.shadow.set(event.eventId, structuredClone(event));
          }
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
    const getAdmitAndStart = () => async (parentRunId: string, facts: import("../src/rlm-invocation.ts").AdmitFacts, parentCancelledNow: boolean): Promise<unknown> => {
      if (self.failStarts > 0) {
        self.failStarts--;
        throw new Error("the start never happened");
      }
      return this.rt.admitAndStartRlmChild(parentRunId, facts, parentCancelledNow);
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
    const component = createRlmComponent({ registry: this.registry, getService, getStore, getStartChild, getAdmitAndStart } as never);
    const agent = createRlmAgent({ registry: this.registry, getService, getStore } as never);
    this.rt = await createRuntime({ store: { store: this.store }, policy, actions, agents: [mailboxParent, agent], components: [component, whoami] });
  }
  async close(): Promise<void> {
    await this.rt?.close().catch(() => undefined);
    if (this.pg) {
      await this.pg.dropSchema().catch(() => undefined);
      await this.pg.close().catch(() => undefined);
    } else await (this.inner as { close?: () => Promise<void> } | undefined)?.close?.().catch(() => undefined);
  }
  async restart(): Promise<void> {
    await this.rt.close().catch(() => undefined);
    await this.open();
  }
  /**
   * I5, replay half: a fresh runtime over the same store. For every attempt whose outcome was accepted before the crash, the
   * recovery must call no provider again and any completion must carry the accepted status.
   */
  async restartChecked(context: string): Promise<void> {
    const accepted = new Map<string, { status: string; terminal?: { kind?: string } }>();
    for (let p = 0; p < this.parents.length; p++) {
      for (const e of await this.control(p)) {
        const m = (e.metadata ?? {}) as { invocationId?: string; childRunId?: string; status?: string; terminal?: { kind?: string } };
        if (e.eventType === "rlm.outcome.accepted" && m.invocationId && m.status) {
          const admitted = (await this.control(p)).find((x) => x.eventType === "rlm.admitted" && (x.metadata as { invocationId?: string } | null)?.invocationId === m.invocationId);
          const childRunId = (admitted?.metadata as { childRunId?: string } | undefined)?.childRunId;
          if (childRunId) accepted.set(childRunId, { status: m.status, ...(m.terminal ? { terminal: m.terminal } : {}) });
        }
      }
    }
    const invokesBefore = new Map<string, number>();
    for (const c of this.provider.calls) if (c.kind === "invoke") invokesBefore.set(c.child, (invokesBefore.get(c.child) ?? 0) + 1);
    await this.restart();
    await this.settle();
    for (const [childRunId, { status, terminal }] of accepted) {
      const after = this.provider.calls.filter((c) => c.kind === "invoke" && c.child === childRunId).length;
      if (after !== (invokesBefore.get(childRunId) ?? 0)) throw new Error(`I5: replay of ${childRunId} (outcome ${status} already accepted) called provider.invoke ${after - (invokesBefore.get(childRunId) ?? 0)} more time(s) [${context}]`);
      const view = await this.rt.service.getRun(alice, { runId: childRunId }).catch(() => undefined);
      if (view && ["completed", "failed", "cancelled"].includes(view.status)) {
        if (terminal?.kind === "complete") {
          if (view.status !== "completed") throw new Error(`I5: replay of ${childRunId} finished as ${view.status}, its accepted terminal is complete (${status}) [${context}]`);
          const out = (view.output as { status?: string } | null)?.status;
          if (out !== status) throw new Error(`I5: replay of ${childRunId} completed as ${out}, its accepted outcome is ${status} [${context}]`);
        } else if (terminal?.kind === "provider-refused" || terminal?.kind === "ambiguous-no-outcome" || terminal?.kind === "ambiguous-contradiction") {
          if (view.status !== "failed") throw new Error(`I5: replay of ${childRunId} finished as ${view.status}, its accepted terminal ${terminal.kind} must fail [${context}]`);
        }
      }
    }
  }
  async addParent(): Promise<number> {
    const run = await this.rt.service.startRun(alice, { agent: "agent.parent", input: {}, idempotencyKey: `parent-${this.parents.length}` });
    this.parents.push(run.runId);
    this.next.push(0);
    await this.waitCmd(this.parents.length - 1, 0);
    return this.parents.length - 1;
  }
  async addLegacyParent(): Promise<number> {
    const idx = await this.addParent();
    this.legacyParents.add(this.parents[idx]!);
    return idx;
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
    // The runtime's own quiescence is the only reliable synchronization: idle() resolves exactly when
    // there is no in-flight delivery, no pending outbox item and every projection has caught up. The
    // suite previously raced idle() against a fixed sleep, which on PostgreSQL could return before a
    // delivery landed and let an assertion read a fact that had not happened yet. A deliberately hung
    // provider invoke (the "hang" plan that only resolves on abort) can keep idle() from ever finishing,
    // so its timeout falls back to a commit-quiet window rather than failing.
    try {
      await this.rt.idle(3_000);
      return;
    } catch {
      // idle() is unreachable because a hung provider effect is still outstanding: fall through.
    }
    let last = this.clock.n;
    for (let i = 0; i < 60; i++) {
      await Promise.race([this.rt.idle(300).catch(() => undefined), sleep(200)]);
      await sleep(20);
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
      attempts.push({ inv, parent: p, childRunId, task: String(meta(e).taskKey ?? "?"), admittedPos: idx, ...(intendedIdx >= 0 ? { intendedPos: intendedIdx } : {}), withdrawnBeforeIntent: intendedIdx >= 0 && withdrawnIdx >= 0 && withdrawnIdx < intendedIdx, started: events.filter((x) => x.eventType === "rlm.child.started" && meta(x).childRunId === childRunId).length });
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
  // I1: no attempt of the same task was unresolved or live at the provider when another was admitted.
  for (const b of attempts) {
    const admitted = streams[b.parent]![b.admittedPos]!;
    const tB = tick(admitted);
    for (const a of attempts) {
      if (a === b || a.parent !== b.parent || a.task !== b.task) continue;
      const tA = tick(streams[a.parent]![a.admittedPos]!);
      if (tA >= tB) continue;
      const releasedAt = streams[a.parent]!.some((e) => {
        const m = (e.metadata ?? {}) as { invocationId?: string; observed?: string; outcome?: string };
        if (m.invocationId !== a.inv || tick(e) > tB) return false;
        return e.eventType === "rlm.dispatch.aborted"
          || (e.eventType === "rlm.outcome.accepted" && m.observed === "terminal")
          || (e.eventType === "rlm.cancel.settled" && (m.outcome === "cancelled" || m.outcome === "not-dispatched"));
      });
      if (!releasedAt) fail(`I1: attempt ${b.inv} admitted while ${a.inv} of the same task was still unresolved`);
      const call = invokes.find((c) => c.child === a.childRunId);
      if (!call || call.start > tB) continue;
      const cancelled = w.provider.calls.find((c) => c.kind === "cancel" && c.child === a.childRunId && c.ok && (c.end ?? Infinity) <= tB);
      const ended = call.remoteEnd !== undefined && call.remoteEnd <= tB;
      if (!ended && !cancelled) fail(`I1: attempt ${b.inv} admitted while ${a.inv} of the same task was live at the provider`);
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
  // I3 (full): every rlm child run is an admitted attempt, bound exactly once, runs as the admitted principal (id AND kind) and
  // from the admitted request. And no admitted attempt is bound twice, whether or not its run is still listed.
  const runs = await w.rt.service.listRuns(alice, {});
  const rlmRuns = runs.filter((r) => r.agent === RLM_AGENT_ID);
  for (const a of attempts) {
    if (a.started > 1) fail(`I3: ${a.inv} was bound ${a.started} times`);
    const admitEv = streams[a.parent]![a.admittedPos]!;
    const batch = w.committedBatches.find((events) => events.some((e) => e.eventId === admitEv.eventId));
    if (batch) {
      const admitIdx = batch.findIndex((e) => e.eventId === admitEv.eventId);
      const boundIdx = batch.findIndex((e) => e.eventType === "rlm.child.started" && e.metadata?.childRunId === a.childRunId);
      const runStartIdx = batch.findIndex((e) => e.eventType === "run.started" && e.runId === a.childRunId);
      if (boundIdx < 0 || runStartIdx < 0 || admitIdx > boundIdx) {
        fail(`I3: ${a.inv} admission, child binding, and run.started did not commit atomically in order`);
      }
    }
  }
  for (const run of rlmRuns) {
    const a = attempts.find((x) => x.childRunId === run.runId);
    if (!a) {
      fail(`I3: rlm child ${run.runId} has no admission`);
      continue;
    }
    if (a.started !== 1) fail(`I3: child of ${a.inv} was bound ${a.started} times`);
    const first = (await w.store.readStream(`run-${run.runId}`))[0]!;
    if (first.eventType !== "run.started") fail(`I3: child ${run.runId} does not begin with run.started`);
    const admitted = streams[a.parent]![a.admittedPos]!;
    const am = (admitted.metadata ?? {}) as { principalId?: string; principalKind?: string };
    const m = first.metadata as { startedBy?: string; startedByKind?: string };
    if (m.startedBy !== am.principalId || m.startedByKind !== am.principalKind) fail(`I3: child ${run.runId} runs as ${m.startedBy}:${m.startedByKind}, the admitted principal is ${am.principalId}:${am.principalKind}`);
    if (am.principalKind !== "agent") fail(`I3: ${a.inv} admitted a ${am.principalKind} principal, not an agent`);
    const wantInput = (admitted.payload as { request?: unknown } | null)?.request;
    const gotInput = (first.payload as { input?: unknown } | null)?.input;
    if (wantInput !== undefined && first.payload !== null && JSON.stringify(canon(gotInput)) !== JSON.stringify(canon(wantInput))) fail(`I3: child ${run.runId} input differs from the admitted request`);
  }
  // I5 (output half): every completed child's output equals its accepted outcome, and a completion needs an accepted outcome.
  for (const run of rlmRuns.filter((r) => r.status === "completed")) {
    const a = attempts.find((x) => x.childRunId === run.runId);
    if (!a) continue;
    const accepted = streams[a.parent]!.find((e) => e.eventType === "rlm.outcome.accepted" && (e.metadata as { invocationId?: string } | null)?.invocationId === a.inv);
    if (!accepted) {
      fail(`I5: ${a.inv} completed with no accepted outcome`);
      continue;
    }
    const want = (accepted.metadata as { status?: string }).status;
    const got = (run.output as { status?: string } | null)?.status;
    if (want === undefined || got !== want) fail(`I5: ${a.inv} completed as ${got} but its accepted outcome is ${want}`);
  }
  await checkErasureInvariance(w, context);
}

const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canon(x)])) : v);

/** The signature of a decision: events (type and non-erasable metadata, plus planned payload) or the refusal code. */
function signature(d: ReturnType<typeof decide>): string {
  if (d instanceof Refusal) return `refused:${d.code}`;
  return JSON.stringify(canon({ events: d.events.map((e) => ({ t: e.eventType, m: e.metadata })), attempt: d.attempt?.invocationId ?? null }));
}

/**
 * I6 as a differential: the same parent history folded three ways (as first written, as stored now, and with every payload
 * erased) must decide every next command identically. Erasure changes content, never a decision.
 */
async function checkErasureInvariance(w: World, context: string): Promise<void> {
  for (let p = 0; p < w.parents.length; p++) {
    const stored = await w.control(p);
    const full = stored.map((e) => w.shadow.get(e.eventId) ?? e);
    const erased = stored.map((e) => ({ ...e, payload: null, erasure: { reason: "model", erasedAt: "2026-01-01T00:00:00Z" } }) as StoredEvent);
    const states: [string, ParentState][] = [["written", foldParent(full)], ["stored", foldParent(stored)], ["erased", foldParent(erased)]];
    const base = states[0]![1];
    const ids = new Set<string>([...INVS, ...base.attempts.keys()]);
    const commands: Command[] = [{ kind: "CancelParent", reason: "diff" }, { kind: "Revoke", key: "*", reason: "diff" }, { kind: "ImportLegacy", attempts: [], revoked: [], source: "diff" }];
    for (const inv of ids) {
      const held = base.attempts.get(inv);
      const fp = held?.requestFingerprint ?? "fp";
      const child = held?.childRunId ?? "child";
      commands.push(
        { kind: "StartChild", invocationId: inv },
        { kind: "IntendDispatch", invocationId: inv, requestFingerprint: fp, childRunId: child },
        { kind: "IntendDispatch", invocationId: inv, requestFingerprint: "other", childRunId: child },
        { kind: "RecordDispatchAborted", invocationId: inv, reason: "diff" },
        { kind: "ClassifyOperator", invocationId: inv, classification: { kind: "result", override: false } },
        { kind: "ClassifyProvider", invocationId: inv, tied: true, status: "completed" },
        { kind: "AcceptOutcome", invocationId: inv, status: "completed", observed: "terminal" },
        { kind: "AcceptOutcome", invocationId: inv, status: "failed", observed: "operator" },
        { kind: "RecordOperatorDisposition", invocationId: inv, disposition: "result" },
        { kind: "RequestCancel", invocationId: inv, reason: "diff" },
        { kind: "SettleCancel", invocationId: inv, outcome: "cancelled" },
        { kind: "SettleCancel", invocationId: inv, outcome: "failed", errorClass: "Error" },
        { kind: "EnsureRevokedCancel", invocationId: inv },
        { kind: "ReleaseLegacy", invocationId: inv },
        { kind: "Revoke", key: inv, reason: "diff" },
      );
      for (const task of TASKS) {
        for (const attempt of [1, 2]) {
          for (const parentCancelledNow of [false, true]) {
            const facts = { invocationId: inv, attempt, childRunId: held?.childRunId ?? `new-${inv}`, taskKey: `task:${task}`, providerId: "model-provider", requestFingerprint: held?.requestFingerprint ?? `fp-${task}`, principalId: "alice", principalKind: "agent", caseContextFingerprint: "cc", depth: 1, admittedAt: "2026-01-01T00:00:00Z", budgetLimit: "unknown" as const, request: { task } as unknown as Json };
            commands.push({ kind: "Admit", parentCancelledNow, facts }, { kind: "AdmitAndStart", parentCancelledNow, facts });
          }
        }
      }
    }
    for (const [name, state] of states.slice(1)) {
      for (const inv of ids) {
        const a = base.attempts.get(inv);
        const b = state.attempts.get(inv);
        if (JSON.stringify(canon(a?.accepted ?? null)) !== JSON.stringify(canon(b?.accepted ?? null))) {
          throw new Error(`I6: accepted outcome for ${inv} differs on ${name} history [${context}]`);
        }
      }
    }
    for (const command of commands) {
      const [, ref] = states[0]!;
      const want = signature(decide(ref, command));
      for (const [name, state] of states.slice(1)) {
        const got = signature(decide(state, command));
        if (got !== want) throw new Error(`I6: ${command.kind}(${JSON.stringify(command).slice(0, 160)}) decides ${want} on the history as written but ${got} on the ${name} history [${context}]`);
      }
    }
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
      const stillLive = call !== undefined && (call.remoteEnd === undefined || call.remoteEnd > cancelTick);
      if (cancelIdx >= 0 && a.intendedPos !== undefined && a.intendedPos < cancelIdx && stillLive && !w.provider.calls.some((c) => c.kind === "cancel" && c.child === a.childRunId && (c.start > cancelTick || c.end === undefined || c.end > cancelTick))) throw new Error(`I7: ${a.inv} dispatched but its provider was never sent a cancel after the parent was cancelled [${context}]`);
    }
  }
  for (let p = 0; p < streams.length; p++) {
    const events = streams[p]!;
    for (const revoke of events.filter((e) => e.eventType === "rlm.revoked")) {
      const key = revoke.metadata?.key;
      const tick = w.clock.eventTick.get(revoke.eventId) ?? 0;
      const revokeIdx = events.indexOf(revoke);
      for (const a of attempts.filter((x) => x.parent === p && (key === "*" || key === x.inv))) {
        const call = w.provider.calls.find((c) => c.kind === "invoke" && c.child === a.childRunId);
        const live = call !== undefined && call.start < tick && (call.remoteEnd === undefined || call.remoteEnd > tick);
        if (a.intendedPos !== undefined && a.intendedPos < revokeIdx && live && !w.provider.calls.some((c) => c.kind === "cancel" && c.child === a.childRunId && (c.start > tick || c.end === undefined || c.end > tick))) {
          throw new Error(`I7: ${a.inv} was live at revocation but no provider cancellation was active or delivered afterwards [${context}]`);
        }
      }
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
  | { t: "armCrash" }
  | { t: "operator"; mode: "result" | "failure" | "empty" | "override" }
  | { t: "erase"; kind: "admitted" | "outcome" | "intent" | "any" | "runInput" }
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
    fc.constant({ t: "armCrash" as const }),
    fc.record({ t: fc.constant("operator" as const), mode: fc.constantFrom("result" as const, "failure" as const, "empty" as const, "override" as const) }),
    fc.record({ t: fc.constant("erase" as const), kind: fc.constantFrom("admitted" as const, "outcome" as const, "intent" as const, "any" as const, "runInput" as const) }),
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
      return w.restartChecked("restart op");
    case "armCrash": {
      // The next completion commit of an rlm child never happens (a crash after the outcome was accepted); a later restart replays it.
      w.beforeCommit = async (events) => {
        if (events.some((e) => e.eventType === "run.completed" && (e.metadata as { agent?: string } | null)?.agent === RLM_AGENT_ID)) {
          w.beforeCommit = undefined;
          throw new Error("crash before the completion commit");
        }
      };
      return;
    }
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
      if (op.kind === "runInput") {
        const rlm = (await w.rt.service.listRuns(alice, {})).find((r) => r.agent === RLM_AGENT_ID);
        const first = rlm ? (await w.store.readStream(`run-${rlm.runId}`))[0] : undefined;
        if (first && !first.erasure) await w.rt.erase(first.eventId, "model erasure", { id: "alice", kind: "user" }).catch(() => undefined);
        return;
      }
      const want = op.kind === "admitted" ? "rlm.admitted" : op.kind === "intent" ? "rlm.dispatch.intended" : "rlm.outcome.accepted";
      for (let p = 0; p < w.parents.length; p++) {
        const target = (await w.control(p)).find((e) => (op.kind === "any" ? e.payload !== null : e.eventType === want) && !e.erasure);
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
/** The time the property may take: 600 s for the CI run; a longer local run raises RLM_MODEL_BUDGET_MS with RLM_MODEL_RUNS. */
const BUDGET_MS = Number(process.env.RLM_MODEL_BUDGET_MS ?? 600_000);

describe("RLM invocation lifecycle: model-based invariants at ground truth", () => {
  test(`I1-I7 hold over interleavings of every entry point (seed ${SEED}, ${RUNS} runs)`, async () => {
    let executed = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 14 }), fc.array(fc.constantFrom<Plan>("complete", "complete", "hang", "lost", "hostile", "accessor", "mutate", "running"), { minLength: 4, maxLength: 4 }), async (ops, plans) => {
        executed++;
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
          // Delivery is a promise about what happens in the end: a restarted worker finds what is left to deliver in a scan
          // that idle() does not wait for.
          await eventually("the cancels", () => checkCancelDelivery(w, "end").then(() => true, () => false)).catch(() => checkCancelDelivery(w, "end"));
        } finally {
          await w.close();
        }
      }),
      { seed: SEED, numRuns: RUNS, interruptAfterTimeLimit: BUDGET_MS },
    );
    // fast-check ends an interrupted property silently as a pass: a run that did not reach its numRuns is a failure, never a pass.
    expect(executed).toBe(RUNS);
  }, BUDGET_MS + 300_000);
});

// ── the round-6 findings, as named regression examples (each red on 534b694) ──────────────────────────────

async function child(w: World, parentIdx: number, inv: string): Promise<string | undefined> {
  const e = (await w.control(parentIdx)).find((x) => x.eventType === "rlm.admitted" && (x.metadata as { invocationId?: string } | null)?.invocationId === inv);
  return (e?.metadata as { childRunId?: string } | undefined)?.childRunId;
}
const admittedFor = async (w: World, p: number, inv: string): Promise<boolean> => (await child(w, p, inv)) !== undefined;

// Q51 cutover: historical rlm.legacy.imported rows are seeded directly (as a pre-cutover log
// would already contain them) instead of minted through the retired ImportLegacy command.
// Folding them is preserved; minting new ones is refused in rlm-invocation decide().
const seedHistoricalLegacyImport = async (w: World, p: number, spec: { attempts: readonly { invocationId: string; childRunId: string; providerId: string; verified?: boolean }[]; revokedKeys?: readonly string[]; reasons?: Record<string, string>; ambiguous?: boolean }): Promise<void> => {
  const parent = w.parents[p]!;
  const first = (await w.store.readStream(`run-${parent}`))[0]!;
  const streamId = `rlm-control/${parent}`;
  await w.store.commit({
    appends: [{
      streamId,
      expectedVersion: await w.store.streamVersion(streamId),
      events: [{
        eventType: "rlm.legacy.imported", schemaVersion: 1, occurredAt: "2026-01-01T00:00:00Z",
        tenant: first.tenant, correlationId: first.correlationId, causationId: first.eventId,
        runId: parent, scopeId: first.scopeId,
        payload: { reasons: spec.reasons ?? {} },
        metadata: { importVersion: 2, source: "historical pre-cutover row (seeded)", ambiguous: spec.ambiguous ?? true, attempts: spec.attempts as unknown as Json, revokedKeys: [...(spec.revokedKeys ?? [])] },
      }],
    }],
  });
};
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

  const seedAdmitted = async (w: World, p: number, inv: string, task: string): Promise<string> => {
    const parent = w.parents[p]!;
    const childRunId = crypto.randomUUID();
    const request = childInputOf(w, p, inv, task);
    const { requestFingerprint: fp, taskKeyOf } = await import("../src/rlm-invocation.ts");
    await execute(w.store, parent, {
      kind: "Admit",
      parentCancelledNow: false,
      facts: {
        invocationId: inv, attempt: 1, childRunId, taskKey: taskKeyOf({ purpose: task, acceptance: ["done"], contextRefs: [`ctx/${task}`] }),
        providerId: "model-provider", requestFingerprint: fp(request), principalId: "alice", principalKind: "agent",
        caseContextFingerprint: (await import("@godspeedai/cognate-events")).fingerprint(null), depth: 1,
        admittedAt: new Date().toISOString(), budgetLimit: "unknown", request,
      },
    });
    return childRunId;
  };

  test("#1 a public start cannot claim a pending admission, whatever principal it presents", async () => {
    const w = await fresh();
    w.failStarts = 1000; // every worker's start attempt fails: the admission stays pending
    await seedAdmitted(w, 0, "a", "t1");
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
    w.legacyParents.add(w.parents[0]!);
    w.legacyParents.add(w.parents[1]!);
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
    await eventually("provider cancel through the invocation", async () => w.provider.calls.some((x) => x.kind === "cancel" && x.child === c), 15000);
    expect(w.provider.calls.some((x) => x.kind === "cancel" && x.child === c)).toBe(true);
  });

  // WITNESS (design ADR-0014): a settlement write that fails must be reported, not thrown. The provider
  // has already been told to stop; failing the operator's call would claim a stop that happened did not.
  test("a lost settlement write is reported as pending, not thrown, and the stop still lands", async () => {
    const w = await fresh(1);
    const parent = w.parents[0]!;
    w.provider.plans.set("a", "hang");
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    const childRunId = (await child(w, 0, "a"))!;
    await eventually("provider entry", async () => w.provider.calls.some((c) => c.kind === "invoke" && c.child === childRunId));
    // Lose every settlement write until after the call: the response must be computed while the
    // settlement is still unwritten, so the pending witness does not depend on a store's retry cadence.
    let loseSettles = true;
    let lost = 0;
    w.beforeCommit = async (events) => {
      if (loseSettles && events.some((e) => e.eventType === "rlm.cancel.settled")) {
        lost += 1;
        throw new Error("settlement write lost");
      }
    };
    const out = (await w.rt.service.invoke(alice, {
      capability: RLM_CAPABILITIES.cancel,
      input: { parentRunId: parent, invocationId: "a", reason: "operator stop" } as unknown as Json,
    })) as { providerCancel?: string };
    expect(lost).toBeGreaterThanOrEqual(1);
    expect(out.providerCancel).toBe("pending");
    // The background pass recovers: the invocation settles, and the provider was told at least once.
    loseSettles = false;
    // Recovery from the recorded loss is the next reconcile pass; a worker restart reconciles every
    // unfinished transition, which is the deterministic way to exercise it without waiting on a sweep.
    await w.restart();
    await eventually("settled cancel", async () => (await readParent(w.store, parent)).attempts.get("a")?.cancel?.settled?.outcome === "cancelled", 15_000);
    expect(w.provider.calls.some((c) => c.kind === "cancel" && c.child === childRunId && c.ok)).toBe(true);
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
    await eventually("parent cancel delivered to the dispatched attempt", async () => w.provider.calls.some((x) => x.kind === "cancel" && x.child === c), 15000);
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
    await seedAdmitted(w, 0, "a", "t1");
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
    w.failStarts = 0;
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

  test("revocation of a live dispatched attempt durably requests and delivers provider cancellation", async () => {
    const w = await fresh(1);
    w.provider.plans.set("a", "hang");
    await w.invoke(0, "a", "t1", 1);
    const runId = (await child(w, 0, "a"))!;
    await eventually("provider entry", async () => w.provider.calls.some((c) => c.kind === "invoke" && c.child === runId));
    await revokeRlmGrant(w.rt, alice, w.parents[0]!, "a", "withdrawn");
    const events = await w.control(0);
    const revoke = events.find((e) => e.eventType === "rlm.revoked")!;
    const requested = events.find((e) => e.eventType === "rlm.cancel.requested" && e.metadata?.invocationId === "a");
    expect(requested).toBeDefined();
    expect(requested!.streamSequence).toBe(revoke.streamSequence + 1);
    const tick = w.clock.eventTick.get(revoke.eventId)!;
    await eventually("provider cancellation after revocation", async () => w.provider.calls.some((c) => c.kind === "cancel" && c.child === runId && c.start > tick));
  });

  test("a refused invocation replays the same terminal failure after an accepted outcome", async () => {
    const baseline = await fresh(1);
    baseline.provider.plans.set("a", "refusal");
    await baseline.invoke(0, "a", "t1", 1);
    const baselineId = (await child(baseline, 0, "a"))!;
    await eventually("baseline refusal failure", async () => (await baseline.rt.service.getRun(alice, { runId: baselineId })).status === "failed");
    const expected = await baseline.rt.service.getRun(alice, { runId: baselineId });
    const w = new World();
    try {
      await w.open();
      await w.addParent();
      w.provider.plans.set("a", "refusal");
      let crashed = false;
      w.beforeCommit = async (events) => {
        if (!crashed && events.some((e) => e.eventType === "run.failed")) {
          crashed = true;
          throw new Error("crash before terminal failure");
        }
      };
      await w.invoke(0, "a", "t1", 1);
      await w.settle();
      await eventually("the crash hook observed run.failed", async () => crashed, 15000);
      expect(crashed).toBe(true);
      const runId = (await child(w, 0, "a"))!;
      await eventually("the accepted outcome recorded", async () => (await w.control(0)).some((e) => e.eventType === "rlm.outcome.accepted"), 15000);
      const invokes = w.provider.calls.filter((c) => c.kind === "invoke").length;
      const inspects = w.provider.inspectCalls;
      w.beforeCommit = undefined;
      await w.restart();
      await eventually("replayed refusal failure", async () => (await w.rt.service.getRun(alice, { runId })).status === "failed", 15000);
      const actual = await w.rt.service.getRun(alice, { runId });
      expect({ status: actual.status, error: actual.error, output: actual.output }).toEqual({ status: expected.status, error: expected.error, output: expected.output });
      expect(w.provider.calls.filter((c) => c.kind === "invoke")).toHaveLength(invokes);
      expect(w.provider.inspectCalls).toBe(inspects);
    } finally { await w.close(); }
  });

  test("#19 a crash between the accepted outcome and the run's completion: a fresh runtime replays the outcome, calls no provider, and completes with the accepted status", async () => {
    const w = await fresh();
    let crashed = false;
    let rlmRun: string | undefined;
    w.beforeCommit = async (events) => {
      const done = events.find((e) => e.eventType === "run.completed" && e.runId !== undefined && e.runId !== null && (e.metadata as { agent?: string } | null)?.agent === RLM_AGENT_ID);
      if (done && !crashed) {
        crashed = true;
        rlmRun = done.runId as string;
        throw new Error("crash before the completion commit");
      }
    };
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    expect(crashed).toBe(true);
    if (rlmRun === undefined) throw new Error("crash did not capture the RLM child run ID");
    const childRunId: string = rlmRun;
    w.beforeCommit = undefined;
    const invokesBefore = w.provider.calls.filter((c) => c.kind === "invoke").length;
    expect(invokesBefore).toBe(1);
    expect((await w.control(0)).some((e) => e.eventType === "rlm.outcome.accepted")).toBe(true);
    const accepted = (await w.control(0)).find((e) => e.eventType === "rlm.outcome.accepted")!;
    const acceptedStatus = (accepted.metadata as { status: string }).status;
    expect(acceptedStatus).toBe("completed");
    const recoveryInvokes: string[] = [];
    const facade = new Proxy(w.provider, {
      get(target, property) {
        if (property === "invoke") return (...args: Parameters<ModelProvider["invoke"]>) => {
          recoveryInvokes.push(args[2].runId);
          return target.invoke(...args);
        };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    w.registry = createRlmRegistry();
    w.registry.register({ provider: facade, label: "recovery", ...({ availability: { status: "available" } } as object) });
    await w.restartChecked("crash window");
    await w.settle();
    expect(recoveryInvokes).toEqual([]);
    expect(w.provider.calls.filter((c) => c.kind === "invoke").length).toBe(invokesBefore);
    await eventually("replayed child completion", async () => (await w.rt.service.getRun(alice, { runId: childRunId })).status === "completed");
    const view = await w.rt.service.getRun(alice, { runId: childRunId });
    expect(view.output).toEqual({ runId: childRunId, status: acceptedStatus });
    expect(recoveryInvokes).toEqual([]);
    await checkInvariants(w, "crash window");
  });

  test("accepted outcome replays after child input erasure without provider activity", async () => {
    const w = await fresh(1);
    let crashed = false;
    let childId: string | undefined;
    w.beforeCommit = async (events) => {
      const done = events.find((e) => e.eventType === "run.completed" && e.metadata?.agent === RLM_AGENT_ID);
      if (done && !crashed) { crashed = true; childId = done.runId ?? undefined; throw new Error("crash before child completion"); }
      if (crashed && events.some((e) => e.eventType === "run.failed" && e.runId === childId)) throw new Error("process stopped before terminal write");
    };
    await w.invoke(0, "a", "t1", 1);
    await eventually("accepted-outcome crash", async () => crashed);
    if (!childId) throw new Error("child id not captured");
    const runId: string = childId;
    const accepted = (await w.control(0)).find((e) => e.eventType === "rlm.outcome.accepted")!;
    expect(accepted).toBeDefined();
    const status = accepted.metadata?.status;
    if (typeof status !== "string") throw new Error("accepted status missing");
    const invokes = w.provider.calls.filter((c) => c.kind === "invoke").length;
    const inspects = w.provider.inspectCalls;
    await w.rt.close();
    w.beforeCommit = undefined;
    const started = (await w.store.readStream(`run-${runId}`))[0]!;
    await w.store.erasePayload(started.eventId, "privacy", "alice");
    await w.open();
    await eventually("completion from accepted metadata", async () => (await w.rt.service.getRun(alice, { runId })).status === "completed", 15000);
    const recovered = await w.rt.service.getRun(alice, { runId });
    expect(recovered.output).toEqual({ runId, status });
    expect(w.provider.calls.filter((c) => c.kind === "invoke")).toHaveLength(invokes);
    expect(w.provider.inspectCalls).toBe(inspects);
    expect((await w.store.getEvent(started.eventId))?.payload).toBeNull();
  });

  for (const variant of ["missing-locator", "wrong-principal"] as const) {
    test(`erased child input with ${variant} stays unresolved without provider calls`, async () => {
      world = new World();
      const w = world;
      await w.init();
      const inner = w.store;
      let target: string | undefined;
      w.store = new Proxy(inner, { get(store, property) {
        if (property === "readStream") return async (stream: string, options?: { afterSequence?: number; limit?: number }) => {
          const events = await store.readStream(stream, options);
          if (!target || stream !== `run-${target}`) return events;
          return events.map((event) => {
            if (event.eventType !== "run.started") return event;
            const { rlmParentRunId: _parent, rlmInvocationId: _invocation, ...rest } = event.metadata ?? {};
            return { ...event, metadata: variant === "missing-locator" ? rest : { ...event.metadata, startedBy: "other" } };
          });
        };
        const value = Reflect.get(store, property, store);
        return typeof value === "function" ? value.bind(store) : value;
      } });
      await w.open();
      await w.addParent();
      let crashed = false;
      w.beforeCommit = async (events) => {
        const done = events.find((e) => e.eventType === "run.completed" && e.metadata?.agent === RLM_AGENT_ID);
        if (done && !crashed) { crashed = true; target = done.runId ?? undefined; throw new Error("crash before child completion"); }
        if (crashed && events.some((e) => e.eventType === "run.failed" && e.runId === target)) throw new Error("process stopped before terminal write");
      };
      await w.invoke(0, "a", "t1", 1);
      await eventually("accepted-outcome crash", async () => crashed);
      if (!target) throw new Error("child id not captured");
      const runId: string = target;
      const invokes = w.provider.calls.filter((c) => c.kind === "invoke").length;
      const inspects = w.provider.inspectCalls;
      await w.rt.close();
      w.beforeCommit = undefined;
      const started = (await inner.readStream(`run-${runId}`))[0]!;
      await inner.erasePayload(started.eventId, "privacy", "alice");
      await w.open();
      await w.settle();
      const terminal = await w.rt.service.getRun(alice, { runId });
      if (["completed", "failed", "cancelled"].includes(terminal.status)) throw new Error(`unexpected terminal ${terminal.status}: ${terminal.error}`);
      expect(w.provider.calls.filter((c) => c.kind === "invoke")).toHaveLength(invokes);
      expect(w.provider.inspectCalls).toBe(inspects);
    });
  }

  test("inspection retains accepted failure status after completed output erasure", async () => {
    const w = await fresh(1);
    w.provider.plans.set("a", "lost");
    await w.invoke(0, "a", "t1", 1);
    const runId = (await child(w, 0, "a"))!;
    await eventually("ambiguous continuation", async () => (await w.rt.service.listContinuations(alice, { runId, status: "OPEN" })).some((c) => c.type === "ambiguous-invocation"));
    await apply(w, { t: "operator", mode: "failure" });
    await eventually("reconciled child completion", async () => (await w.rt.service.getRun(alice, { runId })).status === "completed");
    const accepted = (await w.control(0)).find((e) => e.eventType === "rlm.outcome.accepted")!;
    expect(accepted.metadata?.status).toBe("failed");
    const completed = (await w.store.readStream(`run-${runId}`)).find((e) => e.eventType === "run.completed")!;
    await w.store.erasePayload(completed.eventId, "privacy", "alice");
    const view = await w.rt.service.invoke(alice, { capability: RLM_CAPABILITIES.inspect, input: { parentRunId: w.parents[0]!, invocationId: "a" } });
    expect(view).toMatchObject({ status: "failed" });
    expect((await w.store.getEvent(completed.eventId))?.payload).toBeNull();
  });

  // ── the CodeRabbit round on the aggregate head ──────────────────────────────────────────────────────────

  test("#20 (Q51 setup change) a historical imported legacy revocation keeps its reason in the erasable payload; the fold still enforces the revocation after erasure", async () => {
    const w = await fresh();
    w.legacyParents.add(w.parents[0]!);
    await seedHistoricalLegacyImport(w, 0, { attempts: [], revokedKeys: ["zz"], reasons: { zz: "PRIVATE-REASON-TEXT" } });
    const imported = (await w.control(0)).find((e) => e.eventType === "rlm.legacy.imported")!;
    expect(JSON.stringify(imported.metadata)).not.toContain("PRIVATE-REASON-TEXT");
    expect(JSON.stringify(imported.payload)).toContain("PRIVATE-REASON-TEXT");
    await w.rt.erase(imported.eventId, "privacy", { id: "alice", kind: "user" });
    const state = await readParent(w.store, w.parents[0]!);
    expect(state.revoked.has("zz")).toBe(true);
    await w.invoke(0, "zz", "t1", 1);
    await w.settle();
    expect(await admittedFor(w, 0, "zz")).toBe(false);
  });

  test("#21 a legacy child terminal status alone cannot release its provider exclusion", async () => {
    const w = await fresh();
    w.legacyParents.add(w.parents[0]!);
    await seedHistoricalLegacyImport(w, 0, { attempts: [{ invocationId: "old", childRunId: "old-child", providerId: "model-provider" }] });
    const state = await readParent(w.store, w.parents[0]!);
    const facts = (id: string) => ({ invocationId: id, attempt: 1, childRunId: `c-${id}`, taskKey: "task:x", providerId: "model-provider", requestFingerprint: "fp", principalId: "alice", principalKind: "agent", caseContextFingerprint: "cc", depth: 1, admittedAt: "2026-01-01T00:00:00Z", budgetLimit: "unknown" as const, request: {} as Json });
    const again = decide(state, { kind: "Admit", parentCancelledNow: false, facts: facts("old") });
    expect(again instanceof Refusal && again.code).toBe("legacy");
    expect(decide(state, { kind: "Admit", parentCancelledNow: false, facts: facts("fresh") }) instanceof Refusal).toBe(true);
  });

  test("erased legacy state on an unmarked parent leaves admission conservatively blocked", async () => {
    world = new World();
    const w = world;
    await w.init();
    const inner = w.store;
    w.store = new Proxy(inner, { get(target, property) {
      if (property === "readStream") return async (stream: string, ...rest: Parameters<DurableStore["readStream"]> extends [string, ...infer R] ? R : never) => {
        const events = await target.readStream(stream, ...rest);
        if (stream !== `run-${w.parents[0]}`) return events;
        return events.map((e) => {
          if (e.eventType !== "run.started") return e;
          const { rlmParentHistory: _marker, ...metadata } = e.metadata ?? {};
          return { ...e, metadata };
        });
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    await w.open();
    await w.addParent();
    const parent = w.parents[0]!;
    await w.rt.service.updateState(alice, { runId: parent, update: { snapshot: { rlm: { invocations: {} } } }, idempotencyKey: "legacy-erased" });
    const changed = (await w.store.readStream(`run-state-${parent}`))[0]!;
    await w.store.erasePayload(changed.eventId, "privacy", "alice");
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    expect(await admittedFor(w, 0, "a")).toBe(false);
    expect(w.provider.calls.filter((call) => call.kind === "invoke")).toHaveLength(0);
  });

  test("erased state on a modern marked parent does not invent legacy history", async () => {
    const w = await fresh(1);
    const parent = w.parents[0]!;
    await w.rt.service.updateState(alice, { runId: parent, update: { snapshot: { note: "erasable" } }, idempotencyKey: "modern-erased" });
    const changed = (await w.store.readStream(`run-state-${parent}`))[0]!;
    await w.store.erasePayload(changed.eventId, "privacy", "alice");
    await w.invoke(0, "a", "t1", 1);
    expect(await admittedFor(w, 0, "a")).toBe(true);
  });

  for (const providerStatus of ["completed", "running", "foreign"] as const) {
    test(`Q51 cutover (semantic change): legacy ${providerStatus} provider evidence on a verified historical attempt releases nothing`, async () => {
      const w = await fresh(1);
      const parent = w.parents[0]!;
      w.legacyParents.add(parent);
      const oldChild = `old-${providerStatus}`;
      const original = (await w.store.readStream(`run-${parent}`))[0]!;
      await w.store.commit({ appends: [{ streamId: `run-${oldChild}`, expectedVersion: 0, events: [{ eventType: "run.started", schemaVersion: 1, occurredAt: "2026-01-01T00:00:00Z", tenant: original.tenant, correlationId: `rlm:${parent}:old`, causationId: null, runId: oldChild, scopeId: original.scopeId, metadata: { agent: RLM_AGENT_ID, startedBy: "alice", startedByKind: "agent" }, payload: { input: { invocationId: "old", runId: parent, providerId: "model-provider", private: "erasable" } } }] }] });
      const binding = { invocationId: "old", runId: oldChild, providerId: "model-provider", parentRunId: parent, depth: 1, contextDigest: DIGEST, admittedAt: "t", budgetLimit: "unknown", state: "started" };
      await w.rt.service.updateState(alice, { runId: parent, update: { snapshot: { rlm: { invocations: { old: binding } } } }, idempotencyKey: "legacy-bound" });
      await seedHistoricalLegacyImport(w, 0, { attempts: [{ invocationId: "old", childRunId: oldChild, providerId: "model-provider", verified: true }] });
      w.provider.views.set(oldChild, { status: providerStatus === "foreign" ? "running" : providerStatus, invocationId: providerStatus === "foreign" ? "other" : "old", evidence: [], payment: { currency: "time", spent: "unknown", basis: "unmeasured" }, isolation: "process", lastEventAt: "t" });
      if (providerStatus === "foreign") {
        await expect(w.rt.service.invoke(alice, { capability: RLM_CAPABILITIES.cancel, input: { parentRunId: parent, invocationId: "old", reason: "model" } })).rejects.toThrow();
        expect((await readParent(w.store, parent)).attempts.get("old")?.legacyReleased).toBe(false);
        expect(w.provider.calls).toHaveLength(0);
        return;
      }
      if (providerStatus === "running") {
        w.provider.failCancel = true;
        await w.cancelChild(0, "old");
        expect((await readParent(w.store, parent)).attempts.get("old")?.legacyReleased).toBe(false);
        w.provider.failCancel = false;
      }
      if (providerStatus === "completed") {
        // Q51: a tied terminal view no longer mints rlm.legacy.released; the cancel is refused
        // typed and the attempt stays unreleased (foreign/running evidence likewise releases
        // nothing — the running case below still delivers provider cancels, settling only the
        // cancel record, never the legacy exclusion).
        await expect(w.rt.service.invoke(alice, { capability: RLM_CAPABILITIES.cancel, input: { parentRunId: parent, invocationId: "old", reason: "model" } })).rejects.toThrow(/legacy release is retired/);
        expect((await readParent(w.store, parent)).attempts.get("old")?.legacyReleased).toBe(false);
        expect(w.provider.calls.filter((call) => call.kind === "invoke")).toHaveLength(0);
        expect(w.provider.calls.filter((call) => call.kind === "cancel")).toHaveLength(0);
        return;
      }
      await w.rt.service.invoke(alice, { capability: RLM_CAPABILITIES.cancel, input: { parentRunId: parent, invocationId: "old", reason: "model" } });
      expect((await readParent(w.store, parent)).attempts.get("old")?.legacyReleased).toBe(false);
      expect(w.provider.calls.filter((call) => call.kind === "invoke")).toHaveLength(0);
      // ADR-0014: a stop is delivered at least once, so the running case is not an exact count.
      const cancels = w.provider.calls.filter((call) => call.kind === "cancel").length;
      expect(cancels).toBeGreaterThanOrEqual(2);
    });
  }

  test("Q51 cutover (setup change): legacy binding without durable provider corroboration stays unresolved and never settles", async () => {
    const w = await fresh(1);
    const parent = w.parents[0]!;
    w.legacyParents.add(parent);
    const oldChild = "old-uncorroborated";
    const original = (await w.store.readStream(`run-${parent}`))[0]!;
    await w.store.commit({ appends: [{ streamId: `run-${oldChild}`, expectedVersion: 0, events: [{ eventType: "run.started", schemaVersion: 1, occurredAt: "2026-01-01T00:00:00Z", tenant: original.tenant, correlationId: `rlm:${parent}:old`, causationId: null, runId: oldChild, scopeId: original.scopeId, metadata: { agent: RLM_AGENT_ID, startedBy: "alice", startedByKind: "agent" }, payload: { input: { private: "erasable" } } }] }] });
    const legacyStart = (await w.store.readStream(`run-${oldChild}`))[0]!;
    await w.store.erasePayload(legacyStart.eventId, "privacy", "alice");
    const binding = { invocationId: "old", runId: oldChild, providerId: "model-provider", parentRunId: parent, depth: 1, contextDigest: DIGEST, admittedAt: "t", budgetLimit: "unknown", state: "started" };
    await w.rt.service.updateState(alice, { runId: parent, update: { snapshot: { rlm: { invocations: { old: binding } } } }, idempotencyKey: "legacy-uncorroborated" });
    await seedHistoricalLegacyImport(w, 0, { attempts: [{ invocationId: "old", childRunId: oldChild, providerId: "model-provider" }] });
    w.provider.views.set(oldChild, { status: "completed", invocationId: "old", evidence: [], payment: { currency: "time", spent: "unknown", basis: "unmeasured" }, isolation: "process", lastEventAt: "t" });
    await expect(w.rt.service.invoke(alice, { capability: RLM_CAPABILITIES.cancel, input: { parentRunId: parent, invocationId: "old", reason: "model" } })).rejects.toThrow(/ownership cannot be verified/);
    expect((await readParent(w.store, parent)).attempts.get("old")?.legacyReleased).toBe(false);
    expect(w.provider.calls).toHaveLength(0);
  });

  test("Q51 cutover (semantic change): verified legacy stop persists cancel request before provider.cancel and resumes on restart, settling the cancel without releasing the attempt", async () => {
    const w = await fresh(1);
    const parent = w.parents[0]!;
    w.legacyParents.add(parent);
    const oldChild = "old-stop-restart";
    const original = (await w.store.readStream(`run-${parent}`))[0]!;
    await w.store.commit({ appends: [{ streamId: `run-${oldChild}`, expectedVersion: 0, events: [{ eventType: "run.started", schemaVersion: 1, occurredAt: "2026-01-01T00:00:00Z", tenant: original.tenant, correlationId: `rlm:${parent}:old`, causationId: null, runId: oldChild, scopeId: original.scopeId, metadata: { agent: RLM_AGENT_ID, startedBy: "alice", startedByKind: "agent" }, payload: { input: { invocationId: "old", runId: parent, providerId: "model-provider" } } }] }] });
    const binding = { invocationId: "old", runId: oldChild, providerId: "model-provider", parentRunId: parent, depth: 1, contextDigest: DIGEST, admittedAt: "t", budgetLimit: "unknown", state: "started" };
    await w.rt.service.updateState(alice, { runId: parent, update: { snapshot: { rlm: { invocations: { old: binding } } } }, idempotencyKey: "legacy-stop" });
    await seedHistoricalLegacyImport(w, 0, { attempts: [{ invocationId: "old", childRunId: oldChild, providerId: "model-provider", verified: true }] });
    w.provider.views.set(oldChild, { status: "running", invocationId: "old", evidence: [], payment: { currency: "time", spent: "unknown", basis: "unmeasured" }, isolation: "process", lastEventAt: "t" });
    w.provider.failCancel = true;
    await w.cancelChild(0, "old");
    expect((await w.control(0)).some((e) => e.eventType === "rlm.cancel.requested" && e.metadata?.invocationId === "old")).toBe(true);
    expect((await readParent(w.store, parent)).attempts.get("old")?.legacyReleased).toBe(false);
    await w.rt.close();
    w.provider.failCancel = false;
    await w.open();
    await eventually("legacy cancel settlement on restart", async () => (await readParent(w.store, parent)).attempts.get("old")?.cancel?.settled?.outcome === "cancelled", 15000);
    expect((await readParent(w.store, parent)).attempts.get("old")?.legacyReleased).toBe(false);
    expect(w.provider.calls.some((c) => c.kind === "cancel" && c.child === oldChild && c.ok)).toBe(true);
  });

  test("#22 cancelling a planted legacy binding never touches an rlm child of another parent", async () => {
    const w = await fresh();
    w.legacyParents.add(w.parents[0]!);
    w.provider.plans.set("b", "hang");
    await w.invoke(1, "b", "t1", 1);
    await w.settle();
    const other = (await child(w, 1, "b"))!;
    const planted = { invocationId: "zz", runId: other, providerId: "model-provider", parentRunId: w.parents[0], depth: 1, contextDigest: DIGEST, admittedAt: "t", budgetLimit: "unknown", state: "started" };
    await w.rt.service.updateState(alice, { runId: w.parents[0]!, update: { snapshot: { rlm: { invocations: { zz: planted } } } as unknown as Json }, idempotencyKey: "plant-22" });
    await w.cancelChild(0, "zz");
    await w.settle();
    expect((await w.rt.service.getRun(alice, { runId: other })).status).not.toBe("cancelled");
    expect(w.provider.calls.filter((c) => c.kind === "cancel").length).toBe(0);
    expect((await readParent(w.store, w.parents[0]!)).attempts.has("zz")).toBe(false); // Q51: snapshot binding never imported
  });

  test("#23 a closed runtime delivers no effect: its listener is gone and the runtime that takes over acts once", async () => {
    const w = await fresh();
    w.provider.plans.set("a", "hang");
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    await eventually("the runtime dispatched the child", async () => w.provider.calls.some((c) => c.kind === "invoke"), 15000);
    const old = w.rt;
    await old.close();
    await execute(w.store, w.parents[0]!, { kind: "RequestCancel", invocationId: "a", reason: "while no runtime is up" });
    await sleep(150);
    expect(w.provider.calls.filter((c) => c.kind === "cancel").length).toBe(0); // the closed runtime's worker is silent
    await w.open();
    await w.settle();
    await eventually("the new runtime delivers the pending stop from state", async () => (await readParent(w.store, w.parents[0]!)).attempts.get("a")!.cancel?.settled !== undefined, 15000);
  });

  test("#24 a crash after the outcome was accepted, with the provider no longer registered: the child still completes from the accepted outcome", async () => {
    const w = await fresh();
    let crashed = false;
    w.beforeCommit = async (events) => {
      if (!crashed && events.some((e) => e.eventType === "run.completed" && (e.metadata as { agent?: string } | null)?.agent === RLM_AGENT_ID)) {
        crashed = true;
        throw new Error("crash before the completion commit");
      }
    };
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    expect(crashed).toBe(true);
    w.beforeCommit = undefined;
    const runId = (await child(w, 0, "a"))!;
    w.registry = createRlmRegistry(); // the provider is gone when the worker restarts
    await w.restart();
    await eventually("the child to complete from the accepted outcome", async () => (await w.rt.service.getRun(alice, { runId })).status === "completed");
    expect(w.provider.calls.filter((c) => c.kind === "invoke").length).toBe(1);
  });

  test("#25 erased dispatch evidence read back as null parks the child for reconciliation and never invokes again", async () => {
    const w = await fresh();
    let crashed = false;
    w.provider.plans.set("a", "complete");
    w.beforeCommit = async (events) => {
      if (!crashed && events.some((e) => e.eventType === "rlm.outcome.accepted")) {
        crashed = true;
        throw new Error("crash before acceptance");
      }
      if (crashed && events.some((e) => e.eventType === "run.failed" && e.runId === (events.find((x) => x.runId)?.runId ?? ""))) {
        throw new Error("process stopped before terminal write");
      }
    };
    await w.invoke(0, "a", "t1", 1);
    await eventually("acceptance crash", async () => crashed);
    const runId = (await child(w, 0, "a"))!;
    await w.rt.close();
    w.beforeCommit = undefined;
    for (const e of await eventsOf(w, runId)) {
      const step = (e.metadata as { stepId?: string } | null)?.stepId;
      if (step === "step:rlm.dispatch.result" || step === "step:rlm.dispatch.view") await w.store.erasePayload(e.eventId, "privacy", "alice");
    }
    await w.open();
    await eventually("ambiguous continuation after erased dispatch", async () => (await w.rt.service.listContinuations(alice, { runId, status: "OPEN" })).some((c) => c.type === "ambiguous-invocation"), 15000);
    await w.settle();
    const view = await w.rt.service.getRun(alice, { runId });
    expect(String(view.error ?? "")).not.toMatch(/TypeError|Cannot read/);
    expect(w.provider.calls.filter((c) => c.kind === "invoke")).toHaveLength(1);
  });

  test("an already requested child cancellation cannot commit over a winning accepted outcome", async () => {
    const w = await fresh(1);
    w.provider.plans.set("a", "lost");
    await w.invoke(0, "a", "t1", 1);
    const runId = (await child(w, 0, "a"))!;
    await eventually("ambiguous continuation", async () => (await w.rt.service.listContinuations(alice, { runId, status: "OPEN" })).some((c) => c.type === "ambiguous-invocation"));
    let interleaved = false;
    w.beforeCommit = async (events) => {
      if (!interleaved && events.some((e) => e.eventType === "run.cancelled" && e.runId === runId)) {
        interleaved = true;
        await execute(w.store, w.parents[0]!, { kind: "AcceptOutcome", invocationId: "a", status: "completed", observed: "terminal", terminal: { kind: "complete", reconciled: false } });
      }
    };
    await execute(w.store, w.parents[0]!, { kind: "RequestCancel", invocationId: "a", reason: "stop" });
    await eventually("cancel interleaving", async () => interleaved);
    await w.settle();
    w.beforeCommit = undefined;
    const accepted = (await w.control(0)).some((e) => e.eventType === "rlm.outcome.accepted" && e.metadata?.invocationId === "a");
    const cancelled = (await w.store.readStream(`run-${runId}`)).some((e) => e.eventType === "run.cancelled");
    expect(accepted).toBe(false);
    expect(cancelled).toBe(true);
  });

  test("an accepted operator outcome prevents a concurrent child cancellation", async () => {
    const w = await fresh(1);
    w.provider.plans.set("a", "lost");
    await w.invoke(0, "a", "t1", 1);
    const runId = (await child(w, 0, "a"))!;
    await eventually("ambiguous continuation", async () => (await w.rt.service.listContinuations(alice, { runId, status: "OPEN" })).some((c) => c.type === "ambiguous-invocation"));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let completing = false;
    w.beforeCommit = async (events) => {
      if (events.some((e) => e.eventType === "run.completed" && e.runId === runId)) { completing = true; await gate; }
    };
    try {
      await apply(w, { t: "operator", mode: "result" });
      await eventually("accepted completion ready", async () => completing);
      await expect(w.rt.service.cancelRun(alice, { runId, reason: "concurrent cancel", idempotencyKey: "accept-owner" })).rejects.toThrow();
    } finally { w.beforeCommit = undefined; release(); }
    await eventually("accepted child completion", async () => (await w.rt.service.getRun(alice, { runId })).status === "completed");
    expect((await w.store.readStream(`run-${runId}`)).some((e) => e.eventType === "run.cancelled")).toBe(false);
  });

  test("erasing a reconciled provider view after a crash cannot change the operator terminal action", async () => {
    const w = await fresh(1);
    w.provider.plans.set("a", "lost");
    await w.invoke(0, "a", "t1", 1);
    const runId = (await child(w, 0, "a"))!;
    await eventually("ambiguous continuation", async () => (await w.rt.service.listContinuations(alice, { runId, status: "OPEN" })).some((c) => c.type === "ambiguous-invocation"));
    w.provider.views.set(runId, { status: "failed", invocationId: "a", evidence: [], payment: { currency: "time", spent: "unknown", basis: "unmeasured" }, isolation: "process", lastEventAt: "t" });
    let crashed = false;
    w.beforeCommit = async (events) => {
      if (!crashed && events.some((e) => e.eventType === "rlm.outcome.accepted")) { crashed = true; throw new Error("crash before accepted outcome"); }
      if (crashed && events.some((e) => e.eventType === "run.failed" && e.runId === runId)) throw new Error("process stopped before terminal write");
    };
    await apply(w, { t: "operator", mode: "result" });
    await eventually("acceptance crash", async () => crashed);
    await w.rt.close();
    w.beforeCommit = undefined;
    const view = (await w.store.readStream(`run-${runId}`)).find((e) => e.eventType === "run.step.completed" && e.metadata?.stepId === "step:rlm.reconcile.view");
    expect(view).toBeDefined();
    await w.store.erasePayload(view!.eventId, "privacy", "alice");
    await w.open();
    await eventually("recovered terminal outcome", async () => ["failed", "completed"].includes((await w.rt.service.getRun(alice, { runId })).status));
    const terminal = await w.rt.service.getRun(alice, { runId });
    expect(terminal.status).toBe("failed");
    expect(terminal.error).toContain("contradicts the provider's failed view");
  });

  test("erasure racing operator classification cannot commit stale semantic facts", async () => {
    const w = await fresh(1);
    w.provider.plans.set("a", "lost");
    await w.invoke(0, "a", "t1", 1);
    const runId = (await child(w, 0, "a"))!;
    await eventually("ambiguous continuation", async () => (await w.rt.service.listContinuations(alice, { runId, status: "OPEN" })).some((c) => c.type === "ambiguous-invocation"));
    let erased = false;
    w.beforeCommit = async (events) => {
      if (!erased && events.some((e) => e.eventType === "rlm.operator.classified")) {
        erased = true;
        const resumed = (await w.store.readStream(`run-${runId}`)).find((e) => e.eventType === "run.resumed" && e.metadata?.stepId === "wait:ambiguous:a")!;
        await w.store.erasePayload(resumed.eventId, "privacy", "alice");
      }
    };
    await apply(w, { t: "operator", mode: "result" });
    await eventually("resolution erasure", async () => erased);
    await w.settle();
    w.beforeCommit = undefined;
    const events = await w.control(0);
    expect(events.some((e) => e.eventType === "rlm.operator.classified")).toBe(false);
    expect(events.some((e) => e.eventType === "rlm.outcome.accepted")).toBe(false);
    expect((await w.rt.service.getRun(alice, { runId })).status).not.toBe("completed");
  });

  test("operator disposition and accepted action commit together", async () => {
    const w = await fresh(1);
    w.provider.plans.set("a", "lost");
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    await apply(w, { t: "operator", mode: "result" });
    await eventually("operator acceptance", async () => (await w.control(0)).some((e) => e.eventType === "rlm.outcome.accepted"));
    const batch = w.committedBatches.find((events) => events.some((e) => e.eventType === "rlm.outcome.accepted"));
    expect(batch?.map((e) => e.eventType)).toContain("rlm.operator.disposition");
    expect(batch?.map((e) => e.eventType)).toContain("rlm.cancel.requested");
  });

  test("#26 an operator result while the provider runs commits the accepted outcome and the stop request together, and the child completes (is not cancelled)", async () => {
    const w = await fresh();
    w.provider.plans.set("a", "lost");
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    await apply(w, { t: "operator", mode: "result" });
    await eventually("the accepted outcome", async () => (await w.control(0)).some((e) => e.eventType === "rlm.outcome.accepted"));
    await w.settle();
    const batch = w.committedBatches.find((b) => b.some((e) => e.eventType === "rlm.outcome.accepted"));
    expect(batch?.map((e) => e.eventType)).toContain("rlm.cancel.requested");
    const runId = (await child(w, 0, "a"))!;
    await eventually("the child to complete", async () => (await w.rt.service.getRun(alice, { runId })).status === "completed");
    await eventually("the provider stop", async () => w.provider.calls.some((c) => c.kind === "cancel" && c.ok));
    await eventually("durable stop settlement", async () => (await w.control(0)).some((e) => e.eventType === "rlm.cancel.settled" && e.metadata?.invocationId === "a" && e.metadata?.outcome === "cancelled"), 15000);
  });

  test("#27 a cancel of another tenant's child records no request; a reused idempotency key cannot cancel a second child", async () => {
    const w = await fresh();
    w.provider.plans.set("a", "lost"); // parked for reconciliation: no runner slot is held while the provider runs
    w.provider.plans.set("b", "lost");
    await w.invoke(0, "a", "t1", 1);
    await w.invoke(1, "b", "t2", 1);
    await eventually("both admissions", async () => (await admittedFor(w, 0, "a")) && (await admittedFor(w, 1, "b")));
    await eventually("both dispatches", async () => w.provider.calls.filter((c) => c.kind === "invoke").length === 2);
    const a = (await child(w, 0, "a"))!;
    const b = (await child(w, 1, "b"))!;
    await expect(w.rt.service.cancelRun({ actor: { id: "eve", kind: "user" }, tenant: "tenant-z" }, { runId: a, reason: "x", idempotencyKey: "eve-1" })).rejects.toThrow();
    await w.settle();
    expect((await w.control(0)).some((e) => e.eventType === "rlm.cancel.requested")).toBe(false);
    await w.rt.service.cancelRun(alice, { runId: a, reason: "first", idempotencyKey: "shared-key" });
    await expect(w.rt.service.cancelRun(alice, { runId: b, reason: "first", idempotencyKey: "shared-key" })).rejects.toThrow();
    await w.settle();
    expect((await w.control(1)).some((e) => e.eventType === "rlm.cancel.requested")).toBe(false);
    expect((await w.rt.service.getRun(alice, { runId: b })).status).not.toBe("cancelled");
  });
  test("an old revoke-only import never unblocks an unmarked parent", async () => {
    world = new World(); const w = world; await w.init();
    const inner = w.store;
    w.store = new Proxy(inner, { get(target, property) {
      if (property === "readStream") return async (stream: string, ...rest: Parameters<DurableStore["readStream"]> extends [string, ...infer R] ? R : never) => {
        const events = await target.readStream(stream, ...rest);
        if (stream !== `run-${w.parents[0]}`) return events;
        return events.map(e => { if (e.eventType !== "run.started") return e; const { rlmParentHistory: _marker, ...metadata } = e.metadata ?? {}; return { ...e, metadata }; });
      };
      const value = Reflect.get(target, property, target); return typeof value === "function" ? value.bind(target) : value;
    } });
    await w.open(); await w.addParent();
    await execute(w.store, w.parents[0]!, { kind: "ImportLegacy", attempts: [], revoked: [{ key: "other", reason: "legacy" }], source: "v1", ambiguous: false });
    await w.invoke(0, "new", "t1", 1); await w.settle();
    expect(await admittedFor(w, 0, "new")).toBe(false);
    expect(w.provider.calls.filter(c => c.kind === "invoke")).toHaveLength(0);
  });

  test("marked parent ignores mutable legacy revocations, including prior import", async () => {
    const w = await fresh(1); const parent = w.parents[0]!;
    await execute(w.store, parent, { kind: "ImportLegacy", attempts: [], revoked: [{ key: "*", reason: "planted" }], source: "v1", ambiguous: false });
    await w.rt.service.updateState(alice, { runId: parent, update: { snapshot: { rlm: { revoked: { "*": "planted" } } } }, idempotencyKey: "legacy-plant" });
    await w.invoke(0, "new", "t1", 1); await w.settle();
    expect(await admittedFor(w, 0, "new")).toBe(true);
  });

  for (const erased of [false, true] as const) {
    test(`prior-format failure acceptance without terminal (erased=${erased})`, async () => {
      world = new World();
      const w = world;
      await w.init();
      const inner = w.store;
      let stripTerminal = false;
      w.store = new Proxy(inner, { get(target, property) {
        if (property === "readStream") return async (stream: string, ...rest: Parameters<DurableStore["readStream"]> extends [string, ...infer R] ? R : never) => {
          const events = await target.readStream(stream, ...rest);
          if (!stripTerminal || !stream.startsWith("rlm-control/")) return events;
          return events.map((ev) => {
            if (ev.eventType !== "rlm.outcome.accepted" || !ev.metadata || !("terminal" in ev.metadata)) return ev;
            const { terminal: _t, ...restMeta } = ev.metadata;
            return { ...ev, metadata: restMeta };
          });
        };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      } });
      await w.open();
      await w.addParent();
      w.provider.plans.set("a", "refusal");
      let crashed = false;
      w.beforeCommit = async (events) => {
        if (!crashed && events.some((e) => e.eventType === "run.failed")) { crashed = true; throw new Error("crash before terminal failure"); }
      };
      await w.invoke(0, "a", "t1", 1);
      await eventually("refusal crash", async () => crashed);
      const runId = (await child(w, 0, "a"))!;
      await w.rt.close();
      w.beforeCommit = undefined;
      stripTerminal = true;
      if (erased) {
        for (const e of await eventsOf(w, runId)) {
          if (e.metadata?.stepId === "step:rlm.outcome") await w.store.erasePayload(e.eventId, "privacy", "alice");
        }
        const aborted = (await inner.readStream(`rlm-control/${w.parents[0]!}`)).find((e) => e.eventType === "rlm.dispatch.aborted")!;
        await w.store.erasePayload(aborted.eventId, "privacy", "alice");
      }
      await w.open();
      await w.settle();
      const view = await w.rt.service.getRun(alice, { runId });
      if (!erased) {
        await eventually("recovered failure", async () => (await w.rt.service.getRun(alice, { runId })).status === "failed", 15000);
        expect((await w.rt.service.getRun(alice, { runId })).status).toBe("failed");
      } else {
        expect(["completed", "failed", "cancelled"]).not.toContain(view.status);
      }
      expect(w.provider.calls.filter((c) => c.kind === "invoke")).toHaveLength(1);
    });
  }

  test("prior-format rlm.revoked after dispatch intent delivers provider cancel on restart", async () => {
    const w = await fresh(1);
    w.provider.plans.set("a", "hang");
    await w.invoke(0, "a", "t1", 1);
    const runId = (await child(w, 0, "a"))!;
    await eventually("provider entry", async () => w.provider.calls.some((c) => c.kind === "invoke" && c.child === runId));
    await w.rt.close();
    // Simulate a remote provider that is still running across the worker restart (not cancelled by local abort).
    w.provider.views.set(runId, { status: "running", invocationId: "a", evidence: ["model:running"], payment: { currency: "time", spent: 1, basis: "model" }, isolation: "process", lastEventAt: new Date().toISOString() });
    const ctrl = await w.control(0);
    const parentStarted = (await w.store.readStream(`run-${w.parents[0]!}`))[0]!;
    await w.store.commit({
      appends: [{
        streamId: `rlm-control/${w.parents[0]!}`,
        expectedVersion: ctrl.length,
        events: [{
          eventType: "rlm.revoked",
          schemaVersion: 1,
          occurredAt: new Date().toISOString(),
          tenant: parentStarted.tenant,
          correlationId: parentStarted.correlationId,
          causationId: ctrl.at(-1)!.eventId,
          runId: w.parents[0]!,
          scopeId: parentStarted.scopeId,
          metadata: { key: "*", parentRunId: w.parents[0]! },
          payload: { reason: "legacy revoke", at: new Date().toISOString() },
        }],
      }],
    });
    await w.open();
    await eventually("provider cancellation on restart", async () => w.provider.calls.some((c) => c.kind === "cancel" && c.child === runId && c.ok), 15000);
    // The cancel reaches the provider before its settlement is written; wait for the durable fact.
    await eventually("settled restart cancel", async () => (await readParent(w.store, w.parents[0]!)).attempts.get("a")?.cancel?.settled?.outcome === "cancelled", 15000);
    const after = await readParent(w.store, w.parents[0]!);
    expect(after.attempts.get("a")?.cancel?.settled?.outcome).toBe("cancelled");
  });

  test("rlm.invoke commits admission, child binding, run.started and execute outbox in one transaction", async () => {
    const w = await fresh(1);
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    const batch = w.committedBatches.find((events) => events.some((e) => e.eventType === "rlm.admitted"));
    expect(batch).toBeDefined();
    const types = batch!.map((e) => e.eventType);
    expect(types).toContain("rlm.admitted");
    expect(types).toContain("rlm.child.started");
    expect(types).toContain("run.started");
    expect(types.indexOf("rlm.admitted")).toBeLessThan(types.indexOf("rlm.child.started"));
  });

  test("failed start during rlm.invoke leaves no orphaned admission", async () => {
    const w = await fresh(1);
    let aborted = false;
    w.beforeCommit = async (events) => {
      if (!aborted && events.some((e) => e.eventType === "run.started" && e.metadata?.agent === RLM_AGENT_ID)) {
        aborted = true;
        throw new Error("start failed");
      }
    };
    await w.invoke(0, "a", "t1", 1);
    await w.settle();
    expect(aborted).toBe(true);
    expect(await admittedFor(w, 0, "a")).toBe(false);
    expect((await w.rt.service.listRuns(alice, {})).filter((r) => r.agent === RLM_AGENT_ID)).toHaveLength(0);
  });

  test("startRlmChild refuses an admission whose payload was erased before the start and persists no child", async () => {
    const w = await fresh(1);
    w.failStarts = 1000;
    const parent = w.parents[0]!;
    const request = childInputOf(w, 0, "a", "t1");
    await execute(w.store, parent, {
      kind: "Admit",
      parentCancelledNow: false,
      facts: {
        invocationId: "a", attempt: 1, childRunId: crypto.randomUUID(), taskKey: "t1", providerId: "model-provider",
        requestFingerprint: (await import("../src/rlm-invocation.ts")).requestFingerprint(request),
        principalId: "alice", principalKind: "agent", caseContextFingerprint: "cc", depth: 1,
        admittedAt: new Date().toISOString(), budgetLimit: "unknown", request,
      },
    });
    const admitted = (await w.control(0)).find((e) => e.eventType === "rlm.admitted")!;
    // The erasure is applied before the start so the ordering is deterministic. The concurrent case (an erase
    // that interleaves the child-start commit) is guarded by the store's `$erasures` compare-and-set, which the
    // store suites exercise; asserting the interleaving from here races with whichever commit emits
    // `rlm.child.started` and is not deterministic across stores.
    await w.store.erasePayload(admitted.eventId, "privacy", "alice");
    w.failStarts = 0;
    await expect((w.rt as unknown as { startRlmChild: (p: string, i: string) => Promise<unknown> }).startRlmChild(parent, "a")).rejects.toThrow(/rlm-request-erased/);
    expect((await w.rt.service.listRuns(alice, {})).filter((r) => r.agent === RLM_AGENT_ID)).toHaveLength(0);
  });

  test("inspection retains reconciled and resultRef semantics from accepted metadata when outcome step is erased", async () => {
    const w = await fresh(1);
    w.provider.plans.set("a", "lost");
    await w.invoke(0, "a", "t1", 1);
    const runId = (await child(w, 0, "a"))!;
    await eventually("ambiguous continuation", async () => (await w.rt.service.listContinuations(alice, { runId, status: "OPEN" })).some((c) => c.type === "ambiguous-invocation"));
    w.provider.views.set(runId, { status: "completed", invocationId: "a", evidence: ["ev"], payment: { currency: "time", spent: 1, basis: "model" }, isolation: "process", lastEventAt: "t", resultRef: "art:1" });
    await apply(w, { t: "operator", mode: "result" });
    await eventually("reconciled child completion", async () => (await w.rt.service.getRun(alice, { runId })).status === "completed");
    const outcomeEv = (await eventsOf(w, runId)).find((e) => e.metadata?.stepId === "step:rlm.outcome")!;
    await w.store.erasePayload(outcomeEv.eventId, "privacy", "alice");
    const view = await w.rt.service.invoke(alice, { capability: RLM_CAPABILITIES.inspect, input: { parentRunId: w.parents[0]!, invocationId: "a" } });
    expect(view).toMatchObject({ status: "completed", resultRef: "art:1", reconciled: true });
  });

  test("erased child input after dispatch intent still recovers terminal provider outcome without re-invoking", async () => {
    const w = await fresh(1);
    w.provider.plans.set("a", "lost");
    await w.invoke(0, "a", "t1", 1);
    const runId = (await child(w, 0, "a"))!;
    await eventually("ambiguous continuation", async () => (await w.rt.service.listContinuations(alice, { runId, status: "OPEN" })).some((c) => c.type === "ambiguous-invocation"));
    await w.rt.close();
    const started = (await eventsOf(w, runId))[0]!;
    await w.store.erasePayload(started.eventId, "privacy", "alice");
    w.provider.views.set(runId, { status: "completed", invocationId: "a", evidence: ["recovered"], payment: { currency: "time", spent: 1, basis: "model" }, isolation: "process", lastEventAt: "t" });
    await w.open();
    await apply(w, { t: "operator", mode: "result" });
    await eventually("recovered child completion", async () => (await w.rt.service.getRun(alice, { runId })).status === "completed", 15000);
    expect(w.provider.calls.filter((c) => c.kind === "invoke")).toHaveLength(1);
  });

  test("arbitrary bounded provider refusal code does not survive erasure in terminal metadata", async () => {
    const w = await fresh(1);
    const customProvider: RlmProvider = {
      id: "custom-refusal-provider",
      probe: async () => FACTS,
      invoke: async () => { throw new RlmProviderRefusal("provider secret", "tenant-secret-42"); },
      inspect: async () => ({ status: "unknown", evidence: [], payment: { currency: "time", spent: "unknown", basis: "unmeasured" }, isolation: "process", lastEventAt: "t" }),
      cancel: async () => {},
    };
    w.registry.register({ provider: customProvider, label: "custom", ...({ availability: { status: "available" } } as object) });
    const args: RlmInvokeInput = {
      invocationId: "refuse-m9",
      providerId: "custom-refusal-provider",
      parent: { runId: w.parents[0]!, assignmentId: null, attempt: 0, depth: 0, maxDepth: 2, authorityTools: ["read"] },
      task: { purpose: "t-m9", acceptance: ["done"], contextRefs: ["ctx/m9"], contextDigest: DIGEST },
      authority: { tools: ["read"], mode: "read-only" },
      budget: { currency: "time", limit: "unknown" },
      attempt: 1,
    } as unknown as RlmInvokeInput;
    await w.rt.service.resolveContinuation(alice, { continuationId: `${w.parents[0]!}.wait.cmd-0`, action: "resume", input: { args: args as unknown as Json }, idempotencyKey: "cmd-m9" });
    await eventually("refused child", async () => {
      const r = (await child(w, 0, "refuse-m9"));
      return !!r && (await w.rt.service.getRun(alice, { runId: r })).status === "failed";
    }, 15000);
    const runId = (await child(w, 0, "refuse-m9"))!;
    const accepted = (await w.control(0)).find((e) => e.eventType === "rlm.outcome.accepted")!;
    expect(JSON.stringify(accepted.metadata)).not.toContain("tenant-secret-42");
    expect((await w.rt.service.getRun(alice, { runId })).error).toBe("provider refused the invocation (refused)");
  });

});
