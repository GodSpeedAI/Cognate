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
test("a proposed connection counts for nothing until it is confirmed", () => {
  const items = ["c", "q", "e", "o", "s"].map((id, n) => ({ id, kind: n === 4 ? "File" : "Note", text: id, x: 0, y: 0, w: 1, h: 1, role: (["claim", "question", "expectation", "observation", undefined] as const)[n] }) as Item);
  const link = (from: string, to: string, relation: "supports" | "contradicts") => ({ from, to, relation, label: "", directed: true, dashed: true });
  const book = { ...emptyBook(), items, links: [link("s", "c", "supports"), link("o", "c", "contradicts"), link("c", "q", "supports"), link("o", "e", "supports")] };
  expect(standing(book, "c")).toMatchObject({ for: [], against: [], backing: "none" });
  expect(gaps(book).map((g) => g.kind).sort()).toEqual(["open", "unobserved", "unsupported"]);
  book.links.forEach((l) => (l.dashed = false));
  expect(standing(book, "c").backing).toBe("cited");
  expect(gaps(book).map((g) => g.kind)).toEqual(["disputed"]);
});

test("an unlabelled connection is exploratory and settles nothing", () => {
  const b = emptyBook();
  b.items.push({ id: "q", kind: "Note", text: "Why?", role: "question", ...at }, { id: "n", kind: "Note", text: "n", ...at });
  connect(b, "n", "q");
  expect(gaps(b).map((g) => g.kind)).toEqual(["open"]);
  b.links[0]!.relation = "explains";
  expect(gaps(b)).toEqual([]);
});
