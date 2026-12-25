/**
 * What SEA-Forge's artifact-IP ledger holds, read for people. SEA-Forge decides and records everything here;
 * this file only asks, joins its answers and names the next legitimate step. It keeps no state of its own.
 */
import type { Book, Item } from "./composition.ts";
import { flowMarkdown, toMarkdown } from "./markdown.ts";

export const stages = ["cognitive", "intellectual", "product", "capital"] as const;
export type Stage = (typeof stages)[number];
export type WorkType = "sea_model" | "generated_contract" | "evidence_file";
/** A work product with ledgered evidence: it can be registered, or already is. */
export type Work = {
  evidence_id: string;
  run_id: string;
  name: string;
  content_sha256: string;
  artifact_id: string | null;
  descriptor: {
    artifact_type: WorkType | "other";
    owner: string;
    license: string;
    review_status: string;
    source_refs: string[];
    producer: { entity_id: string; process_id: string };
  };
};
export type Change = { id: string; kind: string; from: Stage; to: Stage; actor: string; at: string; gate: string; settlement: string };
export type Holding = {
  id: string;
  name: string;
  version: string;
  type: string;
  owner: string;
  license: string;
  rights: string;
  review: string;
  stage: Stage;
  identity: "pre_mint" | "attested";
  lifecycle: string;
  /** SEA-Forge's identity for these exact bytes. Two artifacts with one identity hold the same content. */
  content: string;
  digest: string;
  evidence: string[];
  runs: string[];
  derived: string[];
  at: string;
  history: Change[];
};
export type Gate = { ref: string; hash: string; kind: string; types: string[]; approval: boolean; evaluators: string[] };
export type Holdings = { works: Work[]; artifacts: Holding[]; rights: string[]; gates: Gate[] };
export type Step = { kind: string; to: Stage; gate: Gate };
/** Something in the notebook that a person could register: exact text, and what it was made from. */
export type Draft = { id: string; label: string; name: string; type: WorkType; content: string; sources: string[]; from: string[] };

export const artifactRef = (id: string) => "record:artifact:" + id;
export const artifactOf = (text = "") => (text.startsWith("record:artifact:") ? text.slice("record:artifact:".length) : undefined);
const fileName = (title: string, end: string) => (title.replace(/[^\p{L}\p{N}._-]+/gu, " ").replace(/^[. _-]+/, "").trim().slice(0, 100) || "work") + end;
/** Where an item came from, in words that still find it later. */
function sourceOf(i: Item): string[] {
  if (i.highlight) return [`${i.highlight.path ?? i.highlight.name}${i.highlight.revision ? "@" + i.highlight.revision : ""}#${i.highlight.start}-${i.highlight.end}`];
  if (i.web) return [`${i.web.url} (read ${i.web.captured})`];
  return i.kind === "File" ? [i.text] : [];
}
/** What a notebook could hand over: a chosen part, each formal model, or the whole document. */
export function draftsOf(book: Book, chosen: readonly Item[], title: string): Draft[] {
  const all = new Map(book.items.map((i) => [i.id, i]));
  const made = (id: string, label: string, name: string, type: WorkType, content: string, parts: readonly Item[]): Draft => {
    // The work, what it was drafted from, and what the author connected to it.
    const near = new Set(parts.flatMap((i) => [i.id, ...(i.basis ?? [])]));
    // A set visits what is added while it is walked, so the order links were drawn in does not matter.
    for (const x of near)
      for (const l of book.links) if (l.from === x && !l.dashed && ["derived from", "part of", "depends on"].includes(l.relation ?? "")) near.add(l.to);
    const items = [...near].map((x) => all.get(x)!).filter(Boolean);
    return {
      id, label, name, type, content, sources: [...new Set(items.flatMap(sourceOf))],
      from: [...new Set(items.flatMap((i) => artifactOf(i.origin) ?? artifactOf(i.text) ?? []))],
    };
  };
  const text = chosen.filter((i) => !["Model", "File", "Frame", "Image"].includes(i.kind) && i.text.trim());
  const doc = book.order.map((id) => all.get(id)!).filter(Boolean);
  return [
    ...(text.length ? [made(text.length === 1 ? text[0]!.id : "", text.length === 1 ? text[0]!.text.split("\n")[0]!.slice(0, 60) : `${text.length} selected items`, fileName(text[0]!.text.split("\n")[0]!.slice(0, 60), ".md"), "evidence_file", toMarkdown(text), text)] : []),
    ...book.items.filter((i) => i.kind === "Model" && i.text.trim()).map((i) => {
      const about = /^\s*(?:Entity|Resource)\s+"([^"]+)"/m.exec(i.text)?.[1] ?? "Model";
      return made(i.id, `${about} model`, fileName(about, ".sea"), "sea_model", i.text, [i]);
    }),
    ...(doc.some((i) => i.text.trim()) ? [made("", title, fileName(title, ".md"), "evidence_file", flowMarkdown(book), doc)] : []),
  ];
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown) => (typeof v === "string" ? v : "");
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const texts = (v: unknown) => list(v).filter((x): x is string => typeof x === "string");
const stageOf = (v: unknown): Stage => {
  if (!stages.includes(v as Stage)) throw Error("SEA-Forge reported a stage this version does not know");
  return v as Stage;
};

