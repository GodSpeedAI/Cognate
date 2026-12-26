// Transport-independent runtime service and agent authoring contract (spec §8, §10, §12, §22, §32; ADR-0011).
import type { Json, ProjectionCheckpoint, StoredEvent } from "@godspeedai/cognate-events";
import type { Principal, SemanticRef } from "@godspeedai/cognate-kernel-api";
import type { Assignment, AssignmentEvent, AssignmentEventName, BudgetBreach, Currency, SpendEntry } from "./assignment.ts";
import type { StateUpdate } from "./state.ts";

export interface SeaAssignmentRef {
  /** Exact SEA delegation link; reissued links for an assignment are distinct. */
  readonly linkId: string;
  readonly caseId: string;
  readonly assignmentId: string;
  readonly episodeRef: string;
}

// ── Case context (FDE semantic exhaust, WP-15) ─────────────────────────────────

/**
 * Optional case anchor for a run. When present, every consequential run event carries it into its
 * `godspeed.interaction_event` observation; when absent the run behaves exactly as before. Recorded once, on
 * `run.started`, so it is frozen for the run's life.
 */
export interface CaseContext {
  /** Pinned semantic-world revision: `world:<name>@sha256:<64 hex>`. */
  readonly worldRef: string;
  /** Declared element the run addresses, `namespace::name`; an invocation's own semantic ref wins when it has one. */
  readonly semanticRef: string;
  readonly caseId: string;
  readonly planItemId: string;
  /** SOP role of the run's principal. */
  readonly role: string;
  readonly kind: "evaluated" | "exploratory";
  /** `episode:<case>:<item>:<n>@sha256:<64 hex>`; required when `kind` is `evaluated`. */
  readonly episodeRef?: string;
  /** `assign:<caseId>:<stepId>:<n>:<k>`; present when the work was delegated. */
  readonly assignmentId?: string;
  /** RealityTrace `question:`/`threshold:` ids; evaluated events carry them (may be empty). */
  readonly expectationRefs?: readonly string[];
  /** RD-02 provenance flag. Default `live`; `program.run` invocations are always `program`. */
  readonly executorProvenance?: "program" | "live" | "injected_fault";
}

// ── Agent authoring ────────────────────────────────────────────────────────────

export interface WaitSpec {
  /** Continuation type, e.g. `refund-approval`. */
  readonly type: string;
  readonly condition: Json;
  readonly payload: Json;
  /** Epoch ms. */
  readonly expiresAt?: number;
  readonly semanticRef?: SemanticRef;
}

export interface ArtifactInput {
  readonly name: string;
  readonly mediaType: string;
  readonly bytes: Uint8Array;
  /** Principal ids allowed to read; empty = any principal of the tenant. */
  readonly readers?: readonly string[];
  readonly representations?: readonly { readonly mediaType: string; readonly bytes: Uint8Array }[];
}

/**
 * What an agent sees while running. Every method is durable and replay-safe: results are recorded as events
 * on the run stream under a deterministic step id, and re-entry after a suspension or restart returns the
 * recorded result instead of repeating the work. Agent code must be deterministic given those results.
 */
