// CG-PRF-003 (spec §29.2, §35, §40.K): Harness behaviours as a composition of existing primitives.
import { afterEach, describe, expect, test } from "bun:test";
import type { ModelRequest } from "@godspeedai/cognate-capabilities";
import { resolveProfile } from "@godspeedai/cognate-profile";
import { localProvider } from "@godspeedai/cognate-provider-local";
import type { AgentDefinition } from "@godspeedai/cognate-runtime-api";
import { alice } from "@godspeedai/cognate-runtime-api/conformance";
import { rulePolicy } from "@godspeedai/cognate-kernel-api";
import { createRuntime, type Runtime } from "@godspeedai/cognate-runtime-bun";
import { createHarness, harnessProfile, harnessRegistry, LOOP_AGENT, providerComponent, skillComponent, spawnSubagent, storageComponent, subagentStartComponent, toolComponent, watchSubagentCompletions, type Harness } from "../src/index.ts";

/** A model that calls the first offered tool whose name appears in the user message, then answers with the result. */
function toolCallingModel(id: string) {
  return localProvider({
    id,
    rules: [
      {
        respond: (r: ModelRequest) => {
          const tool = [...r.messages].reverse().find((m) => m.role === "tool");
          if (tool) return { message: { role: "assistant", content: `[${id}] ${tool.content}` }, toolCalls: [], finishReason: "stop" };
          const user = [...r.messages].reverse().find((m) => m.role === "user")!.content;
          const offered = (r.tools ?? []).find((t) => user.includes(t.name));
          return offered
            ? { message: { role: "assistant", content: "" }, toolCalls: [{ id: "c1", name: offered.name, arguments: { text: user } }], finishReason: "tool_calls" }
            : { message: { role: "assistant", content: `[${id}] no tool for: ${user}` }, toolCalls: [], finishReason: "stop" };
        },
      },
    ],
  });
}

const waitRun = async (h: Harness, runId: string, status = "completed") => {
  for (let i = 0; i < 800; i++) {
    const run = await h.runtime.service.getRun(alice, { runId });
    if (run.status === status) return run;
    if (run.status === "failed" && status !== "failed") throw new Error(`run failed: ${run.error}`);
    await Bun.sleep(10);
  }
  throw new Error(`run ${runId} never reached ${status}`);
};

