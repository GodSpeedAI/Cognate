// SeaForgeAuthority: the Cognate half of the CEP authority loop (migration Stage 6).
//
// Builds a CEP `authority_request` for one GovernedOperation, sends it to SEA-Forge over its Unix-socket
// NDJSON protocol (`authority_request` verb), and accepts only a response that is demonstrably the decision
// for *this* request in *this* world. Anything else is `unknown`, which the Governor refuses.
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { pinLedgerTrust, verifyAuthorityDecision, verifyReceiptProof } from "./authority-decision-proof.ts";
import { admissionBindingsEqual, canonicalAdmissionBinding, validateAdmissionBinding, type AdmissionBinding, type ClaimedDigest, type RecordRef } from "./criterion-binding.ts";
import { isTraceId } from "@godspeedai/cognate-runtime-api";
import type { ApprovalReference, ApprovalState, AuthorityClaims, AuthorityReference, GovernanceAuthority, GovernanceConstraint, GovernanceDecision, GovernedOperation } from "./governed-operation.ts";

export interface SeaForgeAuthorityOptions {
  /** Path of the SEA-Forge cell's `server.sock`. */
  readonly socketPath: string;
  /** The identity Cognate claims; the server verifies it against the socket peer's uid. */
  readonly actor?: { readonly actor_id: string; readonly role: string };
  readonly timeoutMs?: number;
  /** Largest response line accepted by single-record calls. `listApprovals` and `approvalState` use `LIST_RESPONSE_LIMIT` instead. */
  readonly maxResponseBytes?: number;
  /**
   * Namespaces the deterministic request ids of `resolveApproval` and `authorityClosure`
   * (`<prefix>:<approvalId>:<resolution>`, `<prefix>:closure:<operationId>`). Without it those two calls return `not_configured`.
   */
  readonly requestIdPrefix?: string;
  /**
   * Receipts are accepted only through the native `sea-forge receipt-relay`, which checks the server peer's uid
   * (SO_PEERCRED) before sending anything; Bun cannot. Without it every receipt request is refused.
   * The relay must run as a uid different from `serverUid`.
   */
  readonly receiptRelay?: { readonly binaryPath: string; readonly serverUid: number; /** Deadline for one relay exchange. Default 125 s: above the relay's own 120 s server deadline, so a slow settlement is not cut off after the server committed. */ readonly timeoutMs?: number };
  /**
   * Verify every granting decision against the gateway's signed ledger proof (SEA-Forge#190). `publishedPath` is the
   * gateway's trust file, `<socket file name>.ledger-trust.json` beside the socket (for example
   * `sea-forge.sock.ledger-trust.json`; the whole file name is used so sockets sharing a stem cannot collide);
   * `pinPath` is Cognate's own copy, written on first use (0600) and trusted after.
   * An allow whose proof is missing, unavailable or invalid becomes `unknown`. Without this option decisions are
   * accepted as before and `decisionVerified` is `false`.
   */
  readonly ledgerTrust?: { readonly publishedPath: string; readonly pinPath: string };
}

/** The identity claim SEA-Forge verifies against the socket peer (and the shape of `on_behalf_of`). */
export interface SeaForgeActor {
  readonly actor_id: string;
  readonly role: string;
}

/** Delegation of one governed decision to a human operator; sent as `on_behalf_of`. */
export interface SeaForgeDelegation {
  readonly onBehalfOf: SeaForgeActor;
}

/** Largest `authority_approvals` response accepted, in UTF-16 code units of the decoded response (bytes for ASCII JSON). */
export const LIST_RESPONSE_LIMIT = 8 * 1024 * 1024;

export const APPROVAL_STATES = ["pending", "approved", "rejected", "expired", "used"] as const;
export type ApprovalStandingState = (typeof APPROVAL_STATES)[number];

/** One escalation standing as `ApprovalStanding::to_json` reports it (wire names, snake_case). */
export interface ApprovalStanding {
  readonly approval_id: string;
  readonly state: ApprovalStandingState;
  readonly requester: string;
  readonly world_ref: string;
  readonly operation_kind: string;
  readonly operation_name: string;
  readonly resource_id: string;
  readonly subject_actor_ref: string;
  readonly request_ref: string;
  readonly expires_at: string;
  readonly resolved_by: string | null;
}

const APPROVAL_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

