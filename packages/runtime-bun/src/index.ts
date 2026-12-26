import type { CognitiveIndex, Embedder, IndexDocument } from "@godspeedai/cognate-cognitive-api";
import type { DurableStore, Json, NewEvent, OutboxIntent, StoredEvent } from "@godspeedai/cognate-events";
import type { Component, Kernel, Policy, Principal } from "@godspeedai/cognate-kernel-api";
import type { Projection } from "@godspeedai/cognate-projections";
import type { AgentDefinition, AssignmentAdmission, AssignmentService, Caller, RuntimeService, RunView } from "@godspeedai/cognate-runtime-api";
import type { GovernanceOptions } from "./governed-operation.ts";
import type { CriterionBindingResolver } from "./criterion-binding.ts";
import { startRuntime } from "./runtime.ts";

export { canonicalJson, hashCanonical, pinLedgerTrust, verifyAuthorityDecision, verifyReceiptProof, type DecisionVerification, type LedgerTrust, type PinResult } from "./authority-decision-proof.ts";
export { LIST_RESPONSE_LIMIT, SeaForgeAuthority, exchange, buildAuthorityRequest, buildSettleReceiptRelayRequest, buildTransitionRequest, mintSettleReceiptRequestId, interpretDecision, interpretPreview, interpretSettlement, parseApprovalStanding, type ApprovalListResult, type ApprovalResolution, type ApprovalStanding, type AuthorityFailure, type AuthorityPreview, type AuthorityPreviewOutcome, type AuthorityRequestEnvelope, type AuthorityRequestProfileExtension, type CarriedWork, type ClosureResult, type ReceiptResult, type EvidenceReceipt, type RecordedTransition, type SeaForgeActor, type SeaForgeAuthorityOptions, type SeaForgeDelegation, type SettlementReceipt, type WorldTransitionRequest, type CriterionCheckResult, type CriterionDecisionOutcome, type CriterionDecisionRefusalReport, type CriterionDecisionReport, type CriterionDecisionResult, type CriterionEvidenceChain, type ComparisonEvidenceChain, type ComparisonExclusion, type ComparisonExclusionReason, type ComparisonInputs, type ComparisonOutcome, type ComparisonRuleDecision, type ComparisonSettlementRefusalReport, type ComparisonSettlementReport, type ComparisonSettlementResult, type ExperimentDeclaration, type ExperimentRule, type HumanJudgment, type PairedResult, type RegressionTask } from "./sea-forge-authority.ts";
export { assignmentBudgetRemaining, type BudgetRemaining } from "./assignment.ts";
export { ENV_ACTOR, ENV_MODE, ENV_SOCKET, ENV_WORLD, governanceFromEnv } from "./governance-env.ts";
export { createRlmAgent, createRlmComponent, createRlmRegistry, revokeRlmGrant, RlmRefusedError } from "./rlm.ts";
export type { RlmComponentOptions, RlmProviderAvailability, RlmProviderRegistration, RlmRegistry } from "./rlm.ts";
export { EventEmissionRefused, Governor, MAX_AUTHORITY_CLAIMS, MAX_AUTHORITY_CLAIM_LENGTH, assertAuthorityClaims, isSystemRead, isWorldRef, parseTimeoutSeconds, timeoutSecsEnforcer, validateGovernance } from "./governed-operation.ts";
export type { ApprovalReference, AuthorityClaims, AuthorityReference, ApprovalState, CapabilityHooks, ConstraintEnforcer, GovernanceEscalation, Disposition, GovernanceAuthority, GovernanceConstraint, GovernanceDecision, GovernanceMode, GovernanceOptions, GovernedOperation, GovernedResult } from "./governed-operation.ts";
export { ADMISSION_BINDING_VERSION, MAX_RELIES_ON, admissionBindingsEqual, approvedFieldsEqual, canonicalAdmissionBinding, canonicalApprovedBinding, validateAdmissionBinding } from "./criterion-binding.ts";
export type { AdmissionBinding, ApprovedCriterionBinding, ClaimedDigest, CriterionBindingRequest, CriterionBindingResolver, DigestSource, LinkQualification, RecordRef } from "./criterion-binding.ts";

export interface ActionPolicy {
  /** Authorize run and continuation actions (start, cancel, resume, read artifacts). Default: deny (spec §32). */
  authorize(request: { readonly caller: Caller; readonly action: "run.start" | "run.cancel" | "continuation.resume" | "continuation.cancel" | "run.state.update" | "thread.state.read" | "thread.state.update" | "observation.record" | "remote.offer.publish" | "remote.offer.list" | "remote.offer.revoke" | "remote.offer.invoke" | "assignment.interrupt" | "assignment.resume" | "assignment.spend" | "event.emit" | "event.establish"; readonly resource: string;
    /** The agent that appended, for an emission decision: a fact the caller cannot hold about itself. */
    readonly agent?: string;
  }): { readonly allow: boolean; readonly reason: string; /** The installed policy's own digest, when it carries one; recorded with the enforcement fact at startup. */ readonly policyDigest?: string };
}

