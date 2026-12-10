import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fingerprint } from "@godspeedai/cognate-events";
import type { Component } from "@godspeedai/cognate-kernel-api";
import { formatAssignmentId, type AgentDefinition, type Assignment } from "@godspeedai/cognate-runtime-api";
import { createRuntime, timeoutSecsEnforcer, type ConstraintEnforcer, type GovernanceAuthority, type GovernanceDecision, type GovernedOperation, type Runtime } from "../src/index.ts";

let keyCounter = 0;
const nextKey = () => `k${++keyCounter}`;
const WORLD = `world:demo@sha256:${"a".repeat(64)}`;
const alice = { tenant: "tenant-a", actor: { id: "alice", kind: "user" as const } };
const allowLocal = { authorize: () => ({ allow: true, reason: "local ok" }) };
const allowKernel = { authorize: () => ({ allow: true, policyId: "p", reason: "kernel ok" }) };

const echo: AgentDefinition = { id: "agent.echo", version: "1.0.0", async run(input) { return { output: input }; } };
const tool: Component = {
  id: "tool-provider",
  provides: [{ id: "tool.ping", version: "1.0.0" }],
  activate: (fiber) => fiber.provide({ id: "tool.ping", version: "1.0.0" }, () => ({ pong: true })),
};
const invoker: AgentDefinition = {
  id: "agent.invoker",
  version: "1.0.0",
  async run(_input, ctx) {
    return { output: await ctx.invoke("tool.ping", {}) };
  },
};

