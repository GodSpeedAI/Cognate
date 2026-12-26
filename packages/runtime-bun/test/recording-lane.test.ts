import { expect, test } from "bun:test";
import type { AgentDefinition, Caller } from "@godspeedai/cognate-runtime-api";
import { ExecutionSlots } from "../src/execution-slots.ts";
import { createRuntime } from "../src/index.ts";

const caller: Caller = { tenant: "t", actor: { id: "u", kind: "user" } };
const policy = { authorize: () => ({ allow: true }) } as never, actions = { authorize: () => ({ allow: true }) } as never;

/** Runs `use` while an agent holds the only slot. */
async function busy(records: true | undefined, use: (x: { start: (agent: string, input: unknown) => Promise<string>; status: (runId: string) => Promise<string>; free: () => void; settled: (runId: string) => Promise<string> }) => Promise<void>, keys: (run: { agent: string; input: unknown }) => string[] = () => []) {
  let free!: () => void; const gate = new Promise<void>((go) => { free = go; });
  const worker: AgentDefinition = { id: "agent.worker", version: "1.0.0", async run(input, ctx) { return ctx.step("work", async () => { await gate; return input; }); } };
  const scribe: AgentDefinition = { id: "agent.scribe", version: "1.0.0", ...(records ? { records } : {}), async run(input, ctx) {
    const what = (input as { try?: string }).try;
    if (what === "invoke") return ctx.invoke("some.capability", {});
    if (what === "wait") return ctx.waitFor("x", { type: "t", condition: { kind: "t" }, payload: null });
    if (what === "offer") return ctx.invokeRemoteOffer("x", "offer", {});
    await ctx.emit("fact.recorded", input); return input;
  } };
  const runtime = await createRuntime({ store: ":memory:", agents: [worker, scribe], policy, actions, execution: { maxConcurrentRuns: 1, resourceKeys: keys as never } });
  const status = async (runId: string) => (await runtime.service.getRun(caller, { runId })).status;
  let n = 0;
  try {
    await use({
      free, status,
      start: async (agent, input) => (await runtime.service.startRun(caller, { agent, input: input as never, idempotencyKey: `k${++n}` })).runId,
      settled: async (runId) => { for (let i = 0; i < 100; i++) { const s = await status(runId); if (s !== "running") return s; await Bun.sleep(10); } return "running"; },
    });
  } finally { free(); await runtime.close(); }
}

test("a fact is on record while an agent holds the only slot", async () => {
  await busy(true, async ({ start, settled, status }) => {
    const work = await start("agent.worker", {}); await Bun.sleep(50);
    const facts = await Promise.all(Array.from({ length: 20 }, (_, i) => start("agent.scribe", { i })));
    expect(new Set(await Promise.all(facts.map(settled)))).toEqual(new Set(["completed"]));
    expect(await status(work)).toBe("running");
  });
  // Without the declaration it waits, as every other agent does.
  await busy(undefined, async ({ start, settled, free }) => {
    await start("agent.worker", {}); await Bun.sleep(50);
    const fact = await start("agent.scribe", {}); await Bun.sleep(300);
    free(); expect(await settled(fact)).toBe("completed");
  });
});

test("a recording still waits for its resource key", async () => {
  await busy(true, async ({ start, settled, status, free }) => {
    await start("agent.worker", { key: "files" }); await Bun.sleep(50);
    const held = await start("agent.scribe", { key: "files" }), other = await start("agent.scribe", { key: "notes" });
    expect(await settled(other)).toBe("completed"); expect(await status(held)).toBe("running");
    free(); expect(await settled(held)).toBe("completed");
  }, (run) => [(run.input as { key: string }).key]);
});

test("an agent that only records gets no capability, no remote offer and no waiting", async () => {
  await busy(true, async ({ start, settled }) => {
    for (const what of ["invoke", "wait", "offer"]) expect(await settled(await start("agent.scribe", { try: what }))).toBe("failed");
  });
});

test("slots: what takes none goes past what waits for one, and keys keep their turn", async () => {
  const slots = new ExecutionSlots(1), order: string[] = [], take = (name: string, keys: string[], free = false) => slots.acquire(keys, free).then((release) => { order.push(name); return release; });
  const first = await take("first", ["a"]);
  const second = take("second", ["b"]), third = take("third", ["a"], true), fourth = take("fourth", ["a"], true), fact = take("fact", ["b"], true);
  (await fact)(); expect(order).toEqual(["first", "fact"]);
  first(); (await second)(); (await third)(); (await fourth)();
  expect(order.indexOf("third")).toBeLessThan(order.indexOf("fourth"));
  // Every slot was given back.
  (await take("last", ["a", "b"]))();
});
