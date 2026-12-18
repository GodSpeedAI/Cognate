import { GlobalRegistrator } from "./setup-dom.ts";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import {
  createBrowserDirectoryFs,
  type BrowserDirectoryHandle,
  type BrowserFileHandle,
} from "../src/explorer-fs.ts";
import { makeResourceId, type ExplorerRoot } from "../src/explorer-model.ts";
import {
  ExplorerPane,
  FULL_LOCAL_CAPABILITIES,
  savePersistedExplorerState,
  type ExplorerEntry,
  type ExplorerFsPort,
} from "../src/explorer.ts";
import { createCommitGate, newDraft, retireSaved, SessionStore, typeInto } from "../src/explorer-session.ts";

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const flush = (ms = 20) => act(async () => { await sleep(ms); });

// ---------------------------------------------------------------------------------------------
// A fake volume. Handles for one node compare equal with isSameEntry, like a real file system.
// ---------------------------------------------------------------------------------------------
const err = (name: string) => Object.assign(new Error(name), { name });
type Node = { kind: "file"; data: Uint8Array } | { kind: "directory"; children: Map<string, Node> };
type Hooks = { createWritable?: (name: string) => Promise<void>; removeEntry?: (name: string) => Promise<void> };
function dirOf(node: Node & { kind: "directory" }, ci: boolean, hooks: Hooks = {}): BrowserDirectoryHandle {
  const find = (name: string) => {
    for (const k of node.children.keys()) if (ci ? k.toLowerCase() === name.toLowerCase() : k === name) return k;
    return undefined;
  };
  const fileOf = (key: string, n: Node & { kind: "file" }): BrowserFileHandle => ({
    kind: "file",
    name: key,
    getFile: async () => new File([n.data as BlobPart], key),
    createWritable: async () => {
      await hooks.createWritable?.(key);
      let buf: Uint8Array | undefined;
      return {
        write: async (d: string | Uint8Array | Blob) => {
          buf = typeof d === "string" ? new TextEncoder().encode(d) : d instanceof Blob ? new Uint8Array(await d.arrayBuffer()) : d;
        },
        close: async () => {
          if (buf) n.data = buf;
        },
        abort: async () => {},
      };
    },
  });
  const handle: BrowserDirectoryHandle & { node: Node } = {
    kind: "directory",
    name: "root",
    node,
    async isSameEntry(other) {
      return (other as unknown as { node: Node }).node === node;
    },
    async *entries() {
      for (const [k, n] of node.children)
        yield [k, n.kind === "file" ? fileOf(k, n) : dirOf(n, ci, hooks)] as [string, BrowserFileHandle | BrowserDirectoryHandle];
    },
    async getFileHandle(name, o) {
      const k = find(name);
      if (k !== undefined) {
        const n = node.children.get(k)!;
        if (n.kind !== "file") throw err("TypeMismatchError");
        return fileOf(k, n);
      }
      if (!o?.create) throw err("NotFoundError");
      const n: Node = { kind: "file", data: new Uint8Array() };
      node.children.set(name, n);
      return fileOf(name, n);
    },
    async getDirectoryHandle(name, o) {
      const k = find(name);
      if (k !== undefined) {
        const n = node.children.get(k)!;
        if (n.kind !== "directory") throw err("TypeMismatchError");
        return dirOf(n, ci, hooks);
      }
      if (!o?.create) throw err("NotFoundError");
      const n: Node = { kind: "directory", children: new Map() };
      node.children.set(name, n);
      return dirOf(n, ci, hooks);
    },
    async removeEntry(name) {
      await hooks.removeEntry?.(name);
      const k = find(name);
      if (k === undefined) throw err("NotFoundError");
      node.children.delete(k);
    },
  };
  return handle;
}
const file = (text: string | Uint8Array): Node => ({ kind: "file", data: typeof text === "string" ? new TextEncoder().encode(text) : text });
const folder = (c: Record<string, Node> = {}): Node & { kind: "directory" } => ({ kind: "directory", children: new Map(Object.entries(c)) });
const root: ExplorerRoot = { id: "r", name: "r", environmentId: "local", capabilities: FULL_LOCAL_CAPABILITIES };
const text = (n: Node | undefined) => (n?.kind === "file" ? new TextDecoder().decode(n.data) : undefined);

