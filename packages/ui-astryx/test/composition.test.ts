import { test, expect } from "bun:test";
import { emptyBook, remove, connect, snapshot, decode } from "../src/composition.ts";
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
