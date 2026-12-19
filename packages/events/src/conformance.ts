// Durable store conformance kit. Every DurableStore implementation must pass it unchanged.
import { afterEach, describe, expect, test } from "bun:test";
import { CheckpointConflictError, CommitDeadlineError, ConcurrencyError, EnvelopeValidationError, IdempotencyMismatchError, RecordConflictError, RunOwnershipHeldError, StaleRunOwnerError } from "./errors.ts";
import type { CommitRequest, DurableStore, NewEvent, RunOwnershipIdentity, StoreFactory, StoreHandle, StoredEvent } from "./types.ts";
import { storeHeadPosition } from "./snapshot.ts";

export function event(eventType: string, payload: NewEvent["payload"] = {}, overrides: Partial<NewEvent> = {}): NewEvent {
  return {
    eventType,
    schemaVersion: 1,
    occurredAt: "2026-09-24T12:00:00.000Z",
    tenant: "tenant-a",
    correlationId: "corr-1",
    causationId: null,
    runId: "run-1",
    scopeId: "root",
    payload,
    ...overrides,
  };
}

export interface StoreKitOptions {
  /** Persistent stores must also pass reopen/durability tests. */
  readonly persistent: boolean;
  /** Assert that this store implements the optional fenced outbox lease extension. */
  readonly fencedOutbox?: boolean;
  /** Assert that this store implements fenced run-write ownership (docs/contracts/run-write-ownership.md). */
  readonly runOwnership?: boolean;
  /** Assert support for deadline-bounded admission. */
  readonly commitBefore?: boolean;
}

