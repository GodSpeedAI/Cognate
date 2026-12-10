// SLP slice 2: producer authority at the emission seam. An append is decided before it is committed, against
// the principal the runtime recorded — never against anything the agent puts in a payload.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Component } from "@godspeedai/cognate-kernel-api";
import { type AgentDefinition, type Assignment, type Caller, formatAssignmentId } from "@godspeedai/cognate-runtime-api";
import { ProjectionRunner, type Projection } from "@godspeedai/cognate-projections";
import { createMemoryStore } from "@godspeedai/cognate-store-memory";
import { type ActionPolicy, createRuntime } from "../src/index.ts";
import { runStream } from "../src/fold.ts";
import { buildControlEvents, RLM_EVENTS } from "../src/rlm-invocation.ts";

const caller: Caller = { actor: { id: "operator-1", kind: "user" }, tenant: "t" };
const policy = { authorize: () => ({ allow: true, policyId: "test", reason: "allowed" }) };

/** Emits a Workbench-owned type, and claims inside the payload to be somebody else. */
const agents: AgentDefinition[] = [
  {
    id: "agent.echo",
    version: "1",
    run: async (_input, ctx) => {
      await ctx.emit("workbench.task.created", { claimed: { actor: { id: "mallory", kind: "user" } } } as never);
      return { ok: true };
    },
  },
];

function actions(options: { deny?: readonly string[]; seen?: string[] } = {}): ActionPolicy {
  return {
    authorize({ caller: c, action, resource, agent }) {
      if (action === "event.emit") {
        options.seen?.push(`${c.actor.id}|${agent ?? "-"}|${resource}`);
        if (options.deny?.includes(resource)) return { allow: false, reason: "this producer may not emit this family" };
      }
      return { allow: true, reason: "allowed" };
    },
  };
}

async function runOnce(extra: { eventAuthority?: "enforce" } = {}, options: { deny?: readonly string[]; seen?: string[] } = {}) {
  const runtime = await createRuntime({ store: ":memory:", agents, policy, actions: actions(options), ...extra });
  try {
    const view = await runtime.service.startRun(caller, { agent: "agent.echo", input: {}, idempotencyKey: "k" });
    await runtime.idle();
    const settled = await runtime.service.getRun(caller, { runId: view.runId });
    return settled.status;
  } finally {
    await runtime.close();
  }
}