function text(row: Record<string, unknown>, key: string): string | null {
  const value = row[key];
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** Validate one listing row. Returns null for any row that does not match the SEA-Forge shape (port of Horizon's `parseApproval`). */
export function parseApprovalStanding(row: unknown): ApprovalStanding | null {
  if (typeof row !== "object" || row === null || Array.isArray(row)) return null;
  const r = row as Record<string, unknown>;
  const approvalId = text(r, "approval_id");
  const state = text(r, "state");
  const requester = text(r, "requester");
  const worldRef = text(r, "world_ref");
  const kind = text(r, "operation_kind");
  const name = text(r, "operation_name");
  const resource = text(r, "resource_id");
  const subject = text(r, "subject_actor_ref");
  const requestRef = text(r, "request_ref");
  const expires = text(r, "expires_at");
  if ([approvalId, state, requester, worldRef, kind, name, resource, subject, requestRef, expires].some((v) => v === null)) return null;
  if (!APPROVAL_ID.test(approvalId!)) return null;
  if (!(APPROVAL_STATES as readonly string[]).includes(state!)) return null;
  if (Number.isNaN(Date.parse(expires!))) return null;
  const resolvedRaw = r.resolved_by;
  if (resolvedRaw !== null && (typeof resolvedRaw !== "string" || resolvedRaw === "")) return null;
  return {
    approval_id: approvalId!,
    state: state as ApprovalStandingState,
    requester: requester!,
    world_ref: worldRef!,
    operation_kind: kind!,
    operation_name: name!,
    resource_id: resource!,
    subject_actor_ref: subject!,
    request_ref: requestRef!,
    expires_at: expires!,
    resolved_by: resolvedRaw,
  };
}

/** A failed call. Never thrown: `errorClass` is a client class (below) or SEA-Forge's own `error_class`, passed through. */
export interface AuthorityFailure {
  readonly ok: false;
  readonly errorClass: "invalid_input" | "not_configured" | "unreachable" | "receipt_peer_unverified" | "receipt_relay_failed" | "invalid_receipt" | "response_too_large" | "malformed_response" | (string & {});
  readonly error: string;
  /** SEA-Forge's own truthful report that nothing was committed, when it gave one (receipt refusals only). */
  readonly noSideEffect?: boolean;
}
export type ApprovalListResult = { readonly ok: true; readonly approvals: ApprovalStanding[]; readonly excluded: number } | AuthorityFailure;
export type ApprovalResolution = { readonly ok: true; readonly response: Record<string, unknown> } | AuthorityFailure;
export type ClosureResult = { readonly ok: true; readonly b: number; readonly c: number; readonly committed_at: string; readonly on_time: boolean } | AuthorityFailure;

const REQUEST_PROFILE = "godspeed.authority_request";
const DECISION_PROFILE = "godspeed.authority_decision";
const PROFILE_VERSION = "1.0.0";
const DECISIONS: ReadonlySet<string> = new Set(["allow", "deny", "escalate", "unknown", "constrained_allow", "boundary", "degraded"]);
const CONSTRAINED: ReadonlySet<string> = new Set(["constrained_allow", "boundary", "degraded"]);

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);
const strings = (value: unknown): string[] | undefined => (Array.isArray(value) && value.every((v) => typeof v === "string" && v.length > 0) ? (value as string[]) : undefined);

function describe(operation: GovernedOperation): { kind: "action" | "capability"; name: string; resource: string; subject: string; correlation: string; claims?: AuthorityClaims; traceId?: string } {
  // SEA-Forge#142 (S3): the trace-id part rides only when valid (32 lowercase hex); a malformed
  // traceId is omitted and never sent. Distinct from correlation_id — grammars unchanged (R8).
  const trace = isTraceId(operation.traceId) ? { traceId: operation.traceId } : {};
  if (operation.kind === "action") {
    return { kind: "action", name: operation.action, resource: operation.resource, subject: `actor:${operation.caller.tenant}/${operation.caller.actor.id}`, correlation: "", ...trace };
  }
  const { request } = operation;
  return { kind: "capability", name: "invoke", resource: request.capability.id, subject: `actor:${request.tenant}/${request.actor.id}`, correlation: request.correlationId, ...(operation.claims ? { claims: operation.claims } : {}), ...trace };
}

/**
 * The `godspeed.authority_request` profile extension of an {@link AuthorityRequestEnvelope}.
 * The named fields are the ones this client reads or other code commonly stamps; any further
 * extension fields travel verbatim (see `SeaForgeAuthority.requestDecision`).
 */
export interface AuthorityRequestProfileExtension {
  readonly operation_id: string;
  readonly operation_kind: string;
  readonly operation_name: string;
  readonly resource_id: string;
  readonly correlation_id?: string;
  readonly approval_id?: string;
  /** SEA-Forge operation typing the request is classified under, when the caller stamps one. */
  readonly operation_type?: string;
  /** Extension-level scope the caller stamps (e.g. `global`); distinct from the envelope `scope`. */
  readonly scope?: string;
  /** Trace-id part (32 lowercase hex) of the caller's W3C traceparent (SEA-Forge#142 S3); correlation only. */
  readonly trace_id?: string;
  readonly claims?: AuthorityClaims;
  readonly transition_ref?: string;
  readonly admission_binding?: AdmissionBinding;
  readonly [field: string]: unknown;
}

/**
 * A CEP `authority_request` envelope (profile `godspeed.authority_request`) as a caller shapes
 * it for `SeaForgeAuthority.requestDecision`: no socket verb, principal or transport fields —
 * the client stamps those. Build one with `buildAuthorityRequest` and stamp further fields, or
 * construct it literally; either way it is sent verbatim.
 */
export interface AuthorityRequestEnvelope {
  readonly envelope_id: string;
  readonly envelope_kind: "authority_request";
  readonly scope: { readonly world_ref: string; readonly evaluation_context?: string; readonly [field: string]: unknown };
  readonly extensions: {
    readonly "cep.profile": { readonly profile_id: string; readonly profile_version: string; readonly [field: string]: unknown };
    readonly "godspeed.authority_request": AuthorityRequestProfileExtension;
    readonly [field: string]: unknown;
  };
  readonly [field: string]: unknown;
}

/** The CEP `authority_request` envelope for one operation (profile godspeed.authority_request). */
export function buildAuthorityRequest(operation: GovernedOperation, worldRef: string, now: Date = new Date(), approval?: ApprovalReference, carry?: CarriedWork): { envelope: AuthorityRequestEnvelope; operationId: string } {
  const binding = operation.admissionBinding;
  if (binding) {
    // The builder puts the wire form on the wire: a binding that SEA-Forge would refuse is a
    // programmer error here, never a request sent hoping for a deny.
    const defect = validateAdmissionBinding(binding, { requirePrincipal: true });
    if (defect) throw new Error(`admission_binding_invalid: ${defect}`);
  }
  const built = buildEnvelope(describe(operation), worldRef, now, approval, carry, binding);
  return { envelope: built.envelope as AuthorityRequestEnvelope, operationId: built.operationId };
}

/**
 * Work decided in an earlier world that this request carries forward. SEA-Forge refuses a lineage reaching across
 * worlds unless it cites the allowed transition that moved it (`ledgerEntry` from `listTransitions()`); work already
 * decided stays pinned to its world and is never re-pinned.
 */
export interface CarriedWork {
  /** The request envelope ids of the earlier work. */
  readonly lineage: readonly string[];
  /** `RecordedTransition.ledgerEntry` of the move from that work's world to this request's world. */
  readonly transitionLedgerEntry: string;
}

function buildEnvelope(d: ReturnType<typeof describe>, worldRef: string, now: Date, approval?: ApprovalReference, carry?: CarriedWork, admissionBinding?: AdmissionBinding): { envelope: Obj; operationId: string } {
  const operationId = `op-${randomUUID()}`;
  const at = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  const provenanceId = `prov-${operationId}`;
  const envelope: Obj = {
    envelope_id: `env-authority_request-${operationId}`,
    cep_version: "1.0.0",
    envelope_version: "1.0",
    envelope_kind: "authority_request",
    created_at: at,
    created_by: "cognate",
    scope: { evaluation_context: "cognate-authority_request", world_ref: worldRef },
    boundary_record: {
      scope: "authority request for one Cognate operation",
      included_sections: ["authority", "references", "states", "transformations"],
      excluded_sections: [],
      known_omissions: ["operation payload is not carried"],
      unknowns: [],
      redactions: [],
      compression_notes: [],
      out_of_scope_entities: [],
      classification: "internal",
      limitations: [],
    },
    completeness_status: "partial",
    omission_status: "marked",
    provenance_refs: [provenanceId],
    validation_status: "valid",
    // A revalidation links back to the request that escalated; the approval itself is bound server-side.
    lineage_refs: [...(approval ? [`env-authority_request-${approval.approvalId.replace(/^apr-/, "")}`] : []), ...(carry ? carry.lineage : [])],
    provenance: [{ provenance_id: provenanceId, source_system_refs: ["cognate"], producer_refs: ["cognate"], production_method: "governed_operation", created_at: at }],
    authority: [{ authority_id: `auth-${operationId}`, subject_actor_ref: d.subject }],
    transformations: [{ transformation_id: `tr-${operationId}`, transformation_type: d.kind === "capability" ? "capability_invocation" : "action_invocation" }],
    references: [{ ref_id: `ref-${operationId}`, ref_type: "artifact_id", target_uri_or_id: d.resource, availability_status: "available", integrity_status: "verifiable" }],
    states: [{ state_id: `st-${operationId}`, state_type: "declared_state", subject_ref: `operation:${operationId}` }],
    extensions: {
      "cep.profile": { profile_id: REQUEST_PROFILE, profile_version: PROFILE_VERSION },
      [REQUEST_PROFILE]: { operation_id: operationId, correlation_id: d.correlation || operationId, operation_kind: d.kind, operation_name: d.name, resource_id: d.resource, ...(approval ? { approval_id: approval.approvalId } : {}), ...(carry ? { transition_ref: carry.transitionLedgerEntry } : {}), ...(admissionBinding ? { admission_binding: canonicalAdmissionBinding(admissionBinding) } : {}), ...(d.claims ? { claims: { ...d.claims } } : {}), ...(isTraceId(d.traceId) ? { trace_id: d.traceId } : {}) },
    },
  };
  return { envelope, operationId };
}

/**
 * A request to move work from one immutable semantic world to another (migration Stage 10).
 *
 * Cognate never chooses a world: both refs are given by whoever calls, and an allow only means SEA-Forge
 * recorded the move. Cognate's pinned world changes by reconfiguration after the move appears in
 * `SeaForgeAuthority.listTransitions()`, never as a side effect of asking.
 */
export interface WorldTransitionRequest {
  /** World the work is pinned to today (a `world:<name>@sha256:<digest>`; an alias is not accepted). */
  readonly sourceWorldRef: string;
  readonly targetWorldRef: string;
  readonly kind: "semantic_change" | "source_edit_only" | "compiler_upgrade" | "migration";
  readonly reason: string;
  /** The sender's claim. SEA-Forge cannot verify it unless the semantic closures are equal, and records `unknown` without one. */
  readonly compatibility?: "compatible" | "backward_compatible" | "breaking" | "unknown";
  readonly caller: { readonly tenant: string; readonly actor: { readonly id: string } };
  readonly semanticDiffRef?: string;
  readonly migrationRef?: string;
  readonly evidenceRefs?: readonly string[];
}

/** The `authority_request` for one world transition. The approval is bound to the TARGET, via `resource_id`. */
export function buildTransitionRequest(request: WorldTransitionRequest, now: Date = new Date(), approval?: ApprovalReference): { envelope: Obj; operationId: string } {
  const built = buildEnvelope({ kind: "action", name: "transition", resource: request.targetWorldRef, subject: `actor:${request.caller.tenant}/${request.caller.actor.id}`, correlation: "" }, request.sourceWorldRef, now, approval);
  const extensions = built.envelope.extensions as Obj;
  const base = extensions[REQUEST_PROFILE] as Obj;
  extensions[REQUEST_PROFILE] = { ...base, operation_kind: "world_transition", operation_name: "transition", resource_id: request.targetWorldRef };
  extensions["godspeed.world_transition"] = {
    target_world_ref: request.targetWorldRef,
    transition_kind: request.kind,
    reason: request.reason,
    ...(request.compatibility ? { compatibility: request.compatibility } : {}),
    ...(request.semanticDiffRef ? { semantic_diff_ref: request.semanticDiffRef } : {}),
    ...(request.migrationRef ? { migration_ref: request.migrationRef } : {}),
    ...(request.evidenceRefs?.length ? { evidence_refs: [...request.evidenceRefs] } : {}),
  };
  built.envelope.transformations = [{ transformation_id: `tr-${built.operationId}`, transformation_type: "world_transition" }];
  built.envelope.references = [{ ref_id: `ref-${built.operationId}`, ref_type: "world_ref", target_uri_or_id: request.targetWorldRef, availability_status: "available", integrity_status: "verifiable" }];
  return built;
}

/** The one shape of a settlement receipt request id; `settleReceipt` accepts it and `recoverReceipt` parses it. */
const SETTLE_REQUEST_ID = /^settle:(.+):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The operation id inside a settlement receipt request id, or `undefined` when `requestId` is not one. */
function parseSettleReceiptRequestId(requestId: unknown): string | undefined {
  return typeof requestId === "string" ? SETTLE_REQUEST_ID.exec(requestId)?.[1] : undefined;
}

/**
 * Mint a fresh settlement receipt request id for `operationId`. A caller that must make the id durable before
 * the send (so a crash cannot lose the handle for `recoverReceipt`) mints it here and passes it to `settleReceipt`.
 */
export function mintSettleReceiptRequestId(operationId: string): string {
  return `settle:${operationId}:${randomUUID()}`;
}

/**
 * The `authority_settle_receipt` wire payload for one single-exchange receipt relay call. A caller-chosen
 * `requestId` must be a settlement receipt request id for this same operation; otherwise it throws.
 */
export function buildSettleReceiptRelayRequest(operationId: string, actor: SeaForgeActor, requestId?: string): { readonly verb: "authority_settle_receipt"; readonly operation_id: string; readonly request_id: string; readonly actor: SeaForgeActor } {
  if (!str(operationId)) throw new Error("operationId must be a non-empty string");
  if (!isActor(actor)) throw new Error("actor must carry a non-empty actor_id and role");
  if (requestId !== undefined && parseSettleReceiptRequestId(requestId) !== operationId) throw new Error("requestId must be a settlement receipt request id for this operation");
  return { verb: "authority_settle_receipt", operation_id: operationId, request_id: requestId ?? mintSettleReceiptRequestId(operationId), actor: { actor_id: actor.actor_id, role: actor.role } };
}

/** One move SEA-Forge allowed and recorded, as read back from its ledger. */
export interface RecordedTransition {
  readonly operationId: string;
  readonly decisionId: string;
  /** The ledger entry of the allow; what a request cites (`CarriedWork`) to carry earlier work across the move. */
  readonly ledgerEntry: string;
  readonly approvalId?: string;
  readonly sourceWorldRef: string;
  readonly targetWorldRef: string;
  readonly kind: string;
  readonly compatibility: string;
  readonly semanticClosureEqual: boolean;
}

/** The requesting principal as the request envelope names it. */
function subjectOf(envelope: Obj): string {
  const authority = envelope.authority;
  const first = Array.isArray(authority) && isObj(authority[0]) ? authority[0].subject_actor_ref : undefined;
  return typeof first === "string" ? first : "";
}

/** The possible answers of a read-only authority preview. `indeterminate` is every failure, never an allow. */
export type AuthorityPreviewOutcome = "would_allow" | "would_deny" | "requires_approval" | "indeterminate";
/** A read-only preview of an authority decision. Advisory: it is not an authority claim and records nothing. */
export interface AuthorityPreview {
  readonly outcome: AuthorityPreviewOutcome;
  readonly reasons: string[];
}
const PREVIEW_OUTCOMES: ReadonlySet<string> = new Set(["would_allow", "would_deny", "requires_approval", "indeterminate"]);
const indeterminate = (reason: string): AuthorityPreview => ({ outcome: "indeterminate", reasons: [reason] });

/** Accept an `authority_preview` response only if it is well formed and disclaims authority and commitment. Never throws. */
export function interpretPreview(response: unknown): AuthorityPreview {
  if (!isObj(response)) return indeterminate("malformed_response");
  if (response.ok === false) return indeterminate(str(response.error_class) ?? "error");
  const preview = response.authority_preview;
  if (response.ok !== true || !isObj(preview)) return indeterminate("malformed_response");
  if (preview.authority_claim !== false || preview.committed !== false) return indeterminate("preview_disclaimer_missing");
  const outcome = preview.outcome;
  if (typeof outcome !== "string" || !PREVIEW_OUTCOMES.has(outcome)) return indeterminate("malformed_response");
  const reasons = preview.reasons;
  if (!Array.isArray(reasons) || reasons.some((r) => typeof r !== "string")) return indeterminate("malformed_response");
  return { outcome: outcome as AuthorityPreviewOutcome, reasons: [...(reasons as string[])] };
}

const unknown = (reason: string): GovernanceDecision => ({ disposition: "unknown", reason });

/**
 * Accept a response only if it is a well-formed authority_decision for exactly this request and world.
 * Never throws; every defect is an `unknown` disposition.
 */
export function interpretDecision(response: unknown, sent: { envelope: Obj; operationId: string }, worldRef: string, approval?: ApprovalReference): GovernanceDecision {
  if (!isObj(response)) return unknown("authority response is not an object");
  if (response.ok !== true) return unknown(`authority refused: ${str(response.error_class) ?? "error"}: ${str(response.error) ?? "no detail"}`);
  const envelope = response.envelope;
  if (!isObj(envelope)) return unknown("authority response carries no envelope");
  if (envelope.envelope_kind !== "authority_decision") return unknown("response envelope is not an authority_decision");
  const extensions = isObj(envelope.extensions) ? envelope.extensions : {};
  const profile = isObj(extensions["cep.profile"]) ? extensions["cep.profile"] : {};
  if (profile.profile_id !== DECISION_PROFILE || profile.profile_version !== PROFILE_VERSION) return unknown("response declares the wrong profile");
  const scope = isObj(envelope.scope) ? envelope.scope : {};
  if (scope.world_ref !== worldRef) return unknown("decision is for a different world than the one requested");
  const ext = extensions[DECISION_PROFILE];
  if (!isObj(ext)) return unknown("decision extension missing");
  if (ext.request_ref !== sent.envelope.envelope_id || ext.operation_id !== sent.operationId) return unknown("decision is not for this request");
  if (!Array.isArray(envelope.lineage_refs) || !envelope.lineage_refs.includes(sent.envelope.envelope_id)) return unknown("decision lineage does not include this request");
  const decision = str(ext.decision);
  if (!decision || !DECISIONS.has(decision)) return unknown("decision is not a recognized disposition");

  // The approval a decision names must be the one we relied on; an escalation names the one to wait for.
  const namedApproval = str(ext.approval_id);
  if (approval && namedApproval !== undefined && namedApproval !== approval.approvalId) return unknown("decision names a different approval than the one relied on");
  if (approval && decision === "allow" && ext.approval_used === true && namedApproval !== approval.approvalId) return unknown("approved allow does not name the approval relied on");

  // A granting decision for a request that carried an approved criterion binding must echo exactly
  // that binding (`criterion_binding`, SEA-Forge#210). An allow for a different criterion — or none
  // at all — is not the decision this request asked for, whatever its signature later proves.
  const sentExt = isObj(isObj(sent.envelope.extensions) ? sent.envelope.extensions[REQUEST_PROFILE] : undefined) ? (sent.envelope.extensions as Obj)[REQUEST_PROFILE] as Obj : {};
  const sentBinding = isObj(sentExt.admission_binding) ? sentExt.admission_binding : undefined;
  const granting = decision === "allow" || CONSTRAINED.has(decision);
  let criterionBinding: AdmissionBinding | undefined;
  if (sentBinding && granting) {
    const echoed = ext.criterion_binding;
    if (!isObj(echoed)) return unknown("allowing decision does not carry the criterion_binding it was sent");
    if (!admissionBindingsEqual(echoed, sentBinding)) return unknown("decision criterion_binding does not match the admission binding sent");
    criterionBinding = echoed as unknown as AdmissionBinding;
  }

  const ledgerEntry = str(ext.ledger_entry);
  const decisionRef = ledgerEntry ?? str(ext.decision_id);
  const decisionEnvelopeId = str(envelope.envelope_id);
  if (decision === "allow" && !decisionEnvelopeId) return unknown("allow decision carries no envelope id");
  const authority: AuthorityReference | undefined = decisionEnvelopeId
    ? { operationId: sent.operationId, requestEnvelopeId: String(sent.envelope.envelope_id), decisionEnvelopeId, worldRef, ...(decisionRef ? { decisionRef } : {}) }
    : undefined;
  // SEA-Forge#142 (S3): the decision echo's trace_id is recorded additively when valid (32
  // lowercase hex); absent or malformed is simply absent — it never changes the disposition.
  const traceId = isTraceId(ext.trace_id) ? ext.trace_id : undefined;
  const base = { reason: `sea-forge decided ${decision}${str(ext.decision_id) ? ` (${str(ext.decision_id)})` : ""}`, ...(decisionRef ? { decisionRef } : {}), ...(ledgerEntry ? { ledgerEntry } : {}), ...(authority ? { authority } : {}), ...(criterionBinding ? { criterionBinding } : {}), ...(traceId ? { traceId } : {}) };
  if (decision === "escalate" && namedApproval) {
    const expires = str(ext.approval_expires_at) ? Date.parse(str(ext.approval_expires_at)!) : Number.NaN;
    return { disposition: "escalate", ...base, escalation: { approvalId: namedApproval, ...(Number.isFinite(expires) ? { expiresAt: expires } : {}) } };
  }
  if (!CONSTRAINED.has(decision)) return { disposition: decision as GovernanceDecision["disposition"], ...base };

  const policyBasis = strings(ext.policy_basis);
  const rawConstraints = Array.isArray(envelope.constraints) ? envelope.constraints : [];
  const constraints: GovernanceConstraint[] = [];
  for (const item of rawConstraints) {
    if (!isObj(item) || !str(item.constraint_type) || !str(item.description)) return unknown("constraint record is malformed");
    constraints.push({ type: str(item.constraint_type)!, value: str(item.description)! });
  }
  if (!policyBasis?.length || constraints.length === 0) return unknown(`${decision} without constraints and policy basis`);
  const controls = strings(ext.compensating_controls);
  if (decision === "degraded" && !controls?.length) return unknown("degraded without compensating controls");
  return { disposition: decision as GovernanceDecision["disposition"], ...base, policyBasis, constraints, ...(controls ? { compensatingControls: controls } : {}) };
}

/** SEA-Forge's answer when its request admission is full: `server_busy` with `no_side_effect: true`. It is
 *  backpressure, not a decision, and the request did nothing, so it is safe to send again. */
export function isServerBusy(response: unknown): boolean {
  const r = response as { error_class?: unknown; no_side_effect?: unknown } | null;
  return typeof r === "object" && r !== null && r.error_class === "server_busy" && r.no_side_effect === true;
}

/**
 * One request/response exchange with SEA-Forge, retrying only what cannot have had an effect: a `server_busy` answer
 * that carries `no_side_effect: true`, and a connection that was never made. The jittered exponential backoff stays
 * inside the same `timeoutMs` budget. When that runs out the last busy answer is returned, or the connection error thrown.
 * Work that would fail for good waits for a server that is starting. What a person is waiting for (a list, a preview, an
 * answer they gave) passes `absent: "fail"` and says at once that SEA-Forge is not there.
 */
export async function exchange(socketPath: string, request: unknown, timeoutMs: number, maxBytes: number, absent: "wait" | "fail" = "wait"): Promise<unknown> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    const remaining = deadline - Date.now();
    const response = await exchangeOnce(socketPath, request, Math.max(1, remaining), maxBytes).catch((error: unknown) => {
      // Nothing was sent, as with a busy server: SEA-Forge is starting or restarting.
      if (absent === "wait" && error instanceof NotConnectedError) return error;
      throw error;
    });
    if (!(response instanceof NotConnectedError) && !isServerBusy(response)) return response;
    const backoff = Math.min(400, 20 * 2 ** attempt) * (0.5 + Math.random() / 2);
    if (deadline - Date.now() > backoff) {
      await Bun.sleep(backoff);
      if (Date.now() < deadline) continue; // the sleep can take longer than asked
    }
    if (response instanceof NotConnectedError) throw response;
    return response;
  }
}

