// GovernedOperation: the single choke point for every consequential Cognate decision (migration Stage 5).
//
// Cognate operates; SEA-Forge governs. Two things are kept apart (authority != capability):
//   - local policy (ActionPolicy / kernel Policy) says what this runtime is *able* to permit, and
//   - the governance authority (SEA-Forge) says whether the operation is *authorized*.
// In `sea-forge` mode both must allow. In `off` mode only local policy applies, and every decision says so.
// Only `allow` proceeds. Every other disposition is refused here; later stages add constraint handling and
// escalation. Nothing outside this file may call `ActionPolicy.authorize` or the user's kernel `Policy`.
import { isTraceId, type Caller } from "@godspeedai/cognate-runtime-api";
import type { AuthorizationRequest, Policy, PolicyDecision, Principal } from "@godspeedai/cognate-kernel-api";
import type { ActionPolicy } from "./index.ts";
import { approvedFieldsEqual, validateAdmissionBinding, type AdmissionBinding } from "./criterion-binding.ts";

export type { AdmissionBinding, ApprovedCriterionBinding, ClaimedDigest, DigestSource, LinkQualification, RecordRef } from "./criterion-binding.ts";
export { ADMISSION_BINDING_VERSION, MAX_RELIES_ON, admissionBindingsEqual, approvedFieldsEqual, canonicalAdmissionBinding, canonicalApprovedBinding, validateAdmissionBinding } from "./criterion-binding.ts";

export type GovernanceMode = "sea-forge" | "off";

/** CEP authority dispositions. Never a boolean (CEP profile `authority_decision`). */
export type Disposition = "allow" | "deny" | "escalate" | "unknown" | "constrained_allow" | "boundary" | "degraded";

export type ActionName = Parameters<ActionPolicy["authorize"]>[0]["action"];

/**
 * `traceId` is the trace-id part (32 lowercase hex) of the run/request's W3C traceparent
 * (SEA-Forge#142 S3): carried to the authority as the `trace_id` extension field so SEA-Forge
 * can record it with its decision. Correlation only — it never grants authority, and a
 * malformed value is simply not sent.
 */
export type GovernedOperation =
  | { readonly kind: "action"; readonly action: ActionName; readonly caller: Caller; readonly resource: string; readonly admissionBinding?: AdmissionBinding; readonly traceId?: string }
  | { readonly kind: "capability"; readonly request: AuthorizationRequest; readonly claims?: AuthorityClaims; readonly admissionBinding?: AdmissionBinding; readonly traceId?: string };

/**
 * What the caller asserts about one governed capability call, carried verbatim to the authority (for SEA-Forge,
 * under `claims` in the authority_request extension) so the authority records it with its decision. Claims are
 * assertions, never credentials: an authority may record them and must not grant on them alone.
 */
export type AuthorityClaims = Readonly<Record<string, string | number>>;

const CLAIM_KEY = /^[a-z][a-z0-9_]{0,63}$/;
export const MAX_AUTHORITY_CLAIMS = 16;
export const MAX_AUTHORITY_CLAIM_LENGTH = 512;

/** Validate claims before they leave the process: bounded, flat, JSON-scalar, with plain keys. */
export function assertAuthorityClaims(value: unknown): AuthorityClaims {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("authorityClaims must be an object");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_AUTHORITY_CLAIMS) throw new TypeError(`authorityClaims must hold 1 to ${MAX_AUTHORITY_CLAIMS} entries`);
  const out: Record<string, string | number> = {};
  for (const [key, claim] of entries) {
    if (!CLAIM_KEY.test(key)) throw new TypeError(`authority claim key ${JSON.stringify(key)} must match ${CLAIM_KEY}`);
    if (typeof claim === "string") {
      if (claim.length === 0 || claim.length > MAX_AUTHORITY_CLAIM_LENGTH) throw new TypeError(`authority claim ${key} must be 1 to ${MAX_AUTHORITY_CLAIM_LENGTH} characters`);
    } else if (typeof claim !== "number" || !Number.isFinite(claim)) {
      throw new TypeError(`authority claim ${key} must be a string or a finite number`);
    }
    out[key] = claim;
  }
  return Object.freeze(out);
}

