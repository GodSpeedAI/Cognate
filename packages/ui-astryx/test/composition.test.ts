import { route } from "../src/branch-route.ts";
import { test, expect } from "bun:test";
import { emptyBook, remove, connect, snapshot, decode, encode, type Book } from "../src/composition.ts";
test("shared material, directed link, removal and recovery", () => {
  const b = emptyBook();
  for (const id of ["a", "b"]) b.items.push({ id, kind: "Note", text: id, x: 2, y: 4, w: 200, h: 100 });
  b.order.push("a");
  connect(b, "a", "b");
  const loaded = decode(JSON.stringify(b));
  expect(loaded).toEqual(b);
  remove(loaded, ["b"]);
  expect(loaded.links).toHaveLength(0);
  expect(loaded.items[0]?.id).toBe(loaded.order[0]);
  expect(() => connect(loaded, "a", "b")).toThrow();
  expect(() => decode(JSON.stringify({ ...b, order: ["unknown"] }))).toThrow();
  expect(() => decode(JSON.stringify({ ...b, items: [{ ...b.items[0], kind: "script" }] }))).toThrow();
});
test("rejects cyclic frames and active image data", () => {
  const frame = { kind: "Frame", id: "frame", parent: "frame", text: "", x: 0, y: 0, w: 220, h: 200 };
  for (const item of [
    frame,
    { ...frame, parent: undefined, kind: "Image", image: "data:text/html,unsafe" },
    { ...frame, parent: undefined, flowOnly: "yes" },
  ]) {
    expect(() => decode(JSON.stringify({ ...emptyBook(), items: [item] }))).toThrow();
  }
});

test("portable snapshots cannot introduce a host reference or forge agent attribution", () => {
  const note = { kind: "Note" as const, id: "first", text: "Start", x: 0, y: 0, w: 220, h: 200 };
  const json = (item: unknown) => JSON.stringify({ ...emptyBook(), items: [item] });
  expect(snapshot(json(note)).items[0]).toEqual(note);
  expect(() => snapshot(json({ ...note, kind: "File" }))).toThrow();
  expect(() => snapshot(json({ ...note, origin: "event-1" }))).toThrow();
});

test("one outgoing relationship per destination across sides, with fan-out and reciprocal links", () => {
  const book = emptyBook();
  for (const id of ["a", "b", "c"]) book.items.push({ id, kind: "Note", text: id, x: 0, y: 0, w: 200, h: 100 });
  connect(book, "a", "b", "right");
  book.links[0]!.label = "informs";
  connect(book, "a", "b", "left");
  connect(book, "a", "c", "right");
  connect(book, "b", "a", "left");
  expect(book.links).toHaveLength(3);
  expect(decode(JSON.stringify(book)).links[0]).toMatchObject({ side: "right", label: "informs" });
  expect(() => decode(JSON.stringify({ ...book, links: [{ ...book.links[0], side: "other" }] }))).toThrow();
});
test("orthogonal routes avoid intervening objects and straighten after moving them", () => {
  const a = { id: "a", kind: "Note" as const, text: "", x: 0, y: 0, w: 200, h: 100 };
  const b = { ...a, id: "b", x: 620 };
  const c = { ...a, id: "c", x: 300 };
  const items = [a, b, c];
  for (const side of ["left", "right", "top", "bottom"] as const) {
    const path = route(items, a, b, side);
    expect(path.length).toBeGreaterThan(2);
    for (const [n, p] of path.slice(1).entries()) {
      const q = path[n]!;
      expect(p.x === q.x || p.y === q.y).toBe(true);
      expect(
        Math.max(p.x, q.x) <= c.x ||
          Math.min(p.x, q.x) >= c.x + c.w ||
          Math.max(p.y, q.y) <= c.y ||
          Math.min(p.y, q.y) >= c.y + c.h,
      ).toBe(true);
    }
  }
  c.y = 300;
  expect(route(items, a, b, "right")).toEqual([
    { x: 200, y: 50 },
    { x: 620, y: 50 },
  ]);
});
test("an evidence card keeps the claim it is about, and nothing else may", () => {
  const item = (text: string) => ({ ...emptyBook(), items: [{ id: "a", kind: "File", text, x: 0, y: 0, w: 300, h: 150, basis: ["b"] }], order: [], links: [], route: [] }) as unknown as Book;
  expect(decode(encode(item("record:evidence:01M"))).items[0]!.basis).toEqual(["b"]);
  expect(() => decode(encode(item("notes.md")))).toThrow();
});
