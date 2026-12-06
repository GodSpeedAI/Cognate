// Settlement receipts are accepted only through a native relay that verified the SEA-Forge server peer (SEA-Forge#117).
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SeaForgeAuthority } from "../src/index.ts";

const WORLD = `world:demo@sha256:${"a".repeat(64)}`;
const dir = mkdtempSync(join(tmpdir(), "cognate-relay-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const projection = (operationId: string, overrides: Record<string, unknown> = {}) => ({
  ok: true,
  receipt: {
    representation: "verified_projection", operation_id: operationId, subject_refs: ["cognate", operationId], world_ref: WORLD,
    authority_decision_ref: `env-authority_decision-${operationId}`, issuer: "sea-forge-authority", status: "settled", final: true,
    ledger_id: "cognate-authority", ledger_entry: "01ENTRY", payload_hash: `sha256:${"b".repeat(64)}`, envelope_id: `env-settlement_packet-${operationId}-1`,
    ...overrides,
  },
});

let n = 0;
/** A fake relay: records argv and stdin next to itself, then runs `body`. */
function fakeRelay(body: string): { path: string; argv: () => string; stdin: () => string } {
  const base = join(dir, `relay-${n++}`);
  writeFileSync(base, `#!/bin/sh\nprintf '%s ' "$@" > ${base}.argv\n${body}\n`);
  chmodSync(base, 0o755);
  return { path: base, argv: () => readFileSync(`${base}.argv`, "utf8").trim(), stdin: () => readFileSync(`${base}.stdin`, "utf8") };
}
const echoing = (response: unknown) => {
  const r = fakeRelay("");
  writeFileSync(r.path, `#!/bin/sh\nprintf '%s ' "$@" > ${r.path}.argv\nhead -n 1 > ${r.path}.stdin\ncat <<'JSON'\n${JSON.stringify(response)}\nJSON\n`);
  return r;
};
const authority = (relay: string | undefined, timeoutMs = 3_000) =>
  new SeaForgeAuthority({ socketPath: "/run/godspeed-sea-forge/sea-forge.sock", timeoutMs, ...(relay ? { receiptRelay: { binaryPath: relay, serverUid: 997 } } : {}) });

