// WP-23: a run opened from an assignment carries its id, episode, brief and budget; spend is tracked per currency;
// interruption and resume are recorded under the same id; a spend above a numeric limit stops the run with
// ASSIGNMENT_BUDGET_EXCEEDED; a run with no assignment behaves exactly as before.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { StoredEvent } from "@godspeedai/cognate-events";
import { openSqliteStore } from "@godspeedai/cognate-store-sqlite";
import { type AgentDefinition, type Assignment, type AssignmentCode, AssignmentRefusedError, type AssignmentAdmission, type AssignmentView, type CaseContext, type Caller, formatAssignmentId, runAssignmentLifecycle, ServiceError, validateAssignmentEvent } from "@godspeedai/cognate-runtime-api";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { ConcurrencyError } from "@godspeedai/cognate-events";
import { APPEND_MAX_ATTEMPTS, appendBackoffMs } from "../src/assignment.ts";
import { type ActionPolicy, createRuntime, type GovernanceAuthority, type GovernedOperation, type Runtime } from "../src/index.ts";

const FIXTURES = join(import.meta.dir, "..", "..", "runtime-api", "test", "fixtures", "assignment");
const fixture = (...p: string[]) => JSON.parse(readFileSync(join(FIXTURES, ...p), "utf8"));
const alice: Caller = { actor: { id: "alice", kind: "user" }, tenant: "t" };
const bob: Caller = { actor: { id: "bob", kind: "user" }, tenant: "t" };

const BASE: Assignment = fixture("valid", "assignment-first-delegation.json");
const episodeFor = (n: number) => BASE.episode_ref.replace(/:1@/, `:${n}@`);
/** The fixture assignment with delegation instance `k` of episode 1. */
const assignmentFor = (k: number, over: Partial<Assignment> = {}): Assignment => ({ ...BASE, k, assignment_id: formatAssignmentId({ caseId: BASE.case_id, stepId: BASE.step_id, n: BASE.n, k }), ...over });
const contextFor = (a: Assignment, over: Partial<CaseContext> = {}): CaseContext => ({
  worldRef: `world:fde-sop@sha256:${"a".repeat(64)}`, semanticRef: "fde-sop.work::Task", caseId: a.case_id, planItemId: a.step_id, role: "executor", kind: "evaluated", ...over,
});

/** Side effects an agent performs outside a durable step; an interrupted pass must not perform them. */
const effects: string[] = [];
const gates = new Map<string, { promise: Promise<void>; open: () => void }>();
const gate = (name: string) => {
  if (!gates.has(name)) {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    gates.set(name, { promise, open });
  }
  return gates.get(name)!;
};
const agents: AgentDefinition[] = [
  { id: "agent.quick", version: "1", run: async (_i, ctx) => ({ done: await ctx.step("a", () => 1) }) },
  { id: "agent.fails", version: "1", run: async () => { throw new Error("boom"); } },
  {
    id: "agent.gated",
    version: "1",
    run: async (input, ctx) => {
      await ctx.step("first", () => 1);
      await gate((input as { gate: string }).gate).promise;
      await ctx.step("second", () => (effects.push("second"), 2));
      return { done: true };
    },
  },
];

let runtime: Runtime | undefined;
afterEach(async () => {
  effects.length = 0;
  for (const g of gates.values()) g.open();
  gates.clear();
  await runtime?.close();
  runtime = undefined;
});

async function open(actions: ActionPolicy = { authorize: () => ({ allow: true, reason: "ok" }) }) {
  const seen: string[] = [];
  runtime = await createRuntime({
    store: ":memory:",
    agents,
    policy: { authorize: () => ({ allow: true, policyId: "test", reason: "ok" }) },
    actions,
    outboxFor: (event) => (seen.push(event.eventType), []),
  });
  return { rt: runtime, seen };
}
/** Runtime with a fake SEA verifier for the picked WP-23 link tests (current seam: RuntimeOptions.seaAssignmentAdmission). */
async function openAssigned(expiresAt = "2099-01-01T00:00:00Z", actions: ActionPolicy = { authorize: () => ({ allow: true, reason: "ok" }) }) {
  runtime = await createRuntime({
    store: ":memory:",
    agents,
    policy: { authorize: () => ({ allow: true, policyId: "test", reason: "ok" }) },
    actions,
    seaAssignmentAdmission: {
      verify: async (caller, ref) => ({ ...ref, tenant: caller.tenant, delegate: caller.actor, expiresAt, bindingDigest: "b".repeat(64), verifiedAssignment: { owner: "sea-forge", kind: "case_assignment", identity: ref.assignmentId, revision: "b".repeat(64) } }),
      lookup: async () => undefined,
    },
  });
  return { rt: runtime };
}
const eventsOf = async (rt: Runtime, runId: string) => {
  const out: StoredEvent[] = [];
  for await (const e of rt.service.events(alice, { runId })) out.push(e);
  return out;
};
const until = async (cond: () => Promise<boolean>, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await Bun.sleep(15);
  }
  throw new Error("condition not reached");
};
const status = async (rt: Runtime, runId: string) => (await rt.service.getRun(alice, { runId })).status;
async function start(rt: Runtime, agent: string, a: Assignment, key = `k-${a.assignment_id}`, extra: { linkExpiresAt?: string; caseContext?: CaseContext; input?: { readonly gate: string } } = {}) {
  return rt.service.startRun(alice, { agent, input: extra.input ?? {}, idempotencyKey: key, caseContext: extra.caseContext ?? contextFor(a), assignment: a, ...(extra.linkExpiresAt ? { linkExpiresAt: extra.linkExpiresAt } : {}) });
}
const refused = async (p: Promise<unknown>): Promise<AssignmentCode | string> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof AssignmentRefusedError) return e.assignmentCode;
    if (e instanceof ServiceError) return e.code;
    throw e;
  }
  return "NOT_REFUSED";
};
const lifecycle = (view: AssignmentView) => view.events.map((e) => e.event);

