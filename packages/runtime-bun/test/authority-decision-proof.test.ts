import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, createPrivateKey, generateKeyPairSync, sign as edSign } from "node:crypto";
import { canonicalJson, type GovernedOperation, interpretDecision, pinLedgerTrust, SeaForgeAuthority, verifyAuthorityDecision, type LedgerTrust } from "../src/index.ts";

type Obj = Record<string, any>;
const golden = (): Obj => JSON.parse(readFileSync(join(import.meta.dir, "fixtures/authority-decision-proof-v1.json"), "utf8"));
const PRINCIPAL = "actor:alice";
const run = (b: Obj, trust: LedgerTrust = b.trust, principal = PRINCIPAL) => verifyAuthorityDecision({ ok: true, envelope: b.envelope, proof: b.proof }, { envelope: b.request, operationId: "op-golden" }, trust, principal);
const refusal = (b: Obj, ...rest: [LedgerTrust?, string?]) => {
  const r = run(b, ...rest);
  if (r.ok) throw new Error("expected refusal");
  return r.reason;
};

describe("verifyAuthorityDecision (golden vector)", () => {
  test("accepts the SEA-Forge vector unchanged", () => {
    expect(run(golden())).toEqual({ ok: true });
  });
  test("canonicalization sorts keys by UTF-8 bytes and NFC-normalizes values", () => {
    expect(canonicalJson({ b: 2, a: `Ä`, z: { m: "x" } })).toBe('{"a":"Ä","b":2,"z":{"m":"x"}}');
    expect(canonicalJson({ "￿": 1, "\u{10000}": 2 })).toBe('{"￿":1,"\u{10000}":2}'); // UTF-8 order; UTF-16 (RFC 8785) would put U+10000 first
  });
  test("canonicalization accepts plain decimals and refuses exponent or unsafe numbers", () => {
    expect(canonicalJson({ threshold_position: 0.5, small: 0.000001 })).toBe('{"small":0.000001,"threshold_position":0.5}');
    expect(() => canonicalJson({ big: 1e21 })).toThrow();
    expect(() => canonicalJson({ tiny: 1e-7 })).toThrow();
    expect(() => canonicalJson({ unsafe: 2 ** 53 })).toThrow();
  });
  test("wrong key", () => {
    const b = golden();
    const wrong = { ...b.trust, public_key: "11".repeat(32) };
    expect(refusal(b, wrong)).toBe("checkpoint signature invalid");
  });
  test("wrong key id", () => expect(refusal(golden(), { ...golden().trust, key_id: "other" })).toBe("checkpoint key id is not the pinned key id"));
  test("altered envelope field", () => {
    const b = golden();
    b.envelope.extensions["godspeed.authority_decision"].policy_bundle_hash = "sha256:x";
    expect(refusal(b)).toBe("envelope is not the committed payload");
    b.proof.entry.payload = b.envelope;
    expect(refusal(b)).toBe("payload_hash mismatch");
  });
  test("altered entry field", () => {
    const b = golden();
    b.proof.entry.previous_entry_hash = `sha256:${"0".repeat(64)}`;
    expect(refusal(b)).toBe("entry_hash mismatch");
    const c = golden();
    c.proof.entry.committed_at = "2020-01-01T00:00:00Z";
    expect(refusal(c)).toBe("entry_hash mismatch");
  });
  test("altered proof hash", () => {
    const b = golden();
    b.proof.inclusion.proof_hashes[0] = `sha256:${"0".repeat(64)}`;
    expect(refusal(b)).toBe("inclusion proof invalid");
  });
  test("altered mmr peak", () => {
    const b = golden();
    b.proof.mmr.peaks[0] = `sha256:${"2".repeat(64)}`;
    expect(refusal(b)).toBe("mmr state does not hash to the checkpoint root");
  });
  test("altered checkpoint root", () => {
    const b = golden();
    b.proof.checkpoint.mmr_root = `sha256:${"1".repeat(64)}`;
    expect(refusal(b)).toBe("checkpoint_hash mismatch");
  });
  test("altered signature", () => {
    const b = golden();
    b.proof.checkpoint.signature = `ed25519:${Buffer.alloc(64).toString("base64")}`;
    expect(refusal(b)).toBe("checkpoint signature invalid");
  });
  test("missing proof, proof_unavailable", () => {
    const b = golden();
    const sent = { envelope: b.request, operationId: "op-golden" };
    const missing = verifyAuthorityDecision({ ok: true, envelope: b.envelope }, sent, b.trust, PRINCIPAL);
    expect(missing).toEqual({ ok: false, reason: "response carries no proof" });
    const unavailable = verifyAuthorityDecision({ ok: true, envelope: b.envelope, proof_unavailable: "no signing key" }, sent, b.trust, PRINCIPAL);
    expect(unavailable).toEqual({ ok: false, reason: "proof unavailable: no signing key" });
  });
  test("inclusion position differs from the committed entry", () => {
    const b = golden();
    b.proof.inclusion.leaf_index = 3; // selects the same sibling branch as 1
    expect(refusal(b)).toBe("inclusion position is not the committed entry's");
  });
  test("non-allow", () => {
    const b = golden();
    b.envelope.extensions["godspeed.authority_decision"].decision = "deny";
    expect(refusal(b)).toBe("decision does not grant");
  });
  test("a granting disposition changed after commit", () => {
    const b = golden();
    b.envelope.extensions["godspeed.authority_decision"].decision = "constrained_allow";
    expect(refusal(b)).not.toBeNull();
  });
  test("wrong principal", () => expect(refusal(golden(), undefined, "actor:mallory")).toBe("decision subject is not the requesting principal"));
  test("wrong action_request_hash", () => {
    const b = golden();
    b.request.extensions["godspeed.authority_request"].resource_id = "agent.other";
    expect(refusal(b)).toBe("decision is bound to a different request");
  });
  test("wrong operation", () => {
    const b = golden();
    const r = verifyAuthorityDecision({ ok: true, envelope: b.envelope, proof: b.proof }, { envelope: b.request, operationId: "op-other" }, b.trust, PRINCIPAL);
    expect(r).toEqual({ ok: false, reason: "decision is for a different operation" });
  });
  test("garbage never throws", () => {
    expect(run({ ...golden(), proof: { entry: 1 } }).ok).toBe(false);
    expect(verifyAuthorityDecision(null, { envelope: {}, operationId: "x" }, golden().trust, "")).toMatchObject({ ok: false });
  });
});

