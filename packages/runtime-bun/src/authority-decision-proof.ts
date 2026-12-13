// Verifier for the SEA-Forge authority decision proof (SEA-Forge#190, `authority-decision-proof-v1`).
//
// A decision is trusted only if the committed envelope, its ledger entry, a signed checkpoint and an inclusion
// proof all agree with the request Cognate sent and a pinned ledger key. Every defect is a refusal with a reason.
// Formulas are ported from SEA-Forge `sea-forge-core::canonical` and `sea-forge-ledger::types`
// (see test/fixtures/README.md); the golden vector pins them across languages.
import { createHash, createPublicKey, verify } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export interface LedgerTrust {
  readonly key_id: string;
  readonly algorithm: "ed25519";
  /** Lowercase hex of the 32-byte Ed25519 public key. */
  readonly public_key: string;
}

export type DecisionVerification = { readonly ok: true } | { readonly ok: false; readonly reason: string };

const DECISION_EXT = "godspeed.authority_decision";
const ENVELOPE_KIND = "authority_decision_envelope";
const SETTLEMENT_KIND = "settlement_packet";
const HEX_KEY = /^[0-9a-f]{64}$/;

class Refusal extends Error {}
const refuse = (reason: string): never => {
  throw new Refusal(reason);
};

/** `jcs-nfc-v1`: keys sorted by UTF-8 bytes, string values NFC at every depth, compact output. Not RFC 8785. */
export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (typeof v === "string") return v.normalize("NFC");
    if (Array.isArray(v)) return v.map(norm);
    if (isObj(v)) {
      const keys = Object.keys(v).sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
      return new Map(keys.map((k) => [k, norm(v[k])] as const));
    }
    // serde_json (ryu) and JS print the same shortest round-trip digits in plain decimal form; they differ only in
    // exponent notation (`1e21` vs `1e+21`) and past 2^53, so those are refused rather than guessed.
    if (typeof v === "number" && !(Number.isSafeInteger(v) || (Number.isFinite(v) && !Number.isInteger(v) && !/e/i.test(String(v))))) return refuse("canonicalization supports only safe integers and plain decimals as numbers");
    if (v === undefined || typeof v === "function" || typeof v === "bigint") return refuse("value is not JSON");
    return v;
  };
  const emit = (v: unknown): string => {
    if (v instanceof Map) return `{${[...v].map(([k, x]) => `${JSON.stringify(k)}:${emit(x)}`).join(",")}}`;
    if (Array.isArray(v)) return `[${v.map(emit).join(",")}]`;
    return JSON.stringify(v);
  };
  return emit(norm(value));
}

const sha256Hex = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
/** sha256 over `domain, 0x00, bytes`. */
const sha256Domain = (domain: string, canonical: string): string => `sha256:${sha256Hex(Buffer.concat([Buffer.from(domain, "utf8"), Buffer.from([0]), Buffer.from(canonical, "utf8")]))}`;
/** `hash_canonical`: no domain prefix. */
export const hashCanonical = (value: unknown): string => `sha256:${sha256Hex(canonicalJson(value))}`;
const mmrNode = (l: string, r: string): string => `sha256:${sha256Hex(Buffer.concat([Buffer.from("sea-forge/mmr-node/v1\0", "utf8"), Buffer.from(l, "utf8"), Buffer.from(r, "utf8")]))}`;

function inclusionHolds(entryHash: string, peak: string, inclusion: Obj): boolean {
  const hashes = inclusion.proof_hashes;
  let index = inclusion.leaf_index;
  if (!Array.isArray(hashes) || !hashes.every((h) => typeof h === "string") || typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return false;
  let current = entryHash;
  for (const sibling of hashes as string[]) {
    current = (index as number) % 2 === 0 ? mmrNode(current, sibling) : mmrNode(sibling, current);
    index = Math.floor((index as number) / 2);
  }
  return current === peak;
}

function publicKeyOf(hex: string) {
  return createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(hex, "hex")]), format: "der", type: "spki" });
}

function obj(value: unknown, what: string): Obj {
  return isObj(value) ? value : (refuse(`${what} is missing or not an object`) as never);
}
function text(value: unknown, what: string): string {
  return typeof value === "string" && value.length > 0 ? value : (refuse(`${what} is missing`) as never);
}

/** Dispositions that grant the operation. The proof binds the disposition and its constraints, so each must verify. */
const GRANTING: ReadonlySet<string> = new Set(["allow", "constrained_allow", "boundary", "degraded"]);

/**
 * Check that `response` is the committed, signed, provable decision for `sent` made for `principal`
 * (`actor:<tenant>/<id>`, the subject Cognate put in the request) under the pinned `trust`. Never throws.
 */
