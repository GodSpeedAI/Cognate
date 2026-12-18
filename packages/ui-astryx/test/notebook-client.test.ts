import { GlobalRegistrator } from "./setup-dom.ts";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { emptyBook } from "../src/composition.ts";
import { NotebookShelf, localRoot } from "../src/notebook-client.ts";

let registeredHere = false;
beforeAll(() => {
  if (GlobalRegistrator.isRegistered) return;
  GlobalRegistrator.register();
  registeredHere = true;
});
afterAll(async () => {
  if (registeredHere) await GlobalRegistrator.unregister();
});
afterEach(() => localStorage.clear());

const raw = JSON.stringify(emptyBook());
const note = (text: string) =>
  JSON.stringify({ ...emptyBook(), order: [], route: [], items: [{ id: "n", kind: "Note", text, x: 0, y: 0, w: 5, h: 5 }] });
const wait = (ms = 15) => new Promise((r) => setTimeout(r, ms));

/** A server that records how many requests for one notebook overlap, and can delay every response. */
function server(initial: { name: string; raw: string; version: number }[], delay = 5) {
  const rows = new Map(initial.map((r) => [r.name, { ...r }]));
  const stats = { inflight: 0, overlap: 0, posts: 0 };
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    stats.inflight++;
    stats.overlap = Math.max(stats.overlap, stats.inflight);
    try {
      await wait(delay);
      if (init?.method !== "POST") return Response.json([...rows.values()]);
      stats.posts++;
      const body = JSON.parse(String(init.body)) as { name: string; raw: string; version: number };
      const cur = rows.get(body.name);
      if ((cur?.version ?? 0) !== body.version) return new Response(null, { status: 409 });
      rows.set(body.name, { name: body.name, raw: body.raw, version: body.version + 1 });
      return Response.json({ version: body.version + 1 });
    } finally {
      stats.inflight--;
    }
  }) as unknown as typeof fetch;
  return { rows, stats, restore: () => (globalThis.fetch = real) };
}

describe("mechanism C: one writer per notebook key", () => {
  test("1x: retry, overwrite and edits for one key never run at the same time, and busy is derived from the queue", async () => {
    const s = server([{ name: "Notebook", raw, version: 1 }]);
    try {
      const key = localRoot("q");
      const shelf = await new NotebookShelf({ url: "http://x" }, key).load();
      s.rows.set("Notebook", { name: "Notebook", raw: note("other"), version: 2 });
      shelf.setItem(key, note("mine"));
      await wait(60);
      expect(shelf.conflicted()).toBe(true);
      s.stats.overlap = 0;
      // An edit while the conflict stands must not clear it, and recovery requests overlap in time.
      shelf.setItem(key, note("mine 2"));
      shelf.retry();
      shelf.overwrite();
      shelf.overwrite();
      await wait(150);
      expect(s.stats.overlap).toBe(1);
      expect(shelf.conflicted()).toBe(false);
      expect(shelf.failed()).toBe(false);
      expect(shelf.state()).toBe("Saved to database");
      expect(s.rows.get("Notebook")!.raw).toBe(note("mine 2"));
    } finally {
      s.restore();
    }
  });

  test("9D_V: an overwrite queued behind a retry that finds a newer conflict is dropped, and the newer conflict stays", async () => {
    const s = server([{ name: "Notebook", raw, version: 1 }], 20);
    try {
      const key = localRoot("pre");
      const shelf = await new NotebookShelf({ url: "http://x" }, key).load();
      s.rows.set("Notebook", { name: "Notebook", raw: note("A"), version: 2 });
      shelf.setItem(key, note("mine"));
      await wait(150);
      expect(shelf.conflicted()).toBe(true);
      shelf.retry();
      shelf.overwrite(); // clicked while the conflict on screen was A at v2
      s.rows.set("Notebook", { name: "Notebook", raw: note("B"), version: 3 }); // another client writes before the retry reads
      await wait(250);
      expect(s.rows.get("Notebook")).toEqual({ name: "Notebook", raw: note("B"), version: 3 });
      expect(shelf.conflicted()).toBe(true);
      // A fresh request against the newer conflict is honoured.
      shelf.overwrite();
      await wait(150);
      expect(s.rows.get("Notebook")!.raw).toBe(note("mine"));
      expect(shelf.conflicted()).toBe(false);
    } finally {
      s.restore();
    }
  });

  test("1x: the first operation to finish does not mark the notebook idle while another is still queued", async () => {
    const s = server([{ name: "Notebook", raw, version: 1 }], 20);
    try {
      const key = localRoot("busy");
      const shelf = await new NotebookShelf({ url: "http://x" }, key).load();
      s.rows.set("Notebook", { name: "Notebook", raw: note("other"), version: 2 });
      shelf.setItem(key, note("a"));
      await wait(150);
      expect(shelf.conflicted()).toBe(true);
      shelf.retry();
      shelf.overwrite();
      await wait(25);
      // The retry (reconcile) has finished by now; the overwrite behind it has not.
      expect(shelf.state()).toBe("Saving…");
      await wait(200);
      expect(shelf.state()).toBe("Saved to database");
    } finally {
      s.restore();
    }
  });

  test("12: shelf identity is stable per scope, endpoint and principal, and never contains the token", () => {
    const a = new NotebookShelf({ url: "http://x", token: "secret-token" }, localRoot("s"));
    const again = new NotebookShelf({ url: "http://x", token: "secret-token" }, localRoot("s"));
    expect(again.id).not.toBe(a.id);
    expect(again.identity).toBe(a.identity);
    expect(a.identity).not.toContain("secret-token");
    for (const other of [
      new NotebookShelf({ url: "http://x", token: "other-token" }, localRoot("s")),
      new NotebookShelf({ url: "http://y", token: "secret-token" }, localRoot("s")),
      new NotebookShelf({ url: "http://x", token: "secret-token" }, localRoot("t")),
      new NotebookShelf({ url: "http://x" }, localRoot("s")),
    ])
      expect(other.identity).not.toBe(a.identity);
  });

  test("18: the snapshot is the same object until something changes, and a conflict changes it", async () => {
    const s = server([{ name: "Notebook", raw, version: 1 }]);
    try {
      const key = localRoot("snap");
      const shelf = await new NotebookShelf({ url: "http://x" }, key).load();
      const idle = shelf.snapshot();
      expect(shelf.snapshot()).toBe(idle);
      expect(idle).toEqual({ message: "Saved to database", failed: false, conflicted: false });
      s.rows.set("Notebook", { name: "Notebook", raw: note("other"), version: 2 });
      shelf.setItem(key, note("mine"));
      await wait(80);
      const conflict = shelf.snapshot();
      expect(conflict.conflicted).toBe(true);
      expect(conflict.failed).toBe(true);
      expect(shelf.snapshot()).toBe(conflict);
      let seen = 0;
      shelf.subscribe(() => seen++);
      shelf.overwrite();
      await wait(80);
      expect(seen).toBeGreaterThan(0);
      expect(shelf.snapshot()).toEqual({ message: "Saved to database", failed: false, conflicted: false });
    } finally {
      s.restore();
    }
  });
});