describe("Harness profile (§29.2)", () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.close();
    h = undefined;
  });

  test("the profile is a pure composition of registered components", () => {
    const resolved = resolveProfile(harnessProfile, harnessRegistry);
    expect(resolved.unresolved).toEqual([]);
    expect(harnessProfile.components).toEqual(expect.arrayContaining(["model-providers", "tool-registry", "agent-loop", "sessions", "storage", "skills", "scheduler", "sandbox", "subagents"]));
  });

  test("agent loop over a model provider and the tool registry; sessions group runs", async () => {
    h = await createHarness({ store: ":memory:", caller: alice });
    await h.mount(providerComponent(toolCallingModel("model-a")));
    await h.mount(toolComponent({ name: "reverse", description: "Reverse text", inputSchema: { type: "object" }, handler: (i) => ({ reversed: [...String((i as { text: string }).text)].reverse().join("") }) }));
    const first = await h.send("s1", "please reverse this");
    expect((await waitRun(h, first)).output).toMatchObject({ answer: expect.stringContaining("[model-a]") });
    expect(JSON.stringify((await waitRun(h, first)).output)).toContain("siht esrever esaelp");
    const second = await h.send("s1", "no tools here");
    await waitRun(h, second);
    expect((await h.session("s1")).map((r) => r.runId)).toEqual([first, second]);
    expect(await h.session("other")).toEqual([]);
  });

  test("providers are replaceable live without consumer changes", async () => {
    h = await createHarness({ store: ":memory:", caller: alice });
    const a = await h.mount(providerComponent(toolCallingModel("model-a")));
    expect(JSON.stringify((await waitRun(h, await h.send("s", "hello"))).output)).toContain("[model-a]");
    await a.dispose("swap");
    await h.mount(providerComponent(toolCallingModel("model-b")));
    expect(JSON.stringify((await waitRun(h, await h.send("s", "hello again"))).output)).toContain("[model-b]");
  });

  test("skills add tools dynamically; the loop discovers them on the next run", async () => {
    h = await createHarness({ store: ":memory:", caller: alice });
    await h.mount(providerComponent(toolCallingModel("m")));
    expect(JSON.stringify((await waitRun(h, await h.send("s", "shout it"))).output)).toContain("no tool");
    const skill = await h.mount(skillComponent({ name: "loud", tools: [{ name: "shout", description: "Upper-case", inputSchema: { type: "object" }, handler: (i) => String((i as { text: string }).text).toUpperCase() }] }));
    expect(JSON.stringify((await waitRun(h, await h.send("s", "shout it"))).output)).toContain("SHOUT IT");
    await skill.dispose("unload");
    expect(JSON.stringify((await waitRun(h, await h.send("s", "shout it"))).output)).toContain("no tool");
  });

  test("§35: a tool requiring storage activates, deactivates on removal, and reactivates on restore", async () => {
    h = await createHarness({ store: ":memory:", caller: alice });
    const memo = await h.mount(toolComponent({ name: "memo", description: "Remember text", inputSchema: { type: "object" }, requires: { kv: { capability: "storage.kv" } }, handler: (i) => i }));
    await memo.waitFor("ACTIVE");
    await h.storage.dispose("remove storage");
    await memo.waitFor("WAITING");
    await h.mount(storageComponent(h.runtime.store));
    await memo.waitFor("ACTIVE");
  });

  test("storage.kv persists values as durable records", async () => {
    h = await createHarness({ store: ":memory:", caller: alice });
    const svc = h.runtime.service;
    await svc.invoke(alice, { capability: "storage.kv", input: { op: "set", key: "k", value: { n: 1 } } });
    expect(await svc.invoke(alice, { capability: "storage.kv", input: { op: "get", key: "k" } })).toEqual({ n: 1 });
    // Partitioned by the caller's tenant (spec §32): another tenant neither sees nor overwrites it.
    const bob = { actor: { id: "bob", kind: "user" as const }, tenant: "tenant-b" };
    expect(await svc.invoke(bob, { capability: "storage.kv", input: { op: "get", key: "k" } })).toBeNull();
    await svc.invoke(bob, { capability: "storage.kv", input: { op: "set", key: "k", value: "b" } });
    expect(await svc.invoke(alice, { capability: "storage.kv", input: { op: "get", key: "k" } })).toEqual({ n: 1 });
  });

  test("sandbox.exec runs code in a subprocess with a timeout and no inherited secrets", async () => {
    process.env.COGNATE_TEST_SECRET = "top-secret";
    h = await createHarness({ store: ":memory:", caller: alice, sandbox: { timeoutMs: 1000, maxOutputBytes: 10_000 } });
    const out = (await h.runtime.service.invoke(alice, { capability: "sandbox.exec", input: { code: "console.log(1 + 1, process.env.COGNATE_TEST_SECRET ?? 'none')" } })) as { exitCode: number; stdout: string };
    expect(out).toMatchObject({ exitCode: 0, stdout: "2 none\n" });
    const slow = (await h.runtime.service.invoke(alice, { capability: "sandbox.exec", input: { code: "await Bun.sleep(5000)" } })) as { timedOut: boolean };
    expect(slow.timedOut).toBe(true);
    delete process.env.COGNATE_TEST_SECRET;
  });

  test("the scheduler starts a run at its time, durably", async () => {
    h = await createHarness({ store: ":memory:", caller: alice });
    await h.mount(providerComponent(toolCallingModel("m")));
    const at = Date.now() + 150;
    await h.schedule(LOOP_AGENT, { message: "scheduled hello", sessionId: "cron" }, at);
    await Bun.sleep(50);
    expect(await h.session("cron")).toEqual([]);
    for (let i = 0; i < 300 && (await h.session("cron")).length === 0; i++) await Bun.sleep(10);
    const [run] = await h.session("cron");
    expect(run).toBeDefined();
    await waitRun(h, run!.runId);
  });

  test("subagent composition: a parent run durably awaits a child run's output", async () => {
    const child: AgentDefinition = { id: "agent.child", version: "1.0.0", run: async (input) => ({ doubled: (input as { n: number }).n * 2 }) };
    const parent: AgentDefinition = { id: "agent.parent", version: "1.0.0", run: async (input, ctx) => ({ fromChild: await spawnSubagent(ctx, "sub", "agent.child", input) }) };
    h = await createHarness({ store: ":memory:", caller: alice, agents: [child, parent] });
    const { runId } = await h.runtime.service.startRun(alice, { agent: "agent.parent", input: { n: 21 }, idempotencyKey: "p" });
    expect((await waitRun(h, runId)).output).toEqual({ fromChild: { doubled: 42 } });
  });

  test("watchSubagentCompletions settles spawnSubagent on a hand-composed createRuntime; dispose stops resolution", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const child: AgentDefinition = { id: "agent.child", version: "1.0.0", run: async (input) => ({ doubled: (input as { n: number }).n * 2 }) };
    const gated: AgentDefinition = {
      id: "agent.gated",
      version: "1.0.0",
      run: async (input) => {
        await gate;
        return { doubled: (input as { n: number }).n * 2 };
      },
    };
    const parent: AgentDefinition = {
      id: "agent.parent",
      version: "1.0.0",
      run: async (input, ctx) => {
        const { agent, n } = input as { readonly agent: string; readonly n: number };
        return { fromChild: await spawnSubagent(ctx, "sub", agent, { n }) };
      },
    };
    const policy = rulePolicy("test-allow-all", [() => ({ allow: true, policyId: "test-allow-all", reason: "test composition" })]);
    const runtime: Runtime = await createRuntime({
      store: ":memory:",
      policy,
      actions: { authorize: () => ({ allow: true, reason: "test composition" }) },
      governance: { mode: "off" },
      agents: [child, gated, parent],
    });
    // A hand-composed app mounts the exported subagent.start provider, then the settler, as createHarness does.
    const subagentStart = await runtime.kernel.mount(subagentStartComponent(runtime));
    await subagentStart.waitFor("ACTIVE", 10_000).catch(() => {});
    const dispose = await watchSubagentCompletions(runtime, alice);
    try {
      const done = await runtime.service.startRun(alice, { agent: "agent.parent", input: { agent: "agent.child", n: 21 }, idempotencyKey: "p1" });
      expect((await waitForStatus(runtime, done.runId, "completed")).output).toEqual({ fromChild: { doubled: 42 } });

      // After dispose, a child that finishes is no longer settled by this watcher: the parent stays waiting.
      dispose();
      const stalled = await runtime.service.startRun(alice, { agent: "agent.parent", input: { agent: "agent.gated", n: 5 }, idempotencyKey: "p2" });
      await waitForStatus(runtime, stalled.runId, "waiting");
      release();
      await Bun.sleep(200);
      expect((await runtime.service.getRun(alice, { runId: stalled.runId })).status).toBe("waiting");

      // A new watcher settles the still-open continuation from the child's completed state.
      const redispose = await watchSubagentCompletions(runtime, alice);
      try {
        expect((await waitForStatus(runtime, stalled.runId, "completed")).output).toEqual({ fromChild: { doubled: 10 } });
      } finally {
        redispose();
      }
    } finally {
      release();
      dispose();
      await runtime.close();
    }
  });
});

