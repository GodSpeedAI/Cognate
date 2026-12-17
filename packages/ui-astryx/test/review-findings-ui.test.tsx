import { GlobalRegistrator } from "./setup-dom.ts";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import {
  ExplorerPane,
  FULL_LOCAL_CAPABILITIES,
  makeResourceId,
  savePersistedExplorerState,
  type ExplorerEntry,
  type ExplorerFsPort,
  type ExplorerRoot,
} from "../src/explorer.ts";
import { CompositionWorkspace } from "../src/Workspace.tsx";
import { connect, emptyBook, type Book } from "../src/composition.ts";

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const flush = (ms = 20) => act(async () => { await sleep(ms); });
const writable: ExplorerRoot = {
  id: "w",
  name: "w",
  environmentId: "local",
  capabilities: { ...FULL_LOCAL_CAPABILITIES, rename: true, move: true },
};

function simpleFs(files: Record<string, string>, dirs: Record<string, string[]> = {}) {
  const fs: ExplorerFsPort & { reads: ((v: string) => void)[]; hold: boolean; renameGate?: Promise<void> } = {
    reads: [],
    hold: false,
    async list(_r, rel) {
      const out: ExplorerEntry[] = [];
      for (const d of dirs[rel] ?? []) out.push({ name: d.split("/").pop()!, path: d, kind: "directory" });
      for (const p of Object.keys(files)) {
        const parent = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
        if (parent === rel) out.push({ name: p.split("/").pop()!, path: p, kind: "file" });
      }
      return { entries: out };
    },
    async read(_r, rel) {
      if (fs.hold) {
        const text = await new Promise<string>((resolve) => fs.reads.push(resolve));
        return { size: text.length, text, binary: false, truncated: false, version: text };
      }
      const text = files[rel];
      if (text === undefined) throw new Error("no such file");
      return { size: text.length, text, binary: false, truncated: false, version: text };
    },
    async rename(_r, from, to) {
      await fs.renameGate;
      files[to] = files[from]!;
      delete files[from];
    },
    async write(_r, rel, content) {
      files[rel] = content;
      return { version: content };
    },
  };
  return fs;
}

describe("ExplorerPane review findings", () => {
  test("a read that started in the previous scope cannot replace the new scope's document", async () => {
    const fs = simpleFs({});
    fs.hold = true;
    const tab = { id: makeResourceId("local", "w", "n.txt"), environmentId: "local", rootId: "w", rootName: "w", path: "n.txt", name: "n.txt" };
    const state = (id: string | null) => ({ expanded: [], openTabs: id ? [tab] : [], activeTabId: id, selectedId: null, filter: "", showHidden: true, compactFolders: true, scrollTop: 0 });
    savePersistedExplorerState("godspeed.explorer.v1:scope-A", state(tab.id));
    savePersistedExplorerState("godspeed.explorer.v1:scope-B", state(tab.id));
    const ui = render(<ExplorerPane roots={[writable]} fs={fs} active persistenceKey="scope-A" />);
    await flush();
    expect(fs.reads.length).toBe(1); // scope A starts reading n.txt
    ui.rerender(<ExplorerPane roots={[writable]} fs={fs} active persistenceKey="scope-B" />);
    await flush();
    expect(fs.reads.length).toBe(2); // scope B starts its own read of the same resource id
    await act(async () => { fs.reads[1]!("text from B"); await sleep(10); });
    await act(async () => { fs.reads[0]!("text from A"); await sleep(10); });
    expect(ui.container.textContent).toContain("text from B");
    expect(ui.container.textContent).not.toContain("text from A");
  });

  test("a rename that completes after another tab was closed does not bring that tab back", async () => {
    const files: Record<string, string> = { "a.txt": "A", "b.txt": "B" };
    const fs = simpleFs(files);
    let open!: () => void;
    const ui = render(<ExplorerPane roots={[writable]} fs={fs} active />);
    await flush();
    for (const name of ["a.txt", "b.txt"]) {
      await act(async () => { fireEvent.click(ui.getByText(name)); await sleep(20); });
      await act(async () => { fireEvent.click(ui.getByRole("tab", { name: "Explorer" })); await sleep(10); });
    }
    fs.renameGate = new Promise<void>((r) => (open = r));
    await act(async () => { fireEvent.contextMenu(ui.getByTitle("a.txt")); await sleep(10); });
    await act(async () => { fireEvent.click(ui.getByRole("menuitem", { name: /^Rename/ })); await sleep(10); });
    const input = ui.getByLabelText("Rename resource") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, "c.txt");
      fireEvent.input(input);
      fireEvent.submit(input.closest("form")!);
      await sleep(10);
    });
    await act(async () => { fireEvent.click(ui.getByLabelText("Close b.txt")); await sleep(10); });
    await act(async () => { open(); await sleep(40); });
    const tabs = ui.getAllByRole("tab").map((t) => t.textContent ?? "");
    expect(tabs.some((t) => t.includes("c.txt"))).toBe(true);
    expect(tabs.some((t) => t.includes("a.txt"))).toBe(false);
    expect(tabs.some((t) => t.includes("b.txt"))).toBe(false);
  });

  test("Right Arrow on a folder whose only child makes its row compact keeps that folder selected", async () => {
    const fs = simpleFs({ "a/x.txt": "x" }, { "": ["a", "z"], z: ["z/child"] });
    const ui = render(<ExplorerPane roots={[writable]} fs={fs} active />);
    await flush();
    const tree = ui.getByRole("tree");
    tree.focus();
    // Rows: root, a, z. Select z with the keyboard, then expand it.
    await act(async () => { fireEvent.keyDown(tree, { key: "ArrowDown" }); await sleep(5); });
    await act(async () => { fireEvent.keyDown(tree, { key: "ArrowDown" }); await sleep(5); });
    expect(tree.getAttribute("aria-activedescendant")).toBe("gxp-row-" + makeResourceId("local", "w", "z"));
    await act(async () => { fireEvent.keyDown(tree, { key: "ArrowRight" }); await sleep(30); });
    // z and its only child are one row now; the selection stays with that row instead of jumping to `a`.
    expect(tree.getAttribute("aria-activedescendant")).toBe("gxp-row-" + makeResourceId("local", "w", "z/child"));
  });
});