/** Join the two read-only answers into one view. Throws when either is not the shape it should be. */
export function readHoldings(offered: unknown, verified: unknown): Holdings {
  const o = obj(offered), v = obj(verified), states = obj(v.states);
  if (!Array.isArray(o.candidates) || !Array.isArray(v.registrations)) throw Error("SEA-Forge's answer was not readable");
  const tokens = list(v.transitions).map(obj);
  return {
    works: o.candidates.map((c) => c as Work),
    rights: texts(o.rights_profiles),
    gates: list(o.gates).map((g) => {
      const p = obj(obj(g).profile);
      return { ref: str(p.profile_ref), hash: str(obj(g).hash), kind: str(p.transition_kind), types: texts(p.artifact_types), approval: p.requires_approval === true, evaluators: texts(p.evaluator_refs) };
    }),
    artifacts: v.registrations.map(obj).map((r) => {
      const id = str(r.artifact_id), s = obj(states[id]);
      return {
        id, name: str(r.name), version: str(r.artifact_version), type: str(r.artifact_type), owner: str(r.owner), license: str(r.license),
        rights: str(r.rights_profile_ref), review: str(r.review_status), stage: stageOf(s.recognized_stage),
        identity: s.identity_status === "attested" ? "attested" : "pre_mint", lifecycle: str(s.lifecycle_status),
        content: str(r.content_identity), digest: str(r.content_sha256), evidence: texts(r.source_evidence_refs), runs: texts(r.source_run_ids),
        derived: texts(r.derived_from), at: str(r.created_at),
        history: tokens.filter((t) => t.result_artifact_id === id).map((t) => ({
          id: str(t.transition_token_id), kind: str(t.transition_kind), from: stageOf(t.from_stage), to: stageOf(t.to_stage),
          actor: str(t.actor_id), at: str(t.created_at), gate: str(t.gate_profile_ref), settlement: str(t.settlement_ref),
        })),
      };
    }),
  };
}

const up: Record<string, [Stage, Stage]> = { synthesize: ["cognitive", "intellectual"], productize: ["intellectual", "product"], capitalize: ["product", "capital"] };
/** A gate that was revised is one gate. Its newest version decides from then on; the older ones stay for the record. */
function newest(gates: readonly Gate[]): Gate[] {
  const parts = (g: Gate) => { const at = g.ref.lastIndexOf("@"); return at < 0 ? { name: g.ref, version: "" } : { name: g.ref.slice(0, at), version: g.ref.slice(at + 1) }; };
  const last = new Map<string, Gate>();
  for (const gate of gates) {
    const { name, version } = parts(gate), held = last.get(name);
    if (!held || parts(held).version.localeCompare(version, "en", { numeric: true }) < 0) last.set(name, gate);
  }
  return [...last.values()];
}

/** The stage changes this cell could decide now. A stage with no gate has no button: nothing here invents one. */
export function steps(a: Pick<Holding, "stage" | "type">, gates: readonly Gate[]): Step[] {
  return newest(gates).filter((g) => g.types.includes(a.type)).flatMap((gate): Step[] => {
    if (gate.kind === "demote") { const below = stages[stages.indexOf(a.stage) - 1]; return below ? [{ kind: "demote", to: below, gate }] : []; }
    const edge = up[gate.kind];
    return edge && edge[0] === a.stage ? [{ kind: gate.kind, to: edge[1], gate }] : [];
  });
}

/** The proposal for one step, built from what the ledger says now and never from what a page sent. */
export function proposalFor(a: Holding, step: Step, token: string) {
  return {
    transition_token_id: token, transition_kind: step.kind, mode: "promote", from_stage: a.stage, to_stage: step.to,
    source_artifact_ids: [a.id], result_artifact_id: a.id, derived_from: [], input_content_identities: [a.content], output_content_identity: a.content,
    parent_transition_token_ids: a.history.length ? [a.history.at(-1)!.id] : [], gate_profile_ref: step.gate.ref, gate_profile_hash: step.gate.hash,
    rights_profile_ref: a.rights || null, identity_status_before: a.identity, identity_status_after: a.identity,
  };
}

/** One request to SEA-Forge as the person who is signed in. The host owns the connection and the identity. */
export type AskCell = (request: Record<string, unknown>, write: boolean) => Promise<Record<string, unknown>>;
export type ArtifactPort = {
  ask: AskCell;
  /** The host's own check before a change. A response means "not yet": it is passed on and nothing is sent. */
  confirm?: (operation: string, params: Record<string, unknown>) => Promise<Response | null>;
};
const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const refuse = (status: number, code: string, message: string) => Response.json({ ok: false, code, message }, { status, headers });
class Refused extends Error { constructor(readonly code: string, message: string) { super(message); } }
const hex = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const must = (v: unknown, what: string, max = 200) => {
  if (typeof v !== "string" || !v.trim() || v.length > max) throw new Refused("invalid_argument", what);
  return v.trim();
};

