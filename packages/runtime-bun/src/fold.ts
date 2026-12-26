// Run state is a fold over the run stream (spec §10, §32): nothing returned to callers is a stored copy,
// so erasing an event payload removes its content from every view derived here.
import type { DurableStore, Json, StoredEvent } from "@godspeedai/cognate-events";
import { foldState, type RunView } from "@godspeedai/cognate-runtime-api";

export const RUN_EXECUTE_TOPIC = "run.execute";
/** The lane of agents that only record (`AgentDefinition.records`). */
export const RUN_RECORD_TOPIC = "run.record";

/** The queue a run of `agent` is delivered through, wherever its delivery is written. */
export const runTopic = (agent: { readonly records?: true } | undefined): string => agent?.records ? RUN_RECORD_TOPIC : RUN_EXECUTE_TOPIC;
export const RESUME_HANDLER = { id: "run.resume", version: "1" } as const;
export const RUNS = "runs";

export const runStream = (runId: string) => `run-${runId}`;
/** Caller-sourced state writes land here, never on the run stream (spec §29.1): a foreign append to the run
 * stream would race the executor's own `expectedVersion` and cause spurious ConcurrencyError/halt churn. */
export const runStateStream = (runId: string) => `run-state-${runId}`;
/**
 * The lifecycle stream of a bound assignment: operator interrupt, resume and spend, a budget breach and its stop, and
 * the terminal `assignment.completed|failed|cancelled`. Its version is the lifecycle revision that guards every one of
 * those writes (see assignment.ts). They never go on the run stream alone (spec §29.1 rule above): the executor owns
 * that stream's version and halts on a lost race. The terminal commits (executor completion, `cancelRun`) write both
 * streams atomically; everything else writes only this one.
 */
export const assignmentControlStream = (runId: string) => `run-assignment-${runId}`;
/** Tenant-qualified durable state shared by every run whose correlation id is this thread id. */
export const threadStateStream = (tenant: string, threadId: string) => `thread-state:${encodeURIComponent(tenant)}:${encodeURIComponent(threadId)}`;
/**
 * A thread's current state: the fold of its stream, read from the newest whole snapshot on. What came before that
 * cannot change the result, so a state written as snapshots costs the same however often it was written. An erased
 * payload is no snapshot, so the read goes on to the one before it, as a fold of the whole stream would.
 */
export async function readThreadState(store: DurableStore, tenant: string, threadId: string): Promise<{ readonly state: Json; readonly version: number; readonly lastEventId: string | null }> {
  const streamId = threadStateStream(tenant, threadId);
  const version = await store.streamVersion(streamId);
  for (let count = 1; ; count *= 8) {
    const from = Math.max(0, version - count);
    const events = await store.readStream(streamId, { afterSequence: from });
    if (from === 0 || events.some((e) => (e.payload as { snapshot?: Json } | null)?.snapshot !== undefined)) {
      const last = events.at(-1);
      return { state: foldState(events), version: last?.streamSequence ?? 0, lastEventId: last?.eventId ?? null };
    }
  }
}
/**
 * Observations about one world-scoped resource. Keyed by (tenant, worldId, resource) so equal resource strings in
 * different execution worlds are distinct streams — the Phase-2 resource identity invariant at the stream level.
 */
export const observationStream = (tenant: string, worldId: string | undefined, resource: string) =>
  `observation:${encodeURIComponent(tenant)}:${encodeURIComponent(worldId ?? "-")}:${encodeURIComponent(resource)}`;

export type Meta = { readonly [key: string]: Json };

export function meta(event: StoredEvent): Meta {
  return event.metadata ?? {};
}

export function field<T extends Json>(value: Json | undefined, key: string): T | null {
  if (value && typeof value === "object" && !Array.isArray(value) && key in value) return value[key] as T;
  return null;
}

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

export function isTerminal(view: RunView): boolean {
  return TERMINAL.has(view.status);
}

/** Fold a run stream into its view; `undefined` when the stream is not a run. */
export function foldRun(runId: string, events: readonly StoredEvent[]): RunView | undefined {
  const first = events[0];
  if (!first || first.eventType !== "run.started") return undefined;
  const m = meta(first);
  let status: RunView["status"] = "running";
  let output: Json = null;
  let error: string | null = null;
  const waiting = new Set<string>();
  for (const event of events) {
    const continuationId = field<string>(meta(event), "continuationId");
    switch (event.eventType) {
      case "run.waiting":
        if (continuationId) waiting.add(continuationId);
        break;
      case "run.resumed":
      case "run.wait.closed":
        if (continuationId) waiting.delete(continuationId);
        break;
      case "run.completed":
        status = "completed";
        output = field(event.payload, "output");
        break;
      case "run.failed":
        status = "failed";
        error = field<string>(event.payload, "error");
        break;
      case "run.cancelled":
        status = "cancelled";
        break;
    }
  }
  if (!TERMINAL.has(status)) status = waiting.size > 0 ? "waiting" : "running";
  else waiting.clear();
  return {
    runId,
    agent: field<string>(m, "agent") ?? "",
    tenant: first.tenant,
    status,
    input: field(first.payload, "input"),
    output,
    error,
    correlationId: first.correlationId,
    startedBy: field<string>(m, "startedBy") ?? "",
    waitingOn: [...waiting],
  };
}

/** Coerce provider/agent values into JSON (drops functions and undefined, like the wire would). */
export function toJson(value: unknown): Json {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value)) as Json;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
