// A settlement receipt stands only if the relay verified the peer AND its committed ledger proof verifies (SEA-Forge#117).
// Proofs are built here with the verifier's own canonicalization, hashing, MMR node formula and a throwaway ed25519 key.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, type KeyObject, sign as edSign } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, SeaForgeAuthority, verifyReceiptProof, type LedgerTrust } from "../src/index.ts";

type Obj = Record<string, any>;
const WORLD = `world:demo@sha256:${"a".repeat(64)}`;
const OP = "op-1";
const ENVELOPE_ID = `env-settlement_packet-${OP}-0123456789ab`;
const dir = mkdtempSync(join(import.meta.dir, ".proof-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const sh = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const dom = (d: string, c: string) => `sha256:${createHash("sha256").update(Buffer.concat([Buffer.from(d), Buffer.from([0]), Buffer.from(c)])).digest("hex")}`;
const node = (l: string, r: string) => `sha256:${createHash("sha256").update(Buffer.concat([Buffer.from("sea-forge/mmr-node/v1\0"), Buffer.from(l), Buffer.from(r)])).digest("hex")}`;

interface Made { readonly response: Obj; readonly trust: LedgerTrust }

/** Re-sign a proof after the entry changed, so only the intended defect is left. */
function seal(entry: Obj, privateKey: KeyObject, keyId: string, sibling: string): Obj {
  entry.entry_hash = dom("sea-forge/ledger-entry/v1", canonicalJson((({ entry_hash: _h, ...rest }) => rest)(entry as Obj & { entry_hash?: string })));
  const mmr = { peaks: [node(sibling, entry.entry_hash)], leaf_count: 2 };
  const cp: Obj = { version: "0.2", checkpoint_ulid: "C", ledger_id: entry.ledger_id, first_ordinal: 1, last_ordinal: 2, entry_count: 2, mmr_root: dom("sea-forge/mmr-root/v1", canonicalJson(mmr)), previous_checkpoint_hash: null, signing_algorithm: "ed25519", signing_key_id: keyId, created_at: "t" };
  const bytes = canonicalJson(cp);
  cp.checkpoint_hash = dom("sea-forge/checkpoint/v1", bytes);
  cp.signature = `ed25519:${edSign(null, Buffer.from(bytes), privateKey).toString("base64")}`;
  return { entry, checkpoint: cp, inclusion: { leaf_index: 1, proof_hashes: [sibling] }, mmr };
}

/**
 * A real signed two-leaf proof over a `settlement_receipt` attestation entry (ours is leaf 1, so inclusion has one
 * sibling). The entry payload IS the receipt projection; the settlement's own payload never appears in the proof.
 */
function make(opts: { operation?: string; keyId?: string; ledgerId?: string } = {}): Made & { resign: (patch: (entry: Obj) => void) => Obj } {
  const operation = opts.operation ?? OP;
  const keyId = opts.keyId ?? "k1";
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicKeyHex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  const envelopeId = `env-settlement_packet-${operation}-0123456789ab`;
  const receipt = { representation: "verified_projection", operation_id: operation, subject_refs: ["cognate", operation], world_ref: WORLD, authority_decision_ref: `env-authority_decision-${operation}`, issuer: "sea-forge-authority", status: "settled", final: true, ledger_id: "cognate-authority", ledger_entry: "01SETTLE", payload_hash: dom("sea-forge/payload/v1", "settlement-payload"), envelope_id: envelopeId };
  const sibling = dom("sea-forge/ledger-entry/v1", "first-entry");
  const build = (): Obj => ({ version: "0.2", ledger_id: opts.ledgerId ?? "cognate-authority", entry_ulid: "01ATTEST", record_ulid: "01ATTEST", append_ordinal: 2, record_kind: "settlement_receipt", idempotency_key: "settlement-receipt:01SETTLE", subject_refs: ["cognate", operation], canonicalization: "jcs-nfc-v1", hash_algorithm: "sha256-v1", payload_hash: dom("sea-forge/payload/v1", canonicalJson(receipt)), payload: structuredClone(receipt), previous_entry_hash: null, mmr_leaf_index: 1, committed_at: "2026-12-13T00:00:00Z", writer_identity_ref: "w", authority_refs: [] });
  const entry = build();
  const resign = (patch: (e: Obj) => void): Obj => {
    const e = build();
    patch(e);
    // keep payload_hash consistent with the (possibly altered) payload so only the intended check can fire
    e.payload_hash = dom("sea-forge/payload/v1", canonicalJson(e.payload));
    return seal(e, privateKey, keyId, sibling);
  };
  return { response: { ok: true, receipt, proof: seal(entry, privateKey, keyId, sibling) }, trust: { key_id: keyId, algorithm: "ed25519", public_key: publicKeyHex }, resign };
}
const reason = (r: ReturnType<typeof verifyReceiptProof>) => (r.ok ? "ok" : r.reason);

describe("verifyReceiptProof", () => {
  test("a valid proof whose attested payload is the receipt verifies", () => {
    const m = make();
    expect(verifyReceiptProof(m.response, m.trust)).toEqual({ ok: true });
  });
  test("the proof carries only the receipt projection, never settlement evidence", () => {
    const m = make();
    const bytes = JSON.stringify(m.response.proof);
    expect(bytes).not.toContain("evidence");
    expect(bytes).not.toContain("criteri");
    expect(m.response.proof.entry.payload).toEqual(m.response.receipt);
  });
  test("a tampered checkpoint signature is refused", () => {
    const m = make();
    m.response.proof.checkpoint.signature = `ed25519:${Buffer.alloc(64).toString("base64")}`;
    expect(reason(verifyReceiptProof(m.response, m.trust))).toBe("checkpoint signature invalid");
  });
  test("a tampered checkpoint body is refused", () => {
    const m = make();
    m.response.proof.checkpoint.mmr_root = `sha256:${"1".repeat(64)}`;
    expect(reason(verifyReceiptProof(m.response, m.trust))).toBe("checkpoint_hash mismatch");
  });
  test("a wrong pinned key is refused", () => {
    const m = make();
    const other = make();
    expect(reason(verifyReceiptProof(m.response, other.trust))).toBe("checkpoint signature invalid");
    expect(reason(verifyReceiptProof(m.response, { ...m.trust, key_id: "other" }))).toBe("checkpoint key id is not the pinned key id");
  });
  test("an inclusion proof that does not reach the root is refused", () => {
    const m = make();
    m.response.proof.inclusion.proof_hashes = [dom("sea-forge/ledger-entry/v1", "someone-else")];
    expect(reason(verifyReceiptProof(m.response, m.trust))).toBe("inclusion proof invalid");
  });
  test("an altered entry field is refused", () => {
    const m = make();
    m.response.proof.entry.committed_at = "2020-01-01T00:00:00Z";
    expect(reason(verifyReceiptProof(m.response, m.trust))).toBe("entry_hash mismatch");
  });
  test("every tampered receipt field fails because the attested payload no longer matches", () => {
    for (const [key, value] of [["status", "rejected"], ["ledger_entry", "01OTHER"], ["payload_hash", `sha256:${"c".repeat(64)}`], ["envelope_id", `env-settlement_packet-${OP}-ffffffffffff`], ["world_ref", `world:other@sha256:${"b".repeat(64)}`], ["operation_id", "op-2"], ["final", false]] as const) {
      const m = make();
      m.response.receipt[key] = value;
      expect(reason(verifyReceiptProof(m.response, m.trust))).toBe("receipt is not the committed attestation payload");
    }
    const m = make();
    m.response.receipt.extra = "x";
    expect(reason(verifyReceiptProof(m.response, m.trust))).toBe("receipt is not the committed attestation payload");
  });
  test("an attestation for a different receipt, validly signed, is refused", () => {
    const m = make();
    m.response.proof = m.resign((e) => (e.payload = { ...e.payload, status: "rejected" }));
    expect(reason(verifyReceiptProof(m.response, m.trust))).toBe("receipt is not the committed attestation payload");
  });
  test("an entry in a different ledger than the receipt is refused", () => {
    const m = make();
    m.response.proof = m.resign((e) => (e.ledger_id = "other-ledger"));
    expect(reason(verifyReceiptProof(m.response, m.trust))).toBe("entry is in a different ledger than the receipt");
  });
  test("only a settlement_receipt entry is a receipt attestation", () => {
    const m = make();
    for (const kind of ["settlement_packet", "authority_decision_envelope"]) {
      m.response.proof = m.resign((e) => (e.record_kind = kind));
      expect(reason(verifyReceiptProof(m.response, m.trust))).toBe("entry record_kind mismatch");
    }
  });
  test("proof_unavailable and a missing proof are refusals with the server's reason", () => {
    const m = make();
    const { proof: _p, ...bare } = m.response;
    expect(verifyReceiptProof({ ...bare, proof_unavailable: "ledger_signing_not_configured" }, m.trust)).toEqual({ ok: false, reason: "proof unavailable: ledger_signing_not_configured" });
    expect(verifyReceiptProof(bare, m.trust)).toEqual({ ok: false, reason: "response carries no proof" });
  });
  test("garbage never throws", () => {
    const m = make();
    expect(verifyReceiptProof({ ...m.response, proof: { entry: 1 } }, m.trust).ok).toBe(false);
    expect(verifyReceiptProof(null, m.trust).ok).toBe(false);
  });
});

let n = 0;
/** A fake relay that records argv and the stdin line, then answers with `response`. */
function relay(response: unknown) {
  const base = join(dir, `relay-${n++}`);
  writeFileSync(base, `#!/bin/sh\nprintf '%s ' "$@" > ${sh(`${base}.argv`)}\nhead -n 1 > ${sh(`${base}.stdin`)}\ncat <<'JSON'\n${JSON.stringify(response)}\nJSON\n`);
  chmodSync(base, 0o755);
  return { path: base, argv: () => readFileSync(`${base}.argv`, "utf8").trim(), stdin: () => JSON.parse(readFileSync(`${base}.stdin`, "utf8")) as Obj };
}
function authorityFor(m: Made, relayPath: string, opts: { pinned?: boolean; publish?: LedgerTrust } = {}) {
  const published = join(dir, `published-${n++}.json`);
  writeFileSync(published, JSON.stringify(opts.publish ?? m.trust));
  return new SeaForgeAuthority({ socketPath: "/run/godspeed-sea-forge/sea-forge.sock", timeoutMs: 3_000, receiptRelay: { binaryPath: relayPath, serverUid: 997 }, ...(opts.pinned === false ? {} : { ledgerTrust: { publishedPath: published, pinPath: join(dir, `pin-${n++}.json`) } }) });
}

describe("settleReceipt standing = peerVerified AND proofVerified", () => {
  test("a valid proof gives a verified receipt and a requestId", async () => {
    const m = make();
    const r = await authorityFor(m, relay(m.response).path).settleReceipt(OP, WORLD);
    expect(r).toMatchObject({ ok: true, peerVerified: true, proofVerified: true, verified: true, ledgerEntry: "01SETTLE" });
    expect(r.ok && r.requestId).toMatch(new RegExp(`^settle:${OP}:`));
    expect(r.ok && "proofRefusal" in r).toBe(false);
  });
  test("peerVerified without a proof is not verified", async () => {
    const m = make();
    const { proof: _p, ...bare } = m.response;
    const r = await authorityFor(m, relay(bare).path).settleReceipt(OP, WORLD);
    expect(r).toMatchObject({ ok: true, peerVerified: true, proofVerified: false, verified: false, proofRefusal: expect.stringMatching(/^proof_missing/) });
  });
  test("proof_unavailable is not verified and names the server's reason", async () => {
    const m = make();
    const { proof: _p, ...bare } = m.response;
    const r = await authorityFor(m, relay({ ...bare, proof_unavailable: "ledger_signing_not_configured" }).path).settleReceipt(OP, WORLD);
    expect(r).toMatchObject({ ok: true, peerVerified: true, verified: false, proofRefusal: "proof_unavailable: ledger_signing_not_configured" });
  });
  test("a proof and proof_unavailable together are not a receipt projection", async () => {
    const m = make();
    const r = await authorityFor(m, relay({ ...m.response, proof_unavailable: "x", extra: 1 }).path).settleReceipt(OP, WORLD);
    expect(r).toMatchObject({ ok: false, errorClass: "invalid_receipt" });
  });
  test("a receipt whose status was flipped after commit is not verified", async () => {
    const m = make();
    m.response.receipt.status = "rejected";
    expect(await authorityFor(m, relay(m.response).path).settleReceipt(OP, WORLD)).toMatchObject({ ok: true, peerVerified: true, verified: false, proofRefusal: "proof_invalid: receipt is not the committed attestation payload" });
  });
  test("a tampered proof is not verified", async () => {
    const m = make();
    m.response.proof.checkpoint.signature = `ed25519:${Buffer.alloc(64).toString("base64")}`;
    const r = await authorityFor(m, relay(m.response).path).settleReceipt(OP, WORLD);
    expect(r).toMatchObject({ ok: true, peerVerified: true, proofVerified: false, verified: false, proofRefusal: "proof_invalid: checkpoint signature invalid" });
  });
  test("a published key that differs from the pin is not verified", async () => {
    const m = make();
    const published = join(dir, "pub-rot.json");
    const pin = join(dir, "pin-rot.json");
    writeFileSync(published, JSON.stringify(m.trust));
    const auth = new SeaForgeAuthority({ socketPath: "/run/x.sock", receiptRelay: { binaryPath: relay(m.response).path, serverUid: 997 }, ledgerTrust: { publishedPath: published, pinPath: pin } });
    expect(await auth.settleReceipt(OP, WORLD)).toMatchObject({ verified: true });
    writeFileSync(published, JSON.stringify(make().trust));
    expect(await auth.settleReceipt(OP, WORLD)).toMatchObject({ ok: true, proofVerified: false, verified: false, proofRefusal: expect.stringContaining("proof_trust_unavailable") });
  });
  test("without ledgerTrust a receipt never stands", async () => {
    const m = make();
    expect(await authorityFor(m, relay(m.response).path, { pinned: false }).settleReceipt(OP, WORLD)).toMatchObject({ ok: true, peerVerified: true, proofVerified: false, verified: false, proofRefusal: expect.stringMatching(/^proof_trust_not_configured/) });
  });
  test("a proof for a different settlement than the receipt names is not verified", async () => {
    const m = make();
    const other = make();
    const r = await authorityFor(m, relay({ ok: true, receipt: m.response.receipt, proof: other.response.proof }).path).settleReceipt(OP, WORLD);
    expect(r).toMatchObject({ ok: true, verified: false, proofVerified: false });
  });
});

describe("recoverReceipt", () => {
  test("recovery goes through the relay with --recover, never settles, and equals the first call", async () => {
    const m = make();
    const first = relay(m.response);
    const firstResult = await authorityFor(m, first.path).settleReceipt(OP, WORLD);
    expect(firstResult.ok).toBe(true);
    expect(first.stdin().verb).toBe("authority_settle_receipt");
    const requestId = (firstResult as { requestId: string }).requestId;

    const second = relay(m.response);
    const recovered = await authorityFor(m, second.path).recoverReceipt(requestId, WORLD);
    expect(second.argv()).toContain(`--recover ${requestId}`);
    expect(second.stdin()).toMatchObject({ verb: "request_get_status", request_id: requestId });
    expect(second.stdin().verb).not.toBe("authority_settle_receipt");
    expect(recovered).toEqual(firstResult);
    expect(recovered).toMatchObject({ verified: true, proofVerified: true });
  });
  test("a recovered receipt is verified exactly like a first-call receipt", async () => {
    const m = make();
    m.response.receipt.status = "rejected";
    const requestId = `settle:${OP}:00000000-0000-4000-8000-000000000000`;
    expect(await authorityFor(m, relay(m.response).path).recoverReceipt(requestId, WORLD)).toMatchObject({ ok: true, peerVerified: true, verified: false, proofVerified: false });
    const { proof: _p, ...bare } = make().response;
    expect(await authorityFor(m, relay(bare).path).recoverReceipt(requestId, WORLD)).toMatchObject({ ok: true, verified: false });
  });
  test("an unknown or foreign request is refused and yields no receipt", async () => {
    const m = make();
    const refusal = { ok: false, error_class: "request_not_found", reason_code: "request_not_found", no_side_effect: true };
    const r = await authorityFor(m, relay(refusal).path).recoverReceipt(`settle:${OP}:00000000-0000-4000-8000-000000000000`, WORLD);
    expect(r).toMatchObject({ ok: false, errorClass: "request_not_found", noSideEffect: true });
  });
  test("a request id that is not a settlement receipt id never reaches the relay", async () => {
    const m = make();
    const spy = relay(m.response);
    for (const bad of ["", "settle:op-1", "other:op-1:00000000-0000-4000-8000-000000000000", "settle::00000000-0000-4000-8000-000000000000"]) {
      expect(await authorityFor(m, spy.path).recoverReceipt(bad, WORLD)).toMatchObject({ ok: false, errorClass: "invalid_input" });
    }
    expect(() => readFileSync(`${spy.path}.argv`)).toThrow();
  });
  test("a receipt for another operation is refused on recovery", async () => {
    const other = make({ operation: "op-other" });
    const r = await authorityFor(other, relay(other.response).path).recoverReceipt(`settle:${OP}:00000000-0000-4000-8000-000000000000`, WORLD);
    expect(r).toMatchObject({ ok: false, errorClass: "invalid_receipt" });
  });
  test("without a relay recovery is refused as peer-unverified", async () => {
    expect(await new SeaForgeAuthority({ socketPath: "/run/x.sock" }).recoverReceipt(`settle:${OP}:00000000-0000-4000-8000-000000000000`, WORLD)).toMatchObject({ ok: false, errorClass: "receipt_peer_unverified" });
  });
});
