import { expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { CompositionWorkspace } from "../src/Workspace.tsx";
import { ExplorerPane, FULL_LOCAL_CAPABILITIES, type ExplorerFsPort, type ExplorerRoot } from "../src/explorer.ts";

// Hosts render their first page on the server (Horizon's desk does), so the panes must not need a browser store.
const root: ExplorerRoot = { id: "r", name: "demo", environmentId: "local", capabilities: FULL_LOCAL_CAPABILITIES };
const fs: ExplorerFsPort = {
  list: async () => ({ entries: [] }),
  read: async () => ({ size: 0, text: "", binary: false, truncated: false }),
};

test("the Explorer renders on the server", () => {
  expect(renderToString(<ExplorerPane roots={[root]} fs={fs} active persistenceKey="ssr" />)).toContain("demo");
});

test("a connected composition renders its opening state on the server", () => {
  expect(renderToString(<CompositionWorkspace scope="ssr" endpoint={{ url: "http://x" }} />)).toContain("Opening notebooks");
});