describe("opening a run from an assignment", () => {
  test("the run carries the id, episode, brief and budget; the case context is implied", async () => {
    const { rt } = await open();
    const a = assignmentFor(1);
    const run = await start(rt, "agent.quick", a);
    const events = await eventsOf(rt, run.runId);
    const started = events[0]!;
    expect(started.eventType).toBe("run.started");
    const meta = started.metadata as Record<string, any>;
    const { brief, ...binding } = a;
    expect(meta.assignment).toEqual(binding as never); // budget, episode, id frozen as issued; the brief is content
    expect((started.payload as any).assignmentBrief).toEqual(brief as never); // ...so it lives in the erasable payload
    expect(events[1]!.causationId).toBe(started.eventId); // run.started -> assignment.issued -> assignment.started
    expect(events[2]!.causationId).toBe(events[1]!.eventId);
    expect(meta.caseContext).toMatchObject({ caseId: "case-0001", planItemId: "item-03", assignmentId: a.assignment_id, episodeRef: a.episode_ref, principal: "alice" });
    await until(async () => (await status(rt, run.runId)) === "completed");
    const view = await rt.assignments.getAssignment(alice, { runId: run.runId });
    expect(view.status).toBe("completed");
    expect(lifecycle(view)).toEqual(["issued", "started", "completed"]);
    expect(view.assignment.brief.context_refs[0]!.trust).toBe("untrusted_reference");
    // Every recorded lifecycle event is a valid contract Event and the sequence passes the state machine.
    for (const e of view.events) expect(validateAssignmentEvent(e).ok).toBe(true);
    expect(runAssignmentLifecycle(view.events, { budget: a.budget }).ok).toBe(true);
    // every event of the run carries the context (so the interaction extension can name the assignment)
    for (const e of (await eventsOf(rt, run.runId)).filter((x) => x.eventType !== "run.started")) expect((e.metadata as any).caseContext.assignmentId).toBe(a.assignment_id);
  });

  test("a case context that disagrees with the assignment is refused", async () => {
    const { rt } = await open();
    const a = assignmentFor(1);
    expect(await refused(start(rt, "agent.quick", a, "x1", { caseContext: contextFor(a, { caseId: "case-9999" }) }))).toBe("ASSIGNMENT_ID_INVALID");
    expect(await refused(start(rt, "agent.quick", a, "x2", { caseContext: contextFor(a, { planItemId: "item-99" }) }))).toBe("ASSIGNMENT_ID_INVALID");
    expect(await refused(start(rt, "agent.quick", a, "x3", { caseContext: contextFor(a, { episodeRef: episodeFor(2) }) }))).toBe("ASSIGNMENT_EPISODE_CHANGED");
    expect(await refused(start(rt, "agent.quick", a, "x4", { caseContext: contextFor(a, { assignmentId: assignmentFor(2).assignment_id }) }))).toBe("ASSIGNMENT_ID_INVALID");
    expect(await refused(rt.service.startRun(alice, { agent: "agent.quick", input: {}, idempotencyKey: "x5", assignment: a }))).toBe("invalid_argument"); // no case context to imply
    expect((await rt.service.listRuns(alice, {})).length).toBe(0); // nothing was started
  });

  test("an agreeing context that names the same episode and id is accepted", async () => {
    const { rt } = await open();
    const a = assignmentFor(1);
    const run = await start(rt, "agent.quick", a, "ok", { caseContext: contextFor(a, { episodeRef: a.episode_ref, assignmentId: a.assignment_id }) });
    expect(run.status).not.toBe("failed");
  });

  test("payloads the contract refuses are refused with the contract's code", async () => {
    const { rt } = await open();
    const cases: [string, string][] = [
      ["id-n-differs-from-episode-ref.json", "ASSIGNMENT_ID_INVALID"],
      ["id-step-differs-from-episode-ref.json", "ASSIGNMENT_ID_INVALID"],
      ["fields-differ-from-id.json", "ASSIGNMENT_ID_INVALID"],
      ["budget-currency-repeated.json", "ASSIGNMENT_BUDGET_INVALID"],
      ["id-k-zero.json", "ASSIGNMENT_ID_INVALID"],
      ["budget-money-unit-not-iso.json", "invalid_argument"],
      ["brief-context-trusted.json", "invalid_argument"],
    ];
    for (const [file, code] of cases) {
      const a = fixture("invalid", file) as Assignment;
      expect(await refused(rt.service.startRun(alice, { agent: "agent.quick", input: {}, idempotencyKey: file, caseContext: contextFor(BASE), assignment: a }))).toBe(code);
    }
  });

  test("an assignment id is issued to one run only; a redelivered start returns the same run", async () => {
    const { rt } = await open();
    const a = assignmentFor(1);
    const first = await start(rt, "agent.quick", a, "same");
    const again = await start(rt, "agent.quick", a, "same");
    expect(again.runId).toBe(first.runId);
    expect(await refused(start(rt, "agent.quick", a, "other-key"))).toBe("ASSIGNMENT_ID_INVALID");
    expect((await rt.service.listRuns(alice, {})).length).toBe(1);
    const second = await start(rt, "agent.quick", assignmentFor(2)); // a new delegation instance takes a new k
    expect(second.runId).not.toBe(first.runId);
  });

  test("a run with no assignment behaves exactly as before", async () => {
    const { rt, seen } = await open();
    const run = await rt.service.startRun(alice, { agent: "agent.quick", input: {}, idempotencyKey: "plain" });
    await until(async () => (await status(rt, run.runId)) === "completed");
    expect((await eventsOf(rt, run.runId)).some((e) => e.eventType.startsWith("assignment."))).toBe(false);
    expect(seen.some((t) => t.startsWith("assignment."))).toBe(false);
    expect(await refused(rt.assignments.getAssignment(alice, { runId: run.runId }))).toBe("failed_precondition");
    expect(await refused(rt.assignments.interruptAssignment(alice, { runId: run.runId, reason: "x", idempotencyKey: "i" }))).toBe("failed_precondition");
  });
});

