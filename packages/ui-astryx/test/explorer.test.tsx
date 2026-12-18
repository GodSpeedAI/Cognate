import { GlobalRegistrator } from "./setup-dom.ts";
import { afterAll, beforeAll, afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import {
  buildVisibleRows,
  disambiguateTabLabels,
  ExplorerPane,
  FULL_LOCAL_CAPABILITIES,
  makeResourceId,
  READ_ONLY_CAPABILITIES,
  reconcileTabsOnDelete,
  reconcileTabsOnRename,
  type ExplorerEntry,
  type ExplorerFsPort,
  type ExplorerRoot,
  type OpenDocumentTab,
} from "../src/explorer.ts";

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
  window.localStorage.clear();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const flush = () => act(async () => { await sleep(20); });

function createMemoryFs(initial: Record<string, string>, initialDirs: string[] = []): {
  fs: ExplorerFsPort;
  files: Map<string, string>;
  dirs: Set<string>;
} {
  const files = new Map<string, string>(Object.entries(initial));
  const dirs = new Set<string>(["", ...initialDirs]);
  for (const p of files.keys()) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }

  const key = (root: ExplorerRoot, rel: string) => `${root.environmentId}::${root.id}::${rel}`;

  const fs: ExplorerFsPort = {
    async list(root, relPath) {
      const prefix = relPath ? `${relPath}/` : "";
      const seen = new Map<string, ExplorerEntry>();
      for (const d of dirs) {
        const prefixKey = `${root.environmentId}::${root.id}::`;
        const local = d.startsWith(prefixKey) ? d.slice(prefixKey.length) : d;
        if (!local) continue;
        if (prefix && !local.startsWith(prefix)) continue;
        const rest = prefix ? local.slice(prefix.length) : local;
        if (!rest || rest.includes("/")) continue;
        seen.set(rest, { name: rest, path: local, kind: "directory" });
      }
      for (const [k, text] of files.entries()) {
        const prefixKey = `${root.environmentId}::${root.id}::`;
        if (k.includes("::") && !k.startsWith(prefixKey)) continue;
        const local = k.startsWith(prefixKey) ? k.slice(prefixKey.length) : k;
        if (prefix && !local.startsWith(prefix)) continue;
        const rest = prefix ? local.slice(prefix.length) : local;
        if (!rest) continue;
        if (rest.includes("/")) {
          const dirName = rest.split("/")[0]!;
          const dirPath = prefix ? `${prefix}${dirName}` : dirName;
          seen.set(dirName, { name: dirName, path: dirPath, kind: "directory" });
        } else {
          seen.set(rest, { name: rest, path: local, kind: "file", size: text.length });
        }
      }
      return { entries: [...seen.values()], truncated: false };
    },
    async read(root, relPath) {
      const k = key(root, relPath);
      const text = files.get(k) ?? files.get(relPath);
      if (text === undefined) throw new Error(`no such file: ${relPath}`);
      return { size: text.length, text, binary: false, truncated: false, language: relPath.endsWith(".md") ? "markdown" : "typescript", version: String(text.length) };
    },
    async createFile(root, relPath, content = "") {
      files.set(key(root, relPath), content);
    },
    async createDirectory(root, relPath) {
      dirs.add(key(root, relPath));
    },
    async rename(root, oldRelPath, newRelPath) {
      const oldK = key(root, oldRelPath);
      const newK = key(root, newRelPath);
      const text = files.get(oldK) ?? files.get(oldRelPath);
      if (text !== undefined) {
        files.delete(oldK);
        files.delete(oldRelPath);
        files.set(newK, text);
      }
    },
    async delete(root, relPath) {
      files.delete(key(root, relPath));
      files.delete(relPath);
    },
    async write(root, relPath, content) {
      files.set(key(root, relPath), content);
      return { version: String(content.length) };
    },
  };
  return { fs, files, dirs };
}