describe("Workspace review findings", () => {
  const note = (id: string, text = id) => ({ id, kind: "Note" as const, text, x: 0, y: 0, w: 100, h: 60 });
  const seed = (scope: string, book: Book) => localStorage.setItem("astryx:composition:1:" + scope, JSON.stringify(book));

  test("an excerpt that cannot be stored is not inserted and its selection is not consumed", async () => {
    let consumed = 0;
    const selection = (extra: object) => ({
      source: { name: "f.txt", start: 0, end: 5, ...extra },
      text: "hello world",
      consume: () => void consumed++,
    });
    const v = render(<CompositionWorkspace scope="hl" fileSelection={selection({})} />);
    await flush();
    expect(consumed).toBe(0);
    expect(v.container.querySelectorAll("article").length).toBe(0);
    expect(v.getByText(/no path or attached text/)).toBeTruthy();
    v.rerender(<CompositionWorkspace scope="hl" fileSelection={selection({ path: "docs/f.txt" })} />);
    await flush();
    expect(consumed).toBe(1);
    expect(v.container.querySelectorAll("article").length).toBe(1);
  });

  test("Undo while a note is being dragged cancels the drag instead of restoring the undone note", async () => {
    HTMLElement.prototype.setPointerCapture ??= () => {};
    HTMLElement.prototype.releasePointerCapture ??= () => {};
    const v = render(<CompositionWorkspace scope="drag" />);
    const add = () => fireEvent.click(v.getByRole("button", { name: "Note" }));
    add();
    add();
    expect(v.container.querySelectorAll("article").length).toBe(2);
    const grip = v.container.querySelector<HTMLElement>(".cw-grip")!;
    const area = grip.closest<HTMLElement>("[data-hand]")!;
    fireEvent.pointerDown(grip, { pointerId: 1, button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(area, { pointerId: 1, clientX: 40, clientY: 40 });
    fireEvent.keyDown(area, { key: "z", ctrlKey: true });
    expect(v.container.querySelectorAll("article").length).toBe(1);
    fireEvent.pointerMove(area, { pointerId: 1, clientX: 60, clientY: 60 });
    fireEvent.pointerUp(area, { pointerId: 1, clientX: 60, clientY: 60 });
    expect(v.container.querySelectorAll("article").length).toBe(1);
    expect(JSON.parse(localStorage.getItem("astryx:composition:1:drag")!).items).toHaveLength(1);
    // The undone note is still available to Redo.
    fireEvent.click(v.getByRole("button", { name: "Redo" }));
    expect(v.container.querySelectorAll("article").length).toBe(2);
  });

  test("a pane's relationship inspector stays on its link when the other pane deletes an earlier link", async () => {
    const b = emptyBook();
    b.items.push(note("a"), note("b"), note("c"), note("d"));
    b.items[1]!.x = 200;
    b.items[2]!.x = 400;
    b.items[3]!.x = 600;
    connect(b, "a", "b");
    connect(b, "b", "c");
    connect(b, "c", "d");
    b.links[1]!.label = "second";
    seed("links", b);
    const v = render(<CompositionWorkspace scope="links" />);
    await act(async () => { fireEvent.click(v.getByRole("button", { name: "Split" })); await sleep(5); });
    const panes = () => v.container.querySelectorAll<HTMLElement>("section.cw");
    expect(panes().length).toBe(2);
    // The right pane starts in Flow; show its board and inspect the second link there.
    await act(async () => { fireEvent.click(within(panes()[1]!).getByRole("button", { name: "Freeform" })); await sleep(5); });
    const links = within(panes()[1]!).getByLabelText("Links") as HTMLSelectElement;
    await act(async () => { fireEvent.change(links, { target: { value: "1" } }); await sleep(5); });
    const label = () => (within(panes()[1]!).getByPlaceholderText("Name relationship") as HTMLInputElement).value;
    expect(label()).toBe("second");
    // The left pane deletes the first link (by deleting item a).
    const left = panes()[0]!;
    await act(async () => { fireEvent.pointerDown(left.querySelector('[data-object="a"]')!, { button: 0 }); await sleep(5); });
    await act(async () => { fireEvent.keyDown(left.querySelector("[data-hand]")!, { key: "Delete" }); await sleep(5); });
    expect(JSON.parse(localStorage.getItem("astryx:composition:1:links")!).links).toHaveLength(2);
    // Still the same link, not whichever one now sits at index 1.
    expect(label()).toBe("second");
  });
});