describe("interruption and resume", () => {
  test("interrupt pauses the run, resume continues it under the same id", async () => {
    const { rt } = await open();
    const a = assignmentFor(1);
    const run = await start(rt, "agent.gated", a, "g1", { input: { gate: "g1" } });
    await until(async () => (await eventsOf(rt, run.runId)).some((e) => e.eventType === "run.step.completed"));
    const interrupted = await rt.assignments.interruptAssignment(alice, { runId: run.runId, reason: "operator paused", idempotencyKey: "i1" });
    expect(interrupted.status).toBe("interrupted");
    expect(interrupted.events.at(-1)).toMatchObject({ event: "interrupted", reason: "operator paused", assignment_id: a.assignment_id, episode_ref: a.episode_ref });
    gate("g1").open(); // the paused agent is released but must not finish while interrupted
    await Bun.sleep(150);
    expect(await status(rt, run.runId)).toBe("running");
    expect((await eventsOf(rt, run.runId)).some((e) => e.eventType === "run.completed")).toBe(false);
    expect(effects).toEqual([]); // the interrupted pass stopped before the next step ran

    const resumed = await rt.assignments.resumeAssignment(alice, { runId: run.runId, idempotencyKey: "r1" });
    expect(resumed.status).toBe("resumed");
    await until(async () => (await status(rt, run.runId)) === "completed");
    const view = await rt.assignments.getAssignment(alice, { runId: run.runId });
    expect(lifecycle(view)).toEqual(["issued", "started", "interrupted", "resumed", "completed"]);
    expect(new Set(view.events.map((e) => e.assignment_id))).toEqual(new Set([a.assignment_id])); // one id for the whole sequence
    expect(new Set(view.events.map((e) => e.episode_ref))).toEqual(new Set([a.episode_ref]));
    expect(runAssignmentLifecycle(view.events, { budget: a.budget }).ok).toBe(true);
  });

  test("a restart while interrupted does not run the assignment; resume after the restart continues it", async () => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "cognate-asg-"));
    const boot = () => createRuntime({ store: join(dir, "app.sqlite"), agents, policy: { authorize: () => ({ allow: true, policyId: "test", reason: "ok" }) }, actions: { authorize: () => ({ allow: true, reason: "ok" }) } });
    const first = await boot();
    const a = assignmentFor(1);
    const run = await start(first, "agent.gated", a, "g11", { input: { gate: "g11" } });
    await until(async () => (await eventsOf(first, run.runId)).some((e) => e.eventType === "run.step.completed"));
    await first.assignments.interruptAssignment(alice, { runId: run.runId, reason: "x", idempotencyKey: "i1" });
    gate("g11").open(); // the interrupted pass halts at its next step; anything that executed the run again would now finish it
    await first.close();
    runtime = await boot();
    await Bun.sleep(400); // the new runtime reconciles non-terminal runs on start
    expect(await status(runtime, run.runId)).toBe("running");
    expect((await eventsOf(runtime, run.runId)).some((e) => e.eventType === "run.completed")).toBe(false);
    await runtime.assignments.resumeAssignment(alice, { runId: run.runId, idempotencyKey: "r1" });
    await until(async () => (await status(runtime!, run.runId)) === "completed");
    expect(lifecycle(await runtime.assignments.getAssignment(alice, { runId: run.runId }))).toEqual(["issued", "started", "interrupted", "resumed", "completed"]);
    await runtime.close();
    runtime = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  test("a replayed interrupt after a resume does not abort the resumed execution", async () => {
    const { rt } = await open();
    const run = await start(rt, "agent.gated", assignmentFor(1), "g12", { input: { gate: "g12" } });
    await until(async () => (await eventsOf(rt, run.runId)).some((e) => e.eventType === "run.step.completed"));
    const req = { runId: run.runId, reason: "x", idempotencyKey: "i1" };
    await rt.assignments.interruptAssignment(alice, req);
    await rt.assignments.resumeAssignment(alice, { runId: run.runId, idempotencyKey: "r1" });
    expect((await rt.assignments.interruptAssignment(alice, req)).status).toBe("resumed"); // the replay records nothing...
    gate("g12").open();
    await until(async () => (await status(rt, run.runId)) === "completed"); // ...and stops nothing
    expect(effects).toEqual(["second"]);
  });

  test("erasing assignment payloads keeps the assignment readable: state survives, content is gone", async () => {
    const { rt } = await open();
    const run = await start(rt, "agent.gated", assignmentFor(1), "g13", { input: { gate: "g13" } });
    await until(async () => (await eventsOf(rt, run.runId)).some((e) => e.eventType === "run.step.completed"));
    await rt.assignments.recordSpend(alice, { runId: run.runId, currency: "time", amount: 1, idempotencyKey: "s1" });
    await rt.assignments.interruptAssignment(alice, { runId: run.runId, reason: "private reason", idempotencyKey: "i1" });
    const before = await rt.assignments.getAssignment(alice, { runId: run.runId });
    for (const e of await eventsOf(rt, run.runId)) if (e.eventType === "run.started" || e.eventType.startsWith("assignment.")) await rt.erase(e.eventId, "gdpr", alice.actor);
    const after = await rt.assignments.getAssignment(alice, { runId: run.runId });
    expect(after.status).toBe("interrupted");
    expect(lifecycle(after)).toEqual(lifecycle(before));
    expect(after.spend).toEqual(before.spend);
    expect(after.acceptedSpend).toEqual(before.acceptedSpend);
    expect(after.assignment.brief.instruction).toBe("[erased]");
    expect(after.events.at(-1)!.reason).toBeUndefined();
    expect(JSON.stringify(await eventsOf(rt, run.runId))).not.toContain("private reason");
  });

  test("transitions the contract forbids are refused and record nothing", async () => {
    const { rt } = await open();
    const run = await start(rt, "agent.gated", assignmentFor(1), "g2", { input: { gate: "g2" } });
    await until(async () => (await eventsOf(rt, run.runId)).some((e) => e.eventType === "run.step.completed"));
    expect(await refused(rt.assignments.resumeAssignment(alice, { runId: run.runId, idempotencyKey: "r0" }))).toBe("ASSIGNMENT_TRANSITION_INVALID"); // resume without interrupt
    await rt.assignments.interruptAssignment(alice, { runId: run.runId, reason: "x", idempotencyKey: "i1" });
    expect(await refused(rt.assignments.interruptAssignment(alice, { runId: run.runId, reason: "again", idempotencyKey: "i2" }))).toBe("ASSIGNMENT_TRANSITION_INVALID");
    expect(lifecycle(await rt.assignments.getAssignment(alice, { runId: run.runId }))).toEqual(["issued", "started", "interrupted"]);
  });

  test("a redelivered interrupt or resume (same key) records one event", async () => {
    const { rt } = await open();
    const run = await start(rt, "agent.gated", assignmentFor(1), "g3", { input: { gate: "g3" } });
    await until(async () => (await eventsOf(rt, run.runId)).some((e) => e.eventType === "run.step.completed"));
    const req = { runId: run.runId, reason: "x", idempotencyKey: "i1" };
    await rt.assignments.interruptAssignment(alice, req);
    await rt.assignments.interruptAssignment(alice, req);
    await rt.assignments.resumeAssignment(alice, { runId: run.runId, idempotencyKey: "r1" });
    await rt.assignments.resumeAssignment(alice, { runId: run.runId, idempotencyKey: "r1" });
    gate("g3").open();
    await until(async () => (await status(rt, run.runId)) === "completed");
    expect(lifecycle(await rt.assignments.getAssignment(alice, { runId: run.runId }))).toEqual(["issued", "started", "interrupted", "resumed", "completed"]);
    expect(await refused(rt.assignments.interruptAssignment(alice, { ...req, reason: "different" }))).not.toBe("NOT_REFUSED"); // same key, different request
  });

  test("resume after the delegation link expired is refused; a new delegation takes a new k", async () => {
    const { rt } = await open();
    const a = assignmentFor(1);
    const run = await start(rt, "agent.gated", a, "g4", { input: { gate: "g4" }, linkExpiresAt: new Date(Date.now() + 400).toISOString() });
    await until(async () => (await eventsOf(rt, run.runId)).some((e) => e.eventType === "run.step.completed"));
    await rt.assignments.interruptAssignment(alice, { runId: run.runId, reason: "x", idempotencyKey: "i1" });
    await Bun.sleep(500);
    expect(await refused(rt.assignments.resumeAssignment(alice, { runId: run.runId, idempotencyKey: "r1" }))).toBe("ASSIGNMENT_LINK_EXPIRED");
    expect((await rt.assignments.getAssignment(alice, { runId: run.runId })).status).toBe("interrupted"); // nothing recorded
    // the same id cannot be started again; the new delegation instance is k+1
    expect(await refused(start(rt, "agent.quick", a, "again"))).toBe("ASSIGNMENT_ID_INVALID");
    const next = await start(rt, "agent.quick", assignmentFor(2));
    expect((await rt.assignments.getAssignment(alice, { runId: next.runId })).assignment.k).toBe(2);
  });

  test("cancelling an interrupted run records assignment.cancelled before run.cancelled", async () => {
    const { rt } = await open();
    const run = await start(rt, "agent.gated", assignmentFor(1), "g5", { input: { gate: "g5" } });
    await until(async () => (await eventsOf(rt, run.runId)).some((e) => e.eventType === "run.step.completed"));
    await rt.assignments.interruptAssignment(alice, { runId: run.runId, reason: "x", idempotencyKey: "i1" });
    await rt.service.cancelRun(alice, { runId: run.runId, reason: "operator gave up", idempotencyKey: "c1" });
    const types = (await eventsOf(rt, run.runId)).map((e) => e.eventType);
    expect(types.slice(-2)).toEqual(["assignment.cancelled", "run.cancelled"]);
    const view = await rt.assignments.getAssignment(alice, { runId: run.runId });
    expect(view.status).toBe("cancelled");
    expect(view.events.at(-1)!.reason).toBe("operator gave up");
    expect(runAssignmentLifecycle(view.events).ok).toBe(true);
  });

  test("a failing agent closes the assignment as failed with the reason", async () => {
    const { rt } = await open();
    const run = await start(rt, "agent.fails", assignmentFor(1));
    await until(async () => (await status(rt, run.runId)) === "failed");
    const view = await rt.assignments.getAssignment(alice, { runId: run.runId });
    expect(view.status).toBe("failed");
    expect(view.events.at(-1)!.reason).toBe("boom");
  });

  test("interrupt, resume and spend are authorized actions", async () => {
    const { rt } = await open({ authorize: ({ action, caller }) => (action.startsWith("assignment.") && caller.actor.id === "bob" ? { allow: false, reason: "bob may not" } : { allow: true, reason: "ok" }) });
    const run = await start(rt, "agent.gated", assignmentFor(1), "g6", { input: { gate: "g6" } });
    expect(await refused(rt.assignments.interruptAssignment(bob, { runId: run.runId, reason: "x", idempotencyKey: "i" }))).toBe("permission_denied");
    expect(await refused(rt.assignments.recordSpend(bob, { runId: run.runId, currency: "time", amount: 1, idempotencyKey: "s" }))).toBe("permission_denied");
  });
});