describe("settleReceipt through a verified peer", () => {
  test("(a) without a configured relay receipts are refused as peer-unverified", async () => {
    expect(await authority(undefined).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "receipt_peer_unverified" });
  });

  test("(c) a relay that exits nonzero (peer mismatch) is a refusal", async () => {
    const r = fakeRelay("echo 'server peer UID does not match' >&2; exit 1");
    const result = await authority(r.path).settleReceipt("op-1", WORLD);
    expect(result).toMatchObject({ ok: false, errorClass: "receipt_relay_failed" });
  });

  test("(c2) a relay that exits nonzero after printing a valid projection is still a refusal", async () => {
    const r = fakeRelay(`cat <<'JSON'\n${JSON.stringify(projection("op-1"))}\nJSON\nexit 1`);
    expect(await authority(r.path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "receipt_relay_failed" });
  });

  test("a relay binary that does not exist is a refusal", async () => {
    expect(await authority(join(dir, "missing")).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "receipt_relay_failed" });
  });

  test("(d) a hanging relay times out, is killed, and is refused", async () => {
    const r = fakeRelay(`echo $$ > ${join(dir, "hang.pid")}\nexec sleep 30`);
    const started = Date.now();
    const result = await authority(r.path, 300).settleReceipt("op-1", WORLD);
    expect(result).toMatchObject({ ok: false, errorClass: "receipt_relay_failed" });
    expect(Date.now() - started).toBeLessThan(5_000);
    const pid = Number(readFileSync(join(dir, "hang.pid"), "utf8"));
    await Bun.sleep(100);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  test("an oversized response is refused", async () => {
    const r = fakeRelay("head -c 600000 /dev/zero | tr '\\0' 'a'; echo");
    expect(await authority(r.path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "response_too_large" });
  });

  test("a non-JSON response is refused", async () => {
    const r = fakeRelay("echo not-json");
    expect(await authority(r.path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "malformed_response" });
  });

  test("(e) a valid projection is accepted", async () => {
    const r = echoing(projection("op-1"));
    expect(await authority(r.path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: true, status: "settled", final: true, ledgerEntry: "01ENTRY", envelopeId: "env-settlement_packet-op-1-1" });
  });

  test("a final rejected projection is accepted", async () => {
    const r = echoing(projection("op-1", { status: "rejected" }));
    expect(await authority(r.path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: true, status: "rejected", final: true });
  });

  test("(f) a projection for another operation is refused", async () => {
    const r = echoing(projection("op-2"));
    expect(await authority(r.path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "invalid_receipt" });
  });

  test("every projection defect is a refusal", async () => {
    const defects: [string, Record<string, unknown>][] = [
      ["nonfinal", { final: false }], ["unsettled", { status: "unsettled" }], ["other issuer", { issuer: "other" }],
      ["other world", { world_ref: `world:demo@sha256:${"c".repeat(64)}` }], ["no ledger entry", { ledger_entry: "" }],
      ["other subject", { subject_refs: ["cognate", "other"] }], ["bad hash", { payload_hash: "" }], ["extra field", { evidence: "secret" }],
      ["rootless profile", { authority_profile: "rootless_dev" }], ["wrong representation", { representation: "packet" }],
    ];
    for (const [name, overrides] of defects) {
      const r = echoing(projection("op-1", overrides));
      expect(await authority(r.path).settleReceipt("op-1", WORLD), name).toMatchObject({ ok: false, errorClass: "invalid_receipt" });
    }
    expect(await authority(echoing({ ok: true, receipt: null }).path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "invalid_receipt" });
    expect(await authority(echoing({ ok: false, error_class: "denied", error: "no" }).path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "denied" });
  });

  test("(g) the relay is invoked with the socket and server uid and receives exactly the 4-key request", async () => {
    const r = echoing(projection("op-1"));
    await authority(r.path).settleReceipt("op-1", WORLD);
    expect(r.argv()).toBe("receipt-relay --socket /run/godspeed-sea-forge/sea-forge.sock --server-uid 997");
    const sent = JSON.parse(r.stdin());
    expect(Object.keys(sent).sort()).toEqual(["actor", "operation_id", "request_id", "verb"]);
    expect(sent).toMatchObject({ verb: "authority_settle_receipt", operation_id: "op-1", actor: { actor_id: "cognate-service", role: "service" } });
    expect(sent.request_id).toStartWith("settle:op-1:");
  });
});

const live = process.env.SEA_FORGE_RELAY_LIVE === "1";
const bin = process.env.COGNATE_SEA_FORGE_RECEIPT_RELAY;
const sock = process.env.COGNATE_SEA_FORGE_SOCKET ?? "/run/godspeed-sea-forge/sea-forge.sock";
const uid = Number(process.env.COGNATE_SEA_FORGE_SERVER_UID);
const liveReady = live && bin !== undefined && existsSync(bin) && existsSync(sock) && Number.isInteger(uid);
describe("live receipt relay", () => {
  if (!liveReady) test.skip(`skipped: set SEA_FORGE_RELAY_LIVE=1 with an existing COGNATE_SEA_FORGE_RECEIPT_RELAY binary, COGNATE_SEA_FORGE_SERVER_UID and a live socket (${sock})`, () => {});
  else test("the real relay refuses an operation SEA-Forge has not settled, without accepting anything", async () => {
    const result = await new SeaForgeAuthority({ socketPath: sock, receiptRelay: { binaryPath: bin!, serverUid: uid } }).settleReceipt(`op-live-${Date.now()}`, WORLD);
    expect(result.ok).toBe(false);
  });
});