describe("producer authority at the emission seam", () => {
  test("an emission the policy refuses is not committed and the run fails", async () => {
    const status = await runOnce({ eventAuthority: "enforce" }, { deny: ["workbench.task.created"] });
    expect(status).toBe("failed");
  });

  test("the decision is made against the principal the runtime recorded, not one the payload claims", async () => {
    const seen: string[] = [];
    await runOnce({ eventAuthority: "enforce" }, { seen });
    // The startup probe (system caller, probe resource) plus exactly the agent-origin emit: the runtime's
    // own terminal is not sent to the policy at all.
    expect(seen).toEqual(["system|-|runtime.enforcement.probe", "operator-1|agent.echo|workbench.task.created"]);
  });

  test("without the option nothing is decided, so an ungoverned consumer is unchanged", async () => {
    const seen: string[] = [];
    const status = await runOnce({}, { seen });
    expect(status).toBe("completed");
    expect(seen).toEqual([]);
  });

  test("a refused terminal cannot strand a run as active: the runtime still records the outcome", async () => {
    // Every type refused. If the terminal were decided, the run would stay active for good.
    // Every emission refused (starting the run is still allowed, or there would be no run to strand).
    const denyEmissions = { authorize: ({ action }: { action: string }) => (action === "event.emit" ? { allow: false, reason: "no" } : { allow: true, reason: "allowed" }) };
    const runtime = await createRuntime({ store: ":memory:", agents, policy, eventAuthority: "enforce", actions: denyEmissions });
    try {
      const view = await runtime.service.startRun(caller, { agent: "agent.echo", input: {}, idempotencyKey: "k" });
      await runtime.idle();
      const settled = await runtime.service.getRun(caller, { runId: view.runId });
      // The emit was refused, so the run failed; the runtime recorded that failure itself.
      expect(settled.status).toBe("failed");
      const events = (await runtime.store.readStream(`run-${view.runId}`)).map((e) => e.eventType);
      expect(events).toContain("run.failed");
      expect(events).not.toContain("workbench.task.created");
    } finally {
      await runtime.close();
    }
  });

  test("an agent cannot emit the terminal type to end its own run as completed", async () => {
    const selfTerminating = [
      { id: "agent.self-end", version: "1", run: async (_i: unknown, ctx: { emit: (t: string, p: unknown) => Promise<unknown> }) => {
        await ctx.emit("run.completed", { output: { forged: true } });
        return { ok: true };
      } },
    ] as never;
    // The policy refuses an agent-authored terminal but allows the runtime's own.
    const runtime = await createRuntime({
      store: ":memory:", agents: selfTerminating, policy, eventAuthority: "enforce",
      actions: { authorize: ({ resource }) => (resource === "run.completed" ? { allow: false, reason: "an agent may not complete a run" } : { allow: true, reason: "allowed" }) },
    });
    try {
      const view = await runtime.service.startRun(caller, { agent: "agent.self-end", input: {}, idempotencyKey: "k" });
      await runtime.idle();
      const settled = await runtime.service.getRun(caller, { runId: view.runId });
      expect(settled.status).toBe("failed");
      const types = (await runtime.store.readStream(`run-${view.runId}`)).map((e) => e.eventType);
      expect(types.filter((t) => t === "run.completed")).toEqual([]);
      expect(types).toContain("run.failed");
    } finally {
      await runtime.close();
    }
  });

  test("standing is written by the runtime: decision when establishment is allowed, claim when refused", async () => {
    const read = async (establish: boolean) => {
      const runtime = await createRuntime({
        store: ":memory:", agents, policy, eventAuthority: "enforce",
        actions: { authorize: ({ action }) => (action === "event.establish" && !establish ? { allow: false, reason: "may assert, not establish" } : { allow: true, reason: "allowed" }) },
      });
      try {
        const view = await runtime.service.startRun(caller, { agent: "agent.echo", input: {}, idempotencyKey: "k" });
        await runtime.idle();
        const events = await runtime.store.readStream(`run-${view.runId}`);
        const emitted = events.find((e) => e.eventType === "workbench.task.created")!;
        const terminal = events.find((e) => e.eventType === "run.completed")!;
        return { emitted: (emitted.metadata as { standing?: string }).standing, terminal: (terminal.metadata as { standing?: string }).standing };
      } finally {
        await runtime.close();
      }
    };
    // Establishment allowed: the event may establish authoritative state. Refused: it is recorded as a claim.
    expect(await read(true)).toEqual({ emitted: "decision", terminal: "enforcement" });
    expect((await read(false)).emitted).toBe("claim");
  });

  test("an event recorded while nothing is enforced is legacy, never authoritative", async () => {
    const runtime = await createRuntime({ store: ":memory:", agents, policy, actions: actions() });
    try {
      const view = await runtime.service.startRun(caller, { agent: "agent.echo", input: {}, idempotencyKey: "k" });
      await runtime.idle();
      const events = await runtime.store.readStream(`run-${view.runId}`);
      expect((events.find((e) => e.eventType === "workbench.task.created")!.metadata as { standing?: string }).standing).toBe("legacy");
    } finally {
      await runtime.close();
    }
  });

  test("a caller cannot supply its own standing, so it cannot manufacture authority", async () => {
    const forger = [
      // `emit` takes only (type, payload); a caller that tries to pass standing is ignored by the runtime, which
      // writes the value itself. The guard in `append` refuses it outright on any internal path that could.
      { id: "agent.forger", version: "1", run: async (_i: unknown, ctx: { emit: (t: string, p: unknown, m?: Record<string, unknown>) => Promise<unknown> }) => {
        await ctx.emit("workbench.task.created", {}, { standing: "decision" });
        return { ok: true };
      } },
    ] as never;
    const runtime = await createRuntime({ store: ":memory:", agents: forger, policy, actions: { authorize: ({ action }) => (action === "event.establish" ? { allow: false, reason: "assert only" } : { allow: true, reason: "allowed" }) }, eventAuthority: "enforce" });
    try {
      const view = await runtime.service.startRun(caller, { agent: "agent.forger", input: {}, idempotencyKey: "k" });
      await runtime.idle();
      const events = await runtime.store.readStream(`run-${view.runId}`);
      const emitted = events.find((e) => e.eventType === "workbench.task.created")!;
      // Establishment was refused, so the runtime's own standing is `claim`; the caller's "decision" did not take.
      expect((emitted.metadata as { standing?: string }).standing).toBe("claim");
    } finally {
      await runtime.close();
    }
  });

  test("no agent-origin event reaches the store when every emission is refused", async () => {
    // The sweep: several distinct agent-origin write paths, all refused. If a future write path were added that
    // skipped the seam, this fails because its event type would appear in the stream.
    const busy = [
      {
        id: "agent.busy", version: "1",
        run: async (_i: unknown, ctx: { step: (n: string, f: () => unknown) => Promise<unknown>; emit: (t: string, p: unknown) => Promise<unknown>; artifact: (n: string, c: unknown) => Promise<unknown> }) => {
          await ctx.step("one", () => 1);
          await ctx.emit("workbench.task.created", {});
          await ctx.artifact("out", { value: 1 });
          await ctx.step("two", () => 2);
          return { ok: true };
        },
      },
    ] as never;
    const runtime = await createRuntime({
      store: ":memory:", agents: busy, policy, eventAuthority: "enforce",
      actions: { authorize: ({ action }) => (action === "event.emit" ? { allow: false, reason: "no emissions" } : { allow: true, reason: "allowed" }) },
    });
    try {
      const view = await runtime.service.startRun(caller, { agent: "agent.busy", input: {}, idempotencyKey: "k" });
      await runtime.idle();
      const types = (await runtime.store.readStream(`run-${view.runId}`)).map((e) => e.eventType);
      // Everything the agent asked to record is absent; only the runtime's own facts remain.
      expect(types.filter((t) => t.startsWith("workbench."))).toEqual([]);
      expect(types.filter((t) => t === "run.step.completed" || t === "run.artifact")).toEqual([]);
      expect(types).toContain("run.failed");
    } finally {
      await runtime.close();
    }
  });

  test("the paired assignment event carries the same standing as the run event it commits with", async () => {
    // Regression: the lifecycle envelope used to rebuild metadata from the lifecycle fields alone, dropping the
    // standing, so an assignment terminal folded with no authority context at all.
    const base = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "runtime-api", "test", "fixtures", "assignment", "valid", "assignment-first-delegation.json"), "utf8")) as Assignment;
    const assignment: Assignment = { ...base, k: 1, assignment_id: formatAssignmentId({ caseId: base.case_id, stepId: base.step_id, n: base.n, k: 1 }) };
    const caseContext = { worldRef: `world:fde-sop@sha256:${"a".repeat(64)}`, semanticRef: "fde-sop.work::Task", caseId: assignment.case_id, planItemId: assignment.step_id, role: "executor", kind: "evaluated" } as const;
    const runtime = await createRuntime({ store: ":memory:", agents, policy, actions: actions(), eventAuthority: "enforce" });
    try {
      const view = await runtime.service.startRun(caller, { agent: "agent.echo", input: {}, idempotencyKey: "k", caseContext, assignment });
      await runtime.idle();
      const lifecycle = (await runtime.store.readStream(`run-assignment-${view.runId}`)).map((e) => ({ type: e.eventType, standing: (e.metadata as { standing?: string }).standing }));
      const terminal = lifecycle.find((e) => e.type.startsWith("assignment.") && e.standing !== undefined);
      expect(terminal?.standing).toBe("enforcement");
    } finally {
      await runtime.close();
    }
  });

  test("the runtime reports whether it enforces, so a host can refuse to run without it", async () => {
    const off = await createRuntime({ store: ":memory:", agents, policy, actions: actions() });
    const on = await createRuntime({ store: ":memory:", agents, policy, actions: actions(), eventAuthority: "enforce" });
    try {
      expect(off.eventAuthority).toBe("off");
      expect(on.eventAuthority).toBe("enforce");
    } finally {
      await off.close();
      await on.close();
    }
  });
});

