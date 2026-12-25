// Reading and projecting one .sea model for people: DomainForge decides, this only says where and in plain words.
import { Graph } from "@godspeedai/domainforge";

export type ModelProblem = { readonly line: number; readonly column: number; readonly message: string };
export type ModelConcept = { readonly name: string; readonly kind: string; readonly line?: number };
export type ModelLink = { readonly from: string; readonly to: string; readonly label: string; readonly kind: "flow" | "relation" };
export type ModelReading = {
  readonly ok: boolean;
  readonly problems: readonly ModelProblem[];
  /** What can be drawn: entities, instances, and roles or resources that stand on their own. */
  readonly concepts: readonly ModelConcept[];
  readonly links: readonly ModelLink[];
  /** Declarations that shape the model without being places in it. */
  readonly other: readonly ModelConcept[];
};
export const MAX_MODEL = 200_000;

const lineOf = (source: string, test: (line: string) => boolean) => source.split("\n").findIndex(test) + 1;
const declares = (kind: string, name: string) => (line: string) => new RegExp(`^\\s*${kind}\\b`).test(line) && line.includes(`"${name}"`);

/** DomainForge reports 0:0 for a missing or repeated name, so the name itself is looked up in the text. */
function explain(source: string, error: unknown): ModelProblem {
  const raw = (error instanceof Error ? error.message : String(error)).split("\n__metadata__")[0]!.replace(/^(Parse error|Grammar error): /, "").replace(/^Grammar error: /, "");
  const undefinedName = /Undefined (?:(subject|object|via) )?(\w+):? '?([^'\n]+?)'?(?: at \d+:\d+)?$/i.exec(raw);
  if (undefinedName) {
    const kind = undefinedName[2]![0]!.toUpperCase() + undefinedName[2]!.slice(1), name = undefinedName[3]!.trim();
    return { line: lineOf(source, (l) => l.includes(`"${name}"`)), column: 1, message: `“${name}” is used but not declared. Add: ${kind} "${name}"` };
  }
  const twice = /Duplicate declaration: (\w+) '([^']+)'/.exec(raw);
  if (twice) {
    const first = lineOf(source, declares(twice[1]!, twice[2]!));
    const again = source.split("\n").findIndex((l, n) => n >= first && declares(twice[1]!, twice[2]!)(l)) + 1;
    return { line: again || first, column: 1, message: `${twice[1]} “${twice[2]}” is declared twice` };
  }
  const syntax = /Syntax error at (\d+):(\d+): expected (.*)$/is.exec(raw);
  if (syntax) {
    const line = Number(syntax[1]), word = source.split("\n")[line - 1]?.trim().split(/\s/)[0] ?? "";
    const start = /\bdeclaration\b/.test(syntax[3]!);
    return { line, column: Number(syntax[2]), message: start && word ? `“${word}” does not start a declaration. Use Entity, Resource, Role, Relation, Flow, Instance, Policy, Metric or Pattern.` : `Expected ${syntax[3]!.replace(/_/g, " ").slice(0, 160)}` };
  }
  return { line: 0, column: 0, message: raw.slice(0, 300) };
}