/** Poll a run until it reaches `status`; bounded at ~3s so a hang fails the test instead of stalling it. */
async function waitForStatus(runtime: Runtime, runId: string, status: string) {
  for (let i = 0; i < 300; i++) {
    const run = await runtime.service.getRun(alice, { runId });
    if (run.status === status) return run;
    await Bun.sleep(10);
  }
  throw new Error(`run ${runId} never reached ${status}`);
}

describe("governance-only env does not force assignment admission (#129)", () => {
  const ENV_KEYS = ["COGNATE_GOVERNANCE", "COGNATE_SEA_FORGE_SOCKET", "COGNATE_WORLD_REF", "COGNATE_SEMANTIC_REF", "COGNATE_SEA_FORGE_ACTOR"] as const;
  let saved: Record<string, string | undefined>;
  let localH: Harness | undefined;
  const set = (vars: Record<string, string | undefined>) => { for (const k of ENV_KEYS) { const v = vars[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  afterEach(async () => { await localH?.close(); localH = undefined; if (saved) set(saved); saved = undefined as never; });
  test("sea-forge governance env without a semantic ref starts with no admission provider", async () => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    set({ COGNATE_GOVERNANCE: "sea-forge", COGNATE_SEA_FORGE_SOCKET: "/tmp/cognate-harness-test.sock", COGNATE_WORLD_REF: `world:demo@sha256:${"a".repeat(64)}`, COGNATE_SEMANTIC_REF: undefined, COGNATE_SEA_FORGE_ACTOR: undefined });
    localH = await createHarness({ store: ":memory:", caller: alice });
    expect(localH.seaAssignmentAdmission).toBeUndefined();
  });
  test("a semantic ref completes the env wiring; explicit false disables it", async () => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    set({ COGNATE_GOVERNANCE: "sea-forge", COGNATE_SEA_FORGE_SOCKET: "/tmp/cognate-harness-test.sock", COGNATE_WORLD_REF: `world:demo@sha256:${"a".repeat(64)}`, COGNATE_SEMANTIC_REF: "fde-sop.work::Task", COGNATE_SEA_FORGE_ACTOR: undefined });
    localH = await createHarness({ store: ":memory:", caller: alice });
    expect(localH.seaAssignmentAdmission).toBeDefined();
    await localH.close(); localH = undefined;
    localH = await createHarness({ store: ":memory:", caller: alice, seaAssignmentAdmission: false });
    expect(localH.seaAssignmentAdmission).toBeUndefined();
  });
});