describe("mechanism B: adapter mutations have one owner", () => {
  test("0y: two creations of one name are serialized, and the loser never removes the winner's file", async () => {
    const top = folder();
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    let first = true;
    const fs = createBrowserDirectoryFs(() => dirOf(top, true, { createWritable: async () => { if (first) { first = false; await slow; } } }));
    const a = fs.createFile!(root, "n.txt", "winner");
    const b = fs.createFile!(root, "N.TXT", "loser");
    await sleep(10);
    release();
    await a;
    await expect(b).rejects.toThrow("already exists");
    expect(text(top.children.get("n.txt"))).toBe("winner");
    expect([...top.children.keys()]).toEqual(["n.txt"]);
  });

  test("0y: a copied folder tree is never removed when the copy fails; the partial result is reported", async () => {
    const top = folder({ src: folder({ a: file("1"), b: file("2") }) });
    let writes = 0;
    const fs = createBrowserDirectoryFs(() => dirOf(top, false, { createWritable: async () => { if (++writes === 2) throw new Error("disk full"); } }));
    await expect(fs.copy!(root, "src", "dst")).rejects.toThrow(/Copy stopped; dst may be incomplete/);
    expect(top.children.has("dst")).toBe(true);
    expect((top.children.get("src") as Node & { kind: "directory" }).children.size).toBe(2);
  });

  test("07: a failed create keeps the write error when cleanup works, and says the file may remain when it does not", async () => {
    const top = folder();
    const fs = createBrowserDirectoryFs(() => dirOf(top, false, { createWritable: async () => { throw new Error("disk full"); } }));
    await expect(fs.createFile!(root, "a.txt", "x")).rejects.toThrow("disk full");
    expect(top.children.size).toBe(0);
    const stuck = folder();
    const fs2 = createBrowserDirectoryFs(() => dirOf(stuck, false, {
      createWritable: async () => { throw new Error("disk full"); },
      removeEntry: async () => { throw new Error("busy"); },
    }));
    await expect(fs2.createFile!(root, "b.txt", "x")).rejects.toThrow(/disk full.*may remain/);
    expect(stuck.children.has("b.txt")).toBe(true);
  });

  test("1B: a file with a bare CR is refused before the writable is opened; LF and CRLF files stay writable", async () => {
    let opened = 0;
    const top = folder({ "cr.txt": file("a\rb"), "lf.txt": file("a\nb\n"), "crlf.txt": file("a\r\nb\r\n") });
    const fs = createBrowserDirectoryFs(() => dirOf(top, false, { createWritable: async () => void opened++ }));
    const cr = await fs.read(root, "cr.txt");
    await expect(fs.write!(root, "cr.txt", "a\nb!", cr.version)).rejects.toThrow("line endings");
    expect(opened).toBe(0);
    expect(text(top.children.get("cr.txt"))).toBe("a\rb");
    for (const name of ["lf.txt", "crlf.txt"]) {
      const v = await fs.read(root, name);
      await fs.write!(root, name, "a\nb!\n", v.version);
    }
    expect(text(top.children.get("lf.txt"))).toBe("a\nb!\n");
    expect(text(top.children.get("crlf.txt"))).toBe("a\r\nb!\r\n");
  });

  test("1E: copying a folder into itself is refused by handle on a case-insensitive volume; distinct folders stay valid", async () => {
    const top = folder({ Src: folder({ a: file("1"), child: folder() }), other: folder() });
    const fs = createBrowserDirectoryFs(() => dirOf(top, true));
    await expect(fs.copy!(root, "Src", "src/child/copy")).rejects.toThrow("Invalid copy destination");
    await expect(fs.copy!(root, "Src", "src/child")).rejects.toThrow();
    const child = (top.children.get("Src") as Node & { kind: "directory" }).children.get("child") as Node & { kind: "directory" };
    expect(child.children.size).toBe(0);
    await fs.copy!(root, "Src", "other/Src2");
    const other = top.children.get("other") as Node & { kind: "directory" };
    expect(text((other.children.get("Src2") as Node & { kind: "directory" }).children.get("a"))).toBe("1");
  });
});

