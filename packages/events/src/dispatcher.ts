import type { DurableStore, Json, OutboxItem, OutboxSettlement } from "./types.ts";

/** Throw from `deliver` when retrying cannot succeed; the item is poisoned for operator replay. */
export class PermanentDeliveryError extends Error {
  override readonly name = "PermanentDeliveryError";
}

export interface Backoff {
  readonly baseMs: number;
  readonly maxMs: number;
  /** Attempts before an item is poisoned. */
  readonly maxAttempts: number;
}

/** Process-local reservation shared by related dispatchers, acquired before a durable claim.
 * An unavailable permit leaves work unclaimed; release must be idempotent. This is not ownership fencing. */
export interface OutboxAdmission {
  tryAcquire(): (() => void) | undefined;
}

export interface OutboxDispatcherOptions {
  readonly topic: string;
  /** Deliver one item; the target deduplicates by `item.id`. Return a receipt. Throw to retry; throw PermanentDeliveryError to poison. */
  readonly deliver: (item: OutboxItem, signal: AbortSignal) => Promise<Json>;
  readonly backoff: Backoff;
  readonly leaseMs?: number;
  readonly batchSize?: number;
  /** Maximum number of simultaneous deliveries. Defaults to one. Requires fenced lease support above one. */
  readonly concurrency?: number;
  readonly admission?: OutboxAdmission;
  readonly now?: () => number;
}

export interface DrainReport {
  readonly delivered: readonly string[];
  readonly retried: readonly { readonly id: string; readonly retryAt: number }[];
  readonly poisoned: readonly string[];
  readonly lost?: readonly string[];
}

/** The answer, when it comes in time. One that comes later is heard, and nobody waits for it. */
async function before<T>(at: number, answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([answer, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("the store did not answer in time")), Math.max(0, at - performance.now())); })]);
  } finally {
    clearTimeout(timer);
    answer.catch(() => {});
  }
}

/** At-least-once delivery of committed outbox intents with bounded exponential backoff (spec §11, §13.1). */
export class OutboxDispatcher {
  /** Reservations include claims in flight, so overlapping drains share one local cap. */
  private activeReservations = 0;

  constructor(
    readonly store: DurableStore,
    readonly options: OutboxDispatcherOptions,
  ) {}

