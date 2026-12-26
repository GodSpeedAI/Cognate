// Durable run execution by deterministic replay (ADR-0011, spec §11, §12).
// Each execution re-reads the run stream, re-enters the agent from the top, and answers every
// RunContext call that already has a recorded result from the stream instead of repeating it.
import { ConcurrencyError, fingerprint, IdempotencyMismatchError, type Json, type NewEvent, StaleRunOwnerError, type StoredEvent } from "@godspeedai/cognate-events";
import type { Principal, SemanticRef } from "@godspeedai/cognate-kernel-api";
import { applyStateUpdate, type ArtifactInput, ContinuationClosedError, FrontendCapabilityError, foldState, InvocationFailedError, isTraceId, type RemoteCapabilityOffer, type RunContext, StatePatchError, type WaitSpec } from "@godspeedai/cognate-runtime-api";
import { acceptLifecycleEvent, assignmentMetadata, assignmentOf, finalizeStoppedRun, foldAssignment, settleTerminalRun, lifecycleEvent, readLifecycle } from "./assignment.ts";
import type { Core, RecallResultJson } from "./core.ts";
import { assertAuthorityClaims, EventEmissionRefused } from "./governed-operation.ts";
import { assignmentControlStream, field, foldRun, isTerminal, messageOf, meta, RESUME_HANDLER, runStateStream, runStream, readThreadState, threadStateStream, toJson } from "./fold.ts";

/** Internal control flow: the execution stops here (suspended, cancelled, or lost a write race). */
export class Halt {
  constructor(readonly result: ExecutionResult) {}
}

/** The assignment lifecycle revision moved under a terminal commit: re-read the controls and decide again. */
class LifecycleConflict extends Error {}

/** "lost": another worker took the run, so this pass stopped part-way and the run needs a later look. */
export type ExecutionResult = "done" | "retry" | "lost";

/** The fenced run-write ownership a worker holds for one execution pass
 * (docs/contracts/run-write-ownership.md). The credential fences every run-scoped append; renew
 * refreshes the lease and reports whether ownership was lost. */
export interface RunExecutionOwnership {
  readonly ownerId: string;
  readonly generation: number;
  readonly ambiguousSteps: "reexecute" | "wait";
  readonly renew: () => Promise<boolean>;
}

export async function executeOnce(core: Core, runId: string, ownership?: RunExecutionOwnership): Promise<ExecutionResult> {
  // Register before the first store await so cancellation and shutdown can reach this attempt
  // while its initial snapshot is being read.
  const controller = new AbortController();
  core.controllers.set(runId, controller);
  const stopForShutdown = () => controller.abort(new Error("runtime closed"));
  if (core.shutdownSignal.aborted) stopForShutdown();
  else core.shutdownSignal.addEventListener("abort", stopForShutdown, { once: true });
  try {
    return await executeRegistered(core, runId, controller, ownership);
  } finally {
    core.shutdownSignal.removeEventListener("abort", stopForShutdown);
    if (core.controllers.get(runId) === controller) core.controllers.delete(runId);
  }
}