export interface RunContext {
  readonly runId: string;
  readonly agent: string;
  readonly tenant: string;
  readonly scopeId: string;
  readonly correlationId: string;
  readonly actor: Principal;
  /** Aborted when the run is cancelled. */
  readonly signal: AbortSignal;
  /** Run a nondeterministic unit once and record its JSON result as `run.step.completed`. */
  step<T extends Json>(id: string, fn: () => T | Promise<T>): Promise<T>;
  /** Record a run-scoped fact (e.g. `message.delta`, `state.changed`). Emitted once across replays. */
  emit(eventType: string, payload: Json): Promise<void>;
  /**
   * Resolve and invoke a capability through the kernel and policy; the result is recorded. Throws `InvocationFailedError` on typed failure.
   * `authorityClaims` are this call's assertions (flat string/number values), carried verbatim to the governance
   * authority with the decision request and recorded with the invocation; they never grant anything by themselves.
   */
  invoke(capability: string, input: Json, options?: { readonly version?: string; readonly authorityClaims?: Readonly<Record<string, string | number>> }): Promise<Json>;
  /** Produce a durable artifact attributed to this run; returns its id. */
  artifact(input: ArtifactInput): Promise<string>;
  /**
   * Suspend until a durable continuation is resolved. Returns the resolution input on resume.
   * Cancellation or expiry of the continuation fails the run with `ContinuationClosedError`.
   */
  waitFor(id: string, spec: WaitSpec): Promise<Json>;
  /**
   * Recall authorized prior knowledge relevant to `text` (spec §16). The result is recorded as a step so replay
   * is deterministic. Returns `{ status: "degraded" }` when cognition is unavailable or not configured.
   */
  recall(id: string, query: { readonly text: string; readonly k: number }): Promise<{ readonly status: "ok" | "degraded"; readonly items: readonly { readonly sourceRef: string; readonly score: number; readonly value: Json }[] }>;
  /**
   * The run's current shared state: the fold of every `state.changed` event for this run, whether emitted by the
   * agent or written by a caller through `RuntimeService.updateState`. Recorded as a step under `id`, so replay
   * returns the value that was read rather than re-reading state that may have changed since.
   */
  state(id: string): Promise<Json>;
  /**
   * A replay-safe snapshot of durable state shared by every run in this correlation/thread. The snapshot is
   * recorded under `id`, so a replay returns the value originally observed rather than a later caller edit.
   */
  sharedState(id: string): Promise<Json>;
  /** Atomically update durable thread state. The result is recorded under `id` and is replay-safe. */
  updateSharedState(id: string, update: StateUpdate): Promise<{ readonly state: Json; readonly version: number }>;
  /** Snapshot currently valid remote offers for this run's caller and agent. Recorded for replay. */
  remoteOffers(id: string): Promise<readonly RemoteCapabilityOffer[]>;
  /** Commit a call to a live remote offer as a durable continuation. */
  invokeRemoteOffer(id: string, offerId: string, input: Json, options?: { readonly expiresAt?: number }): Promise<Json>;
}

export interface AgentDefinition {
  /** Capability id the agent is published as, e.g. `agent.refund`. */
  readonly id: string;
  readonly version: string;
  /** This agent only writes down what it is given. Its runs have a lane of their own and take none of `maxConcurrentRuns`, so
   *  a fact is on record at once, however busy the other agents are, and a run may wait for a recording it started without
   *  holding it up. Resource keys still apply. In return the runtime refuses it steps, capabilities, remote offers and
   *  waiting, and the host has to name it in `execution.recorders`. */
  readonly records?: true;
  /** Deterministic given recorded step results. Return value becomes the run output. */
  run(input: Json, context: RunContext): Promise<Json>;
}

export class InvocationFailedError extends Error {
  override readonly name = "InvocationFailedError";
  constructor(
    readonly capability: string,
    readonly failure: Json,
  ) {
    super(`Invocation of ${capability} failed: ${JSON.stringify(failure)}`);
  }
}

export class ContinuationClosedError extends Error {
  override readonly name = "ContinuationClosedError";
}

// ── Service ────────────────────────────────────────────────────────────────────

export type RunStatus = "running" | "waiting" | "completed" | "failed" | "cancelled";

/** A public projection read: the caller-tenant rows plus the fold checkpoint that produced them. The
 * checkpoint is never ahead of the rows (DEBT-021) — a reader compares it against the position of the
 * events it has observed to know whether its view is fresh. */
export interface ProjectionRead {
  readonly rows: readonly { readonly key: string; readonly value: Json }[];
  readonly checkpoint: ProjectionCheckpoint | null;
}

export interface RunView {
  readonly runId: string;
  readonly agent: string;
  readonly tenant: string;
  readonly status: RunStatus;
  readonly input: Json;
  readonly output: Json;
  readonly error: string | null;
  readonly correlationId: string;
  readonly startedBy: string;
  /** Continuation ids the run is currently waiting on. */
  readonly waitingOn: readonly string[];
}

export interface ContinuationView {
  readonly id: string;
  readonly runId: string;
  readonly type: string;
  readonly status: "OPEN" | "RESUMED" | "CANCELLED" | "EXPIRED" | "FAILED" | "BLOCKED";
  readonly condition: Json;
  readonly payload: Json;
  readonly version: number;
  readonly expiresAt: number | null;
}

export type ServiceErrorCode = "not_found" | "permission_denied" | "invalid_argument" | "failed_precondition" | "unavailable" | "deadline_exceeded" | "already_exists" | "unauthenticated" | "resource_exhausted" | "invalid_cursor";

