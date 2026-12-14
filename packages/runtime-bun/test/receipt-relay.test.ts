// Settlement receipts are accepted only through a native relay that verified the SEA-Forge server peer (SEA-Forge#117).
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as api from "../src/index.ts";
import { interpretSettlement, mintSettleReceiptRequestId, SeaForgeAuthority } from "../src/index.ts";

const WORLD = `world:demo@sha256:${"a".repeat(64)}`;
/** Single-quote a path for the generated shell scripts, escaping embedded quotes. */
const sh = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const dir = mkdtempSync(join(import.meta.dir, ".relay-"))  // not under /tmp: a sticky world-writable ancestor is refused;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const projection = (operationId: string, overrides: Record<string, unknown> = {}) => ({
  ok: true,
  receipt: {
    representation: "verified_projection", operation_id: operationId, subject_refs: ["cognate", operationId], world_ref: WORLD,
    authority_decision_ref: `env-authority_decision-${operationId}`, issuer: "sea-forge-authority", status: "settled", final: true,
    ledger_id: "cognate-authority", ledger_entry: "01ENTRY", payload_hash: `sha256:${"b".repeat(64)}`, envelope_id: `env-settlement_packet-${operationId}-0123456789ab`,
    ...overrides,
  },
});

let n = 0;
/** A fake relay: records argv and stdin next to itself, then runs `body`. */
function fakeRelay(body: string): { path: string; argv: () => string; stdin: () => string } {
  const base = join(dir, `relay-${n++}`);
  writeFileSync(base, `#!/bin/sh\nprintf '%s ' "$@" > ${sh(`${base}.argv`)}\n${body}\n`);
  chmodSync(base, 0o755);
  return { path: base, argv: () => readFileSync(`${base}.argv`, "utf8").trim(), stdin: () => readFileSync(`${base}.stdin`, "utf8") };
}
const echoing = (response: unknown) => {
  const r = fakeRelay("");
  writeFileSync(r.path, `#!/bin/sh\nprintf '%s ' "$@" > ${sh(`${r.path}.argv`)}\nhead -n 1 > ${sh(`${r.path}.stdin`)}\ncat <<'JSON'\n${JSON.stringify(response)}\nJSON\n`);
  return r;
};
const authority = (relay: string | undefined, timeoutMs = 3_000, relayTimeoutMs?: number) =>
  new SeaForgeAuthority({ socketPath: "/run/godspeed-sea-forge/sea-forge.sock", timeoutMs, ...(relay ? { receiptRelay: { binaryPath: relay, serverUid: 997, ...(relayTimeoutMs ? { timeoutMs: relayTimeoutMs } : {}) } } : {}) });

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
    expect(() => authority(join(dir, "missing"))).toThrow(/receipt relay/);
  });

  test("(d) a hanging relay times out, is killed, and is refused", async () => {
    const r = fakeRelay(`echo $$ > ${sh(join(dir, "hang.pid"))}\nexec sleep 30`);
    const started = Date.now();
    const result = await authority(r.path, 300, 300).settleReceipt("op-1", WORLD);
    expect(result).toMatchObject({ ok: false, errorClass: "receipt_relay_failed" });
    expect(Date.now() - started).toBeLessThan(5_000);
    const pid = Number(readFileSync(join(dir, "hang.pid"), "utf8"));
    await Bun.sleep(100);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  test("an oversized response is refused", async () => {
    const r = fakeRelay("head -n 1 >/dev/null; head -c 600000 /dev/zero | tr '\\0' 'a'; echo");
    expect(await authority(r.path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "response_too_large" });
  });

  test("a non-JSON response is refused", async () => {
    const r = fakeRelay("head -n 1 >/dev/null; echo not-json");
    expect(await authority(r.path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "malformed_response" });
  });

  test("(e) a valid projection is accepted", async () => {
    const r = echoing(projection("op-1"));
    expect(await authority(r.path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: true, status: "settled", final: true, ledgerEntry: "01ENTRY", envelopeId: "env-settlement_packet-op-1-0123456789ab" });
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

describe("settleReceipt caller-chosen request id", () => {
  test("a caller-chosen id is the one sent to the relay and returned as requestId", async () => {
    const r = echoing(projection("op-1"));
    const requestId = mintSettleReceiptRequestId("op-1");
    expect(requestId).toMatch(/^settle:op-1:[0-9a-f-]{36}$/);
    const result = await authority(r.path).settleReceipt("op-1", WORLD, { requestId });
    expect(result).toMatchObject({ ok: true, peerVerified: true, requestId });
    expect(JSON.parse(r.stdin()).request_id).toBe(requestId);
  });

  test("an id minted for another operation is refused before any exchange", async () => {
    const r = echoing(projection("op-1"));
    const result = await authority(r.path).settleReceipt("op-1", WORLD, { requestId: mintSettleReceiptRequestId("op-2") });
    expect(result).toMatchObject({ ok: false, errorClass: "invalid_input" });
    expect(existsSync(`${r.path}.argv`)).toBe(false);
  });

  test("a malformed id is refused before any exchange", async () => {
    const r = echoing(projection("op-1"));
    for (const requestId of ["", "op-1", "settle:op-1:not-a-uuid", "settle:op-1:00000000-0000-4000-8000-00000000000g", "x settle:op-1:00000000-0000-4000-8000-000000000000"]) {
      expect(await authority(r.path).settleReceipt("op-1", WORLD, { requestId }), requestId).toMatchObject({ ok: false, errorClass: "invalid_input" });
    }
    expect(existsSync(`${r.path}.argv`)).toBe(false);
  });

  test("without an id a fresh one is minted, as before", async () => {
    const r = echoing(projection("op-1"));
    const first = await authority(r.path).settleReceipt("op-1", WORLD);
    const second = await authority(r.path).settleReceipt("op-1", WORLD, {});
    expect(first).toMatchObject({ ok: true, requestId: expect.stringMatching(/^settle:op-1:/) });
    expect(second).toMatchObject({ ok: true, requestId: expect.stringMatching(/^settle:op-1:/) });
    expect((first as { requestId: string }).requestId).not.toBe((second as { requestId: string }).requestId);
  });
});

describe("hardening review #117 pass 1", () => {
  test("H1: the relay exchange is not cut off by the short general timeout while the relay is still waiting on the server", async () => {
    const r = fakeRelay(`head -n 1 >/dev/null; sleep 1; cat <<'JSON'\n${JSON.stringify(projection("op-1"))}\nJSON`);
    expect(await authority(r.path, 300).settleReceipt("op-1", WORLD)).toMatchObject({ ok: true, peerVerified: true });
  });

  test("H1: an explicit relay timeout still kills a hung relay", async () => {
    const r = fakeRelay("exec sleep 30");
    const a = new SeaForgeAuthority({ socketPath: "/run/godspeed-sea-forge/sea-forge.sock", receiptRelay: { binaryPath: r.path, serverUid: 997, timeoutMs: 300 } });
    const result = await a.settleReceipt("op-1", WORLD);
    expect(result).toMatchObject({ ok: false, errorClass: "receipt_relay_failed" });
  });

  test("M2: an improvement receipt with a residue digest is accepted; a malformed digest is not", async () => {
    const digest = "c".repeat(64);
    expect(await authority(echoing(projection("op-1", { residue_sha256: digest })).path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: true, peerVerified: true });
    expect(await authority(echoing(projection("op-1", { residue_sha256: "nope" })).path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "invalid_receipt" });
  });

  test("M1: an allowlisted server refusal keeps its class and truthful no_side_effect", async () => {
    const refused = { ok: false, error_class: "cep_evidence_refused", reason_code: "cep_evidence_refused", no_side_effect: true };
    expect(await authority(echoing(refused).path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "cep_evidence_refused", noSideEffect: true });
    expect(await authority(echoing({ ...refused, no_side_effect: false }).path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, noSideEffect: false });
    const unknown = await authority(echoing({ ok: false, error_class: "x", reason_code: "x", no_side_effect: "yes" }).path).settleReceipt("op-1", WORLD);
    expect(unknown).toMatchObject({ ok: false });
    expect((unknown as { noSideEffect?: boolean }).noSideEffect).toBeUndefined();
  });
});

const live = process.env.SEA_FORGE_RELAY_LIVE === "1";
const bin = process.env.COGNATE_SEA_FORGE_RECEIPT_RELAY;
const sock = process.env.COGNATE_SEA_FORGE_SOCKET ?? "/run/godspeed-sea-forge/sea-forge.sock";
const uid = Number(process.env.COGNATE_SEA_FORGE_SERVER_UID);
const liveReady = live && bin !== undefined && existsSync(bin) && existsSync(sock) && Number.isInteger(uid);
describe("review findings", () => {
  test("F1: only settleReceipt yields peerVerified true; the direct-socket settlement is a governed attempt", async () => {
    const accepted = await authority(echoing(projection("op-1")).path).settleReceipt("op-1", WORLD);
    expect(accepted).toMatchObject({ ok: true, peerVerified: true });
    const direct = interpretSettlement({
      ok: true, status: "settled", final: true, replayed: false, ledger_entry: "01ENTRY",
      envelope: { envelope_kind: "settlement_packet", envelope_id: "env-s", cep_version: "1.0.0", envelope_version: "1.0", created_at: "2026-01-01T00:00:00Z", created_by: "sea-forge-authority", scope: { world_ref: WORLD },
        extensions: { "cep.profile": { profile_id: "godspeed.settlement_packet", profile_version: "1.0.0" }, "godspeed.settlement_packet": { operation_id: "op-1", overall_status: "settled", final: true } } },
    }, "op-1", WORLD);
    expect(direct).toMatchObject({ ok: true, peerVerified: false });
  });

  test("F8: the projection interpreter is not a public export", () => {
    expect((api as Record<string, unknown>).interpretReceiptProjection).toBeUndefined();
  });

  describe("F2: the relay binary must be trusted before it is spawned", () => {
    /** An untrusted relay is a construction error, checked once; there is no per-request check. */
    const refused = async (path: string) => {
      try {
        authority(path);
      } catch (error) {
        expect((error as Error).name).toBe("RelayUntrustedError");
        return;
      }
      throw new Error(`expected ${path} to be refused at construction`);
    };
    const good = () => echoing(projection("op-1")).path;

    test("a trusted file (owned by us, not group or other writable) is spawned", async () => {
      expect(await authority(good()).settleReceipt("op-1", WORLD)).toMatchObject({ ok: true });
    });
    test("group or other writable file", async () => {
      for (const mode of [0o775, 0o757, 0o777]) {
        const path = good();
        chmodSync(path, mode);
        await refused(path);
      }
    });
    test("group or other writable parent directory", async () => {
      for (const mode of [0o770, 0o707]) {
        const sub = join(dir, `sub-${n++}`);
        mkdirSync(sub);
        const path = join(sub, "relay");
        writeFileSync(path, readFileSync(good()), { mode: 0o755 });
        chmodSync(sub, mode);
        await refused(path);
        chmodSync(sub, 0o700);
      }
    });
    test("a relative path, a missing file, a directory", async () => {
      await refused("relay");
      await refused(join(dir, "does-not-exist"));
      await refused(dir);
    });
    test("a symlink is resolved and the target is what gets checked", async () => {
      const target = good();
      chmodSync(target, 0o777);
      const link = join(dir, `link-${n++}`);
      symlinkSync(target, link);
      await refused(link);
    });
    test("a root-owned, non-writable binary in a root-owned directory is trusted", async () => {
      const result = await authority("/usr/bin/true").settleReceipt("op-1", WORLD);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errorClass).not.toBe("receipt_relay_untrusted");
    });
  });

  test("F5: a relay that closes stdin and fails is a refusal, never a throw", async () => {
    const r = fakeRelay("exec 0<&-; exit 1");
    expect(await authority(r.path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "receipt_relay_failed" });
  });

  test("F6: maxResponseBytes must be a finite positive integer", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => new SeaForgeAuthority({ socketPath: "/x", maxResponseBytes: bad }), String(bad)).toThrow(/maxResponseBytes/);
    expect(() => new SeaForgeAuthority({ socketPath: "/x", maxResponseBytes: 1024 })).not.toThrow();
  });

  test("F6: the byte limit applies from the first byte, even before a newline or exit", async () => {
    const r = fakeRelay("head -n 1 >/dev/null; head -c 300000 /dev/zero | tr '\\0' 'a'; exec sleep 30");
    const started = Date.now();
    expect(await authority(r.path, 10_000).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "response_too_large" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("F7: invalid UTF-8 output is malformed_response", async () => {
    const r = fakeRelay("head -n 1 >/dev/null; printf '\\377\\376\\n'");
    expect(await authority(r.path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "malformed_response" });
  });
});

describe("review round 2", () => {
  const refused = async (path: string) => expect(() => authority(path)).toThrow(/receipt relay|directory above/);
  const invalid = async (path: string) => expect(await authority(path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "invalid_receipt" });
  const clean = () => echoing(projection("op-1")).path;

  test("R1: a clean parent inside a group or other writable grandparent is untrusted (whole chain, like StrictModes)", async () => {
    for (const mode of [0o770, 0o707]) {
      const gp = join(dir, `gp-${n++}`);
      const parent = join(gp, "p");
      mkdirSync(parent, { recursive: true });
      chmodSync(parent, 0o700);
      const path = join(parent, "relay");
      writeFileSync(path, readFileSync(clean()), { mode: 0o755 });
      chmodSync(gp, mode);
      await refused(path);
      chmodSync(gp, 0o700);
    }
  });

  test("a sticky world-writable ancestor is refused (no exception)", async () => {
    const gp = join(dir, `sticky-${n++}`);
    mkdirSync(gp);
    chmodSync(gp, 0o1777);
    const parent = join(gp, "p");
    mkdirSync(parent, { mode: 0o700 });
    const path = join(parent, "relay");
    writeFileSync(path, readFileSync(clean()), { mode: 0o755 });
    await refused(path);
  });

  test("the chain is checked once, at construction: a relay made untrusted afterwards is still spawned from the stored path", async () => {
    const path = clean();
    const a = authority(path);
    chmodSync(path, 0o777);
    expect(await a.settleReceipt("op-1", WORLD)).toMatchObject({ ok: true, peerVerified: true });
    expect(() => authority(path)).toThrow();
  });

  test("R1: a trusted symlinked chain is judged on its resolved path", async () => {
    const gp = join(dir, `real-${n++}`);
    mkdirSync(gp, { mode: 0o700 });
    const path = join(gp, "relay");
    writeFileSync(path, readFileSync(clean()), { mode: 0o755 });
    const link = join(dir, `viadir-${n++}`);
    symlinkSync(gp, link);
    chmodSync(dir, 0o770);
    try {
      await refused(join(link, "relay"));
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  test("R2: the projection interpreter is not exported from its module either", async () => {
    const mod = (await import("../src/sea-forge-authority.ts")) as Record<string, unknown>;
    expect(mod.interpretReceiptProjection).toBeUndefined();
  });

  test("R6: the envelope id is exact: another operation's extension, a wrong suffix or trailing text is invalid_receipt", async () => {
    for (const envelope of ["env-settlement_packet-op-1-extra", "env-settlement_packet-op-1-0123456789a", "env-settlement_packet-op-1-0123456789abc", "env-settlement_packet-op-1-0123456789AB", "env-settlement_packet-op-1-0123456789ab ", "xenv-settlement_packet-op-1-0123456789ab"]) {
      await invalid(echoing(projection("op-1", { envelope_id: envelope })).path);
    }
    expect(await authority(echoing(projection("op-1", { envelope_id: "env-settlement_packet-op-1-obligation" })).path).settleReceipt("op-1", WORLD)).toMatchObject({ ok: true });
    // `op-1` must not accept the packet of `op-1-extra`
    await invalid(echoing(projection("op-1", { envelope_id: "env-settlement_packet-op-1-extra-0123456789ab" })).path);
  });

  test("R7: a timeout returns promptly even when a forked sleeper still holds stdout", async () => {
    const r = fakeRelay("sleep 30 &\nexec sleep 30");
    const started = Date.now();
    expect(await authority(r.path, 300, 300).settleReceipt("op-1", WORLD)).toMatchObject({ ok: false, errorClass: "receipt_relay_failed" });
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});

describe("live receipt relay", () => {
  if (!liveReady) test.skip(`skipped: set SEA_FORGE_RELAY_LIVE=1 with an existing COGNATE_SEA_FORGE_RECEIPT_RELAY binary, COGNATE_SEA_FORGE_SERVER_UID and a live socket (${sock})`, () => {});
  else test("the real relay refuses an operation SEA-Forge has not settled, without accepting anything", async () => {
    const result = await new SeaForgeAuthority({ socketPath: sock, receiptRelay: { binaryPath: bin!, serverUid: uid } }).settleReceipt(`op-live-${Date.now()}`, WORLD);
    expect(result.ok).toBe(false);
  });
});
