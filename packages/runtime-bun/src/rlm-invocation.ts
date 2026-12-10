// The RLM invocation aggregate: the one owner of an invocation's lifecycle (PR #94, root-cause fix).
//
// An RLM invocation is admitted, its child is started, its dispatch is intended, it is cancelled or revoked, its outcome is
// observed and accepted, and it is released. Before this module those facts were decided by separate entry points (the service's
// `startRun` and `cancelRun`, the capability handlers, worker recovery, operator resolution, erasure, the legacy fallback), each
// with its own partial view; every new entry point and every interleaving of two of them was a new bypass.
//
// Now there is one aggregate per parent run, folded ONLY from the parent's `rlm-control/<parentRunId>` stream:
//
//   evolve(state, event)            pure: how one committed event changes the state
//   decide(state, command)          pure and total: events to append, or a Refusal; a command's precondition is a state of the
//                                   aggregate and nothing else
//   execute(store, parent, command) the ONLY function that appends: fold, decide, append with a compare-and-set on the stream
//                                   version, re-fold and decide again on a lost race. Any append, even a parent cancel on an
//                                   empty stream, advances the version.
//   commitControl                   the one place a control append is built (the service uses it to commit a transition
//                                   atomically with the run events it belongs to)
//
// Effects (start the child run, call the provider, cancel at the provider) are performed by the effect runner in rlm.ts only AFTER
// the transition that licenses them has committed, and re-check the folded state immediately before the call. Release of an
// attempt's exclusion is a pure function of the state (`isReleased`), never an effect. Everything a decision depends on (routing
// and exclusion facts: ids, task-key hash, provider id, request fingerprint, protocol version, child run id, principal) is
// non-erasable event METADATA; request and view CONTENT are erasable payloads and never an input to `decide`.
import { ConcurrencyError, fingerprint, type DurableStore, type Json, type NewEvent, type StoredEvent } from "@godspeedai/cognate-events";
import { runStream } from "./fold.ts";

/** Carried in `run.started` metadata of every child this protocol admitted. A child without it is a pre-change history. */
export const RLM_PROTOCOL = 2;

export const rlmControlStream = (parentRunId: string): string => `rlm-control/${parentRunId}`;

export const RLM_EVENTS = {
  admitted: "rlm.admitted",
  childStarted: "rlm.child.started",
  dispatchIntended: "rlm.dispatch.intended",
  dispatchAborted: "rlm.dispatch.aborted",
  cancelRequested: "rlm.cancel.requested",
  cancelSettled: "rlm.cancel.settled",
  revoked: "rlm.revoked",
  parentCancelled: "rlm.parent.cancelled",
  outcomeAccepted: "rlm.outcome.accepted",
  operatorDisposition: "rlm.operator.disposition",
  legacyImported: "rlm.legacy.imported",
  legacyReleased: "rlm.legacy.released",
  operatorClassified: "rlm.operator.classified",
  providerClassified: "rlm.provider.classified",
} as const;

export type CancelOutcome = "cancelled" | "not-dispatched" | "failed";

/** admitted → started → dispatching → (observed terminal | cancel requested → settled); released is derived. */
export type Phase = "admitted" | "started" | "dispatching";

export const PROVIDER_REFUSAL_CLASSES = new Set(["quota", "rate-limit", "unavailable", "unauthorized", "forbidden", "invalid", "timeout", "refused"] as const);
export const classifyRefusalCode = (code: unknown): string => (typeof code === "string" && PROVIDER_REFUSAL_CLASSES.has(code as never) ? code : "refused");

export type TerminalDecision =
  | { readonly kind: "complete"; readonly reconciled: boolean }
  | { readonly kind: "provider-refused"; readonly code: string }
  | { readonly kind: "ambiguous-no-outcome" }
  | { readonly kind: "ambiguous-contradiction"; readonly providerStatus: "failed" | "timedOut" | "cancelled" }
  | { readonly kind: "legacy-unresolved" };

export interface Attempt {
  readonly invocationId: string;
  readonly attempt: number;
  readonly childRunId: string;
  readonly taskKey: string;
  readonly providerId: string;
  readonly requestFingerprint: string;
  readonly principalId: string;
  readonly principalKind: string;
  readonly caseContextFingerprint: string;
  readonly protocolVersion: number;
  readonly depth: number;
  readonly budgetLimit: number | "unknown";
  readonly reservationRef?: string;
  readonly admittedAt: string;
  /** The id of the `rlm.admitted` event: its payload is the (erasable) request content. */
  readonly admissionEventId: string;
  /** An attempt imported from the pre-change `/rlm` state: never driven, only inspected and released. */
  readonly legacy: boolean;
  readonly legacyVerified?: boolean;
  phase: Phase;
  aborted: boolean;
  cancel?: { reason: string; scope: "child-and-provider" | "provider-only"; settled?: { outcome: CancelOutcome; errorClass?: string } };
  /** An outcome was accepted; `observed` says whether the provider was seen terminal (release) or an operator said so (not release). */
  accepted?: { status: string; observed: "terminal" | "operator"; terminal: TerminalDecision };
  disposition?: string;
  operatorClass?: { kind: "none" | "failure" | "result"; override: boolean };
  providerClass?: { tied: boolean; status: string };
  revokedAfterIntent?: boolean;
  legacyReleased: boolean;
}

