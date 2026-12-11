// Pure admission rules and trusted ports for external assigned starts. No provider is enabled here.
import type { Json } from "@godspeedai/cognate-events";
import type { Assignment } from "./assignment.ts";
import type { Caller, CaseContext, SeaAssignmentRef } from "./types.ts";

/**
 * The `verified_assignment` RecordRef synthesized from a verified SEA binding read (#120, R1):
 * `owner` is the issuing namespace (`sea-forge`, per the frozen admission-binding vectors),
 * `kind` is `case_assignment`, `identity` is the Case Assignment id and `revision` is the
 * binding's `binding_digest` — both verbatim from the SEA `assignment_binding_get` answer,
 * never from a client payload. SEA's joined read carries no `owner` member, so the owner is
 * the fixed issuer namespace, not a read field.
 */
export interface VerifiedAssignmentRef {
  readonly owner: string;
  readonly kind: string;
  readonly identity: string;
  readonly revision: string;
}

export interface VerifiedAssignmentDelegation extends SeaAssignmentRef {
  readonly tenant: string;
  readonly delegate: Caller["actor"];
  readonly expiresAt: string;
  /** SHA-256 hex digest of the SEA binding record (`binding_digest`), when the provider serves it. */
  readonly bindingDigest?: string;
  /** The synthesized `verified_assignment` RecordRef, when the provider serves it. */
  readonly verifiedAssignment?: VerifiedAssignmentRef;
}

export interface ResolvedAssignment {
  readonly assignment: Assignment;
  readonly caseContext: CaseContext;
  readonly agent: string;
  /** Trusted agent input must convey the Brief as required by the selected agent. */
  readonly input: Json;
}

/**
 * Both ports are trusted and tenant-scoped; lookup must not have side effects.
 * A production integration needs an authority reservation/commit contract to prevent a link
 * being superseded between verification and the separate runtime store commit.
 */
export interface AssignmentAdmission {
  /** Verify the exact link ID against current trusted SEA state for this caller. */
  readonly verify: (caller: Caller, ref: SeaAssignmentRef) => Promise<VerifiedAssignmentDelegation | undefined>;
  /** Resolve the exact link to authoritative assignment, context, run target and agent input. */
  readonly lookup: (caller: Caller, ref: SeaAssignmentRef) => Promise<ResolvedAssignment | undefined>;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Synthesize the `verified_assignment` RecordRef from a verified delegation (R1): identity and
 * revision are taken verbatim from the delegation SEA served (the Case Assignment id and the
 * binding digest), never from a client payload. A provider-supplied ref that disagrees with the
 * synthesis, or a missing/malformed digest, yields undefined — the caller refuses fail-closed.
 */
export function synthesizeVerifiedAssignment(verified: VerifiedAssignmentDelegation | undefined): VerifiedAssignmentRef | undefined {
  if (!verified || !verified.bindingDigest || !SHA256_HEX.test(verified.bindingDigest)) return undefined;
  const synthesized: VerifiedAssignmentRef = { owner: "sea-forge", kind: "case_assignment", identity: verified.assignmentId, revision: verified.bindingDigest };
  const supplied = verified.verifiedAssignment;
  if (supplied && (supplied.owner !== synthesized.owner || supplied.kind !== synthesized.kind || supplied.identity !== synthesized.identity || supplied.revision !== synthesized.revision)) return undefined;
  return synthesized;
}

export function validAssignmentRef(ref: SeaAssignmentRef): boolean {
  return !!(ref.caseId && ref.assignmentId && ref.episodeRef && ref.linkId);
}

export function assignmentBindingMatches(ref: SeaAssignmentRef, resolved: ResolvedAssignment | undefined): resolved is ResolvedAssignment {
  if (!resolved?.assignment || !resolved.caseContext) return false;
  const { assignment, caseContext } = resolved;
  return assignment.case_id === ref.caseId && assignment.assignment_id === ref.assignmentId && assignment.episode_ref === ref.episodeRef
    && caseContext.caseId === ref.caseId && caseContext.planItemId === assignment.step_id
    && (caseContext.assignmentId === undefined || caseContext.assignmentId === ref.assignmentId)
    && (caseContext.episodeRef === undefined || caseContext.episodeRef === ref.episodeRef)
    && !!resolved.agent && resolved.input !== undefined;
}

export function verifiedAssignmentMatches(ref: SeaAssignmentRef, caller: Caller, verified: VerifiedAssignmentDelegation | undefined, now: number): verified is VerifiedAssignmentDelegation {
  if (!verified) return false;
  const expiry = Date.parse(verified.expiresAt);
  return verified.linkId === ref.linkId && verified.caseId === ref.caseId && verified.assignmentId === ref.assignmentId
    && verified.episodeRef === ref.episodeRef && verified.tenant === caller.tenant
    && verified.delegate?.id === caller.actor.id && verified.delegate?.kind === caller.actor.kind
    && Number.isFinite(expiry) && expiry > now;
}
