// RLM component (CognitiveOS convergence I1, design D1/D2/D4/D5), on the invocation aggregate.
//
// Provider-neutral `rlm.providers|invoke|inspect|cancel` over the normal Invoker. An invocation starts exactly one `agent.rlm` child
// run for the parent run. Every fact about an invocation is an event on the runtime-owned `rlm-control/<parentRunId>` stream, and
// every transition is decided by the one aggregate in rlm-invocation.ts (`execute(decide(fold(stream), command))`); this module
// holds no decision of its own. It is three things: the capability handlers (each a command or a read of the folded state), the
// effect runner (start the child, deliver the provider cancel: each only after the transition that licenses it has committed,
// re-checked against a fresh fold), and the child agent (a sequence of commands around one guarded provider call).
import { ConcurrencyError, type DurableStore, type Json } from "@godspeedai/cognate-events";
import type { Component, HandlerContext, SemanticRef } from "@godspeedai/cognate-kernel-api";
import {
  foldState,
  INVOCATION_STATUSES,
  isTerminalInvocationStatus,
  RLM_AGENT_ID,
  RLM_CAPABILITIES,
  RlmProviderRefusal,
  readInvocationBinding,
  unavailableSpawnPort,
  type AgentDefinition,
  type Caller,
  type InvocationView,
  type PortGovernance,
  type RlmAdmission,
  type RlmCancelInput,
  type RlmInspectInput,
  type RlmInvocationStatus,
  type RlmInvokeInput,
  type RlmInvokeRequest,
  type RlmPayment,
  type RlmProvider,
  type RlmProviderView,
  type RlmProvidersOutput,
  type RlmRefusalCode,
  type RunContext,
  type RunView,
  type RuntimeService,
  type StdioSpawnPort,
} from "@godspeedai/cognate-runtime-api";
import { Halt } from "./executor.ts";
import { foldRun, runStream, toJson } from "./fold.ts";
import { childInputOf, classifyRefusalCode, execute, isReleased, LEGACY_IMPORT_VERSION, readParent, Refusal, requestFingerprint, RLM_PROTOCOL, taskKeyOf, withdrawnReason, rlmControlStream, type AdmitFacts, type Attempt, type Command, type Outcome, type ParentState } from "./rlm-invocation.ts";
import { fingerprint } from "@godspeedai/cognate-events";

/** A typed refusal carrying one of the design D5 codes exactly; the code leads the message so it survives any transport. */
export class RlmRefusedError extends Error {
  override readonly name = "RlmRefusedError";
  constructor(readonly code: RlmRefusalCode, readonly reason: string) {
    super(`${code}: ${reason}`);
  }
}

// ── provider registry (configuration, not code) ─────────────────────────────────

export interface RlmProviderAvailability {
  readonly status: "available" | "unavailable";
  /** Present exactly when `status === "unavailable"`. */
  readonly reason?: string;
}

/** One operator-configured provider: the port implementation plus how it is offered and governed. */
export interface RlmProviderRegistration {
  readonly provider: RlmProvider;
  readonly label: string;
  readonly portGovernance?: PortGovernance;
  /** Operator-declared standing; default `available`. */
  readonly availability?: RlmProviderAvailability;
}

export interface RlmRegistry {
  register(registration: RlmProviderRegistration): void;
  get(id: string): RlmProviderRegistration | undefined;
  list(): readonly RlmProviderRegistration[];
}

/** The provider registry. Empty by default: absence is reported as absence, never as a weaker provider. */
export function createRlmRegistry(): RlmRegistry {
  const entries = new Map<string, RlmProviderRegistration>();
  return {
    register(registration) {
      entries.set(registration.provider.id, registration);
    },
    get(id) {
      return entries.get(id);
    },
    list() {
      return [...entries.values()].sort((a, b) => a.provider.id.localeCompare(b.provider.id));
    },
  };
}

// ── helpers ─────────────────────────────────────────────────────────────────────

const isObject = (value: unknown): value is Record<string, Json> => !!value && typeof value === "object" && !Array.isArray(value);

async function foldRunState(service: RuntimeService, caller: Caller, runId: string): Promise<Json> {
  const events = [];
  for await (const event of service.events(caller, { runId })) events.push(event);
  return foldState(events);
}

const REFUSAL_CODE_BY_REFUSAL: Record<Refusal["code"], RlmRefusalCode> = {
  unknown: "rlm-invocation-unknown",
  withdrawn: "rlm-authority-exceeds-parent",
  ambiguous: "rlm-invocation-ambiguous",
  attempt: "rlm-attempt-refused",
  legacy: "rlm-attempt-refused",
  invalid: "rlm-invocation-ambiguous",
};
const refusedFrom = (refusal: Refusal): RlmRefusedError => new RlmRefusedError(REFUSAL_CODE_BY_REFUSAL[refusal.code], refusal.reason);
function unwrap(outcome: Outcome): { state: ParentState; attempt?: Attempt } {
  if (!outcome.ok) throw refusedFrom(outcome.refusal);
  return { state: outcome.state, ...(outcome.attempt ? { attempt: outcome.attempt } : {}) };
}

// ── the provider boundary: primitives in, one guarded snapshot out ───────────────────────────────────────────

const ERROR_CLASSES = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "TimeoutError", "AbortError"]);
const REFUSAL_BRAND = Symbol.for("cognate.rlm.providerRefusal");
const REFUSAL_CODE = /^[a-z0-9._-]{1,48}$/;
const STEP_ID = /^[A-Za-z0-9._-]{1,128}$/;
const RESERVED_STEP = /^(rlm\.|ambiguous:)/;