describe("explorer-model pure algorithms", () => {
  test("compresses single-child directory chains into a / b / c", () => {
    const root: ExplorerRoot = { id: "w1", name: "repo", environmentId: "local", capabilities: READ_ONLY_CAPABILITIES };
    const rId = makeResourceId("local", "w1", "");
    const aId = makeResourceId("local", "w1", "a");
    const bId = makeResourceId("local", "w1", "a/b");
    const cId = makeResourceId("local", "w1", "a/b/c");
    const rows = buildVisibleRows({
      roots: [root],
      dirs: {
        [rId]: { entries: [{ name: "a", path: "a", kind: "directory" }] },
        [aId]: { entries: [{ name: "b", path: "a/b", kind: "directory" }] },
        [bId]: { entries: [{ name: "c", path: "a/b/c", kind: "directory" }] },
        [cId]: { entries: [{ name: "file.ts", path: "a/b/c/file.ts", kind: "file" }] },
      },
      expanded: new Set([rId, aId, bId, cId]),
      filter: "",
      showHidden: true,
      compactFolders: true,
    });
    const compressed = rows.find((r) => r.kind === "directory");
    expect(compressed?.name).toBe("a / b / c");
    expect(compressed?.segments?.map((s) => s.path)).toEqual(["a", "a/b", "a/b/c"]);
    expect(rows.some((r) => r.name === "file.ts")).toBe(true);
  });

  test("disambiguates duplicate filenames across roots and remote environments", () => {
    const tabs: OpenDocumentTab[] = [
      { id: makeResourceId("local", "cognate", "README.md"), environmentId: "local", rootId: "cognate", rootName: "cognate", path: "README.md", name: "README.md" },
      { id: makeResourceId("local", "horizon", "README.md"), environmentId: "local", rootId: "horizon", rootName: "Horizon", path: "README.md", name: "README.md" },
      { id: makeResourceId("ssh:prod", "remote", "README.md"), environmentId: "ssh:prod", rootId: "remote", rootName: "remote-workspace", environmentLabel: "SSH", path: "README.md", name: "README.md" },
    ];
    const subs = disambiguateTabLabels(tabs);
    expect(subs[tabs[0]!.id]).toBe("cognate");
    expect(subs[tabs[1]!.id]).toBe("Horizon");
    expect(subs[tabs[2]!.id]).toBe("remote-workspace");
  });

  test("reconciles open tabs on rename and delete", () => {
    const id = makeResourceId("local", "w1", "src/old.ts");
    const tabs: OpenDocumentTab[] = [
      { id, environmentId: "local", rootId: "w1", rootName: "w1", path: "src/old.ts", name: "old.ts" },
    ];
    const renamed = reconcileTabsOnRename(tabs, "local", "w1", "src/old.ts", "src/new.ts");
    expect(renamed.tabs[0]?.path).toBe("src/new.ts");
    expect(renamed.tabs[0]?.name).toBe("new.ts");
    expect(renamed.idMap.get(id)).toBe(makeResourceId("local", "w1", "src/new.ts"));

    const deleted = reconcileTabsOnDelete(renamed.tabs, "local", "w1", "src/new.ts");
    expect(deleted[0]?.deleted).toBe(true);
    expect(deleted[0]?.stale).toBe(true);
  });
});

