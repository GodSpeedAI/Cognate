import { GlobalRegistrator } from "./setup-dom.ts";
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { act, cleanup, render, within } from "@testing-library/react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import {
  ExplorerPane,
  FULL_LOCAL_CAPABILITIES,
  makeResourceId,
  savePersistedExplorerState,
  type ExplorerFsPort,
  type ExplorerRoot,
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

let hydrateContainer: HTMLDivElement | undefined;
let hydratedRoot: Root | undefined;
afterEach(() => {
  cleanup();
  if (hydratedRoot) {
    try {
      act(() => hydratedRoot!.unmount());
    } catch {
      // A root whose hydration already failed may refuse a clean unmount; its container goes below.
    }
  }
  hydratedRoot = undefined;
  hydrateContainer?.remove();
  hydrateContainer = undefined;
  window.localStorage.clear();
  delete (window as unknown as Record<string, unknown>).showDirectoryPicker;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const root: ExplorerRoot = { id: "w", name: "repo", environmentId: "local", capabilities: FULL_LOCAL_CAPABILITIES };
// The listing carries both a top-level and a nested saved folder, so hydration proves nested expanded
// directories are also loaded after the real scope is adopted.
const fs: ExplorerFsPort = {
  list: async (_r, rel) => {
    if (rel === "") return { entries: [{ name: "sub", path: "sub", kind: "directory" }], truncated: false };
    if (rel === "sub") return { entries: [{ name: "nested", path: "sub/nested", kind: "directory" }], truncated: false };
    if (rel === "sub/nested") return { entries: [{ name: "deep.txt", path: "sub/nested/deep.txt", kind: "file" }], truncated: false };
    return { entries: [], truncated: false };
  },
  read: async () => ({ size: 0, text: "", binary: false, truncated: false }),
};
const tabOf = (path: string) => ({ id: makeResourceId("local", "w", path), environmentId: "local", rootId: "w", rootName: "repo", path, name: path });
// The saved filter names the saved folder, so the pane shows the folder before and after the filter's
// debounce lands; the assertion must not depend on which side of those 120 ms it runs on.
const persist = (key: string) =>
  savePersistedExplorerState("godspeed.explorer.v1:" + key, {
    expanded: [makeResourceId("local", "w", "sub"), makeResourceId("local", "w", "sub/nested")],
    openTabs: ["n.txt", "o.txt"].map(tabOf),
    activeTabId: null,
    selectedId: null,
    filter: "sub",
    showHidden: true,
    compactFolders: false,
    scrollTop: 0,
  });
const picker = () => async () => {
  const e = new Error("The user dismissed the directory picker.");
  e.name = "AbortError";
  throw e;
};

describe("hydration", () => {
  test("a hydrating pane matches the server HTML and restores the saved workspace (including nested folders) after", async () => {
    // The server that rendered this HTML had no window: no storage to load, no directory picker.
    delete (window as unknown as Record<string, unknown>).showDirectoryPicker;
    const server = renderToString(<ExplorerPane roots={[root]} fs={fs} active persistenceKey="hyd" />);
    expect(server).not.toContain("n.txt");
    expect(server).not.toContain("Open local folder");

    // The browser arrives carrying the workspace the visitor saved earlier, and with the picker API.
    persist("hyd");
    (window as unknown as Record<string, unknown>).showDirectoryPicker = picker();

    const errors: unknown[][] = [];
    const spy = spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      errors.push(a);
    });
    const container = document.createElement("div");
    container.innerHTML = server;
    document.body.appendChild(container);
    hydrateContainer = container;
    try {
      act(() => {
        hydratedRoot = hydrateRoot(container, <ExplorerPane roots={[root]} fs={fs} active persistenceKey="hyd" />);
      });
      await act(async () => {
        await sleep(30);
      });
      spy.mockRestore();
      // React must not discard the server markup: every value of the first render agreed with it.
      expect(errors.filter((a) => a.join(" ").match(/hydrat/i))).toEqual([]);

      const pane = within(container);
      expect(pane.getByRole("tab", { name: "n.txt" })).toBeTruthy();
      expect(pane.getByRole("tab", { name: "o.txt" })).toBeTruthy();
      const filter = container.querySelector<HTMLInputElement>('input[aria-label="Filter files"]');
      expect(filter?.value).toBe("sub");
      expect(pane.getByRole("treeitem", { name: /sub/ }).getAttribute("aria-expanded")).toBe("true");
      expect(pane.getByRole("treeitem", { name: /nested/ }).getAttribute("aria-expanded")).toBe("true");
      expect(pane.getByLabelText("Open local folder")).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  test("a client-only mount restores the saved workspace on its first render", async () => {
    persist("client");
    (window as unknown as Record<string, unknown>).showDirectoryPicker = picker();
    const view = render(<ExplorerPane roots={[root]} fs={fs} active persistenceKey="client" />);
    const pane = within(view.container);
    // No settling wait for these: the saved tabs, filter and picker button are there on the first
    // render, without a flash of the empty pane.
    expect(pane.getByRole("tab", { name: "n.txt" })).toBeTruthy();
    expect(pane.getByRole("tab", { name: "o.txt" })).toBeTruthy();
    expect(pane.getByLabelText("Open local folder")).toBeTruthy();
    const filter = view.container.querySelector<HTMLInputElement>('input[aria-label="Filter files"]');
    expect(filter?.value).toBe("sub");
    // The folder listing itself is asynchronous; once it lands, the saved expansion is already applied.
    await act(async () => {
      await sleep(30);
    });
    expect(pane.getByRole("treeitem", { name: /sub/ }).getAttribute("aria-expanded")).toBe("true");
    expect(pane.getByRole("treeitem", { name: /nested/ }).getAttribute("aria-expanded")).toBe("true");
  });
});
