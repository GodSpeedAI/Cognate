// In-process RuntimeService (ADR-0011): authorization, tenancy, and typed errors over the durable core.
import { randomUUID } from "node:crypto";
import type { ContinuationRecord, TransitionOutcome } from "@godspeedai/cognate-continuations";
import { CommitDeadlineError, ConcurrencyError, fingerprint, IdempotencyMismatchError, readProjectionSnapshot, RecordConflictError, storeHeadPosition, takeTurn, type CommitRequest, type Json, type StoredEvent } from "@godspeedai/cognate-events";
import { applyStateUpdate, AssignmentRefusedError, caseContextIssues, type Caller, spendOf, synthesizeVerifiedAssignment, traceIdFromTraceparent, validateAssignment, verifiedAssignmentMatches, type ContinuationView, foldState, invalidCursorError, type ObservationInput, type ObservationView, RLM_AGENT_ID, type RunView, type RuntimeService, ServiceError, type ServiceErrorCode, StatePatchError } from "@godspeedai/cognate-runtime-api";
import { acceptLifecycleEvent, settleTerminalRun, finalizeStoppedRun, APPEND_MAX_ATTEMPTS, appendBackoffMs, assignmentMetadata, ASSIGNMENTS, foldAssignment, lifecycleEvent, readLifecycle } from "./assignment.ts";
import type { Core } from "./core.ts";
import { buildControlEvents, controlEnvelope, decide, execute, readParent, Refusal, requestFingerprint, RLM_PROTOCOL, rlmControlStream, structuredKey, type AdmitFacts, type Attempt, type ParentState } from "./rlm-invocation.ts";
import type { ActionName, GovernedResult } from "./governed-operation.ts";
import { approvedFieldsEqual, canonicalApprovedBinding, validateAdmissionBinding, type AdmissionBinding, type ApprovedCriterionBinding, type RecordRef } from "./criterion-binding.ts";
import { currentCallContext, startContextMetadata } from "./call-context.ts";
import { assignmentControlStream, foldRun, isTerminal, observationStream, RUN_EXECUTE_TOPIC, RUN_RECORD_TOPIC, RUNS, runStateStream, runStream, readThreadState, threadStateStream, toJson } from "./fold.ts";

const PAGE = 500;

/** Records collection holding the atomic run.start epoch guard (one row per caller+idempotency key). */
const RUN_START_GUARD = "run-start-keys";