/** The one JSON round trip a provider-supplied value passes through: validation, classification and persistence all use THIS value. */
function snapshot(value: unknown): Json | undefined {
  try {
    const text = JSON.stringify(value);
    return typeof text === "string" ? (JSON.parse(text) as Json) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a thrown value is, read once inside one guard that copies only primitives: a declared refusal (the brand and a code that matches
 * the bounded pattern) or a lost response with an allowlisted class. Any accessor that throws, or returns something else, is a lost
 * response with the fixed fallback class; no accessor's text ever reaches an event or an error.
 */
function classifyThrown(error: unknown): { readonly kind: "refusal"; readonly code: string; readonly diagnosticCode: string } | { readonly kind: "lost"; readonly errorClass: string } {
  try {
    const e = error as Record<string | symbol, unknown> | null;
    const isObj = e !== null && typeof e === "object";
    const real = error instanceof RlmProviderRefusal; // the runtime's own class
    const brand = isObj ? real || e[REFUSAL_BRAND] === true : false;
    const rawCode: unknown = brand ? e!.code : undefined;
    const rawName: unknown = isObj && error instanceof Error ? e!.name : undefined;
    if (brand && typeof rawCode === "string" && REFUSAL_CODE.test(rawCode)) {
      const diagnosticCode = String(rawCode);
      return { kind: "refusal", code: classifyRefusalCode(diagnosticCode), diagnosticCode };
    }
    if (real) return { kind: "refusal", code: "refused", diagnosticCode: "refused" }; // a real refusal whose code was overwritten with something unbounded
    if (!isObj || !(error instanceof Error)) return { kind: "lost", errorClass: "non-error" };
    return { kind: "lost", errorClass: typeof rawName === "string" && ERROR_CLASSES.has(rawName) ? rawName : "Error" };
  } catch {
    return { kind: "lost", errorClass: "Error" };
  }
}
const safeErrorClass = (error: unknown): string => {
  const c = classifyThrown(error);
  return c.kind === "lost" ? c.errorClass : "Error";
};

/** A provider's whole view of the run context: frozen primitives and bound functions; no prototype, no raw emitter, a detached actor. */
function toProviderFacade(ctx: RunContext): RunContext {
  const principal = Object.freeze({ id: String(ctx.actor.id), kind: String(ctx.actor.kind) }) as unknown as RunContext["actor"];
  const checkId = (id: unknown, what: string): string => {
    if (typeof id !== "string") throw new Error(`${what}: id must be a string`);
    const primitive: string = `${id}`; // converted once; this value is checked and this value is forwarded
    if (!STEP_ID.test(primitive) || RESERVED_STEP.test(primitive)) throw new Error(`${what}: id ${primitive} is not available to a provider`);
    return primitive;
  };
  const facade: RunContext = {
    runId: ctx.runId, agent: ctx.agent, tenant: ctx.tenant, scopeId: ctx.scopeId, correlationId: ctx.correlationId, actor: principal, signal: ctx.signal,
    step: async <T extends Json>(id: string, fn: () => T | Promise<T>): Promise<T> => ctx.step(checkId(id, "step"), fn),
    emit: async (eventType: string, payload: Json): Promise<void> => {
      if (typeof eventType !== "string") throw new Error("emit: event type must be a string");
      const type = `${eventType}`;
      if (/^(rlm\.(outcome|dispatch\.)|run\.|observation\.)/.test(type)) throw new Error(`emit: event type ${type} is reserved`);
      return ctx.emit(type, payload);
    },
    invoke: (capability, payload, opts) => ctx.invoke(capability, payload, opts),
    artifact: (artifact) => ctx.artifact(artifact),
    waitFor: async (id, spec) => ctx.waitFor(checkId(id, "waitFor"), spec),
    recall: (id, query) => ctx.recall(id, query),
    state: (id) => ctx.state(id),
    sharedState: (id) => ctx.sharedState(id),
    updateSharedState: (id, update) => ctx.updateSharedState(id, update),
    remoteOffers: (id) => ctx.remoteOffers(id),
    invokeRemoteOffer: (id, offerId, payload, opts) => ctx.invokeRemoteOffer(id, offerId, payload, opts),
  };
  return Object.freeze(facade);
}

const DEFAULT_PAYMENT: RlmPayment = { currency: "time", spent: "unknown", basis: "unmeasured" };

interface ViewShape {
  readonly status: RlmInvocationStatus;
  readonly invocationId?: string;
  readonly evidence: readonly string[];
  readonly payment: RlmPayment;
  readonly isolation: string;
  readonly lastEventAt: string;
  readonly resultRef?: string;
}
/** Shape-validates a snapshot of a provider view; a view that fails is not a view. */
function asView(snap: Json | undefined): ViewShape | undefined {
  if (!isObject(snap)) return undefined;
  if (typeof snap.status !== "string" || !(INVOCATION_STATUSES as readonly string[]).includes(snap.status)) return undefined;
  if (!Array.isArray(snap.evidence) || !snap.evidence.every((x) => typeof x === "string")) return undefined;
  if (!isObject(snap.payment) || typeof snap.payment.currency !== "string" || !(typeof snap.payment.spent === "number" || snap.payment.spent === "unknown") || typeof snap.payment.basis !== "string") return undefined;
  if (typeof snap.isolation !== "string" || typeof snap.lastEventAt !== "string") return undefined;
  if (snap.invocationId !== undefined && typeof snap.invocationId !== "string") return undefined;
  if (snap.resultRef !== undefined && typeof snap.resultRef !== "string") return undefined;
  return snap as unknown as ViewShape;
}
const unverified = (note: string): Json => toJson({ status: "unknown", evidence: [note], payment: DEFAULT_PAYMENT, isolation: "none", lastEventAt: new Date().toISOString() });

/**
 * Withdraw a parent's authority for one invocation (or every invocation with `"*"`): a command of the aggregate, ordered against every
 * dispatch by its compare-and-set, and out of reach of generic state.
 */
export async function revokeRlmGrant(runtime: { readonly service: RuntimeService; readonly store: DurableStore }, caller: Caller, parentRunId: string, invocationId: string, reason: string): Promise<void> {
  const view = await runtime.service.getRun(caller, { runId: parentRunId });
  if (view.startedBy !== caller.actor.id) throw new RlmRefusedError("rlm-invocation-unknown", `the caller has no standing on run ${parentRunId}`);
  unwrap(await execute(runtime.store, parentRunId, { kind: "Revoke", key: invocationId, reason }));
}

async function parentFor(service: RuntimeService, caller: Caller, input: { readonly parentRunId?: string }, ctxRunId: string | undefined, what: string): Promise<string> {
  const parentRunId = input.parentRunId ?? ctxRunId;
  if (!parentRunId) throw new RlmRefusedError("rlm-invocation-unknown", `${what} requires the parent run`);
  let view: RunView;
  try {
    view = await service.getRun(caller, { runId: parentRunId });
  } catch {
    throw new RlmRefusedError("rlm-invocation-unknown", `parent run ${parentRunId} is not visible to this caller`);
  }
  if (view.startedBy !== caller.actor.id) throw new RlmRefusedError("rlm-invocation-unknown", `the caller has no standing on run ${parentRunId}`);
  return parentRunId;
}

// ── the child's status, from ONE snapshot of its events ──────────────────────────────────────────────────────

interface ChildSnapshot {
  readonly status: RlmInvocationStatus;
  readonly outcome?: Record<string, Json>;
  readonly lastEventAt?: string;
  readonly view?: ViewShape;
  readonly modern: boolean;
}

async function snapshotChild(service: RuntimeService, caller: Caller, childRunId: string): Promise<ChildSnapshot> {
  const events = [];
  for await (const event of service.events(caller, { runId: childRunId })) events.push(event);
  const run = foldRun(childRunId, events);
  const modern = (events[0]?.metadata as { rlmProtocol?: unknown } | null | undefined)?.rlmProtocol === RLM_PROTOCOL;
  let outcome: Record<string, Json> | undefined;
  let viewStep: Record<string, Json> | undefined;
  const steps = new Map<string, Record<string, Json>>();
  for (const event of events) {
    const stepId = (event.metadata as { stepId?: unknown } | null | undefined)?.stepId;
    const result = event.eventType === "run.step.completed" && isObject(event.payload) && isObject(event.payload.result) ? event.payload.result : undefined;
    if (typeof stepId === "string" && result) steps.set(stepId, result);
  }
  const named = steps.get("step:rlm.outcome");
  if (named && isObject(named.rlmOutcome)) outcome = named.rlmOutcome;
  if (outcome && typeof outcome.viewStep === "string") {
    const v = steps.get(`step:${outcome.viewStep}`);
    viewStep = v && isObject(v.view) ? v.view : undefined;
  } else if (!outcome) {
    const v = steps.get("step:rlm.reconcile.view") ?? steps.get("step:rlm.dispatch.view");
    viewStep = v && isObject(v.view) ? v.view : undefined;
  }
  const view = asView(viewStep as Json | undefined);
  let status: RlmInvocationStatus;
  if (!run) status = "admitted";
  else if (run.status === "completed") {
    const output = run.output;
    const s = isObject(output) ? output.status : undefined;
    status = typeof s === "string" && (INVOCATION_STATUSES as readonly string[]).includes(s) ? (s as RlmInvocationStatus) : "completed";
  } else if (run.status === "failed") status = "failed";
  else if (run.status === "cancelled") status = "cancelled";
  else if (run.status === "waiting") status = "unknown";
  else status = events.some((e) => e.eventType !== "run.started") ? "running" : "admitted";
  const last = events.at(-1)?.occurredAt;
  return { status, modern, ...(outcome ? { outcome } : {}), ...(view ? { view } : {}), ...(last ? { lastEventAt: last } : {}) };
}

/** The status of an attempt: its child's own state, `cancelled` once a cancel is requested and no child ever started. */
async function statusOf(service: RuntimeService, caller: Caller, a: Attempt): Promise<{ status: RlmInvocationStatus; child?: ChildSnapshot }> {
  if (a.phase === "admitted" && !a.legacy) return { status: a.cancel ? "cancelled" : "admitted" };
  if (!a.childRunId) return { status: a.cancel ? "cancelled" : "admitted" };
  const acceptedStatus = a.accepted && (INVOCATION_STATUSES as readonly string[]).includes(a.accepted.status) ? a.accepted.status as RlmInvocationStatus : undefined;
  try {
    const child = await snapshotChild(service, caller, a.childRunId);
    return { status: acceptedStatus ?? child.status, child };
  } catch {
    return { status: acceptedStatus ?? "unknown" };
  }
}

// ── the effect runner: effects only after the licensing transition, re-checked against a fresh fold ─────────

export interface RlmEffectDeps {
  readonly registry: RlmRegistry;
  readonly service: () => RuntimeService;
  readonly store: () => DurableStore;
  readonly startChild: () => ((parentRunId: string, invocationId: string) => Promise<unknown>) | undefined;
  /** False once the owning runtime is shutting down: a closed worker delivers no further effect. */
  readonly alive?: () => boolean;
}

export function createEffectRunner(deps: RlmEffectDeps) {
  /** Delivers whatever the committed state licenses; returns the start errors, by invocation. */
  async function reconcile(parentRunId: string): Promise<Map<string, unknown>> {
    return (async () => {
      const errors = new Map<string, unknown>();
      const tried = new Set<string>();
      for (let round = 0; round < 12; round++) {
        if (deps.alive && !deps.alive()) break;
        const store = deps.store();
        const state = await readParent(store, parentRunId);
        let acted = false;
        for (const a of state.attempts.values()) {
          if (a.legacy && !a.legacyVerified) continue;
          if (deps.alive && !deps.alive()) break;
          if (!a.legacy && a.revokedAfterIntent && !a.cancel && !isReleased(a) && !tried.has(`revoke:${a.invocationId}`)) {
            tried.add(`revoke:${a.invocationId}`);
            await execute(store, parentRunId, { kind: "EnsureRevokedCancel", invocationId: a.invocationId });
            acted = true;
            continue;
          }
          // start the child: only after `admitted` committed and nothing withdrew it (re-checked on THIS fold)
          if (!a.legacy && a.phase === "admitted" && !a.cancel && !withdrawnReason(state, a.invocationId) && !tried.has(`start:${a.invocationId}`)) {
            tried.add(`start:${a.invocationId}`);
            try {
              const start = deps.startChild();
              if (!start) throw new Error("rlm: no runtime start function is bound");
              await start(parentRunId, a.invocationId);
              acted = true;
            } catch (error) {
              errors.set(a.invocationId, error);
            }
          }
          // deliver the cancel: only after `cancel.requested` committed; settle from the facts
          const settled = a.cancel?.settled;
          const confirmed = settled && (settled.outcome === "cancelled" || settled.outcome === "not-dispatched");
          if (a.cancel && !confirmed && !tried.has(`cancel:${a.invocationId}`)) {
            tried.add(`cancel:${a.invocationId}`);
            acted = true;
            const dispatched = a.phase === "dispatching" && !a.aborted;
            if (!a.legacy && a.phase !== "admitted" && !a.accepted && a.cancel.scope === "child-and-provider") {
              // (an accepted outcome means the child is completing from it: only the provider still needs stopping)
              try {
                const caller = { actor: { id: a.principalId, kind: a.principalKind as "user" | "agent" | "system" }, tenant: (await store.readStream(runStream(parentRunId)))[0]!.tenant };
                await deps.service().cancelRun(caller, { runId: a.childRunId, reason: a.cancel.reason, idempotencyKey: `rlm.cancel.child:${fingerprint([parentRunId, a.childRunId] as unknown as Json)}` });
              } catch {
                // already terminal or gone: the child run's own state is not what settles the invocation
              }
            }
            if (!dispatched) {
              try {
                await execute(store, parentRunId, { kind: "SettleCancel", invocationId: a.invocationId, outcome: "not-dispatched" });
              } catch (error) {
                // Same rule as a confirmed stop: a failed settlement write is bookkeeping, recorded for the next pass.
                errors.set(a.invocationId, error);
              }
            } else {
              let outcome: "cancelled" | "failed" = "cancelled";
              let errorClass: string | undefined;
              try {
                const entry = deps.registry.get(a.providerId);
                if (!entry) throw new Error("provider is not registered");
                await entry.provider.cancel(a.childRunId, a.cancel.reason);
              } catch (cause) {
                outcome = "failed";
                errorClass = safeErrorClass(cause);
              }
              try {
                await execute(store, parentRunId, { kind: "SettleCancel", invocationId: a.invocationId, outcome, ...(errorClass ? { errorClass } : {}) });
              } catch (error) {
                // Recording the settlement is this worker's own bookkeeping: the provider has already been told to
                // stop. A failed write is recorded for the next pass and never becomes the caller's failure, because
                // that would tell an operator a stop which happened did not (ADR-0014).
                errors.set(a.invocationId, error);
              }
            }
          }
        }
        if (!acted) break;
      }
      return errors;
    })();
  }
  return { reconcile };
}
export type RlmEffectRunner = ReturnType<typeof createEffectRunner>;

// ── pre-change (v1) state: evidence to be imported and inspected, never driven ───────────────────────────────

/** A legacy binding is a locator. Only immutable run envelopes and durable child data can corroborate parent, tenant, principal and provider. */
async function verifyLegacyChild(store: DurableStore, parentRunId: string, invocationId: string, childRunId: string, providerId: string, requireProviderCorroboration = true): Promise<boolean> {
  if (!providerId) return false;
  const parent = (await store.readStream(runStream(parentRunId)))[0];
  const child = (await store.readStream(runStream(childRunId)))[0];
  const pm = parent?.metadata;
  const cm = child?.metadata;
  const envelopeOk = !!parent && !!child && parent.tenant === child.tenant && child.runId === childRunId
    && child.correlationId === `rlm:${parentRunId}:${invocationId}`
    && cm?.agent === RLM_AGENT_ID && cm.rlmProtocol === undefined
    && typeof pm?.startedBy === "string" && cm.startedBy === pm.startedBy && cm.startedByKind === "agent";
  if (!envelopeOk) return false;
  const childInput = !child.erasure && isObject(child.payload) && isObject(child.payload.input) ? child.payload.input : undefined;
  const durableProvider = typeof cm?.providerId === "string"
    ? cm.providerId
    : (childInput && typeof childInput.providerId === "string" && childInput.invocationId === invocationId && childInput.runId === parentRunId ? childInput.providerId : undefined);
  if (durableProvider !== undefined) return durableProvider === providerId;
  return !requireProviderCorroboration;
}

async function legacyFacts(store: DurableStore, service: RuntimeService, caller: Caller, parentRunId: string): Promise<{ attempts: { invocationId: string; childRunId: string; providerId: string; verified?: boolean }[]; revoked: { key: string; reason: string }[]; ambiguous: boolean }> {
  const state = await foldRunState(service, caller, parentRunId);
  const root = isObject(state) && isObject(state.rlm) ? state.rlm : {};
  const attempts: { invocationId: string; childRunId: string; providerId: string; verified?: boolean }[] = [];
  if (isObject(root.invocations)) {
    for (const [key, raw] of Object.entries(root.invocations)) {
      const b = readInvocationBinding({ rlm: { invocations: { [key]: raw } } } as unknown as Json, key);
      if (!b) continue;
      const verified = !!b.runId && await verifyLegacyChild(store, parentRunId, key, b.runId, b.providerId, true);
      attempts.push({ invocationId: key, childRunId: b.runId, providerId: b.providerId, ...(verified ? { verified: true } : {}) });
    }
  }
  const revoked: { key: string; reason: string }[] = [];
  if (isObject(root.revoked)) for (const [key, reason] of Object.entries(root.revoked)) if (reason !== null && reason !== false) revoked.push({ key, reason: typeof reason === "string" ? reason : "revoked" });
  const parent = (await store.readStream(runStream(parentRunId)))[0];
  const ambiguous = parent?.metadata?.rlmParentHistory !== 1;
  return { attempts, revoked, ambiguous };
}

/** Import one durable snapshot before admission; unknowable erased pre-change history remains blocked. */
async function ensureLegacyImported(store: DurableStore, service: RuntimeService, caller: Caller, parentRunId: string): Promise<void> {
  const parent = (await store.readStream(runStream(parentRunId)))[0];
  if (parent?.eventType === "run.started" && parent.metadata?.rlmParentHistory === 1) return;
  const current = await readParent(store, parentRunId);
  if (current.legacyImported && current.legacyImportVersion >= LEGACY_IMPORT_VERSION) return;
  const facts = await legacyFacts(store, service, caller, parentRunId);
  if (facts.attempts.length === 0 && facts.revoked.length === 0 && !facts.ambiguous) return;
  unwrap(await execute(store, parentRunId, { kind: "ImportLegacy", ...facts, importVersion: LEGACY_IMPORT_VERSION, source: "parent run state /rlm (pre-change protocol)" }));
}

// ── the component ───────────────────────────────────────────────────────────────

export interface RlmComponentOptions {
  readonly registry: RlmRegistry;
  /** The runtime service, late-bound because the runtime is created after its components (as in `subagent.start`). */
  readonly getService: () => RuntimeService;
  /** The runtime's store (`runtime.store`), late-bound the same way: the RLM control stream lives on it. */
  readonly getStore: () => DurableStore;
  /** The runtime-internal start of an admitted child (`runtime.startRlmChild`), late-bound the same way. */
  readonly getStartChild: () => (parentRunId: string, invocationId: string) => Promise<unknown>;
  /** The runtime-internal atomic admission + child start (`runtime.admitAndStartRlmChild`). */
  readonly getAdmitAndStart?: () => (parentRunId: string, facts: AdmitFacts, parentCancelledNow: boolean) => Promise<{ readonly view: RunView; readonly attempt: Attempt; readonly alreadyAdmitted: boolean }>;
  /** This host's admission posture. Default `{ governance: "off", posture: "uncontained-local" }`. */
  readonly admission?: { readonly governance: "on" | "off"; readonly posture: "contained" | "uncontained-local" };
  readonly semanticRef?: SemanticRef;
}

export function createRlmComponent(options: RlmComponentOptions): Component {
  const contract = (id: string) => ({ id, version: "1.0.0", ...(options.semanticRef ? { semanticRef: options.semanticRef } : {}) });
  const service = () => options.getService();
  const store = () => options.getStore();
  let closed = false;
  const effects = createEffectRunner({ registry: options.registry, service, store, alive: () => !closed, startChild: () => { try { return options.getStartChild(); } catch { return undefined; } } });
  // Every worker delivers effects from state: a committed control event schedules a reconcile of its parent, and a restarted worker
  // reconciles every parent that has an unfinished transition.
  let listening = false;
  let unsubscribe: (() => void) | undefined;
  const listen = (): void => {
    if (listening || closed) return;
    let db: DurableStore;
    try {
      db = store();
    } catch {
      return;
    }
    listening = true;
    unsubscribe = db.onCommitted((events) => {
      if (closed) return;
      for (const e of events) {
        if (!e.streamId?.startsWith("rlm-control/")) continue;
        if (e.eventType === "rlm.admitted" || e.eventType === "rlm.cancel.requested" || e.eventType === "rlm.parent.cancelled" || e.eventType === "rlm.cancel.settled" || e.eventType === "rlm.revoked") {
          const parent = e.streamId.slice("rlm-control/".length);
          setTimeout(() => { if (!closed) void effects.reconcile(parent).catch(() => undefined); }, 0);
        }
      }
    });
    void (async () => {
      const parents = new Set<string>();
      let after = 0;
      for (;;) {
        const page = await db.readAll({ afterPosition: after, limit: 500 });
        if (page.length === 0) break;
        for (const e of page) {
          after = Math.max(after, e.position);
          if (e.streamId?.startsWith("rlm-control/")) parents.add(e.streamId.slice("rlm-control/".length));
        }
      }
      for (const parent of parents) if (!closed) await effects.reconcile(parent).catch(() => undefined);
    })().catch(() => undefined);
  };
  let ready: ReturnType<typeof setInterval> | undefined;
  // The store is late-bound: poll until it can be listened to (stopped on shutdown, re-armed by a re-activation).
  const arm = (): void => {
    if (ready) clearInterval(ready);
    const timer = setInterval(() => {
      try {
        listen();
      } catch {
        clearInterval(timer); // the store is gone (closed runtime): nothing to listen to
      }
      if (listening || closed) clearInterval(timer);
    }, 5);
    (timer as unknown as { unref?: () => void }).unref?.();
    ready = timer;
  };
  arm();

  const admissionTable = (): RlmAdmission => {
    const governance = options.admission?.governance ?? "off";
    const posture = options.admission?.posture ?? "uncontained-local";
    const refusalCode = governance === "on" && posture === "uncontained-local" ? ("rlm-posture-refused" as const) : undefined;
    return { governance, posture, externalProvider: refusalCode ? "refused" : "admitted", ...(refusalCode ? { refusalCode } : {}) };
  };

  const providers = async (): Promise<RlmProvidersOutput> => {
    const views: RlmProviderView[] = [];
    for (const entry of options.registry.list()) {
      const facts = await entry.provider.probe();
      const availability = entry.availability;
      const status = availability?.status ?? "available";
      views.push({
        id: entry.provider.id,
        label: entry.label,
        capabilities: facts.capabilities,
        toolPolicy: facts.toolPolicy,
        executable: facts.executable,
        ...(entry.portGovernance ? { portGovernance: entry.portGovernance } : {}),
        status,
        ...(status === "unavailable" ? { reason: availability?.reason ?? "unavailable" } : {}),
      });
    }
    return { providers: views, admission: admissionTable() };
  };

  const invoke = async (raw: unknown, ctx: HandlerContext): Promise<Json> => {
    listen();
    const input = (raw ?? {}) as RlmInvokeInput;
    const parentRunId = ctx.runId;
    if (!parentRunId || !input.parent || input.parent.runId !== parentRunId) {
      throw new RlmRefusedError("rlm-top-level-invocation", `rlm.invoke must run inside its parent run (handler run ${parentRunId ?? "none"}, declared ${input.parent?.runId ?? "none"})`);
    }
    // Authority is caller-attested and re-checked: a request outside the parent's grant is refused, never silently narrowed (D4.3).
    const grant = new Set(input.parent.authorityTools ?? []);
    const outside = (input.authority?.tools ?? []).filter((tool) => !grant.has(tool));
    if (outside.length > 0) throw new RlmRefusedError("rlm-authority-exceeds-parent", `authority ${outside.join(", ")} is not a subset of the parent's grant`);
    if (input.parent.depth + 1 > input.parent.maxDepth) throw new RlmRefusedError("rlm-depth-exceeded", `depth ${input.parent.depth + 1} exceeds the governing maxDepth ${input.parent.maxDepth}`);
    if (input.budget.limit !== "unknown" && input.budget.reservationRef === undefined) throw new RlmRefusedError("rlm-budget-unverifiable", "a numeric budget limit needs a reservationRef the seam can consult");
    const entry = options.registry.get(input.providerId);
    if (!entry) throw new RlmRefusedError("rlm-provider-unknown", `provider ${input.providerId} is not registered`);
    if (entry.availability?.status === "unavailable") throw new RlmRefusedError("rlm-provider-unavailable", `provider ${input.providerId} is ${entry.availability.reason ?? "unavailable"}`);
    if (admissionTable().externalProvider === "refused") throw new RlmRefusedError("rlm-posture-refused", "this host's governance or posture forbids an external provider");
    if (input.attempt !== undefined && !(Number.isInteger(input.attempt) && input.attempt >= 1)) throw new RlmRefusedError("rlm-attempt-refused", `attempt must be a positive integer, got ${String(input.attempt)}`);
    if (typeof input.invocationId !== "string" || input.invocationId === "") throw new RlmRefusedError("rlm-invocation-unknown", "invocationId must be a non-empty string");
    const attempt = input.attempt ?? 1;

    const svc = service();
    const db = store();
    const caller: Caller = { actor: ctx.actor, tenant: ctx.tenant };
    const parent = await svc.getRun(caller, { runId: parentRunId });
    const childInput = childInputOf({ invocationId: input.invocationId, providerId: input.providerId, parent: input.parent, attempt, task: input.task as unknown as Json, authority: input.authority as unknown as Json, budget: input.budget as unknown as Json, ...(input.caseContext ? { caseContext: input.caseContext as unknown as Json } : {}) });
    const admitAndStart = options.getAdmitAndStart?.();
    if (!admitAndStart) throw new RlmRefusedError("rlm-authority-exceeds-parent", "rlm component requires runtime atomic admission and start binding");
    await ensureLegacyImported(db, svc, caller, parentRunId);
    const admittedAt = new Date().toISOString();
    const facts: AdmitFacts = {
      invocationId: input.invocationId, attempt, childRunId: crypto.randomUUID(), taskKey: taskKeyOf(input.task), providerId: input.providerId, requestFingerprint: requestFingerprint(childInput),
      principalId: parent.startedBy || RLM_AGENT_ID, principalKind: "agent", caseContextFingerprint: fingerprint((input.caseContext ?? null) as unknown as Json), depth: input.parent.depth + 1,
      admittedAt, budgetLimit: input.budget.limit, ...(input.budget.reservationRef ? { reservationRef: input.budget.reservationRef } : {}), request: childInput,
    };
    let started: { readonly view: RunView; readonly attempt: Attempt; readonly alreadyAdmitted: boolean };
    try {
      started = await admitAndStart(parentRunId, facts, parent.status === "cancelled");
    } catch (error) {
      if (error instanceof Refusal) throw refusedFrom(error);
      throw error;
    }
    if (started.alreadyAdmitted && (await statusOf(svc, caller, started.attempt)).status === "unknown") {
      throw new RlmRefusedError("rlm-invocation-ambiguous", `invocation ${input.invocationId} is ambiguous; reconcile it before retrying`);
    }
    return { invocationId: input.invocationId, runId: started.attempt.childRunId, status: "admitted" };
  };

  /** The attempt a caller names: from the aggregate, or an unimported pre-change binding (inspect-only). */
  const lookup = async (input: { invocationId: string; parentRunId?: string }, ctx: HandlerContext, what: string, release: boolean): Promise<{ parentRunId: string; attempt: Attempt; caller: Caller }> => {
    const svc = service();
    const db = store();
    const caller: Caller = { actor: ctx.actor, tenant: ctx.tenant };
    const parentRunId = await parentFor(svc, caller, input, ctx.runId, what);
    if (release || true) await ensureLegacyImported(db, svc, caller, parentRunId);
    const state = await readParent(db, parentRunId);
    const attempt = state.attempts.get(input.invocationId);
    if (!attempt) throw new RlmRefusedError("rlm-invocation-unknown", `invocation ${input.invocationId} is not recorded on run ${parentRunId}`);
    return { parentRunId, attempt, caller };
  };

  const inspect = async (raw: unknown, ctx: HandlerContext): Promise<Json> => {
    listen();
    const input = (raw ?? {}) as RlmInspectInput;
    const { attempt, caller } = await lookup(input, ctx, "inspection", false);
    const svc = service();
    if (attempt.legacy) {
      // Inspect-only: the child's own status when it can be seen, always labelled unverified; nothing is read as RLM evidence.
      const seen = attempt.childRunId ? await statusOf(svc, caller, attempt) : { status: "unknown" as RlmInvocationStatus };
      return { status: seen.status, evidence: ["legacy-unverified"], payment: DEFAULT_PAYMENT, providerId: attempt.providerId, isolation: "none", lastEventAt: attempt.admittedAt } as unknown as Json;
    }
    const seen = await statusOf(svc, caller, attempt);
    const child = seen.child;
    const outcome = child?.outcome ?? {};
    const view = child?.view;
    // Evidence is resolved from the recorded view, never copied: an erased view shows as erased.
    const reported = view?.payment ?? DEFAULT_PAYMENT;
    const payment: RlmPayment = attempt.budgetLimit === "unknown" ? { currency: reported.currency, spent: "unknown", basis: "unknown-budget-limit" } : reported;
    const notes = Array.isArray(outcome.notes) ? (outcome.notes as string[]) : [];
    const acceptedReconciled = (attempt.accepted?.terminal.kind === "complete" && attempt.accepted.terminal.reconciled)
      || attempt.accepted?.terminal.kind === "ambiguous-no-outcome"
      || attempt.accepted?.terminal.kind === "ambiguous-contradiction";
    return {
      status: seen.status,
      ...(view?.resultRef && seen.status === "completed" ? { resultRef: view.resultRef } : {}),
      evidence: [...(view?.evidence ?? []), ...notes],
      payment,
      providerId: attempt.providerId,
      isolation: view?.isolation ?? "none",
      lastEventAt: child?.lastEventAt ?? attempt.admittedAt,
      ...(outcome.reconciled === true || acceptedReconciled ? { reconciled: true } : {}),
    } as unknown as Json;
  };

  const cancel = async (raw: unknown, ctx: HandlerContext): Promise<Json> => {
    listen();
    const input = (raw ?? {}) as RlmCancelInput;
    const reason = input.reason || "rlm.cancel";
    const found = await lookup(input, ctx, "cancellation", true);
    const svc = service();
    const db = store();
    const { parentRunId, caller } = found;
    let a = found.attempt;
    if (a.legacy) {
      if (a.legacyReleased) return { status: "already-terminal" };
      if (!a.legacyVerified || !await verifyLegacyChild(db, parentRunId, a.invocationId, a.childRunId, a.providerId, false)) {
        throw new RlmRefusedError("rlm-attempt-refused", "legacy invocation ownership cannot be verified");
      }
      const entry = options.registry.get(a.providerId);
      if (!entry) throw new RlmRefusedError("rlm-provider-unknown", "legacy provider is not registered");
      if (!a.cancel) {
        let view: ViewShape | undefined;
        try { view = asView(snapshot(await entry.provider.inspect(a.childRunId))); } catch { /* unavailable is not proof */ }
        if (!view || view.invocationId !== a.invocationId) throw new RlmRefusedError("rlm-attempt-refused", "legacy provider observation is not tied to this invocation");
        if (isTerminalInvocationStatus(view.status)) {
          unwrap(await execute(db, parentRunId, { kind: "ReleaseLegacy", invocationId: a.invocationId, evidence: "terminal" }));
          return { status: "already-terminal" };
        }
      }
      unwrap(await execute(db, parentRunId, { kind: "RequestCancel", invocationId: a.invocationId, reason, scope: "provider-only" }));
      await effects.reconcile(parentRunId);
      a = (await readParent(db, parentRunId)).attempts.get(a.invocationId)!;
      const settled = a.cancel?.settled;
      // An unsettled stop is pending: the provider may already have been told, so neither a success nor a failure
      // may be reported for it (ADR-0014).
      const legacyCancel = settled === undefined ? "pending" : settled.outcome === "cancelled" ? "cancelled" : "failed";
      return { status: "cancelled", dispatched: true, providerCancel: legacyCancel, ...(settled?.errorClass ? { error: settled.errorClass } : {}) };
    }
    const before = await statusOf(svc, caller, a);
    // Finished already (completed, failed, cancelled): nothing to do, unless its cancellation is unsettled (then it is retried from facts).
    const settledOk = a.cancel?.settled && (a.cancel.settled.outcome === "cancelled" || a.cancel.settled.outcome === "not-dispatched");
    if (isReleased(a) || (isTerminalInvocationStatus(before.status) && !a.cancel && !(a.phase === "dispatching" && !a.aborted && !a.accepted)) || (settledOk && isTerminalInvocationStatus(before.status))) return { status: "already-terminal" } as unknown as Json;
    unwrap(await execute(db, parentRunId, (state) => ({ kind: "RequestCancel", invocationId: a.invocationId, reason, scope: state.attempts.get(a.invocationId)?.accepted ? "provider-only" : "child-and-provider" })));
    await effects.reconcile(parentRunId);
    a = (await readParent(db, parentRunId)).attempts.get(a.invocationId)!;
    const settled = a.cancel?.settled;
    // Unsettled is pending, not `not-dispatched`: the provider may have been called and the settlement write may be
    // what failed. Reporting `not-dispatched` would claim an effect never happened that may have (ADR-0014).
    const providerCancel = settled === undefined ? "pending" : settled.outcome === "cancelled" ? "cancelled" : settled.outcome === "failed" ? "failed" : "not-dispatched";
    return { status: "cancelled", dispatched: a.phase === "dispatching" && !a.aborted, providerCancel, ...(settled?.errorClass ? { error: settled.errorClass } : {}) } as unknown as Json;
  };

  return {
    id: "rlm",
    provides: [contract(RLM_CAPABILITIES.providers), contract(RLM_CAPABILITIES.invoke), contract(RLM_CAPABILITIES.inspect), contract(RLM_CAPABILITIES.cancel)],
    activate(fiber) {
      // Shutdown stops this worker: no more commits are heard and no scheduled or in-flight reconcile delivers an effect, so a runtime
      // that takes over the same store is the only one acting on it.
      closed = false;
      listening = false;
      arm();
      fiber.effects.register(() => {
        closed = true;
        if (ready) clearInterval(ready);
        unsubscribe?.();
        unsubscribe = undefined;
      }, "rlm-worker");
      fiber.provide<unknown, Json>(contract(RLM_CAPABILITIES.providers), async () => (await providers()) as unknown as Json);
      fiber.provide<unknown, Json>(contract(RLM_CAPABILITIES.invoke), invoke);
      fiber.provide<unknown, Json>(contract(RLM_CAPABILITIES.inspect), inspect);
      fiber.provide<unknown, Json>(contract(RLM_CAPABILITIES.cancel), cancel);
    },
  };
}

// ── the child agent ─────────────────────────────────────────────────────────────

interface RlmChildInput {
  readonly invocationId: string;
  readonly providerId: string;
  readonly runId: string;
  readonly depth: number;
  readonly maxDepth: number;
  readonly attempt?: number;
  readonly task: RlmInvokeRequest["task"];
  readonly authority: RlmInvokeRequest["authority"];
  readonly budget: RlmInvokeRequest["budget"];
  readonly caseContext?: RlmInvokeRequest["caseContext"];
}

/** An outcome record: constants and a REFERENCE to the view step; evidence is resolved from that step, never copied. */
const outcomeRecord = (o: { status: RlmInvocationStatus; viewStep?: string; notes?: readonly string[]; reconciled?: boolean }): Json =>
  toJson({ status: o.status, viewStep: o.viewStep ?? null, notes: o.notes ?? [], ...(o.reconciled ? { reconciled: true } : {}) });

/** Thrown inside the dispatch-result step on re-entry, where the provider must not be invoked again. */
class ReentryWithoutResult extends Error {}

interface DispatchRecord {
  readonly returned: boolean;
  readonly refused?: boolean;
  readonly refusalCode?: string;
  readonly diagnosticCode?: string;
  readonly errorClass?: string;
}

/**
 * The `agent.rlm` child run: a sequence of aggregate commands around one guarded provider call. It dispatches only for a child that
 * carries the protocol marker (a pre-change history is only inspected, then reconciled). `IntendDispatch` is the fence: a compare-and-set
 * that commits only if no cancel, revocation or parent cancellation was ordered first; only then is the provider called, and the
 * provider's cancel (if one is later requested) is delivered by the effect runner from state. A provider throws `RlmProviderRefusal`
 * to say it definitely did nothing; any other throw is ambiguous. The provider gets a frozen facade, and everything it returns passes
 * through one guarded snapshot.
 *
 * BREAKING (#113): `getService` and `getStore` are required for a dispatch; without them the agent fails closed.
 */
export function createRlmAgent(options: { readonly registry: RlmRegistry; readonly spawnPort?: StdioSpawnPort; readonly getService?: () => RuntimeService; readonly getStore?: () => DurableStore }): AgentDefinition {
  const spawn = options.spawnPort ?? unavailableSpawnPort();
  return {
    id: RLM_AGENT_ID,
    version: "1.0.0",
    async run(input, ctx): Promise<Json> {
      const store = options.getStore?.();
      const service = options.getService?.();
      if (!store || !service) throw new RlmRefusedError("rlm-authority-exceeds-parent", "the parent's authority cannot be verified (no service or store); no dispatch");
      const started = (await store.readStream(runStream(ctx.runId)))[0];
      const metadata = started?.metadata;
      const inputChild = isObject(input) ? input as unknown as RlmChildInput : undefined;
      const parentRunId = typeof metadata?.rlmParentRunId === "string" ? metadata.rlmParentRunId : inputChild?.runId;
      const invocationId = typeof metadata?.rlmInvocationId === "string" ? metadata.rlmInvocationId : inputChild?.invocationId;
      if (!parentRunId || !invocationId || (inputChild && (inputChild.runId !== parentRunId || inputChild.invocationId !== invocationId))) throw new Halt(false);
      const command = async (c: Command): Promise<Outcome> => execute(store, parentRunId, c);
      const abort = (reason: string): Promise<Outcome> => command({ kind: "RecordDispatchAborted", invocationId, reason });
      const unwrapTerminal = (outcome: Outcome) => {
        if (!outcome.ok && outcome.refusal.code === "withdrawn") throw new Halt(false);
        return unwrap(outcome);
      };
      const finish = (status: string, terminal: import("./rlm-invocation.ts").TerminalDecision): Json => {
        switch (terminal.kind) {
          case "complete": return { runId: ctx.runId, status, ...(terminal.reconciled ? { reconciled: true } : {}) };
          case "provider-refused": throw new Error(`provider refused the invocation (${terminal.code})`);
          case "ambiguous-no-outcome": throw new RlmRefusedError("rlm-invocation-ambiguous", `reconciliation of ${invocationId} must state an explicit result or failure`);
          case "ambiguous-contradiction": throw new RlmRefusedError("rlm-invocation-ambiguous", `the operator result for ${invocationId} contradicts the provider's ${terminal.providerStatus} view; override: true must be supplied in the original resolution (this invocation is now closed failed)`);
          case "legacy-unresolved": throw new Halt(false);
        }
      };
      const resolveLegacyTerminal = async (held: Attempt): Promise<import("./rlm-invocation.ts").TerminalDecision> => {
        const runEvents = await store.readStream(runStream(ctx.runId));
        const outcomeEvent = runEvents.find((e) => e.eventType === "run.step.completed" && e.metadata?.stepId === "step:rlm.outcome" && !e.erasure);
        const rlmOutcome = isObject(outcomeEvent?.payload) && isObject(outcomeEvent.payload.result) && isObject(outcomeEvent.payload.result.rlmOutcome)
          ? outcomeEvent.payload.result.rlmOutcome : undefined;
        const notes = Array.isArray(rlmOutcome?.notes) ? rlmOutcome.notes.filter((x): x is string => typeof x === "string") : [];
        const refusalNote = notes.find((n) => n.startsWith("provider-refused:"));
        if (refusalNote) {
          const code = refusalNote.slice("provider-refused:".length);
          return { kind: "provider-refused", code: classifyRefusalCode(code) };
        }
        if (held.aborted) {
          const ctrl = await store.readStream(rlmControlStream(parentRunId));
          const abortEv = ctrl.find((e) => e.eventType === "rlm.dispatch.aborted" && e.metadata?.invocationId === held.invocationId && !e.erasure);
          const reason = isObject(abortEv?.payload) && typeof abortEv.payload.reason === "string" ? abortEv.payload.reason : undefined;
          if (reason?.startsWith("provider refused: ")) {
            const code = reason.slice("provider refused: ".length);
            return { kind: "provider-refused", code: classifyRefusalCode(code) };
          }
          return { kind: "legacy-unresolved" };
        }
        if (notes.includes("reconciliation stated no outcome")) return { kind: "ambiguous-no-outcome" };
        const contraNote = notes.find((n) => /^operator result contradicts provider-view:(failed|timedOut|cancelled)$/.test(n));
        if (contraNote) {
          return { kind: "ambiguous-contradiction", providerStatus: contraNote.split(":")[1] as "failed" | "timedOut" | "cancelled" };
        }
        if (!held.disposition && held.accepted?.status === "failed" && rlmOutcome?.viewStep === "rlm.dispatch.view" && rlmOutcome.reconciled !== true && rlmOutcome.status === "failed") {
          return { kind: "complete", reconciled: false };
        }
        return { kind: "legacy-unresolved" };
      };
      const state = await readParent(store, parentRunId);
      const held = state.attempts.get(invocationId);
      const ownsChild = async (): Promise<boolean> => {
        const parentStarted = (await store.readStream(runStream(parentRunId)))[0];
        return !!started && started.runId === ctx.runId && metadata?.rlmProtocol === RLM_PROTOCOL && metadata.agent === RLM_AGENT_ID
          && started.tenant === ctx.tenant && parentStarted?.tenant === ctx.tenant
          && !!held && !held.legacy && held.phase !== "admitted" && held.childRunId === ctx.runId
          && held.principalId === ctx.actor.id && held.principalKind === ctx.actor.kind
          && metadata.startedBy === held.principalId && metadata.startedByKind === held.principalKind;
      };
      if (held?.accepted && !held.legacy) {
        if (!(await ownsChild())) throw new Halt(false);
        const terminal = held.accepted.terminal.kind === "legacy-unresolved" ? await resolveLegacyTerminal(held) : held.accepted.terminal;
        return finish(held.accepted.status, terminal);
      }
      // An erased request cannot drive a new provider effect; post-intent recovery can still finish reconciliation via durable metadata.
      if (!inputChild && !(held && !held.legacy && held.phase === "dispatching" && (await ownsChild()))) throw new Halt(false);
      const providerId = inputChild?.providerId ?? held!.providerId;
      const attempt = inputChild?.attempt ?? held?.attempt ?? 1;
      const request: RlmInvokeRequest | undefined = inputChild
        ? {
            invocationId: inputChild.invocationId, providerId: inputChild.providerId, runId: inputChild.runId, depth: inputChild.depth, maxDepth: inputChild.maxDepth, attempt, task: inputChild.task, authority: inputChild.authority, budget: inputChild.budget,
            ...(inputChild.caseContext ? { caseContext: inputChild.caseContext } : {}),
          }
        : undefined;
      const caller: Caller = { actor: ctx.actor, tenant: ctx.tenant };
      const myFingerprint = inputChild ? requestFingerprint(input) : "";
      // An unresolved child needs its provider; a child whose outcome is already accepted (replayed above) does not.
      const entry = options.registry.get(providerId);
      if (!entry) throw new RlmRefusedError("rlm-provider-unknown", `provider ${providerId} is not registered`);
      const record = (o: Parameters<typeof outcomeRecord>[0]): Promise<Json> => ctx.step("rlm.outcome", async () => toJson({ rlmOutcome: outcomeRecord(o) }));
      const accept = async (status: RlmInvocationStatus, observed: "terminal" | "operator", terminal: import("./rlm-invocation.ts").TerminalDecision, viewStep?: string, stopProvider?: string, disposition?: string) => {
        const result = unwrapTerminal(await command({ kind: "AcceptOutcome", invocationId, status, observed, terminal, ...(disposition !== undefined ? { disposition } : {}), ...(viewStep ? { viewRef: viewStep } : {}), ...(stopProvider ? { stopProvider } : {}) }));
        const accepted = result.state.attempts.get(invocationId)?.accepted;
        if (!accepted) throw new Error("accepted RLM outcome missing from control state");
        return accepted;
      };

      // 1. Intent: only for a history this protocol admitted, with a provider still available at execution time, and only if the
      //    aggregate lets the intent commit (nothing withdrawn it first). `fresh` is true only in the pass that commits it.
      let fresh = false;
      let legacy = false;
      if (inputChild) {
        await ctx.step("rlm.dispatch.intent", async () => {
          if (ctx.signal.aborted) throw new Error("cancelled before dispatch");
          const first = (await store.readStream(runStream(ctx.runId)))[0];
          if ((first?.metadata as { rlmProtocol?: unknown } | undefined)?.rlmProtocol !== RLM_PROTOCOL) return toJson({ legacy: true });
          const live = options.registry.get(providerId);
          if (!live || live.availability?.status === "unavailable") {
            await abort("the provider is unavailable at execution time");
            throw new RlmRefusedError("rlm-provider-unavailable", `provider ${providerId} is not available to dispatch`);
          }
          const outcome = await command({ kind: "IntendDispatch", invocationId, requestFingerprint: myFingerprint, childRunId: ctx.runId });
          if (!outcome.ok) {
            if (outcome.refusal.code === "withdrawn") await abort(outcome.refusal.reason);
            throw refusedFrom(outcome.refusal);
          }
          // `committed`: this very call appended the intent. Otherwise an earlier pass committed it and died before recording this step: the
          // provider may have been called, so this pass must not call it again.
          fresh = outcome.committed;
          return toJson({ intended: true });
        }).then((step) => {
          legacy = isObject(step as Json) && (step as { legacy?: boolean }).legacy === true;
        });
      }

      // 2. Dispatch, once. On re-entry the step body runs only when no result was recorded, and then refuses to invoke.
      let dispatch: DispatchRecord;
      if (legacy) dispatch = { returned: false, errorClass: "legacy-history" };
      else {
        try {
          // An erased step result reads back as null: missing evidence (the intent still forbids a second invoke), never a crash.
          dispatch = ((await ctx.step("rlm.dispatch.result", async (): Promise<Json> => {
            if (!fresh || !request) throw new ReentryWithoutResult();
            // One synchronous fold-read immediately before the call: a cancel, revocation or parent cancellation ordered after the intent
            // is delivered to the provider by the effect runner (a cancel for a run it has not started must stick), so do not start it.
            const own = await service.getRun(caller, { runId: ctx.runId });
            const state = await readParent(store, parentRunId);
            const a = state.attempts.get(invocationId);
            const refuse = async (message: string): Promise<never> => {
              await abort(message); // positive evidence that the provider was never called
              throw new Error(message);
            };
            if (own.status === "cancelled") return refuse("cancelled before dispatch (this run was cancelled)");
            if (!a || a.cancel || withdrawnReason(state, invocationId) || ctx.signal.aborted) return refuse("cancelled before dispatch");
            try {
              await entry.provider.invoke(request, spawn, toProviderFacade(ctx));
              return toJson({ returned: true });
            } catch (error) {
              if (ctx.signal.aborted || error instanceof Halt) throw error;
              const c = classifyThrown(error);
              if (c.kind === "refusal") return toJson({ returned: false, refused: true, refusalCode: c.code, diagnosticCode: c.diagnosticCode });
              return toJson({ returned: false, errorClass: c.errorClass });
            }
          })) as unknown as DispatchRecord | null) ?? { returned: false, errorClass: "result-erased" };
        } catch (error) {
          if (!(error instanceof ReentryWithoutResult)) throw error;
          dispatch = { returned: false, errorClass: "reentered-without-result" };
        }
      }
      if (dispatch.refused) {
        const diagnostic = dispatch.diagnosticCode ?? dispatch.refusalCode ?? "refused";
        const refusalClass = classifyRefusalCode(dispatch.refusalCode);
        await record({ status: "failed", notes: [`provider-refused:${diagnostic}`] });
        await abort(`provider refused: ${diagnostic}`);
        const terminal = { kind: "provider-refused" as const, code: refusalClass };
        const accepted = await accept("failed", "terminal", terminal);
        return finish(accepted.status, accepted.terminal);
      }

      // 3. Inspect the original invocation: one guarded snapshot, validated, and only a view accepted as this invocation's is persisted.
      const askProvider = (acceptUnnamed: boolean) => async (): Promise<Json> => {
        try {
          const snap = snapshot(await entry.provider.inspect(ctx.runId));
          const view = asView(snap);
          if (!view) return unverified("foreign view ignored");
          if (view.invocationId === invocationId || (acceptUnnamed && view.invocationId === undefined)) return snap as Json;
          return unverified("foreign view ignored");
        } catch (error) {
          return unverified(`inspect failed: ${safeErrorClass(error)}`);
        }
      };
      const invokedNow = fresh && dispatch.returned;
      const recorded = ((await ctx.step("rlm.dispatch.view", async () => {
        const snap = await askProvider(invokedNow)();
        const view = asView(snap)!;
        const tied = view.invocationId === invocationId || (invokedNow && view.invocationId === undefined);
        return toJson({ view: snap, closed: tied && isTerminalInvocationStatus(view.status) });
      })) as unknown as { view: Json; closed: boolean } | null) ?? { view: unverified("view erased"), closed: false };
      const view = asView(recorded.view) ?? asView(unverified("foreign view ignored"))!;
      const threw = dispatch.errorClass ? [`provider-invoke-threw:${dispatch.errorClass}`] : [];
      if (recorded.closed) {
        await record({ status: view.status, viewStep: "rlm.dispatch.view", notes: threw });
        const terminal = { kind: "complete" as const, reconciled: false };
        const accepted = await accept(view.status, "terminal", terminal, "rlm.dispatch.view");
        return finish(accepted.status, accepted.terminal);
      }

      // 4. Ambiguous: park for an operator. The operator's word is a disposition; only the provider's own terminal state, or a settled
      //    cancel, releases the task.
      const resolution = (await ctx.waitFor(`ambiguous:${invocationId}`, {
        type: "ambiguous-invocation",
        condition: { kind: "ambiguous_invocation", capability: RLM_CAPABILITIES.invoke, invocationId, providerId },
        payload: toJson({ invocationId, providerId, runId: ctx.runId }),
      })) as { readonly failure?: unknown; readonly result?: unknown; readonly override?: unknown } | null;
      let operatorClass = (await readParent(store, parentRunId)).attempts.get(invocationId)?.operatorClass;
      if (!operatorClass) {
        // The executor may hold a stale copy: check the durable source before committing only the bounded classification.
        const erasuresVersion = await store.streamVersion("$erasures");
        const events = await store.readStream(runStream(ctx.runId));
        const resumed = events.find((e) => e.eventType === "run.resumed" && e.metadata?.stepId === `wait:ambiguous:${invocationId}`);
        const persisted = isObject(resumed?.payload) ? resumed.payload.input : undefined;
        if (!resumed || resumed.erasure || JSON.stringify(persisted) !== JSON.stringify(resolution)) throw new Halt(false);
        const classification = { kind: resolution?.failure ? "failure" as const : resolution?.result !== undefined && resolution.result !== null ? "result" as const : "none" as const, override: resolution?.override === true };
        try {
          const classified = unwrapTerminal(await execute(store, parentRunId, { kind: "ClassifyOperator", invocationId, classification }, { streamId: "$erasures", expectedVersion: erasuresVersion }));
          operatorClass = classified.state.attempts.get(invocationId)?.operatorClass;
        } catch (error) { if (error instanceof ConcurrencyError) throw new Halt(true); throw error; }
        if (!operatorClass) throw new Halt(false);
      }
      const latestRaw = ((await ctx.step("rlm.reconcile.view", async () => {
        const held = (await readParent(store, parentRunId)).attempts.get(invocationId)?.providerClass;
        if (held) return toJson({ view: unverified("provider view unavailable") });
        const snap = await askProvider(false)();
        const view = asView(snap) ?? asView(unverified("foreign view ignored"))!;
        unwrapTerminal(await command({ kind: "ClassifyProvider", invocationId, tied: view.invocationId === invocationId, status: view.status }));
        return toJson({ view: snap });
      })) as unknown as { view: Json } | null) ?? { view: unverified("view erased") };
      const latest = asView(latestRaw.view) ?? asView(unverified("foreign view ignored"))!;
      const providerClass = (await readParent(store, parentRunId)).attempts.get(invocationId)?.providerClass;
      if (!providerClass) throw new Halt(false); // old or erased step without a durable classification
      const latestTied = providerClass.tied;
      const providerStatus = providerClass.status as RlmInvocationStatus;
      const providerTerminal = latestTied && isTerminalInvocationStatus(providerStatus);
      const failed = operatorClass.kind === "failure";
      const explicit = operatorClass.kind !== "none";
      const notes = latestTied ? [`provider-view:${providerStatus}`, ...threw] : ["foreign view ignored", ...threw];
      const viewStep = latestTied ? "rlm.reconcile.view" : undefined;
      const disposition = operatorClass.kind;
      if (!explicit) {
        await record({ status: "failed", notes: [...notes, "reconciliation stated no outcome"], ...(viewStep ? { viewStep } : {}), reconciled: true });
        const terminal = { kind: "ambiguous-no-outcome" as const };
        const accepted = await accept("failed", providerTerminal ? "terminal" : "operator", terminal, viewStep, providerTerminal ? undefined : "reconciliation stated no outcome", disposition);
        return finish(accepted.status, accepted.terminal);
      }
      const contradicted = !failed && latestTied && ["failed", "timedOut", "cancelled"].includes(providerStatus);
      if (contradicted && !operatorClass.override) {
        await record({ status: "failed", notes: [...notes, `operator result contradicts provider-view:${providerStatus}`], ...(viewStep ? { viewStep } : {}), reconciled: true });
        const terminal = { kind: "ambiguous-contradiction" as const, providerStatus: providerStatus as "failed" | "timedOut" | "cancelled" };
        const accepted = await accept("failed", "terminal", terminal, viewStep, undefined, disposition);
        return finish(accepted.status, accepted.terminal);
      }
      const status: RlmInvocationStatus = failed ? "failed" : "completed";
      const finalNotes = contradicted ? [...notes, `operator override of provider-view:${providerStatus}`] : failed && latestTied && providerStatus === "completed" ? [...notes, "operator failure contradicts provider-view:completed"] : notes;
      await record({ status, notes: finalNotes, ...(viewStep ? { viewStep } : {}), reconciled: true });
      const terminal = { kind: "complete" as const, reconciled: true };
      // The accepted outcome and any request to stop the provider commit together.
      const accepted = providerTerminal
        ? await accept(status, "terminal", terminal, viewStep, undefined, disposition)
        : await accept(status, "operator", terminal, viewStep, "operator disposition while the provider is not seen terminal", disposition);
      return finish(accepted.status, accepted.terminal);
    },
  };
}
