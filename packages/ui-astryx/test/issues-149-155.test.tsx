import { GlobalRegistrator } from "./setup-dom.ts";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import {
  ExplorerPane,
  FULL_LOCAL_CAPABILITIES,
  type ExplorerFsPort,
  type ExplorerReloadSignal,
  type ExplorerRoot,
} from "../src/explorer.ts";
import { encode, emptyBook } from "../src/composition.ts";
import { localRoot, NotebookShelf } from "../src/notebook-client.ts";
import { CompositionWorkspace } from "../src/Workspace.tsx";

let registeredHere = false;
beforeAll(() => {
  if (GlobalRegistrator.isRegistered) return;
  GlobalRegistrator.register();
  registeredHere = true;
});
afterAll(async () => {
  if (registeredHere) await GlobalRegistrator.unregister();
});

const realFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
  window.localStorage.clear();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bookWith = (text: string) =>
  encode({ ...emptyBook(), items: [{ id: "1", kind: "Note", text, x: 0, y: 0, w: 200, h: 100 }] });

describe("#149 part 1: acknowledgement ownership across draft adoption", () => {
  test("a late predecessor ack rebases an adopted shelf with further edits, avoiding a spurious conflict", async () => {
    const scope = "ack-rebase-" + crypto.randomUUID();
    const url = "https://example.test/notebooks/" + scope;
    const key = localRoot(scope);
    let serverRow = { name: "Notebook", raw: bookWith("v1"), version: 1 };
    let releaseFirstWrite!: () => void;
    const firstWriteStarted = new Promise<void>((resolve) => {
      let posts = 0;
      globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
        if (!init?.method || init.method === "GET") {
          return new Response(JSON.stringify([serverRow]), { status: 200 });
        }
        const body = JSON.parse(String(init.body)) as { name: string; raw: string; version: number };
        posts++;
        if (posts === 1) {
          resolve();
          await new Promise<void>((r) => {
            releaseFirstWrite = r;
          });
        }
        if (body.version !== serverRow.version) {
          return new Response(JSON.stringify({ error: "conflict" }), { status: 409 });
        }
        serverRow = { name: body.name, raw: body.raw, version: serverRow.version + 1 };
        return new Response(JSON.stringify({ version: serverRow.version }), { status: 200 });
      }) as typeof fetch;
    });

    const endpoint = { url, principal: "alice" };
    const shelfA = new NotebookShelf(endpoint, key);
    let shelfB: NotebookShelf | undefined;
    try {
      await shelfA.load();
      // Shelf A starts saving "from-A" (v1 -> v2), user types "from-A-more" while in flight, then A closes.
      shelfA.setItem(key, bookWith("from-A"));
      await firstWriteStarted;
      shelfA.setItem(key, bookWith("from-A-more"));
      shelfA.close();

      // Shelf B (same owner) adopts the parked draft ("from-A-more", still based on version 1).
      shelfB = new NotebookShelf(endpoint, key);
      await shelfB.load();
      expect(shelfB.failed()).toBe(true);
      expect(shelfB.getItem(key)).toBe(bookWith("from-A-more"));

      // Now Shelf A's in-flight write ("from-A") lands as version 2.
      releaseFirstWrite();
      await sleep(25);
      expect(serverRow.version).toBe(2);

      // Shelf B retries: because A's late ack rebased B's adopted row from 1 -> 2, Retry succeeds without conflict!
      shelfB.retry();
      await sleep(25);
      expect(shelfB.conflicted()).toBe(false);
      expect(shelfB.failed()).toBe(false);
      expect(serverRow.version).toBe(3);
      expect(serverRow.raw).toBe(bookWith("from-A-more"));
    } finally {
      shelfA.close();
      shelfB?.close();
    }
  });

  test("a late predecessor ack settles an adopted shelf that has no further edits", async () => {
    const scope = "ack-settle-" + crypto.randomUUID();
    const url = "https://example.test/notebooks/" + scope;
    const key = localRoot(scope);
    let serverRow = { name: "Notebook", raw: bookWith("v1"), version: 1 };
    let releaseWrite!: () => void;
    const writeStarted = new Promise<void>((resolve) => {
      globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
        if (!init?.method || init.method === "GET") {
          return new Response(JSON.stringify([serverRow]), { status: 200 });
        }
        const body = JSON.parse(String(init.body)) as { name: string; raw: string; version: number };
        resolve();
        await new Promise<void>((r) => {
          releaseWrite = r;
        });
        serverRow = { name: body.name, raw: body.raw, version: serverRow.version + 1 };
        return new Response(JSON.stringify({ version: serverRow.version }), { status: 200 });
      }) as typeof fetch;
    });

    const endpoint = { url, principal: "alice" };
    const shelfA = new NotebookShelf(endpoint, key);
    let shelfB: NotebookShelf | undefined;
    try {
      await shelfA.load();
      shelfA.setItem(key, bookWith("from-A"));
      await writeStarted;
      shelfA.close();

      shelfB = new NotebookShelf(endpoint, key);
      await shelfB.load();
      expect(shelfB.failed()).toBe(true);

      releaseWrite();
      await sleep(25);
      expect(shelfB.failed()).toBe(false);
      expect(shelfB.conflicted()).toBe(false);
    } finally {
      shelfA.close();
      shelfB?.close();
    }
  });
});

