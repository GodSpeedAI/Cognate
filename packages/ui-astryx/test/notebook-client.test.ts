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

test("how a notebook was last looked at is never taken for a notebook", async () => {
  const s = server([{ name: "Plan", raw, version: 1 }]);
  try {
    const root = localRoot("looks"), at = root + ":book/" + encodeURIComponent("My plan: two");
    for (const end of [":view", ":view:mode", ":right:view"]) localStorage.setItem(at + end, "Flow");
    localStorage.setItem(at, raw);
    const shelf = await new NotebookShelf({ url: "http://x" }, root).load();
    expect(shelf.keys().length).toBe(2);
    expect(shelf.keys().every((k) => !/:view/.test(k))).toBe(true);
  } finally { s.restore(); }
});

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

describe("a shelf's lifetime owns its obligations", () => {
  const unloadBlocked = () => {
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  };

  test("arch-1: an idle shelf finishing a save keeps the page-exit warning another shelf still needs", async () => {
    const real = globalThis.fetch;
    let refuse = true;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      await wait(5);
      if (init?.method !== "POST") return Response.json([]);
      if (refuse && String(init.body).includes("fails")) return new Response(null, { status: 500 });
      return Response.json({ version: 1 });
    }) as unknown as typeof fetch;
    try {
      const a = await new NotebookShelf({ url: "http://a" }, localRoot("a")).load();
      const b = await new NotebookShelf({ url: "http://b" }, localRoot("b")).load();
      a.setItem(localRoot("a"), note("fails"));
      await wait(40);
      expect(a.failed()).toBe(true);
      b.setItem(localRoot("b"), note("lands"));
      await wait(40);
      expect(b.failed()).toBe(false);
      expect(unloadBlocked()).toBe(true); // a's failed draft still guards the page
      refuse = false;
      a.retry();
      await wait(40);
      expect(unloadBlocked()).toBe(false);
    } finally {
      globalThis.fetch = real;
    }
  });

  test("arch-4: after close nothing queued is sent; a later shelf with the same identity offers it for Retry", async () => {
    const s = server([{ name: "Notebook", raw, version: 1 }], 30);
    try {
      const key = localRoot("owner");
      const old = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
      old.setItem(key, note("first"));
      await wait(5); // first write in flight
      old.setItem(key, note("second")); // would be sent by the same flush after the first lands
      old.close();
      await wait(80);
      expect(s.stats.posts).toBe(1); // only the write already in flight
      expect(s.rows.get("Notebook")!.raw).toBe(note("first"));
      expect(unloadBlocked()).toBe(true); // the unsent draft guards the page while nobody holds it

      const next = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
      expect(next.getItem(key)).toBe(note("second"));
      expect(next.failed()).toBe(true); // shown, not sent
      await wait(60);
      expect(s.stats.posts).toBe(1);
      next.retry();
      await wait(80);
      expect(next.failed()).toBe(false);
      expect(s.rows.get("Notebook")!.raw).toBe(note("second"));
      expect(unloadBlocked()).toBe(false);
    } finally {
      s.restore();
    }
  });

  test("arch-4: a different identity never receives another shelf's unsent draft", async () => {
    const s = server([{ name: "Notebook", raw, version: 1 }], 30);
    try {
      const key = localRoot("owner2");
      const old = await new NotebookShelf({ url: "http://x", token: "t1" }, key).load();
      old.setItem(key, note("first"));
      await wait(5);
      old.setItem(key, note("second"));
      old.close();
      await wait(80);
      const other = await new NotebookShelf({ url: "http://x", token: "t2" }, key).load();
      expect(other.failed()).toBe(false);
      expect(other.getItem(key)).toBe(note("first"));
      // Clean up the registry for later tests: the original identity adopts its draft and saves it.
      const back = await new NotebookShelf({ url: "http://x", token: "t1" }, key).load();
      expect(back.getItem(key)).toBe(note("second"));
      back.retry();
      await wait(80);
      expect(unloadBlocked()).toBe(false);
    } finally {
      s.restore();
    }
  });

  test("arch-4: a write in flight at close that lands is not offered again", async () => {
    const s = server([{ name: "Notebook", raw, version: 1 }], 30);
    try {
      const key = localRoot("landed");
      const old = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
      old.setItem(key, note("only"));
      await wait(5);
      old.close();
      await wait(80);
      expect(s.rows.get("Notebook")!.raw).toBe(note("only"));
      const next = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
      expect(next.failed()).toBe(false);
      expect(unloadBlocked()).toBe(false);
    } finally {
      s.restore();
    }
  });
});