async function executeRegistered(core: Core, runId: string, controller: AbortController, ownership?: RunExecutionOwnership): Promise<ExecutionResult> {
  const streamId = runStream(runId);
  const events = await core.store.readStream(streamId);
  if (controller.signal.aborted) return "done";
  const view = foldRun(runId, events);
  if (!view || isTerminal(view)) {
    // A cancel that failed after the terminal committed must not leave a continuation open for good.
    if (view && assignmentOf(events[0]) !== undefined) await settleTerminalRun(core, runId);
    return "done";
  }
  const agent = core.agents.get(view.agent);
  const started = events[0]!;
  // The principal the runtime recorded for this run, folded from its first committed event. This is the one
  // identity the agent cannot supply: `append` seals every event with it, and producer authority is decided
  // against it rather than against anything a payload or a caller claims. A first event with no usable kind
  // (recorded before the field existed, or carrying a kind this runtime does not know) never resumes as a
  // user: unknown provenance does not become human authority, so it resumes as an agent.
  const recordedKind = field<string>(meta(started), "startedByKind");
  const recordedActor: Principal = {
    id: view.startedBy,
    kind: (recordedKind === "user" || recordedKind === "agent" || recordedKind === "service" || recordedKind === "system" ? recordedKind : "agent") as Principal["kind"],
  };
  // An interrupted assignment is paused: nothing runs until `resumeAssignment` records the resume (WP-23).
  const bound = assignmentOf(started) !== undefined;
  if (bound) {
    const lifecycle = await readLifecycle(core, runId);
    const assignmentView = foldAssignment(runId, lifecycle.events, lifecycle.control);
    if (assignmentView?.status === "interrupted") return "done";
    // A budget breach is durable before its run terminal is: finish it here (a restart, another worker's pass).
    if (assignmentView?.status === "failed" && assignmentView.budgetExceeded) {
      await finalizeStoppedRun(core, runId);
      return "done";
    }
    // A legacy failed assignment (ended on the run stream, run not terminal): finish the run as failed with its recorded
    // reason without re-running the agent body, whose effects would repeat. A legacy completed one is re-run (its output
    // must be recomputed); see EGM.md for the effects that repeat.
    if (assignmentView?.status === "failed") {
      await finalizeStoppedRun(core, runId);
      return "done";
    }
  }

  let version = events.length;
  let lastEventId = events.at(-1)!.eventId;
  const recorded = new Map<string, StoredEvent[]>();
  for (const event of events) {
    const stepId = field<string>(meta(event), "stepId");
    if (stepId) recorded.set(stepId, [...(recorded.get(stepId) ?? []), event]);
  }
  const find = (stepId: string, eventType?: string) => recorded.get(stepId)?.find((e) => eventType === undefined || e.eventType === eventType);

  let halted: Halt | undefined;
  const halt = (result: ExecutionResult): never => {
    halted ??= new Halt(result);
    throw halted;
  };
  const guard = () => {
    if (halted) throw halted;
    if (controller.signal.aborted) halt("done");
  };
  /** The other half of `AgentDefinition.records`: its runs take no slot, so they may not do work in their lane. */
  const works = (what: string) => { guard(); if (agent?.records) throw new Error(`${agent.id} only records: ${what} is refused`); };

  const caseContext = field<Json>(meta(started), "caseContext") ?? undefined;
  // The approved criterion binding frozen on `run.started` (#214): like the case context, it rides
  // every event this runtime appends, and nothing an agent emits can move it.
  const admissionBinding = field<Json>(meta(started), "admissionBinding") ?? undefined;
  // The trace-id frozen on `run.started` (SEA-Forge#142 S2): stamped on every append beside
  // the binding, and carried into governed invocations as the authority `trace_id`.
  const frozenTrace = field<string>(meta(started), "traceId");
  const traceId = isTraceId(frozenTrace) ? frozenTrace : undefined;
  const lifecycleStream = assignmentControlStream(runId);
  /**
   * An interrupt or a stop committed by another call, possibly in another process, is observed here, at every
   * execution boundary, from the durable lifecycle stream; the local abort signal alone cannot reach another worker.
   */
  const durableGuard = async (): Promise<number> => {
    if (!bound) return 0;
    const lifecycle = await core.store.readStream(lifecycleStream);
    const last = lifecycle.findLast((e) => e.eventType.startsWith("assignment.") && e.eventType !== "assignment.spend");
    // A budget stop is durable before the run's own terminal is: finish the run here rather than only stopping.
    if (last?.eventType === "assignment.failed") await finalizeStoppedRun(core, runId);
    if (last && last.eventType !== "assignment.resumed") halt("done");
    // The version this guard validated: every commit it authorizes is fenced at exactly this, never at a shared variable.
    return lifecycle.length;
  };
  /**
   * The guard as a fence, for an effect about to start (a step callback, an external dispatch): read the durable
   * lifecycle, then commit a guard-only append on it at the version read. A control committed in between moves the
   * version, so the fence conflicts and the guard is taken again. It cannot stop an external call that has already
   * begun; that residual window is documented in EGM.md.
   */
  const fence = async (): Promise<void> => {
    if (!bound) return;
    for (;;) {
      const validated = await durableGuard();
      try {
        await core.store.commit({ appends: [{ streamId: lifecycleStream, expectedVersion: validated, events: [] }] });
        return;
      } catch (error) {
        if (!(error instanceof ConcurrencyError)) throw error;
      }
    }
  };

  // Appends are serialized so concurrent RunContext calls cannot race on the stream version.
  let writes: Promise<unknown> = Promise.resolve();
  // `origin` separates what the agent asked the runtime to record from what the runtime records about the run.
  // A decision applies only to agent-origin events; the default is agent, so a new internal path fails closed
  // (it is decided) unless it opts out explicitly. Runtime-owned writes — the terminal, whose refusal would
  // strand a run as active forever — are the only sites that pass "runtime".
  const append = (event: { eventType: string; payload: Json; metadata: { [key: string]: Json }; semanticRef?: SemanticRef | null; componentId?: string | null; fiberId?: string | null }, lifecycle?: { readonly expectedVersion: number; readonly eventType: string; readonly payload: Json; readonly metadata: { [key: string]: Json } }, origin: "agent" | "runtime" = "agent"): Promise<StoredEvent> => {
    const run = writes.then(async () => {
      // A progress commit is fenced on the lifecycle revision it guarded at: a control that lands in between moves it, the
      // commit conflicts and the guard is taken again.
      for (;;) {
        guard();
        // A terminal commit decides against the lifecycle revision it carries; every other write checks the durable state.
        const lifecycleLength = lifecycle ? lifecycle.expectedVersion : await durableGuard();
        guard();
        // Standing is a fact the runtime establishes, never one the caller supplies: a caller-authored value inside
        // the event's own metadata would let an agent claim authority for itself. Refused rather than overwritten, so
        // a path that tries is a defect that fails loudly.
        if (event.metadata.standing !== undefined || lifecycle?.metadata.standing !== undefined) throw new Error("event metadata may not carry `standing`: the runtime establishes it");
        if (event.metadata.admissionBinding !== undefined || lifecycle?.metadata.admissionBinding !== undefined) throw new Error("event metadata may not carry `admissionBinding`: the runtime establishes it (frozen at run start)");
        if (event.metadata.traceId !== undefined || lifecycle?.metadata.traceId !== undefined) throw new Error("event metadata may not carry `traceId`: the runtime establishes it (frozen at run start)");
        // Producer authority (SLP), decided before anything is written. Two separate questions: may this producer
        // emit at all (a refusal throws, so nothing is committed and no replay can promote it), and may what it
        // emits establish authoritative state (a refusal still records the event, as a claim). The runtime's own
        // terminal is exempt from the first because a refused terminal would leave the run active forever.
        let established = origin === "runtime";
        if (core.eventAuthority === "enforce" && origin === "agent") {
          const caller = { actor: recordedActor, tenant: view.tenant };
          const emission = core.governor.decideEmission({ caller, eventType: event.eventType, agent: view.agent });
          if (!emission.allow) throw new EventEmissionRefused(event.eventType, emission.reason);
          established = core.governor.decideEstablishment({ caller, eventType: event.eventType, agent: view.agent }).allow;
        }
        // `legacy` is an event recorded while nothing was enforced: readable, never authoritative.
        const standing = origin === "runtime" ? "enforcement" : core.eventAuthority !== "enforce" ? "legacy" : established ? "decision" : "claim";
        const envelope: NewEvent = {
          eventType: event.eventType,
          schemaVersion: 1,
          occurredAt: new Date().toISOString(),
          tenant: view.tenant,
          correlationId: view.correlationId,
          causationId: lastEventId,
          runId,
          scopeId: started.scopeId,
          payload: event.payload,
          // `standing` is spread last so the runtime's value always wins over anything the caller put in metadata.
          // A case run's context (frozen on run.started) rides every event so its observation can be built from it,
          // as does the run's approved criterion binding (#214).
          metadata: { ...(caseContext ? { ...event.metadata, caseContext } : event.metadata), ...(traceId ? { traceId } : {}), ...(admissionBinding ? { admissionBinding } : {}), standing },
          ...(event.semanticRef ? { semanticRef: event.semanticRef } : {}),
          ...(event.componentId ? { componentId: event.componentId } : {}),
          ...(event.fiberId ? { fiberId: event.fiberId } : {}),
        };
        try {
          // Pre-assign the id so hooks can derive intents that commit atomically with the event (spec §13.1).
          // streamSequence is the run-wide ordering coordinate (both streams' events so far), never restarting.
          // The paired lifecycle event is written by the same runtime decision, so it carries the same standing;
          // dropping it would leave the assignment terminal with no standing at all.
          const lifecycleEnvelope: NewEvent | undefined = lifecycle && { ...envelope, eventType: lifecycle.eventType, payload: lifecycle.payload, metadata: { ...(caseContext ? { ...lifecycle.metadata, caseContext } : lifecycle.metadata), ...(traceId ? { traceId } : {}), ...(admissionBinding ? { admissionBinding } : {}), standing } };
          const lcEvent = lifecycleEnvelope && { ...lifecycleEnvelope, eventId: crypto.randomUUID() };
          const pending = { ...envelope, eventId: crypto.randomUUID(), streamId, recordedAt: envelope.occurredAt, streamSequence: version + lifecycleLength + (lcEvent ? 2 : 1) };
          const outcome = await core.store.commit({
            appends: [
              ...(bound && !lifecycle ? [{ streamId: lifecycleStream, expectedVersion: lifecycleLength, events: [] }] : []),
              ...(lcEvent && lifecycle ? [{ streamId: lifecycleStream, expectedVersion: lifecycle.expectedVersion, events: [lcEvent] }] : []),
              {
                streamId,
                expectedVersion: version,
                events: [{ ...envelope, eventId: pending.eventId }],
                ...(ownership ? { runOwnership: { runId, ownerId: ownership.ownerId, generation: ownership.generation } } : {}),
              },
            ],
            outbox: [
              ...(lcEvent ? core.outboxFor({ ...lcEvent, streamId: lifecycleStream, recordedAt: lcEvent.occurredAt, streamSequence: version + lifecycleLength + 1 }) : []),
              ...core.outboxFor(pending),
            ],
          });
          const stored = outcome.events.find((e) => e.eventId === pending.eventId)!;
          version += 1;
          lastEventId = stored.eventId;
          return stored;
        } catch (error) {
          if (error instanceof ConcurrencyError) {
            if (error.streamId === lifecycleStream) {
              if (!lifecycle) continue;
              throw new LifecycleConflict();
            }
            halt("retry");
          }
          // Ownership was reclaimed or released: this worker is stale and must never retry the pass.
          if (error instanceof StaleRunOwnerError) halt("lost");
          throw error;
        }
      }
    });
    writes = run.catch(() => {});
    return run;
  };

  const counters = { emit: 0, invoke: 0, artifact: 0 };
  const context: RunContext = {
    runId,
    agent: view.agent,
    tenant: view.tenant,
    scopeId: started.scopeId,
    correlationId: view.correlationId,
    actor: recordedActor,
    signal: controller.signal,

    // D1: fn may itself call emit/invoke/artifact. Those calls draw ids from the shared `counters`
    // object; when a step is replayed, fn is never re-run, so the drift it originally caused must be
    // replayed onto `counters` too, or every id born after this step collides with an id already
    // recorded (and is silently dropped — see emit()). We record the net drift in the completion
    // event and, on replay, advance `counters` by it before returning the cached result.
    // Assumption: agent code drives one step/emit/invoke/artifact call at a time (spec's sequential
    // execution model) — concurrent sibling steps racing on the same shared counters can misattribute
    // drift between them and are not supported.
    async step<T extends Json>(id: string, fn: () => T | Promise<T>): Promise<T> {
      works("a step");
      guard();
      const stepId = `step:${id}`;
      const done = find(stepId);
      if (done) {
        const drift = field<{ readonly emit?: number; readonly invoke?: number; readonly artifact?: number }>(meta(done), "counters");
        if (drift) {
          counters.emit += drift.emit ?? 0;
          counters.invoke += drift.invoke ?? 0;
          counters.artifact += drift.artifact ?? 0;
        }
        return field(done.payload, "result") as T;
      }
      const before = { ...counters };
      await fence();
      const result = toJson(await fn());
      const drift = { emit: counters.emit - before.emit, invoke: counters.invoke - before.invoke, artifact: counters.artifact - before.artifact };
      await append({ eventType: "run.step.completed", payload: { result }, metadata: { stepId, counters: drift } });
      return result as T;
    },

    async emit(eventType: string, payload: Json): Promise<void> {
      guard();
      const stepId = `emit:${++counters.emit}`;
      if (find(stepId)) return;
      if (eventType.startsWith("run.") || eventType.startsWith("assignment.")) throw new Error(`emit: event type ${eventType} is reserved for the runtime`);
      if (eventType.startsWith("observation.")) throw new Error(`emit: event type ${eventType} is reserved for observation ingestion (RuntimeService.observe) — observations are never run emissions`);
      await append({ eventType, payload: toJson(payload), metadata: { stepId } });
    },

    async invoke(capability: string, input: Json, options?: { readonly version?: string; readonly authorityClaims?: Readonly<Record<string, string | number>> }): Promise<Json> {
      works("a capability");
      // Refused before anything is recorded or sent: claims leave the process only in a validated shape.
      const claims = options?.authorityClaims === undefined ? undefined : assertAuthorityClaims(options.authorityClaims);
      const stepId = `invoke:${++counters.invoke}`;
      // G1: progress events share this stepId (so a replayed invoke advances past them like any other
      // recorded event) but are a distinct event type, so the completion check must name it explicitly.
      let done = find(stepId, "run.invocation");
      if (!done) {
        // Refresh the ownership lease before any external effect: a lost lease must be discovered
        // before dispatch, not after (docs/contracts/run-write-ownership.md).
        await fence();
        if (ownership && !(await ownership.renew())) halt("lost");
        const priorProgress = (recorded.get(stepId) ?? []).filter((e) => e.eventType === "run.invocation.progress");
        // A previous owner's generation started this invocation and never recorded its outcome.
        // Under `ambiguousSteps: "wait"` the recovering owner does not re-perform the effect: it
        // records the ambiguity and waits for explicit reconciliation.
        if (ownership && ownership.ambiguousSteps === "wait") {
          // Progress without a generation was recorded before the store owned runs: an earlier owner, generation 0.
          const priorGenerations = priorProgress
            .map((e) => field<number>(meta(e), "ownerGeneration") ?? 0)
            .filter((generation) => generation < ownership.generation);
          if (priorGenerations.length > 0) {
            const priorGeneration = Math.max(...priorGenerations);
            const ambiguousStepId = `${stepId}:ambiguous`;
            if (!find(ambiguousStepId, "run.invocation.ambiguous")) {
              await append({ eventType: "run.invocation.ambiguous", payload: { capability, priorGeneration }, metadata: { stepId: ambiguousStepId, capability, priorGeneration } });
            }
            const resolution = await context.waitFor(`ambiguous:${stepId}`, {
              type: "ambiguous-invocation",
              condition: { kind: "ambiguous_invocation", capability, priorGeneration },
              payload: { capability, stepId, priorGeneration },
            });
            const reconciled = (resolution ?? null) as { readonly result?: Json; readonly failure?: { readonly kind: string; readonly message?: string } } | null;
            if (reconciled?.failure) throw new InvocationFailedError(capability, reconciled.failure);
            return reconciled?.result ?? null;
          }
        }
        // A crash between a progress call and the final run.invocation event leaves partial progress
        // recorded for this stepId with no completion; re-executing calls the handler again under a
        // fresh attempt number so consumers can discard the earlier partial attempt.
        const priorAttempts = priorProgress.map((e) => field<number>(meta(e), "attempt") ?? 0);
        const attempt = priorAttempts.length ? Math.max(...priorAttempts) + 1 : 0;
        let seq = 0;
        const progress = async (payload: Json): Promise<void> => {
          guard();
          await append({
            eventType: "run.invocation.progress",
            payload: toJson(payload),
            metadata: {
              stepId, capability, attempt, seq: seq++,
              ...(ownership ? { ownerGeneration: ownership.generation } : {}),
            },
          });
        };
        const call = (approval?: { readonly approvalId: string }) =>
          core.invoker.invoke({
            capability,
            ...(options?.version ? { version: options.version } : {}),
            input: toJson(input),
            tenant: view.tenant,
            ...(approval ? { approval } : {}),
            ...(claims ? { claims } : {}),
            ...(traceId ? { traceId } : {}),
            context: { actor: context.actor, correlationId: view.correlationId, causationId: lastEventId, runId, signal: controller.signal, progress },
          });
        // Governance escalation (migration Stage 7). The decision to wait is recorded once, so a replay of
        // this step reuses it rather than asking the authority again (which would open a second approval).
        // The wait is a durable continuation; whoever resumes it, the resume only triggers a *revalidation*
        // with the authority, which alone decides whether the call may proceed.
        const gateStep = `${stepId}:governance`;
        const recordedGate = find(gateStep, "run.governance.escalated");
        let approvalId = recordedGate ? field<string>(meta(recordedGate), "approvalId") : undefined;
        let expiresAt = recordedGate ? field<number>(meta(recordedGate), "expiresAt") : undefined;
        let outcome = approvalId ? undefined : await call();
        guard();
        if (outcome?.escalation) {
          approvalId = outcome.escalation.approvalId;
          expiresAt = outcome.escalation.expiresAt;
          await append({ eventType: "run.governance.escalated", payload: { capability, approvalId }, metadata: { stepId: gateStep, capability, approvalId, expiresAt: expiresAt ?? null } });
        }
        if (approvalId) {
          await context.waitFor(`governance:${stepId}`, {
            type: "governance-approval",
            condition: { kind: "governance_approval", approvalId },
            payload: { capability, approvalId },
            ...(typeof expiresAt === "number" ? { expiresAt } : {}),
          });
          await fence();
          outcome = await call({ approvalId });
          guard();
        }
        if (!outcome) throw new Error("invoke: no outcome");
        done = await append({
          eventType: "run.invocation",
          // Input and result live in the erasable payload (spec §32); routing facts stay in metadata.
          payload: outcome.ok ? { input: toJson(input), result: outcome.value } : { input: toJson(input), failure: outcome.failure },
          metadata: {
            stepId,
            capability,
            ...(claims ? { authorityClaims: claims } : {}),
            providerId: outcome.providerId,
            fiberId: outcome.fiberId,
            decision: outcome.decision as unknown as Json,
            ok: outcome.ok,
            failureKind: outcome.failure?.kind ?? null,
          },
          semanticRef: outcome.semanticRef,
          componentId: outcome.componentId,
          fiberId: outcome.fiberId,
        });
      }
      const m = meta(done);
      if (m.ok === true) return field(done.payload, "result");
      throw new InvocationFailedError(capability, field(done.payload, "failure") ?? { kind: field<string>(m, "failureKind") ?? "failed" });
    },

    async artifact(input: ArtifactInput): Promise<string> {
      guard();
      const n = ++counters.artifact;
      const stepId = `artifact:${n}`;
      const done = find(stepId);
      if (done) return field<string>(meta(done), "artifactId")!;
      const artifactId = `${runId}.artifact.${n}`;
      // Idempotent across a crash between the artifact commit and the run event.
      if (!(await core.store.getRecord("artifacts", artifactId))) {
        await fence();
        await core.artifacts.put({
          id: artifactId,
          name: input.name,
          mediaType: input.mediaType,
          bytes: input.bytes,
          access: { tenant: view.tenant, scopeId: started.scopeId, readers: [...(input.readers ?? [])] },
          runId,
          correlationId: view.correlationId,
          causationId: lastEventId,
          ...(input.representations ? { representations: input.representations } : {}),
        });
      }
      await append({ eventType: "run.artifact", payload: { artifactId }, metadata: { stepId, artifactId } });
      return artifactId;
    },

    async waitFor(id: string, spec: WaitSpec): Promise<Json> {
      works("waiting");
      const stepId = `wait:${id}`;
      const resumed = find(stepId, "run.resumed");
      if (resumed) return field(resumed.payload, "input");
      const closed = find(stepId, "run.wait.closed");
      if (closed) throw new ContinuationClosedError(`continuation ${id} was ${String(field(meta(closed), "status")).toLowerCase()}`);

      const continuationId = `${runId}.wait.${id}`;
      if (!find(stepId, "run.waiting")) {
        if (!(await core.continuations.get(continuationId))) {
          await fence();
          await core.continuations.open({
            id: continuationId,
            type: spec.type,
            tenant: view.tenant,
            runId,
            scopeId: started.scopeId,
            correlationId: view.correlationId,
            causationId: lastEventId,
            condition: spec.condition,
            payload: spec.payload,
            handler: RESUME_HANDLER,
            ...(spec.semanticRef ? { semanticRef: spec.semanticRef } : {}),
            ...(spec.expiresAt !== undefined ? { expiresAt: spec.expiresAt } : {}),
          });
        }
        await append({ eventType: "run.waiting", payload: { type: spec.type }, metadata: { stepId, continuationId }, semanticRef: spec.semanticRef ?? null });
      }

      const record = await core.continuations.get(continuationId);
      guard();
      switch (record?.status) {
        case "RESUMED":
          await append({ eventType: "run.resumed", payload: { input: record.resolution?.input ?? null }, metadata: { stepId, continuationId }, semanticRef: record.semanticRef });
          return record.resolution?.input ?? null;
        case "CANCELLED":
        case "EXPIRED":
        case "FAILED":
          await append({ eventType: "run.wait.closed", payload: { reason: record.resolution?.reason ?? null }, metadata: { stepId, continuationId, status: record.status }, semanticRef: record.semanticRef });
          throw new ContinuationClosedError(`continuation ${id} was ${record.status.toLowerCase()}`);
        default:
          return halt("done");
      }
    },

    async recall(id: string, query: { readonly text: string; readonly k: number }): Promise<RecallResultJson> {
      guard();
      const stepId = `recall:${id}`;
      const done = find(stepId);
      if (done) return (field(done.payload, "result") as unknown as RecallResultJson | null) ?? { status: "degraded", items: [] };
      const result = await core.recall({ text: query.text, k: query.k, actor: context.actor, tenant: view.tenant });
      await append({ eventType: "run.recall", payload: { result: result as unknown as Json }, metadata: { stepId } });
      return result;
    },

    async state(id: string): Promise<Json> {
      guard();
      const stepId = `state:${id}`;
      const done = find(stepId);
      if (done) return field(done.payload, "result") as Json;
      // Fold this run's own stream as committed so far this execution plus the separate caller-write stream
      // (spec §29.1); re-read both fresh so a caller write landed after this execution started is still seen.
      const [runEvents, stateEvents] = await Promise.all([core.store.readStream(streamId), core.store.readStream(runStateStream(runId))]);
      const result = foldState([...runEvents, ...stateEvents]);
      await append({ eventType: "run.step.completed", payload: { result }, metadata: { stepId } });
      return result;
    },

    async sharedState(id: string): Promise<Json> {
      guard();
      const caller = { tenant: view.tenant, actor: context.actor };
      const decision = await core.governor.govern({ kind: "action", caller, action: "thread.state.read", resource: view.correlationId });
      if (!decision.allow) throw new Error(`thread state read denied: ${decision.reason}`);
      return context.step(`shared-state:${id}`, async () => (await readThreadState(core.store, view.tenant, view.correlationId)).state);
    },

    async updateSharedState(id: string, update): Promise<{ readonly state: Json; readonly version: number }> {
      guard();
      const caller = { tenant: view.tenant, actor: context.actor };
      const decision = await core.governor.govern({ kind: "action", caller, action: "thread.state.update", resource: view.correlationId });
      if (!decision.allow) throw new Error(`thread state update denied: ${decision.reason}`);
      return context.step(`shared-state.update:${id}`, async () => {
        const streamId = threadStateStream(view.tenant, view.correlationId);
        for (let attempt = 0; attempt < 5; attempt++) {
          const current = await readThreadState(core.store, view.tenant, view.correlationId);
          let state: Json;
          try {
            state = applyStateUpdate(current.state, update);
          } catch (error) {
            if (error instanceof StatePatchError) throw new Error(`invalid thread state update: ${error.message}`);
            throw error;
          }
          try {
            const outcome = await core.store.commit({
              idempotency: {
                scope: `${view.tenant}:${runId}:thread.state.update`,
                key: id,
                fingerprint: fingerprint({ threadId: view.correlationId, update: toJson(update) }),
              },
              appends: [{
                streamId,
                expectedVersion: current.version,
                events: [{
                  eventType: "state.changed",
                  schemaVersion: 1,
                  occurredAt: new Date().toISOString(),
                  tenant: view.tenant,
                  correlationId: view.correlationId,
                  causationId: current.lastEventId ?? lastEventId,
                  runId,
                  scopeId: started.scopeId,
                  payload: toJson(update),
                  // This direct commit bypasses `append`, so it stamps the frozen binding and the
                  // runtime's standing itself: the write is the agent's assertion, hence `claim` —
                  // an agent never grants establishment to its own writes.
                  metadata: { scope: "thread", threadId: view.correlationId, source: "agent", actor: context.actor.id, stepId: `shared-state.update:${id}`, ...(traceId ? { traceId } : {}), ...(admissionBinding ? { admissionBinding } : {}), standing: "claim" },
                }],
                ...(ownership ? { runOwnership: { runId, ownerId: ownership.ownerId, generation: ownership.generation } } : {}),
              }],
              result: { state, version: current.version + 1 },
            });
            return outcome.result as { readonly state: Json; readonly version: number };
          } catch (error) {
            if (error instanceof ConcurrencyError) continue;
            if (error instanceof StaleRunOwnerError) halt("lost");
            if (error instanceof IdempotencyMismatchError) throw new Error(`thread state update ${id} was replayed with different input`);
            throw error;
          }
        }
        throw new Error(`too much contention updating thread state for ${view.correlationId}`);
      });
    },

    async remoteOffers(id: string): Promise<readonly RemoteCapabilityOffer[]> {
      guard();
      const stepId = `remote-offers:${id}`;
      const done = find(stepId);
      if (done) return (field(done.payload, "result") as unknown as readonly RemoteCapabilityOffer[] | null) ?? [];
      const caller = { tenant: view.tenant, actor: context.actor };
      const listed = core.remoteOffers.list(caller, view.agent);
      const allowed = await Promise.all(listed.map(async (offer) => (await core.governor.govern({ kind: "action", action: "remote.offer.invoke", caller, resource: offer.id })).allow));
      const result = listed.filter((_, index) => allowed[index]);
      await append({ eventType: "run.remote_offers", payload: { result: toJson(result as unknown as Json) }, metadata: { stepId } });
      return result;
    },

    async invokeRemoteOffer(id: string, offerId: string, input: Json, options: { readonly expiresAt?: number } = {}): Promise<Json> {
      works("a remote offer");
      const waitStep = `wait:remote:${id}`;
      // Availability is checked only before the durable selection. A replay resumes the same
      // continuation even after a browser has disconnected or its offer has expired.
      let offer: RemoteCapabilityOffer | undefined;
      if (!find(waitStep, "run.waiting")) {
        await fence();
        offer = core.remoteOffers.take({ tenant: view.tenant, actor: context.actor }, view.agent, offerId);
        if (!offer) throw new FrontendCapabilityError(`remote offer ${offerId} is unavailable`);
        const decision = await core.governor.govern({ kind: "action", caller: { tenant: view.tenant, actor: context.actor }, action: "remote.offer.invoke", resource: offer.id });
        if (!decision.allow) throw new FrontendCapabilityError(`remote offer ${offerId} denied: ${decision.reason}`);
      }
      const selected = offer;
      // On a replay this condition is ignored by waitFor because its recorded wait controls the
      // durable result; use a neutral shape solely to retain the original method contract.
      const result = (await context.waitFor(`remote:${id}`, {
        type: `remote:${selected?.contract.id ?? "selected"}`,
        condition: selected
          ? { kind: "frontend_capability", capability: selected.contract.id, offerId: selected.id, leaseId: selected.leaseId, contractVersion: selected.contract.version }
          : { kind: "frontend_capability" },
        payload: toJson(input),
        ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
      })) as { ok?: boolean; value?: Json; error?: string } | null;
      if (!result || result.ok !== true) throw new FrontendCapabilityError(`remote offer ${offerId} failed: ${result?.error ?? "no result"}`);
      return result.value ?? null;
    },
  };

  try {
    let outcome: { ok: true; value: Json } | { ok: false; error: unknown };
    if (!agent) outcome = { ok: false, error: new Error(`agent ${view.agent} is not registered`) };
    else {
      try {
        guard();
        outcome = { ok: true, value: toJson(await agent.run(field(started.payload, "input"), context)) };
      } catch (error) {
        if (error instanceof Halt) throw error;
        outcome = { ok: false, error };
      }
    }
    await writes;
    // A sentinel the agent swallowed still wins: the execution is suspended/cancelled, not finished.
    if (halted || controller.signal.aborted) return halted?.result ?? "done";
    // The terminal decision commits the run's event and the assignment's together under the lifecycle revision. A
    // control that landed since the last read moves the revision: the commit conflicts, the controls are re-read and
    // the decision is made again, so a late interrupt wins over completion and the terminal carries the final spend.
    type Finish = { readonly name: "completed" | "failed"; readonly reason: string | undefined; readonly event: { eventType: string; payload: Json; metadata: { [key: string]: Json } } };
    const finish: Finish = outcome.ok
      ? { name: "completed", reason: undefined, event: { eventType: "run.completed", payload: { output: outcome.value }, metadata: { agent: view.agent } } }
      : { name: "failed", reason: messageOf(outcome.error), event: { eventType: "run.failed", payload: { error: messageOf(outcome.error) }, metadata: { agent: view.agent } } };
    for (;;) {
      if ((halted as Halt | undefined) || controller.signal.aborted) return (halted as Halt | undefined)?.result ?? "done";
      const lifecycle = await readLifecycle(core, runId);
      const assignmentView = bound ? foldAssignment(runId, lifecycle.events, lifecycle.control) : undefined;
      if (assignmentView?.status === "interrupted") return "done"; // paused: resume re-runs the pass and replays its steps
      if (assignmentView?.status === "failed" && assignmentView.budgetExceeded) {
        await finalizeStoppedRun(core, runId);
        return "done";
      }
      // A legacy history may already hold the assignment's terminal on the run stream (the old executor committed it and
      // the run's terminal separately): only the missing run terminal is appended, consistent with it.
      // A failed re-run is never masked as success, whatever the legacy assignment says.
      let runTerminal = finish.event;
      if (assignmentView?.status === "completed" && outcome.ok) runTerminal = { eventType: "run.completed", payload: { output: outcome.value }, metadata: { agent: view.agent } };
      else if (assignmentView?.status === "completed") runTerminal = { eventType: "run.failed", payload: { error: `the assignment completed before the crash (legacy record); its re-run failed: ${outcome.ok ? "unknown" : messageOf(outcome.error)}` }, metadata: { agent: view.agent } };
      else if (assignmentView?.status === "failed") runTerminal = { eventType: "run.failed", payload: { error: assignmentView.events.at(-1)?.reason ?? messageOf(outcome.ok ? "assignment failed" : outcome.error) }, metadata: { agent: view.agent } };
      let terminal: { readonly expectedVersion: number; readonly eventType: string; readonly payload: Json; readonly metadata: { [key: string]: Json } } | undefined;
      if (assignmentView && ["started", "resumed"].includes(assignmentView.status)) {
        const payload = lifecycleEvent(assignmentView.assignment, finish.name, new Date().toISOString(), assignmentView.acceptedSpend, finish.reason);
        acceptLifecycleEvent(assignmentView, assignmentView.assignment, payload, assignmentView.linkExpiresAt);
        terminal = { expectedVersion: lifecycle.control.length, eventType: `assignment.${finish.name}`, payload: payload as unknown as Json, metadata: assignmentMetadata(finish.name) };
      }
      try {
        await append(runTerminal, terminal, "runtime");
        return "done";
      } catch (error) {
        if (error instanceof LifecycleConflict) continue;
        throw error;
      }
    }
  } catch (error) {
    if (error instanceof Halt) return error.result;
    throw error;
  }
}
