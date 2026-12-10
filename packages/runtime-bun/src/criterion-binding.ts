// The approved criterion binding (`cge.admission-binding.v1`, SEA-Forge#210 / ticket #214).
//
// This is the TS mirror of SEA-Forge's frozen shape (`evidence_chain.rs`): the binding a governed
// invocation is admitted under, carried in the authority request and echoed by an allowing decision
// as `criterion_binding`. Validation mirrors `validate_admission_binding` exactly — every defect is
// a fail-closed refusal, never a warning, and a digest without its authenticated source proves
// nothing. `principal` is the one field Cognate does not take from any caller/resolver/payload:
// `SeaForgeAuthority` stamps it from the authenticated connection (or a validated delegation)
// before the request is built, so it is optional everywhere upstream of the wire and required in
// the wire form this module validates for the builder.
import type { Caller, CaseContext } from "@godspeedai/cognate-runtime-api";
import { canonicalJson } from "./authority-decision-proof.ts";

export const ADMISSION_BINDING_VERSION = "cge.admission-binding.v1";
export const MAX_RELIES_ON = 32;

export type LinkQualification = "qualified" | "unqualified" | "stale";

/** A reference to one immutable revision of one owner's material. */
export interface RecordRef {
  readonly owner: string;
  readonly kind: string;
  readonly identity: string;
  readonly revision: string;
  readonly qualification?: LinkQualification;
}

/** The authenticated record source a digest was computed from. A digest without one proves nothing. */
export interface DigestSource {
  readonly owner: string;
  readonly kind: string;
  readonly identity: string;
  readonly revision: string;
}

/** A digest as claimed by a producer: algorithm/encoding name the computation, `source` its record. */
export interface ClaimedDigest {
  readonly algorithm: string;
  readonly encoding: string;
  readonly sha256: string;
  readonly source?: DigestSource;
}

/**
 * The admission binding, wire-named exactly as SEA-Forge freezes it. `principal` is stamped by the
 * authority from its authenticated identity; a value supplied upstream must already equal it.
 */
export interface AdmissionBinding {
  readonly version: string;
  readonly workspace: RecordRef;
  readonly task: RecordRef;
  readonly criterion: RecordRef;
  readonly approval_ref: string;
  readonly criterion_digest: ClaimedDigest;
  readonly instrument_digest: ClaimedDigest;
  readonly invocation_id: string;
  readonly attempt_id: string;
  readonly principal?: string;
  readonly governing_context: string;
  readonly verified_assignment?: RecordRef;
  readonly case_or_plan_item?: string;
  readonly relies_on?: readonly RecordRef[];
}

/**
 * The approved parts of a binding, as a trusted admitted-state resolver returns them: everything
 * about the approved revision, and nothing about this invocation. The runtime stamps
 * `invocation_id`/`attempt_id` at start and the authority stamps `principal`.
 */
export type ApprovedCriterionBinding = Omit<AdmissionBinding, "principal" | "invocation_id" | "attempt_id">;

/**
 * What a trusted admitted-state resolver is asked at run start (#214). Every field is a runtime
 * fact — the authenticated caller, the validated case context, this start's ids — never a
 * request-payload claim about the criterion. The resolver returns the approved parts from trusted
 * admitted state (host/SEA approval state), or undefined when there is none.
 */
export interface CriterionBindingRequest {
  readonly caller: Caller;
  readonly agent: string;
  readonly runId: string;
  readonly correlationId: string;
  readonly caseContext?: CaseContext;
  readonly assignmentId?: string;
}

/** Resolve the approved criterion binding for one start from trusted admitted state. Must not have side effects the runtime cannot account for. */
export type CriterionBindingResolver = (request: CriterionBindingRequest) => Promise<ApprovedCriterionBinding | undefined> | ApprovedCriterionBinding | undefined;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function checkRef(name: string, ref: unknown): string | null {
  if (!isObj(ref)) return `missing required link ${name}`;
  for (const key of ["owner", "kind", "identity", "revision"]) if (!nonEmpty(ref[key])) return `missing required link ${name}`;
  const q = ref.qualification;
  if (q !== undefined && q !== "qualified") return `${q === "stale" ? "stale" : "unqualified"} link ${name}`;
  return null;
}

function checkDigest(name: string, digest: unknown, sourceKind: string): string | null {
  if (!isObj(digest)) return `missing required link ${name}`;
  if (digest.algorithm !== "sha256" || digest.encoding !== "jcs-nfc-v1" || typeof digest.sha256 !== "string" || !SHA256_HEX.test(digest.sha256)) return `malformed digest ${name}`;
  const source = digest.source;
  if (!isObj(source)) return `digest ${name} has no authenticated source`;
  for (const key of ["owner", "kind", "identity", "revision"]) if (!nonEmpty(source[key])) return `digest ${name} has no authenticated source`;
  if (source.kind !== sourceKind) return `mismatched link ${name}`;
  return null;
}

/**
 * Validate a binding against the frozen contract, mirroring SEA-Forge. Returns the refusal reason
 * (without the `admission_binding_invalid:` prefix callers add), or null when the binding is sound.
 * `requirePrincipal` is for the wire form; upstream of the authority the principal is not yet stamped.
 */