describe("ExplorerPane shared component", () => {
  test("permanent Explorer tab, sibling document tabs, no secondary tree sidebar, and state preservation", async () => {
    const root: ExplorerRoot = { id: "w1", name: "demo", environmentId: "local", readOnly: true, capabilities: READ_ONLY_CAPABILITIES };
    const { fs } = createMemoryFs({
      "AGENTS.md": "# Agents\n",
      "README.md": "# Readme\n",
      "src/app.ts": "export const ok = true;\n",
    });

    const ui = render(<ExplorerPane roots={[root]} fs={fs} active={true} persistenceKey="test-nav" />);
    await flush();

    // Explorer is first permanent tab and cannot be closed
    const explorerTab = ui.getByRole("tab", { name: "Explorer" });
    expect(explorerTab.getAttribute("aria-selected")).toBe("true");
    expect(ui.queryByLabelText("Close Explorer")).toBeNull();

    // Expand src and open src/app.ts
    await act(async () => { fireEvent.click(ui.getByText("src")); await sleep(20); });
    expect(ui.getByText("app.ts")).toBeTruthy();
    await act(async () => { fireEvent.click(ui.getByText("app.ts")); await sleep(20); });

    // Viewport now shows the document, NOT a split tree sidebar
    expect(ui.getByRole("region", { name: "Contents of app.ts" })).toBeTruthy();
    expect(ui.queryByRole("tree")).toBeNull();

    // Return to Explorer — src is STILL expanded (app.ts visible without re-expanding!)
    await act(async () => { fireEvent.click(explorerTab); await sleep(10); });
    expect(ui.getByRole("tree")).toBeTruthy();
    expect(ui.getByTitle("src/app.ts")).toBeTruthy();

    // Open README.md as a second sibling tab
    await act(async () => { fireEvent.click(ui.getByText("README.md")); await sleep(20); });
    expect(ui.getByRole("tab", { name: "app.ts" })).toBeTruthy();
    expect(ui.getByRole("tab", { name: "README.md" }).getAttribute("aria-selected")).toBe("true");

    // Closing both tabs returns to Explorer automatically
    await act(async () => { fireEvent.click(ui.getByLabelText("Close README.md")); await sleep(10); });
    expect(ui.getByRole("tab", { name: "app.ts" }).getAttribute("aria-selected")).toBe("true");
    await act(async () => { fireEvent.click(ui.getByLabelText("Close app.ts")); await sleep(10); });
    expect(ui.getByRole("tab", { name: "Explorer" }).getAttribute("aria-selected")).toBe("true");
    expect(ui.getByRole("tree")).toBeTruthy();
  });

  test("duplicate filenames across two roots open independently with disambiguated labels", async () => {
    const r1: ExplorerRoot = { id: "cognate", name: "cognate", environmentId: "local", capabilities: READ_ONLY_CAPABILITIES };
    const r2: ExplorerRoot = { id: "horizon", name: "Horizon", environmentId: "ssh:box", environmentLabel: "SSH", capabilities: READ_ONLY_CAPABILITIES };
    const { fs } = createMemoryFs({
      "local::cognate::README.md": "# Cognate\n",
      "ssh:box::horizon::README.md": "# Horizon\n",
    });

    const ui = render(<ExplorerPane roots={[r1, r2]} fs={fs} active={true} />);
    await flush();

    const treeReadmes = () => ui.getAllByRole("treeitem").filter((el) => el.textContent?.includes("README.md"));
    expect(treeReadmes().length).toBe(2);
    await act(async () => { fireEvent.click(treeReadmes()[0]!); await sleep(20); });
    await act(async () => { fireEvent.click(ui.getByRole("tab", { name: "Explorer" })); await sleep(10); });
    await act(async () => { fireEvent.click(treeReadmes()[1]!); await sleep(20); });

    const docTabs = ui.getAllByRole("tab").filter((el) => el.textContent?.includes("README.md"));
    expect(docTabs.length).toBe(2);
    expect(docTabs[0]!.textContent).toContain("cognate");
    expect(docTabs[1]!.textContent).toContain("Horizon");
  });

  test("writable root supports inline create file and confirmed delete", async () => {
    const root: ExplorerRoot = { id: "rw", name: "sandbox", environmentId: "local", readOnly: false, capabilities: FULL_LOCAL_CAPABILITIES };
    const { fs, files } = createMemoryFs({ "local::rw::notes.txt": "hello" });

    const ui = render(<ExplorerPane roots={[root]} fs={fs} active={true} />);
    await flush();

    await act(async () => { fireEvent.click(ui.getByLabelText("New file")); await sleep(10); });
    const input = ui.getByLabelText("New file name") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, "created.md");
      fireEvent.input(input);
      await sleep(10);
    });
    await act(async () => { fireEvent.click(ui.getByRole("button", { name: "Create" })); await sleep(25); });
    expect(files.has("local::rw::created.md")).toBe(true);
    expect(ui.getByRole("tab", { name: "created.md" })).toBeTruthy();

    // Return to Explorer and delete notes.txt with confirmation
    await act(async () => { fireEvent.click(ui.getByRole("tab", { name: "Explorer" })); await sleep(10); });
    await act(async () => { fireEvent.contextMenu(ui.getByText("notes.txt")); await sleep(10); });
    await act(async () => { fireEvent.click(ui.getByRole("menuitem", { name: /^Delete/ })); await sleep(10); });
    expect(ui.getByRole("alertdialog", { name: "Confirm delete" })).toBeTruthy();
    await act(async () => { fireEvent.click(ui.getByRole("button", { name: "Delete" })); await sleep(25); });
    expect(files.has("local::rw::notes.txt")).toBe(false);
  });
});

test("an unavailable environment never falls back to a local file with the same path",async()=>{
  const root: ExplorerRoot = {id:"a",name:"demo",environmentId:"local",capabilities:READ_ONLY_CAPABILITIES};
  const {fs}=createMemoryFs({"README.md":"private"});
  let reads=0;
  const ui=render(<ExplorerPane roots={[root]} fs={{...fs,read:async(r,p)=>{reads++;return fs.read(r,p)}}} openRequest={{rootId:"a",environmentId:"ssh:other",path:"README.md"}}/>);
  await flush();
  expect(reads).toBe(0);
  expect(ui.getByRole("alert").textContent).toContain("unavailable");
});