/** Thrown by `exchangeOnce` when no connection was made, so the request cannot have been received. */
export class NotConnectedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "NotConnectedError";
  }
}

/** Thrown by `exchangeOnce` when the response exceeds the size limit. Internal: lets typed calls say `response_too_large`. */
export class ResponseTooLargeError extends Error {
  constructor() {
    super("response exceeds size limit");
    this.name = "ResponseTooLargeError";
  }
}

/** Thrown by `exchangeOnce` when the response line is not valid JSON. Internal, like `ResponseTooLargeError`. */
export class MalformedResponseError extends Error {
  constructor() {
    super("response is not valid JSON");
    this.name = "MalformedResponseError";
  }
}

/** One NDJSON request/response exchange over a Unix socket. Rejects on timeout, close, or oversize. */
export function exchangeOnce(socketPath: string, request: unknown, timeoutMs: number, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let buffered = "";
    let settled = false;
    const finish = (error: Error | null, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket?.end();
      } catch {}
      if (error) reject(error);
      else resolve(value);
    };
    // The limit is counted in slices, so that time in which this process was itself blocked, and could not have read
    // an answer, uses up one slice and not all of them.
    let slices = 10;
    const wait = (): ReturnType<typeof setTimeout> =>
      setTimeout(() => {
        if (--slices > 0) timer = wait();
        else finish(new Error(`no response within ${timeoutMs} ms`));
      }, timeoutMs / 10);
    let timer = wait();
    let socket: Awaited<ReturnType<typeof Bun.connect>> | undefined;
    const decoder = new TextDecoder();
    // A socket takes what fits in its buffer. The rest of a large request goes when it asks for more.
    let unsent: Uint8Array = new TextEncoder().encode(`${JSON.stringify(request)}\n`);
    const send = (s: { write(data: Uint8Array): number }) => {
      if (unsent.length) unsent = unsent.subarray(Math.max(0, s.write(unsent)));
    };
    Bun.connect({
      unix: socketPath,
      socket: {
        open: send,
        drain: send,
        data(_s, chunk) {
          // Stream mode: a character split across two chunks is read whole.
          buffered += decoder.decode(chunk, { stream: true });
          if (buffered.length > maxBytes) return finish(new ResponseTooLargeError());
          const newline = buffered.indexOf("\n");
          if (newline < 0) return;
          try {
            finish(null, JSON.parse(buffered.slice(0, newline)));
          } catch {
            finish(new MalformedResponseError());
          }
        },
        close() {
          finish(new Error("connection closed before a response"));
        },
        error(_s, error) {
          finish(error);
        },
      },
    }).then(
      (s) => {
        socket = s;
        if (settled) s.end();
      },
      (error: unknown) => finish(new NotConnectedError(error)),
    );
  });
}

export type EvidenceReceipt =
  | { readonly ok: true; readonly operationId: string; readonly envelopeId: string; readonly items: number; readonly ledgerEntry: string }
  | { readonly ok: false; readonly errorClass: string; readonly error: string };

/**
 * SEA-Forge's governed acceptance of an operation over the direct socket, whose peer Bun cannot verify. It is a
 * governed attempt, never an authentic receipt: `peerVerified` is always `false`. Only `ReceiptResult` from
 * `settleReceipt` (`peerVerified: true`) is an authentic SEA-Forge receipt.
 */
/** How the qualified check completed for the attempt, in SEA-Forge's `CheckResult` wire terms. */
export type CriterionCheckResult = "completed" | "failed" | "inconclusive";

/**
 * The evidence chain presented with a settle call (SEA-Forge#215 prerequisites), mirroring SEA-Forge's
 * frozen `CriterionEvidenceChain` serde field names exactly. SEA-Forge judges it against the criterion
 * admitted at allow; Cognate sends it verbatim and does not pre-judge digests, standings or links —
 * SEA-Forge's own refusal is surfaced instead. Any field SEA-Forge's serde defaults may be omitted.
 */