export function verifyAuthorityDecision(response: unknown, sent: { envelope: Obj; operationId: string }, trust: LedgerTrust, principal: string): DecisionVerification {
  try {
    check(response, sent, trust, principal);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Refusal ? error.message : `proof verification failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function check(response: unknown, sent: { envelope: Obj; operationId: string }, trust: LedgerTrust, principal: string): void {
  if (!HEX_KEY.test(trust.public_key) || trust.algorithm !== "ed25519" || !trust.key_id) refuse("pinned ledger trust is malformed");
  const res = obj(response, "authority response");
  if (res.ok !== true) refuse("authority response is not ok");
  const envelope = obj(res.envelope, "decision envelope");
  const ext = obj(obj(envelope.extensions, "envelope extensions")[DECISION_EXT], "decision extension");
  if (typeof ext.decision !== "string" || !GRANTING.has(ext.decision)) refuse("decision does not grant");
  if (ext.operation_id !== sent.operationId) refuse("decision is for a different operation");
  // A granting decision for a request that carried an approved criterion binding must echo exactly
  // that binding in the committed envelope (#214). Checked before the request hash so the refusal
  // names the binding; the hash check below still binds the whole request either way.
  const sentBinding = (obj(sent.envelope.extensions, "envelope extensions")["godspeed.authority_request"] as Obj | undefined)?.admission_binding;
  if (sentBinding !== undefined) {
    let echoed: string | undefined;
    try {
      echoed = canonicalJson(ext.criterion_binding);
    } catch {
      echoed = undefined;
    }
    if (echoed === undefined || echoed !== canonicalJson(sentBinding)) refuse("decision criterion_binding does not match the admission binding sent");
  }
  if (ext.action_request_hash !== hashCanonical(sent.envelope)) refuse("decision is bound to a different request");
  const authority = envelope.authority;
  if (!Array.isArray(authority) || authority.length === 0 || !authority.every((a) => isObj(a) && a.subject_actor_ref === principal)) refuse("decision subject is not the requesting principal");

  const proof = res.proof === undefined ? (refuse(typeof res.proof_unavailable === "string" ? `proof unavailable: ${res.proof_unavailable}` : "response carries no proof") as never) : obj(res.proof, "proof");
  checkLedgerProof(proof, trust, (entry) => {
    if (entry.record_kind !== ENVELOPE_KIND) refuse("entry record_kind mismatch");
    if (entry.canonicalization !== "jcs-nfc-v1" || entry.hash_algorithm !== "sha256-v1") refuse("unsupported canonicalization");
    if (!Array.isArray(entry.subject_refs) || entry.subject_refs[0] !== sent.operationId) refuse("entry is for a different operation");
    if (canonicalJson(entry.payload) !== canonicalJson(envelope)) refuse("envelope is not the committed payload");
  });
}

/**
 * The part of a ledger proof every consumer shares: the entry hashes to itself, the checkpoint is signed by the
 * pinned key, and the entry is included under the signed root. `entryChecks` runs on the parsed entry before any
 * hash is computed, so each caller's own binding refusals keep their precedence.
 */
function checkLedgerProof(proof: Obj, trust: LedgerTrust, entryChecks: (entry: Obj) => void): Obj {
  const entry = obj(proof.entry, "proof entry");
  const checkpoint = obj(proof.checkpoint, "proof checkpoint");
  const inclusion = obj(proof.inclusion, "inclusion proof");
  const mmr = obj(proof.mmr, "mmr state");
  entryChecks(entry);
  if (sha256Domain("sea-forge/payload/v1", canonicalJson(entry.payload)) !== entry.payload_hash) refuse("payload_hash mismatch");
  const { entry_hash: claimedEntryHash, ...entryBody } = entry;
  if (sha256Domain("sea-forge/ledger-entry/v1", canonicalJson(entryBody)) !== claimedEntryHash) refuse("entry_hash mismatch");

  const { signature, checkpoint_hash: claimedCheckpointHash, ...checkpointBody } = checkpoint;
  const bytes = canonicalJson(checkpointBody);
  if (sha256Domain("sea-forge/checkpoint/v1", bytes) !== claimedCheckpointHash) refuse("checkpoint_hash mismatch");
  if (checkpoint.signing_key_id !== trust.key_id) refuse("checkpoint key id is not the pinned key id");
  if (checkpoint.signing_algorithm !== "ed25519") refuse("unsupported checkpoint signature algorithm");
  const sig = text(signature, "checkpoint signature");
  if (!sig.startsWith("ed25519:")) refuse("checkpoint signature is not ed25519");
  const raw = Buffer.from(sig.slice("ed25519:".length), "base64");
  if (raw.length !== 64 || !verify(null, Buffer.from(bytes, "utf8"), publicKeyOf(trust.public_key), raw)) refuse("checkpoint signature invalid");

  if (sha256Domain("sea-forge/mmr-root/v1", canonicalJson(mmr)) !== checkpoint.mmr_root) refuse("mmr state does not hash to the checkpoint root");
  const leaf = inclusion.leaf_index;
  if (leaf !== entry.mmr_leaf_index || typeof mmr.leaf_count !== "number" || typeof leaf !== "number" || leaf >= mmr.leaf_count) refuse("inclusion position is not the committed entry's");
  const peaks = mmr.peaks;
  if (!Array.isArray(peaks) || !peaks.some((p) => typeof p === "string" && inclusionHolds(text(claimedEntryHash, "entry_hash"), p, inclusion))) refuse("inclusion proof invalid");
  return entry;
}

/** The receipt fields a settlement proof must bind. */
export interface ReceiptBinding {
  readonly operationId: string;
  readonly ledgerId: string;
  readonly ledgerEntry: string;
  readonly payloadHash: string;
  readonly envelopeId: string;
  readonly status: string;
  readonly worldRef: string;
}

/**
 * Check that `response.proof` is the signed, included ledger entry that the settlement receipt names (SEA-Forge#117):
 * checkpoint signature under the pinned `trust`, inclusion under the signed root, and the entry's ulid, payload hash
 * and envelope id equal the receipt's. A response without a proof is refused with the server's stated reason. Never throws.
 */
export function verifyReceiptProof(response: unknown, binding: ReceiptBinding, trust: LedgerTrust): DecisionVerification {
  try {
    if (!HEX_KEY.test(trust.public_key) || trust.algorithm !== "ed25519" || !trust.key_id) refuse("pinned ledger trust is malformed");
    const res = obj(response, "receipt response");
    const proof = res.proof === undefined ? (refuse(typeof res.proof_unavailable === "string" ? `proof unavailable: ${res.proof_unavailable}` : "response carries no proof") as never) : obj(res.proof, "proof");
    const entry = checkLedgerProof(proof, trust, (e) => {
      if (e.record_kind !== SETTLEMENT_KIND) refuse("entry record_kind mismatch");
      if (e.canonicalization !== "jcs-nfc-v1" || e.hash_algorithm !== "sha256-v1") refuse("unsupported canonicalization");
    });
    if (entry.ledger_id !== binding.ledgerId) refuse("entry is in a different ledger than the receipt");
    if (!Array.isArray(entry.subject_refs) || entry.subject_refs[1] !== binding.operationId) refuse("entry is for a different operation");
    if (entry.entry_ulid !== binding.ledgerEntry) refuse("entry ulid does not match the receipt ledger entry");
    if (entry.payload_hash !== binding.payloadHash) refuse("entry payload hash does not match the receipt");
    const payload = obj(entry.payload, "entry payload");
    if (payload.envelope_id !== binding.envelopeId) refuse("entry envelope id does not match the receipt");
    // The disposition and world the receipt reports must be the ones the signed entry committed.
    const packet = obj(obj(payload.extensions, "payload extensions")["godspeed.settlement_packet"], "settlement packet extension");
    if (packet.operation_id !== binding.operationId) refuse("entry settlement packet is for a different operation");
    if (packet.overall_status !== binding.status || packet.final !== true) refuse("receipt status does not match the committed settlement");
    if (obj(payload.scope, "payload scope").world_ref !== binding.worldRef) refuse("receipt world does not match the committed settlement");
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Refusal ? error.message : `proof verification failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function readTrust(path: string, what: string): LedgerTrust {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return refuse(`${what} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isObj(parsed) || typeof parsed.key_id !== "string" || !parsed.key_id || parsed.algorithm !== "ed25519" || typeof parsed.public_key !== "string" || !HEX_KEY.test(parsed.public_key)) refuse(`${what} is malformed`);
  const p = parsed as Obj;
  return { key_id: p.key_id as string, algorithm: "ed25519", public_key: p.public_key as string };
}

export type PinResult = { readonly ok: true; readonly trust: LedgerTrust; readonly pinned: "created" | "existing" } | { readonly ok: false; readonly reason: string } | { readonly ok: "not_configured"; readonly reason: string };

/**
 * Trust-on-first-use pin of the gateway's published ledger key. The first published key is copied to `pinPath`
 * (0600); afterwards only the pinned key is trusted and a different published key is refused. Rotation is the
 * owner deleting the pin on purpose.
 */
export function pinLedgerTrust(publishedPath: string, pinPath: string): PinResult {
  try {
    const hasPin = existsSync(pinPath);
    const hasPublished = existsSync(publishedPath);
    if (!hasPin && !hasPublished) return { ok: "not_configured", reason: "no ledger trust is published or pinned" };
    if (hasPin) {
      const pinned = readTrust(pinPath, "pinned ledger trust");
      if (hasPublished) {
        const published = readTrust(publishedPath, "published ledger trust");
        if (published.key_id !== pinned.key_id || published.public_key !== pinned.public_key) refuse(`published ledger key ${published.key_id} differs from the pinned key ${pinned.key_id}; delete the pin deliberately to rotate`);
      }
      return { ok: true, trust: pinned, pinned: "existing" };
    }
    const published = readTrust(publishedPath, "published ledger trust");
    mkdirSync(dirname(pinPath), { recursive: true, mode: 0o700 });
    // Write a private temp file in full, then hard-link it into place: the pin appears only complete, and link()
    // never overwrites a pin another process created first.
    const tmp = `${pinPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(published, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      chmodSync(tmp, 0o600);
      linkSync(tmp, pinPath);
    } catch (error) {
      // Lost a race with another first use: the pin that won is the one to compare against.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return pinLedgerTrust(publishedPath, pinPath);
    } finally {
      rmSync(tmp, { force: true });
    }
    return { ok: true, trust: published, pinned: "created" };
  } catch (error) {
    return { ok: false, reason: error instanceof Refusal ? error.message : `ledger trust pin failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}