describe("parked drafts keep their lineage", () => {
  const unloadBlocked = () => {
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  };
  /** A server whose responses wait until released, so a write can land after its shelf closed. */
  function gated(initial: { name: string; raw: string; version: number }) {
    const rows = new Map([[initial.name, { ...initial }]]);
    const held: (() => void)[] = [];
    let hold = { get: false, post: false };
    let posts = 0;
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const post = init?.method === "POST";
      if (post ? hold.post : hold.get) await new Promise<void>((r) => held.push(r));
      else await wait(2);
      if (!post) return Response.json([...rows.values()]);
      posts++;
      const body = JSON.parse(String(init!.body)) as { name: string; raw: string; version: number };
      if ((rows.get(body.name)?.version ?? 0) !== body.version) return new Response(null, { status: 409 });
      rows.set(body.name, { ...body, version: body.version + 1 });
      return Response.json({ version: body.version + 1 });
    }) as unknown as typeof fetch;
    return {
      rows,
      posts: () => posts,
      hold: (h: Partial<typeof hold>) => (hold = { ...hold, ...h }),
      release: () => held.splice(0).forEach((r) => r()),
      restore: () => (globalThis.fetch = real),
    };
  }

  test("an older shelf's late write never rebases an independent draft: the next Retry is a conflict, not an overwrite", async () => {
    const s = gated({ name: "Notebook", raw, version: 1 });
    try {
      const key = localRoot("lineage-1");
      const a = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
      const b = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
      s.hold({ post: true });
      a.setItem(key, note("from a"));
      await wait(5); // a's write is in flight
      a.close();
      b.setItem(key, note("from b"));
      b.close(); // b parks its own draft, typed on revision 1 and not on a's write
      s.hold({ post: false });
      s.release();
      await wait(30);
      expect(s.rows.get("Notebook")!.raw).toBe(note("from a"));
      expect(unloadBlocked()).toBe(true); // b's draft is still parked
      const c = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
      expect(c.getItem(key)).toBe(note("from b"));
      c.retry();
      await wait(40);
      expect(c.conflicted()).toBe(true); // b's draft is still based on revision 1
      expect(s.rows.get("Notebook")!.raw).toBe(note("from a"));
      c.overwrite();
      await wait(40);
      expect(s.rows.get("Notebook")!.raw).toBe(note("from b"));
      expect(unloadBlocked()).toBe(false);
    } finally {
      s.restore();
    }
  });

  test("two shelves of one identity never overwrite each other's parked drafts", async () => {
    const s = gated({ name: "Notebook", raw, version: 1 });
    try {
      const key = localRoot("lineage-2");
      const a = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
      const b = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
      a.setItem(key, note("only in a"));
      a.close();
      b.setItem(key, note("only in b"));
      b.close();
      await wait(20);
      expect(s.posts()).toBe(0);
      const c = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
      const d = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
      expect([c.getItem(key), d.getItem(key)]).toEqual([note("only in a"), note("only in b")]);
      expect(unloadBlocked()).toBe(true); // c and d each hold a failed save
      c.retry();
      await wait(30);
      d.retry();
      await wait(30);
      expect(d.conflicted()).toBe(true);
      d.overwrite();
      await wait(30);
      expect(unloadBlocked()).toBe(false);
    } finally {
      s.restore();
    }
  });

  test("a draft typed on top of an in-flight write follows that write's revision when it lands", async () => {
    const s = gated({ name: "Notebook", raw, version: 1 });
    try {
      const key = localRoot("lineage-3");
      const a = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
      s.hold({ post: true });
      a.setItem(key, note("x"));
      await wait(5);
      a.close();
      const b = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
      expect(b.getItem(key)).toBe(note("x"));
      b.setItem(key, note("x then y"));
      b.close();
      s.hold({ post: false });
      s.release();
      await wait(30);
      const c = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
      expect(c.getItem(key)).toBe(note("x then y"));
      c.retry();
      await wait(40);
      expect(c.failed()).toBe(false);
      expect(s.rows.get("Notebook")!.raw).toBe(note("x then y"));
      expect(unloadBlocked()).toBe(false);
    } finally {
      s.restore();
    }
  });

  test("a shelf closed while loading leaves parked drafts for a live shelf", async () => {
    const s = gated({ name: "Notebook", raw, version: 1 });
    try {
      const key = localRoot("lineage-4");
      const a = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
      a.setItem(key, note("parked"));
      a.close();
      s.hold({ get: true });
      const loading = new NotebookShelf({ url: "http://x", token: "t" }, key);
      const done = loading.load();
      await wait(5);
      loading.close();
      s.hold({ get: false });
      s.release();
      await done;
      expect(unloadBlocked()).toBe(true);
      const live = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
      expect(live.getItem(key)).toBe(note("parked"));
      live.retry();
      await wait(30);
      expect(unloadBlocked()).toBe(false);
    } finally {
      s.restore();
    }
  });
});

