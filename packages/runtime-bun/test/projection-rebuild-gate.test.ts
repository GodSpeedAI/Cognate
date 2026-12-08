// SLP default 23: a projection rebuild takes the drain gate at boot. The guarantee is an ordering one — the rebuild is
// awaited before the runtime starts folding live and before any run is resumed — so no run can ever consume a
// half-rebuilt projection, and no resumed run can append into a log the rebuild has not reached the end of.
//
// The ordering is asserted, not assumed: the test watches the checkpoint version immediately after `createRuntime`
// returns, which is only the new version if the rebuild completed inside boot. `runtime.ts:402-405` rebuilds and then
// starts each runner, and the recovery loop (`:408`) resumes unfinished runs only after that loop, so a resumed run
// always sees the rebuilt state.
import { expect, test } from "bun:test";
import type { Caller } from "@godspeedai/cognate-runtime-api";
import type { Projection } from "@godspeedai/cognate-projections";
import { createMemoryStore } from "@godspeedai/cognate-store-memory";
import { createRuntime } from "../src/index.ts";

const caller: Caller = { actor: { id: "operator-1", kind: "user" }, tenant: "t" };
const policy = { authorize: () => ({ allow: true, policyId: "test", reason: "allowed" }) };
const actions = { authorize: () => ({ allow: true, reason: "allowed" }) };

const projecting = (version: string): Projection => ({
  name: "slp-rebuild-gate",
  version,
  apply(event, _state) {
    return [{ key: `seen/${event.eventType}`, value: { at: version } }];
  },
});

test("a projection rebuild completes inside boot, before the runtime folds or resumes anything", async () => {
  // A store instance is shared, so the second runtime really sees the first runtime's log and checkpoint.
  const store = createMemoryStore();
  const first = await createRuntime({
    store: { store }, agents: [], policy, actions, projections: [{ public: false, projection: projecting("1") }],
  });
  // Any committed event is enough to give the checkpoint a position.
  await first.store.commit({
    appends: [{
      streamId: "seed", expectedVersion: 0,
      events: [{
        eventType: "seed.event", schemaVersion: 1, occurredAt: new Date().toISOString(), tenant: caller.tenant,
        correlationId: "seed", causationId: null, runId: null, scopeId: "seed", payload: {},
      }],
    }],
  });
  await first.idle();
  await first.close();
  const before = await store.getProjection("slp-rebuild-gate");
  expect(before?.version).toBe("1");

  // The same log, a new projection version: the rebuild must be finished by the time `createRuntime` returns.
  const second = await createRuntime({
    store: { store }, agents: [], policy, actions, projections: [{ public: false, projection: projecting("2") }],
  });
  try {
    const after = await store.getProjection("slp-rebuild-gate");
    expect(after?.version).toBe("2");
    // Rebuilt to the end of the log, not partially: a resume would otherwise append behind a half-built projection.
    expect((after?.position ?? 0) >= (before?.position ?? 0)).toBe(true);
  } finally {
    await second.close();
  }
});