export const LEGACY_IMPORT_VERSION = 2;

export interface ParentState {
  /** The stream version a decision made on this state commits against. */
  readonly version: number;
  readonly lastEventId: string | null;
  readonly attempts: Map<string, Attempt>;
  readonly revoked: Map<string, string>;
  parentCancelled?: string;
  legacyImported: boolean;
  legacyImportVersion: number;
  legacyAmbiguous: boolean;
}

const obj = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const str = (value: unknown, fallback: string): string => (typeof value === "string" ? value : fallback);

export const emptyState = (): ParentState => ({ version: 0, lastEventId: null, attempts: new Map(), revoked: new Map(), legacyImported: false, legacyImportVersion: 0, legacyAmbiguous: false });

/** How one committed event changes the state. Reads routing facts from metadata; payload content never matters. */
export function evolve(state: ParentState, event: StoredEvent): ParentState {
  const m = obj(event.metadata);
  const p = obj(event.payload);
  const next: ParentState = { ...state, version: state.version + 1, lastEventId: event.eventId };
  let attempts = state.attempts;
  let revoked = state.revoked;
  const setAttempt = (key: string, attempt: Attempt): void => {
    if (attempts === state.attempts) attempts = new Map(attempts);
    attempts.set(key, attempt);
  };
  const setRevoked = (key: string, reason: string): void => {
    if (revoked === state.revoked) revoked = new Map(revoked);
    revoked.set(key, reason);
  };
  const id = typeof m.invocationId === "string" ? m.invocationId : typeof p.invocationId === "string" ? p.invocationId : undefined;
  const a = id !== undefined ? attempts.get(id) : undefined;
  switch (event.eventType) {
    case RLM_EVENTS.admitted: {
      if (id === undefined || a) break; // the first admission of an invocationId is the only one
      setAttempt(id, {
        invocationId: id,
        attempt: Number(m.attempt ?? 1),
        childRunId: str(m.childRunId, ""),
        taskKey: str(m.taskKey, `unrouted:${id}`),
        providerId: str(m.providerId, ""),
        requestFingerprint: str(m.requestFingerprint, ""),
        principalId: str(m.principalId, ""),
        principalKind: str(m.principalKind, "agent"),
        caseContextFingerprint: str(m.caseContextFingerprint, ""),
        protocolVersion: Number(m.protocolVersion ?? RLM_PROTOCOL),
        depth: Number(m.depth ?? 1),
        budgetLimit: m.budgetLimit === "unknown" ? "unknown" : Number(m.budgetLimit),
        ...(typeof m.reservationRef === "string" ? { reservationRef: m.reservationRef } : {}),
        admittedAt: str(m.admittedAt, event.occurredAt),
        admissionEventId: event.eventId,
        legacy: false,
        phase: "admitted",
        aborted: false,
        legacyReleased: false,
      });
      break;
    }
    case RLM_EVENTS.childStarted:
      if (a && a.phase === "admitted") setAttempt(a.invocationId, { ...a, phase: "started" });
      break;
    case RLM_EVENTS.dispatchIntended:
      if (a && (a.phase === "started" || a.phase === "admitted")) setAttempt(a.invocationId, { ...a, phase: "dispatching" });
      break;
    case RLM_EVENTS.dispatchAborted:
      if (a) setAttempt(a.invocationId, { ...a, aborted: true });
      break;
    case RLM_EVENTS.cancelRequested:
      if (a && !a.cancel) setAttempt(a.invocationId, { ...a, revokedAfterIntent: false, cancel: { reason: str(p.reason, "rlm.cancel"), scope: m.scope === "provider-only" ? "provider-only" : "child-and-provider" } });
      break;
    case RLM_EVENTS.cancelSettled:
      if (a?.cancel) {
        const held = a.cancel.settled;
        const outcome = m.outcome as CancelOutcome;
        // A confirmed settlement is never replaced by a later failure.
        if (!(held && held.outcome !== "failed" && outcome === "failed")) setAttempt(a.invocationId, { ...a, cancel: { ...a.cancel, settled: { outcome, ...(typeof m.errorClass === "string" ? { errorClass: m.errorClass } : {}) } } });
      }
      break;
    case RLM_EVENTS.revoked:
      if (typeof m.key === "string") {
        setRevoked(m.key, typeof p.reason === "string" ? p.reason : "revoked");
        for (const att of [...attempts.values()]) {
          if (!att.legacy && att.phase === "dispatching" && !isReleased(att) && !att.cancel && (m.key === "*" || m.key === att.invocationId)) {
            setAttempt(att.invocationId, { ...att, revokedAfterIntent: true });
          }
        }
      }
      break;
    case RLM_EVENTS.parentCancelled:
      next.parentCancelled = state.parentCancelled ?? str(p.reason, "parent cancelled");
      break;
    case RLM_EVENTS.outcomeAccepted:
      if (a && !a.accepted) {
        const t = obj(m.terminal);
        const status = typeof m.status === "string" ? m.status : "unknown";
        let terminal: TerminalDecision;
        if (m.terminal !== undefined) {
          if (t.kind === "complete") terminal = { kind: "complete", reconciled: t.reconciled === true };
          else if (t.kind === "provider-refused" && typeof t.code === "string" && /^[a-z0-9._-]{1,48}$/.test(t.code)) terminal = { kind: "provider-refused", code: classifyRefusalCode(t.code) };
          else if (t.kind === "ambiguous-no-outcome") terminal = { kind: "ambiguous-no-outcome" };
          else if (t.kind === "ambiguous-contradiction" && (t.providerStatus === "failed" || t.providerStatus === "timedOut" || t.providerStatus === "cancelled")) terminal = { kind: "ambiguous-contradiction", providerStatus: t.providerStatus };
          else throw new Error("invalid RLM terminal decision in control metadata");
        } else if (typeof m.status !== "string") {
          terminal = { kind: "legacy-unresolved" };
        } else if (a.disposition === "none") {
          terminal = { kind: "ambiguous-no-outcome" };
        } else if (a.disposition === "result" && status === "completed") {
          terminal = { kind: "complete", reconciled: true };
        } else if (a.disposition === "failure" && status === "failed") {
          terminal = { kind: "complete", reconciled: true };
        } else if (a.disposition === "result" && status === "failed") {
          terminal = a.providerClass && (a.providerClass.status === "failed" || a.providerClass.status === "timedOut" || a.providerClass.status === "cancelled")
            ? { kind: "ambiguous-contradiction", providerStatus: a.providerClass.status }
            : { kind: "legacy-unresolved" };
        } else if (a.aborted) {
          terminal = { kind: "legacy-unresolved" };
        } else if (!a.disposition && (status === "completed" || status === "timedOut" || status === "cancelled")) {
          terminal = { kind: "complete", reconciled: false };
        } else {
          terminal = { kind: "legacy-unresolved" };
        }
        setAttempt(a.invocationId, { ...a, accepted: { status, observed: m.observed === "operator" ? "operator" : "terminal", terminal } });
      }
      break;
    case RLM_EVENTS.operatorClassified:
      if (a && !a.operatorClass && (m.kind === "none" || m.kind === "failure" || m.kind === "result")) setAttempt(a.invocationId, { ...a, operatorClass: { kind: m.kind, override: m.override === true } });
      break;
    case RLM_EVENTS.providerClassified:
      if (a && !a.providerClass && typeof m.status === "string" && ["pending", "admitted", "running", "completed", "failed", "timedOut", "cancelled", "unknown"].includes(m.status)) setAttempt(a.invocationId, { ...a, providerClass: { tied: m.tied === true, status: m.status } });
      break;
    case RLM_EVENTS.operatorDisposition:
      if (a) setAttempt(a.invocationId, { ...a, disposition: str(m.disposition, "recorded") });
      break;
    case RLM_EVENTS.legacyImported: {
      const importVersion = Number(m.importVersion ?? 1);
      next.legacyImported = true;
      next.legacyImportVersion = Math.max(state.legacyImportVersion, importVersion);
      next.legacyAmbiguous = state.legacyAmbiguous || m.ambiguous === true;
      const imported = Array.isArray(m.attempts) ? (m.attempts as unknown[]) : [];
      for (const raw of imported) {
        const x = obj(raw);
        const lid = str(x.invocationId, "");
        if (!lid) continue;
        const existing = attempts.get(lid);
        if (existing && (!existing.legacy || importVersion <= state.legacyImportVersion)) continue;
        setAttempt(lid, {
          invocationId: lid, attempt: 1, childRunId: str(x.childRunId, ""), taskKey: `legacy:${lid}`, providerId: str(x.providerId, ""), requestFingerprint: "legacy", principalId: "", principalKind: "agent",
          caseContextFingerprint: "", protocolVersion: 1, depth: 1, budgetLimit: "unknown", admittedAt: event.occurredAt, admissionEventId: event.eventId, legacy: true,
          legacyVerified: existing?.legacyReleased ? existing.legacyVerified : importVersion >= LEGACY_IMPORT_VERSION && x.verified === true,
          phase: "dispatching", aborted: false,
          ...(existing?.cancel ? { cancel: existing.cancel } : {}),
          legacyReleased: existing?.legacyReleased ?? false,
        });
      }
      // Keys are in metadata; the reasons are erasable content, so a fold after erasure still enforces each revocation (generically).
      const reasons = obj(obj(event.payload).reasons);
      for (const key of Array.isArray(m.revokedKeys) ? (m.revokedKeys as unknown[]) : []) {
        if (typeof key === "string") setRevoked(key, str(reasons[key], "revoked under the pre-change protocol"));
      }
      break;
    }
    case RLM_EVENTS.legacyReleased: {
      const lid = typeof m.invocationId === "string" ? m.invocationId : undefined;
      const la = lid !== undefined ? attempts.get(lid) : undefined;
      if (la?.legacy && la.legacyVerified && (m.evidence === "terminal" || m.evidence === "cancelled")) setAttempt(la.invocationId, { ...la, legacyReleased: true });
      break;
    }
  }
  return { ...next, attempts, revoked };
}

