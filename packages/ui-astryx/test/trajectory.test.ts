import { describe, expect, test } from "bun:test";
import { around, asOf, compare, duration, lanes, lineage, outcomes, rows, scale, search, totals, work, type Link, type LinkKind, type Thing, type Trajectory } from "../src/trajectory.ts";

const none: ReadonlySet<string> = new Set();
const link = (from: string, kind: LinkKind, to: string, more: Partial<Link> = {}): Link => ({ id: `${from}>${kind}>${to}`, from, to, kind, basis: "observed", ...more });
const make = (things: readonly Thing[], links: readonly Link[] = [], more: Partial<Trajectory> = {}): Trajectory => ({
  schema: 1, id: "t", title: "T", state: "done", terms: { objective: "Do it", acceptance: [], models: ["m"] }, through: 1, things, links,
  actors: [{ id: "a", name: "A", kind: "agent" }, { id: "b", name: "B", kind: "agent" }], gaps: [],
  start: Math.min(...things.map((x) => x.start ?? Infinity)), end: Math.max(...things.map((x) => x.end ?? -Infinity)), ...more,
} as Trajectory);
const step = (id: string, start: number, end: number, more: Partial<Thing> = {}): Thing => ({ id, kind: "tool", title: id, state: "done", actor: "a", start, end, ...more });

describe("time", () => {
  test("a long wait is drawn short, and work keeps its proportions", () => {
    const t = make([step("x", 0, 10_000), step("y", 7_210_000, 7_230_000)]), s = scale(t);
    expect(s.quiet).toHaveLength(1);
    const x = s.at(10_000) - s.at(0), y = s.at(7_230_000) - s.at(7_210_000);
    expect(y / x).toBeCloseTo(2, 5);
    expect(s.at(7_230_000)).toBe(1);
  });
  test("a run whose own steps are not on record is work, not a wait", () => {
    const t = make([step("all", 0, 900_000, { kind: "run" }), step("r1", 0, 400_000, { kind: "run", inside: "all" }), step("r2", 420_000, 900_000, { kind: "run", inside: "all" })]);
    expect(work(t).map((x) => x.id)).toEqual(["r1", "r2"]);
    expect(scale(t).quiet).toHaveLength(0);
    expect(totals(t).working).toBe(880_000);
  });
  test("where only instants are on record, time is not bent", () => { const s = scale(make([step("x", 0, 0), step("y", 1_000_000, 1_000_000), step("z", 4_000_000, 4_000_000)])); expect(s.at(1_000_000)).toBeCloseTo(0.25, 6); });
  test("the scale never runs backwards", () => {
    const t = make(Array.from({ length: 200 }, (_, i) => step(`s${i}`, i * i * 700, i * i * 700 + 900))), s = scale(t);
    for (let ms = 0, was = -1; ms < 200 * 200 * 700; ms += 9_973) { const now = s.at(ms); expect(now).toBeGreaterThanOrEqual(was); was = now; }
  });
  test("an earlier moment knows nothing that came later", () => {
    const t = make([step("x", 0, 10), step("y", 100, 200), step("z", 300, 400)], [link("x", "delegated", "y", { at: 100 }), link("y", "delegated", "z", { at: 300 })]), then = asOf(t, 150);
    expect(then.things.map((x) => x.id)).toEqual(["x", "y"]);
    expect(then.things[1]!.state).toBe("running");
    expect(then.things[1]!.end).toBeUndefined();
    expect(then.links.map((l) => l.to)).toEqual(["y"]);
  });
});

describe("what led to what", () => {
  const t = make([{ id: "purpose", kind: "purpose", title: "P" }, step("run", 0, 100, { kind: "run", inside: "purpose" }), { id: "need", kind: "requirement", title: "N", inside: "purpose" }, step("check", 50, 60, { kind: "check", inside: "run" }), step("seen", 40, 40, { kind: "evidence", inside: "run" })],
    [link("run", "serves", "purpose", { basis: "declared" }), link("check", "supports", "need"), link("check", "cites", "seen")]);
  const ids = (side: ReturnType<typeof around>["before"]) => side.flatMap((g) => g.all.map((n) => n.thing.id));
  test("work comes after its purpose, though it points back at it", () => { expect(ids(around(t, "purpose").after)).toEqual(["run"]); expect(ids(around(t, "run").before)).toEqual(["purpose"]); });
  test("a check comes after what it looked at and what it is about", () => { expect(ids(around(t, "check").before).sort()).toEqual(["need", "seen"]); expect(ids(around(t, "need").after)).toEqual(["check"]); });
  test("a link a person rejected is not followed", () => {
    const fixed = { ...t, links: t.links.map((l) => (l.kind === "cites" ? { ...l, basis: "inferred" as const, corrected: { by: "p", at: "", verdict: "rejected" as const } } : l)) };
    expect(ids(around(fixed, "check").before)).toEqual(["need"]);
  });
});

describe("what was expected", () => {
  const need: Thing = { id: "need", kind: "requirement", title: "It adds up" }, check = step("check", 10, 20, { kind: "check", actor: "b" });
  test("nobody looked", () => { expect(outcomes(make([need, step("x", 0, 1)]))[0]!.verdict).toBe("unseen"); });
  test("a check that supports it bears it out, one that contradicts it does not", () => {
    expect(outcomes(make([need, check], [link("check", "supports", "need")]))[0]!.verdict).toBe("met");
    expect(outcomes(make([need, check], [link("check", "contradicts", "need")]))[0]!.verdict).toBe("contradicted");
  });
});

