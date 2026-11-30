import { expect, test } from "bun:test";
import type { Json, StoredEvent } from "@godspeedai/cognate-events";
import { emptyState, evolve, RLM_EVENTS } from "../src/rlm-invocation.ts";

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
    event(RLM_EVENTS.legacyImported, { attempts: [{ invocationId: "old" }], revokedKeys: ["old-key"] }),
    event(RLM_EVENTS.legacyReleased, { invocationId: "old" }),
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

