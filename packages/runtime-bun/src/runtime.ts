// Composition root: store, kernel, continuations, artifacts, projections, cognition, and the background loop.
import { randomUUID } from "node:crypto";
import { ArtifactService } from "@godspeedai/cognate-artifacts";
import { ContinuationService } from "@godspeedai/cognate-continuations";
import { type DrainReport, type DurableStore, type Json, NotFoundError, RecordConflictError, OutboxDispatcher, RunOwnershipHeldError } from "@godspeedai/cognate-events";
import { createCordisKernel } from "@godspeedai/cognate-kernel-cordis";
import type { Principal } from "@godspeedai/cognate-kernel-api";
import type { RunView } from "@godspeedai/cognate-runtime-api";
import { ProjectionRunner } from "@godspeedai/cognate-projections";
import { openPostgresStore, resolvePg0Url } from "@godspeedai/cognate-store-postgres";
import { openSqliteStore } from "@godspeedai/cognate-store-sqlite";
import { COGNITION_PROJECTION, cognitionProjection, recallFor } from "./cognition.ts";
import { withoutCallContext } from "./call-context.ts";
import type { Core } from "./core.ts";
import { executeOnce, type ExecutionResult, type RunExecutionOwnership } from "./executor.ts";
import { ExecutionSlots } from "./execution-slots.ts";
import { foldRun, isTerminal, RESUME_HANDLER, RUN_EXECUTE_TOPIC, RUN_RECORD_TOPIC, RUNS, runTopic, runStream } from "./fold.ts";
import type { Runtime, RuntimeOptions } from "./index.ts";
import { inspectCorrelation } from "./inspect.ts";
import { Governor } from "./governed-operation.ts";
import { Invoker } from "./invoker.ts";
import { assignmentOf, createAssignmentService, settleTerminalRun } from "./assignment.ts";
import { createService } from "./service.ts";
import { RemoteOfferRegistry } from "./remote-offers.ts";

const DELIVERY = { baseMs: 50, maxMs: 5_000, maxAttempts: 10 };
/** Recordings under way at once. They are short, and most only wait for one another. */
const RECORDINGS = 16;
const TOPICS = [RUN_EXECUTE_TOPIC, RUN_RECORD_TOPIC, "continuation.resume"];
/** The one runtime-owned record that enforcement is active (written at startup under required enforcement). */
const ENFORCEMENT_COLLECTION = "runtime-enforcement";
const ENFORCEMENT_ID = "active";