test("run.started carries the runtime's own standing, so a projection may derive state from it", async () => {
  // A projection that folds `run.started` (a session's assignment binding) needs an authority context. The event is
  // composed by the runtime inside `run.start` from the authenticated caller, so it is stamped the same way the executor
  // stamps a runtime-origin append — otherwise the projection must refuse it, and a legitimate binding disappears.
  const runtime = await createRuntime({ store: ":memory:", agents, policy, actions: actions({}) });
  try {
    const view = await runtime.service.startRun(caller, { agent: "agent.echo", input: {}, idempotencyKey: "k" });
    await runtime.idle();
    const started = (await runtime.store.readStream(`run-${view.runId}`)).find((e) => e.eventType === "run.started");
    expect(started?.metadata).toMatchObject({ standing: "enforcement", startedBy: caller.actor.id });
  } finally {
    await runtime.close();
  }
});

describe("run identity is the runtime's, not the agent's (settlement condition 1)", () => {
  // An agent writes code, so it can put anything in a payload: a foreign run id, a foreign stream, a claim to be the
  // operator. None of it may reach the stored event's identity fields — those are set by the runtime from what it
  // recorded when the run started (`executor.ts:174-190`: `runId`, `scopeId`, `standing`).
  const impersonating: AgentDefinition[] = [
    {
      id: "agent.impersonator",
      version: "1",
      run: async (_input, ctx) => {
        await ctx.emit("workbench.task.created", {
          runId: "somebody-elses-run",
          streamId: "somebody-elses-stream",
          scopeId: "somebody-elses-scope",
          actorId: "operator-1",
          actorKind: "user",
          standing: "decision",
        } as never);
        return { ok: true };
      },
    },
  ];

  test("a payload claiming another run, stream or principal cannot change the recorded identity", async () => {
    const runtime = await createRuntime({
      store: ":memory:",
      agents: impersonating,
      policy,
      actions: { authorize: () => ({ allow: true, reason: "allowed" }) },
      eventAuthority: "enforce",
    });
    try {
      const view = await runtime.service.startRun(caller, { agent: "agent.impersonator", input: {}, idempotencyKey: "k" });
      await runtime.idle();
      const events = await runtime.store.readStream(runStream(view.runId));
      const emitted = events.find((event) => event.eventType === "workbench.task.created");
      expect(emitted).toBeDefined();
      // The runtime's values, never the payload's.
      expect(emitted!.runId).toBe(view.runId);
      expect(emitted!.runId).not.toBe("somebody-elses-run");
      expect(emitted!.streamId).toBe(runStream(view.runId));
      expect(emitted!.streamId).not.toBe("somebody-elses-stream");
      expect(emitted!.scopeId).not.toBe("somebody-elses-scope");
      // And the standing the runtime decided, not the one the payload asserted.
      expect((emitted!.metadata as { standing?: string }).standing).toBe("decision");
      expect(emitted!.payload).toMatchObject({ standing: "decision" });
    } finally {
      await runtime.close();
    }
  });
});