export interface CriterionEvidenceChain {
  readonly contract: RecordRef;
  readonly criterion_digest: ClaimedDigest;
  readonly instrument_digest: ClaimedDigest;
  readonly attempt_id: string;
  readonly invocation_id: string;
  readonly observation: RecordRef;
  readonly evidence_stale?: boolean;
  readonly disqualified?: boolean;
  readonly measured_material: { readonly identity: string; readonly revision: string; readonly digest: ClaimedDigest };
  readonly producer: { readonly principal: string; readonly qualified?: boolean };
  readonly containment_showing?: RecordRef | null;
  readonly verifier?: RecordRef | null;
  readonly operation_receipts: readonly string[];
  readonly check: CriterionCheckResult;
  readonly agrees?: boolean | null;
}

/** The outcome of a SEA-Forge criterion decision, in its wire terms. */
export type CriterionDecisionOutcome = "accepted" | "contradicted" | "inconclusive" | "failed" | "refused";

/** SEA-Forge's criterion decision as returned alongside a settlement receipt (wire field names verbatim). */
export interface CriterionDecisionReport {
  readonly decision_id: string;
  readonly outcome: CriterionDecisionOutcome;
  readonly reasons: readonly string[];
  readonly attempt_id: string;
  readonly operation_receipts: readonly string[];
  readonly observation: RecordRef;
}

/** SEA-Forge's refusal to record a criterion decision, returned alongside the unchanged receipt. */
export interface CriterionDecisionRefusalReport {
  readonly error: string;
  readonly error_class: string;
  readonly no_side_effect?: boolean;
}

/**
 * The criterion outcome of a settle call, when SEA-Forge reported one. Absent on the receipt means
 * no decision was reported (none was requested, or the field was malformed) — never a fabricated one.
 */
export type CriterionDecisionResult =
  | { readonly kind: "decision"; readonly decision: CriterionDecisionReport }
  | { readonly kind: "refused"; readonly refusal: CriterionDecisionRefusalReport };

/** Why one predeclared comparison opportunity is excluded from a frozen rule's usable inputs (SEA-Forge wire terms). */
export type ComparisonExclusionReason = "refused" | "failed" | "incomplete" | "inconclusive" | "missing_pair" | "budget_exhausted" | "ineligible";

/** One recorded exclusion: the opportunity, its declared unit, the reason and a bounded detail. */
export interface ComparisonExclusion {
  readonly opportunity: string;
  readonly unit: string;
  readonly reason: ComparisonExclusionReason;
  readonly detail: string;
}

/** The frozen rule and its approved parameters, tagged `rule` exactly as SEA-Forge's `Rule` serde spells it. */
export type ExperimentRule =
  | { readonly rule: "paired_noninferiority"; readonly margin: number; readonly level: number; readonly seed: number; readonly resamples: number; readonly min_tasks: number }
  | { readonly rule: "static_ratio"; readonly max: number }
  | { readonly rule: "regression_majority"; readonly min_passes: number; readonly repeats: number }
  | { readonly rule: "reference_match"; readonly source_sha256: string }
  | { readonly rule: "fields_present"; readonly required: readonly string[] }
  | { readonly rule: "human_judgment"; readonly reviewer: string };

/** The frozen experiment declaration (SEA-Forge's `ExperimentDeclaration`, wire names verbatim). */
export interface ExperimentDeclaration {
  readonly version: string;
  readonly comparison: RecordRef;
  readonly task: RecordRef;
  readonly contract: RecordRef;
  readonly baseline: string;
  readonly intervention: string;
  readonly scoring_command: string;
  readonly repeats: number;
  readonly allocation: string;
  readonly eligibility: string;
  readonly rule: ExperimentRule;
  readonly observable_property: string;
  readonly comparison_conditions: readonly string[];
  readonly budget: number;
  readonly independent_unit: string;
}

/** One arm pair's result for one paired task; `null` is a missing round. */
export interface PairedResult {
  readonly task_id: string;
  readonly baseline_passed: boolean | null;
  readonly candidate_passed: boolean | null;
}

/** One regression task's recorded rounds. */
export interface RegressionTask {
  readonly task_id: string;
  readonly passes: number | null;
  readonly repeats: number | null;
}

/** A rule decision in SEA-Forge's wire terms: a bare disposition, or an `unresolved` naming what was missing. */
export type ComparisonRuleDecision =
  | "supported"
  | "contradicted"
  | { readonly unresolved: { readonly missing: readonly string[] } };

/** A declared reviewer's judgment, as an input to the `human_judgment` rule. */
export interface HumanJudgment {
  readonly reviewer: string;
  readonly decision: ComparisonRuleDecision;
}

/** The linked inputs a frozen rule evaluates, tagged `kind` exactly as SEA-Forge's `ComparisonInputs` serde spells each variant. */
export type ComparisonInputs =
  | { readonly kind: "paired"; readonly pairs: readonly PairedResult[] }
  | { readonly kind: "static"; readonly baseline: number | null; readonly candidate: number | null }
  | { readonly kind: "regression"; readonly tasks: readonly RegressionTask[] }
  | { readonly kind: "reference"; readonly quote: string | null; readonly document_utf8: string | null }
  | { readonly kind: "fields"; readonly document: unknown }
  | { readonly kind: "human"; readonly judgment: HumanJudgment | null };

/**
 * The comparison evidence presented with a settle call (SEA-Forge#228), mirroring SEA-Forge's frozen
 * `ComparisonRequest` serde field names exactly: the frozen declaration, its pinned digest, the
 * criterion digest bound at allow, the linked rule inputs, any recorded exclusions and the lineage
 * to the settled rounds. SEA-Forge judges it against the criterion admitted at allow and the frozen
 * declaration; Cognate sends it verbatim and does not pre-judge digests, links or rule inputs —
 * SEA-Forge's own refusal is surfaced instead. Fields SEA-Forge's serde defaults may be omitted.
 */
export interface ComparisonEvidenceChain {
  readonly declaration: ExperimentDeclaration;
  readonly declaration_digest: ClaimedDigest;
  readonly criterion_digest: ClaimedDigest;
  readonly inputs: ComparisonInputs;
  readonly budget_exhausted?: boolean;
  readonly exclusions?: readonly ComparisonExclusion[];
  readonly lineage?: readonly RecordRef[];
  readonly eligible?: boolean;
}

/** The accounting outcome of one comparison, in SEA-Forge's wire terms. */
export type ComparisonOutcome = "supported" | "contradicted" | "unresolved" | "refused" | "failed" | "incomplete" | "inconclusive" | "ineligible";

/** SEA-Forge's comparison settlement as returned alongside a settlement receipt (the route's wire projection, field names verbatim). */
export interface ComparisonSettlementReport {
  readonly version: string;
  readonly settlement_id: string;
  readonly comparison: RecordRef;
  readonly rule: string;
  readonly outcome: ComparisonOutcome;
  readonly eligible: boolean;
  readonly decision: ComparisonRuleDecision;
  readonly independent_unit: string;
  readonly lineage: readonly RecordRef[];
  readonly exclusions: readonly ComparisonExclusion[];
  readonly unresolved: readonly string[];
}

/** SEA-Forge's refusal to record a comparison settlement, returned alongside the unchanged receipt. */
export interface ComparisonSettlementRefusalReport {
  readonly error: string;
  readonly error_class: string;
  readonly no_side_effect?: boolean;
}

/**
 * The comparison outcome of a settle call, when SEA-Forge reported one. Absent on the receipt means
 * no settlement was reported (none was requested, or the field was malformed) — never a fabricated one.
 */
export type ComparisonSettlementResult =
  | { readonly kind: "settlement"; readonly settlement: ComparisonSettlementReport }
  | { readonly kind: "refused"; readonly refusal: ComparisonSettlementRefusalReport };

export type SettlementReceipt =
  | { readonly ok: true; readonly peerVerified: false; readonly status: "settled" | "unsettled" | "rejected"; readonly final: boolean; readonly replayed: boolean; readonly envelope: Obj; readonly ledgerEntry: string; readonly criterionDecision?: CriterionDecisionResult; readonly comparisonSettlement?: ComparisonSettlementResult }
  | { readonly ok: false; readonly errorClass: string; readonly error: string };

const CRITERION_OUTCOMES: ReadonlySet<string> = new Set(["accepted", "contradicted", "inconclusive", "failed", "refused"]);
const LINK_QUALIFICATIONS: ReadonlySet<string> = new Set(["qualified", "unqualified", "stale"]);
const nonEmptyStrings = (value: unknown): readonly string[] | undefined =>
  Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string" && entry.length > 0) ? (value as string[]) : undefined;
const wireRef = (value: unknown): RecordRef | undefined => {
  if (!isObj(value)) return undefined;
  const owner = str(value.owner);
  const kind = str(value.kind);
  const identity = str(value.identity);
  const revision = str(value.revision);
  if (!owner || !kind || !identity || !revision) return undefined;
  if (value.qualification !== undefined && (typeof value.qualification !== "string" || !LINK_QUALIFICATIONS.has(value.qualification))) return undefined;
  return { owner, kind, identity, revision, ...(value.qualification !== undefined ? { qualification: value.qualification as RecordRef["qualification"] } : {}) };
};

/**
 * Read SEA-Forge's optional criterion fields off a settlement response. A decision and a refusal in
 * the same response, or any malformed field, reads as no decision reported — the receipt stands on
 * its own and no decision is ever fabricated from a defective field.
 */
const parseCriterionDecision = (response: Obj): CriterionDecisionResult | undefined => {
  const hasDecision = "criterion_decision" in response;
  const hasRefusal = "criterion_decision_refused" in response;
  if (hasDecision === hasRefusal) return undefined;
  if (hasDecision) {
    const raw = response.criterion_decision;
    if (!isObj(raw)) return undefined;
    const decisionId = str(raw.decision_id);
    const outcome = str(raw.outcome);
    const reasons = nonEmptyStrings(raw.reasons);
    const attemptId = str(raw.attempt_id);
    const operationReceipts = nonEmptyStrings(raw.operation_receipts);
    const observation = wireRef(raw.observation);
    if (!decisionId || !outcome || !CRITERION_OUTCOMES.has(outcome) || !reasons || !attemptId || !operationReceipts || !observation) return undefined;
    return { kind: "decision", decision: { decision_id: decisionId, outcome: outcome as CriterionDecisionOutcome, reasons, attempt_id: attemptId, operation_receipts: operationReceipts, observation } };
  }
  const raw = response.criterion_decision_refused;
  if (!isObj(raw)) return undefined;
  const error = str(raw.error);
  const errorClass = str(raw.error_class);
  if (!error || !errorClass || (raw.no_side_effect !== undefined && typeof raw.no_side_effect !== "boolean")) return undefined;
  return { kind: "refused", refusal: { error, error_class: errorClass, ...(raw.no_side_effect !== undefined ? { no_side_effect: raw.no_side_effect } : {}) } };
};

const COMPARISON_OUTCOMES: ReadonlySet<string> = new Set(["supported", "contradicted", "unresolved", "refused", "failed", "incomplete", "inconclusive", "ineligible"]);
const COMPARISON_EXCLUSION_REASONS: ReadonlySet<string> = new Set(["refused", "failed", "incomplete", "inconclusive", "missing_pair", "budget_exhausted", "ineligible"]);