/** One constraint the authority attached to a constrained disposition, e.g. `{ type: "timeout_secs", value: "30" }`. */
export interface GovernanceConstraint {
  readonly type: string;
  readonly value: string;
}

/**
 * Installs one kind of constraint for one operation. It returns true only when the constraint is actually
 * in force for that operation; any other outcome (false or a throw) means the constraint is not enforced.
 */
export interface ConstraintEnforcer {
  apply(constraint: GovernanceConstraint, operation: GovernedOperation): boolean | Promise<boolean>;
}

/**
 * Which authority decision allowed an operation. It travels in the recorded decision metadata so everything
 * downstream (the execution trace, the evidence, the settlement) can name the decision it hangs from.
 */
export interface AuthorityReference {
  readonly operationId: string;
  readonly requestEnvelopeId: string;
  readonly decisionEnvelopeId: string;
  readonly worldRef: string;
  /** The authority's own record of the decision (e.g. a ledger entry), when it gave one. */
  readonly decisionRef?: string;
}

/** An escalation that a human can approve: the approval to wait for and when its window closes. */
export interface GovernanceEscalation {
  readonly approvalId: string;
  /** Epoch ms, when the authority said the approval window closes. */
  readonly expiresAt?: number;
}

/** Revalidation after an escalation was approved: the approval being relied on. */
export interface ApprovalReference {
  readonly approvalId: string;
}

export type ApprovalState = "pending" | "approved" | "rejected" | "expired" | "used" | "unknown";

export interface GovernanceDecision {
  readonly disposition: Disposition;
  readonly reason: string;
  /** Required by CEP for boundary / constrained_allow / degraded. */
  readonly policyBasis?: readonly string[];
  readonly constraints?: readonly GovernanceConstraint[];
  /** Required by CEP for degraded. Each must have an enforcer registered under `control:<name>`. */
  readonly compensatingControls?: readonly string[];
  /** Reference to the authority's decision record, when one exists. */
  readonly decisionRef?: string;
  /** SEA-Forge ledger entry, when the authority provides one. */
  readonly ledgerEntry?: string;
  /** Present on an `escalate` that a human approval can satisfy. */
  readonly escalation?: GovernanceEscalation;
  /** Which decision this was, when the authority identifies it. */
  readonly authority?: AuthorityReference;
  /** True only when the authority's signed ledger proof for this decision was verified against a pinned key. */
  readonly decisionVerified?: boolean;
  /** The approved criterion binding the allowing decision recorded, when the request carried one. */
  readonly criterionBinding?: AdmissionBinding;
  /** The trace-id SEA-Forge echoed with its decision (`trace_id`, SEA-Forge#142 S3), when it returned a valid one. */
  readonly traceId?: string;
}

/** What SEA-Forge implements (Stage 6 supplies the CEP-backed implementation). */
export interface GovernanceAuthority {
  /** `approval` is set only when revalidating an operation whose escalation has since been approved. */
  decide(operation: GovernedOperation, worldRef: string, approval?: ApprovalReference): GovernanceDecision | Promise<GovernanceDecision>;
  /** Where an escalation stands, if the authority can say. Used only to know when to try again; never to allow. */
  approvalState?(approvalId: string): Promise<ApprovalState>;
}

export interface GovernanceOptions {
  readonly mode: GovernanceMode;
  readonly authority?: GovernanceAuthority;
  /** Immutable `world:<name>@sha256:<64 hex>` all operations of this runtime are governed against. */
  readonly worldRef?: string;
  /**
   * Enforcers by constraint type (`timeout_secs`) or `control:<name>` for compensating controls. None by
   * default, so constrained dispositions are refused until a host registers the means to honor them.
   */
  readonly enforcers?: Readonly<Record<string, ConstraintEnforcer>>;
  /** When set (>0) and the authority can report approval state, poll for approved escalations this often. */
  readonly approvalPollMs?: number;
  /**
   * Send `thread.state.read` by the runtime's own `system` principal to the external authority too. Off by
   * default: such a read has no side effect and is the runtime reading its own state (schedulers, caches,
   * registries), so local policy decides it alone. Reads by users and agents, and every write, are always
   * governed. Observed without this: an idle Workbench sent SEA-Forge about two such reads per second
   * (99.6% of its ledger) and slowed every real decision.
   */
  readonly governSystemReads?: boolean;
}

