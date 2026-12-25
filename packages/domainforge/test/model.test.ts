import { describe, expect, test } from "bun:test";
import { MAX_MODEL, projectModel, readModel, serveModel } from "../src/index.ts";

const source = 'Entity "Workbench"\nEntity "SEA-Forge"\nResource "Request"\nFlow "Request" from "Workbench" to "SEA-Forge"\n';
const ask = (body: string, type = "application/json") => serveModel(new Request("http://desk/model", { method: "POST", headers: { "content-type": type }, body }));

describe("a model read for a page", () => {
  test("names its concepts and how they connect", () => {
    const m = readModel(source);
    expect(m).toMatchObject({ ok: true, problems: [], links: [{ from: "Workbench", to: "SEA-Forge", label: "Request", kind: "flow" }] });
    expect(m.concepts.map((c) => c.name).sort()).toEqual(["SEA-Forge", "Workbench"]);
  });
  test("a mistake is explained at its line and nothing is drawn from it", () => {
    const m = readModel('Entity "A"\nFlow "R" from "A" to "Nowhere"\n');
    expect(m.ok).toBe(false);
    expect(m.concepts).toEqual([]);
    expect(m.problems[0]!.message).toContain("Nowhere");
  });
  test("one name in two namespaces is two concepts", () => {
    const m = readModel('Entity "A" in x\nEntity "A" in y\nEntity "B" in x\n');
    expect(m).toMatchObject({ ok: true, concepts: [{ name: "A (x)", line: 1 }, { name: "A (y)", line: 2 }, { name: "B", line: 3 }] });
  });
  test("every projection is DomainForge's own file", () => {
    const text = (format: string) => { const made = projectModel(source, format); if (!made.ok) throw new Error(made.message); return made.text; };
    expect(text("rdf")).toContain("@prefix");
    expect(() => JSON.parse(text("calm"))).not.toThrow();
    for (const format of ["archimate", "bpmn"]) expect(text(format)).toStartWith("<?xml");
    for (const [given, format, why] of [["x".repeat(MAX_MODEL + 1), "rdf", "too long"], ["nonsense", "rdf", "Fix the model first"], [source, "pdf", "Unknown export"]] as const) expect(projectModel(given, format)).toEqual({ ok: false, message: expect.stringContaining(why) });
  });
});

test("the page route reads, projects and refuses", async () => {
  expect(await (await ask(JSON.stringify({ source }))).json()).toMatchObject({ ok: true });
  expect(((await (await ask(JSON.stringify({ source, format: "rdf" }))).json()) as { text: string }).text).toContain("@prefix");
  expect((await ask(JSON.stringify({ source: 'Flow "R" from "X" to "Y"', format: "rdf" }))).status).toBe(422);
  expect((await ask("{")).status).toBe(400);
  expect((await ask("{}", "text/plain")).status).toBe(415);
});