export async function startRuntime(options: RuntimeOptions): Promise<Runtime> {
  const capacity=options.execution?.maxConcurrentRuns ?? 1;
  if(!Number.isInteger(capacity) || capacity<1 || capacity>64)throw new Error("execution.maxConcurrentRuns must be an integer between 1 and 64");
  // The recording lane is outside the limit on runs, so the host says who is in it, and both sides have to agree.
  const recorders = new Set(options.execution?.recorders ?? []), scribes = new Set(options.agents.filter((a) => a.records).map((a) => a.id));
  for (const id of scribes) if (!recorders.has(id)) throw new Error(`${id} says it only records, but this host has not given it the recording lane (execution.recorders)`);
  for (const id of recorders) if (!scribes.has(id)) throw new Error(`${id} is named in execution.recorders, but there is no such agent that only records`);
  if(capacity>1 && typeof options.execution?.resourceKeys!=="function")throw new Error("Concurrent execution requires an explicit execution.resourceKeys eligibility policy");
  if(capacity>1 && typeof options.store!=="string" && "store" in options.store){
    const injected=options.store.store;
    if(typeof injected.claimOutboxLeased!=="function" || typeof injected.renewOutboxLease!=="function" || typeof injected.settleOutboxLease!=="function"){
      throw new Error("Concurrent execution requires a store with complete fenced outbox lease support");
    }
  }
  // Holding an ambiguous step needs an owner per pass: a store without one would repeat the effect without saying so.
  if(options.execution?.runOwnership?.ambiguousSteps==="wait" && typeof options.store!=="string" && "store" in options.store && !options.store.store.claimRunOwnership){
    throw new Error('ambiguousSteps: "wait" requires a store with fenced run-write ownership');
  }
  const slots=new ExecutionSlots(capacity);
  // Fenced run-write ownership worker identity (docs/contracts/run-write-ownership.md). Unique per
  // runtime instance, so a restart, or a second runtime given the same name, never shares a generation.
  const ownerId=`${options.execution?.runOwnership?.ownerId ?? "worker"}-${crypto.randomUUID()}`;
  const leaseMs=options.execution?.runOwnership?.leaseMs ?? 30_000;
  // Recovery can enqueue many runs at once. Bound authoritative eligibility lookups with the
  // same primitive/capacity so metadata resolution cannot fan out without limit.
  const eligibilitySlots = new ExecutionSlots(capacity);
  // A record never waits for a working agent's lookup. Its own are bounded too: one that ignores
  // cancellation keeps its place until it settles.
  const recordEligibilitySlots = new ExecutionSlots(RECORDINGS);
  // Run and resume topics share one pre-claim budget. ExecutionSlots separately enforces
  // run-local/resource exclusion for every execution path.
  // Whoever is turned away is called again when a place is given back: a place may be held only to look at an empty topic,
  // and then no commit and no settled work would wake the loop.
  let admittedDeliveries = 0;
  let turnedAway = false;
  const deliveryAdmission = { tryAcquire(): (() => void) | undefined {
    if (admittedDeliveries >= capacity) {
      turnedAway = true;
      return undefined;
    }
    admittedDeliveries++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      admittedDeliveries--;
      if (!turnedAway) return;
      turnedAway = false;
      kick();
    };
  } };
  const system: Principal = options.system ?? { id: "system", kind: "system" };
  const governor = new Governor(options.actions, options.policy, options.governance ?? { mode: "off" });
  // Startup admission (SLP): a host that requires enforcement gets no runtime at all unless the installed
  // policy answers both event questions. Probed before the store opens, so a refusal has no side effects.
  // Without the option nothing is asked and no fact is recorded: an existing consumer is unchanged.
  const enforcementProbe = options.eventAuthority === "enforce" ? governor.probeEventPolicy() : undefined;
  // The runtime closes only stores it opened itself; an injected store is owned by its creator.
  // (The PostgreSQL store's close() ends its pool and LISTEN connection, so one call covers both.)
  const config = options.store;
  const ownsStore = typeof config === "string" || !("store" in config);
  let store: DurableStore;
  if (typeof config === "string") {
    store = openSqliteStore({ path: config });
  } else if ("store" in config) {
    store = config.store;
  } else if ("sqlite" in config) {
    store = openSqliteStore({ path: config.sqlite.path });
  } else if ("postgres" in config) {
    store = (await openPostgresStore({ url: config.postgres.url, schema: config.postgres.schema })).store;
  } else {
    const url = await resolvePg0Url(config.postgresPg0);
    store = (await openPostgresStore({ url, schema: config.postgresPg0.schema })).store;
  }
  const invoker = new Invoker(governor);
  // Commit listeners never inherit the invocation that caused their commit: the store calls listeners
  // synchronously inside the committing call, which may be a provider handler running under a call
  // context. Wrap every listener registered from now on so it runs with that context left behind; a
  // run a listener starts is therefore not attributed to the causing invocation. Restored on close.
  const committed = store.onCommitted.bind(store);
  store.onCommitted = (listener) => committed((events) => withoutCallContext(() => listener(events)));
  const restoreCommittedListeners = (): void => {
    store.onCommitted = committed;
  };
  // The kernel is single-tenant by contract; the invoker supplies each call's tenant to the policy.
  const kernel = await createCordisKernel({ tenant: "runtime", principal: system, policy: invoker.policy });
  await invoker.attach(kernel, options.components ?? []);

  // The continuation layer decides on the host's policy too, with the record's type as the resource: the
  // service door asks about the continuation id, and the layer asks about the kind of wait being transitioned.
  // Internal transitions (expiry, blocking) carry no actor decision and are unaffected.
  const continuations = new ContinuationService(store, {
    policy: {
      authorize: ({ actor, action, continuation }) =>
        governor.continuationDecision({ actor, action, tenant: continuation.tenant, type: continuation.type }),
    },
    delivery: DELIVERY,
    deliveryConcurrency: capacity,
    deliveryAdmission: { tryAcquire: () => {
      const release = deliveryAdmission.tryAcquire();
      // The next pass looks at resumes again, first. Turning away the runs does not ask for that, so the two cannot go on in turns.
      if (!release) resumeDirty = true;
      return release;
    } },
  });

  let closed = false;
  const shutdown = new AbortController();
  const executionControllers = new Map<string, AbortController>();
  const acquireExecutionSlot = async (runId: string, view: RunView): Promise<(() => void) | undefined> => {
    const resolveKeys = options.execution?.resourceKeys, records = core.agents.get(view.agent)?.records === true;
    const controller = new AbortController();
    const signal = controller.signal;
    executionControllers.set(runId, controller);
    const abortForShutdown = () => controller.abort(new Error("runtime closed"));
    if (shutdown.signal.aborted) abortForShutdown();
    else shutdown.signal.addEventListener("abort", abortForShutdown, { once: true });
    let onAbort!: () => void;
    const aborted = new Promise<{ readonly kind: "aborted" }>((resolve) => {
      onAbort = () => resolve({ kind: "aborted" });
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    let releaseEligibility: (() => void) | undefined;
    try {
      const current = foldRun(runId, await store.readStream(runStream(runId)));
      if (closed || signal.aborted || !current || isTerminal(current)) return undefined;
      let keys: readonly string[] = [];
      if (resolveKeys) {
        // A cancelled waiter may still be in this semaphore queue. Attach a release handler now so
        // its eventual permit is returned even when the abort race lets execute() stop waiting.
        const acquisition = (records ? recordEligibilitySlots : eligibilitySlots).acquire([]).then((release) => {
          if (closed || signal.aborted) { release(); return undefined; }
          releaseEligibility = release;
          return release;
        });
        const admitted = await Promise.race([acquisition, aborted]);
        if (!admitted || closed || signal.aborted) return undefined;
        // A callback that ignores cancellation may settle later, but its eventual rejection remains
        // observed by this handler after the abort race has returned.
        const lookup = Promise.resolve().then(async () => {
          if (closed || signal.aborted) return { kind: "aborted" as const };
          try { return { kind: "keys" as const, keys: await resolveKeys(view, signal) }; }
          catch (error) { return { kind: "error" as const, error }; }
        });
        const result = await Promise.race([lookup, aborted]);
        if (result.kind === "aborted") {
          // Cancellation releases the caller immediately, but an uncancellable policy callback
          // still occupies a real lookup slot until it settles. The outcome union observes late
          // rejection, and the queued release preserves the configured concurrency bound.
          const release = releaseEligibility;
          releaseEligibility = undefined;
          void lookup.then(() => release?.());
          return undefined;
        }
        if (result.kind === "error") throw result.error;
        if (!Array.isArray(result.keys)) throw new Error("execution.resourceKeys must resolve to an array");
        keys = result.keys;
      }
      // Keep the run controller registered until both policy and execution-slot admission finish.
      // If cancellation wins while queued, a later grant is immediately returned by this handler.
      const acquisition = slots.acquire(keys, records).then((release) => {
        if (closed || signal.aborted) { release(); return undefined; }
        return release;
      });
      return await Promise.race([acquisition, aborted.then(() => undefined)]);
    } finally {
      signal.removeEventListener("abort", onAbort);
      shutdown.signal.removeEventListener("abort", abortForShutdown);
      releaseEligibility?.();
      if (executionControllers.get(runId) === controller) executionControllers.delete(runId);
    }
  };
  const chains = new Map<string, Promise<void>>();
  const pending = new Set<string>();
  // A runtime epoch gives recovery attempts fresh durable intent IDs after prior intents have
  // already been delivered. Existing pending run.execute intents retain their persisted backoff.
  const recoveryEpoch = randomUUID();
  let recoverySequence = 0;
  const recoveryReconciliationIntervalMs = 250;
  // Safety-net interval: wake-ups normally come from commit notifications, so this only bounds latency
  // for missed notifications and for outbox retries whose availableAt lies in the future.
  const safetyNetMs = options.tickMs ?? 250;
  let nextRecoveryReconciliationAt = 0;
  const recoveryOutboxByRun = new Map<string, string>();
  const deliveries = new Set<Promise<void>>();
  const trackDelivery=(job:Promise<unknown>):void=>{
    const tracked=job.then(()=>{},()=>{}).finally(()=>deliveries.delete(tracked));
    deliveries.add(tracked);
  };
  /** One pass over a run, under its ownership when the store has any. */
  const executeOwned = async (runId: string): Promise<ExecutionResult> => {
    let ownership: RunExecutionOwnership | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    if (store.claimRunOwnership) {
      // Fenced run-write ownership (docs/contracts/run-write-ownership.md): claim before
      // executing. A held lease means another live worker is executing this run — back off;
      // its completion, suspension or death releases the run for a later pass to reclaim.
      const claim = () => store.claimRunOwnership!({ runId, ownerId, now: Date.now(), leaseMs });
      try {
        const { generation } = await claim();
        const extend = () => store.renewRunOwnership!({ runId, ownerId, generation, now: Date.now(), leaseMs });
        // One step can outlast the lease many times over; keep it while the pass is alive.
        heartbeat = setInterval(() => { void Promise.resolve(extend()).catch(() => {}); }, Math.max(50, leaseMs / 3));
        ownership = {
          ownerId,
          generation,
          ambiguousSteps: options.execution?.runOwnership?.ambiguousSteps ?? "reexecute",
          // An expired lease (the host slept, say) is lost only if someone took it: claiming again
          // keeps the generation when nobody did.
          renew: async () => {
            if (await extend()) return true;
            try {
              return (await claim()).generation === generation;
            } catch (error) {
              if (error instanceof RunOwnershipHeldError) return false;
              throw error;
            }
          },
        };
      } catch (error) {
        if (!(error instanceof RunOwnershipHeldError)) throw error;
        // Another live worker owns this run. Its lease expiry is reclaim eligibility, so
        // re-arm this run for recovery once that lease can have lapsed; the durable
        // intent machinery re-dispatches it on a later pass. Without this, a held-lease
        // back-off would consume the only recovery trigger and strand the run.
        const retryAt = error.lease.expiresAt - Date.now() + 250;
        setTimeout(() => {
          if (closed) return;
          pending.add(runId);
          kick();
        }, Math.max(250, retryAt));
        return "done";
      }
    }
    let result: ExecutionResult = "retry";
    try{
      for (let attempt = 0; attempt < 5 && !closed && result === "retry"; attempt++) result = await executeOnce(core, runId, ownership);
      return result;
    }finally{
      clearInterval(heartbeat);
      // Best-effort release: a reclaimed or already-released row simply refuses.
      if (ownership) await store.releaseRunOwnership!({ runId, ownerId, generation: ownership.generation }).catch(() => {});
    }
  };
  const execute = (runId: string): Promise<void> => {
    const next = (chains.get(runId) ?? Promise.resolve()).then(async () => {
      const view=foldRun(runId,await store.readStream(runStream(runId)));
      if(closed || !view || isTerminal(view))return;
      const release=await acquireExecutionSlot(runId, view);
      if (!release) return;
      try{
        if (closed) return;
        // A lost pass stopped part-way. Claim again: either the run is free, or the holder's lease is waited out.
        while (!closed && (await executeOwned(runId)) === "lost");
      }finally{release();}
    });
    const tracked = next.finally(() => {
      if (chains.get(runId) === tracked) chains.delete(runId);
    });
    chains.set(runId, tracked);
    return tracked;
  };

  const core: Core = {
    store,
    kernel,
    invoker,
    continuations,
    artifacts: new ArtifactService(store),
    governor,
    eventAuthority: options.eventAuthority,
    agents: new Map(options.agents.map((a) => [a.id, a])),
    scopeId: kernel.root.id,
    system,
    recall: recallFor(store, options.cognition),
    outboxFor: options.outboxFor ?? (() => []),
    criterionBindingResolver: options.criterionBindingResolver,
    seaAssignmentAdmission: options.seaAssignmentAdmission,
    controllers: executionControllers,
    shutdownSignal: shutdown.signal,
    remoteOffers: new RemoteOfferRegistry(),
    execute,
    kick: () => kick(),
  };

  const unregister = continuations.registerHandler({
    ...RESUME_HANDLER,
    supports: (stored) => stored === RESUME_HANDLER.version,
    handle: (record) => execute(record.runId),
  });

  const dispatcher = (topic: string, lane: { readonly concurrency: number; readonly admission?: typeof deliveryAdmission }) => new OutboxDispatcher(store, {
    topic,
    ...lane,
    backoff: DELIVERY,
    deliver: async (item) => {
      const runId = (item.payload as { runId: string }).runId;
      try {
        await execute(runId);
        return { executed: true };
      } finally {
        // The store retains pending retry/poison state; this map only correlates this process's
        // currently delivered recovery intent and must not retain failed or exhausted attempts.
        if (recoveryOutboxByRun.get(runId) === item.id) recoveryOutboxByRun.delete(runId);
      }
    },
  });
  const runDispatcher = dispatcher(RUN_EXECUTE_TOPIC, { concurrency: capacity, admission: deliveryAdmission });
  const fenced = Boolean(store.claimOutboxLeased && store.renewOutboxLease && store.settleOutboxLease);
  const recordDispatcher = dispatcher(RUN_RECORD_TOPIC, { concurrency: fenced ? RECORDINGS : 1 });

  async function persistRecoveryIntents(): Promise<void> {
    // Reconcile only when a new recovery candidate exists. A tracked intent already has a
    // durable retry schedule; rescanning the complete pending topic every timer tick is needless.
    if (pending.size === 0) return;
    const now = performance.now();
    if (now < nextRecoveryReconciliationAt) {
      // Wake at the throttle deadline rather than leaving a candidate queued inside the window.
      reconcileTimer ??= setTimeout(() => { reconcileTimer = undefined; kick(); }, nextRecoveryReconciliationAt - now);
      return;
    }
    // Set the deadline before awaiting: a slow or failing store query must not hot-loop scans.
    nextRecoveryReconciliationAt = now + recoveryReconciliationIntervalMs;
    const pendingItems = (await Promise.all([RUN_EXECUTE_TOPIC, RUN_RECORD_TOPIC].map((topic) => store.listOutbox({ topic, status: "pending" })))).flat();
    const pendingItemIds = new Set(pendingItems.map((item) => item.id));
    for (const [runId, id] of recoveryOutboxByRun) {
      if (pendingItemIds.has(id)) pending.delete(runId);
      else recoveryOutboxByRun.delete(runId);
    }
    const candidates = [...pending].filter((runId) => !recoveryOutboxByRun.has(runId)).slice(0, 100);
    if (candidates.length === 0) return;
    // By topic: an agent may have been made a recording one since its item was written.
    const pendingRunItems = new Map<string, string>();
    for (const item of pendingItems) {
      const runId = (item.payload as { runId?: unknown } | null)?.runId;
      const key = `${item.topic}:${runId}`;
      if (typeof runId === "string" && !pendingRunItems.has(key)) pendingRunItems.set(key, item.id);
    }
    const intents: { id: string; topic: string; payload: Json }[] = [];
    const selected = new Map<string, string>();
    for (const runId of candidates) {
      const agent = ((await store.getRecord(RUNS, runId))?.value as { readonly agent?: string } | undefined)?.agent;
      const topic = runTopic(agent === undefined ? undefined : core.agents.get(agent));
      const existing = pendingRunItems.get(`${topic}:${runId}`);
      const id = existing ?? `${topic}:recovery:${recoveryEpoch}:${++recoverySequence}:${runId}`;
      selected.set(runId, id);
      if (!existing) intents.push({ id, topic, payload: { runId } });
    }
    if (intents.length > 0) await store.commit({ appends: [], outbox: intents });
    for (const [runId, id] of selected) {
      recoveryOutboxByRun.set(runId, id);
      pending.delete(runId);
    }
  }

  // Continuation expiry: the store has no next-expiry query, so the loop cannot arm a per-record
  // timer from data it already reads. The scan runs when woken by a commit, and otherwise at most
  // once per safety-net interval.
  let expiryDirty = true;
  let nextExpiryScanAt = 0;
  // Resume dispatch runs on continuation commits, at startup, and at the safety-net cadence.
  let resumeDirty = true;
  let nextResumeScanAt = 0;
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  // A drain that settled work frees admission and may make other items claimable. Those items can
  // have been refused by this drain while the slot was held, and no later commit may arrive to wake
  // the loop, so re-drain once. A drain that settled nothing does not re-kick, so this cannot spin.
  const trackDrain = (job: Promise<DrainReport>): void => {
    trackDelivery(job.then((report) => {
      for (const retry of report.retried) armRetryWake(retry.retryAt);
      // A drain that settled anything may have held the shared admission permit that refused the
      // other topic. Re-kick: the run drain then runs alone, since resume drains are gated, and a
      // backoff item is not claimable before its retry time, so this cannot spin.
      if (report.delivered.length + report.retried.length + report.poisoned.length > 0) kick();
    }, () => {}));
  };
  // Future-dated outbox retries (backoff) do not produce commits. One timer, armed for the earliest
  // known retry time from drain reports or pending-item listings, wakes the loop exactly when due.
  let retryWake: ReturnType<typeof setTimeout> | undefined;
  let retryWakeAt = Infinity;
  const armRetryWake = (at: number): void => {
    if (closed || at >= retryWakeAt) return;
    if (retryWake) clearTimeout(retryWake);
    retryWakeAt = at;
    retryWake = setTimeout(() => {
      retryWake = undefined;
      retryWakeAt = Infinity;
      kick();
    }, Math.max(0, at - Date.now()) + 1);
  };
  let resumeFirst = false;
  async function tick(): Promise<void> {
    const scanNow = performance.now();
    if (expiryDirty || scanNow >= nextExpiryScanAt) {
      expiryDirty = false;
      nextExpiryScanAt = scanNow + safetyNetMs;
      for (const record of await continuations.expireDue()) pending.add(record.runId);
    }
    await persistRecoveryIntents();
    // Resume delivery is driven by continuation commits and the safety-net cadence, not every pass.
    // An empty resume drain still holds the shared admission permit while its claim is in flight,
    // so running it on every wake would turn the run drain away for nothing.
    const drainResumes = resumeDirty || scanNow >= nextResumeScanAt;
    if (drainResumes) {
      resumeDirty = false;
      nextResumeScanAt = scanNow + safetyNetMs;
    }
    // Dispatchers reserve a bounded set of slots across overlapping drains. A new runnable
    // arrival can fill a free slot while an earlier long-running delivery is still executing.
    // Rotate priority: even an empty topic briefly reserves capacity while its claim is
    // in flight. A fixed first topic could otherwise starve the other at capacity one.
    trackDrain(recordDispatcher.drain());
    if (resumeFirst && drainResumes) {
      trackDrain(continuations.dispatchResumes());
      trackDrain(runDispatcher.drain());
    } else {
      trackDrain(runDispatcher.drain());
      if (drainResumes) trackDrain(continuations.dispatchResumes());
    }
    // Rotate only on passes that drained both topics. Toggling on run-only passes can phase-lock
    // the order so resumes always start second and lose the shared permit at capacity one.
    if (drainResumes) resumeFirst = !resumeFirst;
  }

  let ticking: Promise<void> | null = null;
  let again = false;
  let passes = 0;
  function kick(): void {
    if (closed) return;
    if (ticking) {
      again = true;
      return;
    }
    ticking = (async () => {
      do {
        again = false;
        await tick().catch(() => {});
        passes++;
      } while (again && !closed);
    })().finally(() => {
      ticking = null;
      // A call that came after the last look at `again` and before this one must not wait for the safety net.
      if (again) kick();
    });
  }

  // Projections: user projections, plus the cognitive indexer when cognition is configured. Under required
  // enforcement every runner is built with admission at the fold, so no projection path escapes the check.
  const runners: ProjectionRunner[] = [];
  const runnerOptions = enforcementProbe ? { enforcement: "enforce" as const } : {};
  for (const { projection } of options.projections ?? []) runners.push(new ProjectionRunner(store, projection, runnerOptions));
  let cognitionRunner: ProjectionRunner | undefined;
  if (options.cognition) {
    cognitionRunner = new ProjectionRunner(store, cognitionProjection(options.cognition), runnerOptions);
    runners.push(cognitionRunner);
    if (!options.cognition.persistent) {
      // The index lost its data with the process; never let the checkpoint claim entries it no longer holds.
      await options.cognition.index.clear();
      await cognitionRunner.rebuild();
    }
  }
  if (enforcementProbe) {
    // Confirm the check was actually built in, not merely configured: the executor's core carries the
    // option, the governor answers both event questions, and every runner was built with admission.
    if (core.eventAuthority !== "enforce") throw new Error("eventAuthority enforcement requires the executor built with the emission check");
    if (typeof governor.decideEmission !== "function" || typeof governor.decideEstablishment !== "function") {
      throw new Error("eventAuthority enforcement requires a governor built with the emission and establishment checks");
    }
    if (runners.some((runner) => !runner.enforcesAdmission)) {
      throw new Error("eventAuthority enforcement requires projection runners built with admission at the fold");
    }
    // One runtime-owned fact that enforcement is active, carrying the policy digest exactly as the policy
    // returned it at the probe. A host's authoritative-mode check reads this fact; it does not infer
    // enforcement from the presence of handlers. One record: a restart under a new digest updates it.
    for (;;) {
      const existing = await store.getRecord(ENFORCEMENT_COLLECTION, ENFORCEMENT_ID);
      const value = {
        eventAuthority: "enforce" as const,
        policyDigest: enforcementProbe.policyDigest,
        emitReason: enforcementProbe.emit.reason,
        establishReason: enforcementProbe.establish.reason,
        recordedAt: new Date().toISOString(),
      };
      if (
        existing &&
        existing.value.policyDigest === value.policyDigest &&
        existing.value.emitReason === value.emitReason &&
        existing.value.establishReason === value.establishReason
      ) {
        break;
      }
      try {
        await store.commit({
          appends: [],
          records: [{ collection: ENFORCEMENT_COLLECTION, id: ENFORCEMENT_ID, expectedVersion: existing?.version ?? 0, value }],
        });
        break;
      } catch (error) {
        if (!(error instanceof RecordConflictError)) throw error;
      }
    }
  }

  for (const runner of runners) {
    if ((await runner.catchUp()).status === "rebuild_required") await runner.rebuild();
    runner.start();
  }

  // Recovery: re-enter runs that were running at shutdown or whose wait closed without a delivery.
  for (const { id } of await store.listRecords(RUNS)) {
    const recoveredEvents = await store.readStream(runStream(id));
    const view = foldRun(id, recoveredEvents);
    if (view && isTerminal(view)) {
      // A bound run that ended with a continuation still open (its cancel failed after the terminal) is closed here.
      if (assignmentOf(recoveredEvents[0]) !== undefined) await settleTerminalRun(core, id).catch(() => {});
      continue;
    }
    if (!view) continue;
    if (view.status === "running") pending.add(id);
    for (const continuationId of view.waitingOn) {
      const record = await continuations.get(continuationId);
      // A resume delivery can be acknowledged during shutdown before run.resumed is appended.
      // Re-enter closed waits, including RESUMED, even when their outbox receipt is delivered.
      // The run-local execution chain and recorded wait result make duplicate delivery harmless.
      if (record && !["OPEN", "BLOCKED"].includes(record.status)) pending.add(id);
    }
  }

  // ── Erasure propagation (spec §32, DEBT-014) ─────────────────────────────────────
  // Erasing one event must also reach its derived copies: idempotency result snapshots (redacted by
  // the store's erasePayload itself), continuation records and their transition events, run.resumed
  // resolution copies on the run stream, and recorded run.recall results referencing the erased
  // run's view. Every erasure is recorded as a durable job before it runs, so an interrupted
  // propagation resumes on the next erase call or runtime start instead of being reported complete.
  const ERASURES = "erasures";

  function derivedRunIds(value: Json | undefined): string[] {
    if (value === undefined) return []; // Jobs created before the durable work plan.
    if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || id.length === 0)) throw new Error("erase: malformed derived run plan");
    return value as string[];
  }

  // Each discovered source is persisted before its inbound recall is erased. The record
  // contains identifiers only, and grows with the transitive set rather than copied payloads.
  async function rememberDerivedRun(jobId: string, runId: string): Promise<boolean> {
    for (;;) {
      const stored = await store.getRecord(ERASURES, jobId);
      if (!stored) throw new Error(`erase: propagation job ${jobId} disappeared`);
      if (stored.value.status === "complete") return false;
      const sources = derivedRunIds(stored.value.derivedRunIds);
      if (sources.includes(runId)) return true;
      try {
        await store.commit({ appends: [], records: [{ collection: ERASURES, id: jobId, expectedVersion: stored.version, value: { ...stored.value, derivedRunIds: [...sources, runId] } }] });
        return true;
      } catch (error) {
        if (!(error instanceof RecordConflictError)) throw error;
      }
    }
  }

  async function propagateErasure(jobId: string): Promise<boolean> {
    const visited = new Set<string>();
    const cleaned = new Set<string>();
    for (;;) {
      const stored = await store.getRecord(ERASURES, jobId);
      if (!stored) throw new Error(`erase: propagation job ${jobId} disappeared`);
      if (stored.value.status === "complete") return true;
      const reason = stored.value.reason as string;
      const runId = typeof stored.value.runId === "string" ? stored.value.runId : null;
      const eventType = stored.value.eventType;
      const derived = derivedRunIds(stored.value.derivedRunIds);
      const event = await store.getEvent(jobId);
      // A legacy job may already have destroyed the only recall lineage. Its
      // absence cannot prove the closure was finished, so leave it pending.
      if (stored.value.derivedRunIds === undefined && runId && (eventType === "run.started" || eventType === "run.completed") && (!event || event.erasure)) return false;
      if (event && !event.erasure) await store.erasePayload(jobId, reason, "erasure");
      if (runId) {
        await continuations.redactForRun(runId, { reason });
        for (const e of await store.readStream(runStream(runId))) {
          if (e.eventType === "run.resumed" && !e.erasure) await store.erasePayload(e.eventId, reason, "erasure");
        }
      }
      // Only derived sources have terminal copies to erase; the original target's
      // terminal is not automatically implicated when its run.started is erased.
      for (const source of derived) {
        if (cleaned.has(source)) continue;
        for (const terminal of await store.readStream(runStream(source))) {
          if ((terminal.eventType === "run.completed" || terminal.eventType === "run.failed") && !terminal.erasure) await store.erasePayload(terminal.eventId, reason, "erasure");
        }
        cleaned.add(source);
      }
      const roots = runId && (eventType === "run.started" || eventType === "run.completed") ? [runId] : [];
      for (const source of [...roots, ...derived]) {
        if (visited.has(source)) continue;
        let afterPosition = 0;
        for (;;) {
          const page = await store.readAll({ afterPosition, limit: 500 });
          if (page.length === 0) break;
          for (const e of page) {
            afterPosition = e.position;
            if (e.eventType !== "run.recall" || e.erasure || !e.runId) continue;
            const items = (e.payload as { readonly result?: { readonly items?: readonly { readonly sourceRef?: string }[] } } | null)?.result?.items;
            if (!Array.isArray(items) || !items.some((item) => item.sourceRef === `run:${source}`)) continue;
            if (!await rememberDerivedRun(jobId, e.runId)) return true;
            await store.erasePayload(e.eventId, reason, "erasure");
          }
          if (page.length < 500) break;
        }
        visited.add(source);
      }
      // Completion uses the version read before the scan. Any concurrent or newly
      // discovered work invalidates it, forcing a reload and another pass.
      try {
        await store.commit({ appends: [], records: [{ collection: ERASURES, id: jobId, expectedVersion: stored.version, value: { ...stored.value, status: "complete", completedAt: new Date().toISOString() } }] });
        return true;
      } catch (error) {
        if (!(error instanceof RecordConflictError)) throw error;
      }
    }
  }

  async function resumeErasureJobs(): Promise<void> {
    for (const stored of await store.listRecords(ERASURES, { status: "propagating" })) await propagateErasure(stored.id);
  }

  async function eraseWithPropagation(eventId: string, reason: string, actor: Principal): Promise<void> {
    await resumeErasureJobs();
    const target = await store.getEvent(eventId);
    if (!target) throw new NotFoundError(`event ${eventId} not found`);
    let job = await store.getRecord(ERASURES, eventId);
    if (!job) {
      try {
        await store.commit({
          appends: [],
          records: [{ collection: ERASURES, id: eventId, expectedVersion: 0, value: { status: "propagating", reason, actorId: actor.id, streamId: target.streamId, runId: target.runId, eventType: target.eventType, derivedRunIds: [], startedAt: new Date().toISOString() } }],
        });
      } catch (error) {
        if (!(error instanceof RecordConflictError)) throw error;
      }
      job = await store.getRecord(ERASURES, eventId);
    }
    if (!job) throw new Error(`erase: could not record the propagation job for ${eventId}`);
    if (job.value.status === "complete") return;
    if (!await propagateErasure(eventId)) throw new Error(`erase: legacy propagation job ${eventId} needs manual review`);
  }

  await resumeErasureJobs();

  // Commit notifications wake the loop directly (local commits, and PostgreSQL's LISTEN drain for other
  // processes). The interval is only a safety net for missed notifications and outbox retry backoff.
  const unsubscribeCommits = store.onCommitted((events) => {
    expiryDirty = true;
    if (events.some((event) => event.eventType.startsWith("continuation."))) resumeDirty = true;
    kick();
  });
  const timer = setInterval(kick, safetyNetMs);
  kick();

  const names = [...(options.projections ?? []).map((p) => p.projection.name), ...(cognitionRunner ? [COGNITION_PROJECTION.name] : [])];

  async function pollApprovals(): Promise<number> {
    const authority = options.governance?.authority;
    if (!authority?.approvalState) return 0;
    const SYSTEM_ACTOR = system;
    let acted = 0;
    for (const record of await continuations.list({ status: "OPEN" })) {
      if (record.type !== "governance-approval") continue;
      const approvalId = (record.condition as { approvalId?: unknown } | null)?.approvalId;
      if (typeof approvalId !== "string") continue;
      const state = await authority.approvalState(approvalId);
      if (state === "approved") {
        // Idempotent per approval: a second pass (or a second runtime) cannot resume it twice.
        const outcome = await continuations.resume(record.id, { actor: SYSTEM_ACTOR, idempotencyKey: `governance-resume:${approvalId}`, input: { approvalId, state } });
        if (outcome.kind === "transitioned") acted++;
      } else if (state === "rejected" || state === "expired" || state === "used") {
        const outcome = await continuations.cancel(record.id, { actor: SYSTEM_ACTOR, idempotencyKey: `governance-close:${approvalId}`, reason: `approval ${approvalId} is ${state}` });
        if (outcome.kind === "transitioned") {
          acted++;
          void execute(record.runId).catch(() => {});
        }
      }
    }
    if (acted) kick();
    return acted;
  }

  let approvalTimer: ReturnType<typeof setInterval> | undefined;
  if ((options.governance?.approvalPollMs ?? 0) > 0 && options.governance?.authority?.approvalState) {
    approvalTimer = setInterval(() => void pollApprovals().catch(() => {}), options.governance.approvalPollMs);
  }

  /** What is still to be done, or undefined when nothing is. A look at the queue that finds nothing is not work: the safety net
   *  may start the next before the last is over. What a look does find is in the queue until it is done. */
  async function unfinished(): Promise<string | undefined> {
    if (pending.size > 0) return `runs to take up again: ${[...pending].join(", ")}`;
    if (chains.size > 0) return `runs: ${[...chains.keys()].join(", ")}`;
    const now = Date.now();
    for (const topic of TOPICS) {
      const items = await store.listOutbox({ topic, status: "pending" });
      // Items waiting out a retry backoff do not count as queued work.
      const queued = items.filter((item) => item.availableAt <= now || item.lastError === null);
      if (queued.length > 0) return `queued in ${topic}: ${queued.map((item) => (item.availableAt > now ? `${item.id} (claimed for ${item.availableAt - now} ms more)` : item.id)).join(", ")}`;
    }
    for (const name of names) {
      const checkpoint = await store.getProjection(name);
      if (checkpoint?.status === "error") continue;
      const behind = await store.readAll({ afterPosition: checkpoint?.position ?? 0, limit: 1 });
      if (behind.length > 0) return `the view ${name}, at ${checkpoint?.position ?? 0}`;
    }
    return undefined;
  }

  const built = createService(core, new Set((options.projections ?? []).filter((p) => p.public).map((p) => p.projection.name)));
  return {
    assignments: createAssignmentService(core, options.assignmentPacing),
    service: built.service,
    eventAuthority: options.eventAuthority === "enforce" ? "enforce" : "off",
    startRlmChild: built.startRlmChild,
    admitAndStartRlmChild: built.admitAndStartRlmChild,
    kernel,
    store,

    inspect: (correlationId) => inspectCorrelation(store, continuations, correlationId),

    async rebuildCognition() {
      if (!options.cognition || !cognitionRunner) return;
      await options.cognition.index.clear();
      await cognitionRunner.rebuild();
    },

    async erase(eventId, reason, actor) {
      await eraseWithPropagation(eventId, reason, actor);
    },

    pollApprovals,

    async idle(timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        // Quiet before and after a whole pass, so what a pass brings up is not missed. The one under way may have begun earlier.
        const seen = passes;
        let left = await unfinished();
        if (left === undefined) {
          while (!closed && passes < seen + 2 && Date.now() <= deadline) { kick(); await Bun.sleep(1); }
          left = passes < seen + 2 && !closed ? "a pass over the queue" : await unfinished();
        }
        if (left === undefined) return;
        if (Date.now() > deadline) throw new Error(`runtime-bun: idle() timed out after ${timeoutMs}ms, waiting for ${left}`);
        kick();
        await Bun.sleep(2);
      }
    },

    async close() {
      if (closed) return;
      closed = true;
      shutdown.abort();
      unsubscribeCommits();
      restoreCommittedListeners();
      clearInterval(timer);
      if (reconcileTimer) clearTimeout(reconcileTimer);
      if (retryWake) clearTimeout(retryWake);
      if (approvalTimer) clearInterval(approvalTimer);
      await ticking;
      await Promise.allSettled([...deliveries]);
      await Promise.allSettled([...chains.values()]);
      for (const runner of runners) await runner.stop();
      unregister();
      await kernel.shutdown("runtime closed");
      if (ownsStore) await store.close();
    },
  };
}