export function foldParent(events: readonly StoredEvent[], ignoreLegacy = false): ParentState {
  let state = emptyState();
  for (const event of events) {
    if (ignoreLegacy && (event.eventType === RLM_EVENTS.legacyImported || event.eventType === RLM_EVENTS.legacyReleased)) {
      // Keep the physical stream version and causal head for compare-and-set, but
      // never let legacy snapshots affect a parent born under the modern protocol.
      state = { ...state, version: state.version + 1, lastEventId: event.eventId };
    } else state = evolve(state, event);
  }
  return state;
}

export async function readParent(store: DurableStore, parentRunId: string): Promise<ParentState> {
  const parent = (await store.readStream(runStream(parentRunId)))[0];
  const modern = parent?.eventType === "run.started" && parent.metadata?.rlmParentHistory === 1;
  const state = foldParent(await store.readStream(rlmControlStream(parentRunId)), modern);
  // Version-1 history can be absent or erased, even when an earlier partial import exists.
  return modern ? state : { ...state, legacyAmbiguous: true };
}

/**
 * Whether an attempt no longer excludes a successor of the same task. Derived from state alone: the provider is seen terminal
 * (an outcome accepted from an observed terminal view), or its cancellation settled (the provider confirmed, or nothing was
 * dispatched), or the dispatch was refused before the provider was called, or a pre-change attempt was released. An operator's
 * disposition, a requested-but-unsettled cancel and a terminal child run are none of these.
 */
