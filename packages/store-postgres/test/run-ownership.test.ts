// Fenced run-write ownership across two store handles (docs/contracts/run-write-ownership.md): crash recovery where
// a reclaimed owner fences the killed owner's late writes. The single-store contract is in the shared conformance
// suite. Must never pass by skipping.
import { expect, test as bunTest } from "bun:test";
import { postgresGateFor } from "../../../tests/support/postgres-precondition.ts";
import { openPostgresStore } from "../src/index.ts";
import { StaleRunOwnerError, type CommitRequest, type NewEvent } from "@godspeedai/cognate-events";

const URL = process.env.COGNATE_TEST_POSTGRES_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/postgres";
const { test } = await postgresGateFor("run-ownership", bunTest, URL);

let clock = 1_000;
const tick = (ms: number) => (clock += ms);

function runEvent(runId: string, ordinal: number): NewEvent {
  return {
    eventType: "ownership.test",
    schemaVersion: 1,
    occurredAt: new Date().toISOString(),
    tenant: "test",
    correlationId: `run:${runId}`,
    causationId: null,
    runId,
    scopeId: "root",
    payload: { ordinal },
  };
}

function runAppend(runId: string, ordinal: number, ownership?: { readonly runId: string; readonly ownerId: string; readonly generation: number }) {
  return { streamId: `run-${runId}`, expectedVersion: ordinal - 1, events: [runEvent(runId, ordinal)], ...(ownership ? { runOwnership: ownership } : {}) };
}

async function openStore(schema: string) {
  return openPostgresStore({ url: URL, schema, maxConnections: 4, pollMs: 0 });
}

test("a killed owner's late writes are fenced after another process reclaims the run", async () => {
  const schema = `cognate_own_${crypto.randomUUID().replaceAll("-", "")}`;
  // Two store handles against one schema model two OS processes sharing one database.
  const handleA = await openStore(schema);
  const handleB = await openStore(schema);
  try {
    const claimA = handleA.store.claimRunOwnership!;
    const claimB = handleB.store.claimRunOwnership!;
    const now = tick(0);
    const lease = await claimA({ runId: "run-K", ownerId: "process-A", now, leaseMs: 1_000 });
    const ownershipA = { runId: "run-K", ownerId: "process-A", generation: lease.generation };

    // The owner records its started step.
    const started: CommitRequest = { appends: [runAppend("run-K", 1, ownershipA)] };
    expect((await handleA.store.commit(started)).kind).toBe("committed");

    // The owner dies. After lease expiry, a second process reclaims with a fresh generation.
    const late = tick(10_000);
    const recovered = await claimB({ runId: "run-K", ownerId: "process-B", now: late, leaseMs: 10_000 });
    expect(recovered.generation).toBeGreaterThan(lease.generation);
    const ownershipB = { runId: "run-K", ownerId: "process-B", generation: recovered.generation };

    // The recovered process writes its outcome.
    const outcome: CommitRequest = { appends: [runAppend("run-K", 2, ownershipB)] };
    expect((await handleA.store.commit(outcome)).kind).toBe("committed");

    // The killed owner's late write — its next append after a long external effect — is refused,
    // and the run stream holds only the two authoritative events.
    const lateWrite: CommitRequest = { appends: [runAppend("run-K", 3, ownershipA)] };
    await expect(handleA.store.commit(lateWrite)).rejects.toBeInstanceOf(StaleRunOwnerError);
    // The stale owner's stream version also cannot advance through the recovered stream.
    expect((await handleA.store.readStream("run-run-K"))).toHaveLength(2);
    // The recovered owner's subsequent writes still commit.
    const followUp: CommitRequest = { appends: [{ ...runAppend("run-K", 3, ownershipB), expectedVersion: 2 }] };
    expect((await handleB.store.commit(followUp)).kind).toBe("committed");
    expect((await handleB.store.readStream("run-run-K"))).toHaveLength(3);
  } finally {
    await handleA.close();
    await handleB.close();
    await handleA.dropSchema();
  }
});