  /** Claim and deliver every currently available item once. */
  async drain(): Promise<DrainReport> {
    const concurrency = this.options.concurrency ?? 1;
    const batchSize = this.options.batchSize ?? 100;
    if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("outbox dispatcher concurrency must be a positive integer");
    if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("outbox dispatcher batchSize must be a positive integer");
    const fenced = Boolean(this.store.claimOutboxLeased && this.store.renewOutboxLease && this.store.settleOutboxLease);
    if (concurrency > 1 && !fenced) throw new Error("outbox dispatcher concurrency above one requires fenced lease support");
    const now = () => this.options.now ? this.options.now() : Date.now();
    const delivered: string[] = [];
    const retried: { readonly id: string; readonly retryAt: number }[] = [];
    const poisoned: string[] = [];
    const lost: string[] = [];

    const handle = async (item: OutboxItem): Promise<{ delivered?: string; retried?: { id: string; retryAt: number }; poisoned?: string; lost?: string }> => {
      const lease = item.lease;
      const controller = new AbortController();
      let claimLost = fenced && (!lease || !this.store.renewOutboxLease || !this.store.settleOutboxLease);
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let heartbeatTask: Promise<void> | undefined;
      const loseClaim = () => {
        claimLost = true;
        controller.abort();
      };
      if (claimLost) {
        controller.abort();
        return { lost: item.id };
      }
      const scheduleHeartbeat = () => {
        if (stopped || claimLost || !lease || !this.store.renewOutboxLease) return;
        const interval = Math.max(1, Math.floor((this.options.leaseMs ?? 30_000) / 3));
        timer = setTimeout(() => {
          heartbeatTask = (async () => {
            try {
              const renewed = await this.store.renewOutboxLease!({ id: item.id, ownerId: lease.ownerId, generation: lease.generation, now: now(), leaseMs: this.options.leaseMs ?? 30_000 });
              if (!renewed) loseClaim();
              else scheduleHeartbeat();
            } catch {
              loseClaim();
            }
          })();
        }, interval);
      };
      if (fenced && !claimLost) scheduleHeartbeat();

      let receipt: Json | undefined;
      let deliveryError: unknown;
      let deliveryFailed = false;
      try {
        receipt = await this.options.deliver(item, controller.signal);
      } catch (error) {
        deliveryError = error;
        deliveryFailed = true;
      }
      stopped = true;
      if (timer) clearTimeout(timer);
      await heartbeatTask;
      if (claimLost) return { lost: item.id };

      let settlement: OutboxSettlement;
      let report: { delivered?: string; retried?: { id: string; retryAt: number }; poisoned?: string };
      if (!deliveryFailed) {
        settlement = { kind: "delivered", receipt: receipt! };
        report = { delivered: item.id };
      } else {
        const message = deliveryError instanceof Error ? deliveryError.message : String(deliveryError);
        if (deliveryError instanceof PermanentDeliveryError || item.attempts >= this.options.backoff.maxAttempts) {
          settlement = { kind: "poisoned", error: message };
          report = { poisoned: item.id };
        } else {
          const retryAt = now() + this.delayFor(item.attempts);
          settlement = { kind: "retry", error: message, retryAt };
          report = { retried: { id: item.id, retryAt } };
        }
      }

      // The work is done. A store that is busy for a moment must not leave it claimed until the lease runs out: nobody could
      // take it before that, and nothing would say so. Two thirds of the lease are left here, so within one nobody else has it.
      const settle = async (): Promise<boolean> => {
        if (fenced && lease && this.store.settleOutboxLease) return this.store.settleOutboxLease({ id: item.id, ownerId: lease.ownerId, generation: lease.generation, now: now() }, settlement);
        await this.store.settleOutbox(item.id, settlement);
        return true;
      };
      const giveUpAt = performance.now() + (this.options.leaseMs ?? 30_000) / 3;
      let failed: unknown;
      for (let wait = 0; ; wait = Math.min(wait * 2 || 5, 500)) {
        try {
          if (wait === 0) return (await settle()) ? report : { lost: item.id };
          await new Promise((resolve) => setTimeout(resolve, wait));
          const again = settle().then(async (settled) => {
            if (settled) return true;
            // Refused the second time: the first may have gone through, and only its answer got lost.
            const left = (await this.store.listOutbox({ topic: item.topic, status: "pending" })).find((one) => one.id === item.id);
            return settlement.kind === "retry" ? left?.availableAt === settlement.retryAt : left === undefined;
          });
          return (await before(giveUpAt, again)) ? report : { lost: item.id };
        } catch (error) {
          failed ??= error;
          if (performance.now() + wait >= giveUpAt) throw failed;
        }
      }
    };

    // Each worker reserves before awaiting the store. Overlapping drains therefore share
    // the same local cap, and each completed item refills its slot immediately.
    // One worker asks whether there is anything. Each that finds something brings in the next, so a pass over an empty queue
    // costs one question and not one for every slot.
    let claimedCount = 0;
    let running = 0, failedClaims = 0;
    const workers: Promise<void>[] = [];
    const start = () => { running++; workers.push(worker().finally(() => { running--; })); };
    const worker = async (): Promise<void> => {
      while (claimedCount < batchSize) {
        // Admission is asked first, so that it knows of everyone it turns away.
        const releaseAdmission = this.options.admission?.tryAcquire();
        if (this.options.admission && !releaseAdmission) return;
        if (this.activeReservations >= concurrency) {
          releaseAdmission?.();
          return;
        }
        this.activeReservations++;
        let held = true;
        const release = () => {
          if (!held) return;
          held = false;
          this.activeReservations--;
          releaseAdmission?.();
        };
        try {
          if (claimedCount >= batchSize) return;
          claimedCount++;
          const claim = fenced
            ? this.store.claimOutboxLeased!({ topic: this.options.topic, ownerId: this.ownerId, now: now(), limit: 1, leaseMs: this.options.leaseMs ?? 30_000 })
            : this.store.claimOutbox({ topic: this.options.topic, now: now(), limit: 1, leaseMs: this.options.leaseMs ?? 30_000 });
          // One that fails to ask does not end the pass: another asks, for as many as there are slots.
          const items = await claim.catch((error: unknown) => { if (++failedClaims < concurrency) start(); throw error; });
          if (items.length === 0) return;
          if (running < concurrency) start();
          const result = await handle(items[0]!);
          if (result.delivered) delivered.push(result.delivered);
          if (result.retried) retried.push(result.retried);
          if (result.poisoned) poisoned.push(result.poisoned);
          if (result.lost) lost.push(result.lost);
        } finally {
          release();
        }
      }
    };
    start();
    let failure: PromiseRejectedResult | undefined;
    // It grows while it is waited for.
    for (let at = 0; at < workers.length; at++) {
      const [outcome] = await Promise.allSettled([workers[at]]);
      if (outcome!.status === "rejected") failure ??= outcome;
    }
    if (failure) throw failure.reason;

    return { delivered, retried, poisoned, ...(lost.length ? { lost } : {}) };
  }

  private readonly ownerId = crypto.randomUUID();

  /** Retry delay for the given attempt: min(maxMs, baseMs * 2^(attempt-1)). */
  delayFor(attempt: number): number {
    return Math.min(this.options.backoff.maxMs, this.options.backoff.baseMs * 2 ** (attempt - 1));
  }
}