describe("spend and budget", () => {
  const spendOf = (view: AssignmentView, currency: string) => view.spend.find((s) => s.currency === currency)!.spent;

  test("spend is tracked per currency as events; unknown stays unknown and never trips a limit", async () => {
    const { rt } = await open();
    const run = await start(rt, "agent.gated", assignmentFor(1), "g7", { input: { gate: "g7" } });
    let view = await rt.assignments.recordSpend(alice, { runId: run.runId, currency: "time", amount: 100, idempotencyKey: "s1" });
    view = await rt.assignments.recordSpend(alice, { runId: run.runId, currency: "time", amount: 50, idempotencyKey: "s2" });
    view = await rt.assignments.recordSpend(alice, { runId: run.runId, currency: "money", amount: 5, idempotencyKey: "s3" }); // equal to the limit: allowed
    view = await rt.assignments.recordSpend(alice, { runId: run.runId, currency: "attention", amount: 1e9, idempotencyKey: "s4" }); // unknown limit: never trips
    view = await rt.assignments.recordSpend(alice, { runId: run.runId, currency: "risk", amount: "unknown", idempotencyKey: "s5" });
    view = await rt.assignments.recordSpend(alice, { runId: run.runId, currency: "risk", amount: 3, idempotencyKey: "s6" });
    expect([spendOf(view, "time"), spendOf(view, "money"), spendOf(view, "attention"), spendOf(view, "risk"), spendOf(view, "recovery")]).toEqual([150, 5, 1e9, "unknown", 0]);
    expect(view.status).toBe("started");
    expect(view.budgetExceeded).toBeUndefined();
    const spendEvents = (await eventsOf(rt, run.runId)).filter((e) => e.eventType === "assignment.spend");
    expect(spendEvents.length).toBe(6); // every report is an event
    expect(await status(rt, run.runId)).toBe("running");
  });

  test("a redelivered spend report (same key) is counted once", async () => {
    const { rt } = await open();
    const run = await start(rt, "agent.gated", assignmentFor(1), "g8", { input: { gate: "g8" } });
    const req = { runId: run.runId, currency: "time" as const, amount: 10, idempotencyKey: "s1" };
    await rt.assignments.recordSpend(alice, req);
    const view = await rt.assignments.recordSpend(alice, req);
    expect(spendOf(view, "time")).toBe(10);
    expect((await eventsOf(rt, run.runId)).filter((e) => e.eventType === "assignment.spend").length).toBe(1);
  });

  test("a spend above a numeric limit stops the run with ASSIGNMENT_BUDGET_EXCEEDED and records the overrun", async () => {
    const { rt } = await open();
    const run = await start(rt, "agent.gated", assignmentFor(1), "g9", { input: { gate: "g9" } });
    await until(async () => (await eventsOf(rt, run.runId)).some((e) => e.eventType === "run.step.completed"));
    await rt.assignments.recordSpend(alice, { runId: run.runId, currency: "money", amount: 4, idempotencyKey: "s1" });
    const view = await rt.assignments.recordSpend(alice, { runId: run.runId, currency: "money", amount: 2, idempotencyKey: "s2" });
    expect(view.status).toBe("failed");
    expect(view.budgetExceeded).toEqual([{ currency: "money", limit: 5, spent: 6 }]);
    expect(spendOf(view, "money")).toBe(6); // the overrun is recorded, not dropped
    expect(view.acceptedSpend.find((s) => s.currency === "money")!.spent).toBe(4); // the lifecycle event carries the last in-budget spend
    const run2 = await rt.service.getRun(alice, { runId: run.runId });
    expect(run2.status).toBe("failed");
    expect(run2.error).toContain("ASSIGNMENT_BUDGET_EXCEEDED");
    const last = view.events.at(-1)!;
    expect(last.event).toBe("failed");
    expect(last.reason).toContain("ASSIGNMENT_BUDGET_EXCEEDED");
    expect(runAssignmentLifecycle(view.events, { budget: view.assignment.budget }).ok).toBe(true); // every lifecycle event is contract-valid
    const types = (await eventsOf(rt, run.runId)).map((e) => e.eventType);
    expect(types.slice(-3)).toEqual(["assignment.spend", "assignment.failed", "run.failed"]);
    // the released agent must not continue or complete the stopped run
    gate("g9").open();
    await Bun.sleep(150);
    expect((await eventsOf(rt, run.runId)).some((e) => e.eventType === "run.completed")).toBe(false);
    // later spend is refused visibly, not dropped silently
    expect(await refused(rt.assignments.recordSpend(alice, { runId: run.runId, currency: "time", amount: 1, idempotencyKey: "s3" }))).toBe("ASSIGNMENT_TRANSITION_INVALID");
  });

  test("spend is refused (visibly) while the assignment is interrupted or after it ended", async () => {
    const { rt } = await open();
    const run = await start(rt, "agent.gated", assignmentFor(1), "g12", { input: { gate: "g12" } });
    await until(async () => (await eventsOf(rt, run.runId)).some((e) => e.eventType === "run.step.completed"));
    await rt.assignments.interruptAssignment(alice, { runId: run.runId, reason: "x", idempotencyKey: "i1" });
    expect(await refused(rt.assignments.recordSpend(alice, { runId: run.runId, currency: "time", amount: 1, idempotencyKey: "s1" }))).toBe("ASSIGNMENT_TRANSITION_INVALID");
    await rt.assignments.resumeAssignment(alice, { runId: run.runId, idempotencyKey: "r1" });
    gate("g12").open();
    await until(async () => (await status(rt, run.runId)) === "completed");
    expect(await refused(rt.assignments.recordSpend(alice, { runId: run.runId, currency: "time", amount: 1, idempotencyKey: "s2" }))).toBe("ASSIGNMENT_TRANSITION_INVALID");
    expect((await eventsOf(rt, run.runId)).filter((e) => e.eventType === "assignment.spend").length).toBe(0);
  });

  test("a numeric overrun in a currency whose total was unknown does not trip; an invalid amount is refused", async () => {
    const { rt } = await open();
    const run = await start(rt, "agent.gated", assignmentFor(1), "g10", { input: { gate: "g10" } });
    await rt.assignments.recordSpend(alice, { runId: run.runId, currency: "money", amount: "unknown", idempotencyKey: "s1" });
    const view = await rt.assignments.recordSpend(alice, { runId: run.runId, currency: "money", amount: 999, idempotencyKey: "s2" });
    expect(view.status).toBe("started");
    expect(await refused(rt.assignments.recordSpend(alice, { runId: run.runId, currency: "time", amount: -1, idempotencyKey: "s3" }))).toBe("invalid_argument");
    expect(await refused(rt.assignments.recordSpend(alice, { runId: run.runId, currency: "gold" as never, amount: 1, idempotencyKey: "s4" }))).toBe("invalid_argument");
  });
});