/** Read one rule decision off the wire; anything that is not a bare disposition or a well-formed `unresolved` is no decision at all. */
const parseComparisonRuleDecision = (value: unknown): ComparisonRuleDecision | undefined => {
  if (value === "supported" || value === "contradicted") return value;
  if (!isObj(value) || Object.keys(value).length !== 1 || !isObj(value.unresolved)) return undefined;
  const missing = strings(value.unresolved.missing);
  return missing ? { unresolved: { missing } } : undefined;
};

const parseComparisonExclusion = (value: unknown): ComparisonExclusion | undefined => {
  if (!isObj(value)) return undefined;
  const opportunity = str(value.opportunity);
  const unit = str(value.unit);
  const reason = str(value.reason);
  if (!opportunity || !unit || !reason || !COMPARISON_EXCLUSION_REASONS.has(reason) || typeof value.detail !== "string") return undefined;
  return { opportunity, unit, reason: reason as ComparisonExclusionReason, detail: value.detail };
};

/**
 * Read SEA-Forge's optional comparison fields off a settlement response. A settlement and a refusal in
 * the same response, or any malformed field, reads as no settlement reported — the receipt stands on
 * its own and no settlement is ever fabricated from a defective field.
 */
const parseComparisonSettlement = (response: Obj): ComparisonSettlementResult | undefined => {
  const hasSettlement = "comparison_settlement" in response;
  const hasRefusal = "comparison_settlement_refused" in response;
  if (hasSettlement === hasRefusal) return undefined;
  if (hasSettlement) {
    const raw = response.comparison_settlement;
    if (!isObj(raw)) return undefined;
    const version = str(raw.version);
    const settlementId = str(raw.settlement_id);
    const comparison = wireRef(raw.comparison);
    const rule = str(raw.rule);
    const outcome = str(raw.outcome);
    const decision = parseComparisonRuleDecision(raw.decision);
    const independentUnit = str(raw.independent_unit);
    if (!version || !settlementId || !comparison || !rule || !outcome || !COMPARISON_OUTCOMES.has(outcome) || typeof raw.eligible !== "boolean" || !decision || !independentUnit) return undefined;
    if (!Array.isArray(raw.lineage) || !Array.isArray(raw.exclusions)) return undefined;
    const lineage = raw.lineage.map(wireRef);
    if (lineage.some((ref) => ref === undefined)) return undefined;
    const exclusions = raw.exclusions.map(parseComparisonExclusion);
    if (exclusions.some((exclusion) => exclusion === undefined)) return undefined;
    const unresolved = strings(raw.unresolved);
    if (!unresolved) return undefined;
    return {
      kind: "settlement",
      settlement: {
        version,
        settlement_id: settlementId,
        comparison,
        rule,
        outcome: outcome as ComparisonOutcome,
        eligible: raw.eligible,
        decision,
        independent_unit: independentUnit,
        lineage: lineage as RecordRef[],
        exclusions: exclusions as ComparisonExclusion[],
        unresolved,
      },
    };
  }
  const raw = response.comparison_settlement_refused;
  if (!isObj(raw)) return undefined;
  const error = str(raw.error);
  const errorClass = str(raw.error_class);
  if (!error || !errorClass || (raw.no_side_effect !== undefined && typeof raw.no_side_effect !== "boolean")) return undefined;
  return { kind: "refused", refusal: { error, error_class: errorClass, ...(raw.no_side_effect !== undefined ? { no_side_effect: raw.no_side_effect } : {}) } };
};

/** Accept a settlement response only if it is demonstrably the settlement of this operation in this world. */
export function interpretSettlement(response: unknown, operationId: string, worldRef: string): SettlementReceipt {
  const refuse = (error: string): SettlementReceipt => ({ ok: false, errorClass: "invalid_settlement", error });
  if (!isObj(response)) return { ok: false, errorClass: "malformed_response", error: "response is not an object" };
  if (response.ok !== true) return { ok: false, errorClass: str(response.error_class) ?? "error", error: str(response.error) ?? "no detail" };
  const envelope = response.envelope;
  if (!isObj(envelope) || envelope.envelope_kind !== "settlement_packet") return refuse("response carries no settlement_packet");
  if (envelope.created_by !== "sea-forge-authority" || typeof envelope.envelope_id !== "string" || envelope.envelope_id.trim().length === 0 || envelope.cep_version !== "1.0.0" || envelope.envelope_version !== "1.0" || typeof envelope.created_at !== "string" || !Number.isFinite(Date.parse(envelope.created_at))) return refuse("invalid settlement envelope identity");
  const extensions = isObj(envelope.extensions) ? envelope.extensions : {};
  const profile = isObj(extensions["cep.profile"]) ? extensions["cep.profile"] : {};
  if (profile.profile_id !== "godspeed.settlement_packet" || profile.profile_version !== PROFILE_VERSION) return refuse("response declares the wrong profile");
  const scope = isObj(envelope.scope) ? envelope.scope : {};
  if (scope.world_ref !== worldRef) return refuse("settlement is for a different world");
  const ext = extensions["godspeed.settlement_packet"];
  if (!isObj(ext) || ext.operation_id !== operationId) return refuse("settlement is for a different operation");
  const status = response.status;
  if (status !== "settled" && status !== "unsettled" && status !== "rejected") return refuse("settlement status is not recognized");
  // The packet and the summary must agree: a summary cannot be upgraded past what the packet says.
  if (ext.overall_status !== status) return refuse("settlement summary disagrees with its packet");
  if (typeof response.final !== "boolean" || typeof ext.final !== "boolean" || ext.final !== response.final) return refuse("settlement finality disagrees with its packet");
  if (status !== "unsettled" && !response.final) return refuse("settled or rejected settlement must be final");
  if (typeof response.ledger_entry !== "string" || response.ledger_entry.trim().length === 0) return refuse("settlement has no ledger entry");
  const criterionDecision = parseCriterionDecision(response);
  const comparisonSettlement = parseComparisonSettlement(response);
  return { ok: true, peerVerified: false, status, final: response.final, replayed: response.replayed === true, envelope, ledgerEntry: response.ledger_entry, ...(criterionDecision ? { criterionDecision } : {}), ...(comparisonSettlement ? { comparisonSettlement } : {}) };
}

/**
 * A receipt accepted through a peer-verified relay: the SEA-Forge allowlisted projection of one final settlement.
 * `peerVerified: true` is produced only by `settleReceipt`; it is the sole authentic-receipt signal.
 */
export type ReceiptResult =
  | { readonly ok: true; readonly peerVerified: true; /** The committed ledger proof verified under the pinned ledger key and binds this receipt. `false` unless every check passed (fails closed). */ readonly proofVerified: boolean; /** Why `proofVerified` is false: a typed `proof_*` code, then the verifier's reason. */ readonly proofRefusal?: string; /** A standing receipt: `peerVerified` AND `proofVerified`. */ readonly verified: boolean; /** The request id this receipt was fetched under; the handle for `recoverReceipt`. */ readonly requestId: string; readonly status: "settled" | "rejected"; readonly final: true; readonly ledgerEntry: string; readonly envelopeId: string; readonly payloadHash: string; readonly receipt: Obj }
  | (AuthorityFailure & { /** Set when the request reached the relay: after an ambiguous failure, `recoverReceipt` with it fetches the committed receipt without settling again. */ readonly requestId?: string });

const RECEIPT_KEYS = ["representation", "operation_id", "subject_refs", "world_ref", "authority_decision_ref", "issuer", "status", "final", "ledger_id", "ledger_entry", "payload_hash", "envelope_id"] as const;
const HEX64 = /^[0-9a-f]{64}$/;
/** Longer than the relay's own 120 s server deadline: killing the relay after the request was sent loses the only receipt. */
const RELAY_TIMEOUT_MS = 125_000;

/** Accept a relay response only if it is the final, allowlisted receipt projection of this operation in this world. Mirrors the relay's own validation. */
function interpretReceiptProjection(response: unknown, operationId: string, worldRef: string): ReceiptResult {
  return interpretReceiptProjectionRaw(response, operationId, worldRef);
}

/** Without a proof the response is exactly `{ok, receipt}`; the server adds `proof` or `proof_unavailable` (never both) beside it. */
function interpretReceiptProjectionRaw(response: unknown, operationId: string, worldRef: string): ReceiptResult {
  const refuse = (error: string): ReceiptResult => ({ ok: false, errorClass: "invalid_receipt", error });
  if (!isObj(response)) return { ok: false, errorClass: "malformed_response", error: "response is not an object" };
  if (response.ok !== true) {
    // The relay relays a server refusal as exactly { ok:false, error_class, reason_code, no_side_effect }; the text is ours, never the server's.
    const errorClass = str(response.error_class);
    if (errorClass === undefined || !/^[a-z0-9_]{1,64}$/.test(errorClass)) return { ok: false, errorClass: "invalid_receipt", error: "refusal is not the allowlisted shape" };
    return { ok: false, errorClass, error: `SEA-Forge refused the receipt request (${errorClass})`, ...(typeof response.no_side_effect === "boolean" ? { noSideEffect: response.no_side_effect } : {}) };
  }
  const receipt = response.receipt;
  const extras = Object.keys(response).filter((k) => k !== "ok" && k !== "receipt");
  if (!isObj(receipt) || extras.length > 1 || (extras.length === 1 && extras[0] !== "proof" && extras[0] !== "proof_unavailable")) return refuse("response carries no receipt projection");
  // An improvement settlement adds exactly one more key, `residue_sha256`.
  const residue = "residue_sha256" in receipt;
  const keys = Object.keys(receipt);
  if (keys.length !== RECEIPT_KEYS.length + (residue ? 1 : 0) || !RECEIPT_KEYS.every((key) => key in receipt)) return refuse("receipt is not the allowlisted projection");
  if (residue && !(typeof receipt.residue_sha256 === "string" && HEX64.test(receipt.residue_sha256))) return refuse("receipt residue digest is invalid");
  const field = (key: string) => {
    const value = str(receipt[key]);
    return value !== undefined && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
  };
  if (field("representation") !== "verified_projection") return refuse("receipt is not a verified projection");
  if (field("operation_id") !== operationId) return refuse("receipt is for a different operation");
  const subjects = receipt.subject_refs;
  if (!Array.isArray(subjects) || subjects.length !== 2 || subjects[0] !== "cognate" || subjects[1] !== operationId) return refuse("receipt subjects do not match the operation");
  if (field("world_ref") !== worldRef) return refuse("receipt is for a different world");
  if (field("authority_decision_ref") !== `env-authority_decision-${operationId}`) return refuse("receipt does not reference this operation's decision");
  if (field("issuer") !== "sea-forge-authority") return refuse("receipt issuer is not sea-forge-authority");
  const status = field("status");
  if (status !== "settled" && status !== "rejected") return refuse("receipt status is not a final disposition");
  if (receipt.final !== true) return refuse("receipt is not final");
  if (field("ledger_id") !== "cognate-authority") return refuse("receipt names the wrong ledger");
  const ledgerEntry = field("ledger_entry");
  if (!ledgerEntry) return refuse("receipt has no ledger entry");
  const payloadHash = field("payload_hash");
  if (!payloadHash?.startsWith("sha256:") || !HEX64.test(payloadHash.slice(7))) return refuse("receipt payload hash is invalid");
  const envelopeId = field("envelope_id");
  // The server's format (cep.rs, obligation.rs): `env-settlement_packet-<operation_id>-<12 hex set hash | "obligation">`.
  const envelopePattern = new RegExp(`^env-settlement_packet-${operationId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(?:[0-9a-f]{12}|obligation)$`);
  if (!envelopeId || !envelopePattern.test(envelopeId)) return refuse("receipt envelope does not belong to this operation");
  // Standing is decided by the caller of this function once it has the pinned trust; until then the proof is unproven.
  return { ok: true, peerVerified: true, proofVerified: false, proofRefusal: "proof_unchecked", verified: false, requestId: "", status, final: true, ledgerEntry, envelopeId, payloadHash, receipt: { ...receipt } };
}