/** Server only. The host has already checked who is asking. */
export async function serveArtifacts(request: Request, port: ArtifactPort): Promise<Response> {
  const cell = async (body: Record<string, unknown>, write = false) => {
    const reply = await port.ask(body, write);
    if (typeof reply.error === "string" || reply.ok === false) throw new Refused(str(reply.error_class) || str(reply.code) || "refused", str(reply.error) || str(reply.message) || "SEA-Forge refused this.");
    return reply;
  };
  const holdings = async () => readHoldings(...(await Promise.all([cell({ verb: "artifact_candidates" }), cell({ verb: "artifact_verify" })])));
  try {
    if (request.method === "GET") {
      const digest = new URL(request.url).searchParams.get("digest");
      if (digest) return Response.json({ ok: true, content: str((await cell({ verb: "artifact_get", digest })).content) }, { headers });
      return Response.json({ ok: true, ...(await holdings()) }, { headers });
    }
    if (request.method !== "POST" || request.headers.get("content-type") !== "application/json") return new Response(null, { status: 415, headers });
    const body = obj(await request.json().catch(() => null));
    const id = must(body.request_id, "A request ID is needed.", 80);
    if (!/^[\w-]+$/.test(id)) throw new Refused("invalid_argument", "That request ID cannot be used.");
    const held = async (params: Record<string, unknown>) => (await port.confirm?.("artifact." + str(body.op), params)) ?? null;
    if (body.op === "register") {
      const draft = body.draft === undefined ? undefined : obj(body.draft);
      const terms = { name: must(body.name, "Give it a name."), version: must(body.version, "Give it a version.", 40), rights_profile_ref: must(body.rights, "Say which rights apply."), derived_from: texts(body.derived_from) };
      const content = draft ? str(draft.content) : "";
      if (draft && !content) throw new Refused("invalid_argument", "There is nothing to register.");
      const work = draft
        ? { file: must(draft.name, "The work needs a file name.", 120), artifact_type: must(draft.type, "Say what kind of work this is."), license: must(body.license, "Say which licence applies."), source_refs: texts(draft.sources).slice(0, 200) }
        : { evidence_id: must(body.evidence_id, "Choose the work to register.") };
      const waiting = await held({ ...terms, ...work, ...(draft ? { content_sha256: await hex(content) } : {}) });
      if (waiting) return waiting;
      let evidence = body.evidence_id;
      if ("file" in work) {
        const { file, ...rest } = work;
        const made = await cell({ verb: "artifact_submit", request_id: id + "-work", submission: { name: file, content, ...rest } }, true);
        const candidate = made.candidate as Work;
        // The same bytes handed over twice are one piece of work; registering it again would be a second claim on it.
        if (candidate.artifact_id) throw new Refused("already_registered", `This exact work is already registered as ${candidate.artifact_id}.`);
        evidence = candidate.evidence_id;
      }
      const done = await cell({ verb: "artifact_register", request_id: id, registration: { evidence_id: evidence, ...terms } }, true);
      return Response.json({ ok: true, artifact_id: str(obj(done.registration).artifact_id), message: "Registered. Its stage is cognitive." }, { headers });
    }
    if (body.op === "advance") {
      const target = must(body.artifact_id, "Choose an artifact."), gate = must(body.gate, "Choose a gate.");
      const now = await holdings(), a = now.artifacts.find((x) => x.id === target);
      const step = a && steps(a, now.gates).find((s) => s.gate.hash === gate);
      if (!a || !step) throw new Refused("out_of_date", "That step is no longer available. Nothing was changed.");
      const waiting = await held({ artifact_id: a.id, kind: step.kind, from: a.stage, to: step.to, gate: step.gate.ref, gate_hash: gate });
      if (waiting) return waiting;
      await cell({ verb: "artifact_transition", kind: step.kind, request_id: id, proposal: proposalFor(a, step, "tok_" + id) }, true);
      return Response.json({ ok: true, artifact_id: a.id, message: `SEA-Forge accepted the evidence. The stage is now ${step.to}.` }, { headers });
    }
    if (body.op === "attest") {
      const target = must(body.artifact_id, "Choose an artifact.");
      const waiting = await held({ artifact_id: target });
      if (waiting) return waiting;
      await cell({ verb: "artifact_attest", artifact_id: target, request_id: id }, true);
      return Response.json({ ok: true, artifact_id: target, message: "The identity is attested." }, { headers });
    }
    throw new Refused("invalid_argument", "That is not something artifacts can do.");
  } catch (error) {
    if (error instanceof Refused) return refuse(error.code === "invalid_argument" ? 400 : 409, error.code, error.message);
    return refuse(502, "unreachable", error instanceof Error ? error.message : "SEA-Forge could not be reached.");
  }
}