describe("control append under stream contention (DEBT-033)", () => {
  /** A store whose first `n` commits lose the stream-version race; `fail` raises a different error instead. */
  async function contended(n: number, fail?: Error) {
    const delays: number[] = [];
    const inner = openSqliteStore({ path: ":memory:" });
    let commits = 0;
    const store = new Proxy(inner, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "commit") return typeof value === "function" ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          if (armed && commits++ < n) throw fail ?? new ConcurrencyError("run", 0, 1);
          return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      },
    });
    let armed = false;
    runtime = await createRuntime({ store: { store }, assignmentPacing: { sleep: async (ms) => void delays.push(ms), random: () => 1 }, agents, policy: { authorize: () => ({ allow: true, policyId: "test", reason: "ok" }) }, actions: { authorize: () => ({ allow: true, reason: "ok" }) } });
    const run = await start(runtime, "agent.gated", assignmentFor(1), "k", { input: { gate: "contention" } });
    await until(async () => (await eventsOf(runtime!, run.runId)).some((e) => e.eventType === "run.step.completed"));
    armed = true;
    return { rt: runtime, run, delays, attempts: () => commits };
  }
  /** With random() = 1 the jitter factor is 1, so each delay is the bare exponential step, capped at 40 ms. */
  const SCHEDULE = Array.from({ length: APPEND_MAX_ATTEMPTS - 1 }, (_, i) => Math.min(40, 5 * 2 ** i));
  const interrupt = (rt: Runtime, runId: string) => rt.assignments.interruptAssignment(alice, { runId, reason: "operator", idempotencyKey: "i1" });
  const interrupts = async (rt: Runtime, runId: string) => (await eventsOf(rt, runId)).filter((e) => e.eventType === "assignment.interrupted").length;

  test("a control that loses fewer races than the bound succeeds and records exactly one event", async () => {
    const { rt, run, delays, attempts } = await contended(APPEND_MAX_ATTEMPTS - 1);
    expect((await interrupt(rt, run.runId)).status).toBe("interrupted");
    expect(delays).toEqual(SCHEDULE); // 7 positive pauses, each at most 40 ms
    expect(delays.length).toBe(7);
    expect(delays.every((d) => d > 0 && d <= 40)).toBe(true);
    expect(attempts()).toBe(APPEND_MAX_ATTEMPTS);
    expect(await interrupts(rt, run.runId)).toBe(1);
  });

  test("a control that loses every attempt is refused as unavailable and records nothing", async () => {
    const { rt, run, delays, attempts } = await contended(APPEND_MAX_ATTEMPTS);
    const error = await interrupt(rt, run.runId).then(() => undefined, (e) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(error.code).toBe("unavailable");
    expect(error.message).toBe(`too much contention on run ${run.runId}`);
    expect(attempts()).toBe(APPEND_MAX_ATTEMPTS);
    expect(delays).toEqual(SCHEDULE); // one pause between attempts, none after the final failure
    expect(await interrupts(rt, run.runId)).toBe(0);
  });

  test("an error that is not a lost race fails at once without retrying", async () => {
    const { rt, run, delays, attempts } = await contended(APPEND_MAX_ATTEMPTS, new Error("disk gone"));
    await expect(interrupt(rt, run.runId)).rejects.toThrow("disk gone");
    expect(attempts()).toBe(1);
    expect(delays).toEqual([]);
    expect(await interrupts(rt, run.runId)).toBe(0);
  });

  test("the worst-case total pause stays well under one second", () => {
    let total = 0;
    for (let i = 0; i < APPEND_MAX_ATTEMPTS - 1; i++) total += appendBackoffMs(i, () => 1);
    expect(total).toBeLessThan(500);
  });
});