export interface CognitionOptions {
  readonly index: CognitiveIndex;
  readonly embedder: Embedder;
  /** Extract documents to index from committed events; defaults to indexing completed runs. */
  readonly extract?: (event: StoredEvent) => readonly IndexDocument[];
  /**
   * Whether the index survives restart with its data. When false (memory, RuVector adapter), the runtime
   * rebuilds the cognitive projection on start so the checkpoint never claims entries the index lost.
   */
  readonly persistent: boolean;
}

/** A run event about to be committed. */
export type PendingEvent = NewEvent & { readonly eventId: string; readonly streamId: string; readonly recordedAt: string; /** The stream sequence this event will take on commit. */ readonly streamSequence: number };

/** Outbox topic whose items represent RealityTrace observations; `inspect` reports their observation ids. */
export const OBSERVATION_OUTBOX_TOPIC = "observation.deliver";

/** Where the runtime's authoritative state lives (spec §13). SQLite stays the zero-dependency default;
 * PostgreSQL removes the single-writer limit (multi-process runtimes share one database). */
export type RuntimeStoreConfig =
  /** SQLite database file path, or `":memory:"` for an in-memory SQLite database. */
  | string
  | { readonly store: DurableStore }
  | { readonly sqlite: { readonly path: string } }
  | { readonly postgres: { readonly url: string; readonly schema?: string } }
  | { readonly postgresPg0: { readonly name?: string; readonly schema?: string; readonly bin?: string } };

export interface RuntimeOptions {
  /** Where durable state lives: a SQLite path (default form), an explicit store, a PostgreSQL
   * connection (`postgres`), or a pg0-managed local instance (`postgresPg0` starts it if needed). */
  readonly store: RuntimeStoreConfig;
  /** Kernel invocation policy for capabilities (default-deny if omitted). */
  readonly policy: Policy;
  readonly actions: ActionPolicy;
  /**
   * Producer authority over events (SLP). Absent: no decision is made and an existing consumer is unchanged.
   * `enforce`: every run append is decided by the action policy before it is committed, and a refusal leaves
   * nothing in the store. A host that requires the authoritative mode sets this and refuses to run without it.
   */
  readonly eventAuthority?: "enforce";
  /** Governance of every consequential operation. Default `{ mode: "off" }` (local policy only) until Stage 6 wires SEA-Forge. */
  readonly governance?: GovernanceOptions;
  /**
   * Trusted admitted-state resolver for approved criterion bindings (#214, `cge.admission-binding.v1`).
   * At a service start the runtime asks it — with the authenticated caller and the validated case
   * context, never with payload claims — for the approved revision this run starts under. A returned
   * binding is stamped with this start's invocation/attempt ids, carried on the `run.start` authority
   * request, and frozen on `run.started`. A managed start (one carrying a `caseContext`) for which it
   * returns nothing is refused; a standalone start proceeds unbound, exactly as before. Absent: no
   * binding is resolved and starts behave as they always have. Resolving verified Case Assignment
   * admission (wp23) is the host resolver's input, not a second mechanism here.
   */
  readonly criterionBindingResolver?: CriterionBindingResolver;
  /**
   * Trusted SEA assignment admission for assigned starts (#120, WP-23). When a start carries
   * `assignmentLinkId`, the runtime re-verifies the exact link against SEA (`assignment_binding_get`,
   * via this port) before the criterion binding is frozen, and synthesizes `verified_assignment`
   * from the served binding (identity = Case Assignment id, revision = `binding_digest`) — never
   * from the request payload. The synthesized ref is merged into the host resolver's approved
   * parts (a host-supplied `verified_assignment` that disagrees is refused). A start carrying
   * `assignmentLinkId` without this port configured is refused fail-closed. With no
   * `criterionBindingResolver`, a verified assignment alone admits the start (standalone posture)
   * and freezes `verifiedAssignment` on `run.started` outside any admission binding.
   */
  readonly seaAssignmentAdmission?: AssignmentAdmission;
  readonly agents: readonly AgentDefinition[];
  /** Capability-providing components mounted in the root scope. */
  readonly components?: readonly Component[];
  readonly cognition?: CognitionOptions;
  /** Projections kept current by the runtime; `public` ones are readable through the service. */
  readonly projections?: readonly { readonly projection: Projection; readonly public: boolean }[];
  /**
   * Extra outbox intents committed atomically with each run event (spec §13.1), e.g. RealityTrace observation
   * intents. Receives the event before commit: `eventId` is pre-assigned; `recordedAt` is provisional (= occurredAt).
   */
  readonly outboxFor?: (event: PendingEvent) => readonly OutboxIntent[];
  /** Test seam: the pause and jitter source for assignment control append retries (default `Bun.sleep`, `Math.random`). */
  readonly assignmentPacing?: { readonly sleep?: (ms: number) => Promise<unknown>; readonly random?: () => number };
  /**
   * Background loop safety-net interval (ms) for run execution, resume delivery, outbox retries and
   * continuation expiry. Store commits wake the loop immediately; this interval only covers missed
   * notifications and future-dated retries. Default 250 ms.
   */
  readonly tickMs?: number;
  /** Explicit single-process execution admission; defaults to serial compatibility. */
  readonly execution?: {
    readonly maxConcurrentRuns?: number;
    /** The agents that may use the recording lane, by id. An agent that says `records: true` and is not named here, or is
     * named here and does not say it, is refused at startup: the lane is the host's to give, never an agent's to take. */
    readonly recorders?: readonly string[];
    /** Required above capacity one. Returning [] explicitly declares independent eligibility.
     * This trusted, side-effect-free policy may asynchronously resolve canonical resource identities
     * from authoritative application metadata. Its signal is aborted when the run is cancelled or the runtime closes.
     * Runs sharing a key serialize in this process; this is not distributed ownership or OS isolation. */
    readonly resourceKeys?: (run: RunView, signal?: AbortSignal) => readonly string[] | Promise<readonly string[]>;
    /** Fenced run-write ownership tuning (docs/contracts/run-write-ownership.md). Claims happen
     * automatically whenever the store implements the extension; the memory store stays legacy. */
    readonly runOwnership?: {
      /** Readable name for this worker's claims. Each runtime instance adds its own random suffix, so
       * two runtimes with one name never share ownership. Defaults to "worker". */
      readonly ownerId?: string;
      /** Lease duration in milliseconds; default 30_000. Expiry is reclaim eligibility, not
       * ownership loss — a matching generation stays writable until someone reclaims. */
      readonly leaseMs?: number;
      /** What a recovering owner does with a previous generation's started-but-unrecorded
       * invocation: "reexecute" (historical behavior, default) or "wait" — record an ambiguity
       * and require explicit reconciliation before the external effect may repeat. */
      readonly ambiguousSteps?: "reexecute" | "wait";
    };
  };
  readonly system?: Principal;
}