export function isReleased(a: Attempt): boolean {
  if (a.legacy) return a.legacyReleased;
  if (a.aborted) return true;
  if (a.accepted?.observed === "terminal") return true;
  const settled = a.cancel?.settled;
  return settled !== undefined && (settled.outcome === "cancelled" || settled.outcome === "not-dispatched");
}

export function withdrawnReason(state: ParentState, invocationId: string): string | undefined {
  if (state.parentCancelled !== undefined) return `parent run was cancelled (${state.parentCancelled})`;
  const reason = state.revoked.get(invocationId) ?? state.revoked.get("*");
  return reason === undefined ? undefined : `parent authority was revoked (${reason})`;
}

// ── commands ────────────────────────────────────────────────────────────────────────────────────────────────

export interface AdmitFacts {
  readonly invocationId: string;
  readonly attempt: number;
  readonly childRunId: string;
  readonly taskKey: string;
  readonly providerId: string;
  readonly requestFingerprint: string;
  readonly principalId: string;
  readonly principalKind: string;
  readonly caseContextFingerprint: string;
  readonly depth: number;
  readonly admittedAt: string;
  readonly budgetLimit: number | "unknown";
  readonly reservationRef?: string;
  /** Request content (erasable): the task text and authority the child starts from. Never read by `decide`. */
  readonly request: Json;
}

export type Command =
  | { readonly kind: "Admit"; readonly facts: AdmitFacts; readonly parentCancelledNow: boolean }
  | { readonly kind: "AdmitAndStart"; readonly facts: AdmitFacts; readonly parentCancelledNow: boolean }
  | { readonly kind: "StartChild"; readonly invocationId: string }
  | { readonly kind: "IntendDispatch"; readonly invocationId: string; readonly requestFingerprint: string; readonly childRunId: string }
  | { readonly kind: "RecordDispatchAborted"; readonly invocationId: string; readonly reason: string }
  | { readonly kind: "AcceptOutcome"; readonly invocationId: string; readonly status: string; readonly observed: "terminal" | "operator"; readonly terminal?: TerminalDecision; readonly disposition?: string; readonly viewRef?: string; /** An operator-observed outcome while the provider is not seen terminal: the stop request commits in the same transition. */ readonly stopProvider?: string }
  | { readonly kind: "ClassifyOperator"; readonly invocationId: string; readonly classification: { readonly kind: "none" | "failure" | "result"; readonly override: boolean } }
  | { readonly kind: "ClassifyProvider"; readonly invocationId: string; readonly tied: boolean; readonly status: string }
  | { readonly kind: "RecordOperatorDisposition"; readonly invocationId: string; readonly disposition: string }
  | { readonly kind: "RequestCancel"; readonly invocationId: string; readonly reason: string; readonly scope?: "child-and-provider" | "provider-only" }
  | { readonly kind: "SettleCancel"; readonly invocationId: string; readonly outcome: CancelOutcome; readonly errorClass?: string }
  | { readonly kind: "CancelParent"; readonly reason: string }
  | { readonly kind: "Revoke"; readonly key: string; readonly reason: string }
  | { readonly kind: "EnsureRevokedCancel"; readonly invocationId: string }
  | { readonly kind: "ImportLegacy"; readonly attempts: readonly { invocationId: string; childRunId: string; providerId: string; released?: boolean; verified?: boolean }[]; readonly ambiguous?: boolean; readonly revoked: readonly { key: string; reason: string }[]; readonly source: string; readonly importVersion?: number }
  | { readonly kind: "ReleaseLegacy"; readonly invocationId: string; readonly evidence?: "terminal" | "cancelled" };