test("an edit typed while reconciliation asks the server is saved, not reported as a conflict", async () => {
  const s = server([{ name: "Notebook", raw, version: 1 }], 30);
  try {
    const key = localRoot("snapshot");
    const shelf = await new NotebookShelf({ url: "http://x", token: "t" }, key).load();
    // Another tab saved the same text: our write is refused, and reconciliation finds our text on the server.
    s.rows.set("Notebook", { name: "Notebook", raw: note("same"), version: 2 });
    shelf.setItem(key, note("same"));
    await wait(45); // refused; reconciliation's request is in flight
    shelf.setItem(key, note("same, then more"));
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && s.rows.get("Notebook")!.raw !== note("same, then more")) await wait(10);
    await wait(20);
    expect(shelf.conflicted()).toBe(false);
    expect(shelf.failed()).toBe(false);
    expect(s.rows.get("Notebook")!.raw).toBe(note("same, then more"));
  } finally {
    s.restore();
  }
});

test("a principal keeps drafts with their owner across credential rotation, never across owners", () => {
  const a = new NotebookShelf({ url: "http://x", token: "old", principal: "owner-1" }, localRoot("p"));
  const rotated = new NotebookShelf({ url: "http://x", token: "new", principal: "owner-1" }, localRoot("p"));
  const other = new NotebookShelf({ url: "http://x", token: "old", principal: "owner-2" }, localRoot("p"));
  expect(rotated.identity).toBe(a.identity);
  expect(other.identity).not.toBe(a.identity);
  expect(a.identity).not.toContain("old");
  expect(new NotebookShelf({ url: "http://x", token: "old" }, localRoot("p")).identity).not.toBe(a.identity);
});

test("a cookie-only endpoint (no token, no principal) never hands a closed shelf's draft to the next shelf", async () => {
  const s = server([{ name: "Notebook", raw, version: 1 }], 5);
  try {
    const key = localRoot("cookie-only");
    const a = await new NotebookShelf({ url: "http://x" }, key).load();
    a.setItem(key, note("first owner's draft"));
    a.close();
    await wait(20);
    const next = await new NotebookShelf({ url: "http://x" }, key).load();
    expect(next.getItem(key)).toBe(raw);
    expect(next.failed()).toBe(false);
  } finally {
    s.restore();
  }
});

test("r9: an endpoint that gains a credential after the shelf opened still never parks under its anonymous identity", async () => {
  const s = server([{ name: "Notebook", raw, version: 1 }], 5);
  try {
    const key = localRoot("late-token");
    const ep: { url: string; token?: string } = { url: "http://x" };
    const a = await new NotebookShelf(ep, key).load();
    ep.token = "added later";
    a.setItem(key, note("anonymous draft"));
    a.close();
    await wait(20);
    const next = await new NotebookShelf({ url: "http://x" }, key).load();
    expect(next.getItem(key)).toBe(raw);
    expect(next.failed()).toBe(false);
  } finally {
    s.restore();
  }
});