describe("#149 part 2: path-only delete contract and revision() probe", () => {
  test("a provider with deleteByPath deletes without reading content and explains path-only behavior", async () => {
    let readCalls = 0;
    const deletes: Array<{ path: string; expectedVersion: string | undefined }> = [];
    const root: ExplorerRoot = {
      id: "r",
      name: "repo",
      environmentId: "local",
      capabilities: { ...FULL_LOCAL_CAPABILITIES, deleteByPath: true },
    };
    const fs: ExplorerFsPort = {
      list: async () => ({ entries: [{ name: "secret.txt", path: "secret.txt", kind: "file" }], truncated: false }),
      read: async () => {
        readCalls++;
        throw new Error("content read refused");
      },
      delete: async (_r, path, _kind, expectedVersion) => {
        deletes.push({ path, expectedVersion });
      },
    };

    const view = render(<ExplorerPane roots={[root]} fs={fs} active />);
    await act(async () => {
      await sleep(20);
    });
    const ui = within(view.container);
    const row = ui.getByRole("treeitem", { name: /secret\.txt/ });
    fireEvent.contextMenu(row);
    fireEvent.click(ui.getByRole("menuitem", { name: "Delete" }));

    const dialog = ui.getByRole("alertdialog", { name: "Confirm delete" });
    expect(dialog.textContent).toContain("Deletes by path without checking whether the file changed since.");
    const confirmBtn = within(dialog).getByRole("button", { name: "Delete" }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(confirmBtn);
      await sleep(20);
    });
    expect(readCalls).toBe(0);
    expect(deletes).toEqual([{ path: "secret.txt", expectedVersion: undefined }]);
  });

  test("a provider implementing revision() confirms conditional delete without calling read()", async () => {
    let readCalls = 0;
    let revisionCalls = 0;
    const deletes: Array<{ path: string; expectedVersion: string | undefined }> = [];
    const root: ExplorerRoot = {
      id: "r",
      name: "repo",
      environmentId: "local",
      capabilities: FULL_LOCAL_CAPABILITIES,
    };
    const fs: ExplorerFsPort = {
      list: async () => ({ entries: [{ name: "a.txt", path: "a.txt", kind: "file" }], truncated: false }),
      read: async () => {
        readCalls++;
        throw new Error("content read refused");
      },
      revision: async () => {
        revisionCalls++;
        return "rev-42";
      },
      delete: async (_r, path, _kind, expectedVersion) => {
        deletes.push({ path, expectedVersion });
      },
    };

    const view = render(<ExplorerPane roots={[root]} fs={fs} active />);
    await act(async () => {
      await sleep(20);
    });
    const ui = within(view.container);
    fireEvent.contextMenu(ui.getByRole("treeitem", { name: /a\.txt/ }));
    fireEvent.click(ui.getByRole("menuitem", { name: "Delete" }));
    await act(async () => {
      await sleep(20);
    });

    const dialog = ui.getByRole("alertdialog", { name: "Confirm delete" });
    expect(dialog.textContent).toContain("Only this revision will be deleted.");
    const confirmBtn = within(dialog).getByRole("button", { name: "Delete" }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(confirmBtn);
      await sleep(20);
    });
    expect(readCalls).toBe(0);
    expect(revisionCalls).toBe(1);
    expect(deletes).toEqual([{ path: "a.txt", expectedVersion: "rev-42" }]);
  });
});

