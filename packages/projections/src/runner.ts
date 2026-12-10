import { CheckpointConflictError, type DurableStore, type Json, type StoredEvent } from "@godspeedai/cognate-events";
import { STANDINGS, type CatchUpResult, type Projection, type ProjectionState, type Standing } from "./types.ts";

export interface ProjectionRunnerOptions {
  /** Events read and committed per batch (default 256). */
  readonly batchSize?: number;
  /**
   * `enforce`: admission at the fold. A `claim`-standing event goes to the projection's `record` (evidence
   * only) and never to `apply`; a refused event — `legacy`, or `undefined` (no authority context) — reaches
   * neither and is counted, while the checkpoint still advances past it. Absent: every event is applied
   * exactly as before, with its standing handed to `apply`.
   */
  readonly enforcement?: "enforce";
  /**
   * Override how each event's standing is derived. The default already reads the canonical source: the `standing`
   * the runtime wrote into the event's metadata when it decided the append, so a host needs no callback at all.
   * Provide this only to interpret events recorded before that field existed.
   */
  readonly standing?: (event: StoredEvent) => Standing;
}

/**
 * The standing the runtime recorded for this event, or undefined when the event predates the field. Read from
 * metadata rather than the payload: the runtime writes it after spreading anything the caller supplied, so it is
 * the one value an emitter cannot choose.
 */
const recordedStanding = (event: StoredEvent): Standing | undefined => {
  const value = (event.metadata as { standing?: unknown } | undefined)?.standing;
  return typeof value === "string" && (STANDINGS as readonly string[]).includes(value) ? (value as Standing) : undefined;
};

interface Failure {
  readonly position: number;
  readonly eventId: string;
  readonly message: string;
}

interface Waiter {
  readonly position: number;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

type BatchResult =
  | { readonly status: "ok"; readonly position: number; readonly applied: number; readonly recorded: number; readonly refused: number }
  | { readonly status: "error"; readonly position: number; readonly error: Failure }
  | { readonly status: "conflict" };

export class ProjectionRunner {
  private readonly store: DurableStore;
  private readonly projection: Projection;
  private readonly batchSize: number;
  private readonly standing?: (event: StoredEvent) => Standing;
  /** True when this runner was built with admission at the fold (`enforcement: "enforce"`). */
  readonly enforcesAdmission: boolean;
  private refusedTotal = 0;
  private firstRefused: number | undefined;
  private lastRefused: number | undefined;

  /** Serializes every run (manual catchUp/retry/rebuild and live-triggered runs) so they never overlap. */
  private queue: Promise<unknown> = Promise.resolve();
  private unsubscribe: (() => void) | null = null;
  private liveRunQueued = false;
  private waiters: Waiter[] = [];

  constructor(store: DurableStore, projection: Projection, options: ProjectionRunnerOptions = {}) {
    this.store = store;
    this.projection = projection;
    this.batchSize = options.batchSize ?? 256;
    this.standing = options.standing;
    this.enforcesAdmission = options.enforcement === "enforce";
  }

  /** Refused events counted since construction (or the last rebuild): neither `apply` nor `record` saw them. */
  get refusedCount(): number {
    return this.refusedTotal;
  }

  /** Store position of the first refused event counted, when any. */
  get firstRefusedPosition(): number | undefined {
    return this.firstRefused;
  }

  /** Store position of the most recent refused event counted, when any. */
  get lastRefusedPosition(): number | undefined {
    return this.lastRefused;
  }

  /** Apply every event after the checkpoint; stop at the first failure without advancing past it. */
  catchUp(): Promise<CatchUpResult> {
    return this.enqueue(() => this.runOnce());
  }

  /** Operator replay path: clear a recorded error and try again from the checkpoint. */
  retry(): Promise<CatchUpResult> {
    return this.enqueue(() => this.runOnce({ bypassErrorCheck: true }));
  }

  /** Delete derived state and checkpoint, then rebuild from position 0. */
  rebuild(): Promise<CatchUpResult> {
    return this.enqueue(async () => {
      await this.store.resetProjection(this.projection.name);
      this.refusedTotal = 0;
      this.firstRefused = undefined;
      this.lastRefused = undefined;
      return this.runOnce();
    });
  }

  /** Follow committed events live until `stop`. */
  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.store.onCommitted(() => this.triggerLiveRun());
    this.triggerLiveRun();
  }

  async stop(): Promise<void> {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    await this.queue.catch(() => {});
  }