/** A refusal is a decision, not a failure: the command's precondition is not a state of the aggregate. */
export class Refusal extends Error {
  override readonly name = "Refusal";
  constructor(readonly code: "unknown" | "withdrawn" | "ambiguous" | "attempt" | "legacy" | "invalid", readonly reason: string) {
    super(`${code}: ${reason}`);
  }
}

export interface Planned {
  readonly eventType: string;
  /** Non-erasable routing and exclusion facts: ids and hashes, never content. */
  readonly metadata: Record<string, Json>;
  /** Erasable content, and never an input to a decision. */
  readonly payload: Record<string, Json>;
}

const planned = (eventType: string, metadata: Record<string, Json>, payload: Record<string, Json> = {}): Planned => ({ eventType, metadata, payload });

export interface Decision {
  readonly events: readonly Planned[];
  /** The attempt the command concerns, when it exists (for idempotent re-delivery). */
  readonly attempt?: Attempt;
}

/** Pure and total: events for the command, or a Refusal. */
export function decide(state: ParentState, command: Command): Decision | Refusal {
  const need = (invocationId: string): Attempt | Refusal => state.attempts.get(invocationId) ?? new Refusal("unknown", `invocation ${invocationId} is not recorded`);
  switch (command.kind) {
    case "Admit": {
      const f = command.facts;
      const held = state.attempts.get(f.invocationId);
      if (held) {
        if (held.legacy) return new Refusal("legacy", `invocation ${f.invocationId} was recorded before the RLM control stream existed; reconcile it (rlm.cancel), a retry needs a new invocationId`);
        if (held.attempt !== f.attempt) return new Refusal("ambiguous", `invocation ${f.invocationId} already holds attempt ${held.attempt}; a retry needs a new invocationId, grant and reservationRef`);
        if (held.requestFingerprint !== f.requestFingerprint) return new Refusal("ambiguous", `invocation ${f.invocationId} was admitted for a different request; a different request needs a new invocationId`);
        return { events: [], attempt: held };
      }
      if (state.parentCancelled !== undefined || command.parentCancelledNow) return new Refusal("withdrawn", "parent run was cancelled; no new dispatch");
      const withdrawn = withdrawnReason(state, f.invocationId);
      if (withdrawn) return new Refusal("withdrawn", `${withdrawn}; no new dispatch`);
      if (state.legacyAmbiguous) return new Refusal("legacy", "erased pre-change history requires verified manual recovery before admission");
      const unreleasedLegacy = [...state.attempts.values()].find((x) => x.legacy && !isReleased(x));
      if (unreleasedLegacy) return new Refusal("legacy", `the pre-change attempt ${unreleasedLegacy.invocationId} of this parent is not settled; reconcile it (rlm.cancel) before a new admission`);
      for (const other of state.attempts.values()) if (other.taskKey === f.taskKey && !isReleased(other)) return new Refusal("attempt", `attempt ${other.invocationId} for this task is unresolved; reconcile or cancel it (and settle its provider cancel) before a new attempt`);
      return {
        events: [planned(RLM_EVENTS.admitted, {
          invocationId: f.invocationId, attempt: f.attempt, childRunId: f.childRunId, taskKey: f.taskKey, providerId: f.providerId, requestFingerprint: f.requestFingerprint, principalId: f.principalId, principalKind: f.principalKind,
          caseContextFingerprint: f.caseContextFingerprint, protocolVersion: RLM_PROTOCOL, depth: f.depth, budgetLimit: f.budgetLimit, admittedAt: f.admittedAt, ...(f.reservationRef ? { reservationRef: f.reservationRef } : {}),
        }, { request: f.request })],
      };
    }
    case "AdmitAndStart": {
      const admitDecision = decide(state, { kind: "Admit", facts: command.facts, parentCancelledNow: command.parentCancelledNow });
      if (admitDecision instanceof Refusal) return admitDecision;
      if (admitDecision.events.length === 0) {
        const held = admitDecision.attempt!;
        if (held.phase !== "admitted") return { events: [], attempt: held };
        return decide(state, { kind: "StartChild", invocationId: held.invocationId });
      }
      const f = command.facts;
      return {
        events: [
          ...admitDecision.events,
          planned(RLM_EVENTS.childStarted, { invocationId: f.invocationId, attempt: f.attempt, childRunId: f.childRunId }),
        ],
      };
    }
    case "StartChild": {
      const a = need(command.invocationId);
      if (a instanceof Refusal) return a;
      if (a.legacy) return new Refusal("legacy", "a pre-change attempt is never started again");
      if (a.phase !== "admitted") return { events: [], attempt: a };
      if (a.cancel) return new Refusal("withdrawn", `invocation ${a.invocationId} was cancelled before it started`);
      const withdrawn = withdrawnReason(state, a.invocationId);
      if (withdrawn) return new Refusal("withdrawn", withdrawn);
      return { events: [planned(RLM_EVENTS.childStarted, { invocationId: a.invocationId, attempt: a.attempt, childRunId: a.childRunId })], attempt: a };
    }
    case "IntendDispatch": {
      const a = need(command.invocationId);
      if (a instanceof Refusal) return a;
      if (a.legacy) return new Refusal("legacy", "a pre-change attempt is never dispatched");
      if (a.childRunId !== command.childRunId || a.requestFingerprint !== command.requestFingerprint || a.protocolVersion !== RLM_PROTOCOL) return new Refusal("unknown", `no admission names this run and this request for invocation ${a.invocationId}`);
      if (a.phase === "dispatching") return { events: [], attempt: a };
      if (a.phase !== "started") return new Refusal("invalid", `invocation ${a.invocationId} has not started its child`);
      if (a.cancel) return new Refusal("withdrawn", `cancelled before dispatch (${a.cancel.reason})`);
      const withdrawn = withdrawnReason(state, a.invocationId);
      if (withdrawn) return new Refusal("withdrawn", `${withdrawn}; no new dispatch`);
      if (a.aborted) return new Refusal("withdrawn", "the dispatch was refused");
      return { events: [planned(RLM_EVENTS.dispatchIntended, { invocationId: a.invocationId, attempt: a.attempt, childRunId: a.childRunId })], attempt: a };
    }
    case "RecordDispatchAborted": {
      const a = need(command.invocationId);
      if (a instanceof Refusal) return a;
      if (a.aborted || a.legacy) return { events: [], attempt: a };
      return { events: [planned(RLM_EVENTS.dispatchAborted, { invocationId: a.invocationId, attempt: a.attempt }, { reason: command.reason })], attempt: a };
    }
    case "AcceptOutcome": {
      const a = need(command.invocationId);
      if (a instanceof Refusal) return a;
      if (a.accepted) return { events: [], attempt: a };
      if (a.cancel?.scope === "child-and-provider") return new Refusal("withdrawn", "child cancellation already owns the terminal action");
      const terminal = command.terminal ?? { kind: "complete" as const, reconciled: false };
      if (terminal.kind === "provider-refused" && !PROVIDER_REFUSAL_CLASSES.has(terminal.code as never)) return new Refusal("invalid", "invalid provider refusal classification");
      const accepted = planned(RLM_EVENTS.outcomeAccepted, { invocationId: a.invocationId, attempt: a.attempt, status: command.status, observed: command.observed, terminal }, command.viewRef ? { viewRef: command.viewRef } : {});
      const disposition = command.disposition === undefined ? [] : [planned(RLM_EVENTS.operatorDisposition, { invocationId: a.invocationId, attempt: a.attempt, disposition: command.disposition })];
      const stop = command.stopProvider && !a.cancel && !a.legacy ? [planned(RLM_EVENTS.cancelRequested, { invocationId: a.invocationId, attempt: a.attempt, scope: "provider-only" }, { reason: command.stopProvider })] : [];
      return { events: [...disposition, accepted, ...stop], attempt: a };
    }
    case "ClassifyOperator": {
      const a = need(command.invocationId);
      if (a instanceof Refusal) return a;
      if (a.cancel?.scope === "child-and-provider") return new Refusal("withdrawn", "child cancellation owns the terminal action");
      if (a.operatorClass || a.accepted) return { events: [], attempt: a };
      return { events: [planned(RLM_EVENTS.operatorClassified, { invocationId: a.invocationId, kind: command.classification.kind, override: command.classification.override })], attempt: a };
    }
    case "ClassifyProvider": {
      const a = need(command.invocationId);
      if (a instanceof Refusal) return a;
      if (a.cancel?.scope === "child-and-provider") return new Refusal("withdrawn", "child cancellation owns the terminal action");
      if (a.providerClass || a.accepted) return { events: [], attempt: a };
      if (!["pending", "admitted", "running", "completed", "failed", "timedOut", "cancelled", "unknown"].includes(command.status)) return new Refusal("invalid", "invalid provider status");
      return { events: [planned(RLM_EVENTS.providerClassified, { invocationId: a.invocationId, tied: command.tied, status: command.status })], attempt: a };
    }
    case "RecordOperatorDisposition": {
      const a = need(command.invocationId);
      if (a instanceof Refusal) return a;
      return { events: [planned(RLM_EVENTS.operatorDisposition, { invocationId: a.invocationId, attempt: a.attempt, disposition: command.disposition })], attempt: a };
    }
    case "RequestCancel": {
      const a = need(command.invocationId);
      if (a instanceof Refusal) return a;
      if (a.legacy && !a.legacyVerified) return new Refusal("legacy", "legacy invocation ownership cannot be verified");
      const scope = a.legacy ? "provider-only" : (command.scope ?? "child-and-provider");
      if (scope === "child-and-provider" && a.accepted) return new Refusal("withdrawn", "accepted outcome owns the terminal action");
      if (a.cancel) {
        if (scope === "child-and-provider" && a.cancel.scope === "provider-only") return new Refusal("withdrawn", "provider-only stop cannot cancel the child");
        return { events: [], attempt: a };
      }
      return { events: [planned(RLM_EVENTS.cancelRequested, { invocationId: a.invocationId, attempt: a.attempt, scope }, { reason: command.reason })], attempt: a };
    }
    case "SettleCancel": {
      const a = need(command.invocationId);
      if (a instanceof Refusal) return a;
      if (!a.cancel) return new Refusal("invalid", `invocation ${a.invocationId} has no cancel request to settle`);
      if (command.outcome === "not-dispatched" && a.phase === "dispatching" && !a.aborted) return new Refusal("invalid", "a dispatched attempt cannot be settled as not dispatched");
      const held = a.cancel.settled;
      if (held && (held.outcome === command.outcome || (held.outcome !== "failed" && command.outcome === "failed"))) return { events: [], attempt: a };
      const events: Planned[] = [planned(RLM_EVENTS.cancelSettled, { invocationId: a.invocationId, attempt: a.attempt, outcome: command.outcome, ...(command.errorClass ? { errorClass: command.errorClass } : {}) })];
      // Q51 cutover: no rlm.legacy.released emission follows a legacy settle; the settled cancel
      // is the record, and the legacy attempt stays unreleased (fail-closed for successors).
      return { events, attempt: a };
    }
    case "CancelParent": {
      // Always an event, so the version advances even on an empty stream: a stale admission's compare-and-set fails. Every attempt
      // that is not released and has no cancel yet gets its request in the same append, so any worker delivers the provider cancel.
      const events: Planned[] = [];
      if (state.parentCancelled === undefined) events.push(planned(RLM_EVENTS.parentCancelled, {}, { reason: command.reason }));
      else events.push(planned(RLM_EVENTS.parentCancelled, { repeated: true }, { reason: command.reason }));
      for (const a of state.attempts.values()) if (!a.legacy && !isReleased(a) && !a.cancel) events.push(planned(RLM_EVENTS.cancelRequested, { invocationId: a.invocationId, attempt: a.attempt, scope: a.accepted ? "provider-only" : "child-and-provider" }, { reason: `parent cancelled: ${command.reason}` }));
      return { events };
    }
    case "EnsureRevokedCancel": {
      const a = need(command.invocationId);
      if (a instanceof Refusal) return a;
      if (a.legacy || a.cancel || isReleased(a) || !a.revokedAfterIntent) return { events: [], attempt: a };
      return {
        events: [planned(RLM_EVENTS.cancelRequested, { invocationId: a.invocationId, attempt: a.attempt, scope: a.accepted ? "provider-only" : "child-and-provider" }, { reason: "authority revoked" })],
        attempt: a,
      };
    }
    case "Revoke": {
      const events = [planned(RLM_EVENTS.revoked, { key: command.key }, { reason: command.reason })];
      for (const a of state.attempts.values()) {
        if (!a.legacy && a.phase === "dispatching" && !isReleased(a) && !a.cancel && (command.key === "*" || command.key === a.invocationId)) {
          events.push(planned(RLM_EVENTS.cancelRequested, { invocationId: a.invocationId, attempt: a.attempt, scope: a.accepted ? "provider-only" : "child-and-provider" }, { reason: `authority revoked: ${command.reason}` }));
        }
      }
      return { events };
    }
    case "EnsureRevokedCancel": {
      const a = need(command.invocationId);
      if (a instanceof Refusal) return a;
      if (a.legacy || a.cancel || isReleased(a) || !a.revokedAfterIntent) return { events: [], attempt: a };
      return {
        events: [planned(RLM_EVENTS.cancelRequested, { invocationId: a.invocationId, attempt: a.attempt, scope: a.accepted ? "provider-only" : "child-and-provider" }, { reason: "authority revoked" })],
        attempt: a,
      };
    }
    case "ImportLegacy":
      // Q51 cutover: rlm.legacy.imported emissions are retired. Historical imported rows still
      // fold in evolve(); no NEW import is minted and no legacy parent is admitted from one.
      return new Refusal("legacy", "rlm.legacy.imported is retired at the Q51 cutover: new legacy imports are refused; start a new parent run under the modern protocol");
    case "ReleaseLegacy": {
      const a = need(command.invocationId);
      if (a instanceof Refusal) return a;
      if (!a.legacy) return new Refusal("invalid", `${a.invocationId} is not a pre-change attempt`);
      // Q51 cutover: rlm.legacy.released emissions are retired (historical rows still fold).
      return new Refusal("legacy", "rlm.legacy.released is retired at the Q51 cutover: legacy attempts are not released by new emissions and stay unresolved");
    }
  }
}