/** A read of runtime state by the runtime's own system principal: no side effect, no external decision needed. */
export function isSystemRead(operation: GovernedOperation): boolean {
  return operation.kind === "action" && operation.action === "thread.state.read" && operation.caller.actor.kind === "system";
}

export interface GovernedResult {
  readonly allow: boolean;
  readonly mode: GovernanceMode;
  readonly disposition: Disposition;
  readonly reason: string;
  readonly decisionRef?: string;
  /** Constraints that were enforced before this operation was allowed (empty for plain allow). */
  readonly applied?: readonly GovernanceConstraint[];
  /** Present when the operation was refused because a human approval could satisfy it. */
  readonly escalation?: GovernanceEscalation;
  /** The decision that allowed (or refused) this, for downstream trace, evidence and settlement. */
  readonly authority?: AuthorityReference;
  /** The approved criterion binding recorded with the allowing decision, when the operation carried one. */
  readonly criterionBinding?: AdmissionBinding;
  /** The trace-id recorded with the decision (SEA-Forge echo, or the request's own in local mode), when valid. */
  readonly traceId?: string;
}

// Mirror DomainForge WorldName's public grammar, rather than accepting a narrower name.
// Canonical rule: [a-z][a-z0-9]*([._-][a-z0-9]+)*, with a 64-byte ASCII name bound.
// DomainForge remains authoritative for minting and verifying the pinned identity.
const WORLD_REF = /^world:([a-z][a-z0-9]*(?:[._-][a-z0-9]+)*)@sha256:[0-9a-f]{64}$/;

export function isWorldRef(text: unknown): text is string {
  if (typeof text !== "string") return false;
  const match = WORLD_REF.exec(text);
  return match !== null && match[1]!.length <= 64;
}

/** Fails at construction, never at first use: `sea-forge` mode without authority and a world is a bug. */
export function validateGovernance(options: GovernanceOptions): void {
  if (options.mode !== "sea-forge" && options.mode !== "off") throw new Error(`unsupported governance mode: ${String(options.mode)}`);
  if (options.mode === "sea-forge") {
    if (!options.authority) throw new Error("governance mode sea-forge requires an authority");
    if (!isWorldRef(options.worldRef)) throw new Error("governance mode sea-forge requires a valid worldRef");
  }
}

/** What the invoker needs to observe about one capability authorization. */
export interface CapabilityHooks {
  /** Set when revalidating an approved escalation. */
  readonly approval?: ApprovalReference;
  /** The owning call's authority claims; nested calls never inherit them. */
  readonly claims?: AuthorityClaims;
  /** The owning call's trace-id part (SEA-Forge#142 S3); nested calls never inherit it. */
  readonly traceId?: string;
  readonly applied?: (applied: readonly GovernanceConstraint[]) => void;
  readonly escalated?: (escalation: GovernanceEscalation) => void;
}

/** Resource the startup probe asks both event actions about. A probe type no producer emits. */
const PROBE_RESOURCE = "runtime.enforcement.probe";

/** A run tried to append an event type its recorded producer may not emit. Nothing was committed. */
export class EventEmissionRefused extends Error {
  override readonly name = "EventEmissionRefused";
  constructor(
    readonly eventType: string,
    reason: string,
  ) {
    super(`event ${eventType} may not be emitted by this run's recorded producer: ${reason}`);
  }
}

export class Governor {
  constructor(
    private readonly local: ActionPolicy,
    private readonly kernelPolicy: Policy,
    private readonly options: GovernanceOptions,
  ) {
    validateGovernance(options);
  }

  get mode(): GovernanceMode {
    return this.options.mode;
  }

  /**
   * Decide whether an event may establish authoritative state, as distinct from merely being emitted. Emitting
   * records that something was asserted; establishing lets a projection derive authoritative state from it. Both
   * are asked of the local policy only, and both are asked before the write.
   */
  decideEstablishment(request: {
    readonly caller: Caller;
    readonly eventType: string;
    readonly agent: string;
  }): { readonly allow: boolean; readonly reason: string; readonly policyDigest?: string } {
    return this.local.authorize({
      caller: request.caller,
      action: "event.establish",
      resource: request.eventType,
      agent: request.agent,
    });
  }