export function validateAdmissionBinding(value: unknown, options: { readonly requirePrincipal?: boolean } = {}): string | null {
  if (!isObj(value)) return "malformed record: binding is not an object";
  if (value.version !== ADMISSION_BINDING_VERSION) return `unsupported version ${String(value.version)}, expected ${ADMISSION_BINDING_VERSION}`;
  for (const name of ["workspace", "task", "criterion"] as const) {
    const err = checkRef(name, value[name]);
    if (err) return err;
  }
  if (!nonEmpty(value.approval_ref)) return "missing required link approval_ref";
  const criterionErr = checkDigest("criterion_digest", value.criterion_digest, "approved_criterion_snapshot");
  if (criterionErr) return criterionErr;
  const instrumentErr = checkDigest("instrument_digest", value.instrument_digest, "instrument");
  if (instrumentErr) return instrumentErr;
  for (const name of ["invocation_id", "attempt_id", "governing_context"] as const) {
    if (!nonEmpty(value[name])) return `missing required link ${name}`;
  }
  if (options.requirePrincipal && !nonEmpty(value.principal)) return "missing required link principal";
  if (value.principal !== undefined && !nonEmpty(value.principal)) return "missing required link principal";
  const criterion = value.criterion as Obj;
  const source = (value.criterion_digest as Obj).source as Obj;
  if (source.owner !== criterion.owner || source.identity !== criterion.identity || source.revision !== criterion.revision) return "mismatched link criterion_digest";
  if (value.verified_assignment !== undefined) {
    const err = checkRef("verified_assignment", value.verified_assignment);
    if (err) return err;
  }
  if (value.case_or_plan_item !== undefined && typeof value.case_or_plan_item !== "string") return "missing required link case_or_plan_item";
  if (value.relies_on !== undefined) {
    if (!Array.isArray(value.relies_on)) return "malformed record: relies_on is not an array";
    if (value.relies_on.length > MAX_RELIES_ON) return `malformed record: relies_on holds ${value.relies_on.length} references; at most ${MAX_RELIES_ON} are allowed`;
    for (const ref of value.relies_on) {
      const err = checkRef("relies_on", ref);
      if (err) return err;
    }
  }
  return null;
}

function wireRef(ref: RecordRef): Obj {
  return { owner: ref.owner, kind: ref.kind, identity: ref.identity, revision: ref.revision, ...(ref.qualification !== undefined && ref.qualification !== "qualified" ? { qualification: ref.qualification } : {}) };
}
function wireDigest(digest: ClaimedDigest): Obj {
  return { algorithm: digest.algorithm, encoding: digest.encoding, sha256: digest.sha256, ...(digest.source ? { source: { owner: digest.source.owner, kind: digest.source.kind, identity: digest.source.identity, revision: digest.source.revision } } : {}) };
}

/** The canonical wire clone of a validated binding: known fields only, qualified refs unadorned. */
export function canonicalAdmissionBinding(binding: AdmissionBinding): AdmissionBinding {
  return {
    version: binding.version,
    workspace: wireRef(binding.workspace) as never,
    task: wireRef(binding.task) as never,
    criterion: wireRef(binding.criterion) as never,
    approval_ref: binding.approval_ref,
    criterion_digest: wireDigest(binding.criterion_digest) as never,
    instrument_digest: wireDigest(binding.instrument_digest) as never,
    invocation_id: binding.invocation_id,
    attempt_id: binding.attempt_id,
    ...(binding.principal !== undefined ? { principal: binding.principal } : {}),
    governing_context: binding.governing_context,
    ...(binding.verified_assignment ? { verified_assignment: wireRef(binding.verified_assignment) as never } : {}),
    ...(binding.case_or_plan_item !== undefined ? { case_or_plan_item: binding.case_or_plan_item } : {}),
    ...(binding.relies_on?.length ? { relies_on: binding.relies_on.map(wireRef) as never } : {}),
  } as AdmissionBinding;
}

/**
 * The approved fields of a binding in canonical wire form: known fields only, qualified refs
 * unadorned, an empty `relies_on` dropped, and `principal`/`invocation_id`/`attempt_id` excluded
 * (the authority stamps the principal; the runtime stamps the invocation ids). Two spellings of the
 * same approved binding — omitted `qualification` vs `"qualified"`, omitted `relies_on` vs `[]` —
 * produce one form, so a fingerprint or a comparison over it cannot split on spelling alone, while
 * any approval/revision change still changes it.
 */
export function canonicalApprovedBinding(binding: ApprovedCriterionBinding | AdmissionBinding): Obj {
  return {
    version: binding.version,
    workspace: wireRef(binding.workspace),
    task: wireRef(binding.task),
    criterion: wireRef(binding.criterion),
    approval_ref: binding.approval_ref,
    criterion_digest: wireDigest(binding.criterion_digest),
    instrument_digest: wireDigest(binding.instrument_digest),
    governing_context: binding.governing_context,
    ...(binding.verified_assignment ? { verified_assignment: wireRef(binding.verified_assignment) } : {}),
    ...(binding.case_or_plan_item !== undefined ? { case_or_plan_item: binding.case_or_plan_item } : {}),
    ...(binding.relies_on?.length ? { relies_on: binding.relies_on.map(wireRef) } : {}),
  };
}

/**
 * Whether two bindings carry the same approved fields, principal aside: the authority may stamp
 * `principal` from its authenticated identity, but it may not substitute the criterion, approval
 * or invocation an operation was resolved under. Never throws.
 */
export function approvedFieldsEqual(a: unknown, b: unknown): boolean {
  try {
    const strip = (binding: AdmissionBinding): Obj => {
      const { principal: _principal, ...rest } = canonicalAdmissionBinding(binding);
      return rest as Obj;
    };
    return canonicalJson(strip(a as AdmissionBinding)) === canonicalJson(strip(b as AdmissionBinding));
  } catch {
    return false;
  }
}

/** Deep equality over canonical bytes, so key order in an echoed binding cannot matter. Never throws. */
export function admissionBindingsEqual(a: unknown, b: unknown): boolean {
  try {
    return canonicalJson(a) === canonicalJson(b);
  } catch {
    return false;
  }
}
