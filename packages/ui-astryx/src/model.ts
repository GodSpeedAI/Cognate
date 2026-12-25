// From a sketch to a DomainForge model and back. This only writes and arranges .sea text: whether a
// model is valid is decided by DomainForge, through the reader the host supplies.
import type { Book, Edge, Item } from "./composition.ts";

export type Concept = { name: string; kind: string; line?: number };
export type ConceptLink = { from: string; to: string; label: string; kind: "flow" | "relation" };
export type ModelProblem = { line: number; column: number; message: string };
/** What DomainForge reads in a .sea source. `ok` is its verdict on the text, not on the world. */
export type ModelReading = { ok: boolean; problems: readonly ModelProblem[]; concepts: readonly Concept[]; links: readonly ConceptLink[]; other: readonly Concept[] };
export type ModelExport = { id: string; label: string; file: string };
export type Semantics = {
  read(source: string): Promise<ModelReading>;
  exports?: readonly ModelExport[];
  /** Project a valid model with DomainForge, for example as a knowledge graph. */
  project?(source: string, format: string): Promise<string>;
  /** Concepts already declared in this workspace, so a new sketch can reuse their names. */
  known?: readonly (Concept & { path: string })[];
};

const formats: readonly ModelExport[] = [
  { id: "rdf", label: "Knowledge graph (RDF)", file: "model.ttl" },
  { id: "calm", label: "Architecture (CALM)", file: "model.calm.json" },
  { id: "archimate", label: "ArchiMate", file: "model.archimate.xml" },
  { id: "bpmn", label: "Process (BPMN)", file: "model.bpmn" },
];
/** DomainForge behind a host's own route. */
export function semanticsAt(url: string, token?: string): Semantics {
  const post = async (body: object) => {
    const reply = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) }, body: JSON.stringify(body) });
    const answer: unknown = await reply.json().catch(() => null);
    if (!reply.ok || !answer) throw new Error((answer as { message?: string } | null)?.message ?? "The model could not be checked");
    return answer;
  };
  return {
    read: async (source) => (await post({ source })) as ModelReading,
    exports: formats,
    project: async (source, format) => ((await post({ source, format })) as { text: string }).text,
  };
}

/** A concept's name is the first line of the item, without Markdown marks. */
export const nameOf = (i: Item) =>
  (i.text.split("\n").find((l) => l.trim()) ?? "").replace(/[*_`#\[\]"\\]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
const quote = (s: string) => '"' + s.replace(/["\\\n]/g, " ").trim() + '"';

/** These connections argue about material. They are not facts about the domain being modelled. */
const argues = new Set(["supports", "contradicts", "explains"]);
export type Draft = { source: string; basis: string[]; left: string[] };

/**
 * Write the selected part of a sketch as .sea. A connection with a verb becomes a relation between two
 * roles; one named after a thing becomes a flow of that resource. Whatever cannot be said is listed in
 * `left`, never guessed.
 */
export function draftModel(items: readonly Item[], links: readonly Edge[], known: Semantics["known"] = []): Draft {
  const left: string[] = [], names = new Map<string, string>(), used = new Map<string, string>();
  const declared = new Map(known.map((k) => [k.name.toLowerCase(), k.name]));
  for (const i of items) {
    if (i.kind === "Frame" || i.kind === "Model") continue;
    const name = nameOf(i);
    if (!name) { left.push("An item without text"); continue; }
    if (i.highlight || i.web || i.kind === "Image" || i.kind === "File" || i.kind === "Table" || i.kind === "Chart") {
      left.push(`“${name.slice(0, 40)}” is source material, not a concept`);
      continue;
    }
    const spelled = declared.get(name.toLowerCase()) ?? used.get(name.toLowerCase()) ?? name;
    used.set(name.toLowerCase(), spelled);
    names.set(i.id, spelled);
  }
  const roles = new Set<string>(), resources = new Set<string>(), relations: string[] = [], flows: string[] = [], titles = new Set<string>();
  for (const l of links) {
    const from = names.get(l.from), to = names.get(l.to);
    if (!from || !to) continue;
    if (l.relation && argues.has(l.relation)) { left.push(`“${from}” ${l.relation} “${to}” is part of the argument`); continue; }
    const label = l.label.replace(/\s+/g, " ").trim();
    if (!label && !l.relation) { left.push(`The connection from “${from}” to “${to}” has no name`); continue; }
    if (l.relation || isVerb(label)) {
      const predicate = label || l.relation!;
      let title = `${from} ${predicate} ${to}`;
      for (let n = 2; titles.has(title); n++) title = `${from} ${predicate} ${to} ${n}`;
      titles.add(title);
      roles.add(from).add(to);
      relations.push(`Relation ${quote(title)}\n  subject: ${quote(from)}\n  predicate: ${quote(predicate)}\n  object: ${quote(to)}`);
    } else {
      resources.add(label);
      flows.push(`Flow ${quote(label)} from ${quote(from)} to ${quote(to)}`);
    }
  }
  const part = (lines: string[]) => (lines.length ? [lines.join("\n")] : []);
  const source = [
    ...part([...new Set(names.values())].map((n) => "Entity " + quote(n))),
    ...part([...resources].map((n) => "Resource " + quote(n))),
    ...part([...roles].map((n) => "Role " + quote(n))),
    ...relations,
    ...part(flows),
  ].join("\n\n");
  return { source: source ? source + "\n" : "", basis: [...names.keys()], left };
}
/** "sends requests to", "owns", "is part of" act; "Transition request" is a thing that moves. */
function isVerb(label: string) {
  const first = label.split(" ")[0]!;
  return /^(is|has|are|can|must|may|depends|uses|calls)$/i.test(first) || (/^[a-z]/.test(first) && /(s|es|ed)$/.test(first) && !/(ss|us|ness)$/.test(first)) || /\b(to|of|by|from|with|on|for)$/i.test(label);
}

export type Placed = Concept & { x: number; y: number };
/** Layers from left to right, following the links; anything in a loop keeps its first position. */
export function arrange(concepts: readonly Concept[], links: readonly ConceptLink[], step = { x: 220, y: 84 }): Placed[] {
  const depth = new Map(concepts.map((c) => [c.name, 0]));
  for (let pass = 0; pass < concepts.length; pass++) {
    let moved = false;
    for (const l of links) {
      const next = (depth.get(l.from) ?? 0) + 1;
      if (l.from !== l.to && depth.has(l.to) && depth.has(l.from) && next > depth.get(l.to)! && next < Math.min(concepts.length, 7)) { depth.set(l.to, next); moved = true; }
    }
    if (!moved) break;
  }
  const layers = new Map<number, Concept[]>();
  for (const c of concepts) layers.set(depth.get(c.name)!, [...(layers.get(depth.get(c.name)!) ?? []), c]);
  const tallest = Math.max(1, ...[...layers.values()].map((l) => l.length));
  return [...layers].sort(([a], [b]) => a - b).flatMap(([, layer], column) =>
    layer.map((c, row) => ({ ...c, x: column * step.x, y: (row + (tallest - layer.length) / 2) * step.y })));
}

/** Items the model was drafted from that carry this concept's name. */
export const sketchOf = (book: Book, model: Item, name: string) =>
  book.items.filter((i) => i.id !== model.id && (!model.basis || model.basis.includes(i.id)) && nameOf(i).toLowerCase() === name.toLowerCase());