  /**
   * Decide one event emission. Decided by the local policy only, never sent to the external authority: an
   * emission happens inside a run, and a rebuild over a whole log must never depend on a remote answer. The
   * caller is the principal the runtime recorded for the run and the resource is the event type; `agent` is the
   * one fact the caller cannot hold for itself.
   */
  decideEmission(request: {
    readonly caller: Caller;
    readonly eventType: string;
    readonly agent: string;
  }): { readonly allow: boolean; readonly reason: string; readonly policyDigest?: string } {
    return this.local.authorize({
      caller: request.caller,
      action: "event.emit",
      resource: request.eventType,
      agent: request.agent,
    });
  }

  /**
   * The startup probe: ask the installed policy both event questions and require a decision for each.
   * A deny is an answer — a deny-by-default policy is enforcement working, not enforcement missing — but a
   * policy that throws on an event action, or returns no usable decision, has not answered, and startup
   * refuses. The policy digest is taken exactly as the policy returns it: an explicit `policyDigest`, else
   * a `sha256:<hex>` carried in a decision reason, else null. Two different explicit digests disagree about
   * which policy is installed, and that refuses startup too.
   */
  probeEventPolicy(): {
    readonly emit: { readonly allow: boolean; readonly reason: string };
    readonly establish: { readonly allow: boolean; readonly reason: string };
    readonly policyDigest: string | null;
  } {
    const caller: Caller = { actor: { id: "system", kind: "system" }, tenant: "runtime" };
    const ask = (action: "event.emit" | "event.establish") => {
      let decision: unknown;
      try {
        decision = this.local.authorize({ caller, action, resource: PROBE_RESOURCE });
      } catch (error) {
        throw new Error(`${action} probe refused startup: the policy could not answer (${error instanceof Error ? error.message : String(error)})`);
      }
      if (!decision || typeof decision !== "object") throw new Error(`${action} probe refused startup: the policy returned no decision`);
      const { allow, reason, policyDigest } = decision as { allow?: unknown; reason?: unknown; policyDigest?: unknown };
      if (typeof allow !== "boolean" || typeof reason !== "string") throw new Error(`${action} probe refused startup: the policy returned no usable decision`);
      if (policyDigest !== undefined && typeof policyDigest !== "string") throw new Error(`${action} probe refused startup: the policy digest is not a string`);
      return { allow, reason, ...(typeof policyDigest === "string" ? { policyDigest } : {}) };
    };
    const emit = ask("event.emit");
    const establish = ask("event.establish");
    if (emit.policyDigest !== undefined && establish.policyDigest !== undefined && emit.policyDigest !== establish.policyDigest) {
      throw new Error("event policy probe refused startup: event.emit and event.establish name different policy digests");
    }
    const explicit = emit.policyDigest ?? establish.policyDigest;
    const policyDigest = explicit ?? emit.reason.match(/sha256:[0-9a-f]{64}/)?.[0] ?? establish.reason.match(/sha256:[0-9a-f]{64}/)?.[0] ?? null;
    return {
      emit: { allow: emit.allow, reason: emit.reason },
      establish: { allow: establish.allow, reason: establish.reason },
      policyDigest,
    };
  }