export function storeConformance(name: string, factory: StoreFactory, options: StoreKitOptions): void {
  const handles: StoreHandle[] = [];
  const open = async (): Promise<DurableStore> => {
    const handle = await factory();
    handles.push(handle);
    return handle.store;
  };
  afterEach(async () => {
    for (const handle of handles.splice(0)) await handle.dispose();
  });

  if (options.runOwnership) describe(`${name}: fenced run-write ownership (docs/contracts/run-write-ownership.md)`, () => {
    let clock = 1_000;
    const at = (ms: number) => (clock += ms);
    const runEvent = (runId: string, ordinal: number): NewEvent => event("ownership.test", { ordinal }, { runId });
    const runAppend = (runId: string, ordinal: number, runOwnership?: RunOwnershipIdentity) => ({
      streamId: `run-${runId}`, expectedVersion: ordinal - 1, events: [runEvent(runId, ordinal)], ...(runOwnership ? { runOwnership } : {}),
    });

    test("run ownership is exclusive, reclaims only after expiry, and fences generations", async () => {
      const store = await open();
      const claim = store.claimRunOwnership!;
      const renew = store.renewRunOwnership!;
      const release = store.releaseRunOwnership!;

      // First claim enrolls the run at generation 1.
      const nowOne = at(0);
      const first = await claim({ runId: "run-A", ownerId: "worker-1", now: nowOne, leaseMs: 5_000 });
      expect(first).toMatchObject({ runId: "run-A", ownerId: "worker-1", generation: 1, expiresAt: nowOne + 5_000 });

      // A different owner is refused while the lease is unexpired, with the current lease as truth.
      await expect(claim({ runId: "run-A", ownerId: "worker-2", now: at(1), leaseMs: 5_000 })).rejects.toBeInstanceOf(RunOwnershipHeldError);

      // The same owner refreshes without advancing the generation.
      const refresh = await claim({ runId: "run-A", ownerId: "worker-1", now: at(1), leaseMs: 10_000 });
      expect(refresh.generation).toBe(1);

      // Renewal requires the exact identity and an unexpired lease.
      expect(await renew({ runId: "run-A", ownerId: "worker-1", generation: 1, now: at(0), leaseMs: 5_000 })).toBe(true);
      expect(await renew({ runId: "run-A", ownerId: "worker-1", generation: 99, now: at(0), leaseMs: 5_000 })).toBe(false);
      expect(await renew({ runId: "run-A", ownerId: "worker-2", generation: 1, now: at(0), leaseMs: 5_000 })).toBe(false);

      // Reclaim after expiry advances the generation and replaces the owner.
      const late = at(30_000);
      const reclaimed = await claim({ runId: "run-A", ownerId: "worker-2", now: late, leaseMs: 5_000 });
      expect(reclaimed).toMatchObject({ runId: "run-A", ownerId: "worker-2", generation: 2 });

      // Release clears the owner, advances the generation and keeps the run enrolled.
      expect(await release({ runId: "run-A", ownerId: "worker-2", generation: 2 })).toBe(true);
      expect(await renew({ runId: "run-A", ownerId: "worker-2", generation: 2, now: at(0), leaseMs: 5_000 })).toBe(false);
      // A post-release claim reclaims through the expired, ownerless row: the release advanced the
      // generation to 3 and the reclaim advances it again to 4 — every earlier worker stays fenced.
      const reopened = await claim({ runId: "run-A", ownerId: "worker-3", now: at(1), leaseMs: 5_000 });
      expect(reopened.generation).toBe(4);
    });

    test("enrolled runs fence run-scoped appends by owner and generation; unenrolled runs stay legacy", async () => {
      const store = await open();
      const claim = store.claimRunOwnership!;
      const now = at(0);
      await claim({ runId: "run-B", ownerId: "worker-1", now, leaseMs: 60_000 });
      const ownership = { runId: "run-B", ownerId: "worker-1", generation: 1 };

      // Credited append commits.
      const credited: CommitRequest = { appends: [runAppend("run-B", 1, ownership)] };
      expect((await store.commit(credited)).kind).toBe("committed");

      // A stale generation is refused with nothing appended.
      const stale: CommitRequest = { appends: [runAppend("run-B", 2, { ...ownership, generation: 0 })] };
      await expect(store.commit(stale)).rejects.toBeInstanceOf(StaleRunOwnerError);
      expect((await store.readStream("run-run-B"))).toHaveLength(1);

      // A missing credential on an enrolled run is an administrative write (cancel, continuation
      // resolution, artifacts from another process) and commits under its own authorization.
      const administrative: CommitRequest = { appends: [runAppend("run-B", 2)] };
      expect((await store.commit(administrative)).kind).toBe("committed");
      expect((await store.readStream("run-run-B"))).toHaveLength(2);

      // A wrong owner is refused even with the right generation, with nothing appended.
      const wrongOwner: CommitRequest = { appends: [{ ...runAppend("run-B", 3, { ...ownership, ownerId: "worker-2" }), expectedVersion: 2 }] };
      await expect(store.commit(wrongOwner)).rejects.toBeInstanceOf(StaleRunOwnerError);
      expect((await store.readStream("run-run-B"))).toHaveLength(2);

      // Events carrying an enrolled runId are fenced even when the credential names another run:
      // the credential's own run is unenrolled, so presenting it is refused and nothing commits.
      const smuggled: CommitRequest = { appends: [{ ...runAppend("run-C", 1, { runId: "run-C", ownerId: "worker-1", generation: 1 }), events: [runEvent("run-B", 2)] }] };
      await expect(store.commit(smuggled)).rejects.toBeInstanceOf(StaleRunOwnerError);
      expect((await store.readStream("run-run-B"))).toHaveLength(2);

      // Unenrolled runs keep the exact legacy write behavior.
      const legacy: CommitRequest = { appends: [runAppend("run-C", 1)] };
      expect((await store.commit(legacy)).kind).toBe("committed");

      // Presenting a credential for a run that never claimed ownership is refused.
      const neverClaimed: CommitRequest = { appends: [runAppend("run-D", 1, { runId: "run-D", ownerId: "worker-1", generation: 1 })] };
      await expect(store.commit(neverClaimed)).rejects.toBeInstanceOf(StaleRunOwnerError);
    });

    test("ownership survives closing and reopening the store", async () => {
      if (!options.persistent) return;
      const handle = await factory();
      handles.push(handle);
      await handle.store.claimRunOwnership!({ runId: "run-P", ownerId: "before", now: 0, leaseMs: 1_000 });
      const reopened = await handle.reopen!();
      await expect(reopened.claimRunOwnership!({ runId: "run-P", ownerId: "after", now: 999, leaseMs: 1_000 })).rejects.toBeInstanceOf(RunOwnershipHeldError);
      expect(await reopened.claimRunOwnership!({ runId: "run-P", ownerId: "after", now: 1_000, leaseMs: 1_000 })).toMatchObject({ generation: 2 });
    });
  });

  describe(`${name}: streams (§10)`, () => {
    test("append assigns gap-free stream sequences, store positions, ids, and recorded time", async () => {
      const store = await open();
      const outcome = await store.commit({ appends: [{ streamId: "run-1", expectedVersion: 0, events: [event("run.started"), event("run.step")] }] });
      expect(outcome.kind).toBe("committed");
      const events = await store.readStream("run-1");
      expect(events.map((e) => e.streamSequence)).toEqual([1, 2]);
      expect(events[0]!.position).toBeLessThan(events[1]!.position);
      expect(events[0]!.eventId).toBeString();
      expect(Date.parse(events[0]!.recordedAt)).not.toBeNaN();
      expect(events[0]).toMatchObject({ streamId: "run-1", eventType: "run.started", tenant: "tenant-a", correlationId: "corr-1", runId: "run-1", scopeId: "root" });
      expect(await store.streamVersion("run-1")).toBe(2);
      expect(await store.streamVersion("absent")).toBe(0);
    });

    test("a stale expected version fails explicitly and appends nothing", async () => {
      const store = await open();
      await store.commit({ appends: [{ streamId: "s", expectedVersion: 0, events: [event("a.one")] }] });
      const error = await store.commit({ appends: [{ streamId: "s", expectedVersion: 0, events: [event("a.two")] }] }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConcurrencyError);
      expect(error).toMatchObject({ streamId: "s", expectedVersion: 0, actualVersion: 1 });
      expect((await store.readStream("s")).map((e) => e.eventType)).toEqual(["a.one"]);
    });

    test("concurrent writers against the same version: exactly one wins", async () => {
      const store = await open();
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, (_, i) => store.commit({ appends: [{ streamId: "hot", expectedVersion: 0, events: [event("w.write", { i })] }] })),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason instanceof ConcurrencyError)).toBe(true);
      expect(await store.streamVersion("hot")).toBe(1);
    });

    test("readStream and readAll page by sequence and position; order is not taken from timestamps", async () => {
      const store = await open();
      await store.commit({ appends: [{ streamId: "a", expectedVersion: 0, events: [event("x.a", {}, { occurredAt: "2030-01-01T00:00:00Z" })] }] });
      await store.commit({ appends: [{ streamId: "b", expectedVersion: 0, events: [event("x.b", {}, { occurredAt: "2001-01-01T00:00:00Z" })] }] });
      await store.commit({ appends: [{ streamId: "a", expectedVersion: 1, events: [event("x.c")] }] });
      const all = await store.readAll();
      expect(all.map((e) => e.eventType)).toEqual(["x.a", "x.b", "x.c"]);
      expect((await store.readAll({ afterPosition: all[0]!.position, limit: 1 })).map((e) => e.eventType)).toEqual(["x.b"]);
      expect((await store.readStream("a", { afterSequence: 1 })).map((e) => e.eventType)).toEqual(["x.c"]);
      expect(await store.getEvent(all[1]!.eventId)).toMatchObject({ eventType: "x.b" });
    });

    test("readAll gives the events of one run or correlation, in position order, and pages them", async () => {
      const store = await open();
      const names = async (options: Parameters<DurableStore["readAll"]>[0]) => (await store.readAll(options)).map((e) => e.eventType);
      for (const [type, runId, correlationId] of [["x.1", "r1", "c1"], ["x.2", "r2", "c1"], ["x.3", null, "c2"], ["x.4", "r1", "c2"], ["x.5", "r1", "c1"]] as const)
        await store.commit({ appends: [{ streamId: `s-${type}`, expectedVersion: 0, events: [event(type, {}, { runId, correlationId })] }] });
      expect(await names({ runId: "r1" })).toEqual(["x.1", "x.4", "x.5"]);
      expect(await names({ correlationId: "c1" })).toEqual(["x.1", "x.2", "x.5"]);
      expect(await names({ runId: "r1", correlationId: "c1" })).toEqual(["x.1", "x.5"]);
      expect(await names({ runId: "r1", limit: 1 })).toEqual(["x.1"]);
      const first = (await store.readAll({ runId: "r1", limit: 1 }))[0]!.position;
      expect(await names({ runId: "r1", afterPosition: first, limit: 2 })).toEqual(["x.4", "x.5"]);
      expect(await names({ runId: "none" })).toEqual([]);
    });

    test("headPosition reports the maximum committed position, 0 when empty (#153)", async () => {
      const store = await open();
      // Shared assertions go through storeHeadPosition so stores omitting the optional
      // native query still pass via the readAll fallback; the native method is checked
      // separately whenever it exists.
      expect(await storeHeadPosition(store)).toBe(0);
      const first = await store.commit({ appends: [{ streamId: "h-a", expectedVersion: 0, events: [event("h.one"), event("h.two")] }] });
      expect(first.kind).toBe("committed");
      if (first.kind !== "committed") return;
      expect(await storeHeadPosition(store)).toBe(first.events.at(-1)!.position);
      if (store.headPosition) expect(await store.headPosition()).toBe(first.events.at(-1)!.position);
      const second = await store.commit({ appends: [{ streamId: "h-b", expectedVersion: 0, events: [event("h.three")] }] });
      expect(second.kind).toBe("committed");
      if (second.kind !== "committed") return;
      expect(await storeHeadPosition(store)).toBe(second.events.at(-1)!.position);
      if (store.headPosition) expect(await store.headPosition()).toBe(second.events.at(-1)!.position);
      expect(await storeHeadPosition(store)).toBe((await store.readAll()).at(-1)!.position);
    });

    test("invalid envelopes are rejected before anything is written", async () => {
      const store = await open();
      const bad = { ...event("ok.event"), correlationId: "" };
      const error = await store.commit({ appends: [{ streamId: "v", expectedVersion: 0, events: [event("ok.event"), bad] }] }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(EnvelopeValidationError);
      expect(await store.streamVersion("v")).toBe(0);
    });

    test("envelope carries semantic reference, component, fiber, and metadata through storage", async () => {
      const store = await open();
      const semanticRef = { namespace: "billing", id: "billing::Refund", kind: "Flow", source: { uri: "file:///domain/billing.sea", digest: "sha256:abc" }, projectionVersion: "1" };
      await store.commit({ appends: [{ streamId: "p", expectedVersion: 0, events: [event("refund.approved", { amount: 5 }, { semanticRef, componentId: "approver", fiberId: "f-1", causationId: "evt-0", metadata: { actor: "alice" } })] }] });
      const [stored] = await store.readStream("p");
      expect(stored).toMatchObject({ semanticRef, componentId: "approver", fiberId: "f-1", causationId: "evt-0", metadata: { actor: "alice" }, payload: { amount: 5 } });
    });
  });

  describe(`${name}: atomic decisions and idempotency (§10, §13.1)`, () => {
    test("events, records, outbox intents, and result commit together", async () => {
      const store = await open();
      const outcome = await store.commit({
        idempotency: { scope: "alice:approve", key: "k1", fingerprint: "f1" },
        appends: [{ streamId: "case-1", expectedVersion: 0, events: [event("case.approved")] }],
        records: [{ collection: "continuations", id: "c1", expectedVersion: 0, value: { status: "RESUMED" } }],
        outbox: [{ id: "ob-1", topic: "email", payload: { to: "x" } }],
        result: { approved: true },
      });
      expect(outcome).toMatchObject({ kind: "committed", result: { approved: true } });
      expect(await store.getRecord("continuations", "c1")).toMatchObject({ version: 1, value: { status: "RESUMED" } });
      expect(await store.listOutbox({ topic: "email" })).toHaveLength(1);
    });

    test("a failure in any part of a decision leaves none of it visible", async () => {
      const store = await open();
      await store.commit({ appends: [], records: [{ collection: "runs", id: "r1", expectedVersion: 0, value: { state: "running" } }] });
      const error = await store
        .commit({
          idempotency: { scope: "s", key: "k", fingerprint: "f" },
          appends: [{ streamId: "atomic", expectedVersion: 0, events: [event("a.one")] }],
          records: [{ collection: "runs", id: "r1", expectedVersion: 0, value: { state: "conflict" } }],
          outbox: [{ id: "ob-x", topic: "t", payload: null }],
          result: "never",
        })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RecordConflictError);
      expect(await store.streamVersion("atomic")).toBe(0);
      expect(await store.listOutbox()).toHaveLength(0);
      expect((await store.getRecord("runs", "r1"))!.value).toEqual({ state: "running" });
      const retry = await store.commit({ idempotency: { scope: "s", key: "k", fingerprint: "f" }, appends: [], result: "fresh" });
      expect(retry).toMatchObject({ kind: "committed", result: "fresh" });
    });

    test("repeating a committed idempotency key returns the recorded result without a new fact", async () => {
      const store = await open();
      const request = { idempotency: { scope: "alice:pay", key: "pay-1", fingerprint: "fp" }, appends: [{ streamId: "pay", expectedVersion: 0, events: [event("pay.requested")] }], result: { receipt: "r-1" } };
      const first = await store.commit(request);
      const second = await store.commit(request);
      expect(second.kind).toBe("duplicate");
      expect(second.result).toEqual({ receipt: "r-1" });
      expect(second.events.map((e) => e.eventId)).toEqual(first.events.map((e) => e.eventId));
      expect(await store.streamVersion("pay")).toBe(1);
    });

    if (options.commitBefore) test("expired admission leaves no facts and a live retry preserves idempotency", async () => {
      const store = await open();
      expect(store.commitBefore).toBeFunction();
      const request = {
        idempotency: { scope: "admission", key: "run", fingerprint: "verified" },
        appends: [{ streamId: "start", expectedVersion: 0, events: [event("run.started")] }],
        records: [{ collection: "runs", id: "r", expectedVersion: 0, value: {} }],
        outbox: [{ id: "execute-r", topic: "execute", payload: {} }],
      };
      await expect(store.commitBefore!(request, Date.now())).rejects.toBeInstanceOf(CommitDeadlineError);
      await expect(store.commitBefore!(request, Number.NaN)).rejects.toBeInstanceOf(CommitDeadlineError);
      expect(await store.readAll()).toHaveLength(0);
      expect(await store.getRecord("runs", "r")).toBeUndefined();
      expect(await store.listOutbox()).toHaveLength(0);

      const deadline = Date.now() + 60_000;
      const first = await store.commitBefore!(request, deadline);
      expect(first.kind).toBe("committed");
      expect(first.events[0]?.position).toBe(1);
      expect(await store.commitBefore!(request, deadline)).toMatchObject({ kind: "duplicate", events: first.events });
      await expect(store.commitBefore!(request, Date.now())).rejects.toBeInstanceOf(CommitDeadlineError);
      expect(await store.readAll()).toHaveLength(1);
      expect(await store.listOutbox()).toHaveLength(1);
    });

    test("reusing a key for a different request is rejected", async () => {
      const store = await open();
      await store.commit({ idempotency: { scope: "a", key: "k", fingerprint: "one" }, appends: [] });
      await expect(store.commit({ idempotency: { scope: "a", key: "k", fingerprint: "two" }, appends: [] })).rejects.toBeInstanceOf(IdempotencyMismatchError);
      const other = await store.commit({ idempotency: { scope: "b", key: "k", fingerprint: "two" }, appends: [] });
      expect(other.kind).toBe("committed");
    });

    test("getIdempotency reports presence and the stored fingerprint without comparing or writing", async () => {
      const store = await open();
      if (!store.getIdempotency) throw new Error("store does not implement getIdempotency (read-only idempotency lookup)");
      // Absent scope+key: undefined, and the lookup itself writes nothing (a later commit of the
      // same key is fresh, not a duplicate of a probe row).
      expect(await store.getIdempotency("alice:pay", "pay-epoch")).toBeUndefined();
      const first = await store.commit({ idempotency: { scope: "alice:pay", key: "pay-epoch", fingerprint: "fp-epoch" }, appends: [{ streamId: "pay", expectedVersion: 0, events: [event("pay.requested")] }], result: { receipt: "r-epoch" } });
      expect(first.kind).toBe("committed");
      const record = await store.getIdempotency("alice:pay", "pay-epoch");
      expect(record).toMatchObject({ scope: "alice:pay", key: "pay-epoch", fingerprint: "fp-epoch", result: { receipt: "r-epoch" }, eventIds: first.events.map((e) => e.eventId) });
      // Scope isolation: the same key under another scope is absent.
      expect(await store.getIdempotency("bob:pay", "pay-epoch")).toBeUndefined();
      expect(await store.getIdempotency("alice:pay", "other-key")).toBeUndefined();
      // A mismatched commit afterwards is still refused by fingerprint, and the stored record is
      // unchanged: getIdempotency is existence-only and never a dual-match or reinterpretation.
      await expect(store.commit({ idempotency: { scope: "alice:pay", key: "pay-epoch", fingerprint: "fp-other" }, appends: [] })).rejects.toBeInstanceOf(IdempotencyMismatchError);
      expect(await store.getIdempotency("alice:pay", "pay-epoch")).toMatchObject({ fingerprint: "fp-epoch", result: { receipt: "r-epoch" } });
    });

    test("listeners see events only after commit, in commit order, and never for failed decisions", async () => {
      const store = await open();
      const seen: StoredEvent[] = [];
      const stop = store.onCommitted((events) => seen.push(...events));
      await store.commit({ appends: [{ streamId: "l", expectedVersion: 0, events: [event("l.one"), event("l.two")] }] });
      await store.commit({ appends: [{ streamId: "l", expectedVersion: 0, events: [event("l.bad")] }] }).catch(() => {});
      stop();
      await store.commit({ appends: [{ streamId: "l", expectedVersion: 2, events: [event("l.after")] }] });
      expect(seen.map((e) => e.eventType)).toEqual(["l.one", "l.two"]);
    });
  });

  describe(`${name}: records`, () => {
    test("records are versioned by compare-and-swap and filterable by top-level fields", async () => {
      const store = await open();
      await store.commit({ appends: [], records: [{ collection: "c", id: "1", expectedVersion: 0, value: { status: "OPEN", run: "r" } }, { collection: "c", id: "2", expectedVersion: 0, value: { status: "RESUMED", run: "r" } }] });
      await store.commit({ appends: [], records: [{ collection: "c", id: "1", expectedVersion: 1, value: { status: "CANCELLED", run: "r" } }] });
      await expect(store.commit({ appends: [], records: [{ collection: "c", id: "1", expectedVersion: 1, value: { status: "X", run: "r" } }] })).rejects.toBeInstanceOf(RecordConflictError);
      await expect(store.commit({ appends: [], records: [{ collection: "c", id: "2", expectedVersion: 0, value: {} }] })).rejects.toBeInstanceOf(RecordConflictError);
      expect(await store.getRecord("c", "1")).toMatchObject({ version: 2, value: { status: "CANCELLED" } });
      expect((await store.listRecords("c", { status: "RESUMED" })).map((r) => r.id)).toEqual(["2"]);
      expect((await store.listRecords("c")).map((r) => r.id).sort()).toEqual(["1", "2"]);
      expect(await store.getRecord("c", "missing")).toBeUndefined();
    });
  });

  describe(`${name}: outbox (§11, §13.1)`, () => {
    test("claim, retry with backoff, deliver, and never re-deliver a delivered item", async () => {
      const store = await open();
      await store.commit({ appends: [], outbox: [{ id: "o1", topic: "rt", payload: { n: 1 } }, { id: "o2", topic: "rt", payload: { n: 2 } }, { id: "o3", topic: "other", payload: null }] });
      const claimed = await store.claimOutbox({ topic: "rt", now: 1000, limit: 10, leaseMs: 5000 });
      expect(claimed.map((i) => i.id)).toEqual(["o1", "o2"]);
      expect(claimed[0]!.attempts).toBe(1);
      expect(await store.claimOutbox({ topic: "rt", now: 1001, limit: 10, leaseMs: 5000 })).toHaveLength(0);
      await store.settleOutbox("o1", { kind: "delivered", receipt: { id: "rcpt" } });
      await store.settleOutbox("o2", { kind: "retry", error: "timeout", retryAt: 2000 });
      expect(await store.claimOutbox({ topic: "rt", now: 1500, limit: 10, leaseMs: 5000 })).toHaveLength(0);
      const again = await store.claimOutbox({ topic: "rt", now: 2000, limit: 10, leaseMs: 5000 });
      expect(again.map((i) => [i.id, i.attempts, i.lastError])).toEqual([["o2", 2, "timeout"]]);
      expect((await store.listOutbox({ status: "delivered" })).map((i) => [i.id, i.receipt])).toEqual([["o1", { id: "rcpt" }]]);
    });

    test("an expired claim lease makes the item claimable again", async () => {
      const store = await open();
      await store.commit({ appends: [], outbox: [{ id: "o1", topic: "t", payload: null }] });
      await store.claimOutbox({ topic: "t", now: 0, limit: 1, leaseMs: 100 });
      expect(await store.claimOutbox({ topic: "t", now: 50, limit: 1, leaseMs: 100 })).toHaveLength(0);
      expect(await store.claimOutbox({ topic: "t", now: 101, limit: 1, leaseMs: 100 })).toHaveLength(1);
    });

    if (options.fencedOutbox) test("fenced leases reject expired and superseded owners after reclaim", async () => {
      const store = await open();
      if (!store.claimOutboxLeased || !store.renewOutboxLease || !store.settleOutboxLease) throw new Error("store does not implement the fenced outbox lease extension");
      await store.commit({ appends: [], outbox: [{ id: "fenced", topic: "t", payload: null }] });
      const first = (await store.claimOutboxLeased({ topic: "t", ownerId: "worker-a", now: 0, limit: 1, leaseMs: 100 }))[0]!;
      expect(first.lease).toEqual({ ownerId: "worker-a", generation: 1, expiresAt: 100 });
      const oldLease = { id: first.id, ownerId: first.lease!.ownerId, generation: first.lease!.generation };
      expect(await store.renewOutboxLease({ ...oldLease, now: 100, leaseMs: 100 })).toBe(false);
      expect(await store.settleOutboxLease({ ...oldLease, now: 100 }, { kind: "delivered", receipt: "stale" })).toBe(false);

      const second = (await store.claimOutboxLeased({ topic: "t", ownerId: "worker-b", now: 101, limit: 1, leaseMs: 100 }))[0]!;
      expect(second.lease).toEqual({ ownerId: "worker-b", generation: 2, expiresAt: 201 });
      expect(await store.renewOutboxLease({ ...oldLease, now: 102, leaseMs: 100 })).toBe(false);
      expect(await store.settleOutboxLease({ ...oldLease, now: 102 }, { kind: "delivered", receipt: "stale" })).toBe(false);
      const currentLease = { id: second.id, ownerId: second.lease!.ownerId, generation: second.lease!.generation };
      expect(await store.renewOutboxLease({ ...currentLease, now: 150, leaseMs: 100 })).toBe(true);
      expect(await store.settleOutboxLease({ ...currentLease, now: 249 }, { kind: "delivered", receipt: "current" })).toBe(true);
      expect((await store.listOutbox({ status: "delivered" }))[0]).toMatchObject({ receipt: "current" });
    });

    if (options.fencedOutbox) test("manual requeue fences the active owner immediately", async () => {
      const store = await open();
      if (!store.claimOutboxLeased || !store.settleOutboxLease) throw new Error("store lacks fenced outbox lease methods");
      await store.commit({ appends: [], outbox: [{ id: "requeued", topic: "t", payload: null }] });
      const item = (await store.claimOutboxLeased({ topic: "t", ownerId: "worker-a", now: 0, limit: 1, leaseMs: 1000 }))[0]!;
      await store.requeueOutbox(item.id, 1);
      expect(await store.settleOutboxLease({ id: item.id, ownerId: "worker-a", generation: item.lease!.generation, now: 2 }, { kind: "delivered", receipt: null })).toBe(false);
      const replacement = (await store.claimOutboxLeased({ topic: "t", ownerId: "worker-b", now: 2, limit: 1, leaseMs: 1000 }))[0]!;
      expect(replacement.lease!.generation).toBeGreaterThan(item.lease!.generation);
    });

    if (options.fencedOutbox) test("concurrent fenced claimers receive disjoint items", async () => {
      const store = await open();
      if (!store.claimOutboxLeased) throw new Error("store does not implement the fenced outbox lease extension");
      await store.commit({ appends: [], outbox: [{ id: "a", topic: "t", payload: null }, { id: "b", topic: "t", payload: null }] });
      const [left, right] = await Promise.all([
        store.claimOutboxLeased({ topic: "t", ownerId: "left", now: 0, limit: 1, leaseMs: 100 }),
        store.claimOutboxLeased({ topic: "t", ownerId: "right", now: 0, limit: 1, leaseMs: 100 }),
      ]);
      expect([...left, ...right].map((item) => item.id).sort()).toEqual(["a", "b"]);
      expect(left[0]!.lease!.ownerId).not.toBe(right[0]!.lease!.ownerId);
    });

    if (options.fencedOutbox) test("legacy APIs cannot reclaim or settle a fenced row after requeue", async () => {
      const store = await open();
      if (!store.claimOutboxLeased) throw new Error("store does not implement the fenced outbox lease extension");
      await store.commit({ appends: [], outbox: [{ id: "mixed", topic: "t", payload: null }] });
      await store.claimOutboxLeased({ topic: "t", ownerId: "fenced-worker", now: 0, limit: 1, leaseMs: 100 });
      await store.requeueOutbox("mixed", 1);
      await expect(store.claimOutbox({ topic: "t", now: 1, limit: 1, leaseMs: 100 })).resolves.toHaveLength(0);
      await expect(store.settleOutbox("mixed", { kind: "delivered", receipt: "legacy-stale" })).rejects.toThrow(/fenced/);
      expect(await store.listOutbox({ status: "pending" })).toMatchObject([{ id: "mixed", attempts: 1 }]);
    });

    test("poisoned items stay visible until an operator requeues them", async () => {
      const store = await open();
      await store.commit({ appends: [], outbox: [{ id: "p1", topic: "t", payload: null }] });
      await store.claimOutbox({ topic: "t", now: 0, limit: 1, leaseMs: 10 });
      await store.settleOutbox("p1", { kind: "poisoned", error: "schema rejected" });
      expect(await store.claimOutbox({ topic: "t", now: 10_000, limit: 1, leaseMs: 10 })).toHaveLength(0);
      expect((await store.listOutbox({ status: "poisoned" }))[0]).toMatchObject({ id: "p1", lastError: "schema rejected" });
      await store.requeueOutbox("p1", 20_000);
      expect(await store.claimOutbox({ topic: "t", now: 20_000, limit: 1, leaseMs: 10 })).toHaveLength(1);
    });

    test("an outbox id is unique: re-adding it in a later decision is rejected", async () => {
      const store = await open();
      await store.commit({ appends: [], outbox: [{ id: "u1", topic: "t", payload: null }] });
      await expect(store.commit({ appends: [], outbox: [{ id: "u1", topic: "t", payload: null }] })).rejects.toThrow();
    });
  });

  describe(`${name}: projection checkpoints (§11)`, () => {
    test("state and checkpoint commit together; a stale fromPosition is rejected", async () => {
      const store = await open();
      expect(await store.getProjection("p")).toBeUndefined();
      await store.commitProjection({ name: "p", version: "1", fromPosition: 0, toPosition: 3, writes: [{ key: "a", value: 1 }, { key: "b", value: 2 }] });
      expect(await store.getProjection("p")).toMatchObject({ position: 3, version: "1", status: "ok", error: null });
      await expect(store.commitProjection({ name: "p", version: "1", fromPosition: 0, toPosition: 4, writes: [{ key: "a", value: 99 }] })).rejects.toBeInstanceOf(CheckpointConflictError);
      expect(await store.readProjection("p", "a")).toBe(1);
      await store.commitProjection({ name: "p", version: "1", fromPosition: 3, toPosition: 5, writes: [{ key: "b", value: null }] });
      expect(await store.listProjection("p")).toEqual([{ key: "a", value: 1 }]);
    });

    test("listProjection and listRecords are ordered by key and id regardless of write order", async () => {
      const store = await open();
      await store.commitProjection({ name: "o", version: "1", fromPosition: 0, toPosition: 1, writes: [{ key: "zeta", value: 1 }, { key: "Alpha", value: 2 }, { key: "\u{1F600}", value: 3 }, { key: "alpha", value: 4 }, { key: "\uFF21", value: 5 }] });
      expect((await store.listProjection("o")).map((e) => e.key)).toEqual(["Alpha", "alpha", "zeta", "\uFF21", "\u{1F600}"]);
      await store.commit({ appends: [], records: ["z", "B", "a"].map((id) => ({ collection: "ord", id, expectedVersion: 0, value: {} })) });
      expect((await store.listRecords("ord")).map((r) => r.id)).toEqual(["B", "a", "z"]);
    });

    test("failure records an error without advancing; reset removes derived state", async () => {
      const store = await open();
      await store.commitProjection({ name: "p", version: "1", fromPosition: 0, toPosition: 2, writes: [{ key: "k", value: "v" }] });
      await store.failProjection("p", { position: 3, eventId: "e3", message: "bad payload" });
      expect(await store.getProjection("p")).toMatchObject({ position: 2, status: "error", error: { position: 3, eventId: "e3", message: "bad payload" } });
      await store.resetProjection("p");
      expect(await store.getProjection("p")).toBeUndefined();
      expect(await store.listProjection("p")).toEqual([]);
    });

    test("readProjectionSnapshot returns rows with a checkpoint never ahead of them (DEBT-021)", async () => {
      const store = await open();
      if (!store.readProjectionSnapshot) throw new Error("store must implement readProjectionSnapshot");
      // Unknown projection: no checkpoint, no rows.
      const empty = await store.readProjectionSnapshot("absent");
      expect(empty.checkpoint).toBeUndefined();
      expect(empty.rows).toEqual([]);
      // Rows and checkpoint agree after a fold, in code-point order.
      await store.commitProjection({ name: "s", version: "1", fromPosition: 0, toPosition: 3, writes: [{ key: "zeta", value: 1 }, { key: "Alpha", value: 2 }] });
      const snapshot = await store.readProjectionSnapshot("s");
      expect(snapshot.checkpoint).toMatchObject({ name: "s", version: "1", position: 3, status: "ok", error: null });
      expect(snapshot.rows).toEqual([{ key: "Alpha", value: 2 }, { key: "zeta", value: 1 }]);
      // An advanced fold with all rows deleted still reports the fold position with empty rows —
      // the checkpoint describes the fold that produced them, and [] is that state.
      await store.commitProjection({ name: "s", version: "1", fromPosition: 3, toPosition: 5, writes: [{ key: "zeta", value: null }, { key: "Alpha", value: null }] });
      const emptied = await store.readProjectionSnapshot("s");
      expect(emptied.checkpoint).toMatchObject({ position: 5, status: "ok" });
      expect(emptied.rows).toEqual([]);
      // An errored projection reports its recorded error without advancing.
      await store.commitProjection({ name: "s", version: "1", fromPosition: 5, toPosition: 6, writes: [{ key: "k", value: 1 }] });
      await store.failProjection("s", { position: 7, eventId: "e7", message: "bad" });
      const errored = await store.readProjectionSnapshot("s");
      expect(errored.checkpoint).toMatchObject({ position: 6, status: "error", error: { position: 7, message: "bad" } });
      expect(errored.rows).toEqual([{ key: "k", value: 1 }]);
    });
  });

  describe(`${name}: blobs and erasure (§13.1, §32)`, () => {
    test("blobs are content addressed and idempotent", async () => {
      const store = await open();
      const bytes = new TextEncoder().encode("hello artifact");
      const hash = await store.putBlob(bytes);
      expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(await store.putBlob(bytes)).toBe(hash);
      expect(new TextDecoder().decode(await store.getBlob(hash))).toBe("hello artifact");
      await store.deleteBlob(hash);
      expect(await store.getBlob(hash)).toBeUndefined();
    });

    test("erasure removes payload content, keeps the envelope, and records a tombstone event", async () => {
      const store = await open();
      const { events } = await store.commit({ appends: [{ streamId: "pii", expectedVersion: 0, events: [event("user.registered", { email: "a@example.com" })] }] });
      const id = events[0]!.eventId;
      await store.erasePayload(id, "gdpr-art-17", "operator-1");
      const erased = await store.getEvent(id);
      expect(erased).toMatchObject({ eventId: id, eventType: "user.registered", streamSequence: 1, payload: null, erasure: { reason: "gdpr-art-17" } });
      const tombstones = await store.readStream("$erasures");
      expect(tombstones.map((e) => [e.eventType, e.payload])).toEqual([["erasure.recorded", { eventId: id, reason: "gdpr-art-17", actorId: "operator-1" }]]);
      // The tombstone is a runtime-originated record (the store erases on the runtime's behalf), so
      // it carries the runtime's own standing like every other runtime-originated event.
      expect((tombstones[0]!.metadata as { standing?: string } | null)?.standing).toBe("enforcement");
      expect(JSON.stringify(await store.readAll())).not.toContain("a@example.com");
    });

    test("erasure redacts idempotency result snapshots derived from the erased event or its stream", async () => {
      const store = await open();
      // Two decisions whose recorded results copy event content: a transition snapshot (the
      // continuation shape) and a fold snapshot taken on the same stream (the updateState shape —
      // its result folds the stream's earlier events, including the soon-to-be-erased one).
      const { events } = await store.commit({
        idempotency: { scope: "actor:continuation.resume", key: "k1", fingerprint: "f1" },
        appends: [{ streamId: "cont-1", expectedVersion: 0, events: [event("continuation.resumed", { input: { secret: "s3cr3t" } })] }],
        result: { id: "cont-1", payload: { secret: "s3cr3t" } },
      });
      await store.commit({
        idempotency: { scope: "actor:run.state.update", key: "k2", fingerprint: "f2" },
        appends: [{ streamId: "cont-1", expectedVersion: 1, events: [event("state.changed", { snapshot: { v: 2 } })] }],
        result: { state: { v: 2, prior: "s3cr3t" }, version: 2 },
      });
      // An unrelated row that references nothing erased.
      await store.commit({ idempotency: { scope: "other", key: "k3", fingerprint: "f3" }, appends: [], result: { keep: true } });

      expect(await store.commit({ idempotency: { scope: "actor:continuation.resume", key: "k1", fingerprint: "f1" }, appends: [] })).toMatchObject({ kind: "duplicate", result: { payload: { secret: "s3cr3t" } } });

      await store.erasePayload(events[0]!.eventId, "dsar", "operator-1");

      // Replay after erasure returns the tombstone, never the recorded content; re-replaying the
      // request is deterministic (the same tombstone), and nothing discloses the secret.
      const replayAfter = await store.commit({ idempotency: { scope: "actor:continuation.resume", key: "k1", fingerprint: "f1" }, appends: [] });
      expect(replayAfter.kind).toBe("duplicate");
      expect(JSON.stringify(replayAfter.result)).toContain("__erased");
      expect(JSON.stringify(replayAfter)).not.toContain("s3cr3t");
      // The fold-shaped snapshot on the same stream is redacted too: erasure of any event on the
      // stream makes a stored fold a derived copy of erased content.
      const foldReplay = await store.commit({ idempotency: { scope: "actor:run.state.update", key: "k2", fingerprint: "f2" }, appends: [] });
      expect(JSON.stringify(foldReplay.result)).toContain("__erased");
      expect(JSON.stringify(foldReplay)).not.toContain("s3cr3t");
      // Unrelated idempotency rows are untouched.
      const unrelated = await store.commit({ idempotency: { scope: "other", key: "k3", fingerprint: "f3" }, appends: [] });
      expect(unrelated).toMatchObject({ kind: "duplicate", result: { keep: true } });
    });
  });

  if (options.persistent) {
    describe(`${name}: durability (§13.1, §31.2)`, () => {
      test("everything committed survives reopen; nothing uncommitted appears", async () => {
        const handle = await factory();
        handles.push(handle);
        await handle.store.commit({
          idempotency: { scope: "s", key: "k", fingerprint: "f" },
          appends: [{ streamId: "d", expectedVersion: 0, events: [event("d.one")] }],
          records: [{ collection: "runs", id: "r", expectedVersion: 0, value: { ok: true } }],
          outbox: [{ id: "o", topic: "t", payload: 1 }],
          result: "done",
        });
        await handle.store.commit({ appends: [{ streamId: "d", expectedVersion: 0, events: [event("d.lost")] }] }).catch(() => {});
        await handle.store.commitProjection({ name: "p", version: "1", fromPosition: 0, toPosition: 1, writes: [{ key: "x", value: 1 }] });
        const reopened = await handle.reopen!();
        expect((await reopened.readStream("d")).map((e) => e.eventType)).toEqual(["d.one"]);
        expect(await reopened.getRecord("runs", "r")).toMatchObject({ version: 1 });
        expect(await reopened.listOutbox()).toHaveLength(1);
        expect(await reopened.getProjection("p")).toMatchObject({ position: 1 });
        const replay = await reopened.commit({ idempotency: { scope: "s", key: "k", fingerprint: "f" }, appends: [{ streamId: "d", expectedVersion: 0, events: [event("d.one")] }], result: "done" });
        expect(replay).toMatchObject({ kind: "duplicate", result: "done" });
      });
    });
  }
}