/** Typed service failure; transports map codes to their own status (e.g. Connect `Code`). */
export class ServiceError extends Error {
  override readonly name = "ServiceError";
  constructor(
    readonly code: ServiceErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Message prefix that names a terminal stream-cursor failure on every transport (SEA-Forge#153 R7).
 * The wire form is Connect `FailedPrecondition` + this prefix: a 0.23 client maps unknown Connect
 * codes to `unavailable`, which would mislabel this terminal error as retryable, so the typed
 * `invalid_cursor` code rides the prefix instead (legacy `legacy_idempotency_replay_rejected:`
 * precedent). New clients recover the typed code from either the code or the prefix. */
export const INVALID_CURSOR_PREFIX = "invalid_cursor:";

/** The one constructor for a terminal cursor failure, so the code and the message prefix never drift. */
export function invalidCursorError(detail: string): ServiceError {
  return new ServiceError("invalid_cursor", detail.startsWith(INVALID_CURSOR_PREFIX) ? detail : `${INVALID_CURSOR_PREFIX} ${detail}`);
}

/** Whether `error` is a terminal invalid-cursor failure, by typed code or by the wire prefix (R7).
 * The prefix arm accepts any Error: a service that predates the typed code surfaces only the
 * prefixed message (as failed_precondition), and that still names the same terminal failure. */
export function isInvalidCursorError(error: unknown): boolean {
  return (error instanceof ServiceError && error.code === "invalid_cursor") || (error instanceof Error && error.message.startsWith(INVALID_CURSOR_PREFIX));
}

/** Identity of the caller as established by the transport's authenticator, never by the request body (spec §32). */
export interface Caller {
  readonly actor: Principal;
  readonly tenant: string;
}

/** A live capability advertisement from a remote caller-owned surface. */
export interface RemoteCapabilityOffer {
  /** Stable only for this offer lifetime; it never grants authority. */
  readonly id: string;
  /** Connection/session lease supplied by the offering client. */
  readonly leaseId: string;
  /** Agent for which this offer may be planned. */
  readonly agent: string;
  readonly scopeId: string;
  readonly contract: { readonly id: string; readonly version: string; readonly attributes?: Readonly<Record<string, Json>> };
  readonly description: string;
  readonly inputSchema: Json;
  readonly outputSchema?: Json;
  /** Epoch milliseconds; unavailable at and after this time. */
  readonly expiresAt: number;
}

/**
 * The resource an observation is about. Identity is the pair (worldId, resource): equal resource
 * strings in different execution worlds are different things and are never merged.
 */
export interface ObservationSubject {
  readonly worldId?: string;
  /** Resource key within the world (path, `port/<n>`, `process/<pid>`, …). */
  readonly resource: string;
  readonly kind?: string;
}

/**
 * How a noticed fact relates to action/execution. Observation is never intent. Causation is cited
 * only when `kind === "caused"`; otherwise it is left unknown and never invented.
 */
export interface ObservationAttribution {
  readonly kind: "unattributed" | "correlated" | "caused";
  readonly correlationId?: string;
  /** The event id of the execution believed to have caused the fact (only when `kind === "caused"`). */
  readonly causationEventId?: string;
  readonly confidence?: "observed" | "inferred" | "unknown";
}

/** A fact noticed about reality, to be recorded as a semantic observation (not an action/run). */
export interface ObservationInput {
  readonly kind: string;
  readonly subject: ObservationSubject;
  readonly facts: Json;
  readonly source: { readonly observer: string; readonly provider?: string; readonly method?: string };
  readonly evidence?: Json;
  readonly attribution?: ObservationAttribution;
  /** Source-claimed time (ISO-8601). Provenance only; never ordering authority. */
  readonly observedAt: string;
  readonly idempotencyKey: string;
}

/** The durable record of one observation. `runId` is null: an observation is not part of a run. */
export interface ObservationView {
  readonly observationId: string;
  readonly eventId: string;
  readonly kind: string;
  readonly subject: ObservationSubject;
  readonly observedAt: string;
  readonly recordedAt: string;
  readonly attribution: {
    readonly kind: "unattributed" | "correlated" | "caused";
    readonly confidence: "observed" | "inferred" | "unknown";
    readonly correlationId: string | null;
    readonly causationEventId: string | null;
  };
}

export interface RuntimeService {
  /**
   * `state` seeds the run's shared state (a caller-sourced `state.changed` snapshot committed with `run.started`).
   * `assignment` (WP-23) binds the run to an `assignment.v1` payload: it requires `caseContext`, which it must agree
   * with (case, step, episode, id), and it fills the context's `episodeRef` and `assignmentId`. `linkExpiresAt` is the
   * `expires_at` of the delegation link; a later resume is refused after it. Refusals carry an `ASSIGNMENT_*` code.
   */
  /**
   * Start a run. `scopeId` is the run's scope: the identifier its events, memory and artifacts are scoped to. Omitted,
   * it is the runtime's own scope, which is what every caller got before this field existed. A session-scoped caller
   * passes its session id, and the runtime records it at start — the run cannot change it afterwards, and nothing an
   * agent emits can either.
   *
   * `traceparent` (SEA-Forge#142) is the optional W3C trace carrier. In-process callers pass it as this field — no
   * header is needed; over Connect the serving layer extracts it from the `traceparent` header and threads it in.
   * When it has the valid `version-traceid-spanid-flags` shape, its trace-id part (32 hex) is frozen as `traceId`
   * on `run.started` beside `caseContext` and stamped on the run's events; absent or malformed, the field is
   * ignored and the run's events are exactly as before. It never changes correlation ids (R8).
   */
  startRun(caller: Caller, request: { readonly agent: string; readonly input: Json; readonly idempotencyKey: string; readonly correlationId?: string; readonly state?: Json; readonly caseContext?: CaseContext; readonly assignment?: Assignment; readonly linkExpiresAt?: string; readonly scopeId?: string; readonly assignmentLinkId?: string; readonly assignmentRef?: SeaAssignmentRef; readonly traceparent?: string }): Promise<RunView>;
  getRun(caller: Caller, request: { readonly runId: string }): Promise<RunView>;
  cancelRun(caller: Caller, request: { readonly runId: string; readonly reason: string; readonly idempotencyKey: string }): Promise<RunView>;
  /**
   * Committed events visible to the caller's tenant, in store position order, starting after `afterPosition`.
   * Follows live commits until `signal` aborts. Resume after disconnect by passing the last seen position
   * (the cursor is the store-wide position, SEA-Forge#153 R2).
   *
   * `requestId` is a caller-supplied correlation token for this stream open: transports echo it on the
   * wire envelope for correlation only (R4) — it does not dedupe the stream, and the yielded
   * `StoredEvent`s are unchanged (R1). Dispatch dedupe stays with the unary idempotency keys.
   *
   * An unsatisfiable cursor at stream open — malformed (negative/non-integer) or beyond the store head —
   * fails the stream once with a terminal `invalid_cursor` ServiceError (message prefixed
   * `invalid_cursor:`) instead of blocking (R3, checked at open only).
   */
  events(caller: Caller, request: { readonly afterPosition?: number; readonly runId?: string; readonly correlationId?: string; readonly signal?: AbortSignal; readonly follow?: boolean; readonly requestId?: string }): AsyncIterable<StoredEvent>;
  /** The newest committed position: where a client that only wants new events starts to follow `events`. */
  headPosition(caller: Caller): Promise<number>;
  listContinuations(caller: Caller, request: { readonly runId?: string; readonly status?: ContinuationView["status"] }): Promise<ContinuationView[]>;
  resolveContinuation(
    caller: Caller,
    request: { readonly continuationId: string; readonly action: "resume" | "cancel"; readonly input?: Json; readonly reason?: string; readonly idempotencyKey: string; readonly expectedVersion?: number },
  ): Promise<{ readonly outcome: "transitioned" | "duplicate" | "already_terminal"; readonly continuation: ContinuationView }>;
  /** `traceparent` is the optional W3C trace carrier, as on `startRun`: in-process callers pass the field, the Connect serving layer extracts the header; malformed is ignored, never a failure. */
  invoke(caller: Caller, request: { readonly capability: string; readonly input: Json; readonly correlationId?: string; readonly idempotencyKey?: string; readonly deadline?: number; readonly traceparent?: string }): Promise<Json>;
  getArtifact(caller: Caller, request: { readonly artifactId: string; readonly representation?: string }): Promise<{ readonly id: string; readonly name: string; readonly mediaType: string; readonly contentHash: string; readonly bytes: Uint8Array }>;
  readProjection(caller: Caller, request: { readonly name: string }): Promise<ProjectionRead>;
  /**
   * Write a non-terminal run's shared state as the caller: appends a caller-sourced `state.changed` event that the
   * agent observes through `RunContext.state`. Validated against the current state (`invalid_argument` if a patch
   * does not apply), authorized as `run.state.update`, idempotent by key, and optionally guarded by
   * `expectedVersion` — the count of caller writes so far (`failed_precondition` on mismatch or on a terminal run).
   */
  /**
   * Runs of the caller's tenant, oldest first by start, optionally narrowed to one correlation id (e.g. a Harness
   * `session:<id>` or an AG-UI `agui-thread:<id>`) and/or agent. Served from an index maintained atomically with
   * `run.started`, never by scanning the event log.
   */
  listRuns(caller: Caller, request: { readonly correlationId?: string; readonly agent?: string }): Promise<RunView[]>;
  updateState(
    caller: Caller,
    request: { readonly runId: string; readonly update: StateUpdate; readonly idempotencyKey: string; readonly expectedVersion?: number },
  ): Promise<{ readonly state: Json; readonly version: number }>;
  /** Read durable state shared by all runs in one caller-authorized thread. */
  readSharedState(caller: Caller, request: { readonly threadId: string }): Promise<{ readonly state: Json; readonly version: number }>;
  /**
   * Atomically update durable state shared by all runs in one caller-authorized thread. `expectedVersion` guards
   * against stale writers; `idempotencyKey` replays the recorded result without a second event.
   */
  updateSharedState(
    caller: Caller,
    request: { readonly threadId: string; readonly update: StateUpdate; readonly idempotencyKey: string; readonly expectedVersion?: number },
  ): Promise<{ readonly state: Json; readonly version: number }>;
  /**
   * Record a semantic observation: a fact noticed about reality, NOT an action or a run. Appends a run-less
   * `observation.recorded` event with observation provenance (`metadata.source:"observation"`). Causation is cited
   * only when `attribution.kind === "caused"` (`causationId` set); otherwise it stays null — an observed fact with
   * unknown causation is represented truthfully, never invented. Authorized as `observation.record`; idempotent by
   * key (a replay returns the recorded observation without a second event). World-scoped: the subject resource is
   * the pair (worldId, resource). This is an in-process, mechanism-layer door in v0 — not exposed over the public
   * Connect surface.
   */
  observe(caller: Caller, request: ObservationInput): Promise<ObservationView>;
  /** Publish or renew a caller-owned, lease-bound remote capability offer. */
  publishRemoteOffer(caller: Caller, request: { readonly leaseId: string; readonly agent: string; readonly contract: RemoteCapabilityOffer["contract"]; readonly description: string; readonly inputSchema: Json; readonly outputSchema?: Json; readonly ttlMs: number }): Promise<RemoteCapabilityOffer>;
  /** Current offers visible to this caller for planning the named agent. */
  listRemoteOffers(caller: Caller, request: { readonly agent: string }): Promise<readonly RemoteCapabilityOffer[]>;
  /** Revoke one of the caller's offers. Committed continuations remain durable. */
  revokeRemoteOffer(caller: Caller, request: { readonly offerId: string }): Promise<void>;
}

// ── Assignment binding (WP-23) ─────────────────────────────────────────────────

/** The assignment a run is bound to, folded from the run stream. */
export interface AssignmentView {
  readonly runId: string;
  readonly assignment: Assignment;
  /** The last lifecycle event of the sequence. */
  readonly status: AssignmentEventName;
  /** Cumulative spend per currency, including an overrun that stopped the run. */
  readonly spend: readonly SpendEntry[];
  /** Spend carried by the last lifecycle event: the last cumulative spend that was within budget. */
  readonly acceptedSpend: readonly SpendEntry[];
  /** Set when a spend above a numeric limit stopped the run: what was exceeded. */
  readonly budgetExceeded?: readonly BudgetBreach[];
  readonly linkExpiresAt?: string;
  /** The contract's lifecycle events, in order. */
  readonly events: readonly AssignmentEvent[];
}

/** Lifecycle of the assignment a run was opened from. Refusals throw `AssignmentRefusedError` (an `ASSIGNMENT_*` code). */
export interface AssignmentService {
  getAssignment(caller: Caller, request: { readonly runId: string }): Promise<AssignmentView>;
  /** Pause the run: records `interrupted`, stops the current execution pass, and keeps the assignment id. */
  interruptAssignment(caller: Caller, request: { readonly runId: string; readonly reason: string; readonly idempotencyKey: string }): Promise<AssignmentView>;
  /**
   * Continue an interrupted run under the SAME assignment id. Refused with ASSIGNMENT_LINK_EXPIRED after the delegation
   * link's `expires_at` (given at start): a new link means a new delegation, so a new `k` and a new run.
   */
  resumeAssignment(caller: Caller, request: { readonly runId: string; readonly idempotencyKey: string }): Promise<AssignmentView>;
  /**
   * Record spend in one currency (`amount` is added; `"unknown"` makes the currency unknown). A cumulative numeric
   * spend above a numeric limit stops the run with ASSIGNMENT_BUDGET_EXCEEDED: the overrun is recorded, never dropped.
   */
  recordSpend(caller: Caller, request: { readonly runId: string; readonly currency: Currency; readonly amount: number | "unknown"; readonly idempotencyKey: string }): Promise<AssignmentView>;
}
