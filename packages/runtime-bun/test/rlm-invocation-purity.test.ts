import { expect, test } from "bun:test";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import { decide, emptyState, evolve, RLM_EVENTS } from "../src/rlm-invocation.ts";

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
    event(RLM_EVENTS.legacyImported, { attempts: [{ invocationId: "old", verified: true }], revokedKeys: ["old-key"] }),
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
