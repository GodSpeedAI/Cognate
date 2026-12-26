import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    if (what === "step") return ctx.step("work", async () => "done");
    if (what === "offer") return ctx.invokeRemoteOffer("x", "offer", {});
    await ctx.emit("fact.recorded", input); return input;
  } };
  const runtime = await createRuntime({ store: ":memory:", agents: [worker, scribe], policy, actions, execution: { maxConcurrentRuns: 1, resourceKeys: keys as never, recorders: records ? ["agent.scribe"] : [] } });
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
  await busy(undefined, async ({ start, settled, status, free }) => {
    await start("agent.worker", {}); await Bun.sleep(50);
    const fact = await start("agent.scribe", {}); await Bun.sleep(300);
    expect(await status(fact)).toBe("running");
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

test("an agent that only records gets no step, no capability, no remote offer and no waiting", async () => {
  await busy(true, async ({ start, settled }) => {
    for (const what of ["step", "invoke", "wait", "offer"]) expect(await settled(await start("agent.scribe", { try: what }))).toBe("failed");
  });
});

test("the lane is the host's to give: an agent cannot take it, and a name without such an agent is a mistake", async () => {
  const agent = (records?: true): AgentDefinition => ({ id: "agent.scribe", version: "1.0.0", ...(records ? { records } : {}), async run(input) { return input; } });
  const open = (a: AgentDefinition, recorders?: string[]) => createRuntime({ store: ":memory:", agents: [a], policy, actions, execution: { maxConcurrentRuns: 1, ...(recorders ? { recorders } : {}) } });
  await expect(open(agent(true))).rejects.toThrow("has not given it the recording lane");
  await expect(open(agent(true), ["agent.other"])).rejects.toThrow("has not given it the recording lane");
  await expect(open(agent(), ["agent.scribe"])).rejects.toThrow("no such agent that only records");
  await (await open(agent(true), ["agent.scribe"])).close();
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

test("what takes no slot keeps its turn for a key, and passes who waits only for a slot", async () => {
  const slots = new ExecutionSlots(1); const got: string[] = [];
  const ask = (name: string, keys: string[], free: boolean) => slots.acquire(keys, free).then((release) => { got.push(name); return release; });
  const first = await ask("first", ["a"], false);
  const both = ask("both", ["a", "b"], false), fact = ask("fact", ["b"], true);
  const slot = ask("slot", ["c"], false), other = ask("other", ["c"], true);
  await Bun.sleep(5);
  expect(got).toEqual(["first", "other"]);
  (await other)(); first(); (await both)(); (await fact)(); (await slot)();
  expect(got.slice(2)).toEqual(["both", "fact", "slot"]);
});

test("lookups of recordings that ignore cancellation stay bounded", async () => {
  let open = 0; const gates: (() => void)[] = [];
  const scribe: AgentDefinition = { id: "agent.scribe", version: "1.0.0", records: true, async run(input) { return input; } };
  const runtime = await createRuntime({
    store: ":memory:", agents: [scribe], policy, actions,
    execution: { maxConcurrentRuns: 1, recorders: ["agent.scribe"], resourceKeys: async () => { open++; await new Promise<void>((go) => gates.push(go)); return []; } },
  });
  try {
    for (let i = 0; i < 40; i++) {
      const { runId } = await runtime.service.startRun(caller, { agent: "agent.scribe", input: { i }, idempotencyKey: `k${i}` });
      await runtime.service.cancelRun(caller, { runId, reason: "no longer wanted", idempotencyKey: `c${i}` });
    }
    await Bun.sleep(100);
    expect(open).toBeLessThanOrEqual(16);
  } finally {
    const release = setInterval(() => { for (const go of gates.splice(0)) go(); }, 5);
    await runtime.close(); clearInterval(release);
  }
});

test("a run left behind is delivered through the lane its agent has now", async () => {
  const folder = await mkdtemp(join(tmpdir(), "lane-")), store = join(folder, "store.sqlite");
  let begun!: () => void; const started = new Promise<void>((go) => { begun = go; });
  const scribe = (records: boolean, hang: boolean): AgentDefinition => ({
    id: "agent.scribe", version: "1.0.0", ...(records ? { records: true as const } : {}),
    async run(input, ctx) { if (hang) { begun(); await new Promise((_, no) => ctx.signal.addEventListener("abort", () => no(ctx.signal.reason))); } return input; },
  });
  let free!: () => void; const gate = new Promise<void>((go) => { free = go; });
  const worker: AgentDefinition = { id: "agent.worker", version: "1.0.0", async run(input) { await gate; return input; } };
  try {
    const before = await createRuntime({ store, agents: [scribe(false, true), worker], policy, actions, execution: { maxConcurrentRuns: 1 } });
    const { runId } = await before.service.startRun(caller, { agent: "agent.scribe", input: {}, idempotencyKey: "left" });
    await started; await before.close();
    const after = await createRuntime({ store, agents: [scribe(true, false), worker], policy, actions, execution: { maxConcurrentRuns: 1, recorders: ["agent.scribe"] } });
    try {
      await after.service.startRun(caller, { agent: "agent.worker", input: {}, idempotencyKey: "work" });
      let status = ""; for (let i = 0; i < 100 && status !== "completed"; i++) { status = (await after.service.getRun(caller, { runId })).status; await Bun.sleep(20); }
      expect(status).toBe("completed");
    } finally { free(); await after.close(); }
  } finally { await rm(folder, { recursive: true, force: true }); }
});
