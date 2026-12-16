import { test, expect } from "bun:test";
import { openSqliteStore } from "../../store-sqlite/src/index.ts";
import { emptyBook, decode, snapshot } from "../src/composition.ts";
import { serveNotebooks, putNotebook } from "../src/notebooks.ts";

test("SQLite notebooks isolate observers and workspaces, refuse stale edits and recover", async () => {
  const db = openSqliteStore({ path: ":memory:" });
  const owner = { tenant: "t", operator: "a", scope: "w" };
  const get = async (who = owner) => (await serveNotebooks(new Request("http://localhost/notebooks"), db, who)).json();
  const raw = JSON.stringify(emptyBook());
  expect(await putNotebook(db, owner, "Draft", raw, 0)).toBe(1);
  expect(await get({ ...owner, operator: "b" })).toEqual([]);
  expect(await get({ ...owner, scope: "other" })).toEqual([]);
  expect(await get({ ...owner, tenant: "other" })).toEqual([]);
  await expect(putNotebook(db, owner, "Draft", raw, 0)).rejects.toThrow();
  await expect(putNotebook(db, owner, "Draft", "{}", 1)).rejects.toThrow();
  expect(await get()).toEqual([{ name: "Draft", version: 1, raw }]);
  expect(await putNotebook(db, owner, "Draft", raw, 1)).toBe(2);
});
test("highlight text matches its source range and imports cannot supply host paths", () => {
  const make = (highlight: object) =>
    JSON.stringify({
      ...emptyBook(),
      items: [
        {
          id: "a",
          kind: "Highlight",
          text: "bc",
          highlight,
          x: 0,
          y: 0,
          w: 320,
          h: 200,
        },
      ],
    });
  const ok = { name: "sample", start: 1, end: 3, body: "abcd" };
  expect(decode(make(ok)).items[0]?.text).toBe("bc");
  for (const h of [
    { ...ok, body: "aaaa" },
    { ...ok, end: 4 },
    { ...ok, start: -2 },
    { ...ok, path: "other" },
  ])
    expect(() => decode(make(h))).toThrow();
  expect(() => snapshot(make({ ...ok, body: undefined, path: "sample" }))).toThrow();
});
