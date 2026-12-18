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
import { createWorkspaceModel, reduce, tabsOf, WorkspaceStore, type WorkspaceModel } from "../src/explorer-workspace-model.ts";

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
  const fileOf = (key: string, n: Node & { kind: "file" }): BrowserFileHandle & { node: Node } => ({
    kind: "file",
    name: key,
    node: n,
    isSameEntry: async (other: BrowserFileHandle) => (other as unknown as { node: Node }).node === n,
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

  test("4Z0y: a failed create never removes an entry another writer put at the name; it reports that the file may remain", async () => {
    const top = folder();
    const fs = createBrowserDirectoryFs(() => dirOf(top, false, {
      createWritable: async () => {
        top.children.set("n.txt", file("another writer's file"));
        throw new Error("disk full");
      },
    }));
    await expect(fs.createFile!(root, "n.txt", "x")).rejects.toThrow(/disk full.*may remain/);
    expect(text(top.children.get("n.txt"))).toBe("another writer's file");
  });

  test("9D-3: rollback uses the parent handle captured at create time, so a lost parent lookup keeps the write error", async () => {
    const top = folder({ sub: folder() });
    const fs = createBrowserDirectoryFs(() => dirOf(top, false, {
      createWritable: async () => {
        // From here on the parent can no longer be looked up by path.
        top.children.delete("sub");
        throw new Error("disk full");
      },
    }));
    await expect(fs.createFile!(root, "sub/n.txt", "x")).rejects.toThrow("disk full");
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

describe("mechanism A: pane state has one owner (the workspace model)", () => {
  const ENV = "local";
  const base = (p: string, env = ENV, root = "r") => ({ id: `${env}::${root}::${p}`, environmentId: env, rootId: root, rootName: root, path: p, name: p });
  const content = (text: string, version: string) => ({ size: text.length, text, binary: false, truncated: false, version });
  /** A scope with one loaded tab. */
  function loaded(scope: string, p: string, text: string, version: string, env = ENV, root = "r"): WorkspaceModel {
    let m = reduce(createWorkspaceModel(scope), { t: "Open", scope, tab: base(p, env, root), reload: true, limit: 24 });
    m = reduce(m, { t: "ReadStarted", scope, id: base(p, env, root).id });
    return reduce(m, { t: "ReadDone", scope, id: base(p, env, root).id, token: m.clock, data: content(text, version) });
  }

  test("1i: a draft is one value; reverting removes its baseline and the next edit captures the displayed version", () => {
    const id = base("f").id;
    let m = loaded("A", "f", "orig", "v1");
    m = reduce(m, { t: "Edit", scope: "A", id, text: "typed" });
    const d1 = tabsOf(m, "A")[0]!.draft!;
    m = reduce(m, { t: "Edit", scope: "A", id, text: "typed more" });
    expect(tabsOf(m, "A")[0]!.draft).toEqual({ ...d1, text: "typed more" });
    m = reduce(m, { t: "Revert", scope: "A", id });
    expect(tabsOf(m, "A")[0]!.draft).toBeUndefined();
    m = reduce(m, { t: "Edit", scope: "A", id, text: "again" });
    expect(tabsOf(m, "A")[0]!.draft!.rev).toBeGreaterThan(d1.rev);
    expect(tabsOf(m, "A")[0]!.draft!.base).toBe("v1");
  });

  test("1p: a save retires exactly the edit session it saved, never a newer draft", () => {
    const id = base("f").id;
    let m = loaded("A", "f", "orig", "v1");
    m = reduce(m, { t: "Edit", scope: "A", id, text: "one" });
    m = reduce(m, { t: "SaveStarted", scope: "A", id });
    const rev = tabsOf(m, "A")[0]!.saving!.rev;
    // Typed while the save was in flight: kept, and based on the saved version from now on.
    m = reduce(m, { t: "Edit", scope: "A", id, text: "one!" });
    m = reduce(m, { t: "SaveDone", scope: "A", id, rev, version: "v3" });
    expect(tabsOf(m, "A")[0]).toMatchObject({ draft: { text: "one!", base: "v3" }, data: { text: "one", version: "v3" } });
    // A save of an older session finds nothing to retire.
    const stale = reduce(m, { t: "SaveDone", scope: "A", id, rev: rev + 99, version: "v9" });
    expect(stale).toBe(m);
  });

  test("1p/1I: scopes keep their own drafts and mounted-folder tabs; a late save lands in its own scope only", () => {
    const dev = base("a.txt", "device", "m");
    let m = loaded("A", "a.txt", "old", "v1", "device", "m");
    m = reduce(m, { t: "Edit", scope: "A", id: dev.id, text: "draft A" });
    m = reduce(m, { t: "SaveStarted", scope: "A", id: dev.id });
    const rev = tabsOf(m, "A")[0]!.saving!.rev;
    m = reduce(m, { t: "SwitchScope", to: "B", initial: [base("a.txt")] });
    m = reduce(m, { t: "ReadStarted", scope: "B", id: base("a.txt").id });
    m = reduce(m, { t: "ReadDone", scope: "B", id: base("a.txt").id, token: m.clock, data: content("b text", "v7") });
    m = reduce(m, { t: "Edit", scope: "B", id: base("a.txt").id, text: "draft B" });
    const b = m.scopes.get("B");
    m = reduce(m, { t: "SaveDone", scope: "A", id: dev.id, rev, version: "v2" });
    expect(m.scopes.get("B")).toBe(b);
    expect(tabsOf(m, "A")[0]).toMatchObject({ draft: undefined, data: { text: "draft A", version: "v2" } });
    expect(tabsOf(m, "B")[0]!.draft).toMatchObject({ text: "draft B", base: "v7" });
  });

  test("1I: a dirty device tab is restored with its draft after switching scope and back", () => {
    const dev = base("a.txt", "device", "m");
    let m = loaded("A", "a.txt", "old", "v1", "device", "m");
    m = reduce(m, { t: "Edit", scope: "A", id: dev.id, text: "edited" });
    m = reduce(reduce(m, { t: "SwitchScope", to: "B" }), { t: "SwitchScope", to: "A" });
    expect(tabsOf(m, "A")[0]).toMatchObject({ id: dev.id, draft: { text: "edited", base: "v1" } });
  });

  test("1M/1e: results addressed to a scope never reach another scope, whichever is shown, including errors", () => {
    const store = new WorkspaceStore("A", [base("f")]);
    const token = store.begin({ t: "RefreshStarted", scope: "A", id: base("f").id });
    store.dispatch({ t: "SwitchScope", to: "B", initial: [base("f")] });
    const b = store.getSnapshot().scopes.get("B");
    store.dispatch({ t: "ReadFailed", scope: "A", id: base("f").id, token: token!, message: "ENOENT: no such file" });
    expect(store.getSnapshot().scopes.get("B")).toBe(b);
    // The ticket of a visit is not valid after leaving and coming back.
    store.dispatch({ t: "SwitchScope", to: "A" });
    const t = store.ticket();
    store.dispatch({ t: "SwitchScope", to: "B" });
    store.dispatch({ t: "SwitchScope", to: "A" });
    expect(store.current(t)).toBe(false);
    expect(store.commit(store.ticket(), () => {})).toBe(true);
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
  /** A failed create still leaves its file behind, as a provider that cannot clean up would. */
  leaveFileOnError?: boolean | undefined;
  listed: { rel: string; names: string[] }[];
};
function paneFs(files: Record<string, string>): PaneFs {
  const version = (rel: string) => "v:" + files[rel];
  const fs: PaneFs = {
    files,
    lists: 0,
    listed: [],
    writes: [],
    async list(_r, rel) {
      fs.lists++;
      if (fs.listGate) await fs.listGate;
      const out: ExplorerEntry[] = [];
      for (const p of Object.keys(files)) if ((p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "") === rel) out.push({ name: p.split("/").pop()!, path: p, kind: "file" });
      // Folders that hold files below this level, so nested fixtures have a row to open.
      const prefix = rel ? rel + "/" : "";
      const seen = new Set<string>();
      for (const p of Object.keys(files)) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        const dir = rest.split("/")[0]!;
        if (rest.includes("/") && !seen.has(dir)) {
          seen.add(dir);
          out.push({ name: dir, path: prefix + dir, kind: "directory" });
        }
      }
      fs.listed.push({ rel, names: out.map((e) => e.name) });
      return { entries: out };
    },
    async read(_r, rel) {
      await fs.readGate?.();
      const t = files[rel];
      if (t === undefined) throw new Error("no such file");
      return { size: t.length, text: t, binary: false, truncated: false, version: version(rel) };
    },
    async createFile(_r, rel) {
      if (fs.createError) {
        if (fs.leaveFileOnError) files[rel] = "";
        throw fs.createError;
      }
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
    area.focus();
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

  test("a failed save is stated once: on its document when shown, by name on the pane when another tab is", async () => {
    const failing = async (shown: boolean) => {
      const fs = paneFs({ "n.txt": "one", "o.txt": "other" });
      let fail!: () => void;
      fs.write = () => new Promise((_, reject) => { fail = () => reject(new Error("File changed on disk.")); });
      persisted("S", ["n.txt", "o.txt"], "n.txt");
      const ui = render(<ExplorerPane roots={[writable]} fs={fs} active persistenceKey="S" />);
      await flush();
      await click(ui.getByRole("button", { name: "Edit" }));
      await typeText(ui);
      await click(ui.getByRole("button", { name: "Save" }));
      if (!shown) await click(ui.getByRole("tab", { name: /o\.txt/ }));
      await act(async () => { fail(); await sleep(15); });
      const alerts = ui.getAllByRole("alert").map((a) => a.textContent);
      ui.unmount();
      localStorage.clear();
      return alerts;
    };
    expect(await failing(true)).toEqual(["Save failed: File changed on disk."]);
    expect(await failing(false)).toEqual([expect.stringContaining("Could not save n.txt: File changed on disk.")]);
  });
});

describe("mechanism B: pane level", () => {
  test("07/9D_b: a failed New File in a nested folder lists that folder again, and the leftover file appears under it", async () => {
    const fs = paneFs({ "sub/x.txt": "1", "top.txt": "2" });
    fs.createError = new Error("disk full. The incomplete file may remain");
    fs.leaveFileOnError = true;
    const ui = render(<ExplorerPane roots={[writable]} fs={fs} active />);
    await flush();
    await act(async () => { fireEvent.contextMenu(ui.getByTitle("sub")); await sleep(10); });
    await click(ui.getByRole("menuitem", { name: /^New File/ }));
    fs.listed.length = 0;
    await submitName(ui, "New file name", "left.txt");
    // The affected folder is listed again (not just the root), and the leftover is in that listing and on screen.
    expect(fs.listed.some((l) => l.rel === "sub" && l.names.includes("left.txt"))).toBe(true);
    expect(fs.listed.every((l) => l.rel !== "" || !l.names.includes("left.txt"))).toBe(true);
    expect(ui.container.textContent).toContain("may remain");
    expect(ui.getAllByTitle(/left\.txt/).length).toBeGreaterThan(0);
  });

  test("9D_J: New File at the tab limit says the file was created but could not be opened", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 24; i++) files[`f${i}.txt`] = String(i);
    const fs = paneFs(files);
    persisted("A", Object.keys(files));
    const ui = render(<ExplorerPane roots={[writable]} fs={fs} active persistenceKey="A" />);
    await flush();
    await act(async () => { fireEvent.contextMenu(ui.getByTitle("w")); await sleep(10); });
    await click(ui.getByRole("menuitem", { name: /^New File/ }));
    await submitName(ui, "New file name", "extra.txt");
    expect(fs.files["extra.txt"]).toBe("");
    expect(ui.container.textContent).toMatch(/Created extra\.txt, but it could not be opened/);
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

describe("r7: a delete removes only what was confirmed", () => {
  const deleting = (files: Record<string, string>) => {
    const fs = paneFs(files) as PaneFs & { deletes: { rel: string; expected: string | undefined }[] };
    fs.deletes = [];
    fs.delete = async (_r, rel, _kind, expected) => {
      fs.deletes.push({ rel, expected });
      delete files[rel];
    };
    return fs;
  };
  const askToDelete = async (ui: ReturnType<typeof render>, name: string) => {
    await act(async () => { fireEvent.contextMenu(ui.getByTitle(name)); await sleep(10); });
    await click(ui.getByRole("menuitem", { name: /^Delete/ }));
  };

  test("unsaved work in another scope on the same root protects the file", async () => {
    const fs = deleting({ "n.txt": "one" });
    persisted("B", ["n.txt"], "n.txt");
    persisted("A", []);
    const ui = render(<ExplorerPane roots={[writable]} fs={fs} active persistenceKey="B" />);
    await flush(80);
    await click(ui.getByRole("button", { name: "Edit" }));
    await flush(40);
    await typeText(ui);
    await flush(40);
    expect((ui.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false); // B holds a draft
    ui.rerender(<ExplorerPane roots={[writable]} fs={fs} active persistenceKey="A" />);
    await flush();
    await askToDelete(ui, "n.txt");
    await click(ui.getByRole("button", { name: "Delete" }));
    expect(fs.deletes).toEqual([]);
    expect(fs.files["n.txt"]).toBe("one");
    expect(ui.getByRole("alert").textContent).toContain("Save or revert");
  });

  test("the delete carries the revision read when the question was asked, and waits for it", async () => {
    const fs = deleting({ "n.txt": "one" });
    persisted("A", []);
    const ui = render(<ExplorerPane roots={[writable]} fs={fs} active persistenceKey="A" />);
    await flush();
    let open!: () => void;
    const held = new Promise<void>((r) => (open = r));
    fs.readGate = () => held;
    await askToDelete(ui, "n.txt");
    expect((ui.getByRole("button", { name: "Delete" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { open(); await sleep(15); });
    fs.readGate = undefined;
    await click(ui.getByRole("button", { name: "Delete" }));
    expect(fs.deletes).toEqual([{ rel: "n.txt", expected: "v:one" }]);
  });

  test("a file whose revision cannot be read is not deleted from the question", async () => {
    const fs = deleting({ "n.txt": "one" });
    persisted("A", []);
    const ui = render(<ExplorerPane roots={[writable]} fs={fs} active persistenceKey="A" />);
    await flush();
    fs.readGate = () => Promise.reject(new Error("unreadable"));
    await askToDelete(ui, "n.txt");
    await flush();
    const btn = ui.getByRole("button", { name: "Delete" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(ui.getByRole("alertdialog", { name: "Confirm delete" }).textContent).toContain("could not be read");
    await click(btn);
    expect(fs.deletes).toEqual([]);
  });

  test("the device adapter refuses a file replaced since it was confirmed, and needs the revision", async () => {
    const top = folder({ "n.txt": file("one") });
    const fs = createBrowserDirectoryFs(() => dirOf(top, false));
    const { version } = await fs.read(root, "n.txt");
    top.children.set("n.txt", file("two")); // another editor replaced it while the question was open
    await expect(fs.delete!(root, "n.txt", "file", version)).rejects.toThrow("changed since you confirmed");
    expect(text(top.children.get("n.txt"))).toBe("two");
    await expect(fs.delete!(root, "n.txt", "file")).rejects.toThrow("needs the revision");
    expect(top.children.has("n.txt")).toBe(true);
    await fs.delete!(root, "n.txt", "file", (await fs.read(root, "n.txt")).version);
    expect(top.children.has("n.txt")).toBe(false);
  });

  test("r8: the revision covers the whole file, not only the preview", async () => {
    const big = new Uint8Array(524290).fill(97);
    const top = folder({ "big.txt": file(big) });
    const fs = createBrowserDirectoryFs(() => dirOf(top, false));
    const { version } = await fs.read(root, "big.txt");
    const changed = big.slice();
    changed[changed.length - 1] = 98; // only the last byte, past the preview limit
    top.children.set("big.txt", file(changed));
    await expect(fs.delete!(root, "big.txt", "file", version)).rejects.toThrow("changed since you confirmed");
    expect(top.children.has("big.txt")).toBe(true);
  });

  test("r8: a file that is not UTF-8 reads as binary with a revision, so it can still be deleted", async () => {
    const top = folder({ "raw.bin": file(new Uint8Array([0x41, 0xff, 0x42])) });
    const fs = createBrowserDirectoryFs(() => dirOf(top, false));
    const got = await fs.read(root, "raw.bin");
    expect(got.binary).toBe(true);
    expect(got.version).toBeTruthy();
    await fs.delete!(root, "raw.bin", "file", got.version);
    expect(top.children.has("raw.bin")).toBe(false);
  });

  test("r9: a device file over 64 MiB, whose revision cannot cover every byte, is refused", async () => {
    const top = folder({ "huge.bin": file(new Uint8Array(64 * 1024 * 1024 + 1)) });
    const fs = createBrowserDirectoryFs(() => dirOf(top, false));
    const { version } = await fs.read(root, "huge.bin");
    await expect(fs.delete!(root, "huge.bin", "file", version)).rejects.toThrow("larger than 64 MiB");
    expect(top.children.has("huge.bin")).toBe(true);
  });

  test("r9: a refresh whose Git status no longer lists a file clears its old status", async () => {
    const fs = deleting({ "a.txt": "one" });
    let status: Record<string, "M"> = { "a.txt": "M" };
    fs.gitStatus = async () => status;
    const gitRoot: ExplorerRoot = { ...writable, capabilities: { ...writable.capabilities, gitStatus: true } };
    persisted("A", []);
    const ui = render(<ExplorerPane roots={[gitRoot]} fs={fs} active persistenceKey="A" />);
    await flush(40);
    expect(ui.container.querySelector(".gxp-git-m")).not.toBeNull();
    status = {};
    await click(ui.getByLabelText(/Refresh Explorer/i));
    await flush(40);
    expect(ui.container.querySelector(".gxp-git-m")).toBeNull();
  });
});