  /** Resolves once the runner has processed up to the given store position. */
  async waitFor(position: number, timeoutMs?: number): Promise<void> {
    const checkpoint = await this.store.getProjection(this.projection.name);
    if ((checkpoint?.position ?? 0) >= position) return;
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { position, resolve, reject };
      if (timeoutMs !== undefined) {
        waiter.timer = setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          reject(new Error(`projections: waitFor(${position}) timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.waiters.push(waiter);
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private triggerLiveRun(): void {
    if (this.liveRunQueued) return;
    this.liveRunQueued = true;
    void this.enqueue(async () => {
      this.liveRunQueued = false;
      await this.runOnce().catch(() => {});
    });
  }

  private notifyWaiters(position: number): void {
    this.waiters = this.waiters.filter((waiter) => {
      if (position < waiter.position) return true;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve();
      return false;
    });
  }

  private async runOnce(opts: { bypassErrorCheck?: boolean } = {}): Promise<CatchUpResult> {
    const checkpoint = await this.store.getProjection(this.projection.name);
    if (checkpoint && checkpoint.version !== this.projection.version) {
      return { status: "rebuild_required", storedVersion: checkpoint.version };
    }
    if (!opts.bypassErrorCheck && checkpoint?.status === "error") {
      return { status: "error", position: checkpoint.position, error: checkpoint.error! };
    }

    let position = checkpoint?.position ?? 0;
    let applied = 0;
    let recorded = 0;
    let refused = 0;
    for (;;) {
      const events = await this.store.readAll({ afterPosition: position, limit: this.batchSize });
      if (events.length === 0) break;

      const result = await this.applyBatch(position, events);
      if (result.status === "conflict") {
        const fresh = await this.store.getProjection(this.projection.name);
        position = fresh?.position ?? 0;
        continue;
      }
      if (result.status === "error") {
        return { status: "error", position: result.position, error: result.error };
      }
      position = result.position;
      applied += result.applied;
      recorded += result.recorded;
      refused += result.refused;
      if (events.length < this.batchSize) break;
    }
    // Admission counts ride along only on an enforcement-required runner: an ungoverned consumer's result
    // is exactly the shape it always received.
    return this.enforcesAdmission
      ? { status: "ok", position, applied, recorded, refused }
      : { status: "ok", position, applied };
  }

  /** Applies events in order, building writes and state locally, then commits the whole batch (and checkpoint) atomically. */
  private async applyBatch(fromPosition: number, events: readonly StoredEvent[]): Promise<BatchResult> {
    const existing = await this.store.listProjection(this.projection.name);
    const localState = new Map<string, Json>(existing.map((entry) => [entry.key, entry.value]));
    const stateReader: ProjectionState = { get: (key) => localState.get(key) };

    const writes: { key: string; value: Json | null }[] = [];
    let position = fromPosition;
    let applied = 0;
    let recordedCount = 0;
    let refusedCount = 0;
    let failure: Failure | undefined;

    for (const event of events) {
      try {
        // The override wins when configured; otherwise the runtime's own record is the source. Two arguments when
        // neither yields a standing, so an event recorded before the field existed is applied exactly as before and
        // the enforcement option never changes the shape of that call.
        const standing = this.standing ? this.standing(event) : recordedStanding(event);
        // Admission at the fold (enforcement-required runners only): a claim is evidence, never establishment,
        // so it goes to `record` alone; a refused event — legacy, or no authority context at all — reaches
        // neither and is counted. The checkpoint still advances past both: they stay in the log as evidence
        // of the attempt, counted here, and never stall the fold.
        if (this.enforcesAdmission && (standing === undefined || standing === "legacy")) {
          refusedCount++;
          this.refusedTotal++;
          this.firstRefused ??= event.position;
          this.lastRefused = event.position;
          position = event.position;
          continue;
        }
        if (this.enforcesAdmission && standing === "claim") {
          if (this.projection.record) {
            const recordedWrites = await this.projection.record(event, stateReader, standing);
            for (const write of recordedWrites) {
              if (write.value === null) localState.delete(write.key);
              else localState.set(write.key, write.value);
              writes.push({ key: write.key, value: write.value });
            }
            recordedCount++;
          }
          position = event.position;
          continue;
        }
        const eventWrites = standing
          ? await this.projection.apply(event, stateReader, standing)
          : await this.projection.apply(event, stateReader);
        for (const write of eventWrites) {
          if (write.value === null) localState.delete(write.key);
          else localState.set(write.key, write.value);
          writes.push({ key: write.key, value: write.value });
        }
        position = event.position;
        applied++;
      } catch (error) {
        failure = {
          position: event.position,
          eventId: event.eventId,
          message: error instanceof Error ? error.message : String(error),
        };
        break;
      }
    }

    try {
      await this.store.commitProjection({
        name: this.projection.name,
        version: this.projection.version,
        fromPosition,
        toPosition: position,
        writes,
      });
    } catch (error) {
      if (error instanceof CheckpointConflictError) return { status: "conflict" };
      throw error;
    }
    this.notifyWaiters(position);

    if (failure) {
      await this.store.failProjection(this.projection.name, failure);
      return { status: "error", position, error: failure };
    }
    return { status: "ok", position, applied, recorded: recordedCount, refused: refusedCount };
  }
}
