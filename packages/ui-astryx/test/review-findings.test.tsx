import { GlobalRegistrator } from "./setup-dom.ts";
import { afterAll, beforeAll, afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { CodeView, MAX_HIGHLIGHT_LINE } from "../src/CodeView.tsx";
import {
  createBrowserDirectoryFs,
  type BrowserDirectoryHandle,
  type BrowserFileHandle,
} from "../src/explorer-fs.ts";
import {
  buildVisibleRows,
  makeResourceId,
  parseResourceId,
  remapResourceId,
  rowHoldsId,
  type ExplorerRoot,
} from "../src/explorer-model.ts";
import { FULL_LOCAL_CAPABILITIES } from "../src/explorer.ts";
import { MAX_ITEMS, decode, emptyBook, encode, connect } from "../src/composition.ts";
import { NotebookShelf, localRoot } from "../src/notebook-client.ts";
import { saveDeviceRevision } from "../src/Sources.tsx";
import { CompositionWorkspace } from "../src/Workspace.tsx";

// Files share one process and surfaces.test.tsx unregisters the DOM globals when it finishes.
// Whoever re-registers them also unregisters them, so they do not leak into later files either.
let registeredHere = false;
beforeAll(() => {
  if (GlobalRegistrator.isRegistered) return;
  GlobalRegistrator.register();
  registeredHere = true;
});
afterAll(async () => {
  if (registeredHere) await GlobalRegistrator.unregister();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

// A fake browser directory whose name lookups follow a chosen case rule, like a real volume.
function notFound() {
  return Object.assign(new Error("not found"), { name: "NotFoundError" });
}
function mismatch() {
  return Object.assign(new Error("mismatch"), { name: "TypeMismatchError" });
}
type Node = { kind: "file"; data: Uint8Array } | { kind: "directory"; children: Map<string, Node> };
function dirOf(node: Node & { kind: "directory" }, ci: boolean, log: string[] = []): BrowserDirectoryHandle {
  const find = (name: string) => {
    for (const k of node.children.keys()) if (ci ? k.toLowerCase() === name.toLowerCase() : k === name) return k;
    return undefined;
  };
  const fileOf = (key: string, n: Node & { kind: "file" }): BrowserFileHandle => ({
    kind: "file",
    name: key,
    getFile: async () => new File([n.data as BlobPart], key),
    createWritable: async () => {
      let buf: Uint8Array | undefined;
      return {
        write: async (d: string | Uint8Array | Blob) => {
          buf = typeof d === "string" ? new TextEncoder().encode(d) : d instanceof Blob ? new Uint8Array(await d.arrayBuffer()) : d;
          log.push("write:" + key);
        },
        close: async () => {
          if (buf) n.data = buf;
        },
        abort: async () => {},
      };
    },
  });
  return {
    kind: "directory",
    name: "root",
    async *entries() {
      for (const [k, n] of node.children)
        yield [k, n.kind === "file" ? fileOf(k, n) : dirOf(n, ci, log)] as [string, BrowserFileHandle | BrowserDirectoryHandle];
    },
    async getFileHandle(name, o) {
      const k = find(name);
      if (k !== undefined) {
        const n = node.children.get(k)!;
        if (n.kind !== "file") throw mismatch();
        return fileOf(k, n);
      }
      if (!o?.create) throw notFound();
      const n: Node = { kind: "file", data: new Uint8Array() };
      node.children.set(name, n);
      return fileOf(name, n);
    },
    async getDirectoryHandle(name, o) {
      const k = find(name);
      if (k !== undefined) {
        const n = node.children.get(k)!;
        if (n.kind !== "directory") throw mismatch();
        return dirOf(n, ci, log);
      }
      if (!o?.create) throw notFound();
      const n: Node = { kind: "directory", children: new Map() };
      node.children.set(name, n);
      return dirOf(n, ci, log);
    },
    async removeEntry(name) {
      const k = find(name);
      if (k === undefined) throw notFound();
      node.children.delete(k);
    },
  };
}
const file = (text: string | Uint8Array): Node => ({ kind: "file", data: typeof text === "string" ? new TextEncoder().encode(text) : text });
const folder = (c: Record<string, Node> = {}): Node => ({ kind: "directory", children: new Map(Object.entries(c)) });
const root: ExplorerRoot = { id: "r", name: "r", environmentId: "local", capabilities: FULL_LOCAL_CAPABILITIES };
const text = (n: Node | undefined) => (n?.kind === "file" ? new TextDecoder().decode(n.data) : undefined);

describe("filesystem safety (explorer-fs)", () => {
  test("a case-variant name cannot reach an existing file on a case-insensitive volume", async () => {
    const top = folder({ "report.md": file("keep me") }) as Node & { kind: "directory" };
    const fs = createBrowserDirectoryFs(() => dirOf(top, true));
    await expect(fs.createFile!(root, "Report.md", "")).rejects.toThrow("already exists");
    await expect(fs.createDirectory!(root, "REPORT.MD")).rejects.toThrow("already exists");
    await expect(fs.copy!(root, "report.md", "REPORT.md")).rejects.toThrow("already exists");
    expect(text(top.children.get("report.md"))).toBe("keep me");
    expect([...top.children.keys()]).toEqual(["report.md"]);
    // On a case-sensitive volume the two names are distinct and creation is allowed.
    const sensitive = folder({ "report.md": file("keep me") }) as Node & { kind: "directory" };
    await createBrowserDirectoryFs(() => dirOf(sensitive, false)).createFile!(root, "Report.md", "x");
    expect([...sensitive.children.keys()].sort()).toEqual(["Report.md", "report.md"]);
  });

  test("a folder copy with a protected descendant creates nothing", async () => {
    const top = folder({ src: folder({ a: file("1"), deep: folder({ ".git": folder() }) }) }) as Node & { kind: "directory" };
    const fs = createBrowserDirectoryFs(() => dirOf(top, false));
    await expect(fs.copy!(root, "src", "dst")).rejects.toThrow("protected");
    expect([...top.children.keys()]).toEqual(["src"]);
    // The failed attempt leaves nothing behind, so a retry after fixing the source is possible.
    (top.children.get("src") as Node & { kind: "directory" }).children.delete("deep");
    await fs.copy!(root, "src", "dst");
    expect([...top.children.keys()].sort()).toEqual(["dst", "src"]);
  });

  test("a folder copy that fails part-way is reported as incomplete, never recursively removed", async () => {
    const top = folder({ src: folder({ a: file("1"), b: file("2") }), keep: file("k") }) as Node & { kind: "directory" };
    const base = dirOf(top, false);
    let writes = 0;
    const handle: BrowserDirectoryHandle = {
      ...base,
      async getDirectoryHandle(name, o) {
        const dir = await base.getDirectoryHandle(name, o);
        if (name !== "dst") return dir;
        return {
          ...dir,
          async getFileHandle(n, opts) {
            const f = await dir.getFileHandle(n, opts);
            return {
              ...f,
              createWritable: async () => {
                if (++writes === 2) throw new Error("disk full");
                return f.createWritable();
              },
            };
          },
        };
      },
    };
    const fs = createBrowserDirectoryFs(() => handle);
    await expect(fs.copy!(root, "src", "dst")).rejects.toThrow("Copy stopped; dst may be incomplete");
    expect([...top.children.keys()].sort()).toEqual(["dst", "keep", "src"]);
    expect((top.children.get("src") as Node & { kind: "directory" }).children.size).toBe(2);
  });

  test("CRLF text reads as LF, writes back as CRLF, and mixed endings are refused", async () => {
    const top = folder({ "a.txt": file("one\r\ntwo\r\n"), "m.txt": file("one\r\ntwo\n") }) as Node & { kind: "directory" };
    const fs = createBrowserDirectoryFs(() => dirOf(top, false));
    const a = await fs.read(root, "a.txt");
    expect(a.text).toBe("one\ntwo\n");
    const saved = await fs.write!(root, "a.txt", "one\ntwo!\n", a.version);
    expect(text(top.children.get("a.txt"))).toBe("one\r\ntwo!\r\n");
    // Reading what was just saved yields the draft that was saved: an excerpt anchor stays valid.
    expect((await fs.read(root, "a.txt")).text).toBe("one\ntwo!\n");
    expect((await fs.read(root, "a.txt")).version).toBe(saved?.version);
    const m = await fs.read(root, "m.txt");
    await expect(fs.write!(root, "m.txt", "changed\n", m.version)).rejects.toThrow("mixes CRLF and LF");
    expect(text(top.children.get("m.txt"))).toBe("one\r\ntwo\n");
  });

  test("text the reader would reject is refused before the file is touched", async () => {
    const top = folder({ "a.txt": file("ok") }) as Node & { kind: "directory" };
    const log: string[] = [];
    const fs = createBrowserDirectoryFs(() => dirOf(top, false, log));
    const v = (await fs.read(root, "a.txt")).version;
    await expect(fs.write!(root, "a.txt", "bad\0text", v)).rejects.toThrow("NUL");
    await expect(fs.write!(root, "a.txt", "x".repeat(600 * 1024), v)).rejects.toThrow("exceeds");
    expect(log).toEqual([]);
    expect(text(top.children.get("a.txt"))).toBe("ok");
  });

  test("a device save with a NUL is refused before the writable is opened", async () => {
    let opened = false;
    const handle = {
      getFile: async () => new File(["old"], "f.txt"),
      createWritable: async () => {
        opened = true;
        return { write: async () => {}, close: async () => {}, abort: async () => {} };
      },
    };
    await expect(saveDeviceRevision(handle, "old", "bad\0")).rejects.toThrow("NUL");
    expect(opened).toBe(false);
  });
});

describe("identity (explorer-model)", () => {
  test("separators inside root ids and paths cannot make two resources share an id", () => {
    const a = makeResourceId("local", "alpha::beta", "notes.txt");
    const b = makeResourceId("local", "alpha", "beta::notes.txt");
    expect(a).not.toBe(b);
    expect(parseResourceId(a)).toEqual({ environmentId: "local", rootId: "alpha::beta", relPath: "notes.txt" });
    expect(parseResourceId(b)).toEqual({ environmentId: "local", rootId: "alpha", relPath: "beta::notes.txt" });
    expect(parseResourceId(makeResourceId("ssh:box", "100%::x", "a/b"))).toEqual({
      environmentId: "ssh:box",
      rootId: "100%::x",
      relPath: "a/b",
    });
  });

  test("a selected folder is still found when loading its only child compacts the row", () => {
    const r: ExplorerRoot = { id: "w", name: "w", environmentId: "local", capabilities: FULL_LOCAL_CAPABILITIES };
    const id = (p: string) => makeResourceId("local", "w", p);
    const build = (withChild: boolean) =>
      buildVisibleRows({
        roots: [r],
        dirs: {
          [id("")]: { entries: [{ name: "a", path: "a", kind: "directory" }, { name: "z", path: "z", kind: "directory" }] },
          ...(withChild ? { [id("z")]: { entries: [{ name: "child", path: "z/child", kind: "directory" }] }, [id("z/child")]: { entries: [] } } : {}),
        },
        expanded: new Set([id(""), id("z"), id("z/child")]),
        filter: "",
        showHidden: true,
        compactFolders: true,
      });
    expect(build(false).findIndex((row) => rowHoldsId(row, id("z")))).toBeGreaterThan(0);
    const rows = build(true);
    const index = rows.findIndex((row) => rowHoldsId(row, id("z")));
    expect(rows[index]?.key).toBe(id("z/child"));
    expect(rows[index]?.path).toBe("z/child");
  });

  test("a rename remaps the id of the resource and everything below it, and nothing else", () => {
    const id = (p: string) => makeResourceId("local", "w", p);
    expect(remapResourceId(id("a/b.ts"), "local", "w", "a", "c")).toBe(id("c/b.ts"));
    expect(remapResourceId(id("ab/b.ts"), "local", "w", "a", "c")).toBeUndefined();
    expect(remapResourceId(makeResourceId("local", "other", "a"), "local", "w", "a", "c")).toBeUndefined();
  });
});

describe("persistence limits (composition)", () => {
  const book = (n: number, flowOnly = true) => {
    const b = emptyBook();
    // flowOnly items are not drawn on the Freeform board, which keeps a 2,000-item book cheap to render.
    for (let i = 0; i < n; i++) b.items.push({ id: "i" + i, kind: "Note", text: "", x: 0, y: 0, w: 10, h: 10, flowOnly });
    return b;
  };
  test("encode refuses what decode would reject, and names the limit", () => {
    expect(() => encode(book(MAX_ITEMS + 1))).toThrow("at most 2000 items");
    expect(decode(encode(book(MAX_ITEMS))).items).toHaveLength(MAX_ITEMS);
  });

  test("an over-limit autosave leaves the last readable book in storage and says why", () => {
    const key = "astryx:composition:1:limits";
    const full = JSON.stringify(book(MAX_ITEMS));
    localStorage.setItem(key, full);
    const v = render(<CompositionWorkspace scope="limits" />);
    fireEvent.click(v.getByRole("button", { name: "Note" }));
    expect(localStorage.getItem(key)).toBe(full);
    expect(v.getByText(/at most 2000 items/)).toBeTruthy();
  });

  test("relationships get stable ids", () => {
    const b = book(3, false);
    connect(b, "i0", "i1");
    connect(b, "i1", "i2");
    expect(new Set(b.links.map((l) => l.id)).size).toBe(2);
    expect(decode(encode(b)).links[0]?.id).toBe(b.links[0]!.id);
  });
});

describe("CodeView", () => {
  test("a very long line with many escaped quotes renders quickly and keeps its excerpt mark", () => {
    const line = '"' + '\\"'.repeat(16000);
    const started = performance.now();
    const v = render(<CodeView label="f" text={line} language="typescript" markStart={3} markEnd={9} />);
    expect(performance.now() - started).toBeLessThan(400);
    expect(v.container.querySelector("mark")?.textContent).toBe(line.slice(3, 9));
    expect(line.length).toBeGreaterThan(MAX_HIGHLIGHT_LINE);
  });

  test("ordinary lines are still highlighted", () => {
    const v = render(<CodeView label="f" text={'const a = "x";'} language="typescript" />);
    expect(v.container.querySelector(".cv-keyword")?.textContent).toBe("const");
    expect(v.container.querySelector(".cv-string")?.textContent).toBe('"x"');
  });
});

describe("notebook shelf", () => {
  const raw = JSON.stringify(emptyBook());
  const edited = JSON.stringify({ ...emptyBook(), order: [], route: [], items: [{ id: "n", kind: "Note", text: "t", x: 0, y: 0, w: 5, h: 5 }] });
  function server(initial: { name: string; raw: string; version: number }[]) {
    const rows = new Map(initial.map((r) => [r.name, { ...r }]));
    const posts: { name: string; version: number }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json([...rows.values()]);
      const body = JSON.parse(String(init.body)) as { name: string; raw: string; version: number };
      posts.push({ name: body.name, version: body.version });
      const cur = rows.get(body.name);
      if ((cur?.version ?? 0) !== body.version) return new Response(null, { status: 409 });
      rows.set(body.name, { name: body.name, raw: body.raw, version: body.version + 1 });
      return Response.json({ version: body.version + 1 });
    }) as unknown as typeof fetch;
    return { rows, posts, restore: () => (globalThis.fetch = real) };
  }
  const wait = () => new Promise((r) => setTimeout(r, 10));

  test("a retry after a lost response is acknowledged instead of failing forever", async () => {
    const s = server([{ name: "Notebook", raw, version: 1 }]);
    try {
      const shelf = await new NotebookShelf({ url: "http://x" }, localRoot("s")).load();
      // The server commits the write, but this client never learns the new version.
      s.rows.set("Notebook", { name: "Notebook", raw: edited, version: 2 });
      shelf.setItem(localRoot("s"), edited);
      await wait();
      expect(shelf.failed()).toBe(false);
      expect(shelf.state()).toBe("Saved to database");
    } finally {
      s.restore();
    }
  });

  test("a revision that moved on elsewhere offers an explicit overwrite and is never silently replaced", async () => {
    const s = server([{ name: "Notebook", raw, version: 1 }]);
    try {
      const shelf = await new NotebookShelf({ url: "http://x" }, localRoot("s")).load();
      s.rows.set("Notebook", { name: "Notebook", raw: edited.replace('"t"', '"other"'), version: 2 });
      shelf.setItem(localRoot("s"), edited);
      await wait();
      expect(shelf.conflicted()).toBe(true);
      shelf.retry();
      await wait();
      expect(shelf.conflicted()).toBe(true);
      expect(s.rows.get("Notebook")!.raw).toContain("other");
      shelf.overwrite();
      await wait();
      expect(shelf.failed()).toBe(false);
      expect(s.rows.get("Notebook")!.raw).toBe(edited);
    } finally {
      s.restore();
    }
  });

  test("a browser notebook edited after it was migrated is migrated again as a conflict copy", async () => {
    const s = server([]);
    try {
      const key = localRoot("m");
      localStorage.setItem(key, raw);
      await new NotebookShelf({ url: "http://x" }, key).load();
      expect(s.rows.get("Notebook")?.raw).toBe(raw);
      // Edited in the browser while no endpoint was configured, then reconnected.
      localStorage.setItem(key, edited);
      s.rows.get("Notebook")!.raw = raw;
      s.rows.get("Notebook")!.version = 5;
      await new NotebookShelf({ url: "http://x" }, key).load();
      const copy = [...s.rows.values()].find((r) => r.name.startsWith("Notebook (browser"));
      expect(copy?.raw).toBe(edited);
      expect(localStorage.getItem(key)).toBe(edited);
      // Loading again with no further local change adds nothing.
      const count = s.rows.size;
      await new NotebookShelf({ url: "http://x" }, key).load();
      expect(s.rows.size).toBe(count);
    } finally {
      s.restore();
    }
  });
});

describe("Workspace", () => {
  test("switching the shelf at the same scope shows loading, then a fresh editor", async () => {
    const real = globalThis.fetch;
    const rowsFor: Record<string, unknown[]> = {
      "http://one": [{ name: "Notebook", raw: JSON.stringify({ ...emptyBook(), items: [{ id: "a", kind: "Note", text: "from one", x: 0, y: 0, w: 5, h: 5 }] }), version: 1 }],
      "http://two": [{ name: "Notebook", raw: JSON.stringify(emptyBook()), version: 1 }],
    };
    let release: (() => void) | undefined;
    globalThis.fetch = (async (url: string) => {
      if (url === "http://two") await new Promise<void>((r) => (release = r));
      return Response.json(rowsFor[url]);
    }) as unknown as typeof fetch;
    try {
      const v = render(<CompositionWorkspace scope="sw" endpoint={{ url: "http://one" }} />);
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(v.container.querySelectorAll("article").length).toBe(1);
      v.rerender(<CompositionWorkspace scope="sw" endpoint={{ url: "http://two" }} />);
      await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
      expect(v.getByRole("status").textContent).toContain("Opening notebooks");
      expect(v.container.querySelectorAll("article").length).toBe(0);
      await act(async () => { release?.(); await new Promise((r) => setTimeout(r, 20)); });
      expect(v.container.querySelectorAll("article").length).toBe(0);
      expect(v.container.querySelector(".cw-library")).toBeTruthy();
    } finally {
      globalThis.fetch = real;
    }
  });
});
