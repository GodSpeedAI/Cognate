// SEA-Forge#142 (S2/S3): a valid traceparent on startRun freezes its trace-id part on
// run.started beside caseContext and stamps it on executor-appended events; absent or
// malformed traceparent leaves the run's events byte-identical (no traceId key at all).
import { afterEach, describe, expect, test } from "bun:test";
import type { StoredEvent } from "@godspeedai/cognate-events";
import type { AgentDefinition, Caller } from "@godspeedai/cognate-runtime-api";
import { buildAuthorityRequest, createRuntime, interpretDecision, type Runtime } from "../src/index.ts";

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`;
const WORLD = `world:demo@sha256:${"a".repeat(64)}`;
const alice: Caller = { actor: { id: "alice", kind: "user" }, tenant: "tenant-a" };

const agents: AgentDefinition[] = [
  { id: "agent.echo", version: "1", run: async (input, ctx) => { await ctx.emit("message.delta", { text: "hi" }); return { echo: input }; } },
];

let runtime: Runtime | undefined;
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
});

async function boot(): Promise<Runtime> {
  runtime = await createRuntime({
    store: ":memory:",
    agents,
    policy: { authorize: () => ({ allow: true, policyId: "test", reason: "ok" }) },
    actions: { authorize: () => ({ allow: true, reason: "ok" }) },
  });
  return runtime;
}

const eventsOf = async (rt: Runtime, runId: string): Promise<StoredEvent[]> => {
  const out: StoredEvent[] = [];
  for await (const e of rt.service.events(alice, { runId })) out.push(e);
  return out;
};

const metadataOf = (events: StoredEvent[], eventType: string) =>
  events.find((e) => e.eventType === eventType)?.metadata as Record<string, unknown> | undefined;

describe("traceparent freeze at run start (SEA-Forge#142 S2)", () => {
  test("valid traceparent: trace-id part frozen on run.started and stamped on executor events", async () => {
    const rt = await boot();
    const run = await rt.service.startRun(alice, { agent: "agent.echo", input: {}, idempotencyKey: "t1", traceparent: TRACEPARENT });
    await rt.idle();
    const events = await eventsOf(rt, run.runId);
    expect(metadataOf(events, "run.started")?.traceId).toBe(TRACE_ID);
    // The full traceparent is not frozen — only its trace-id part, like sxr/SEA fields carry.
    expect(JSON.stringify(events.map((e) => e.metadata))).not.toContain(TRACEPARENT);
    expect(metadataOf(events, "message.delta")?.traceId).toBe(TRACE_ID);
    expect(metadataOf(events, "run.completed")?.traceId).toBe(TRACE_ID);
  });

  test("absent traceparent: no traceId key anywhere (byte-identical behaviour)", async () => {
    const rt = await boot();
    const run = await rt.service.startRun(alice, { agent: "agent.echo", input: {}, idempotencyKey: "t2" });
    await rt.idle();
    const events = await eventsOf(rt, run.runId);
    for (const e of events) expect(e.metadata).not.toHaveProperty("traceId");
    expect(metadataOf(events, "run.started")).not.toHaveProperty("traceId");
  });

  test("malformed traceparent: ignored, never fails the request, nothing frozen", async () => {
    const rt = await boot();
    const run = await rt.service.startRun(alice, { agent: "agent.echo", input: {}, idempotencyKey: "t3", traceparent: "not-a-traceparent" });
    await rt.idle();
    expect((await rt.service.getRun(alice, { runId: run.runId })).status).toBe("completed");
    const events = await eventsOf(rt, run.runId);
    for (const e of events) expect(e.metadata).not.toHaveProperty("traceId");
  });

  test("traceparent freezes beside caseContext on run.started", async () => {
    const rt = await boot();
    const caseContext = {
      worldRef: `world:fde-sop@sha256:${"a".repeat(64)}`,
      semanticRef: "fde-sop.work::Task",
      caseId: "case-1",
      planItemId: "item-2",
      role: "executor",
      kind: "exploratory" as const,
    };
    const run = await rt.service.startRun(alice, { agent: "agent.echo", input: {}, idempotencyKey: "t4", caseContext, traceparent: TRACEPARENT });
    const events = await eventsOf(rt, run.runId);
    const started = metadataOf(events, "run.started");
    expect(started?.traceId).toBe(TRACE_ID);
    expect(started?.caseContext).toMatchObject({ caseId: "case-1", principal: "alice" });
  });
});

describe("authority trace_id extension (SEA-Forge#142 S3)", () => {
  const action = { kind: "action", action: "run.start", caller: alice, resource: "agent.echo" } as const;
  const extensionOf = (envelope: unknown) =>
    (envelope as { extensions: Record<string, Record<string, unknown>> }).extensions["godspeed.authority_request"]!;

  test("buildAuthorityRequest sends trace_id when the operation carries a trace id", () => {
    const { envelope } = buildAuthorityRequest({ ...action, traceId: TRACE_ID }, WORLD);
    expect(extensionOf(envelope).trace_id).toBe(TRACE_ID);
  });

  test("buildAuthorityRequest sends no trace_id when absent or malformed", () => {
    expect("trace_id" in extensionOf(buildAuthorityRequest(action, WORLD).envelope)).toBe(false);
    expect("trace_id" in extensionOf(buildAuthorityRequest({ ...action, traceId: "Trace-Id-Not-Hex" }, WORLD).envelope)).toBe(false);
    expect("trace_id" in extensionOf(buildAuthorityRequest({ ...action, traceId: TRACE_ID.toUpperCase() }, WORLD).envelope)).toBe(false);
  });

  const decisionEnvelope = (sent: ReturnType<typeof buildAuthorityRequest>, extra: Record<string, unknown>) => ({
    ok: true,
    envelope: {
      envelope_id: `env-authority_decision-${sent.operationId}`,
      envelope_kind: "authority_decision",
      scope: { world_ref: WORLD },
      lineage_refs: [sent.envelope.envelope_id],
      extensions: {
        "cep.profile": { profile_id: "godspeed.authority_decision", profile_version: "1.0.0" },
        "godspeed.authority_decision": { decision: "allow", operation_id: sent.operationId, request_ref: sent.envelope.envelope_id, decision_id: "auth_01", ledger_entry: "01ENTRY", ...extra },
      },
    },
  });

  test("interpretDecision records a valid echoed trace_id additively", () => {
    const sent = buildAuthorityRequest({ ...action, traceId: TRACE_ID }, WORLD);
    const decision = interpretDecision(decisionEnvelope(sent, { trace_id: TRACE_ID }), sent, WORLD);
    expect(decision.disposition).toBe("allow");
    expect(decision.traceId).toBe(TRACE_ID);
  });

  test("interpretDecision: absent or malformed echoed trace_id is simply absent, decision unaffected", () => {
    const sent = buildAuthorityRequest({ ...action, traceId: TRACE_ID }, WORLD);
    const absent = interpretDecision(decisionEnvelope(sent, {}), sent, WORLD);
    expect(absent.disposition).toBe("allow");
    expect(absent).not.toHaveProperty("traceId");
    for (const bad of ["nope", TRACE_ID.toUpperCase(), 42, null]) {
      const decision = interpretDecision(decisionEnvelope(sent, { trace_id: bad }), sent, WORLD);
      expect(decision.disposition).toBe("allow");
      expect(decision).not.toHaveProperty("traceId");
    }
  });
});