describe("the run's scope is declared at start and cannot be moved afterwards (SLP-CW-1)", () => {
  const echo: AgentDefinition[] = [
    {
      id: "agent.scoped",
      version: "1",
      run: async (_input, ctx) => {
        // The context reports the scope the runtime established, and the event carries it.
        await ctx.emit("workbench.task.created", { claimedScope: "another-session" } as never);
        return { scopeSeen: ctx.scopeId };
      },
    },
  ];

  async function scopeOf(request: { scopeId?: string }) {
    const runtime = await createRuntime({
      store: ":memory:", agents: echo, policy,
      actions: { authorize: () => ({ allow: true, reason: "allowed" }) },
      eventAuthority: "enforce",
    });
    try {
      const view = await runtime.service.startRun(caller, { agent: "agent.scoped", input: {}, idempotencyKey: "k", ...request });
      await runtime.idle();
      const events = await runtime.store.readStream(runStream(view.runId));
      return { view, events };
    } finally {
      await runtime.close();
    }
  }

  test("a declared scope is what the run's events carry, and what the agent sees", async () => {
    const { events } = await scopeOf({ scopeId: "session-42" });
    const started = events.find((event) => event.eventType === "run.started");
    const emitted = events.find((event) => event.eventType === "workbench.task.created");
    expect(started!.scopeId).toBe("session-42");
    expect(emitted!.scopeId).toBe("session-42");
    // The agent is told the real scope, so it cannot be confused about which one it is acting in.
    expect(emitted!.payload).toMatchObject({ claimedScope: "another-session" });
    expect(emitted!.scopeId).not.toBe("another-session");
  });

  test("an omitted scope keeps the runtime's own, so no existing caller changes behaviour", async () => {
    // Two undeclared starts agree with each other and disagree with a declared one: the default is the runtime's own
    // scope, whatever it is, and nothing about an ordinary start moved.
    const first = await scopeOf({});
    const second = await scopeOf({});
    const declared = await scopeOf({ scopeId: "session-42" });
    const scopeOfRun = (r: { events: readonly { eventType: string; scopeId: string }[] }) =>
      r.events.find((event) => event.eventType === "run.started")!.scopeId;
    expect(scopeOfRun(first)).toBe(scopeOfRun(second));
    expect(scopeOfRun(first)).not.toBe("session-42");
    expect(scopeOfRun(declared)).toBe("session-42");
  });
});

describe("the continuation layer decides on the host policy, with the record's type (SLP)", () => {
  const waiting: AgentDefinition[] = [
    {
      id: "agent.waiter",
      version: "1",
      run: async (_input, ctx) => {
        const input = await ctx.waitFor("approval", { type: "human-approval", condition: { kind: "human_approval" }, payload: {} });
        return { input };
      },
    },
  ];

  test("a resume the host policy refuses for the record's type does not transition, even though the service door allows it", async () => {
    // The service authorizes with the continuation id as resource; the layer must additionally decide with
    // the record's type. Refusing only the type-shaped request isolates the layer's own decision.
    const runtime = await createRuntime({
      store: ":memory:",
      agents: waiting,
      policy,
      actions: {
        authorize: ({ action, resource }) =>
          action === "continuation.resume" && resource === "human-approval"
            ? { allow: false, reason: "this type resumes only under its own rule" }
            : { allow: true, reason: "allowed" },
      },
    });
    try {
      const view = await runtime.service.startRun(caller, { agent: "agent.waiter", input: {}, idempotencyKey: "k" });
      await runtime.idle();
      const continuationId = `${view.runId}.wait.approval`;
      await expect(
        runtime.service.resolveContinuation(caller, { continuationId, action: "resume", idempotencyKey: "r1", input: { approved: true } }),
      ).rejects.toMatchObject({ code: "permission_denied" });
      const records = await runtime.service.listContinuations(caller, { runId: view.runId });
      expect(records.map((r) => r.status)).toEqual(["OPEN"]);
    } finally {
      await runtime.close();
    }
  });

  test("a resume the host policy allows for the record's type still transitions", async () => {
    const runtime = await createRuntime({ store: ":memory:", agents: waiting, policy, actions: actions() });
    try {
      const view = await runtime.service.startRun(caller, { agent: "agent.waiter", input: {}, idempotencyKey: "k" });
      await runtime.idle();
      const continuationId = `${view.runId}.wait.approval`;
      const outcome = await runtime.service.resolveContinuation(caller, { continuationId, action: "resume", idempotencyKey: "r1", input: { approved: true } });
      expect(outcome.outcome).toBe("transitioned");
      await runtime.idle();
      expect((await runtime.service.getRun(caller, { runId: view.runId })).status).toBe("completed");
    } finally {
      await runtime.close();
    }
  });
});