// ── the only writer ─────────────────────────────────────────────────────────────────────────────────────────

/** The tenant, correlation and scope every control event of a parent carries, taken from the parent's own `run.started`. */
export async function controlEnvelope(store: DurableStore, parentRunId: string): Promise<{ tenant: string; correlationId: string; scopeId: string; cause: string }> {
  const first = (await store.readStream(runStream(parentRunId)))[0];
  if (!first) throw new Error(`run ${parentRunId} does not exist`);
  return { tenant: first.tenant, correlationId: first.correlationId, scopeId: first.scopeId, cause: first.eventId };
}

/** Control events of one commit, each caused by the one before it (the first by the stream's last event, or by the parent's `run.started` on an empty stream). */
export function buildControlEvents(envelope: { tenant: string; correlationId: string; scopeId: string; cause: string }, parentRunId: string, events: readonly Planned[], lastEventId: string | null): NewEvent[] {
  const out: NewEvent[] = [];
  let cause: string | null = lastEventId ?? envelope.cause;
  for (const input of events) {
    // Q51 cutover: retired legacy event types are never minted again, even by a direct caller
    // of the builder; historical rows are read by evolve(), never re-emitted.
    if (input.eventType === RLM_EVENTS.legacyImported || input.eventType === RLM_EVENTS.legacyReleased) {
      throw new Error(`${input.eventType}: legacy RLM emissions are retired at the Q51 cutover; refuse the command instead`);
    }
    const eventId = crypto.randomUUID();
    out.push({
      eventId,
      eventType: input.eventType,
      schemaVersion: 1,
      occurredAt: new Date().toISOString(),
      tenant: envelope.tenant,
      correlationId: envelope.correlationId,
      causationId: cause,
      runId: parentRunId,
      scopeId: envelope.scopeId,
      payload: { ...input.payload, at: new Date().toISOString() },
      // Q51: modern rlm.* control is runtime-aggregate output under enforcement standing,
      // stamped last so no planned/caller metadata can downgrade it.
      metadata: { ...input.metadata, parentRunId, standing: "enforcement" },
    });
    cause = eventId;
  }
  return out;
}