test("comparing work with a different goal says it is not a fair comparison", () => {
  const a = make([step("x", 0, 10)]), b = make([step("x", 0, 20)], [], { id: "u", terms: { objective: "Another thing", acceptance: [], models: ["m"] } as Trajectory["terms"] });
  expect(compare(a, { ...a, id: "v" }).fair).toBe(true);
  expect(compare(a, b).fair).toBe(false);
});
test("steps that worked are folded, and a failure never is", () => {
  const t = make([...Array.from({ length: 9 }, (_, i) => step(`s${i}`, i, i + 1)), step("bad", 9, 10, { state: "failed" })]), all = rows(t, none, none);
  expect(all).toHaveLength(2);
  expect(all[0]!.fold).toHaveLength(9);
  expect(all[1]!.thing!.id).toBe("bad");
});
test("a cycle in the records does not hang the view", () => { const t = make([step("x", 0, 1, { inside: "y" }), step("y", 0, 1, { inside: "x" })]); rows(t, none, none); around(t, "x"); lanes(t); });

test("ten thousand steps stay quick", () => {
  const n = 10_000, things = Array.from({ length: n }, (_, i) => step(`s${i}`, i * 1000, i * 1000 + 800, { actor: i % 3 ? "a" : "b", inside: i % 50 ? `s${i - (i % 50)}` : undefined, kind: i % 50 ? "tool" : "run", state: i % 97 ? "done" : "failed" } as Partial<Thing>));
  const t = make(things, things.slice(1).map((x, i) => link(`s${i}`, "delegated", x.id)));
  for (const [name, f, most] of [["rows", () => rows(t, none, none), 400], ["scale", () => scale(t), 400], ["lanes", () => lanes(t), 800], ["search", () => search(t, "s99 failed"), 400], ["asOf", () => asOf(t, 5_000_000), 400], ["around", () => around(t, "s5000"), 400], ["totals", () => totals(t), 400]] as const) {
    f(); const at = performance.now(); f(); const took = performance.now() - at;
    if (process.env.SHOW) console.log(name, took.toFixed(1), "ms");
    expect(took, `${name} took ${duration(took)}`).toBeLessThan(most);
  }
});

test("the way back to the purpose follows each link in the direction it was recorded", () => {
  const at = (id: string, kind: Thing["kind"], inside?: string): Thing => ({ id, kind, title: id, ...(inside ? { inside } : {}) });
  const t = make([at("purpose", "purpose"), at("work", "assignment"), at("run", "run", "work"), at("step", "tool", "run")], [link("work", "serves", "purpose")]);
  expect(lineage(t, "step").map((x) => x.id)).toEqual(["run", "work", "purpose"]);
});

test("quicker is not better when neither run met anything, and is when both met the same", () => {
  const run = (took: number, met: boolean) => make([{ id: "r", kind: "requirement", title: "It works" }, { id: "c", kind: "check", title: "Tests", state: "done" }, step("s", 0, took)], met ? [link("c", "supports", "r")] : []);
  const time = (met: boolean) => compare(run(9000, met), run(1000, met)).measures.find((m) => m.name === "Time from start to end")!.better;
  expect(time(false)).toBeUndefined();
  expect(time(true)).toBe("b");
  expect(compare(run(9000, false), run(1000, false)).says).toContain("neither is on record");
});

describe("what a review found", () => {
  const end = (t: Trajectory, at: number) => asOf(t, at);
  test("an earlier moment holds no result and no correction from later", () => {
    const t = make([step("x", 0, 100, { note: "2 failed" }), step("y", 0, 10, { note: "fine" })], [link("x", "read", "y", { corrected: { by: "p", at: new Date(90).toISOString(), verdict: "rejected" } })]);
    expect(end(t, 50).things.map((x) => x.note)).toEqual([undefined, "fine"]);
    expect(end(t, 50).links[0]!.corrected).toBeUndefined();
    expect(end(t, 95).links[0]!.corrected).toBeDefined();
  });
  test("the words shown for a state find it", () => { const t = make([step("x", 0, 1, { state: "blocked" })]); expect(search(t, "needs a person")).toHaveLength(1); expect(search(t, "blocked")).toHaveLength(1); });
  test("use is counted once, and one number for both directions counts", () => {
    const t = make([step("r", 0, 9, { kind: "run", tokens: 100, costUsd: 1 }), step("q", 0, 9, { kind: "request", inside: "r", tokens: 100, costUsd: 1 }), step("alone", 0, 9, { kind: "run", tokens: 7 })]);
    expect(totals(t)).toMatchObject({ tokens: 107, costUsd: 1, unmeasured: 0 });
  });
  test("support nobody can vouch for is not a pass, and a verdict says what it rests on", () => {
    const need = { id: "need", kind: "requirement", title: "It works" } as Thing;
    expect(outcomes(make([need, step("e", 0, 1)], [link("e", "supports", "need", { basis: "unknown" })]))[0]!.verdict).toBe("unseen");
    expect(outcomes(make([need, step("e", 0, 1)], [link("e", "supports", "need", { basis: "inferred" })]))[0]).toMatchObject({ verdict: "met", basis: "inferred" });
  });
  test("terms that only look alike when joined are not the same, and nothing is called better then", () => {
    const need = { id: "need", kind: "requirement", title: "It works" } as Thing, by = [link("e", "supports", "need")];
    const one = make([need, step("e", 0, 10)], by, { terms: { objective: "o", acceptance: ["a\nb", "c"], models: [] } }), two = make([need, step("e", 0, 90)], by, { terms: { objective: "o", acceptance: ["a", "b\nc"], models: [] } });
    expect(compare(one, two).fair).toBe(false);
    expect(compare(one, two).measures.some((m) => m.better)).toBe(false);
  });
});
