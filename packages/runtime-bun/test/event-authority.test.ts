// SLP slice 2: producer authority at the emission seam. An append is decided before it is committed, against
// the principal the runtime recorded — never against anything the agent puts in a payload.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentDefinition, type Assignment, type Caller, formatAssignmentId } from "@godspeedai/cognate-runtime-api";
import { type ActionPolicy, createRuntime } from "../src/index.ts";
import { runStream } from "../src/fold.ts";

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
    // Exactly the agent-origin emit: the runtime's own terminal is not sent to the policy at all.
    expect(seen).toEqual(["operator-1|agent.echo|workbench.task.created"]);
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