test("verified link is recorded, bound into idempotency, and expired links cannot commit", async () => {
  const { rt } = await openAssigned();
  const assignment = assignmentFor(41);
  const request = { agent: "agent.quick", input: {}, idempotencyKey: "link-proof", caseContext: contextFor(assignment), assignment, assignmentLinkId: "link-one", linkExpiresAt: "2099-01-01T00:00:00Z" };
  const run = await rt.service.startRun(alice, request);
  const events = await eventsOf(rt, run.runId);
  expect(events[0]!.metadata).toMatchObject({ assignmentLinkId: "link-one" });
  expect((await rt.service.startRun(alice, request)).runId).toBe(run.runId);
  await expect(rt.service.startRun(alice, { ...request, assignmentLinkId: "link-two" })).rejects.toMatchObject({ code: "already_exists" });
  await expect(rt.service.startRun(alice, { ...request, idempotencyKey: "expired", assignment: assignmentFor(42), caseContext: contextFor(assignmentFor(42)), linkExpiresAt: "2000-01-01T00:00:00Z" })).rejects.toMatchObject({ code: "permission_denied" });
  await expect(rt.service.startRun(alice, { ...request, idempotencyKey: "missing", linkExpiresAt: undefined })).rejects.toMatchObject({ code: "permission_denied" });
});

