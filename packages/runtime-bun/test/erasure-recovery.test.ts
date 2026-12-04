import { expect, test } from "bun:test";
import type { CommitRequest, DurableStore, Json } from "@godspeedai/cognate-events";
import { openSqliteStore } from "@godspeedai/cognate-store-sqlite";
import { createRuntime } from "../src/index.ts";

test("interrupted recall erasure resumes its transitive output cleanup", async () => {
  const inner = openSqliteStore({ path: ":memory:" });
  const event = (runId: string, eventType: string, payload: Json) => ({ eventType, schemaVersion: 1, occurredAt: "2026-01-01T00:00:00Z", tenant: "t", correlationId: "c", causationId: null, runId, scopeId: "root", payload });
  const { events } = await inner.commit({ appends: [
    { streamId: "run-source", expectedVersion: 0, events: [event("source", "run.started", { input: "private" }), event("source", "run.completed", { output: "unrelated" })] },
    { streamId: "run-middle", expectedVersion: 0, events: [event("middle", "run.recall", { result: { items: [{ sourceRef: "run:source" }] } }), event("middle", "run.completed", { output: "private" })] },
    { streamId: "run-last", expectedVersion: 0, events: [event("last", "run.recall", { result: { items: [{ sourceRef: "run:middle" }] } }), event("last", "run.completed", { output: "private" })] },
  ] });
  const [source, sourceTerminal, recall, middle, laterRecall, last] = events;
  let interrupt = true;
  let raceCompletion = false;
  let completions = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const store: DurableStore = new Proxy(inner, { get(target, property) {
    if (property === "commit") return async (request: CommitRequest) => {
      if (raceCompletion && request.records?.some((record) => record.collection === "erasures" && record.value.status === "complete")) {
        if (++completions === 2) release();
        await Promise.race([gate, Bun.sleep(3_000).then(() => { throw new Error("completion race timed out"); })]);
      }
      return target.commit(request);
    };
    if (property === "erasePayload") return async (...args: Parameters<DurableStore["erasePayload"]>) => {
      const result = await target.erasePayload(...args);
      if (args[0] === recall!.eventId && interrupt) { interrupt = false; throw new Error("interrupted after recall erasure"); }
      return result;
    };
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const options = { agents: [], store: { store }, policy: { authorize: () => ({ allow: true as const, policyId: "p", reason: "ok" }) }, actions: { authorize: () => ({ allow: true as const, reason: "ok" }) } };
  let runtime = await createRuntime(options);
  try {
    await expect(runtime.erase(source!.eventId, "privacy", { id: "alice", kind: "user" })).rejects.toThrow("interrupted after recall erasure");
    expect((await inner.getEvent(recall!.eventId))?.payload).toBeNull();
    expect((await inner.getEvent(middle!.eventId))?.payload).not.toBeNull();
    expect((await inner.getRecord("erasures", source!.eventId))?.value.derivedRunIds).toEqual(["middle"]);
    await runtime.close();
    raceCompletion = true;
    const recovered = await Promise.all([createRuntime(options), createRuntime(options)]);
    runtime = recovered[0]!;
    await recovered[1]!.close();
    expect(completions).toBeGreaterThanOrEqual(2);
    for (const e of [source, recall, middle, laterRecall, last]) expect((await inner.getEvent(e!.eventId))?.payload).toBeNull();
    expect((await inner.getEvent(sourceTerminal!.eventId))?.payload).toEqual({ output: "unrelated" });
    expect((await inner.getRecord("erasures", source!.eventId))?.value.status).toBe("complete");
  } finally {
    release();
    await runtime.close();
    await inner.close();
  }
});

test("legacy propagating jobs discover still-readable recall lineage", async () => {
  const store = openSqliteStore({ path: ":memory:" });
  const event = (runId: string, eventType: string, payload: Json) => ({ eventType, schemaVersion: 1, occurredAt: "2026-01-01T00:00:00Z", tenant: "t", correlationId: "c", causationId: null, runId, scopeId: "root", payload });
  const { events } = await store.commit({ appends: [
    { streamId: "run-source", expectedVersion: 0, events: [event("source", "run.started", { input: "private" })] },
    { streamId: "run-derived", expectedVersion: 0, events: [event("derived", "run.recall", { result: { items: [{ sourceRef: "run:source" }] } }), event("derived", "run.completed", { output: "private" })] },
  ] });
  const [source, recall, terminal] = events;
  await store.commit({ appends: [], records: [{ collection: "erasures", id: source!.eventId, expectedVersion: 0, value: { status: "propagating", reason: "privacy", actorId: "alice", streamId: "run-source", runId: "source", eventType: "run.started" } }] });
  const runtime = await createRuntime({ agents: [], store: { store }, policy: { authorize: () => ({ allow: true as const, policyId: "p", reason: "ok" }) }, actions: { authorize: () => ({ allow: true as const, reason: "ok" }) } });
  try {
    for (const e of [source, recall, terminal]) expect((await store.getEvent(e!.eventId))?.payload).toBeNull();
    expect((await store.getRecord("erasures", source!.eventId))?.value.status).toBe("complete");
  } finally {
    await runtime.close();
    await store.close();
  }
});

test("ambiguous legacy jobs remain pending without blocking startup or other erasures", async () => {
  const store = openSqliteStore({ path: ":memory:" });
  const event = (runId: string | null, eventType: string) => ({ eventType, schemaVersion: 1, occurredAt: "2026-01-01T00:00:00Z", tenant: "t", correlationId: "c", causationId: null, runId, scopeId: "root", payload: { value: "private" } });
  const { events } = await store.commit({ appends: [
    { streamId: "run-source", expectedVersion: 0, events: [event("source", "run.started")] },
    { streamId: "other", expectedVersion: 0, events: [event(null, "test")] },
  ] });
  const [source, other] = events;
  await store.commit({ appends: [], records: [{ collection: "erasures", id: source!.eventId, expectedVersion: 0, value: { status: "propagating", reason: "privacy", actorId: "alice", streamId: "run-source", runId: "source", eventType: "run.started" } }] });
  await store.erasePayload(source!.eventId, "privacy", "erasure");
  const runtime = await createRuntime({ agents: [], store: { store }, policy: { authorize: () => ({ allow: true as const, policyId: "p", reason: "ok" }) }, actions: { authorize: () => ({ allow: true as const, reason: "ok" }) } });
  try {
    expect((await store.getRecord("erasures", source!.eventId))?.value.status).toBe("propagating");
    await runtime.erase(other!.eventId, "privacy", { id: "alice", kind: "user" });
    expect((await store.getEvent(other!.eventId))?.payload).toBeNull();
    await expect(runtime.erase(source!.eventId, "privacy", { id: "alice", kind: "user" })).rejects.toThrow("needs manual review");
    expect((await store.getRecord("erasures", source!.eventId))?.value.status).toBe("propagating");
  } finally {
    await runtime.close();
    await store.close();
  }
});

test("a worker stops before erasing a recall when another worker completed the job", async () => {
  const inner = openSqliteStore({ path: ":memory:" });
  const event = (runId: string, eventType: string, payload: Json) => ({ eventType, schemaVersion: 1, occurredAt: "2026-01-01T00:00:00Z", tenant: "t", correlationId: "c", causationId: null, runId, scopeId: "root", payload });
  const { events } = await inner.commit({ appends: [
    { streamId: "run-source", expectedVersion: 0, events: [event("source", "run.started", { value: "private" })] },
    { streamId: "run-derived", expectedVersion: 0, events: [event("derived", "run.recall", { result: { items: [{ sourceRef: "run:source" }] } })] },
  ] });
  const [source, recall] = events;
  let scanned = false;
  const store: DurableStore = new Proxy(inner, { get(target, property) {
    if (property === "readAll") return async (...args: Parameters<DurableStore["readAll"]>) => {
      const page = await target.readAll(...args);
      if (!scanned && page.some((item) => item.eventId === recall!.eventId)) {
        scanned = true;
        const job = await target.getRecord("erasures", source!.eventId);
        if (!job) throw new Error("missing erasure job");
        await target.commit({ appends: [], records: [{ collection: "erasures", id: source!.eventId, expectedVersion: job.version, value: { ...job.value, status: "complete" } }] });
      }
      return page;
    };
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const runtime = await createRuntime({ agents: [], store: { store }, policy: { authorize: () => ({ allow: true as const, policyId: "p", reason: "ok" }) }, actions: { authorize: () => ({ allow: true as const, reason: "ok" }) } });
  try {
    await runtime.erase(source!.eventId, "privacy", { id: "alice", kind: "user" });
    expect(scanned).toBe(true);
    expect((await inner.getEvent(recall!.eventId))?.payload).not.toBeNull();
  } finally {
    await runtime.close();
    await inner.close();
  }
});