export interface CausalChain {
  readonly correlationId: string;
  readonly runs: readonly string[];
  readonly events: readonly { readonly eventId: string; readonly eventType: string; readonly causationId: string | null; readonly componentId?: string; readonly fiberId?: string; readonly semanticRef?: Json }[];
  readonly invocations: readonly { readonly capability: string; readonly providerId: string; readonly fiberId: string; readonly decision: Json }[];
  readonly artifacts: readonly string[];
  readonly observations: readonly string[];
}

export interface Runtime {
  readonly service: RuntimeService;
  /**
   * Producer authority over events, as this runtime actually enforces it. `enforce` means every agent-origin
   * append was decided by the action policy before it was committed. A host that requires the authoritative mode
   * reads this and refuses to run unless it is `enforce`: the option being available is not the guarantee.
   */
  readonly eventAuthority: "enforce" | "off";
  /** Lifecycle of the assignment a run was opened from (WP-23): interrupt, resume, spend. */
  readonly assignments: AssignmentService;
  readonly kernel: Kernel;
  readonly store: DurableStore;
  /** Runtime-internal: starts the child of an invocation the RLM aggregate admitted. Not part of the public service; there is no public start of agent.rlm. */
  readonly startRlmChild: (parentRunId: string, invocationId: string) => Promise<RunView>;
  /** Runtime-internal: atomically admits an RLM invocation, binds its child, and commits `run.started` and its execute outbox. */
  readonly admitAndStartRlmChild: (parentRunId: string, facts: import("./rlm-invocation.ts").AdmitFacts, parentCancelledNow: boolean) => Promise<{ readonly view: RunView; readonly attempt: import("./rlm-invocation.ts").Attempt; readonly alreadyAdmitted: boolean }>;
  /** Reconstruct machine-readable causal identity for a correlation id (spec §33, §40.M). */
  inspect(correlationId: string): Promise<CausalChain>;
  /** Clear the cognitive index and rebuild it from authoritative events (spec §3.5). */
  rebuildCognition(): Promise<void>;
  /** Erase an event payload under retention/privacy policy; derived views and the cognitive index drop it (spec §32). */
  erase(eventId: string, reason: string, actor: Principal): Promise<void>;
  /**
   * One pass over runs waiting on a governance approval: ask the authority where each approval stands, resume
   * the approved ones and cancel the rejected or expired ones. A resume only triggers revalidation; the
   * authority decides again when the run retries. Returns how many waits it acted on.
   */
  pollApprovals(): Promise<number>;
  /** Wait until background work queued so far has been processed (tests and graceful shutdown). */
  idle(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

export function createRuntime(options: RuntimeOptions): Promise<Runtime> {
  return startRuntime(options);
}

export type { Json };