describe("pinLedgerTrust", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), "pin-"));
    dirs.push(d);
    return d;
  };
  const publish = (path: string, trust: unknown) => writeFileSync(path, JSON.stringify(trust));

  test("first use pins the published key, 0600 in a 0700 directory", () => {
    const d = tmp();
    const published = join(d, "ledger-trust.json");
    const pin = join(d, "state", "trust", "sea-forge.json");
    publish(published, golden().trust);
    const r = pinLedgerTrust(published, pin);
    expect(r).toMatchObject({ ok: true, pinned: "created", trust: golden().trust });
    expect(statSync(pin).mode & 0o777).toBe(0o600);
    expect(statSync(join(d, "state", "trust")).mode & 0o777).toBe(0o700);
    expect(pinLedgerTrust(published, pin)).toMatchObject({ ok: true, pinned: "existing" });
  });
  test("a different published key or key id is refused", () => {
    const d = tmp();
    const published = join(d, "t.json");
    const pin = join(d, "pin.json");
    publish(published, golden().trust);
    pinLedgerTrust(published, pin);
    publish(published, { ...golden().trust, public_key: "22".repeat(32) });
    expect(pinLedgerTrust(published, pin)).toMatchObject({ ok: false, reason: expect.stringContaining("differs from the pinned key") });
    publish(published, { ...golden().trust, key_id: "rotated" });
    expect(pinLedgerTrust(published, pin).ok).toBe(false);
    publish(published, "garbage");
    expect(pinLedgerTrust(published, pin).ok).toBe(false);
  });
  test("pin alone works; neither is not configured; a malformed pin is refused", () => {
    const d = tmp();
    const pin = join(d, "pin.json");
    expect(pinLedgerTrust(join(d, "none.json"), pin).ok).toBe("not_configured");
    publish(join(d, "p.json"), golden().trust);
    pinLedgerTrust(join(d, "p.json"), pin);
    expect(pinLedgerTrust(join(d, "gone.json"), pin)).toMatchObject({ ok: true, trust: golden().trust });
    writeFileSync(pin, "{}");
    expect(pinLedgerTrust(join(d, "gone.json"), pin).ok).toBe(false);
  });
});

describe("criterion binding in the committed proof (#214)", () => {
  test("a request that carried a binding refuses a granting decision that does not echo it exactly", () => {
    const b = golden();
    const sent = structuredClone(b.request);
    sent.extensions["godspeed.authority_request"].admission_binding = { version: "cge.admission-binding.v1", approval_ref: "apr-1" };
    const r = verifyAuthorityDecision({ ok: true, envelope: b.envelope, proof: b.proof }, { envelope: sent, operationId: "op-golden" }, b.trust, PRINCIPAL);
    expect(r).toEqual({ ok: false, reason: "decision criterion_binding does not match the admission binding sent" });
  });
  test("a request without a binding is unchanged (golden vector still verifies)", () => {
    expect(run(golden())).toEqual({ ok: true });
  });
});