  /**
   * Decide one continuation transition for the continuations package, whose policy hook is synchronous.
   * Decided by the local policy only, like the event decisions: the resource is the record's type, so a host
   * rule can govern one kind of wait without governing every resume. A policy that throws has not allowed
   * anything, so the transition is denied rather than propagated as a crash.
   */
  continuationDecision(request: {
    readonly actor: Principal;
    readonly action: "resume" | "cancel";
    readonly tenant: string;
    readonly type: string;
  }): { readonly allow: boolean; readonly reason: string } {
    try {
      return this.local.authorize({
        caller: { actor: request.actor, tenant: request.tenant },
        action: request.action === "resume" ? "continuation.resume" : "continuation.cancel",
        resource: request.type,
      });
    } catch (error) {
      return { allow: false, reason: `continuation policy could not decide: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** Decide one operation. Never throws for a refusal; throws only on programmer error. */
  async govern(operation: GovernedOperation, approval?: ApprovalReference): Promise<GovernedResult> {
    const mode = this.options.mode;
    const localDecision = await this.localDecision(operation);
    if (!localDecision.allow) return { allow: false, mode, disposition: "deny", reason: localDecision.reason };
    // An operation on the evidence-eligible path carries its approved criterion binding; a malformed
    // one never reaches the authority, in either mode. The authority stamps `principal` from its
    // authenticated identity, so upstream the field may be absent but never wrong-shaped.
    if (operation.admissionBinding) {
      const defect = validateAdmissionBinding(operation.admissionBinding);
      if (defect) return { allow: false, mode, disposition: "unknown", reason: `admission_binding_invalid: ${defect}` };
    }
    if (mode === "off") return { allow: true, mode, disposition: "allow", reason: `${localDecision.reason} (governance off: local policy only)`, ...(operation.admissionBinding ? { criterionBinding: operation.admissionBinding } : {}), ...(isTraceId(operation.traceId) ? { traceId: operation.traceId } : {}) };
    if (isSystemRead(operation) && this.options.governSystemReads !== true) {
      return { allow: true, mode, disposition: "allow", reason: `${localDecision.reason} (system read of runtime state: local policy only)` };
    }

    let decision: GovernanceDecision;
    try {
      decision = await this.options.authority!.decide(operation, this.options.worldRef!, approval);
    } catch (error) {
      // An authority that cannot answer is not an authority that said yes.
      return { allow: false, mode, disposition: "unknown", reason: `governance authority unavailable: ${error instanceof Error ? error.message : String(error)}` };
    }
    return this.interpret(mode, decision, operation);
  }

  private async localDecision(operation: GovernedOperation): Promise<{ allow: boolean; reason: string }> {
    if (operation.kind === "action") return this.local.authorize({ caller: operation.caller, action: operation.action, resource: operation.resource });
    return this.kernelPolicy.authorize(operation.request);
  }

  private async interpret(mode: GovernanceMode, decision: GovernanceDecision, operation: GovernedOperation): Promise<GovernedResult> {
    if (!decision || !KNOWN.has(decision.disposition)) return { allow: false, mode, disposition: "unknown", reason: "governance authority returned an unrecognized disposition" };
    // The authority may stamp `principal` (its authenticated identity), but a returned criterion
    // binding that differs from the resolved one in any approved field — criterion, approval,
    // invocation or scope — is not the decision this operation asked for, and is never recorded.
    // A malformed returned binding is refused the same way, before it can travel anywhere.
    if (decision.criterionBinding) {
      const defect = validateAdmissionBinding(decision.criterionBinding);
      if (defect) return { allow: false, mode, disposition: "unknown", reason: `admission_binding_invalid: ${defect}` };
      if (!operation.admissionBinding || !approvedFieldsEqual(operation.admissionBinding, decision.criterionBinding)) {
        return { allow: false, mode, disposition: "unknown", reason: "admission_binding_mismatch: the authority returned a criterion binding that differs from the resolved approved binding" };
      }
    }
    const ref = { ...(decision.decisionRef === undefined ? {} : { decisionRef: decision.decisionRef }), ...(decision.authority ? { authority: decision.authority } : {}), ...(decision.criterionBinding ? { criterionBinding: decision.criterionBinding } : {}), ...(isTraceId(decision.traceId) ? { traceId: decision.traceId } : {}) };
    const refuse = (disposition: Disposition, reason: string): GovernedResult => ({ allow: false, mode, disposition, reason, ...ref });
    if (decision.disposition === "allow") return { allow: true, mode, disposition: "allow", reason: decision.reason, ...ref };
    if (decision.disposition === "escalate" && decision.escalation) {
      return { ...refuse("escalate", `${decision.reason}; awaiting approval ${decision.escalation.approvalId}`), escalation: decision.escalation };
    }
    if (!CONSTRAINED.has(decision.disposition)) return refuse(decision.disposition, decision.reason);

    // A constrained disposition is an allow only if every constraint is genuinely enforced for this operation.
    const constraints = decision.constraints ?? [];
    const controls = decision.compensatingControls ?? [];
    if (constraints.length === 0 || !decision.policyBasis?.length) return refuse("unknown", `${decision.disposition} arrived without constraints and policy basis`);
    if (decision.disposition === "degraded" && controls.length === 0) return refuse("unknown", "degraded arrived without compensating controls");
    const enforcers = this.options.enforcers ?? {};
    const applied: GovernanceConstraint[] = [];
    const needed: { key: string; constraint: GovernanceConstraint }[] = [
      ...constraints.map((constraint) => ({ key: constraint.type, constraint })),
      ...(decision.disposition === "degraded" ? controls.map((name) => ({ key: `control:${name}`, constraint: { type: `control:${name}`, value: name } })) : []),
    ];
    for (const { key, constraint } of needed) {
      const enforcer = Object.hasOwn(enforcers, key) ? enforcers[key] : undefined;
      if (!enforcer) return refuse(decision.disposition, `${decision.disposition} requires '${key}' and no enforcer is registered: ${decision.reason}`);
      let enforced = false;
      try {
        enforced = (await enforcer.apply(constraint, operation)) === true;
      } catch {
        enforced = false;
      }
      if (!enforced) return refuse(decision.disposition, `${decision.disposition} constraint '${key}' could not be enforced: ${decision.reason}`);
      applied.push(constraint);
    }
    return { allow: true, mode, disposition: decision.disposition, reason: decision.reason, applied, ...ref };
  }

  /**
   * Kernel-policy facade: the same decision, shaped as the kernel expects. `onApplied` receives the
   * constraints that were enforced before the allow, so the invoker can put them in force for the call.
   */
  async governCapability(request: AuthorizationRequest, hooks: CapabilityHooks = {}): Promise<PolicyDecision> {
    const result = await this.govern({ kind: "capability", request, ...(hooks.claims ? { claims: hooks.claims } : {}), ...(hooks.traceId ? { traceId: hooks.traceId } : {}) }, hooks.approval);
    if (result.allow && result.applied?.length) hooks.applied?.(result.applied);
    if (!result.allow && result.escalation) hooks.escalated?.(result.escalation);
    // `authority` (and an echoed `traceId`) rides in the recorded decision (run.invocation metadata),
    // so a later trace can name the decision and the trace it belongs to.
    return { allow: result.allow, policyId: result.mode === "sea-forge" ? "sea-forge" : "local", reason: result.reason, ...(result.authority ? { authority: result.authority } : {}), ...(result.traceId ? { traceId: result.traceId } : {}) } as PolicyDecision;
  }
}

const KNOWN: ReadonlySet<string> = new Set<Disposition>(["allow", "deny", "escalate", "unknown", "constrained_allow", "boundary", "degraded"]);
const CONSTRAINED: ReadonlySet<string> = new Set<Disposition>(["constrained_allow", "boundary", "degraded"]);

/** Largest timeout an authority may impose; a longer one is not a meaningful bound. */
export const MAX_TIMEOUT_SECONDS = 3600;

/**
 * Enforcer for the `timeout_secs` constraint. It reports "enforced" only for capability invocations, because
 * only the Invoker puts a deadline in force (it reads the applied constraint, aborts the provider's signal and
 * fails the call with `deadline_exceeded`). An action has no such deadline, so the constraint cannot be honored
 * there and the operation is refused. Register it under `enforcers: { timeout_secs: timeoutSecsEnforcer }`.
 */
export const timeoutSecsEnforcer: ConstraintEnforcer = {
  apply(constraint, operation) {
    if (operation.kind !== "capability") return false;
    return parseTimeoutSeconds(constraint.value) !== undefined;
  },
};

/** A whole number of seconds in 1..=MAX_TIMEOUT_SECONDS, else undefined. */
export function parseTimeoutSeconds(value: string): number | undefined {
  if (!/^[1-9][0-9]{0,3}$/.test(value)) return undefined;
  const seconds = Number(value);
  return seconds <= MAX_TIMEOUT_SECONDS ? seconds : undefined;
}