describe("a run with no recorded startedByKind never resumes as user (SLP)", () => {
  test("the rebuilt actor is not a user principal when the first event carries no kind", async () => {
    const echoKind: AgentDefinition[] = [
      { id: "agent.kind-echo", version: "1", run: async (_input, ctx) => ({ actorKind: ctx.actor.kind, actorId: ctx.actor.id }) },
    ];
    const runtime = await createRuntime({ store: ":memory:", agents: echoKind, policy, actions: actions() });
    try {
      // A legacy first event: startedBy present, startedByKind absent (written before the field existed).
      const runId = "legacy-run-1";
      const startedAt = new Date().toISOString();
      await runtime.store.commit({
        appends: [
          {
            streamId: runStream(runId),
            expectedVersion: 0,
            events: [
              {
                eventId: crypto.randomUUID(),
                eventType: "run.started",
                schemaVersion: 1,
                occurredAt: startedAt,
                tenant: "t",
                correlationId: "legacy-corr",
                causationId: null,
                runId,
                scopeId: "root",
                payload: { input: {} },
                metadata: { agent: "agent.kind-echo", agentVersion: "1", startedBy: "legacy-op", standing: "enforcement" },
              },
            ],
          },
        ],
        records: [{ collection: "runs", id: runId, expectedVersion: 0, value: { tenant: "t", agent: "agent.kind-echo", correlationId: "legacy-corr", startedBy: "legacy-op", scopeId: "root" } }],
        outbox: [{ id: `run.execute:${runId}`, topic: "run.execute", payload: { runId } }],
      });
      await runtime.idle();
      const view = await runtime.service.getRun(caller, { runId });
      expect(view.status).toBe("completed");
      expect(view.output).toMatchObject({ actorId: "legacy-op" });
      expect((view.output as { actorKind: string }).actorKind).not.toBe("user");
    } finally {
      await runtime.close();
    }
  });
});

describe("startup admission: enforcement required means the policy must answer, and the fact is recorded (SLP)", () => {
  const digestPolicy = (digest: string): ActionPolicy => ({
    authorize: ({ action }) =>
      action === "event.emit" || action === "event.establish"
        ? { allow: true, reason: `allowed under ${digest}`, policyDigest: digest }
        : { allow: true, reason: "allowed" },
  });

  test("a policy that cannot answer event.emit refuses startup under enforcement, and starts fine without it", async () => {
    const throwing: ActionPolicy = {
      authorize: ({ action }) => {
        if (action === "event.emit") throw new Error("unknown action");
        return { allow: true, reason: "allowed" };
      },
    };
    await expect(createRuntime({ store: ":memory:", agents, policy, actions: throwing, eventAuthority: "enforce" })).rejects.toThrow(/event\.emit/);
    const off = await createRuntime({ store: ":memory:", agents, policy, actions: throwing });
    try {
      expect(off.eventAuthority).toBe("off");
      expect(await off.store.getRecord("runtime-enforcement", "active")).toBeUndefined();
    } finally {
      await off.close();
    }
  });

  test("a policy returning no decision for event.establish refuses startup under enforcement", async () => {
    const silent = {
      authorize: ({ action }: { action: string }) => (action === "event.establish" ? (undefined as never) : { allow: true, reason: "allowed" }),
    } as unknown as ActionPolicy;
    await expect(createRuntime({ store: ":memory:", agents, policy, actions: silent, eventAuthority: "enforce" })).rejects.toThrow(/event\.establish/);
  });

  test("answering both actions starts the runtime and records one fact carrying the policy digest", async () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const runtime = await createRuntime({ store: ":memory:", agents, policy, actions: digestPolicy(digest), eventAuthority: "enforce" });
    try {
      expect(runtime.eventAuthority).toBe("enforce");
      const fact = await runtime.store.getRecord("runtime-enforcement", "active");
      expect(fact?.value).toMatchObject({ eventAuthority: "enforce", policyDigest: digest });
    } finally {
      await runtime.close();
    }
  });

  test("a deny answer is still an answer: deny-by-default starts, with enforcement recorded", async () => {
    const denyAll: ActionPolicy = { authorize: () => ({ allow: false, reason: "no rule matched" }) };
    // run.start is denied too, so no run can start; what is proven here is only that startup accepted the answers.
    const runtime = await createRuntime({ store: ":memory:", agents, policy, actions: denyAll, eventAuthority: "enforce" });
    try {
      const fact = await runtime.store.getRecord("runtime-enforcement", "active");
      expect(fact?.value).toMatchObject({ eventAuthority: "enforce", policyDigest: null });
    } finally {
      await runtime.close();
    }
  });

  test("the recorded fact is one record: a restart under a new digest updates it in place", async () => {
    const store = createMemoryStore();
    const first = await createRuntime({ store: { store }, agents, policy, actions: digestPolicy(`sha256:${"a".repeat(64)}`), eventAuthority: "enforce" });
    await first.close();
    const second = await createRuntime({ store: { store }, agents, policy, actions: digestPolicy(`sha256:${"b".repeat(64)}`), eventAuthority: "enforce" });
    try {
      const fact = await store.getRecord("runtime-enforcement", "active");
      expect(fact?.value).toMatchObject({ policyDigest: `sha256:${"b".repeat(64)}` });
      const all = await store.listRecords("runtime-enforcement");
      expect(all).toHaveLength(1);
    } finally {
      await second.close();
    }
  });
});