describe("SeaForgeAuthority decision proof wiring", () => {
  const dirs: string[] = [];
  const servers: { stop(close?: boolean): void }[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.stop(true);
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  // The golden vector was signed for a request built in Rust, so it cannot be answered for a request Cognate
  // builds. Wiring is exercised against a real signed proof made here with a throwaway key over a fresh request.
  function proofFor(sent: { envelope: Obj; operationId: string }, world: string, tamper = false, bindingMode: "echo" | "wrong" | "omit" = "echo") {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const pubHex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
    const dom = (d: string, c: string) => `sha256:${createHash("sha256").update(Buffer.concat([Buffer.from(d), Buffer.from([0]), Buffer.from(c)])).digest("hex")}`;
    const sentBinding = (sent.envelope.extensions as Obj)?.["godspeed.authority_request"]?.admission_binding;
    const ext: Obj = { decision: "allow", operation_id: sent.operationId, request_ref: sent.envelope.envelope_id, decision_id: "auth_01", ledger_entry: "01ENTRY", action_request_hash: `sha256:${createHash("sha256").update(canonicalJson(sent.envelope)).digest("hex")}` };
    // Faithful SEA-Forge echoes the recorded binding; "wrong" signs a different one (still a valid
    // signature over that envelope), "omit" signs none.
    if (sentBinding && bindingMode === "echo") ext.criterion_binding = sentBinding;
    if (sentBinding && bindingMode === "wrong") ext.criterion_binding = { ...sentBinding, approval_ref: "apr-other" };
    const envelope = {
      envelope_id: `env-authority_decision-${sent.operationId}`,
      envelope_kind: "authority_decision",
      scope: { world_ref: world },
      lineage_refs: [sent.envelope.envelope_id],
      authority: [{ authority_id: "auth_01", subject_actor_ref: (sent.envelope.authority as Obj[])[0]!.subject_actor_ref }],
      extensions: { "cep.profile": { profile_id: "godspeed.authority_decision", profile_version: "1.0.0" }, "godspeed.authority_decision": ext },
    };
    const entry: Obj = { version: "0.2", ledger_id: "l", entry_ulid: "E", record_ulid: "E", append_ordinal: 1, record_kind: "authority_decision_envelope", subject_refs: [sent.operationId, "01ENTRY"], canonicalization: "jcs-nfc-v1", hash_algorithm: "sha256-v1", payload_hash: dom("sea-forge/payload/v1", canonicalJson(envelope)), payload: envelope, previous_entry_hash: null, mmr_leaf_index: 0, committed_at: "t", writer_identity_ref: "w", authority_refs: [] };
    entry.entry_hash = dom("sea-forge/ledger-entry/v1", canonicalJson(entry));
    const mmr = { peaks: [entry.entry_hash], leaf_count: 1 };
    const cp: Obj = { version: "0.2", checkpoint_ulid: "C", ledger_id: "l", first_ordinal: 1, last_ordinal: 1, entry_count: 1, mmr_root: dom("sea-forge/mmr-root/v1", canonicalJson(mmr)), previous_checkpoint_hash: null, signing_algorithm: "ed25519", signing_key_id: "k1", created_at: "t" };
    const bytes = canonicalJson(cp);
    cp.checkpoint_hash = dom("sea-forge/checkpoint/v1", bytes);
    cp.signature = `ed25519:${edSign(null, Buffer.from(bytes), createPrivateKey(privateKey.export({ format: "pem", type: "pkcs8" }))).toString("base64")}`;
    if (tamper) entry.payload = { ...envelope, created_by: "x" };
    return { trust: { key_id: "k1", algorithm: "ed25519", public_key: pubHex }, response: { ok: true, envelope, proof: { entry, checkpoint: cp, inclusion: { leaf_index: 0, proof_hashes: [] }, mmr } } };
  }

  async function serve(mode: "valid" | "tampered" | "none", bindingMode: "echo" | "wrong" | "omit" = "echo") {
    const dir = mkdtempSync(join(tmpdir(), "wire-"));
    dirs.push(dir);
    const socketPath = join(dir, "server.sock");
    const world = `world:demo@sha256:${"a".repeat(64)}`;
    let trust: Obj = {};
    const pending = new Map<unknown, string>();
    const server = Bun.listen({
      unix: socketPath,
      socket: {
        data(socket, data) {
          // A request may arrive in several chunks: parse only once its terminating newline is in.
          const buffered = (pending.get(socket) ?? "") + Buffer.from(data).toString("utf8");
          if (!buffered.includes("\n")) {
            pending.set(socket, buffered);
            return;
          }
          pending.delete(socket);
          const request = JSON.parse(buffered.slice(0, buffered.indexOf("\n")));
          const sent = { envelope: request.envelope, operationId: request.request_id };
          const made = proofFor(sent, world, mode === "tampered", bindingMode);
          trust = made.trust;
          writeFileSync(join(dir, "ledger-trust.json"), JSON.stringify(made.trust));
          const body = mode === "none" ? { ok: true, envelope: made.response.envelope, proof_unavailable: "no signing key" } : made.response;
          socket.write(`${JSON.stringify(body)}\n`);
        },
      },
    });
    servers.push(server);
    return { dir, socketPath, world, trust: () => trust };
  }
  const op: GovernedOperation = { kind: "action", action: "run.start", caller: { tenant: "tenant-a", actor: { id: "alice", kind: "user" } }, resource: "agent.echo" };

  // The fake server writes ledger-trust.json as it answers, with a fresh key per request.
  test("option set + valid proof -> decisionVerified true", async () => {
    const s = await serve("valid");
    const published = join(s.dir, "ledger-trust.json");
    const auth = new SeaForgeAuthority({ socketPath: s.socketPath, ledgerTrust: { publishedPath: published, pinPath: join(s.dir, "pin.json") } });
    // A fresh key is made per request, so the first allow pins that key and verifies.
    const first = await auth.decide(op, s.world);
    expect(first).toMatchObject({ disposition: "allow", decisionVerified: true });
    // The next request is signed by a different throwaway key: refused against the pin.
    const second = await auth.decide(op, s.world);
    expect(second.disposition).toBe("unknown");
    expect(second.reason).toContain("differs from the pinned key");
  });
  test("option set + tampered or unavailable proof -> unknown", async () => {
    for (const mode of ["tampered", "none"] as const) {
      const s = await serve(mode);
      const auth = new SeaForgeAuthority({ socketPath: s.socketPath, ledgerTrust: { publishedPath: join(s.dir, "ledger-trust.json"), pinPath: join(s.dir, "pin.json") } });
      const d = await auth.decide(op, s.world);
      // The published file does not exist before the first answer, so the first call is unknown too.
      expect(d.disposition).toBe("unknown");
      expect(d.decisionVerified).toBeUndefined();
      const again = await auth.decide(op, s.world);
      expect(again.disposition).toBe("unknown");
      expect(again.reason).toContain("decision proof not verified");
    }
  });
  const bindingOp: GovernedOperation = {
    kind: "action", action: "run.start", caller: { tenant: "tenant-a", actor: { id: "alice", kind: "user" } }, resource: "agent.echo",
    admissionBinding: {
      version: "cge.admission-binding.v1",
      workspace: { owner: "sea-forge", kind: "workspace", identity: "workspace:demo", revision: "rev-1" },
      task: { owner: "cognate-workbench", kind: "task", identity: "task:config-migrate", revision: "rev-1" },
      criterion: { owner: "cognate-workbench", kind: "criterion", identity: "crit:config-parses", revision: "rev-1" },
      approval_ref: "apr-123",
      criterion_digest: { algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: "a".repeat(64), source: { owner: "cognate-workbench", kind: "approved_criterion_snapshot", identity: "crit:config-parses", revision: "rev-1" } },
      instrument_digest: { algorithm: "sha256", encoding: "jcs-nfc-v1", sha256: "c".repeat(64), source: { owner: "cognate-workbench", kind: "instrument", identity: "instrument:json-check", revision: "rev-1" } },
      invocation_id: "inv-1", attempt_id: "attempt-inv-1", governing_context: "ctx:mode-governed",
    },
  };

  test("a bound operation with a faithful signed echo verifies and carries the binding", async () => {
    const s = await serve("valid");
    const auth = new SeaForgeAuthority({ socketPath: s.socketPath, ledgerTrust: { publishedPath: join(s.dir, "ledger-trust.json"), pinPath: join(s.dir, "pin.json") } });
    const d = await auth.decide(bindingOp, s.world);
    expect(d).toMatchObject({ disposition: "allow", decisionVerified: true });
    expect(d.criterionBinding).toMatchObject({ approval_ref: "apr-123", principal: "cognate-service", criterion_digest: { sha256: "a".repeat(64) } });
  });

  test("a signed echo of a different binding (or none) is still refused", async () => {
    for (const mode of ["wrong", "omit"] as const) {
      const s = await serve("valid", mode);
      const auth = new SeaForgeAuthority({ socketPath: s.socketPath, ledgerTrust: { publishedPath: join(s.dir, "ledger-trust.json"), pinPath: join(s.dir, "pin.json") } });
      const d = await auth.decide(bindingOp, s.world);
      expect(d.disposition, mode).toBe("unknown");
      expect(d.decisionVerified).toBe(false);
    }
  });

  test("option unset -> unchanged, decisionVerified false", async () => {
    const s = await serve("none");
    const d = await new SeaForgeAuthority({ socketPath: s.socketPath }).decide(op, s.world);
    expect(d.disposition).toBe("allow");
    expect(d.decisionVerified).toBe(false);
    expect(interpretDecision({ ok: false }, { envelope: {}, operationId: "x" }, "w").disposition).toBe("unknown");
  });
});