test("a verified link expiring during authorization cannot start", async () => {
  const now = Date.now();
  const expiry = now + 50;
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    const { rt } = await openAssigned(new Date(expiry).toISOString(), { authorize: () => {
      clock.mockReturnValue(expiry);
      return { allow: true, reason: "ok" };
    } });
    const assignment = assignmentFor(43);
    await expect(rt.service.startRun(alice, { agent: "agent.quick", input: {}, idempotencyKey: "expires-in-auth", caseContext: contextFor(assignment), assignment, assignmentLinkId: "link", linkExpiresAt: new Date(expiry).toISOString() })).rejects.toMatchObject({ code: "permission_denied" });
  } finally {
    clock.mockRestore();
  }
});

test("a legacy store without deadline support can only start ordinary runs", async () => {
  const { commitBefore: _deadline, ...store } = openSqliteStore({ path: ":memory:" });
  const rt = await createRuntime({
    store: { store },
    agents,
    policy: { authorize: () => ({ allow: true, policyId: "test", reason: "ok" }) },
    actions: { authorize: () => ({ allow: true, reason: "ok" }) },
    seaAssignmentAdmission: {
      verify: async (caller, ref) => ({ ...ref, tenant: caller.tenant, delegate: caller.actor, expiresAt: "2099-01-01T00:00:00Z", bindingDigest: "b".repeat(64) }),
      lookup: async () => undefined,
    },
  });
  try {
    const assignment = assignmentFor(44);
    const request = { agent: "agent.quick", input: {}, idempotencyKey: "no-guard" };
    await expect(rt.service.startRun(alice, {
      ...request, caseContext: contextFor(assignment), assignment,
      assignmentLinkId: "link", linkExpiresAt: "2099-01-01T00:00:00Z",
    })).rejects.toMatchObject({ code: "permission_denied" });
    expect(await store.readAll()).toHaveLength(0);
    expect(await store.listOutbox()).toHaveLength(0);
    expect((await rt.service.startRun(alice, request)).runId).toBeTruthy();
  } finally {
    await rt.close();
    await store.close();
  }
});