describe("#149 part 3: Workspace pending map refuses cookie-only shelves without owner evidence", () => {
  test("a paused draft on a cookie-only shelf is never handed to a subsequent shelf on remount", async () => {
    const scope = "cookie-only-" + crypto.randomUUID();
    const url = "https://example.test/notebooks/" + scope;
    const serverRow = { name: "Notebook", raw: bookWith("server-copy"), version: 1 };
    globalThis.fetch = (async () => new Response(JSON.stringify([serverRow]), { status: 200 })) as unknown as typeof fetch;

    const shelfCheck = new NotebookShelf({ url }, localRoot(scope));
    expect(shelfCheck.canPark).toBe(false);
    shelfCheck.close();

    // User 1 opens the workspace with a cookie-only endpoint (no token, no principal) and triggers a paused save
    // via an over-limit item (cannot be encoded -> pause("Not saved • ...")).
    const v1 = render(<CompositionWorkspace scope={scope} endpoint={{ url }} />);
    await act(async () => {
      await sleep(30);
    });
    expect(v1.container.textContent).toContain("server-copy");
    fireEvent.click(within(v1.container).getByRole("button", { name: "Note" }));
    await act(async () => {
      await sleep(20);
    });
    // Force a paused save by pushing a huge text that encode() rejects (> max notebook size),
    // which routes through save() -> pause() without relying on shelf internals.
    const noteEl = [...v1.container.querySelectorAll<HTMLElement>("[data-edit]")].at(-1);
    expect(noteEl).toBeTruthy();
    noteEl!.innerText = "X".repeat(8_100_000);
    fireEvent.input(noteEl!);
    await act(async () => {
      await sleep(20);
    });
    expect(v1.container.textContent).toContain("Not saved");
    v1.unmount();

    // User 2 mounts a fresh cookie-only workspace on the same scope/URL without a page reload.
    const v2 = render(<CompositionWorkspace scope={scope} endpoint={{ url }} />);
    await act(async () => {
      await sleep(30);
    });
    expect(v2.container.textContent).toContain("server-copy");
    expect(v2.container.textContent).not.toContain("Not saved");
    expect(v2.container.textContent).not.toContain("XXXXXXXX");
  });
});

describe("#155: targeted reloadSignal refreshes only the saved file and marks inactive workspaces stale", () => {
  test("save completing after switching from workspace A to B does not reload B, and refreshes A on return", async () => {
    const rootA: ExplorerRoot = { id: "wsA", name: "Alpha", environmentId: "local", capabilities: FULL_LOCAL_CAPABILITIES };
    const rootB: ExplorerRoot = { id: "wsB", name: "Beta", environmentId: "local", capabilities: FULL_LOCAL_CAPABILITIES };
    const files: Record<string, string> = {
      "wsA:one.txt": "old-A",
      "wsB:two.txt": "orig-B",
    };
    const reads: string[] = [];
    const fs: ExplorerFsPort = {
      list: async (r) => ({
        entries: [
          r.id === "wsA"
            ? { name: "one.txt", path: "one.txt", kind: "file" }
            : { name: "two.txt", path: "two.txt", kind: "file" },
        ],
        truncated: false,
      }),
      read: async (r, p) => {
        const k = `${r.id}:${p}`;
        reads.push(k);
        return { size: files[k]!.length, text: files[k]!, binary: false, truncated: false, version: files[k] };
      },
    };

    const view = render(<ExplorerPane roots={[rootA]} fs={fs} active persistenceKey="wsA" />);
    await act(async () => {
      await sleep(20);
    });
    // Open one.txt in workspace A.
    fireEvent.click(within(view.container).getByRole("treeitem", { name: /one\.txt/ }));
    await act(async () => {
      await sleep(20);
    });
    expect(view.container.textContent).toContain("old-A");

    // Switch to workspace B and open two.txt.
    view.rerender(<ExplorerPane roots={[rootB]} fs={fs} active persistenceKey="wsB" />);
    await act(async () => {
      await sleep(20);
    });
    fireEvent.click(within(view.container).getByRole("treeitem", { name: /two\.txt/ }));
    await act(async () => {
      await sleep(20);
    });
    expect(view.container.textContent).toContain("orig-B");

    const readsBeforeSignal = reads.length;
    // The device edit for workspace A's one.txt finishes saving while workspace B is active.
    files["wsA:one.txt"] = "saved-A";
    const signal: ExplorerReloadSignal = { rootId: "wsA", environmentId: "local", path: "one.txt" };
    view.rerender(<ExplorerPane roots={[rootB]} fs={fs} active persistenceKey="wsB" reloadSignal={signal} />);
    await act(async () => {
      await sleep(20);
    });
    // Workspace B's active document must NOT be reloaded!
    expect(reads.slice(readsBeforeSignal)).toEqual([]);

    // Returning to workspace A reloads one.txt automatically and displays the saved text.
    view.rerender(<ExplorerPane roots={[rootA]} fs={fs} active persistenceKey="wsA" reloadSignal={signal} />);
    await act(async () => {
      await sleep(20);
    });
    expect(reads.slice(readsBeforeSignal)).toContain("wsA:one.txt");
    expect(view.container.textContent).toContain("saved-A");
  });
});