// ── RLM provider-stop conformance (ADR-0014) ────────────────────────────────────────────────────────────────
//
// The provider port requires `cancel` to be idempotent and sticky on the child run id, because the runtime delivers a
// stop at least once: a settlement record that fails to commit is retried from committed state, so the same stop can be
// attempted twice. Nothing enforced that requirement before this kit. A provider runs it in its own test process.
// The kit does not import the port's type, so it cannot create a package cycle with `runtime-api`; `runtime-api` proves
// the alignment by assigning a real provider to `RlmCancelPort` in its own test.

/** The one method this kit checks. A provider satisfies it structurally. */
export interface RlmCancelPort {
  cancel(runId: string, reason: string): Promise<void>;
}

export interface RlmProviderKitOptions {
  /** The child run id the repeat and unknown-run checks use. Defaults to a fresh id, so two runs cannot collide. */
  readonly runId?: string;
  /** The reason passed to `cancel`. Defaults to the kit's own wording. */
  readonly reason?: string;
  /**
   * Try to start `runId` after a cancel for it has been recorded, and resolve `true` when the provider started it.
   * Required, because stickiness is the half of the obligation a duplicate-cancel check cannot see.
   */
  readonly attemptStart: (runId: string) => Promise<boolean>;
}

/** One unmet expectation, named. An empty list means the provider meets the obligation. */
export interface RlmProviderFinding {
  readonly expectation: string;
  readonly detail: string;
}