// WP-23 (#120): runtime-side verified-assignment admission in startRunCore.
describe("verified assignment admission (WP-23)", () => {
  const DIGEST = "b".repeat(64);
  const EXPIRES = "2099-01-01T00:00:00Z";
  const delegate: Caller = { actor: { id: "agent.quick", kind: "agent" }, tenant: "t" };
  const WORLD_REF = `world:demo@sha256:${"a".repeat(64)}`;
  type Obj = Record<string, any>;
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
  const fakeAdmission = (over: Obj = {}): AssignmentAdmission => ({
    verify: async (caller, ref) => ({ tenant: caller.tenant, delegate: caller.actor, expiresAt: EXPIRES, bindingDigest: DIGEST, verifiedAssignment: { owner: "sea-forge", kind: "case_assignment", identity: ref.assignmentId, revision: DIGEST }, ...ref, ...over }),
    lookup: async () => undefined,
  });
  async function openAdmitted(opts: { admission?: AssignmentAdmission; resolver?: unknown; echoAuthority?: boolean } = {}) {
    const seen: GovernedOperation[] = [];
    const authority: GovernanceAuthority = { decide: async (op) => { seen.push(op); const b = (op as Obj).admissionBinding; return b ? { disposition: "allow", reason: "granted", criterionBinding: { ...b, principal: "cognate-service" } } as never : { disposition: "allow", reason: "granted" }; } };
    runtime = await createRuntime({
      store: ":memory:", agents,
      policy: { authorize: () => ({ allow: true, policyId: "test", reason: "ok" }) },
      actions: { authorize: () => ({ allow: true, reason: "ok" }) },
      ...(opts.echoAuthority ? { governance: { mode: "sea-forge" as const, worldRef: WORLD_REF, authority } } : {}),
      ...(opts.admission ? { seaAssignmentAdmission: opts.admission } : {}),
      ...(opts.resolver !== undefined ? { criterionBindingResolver: opts.resolver as never } : {}),
    });
    return { rt: runtime, seen };
  }
  const assignedStart = (rt: Runtime, k: number, key: string, over: Obj = {}) => {
    const a = assignmentFor(k);
    return rt.service.startRun(delegate, { agent: "agent.quick", input: {}, idempotencyKey: key, caseContext: contextFor(a), assignment: a, assignmentLinkId: `link-${k}`, linkExpiresAt: EXPIRES, ...over });
  };

  test("runtime-synthesized verified_assignment is frozen on run.started and survives the authority echo", async () => {
    const { rt, seen } = await openAdmitted({ admission: fakeAdmission(), resolver: async () => approved(), echoAuthority: true });
    const a = assignmentFor(51);
    const run = await assignedStart(rt, 51, "wp23-echo");
    const events = await eventsOf(rt, run.runId);
    const started = events[0]!.metadata as Obj;
    const want = { owner: "sea-forge", kind: "case_assignment", identity: a.assignment_id, revision: DIGEST };
    expect(started.admissionBinding.verified_assignment).toEqual(want);
    expect(started.admissionBinding.principal).toBe("cognate-service");
    expect(started).toMatchObject({ assignmentLinkId: "link-51", linkExpiresAt: EXPIRES, verifiedAssignment: want });
    const startOp = seen.find((o) => o.kind === "action" && o.action === "run.start") as Obj;
    expect(startOp.admissionBinding.verified_assignment).toEqual(want);
  });

  test("a host verified_assignment that disagrees with the runtime synthesis is refused and starts nothing", async () => {
    const { rt } = await openAdmitted({ admission: fakeAdmission(), resolver: async () => approved({ verified_assignment: { owner: "sea-forge", kind: "case_assignment", identity: assignmentFor(52).assignment_id, revision: "c".repeat(64) } }) });
    await expect(assignedStart(rt, 52, "wp23-host-mismatch")).rejects.toMatchObject({ code: "failed_precondition" });
    expect(await rt.service.listRuns(delegate, {})).toHaveLength(0);
  });

  test("assigned replay returns the same run retaining the link binding; a cross-epoch same-key start is refused", async () => {
    const { rt } = await openAdmitted({ admission: fakeAdmission() });
    const first = await assignedStart(rt, 53, "wp23-epoch");
    const again = await assignedStart(rt, 53, "wp23-epoch");
    expect(again.runId).toBe(first.runId);
    const events = await eventsOf(rt, first.runId);
    expect(events[0]!.metadata).toMatchObject({ assignmentLinkId: "link-53", linkExpiresAt: EXPIRES });
    // A plain (legacy-scope) start under the assigned key crosses the epoch boundary: refused, never reinterpreted.
    await expect(rt.service.startRun(delegate, { agent: "agent.quick", input: {}, idempotencyKey: "wp23-epoch" })).rejects.toMatchObject({ code: "failed_precondition" });
    // And the reverse order: a legacy key cannot be replayed as an assigned (epoch-v2) start.
    await rt.service.startRun(delegate, { agent: "agent.quick", input: {}, idempotencyKey: "wp23-legacy" });
    await expect(assignedStart(rt, 54, "wp23-legacy")).rejects.toMatchObject({ code: "failed_precondition" });
  });

  test("no-resolver standalone: verified assignment alone admits and freezes verifiedAssignment without an admissionBinding", async () => {
    const { rt } = await openAdmitted({ admission: fakeAdmission() });
    const run = await assignedStart(rt, 55, "wp23-standalone");
    const events = await eventsOf(rt, run.runId);
    const started = events[0]!.metadata as Obj;
    expect(started.admissionBinding).toBeUndefined();
    expect(started.verifiedAssignment).toEqual({ owner: "sea-forge", kind: "case_assignment", identity: assignmentFor(55).assignment_id, revision: DIGEST });
  });

  test("a configured resolver that returns nothing still refuses a managed assigned start (fail closed)", async () => {
    const { rt } = await openAdmitted({ admission: fakeAdmission(), resolver: async () => undefined });
    await expect(assignedStart(rt, 56, "wp23-resolver-empty")).rejects.toMatchObject({ code: "failed_precondition" });
    expect(await rt.service.listRuns(delegate, {})).toHaveLength(0);
  });

  test("expired, superseded and delegate-mismatched verifications, and a missing verifier, are refused", async () => {
    const past = "2000-01-01T00:00:00Z";
    { const { rt } = await openAdmitted({ admission: fakeAdmission({ expiresAt: past }) });
      await expect(assignedStart(rt, 57, "wp23-expired", { linkExpiresAt: past })).rejects.toMatchObject({ code: "permission_denied" }); }
    { const { rt } = await openAdmitted({ admission: fakeAdmission({ linkId: "link-superseded" }) });
      await expect(assignedStart(rt, 58, "wp23-superseded")).rejects.toMatchObject({ code: "permission_denied" }); }
    { const { rt } = await openAdmitted({ admission: fakeAdmission({ delegate: { id: "mallory", kind: "agent" } }) });
      await expect(assignedStart(rt, 59, "wp23-wrong-delegate")).rejects.toMatchObject({ code: "permission_denied" }); }
    { const { rt } = await openAdmitted({});
      await expect(assignedStart(rt, 60, "wp23-no-verifier")).rejects.toMatchObject({ code: "permission_denied" });
      expect(await rt.service.listRuns(delegate, {})).toHaveLength(0); }
  });
  test("overlapping ordinary and assigned starts under one key commit exactly one run across epochs (#129)", async () => {
    const inner = openSqliteStore({ path: ":memory:" });
    let arrived = 0;
    let release!: () => void;
    const barrier = new Promise<void>((r) => (release = r));
    const safeguard = setTimeout(() => release(), 5_000);
    const store = new Proxy(inner, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "getIdempotency") return typeof value === "function" ? value.bind(target) : value;
        return async (scope: string, key: string) => {
          if (key === "wp23-race" && (scope.endsWith(":run.start") || scope.endsWith(":run.start.v2"))) {
            arrived++;
            if (arrived === 2) release();
            await barrier;
          }
          return (value as (s: string, k: string) => Promise<unknown>).call(target, scope, key);
        };
      },
    });
    runtime = await createRuntime({
      store: { store }, agents,
      policy: { authorize: () => ({ allow: true, policyId: "test", reason: "ok" }) },
      actions: { authorize: () => ({ allow: true, reason: "ok" }) },
      seaAssignmentAdmission: fakeAdmission(),
    });
    try {
      const results = await Promise.allSettled([
        assignedStart(runtime, 61, "wp23-race"),
        runtime.service.startRun(delegate, { agent: "agent.quick", input: {}, idempotencyKey: "wp23-race" }),
      ]);
      clearTimeout(safeguard);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toMatchObject({ code: "failed_precondition" });
      expect(await runtime.service.listRuns(delegate, {})).toHaveLength(1);
    } finally {
      clearTimeout(safeguard);
    }
  });

});