export function createService(core: Core, publicProjections: ReadonlySet<string>): {
  readonly service: RuntimeService;
  readonly startRlmChild: (parentRunId: string, invocationId: string) => Promise<RunView>;
  readonly admitAndStartRlmChild: (parentRunId: string, facts: AdmitFacts, parentCancelledNow: boolean) => Promise<{ readonly view: RunView; readonly attempt: Attempt; readonly alreadyAdmitted: boolean }>;
} {
  const { store } = core;

  const authorize = async (caller: Caller, action: ActionName, resource: string, admissionBinding?: AdmissionBinding, traceId?: string): Promise<GovernedResult> => {
    const decision = await core.governor.govern({ kind: "action", action, caller, resource, ...(admissionBinding ? { admissionBinding } : {}), ...(traceId ? { traceId } : {}) });
    if (!decision.allow) throw new ServiceError("permission_denied", decision.reason);
    return decision;
  };

  async function readRun(caller: Caller, runId: string): Promise<{ view: RunView; events: StoredEvent[] }> {
    const events = await store.readStream(runStream(runId));
    const view = foldRun(runId, events);
    if (!view || view.tenant !== caller.tenant) throw new ServiceError("not_found", `run ${runId} not found`);
    return { view, events };
  }

  async function continuationFor(caller: Caller, id: string): Promise<ContinuationRecord> {
    const record = await core.continuations.get(id);
    if (!record || record.tenant !== caller.tenant) throw new ServiceError("not_found", `continuation ${id} not found`);
    return record;
  }

  /** What the runtime-internal start of an rlm child carries: everything about the run comes from the aggregate, not the caller. */
  type RlmStart =
    | {
        readonly mode: "start-existing";
        readonly childRunId: string;
        readonly parentRunId: string;
        readonly invocationId: string;
        readonly state: ParentState;
        readonly erasuresVersion: number;
      }
    | {
        readonly mode: "admit-and-start";
        readonly childRunId: string;
        readonly parentRunId: string;
        readonly invocationId: string;
        readonly state: ParentState;
        readonly facts: AdmitFacts;
        readonly parentCancelledNow: boolean;
      };

  async function startRunCore(caller: Parameters<RuntimeService["startRun"]>[0], request: Parameters<RuntimeService["startRun"]>[1], rlmAdmission?: RlmStart): Promise<RunView> {
      // What was in progress when this start was reached, read from the runtime's own call context at
      // entry: an invocation from a run names that run and invocation; an invocation through the service
      // names the capability; outside any invocation, nothing. Recorded on the first event below.
      const startContext = startContextMetadata(currentCallContext());
      // SEA-Forge#142 (S2): the trace-id part of a valid traceparent (header-extracted over
      // Connect, or the in-process field) freezes on run.started below; malformed/absent is
      // ignored — never a failed start.
      const traceId = traceIdFromTraceparent(request.traceparent);
      if (request.assignmentRef !== undefined) throw new ServiceError("failed_precondition", "assignment references require a trusted external admission verifier");
      // WP-23: an assignment implies the case context (it fills episodeRef and assignmentId) and must agree with it.
      // Validated before authorization so the criterion binding below is resolved from the validated
      // context; the agent lookup stays after authorization, as before.
      let caseContext = request.caseContext;
      const assignment = request.assignment;
      if (assignment) {
        const checked = validateAssignment(assignment);
        if (!checked.ok) {
          const detail = checked.issues.map((i) => `${i.pointer || "/"} ${i.message}`).join("; ");
          if (checked.code) throw new AssignmentRefusedError(checked.code, detail);
          throw new ServiceError("invalid_argument", `invalid assignment: ${detail}`);
        }
        if (!caseContext) throw new ServiceError("invalid_argument", "an assignment needs caseContext: worldRef, semanticRef, role and kind are not part of the assignment");
        if (caseContext.caseId !== assignment.case_id || caseContext.planItemId !== assignment.step_id) throw new AssignmentRefusedError("ASSIGNMENT_ID_INVALID", `caseContext ${caseContext.caseId}/${caseContext.planItemId} disagrees with the assignment ${assignment.case_id}/${assignment.step_id}`);
        if (caseContext.episodeRef !== undefined && caseContext.episodeRef !== assignment.episode_ref) throw new AssignmentRefusedError("ASSIGNMENT_EPISODE_CHANGED", `caseContext names ${caseContext.episodeRef}, the assignment is bound to ${assignment.episode_ref}`);
        if (caseContext.assignmentId !== undefined && caseContext.assignmentId !== assignment.assignment_id) throw new AssignmentRefusedError("ASSIGNMENT_ID_INVALID", `caseContext carries ${caseContext.assignmentId}, the assignment is ${assignment.assignment_id}`);
        if (request.linkExpiresAt !== undefined && Number.isNaN(Date.parse(request.linkExpiresAt))) throw new ServiceError("invalid_argument", "linkExpiresAt must be a UTC timestamp");
        caseContext = { ...caseContext, episodeRef: assignment.episode_ref, assignmentId: assignment.assignment_id };
      } else if (request.linkExpiresAt !== undefined) throw new ServiceError("invalid_argument", "linkExpiresAt needs an assignment");
      if (request.assignmentLinkId !== undefined && (!assignment || !request.assignmentLinkId || !request.linkExpiresAt)) throw new ServiceError("permission_denied", "assignment admission denied");
      if (caseContext) {
        const issues = caseContextIssues(caseContext);
        if (issues.length) throw new ServiceError("invalid_argument", `invalid caseContext: ${issues.join("; ")}`);
      }
      // WP-23 runtime admission (#120, R2/R3): an assigned start (`assignmentLinkId` present) is
      // re-verified here, in the runtime composition, against SEA before any binding is frozen —
      // regardless of correlation. The ref is rebuilt from the validated assignment/caseContext and
      // the claimed link id; the verified delegation must name this caller, tenant, link and an
      // unexpired link whose expiry is exactly the claimed `linkExpiresAt`. On success the
      // `verified_assignment` RecordRef is synthesized from the served binding (R1) — never from
      // the payload — and merged into the host resolver's approved parts below. Without a
      // configured verifier the claim is unverified and the start is refused fail-closed.
      let verifiedAssignment: RecordRef | undefined;
      if (request.assignmentLinkId !== undefined && !rlmAdmission) {
        const deny = () => new ServiceError("permission_denied", "assignment admission denied");
        if (!core.seaAssignmentAdmission || !assignment || !caseContext) throw deny();
        const ref = { caseId: assignment.case_id, assignmentId: assignment.assignment_id, episodeRef: assignment.episode_ref, linkId: request.assignmentLinkId };
        let verified: Awaited<ReturnType<NonNullable<Core["seaAssignmentAdmission"]>["verify"]>>;
        try {
          verified = await core.seaAssignmentAdmission.verify(caller, ref);
        } catch {
          throw deny();
        }
        if (!verifiedAssignmentMatches(ref, caller, verified, Date.now()) || verified.expiresAt !== request.linkExpiresAt) throw deny();
        const synthesized = synthesizeVerifiedAssignment(verified);
        if (!synthesized) throw deny();
        verifiedAssignment = synthesized;
      }
      const rlmDecision = rlmAdmission
        ? decide(
            rlmAdmission.state,
            rlmAdmission.mode === "admit-and-start"
              ? { kind: "AdmitAndStart", facts: rlmAdmission.facts, parentCancelledNow: rlmAdmission.parentCancelledNow }
              : { kind: "StartChild", invocationId: rlmAdmission.invocationId },
          )
        : undefined;
      if (rlmDecision instanceof Refusal) throw rlmDecision;
      const rlmAdmissionEvents = rlmDecision?.events ?? [];
      const runId = rlmAdmission?.childRunId ?? randomUUID();
      const correlationId = request.correlationId ?? (rlmAdmission ? `rlm:${rlmAdmission.parentRunId}:${rlmAdmission.invocationId}` : randomUUID());
      // The approved criterion binding (#214) is resolved here, at start, from trusted admitted state
      // via the host resolver — never from the request payload, which can claim a case context but
      // cannot name its criterion, approval or principal. A managed start (one carrying a case
      // context) with no approved binding in admitted state is refused before any governed effect;
      // a standalone start proceeds unbound. Runtime-internal RLM child starts are admitted by the
      // parent aggregate's own facts and do not re-resolve. A retry is simply a later start: fresh
      // run/attempt ids under the same approved revision, and a changed revision arrives only with
      // the new approval the resolver reads from admitted state.
      let approvedBinding: ApprovedCriterionBinding | undefined;
      let admissionBinding: AdmissionBinding | undefined;
      if (core.criterionBindingResolver && !rlmAdmission) {
        try {
          approvedBinding = await core.criterionBindingResolver({ caller, agent: request.agent, runId, correlationId, ...(caseContext ? { caseContext } : {}), ...(caseContext?.assignmentId ? { assignmentId: caseContext.assignmentId } : {}) });
        } catch (error) {
          throw new ServiceError("unavailable", `criterion binding could not be resolved from admitted state: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!approvedBinding && caseContext) throw new ServiceError("failed_precondition", "admission_binding_missing: no approved criterion binding in admitted state for this managed start; the start is refused");
        if (approvedBinding && verifiedAssignment) {
          // Runtime-composed approved parts (#120): the host resolver supplies the criterion parts;
          // the runtime stamps `verified_assignment` from its own SEA verification. A host-supplied
          // ref that disagrees is a claim against the runtime's fact and refuses fail-closed.
          const host = approvedBinding.verified_assignment;
          if (host && (host.owner !== verifiedAssignment.owner || host.kind !== verifiedAssignment.kind || host.identity !== verifiedAssignment.identity || host.revision !== verifiedAssignment.revision)) {
            throw new ServiceError("failed_precondition", "admission_binding_mismatch: the host resolver's verified_assignment disagrees with the runtime-verified SEA binding");
          }
          approvedBinding = { ...approvedBinding, verified_assignment: verifiedAssignment };
        }
        if (approvedBinding) {
          admissionBinding = { ...approvedBinding, invocation_id: runId, attempt_id: `attempt-${runId}` };
          const defect = validateAdmissionBinding(admissionBinding);
          if (defect) throw new ServiceError("failed_precondition", `admission_binding_invalid: ${defect}`);
        }
      }
      const startDecision = await authorize(caller, "run.start", request.agent, admissionBinding, traceId);
      // Defense at the recording seam (the Governor refuses the same mismatch first): the binding
      // frozen below is the resolved one, with only the authority's stamped principal accepted.
      if (admissionBinding && startDecision.criterionBinding && !approvedFieldsEqual(admissionBinding, startDecision.criterionBinding)) {
        throw new ServiceError("failed_precondition", "admission_binding_mismatch: the authority returned a criterion binding that differs from the resolved approved binding");
      }
      const agent = core.agents.get(request.agent);
      if (!agent) throw new ServiceError("not_found", `agent ${request.agent} not found`);
      // Q50 execution-contract epoch (DECISION-LOG Round 10): bound starts — the only path whose
      // fingerprint #124 changed — commit under the epoch-v2 scope; unbound starts keep the
      // legacy scope with a byte-identical fingerprint. The cross-epoch guard is existence-only
      // on the OTHER scope under the same key: a record there is a pre-/post-epoch replay, never
      // reinterpreted and never fingerprint-compared (no dual matching). Fail closed when the
      // store cannot answer the probe rather than silently skipping the guard.
      const legacyRunStartScope = `${caller.tenant}:${caller.actor.id}:run.start`;
      const epochRunStartScope = `${caller.tenant}:${caller.actor.id}:run.start.v2`;
      // Bound for epoch (#120 R4): an approved binding OR a runtime-verified assignment commits
      // under epoch-v2; the fingerprint below carries `assignmentLinkId` and, when merged, the
      // canonical approved binding including `verified_assignment`.
      const boundForEpoch = approvedBinding !== undefined || verifiedAssignment !== undefined;
      const runStartScope = boundForEpoch ? epochRunStartScope : legacyRunStartScope;
      const otherRunStartScope = boundForEpoch ? legacyRunStartScope : epochRunStartScope;
      // Atomic cross-epoch guard (#129): the existence probe above is check-then-commit, so two
      // overlapping starts under one key (one per epoch) could both read absence and both commit.
      // The commit below therefore also CAS-writes this guard record (expectedVersion 0) in the
      // SAME transaction for every public start: the loser of the race fails the CAS, its whole
      // commit rolls back (no run, no outbox), and the catch maps it to the same typed refusal.
      // A same-scope replay never reaches the CAS — every store replays the idempotency record
      // first — so sequential behaviour and fingerprints are unchanged. RLM child starts keep
      // their structured unique keys and carry no guard record.
      const runStartGuardId = `${encodeURIComponent(caller.tenant)}/${encodeURIComponent(caller.actor.id)}/${encodeURIComponent(request.idempotencyKey)}`;
      if (!store.getIdempotency) {
        throw new ServiceError("failed_precondition", `legacy_idempotency_replay_rejected: the store does not implement getIdempotency, so the run.start epoch guard cannot be applied; refusing fail-closed across the epoch boundary (Q50)`);
      }
      const crossEpoch = await store.getIdempotency(otherRunStartScope, request.idempotencyKey);
      if (crossEpoch) {
        throw new ServiceError("failed_precondition", `legacy_idempotency_replay_rejected: idempotency key ${request.idempotencyKey} already has a ${boundForEpoch ? "pre-epoch" : "epoch-v2"} run.start record under scope ${otherRunStartScope}; bound starts commit under run.start.v2 and unbound starts under run.start, and a replay across the epoch boundary is never reinterpreted as a new execution — use a new idempotency key`);
      }
      // The run's scope: the identifier its events, memory and artifacts are scoped to, established here from the
      // caller's declaration and recorded with the run. Omitted, it is the runtime's own scope, which is exactly
      // what every caller got before this field existed — so no existing behaviour moves. An agent cannot reach
      // this: it is decided at start from the authenticated caller, and the executor stamps it on every event.
      const scopeId = request.scopeId ?? core.scopeId;
      const occurredAt = new Date().toISOString();
      const startedMetadata = {
        agent: agent.id, agentVersion: agent.version, startedBy: caller.actor.id, startedByKind: caller.actor.kind,
        // The runtime's own record that the run exists, composed here from the authenticated caller — the same class the
        // executor stamps on a runtime-origin append. Without it a projection that derives state from `run.started` (a
        // session's assignment binding) has no authority context and must refuse it, which is what the Workbench hit.
        standing: "enforcement",
        ...(startContext !== undefined ? { startContext } : {}),
        rlmParentHistory: 1,
        ...(rlmAdmission ? { rlmProtocol: RLM_PROTOCOL, rlmParentRunId: rlmAdmission.parentRunId, rlmInvocationId: rlmAdmission.invocationId } : {}),
        ...(caseContext ? { caseContext: { ...caseContext, principal: caller.actor.id } as unknown as Json } : {}),
        // The trace-id part of the start's traceparent, frozen beside caseContext for the run's
        // life (SEA-Forge#142 S2); the executor stamps it on every event it appends, beside the
        // frozen binding. Absent: no key, events byte-identical to before.
        ...(traceId ? { traceId } : {}),
        // The binding of record, frozen for the run's life: the authority's stamped/echoed form when
        // it gave one, else the composed binding. The executor stamps this same value on every event
        // it appends, so no in-run claim can move it.
        ...(admissionBinding ? { admissionBinding: (startDecision.criterionBinding ?? admissionBinding) as unknown as Json } : {}),
        // The brief is content: it goes in the erasable `run.started` payload, never metadata (see assignmentOf).
        ...(assignment ? { assignment: (({ brief: _brief, ...binding }) => binding)(assignment) as unknown as Json, ...(request.linkExpiresAt !== undefined ? { linkExpiresAt: request.linkExpiresAt } : {}), ...(request.assignmentLinkId !== undefined ? { assignmentLinkId: request.assignmentLinkId } : {}), ...(verifiedAssignment ? { verifiedAssignment: verifiedAssignment as unknown as Json } : {}) } : {}),
      };
      // Pre-assign the id so the outbox hook can derive intents that commit atomically with the event (same path as executor events).
      const startedEvent = {
        eventType: "run.started",
        schemaVersion: 1,
        occurredAt,
        tenant: caller.tenant,
        correlationId,
        causationId: null,
        runId,
        scopeId,
        payload: { input: request.input, ...(assignment ? { assignmentBrief: assignment.brief as unknown as Json } : {}) },
        metadata: startedMetadata,
      };
      const startedId = randomUUID();
      // The assignment's own sequence starts with the run: `issued` (as received) then `started`, spend all 0.
      const lifecycle = assignment
        ? (() => {
            const issued = lifecycleEvent(assignment, "issued", assignment.issued_at, spendOf(0));
            const began = lifecycleEvent(assignment, "started", occurredAt, spendOf(0));
            const afterIssued = acceptLifecycleEvent(undefined, assignment, issued);
            acceptLifecycleEvent({ runId, assignment, status: afterIssued.status!, spend: spendOf(0), acceptedSpend: spendOf(0), events: [issued] }, assignment, began);
            const ids = [randomUUID(), randomUUID()];
            return [issued, began].map((payload, i) => ({
              ...startedEvent,
              eventId: ids[i]!,
              eventType: `assignment.${payload.event}`,
              occurredAt: payload.at,
              causationId: i === 0 ? startedId : ids[0]!,
              payload: payload as unknown as Json,
              metadata: { ...(caseContext ? { caseContext: startedMetadata.caseContext } : {}), ...(traceId ? { traceId } : {}), ...(admissionBinding ? { admissionBinding: (startDecision.criterionBinding ?? admissionBinding) as unknown as Json } : {}), ...(request.assignmentLinkId !== undefined ? { assignmentLinkId: request.assignmentLinkId } : {}), ...(verifiedAssignment ? { verifiedAssignment: verifiedAssignment as unknown as Json } : {}), ...assignmentMetadata(payload.event), standing: "enforcement" },
            }));
          })()
        : [];
      try {
        const expiresAtMs = request.assignmentLinkId === undefined ? undefined : Date.parse(request.linkExpiresAt ?? "");
        const commitBefore = store.commitBefore;
        if (expiresAtMs !== undefined && (!commitBefore || !Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now())) {
          throw new ServiceError("permission_denied", "assignment admission denied");
        }
        const decision: CommitRequest = {
          idempotency: {
            scope: runStartScope,
            key: request.idempotencyKey,
            // `state` is part of the fingerprint: reusing a key with a different seed is a different request.
            fingerprint: fingerprint({ agent: request.agent, input: request.input, correlationId: request.correlationId ?? null, state: request.state ?? null, ...(request.caseContext ? { caseContext: request.caseContext as unknown as Json } : {}), ...(assignment ? { assignment: assignment as unknown as Json, linkExpiresAt: request.linkExpiresAt ?? null } : {}), ...(request.assignmentLinkId !== undefined ? { assignmentLinkId: request.assignmentLinkId } : {}), ...(approvedBinding ? { admissionBinding: canonicalApprovedBinding(approvedBinding) as unknown as Json } : {}), ...(verifiedAssignment && !approvedBinding ? { verifiedAssignment: verifiedAssignment as unknown as Json } : {}) }),
          },
          appends: [
            {
              streamId: runStream(runId),
              expectedVersion: 0,
              events: [{ ...startedEvent, eventId: startedId }, ...lifecycle],
            },
            // The transition that licenses this run (`AdmitAndStart` or `StartChild`), decided by the aggregate and committed atomically with it.
            ...(rlmAdmission && rlmAdmissionEvents.length > 0
              ? [{ streamId: rlmControlStream(rlmAdmission.parentRunId), expectedVersion: rlmAdmission.state.version, events: buildControlEvents(await controlEnvelope(store, rlmAdmission.parentRunId), rlmAdmission.parentRunId, rlmAdmissionEvents, rlmAdmission.state.lastEventId) }]
              : []),
            // When starting a pre-existing admission, guard against concurrent erasure of the source admission payload.
            ...(rlmAdmission?.mode === "start-existing" ? [{ streamId: "$erasures", expectedVersion: rlmAdmission.erasuresVersion, events: [] }] : []),
            // Caller-seeded state, committed atomically with `run.started` on the state stream so the
            // agent's first `ctx.state()` read (even before suspending) always sees it (spec §29.1).
            ...(request.state !== undefined
              ? [
                  {
                    streamId: runStateStream(runId),
                    expectedVersion: 0,
                    events: [
                      {
                        eventType: "state.changed",
                        schemaVersion: 1,
                        occurredAt,
                        tenant: caller.tenant,
                        correlationId,
                        causationId: null,
                        runId,
                        scopeId: scopeId,
                        payload: { snapshot: request.state },
                        // Seeded in the start commit by the runtime on the validated caller's behalf:
                        // enforcement standing, and the bound run's frozen binding when there is one.
                        metadata: { source: "caller", actor: caller.actor.id, ...(traceId ? { traceId } : {}), ...(admissionBinding ? { admissionBinding: (startDecision.criterionBinding ?? admissionBinding) as unknown as Json } : {}), ...(verifiedAssignment ? { verifiedAssignment: verifiedAssignment as unknown as Json } : {}), standing: "enforcement" },
                      },
                    ],
                  },
                ]
              : []),
          ],
          records: [
            ...(rlmAdmission ? [] : [{ collection: RUN_START_GUARD, id: runStartGuardId, expectedVersion: 0, value: { tenant: caller.tenant, actorId: caller.actor.id, scope: runStartScope } }]),
            { collection: RUNS, id: runId, expectedVersion: 0, value: { tenant: caller.tenant, agent: agent.id, correlationId, startedBy: caller.actor.id, scopeId } },
            // One run per assignment id (README section 11: a k already issued is ASSIGNMENT_ID_INVALID); a resume
            // uses resumeAssignment on the run, it does not start another one.
            ...(assignment ? [{ collection: ASSIGNMENTS, id: `${encodeURIComponent(caller.tenant)}/${assignment.assignment_id}`, expectedVersion: 0, value: { runId } }] : []),
          ],
          outbox: [
            { id: `${RUN_EXECUTE_TOPIC}:${runId}`, topic: agent.records ? RUN_RECORD_TOPIC : RUN_EXECUTE_TOPIC, payload: { runId } },
            ...core.outboxFor({ ...startedEvent, eventId: startedId, streamId: runStream(runId), recordedAt: occurredAt, streamSequence: 1 }),
            ...lifecycle.flatMap((event, i) => core.outboxFor({ ...event, streamId: runStream(runId), recordedAt: event.occurredAt, streamSequence: i + 2 })),
          ],
          result: { runId },
        };
        const outcome = expiresAtMs === undefined
          ? await store.commit(decision)
          : await commitBefore!.call(store, decision, expiresAtMs);
        core.kick();
        return (await readRun(caller, (outcome.result as { runId: string }).runId)).view;
      } catch (error) {
        if (error instanceof IdempotencyMismatchError) throw new ServiceError("already_exists", `idempotency key ${request.idempotencyKey} was used for a different request`);
        if (rlmAdmission && error instanceof ConcurrencyError) {
          if (error.streamId === "$erasures") throw new ServiceError("failed_precondition", "rlm-request-erased: the admitted request was erased while starting");
          throw new ServiceError("failed_precondition", `agent.rlm start lost a compare-and-set: the control stream changed while it was starting (${error.message})`);
        }
        if (error instanceof CommitDeadlineError) throw new ServiceError("permission_denied", "assignment admission denied");
        if (error instanceof RecordConflictError && error.collection === RUN_START_GUARD && error.id === runStartGuardId) throw new ServiceError("failed_precondition", `legacy_idempotency_replay_rejected: idempotency key ${request.idempotencyKey} was concurrently claimed by a ${boundForEpoch ? "pre-epoch" : "epoch-v2"} run.start under scope ${otherRunStartScope}; bound starts commit under run.start.v2 and unbound starts under run.start, and a replay across the epoch boundary is never reinterpreted as a new execution — use a new idempotency key`);
        if (assignment && error instanceof RecordConflictError) throw new AssignmentRefusedError("ASSIGNMENT_ID_INVALID", `${assignment.assignment_id} was already issued to a run; resume it, or take a new k`);
        throw error;
      }
  }

  /** The runtime-internal start of an admitted rlm child: the aggregate decides, the caller supplies nothing about the run. */
  async function startRlmChild(parentRunId: string, invocationId: string): Promise<RunView> {
    for (let tries = 0; tries < 6; tries++) {
      const state = await readParent(store, parentRunId);
      const a = state.attempts.get(invocationId);
      if (!a || a.legacy) throw new ServiceError("failed_precondition", `agent.rlm child not started: invocation ${invocationId} is not an admitted protocol-2 attempt`);
      const envelope = await controlEnvelope(store, parentRunId);
      const caller = { actor: { id: a.principalId, kind: a.principalKind as "user" | "agent" | "system" }, tenant: envelope.tenant };
      if (a.phase !== "admitted") return (await readRun(caller, a.childRunId)).view;
      const erasuresVersion = await store.streamVersion("$erasures");
      const admitted = await store.getEvent(a.admissionEventId);
      const request = admitted && !admitted.erasure ? ((admitted.payload as { request?: Json } | null)?.request ?? null) : null;
      if (request === null || requestFingerprint(request) !== a.requestFingerprint) throw new ServiceError("failed_precondition", "rlm-request-erased: the admitted request is no longer available; the attempt stays unresolved until it is cancelled");
      const caseContext = (request as { caseContext?: Parameters<RuntimeService["startRun"]>[1]["caseContext"] }).caseContext;
      try {
        return await startRunCore(caller, { agent: RLM_AGENT_ID, input: request, idempotencyKey: structuredKey("rlm.start", parentRunId, invocationId, String(a.attempt), a.childRunId), correlationId: `rlm:${parentRunId}:${invocationId}`, ...(caseContext ? { caseContext } : {}) }, { mode: "start-existing", childRunId: a.childRunId, parentRunId, invocationId, state, erasuresVersion });
      } catch (error) {
        if (error instanceof Refusal) throw new ServiceError("failed_precondition", `agent.rlm child not started: ${error.reason}`);
        if (error instanceof ServiceError && /lost a compare-and-set/.test(error.message)) continue; // a lost compare-and-set: decide again on the fresh state
        throw error;
      }
    }
    throw new ServiceError("unavailable", `too much contention starting the child of ${invocationId}`);
  }

  /** Atomic admission + child binding + run.started + execute outbox in one transaction (H5). */
  async function admitAndStartRlmChild(parentRunId: string, facts: AdmitFacts, parentCancelledNow: boolean): Promise<{ readonly view: RunView; readonly attempt: Attempt; readonly alreadyAdmitted: boolean }> {
    for (let tries = 0; tries < 6; tries++) {
      const state = await readParent(store, parentRunId);
      const decision = decide(state, { kind: "AdmitAndStart", facts, parentCancelledNow });
      if (decision instanceof Refusal) throw decision;
      const envelope = await controlEnvelope(store, parentRunId);
      if (decision.events.length === 0) {
        const held = decision.attempt!;
        const caller = { actor: { id: held.principalId, kind: held.principalKind as "user" | "agent" | "system" }, tenant: envelope.tenant };
        return { view: (await readRun(caller, held.childRunId)).view, attempt: held, alreadyAdmitted: true };
      }
      if (decision.attempt) {
        // Pre-existing phase === "admitted" attempt: start it with source-erasure fencing.
        const view = await startRlmChild(parentRunId, facts.invocationId);
        const after = await readParent(store, parentRunId);
        return { view, attempt: after.attempts.get(facts.invocationId)!, alreadyAdmitted: true };
      }
      const caller = { actor: { id: facts.principalId, kind: facts.principalKind as "user" | "agent" | "system" }, tenant: envelope.tenant };
      const caseContext = (facts.request as { caseContext?: Parameters<RuntimeService["startRun"]>[1]["caseContext"] }).caseContext;
      try {
        const view = await startRunCore(
          caller,
          { agent: RLM_AGENT_ID, input: facts.request, idempotencyKey: structuredKey("rlm.start", parentRunId, facts.invocationId, String(facts.attempt), facts.childRunId), correlationId: `rlm:${parentRunId}:${facts.invocationId}`, ...(caseContext ? { caseContext } : {}) },
          { mode: "admit-and-start", childRunId: facts.childRunId, parentRunId, invocationId: facts.invocationId, state, facts, parentCancelledNow },
        );
        const after = await readParent(store, parentRunId);
        return { view, attempt: after.attempts.get(facts.invocationId)!, alreadyAdmitted: false };
      } catch (error) {
        if (error instanceof ServiceError && /lost a compare-and-set/.test(error.message)) continue;
        throw error;
      }
    }
    throw new ServiceError("unavailable", `too much contention starting the child of ${facts.invocationId}`);
  }

  const service: RuntimeService = {
    async startRun(caller, request) {
      // The public route never starts an rlm child, whoever asks and whatever the input: an admitted child is started only by
      // the runtime, from the admission (`startRlmChild`), with the admitted principal, context, correlation id and request.
      if (request.agent === RLM_AGENT_ID) throw new ServiceError("permission_denied", "agent.rlm is started only by the runtime for an admitted invocation");
      return startRunCore(caller, request);
    },

    async getRun(caller, request) {
      return (await readRun(caller, request.runId)).view;
    },

    async cancelRun(caller, request) {
      await authorize(caller, "run.cancel", request.runId);
      // A generic cancel of an admitted rlm child is the owning invocation's cancel. The caller must be able to see the run first (a
      // run of another tenant is not_found and nothing is written); the request then commits on the owning parent's control stream IN
      // THE SAME transaction as `run.cancelled` and its idempotency record, so a reused key cannot cancel another child's provider.
      await readRun(caller, request.runId);
      const first = (await store.readStream(runStream(request.runId)))[0];
      const route = first && (first.metadata as { rlmProtocol?: unknown } | null | undefined)?.rlmProtocol === RLM_PROTOCOL ? /^rlm:([^:]+):(.*)$/.exec(first.correlationId) : null;
      const ownerCancel = async (): Promise<{ streamId: string; expectedVersion: number; events: ReturnType<typeof buildControlEvents> } | undefined> => {
        if (!route) return undefined;
        const ps = await readParent(store, route[1]!);
        if (ps.attempts.get(route[2]!)?.childRunId !== request.runId) throw new ServiceError("failed_precondition", "RLM child has no matching owner");
        const d = decide(ps, { kind: "RequestCancel", invocationId: route[2]!, reason: request.reason });
        if (d instanceof Refusal) throw new ServiceError("failed_precondition", d.reason);
        return { streamId: rlmControlStream(route[1]!), expectedVersion: ps.version, events: buildControlEvents(await controlEnvelope(store, route[1]!), route[1]!, d.events, ps.lastEventId) };
      };
      // Bounded retries with the same jittered backoff as the assignment controls (DEBT-033); a cancel that cannot commit
      // is refused, never reported as done, and leaves the run (and its executing pass) untouched.
      let committed = false;
      for (let attempt = 0; attempt < APPEND_MAX_ATTEMPTS; attempt++) {
        await readRun(caller, request.runId);
        const { events, control } = await readLifecycle(core, request.runId);
        const view = foldRun(request.runId, events)!;
        // Already ended (possibly by the executor or a breach, or after losing a race here): abort the stale pass and report.
        if (isTerminal(view)) {
          // The run is over, so there is no run.cancelled to commit with; a provider that may still be live is still asked to stop.
          if (route) await execute(store, route[1]!, (state) => (state.attempts.get(route[2]!)?.childRunId === request.runId ? { kind: "RequestCancel", invocationId: route[2]!, reason: request.reason } : new Refusal("unknown", "not an admitted child"))).catch(() => undefined);
          core.controllers.get(request.runId)?.abort(new Error("run ended"));
          await settleTerminalRun(core, request.runId);
          return view;
        }
        // The assignment already failed without the run (a budget stop not yet finalized, or a legacy failed crash state):
        // the run finishes as failed with the recorded reason; the cancel is a no-op on an already-failed outcome. A legacy
        // completed assignment is cancellable like any run (only run.cancelled is written, the assignment state stands).
        const ended = foldAssignment(request.runId, events, control);
        if (ended && ended.status === "failed") {
          // Finish the run as the recorded failure; abort the local pass only once that is durable, so a finalization that
          // cannot commit (it throws unavailable) leaves the pass running and the cancel retryable.
          await finalizeStoppedRun(core, request.runId);
          core.controllers.get(request.runId)?.abort(new Error("assignment ended"));
          return (await readRun(caller, request.runId)).view;
        }
        // A legacy crash state (the assignment ended on the run stream, the run did not) is cancellable like any run: the
        // commit below writes only `run.cancelled` (there is no assignment event left to write), so the recorded
        // assignment state stands and a re-run that parks or hangs can still be ended. Nothing here writes run.completed.
        const caseContext = (events[0]!.metadata as { [key: string]: Json } | null | undefined)?.caseContext;
        const admissionBinding = (events[0]!.metadata as { [key: string]: Json } | null | undefined)?.admissionBinding;
        const frozenTraceId = (events[0]!.metadata as { [key: string]: Json } | null | undefined)?.traceId;
        const cancelledId = randomUUID();
        const assignmentView = foldAssignment(request.runId, events, control);
        const cancelledAssignment = assignmentView && !["completed", "failed", "cancelled"].includes(assignmentView.status)
          ? (() => {
              const payload = lifecycleEvent(assignmentView.assignment, "cancelled", new Date().toISOString(), assignmentView.acceptedSpend, request.reason);
              acceptLifecycleEvent(assignmentView, assignmentView.assignment, payload, assignmentView.linkExpiresAt);
              return { eventType: "assignment.cancelled", schemaVersion: 1, occurredAt: payload.at, tenant: view.tenant, correlationId: view.correlationId, causationId: events.at(-1)!.eventId, runId: request.runId, scopeId: events[0]!.scopeId, payload: payload as unknown as Json, metadata: { ...(caseContext ? { caseContext } : {}), ...(frozenTraceId ? { traceId: frozenTraceId } : {}), ...(admissionBinding ? { admissionBinding } : {}), ...assignmentMetadata("cancelled", { by: caller.actor.id }), standing: "enforcement" }, eventId: randomUUID() };
            })()
          : undefined;
        const cancelledEvent = {
          eventType: "run.cancelled",
          schemaVersion: 1,
          occurredAt: new Date().toISOString(),
          tenant: view.tenant,
          correlationId: view.correlationId,
          causationId: events.at(-1)!.eventId,
          runId: request.runId,
          scopeId: events[0]!.scopeId,
          payload: { reason: request.reason },
          metadata: { cancelledBy: caller.actor.id, ...(caseContext ? { caseContext } : {}), ...(frozenTraceId ? { traceId: frozenTraceId } : {}), ...(admissionBinding ? { admissionBinding } : {}), standing: "enforcement" },
        };
        // The parent's cancellation is a command of the RLM aggregate: it ALWAYS appends (so the control version advances even on an empty
        // stream and a stale admission's compare-and-set fails) and requests the cancel of every attempt that is not released, in the same
        // commit as `run.cancelled`; any worker then delivers the provider cancels from state.
        const rlmState = await readParent(store, request.runId);
        const rlmDecision = decide(rlmState, { kind: "CancelParent", reason: request.reason });
        const rlmCancel = rlmDecision instanceof Refusal ? [] : buildControlEvents({ tenant: view.tenant, correlationId: view.correlationId, scopeId: events[0]!.scopeId, cause: events[0]!.eventId }, request.runId, rlmDecision.events, rlmState.lastEventId);
        const owner = await ownerCancel();
        try {
          await store.commit({
            idempotency: { scope: `${caller.tenant}:${caller.actor.id}:run.cancel`, key: request.idempotencyKey, fingerprint: fingerprint({ runId: request.runId, reason: request.reason }) },
            // The assignment's terminal event commits with the run's, guarded by the lifecycle revision: a control that
            // won the race is seen on the next attempt, and a control can never land after this.
            appends: [
              { streamId: rlmControlStream(request.runId), expectedVersion: rlmState.version, events: rlmCancel },
              ...(owner ? [owner] : []),
              ...(cancelledAssignment ? [{ streamId: assignmentControlStream(request.runId), expectedVersion: control.length, events: [cancelledAssignment] }] : []),
              {
                streamId: runStream(request.runId),
                expectedVersion: events.length,
                events: [{ ...cancelledEvent, eventId: cancelledId }],
              },
            ],
            outbox: [
              // Observation ordering coordinate: run-wide (both streams' events so far plus this commit's).
              ...(cancelledAssignment ? core.outboxFor({ ...cancelledAssignment, streamId: assignmentControlStream(request.runId), recordedAt: cancelledAssignment.occurredAt, streamSequence: events.length + control.length + 1 }) : []),
              ...core.outboxFor({ ...cancelledEvent, eventId: cancelledId, streamId: runStream(request.runId), recordedAt: cancelledEvent.occurredAt, streamSequence: events.length + control.length + (cancelledAssignment ? 2 : 1) }),
            ],
            result: { runId: request.runId },
          });
        } catch (error) {
          if (error instanceof ConcurrencyError) {
            if (attempt < APPEND_MAX_ATTEMPTS - 1) await Bun.sleep(appendBackoffMs(attempt));
            continue;
          }
          if (error instanceof IdempotencyMismatchError) throw new ServiceError("already_exists", `idempotency key ${request.idempotencyKey} was used for a different request`);
          throw error;
        }
        committed = true;
        break;
      }
      if (!committed) throw new ServiceError("unavailable", `too much contention cancelling run ${request.runId}`);
      core.controllers.get(request.runId)?.abort(new Error("run cancelled"));
      for (const c of await core.continuations.list({ runId: request.runId, status: "OPEN" })) {
        await core.continuations.cancel(c.id, { actor: caller.actor, idempotencyKey: `run.cancel:${request.idempotencyKey}:${c.id}`, reason: request.reason });
      }
      return (await readRun(caller, request.runId)).view;
    },

    events(caller, request) {
      return eventStream(core, caller, request);
    },

    headPosition() {
      return storeHeadPosition(store);
    },

    async listContinuations(caller, request) {
      const records = await core.continuations.list({ tenant: caller.tenant, ...(request.runId ? { runId: request.runId } : {}), ...(request.status ? { status: request.status } : {}) });
      return records.map(continuationView);
    },

    async resolveContinuation(caller, request) {
      const record = await continuationFor(caller, request.continuationId);
      await authorize(caller, request.action === "resume" ? "continuation.resume" : "continuation.cancel", request.continuationId);
      const action = { actor: caller.actor, idempotencyKey: request.idempotencyKey, ...(request.expectedVersion !== undefined ? { expectedVersion: request.expectedVersion } : {}) };
      const outcome: TransitionOutcome =
        request.action === "resume"
          ? await core.continuations.resume(record.id, { ...action, input: request.input ?? null })
          : await core.continuations.cancel(record.id, { ...action, reason: request.reason ?? "cancelled" });
      switch (outcome.kind) {
        case "transitioned":
        case "duplicate":
        case "already_terminal":
          // A cancelled wait fails the run with ContinuationClosedError on re-entry; a resume is delivered via the outbox.
          if (outcome.kind === "transitioned" && request.action === "cancel") void core.execute(record.runId).catch(() => {});
          core.kick();
          return { outcome: outcome.kind, continuation: continuationView(outcome.record) };
        case "denied":
          throw new ServiceError("permission_denied", outcome.reason);
        case "version_mismatch":
          throw new ServiceError("failed_precondition", `continuation ${record.id} is at version ${outcome.record.version}`);
        case "not_found":
          throw new ServiceError("not_found", `continuation ${record.id} not found`);
      }
    },

    async invoke(caller, request) {
      const traceId = traceIdFromTraceparent(request.traceparent);
      const outcome = await core.invoker.invoke({
        capability: request.capability,
        input: request.input,
        tenant: caller.tenant,
        ...(traceId ? { traceId } : {}),
        context: {
          actor: caller.actor,
          correlationId: request.correlationId ?? randomUUID(),
          ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
          ...(request.deadline !== undefined ? { deadline: request.deadline } : {}),
        },
      });
      if (outcome.ok) return outcome.value;
      const kind = outcome.failure!.kind;
      const codes: Record<string, ServiceErrorCode> = { denied: "permission_denied", unavailable: "unavailable", deadline_exceeded: "deadline_exceeded", cancelled: "unavailable", failed: "failed_precondition" };
      throw new ServiceError(codes[kind] ?? "failed_precondition", `invocation of ${request.capability} failed: ${JSON.stringify(outcome.failure)}`);
    },

    async getArtifact(caller, request) {
      const result = await core.artifacts.get(request.artifactId, caller.actor, caller.tenant, request.representation);
      switch (result.kind) {
        case "ok":
          return { id: result.record.id, name: result.record.name, mediaType: result.record.mediaType, contentHash: result.record.contentHash, bytes: result.bytes };
        case "lost":
          throw new ServiceError("unavailable", `artifact ${request.artifactId} bytes are missing`);
        default:
          // Denied and tombstoned artifacts are indistinguishable from absent ones to the caller (spec §32).
          throw new ServiceError("not_found", `artifact ${request.artifactId} not found`);
      }
    },

    async readProjection(caller, request) {
      if (!publicProjections.has(request.name)) throw new ServiceError("not_found", `projection ${request.name} not found`);
      // Public projections are tenant-partitioned by key prefix `<tenant>/` (spec §32); an empty
      // partition is [] so the caller cannot tell whether other tenants have data. The checkpoint is
      // read consistently with the rows (never ahead of them) so a client can tell whether its view
      // covers the events it has observed (DEBT-021).
      const prefix = `${caller.tenant}/`;
      const snapshot = await readProjectionSnapshot(store, request.name);
      return {
        rows: snapshot.rows.filter((e) => e.key.startsWith(prefix)).map((e) => ({ key: e.key.slice(prefix.length), value: e.value })),
        checkpoint: snapshot.checkpoint ?? null,
      };
    },

    async listRuns(caller, request) {
      const where: { [field: string]: string } = { tenant: caller.tenant };
      if (request.correlationId !== undefined) where.correlationId = request.correlationId;
      if (request.agent !== undefined) where.agent = request.agent;
      const records = await store.listRecords(RUNS, where);
      // Ordered by each run's `run.started` store position (the store-wide commit order, spec §10) — exact
      // and contention-free, unlike a counter bumped on every startRun. One indexed stream read per matched
      // run (not an event-log scan): `readStream(..., { limit: 1 })` reads only the first event.
      const withPosition = await Promise.all(
        records.map(async (record) => {
          const [started] = await store.readStream(runStream(record.id), { limit: 1 });
          return { runId: record.id, position: started?.position ?? 0 };
        }),
      );
      withPosition.sort((a, b) => a.position - b.position);
      const views: RunView[] = [];
      for (const { runId } of withPosition) views.push((await readRun(caller, runId)).view);
      return views;
    },

    async updateState(caller, request) {
      await authorize(caller, "run.state.update", request.runId);
      const stateStreamId = runStateStream(request.runId);
      for (let attempt = 0; attempt < 5; attempt++) {
        const stateEvents = await store.readStream(stateStreamId);
        // Read last, with nothing awaited before the commit: the run cannot end in between on an embedded store.
        const { view, events } = await readRun(caller, request.runId);
        if (isTerminal(view)) throw new ServiceError("failed_precondition", `run ${request.runId} is terminal`);
        const currentVersion = stateEvents.length;
        if (request.expectedVersion !== undefined && request.expectedVersion !== currentVersion) {
          throw new ServiceError("failed_precondition", `run ${request.runId} state is at version ${currentVersion}`);
        }
        const currentState = foldState([...events, ...stateEvents]);
        const runBinding = (events[0]!.metadata as { [key: string]: Json } | null | undefined)?.admissionBinding;
        const runTraceId = (events[0]!.metadata as { [key: string]: Json } | null | undefined)?.traceId;
        let nextState: Json;
        try {
          nextState = applyStateUpdate(currentState, request.update);
        } catch (error) {
          if (error instanceof StatePatchError) throw new ServiceError("invalid_argument", error.message);
          throw error;
        }
        try {
          const outcome = await store.commit({
            idempotency: {
              scope: `${caller.tenant}:${caller.actor.id}:run.state.update`,
              key: request.idempotencyKey,
              fingerprint: fingerprint({ runId: request.runId, update: toJson(request.update), expectedVersion: request.expectedVersion ?? null }),
            },
            appends: [
              {
                streamId: stateStreamId,
                expectedVersion: currentVersion,
                events: [
                  {
                    eventType: "state.changed",
                    schemaVersion: 1,
                    occurredAt: new Date().toISOString(),
                    tenant: view.tenant,
                    correlationId: view.correlationId,
                    causationId: stateEvents.at(-1)?.eventId ?? events.at(-1)!.eventId,
                    runId: request.runId,
                    scopeId: events[0]!.scopeId,
                    payload: toJson(request.update),
                    // A service commit on behalf of the validated caller, on the bound run:
                    // enforcement standing and the run's frozen binding when it has one.
                    metadata: { source: "caller", actor: caller.actor.id, ...(runTraceId ? { traceId: runTraceId } : {}), ...(runBinding ? { admissionBinding: runBinding } : {}), standing: "enforcement" },
                  },
                ],
              },
            ],
            result: { state: nextState, version: currentVersion + 1 },
          });
          return outcome.result as { state: Json; version: number };
        } catch (error) {
          if (error instanceof ConcurrencyError) continue;
          if (error instanceof IdempotencyMismatchError) throw new ServiceError("already_exists", `idempotency key ${request.idempotencyKey} was used for a different request`);
          throw error;
        }
      }
      throw new ServiceError("unavailable", `too much contention updating state for run ${request.runId}`);
    },

    async readSharedState(caller, request) {
      await authorize(caller, "thread.state.read", request.threadId);
      const { state, version } = await readThreadState(store, caller.tenant, request.threadId);
      return { state, version };
    },

    async updateSharedState(caller, request) {
      await authorize(caller, "thread.state.update", request.threadId);
      const streamId = threadStateStream(caller.tenant, request.threadId);
      for (let attempt = 0; attempt < 5; attempt++) {
        const current = await readThreadState(store, caller.tenant, request.threadId);
        const currentVersion = current.version;
        let state: Json;
        try {
          state = applyStateUpdate(current.state, request.update);
        } catch (error) {
          if (error instanceof StatePatchError) throw new ServiceError("invalid_argument", error.message);
          throw error;
        }
        try {
          const outcome = await store.commit({
            idempotency: {
              scope: `${caller.tenant}:${caller.actor.id}:thread.state.update`,
              key: request.idempotencyKey,
              fingerprint: fingerprint({ threadId: request.threadId, update: toJson(request.update), expectedVersion: request.expectedVersion ?? null }),
            },
            appends: [{
              streamId,
              // Let the store check idempotency before the CAS. A duplicate request must return its
              // recorded result even if a later write has advanced the stream since the first call.
              expectedVersion: request.expectedVersion ?? currentVersion,
              events: [{
                eventType: "state.changed",
                schemaVersion: 1,
                occurredAt: new Date().toISOString(),
                tenant: caller.tenant,
                correlationId: request.threadId,
                causationId: current.lastEventId,
                runId: null,
                scopeId: core.scopeId,
                payload: toJson(request.update),
                // A service commit on behalf of the validated caller: enforcement standing.
                // Thread-scoped (no run), so no run binding attaches here.
                metadata: { scope: "thread", threadId: request.threadId, source: "caller", actor: caller.actor.id, standing: "enforcement" },
              }],
            }],
            result: { state, version: currentVersion + 1 },
          });
          return outcome.result as { state: Json; version: number };
        } catch (error) {
          if (error instanceof ConcurrencyError) {
            if (request.expectedVersion !== undefined && request.expectedVersion !== currentVersion) {
              throw new ServiceError("failed_precondition", `thread ${request.threadId} state is at version ${currentVersion}`);
            }
            continue;
          }
          if (error instanceof IdempotencyMismatchError) throw new ServiceError("already_exists", `idempotency key ${request.idempotencyKey} was used for a different request`);
          throw error;
        }
      }
      throw new ServiceError("unavailable", `too much contention updating state for thread ${request.threadId}`);
    },

    async observe(caller: Caller, request: ObservationInput): Promise<ObservationView> {
      const worldId = request.subject.worldId;
      const resource = request.subject.resource;
      await authorize(caller, "observation.record", `${worldId ?? "-"}:${resource}`);
      const streamId = observationStream(caller.tenant, worldId, resource);
      // Observation identity is stable for the idempotency scope+key: a replay returns the same id and the
      // recorded result (no second event). No clock/randomness enters the id, so replay is deterministic.
      const idemScope = `${caller.tenant}:${caller.actor.id}:observation.record`;
      const observationId = `obs_${fingerprint({ scope: idemScope, key: request.idempotencyKey })}`;
      const attribution = {
        kind: request.attribution?.kind ?? ("unattributed" as const),
        confidence: request.attribution?.confidence ?? ("observed" as const),
      };
      const correlationId = request.attribution?.correlationId ?? observationId;
      // Causation is cited ONLY when attribution kind is "caused"; otherwise it stays null (unknown, never invented).
      const causationId = request.attribution?.kind === "caused" ? (request.attribution.causationEventId ?? null) : null;
      const recordedAt = new Date().toISOString();
      const view: ObservationView = {
        observationId,
        eventId: observationId,
        kind: request.kind,
        subject: request.subject,
        observedAt: request.observedAt,
        recordedAt,
        attribution: { ...attribution, correlationId, causationEventId: causationId },
      };
      for (let attempt = 0; attempt < 5; attempt++) {
        const events = await store.readStream(streamId);
        const currentVersion = events.length;
        try {
          const outcome = await store.commit({
            idempotency: {
              scope: idemScope,
              key: request.idempotencyKey,
              fingerprint: fingerprint(toJson({ kind: request.kind, subject: request.subject, facts: request.facts, attribution: request.attribution ?? null, observedAt: request.observedAt })),
            },
            appends: [{
              streamId,
              expectedVersion: currentVersion,
              events: [{
                eventType: "observation.recorded",
                schemaVersion: 1,
                occurredAt: request.observedAt,
                tenant: caller.tenant,
                correlationId,
                causationId,
                runId: null,
                scopeId: core.scopeId,
                eventId: observationId,
                payload: toJson({ kind: request.kind, subject: request.subject, facts: request.facts, evidence: request.evidence ?? null, attribution }),
                metadata: {
                  // Q51: observational telemetry at its owning boundary (authorize above) —
                  // a Cognate runner applies it, an authoritative-establishment wrapper refuses it.
                  standing: "observation",
                  source: "observation",
                  observer: request.source.observer,
                  provider: request.source.provider ?? null,
                  method: request.source.method ?? null,
                  worldId: worldId ?? null,
                  recordedBy: caller.actor.id,
                  attribution: attribution.kind,
                  confidence: attribution.confidence,
                },
              }],
            }],
            result: toJson(view),
          });
          return outcome.result as unknown as ObservationView;
        } catch (error) {
          if (error instanceof ConcurrencyError) {
            if (attempt >= 4) break;
            continue; // contention on this subject's stream: re-read and retry
          }
          if (error instanceof IdempotencyMismatchError) throw new ServiceError("already_exists", `idempotency key ${request.idempotencyKey} was used for a different request`);
          throw error;
        }
      }
      throw new ServiceError("unavailable", `too much contention recording observations for ${worldId ?? "-"}:${resource}`);
    },

    async publishRemoteOffer(caller, request) {
      await authorize(caller, "remote.offer.publish", `${request.agent}:${request.contract.id}`);
      if (!core.agents.has(request.agent)) throw new ServiceError("not_found", `agent ${request.agent} not found`);
      try {
        return core.remoteOffers.publish(caller, core.scopeId, request);
      } catch (error) {
        throw new ServiceError("invalid_argument", error instanceof Error ? error.message : "invalid remote offer");
      }
    },

    async listRemoteOffers(caller, request) {
      await authorize(caller, "remote.offer.list", request.agent);
      if (!core.agents.has(request.agent)) throw new ServiceError("not_found", `agent ${request.agent} not found`);
      const offers = core.remoteOffers.list(caller, request.agent);
      const allowed = await Promise.all(offers.map(async (offer) => (await core.governor.govern({ kind: "action", action: "remote.offer.invoke", caller, resource: offer.id })).allow));
      return offers.filter((_, index) => allowed[index]);
    },

    async revokeRemoteOffer(caller, request) {
      await authorize(caller, "remote.offer.revoke", request.offerId);
      // Hide cross-tenant or foreign-owner offers exactly like other service reads.
      if (!core.remoteOffers.revoke(caller, request.offerId)) throw new ServiceError("not_found", `remote offer ${request.offerId} not found`);
    },
  };
  return { service, startRlmChild, admitAndStartRlmChild };
}

function continuationView(record: ContinuationRecord): ContinuationView {
  return { id: record.id, runId: record.runId, type: record.type, status: record.status, condition: record.condition, payload: record.payload, version: record.version, expiresAt: record.expiresAt };
}

/** Catch up from `afterPosition`, then (when following) switch to live commits without gaps or duplicates. */
async function* eventStream(core: Core, caller: Caller, request: { readonly afterPosition?: number; readonly runId?: string; readonly correlationId?: string; readonly signal?: AbortSignal; readonly follow?: boolean; readonly requestId?: string }): AsyncGenerator<StoredEvent> {
  const visible = (e: StoredEvent) =>
    e.tenant === caller.tenant &&
    (request.runId === undefined || e.runId === request.runId) &&
    (request.correlationId === undefined || e.correlationId === request.correlationId);
  const signal = request.signal;
  let position = request.afterPosition ?? 0;

  // Terminal cursor check at stream open only (SEA-Forge#153 R3): a malformed cursor, or one
  // beyond the store head, can never be satisfied by waiting, so it fails once here instead of
  // blocking under follow. Bounded to open — no head query on follow wakes.
  if (!Number.isInteger(position) || position < 0) {
    throw invalidCursorError(`afterPosition ${position} is not a non-negative integer cursor`);
  }
  if (position > 0) {
    const head = await storeHeadPosition(core.store);
    if (position > head) throw invalidCursorError(`afterPosition ${position} is beyond head ${head}`);
  }

  // Subscribe before catching up so nothing committed in between is missed; dedupe by position.
  const buffer: StoredEvent[] = [];
  let wake: (() => void) | undefined;
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  const unsubscribe = request.follow ? core.store.onCommitted((events) => (buffer.push(...events), notify())) : () => {};
  signal?.addEventListener("abort", notify, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) return;
      const page = await core.store.readAll({ afterPosition: position, limit: PAGE, ...(request.runId === undefined ? {} : { runId: request.runId }), ...(request.correlationId === undefined ? {} : { correlationId: request.correlationId }) });
      for (const event of page) {
        position = event.position;
        await takeTurn(); // a long history does not hold up the other requests while it is sent
        if (visible(event)) yield event;
        if (signal?.aborted) return;
      }
      if (page.length < PAGE) break;
    }
    if (!request.follow) return;
    for (;;) {
      if (signal?.aborted) return;
      if (buffer.length === 0) {
        await new Promise<void>((resolve) => (wake = resolve));
        continue;
      }
      const next = buffer.shift()!;
      if (next.position <= position) continue;
      position = next.position;
      if (visible(next)) yield next;
    }
  } finally {
    unsubscribe();
    signal?.removeEventListener("abort", notify);
  }
}
