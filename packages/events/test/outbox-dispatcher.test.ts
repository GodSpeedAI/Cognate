// CG-CMT-002: outbox delivery is at least once, bounded, deduplicated by stable id, and never silently drops (spec §11, §13.1).
import { afterEach, describe, expect, test } from "bun:test";
import type { DurableStore, OutboxItem } from "../src/index.ts";
import { OutboxDispatcher, PermanentDeliveryError } from "../src/index.ts";
import { storeCases } from "../../../tests/support/stores.ts";

for (const storeCase of storeCases) {
  describe(`outbox dispatcher on ${storeCase.name}`, () => {
    const cleanups: (() => Promise<void>)[] = [];
    afterEach(async () => {
      for (const cleanup of cleanups.splice(0)) await cleanup();
    });
    const open = async () => {
      const handle = await storeCase.open();
      cleanups.push(handle.dispose);
      return handle;
    };
    const intents = (store: DurableStore, ...ids: string[]) => store.commit({ appends: [], outbox: ids.map((id) => ({ id, topic: "mail", payload: { id } })) });

    test("delivers committed intents once and records receipts", async () => {
      const { store } = await open();
      await intents(store, "m1", "m2");
      const seen: string[] = [];
      const dispatcher = new OutboxDispatcher(store, { topic: "mail", backoff: { baseMs: 10, maxMs: 100, maxAttempts: 3 }, now: () => 0, deliver: async (item) => (seen.push(item.id), { accepted: item.id }) });
      expect(await dispatcher.drain()).toEqual({ delivered: ["m1", "m2"], retried: [], poisoned: [] });
      expect(await dispatcher.drain()).toEqual({ delivered: [], retried: [], poisoned: [] });
      expect(seen).toEqual(["m1", "m2"]);
      expect((await store.listOutbox({ status: "delivered" })).map((i) => i.receipt)).toEqual([{ accepted: "m1" }, { accepted: "m2" }]);
    });

    /** The store, with something else in place of its settling. */
    const settling = (store: DurableStore, instead: (settle: () => Promise<unknown>) => Promise<unknown>) => new Proxy(store, { get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== "function") return value;
      return key === "settleOutboxLease" || key === "settleOutbox" ? (...given: unknown[]) => instead(async () => value.apply(target, given)) : value.bind(target);
    } }) as DurableStore;
    const backoff = { baseMs: 10, maxMs: 100, maxAttempts: 3 };

    test("work that is done is settled although the store fails for a moment, and is not done again", async () => {
      const { store } = await open();
      await intents(store, "m1", "m2");
      let settled = 0, delivered = 0;
      const busy = settling(store, async (settle) => { if (settled++ < 2) throw new Error("busy"); return settle(); });
      expect(await new OutboxDispatcher(busy, { topic: "mail", backoff, deliver: async () => { delivered++; return null; } }).drain()).toEqual({ delivered: ["m1", "m2"], retried: [], poisoned: [] });
      expect([settled, delivered]).toEqual([4, 2]);
    });

    test("a settlement whose answer got lost is reported as what it was", async () => {
      const { store } = await open();
      for (const fails of [false, true]) {
        const id = fails ? "to retry" : "to deliver";
        await intents(store, id);
        let settled = 0;
        const deaf = settling(store, async (settle) => { const answer = await settle(); if (settled++ === 0) throw new Error("the answer got lost"); return answer; });
        const report = await new OutboxDispatcher(deaf, { topic: "mail", backoff: { ...backoff, baseMs: 60_000, maxMs: 60_000 }, deliver: async () => { if (fails) throw new Error("no"); return null; } }).drain();
        expect([report.delivered, report.retried.map((one) => one.id), report.lost]).toEqual(fails ? [[], [id], undefined] : [[id], [], undefined]);
      }
    });

    test("a store that stays broken, or never answers, is reported well before the lease is over", async () => {
      const { store } = await open();
      await intents(store, "m1", "m2");
      const from = performance.now();
      const never = (first: string) => { let settled = 0; return settling(store, () => (settled++ === 0 ? Promise.reject(new Error(first)) : new Promise(() => {}))); };
      await expect(new OutboxDispatcher(settling(store, async () => { throw new Error("gone"); }), { topic: "mail", batchSize: 1, leaseMs: 300, backoff, deliver: async () => null }).drain()).rejects.toThrow("gone");
      await expect(new OutboxDispatcher(never("gone too"), { topic: "mail", batchSize: 1, leaseMs: 300, backoff, deliver: async () => null }).drain()).rejects.toThrow("gone too");
      expect(performance.now() - from).toBeLessThan(290);
    });

    test("a look at an empty queue asks once, however many slots there are, and a full one still uses them all", async () => {
      const { store } = await open();
      if (!store.claimOutboxLeased) return;
      let asked = 0, working = 0, most = 0;
      const counted = new Proxy(store, { get(target, key) { const value = Reflect.get(target, key, target) as unknown; if (key === "claimOutboxLeased") asked++; return typeof value === "function" ? value.bind(target) : value; } }) as DurableStore;
      const dispatcher = new OutboxDispatcher(counted, { topic: "mail", concurrency: 16, backoff, deliver: async () => { most = Math.max(most, ++working); await new Promise((resolve) => setTimeout(resolve, 100)); working--; return null; } });
      const idle = asked; await dispatcher.drain(); const forNothing = asked - idle;
      asked = 0; await new OutboxDispatcher(counted, { topic: "mail", backoff, deliver: async () => null }).drain();
      expect(forNothing).toBe(asked);
      await intents(store, ...Array.from({ length: 16 }, (_, n) => `m${n}`));
      expect((await dispatcher.drain()).delivered).toHaveLength(16);
      expect(most).toBe(16);
    });

    test("retains serial delivery with an older adapter that lacks fenced methods", async () => {
      const { store } = await open();
      await intents(store, "legacy");
      const legacy = new Proxy(store, { get(target, key) {
        if (key === "claimOutboxLeased" || key === "renewOutboxLease" || key === "settleOutboxLease") return undefined;
        return Reflect.get(target, key, target);
      } }) as DurableStore;
      const dispatcher = new OutboxDispatcher(legacy, { topic: "mail", backoff: { baseMs: 10, maxMs: 100, maxAttempts: 3 }, now: () => 0, deliver: async (item) => ({ accepted: item.id }) });
      expect(await dispatcher.drain()).toEqual({ delivered: ["legacy"], retried: [], poisoned: [] });
      await intents(store, "legacy-parallel");
      const parallel = new OutboxDispatcher(legacy, { topic: "mail", concurrency: 2, backoff: { baseMs: 10, maxMs: 100, maxAttempts: 3 }, now: () => 0, deliver: async () => null });
      await expect(parallel.drain()).rejects.toThrow("requires fenced lease support");
    });

    test("uses fenced leases, renews active deliveries, and bounds parallel work", async () => {
      const { store } = await open();
      await intents(store, "m1", "m2");
      let active = 0;
      let maximum = 0;
      let renewals = 0;
      const renew = store.renewOutboxLease!.bind(store);
      const instrumented = new Proxy(store, { get(target, key) { if (key === "renewOutboxLease") return async (...args: Parameters<typeof renew>) => { renewals++; return renew(...args); }; return Reflect.get(target, key, target); } });
      const dispatcher = new OutboxDispatcher(instrumented, { topic: "mail", concurrency: 2, leaseMs: 15, backoff: { baseMs: 10, maxMs: 100, maxAttempts: 3 }, now: () => 0, deliver: async (item) => {
        active++;
        maximum = Math.max(maximum, active);
        await Bun.sleep(40);
        active--;
        return { accepted: item.id };
      } });
      expect(await dispatcher.drain()).toMatchObject({ delivered: ["m1", "m2"] });
      expect(maximum).toBe(2);
      expect(renewals).toBeGreaterThan(0);
      expect((await store.listOutbox({ status: "delivered" })).map((item) => item.receipt)).toEqual([{ accepted: "m1" }, { accepted: "m2" }]);
    });

    test("waits for sibling workers after a transient claim failure", async () => {
      const { store } = await open();
      await intents(store, "sibling");
      const claim = store.claimOutboxLeased!.bind(store);
      let claims = 0;
      const instrumented = new Proxy(store, { get(target, key) {
        if (key === "claimOutboxLeased") return async (...args: Parameters<typeof claim>) => {
          claims++;
          if (claims === 1) throw new Error("transient claim failure");
          return claim(...args);
        };
        return Reflect.get(target, key, target);
      } });
      let releaseSibling!: () => void;
      let markSiblingStarted!: () => void;
      const siblingStarted = new Promise<void>((resolve) => { markSiblingStarted = resolve; });
      let siblingSettled = false;
      const dispatcher = new OutboxDispatcher(instrumented, {
        topic: "mail",
        concurrency: 2,
        batchSize: 2,
        backoff: { baseMs: 10, maxMs: 100, maxAttempts: 3 },
        deliver: async () => {
          markSiblingStarted();
          await new Promise<void>((resolve) => { releaseSibling = resolve; });
          siblingSettled = true;
          return { accepted: true };
        },
      });

      let drainRejected = false;
      const observed = dispatcher.drain().catch((error: unknown) => { drainRejected = true; throw error; });
      await siblingStarted;
      await Bun.sleep(10);
      expect(drainRejected).toBe(false);
      releaseSibling();
      await expect(observed).rejects.toThrow("transient claim failure");
      expect(siblingSettled).toBe(true);
      expect(await store.listOutbox({ status: "delivered" })).toHaveLength(1);
    });

    test("overlapping drains share capacity and admit newly queued work", async () => {
      const { store } = await open();
      await intents(store, "slow");
      const started: string[] = [];
      const releases = new Map<string, () => void>();
      const entered = new Map<string, () => void>();
      const waitFor = (id: string) => new Promise<void>((resolve) => entered.set(id, resolve));
      const dispatcher = new OutboxDispatcher(store, { topic: "mail", concurrency: 2, batchSize: 1, leaseMs: 1_000, backoff: { baseMs: 10, maxMs: 100, maxAttempts: 3 }, deliver: async (item) => {
        started.push(item.id);
        entered.get(item.id)?.();
        await new Promise<void>((resolve) => releases.set(item.id, resolve));
        return item.id;
      } });

      const slowStarted = waitFor("slow");
      const firstDrain = dispatcher.drain();
      await slowStarted;
      await intents(store, "queued");
      const queuedStarted = waitFor("queued");
      const secondDrain = dispatcher.drain();
      await queuedStarted;
      expect(started).toEqual(["slow", "queued"]);
      releases.get("slow")?.();
      releases.get("queued")?.();
      expect(await firstDrain).toMatchObject({ delivered: ["slow"] });
      expect(await secondDrain).toMatchObject({ delivered: ["queued"] });
    });

    test("a completed slot refills before another delivery finishes", async () => {
      const { store } = await open();
      await intents(store, "first", "second", "third");
      const started: string[] = [];
      const releases = new Map<string, () => void>();
      const entered = new Map<string, () => void>();
      const waitFor = (id: string) => new Promise<void>((resolve) => entered.set(id, resolve));
      const dispatcher = new OutboxDispatcher(store, { topic: "mail", concurrency: 2, leaseMs: 1_000, backoff: { baseMs: 10, maxMs: 100, maxAttempts: 3 }, deliver: async (item) => {
        started.push(item.id);
        entered.get(item.id)?.();
        await new Promise<void>((resolve) => releases.set(item.id, resolve));
        return item.id;
      } });

      const firstStarted = waitFor("first");
      const secondStarted = waitFor("second");
      const thirdStarted = waitFor("third");
      const draining = dispatcher.drain();
      await firstStarted;
      await secondStarted;
      releases.get("first")?.();
      await thirdStarted;
      expect(started).toEqual(["first", "second", "third"]);
      releases.get("second")?.();
      releases.get("third")?.();
      expect(await draining).toMatchObject({ delivered: ["first", "second", "third"] });
    });

    test("aborts and reports delivery when a fenced claim is superseded", async () => {
      const { store } = await open();
      if (!store.requeueOutbox || !store.claimOutboxLeased) throw new Error("store lacks fenced outbox leases");
      await intents(store, "lost");
      let started!: () => void;
      const didStart = new Promise<void>((resolve) => { started = resolve; });
      let signal: AbortSignal | undefined;
      const dispatcher = new OutboxDispatcher(store, { topic: "mail", concurrency: 1, batchSize: 1, leaseMs: 150, backoff: { baseMs: 10, maxMs: 100, maxAttempts: 3 }, now: () => Date.now(), deliver: async (_item, deliverySignal) => {
        signal = deliverySignal;
        started();
        await new Promise<void>((resolve) => {
          if (deliverySignal.aborted) resolve();
          else deliverySignal.addEventListener("abort", () => resolve(), { once: true });
        });
        return "late";
      } });
      const draining = dispatcher.drain();
      await didStart;
      await store.requeueOutbox("lost", Date.now());
      await Bun.sleep(100);
      expect(signal?.aborted).toBe(true);
      expect(await draining).toMatchObject({ lost: ["lost"] });
      expect((await store.listOutbox({ status: "delivered" }))).toHaveLength(0);
    });

    test("transient failures retry with bounded exponential backoff, then poison", async () => {
      const { store } = await open();
      await intents(store, "flaky");
      let clock = 0;
      const attempts: number[] = [];
      const dispatcher = new OutboxDispatcher(store, { topic: "mail", backoff: { baseMs: 100, maxMs: 250, maxAttempts: 4 }, now: () => clock, deliver: async (item: OutboxItem) => { attempts.push(item.attempts); throw new Error("503"); } });
      expect((await dispatcher.drain()).retried).toEqual([{ id: "flaky", retryAt: 100 }]);
      expect((await dispatcher.drain()).retried).toEqual([]);
      clock = 100;
      expect((await dispatcher.drain()).retried).toEqual([{ id: "flaky", retryAt: 300 }]);
      clock = 300;
      expect((await dispatcher.drain()).retried).toEqual([{ id: "flaky", retryAt: 550 }]);
      clock = 550;
      expect(await dispatcher.drain()).toEqual({ delivered: [], retried: [], poisoned: ["flaky"] });
      expect(attempts).toEqual([1, 2, 3, 4]);
      expect((await store.listOutbox({ status: "poisoned" }))[0]).toMatchObject({ id: "flaky", lastError: "503" });
    });

    test("a permanent failure poisons immediately and waits for operator replay", async () => {
      const { store } = await open();
      await intents(store, "bad");
      let reject = true;
      const dispatcher = new OutboxDispatcher(store, { topic: "mail", backoff: { baseMs: 1, maxMs: 1, maxAttempts: 10 }, now: () => 0, deliver: async () => { if (reject) throw new PermanentDeliveryError("schema"); return "ok"; } });
      expect((await dispatcher.drain()).poisoned).toEqual(["bad"]);
      reject = false;
      expect((await dispatcher.drain()).delivered).toEqual([]);
      await store.requeueOutbox("bad", 0);
      expect((await dispatcher.drain()).delivered).toEqual(["bad"]);
    });

    test("an item delivered by a crashed dispatcher is redelivered with the same id (at least once)", async () => {
      const { store } = await open();
      await intents(store, "once");
      const received: string[] = [];
      await store.claimOutbox({ topic: "mail", now: 0, limit: 10, leaseMs: 50 });
      received.push("once");
      const dispatcher = new OutboxDispatcher(store, { topic: "mail", leaseMs: 50, backoff: { baseMs: 1, maxMs: 1, maxAttempts: 3 }, now: () => 51, deliver: async (item) => (received.push(item.id), "ok") });
      expect((await dispatcher.drain()).delivered).toEqual(["once"]);
      expect(received).toEqual(["once", "once"]);
    });
  });
}