describe("mechanism A: pane state has one owner", () => {
  test("1i: a draft is one value; reverting removes its baseline and the next edit captures the displayed version", () => {
    const d1 = newDraft("typed", "v1");
    const typed = typeInto(d1, "typed more", "v2");
    expect(typed.rev).toBe(d1.rev);
    expect(typed.base).toBe("v1");
    // Revert deletes the entry. Nothing else remembers v1.
    const afterRevert: Record<string, typeof d1> = {};
    const d2 = typeInto(afterRevert["f"], "again", "v2");
    expect(d2.base).toBe("v2");
    expect(d2.rev).toBeGreaterThan(d1.rev);
  });

  test("1p: a save retires exactly the edit session it saved, never a newer draft", () => {
    const saved = newDraft("one", "v1");
    const newer = newDraft("two", "v2");
    expect(retireSaved({ f: newer }, "f", saved, "v3")).toEqual({ f: newer });
    expect(retireSaved({ f: saved }, "f", saved, "v3")).toEqual({});
    // Typed while the save was in flight: kept, and based on the saved version from now on.
    const typedMore = typeInto(saved, "one!", "v9");
    expect(retireSaved({ f: typedMore }, "f", saved, "v3")).toEqual({ f: { ...typedMore, base: "v3" } });
  });

  test("1p/1I: parked sessions keep drafts per scope and device tabs with their handles; a late save finds its draft wherever it is", () => {
    const store = new SessionStore();
    const handle = dirOf(folder(), false);
    const tab = { id: "device::m::a.txt", environmentId: "device", rootId: "m", rootName: "m", path: "a.txt", name: "a.txt", data: { size: 1, text: "old", binary: false, truncated: false, version: "v1" } };
    const dev: ExplorerRoot = { id: "m", name: "m", environmentId: "device", capabilities: FULL_LOCAL_CAPABILITIES };
    const A = newDraft("draft A", "v1");
    store.park("A", { drafts: { [tab.id]: A }, tabs: [tab], roots: [dev], handles: new Map([["m", handle]]) });
    // Scope B has its own draft for the same resource id.
    const B = newDraft("draft B", "v7");
    store.park("B", { drafts: { [tab.id]: B }, tabs: [{ ...tab, environmentId: "local" }], roots: [], handles: new Map() });
    // A's save lands while B is shown: B's draft and baseline are untouched, A's is retired in its own session.
    store.retireParked("A", tab.id, A, "v2", "draft A");
    expect(store.get("B").drafts[tab.id]).toBe(B);
    expect(store.get("A").drafts[tab.id]).toBeUndefined();
    const back = store.enter("A", new Set());
    expect(back.device).toHaveLength(1);
    expect(back.device[0]!.handle).toBe(handle);
    expect(back.device[0]!.tab.data?.text).toBe("draft A");
    expect(back.drafts).toEqual({});
    // Coming back to B restores B's draft with its own baseline.
    expect(store.enter("B", new Set([tab.id])).drafts[tab.id]).toBe(B);
  });

  test("1I: a dirty device tab is restored with its handle after switching scope and back", () => {
    const store = new SessionStore();
    const handle = dirOf(folder(), false);
    const tab = { id: "device::m::a.txt", environmentId: "device", rootId: "m", rootName: "m", path: "a.txt", name: "a.txt", data: { size: 1, text: "old", binary: false, truncated: false, version: "v1" } };
    const dev: ExplorerRoot = { id: "m", name: "m", environmentId: "device", capabilities: FULL_LOCAL_CAPABILITIES };
    const d = newDraft("edited", "v1");
    store.park("A", { drafts: { [tab.id]: d }, tabs: [tab], roots: [dev], handles: new Map([["m", handle]]) });
    store.park("B", { drafts: {}, tabs: [], roots: [], handles: new Map() });
    const back = store.enter("A", new Set());
    expect(back.device.map((e) => e.handle)).toEqual([handle]);
    expect(back.drafts[tab.id]).toBe(d);
    // A clean tab is not kept.
    store.park("A", { drafts: {}, tabs: [tab], roots: [dev], handles: new Map([["m", handle]]) });
    expect(store.enter("A", new Set()).device).toEqual([]);
  });

  test("1M/1e: the commit gate drops results from another scope or an earlier epoch, including errors", () => {
    const gate = createCommitGate("A");
    const t = gate.ticket();
    const log: string[] = [];
    expect(gate.commit(t, () => log.push("same"))).toBe(true);
    gate.enter("B");
    expect(gate.commit(t, () => log.push("late A error"))).toBe(false);
    gate.enter("A");
    // Back in A, but a new epoch: an A result from before still does not apply.
    expect(gate.commit(t, () => log.push("A after A-B-A"))).toBe(false);
    expect(gate.commit(gate.ticket(), () => log.push("fresh"))).toBe(true);
    expect(log).toEqual(["same", "fresh"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Pane level behaviour
// ---------------------------------------------------------------------------------------------
const writable: ExplorerRoot = {
  id: "w",
  name: "w",
  environmentId: "local",
  capabilities: { ...FULL_LOCAL_CAPABILITIES, rename: true, move: true },
};
type PaneFs = ExplorerFsPort & {
  files: Record<string, string>;
  lists: number;
  writes: { rel: string; content: string; expected: string | undefined }[];
  readGate?: (() => Promise<void>) | undefined;
  listGate?: Promise<void> | undefined;
  createError?: Error | undefined;
};
function paneFs(files: Record<string, string>): PaneFs {
  const version = (rel: string) => "v:" + files[rel];
  const fs: PaneFs = {
    files,
    lists: 0,
    writes: [],
    async list(_r, rel) {
      fs.lists++;
      if (fs.listGate) await fs.listGate;
      const out: ExplorerEntry[] = [];
      for (const p of Object.keys(files)) if ((p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "") === rel) out.push({ name: p.split("/").pop()!, path: p, kind: "file" });
      return { entries: out };
    },
    async read(_r, rel) {
      await fs.readGate?.();
      const t = files[rel];
      if (t === undefined) throw new Error("no such file");
      return { size: t.length, text: t, binary: false, truncated: false, version: version(rel) };
    },
    async createFile(_r, rel) {
      if (fs.createError) throw fs.createError;
      files[rel] = "";
    },
    async rename(_r, from, to) {
      files[to] = files[from]!;
      delete files[from];
    },
    async write(_r, rel, content, expected) {
      fs.writes.push({ rel, content, expected });
      files[rel] = content;
      return { version: version(rel) };
    },
  };
  return fs;
}
const tabOf = (path: string) => ({ id: makeResourceId("local", "w", path), environmentId: "local", rootId: "w", rootName: "w", path, name: path });
const persisted = (scope: string, paths: string[], active: string | null = null) =>
  savePersistedExplorerState("godspeed.explorer.v1:" + scope, {
    expanded: [], openTabs: paths.map(tabOf), activeTabId: active ? tabOf(active).id : null,
    selectedId: null, filter: "", showHidden: true, compactFolders: true, scrollTop: 0,
  });
const click = (el: Element) => act(async () => { fireEvent.click(el); await sleep(15); });
// happy-dom does not deliver textarea input to React's onChange, but the editor's Tab handler reports a
// change itself: pressing Tab at the start of the text inserts two spaces.
const typeText = (ui: ReturnType<typeof render>) =>
  act(async () => {
    const area = ui.container.querySelector("textarea")! as HTMLTextAreaElement;
    area.selectionStart = area.selectionEnd = 0;
    fireEvent.keyDown(area, { key: "Tab" });
    await sleep(10);
  });
const tabNames = (ui: ReturnType<typeof render>) => ui.getAllByRole("tab").map((t) => t.textContent ?? "");
async function submitName(ui: ReturnType<typeof render>, label: string, value: string) {
  const input = ui.getByLabelText(label) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    fireEvent.input(input);
    fireEvent.submit(input.closest("form")!);
    await sleep(30);
  });
}

describe("mechanism A: pane level", () => {
  test("1M: a late refresh error from the previous scope neither marks the new scope's tab deleted nor shows its error", async () => {
    const fs = paneFs({ "n.txt": "text" });
    persisted("A", ["n.txt"]);
    persisted("B", ["n.txt"]);
    const ui = render(<ExplorerPane roots={[writable]} fs={fs} active persistenceKey="A" />);
    await flush();
    let fail!: () => void;
    const held = new Promise<void>((_, reject) => (fail = () => reject(new Error("no such file"))));
    fs.readGate = () => held;
    await click(ui.getByLabelText(/Refresh Explorer/i));
    ui.rerender(<ExplorerPane roots={[writable]} fs={fs} active persistenceKey="B" />);
    fs.readGate = undefined;
    await flush();
    await act(async () => { fail(); await sleep(20); });
    expect(ui.container.textContent).not.toContain("Could not refresh");
    expect(ui.container.querySelector(".gxp-tab-deleted")).toBeNull();
  });

  test("1e: a rename that finishes in A and waits on its listing cannot remap B's tabs after a switch", async () => {
    const fs = paneFs({ "a.txt": "A" });
    persisted("A", ["a.txt"]);
    persisted("B", ["a.txt"]);
    const ui = render(<ExplorerPane roots={[writable]} fs={fs} active persistenceKey="A" />);
    await flush();
    await act(async () => { fireEvent.contextMenu(ui.getByTitle("a.txt")); await sleep(10); });
    await click(ui.getByRole("menuitem", { name: /^Rename/ }));
    let open!: () => void;
    fs.listGate = new Promise<void>((r) => (open = r));
    await submitName(ui, "Rename resource", "c.txt");
    expect(fs.files["c.txt"]).toBe("A");
    ui.rerender(<ExplorerPane roots={[writable]} fs={fs} active persistenceKey="B" />);
    await act(async () => { open(); await sleep(30); });
    // B restored a.txt from its own persisted state; A's rename must not have rewritten it.
    expect(tabNames(ui).some((t) => t.includes("a.txt"))).toBe(true);
    expect(tabNames(ui).some((t) => t.includes("c.txt"))).toBe(false);
  });

  test("1i: Save sends the version the edit started from", async () => {
    const fs = paneFs({ "n.txt": "one" });
    persisted("A", ["n.txt"], "n.txt");
    const ui = render(<ExplorerPane roots={[writable]} fs={fs} active persistenceKey="A" />);
    await flush();
    await click(ui.getByRole("button", { name: "Edit" }));
    await typeText(ui);
    await click(ui.getByRole("button", { name: "Save" }));
    expect(fs.writes).toEqual([{ rel: "n.txt", content: "  one", expected: "v:one" }]);
    // Revert after a new edit discards the baseline too: the next edit starts from what is on screen.
    await click(ui.getByRole("button", { name: "Edit" }));
    await typeText(ui);
    await click(ui.getByRole("button", { name: "Revert" }));
    fs.files["n.txt"] = "two";
    await click(ui.getByRole("button", { name: "Edit" }));
    await typeText(ui);
    await click(ui.getByRole("button", { name: "Save" }));
    expect(fs.writes.at(-1)!.expected).toBe("v:  one");
  });
});

describe("mechanism B: pane level", () => {
  test("07: a failed New File refreshes its parent so a leftover is visible", async () => {
    const fs = paneFs({});
    fs.createError = new Error("disk full. The incomplete file may remain");
    const ui = render(<ExplorerPane roots={[writable]} fs={fs} active />);
    await flush();
    const before = fs.lists;
    await act(async () => { fireEvent.contextMenu(ui.getByTitle("w")); await sleep(10); });
    await click(ui.getByRole("menuitem", { name: /^New File/ }));
    await submitName(ui, "New file name", "a.txt");
    expect(fs.lists).toBeGreaterThan(before + 0);
    expect(ui.container.textContent).toContain("may remain");
  });

  test("1W: renaming onto a retained deleted tab retires it so ids stay unique; a dirty destination is refused", async () => {
    const fs = paneFs({ "a.txt": "A", "b.txt": "B" });
    persisted("A", ["a.txt", "b.txt"]);
    const ui = render(<ExplorerPane roots={[writable]} fs={fs} active persistenceKey="A" />);
    await flush();
    // b.txt disappears from disk while its tab stays open (retained as deleted).
    delete fs.files["b.txt"];
    await click(ui.getByLabelText(/Refresh Explorer/i));
    await act(async () => { fireEvent.contextMenu(ui.getByTitle("a.txt")); await sleep(10); });
    await click(ui.getByRole("menuitem", { name: /^Rename/ }));
    await submitName(ui, "Rename resource", "b.txt");
    const tabs = tabNames(ui);
    expect(tabs.filter((t) => t.includes("b.txt"))).toHaveLength(1);
    expect(tabs.some((t) => t.includes("a.txt"))).toBe(false);
  });

  test("1W: a destination tab with an unsaved draft is never replaced", async () => {
    const fs = paneFs({ "a.txt": "A", "b.txt": "B" });
    persisted("A", ["b.txt", "a.txt"], "b.txt");
    const ui = render(<ExplorerPane roots={[writable]} fs={fs} active persistenceKey="A" />);
    await flush();
    await click(ui.getByRole("button", { name: "Edit" }));
    await typeText(ui);
    await click(ui.getByRole("tab", { name: "Explorer" }));
    // Delete nothing: rename onto the open, dirty b.txt (the provider here would overwrite it).
    await act(async () => { fireEvent.contextMenu(ui.getByTitle("a.txt")); await sleep(10); });
    await click(ui.getByRole("menuitem", { name: /^Rename/ }));
    await submitName(ui, "Rename resource", "b.txt");
    expect(fs.files["a.txt"]).toBe("A");
    expect(ui.container.textContent).toContain("Save or revert b.txt first");
  });

  test("1Q: Copy Path on a root row copies the root path unchanged", async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void written.push(t) } });
    for (const rootPath of ["/", "C:\\"]) {
      const fs = paneFs({ "f.txt": "x" });
      const ui = render(<ExplorerPane roots={[{ ...writable, rootPath }]} fs={fs} active />);
      await flush();
      await act(async () => { fireEvent.contextMenu(ui.getByTitle(rootPath)); await sleep(10); });
      await click(ui.getByRole("menuitem", { name: /Copy Path/ }));
      ui.unmount();
    }
    expect(written).toEqual(["/", "C:\\"]);
  });
});
