import { describe, expect, test } from "bun:test";
import { artifactRef, draftsOf, proposalFor, readHoldings, serveArtifacts, steps } from "../src/artifacts.ts";
import { standing } from "../src/argument.ts";
import { emptyBook, type Item } from "../src/composition.ts";

const hash = "a".repeat(64);
const registration = {
  artifact_id: "art_1", name: "Settlement model", artifact_version: "1", artifact_type: "sea_model", owner: "op", license: "internal",
  rights_profile_ref: "rights@1", review_status: "draft", content_identity: "sha256:c", content_sha256: hash, source_evidence_refs: ["evi_0001@sub_1"],
  source_run_ids: ["sub_1"], derived_from: [], created_at: "2026-12-24T00:00:00Z",
};
const work = { evidence_id: "evi_0001@sub_1", run_id: "sub_1", name: "a.sea", content_sha256: hash, artifact_id: null, descriptor: { artifact_type: "sea_model" } };
const gate = { hash: "gate-hash", profile: { profile_ref: "synthesize@1", transition_kind: "synthesize", artifact_types: ["sea_model"], evaluator_refs: ["e"] } };
/** A cell that answers like SEA-Forge and remembers what it was asked to change. */
function cell({ stage = "cognitive", registered = true, refuse = "" } = {}) {
  const writes: Record<string, unknown>[] = [];
  const ask = async (r: Record<string, unknown>, write: boolean): Promise<Record<string, unknown>> => {
    if (write) writes.push(r);
    if (write && refuse) return { error: refuse, error_class: "authority_denied" };
    switch (r.verb) {
      case "artifact_candidates": return { ok: true, candidates: [work], rights_profiles: ["rights@1"], gates: [gate] };
      case "artifact_verify": return { ok: true, states: { art_1: { recognized_stage: stage, identity_status: "pre_mint", lifecycle_status: "active" } }, registrations: registered ? [registration] : [], transitions: [] };
      case "artifact_submit": return { ok: true, candidate: { ...work, artifact_id: registered ? "art_1" : null } };
      default: return { ok: true, registration };
    }
  };
  return { ask, writes };
}
const post = (body: unknown) => new Request("http://desk/artifacts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const terms = { op: "register", request_id: "r-1", name: "Settlement model", version: "1", rights: "rights@1", license: "internal" };
const draft = { name: "a.sea", type: "sea_model", content: 'Entity "A"\n', sources: ["src/a.ts@abc#1-9"] };

describe("the artifact route", () => {
  test("handing over a draft submits the exact text, then registers the evidence SEA-Forge named", async () => {
    const c = cell({ registered: false });
    const reply = await (await serveArtifacts(post({ ...terms, draft }), c)).json() as { ok: boolean };
    expect(reply.ok).toBe(true);
    expect(c.writes.map((w) => w.verb)).toEqual(["artifact_submit", "artifact_register"]);
    expect(c.writes[0]!.submission).toEqual({ name: "a.sea", content: draft.content, artifact_type: "sea_model", license: "internal", source_refs: draft.sources });
    expect(c.writes[1]!.registration).toMatchObject({ evidence_id: work.evidence_id, rights_profile_ref: "rights@1" });
  });
  test("work already registered is not registered a second time", async () => {
    const c = cell();
    const reply = await serveArtifacts(post({ ...terms, draft }), c);
    expect(reply.status).toBe(409);
    expect(c.writes.map((w) => w.verb)).toEqual(["artifact_submit"]);
  });
  test("the host's confirmation comes first and sees the digest, not the text", async () => {
    const c = cell({ registered: false }), asked: unknown[] = [];
    const reply = await serveArtifacts(post({ ...terms, draft }), { ...c, confirm: async (operation, params) => { asked.push([operation, params]); return Response.json({ ok: false, code: "awaiting_local_confirmation" }, { status: 409 }); } });
    expect(reply.status).toBe(409);
    expect(c.writes).toEqual([]);
    expect(JSON.stringify(asked)).toContain("artifact.register");
    expect(JSON.stringify(asked)).toContain("content_sha256");
    expect(JSON.stringify(asked)).not.toContain("Entity");
  });
  test("a step is built from the ledger, and one the ledger does not offer is refused", async () => {
    const c = cell();
    await serveArtifacts(post({ op: "advance", request_id: "r-2", artifact_id: "art_1", gate: "gate-hash", proposal: { to_stage: "capital" } }), c);
    expect(c.writes[0]!.proposal).toMatchObject({ from_stage: "cognitive", to_stage: "intellectual", transition_token_id: "tok_r-2", output_content_identity: "sha256:c" });
    const late = cell({ stage: "product" });
    expect((await serveArtifacts(post({ op: "advance", request_id: "r-3", artifact_id: "art_1", gate: "gate-hash" }), late)).status).toBe(409);
    expect(late.writes).toEqual([]);
  });
  test("SEA-Forge's refusal is passed on in its own words", async () => {
    const reply = await serveArtifacts(post({ op: "attest", request_id: "r-4", artifact_id: "art_1" }), cell({ refuse: "no rule allows this" }));
    expect(await reply.json()).toEqual({ ok: false, code: "authority_denied", message: "no rule allows this" });
  });
  test("an unreachable cell, a strange stage and a missing request ID never look like success", async () => {
    expect((await serveArtifacts(new Request("http://desk/artifacts"), { ask: async () => { throw Error("closed"); } })).status).toBe(502);
    expect((await serveArtifacts(new Request("http://desk/artifacts"), cell({ stage: "minted" }))).status).toBe(502);
    expect((await serveArtifacts(post({ ...terms, request_id: "", draft }), cell())).status).toBe(400);
  });
});

test("only the gates a cell holds for this kind and stage are steps", () => {
  const h = readHoldings({ candidates: [], gates: [gate, { hash: "d", profile: { profile_ref: "demote@1", transition_kind: "demote", artifact_types: ["sea_model"] } }] }, { registrations: [registration], states: { art_1: { recognized_stage: "cognitive" } } });
  const a = h.artifacts[0]!;
  expect(steps(a, h.gates).map((s) => s.kind)).toEqual(["synthesize"]);
  const old = h.gates.find((g) => g.kind === "synthesize")!, at = (n: number) => ({ ...old, ref: `synthesize-domain-model@${n}`, hash: `h${n}` });
  expect(steps(a, [at(9), at(10), at(2)]).map((s) => s.gate.hash)).toEqual(["h10"]);
  expect(steps({ ...a, stage: "product" }, h.gates).map((s) => s.to)).toEqual(["intellectual"]);
  expect(steps({ ...a, type: "evidence_file" }, h.gates)).toEqual([]);
  expect(proposalFor({ ...a, history: [{ id: "tok_0" } as never] }, steps(a, h.gates)[0]!, "t").parent_transition_token_ids).toEqual(["tok_0"]);
});

describe("what a notebook offers", () => {
  const item = (id: string, over: Partial<Item>): Item => ({ id, kind: "Note", text: id, x: 0, y: 0, w: 1, h: 1, ...over });
  test("a model carries its text, where its notes came from, and the artifact it builds on", () => {
    const book = emptyBook();
    book.items = [
      item("m", { kind: "Model", text: 'Entity "Workbench"\n', basis: ["n"] }),
      item("n", { kind: "Highlight", highlight: { name: "a.ts", path: "src/a.ts", start: 1, end: 9, revision: hash } }),
      item("w", { web: { url: "https://example.org/", title: "Page", captured: "2026-12-24" } }),
      item("a", { kind: "File", text: artifactRef("art_9") }), item("far", { kind: "File", text: "other.md" }),
    ];
    book.links = [{ from: "m", to: "a", relation: "derived from", label: "", dashed: false }, { from: "n", to: "w", relation: "depends on", label: "", dashed: false }] as typeof book.links;
    const [d] = draftsOf(book, [], "Desk");
    expect(d).toMatchObject({ id: "m", name: "Workbench.sea", type: "sea_model", content: 'Entity "Workbench"\n', from: ["art_9"] });
    expect(d!.sources.toSorted()).toEqual(["https://example.org/ (read 2026-12-24)", artifactRef("art_9"), `src/a.ts@${hash}#1-9`]);
  });
  test("what a model builds on does not depend on the order its links were drawn", () => {
    const book = emptyBook();
    book.items = [item("m", { kind: "Model", text: 'Entity "A"\n' }), item("n", {}), item("a", { kind: "File", text: artifactRef("art_9") })];
    const links = [{ from: "n", to: "a", relation: "part of", label: "", dashed: false }, { from: "m", to: "n", relation: "depends on", label: "", dashed: false }] as typeof book.links;
    for (book.links of [links, links.toReversed()]) expect(draftsOf(book, [], "x")[0]!.from).toEqual(["art_9"]);
  });
  test("a file name is always one SEA-Forge accepts", () => {
    const book = emptyBook();
    const n = item("n", { text: "../Why: does/it settle?" });
    expect(draftsOf(book, [n], "x")[0]!.name).toBe("Why does it settle.md");
  });
  test("an artifact is a citation for a claim, never a verdict", () => {
    const book = emptyBook();
    book.items = [item("c", { role: "claim" }), item("a", { kind: "File", text: artifactRef("art_1") })];
    book.links = [{ from: "a", to: "c", relation: "supports", label: "", dashed: false }] as typeof book.links;
    expect(standing(book, "c").backing).toBe("cited");
  });
});
