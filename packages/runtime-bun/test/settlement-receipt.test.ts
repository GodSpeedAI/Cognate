import { describe, expect, test } from "bun:test";
import { interpretSettlement } from "../src/index.ts";

const WORLD = `world:demo@sha256:${"a".repeat(64)}`;

const good = (overrides: Record<string, any> = {}) => {
  const base: Record<string, any> = {
    ok: true,
    status: "settled",
    final: true,
    replayed: false,
    ledger_entry: "01ENTRY",
    envelope: {
      envelope_kind: "settlement_packet",
      envelope_id: "env-settlement-op-1", cep_version: "1.0.0", envelope_version: "1.0", created_at: "2026-01-01T00:00:00Z", created_by: "sea-forge-authority",
      scope: { world_ref: WORLD },
      extensions: {
        "cep.profile": { profile_id: "godspeed.settlement_packet", profile_version: "1.0.0" },
        "godspeed.settlement_packet": { operation_id: "op-1", overall_status: "settled", final: true },
      },
    },
  };
  return structuredClone({ ...base, ...overrides });
};

describe("interpretSettlement: only SEA-Forge's settlement of this operation, in this world, is accepted", () => {
  test("a faithful settlement is accepted for each status", () => {
    for (const status of ["settled", "unsettled", "rejected"] as const) {
      const response = good({ status });
      response.envelope.extensions["godspeed.settlement_packet"].overall_status = status;
      response.final = status !== "unsettled";
      response.envelope.extensions["godspeed.settlement_packet"].final = response.final;
      const receipt = interpretSettlement(response, "op-1", WORLD);
      expect(receipt).toMatchObject({ ok: true, status });
    }
  });

  test("an obligation with inconsistent evidence can be final and unsettled", () => {
    // SEA-Forge obligation.rs judge() and settle_obligation() commit this final disposition.
    const response = good({ status: "unsettled", final: true });
    response.envelope.envelope_id = "env-settlement_packet-op-1-obligation";
    response.envelope.extensions["godspeed.settlement_packet"] = {
      operation_id: "op-1", modality: "obligation", epistemic_status: "inconsistent", overall_status: "unsettled", final: true,
    };
    expect(interpretSettlement(response, "op-1", WORLD)).toMatchObject({ ok: true, status: "unsettled", final: true });
  });

  test("a summary cannot be upgraded past what the packet says", () => {
    const response = good({ status: "settled" });
    response.envelope.extensions["godspeed.settlement_packet"].overall_status = "unsettled";
    expect(interpretSettlement(response, "op-1", WORLD)).toMatchObject({ ok: false, errorClass: "invalid_settlement" });
  });

  test("every defect is a refusal, never a settlement", () => {
    const mutate = (fn: (r: any) => void) => {
      const r = good();
      fn(r);
      return r;
    };
    const defects: [string, unknown][] = [
      ["not an object", "settled"],
      ["server error", { error: "no", error_class: "cep_evidence_refused" }],
      ["no envelope", { ok: true, status: "settled" }],
      ["wrong kind", mutate((r) => (r.envelope.envelope_kind = "evidence_packet"))],
      ["wrong profile", mutate((r) => (r.envelope.extensions["cep.profile"].profile_id = "godspeed.evidence_packet"))],
      ["other world", mutate((r) => (r.envelope.scope.world_ref = `world:demo@sha256:${"b".repeat(64)}`))],
      ["other operation", mutate((r) => (r.envelope.extensions["godspeed.settlement_packet"].operation_id = "op-2"))],
      ["missing ledger", mutate((r) => delete r.ledger_entry)],
      ["empty ledger", mutate((r) => (r.ledger_entry = ""))],
      ["blank ledger", mutate((r) => (r.ledger_entry = "   "))],
      ["missing summary finality", mutate((r) => delete r.final)],
      ["missing packet finality", mutate((r) => delete r.envelope.extensions["godspeed.settlement_packet"].final)],
      ["finality disagreement", mutate((r) => (r.envelope.extensions["godspeed.settlement_packet"].final = false))],
      ["missing issuer", mutate((r) => delete r.envelope.created_by)],
      ["wrong issuer", mutate((r) => (r.envelope.created_by = "unknown"))],
      ["missing envelope id", mutate((r) => delete r.envelope.envelope_id)],
      ["settled marked nonfinal", mutate((r) => { r.final = false; r.envelope.extensions["godspeed.settlement_packet"].final = false; })],
      ["rejected marked nonfinal", mutate((r) => { r.status = "rejected"; r.envelope.extensions["godspeed.settlement_packet"].overall_status = "rejected"; r.final = false; r.envelope.extensions["godspeed.settlement_packet"].final = false; })],
      ["unknown status", mutate((r) => (r.status = "accepted"))],
      ["boolean status", mutate((r) => (r.status = true))],
    ];
    for (const [name, response] of defects) expect(interpretSettlement(response, "op-1", WORLD).ok, name).toBe(false);
  });
});
