import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { openSqliteStore } from "@godspeedai/cognate-store-sqlite";
import { createRuntime } from "../src/index.ts";

const allow = { authorize: () => ({ allow: true }) } as never;

test("idle says what it still waits for", async () => {
  let finish = () => {};
  const working = new Promise<void>((resolve) => { finish = resolve; });
  const runtime = await createRuntime({ store: ":memory:", policy: allow, actions: allow, agents: [{ id: "slow", version: "1.0.0", run: async () => { await working; return {}; } }] });
  try {
    const { runId } = await runtime.service.startRun({ actor: { id: "u", kind: "user" }, tenant: "local" }, { agent: "slow", input: {}, idempotencyKey: randomUUID() });
    await expect(runtime.idle(100)).rejects.toThrow(`waiting for runs: ${runId}`);
    finish();
    await runtime.idle();
  } finally {
    finish();
    await runtime.close();
  }
});

/** The safety net looks at the queue again before a slow store has answered the last time. That is not work. */
test("idle ends on a slow machine too", async () => {
  const folder = await mkdtemp(join(tmpdir(), "idle-")), inner = openSqliteStore({ path: join(folder, "store.sqlite") });
  const store = new Proxy(inner, { get(target, key) {
    const value = Reflect.get(target, key, target) as unknown;
    if (typeof value !== "function") return value;
    return key === "claimOutboxLeased" ? async (...given: unknown[]) => { await Bun.sleep(8); return value.apply(target, given); } : value.bind(target);
  } }) as typeof inner;
  const runtime = await createRuntime({ store: { store }, policy: allow, actions: allow, tickMs: 1, agents: [{ id: "quick", version: "1.0.0", run: async () => ({}) }] });
  try {
    const caller = { actor: { id: "u", kind: "user" as const }, tenant: "local" };
    const { runId } = await runtime.service.startRun(caller, { agent: "quick", input: {}, idempotencyKey: randomUUID() });
    await runtime.idle(5_000);
    expect((await runtime.service.getRun(caller, { runId })).status).toBe("completed");
  } finally {
    await runtime.close();
    await inner.close();
    await rm(folder, { recursive: true, force: true });
  }
}, 20_000);

/** One place, and a safety net that comes too late to help. */
test("work that finds the only place taken by a look at another queue is called again", async () => {
  const folder = await mkdtemp(join(tmpdir(), "place-")), inner = openSqliteStore({ path: join(folder, "store.sqlite") });
  let looking = () => {};
  const looked = new Promise<void>((resolve) => { looking = resolve; });
  const store = new Proxy(inner, { get(target, key) {
    const value = Reflect.get(target, key, target) as unknown;
    if (typeof value !== "function") return value;
    return key === "claimOutboxLeased" ? async (options: { topic: string }) => {
      const found = await value.call(target, options);
      if (options.topic === "continuation.resume") { looking(); await Bun.sleep(100); }
      return found;
    } : value.bind(target);
  } }) as typeof inner;
  const runtime = await createRuntime({ store: { store }, policy: allow, actions: allow, tickMs: 60_000, execution: { maxConcurrentRuns: 1 }, agents: [{ id: "quick", version: "1.0.0", run: async () => ({}) }] });
  try {
    // The runs are looked at first, so this look was turned away once.
    expect(await Promise.race([looked.then(() => "looked"), Bun.sleep(5_000)])).toBe("looked");
    const caller = { actor: { id: "u", kind: "user" as const }, tenant: "local" };
    const { runId } = await runtime.service.startRun(caller, { agent: "quick", input: {}, idempotencyKey: randomUUID() });
    const status = async () => (await runtime.service.getRun(caller, { runId })).status;
    for (let i = 0; i < 500 && (await status()) !== "completed"; i++) await Bun.sleep(10);
    expect(await status()).toBe("completed");
  } finally {
    await runtime.close();
    await inner.close();
    await rm(folder, { recursive: true, force: true });
  }
}, 20_000);