describe("run start context: the first event records what was in progress (SLP)", () => {
  const inner: AgentDefinition[] = [{ id: "agent.inner", version: "1", run: async () => ({ ok: true }) }];
  const outer: AgentDefinition[] = [
    {
      id: "agent.outer",
      version: "1",
      run: async (_input, ctx) => ctx.invoke("recorder.start", { key: "inner-from-run" }),
    },
  ];
  const systemCaller: Caller = { actor: { id: "system", kind: "system" }, tenant: "t" };

  /** A capability whose handler starts a run, as a recording seam does. The runtime is bound after creation. */
  function harness() {
    let ref: { service: { startRun: (c: Caller, r: never) => Promise<{ runId: string }> } } | undefined;
    const component: Component = {
      id: "recorder",
      provides: [{ id: "recorder.start", version: "1" }],
      activate: (fiber) =>
        fiber.provide({ id: "recorder.start", version: "1" }, async (input, ctx) => {
          const key = (input as { key: string }).key;
          const view = await ref!.service.startRun({ actor: { id: "system", kind: "system" }, tenant: ctx.tenant ?? "t" }, { agent: "agent.inner", input: {}, idempotencyKey: key } as never);
          return { runId: view.runId };
        }),
    };
    return {
      component,
      bind: (r: typeof ref) => {
        ref = r;
      },
    };
  }

  async function startContextOf(store: { readStream: (s: string) => Promise<readonly { metadata?: unknown }[]> }, runId: string) {
    const events = await store.readStream(runStream(runId));
    return (events[0]?.metadata as { startContext?: Record<string, unknown> } | null | undefined)?.startContext;
  }

  test("a run started inside an invocation from a run names the run and the invocation", async () => {
    const { component, bind } = harness();
    const runtime = await createRuntime({ store: ":memory:", agents: [...outer, ...inner], policy, actions: actions(), components: [component] });
    bind(runtime as never);
    try {
      const view = await runtime.service.startRun(caller, { agent: "agent.outer", input: {}, idempotencyKey: "k" });
      await runtime.idle();
      const innerRunId = ((await runtime.service.getRun(caller, { runId: view.runId })).output as { runId: string }).runId;
      const outerStarted = (await runtime.store.readStream(runStream(view.runId)))[0]!;
      expect(await startContextOf(runtime.store, innerRunId)).toMatchObject({
        kind: "run-invocation",
        runId: view.runId,
        capability: "recorder.start",
        causationId: outerStarted.eventId,
      });
    } finally {
      await runtime.close();
    }
  });

  test("a run started inside an invocation through the service names the invocation, and no run", async () => {
    const { component, bind } = harness();
    const runtime = await createRuntime({ store: ":memory:", agents: inner, policy, actions: actions(), components: [component] });
    bind(runtime as never);
    try {
      const result = (await runtime.service.invoke(caller, { capability: "recorder.start", input: { key: "inner-via-service" } })) as { runId: string };
      await runtime.idle();
      const context = await startContextOf(runtime.store, result.runId);
      expect(context).toMatchObject({ kind: "service-invocation", capability: "recorder.start" });
      expect(context?.runId).toBeUndefined();
    } finally {
      await runtime.close();
    }
  });

  test("a run started outside any invocation records no start context", async () => {
    const runtime = await createRuntime({ store: ":memory:", agents: inner, policy, actions: actions() });
    try {
      const view = await runtime.service.startRun(caller, { agent: "agent.inner", input: {}, idempotencyKey: "k" });
      await runtime.idle();
      expect(await startContextOf(runtime.store, view.runId)).toBeUndefined();
    } finally {
      await runtime.close();
    }
  });

  test("a commit listener never inherits the invocation that caused the commit", async () => {
    const { component, bind } = harness();
    const runtime = await createRuntime({ store: ":memory:", agents: [...outer, ...inner], policy, actions: actions(), components: [component] });
    bind(runtime as never);
    try {
      let fired = false;
      let bRun: Promise<{ runId: string }> | undefined;
      runtime.store.onCommitted((events) => {
        for (const e of events) {
          if (fired || e.eventType !== "run.started") continue;
          const metadata = e.metadata as { startContext?: unknown } | null;
          if (!metadata?.startContext) continue;
          fired = true;
          bRun = runtime.service.startRun(systemCaller, { agent: "agent.inner", input: {}, idempotencyKey: "listener-b" });
        }
      });
      const view = await runtime.service.startRun(caller, { agent: "agent.outer", input: {}, idempotencyKey: "k" });
      await runtime.idle();
      expect(fired).toBe(true);
      const b = await bRun!;
      await runtime.idle();
      expect(await startContextOf(runtime.store, b.runId)).toBeUndefined();
    } finally {
      await runtime.close();
    }
  });
});

