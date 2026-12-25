import { expect, test } from "bun:test";
import { gaps, standing } from "../src/argument.ts";
import { connect, emptyBook, type Item } from "../src/composition.ts";

const at = { x: 0, y: 0, w: 1, h: 1 };
test("backing distinguishes reasoning, a citation and a governed record, and never says verified", () => {
  const b = emptyBook();
  const put = (i: Partial<Item> & { id: string }) => b.items.push({ kind: "Note", text: i.id, ...at, ...i });
  put({ id: "claim", role: "claim" });
  put({ id: "idea" });
  put({ id: "page", web: { url: "https://example.org", title: "t", captured: "2026-12-24T00:00:00Z" } });
  put({ id: "trace", kind: "File", text: "record:realitytrace/obs-1" });
  put({ id: "doubt" });
  expect(gaps(b).map((g) => g.says)).toEqual(["Nothing supports this yet"]);
  const link = (from: string, relation: "supports" | "contradicts") => { connect(b, from, "claim"); b.links.at(-1)!.relation = relation; };
  link("idea", "supports");
  expect(standing(b, "claim").backing).toBe("reasoned");
  link("page", "supports");
  expect(standing(b, "claim").backing).toBe("cited");
  expect(gaps(b).map((g) => g.kind)).toEqual(["loose"]);
  link("trace", "supports");
  expect(standing(b, "claim").backing).toBe("recorded");
  link("doubt", "contradicts");
  expect(gaps(b)).toMatchObject([{ kind: "disputed", says: "3 for, 1 against" }]);
});
test("an unlabelled connection is exploratory and settles nothing", () => {
  const b = emptyBook();
  b.items.push({ id: "q", kind: "Note", text: "Why?", role: "question", ...at }, { id: "n", kind: "Note", text: "n", ...at });
  connect(b, "n", "q");
  expect(gaps(b).map((g) => g.kind)).toEqual(["open"]);
  b.links[0]!.relation = "explains";
  expect(gaps(b)).toEqual([]);
});
