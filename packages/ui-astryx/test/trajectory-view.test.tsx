/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TrajectoryList, TrajectoryView } from "../src/Trajectory.tsx";
import type { Trajectory, TrajectorySummary } from "../src/trajectory.ts";

const start = Date.UTC(2026, 0, 2, 10), nothing = () => undefined;
const t = {
  schema: 1, id: "assignment:a", title: "Fix the total", state: "failed", through: 1, start, end: start + 9000, gaps: [],
  terms: { objective: "Fix the total", acceptance: ["The tests pass"], models: ["m"] }, actors: [{ id: "a", name: "Builder", kind: "expert" }],
  things: [
    { id: "work", kind: "assignment", title: "Fix the total", state: "failed", actor: "a", start, end: start + 9000 },
    { id: "run", kind: "run", title: "First try", state: "failed", inside: "work", actor: "a", start, end: start + 9000 },
    { id: "step", kind: "tool", title: "Run the tests", state: "failed", note: "2 tests failed", inside: "run", actor: "a", start: start + 1000, end: start + 4000 },
  ],
  links: [],
} as unknown as Trajectory;

test("a list names each piece of work, who did it and how it stands, and says so when there is none", () => {
  const all = [{ id: "assignment:a", title: "Fix the total", state: "blocked", kind: "assignment", actors: ["Builder"], start, end: start }, { id: "gauntlet:w:1", title: "Build a page", state: "done", kind: "gauntlet", actors: [], start, end: start }] as unknown as TrajectorySummary[];
  const html = renderToStaticMarkup(<TrajectoryList title="What agents did" all={all} problem="" onPick={nothing} retry={nothing} />);
  for (const words of ["What agents did", "Fix the total", "Builder", "Needs a person", "Gauntlet run"]) expect(html).toContain(words);
  expect(renderToStaticMarkup(<TrajectoryList all={[]} problem="" onPick={nothing} retry={nothing} />)).toContain("No work on record yet");
  expect(renderToStaticMarkup(<TrajectoryList all={undefined} problem="It is closed." onPick={nothing} retry={nothing} />)).toContain("It is closed.");
});

test("a view shows what failed, and offers only what its host can do", () => {
  const html = renderToStaticMarkup(<TrajectoryView trajectory={t} />);
  for (const words of ["Fix the total", "Failed", "1 failed", "Timeline", "Expected"]) expect(html).toContain(words);
  expect(html).not.toContain("Compare");
  expect(html).not.toContain("Reuse");
  expect(renderToStaticMarkup(<TrajectoryView trajectory={undefined} problem="There is no such work." retry={nothing} />)).toContain("There is no such work.");
});

test("a list is newest first whatever order it is given in", () => {
  const row = (id: string, at?: number) => ({ id, title: id, state: "done", kind: "task", actors: [], ...(at === undefined ? {} : { start: at, end: at }) }) as unknown as TrajectorySummary;
  const html = renderToStaticMarkup(<TrajectoryList all={[row("no-time"), row("work-one", start), row("work-two", start + 1000)]} problem="" onPick={nothing} retry={nothing} />);
  expect(["work-two", "work-one", "no-time"].map((x) => html.indexOf(x))).toEqual([...["work-two", "work-one", "no-time"].map((x) => html.indexOf(x))].sort((a, b) => a - b));
});
test("a tab its host no longer offers gives way to the story", () => { expect(renderToStaticMarkup(<TrajectoryView trajectory={t} tab="compare" />)).toContain("What happened"); });
