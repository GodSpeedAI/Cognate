import { expect, test } from "bun:test";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import { buildControlEvents, decide, emptyState, evolve, LEGACY_IMPORT_VERSION, Refusal, RLM_EVENTS } from "../src/rlm-invocation.ts";

const event = (eventType: string, metadata: { [key: string]: Json } = {}, payload: Json = {}): StoredEvent => ({
  eventType, metadata, payload, eventId: eventType, occurredAt: "2026-01-01T00:00:00Z",
  schemaVersion: 1, tenant: "tenant", correlationId: "correlation", causationId: null,
  runId: null, scopeId: "root", streamId: "rlm-control/parent", streamSequence: 1,
  position: 1, recordedAt: "2026-01-01T00:00:00Z",
});

test("evolve preserves every earlier state across admissions, revocations, legacy imports and releases", () => {
  const events = [
    event(RLM_EVENTS.admitted, { invocationId: "a" }),
    event(RLM_EVENTS.childStarted, { invocationId: "a" }),
    event(RLM_EVENTS.cancelRequested, { invocationId: "a" }),
    event(RLM_EVENTS.cancelSettled, { invocationId: "a", outcome: "cancelled" }),
    event(RLM_EVENTS.revoked, { key: "k" }),
    event(RLM_EVENTS.legacyImported, { importVersion: LEGACY_IMPORT_VERSION, attempts: [{ invocationId: "old", verified: true }], revokedKeys: ["old-key"] }),
    event(RLM_EVENTS.legacyReleased, { invocationId: "old", evidence: "cancelled" }),
  ];
  let state = emptyState();
  for (const e of events) {
    const before = structuredClone(state);
    const next = evolve(state, e);
    expect(state).toEqual(before);
    expect(evolve(state, e)).toEqual(next);
    state = next;
  }
  expect(state.attempts.get("old")?.legacyReleased).toBe(true);
});


test("admission decisions depend only on captured facts, not the clock", async () => {
  const command = { kind: "Admit" as const, parentCancelledNow: false, facts: { invocationId: "a", attempt: 1, childRunId: "child", taskKey: "task", providerId: "provider", requestFingerprint: "fp", principalId: "alice", principalKind: "agent", caseContextFingerprint: "cc", depth: 1, budgetLimit: "unknown" as const, admittedAt: "2026-01-01T00:00:00Z", request: {} } };
  const first = decide(emptyState(), command);
  await Bun.sleep(10);
  expect(decide(emptyState(), command)).toEqual(first);
  if ("events" in first) expect(first.events[0]?.metadata.admittedAt).toBe(command.facts.admittedAt);
});

test("older accepted outcomes without terminal metadata remain readable", () => {
  const admitted = evolve(emptyState(), event(RLM_EVENTS.admitted, { invocationId: "a" }));
  const reconciled = evolve(admitted, event(RLM_EVENTS.operatorDisposition, { invocationId: "a", disposition: "result" }));
  const accepted = evolve(reconciled, event(RLM_EVENTS.outcomeAccepted, { invocationId: "a", status: "completed", observed: "operator" }));
  expect(accepted.attempts.get("a")?.accepted).toEqual({ status: "completed", observed: "operator", terminal: { kind: "complete", reconciled: true } });
});

test("prior-format failure acceptances without terminal metadata never decode as complete", () => {
  const admitted = evolve(emptyState(), event(RLM_EVENTS.admitted, { invocationId: "a" }));
  const refused = evolve(evolve(admitted, event(RLM_EVENTS.dispatchAborted, { invocationId: "a" })), event(RLM_EVENTS.outcomeAccepted, { invocationId: "a", status: "failed", observed: "terminal" }));
  expect(refused.attempts.get("a")?.accepted?.terminal.kind).not.toBe("complete");

  const emptyRec = evolve(evolve(admitted, event(RLM_EVENTS.operatorDisposition, { invocationId: "a", disposition: "none" })), event(RLM_EVENTS.outcomeAccepted, { invocationId: "a", status: "failed", observed: "terminal" }));
  expect(emptyRec.attempts.get("a")?.accepted?.terminal).toEqual({ kind: "ambiguous-no-outcome" });

  const contradicted = evolve(evolve(admitted, event(RLM_EVENTS.operatorDisposition, { invocationId: "a", disposition: "result" })), event(RLM_EVENTS.outcomeAccepted, { invocationId: "a", status: "failed", observed: "terminal" }));
  expect(contradicted.attempts.get("a")?.accepted?.terminal.kind).not.toBe("complete");

  const uncorroboratedFail = evolve(admitted, event(RLM_EVENTS.outcomeAccepted, { invocationId: "a", status: "failed", observed: "terminal" }));
  expect(uncorroboratedFail.attempts.get("a")?.accepted?.terminal.kind).not.toBe("complete");
});