/**
 * The one place a control append is built. `extra` lets a caller commit the transition atomically with the run events it belongs
 * to (the service does that for a child's start and a parent's cancel); the control append carries the compare-and-set.
 */
export async function commitControl(store: DurableStore, parentRunId: string, state: ParentState, events: readonly Planned[], extra: { appends?: readonly { streamId: string; expectedVersion: number; events: readonly NewEvent[] }[]; records?: unknown; outbox?: unknown; idempotency?: unknown; result?: unknown } = {}): Promise<void> {
  const envelope = await controlEnvelope(store, parentRunId);
  await store.commit({
    ...(extra as Record<string, unknown>),
    appends: [{ streamId: rlmControlStream(parentRunId), expectedVersion: state.version, events: buildControlEvents(envelope, parentRunId, events, state.lastEventId) }, ...(extra.appends ?? [])],
  } as never);
}

export type Outcome = { readonly ok: true; readonly state: ParentState; readonly attempt?: Attempt; /** true when THIS call appended events (false: the command was already satisfied) */ readonly committed: boolean } | { readonly ok: false; readonly refusal: Refusal };

/** fold → decide → append under a compare-and-set → on a lost race, re-fold and decide again. Returns the committed state. */
export async function execute(store: DurableStore, parentRunId: string, command: Command | ((state: ParentState) => Command | Refusal), guard?: { streamId: string; expectedVersion: number }): Promise<Outcome> {
  for (let tries = 0; tries < 40; tries++) {
    const state = await readParent(store, parentRunId);
    const chosen = typeof command === "function" ? command(state) : command;
    if (chosen instanceof Refusal) return { ok: false, refusal: chosen };
    const decision = decide(state, chosen);
    if (decision instanceof Refusal) return { ok: false, refusal: decision };
    if (decision.events.length === 0) return { ok: true, committed: false, state, ...(decision.attempt ? { attempt: decision.attempt } : {}) };
    try {
      await commitControl(store, parentRunId, state, decision.events, guard ? { appends: [{ ...guard, events: [] }] } : {});
    } catch (error) {
      if (error instanceof ConcurrencyError && error.streamId !== guard?.streamId) continue;
      throw error;
    }
    const after = await readParent(store, parentRunId);
    return { ok: true, committed: true, state: after, ...(decision.attempt ? { attempt: after.attempts.get(decision.attempt.invocationId) } : {}) };
  }
  throw new Error(`rlm control stream of run ${parentRunId} is too contended`);
}