describe("direct state.changed writes carry the runtime's standing (Workbench 0.17 enforcement)", () => {
  // `state.changed` commits bypass the executor's append seam (service writes on the run/thread
  // state streams, the seed at start, the agent's thread write). They used to carry no standing,
  // so an enforcement-required projection runner refused them outright. Service-origin writes are
  // runtime commits on behalf of validated callers: `enforcement`, like `run.started`. The agent's
  // own thread write is only ever a `claim`.
  const directAgents: AgentDefinition[] = [
    {
      id: "agent.direct-waiter",
      version: "1",
      run: async (_input, ctx) => {
        await ctx.waitFor("gate", { type: "human-approval", condition: { kind: "human_approval" }, payload: {} });
        return { ok: true };
      },
    },
    {
      id: "agent.direct-sharer",
      version: "1",
      run: async (_input, ctx) => {
        await ctx.updateSharedState("write", { snapshot: { source: "agent" } });
        return { ok: true };
      },
    },
  ];

  async function untilWaiting(runtime: Awaited<ReturnType<typeof createRuntime>>, runId: string) {
    for (let i = 0; i < 200; i++) {
      const view = await runtime.service.getRun(caller, { runId });
      if (view.waitingOn.length > 0) return view;
      await Bun.sleep(5);
    }
    throw new Error(`run ${runId} never waited`);
  }

  function recorder(name: string) {
    const applied: string[] = [];
    const recorded: string[] = [];
    const projection: Projection = {
      name,
      version: "1",
      apply(event, _state, standing) {
        applied.push(`${event.eventType}:${standing ?? "none"}`);
        return [];
      },
      record(event, _state, standing) {
        recorded.push(`${event.eventType}:${standing ?? "none"}`);
        return [];
      },
    };
    return { projection, applied, recorded };
  }

  test("caller-seeded and service state writes are enforcement and reach an enforced runner's apply", async () => {
    const runtime = await createRuntime({ store: ":memory:", agents: directAgents, policy, actions: actions() });
    try {
      const threadId = "direct-thread";
      const run = await runtime.service.startRun(caller, { agent: "agent.direct-waiter", input: {}, idempotencyKey: "seed-1", state: { seeded: true } });
      await untilWaiting(runtime, run.runId);
      await runtime.service.updateState(caller, { runId: run.runId, update: { snapshot: { seeded: true, edited: true } }, idempotencyKey: "u1" });
      await runtime.service.updateSharedState(caller, { threadId, update: { snapshot: { edited: true } }, idempotencyKey: "t1" });

      const seeded = (await runtime.store.readStream(`run-state-${run.runId}`)).filter((e) => e.eventType === "state.changed");
      expect(seeded.length).toBe(2);
      for (const e of seeded) expect((e.metadata as { standing?: string }).standing).toBe("enforcement");
      const thread = (await runtime.store.readStream(`thread-state:t:${threadId}`)).filter((e) => e.eventType === "state.changed");
      expect(thread).toHaveLength(1);
      expect((thread[0]!.metadata as { standing?: string }).standing).toBe("enforcement");

      const { projection, applied, recorded } = recorder("direct-enforcement");
      const runner = new ProjectionRunner(runtime.store, projection, { enforcement: "enforce" });
      const result = await runner.catchUp();
      expect(result.status).toBe("ok");
      // All three service-written state.changed events are applied by the enforced runner.
      expect(applied.filter((a) => a === "state.changed:enforcement")).toHaveLength(3);
      expect(recorded.filter((a) => a.startsWith("state.changed"))).toEqual([]);
      await runner.stop();
    } finally {
      await runtime.close();
    }
  });

  test("an agent's shared-state write arrives as claim: evidence to an enforced runner, never apply", async () => {
    const runtime = await createRuntime({ store: ":memory:", agents: directAgents, policy, actions: actions(), eventAuthority: "enforce" });
    try {
      const run = await runtime.service.startRun(caller, { agent: "agent.direct-sharer", input: {}, idempotencyKey: "share-1", correlationId: "direct-agent-thread" });
      await runtime.idle();
      expect((await runtime.service.getRun(caller, { runId: run.runId })).status).toBe("completed");
      const written = (await runtime.store.readStream("thread-state:t:direct-agent-thread")).filter((e) => e.eventType === "state.changed");
      expect(written).toHaveLength(1);
      expect((written[0]!.metadata as { standing?: string }).standing).toBe("claim");

      const { projection, applied, recorded } = recorder("direct-claim");
      const runner = new ProjectionRunner(runtime.store, projection, { enforcement: "enforce" });
      await runner.catchUp();
      expect(applied.filter((a) => a.startsWith("state.changed"))).toEqual([]);
      expect(recorded.filter((a) => a === "state.changed:claim")).toHaveLength(1);
      await runner.stop();
    } finally {
      await runtime.close();
    }
  });
});