test("revocation requests cancellation only for affected live post-intent attempts", () => {
  let state = emptyState();
  for (const id of ["a", "b"]) {
    state = evolve(state, event(RLM_EVENTS.admitted, { invocationId: id, taskKey: id }));
    state = evolve(state, event(RLM_EVENTS.childStarted, { invocationId: id }));
    state = evolve(state, event(RLM_EVENTS.dispatchIntended, { invocationId: id }));
  }
  const exact = decide(state, { kind: "Revoke", key: "a", reason: "withdrawn" });
  const all = decide(state, { kind: "Revoke", key: "*", reason: "withdrawn" });
  if (!("events" in exact) || !("events" in all)) throw new Error("revocation refused");
  expect(exact.events.map((e) => [e.eventType, e.metadata.invocationId])).toEqual([[RLM_EVENTS.revoked, undefined], [RLM_EVENTS.cancelRequested, "a"]]);
  expect(all.events.map((e) => [e.eventType, e.metadata.invocationId])).toEqual([[RLM_EVENTS.revoked, undefined], [RLM_EVENTS.cancelRequested, "a"], [RLM_EVENTS.cancelRequested, "b"]]);
});

test("prior-format revocation after dispatch intent schedules the missing stop request", () => {
  let state = emptyState();
  state = evolve(state, event(RLM_EVENTS.admitted, { invocationId: "a", taskKey: "a" }));
  state = evolve(state, event(RLM_EVENTS.childStarted, { invocationId: "a" }));
  state = evolve(state, event(RLM_EVENTS.dispatchIntended, { invocationId: "a" }));
  state = evolve(state, event(RLM_EVENTS.revoked, { key: "a" }));
  const decision = decide(state, { kind: "EnsureRevokedCancel", invocationId: "a" });
  expect("events" in decision && decision.events.map((e) => [e.eventType, e.metadata.invocationId])).toEqual([[RLM_EVENTS.cancelRequested, "a"]]);
});

test("Q51: buildControlEvents stamps enforcement standing at the aggregate boundary, overriding caller metadata", () => {
  const built = buildControlEvents(
    { tenant: "tenant", correlationId: "corr", scopeId: "root", cause: "cause-1" },
    "parent-1",
    [{ eventType: RLM_EVENTS.admitted, metadata: { invocationId: "a", standing: "claim" }, payload: { request: {} } }],
    null,
  );
  expect(built).toHaveLength(1);
  expect((built[0]!.metadata as { standing?: string }).standing).toBe("enforcement");
  expect((built[0]!.metadata as { parentRunId?: string }).parentRunId).toBe("parent-1");
});

test("Q51 cutover: new legacy import/release commands are refused typed, while historical rows still fold", () => {
  const imported = decide(emptyState(), { kind: "ImportLegacy", attempts: [{ invocationId: "old", childRunId: "old-child", providerId: "p" }], revoked: [], source: "test" });
  expect(imported).toBeInstanceOf(Refusal);
  expect((imported as Refusal).code).toBe("legacy");

  // A historical imported row (already in the log) still folds, and a historical release row
  // still reads released — folding is preserved; only NEW emissions are refused.
  let state = evolve(emptyState(), event(RLM_EVENTS.legacyImported, { importVersion: LEGACY_IMPORT_VERSION, attempts: [{ invocationId: "old", childRunId: "old-child", providerId: "p", verified: true }], revokedKeys: [] }));
  expect(state.attempts.get("old")?.legacy).toBe(true);
  const released = decide(state, { kind: "ReleaseLegacy", invocationId: "old", evidence: "cancelled" });
  expect(released).toBeInstanceOf(Refusal);
  expect((released as Refusal).code).toBe("legacy");

  // Settling a legacy cancel records only the modern cancel.settled — no legacyReleased emission.
  state = evolve(state, event(RLM_EVENTS.cancelRequested, { invocationId: "old", scope: "provider-only" }));
  const settled = decide(state, { kind: "SettleCancel", invocationId: "old", outcome: "cancelled" });
  if (settled instanceof Refusal) throw settled;
  expect(settled.events.map((e) => e.eventType)).toEqual([RLM_EVENTS.cancelSettled]);

  // The builder itself refuses to mint retired legacy event types.
  expect(() => buildControlEvents({ tenant: "t", correlationId: "c", scopeId: "s", cause: "x" }, "p", [{ eventType: RLM_EVENTS.legacyImported, metadata: {}, payload: {} }], null)).toThrow(/legacy/);
  expect(() => buildControlEvents({ tenant: "t", correlationId: "c", scopeId: "s", cause: "x" }, "p", [{ eventType: RLM_EVENTS.legacyReleased, metadata: {}, payload: {} }], null)).toThrow(/legacy/);
});

test("prior-format legacy imports without importVersion v2 remain unverified until migrated", () => {
  const v1 = evolve(emptyState(), event(RLM_EVENTS.legacyImported, { attempts: [{ invocationId: "old", verified: true }], revokedKeys: [] }));
  expect(v1.legacyImportVersion).toBe(1);
  expect(v1.attempts.get("old")?.legacyVerified).toBe(false);
  const v2 = evolve(v1, event(RLM_EVENTS.legacyImported, { importVersion: LEGACY_IMPORT_VERSION, attempts: [{ invocationId: "old", verified: true }], revokedKeys: [] }));
  expect(v2.legacyImportVersion).toBe(LEGACY_IMPORT_VERSION);
  expect(v2.attempts.get("old")?.legacyVerified).toBe(true);
});
