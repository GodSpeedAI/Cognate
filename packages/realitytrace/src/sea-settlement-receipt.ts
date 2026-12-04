import type { SeaSettlementReceipt } from "./types.ts";

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const printable = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256 && /^[\x21-\x7e]+$/.test(value);
const fields = ["representation", "operation_id", "subject_refs", "world_ref", "authority_decision_ref", "issuer", "status", "final", "ledger_id", "ledger_entry", "payload_hash", "envelope_id"] as const;

/** Copy only an independently bound, final SEA receipt projection into observation metadata. */
export function seaSettlementReceipt(eventType: unknown, payload: unknown): SeaSettlementReceipt | undefined {
  if (eventType !== "workbench.settlement.recorded" || !object(payload) || payload.settlementScope !== "governed" || (payload.status !== "settled" && payload.status !== "rejected") || payload.final !== true) return undefined;
  const r = payload.receiptProjection;
  const op = payload.operationId;
  if (!object(r) || Object.keys(r).length !== fields.length || !fields.every((field) => Object.hasOwn(r, field))
    || !printable(op) || op.length > 221 || r.representation !== "verified_projection" || r.operation_id !== op
    || !Array.isArray(r.subject_refs) || r.subject_refs.length !== 2 || r.subject_refs[0] !== "cognate" || r.subject_refs[1] !== op
    || typeof payload.worldRef !== "string" || !/^world:[A-Za-z0-9._-]{1,128}@sha256:[0-9a-f]{64}$/.test(payload.worldRef) || r.world_ref !== payload.worldRef
    || payload.decisionEnvelopeId !== `env-authority_decision-${op}` || r.authority_decision_ref !== payload.decisionEnvelopeId
    || r.issuer !== "sea-forge-authority" || r.status !== payload.status || r.final !== true || r.ledger_id !== "cognate-authority"
    || !printable(r.ledger_entry) || r.ledger_entry !== payload.ledgerEntry || r.ledger_entry !== payload.receiptRef
    || typeof r.payload_hash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(r.payload_hash)
    || !printable(r.envelope_id) || !r.envelope_id.startsWith(`env-settlement_packet-${op}-`)) return undefined;
  return { representation: "verified_projection", operation_id: op, subject_refs: ["cognate", op], world_ref: payload.worldRef,
    authority_decision_ref: payload.decisionEnvelopeId, issuer: "sea-forge-authority", status: payload.status, final: true,
    ledger_id: "cognate-authority", ledger_entry: r.ledger_entry, payload_hash: r.payload_hash, envelope_id: r.envelope_id };
}