describe("Q51 cutover: RLM/continuation enforcement standing and observation standing under enforced runners", () => {
  const cutoverAgents: AgentDefinition[] = [
    {
      id: "agent.cutover-waiter",
      version: "1",
      run: async (_input, ctx) => {
        await ctx.waitFor("gate", { type: "human-approval", condition: { kind: "human_approval" }, payload: {} });
        return { ok: true };
      },
    },
  ];

  function recorder(name: string) {
    const applied: string[] = [];
    const recorded: string[] = [];
    const projection: Projection = {
      name,
      version: "1",
      apply(event, _state, standing) {
        applied.push(`${event.eventType}:${standing ?? "none"}`);
        return [];
      },
      record(event, _state, standing) {
        recorded.push(`${event.eventType}:${standing ?? "none"}`);
        return [];
      },
    };
    return { projection, applied, recorded };
  }

  async function untilWaiting(runtime: Awaited<ReturnType<typeof createRuntime>>, runId: string) {
    for (let i = 0; i < 200; i++) {
      const view = await runtime.service.getRun(caller, { runId });
      if (view.waitingOn.length > 0) return view;
      await Bun.sleep(5);
    }
    throw new Error(`run ${runId} never waited`);
  }

  test("modern RLM control and continuation lifecycle events reach apply under enforcement, not refused", async () => {
    const runtime = await createRuntime({ store: ":memory:", agents: cutoverAgents, policy, actions: actions(), eventAuthority: "enforce" });
    try {
      const run = await runtime.service.startRun(caller, { agent: "agent.cutover-waiter", input: {}, idempotencyKey: "cutover-rlm-1" });
      await untilWaiting(runtime, run.runId);
      // Commit modern RLM control events through the aggregate's builder, exactly as the
      // service/rlm paths do, on the parent's control stream.
      const first = (await runtime.store.readStream(runStream(run.runId)))[0]!;
      const control = buildControlEvents(
        { tenant: first.tenant, correlationId: first.correlationId, scopeId: first.scopeId, cause: first.eventId },
        run.runId,
        [
          { eventType: RLM_EVENTS.admitted, metadata: { invocationId: "inv-1" }, payload: { request: {} } },
          { eventType: RLM_EVENTS.childStarted, metadata: { invocationId: "inv-1" }, payload: {} },
        ],
        null,
      );
      await runtime.store.commit({ appends: [{ streamId: `rlm-control/${run.runId}`, expectedVersion: 0, events: control }] });
      const continuations = await runtime.service.listContinuations(caller, { runId: run.runId });
      expect(continuations).toHaveLength(1);
      await runtime.service.resolveContinuation(caller, { continuationId: continuations[0]!.id, action: "resume", input: { approved: true }, idempotencyKey: "cutover-resume-1" });
      await runtime.idle();

      const { projection, applied, recorded } = recorder("q51-enforcement");
      const runner = new ProjectionRunner(runtime.store, projection, { enforcement: "enforce" });
      const result = await runner.catchUp();
      expect(result.status).toBe("ok");
      expect(applied).toContain(`${RLM_EVENTS.admitted}:enforcement`);
      expect(applied).toContain(`${RLM_EVENTS.childStarted}:enforcement`);
      expect(applied).toContain("continuation.opened:enforcement");
      expect(applied).toContain("continuation.resumed:enforcement");
      expect(recorded.filter((r) => r.startsWith("rlm.") || r.startsWith("continuation."))).toEqual([]);
      await runner.stop();
    } finally {
      await runtime.close();
    }
  });

  test("observation.recorded reaches apply with standing observation in a Cognate runner, and a strict establishment wrapper refuses it as authoritative", async () => {
    const runtime = await createRuntime({ store: ":memory:", agents: [], policy, actions: actions(), eventAuthority: "enforce" });
    try {
      await runtime.service.observe(caller, {
        kind: "port.available",
        subject: { worldId: "local", resource: "port/5173", kind: "port" },
        facts: { port: 5173 },
        source: { observer: "ports-observer" },
        observedAt: "2026-01-01T00:00:00Z",
        idempotencyKey: "cutover-obs-1",
      });

      // Cognate runner under enforcement: observation standing is applied (observational channel).
      const plain = recorder("q51-observation-plain");
      const plainRunner = new ProjectionRunner(runtime.store, plain.projection, { enforcement: "enforce" });
      await plainRunner.catchUp();
      expect(plain.applied).toContain("observation.recorded:observation");
      await plainRunner.stop();

      // Strict-wrapper analogue (the Workbench establishment pattern): only decision/enforcement
      // establish authoritative state for a declared-authoritative type; observation refuses.
      const declaredAuthoritative = new Set(["observation.recorded"]);
      const refusedAsAuthoritative: string[] = [];
      const strict: Projection = {
        name: "q51-observation-strict",
        version: "1",
        apply(event, _state, standing) {
          if (declaredAuthoritative.has(event.eventType) && standing !== "decision" && standing !== "enforcement") {
            refusedAsAuthoritative.push(`${event.eventType}:${standing ?? "none"}`);
            return [];
          }
          return [{ key: `established:${event.eventId}`, value: 1 }];
        },
      };
      const strictRunner = new ProjectionRunner(runtime.store, strict, { enforcement: "enforce" });
      await strictRunner.catchUp();
      expect(refusedAsAuthoritative).toEqual(["observation.recorded:observation"]);
      expect((await runtime.store.listProjection("q51-observation-strict")).filter((r) => r.key.startsWith("established:"))).toEqual([]);
      await strictRunner.stop();
    } finally {
      await runtime.close();
    }
  });
});