// ── the canonical request ───────────────────────────────────────────────────────────────────────────────────

/** The canonical input of an admitted child: what the admission fingerprints and what the child starts from. */
export function childInputOf(request: { readonly invocationId: string; readonly providerId: string; readonly parent: { readonly runId: string; readonly depth: number; readonly maxDepth: number }; readonly attempt: number; readonly task: Json; readonly authority: Json; readonly budget: Json; readonly caseContext?: Json }): Json {
  return {
    invocationId: request.invocationId,
    providerId: request.providerId,
    runId: request.parent.runId,
    depth: request.parent.depth + 1,
    maxDepth: request.parent.maxDepth,
    attempt: request.attempt,
    task: request.task,
    authority: request.authority,
    budget: request.budget,
    ...(request.caseContext ? { caseContext: request.caseContext } : {}),
  };
}

export const requestFingerprint = (childInput: Json): string => fingerprint(childInput);

/**
 * The exclusion identity of a task: computed by the runtime from the task's own fields. A caller-declared `contextDigest` is
 * deliberately not part of it (DEBT-037: the runtime has no resolver to verify that digest against the context it names).
 */
export function taskKeyOf(task: { readonly purpose?: unknown; readonly acceptance?: unknown; readonly contextRefs?: unknown }): string {
  return fingerprint({ purpose: (task.purpose ?? null) as Json, acceptance: (task.acceptance ?? null) as Json, contextRefs: (task.contextRefs ?? null) as Json });
}

/** A key for an internal idempotent write, from a structured tuple (never a joined string a caller could shape). */
export const structuredKey = (kind: string, ...parts: readonly string[]): string => `${kind}:${fingerprint(parts as unknown as Json)}`;
