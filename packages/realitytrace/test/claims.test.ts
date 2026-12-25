import { afterAll, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimTools, serveClaims, type ClaimFinding } from "../src/claims.ts";

const home = mkdtempSync(join(tmpdir(), "claims-")), tools = claimTools();
afterAll(() => rmSync(home, { recursive: true, force: true }));
const files = new Map([["notes.md", "The ledger balances\n  to zero every night."]]);
const ports = { ...tools, home, read: async (s: { path: string }) => files.get(s.path) ?? null };
const post = (body: object) => serveClaims(new Request("http://x/claims", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), ports);
const passage = (words: string, path = "notes.md") => ({ claim: "The ledger balances", check: { kind: "passage", words, subject: { path } } });
const list = async () => ((await (await serveClaims(new Request("http://x/claims"), ports)).json()) as { findings: ClaimFinding[] }).findings;

test("without RealityTrace nothing is concluded", async () => {
  const r = await serveClaims(new Request("http://x/claims"), { ...ports, bin: undefined });
  expect(r.status).toBe(409);
});

test.skipIf(!tools.bin)("RealityTrace, not this code, says which way the evidence points", async () => {
  const yes = (await (await post(passage("balances to zero"))).json()) as { finding: ClaimFinding };
  expect(yes.finding).toMatchObject({ direction: "supports", now: "same", claim: "The ledger balances" });
  const no = (await (await post(passage("balances to one"))).json()) as { finding: ClaimFinding };
  expect(no.finding.direction).toBe("contradicts");
  files.set("notes.md", "Rewritten.");
  expect((await list()).map((f) => f.now)).toEqual(["changed", "changed"]);
  files.delete("notes.md");
  expect((await list())[0]!.now).toBe("gone");
}, 20_000);

test.skipIf(!tools.bin)("an unreadable file is not evidence, and a made-up row is not shown", async () => {
  expect((await post(passage("x", "absent.md"))).status).toBe(404);
  const before = (await list()).length;
  appendFileSync(join(home, "findings.jsonl"), JSON.stringify({ id: "made-up", claim: "All is well", check: { kind: "model", source: "" }, at: "", digest: "", question: "q" }) + "\n");
  expect((await list()).length).toBe(before);
}, 20_000);

test.skipIf(!tools.bin || !tools.domainforge)("a model is read by DomainForge", async () => {
  const model = (source: string) => ({ claim: "This model holds together", check: { kind: "model", source } });
  const good = (await (await post(model('Entity "A"\nEntity "B"\nResource "R"\nFlow "R" from "A" to "B"\n'))).json()) as { finding: ClaimFinding };
  expect(good.finding.direction).toBe("supports");
  const bad = (await (await post(model("nonsense here"))).json()) as { finding: ClaimFinding };
  expect(bad.finding.direction).toBe("contradicts");
}, 20_000);

test("only the listed checks are accepted", async () => {
  // Refused before anything starts, so this needs no installed RealityTrace.
  const send = (body: object) => serveClaims(new Request("http://x/claims", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), { ...ports, bin: "/not/started" });
  expect((await send({ claim: "x", check: { kind: "command", argv: ["rm"] } })).status).toBe(400);
  expect((await send({ claim: " ", check: { kind: "model", source: "a" } })).status).toBe(400);
});

test.skipIf(!tools.bin)("a file that cannot be read whole is neither checked nor called missing", async () => {
  files.set("big.md", "Whole today.");
  await post(passage("Whole today", "big.md"));
  const broken = { ...ports, read: async () => { throw new Error("cut short"); } };
  const seen = (await (await serveClaims(new Request("http://x/claims"), broken)).json()) as { findings: ClaimFinding[] };
  expect(seen.findings.map((f) => f.now)).not.toContain("gone");
  const asked = await serveClaims(new Request("http://x/claims", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(passage("Whole", "big.md")) }), broken);
  expect(asked.status).toBe(422);
}, 20_000);
