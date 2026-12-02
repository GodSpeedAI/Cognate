import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { event } from "@godspeedai/cognate-events/conformance";
import { openSqliteStore } from "@godspeedai/cognate-store-sqlite";
import { observationIntent, OBSERVATION_TOPIC, type Observation, type SeaSettlementReceipt } from "../src/index.ts";

const operationId = "op-test";
const worldRef = `world:demo@sha256:${"a".repeat(64)}`;
const decisionEnvelopeId = `env-authority_decision-${operationId}`;
const projection = {
  representation: "verified_projection", operation_id: operationId, subject_refs: ["cognate", operationId], world_ref: worldRef,
  authority_decision_ref: decisionEnvelopeId, issuer: "sea-forge-authority", status: "settled", final: true,
  ledger_id: "cognate-authority", ledger_entry: "01ENTRY", payload_hash: `sha256:${"b".repeat(64)}`,
  envelope_id: `env-settlement_packet-${operationId}-01`,
} satisfies SeaSettlementReceipt;
const payload = { operationId, worldRef, decisionEnvelopeId, status: "settled", final: true, ledgerEntry: "01ENTRY", receiptRef: "01ENTRY", settlementScope: "governed", receiptProjection: projection, privateContent: "not for observation" };

for (const status of ["settled", "rejected"] as const) test(`persisted observation outbox retains the final ${status} SEA projection`, async () => {
  const expectedProjection = { ...projection, status };
  const settledPayload = { ...payload, status, receiptProjection: expectedProjection };
  const dir = mkdtempSync(join(tmpdir(), "cognate-receipt-"));
  const path = join(dir, "store.sqlite");
  let store = openSqliteStore({ path });
  try {
    const { events } = await store.commit({ appends: [{ streamId: "s", expectedVersion: 0, events: [event("workbench.settlement.recorded", settledPayload)] }] });
    await store.commit({ appends: [], outbox: [observationIntent(events[0]!, { classification: "durable_fact" })] });
    await store.close();
    store = openSqliteStore({ path });
    const [row] = await store.listOutbox({ topic: OBSERVATION_TOPIC });
    const observation = row!.payload as unknown as Observation;
    expect(observation.seaSettlementReceipt).toEqual(expectedProjection);
    expect(JSON.stringify(observation)).not.toContain("not for observation");
  } finally { await store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("only an exactly bound settled final receipt becomes observation metadata", () => {
  const base = { ...event("workbench.settlement.recorded", payload), eventId: "evt-1", recordedAt: "2026-01-01T00:00:00Z" };
  const invalid: Array<Parameters<typeof observationIntent>[0]> = [
    { ...base, eventType: "other" },
    ...[{ operationId: "other" }, { worldRef: `world:other@sha256:${"a".repeat(64)}` }, { decisionEnvelopeId: "other" }, { ledgerEntry: "other" }, { receiptRef: "other" }, { status: "rejected" }, { final: false }, { receiptProjection: { ...projection, actor: "private" } }, { receiptProjection: { ...projection, subject_refs: ["cognate"] } }, { receiptProjection: { ...projection, payload_hash: "bad" } }].map((change) => ({ ...base, payload: { ...payload, ...change } })),
  ];
  for (const change of [
    { representation: "raw" }, { operation_id: "op-other" }, { world_ref: "world:other" },
    { authority_decision_ref: "other" }, { issuer: "other" }, { status: "rejected" }, { final: false },
    { ledger_id: "other" }, { ledger_entry: "other" }, { envelope_id: "other" },
  ]) invalid.push({ ...base, payload: { ...payload, receiptProjection: { ...projection, ...change } } });
  for (const field of ["operationId", "worldRef", "decisionEnvelopeId", "ledgerEntry", "receiptRef"]) {
    const missing = JSON.parse(JSON.stringify({ ...payload, [field]: undefined }));
    invalid.push({ ...base, payload: missing });
  }
  invalid.push({ ...base, payload: { ...payload, status: "rejected" } });
  invalid.push({ ...base, payload: { ...payload, status: "rejected", receiptProjection: { ...projection, status: "rejected", final: false } } });
  for (const e of invalid) expect((observationIntent(e, { classification: "durable_fact" }).payload as unknown as Observation).seaSettlementReceipt).toBeUndefined();
});