/**
 * Check a provider's stop behaviour without asserting: repeats are harmless, an unknown run is tolerated, and a stop
 * recorded before a start prevents it. Returns every unmet expectation, so a caller can report without throwing.
 */
export async function checkRlmCancelPort(port: RlmCancelPort, options: RlmProviderKitOptions): Promise<readonly RlmProviderFinding[]> {
  const runId = options.runId ?? `conformance-${crypto.randomUUID()}`;
  const reason = options.reason ?? "conformance check";
  const findings: RlmProviderFinding[] = [];

  try {
    await port.cancel(runId, reason);
    await port.cancel(runId, reason);
  } catch (error) {
    findings.push({ expectation: "a repeated stop for one child run is a no-op, not an error", detail: error instanceof Error ? error.message : String(error) });
  }

  const unknown = `conformance-unknown-${crypto.randomUUID()}`;
  try {
    await port.cancel(unknown, reason);
  } catch (error) {
    findings.push({ expectation: "a stop for a run the provider never saw resolves rather than throwing", detail: error instanceof Error ? error.message : String(error) });
  }

  const sticky = `conformance-sticky-${crypto.randomUUID()}`;
  try {
    await port.cancel(sticky, reason);
    if (await options.attemptStart(sticky)) {
      findings.push({ expectation: "a stop recorded before the run starts is sticky: the later start does not happen", detail: "the provider started a run it had already been told to stop" });
    }
  } catch (error) {
    findings.push({ expectation: "a stop recorded before the run starts is sticky: the later start does not happen", detail: error instanceof Error ? error.message : String(error) });
  }

  return findings;
}

/** Register the checks as tests, so a provider runs them inside its own suite and fails naming the expectation. */
export function rlmProviderConformance(name: string, port: RlmCancelPort, options: RlmProviderKitOptions): void {
  describe(`RLM provider stop: ${name}`, () => {
    test("meets the cancellation obligation (ADR-0014)", async () => {
      expect(await checkRlmCancelPort(port, options)).toEqual([]);
    });
  });
}