export function readModel(source: string): ModelReading {
  const nothing = { concepts: [], links: [], other: [] };
  if (source.length > MAX_MODEL) return { ok: false, problems: [{ line: 0, column: 0, message: "This model is too long to check here" }], ...nothing };
  if (!source.trim()) return { ok: true, problems: [], ...nothing };
  let graph: Graph;
  try { graph = Graph.parse(source); } catch (error) { return { ok: false, problems: [explain(source, error)], ...nothing }; }
  const entities = graph.allEntities(), resources = graph.allResources(), roles = graph.allRoles();
  // A name is unique in its namespace only. One declared in several is shown with its namespace, so no two are mixed up.
  type Named = { readonly name: string; readonly namespace: string | null };
  const shared = [entities, resources, roles].map((list: readonly Named[]) => list.map((x) => x.name)).flatMap((names) => names.filter((n, k) => names.indexOf(n) !== k));
  const called = (x: Named) => (shared.includes(x.name) ? `${x.name} (${x.namespace ?? "default"})` : x.name);
  const entity = new Map(entities.map((e) => [e.id, called(e)])), resource = new Map(resources.map((r) => [r.id, called(r)])), role = new Map(roles.map((r) => [r.id, called(r)]));
  const at = (kind: string, x: Named): ModelConcept => {
    const here = declares(kind, x.name), line = (shared.includes(x.name) && lineOf(source, (l) => here(l) && new RegExp(`\\bin\\s+"?${(x.namespace ?? "").replace(/[^\w.-]/g, "\\$&")}"?\\s*$`).test(l))) || lineOf(source, here);
    return { name: called(x), kind, ...(line ? { line } : {}) };
  };
  const links: ModelLink[] = [];
  for (const f of graph.allFlows()) links.push({ from: entity.get(f.fromId) ?? "", to: entity.get(f.toId) ?? "", label: resource.get(f.resourceId) ?? "", kind: "flow" });
  for (const r of graph.allRelations()) links.push({ from: role.get(r.subjectRoleId) ?? "", to: role.get(r.objectRoleId) ?? "", label: r.predicate, kind: "relation" });
  const concepts = entities.map((e) => at("Entity", e)), named = new Set(concepts.map((c) => c.name));
  // A role that shares an entity's name is that entity taking part; any other role is a place of its own.
  for (const r of roles) if (!named.has(called(r))) { named.add(called(r)); concepts.push(at("Role", r)); }
  const moved = new Set(links.filter((l) => l.kind === "flow").map((l) => l.label));
  for (const r of resources) if (!moved.has(called(r)) && !named.has(called(r))) { named.add(called(r)); concepts.push(at("Resource", r)); }
  for (const i of graph.allEntityInstances()) if (!named.has(i.name)) { named.add(i.name); concepts.push({ name: i.name, kind: "Instance" }); if (named.has(i.entityType)) links.push({ from: i.name, to: i.entityType, label: "instance of", kind: "relation" }); }
  const other = [
    ...resources.filter((r) => moved.has(called(r))).map((r) => at("Resource", r)),
    ...graph.allPolicies().map((p) => ({ name: p.name, kind: "Policy" })), ...graph.allMetrics().map((m) => ({ name: m.name, kind: "Metric" })),
    ...graph.allPatterns().map((p) => ({ name: p.name, kind: "Pattern" })), ...graph.allConceptChanges().map((c) => ({ name: c.name, kind: "ConceptChange" })),
  ];
  return { ok: true, problems: [], concepts, links: links.filter((l) => l.from && l.to), other };
}

export type Projection = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly message: string };
/** DomainForge's own projection of a valid model. The file it returns is DomainForge's, unedited. It never throws. */
export function projectModel(source: string, format: string): Projection {
  if (source.length > MAX_MODEL) return { ok: false, message: "This model is too long to export here" };
  let graph: Graph;
  try { graph = Graph.parse(source); } catch (error) { return { ok: false, message: "Fix the model first: " + explain(source, error).message }; }
  try { const text = project(graph, format); return text === undefined ? { ok: false, message: "Unknown export format" } : { ok: true, text }; }
  catch (error) { return { ok: false, message: error instanceof Error ? error.message : "This model could not be exported" }; }
}
function project(graph: Graph, format: string): string | undefined {
  /** These projections are a set of files; the one a person opens is named here. */
  const file = (bundle: string, name: string) => {
    const text = (JSON.parse(bundle) as Record<string, string>)[name];
    if (typeof text !== "string") throw new Error("DomainForge returned no " + name);
    return text;
  };
  switch (format) {
    case "rdf": return file(graph.exportRdfProjection(), "model.ttl");
    case "calm": return graph.exportCalm();
    case "archimate": return file(graph.exportArchimate(), "model.xml");
    case "bpmn": return file(graph.exportBpmn(), "model.bpmn");
    default: return undefined;
  }
}

/** Server only: read or project one model for a page. It parses text and stores nothing; the host checks who asks. */
export async function serveModel(request: Request): Promise<Response> {
  const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
  if (request.method !== "POST" || request.headers.get("content-type") !== "application/json") return new Response(null, { status: 415, headers });
  // A model travels as JSON, where one character can take six bytes. Anything longer cannot be a model we would read.
  if (Number(request.headers.get("content-length") ?? 0) > MAX_MODEL * 6 + 1_000) return new Response(null, { status: 413, headers });
  const body = (await request.json().catch(() => null)) as { source?: unknown; format?: unknown } | null;
  if (typeof body?.source !== "string" || (body.format !== undefined && typeof body.format !== "string")) return new Response(null, { status: 400, headers });
  if (body.format === undefined) return Response.json(readModel(body.source), { headers });
  const made = projectModel(body.source, body.format);
  return made.ok ? Response.json({ text: made.text }, { headers }) : Response.json({ message: made.message }, { status: 422, headers });
}