/** Thrown at construction when the relay binary or any directory above it is not trustworthy. */
class RelayUntrustedError extends Error {
  override readonly name = "RelayUntrustedError";
}

/**
 * The relay is a security boundary: resolve symlinks, then require a regular file and a parent directory that are
 * each owned by root or the current user and not writable by group or other. Returns the resolved path to spawn.
 */
function trustedRelayPath(binaryPath: string): string {
  if (!binaryPath.startsWith("/")) throw new RelayUntrustedError("receipt relay path must be absolute");
  let resolved: string;
  let file: ReturnType<typeof statSync>;
  try {
    resolved = realpathSync(binaryPath);
    file = statSync(resolved);
  } catch {
    throw new RelayUntrustedError("receipt relay cannot be resolved");
  }
  if (!file.isFile()) throw new RelayUntrustedError("receipt relay is not a regular file");
  const euid = process.geteuid?.();
  const owned = (uid: number) => uid === 0 || uid === euid;
  const closed = (mode: number) => (mode & 0o022) === 0;
  if (!owned(file.uid) || !closed(file.mode)) throw new RelayUntrustedError("receipt relay must be owned by root or the current user and not group or other writable");
  // Every ancestor up to `/` (like ssh StrictModes), with no sticky-directory exception. Checked once, at construction.
  let current = resolved;
  for (;;) {
    const up = dirname(current);
    let dirStat: ReturnType<typeof statSync>;
    try {
      dirStat = statSync(up);
    } catch {
      throw new RelayUntrustedError("receipt relay directory cannot be resolved");
    }
    if (!owned(dirStat.uid) || !closed(dirStat.mode)) throw new RelayUntrustedError("every directory above the receipt relay must be owned by root or the current user and not group or other writable");
    if (up === current || up === "/") break;
    current = up;
  }
  return resolved;
}

/**
 * One exchange with the native receipt relay: one NDJSON request on stdin, one JSON line on stdout.
 * Rejects on timeout (the process is killed), a failed or short stdin write, nonzero exit, oversize or malformed
 * output. Stdout is read from the first byte, concurrently with the write. Never logs either stream.
 */
/** `relay.binaryPath` is the realpath resolved and checked once at construction; nothing is resolved or stat'ed per request. */
async function exchangeViaRelay(relay: { readonly binaryPath: string; readonly serverUid: number }, socketPath: string, request: unknown, timeoutMs: number, maxBytes: number, extraArgs: readonly string[] = []): Promise<unknown> {
  const proc = Bun.spawn([relay.binaryPath, "receipt-relay", "--socket", socketPath, "--server-uid", String(relay.serverUid), ...extraArgs], { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: {} });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      proc.kill("SIGKILL");
      stopReading();
      reject(new Error(`receipt relay gave no response within ${timeoutMs} ms`));
    }, timeoutMs);
  });
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const stopReading = () => void reader.cancel().catch(() => {});
  const read = (async () => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      total += chunk.byteLength;
      if (total > maxBytes) {
        proc.kill("SIGKILL");
        throw new ResponseTooLargeError();
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  })();
  read.catch(() => {});
  const write = (async () => {
    const line = Buffer.from(`${JSON.stringify(request)}\n`, "utf8");
    try {
      const written = await proc.stdin.write(line);
      if (written !== line.byteLength) throw new Error("short write");
      await proc.stdin.end();
    } catch {
      proc.kill("SIGKILL");
      throw new Error("receipt relay stdin write failed");
    }
  })();
  write.catch(() => {});
  const work = (async () => {
    await write;
    const bytes = await read;
    const code = await proc.exited;
    if (code !== 0) throw new Error(`receipt relay exited with status ${code}`);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new MalformedResponseError();
    }
    const newline = text.indexOf("\n");
    if (newline < 0 || newline !== text.length - 1) throw new MalformedResponseError();
    try {
      return JSON.parse(text.slice(0, newline)) as unknown;
    } catch {
      throw new MalformedResponseError();
    }
  })();
  work.catch(() => {});
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
    if (proc.exitCode === null) proc.kill("SIGKILL");
    stopReading();
  }
}

export class SeaForgeAuthority implements GovernanceAuthority {
  private readonly actor: { actor_id: string; role: string };
  /** The actor exactly as given, if any; the listing sends it only when present. */
  private readonly explicitActor: { actor_id: string; role: string } | undefined;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly receiptRelay: { readonly binaryPath: string; readonly serverUid: number; readonly timeoutMs: number } | undefined;

  constructor(private readonly options: SeaForgeAuthorityOptions) {
    this.explicitActor = options.actor ? { ...options.actor } : undefined;
    this.actor = { ...(options.actor ?? { actor_id: "cognate-service", role: "service" }) };
    this.timeoutMs = options.timeoutMs ?? 5_000;
    const maxBytes = options.maxResponseBytes ?? 256 * 1024;
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error("maxResponseBytes must be a finite positive integer");
    this.maxBytes = maxBytes;
    // The whole chain is checked once, here; the resolved path is what every receipt request spawns.
    const relayTimeout = options.receiptRelay?.timeoutMs ?? RELAY_TIMEOUT_MS;
    if (!Number.isFinite(relayTimeout) || relayTimeout <= 0) throw new Error("receiptRelay.timeoutMs must be a finite number > 0");
    this.receiptRelay = options.receiptRelay ? { binaryPath: trustedRelayPath(options.receiptRelay.binaryPath), serverUid: options.receiptRelay.serverUid, timeoutMs: relayTimeout } : undefined;
  }

  async decide(operation: GovernedOperation, worldRef: string, approval?: ApprovalReference, carry?: CarriedWork, delegation?: SeaForgeDelegation): Promise<GovernanceDecision> {
    if (delegation) {
      const who = delegation.onBehalfOf as unknown;
      if (!isActor(who)) return unknown("delegation refused: onBehalfOf must carry a non-empty actor_id and role");
      if (who.actor_id === this.actor.actor_id) return unknown("delegation refused: on_behalf_of cannot name the service identity");
    }
    // The binding's principal is the authenticated SEA-Forge identity for this call (the socket
    // actor, or a validated delegation) — stamped here, the only place it is known. A principal a
    // caller/resolver/payload supplied that disagrees is refused before anything is sent, exactly
    // the reason SEA-Forge itself would deny with.
    let bound = operation;
    if (operation.admissionBinding) {
      const supplied = operation.admissionBinding;
      const defect = validateAdmissionBinding(supplied);
      if (defect) return unknown(`admission_binding_invalid: ${defect}`);
      const effective = delegation?.onBehalfOf.actor_id ?? this.actor.actor_id;
      if (supplied.principal !== undefined && supplied.principal !== effective) return unknown(`admission_binding_principal_mismatch: binding principal ${supplied.principal} is not the authenticated caller ${effective}`);
      bound = { ...operation, admissionBinding: { ...supplied, principal: effective } } as GovernedOperation;
    }
    const sent = buildAuthorityRequest(bound, worldRef, new Date(), approval, carry);
    let response: unknown;
    try {
      response = await exchange(this.options.socketPath, { verb: "authority_request", envelope: sent.envelope, request_id: sent.operationId, actor: this.actor, ...(delegation ? { on_behalf_of: { actor_id: delegation.onBehalfOf.actor_id, role: delegation.onBehalfOf.role } } : {}) }, this.timeoutMs, this.maxBytes);
    } catch (error) {
      return unknown(`sea-forge unreachable: ${error instanceof Error ? error.message : String(error)}`);
    }
    return this.verified(interpretDecision(response, sent, worldRef, approval), response, sent);
  }

  /** With `ledgerTrust` set, a granting decision stands only if its committed proof verifies; see `SeaForgeAuthorityOptions`. */
  private verified(decision: GovernanceDecision, response: unknown, sent: { envelope: Obj; operationId: string }): GovernanceDecision {
    if (!this.options.ledgerTrust) return { ...decision, decisionVerified: false };
    if (decision.disposition === "deny" || decision.disposition === "escalate" || decision.disposition === "unknown") return { ...decision, decisionVerified: false };
    const pin = pinLedgerTrust(this.options.ledgerTrust.publishedPath, this.options.ledgerTrust.pinPath);
    if (pin.ok !== true) return unknown(`decision proof not verified: ${pin.reason}`);
    const result = verifyAuthorityDecision(response, sent, pin.trust, subjectOf(sent.envelope));
    if (!result.ok) return unknown(`decision proof not verified: ${result.reason}`);
    return { ...decision, decisionVerified: true };
  }

  /**
   * Ask SEA-Forge to move work from one world to another. The answer is the usual governed disposition: a move
   * across a semantic change comes back `escalate` whatever policy says, and only an approved retry is allowed.
   * Nothing changes in Cognate on an allow; read the move back with `listTransitions`.
   */
  async requestWorldTransition(request: WorldTransitionRequest, approval?: ApprovalReference): Promise<GovernanceDecision> {
    const sent = buildTransitionRequest(request, new Date(), approval);
    let response: unknown;
    try {
      response = await exchange(this.options.socketPath, { verb: "authority_request", envelope: sent.envelope, request_id: sent.operationId, actor: this.actor }, this.timeoutMs, this.maxBytes);
    } catch (error) {
      return unknown(`sea-forge unreachable: ${error instanceof Error ? error.message : String(error)}`);
    }
    return this.verified(interpretDecision(response, sent, request.sourceWorldRef, approval), response, sent);
  }