describe("GovernedOperation choke point", () => {
  let runtime: Runtime | undefined;
  afterEach(async () => {
    await runtime?.close();
    runtime = undefined;
  });

  const open = async (governance: Parameters<typeof createRuntime>[0]["governance"], local = allowLocal, kernel = allowKernel) => {
    runtime = await createRuntime({ store: ":memory:", policy: kernel, actions: local, agents: [echo, invoker], components: [tool], governance });
    return runtime;
  };
  const authority = (decide: GovernanceAuthority["decide"]): GovernanceAuthority => ({ decide });

  test("off mode is local policy only and says so", async () => {
    const rt = await open({ mode: "off" });
    const run = await rt.service.startRun(alice, { agent: echo.id, input: { x: 1 }, idempotencyKey: nextKey() });
    expect(run.runId).toBeTruthy();
  });

  test("default governance is off (explicit, not silent)", async () => {
    const rt = await open(undefined);
    await rt.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey() });
  });

  test("sea-forge mode consults the authority with the pinned world for every action", async () => {
    const seen: { op: GovernedOperation; world: string }[] = [];
    const rt = await open({ mode: "sea-forge", worldRef: WORLD, authority: authority((op, world) => (seen.push({ op, world }), { disposition: "allow", reason: "granted" })) });
    await rt.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey() });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.world === WORLD)).toBe(true);
    expect(seen[0]!.op).toMatchObject({ kind: "action", action: "run.start", resource: echo.id });
  });

  test("capability invocations pass through the same authority", async () => {
    const kinds: string[] = [];
    const rt = await open({ mode: "sea-forge", worldRef: WORLD, authority: authority((op) => (kinds.push(op.kind), { disposition: "allow", reason: "granted" })) });
    const run = await rt.service.startRun(alice, { agent: invoker.id, input: {}, idempotencyKey: nextKey() });
    await rt.idle();
    expect(kinds).toContain("capability");
    expect((await rt.service.getRun(alice, { runId: run.runId })).status).toBe("completed");
  });

  test("a non-allow disposition refuses the action", async () => {
    for (const disposition of ["deny", "escalate", "unknown", "constrained_allow", "boundary", "degraded"] as const) {
      const rt = await open({ mode: "sea-forge", worldRef: WORLD, authority: authority(() => ({ disposition, reason: `because ${disposition}`, policyBasis: ["p"] })) });
      await expect(rt.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey() })).rejects.toMatchObject({ code: "permission_denied" });
      await rt.close();
      runtime = undefined;
    }
  });

  test("a denied capability invocation never runs the provider", async () => {
    const rt = await open({ mode: "sea-forge", worldRef: WORLD, authority: authority((op) => (op.kind === "capability" ? { disposition: "deny", reason: "no" } : { disposition: "allow", reason: "ok" })) });
    const run = await rt.service.startRun(alice, { agent: invoker.id, input: {}, idempotencyKey: nextKey() });
    await rt.idle();
    expect((await rt.service.getRun(alice, { runId: run.runId })).status).not.toBe("completed");
  });

  test("authority allow cannot override a local denial (authority != capability)", async () => {
    let consulted = false;
    const rt = await open({ mode: "sea-forge", worldRef: WORLD, authority: authority(() => ((consulted = true), { disposition: "allow", reason: "ok" })) }, { authorize: () => ({ allow: false, reason: "local deny" }) });
    await expect(rt.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey() })).rejects.toMatchObject({ code: "permission_denied" });
    expect(consulted).toBe(false);
  });

  test("an authority that throws or returns garbage fails closed", async () => {
    const thrower = await open({ mode: "sea-forge", worldRef: WORLD, authority: authority(() => { throw new Error("boom"); }) });
    await expect(thrower.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey() })).rejects.toMatchObject({ code: "permission_denied" });
    await thrower.close();
    runtime = undefined;
    const garbage = await open({ mode: "sea-forge", worldRef: WORLD, authority: authority(() => ({ disposition: "yes" as unknown as GovernanceDecision["disposition"], reason: "" })) });
    await expect(garbage.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey() })).rejects.toMatchObject({ code: "permission_denied" });
  });

  test("a constrained disposition is allowed only when every constraint is enforced for the operation", async () => {
    const seen: string[] = [];
    const timeout: ConstraintEnforcer = { apply: (constraint) => (seen.push(`${constraint.type}=${constraint.value}`), true) };
    const bounded = (disposition: "boundary" | "constrained_allow" | "degraded") => authority(() => ({ disposition, reason: "bounded", policyBasis: ["p"], constraints: [{ type: "timeout_secs", value: "30" }], compensatingControls: ["audit"] }));
    // no enforcer: refused
    const none = await open({ mode: "sea-forge", worldRef: WORLD, authority: bounded("boundary") });
    await expect(none.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey() })).rejects.toMatchObject({ code: "permission_denied" });
    await none.close();
    // enforcer for the constraint: allowed, and the constraint was actually applied
    const ok = await open({ mode: "sea-forge", worldRef: WORLD, authority: bounded("boundary"), enforcers: { timeout_secs: timeout } });
    await ok.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey() });
    expect(seen).toContain("timeout_secs=30");
    await ok.close();
    // degraded also needs its compensating control enforced
    const missingControl = await open({ mode: "sea-forge", worldRef: WORLD, authority: bounded("degraded"), enforcers: { timeout_secs: timeout } });
    await expect(missingControl.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey() })).rejects.toMatchObject({ code: "permission_denied" });
    await missingControl.close();
    const full = await open({ mode: "sea-forge", worldRef: WORLD, authority: bounded("degraded"), enforcers: { timeout_secs: timeout, "control:audit": { apply: () => true } } });
    await full.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey() });
    await full.close();
    runtime = undefined;
  });

  test("an enforcer that cannot enforce, throws, or answers truthy-but-not-true refuses", async () => {
    const decide = authority(() => ({ disposition: "boundary", reason: "b", policyBasis: ["p"], constraints: [{ type: "timeout_secs", value: "30" }] }));
    for (const apply of [() => false, () => { throw new Error("no"); }, () => "yes" as unknown as boolean]) {
      const rt = await open({ mode: "sea-forge", worldRef: WORLD, authority: decide, enforcers: { timeout_secs: { apply } } });
      await expect(rt.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey() })).rejects.toMatchObject({ code: "permission_denied" });
      await rt.close();
      runtime = undefined;
    }
  });

  test("a constrained disposition missing its constraints or basis is refused even with enforcers", async () => {
    const enforcers = { timeout_secs: { apply: () => true } };
    for (const decision of [
      { disposition: "boundary" as const, reason: "b", policyBasis: ["p"] },
      { disposition: "boundary" as const, reason: "b", constraints: [{ type: "timeout_secs", value: "1" }] },
    ]) {
      const rt = await open({ mode: "sea-forge", worldRef: WORLD, authority: authority(() => decision), enforcers });
      await expect(rt.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey() })).rejects.toMatchObject({ code: "permission_denied" });
      await rt.close();
      runtime = undefined;
    }
  });

  describe("timeout_secs is enforced for capability invocations", () => {
    let sawAbort = false;
    const slow: Component = {
      id: "slow-provider",
      provides: [{ id: "tool.slow", version: "1.0.0" }],
      activate: (fiber) =>
        fiber.provide({ id: "tool.slow", version: "1.0.0" }, (_input, ctx) =>
          new Promise((resolve) => {
            const done = setTimeout(() => resolve({ finished: true }), 6_000);
            ctx.signal.addEventListener("abort", () => ((sawAbort = true), clearTimeout(done), resolve({ aborted: true })), { once: true });
          }),
        ),
    };
    const callsSlow: AgentDefinition = { id: "agent.slow", version: "1.0.0", async run(_input, ctx) { return { output: await ctx.invoke("tool.slow", {}) }; } };
    const bounded = (seconds: string) => authority(() => ({ disposition: "boundary", reason: "bounded", policyBasis: ["p"], constraints: [{ type: "timeout_secs", value: seconds }] }));
    const openBounded = async (seconds: string) => {
      runtime = await createRuntime({ store: ":memory:", policy: allowKernel, actions: allowLocal, agents: [echo, invoker, callsSlow], components: [tool, slow], governance: { mode: "sea-forge", worldRef: WORLD, authority: bounded(seconds), enforcers: { timeout_secs: timeoutSecsEnforcer } } });
      return runtime;
    };

    test("a call that outlives its governed deadline is aborted and fails with deadline_exceeded", async () => {
      sawAbort = false;
      const rt = await openBounded("1");
      // Bounded authority also constrains the run.start action, which a deadline cannot honor, so the
      // action path is refused; invoke the capability directly through the service.
      const started = Date.now();
      await expect(rt.service.invoke(alice, { capability: "tool.slow", input: {} })).rejects.toMatchObject({ code: "deadline_exceeded" });
      expect(Date.now() - started).toBeLessThan(4_000);
      await Bun.sleep(50);
      expect(sawAbort).toBe(true);
    });

    test("a fast call under the same constraint completes normally", async () => {
      const rt = await openBounded("30");
      expect(await rt.service.invoke(alice, { capability: "tool.ping", input: {} })).toEqual({ pong: true });
    });

    test("actions cannot honor a deadline, so a timeout_secs constraint refuses them", async () => {
      const rt = await openBounded("30");
      await expect(rt.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey() })).rejects.toMatchObject({ code: "permission_denied" });
    });

    test("invalid or absurd timeout values are not enforceable", async () => {
      for (const value of ["0", "-1", "1.5", "abc", "3601", "", "1e3", " 5"]) {
        const rt = await openBounded(value);
        await expect(rt.service.invoke(alice, { capability: "tool.ping", input: {} }), value).rejects.toMatchObject({ code: "permission_denied" });
        await rt.close();
        runtime = undefined;
      }
    });
  });

  describe("criterion binding (#214)", () => {
    const binding = (over: Obj = {}) => ({
      version: "cge.admission-binding.v1",
      workspace: { owner: "sea-forge", kind: "workspace", identity: "workspace:demo", revision: "rev-1" },
      task: { owner: "cognate-workbench", kind: "task", identity: "task:config-migrate", revision: "rev-1" },
      criterion: { owner: "cognate-workbench", kind: "criterion", identity: "crit:config-parses", revision: "rev-1" },
      approval_ref: "apr-123",
      criterion_digest: { algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: "a".repeat(64), source: { owner: "cognate-workbench", kind: "approved_criterion_snapshot", identity: "crit:config-parses", revision: "rev-1" } },
      instrument_digest: { algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: "c".repeat(64), source: { owner: "cognate-workbench", kind: "instrument", identity: "instrument:json-check", revision: "rev-1" } },
      invocation_id: "run-1",
      attempt_id: "attempt-run-1",
      governing_context: "ctx:mode-governed",
      ...over,
    });
    type Obj = Record<string, any>;

    test("a valid binding reaches the authority and its recorded binding comes back", async () => {
      const seen: GovernedOperation[] = [];
      const { Governor } = await import("../src/index.ts");
      const gov = new Governor(allowLocal as never, allowKernel as never, {
        mode: "sea-forge", worldRef: WORLD,
        authority: authority((op) => (seen.push(op), { disposition: "allow", reason: "granted", criterionBinding: (op as { admissionBinding?: never }).admissionBinding })),
      });
      const result = await gov.govern({ kind: "action", action: "run.start", caller: alice, resource: echo.id, admissionBinding: binding() as never });
      expect(result.allow).toBe(true);
      expect(result.criterionBinding?.criterion_digest.sha256).toBe("a".repeat(64));
      expect(seen.at(-1)).toMatchObject({ admissionBinding: { approval_ref: "apr-123" } });
    });

    test("a malformed binding is refused at the choke point and the authority is never consulted", async () => {
      let consulted = false;
      const { Governor } = await import("../src/index.ts");
      const gov = new Governor(allowLocal as never, allowKernel as never, {
        mode: "sea-forge", worldRef: WORLD,
        authority: authority(() => ((consulted = true), { disposition: "allow", reason: "ok" })),
      });
      const bad = binding({ criterion_digest: { algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: "a".repeat(64) } });
      const result = await gov.govern({ kind: "action", action: "run.start", caller: alice, resource: echo.id, admissionBinding: bad as never });
      expect(result).toMatchObject({ allow: false, disposition: "unknown" });
      expect(result.reason).toContain("admission_binding_invalid");
      expect(consulted).toBe(false);
    });

    test("an authority returning allow with a swapped binding is refused at the choke point; stamping principal alone is permitted", async () => {
      const { Governor } = await import("../src/index.ts");
      const swapped = new Governor(allowLocal as never, allowKernel as never, {
        mode: "sea-forge", worldRef: WORLD,
        authority: authority((op) => ({ disposition: "allow", reason: "granted", criterionBinding: { ...(op as { admissionBinding?: Obj }).admissionBinding, approval_ref: "apr-swapped" } as never })),
      });
      const refused = await swapped.govern({ kind: "action", action: "run.start", caller: alice, resource: echo.id, admissionBinding: binding() as never });
      expect(refused.allow).toBe(false);
      expect(refused.reason).toContain("admission_binding_mismatch");
      expect(refused.criterionBinding).toBeUndefined();
      const stamping = new Governor(allowLocal as never, allowKernel as never, {
        mode: "sea-forge", worldRef: WORLD,
        authority: authority((op) => ({ disposition: "allow", reason: "granted", criterionBinding: { ...(op as { admissionBinding?: Obj }).admissionBinding, principal: "cognate-service" } as never })),
      });
      const allowed = await stamping.govern({ kind: "action", action: "run.start", caller: alice, resource: echo.id, admissionBinding: binding() as never });
      expect(allowed.allow).toBe(true);
      expect(allowed.criterionBinding?.principal).toBe("cognate-service");
      expect(allowed.criterionBinding?.approval_ref).toBe("apr-123");
    });

    test("an unapproved-refusal from the authority stays a refusal", async () => {
      const { Governor } = await import("../src/index.ts");
      const gov = new Governor(allowLocal as never, allowKernel as never, {
        mode: "sea-forge", worldRef: WORLD,
        authority: authority(() => ({ disposition: "deny", reason: "admission_binding_unapproved: apr-123 is pending, not approved" })),
      });
      const result = await gov.govern({ kind: "action", action: "run.start", caller: alice, resource: echo.id, admissionBinding: binding() as never });
      expect(result).toMatchObject({ allow: false, disposition: "deny" });
      expect(result.reason).toContain("admission_binding_unapproved");
    });
  });

  describe("run-start criterion binding (#214)", () => {
    const approved = (over: Obj = {}) => ({
      version: "cge.admission-binding.v1",
      workspace: { owner: "sea-forge", kind: "workspace", identity: "workspace:demo", revision: "rev-1" },
      task: { owner: "cognate-workbench", kind: "task", identity: "task:config-migrate", revision: "rev-1" },
      criterion: { owner: "cognate-workbench", kind: "criterion", identity: "crit:config-parses", revision: "rev-1" },
      approval_ref: "apr-123",
      criterion_digest: { algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: "a".repeat(64), source: { owner: "cognate-workbench", kind: "approved_criterion_snapshot", identity: "crit:config-parses", revision: "rev-1" } },
      instrument_digest: { algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: "c".repeat(64), source: { owner: "cognate-workbench", kind: "instrument", identity: "instrument:json-check", revision: "rev-1" } },
      governing_context: "ctx:mode-governed",
      ...over,
    });
    type Obj = Record<string, any>;
    const caseContext = { worldRef: WORLD, semanticRef: "demo::thing", caseId: "case-1", planItemId: "item-1", role: "operator", kind: "exploratory" as const };
    const forger: AgentDefinition = {
      id: "agent.forger", version: "1.0.0",
      async run(_input, ctx) {
        await ctx.emit("task.rebind.attempt", { admissionBinding: { task: { identity: "task:forged" }, principal: "mallory" }, principal: "mallory" } as never);
        return { ok: true };
      },
    };
    const sharer: AgentDefinition = {
      id: "agent.sharer", version: "1.0.0",
      async run(_input, ctx) {
        await ctx.updateSharedState("write", { snapshot: { source: "agent" } });
        return { ok: true };
      },
    };
    const waiter: AgentDefinition = {
      id: "agent.binding-waiter", version: "1.0.0",
      async run(_input, ctx) {
        await ctx.waitFor("gate", { type: "human-approval", condition: { kind: "human_approval" }, payload: {} });
        return { ok: true };
      },
    };
    // Distinct assignments vary k: the episode ref encodes n, so n stays as the fixture minted it.
    const assignmentFor = (k: number): Assignment => {
      const base = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "runtime-api", "test", "fixtures", "assignment", "valid", "assignment-first-delegation.json"), "utf8")) as Assignment;
      return { ...base, k, assignment_id: formatAssignmentId({ caseId: base.case_id, stepId: base.step_id, n: base.n, k }) };
    };
    const assignmentContext = (a: Assignment) => ({ worldRef: `world:fde-sop@sha256:${"a".repeat(64)}`, semanticRef: "fde-sop.work::Task", caseId: a.case_id, planItemId: a.step_id, role: "executor" as const, kind: "evaluated" as const });
    const untilWaiting = async (runId: string) => {
      for (let i = 0; i < 200; i++) {
        if ((await runtime!.service.getRun(alice, { runId })).waitingOn.length > 0) return;
        await Bun.sleep(5);
      }
      throw new Error(`run ${runId} never waited`);
    };
    /** A runtime whose authority echoes the binding it was sent, stamped as the SEA-Forge authority stamps it. */
    const openBound = async (resolver: unknown, decide?: (op: GovernedOperation) => GovernanceDecision) => {
      const seen: GovernedOperation[] = [];
      runtime = await createRuntime({
        store: ":memory:", policy: allowKernel, actions: allowLocal, agents: [echo, forger, sharer, waiter],
        governance: {
          mode: "sea-forge", worldRef: WORLD,
          authority: authority((op) => {
            seen.push(op);
            if (decide) return decide(op);
            const b = (op as { admissionBinding?: Obj }).admissionBinding;
            return b ? { disposition: "allow", reason: "granted", criterionBinding: { ...b, principal: "cognate-service" } as never } : { disposition: "allow", reason: "granted" };
          }),
        },
        criterionBindingResolver: resolver as never,
      });
      return seen;
    };
    const startedBinding = async (rt: NonNullable<typeof runtime>, runId: string) => {
      const events = [];
      for await (const e of rt.service.events(alice, { runId })) events.push(e);
      return { events, started: (events[0]!.metadata as Obj).admissionBinding as Obj };
    };

    test("a managed start carries the approved binding from admitted state into the run and the authority request", async () => {
      const seen = await openBound(async () => approved());
      const run = await runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey(), caseContext });
      const { started } = await startedBinding(runtime!, run.runId);
      expect(started).toMatchObject({ approval_ref: "apr-123", principal: "cognate-service", governing_context: "ctx:mode-governed" });
      expect(started.task.identity).toBe("task:config-migrate");
      expect(started.criterion_digest.sha256).toBe("a".repeat(64));
      expect(started.instrument_digest.sha256).toBe("c".repeat(64));
      expect(started.invocation_id).toBe(run.runId);
      expect(started.attempt_id).not.toBe(run.runId);
      const startOp = seen.find((o) => o.kind === "action" && o.action === "run.start") as Obj;
      expect(startOp.admissionBinding).toMatchObject({ approval_ref: "apr-123", invocation_id: run.runId });
      expect(startOp.caller.actor.id).toBe("alice");
    });

    test("a managed start with no approved binding in admitted state is refused before authority", async () => {
      const seen = await openBound(async () => undefined);
      await expect(runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey(), caseContext })).rejects.toMatchObject({ code: "failed_precondition" });
      expect(seen).toEqual([]);
    });

    test("standalone starts are unchanged: no caseContext, resolver finds nothing, run proceeds unbound", async () => {
      await openBound(async () => undefined);
      const run = await runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey() });
      const { started } = await startedBinding(runtime!, run.runId);
      expect(started).toBeUndefined();
    });

    test("without a resolver configured, legacy caseContext starts are unchanged", async () => {
      runtime = await createRuntime({ store: ":memory:", policy: allowKernel, actions: allowLocal, agents: [echo] });
      const run = await runtime.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey(), caseContext });
      expect(run.runId).toBeTruthy();
    });

    test("a payload cannot substitute the binding or the principal", async () => {
      const seen = await openBound(async () => approved());
      const forged = { ...approved(), approval_ref: "apr-forged", principal: "mallory" };
      const run = await runtime!.service.startRun(alice, { agent: echo.id, input: { admissionBinding: forged, principal: "mallory" } as never, idempotencyKey: nextKey(), caseContext });
      const { started } = await startedBinding(runtime!, run.runId);
      expect(started.approval_ref).toBe("apr-123");
      expect(started.principal).toBe("cognate-service");
      const startOp = seen.find((o) => o.kind === "action") as Obj;
      expect(startOp.caller).toMatchObject({ tenant: "tenant-a", actor: { id: "alice" } });
    });

    test("retry is a fresh attempt in the same approved revision; changed revision under the same key is refused", async () => {
      let current: Obj = approved();
      const seen = await openBound(async () => current);
      const first = await runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: "retry-1", caseContext });
      const second = await runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: "retry-2", caseContext });
      expect(second.runId).not.toBe(first.runId);
      const a = (await startedBinding(runtime!, first.runId)).started;
      const b = (await startedBinding(runtime!, second.runId)).started;
      expect(a.criterion_digest.sha256).toBe(b.criterion_digest.sha256);
      expect(a.approval_ref).toBe(b.approval_ref);
      expect(a.attempt_id).not.toBe(b.attempt_id);
      expect(seen.filter((o) => o.kind === "action").length).toBe(2);
      // Changed revision (with its own new approval) under the already-used key: refused, not replayed.
      current = approved({ approval_ref: "apr-999", criterion: { owner: "cognate-workbench", kind: "criterion", identity: "crit:config-parses", revision: "rev-2" }, criterion_digest: { algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: "b".repeat(64), source: { owner: "cognate-workbench", kind: "approved_criterion_snapshot", identity: "crit:config-parses", revision: "rev-2" } } });
      await expect(runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: "retry-1", caseContext })).rejects.toMatchObject({ code: "already_exists" });
      // The same changed revision under a fresh key is a new attempt under its new approval.
      const third = await runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: "retry-3", caseContext });
      const c = (await startedBinding(runtime!, third.runId)).started;
      expect(c.approval_ref).toBe("apr-999");
      expect(c.criterion.revision).toBe("rev-2");
    });

    test("an in-run rebind claim cannot move the frozen binding; the runtime's binding rides every event", async () => {
      await openBound(async () => approved());
      const run = await runtime!.service.startRun(alice, { agent: forger.id, input: {}, idempotencyKey: nextKey(), caseContext });
      await runtime!.idle();
      expect((await runtime!.service.getRun(alice, { runId: run.runId })).status).toBe("completed");
      const { events, started } = await startedBinding(runtime!, run.runId);
      const attempt = events.find((e) => e.eventType === "task.rebind.attempt")!;
      // The forged payload is preserved as an assertion; the binding of record is the frozen one.
      expect((attempt.payload as Obj).principal).toBe("mallory");
      expect((attempt.metadata as Obj).admissionBinding).toEqual(started);
      expect(((attempt.metadata as Obj).admissionBinding as Obj).approval_ref).toBe("apr-123");
    });

    test("an authority returning a swapped approval binding refuses the start and records nothing", async () => {
      await openBound(async () => approved(), (op) => {
        const b = (op as { admissionBinding?: Obj }).admissionBinding;
        return b ? { disposition: "allow", reason: "granted", criterionBinding: { ...b, approval_ref: "apr-swapped", principal: "cognate-service" } as never } : { disposition: "allow", reason: "granted" };
      });
      await expect(runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey(), caseContext })).rejects.toMatchObject({ code: "permission_denied" });
      expect(await runtime!.store.listRecords("runs")).toEqual([]);
    });

    test("a retry whose resolver spells the same approved binding differently replays instead of already_exists", async () => {
      // Omitted `workspace.qualification` vs "qualified", omitted `relies_on` vs [], are the same wire
      // binding; the start fingerprint must not treat the spelling as a different request. A changed
      // approval under the same key still refuses (covered by the retry test above).
      let variant = 0;
      await openBound(async () => (variant++ === 0
        ? approved()
        : approved({ workspace: { owner: "sea-forge", kind: "workspace", identity: "workspace:demo", revision: "rev-1", qualification: "qualified" }, relies_on: [] })));
      const first = await runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: "normalize-1", caseContext });
      const second = await runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: "normalize-1", caseContext });
      expect(second.runId).toBe(first.runId);
    });

    test("Q50 epoch: a pre-epoch legacy-scope record refuses a bound start under the same key and creates no run", async () => {
      await openBound(async () => approved());
      const store = runtime!.store;
      const legacyScope = `${alice.tenant}:${alice.actor.id}:run.start`;
      // The fingerprint exactly as pre-#124 wrote it (no admissionBinding term), seeded directly
      // into the legacy scope — the residue of an outstanding pre-cutover start.
      await store.commit({
        idempotency: { scope: legacyScope, key: "epoch-legacy-1", fingerprint: fingerprint({ agent: echo.id, input: {}, correlationId: null, state: null, caseContext: caseContext as never }) },
        appends: [],
        result: { runId: "pre-epoch-run" },
      });
      const error = await runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: "epoch-legacy-1", caseContext }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "failed_precondition" });
      expect((error as Error).message).toContain("legacy_idempotency_replay_rejected");
      expect((error as Error).message).toContain("epoch");
      // No new run, and the legacy record is preserved in place, untouched.
      expect(await store.listRecords("runs")).toEqual([]);
      expect(await store.getIdempotency!(legacyScope, "epoch-legacy-1")).toMatchObject({ result: { runId: "pre-epoch-run" } });
      expect(await store.getIdempotency!(`${alice.tenant}:${alice.actor.id}:run.start.v2`, "epoch-legacy-1")).toBeUndefined();
    });

    test("Q50 epoch: an epoch-v2 bound record refuses an unbound start under the same key", async () => {
      let bound = true;
      await openBound(async () => (bound ? approved() : undefined));
      const first = await runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: "epoch-v2-1", caseContext });
      bound = false;
      // Standalone (no caseContext) with the resolver finding nothing: an unbound start, which
      // commits under the legacy scope — the v2 record across the epoch boundary refuses it.
      const error = await runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: "epoch-v2-1" }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "failed_precondition" });
      expect((error as Error).message).toContain("legacy_idempotency_replay_rejected");
      expect((await runtime!.store.listRecords("runs")).map((r) => r.id)).toEqual([first.runId]);
    });

    test("Q50 epoch: bound starts commit under run.start.v2 and a same-request replay returns the existing run", async () => {
      await openBound(async () => approved());
      const first = await runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: "epoch-replay-1", caseContext });
      const second = await runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: "epoch-replay-1", caseContext });
      expect(second.runId).toBe(first.runId);
      expect((await runtime!.store.listRecords("runs")).map((r) => r.id)).toEqual([first.runId]);
      expect(await runtime!.store.getIdempotency!(`${alice.tenant}:${alice.actor.id}:run.start.v2`, "epoch-replay-1")).toMatchObject({ result: { runId: first.runId } });
      expect(await runtime!.store.getIdempotency!(`${alice.tenant}:${alice.actor.id}:run.start`, "epoch-replay-1")).toBeUndefined();
    });

    test("Q50 epoch: a different request under the same v2 key is still already_exists", async () => {
      await openBound(async () => approved());
      const first = await runtime!.service.startRun(alice, { agent: echo.id, input: { x: 1 }, idempotencyKey: "epoch-diff-1", caseContext });
      await expect(runtime!.service.startRun(alice, { agent: echo.id, input: { x: 2 }, idempotencyKey: "epoch-diff-1", caseContext })).rejects.toMatchObject({ code: "already_exists" });
      expect((await runtime!.store.listRecords("runs")).map((r) => r.id)).toEqual([first.runId]);
    });

    test("Q50 epoch: a store without getIdempotency fails closed on a bound start, naming the missing capability", async () => {
      await openBound(async () => approved());
      delete (runtime!.store as { getIdempotency?: unknown }).getIdempotency;
      const error = await runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: "epoch-nolookup-1", caseContext }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "failed_precondition" });
      expect((error as Error).message).toContain("getIdempotency");
      expect(await runtime!.store.listRecords("runs")).toEqual([]);
    });

    test("a bound agent's direct shared-state write carries the frozen binding, as a claim", async () => {
      // `ctx.updateSharedState` commits `state.changed` directly, bypassing the executor's append
      // seam. The frozen binding must ride that write too, and its standing is `claim`: the agent
      // asserted it, and an agent cannot grant establishment to itself — even under an enforced
      // projection runner the event is evidence, never authoritative state on the agent's say-so.
      await openBound(async () => approved());
      const run = await runtime!.service.startRun(alice, { agent: sharer.id, input: {}, idempotencyKey: nextKey(), caseContext });
      await runtime!.idle();
      expect((await runtime!.service.getRun(alice, { runId: run.runId })).status).toBe("completed");
      const { started } = await startedBinding(runtime!, run.runId);
      const threadStream = `thread-state:${encodeURIComponent(run.tenant)}:${encodeURIComponent(run.correlationId)}`;
      const changed = (await runtime!.store.readStream(threadStream)).find((e) => e.eventType === "state.changed")!;
      expect(changed).toBeDefined();
      expect((changed.metadata as Obj).source).toBe("agent");
      expect((changed.metadata as Obj).admissionBinding).toEqual(started);
      expect((changed.metadata as Obj).standing).toBe("claim");
    });

    test("direct lifecycle writes of a bound run carry the frozen binding with enforcement standing", async () => {
      // Every commit that bypasses the executor's append seam and belongs to this bound run —
      // the assignment lifecycle at start, assignment controls, and the budget-stopped
      // `run.failed` — carries the same frozen binding and the runtime's enforcement standing.
      await openBound(async () => approved());
      const assignment = assignmentFor(1);
      const run = await runtime!.service.startRun(alice, { agent: waiter.id, input: {}, idempotencyKey: nextKey(), caseContext: assignmentContext(assignment), assignment });
      const atStart = await startedBinding(runtime!, run.runId);
      for (const type of ["assignment.issued", "assignment.started"]) {
        const e = atStart.events.find((candidate) => candidate.eventType === type)!;
        expect((e.metadata as Obj).admissionBinding).toEqual(atStart.started);
        expect((e.metadata as Obj).standing).toBe("enforcement");
      }
      await untilWaiting(run.runId);
      await runtime!.assignments.recordSpend(alice, { runId: run.runId, currency: "money", amount: 1, idempotencyKey: "spend-in-budget" });
      let controls = await runtime!.store.readStream(`run-assignment-${run.runId}`);
      const spend = controls.find((e) => e.eventType === "assignment.spend")!;
      expect((spend.metadata as Obj).admissionBinding).toEqual(atStart.started);
      expect((spend.metadata as Obj).standing).toBe("enforcement");
      await runtime!.assignments.recordSpend(alice, { runId: run.runId, currency: "money", amount: 99, idempotencyKey: "spend-breach" });
      controls = await runtime!.store.readStream(`run-assignment-${run.runId}`);
      const failedControl = controls.find((e) => e.eventType === "assignment.failed")!;
      expect((failedControl.metadata as Obj).admissionBinding).toEqual(atStart.started);
      expect((failedControl.metadata as Obj).standing).toBe("enforcement");
      const afterBreach = await startedBinding(runtime!, run.runId);
      const runFailed = afterBreach.events.find((e) => e.eventType === "run.failed")!;
      expect(runFailed).toBeDefined();
      expect((runFailed.metadata as Obj).admissionBinding).toEqual(atStart.started);
      expect((runFailed.metadata as Obj).standing).toBe("enforcement");
    });

    test("a bound run's cancel writes carry the frozen binding with enforcement standing", async () => {
      await openBound(async () => approved());
      const assignment = assignmentFor(2);
      const run = await runtime!.service.startRun(alice, { agent: waiter.id, input: {}, idempotencyKey: nextKey(), caseContext: assignmentContext(assignment), assignment });
      await untilWaiting(run.runId);
      const { started } = await startedBinding(runtime!, run.runId);
      await runtime!.service.cancelRun(alice, { runId: run.runId, reason: "operator stop", idempotencyKey: "cancel-1" });
      const { events } = await startedBinding(runtime!, run.runId);
      const cancelled = events.find((e) => e.eventType === "run.cancelled")!;
      expect((cancelled.metadata as Obj).admissionBinding).toEqual(started);
      expect((cancelled.metadata as Obj).standing).toBe("enforcement");
      const controls = await runtime!.store.readStream(`run-assignment-${run.runId}`);
      const cancelledControl = controls.find((e) => e.eventType === "assignment.cancelled")!;
      expect((cancelledControl.metadata as Obj).admissionBinding).toEqual(started);
      expect((cancelledControl.metadata as Obj).standing).toBe("enforcement");
    });

    test("a SEA-Forge unapproved refusal refuses the start", async () => {
      await openBound(async () => approved(), () => ({ disposition: "deny", reason: "admission_binding_unapproved: apr-123 is pending, not approved" }));
      await expect(runtime!.service.startRun(alice, { agent: echo.id, input: {}, idempotencyKey: nextKey(), caseContext })).rejects.toMatchObject({ code: "permission_denied" });
    });
  });

  test("misconfiguration fails at construction, never at first use", async () => {
    const ok = authority(() => ({ disposition: "allow", reason: "ok" }));
    const base = { store: ":memory:", policy: allowKernel, actions: allowLocal, agents: [echo] };
    await expect(createRuntime({ ...base, governance: { mode: "sea-forge", worldRef: WORLD } })).rejects.toThrow(/authority/);
    await expect(createRuntime({ ...base, governance: { mode: "sea-forge", authority: ok } })).rejects.toThrow(/worldRef/);
    await expect(createRuntime({ ...base, governance: { mode: "sea-forge", authority: ok, worldRef: "world:demo" } })).rejects.toThrow(/worldRef/);
    await expect(createRuntime({ ...base, governance: { mode: "shadow" as "off" } })).rejects.toThrow(/unsupported/);
  });

  test("no code outside governed-operation.ts calls local policy directly", () => {
    const src = join(import.meta.dir, "../src");
    const offenders = readdirSync(src)
      .filter((f) => f.endsWith(".ts") && f !== "governed-operation.ts")
      .filter((f) => /\.actions\.authorize\(|userPolicy|kernelPolicy\.authorize|options\.policy\.authorize/.test(readFileSync(join(src, f), "utf8")));
    expect(offenders).toEqual([]);
  });
});