  /**
   * Send one caller-shaped `authority_request` envelope and return SEA-Forge's decision for it,
   * interpreted exactly as `decide` interprets its own requests (the same `interpretDecision`
   * and ledger-proof verification: allow, escalation, deny and every defect map the same way).
   *
   * The envelope carries no socket verb, principal or transport fields: this client stamps
   * `authority_request`, its configured actor and the operation id named in the envelope's
   * `godspeed.authority_request` extension, and sends the envelope verbatim over the existing
   * exchange path — extension fields this client does not build (`operation_type`, an
   * extension-level `scope`, `claims`, a caller-stamped `trace_id` (SEA-Forge#142 S3), any
   * other) travel unchanged, and a valid `trace_id` echoed by SEA-Forge is recorded on the
   * returned decision exactly as `decide` records it; the caller's object is
   * not mutated: it is snapshotted once (JSON round-trip, wire-identical) before the send, so
   * a caller mutating it in flight cannot affect interpretation, and an unserializable value
   * is `unknown` rather than a rejection. The operation id and world are read from the snapshot
   * (`operation_id`, `scope.world_ref`); an `approval_id` in the extension binds the decision
   * exactly as `decide`'s `approval` argument does. An envelope that cannot name its envelope
   * id, operation or world — or is not an `authority_request` — is `unknown` before anything is
   * sent; a transport failure is likewise `unknown`, never a fallback. Prefer `decide` /
   * `requestWorldTransition` where they can shape the request; this is the generic send for
   * envelopes they cannot build (SEA-Forge#221).
   */
  async requestDecision(envelope: AuthorityRequestEnvelope): Promise<GovernanceDecision> {
    if (!isObj(envelope) || !str(envelope.envelope_id) || envelope.envelope_kind !== "authority_request") {
      return unknown("authority_request envelope must carry an envelope_id and envelope_kind authority_request");
    }
    // Snapshot once, before anything is sent: the exchange below is async, and interpretation
    // and proof verification re-read the sent envelope after it resolves. Reading the caller's
    // object there would let an in-flight mutation flip the echo checks (a mutated binding
    // refuses a valid echo; a removed one skips the check). The JSON round trip is
    // wire-identical because the exchange sends the envelope as JSON anyway; a value that
    // cannot serialize (BigInt, a cycle, …) is a typed `unknown`, never a rejection.
    let snapshot: Obj;
    try {
      snapshot = JSON.parse(JSON.stringify(envelope)) as Obj;
    } catch (error) {
      return unknown(`authority_request envelope is not serializable: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!isObj(snapshot)) return unknown("authority_request envelope is not serializable to a JSON object");
    const scope: Obj = isObj(snapshot.scope) ? snapshot.scope : {};
    const worldRef = str(scope.world_ref);
    const extensions: Obj = isObj(snapshot.extensions) ? snapshot.extensions : {};
    const ext: Obj = isObj(extensions[REQUEST_PROFILE]) ? extensions[REQUEST_PROFILE] : {};
    const operationId = str(ext.operation_id);
    if (!worldRef || !operationId) {
      return unknown("authority_request envelope must name its operation_id and scope.world_ref");
    }
    const approvalId = str(ext.approval_id);
    const sent: { envelope: Obj; operationId: string } = { envelope: snapshot, operationId };
    let response: unknown;
    try {
      response = await exchange(this.options.socketPath, { verb: "authority_request", envelope: sent.envelope, request_id: operationId, actor: this.actor }, this.timeoutMs, this.maxBytes);
    } catch (error) {
      return unknown(`sea-forge unreachable: ${error instanceof Error ? error.message : String(error)}`);
    }
    return this.verified(interpretDecision(response, sent, worldRef, approvalId ? { approvalId } : undefined), response, sent);
  }

  /**
   * Read-only preview of what `requestDecision` / `decide` would answer for one caller-shaped
   * `authority_request` envelope (SEA-Forge#111, verb `authority_preview`). This is NOT an authority
   * claim: nothing is recorded, no approval is consumed, and a `would_allow` is advisory only. The
   * governed `decide` path is still the only thing that authorizes an invocation.
   *
   * The envelope is the same one `decide` would send (build it with `buildAuthorityRequest`); the
   * request is that envelope plus this client's actor, with no `request_id` (nothing is recorded, so
   * nothing is idempotent). Fail-closed: a transport failure, an older server's unknown-verb
   * rejection, a malformed response, or one that does not carry `authority_claim: false` and
   * `committed: false` is `indeterminate` with a single stable reason code. Never throws, and never
   * returns `would_allow` unless a well-formed, correctly disclaimed server response said so.
   */
  async previewAuthority(envelope: AuthorityRequestEnvelope): Promise<AuthorityPreview> {
    if (!isObj(envelope) || !str(envelope.envelope_id) || envelope.envelope_kind !== "authority_request") return indeterminate("invalid_request");
    let snapshot: unknown;
    try {
      snapshot = JSON.parse(JSON.stringify(envelope));
    } catch {
      return indeterminate("invalid_request");
    }
    let response: unknown;
    try {
      response = await exchange(this.options.socketPath, { verb: "authority_preview", envelope: snapshot, actor: this.actor }, this.timeoutMs, this.maxBytes, "fail");
    } catch (error) {
      if (error instanceof ResponseTooLargeError) return indeterminate("response_too_large");
      if (error instanceof MalformedResponseError) return indeterminate("malformed_response");
      return indeterminate("unreachable");
    }
    return interpretPreview(response);
  }

  /** Every move SEA-Forge allowed, oldest first. Malformed rows are dropped, never guessed at; failure is an empty list. */
  async listTransitions(): Promise<RecordedTransition[]> {
    let response: unknown;
    try {
      response = await exchange(this.options.socketPath, { verb: "authority_transitions" }, this.timeoutMs, this.maxBytes, "fail");
    } catch {
      return [];
    }
    const rows = isObj(response) && response.ok === true && Array.isArray(response.transitions) ? response.transitions : [];
    const out: RecordedTransition[] = [];
    for (const row of rows) {
      if (!isObj(row) || !isObj(row.record)) continue;
      const rec = row.record;
      const operationId = str(row.operation_id);
      const decisionId = str(row.decision_id);
      const ledgerEntry = str(row.ledger_entry);
      const source = str(rec.source_world_ref);
      const target = str(rec.target_world_ref);
      const kind = str(rec.transition_kind);
      const compatibility = str(rec.compatibility);
      if (!operationId || !decisionId || !ledgerEntry || !source || !target || !kind || !compatibility || typeof rec.semantic_closure_equal !== "boolean" || source === target) continue;
      out.push({ operationId, decisionId, ledgerEntry, ...(str(row.approval_id) ? { approvalId: str(row.approval_id)! } : {}), sourceWorldRef: source, targetWorldRef: target, kind, compatibility, semanticClosureEqual: rec.semantic_closure_equal });
    }
    return out;
  }

  /**
   * Submit a GodSpeed `evidence_packet` (built from RealityTrace's recorded evidence) for an operation SEA-Forge
   * allowed. Recording evidence settles nothing.
   */
  async submitEvidence(packet: Obj): Promise<EvidenceReceipt> {
    // SEA-Forge binds a request id to its first payload. Deriving the id from the payload hash as well means a
    // replay of the same packet dedupes, while a different (e.g. tampered) packet under the same envelope id
    // can neither reuse nor poison the id of the genuine one.
    const requestId = `evidence:${String(packet.envelope_id)}:${createHash("sha256").update(JSON.stringify(packet)).digest("hex").slice(0, 16)}`;
    let response: unknown;
    try {
      response = await exchange(this.options.socketPath, { verb: "authority_evidence", envelope: packet, request_id: requestId, actor: this.actor }, this.timeoutMs, this.maxBytes);
    } catch (error) {
      return { ok: false, errorClass: "unreachable", error: error instanceof Error ? error.message : String(error) };
    }
    if (!isObj(response)) return { ok: false, errorClass: "malformed_response", error: "response is not an object" };
    if (response.ok !== true) return { ok: false, errorClass: str(response.error_class) ?? "error", error: str(response.error) ?? "no detail" };
    return { ok: true, operationId: String(response.operation_id), envelopeId: String(response.envelope_id), items: Number(response.items), ledgerEntry: String(response.ledger_entry) };
  }

  /**
   * Ask SEA-Forge to settle an operation from the evidence it holds. The answer is accepted only if it is a
   * settlement_packet for this operation and world; anything else is refused. `unsettled` is a normal answer.
   * When `criterionEvidence` is given its serialized snapshot is sent as `criterion_evidence`; SEA-Forge's separate
   * criterion decision (or its refusal) then rides the receipt as the additive `criterionDecision` field,
   * absent when SEA-Forge reported none. `comparisonEvidence` is the same seam for the frozen experiment
   * comparison (SEA-Forge#228): its serialized snapshot is sent as `comparison_evidence`, and SEA-Forge's
   * comparison settlement (or its refusal) rides the receipt as the additive `comparisonSettlement` field,
   * absent when SEA-Forge reported none. The two evidences are independent on SEA-Forge's route — either or
   * both may be presented in one call.
   */
  async settle(operationId: string, worldRef: string, criterionEvidence?: CriterionEvidenceChain, comparisonEvidence?: ComparisonEvidenceChain): Promise<SettlementReceipt> {
    // Fail closed before sending, on the SERIALIZED form: SEA-Forge judges the chain itself, but a
    // value whose serialization is absent, empty, an array or a primitive (`{toJSON(){return undefined}}`,
    // `{foo: undefined}` → `{}`) is a caller defect, never a request hoping for a refusal. The parsed
    // snapshot — not the caller's live object — is what is sent.
    let criterionSnapshot: CriterionEvidenceChain | undefined;
    if (criterionEvidence !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(JSON.stringify(criterionEvidence));
      } catch {
        return { ok: false, errorClass: "invalid_input", error: "criterion_evidence must serialize to a non-empty JSON object" };
      }
      if (!isObj(parsed) || Object.keys(parsed).length === 0) return { ok: false, errorClass: "invalid_input", error: "criterion_evidence must serialize to a non-empty JSON object" };
      criterionSnapshot = parsed as unknown as CriterionEvidenceChain;
    }
    // The comparison evidence fails closed exactly as the criterion evidence does, on its SERIALIZED
    // form, and the parsed snapshot — not the caller's live object — is what is sent.
    let comparisonSnapshot: ComparisonEvidenceChain | undefined;
    if (comparisonEvidence !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(JSON.stringify(comparisonEvidence));
      } catch {
        return { ok: false, errorClass: "invalid_input", error: "comparison_evidence must serialize to a non-empty JSON object" };
      }
      if (!isObj(parsed) || Object.keys(parsed).length === 0) return { ok: false, errorClass: "invalid_input", error: "comparison_evidence must serialize to a non-empty JSON object" };
      comparisonSnapshot = parsed as unknown as ComparisonEvidenceChain;
    }
    // One request id per (operation, call): settlement replays are SEA-Forge's to recognise, not ours to cache.
    const requestId = `settle:${operationId}:${randomUUID()}`;
    let response: unknown;
    try {
      response = await exchange(this.options.socketPath, { verb: "authority_settle", operation_id: operationId, request_id: requestId, actor: this.actor, ...(criterionSnapshot !== undefined ? { criterion_evidence: criterionSnapshot } : {}), ...(comparisonSnapshot !== undefined ? { comparison_evidence: comparisonSnapshot } : {}) }, this.timeoutMs, this.maxBytes);
    } catch (error) {
      return { ok: false, errorClass: "unreachable", error: error instanceof Error ? error.message : String(error) };
    }
    return interpretSettlement(response, operationId, worldRef);
  }

  /**
   * Fetch the final settlement receipt of an operation, but only through the native relay that verified the
   * server peer; `verified` also needs the ledger proof (see `relayReceipt`). A second call is a server refusal (replay).
   * `options.requestId` lets the caller choose the request id (mint it with `mintSettleReceiptRequestId` and persist
   * it before the call, so `recoverReceipt` still works after a crash); it must be a settlement receipt request id
   * for `operationId`, else the call is refused as `invalid_input` without any exchange.
   */
  async settleReceipt(operationId: string, worldRef: string, options?: { readonly requestId?: string }): Promise<ReceiptResult> {
    let request: ReturnType<typeof buildSettleReceiptRelayRequest>;
    try {
      request = buildSettleReceiptRelayRequest(operationId, this.actor, options?.requestId);
    } catch (error) {
      return { ok: false, errorClass: "invalid_input", error: error instanceof Error ? error.message : String(error) };
    }
    return this.relayReceipt(request, [], operationId, worldRef);
  }

  /**
   * Retrieve (never re-execute) the receipt of a settlement this actor already admitted, by the `requestId` that
   * `settleReceipt` returned. Goes through the same peer-verifying relay (`receipt-relay --recover <request-id>`),
   * and the result is verified exactly like a first-call receipt: allowlisted projection, then the ledger proof.
   * Only the admitting actor gets a receipt; an unknown or foreign request is refused by SEA-Forge and relayed as a refusal.
   */
  async recoverReceipt(requestId: string, worldRef: string): Promise<ReceiptResult> {
    const operationId = parseSettleReceiptRequestId(requestId);
    if (operationId === undefined) return { ok: false, errorClass: "invalid_input", error: "requestId is not a settlement receipt request id" };
    if (!str(operationId) || !isActor(this.actor)) return { ok: false, errorClass: "invalid_input", error: "operation id or actor is invalid" };
    // A status read for the admitting actor: the relay emits the same receipt envelope and never settles.
    const request = { verb: "request_get_status", request_id: requestId, actor: { actor_id: this.actor.actor_id, role: this.actor.role } };
    return this.relayReceipt(request, ["--recover", requestId], operationId, worldRef);
  }

  /**
   * One relay exchange, then the receipt projection, then the ledger proof. Without a configured relay, or on any relay
   * failure, nothing is accepted. A failure after the relay connected is ambiguous (the settlement may be committed)
   * and must not be retried by settling again: use `recoverReceipt` with the returned `requestId`.
   */
  private async relayReceipt(request: { readonly request_id: string }, extraArgs: readonly string[], operationId: string, worldRef: string): Promise<ReceiptResult> {
    const relay = this.receiptRelay;
    if (!relay) return { ok: false, errorClass: "receipt_peer_unverified", error: "no verified receipt relay is configured; receipts are not accepted from an unverified peer" };
    const requestId = request.request_id;
    let response: unknown;
    try {
      response = await exchangeViaRelay(relay, this.options.socketPath, request, relay.timeoutMs, this.maxBytes, extraArgs);
    } catch (error) {
      if (error instanceof ResponseTooLargeError) return { ok: false, errorClass: "response_too_large", error: error.message, requestId };
      if (error instanceof MalformedResponseError) return { ok: false, errorClass: "malformed_response", error: error.message, requestId };
      return { ok: false, errorClass: "receipt_relay_failed", error: error instanceof Error ? error.message : String(error), requestId };
    }
    const result = interpretReceiptProjection(response, operationId, worldRef);
    if (!result.ok) return { ...result, requestId };
    return { ...this.withProof(result, response), requestId };
  }

  /** Standing needs the peer (already true here) AND a proof that verifies under the pinned ledger key and binds this receipt. */
  private withProof(result: Extract<ReceiptResult, { ok: true }>, response: unknown): Extract<ReceiptResult, { ok: true }> {
    const unproven = (proofRefusal: string): Extract<ReceiptResult, { ok: true }> => ({ ...result, proofVerified: false, proofRefusal, verified: false });
    const trust = this.options.ledgerTrust;
    if (!trust) return unproven("proof_trust_not_configured: no ledgerTrust is configured, so the receipt proof cannot be checked");
    const pin = pinLedgerTrust(trust.publishedPath, trust.pinPath);
    if (pin.ok !== true) return unproven(`proof_trust_unavailable: ${pin.reason}`);
    const proofState = isObj(response) ? response : {};
    if (proofState.proof === undefined) return unproven(typeof proofState.proof_unavailable === "string" ? `proof_unavailable: ${proofState.proof_unavailable}` : "proof_missing: response carries no proof");
    const checked = verifyReceiptProof(response, pin.trust);
    if (!checked.ok) return unproven(`proof_invalid: ${checked.reason}`);
    const { proofRefusal: _unchecked, ...rest } = result;
    return { ...rest, proofVerified: true, verified: true };
  }

  /** Where an escalation stands. Only used to decide when to try again; an `approved` here never allows anything. */
  async approvalState(approvalId: string): Promise<ApprovalState> {
    const listed = await this.listApprovals();
    if (!listed.ok) return "unknown";
    return listed.approvals.find((a) => a.approval_id === approvalId)?.state ?? "unknown";
  }

  /**
   * Every escalation standing SEA-Forge lists (read-only; no request id). Rows that fail the parse rules are omitted and
   * counted in `excluded`. The response may be up to `LIST_RESPONSE_LIMIT`; beyond it the call fails closed.
   */
  async listApprovals(options: { readonly timeoutMs?: number } = {}): Promise<ApprovalListResult> {
    if (typeof options !== "object" || options === null) return invalid("options must be an object");
    if (!validTimeout(options.timeoutMs)) return invalid("timeoutMs must be a finite number > 0");
    const sent = await this.call({ verb: "authority_approvals", ...(this.explicitActor ? { actor: this.explicitActor } : {}) }, options.timeoutMs, LIST_RESPONSE_LIMIT);
    if (!sent.ok) return sent;
    const rows = sent.body.approvals;
    if (!Array.isArray(rows)) return { ok: false, errorClass: "malformed_response", error: "response carries no approvals array" };
    const approvals: ApprovalStanding[] = [];
    for (const row of rows) {
      const parsed = parseApprovalStanding(row);
      if (parsed) approvals.push(parsed);
    }
    return { ok: true, approvals, excluded: rows.length - approvals.length };
  }

  /** Record a human's resolution of one escalation, on their behalf. The request id is deterministic per (approval, resolution). */
  async resolveApproval(input: { readonly approvalId: string; readonly resolution: "approved" | "rejected"; readonly onBehalfOf: SeaForgeActor; readonly timeoutMs?: number }): Promise<ApprovalResolution> {
    if (typeof input?.approvalId !== "string" || !APPROVAL_ID.test(input.approvalId)) return invalid("approvalId must match ^[A-Za-z0-9_.:-]{1,200}$");
    if (input.resolution !== "approved" && input.resolution !== "rejected") return invalid("resolution must be approved or rejected");
    if (!isActor(input.onBehalfOf)) return invalid("onBehalfOf must carry a non-empty actor_id and role");
    if (input.onBehalfOf.actor_id === this.actor.actor_id) return invalid("on_behalf_of cannot name the service identity");
    if (!validTimeout(input.timeoutMs)) return invalid("timeoutMs must be a finite number > 0");
    const prefix = this.options.requestIdPrefix;
    if (!prefix) return notConfigured("resolveApproval");
    const sent = await this.call(
      { verb: "authority_approval", approval_id: input.approvalId, resolution: input.resolution, request_id: `${prefix}:${input.approvalId}:${input.resolution}`, actor: this.actor, on_behalf_of: { actor_id: input.onBehalfOf.actor_id, role: input.onBehalfOf.role } },
      input.timeoutMs,
      this.maxBytes,
    );
    return sent.ok ? { ok: true, response: sent.body } : sent;
  }

  /** Record the closure of an obligation window. The request id is deterministic per operation. */
  async authorityClosure(input: { readonly operationId: string; readonly discriminationObservationId: string; readonly verificationObservationIds: readonly string[]; readonly timeoutMs?: number }): Promise<ClosureResult> {
    if (!str(input?.operationId)) return invalid("operationId must be a non-empty string");
    if (!str(input.discriminationObservationId)) return invalid("discriminationObservationId must be a non-empty string");
    if (!strings(input.verificationObservationIds)) return invalid("verificationObservationIds must be an array of non-empty strings");
    if (!validTimeout(input.timeoutMs)) return invalid("timeoutMs must be a finite number > 0");
    const prefix = this.options.requestIdPrefix;
    if (!prefix) return notConfigured("authorityClosure");
    const sent = await this.call(
      { verb: "authority_closure", operation_id: input.operationId, discrimination_observation_id: input.discriminationObservationId, verification_observation_ids: [...input.verificationObservationIds], request_id: `${prefix}:closure:${input.operationId}`, actor: this.actor },
      input.timeoutMs,
      this.maxBytes,
      "wait",
    );
    if (!sent.ok) return sent;
    const { b, c, committed_at, on_time } = sent.body;
    if (typeof b !== "number" || typeof c !== "number" || !str(committed_at) || typeof on_time !== "boolean") return { ok: false, errorClass: "malformed_response", error: "closure response lacks b, c, committed_at or on_time" };
    return { ok: true, b, c, committed_at: committed_at as string, on_time };
  }

  /** One exchange, classified. Never throws. */
  private async call(request: Obj, timeoutMs: number | undefined, maxBytes: number, absent: "wait" | "fail" = "fail"): Promise<{ ok: true; body: Obj } | AuthorityFailure> {
    let response: unknown;
    try {
      response = await exchange(this.options.socketPath, request, timeoutMs ?? this.timeoutMs, maxBytes, absent);
    } catch (error) {
      if (error instanceof ResponseTooLargeError) return { ok: false, errorClass: "response_too_large", error: error.message };
      if (error instanceof MalformedResponseError) return { ok: false, errorClass: "malformed_response", error: error.message };
      return { ok: false, errorClass: "unreachable", error: error instanceof Error ? error.message : String(error) };
    }
    if (!isObj(response)) return { ok: false, errorClass: "malformed_response", error: "response is not an object" };
    if (response.ok !== true) return { ok: false, errorClass: str(response.error_class) ?? "error", error: str(response.error) ?? "no detail" };
    return { ok: true, body: response };
  }
}

const validTimeout = (value: unknown): boolean => value === undefined || (typeof value === "number" && Number.isFinite(value) && value > 0);
const invalid = (error: string): AuthorityFailure => ({ ok: false, errorClass: "invalid_input", error });
const notConfigured = (method: string): AuthorityFailure => ({ ok: false, errorClass: "not_configured", error: `${method} needs a requestIdPrefix` });
const isActor = (value: unknown): value is SeaForgeActor => isObj(value) && !!str(value.actor_id) && !!str(value.role);
