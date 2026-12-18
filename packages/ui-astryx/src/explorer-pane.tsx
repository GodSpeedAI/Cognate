/** @jsxImportSource react */
// Shared VS Code-grade File Explorer & Tabbed Document Navigation pane.
// Used as the single authoritative Files surface in both Cognate Workbench and Horizon.
//
// Navigation contract:
//   - "Explorer" is always the first, permanent, non-closable tab (pinned left on overflow).
//   - Opening a file opens/activates a sibling document tab to the right of Explorer in the
//     same viewport (never a permanent secondary tree sidebar beside the document).
//   - Returning to Explorer restores expanded directories, selection, filter, and scrollTop.
//   - Closing all document tabs automatically returns to Explorer.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { CodeView } from "./CodeView.tsx";
import { SourceReader, type FileSelection, type Passage } from "./Sources.tsx";
import {
  composeExplorerFs,
  createBrowserDirectoryFs,
  FULL_LOCAL_CAPABILITIES,
  type BrowserDirectoryHandle,
  type ExplorerFsPort,
} from "./explorer-fs.ts";
import {
  ancestorResourceIds,
  baseName,
  buildVisibleRows,
  disambiguateTabLabels,
  joinRelPath,
  loadPersistedExplorerState,
  makeResourceId,
  normalizeRelPath,
  parentRelPath,
  reconcileTabsOnDelete,
  reconcileTabsOnRename,
  remapResourceId,
  resourceIdPrefix,
  rootKeyOf,
  rowHoldsId,
  savePersistedExplorerState,
  validateEntryName,
  type ExplorerDirState,
  type ExplorerEntry,
  type ExplorerRoot,
  type ExplorerRow,
  type GitFileStatus,
  type OpenDocumentTab,
  type ResourceId,
} from "./explorer-model.ts";
import {
  createCommitGate,
  newDraft,
  retireSaved,
  SessionStore,
  typeInto,
  type Draft,
  type Drafts,
} from "./explorer-session.ts";

const ROW_HEIGHT = 26;
const VIRTUALIZE_THRESHOLD = 120;
const OVERSCAN = 15;
const FILTER_DEBOUNCE_MS = 120;
const MAX_TABS = 24;

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function fileGlyph(name: string): string {
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  const map: Readonly<Record<string, string>> = {
    ts: "TS",
    tsx: "TX",
    js: "JS",
    jsx: "JX",
    json: "{}",
    md: "M↓",
    css: "#",
    html: "<>",
    py: "Py",
    rs: "Rs",
    go: "Go",
    sh: "$",
    yml: "Y",
    yaml: "Y",
    toml: "T",
    sea: "S",
  };
  return map[ext] ?? "";
}

function ChevronSvg({ open }: { readonly open: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden="true"
    >
      {open ? <path d="M4 6l4 4 4-4" /> : <path d="M6 4l4 4-4 4" />}
    </svg>
  );
}

function FolderSvg({ open }: { readonly open?: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      aria-hidden="true"
    >
      {open ? (
        <path d="M1.5 4.2A1.2 1.2 0 0 1 2.7 3h3.2l1.3 1.5h6.1a1.2 1.2 0 0 1 1.2 1.2v.8H3.4l-1.5 6.5H1.5V4.2Zm1.9 2.3h11.1l-1.4 6.5H2l1.4-6.5Z" />
      ) : (
        <path d="M1.5 4.2A1.2 1.2 0 0 1 2.7 3h3.2l1.3 1.5h6.1a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H2.7a1.2 1.2 0 0 1-1.2-1.2V4.2Z" />
      )}
    </svg>
  );
}

function FileSvg() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      aria-hidden="true"
    >
      <path d="M4 2h5.2L12.5 5.3V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z" />
      <path d="M9 2v3.5h3.5" />
    </svg>
  );
}

function ExplorerTabSvg() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      aria-hidden="true"
    >
      <path d="M2 3.5A1.5 1.5 0 0 1 3.5 2h2.8l1.2 1.5h5A1.5 1.5 0 0 1 14 5v7.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12.5v-9Z" />
    </svg>
  );
}

function CollapseAllSvg() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      aria-hidden="true"
    >
      <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" />
      <path d="M5 8h6" />
    </svg>
  );
}

function RefreshSvg() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      aria-hidden="true"
    >
      <path d="M13 8a5 5 0 1 1-1.3-3.4" />
      <path d="M13 2.5v2.8h-2.8" />
    </svg>
  );
}

function RevealSvg() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="4.5" />
      <path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2" />
    </svg>
  );
}

function CopySvg() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      aria-hidden="true"
    >
      <rect x="5" y="5" width="8.5" height="9" rx="1.2" />
      <path d="M3.5 11H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v.5" />
    </svg>
  );
}

export interface ExplorerOpenRequest {
  readonly rootId: string;
  readonly environmentId?: string | undefined;
  readonly path: string;
  readonly passage?: Passage | undefined;
}

export interface ExplorerPaneProps {
  readonly devicePane?: ReactNode;
  readonly deviceDirty?: boolean | undefined;

  /** Workspace / folder roots shown in the Explorer. Empty => empty state with optional actions. */
  readonly roots: readonly ExplorerRoot[];
  /** Filesystem port implementing list/read and any authorized mutations. */
  readonly fs: ExplorerFsPort;
  /** True when the Files tab is currently visible on screen (avoids eager fetches while hidden). */
  readonly active?: boolean | undefined;
  /** Persistence scope key (e.g. `workbench:ws-1` or `horizon:desk:org`). */
  readonly persistenceKey?: string | undefined;
  /** External request to open a specific file (e.g. from Freeform & Flow excerpt click). */
  readonly openRequest?: ExplorerOpenRequest | undefined;
  /** Highlight / excerpt insertion handler for SourceReader. */
  readonly onHighlight?: ((selection: FileSelection) => void) | undefined;
  /** Discuss selection handler for SourceReader. */
  readonly onDiscuss?: ((question: string) => void) | undefined;
  /** Optional hook when operator clicks Edit on a read-only local workspace file (Workbench device edit). */
  readonly onEditReadOnlyLocal?:
    | ((file: { readonly name: string; readonly path: string; readonly text: string }) => Promise<boolean>)
    | undefined;
  /** Optional extra toolbar/empty-state buttons (e.g. "Open Folder", "Device Files"). */
  readonly headerActions?: ReactNode | undefined;
  /** Optional empty-state content when `roots` is empty. */
  readonly emptyState?: ReactNode | undefined;
  /** Increment to trigger a reload of the currently active document (e.g. after external device save). */
  readonly reloadSignal?: number | undefined;
}

type InlineOp =
  | { readonly kind: "create-file"; readonly root: ExplorerRoot; readonly parentPath: string }
  | { readonly kind: "create-dir"; readonly root: ExplorerRoot; readonly parentPath: string }
  | {
      readonly kind: "rename";
      readonly root: ExplorerRoot;
      readonly targetPath: string;
      readonly entryKind: "file" | "directory" | "symlink";
      readonly initialName: string;
    };

type ClipboardState = {
  readonly mode: "copy" | "cut";
  readonly root: ExplorerRoot;
  readonly path: string;
  readonly kind: "file" | "directory" | "symlink";
};

type ContextMenuState =
  | { readonly kind: "row"; readonly x: number; readonly y: number; readonly row: ExplorerRow }
  | { readonly kind: "empty"; readonly x: number; readonly y: number; readonly root: ExplorerRoot }
  | { readonly kind: "tab"; readonly x: number; readonly y: number; readonly tab: OpenDocumentTab };

type DeleteConfirmState = {
  readonly root: ExplorerRoot;
  readonly path: string;
  readonly name: string;
  readonly kind: "file" | "directory" | "symlink";
};

export function ExplorerPane({
  roots: hostRoots,
  fs: hostFs,
  devicePane,
  deviceDirty,
  active = true,
  persistenceKey,
  openRequest,
  onHighlight,
  onDiscuss,
  onEditReadOnlyLocal,
  headerActions,
  emptyState,
  reloadSignal,
}: ExplorerPaneProps) {
  const [device, showDevice] = useState(false);
  const [folders, setFolders] = useState<ExplorerRoot[]>([]);
  const handles = useRef(new Map<string, BrowserDirectoryHandle>());
  const roots = useMemo(() => [...hostRoots, ...folders], [hostRoots, folders]);
  const fs = useMemo(() => {
    const browser = createBrowserDirectoryFs((id) => handles.current.get(id));
    return composeExplorerFs((root) => (handles.current.has(root.id) ? browser : hostFs));
  }, [hostFs]);
  const canMount = typeof window !== "undefined" && "showDirectoryPicker" in window;
  async function mountFolder() {
    try {
      const handle = await (
        window as unknown as { showDirectoryPicker(): Promise<BrowserDirectoryHandle> }
      ).showDirectoryPicker();
      for (const existing of handles.current.values()) {
        if (await handle.isSameEntry?.(existing)) {
          flashNotice("Folder already open");
          return;
        }
      }
      const id = crypto.randomUUID();
      handles.current.set(id, handle);
      setFolders((prev) => [
        ...prev,
        {
          id,
          name: handle.name,
          environmentId: "device",
          environmentLabel: "Device",
          readOnly: false,
          capabilities: FULL_LOCAL_CAPABILITIES,
        },
      ]);
    } catch (error) {
      if ((error as Error).name !== "AbortError") setOpError(errText(error));
    }
  }
  const storageKey = persistenceKey ? `godspeed.explorer.v1:${persistenceKey}` : undefined;
  const restored = useMemo(() => (storageKey ? loadPersistedExplorerState(storageKey) : undefined), [storageKey]);

  const [dirs, setDirs] = useState<Readonly<Record<ResourceId, ExplorerDirState>>>({});
  const [expanded, setExpanded] = useState<ReadonlySet<ResourceId>>(() => new Set(restored?.expanded ?? []));
  const [selectedId, setSelectedId] = useState<ResourceId | null>(() => restored?.selectedId ?? null);
  const [filterInput, setFilterInput] = useState(() => restored?.filter ?? "");
  const [filter, setFilter] = useState(() => restored?.filter ?? "");
  const [showHidden, setShowHidden] = useState(() => restored?.showHidden ?? true);
  const [compactFolders, setCompactFolders] = useState(() => restored?.compactFolders ?? true);

  const [openTabs, setOpenTabs] = useState<readonly OpenDocumentTab[]>(() =>
    (restored?.openTabs ?? []).map((t) => ({ ...t })),
  );
  const [activeTabId, setActiveTabId] = useState<ResourceId | null>(() => restored?.activeTabId ?? null);
  const [nowrap, setNowrap] = useState<ReadonlySet<ResourceId>>(new Set());
  const wrap = !activeTabId || !nowrap.has(activeTabId);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [opError, setOpError] = useState<string | null>(null);
  useEffect(() => {
    if (opError) setStatusNotice(null);
  }, [opError]);
  const [gitStatusByResource, setGitStatusByResource] = useState<Readonly<Record<ResourceId, GitFileStatus>>>({});

  // Inline create/rename, context menu, clipboard, drag-and-drop, delete confirmation
  const [inlineOp, setInlineOp] = useState<InlineOp | null>(null);
  const [inlineValue, setInlineValue] = useState("");
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const [inlineErr, setInlineErr] = useState<string | null>(null);
  const [inlineBusy, setInlineBusy] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [clipboard, setClipboard] = useState<ClipboardState | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmState | null>(null);
  const [dropTargetId, setDropTargetId] = useState<ResourceId | null>(null);

  // Inline document editing state (when root supports `fs.write`)
  const [editingTabId, setEditingTabId] = useState<ResourceId | null>(null);
  const [drafts, setDrafts] = useState<Drafts>({});
  const [savingTabId, setSavingTabId] = useState<ResourceId | null>(null);
  const savingRef = useRef<ResourceId | null>(null);
  savingRef.current = savingTabId;

  // Scroll preservation for Explorer tree & per-document viewport
  const explorerScrollTopRef = useRef<number>(restored?.scrollTop ?? 0);
  const treeRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const docTabsRef = useRef<HTMLDivElement>(null);
  const docScrollMapRef = useRef<Map<ResourceId, number>>(new Map());
  const [treeScrollTop, setTreeScrollTop] = useState(0);
  const [treeViewportH, setTreeViewportH] = useState(480);

  // Stale-response rejection. Every read takes a token from one monotonic counter that is never reset,
  // so a token cannot repeat across scope changes. Every async result then commits through `gate`
  // with a ticket taken before its first await, so a result for a scope no longer shown is dropped.
  const reqCounterRef = useRef(0);
  const gateRef = useRef(createCommitGate(storageKey));
  const gate = gateRef.current;
  const dirSeqRef = useRef<Map<ResourceId, number>>(new Map());
  const fileSeqRef = useRef<Map<ResourceId, number>>(new Map());
  // One in-memory session per scope: its drafts (text and baseline together) and its mounted-folder tabs
  // with their handles. Switching scope swaps the active session; nothing is moved or deleted.
  const sessionsRef = useRef(new SessionStore());
  const foldersRef = useRef<readonly ExplorerRoot[]>([]);
  foldersRef.current = folders;
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const openTabsRef = useRef<readonly OpenDocumentTab[]>([]);
  openTabsRef.current = openTabs;
  const loadedRootsRef = useRef<Set<string>>(new Set());
  const restartReadsRef = useRef<Set<ResourceId>>(new Set());

  // Debounce filter input
  useEffect(() => {
    const t = setTimeout(() => setFilter(filterInput), FILTER_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [filterInput]);

  // Reset state cleanly when persistence scope changes (e.g. switching Cognate workspace)
  useEffect(() => {
    if (gate.scope === storageKey) return;
    const previousScope = gate.scope;
    gate.enter(storageKey);
    loadedRootsRef.current = new Set();
    dirSeqRef.current.clear();
    fileSeqRef.current.clear();
    restartReadsRef.current.clear();
    // Park what this scope keeps (drafts, dirty mounted-folder tabs with their handles); bring back the new scope's.
    sessionsRef.current.park(previousScope, {
      drafts: draftsRef.current,
      tabs: openTabsRef.current,
      roots: foldersRef.current,
      handles: handles.current,
    });
    const next = storageKey ? loadPersistedExplorerState(storageKey) : undefined;
    const persistedTabs = (next?.openTabs ?? []).map((t) => ({ ...t }));
    const back = sessionsRef.current.enter(storageKey, new Set(persistedTabs.map((t) => t.id)));
    const restoredDrafts = back.drafts;
    handles.current.clear();
    for (const e of back.device) handles.current.set(e.root.id, e.handle);
    setFolders(back.device.map((e) => e.root).filter((r, i, all) => all.findIndex((o) => o.id === r.id) === i));
    showDevice(false);
    setDirs({});
    setExpanded(new Set(next?.expanded ?? []));
    setSelectedId(next?.selectedId ?? null);
    setFilterInput(next?.filter ?? "");
    setFilter(next?.filter ?? "");
    setShowHidden(next?.showHidden ?? true);
    setCompactFolders(next?.compactFolders ?? true);
    setOpenTabs([...persistedTabs, ...back.device.map((e) => e.tab)]);
    setActiveTabId(next?.activeTabId ?? null);
    setInlineOp(null);
    setContextMenu(null);
    setDeleteConfirm(null);
    setEditingTabId(null);
    setDrafts(restoredDrafts);
    docScrollMapRef.current.clear();
    setClipboard(null);
    setOpError(null);
    setStatusNotice(null);
    explorerScrollTopRef.current = next?.scrollTop ?? 0;
  }, [storageKey]);

  // Persist scoped state
  useEffect(() => {
    if (!storageKey || gate.scope !== storageKey) return;
    savePersistedExplorerState(storageKey, {
      expanded: [...expanded],
      openTabs: openTabs
        .filter((t) => t.environmentId !== "device")
        .map((t) => ({
          id: t.id,
          environmentId: t.environmentId,
          rootId: t.rootId,
          rootName: t.rootName,
          ...(t.environmentLabel ? { environmentLabel: t.environmentLabel } : {}),
          path: t.path,
          name: t.name,
        })),
      activeTabId: openTabs.some((t) => t.id === activeTabId && t.environmentId === "device") ? null : activeTabId,
      selectedId,
      filter: filterInput,
      showHidden,
      compactFolders,
      scrollTop: explorerScrollTopRef.current,
    });
  }, [storageKey, expanded, openTabs, activeTabId, selectedId, filterInput, showHidden, compactFolders]);

  const rootByKey = useMemo(() => {
    const m = new Map<string, ExplorerRoot>();
    for (const r of roots) m.set(rootKeyOf(r.environmentId, r.id), r);
    return m;
  }, [roots]);

  const loadDir = useCallback(
    async (root: ExplorerRoot, relPath: string) => {
      const norm = normalizeRelPath(relPath);
      const dirId = makeResourceId(root.environmentId, root.id, norm);
      const seq = ++reqCounterRef.current;
      dirSeqRef.current.set(dirId, seq);
      setDirs((prev) => ({
        ...prev,
        [dirId]: { ...prev[dirId], loading: true, error: undefined },
      }));
      try {
        const res = await fs.list(root, norm);
        if (dirSeqRef.current.get(dirId) !== seq) return;
        setDirs((prev) => ({
          ...prev,
          [dirId]: { entries: res.entries, truncated: res.truncated, loading: false, error: undefined },
        }));
      } catch (e) {
        if (dirSeqRef.current.get(dirId) !== seq) return;
        setDirs((prev) => ({
          ...prev,
          [dirId]: { ...prev[dirId], loading: false, error: errText(e) },
        }));
      }
    },
    [fs],
  );

  const loadGitStatus = useCallback(
    async (root: ExplorerRoot) => {
      if (!root.capabilities.gitStatus || !fs.gitStatus) return;
      const ticket = gate.ticket();
      try {
        const map = await fs.gitStatus(root);
        gate.commit(ticket, () =>
          setGitStatusByResource((prev) => {
            const next = { ...prev };
            for (const [rel, st] of Object.entries(map)) {
              next[makeResourceId(root.environmentId, root.id, rel)] = st;
            }
            return next;
          }),
        );
      } catch {
        /* git status is optional decoration; never fabricate on error */
      }
    },
    [fs, gate],
  );

  // Lazy load roots only when the Files panel is visible
  useEffect(() => {
    if (!active) return;
    for (const root of roots) {
      const key = rootKeyOf(root.environmentId, root.id);
      if (loadedRootsRef.current.has(key)) continue;
      loadedRootsRef.current.add(key);
      const rootResId = makeResourceId(root.environmentId, root.id, "");
      setExpanded((prev) => {
        if (prev.has(rootResId)) return prev;
        const next = new Set(prev);
        next.add(rootResId);
        return next;
      });
      void loadDir(root, "");
      void loadGitStatus(root);
      // Also reload any persisted expanded directories belonging to this root
      for (const expId of expanded) {
        if (expId.startsWith(resourceIdPrefix(root.environmentId, root.id)) && expId !== rootResId) {
          const rel = expId.slice(resourceIdPrefix(root.environmentId, root.id).length);
          if (rel) void loadDir(root, rel);
        }
      }
    }
  }, [active, roots, loadDir, loadGitStatus]);

  /** Read a document into its tab. Only the newest read for the id, in the scope that started it, may apply. */
  const readTab = useCallback(
    async (root: ExplorerRoot, id: ResourceId, norm: string) => {
      const seq = ++reqCounterRef.current;
      fileSeqRef.current.set(id, seq);
      const ticket = gate.ticket();
      const current = () => fileSeqRef.current.get(id) === seq && gate.current(ticket);
      try {
        const data = await fs.read(root, norm);
        if (!current()) return;
        setOpenTabs((prev) =>
          prev.map((t) =>
            t.id === id ? { ...t, data, loading: false, error: undefined, deleted: false, stale: false } : t,
          ),
        );
      } catch (e) {
        if (!current()) return;
        const msg = errText(e);
        const looksDeleted = /no such file|ENOENT|not found/i.test(msg);
        setOpenTabs((prev) =>
          prev.map((t) => (t.id === id ? { ...t, loading: false, error: msg, deleted: looksDeleted } : t)),
        );
      }
    },
    [fs, gate],
  );

  const openDocument = useCallback(
    async (root: ExplorerRoot, relPath: string, reload = false) => {
      const norm = normalizeRelPath(relPath);
      const id = makeResourceId(root.environmentId, root.id, norm);
      const name = baseName(norm) || norm;
      setActiveTabId(id);
      setSelectedId(id);

      const existing = openTabs.find((t) => t.id === id);
      if (existing && existing.data && !existing.error && !reload) {
        return;
      }

      if (!existing && openTabs.length >= MAX_TABS) {
        setActiveTabId(null);
        setOpError("Close a document before opening another.");
        return;
      }
      if (existing?.data && drafts[id] !== undefined && drafts[id]!.text !== existing.data.text) {
        setOpError("Save or revert your draft before reloading this file.");
        return;
      }
      // A draft restored for a tab that has not loaded yet belongs to the content about to arrive: keep it.
      if (drafts[id] !== undefined && existing?.data) {
        setEditingTabId((cur) => (cur === id ? null : cur));
        setDrafts((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }
      setOpenTabs((prev) => {
        const has = prev.some((t) => t.id === id);
        if (has) {
          return prev.map((t) =>
            t.id === id ? { ...t, loading: true, error: undefined, deleted: false, stale: false } : t,
          );
        }
        const trimmed = prev;
        return [
          ...trimmed,
          {
            id,
            environmentId: root.environmentId,
            rootId: root.id,
            rootName: root.name,
            environmentLabel: root.environmentLabel,
            path: norm,
            name,
            loading: true,
          },
        ];
      });

      await readTab(root, id, norm);
    },
    [fs, openTabs, drafts, readTab],
  );

  // Never reinterpret an unmounted or remote source against the first available root.
  const handled = useRef<ExplorerOpenRequest | undefined>(undefined);
  useEffect(() => {
    if (!openRequest || !active || handled.current === openRequest) return;
    if (!openRequest.path) {
      handled.current = openRequest;
      showDevice(true);
      return;
    }
    const root = roots.find(
      (r) =>
        r.id === openRequest.rootId && (!openRequest.environmentId || r.environmentId === openRequest.environmentId),
    );
    showDevice(false);
    if (!root) {
      setActiveTabId(null);
      setOpError("Source folder unavailable. The captured excerpt is unchanged.");
      return;
    }
    handled.current = openRequest;
    setOpError(null);
    setEditingTabId(null);
    void openDocument(root, openRequest.path, true);
  }, [openRequest, active, roots, openDocument]);

  // Reload active document when reloadSignal increments (e.g. after device edit save)
  const lastReloadRef = useRef(reloadSignal ?? 0);
  useEffect(() => {
    const sig = reloadSignal ?? 0;
    if (sig === lastReloadRef.current) return;
    lastReloadRef.current = sig;
    if (!activeTabId) return;
    const tab = openTabs.find((t) => t.id === activeTabId);
    if (!tab) return;
    const root = rootByKey.get(rootKeyOf(tab.environmentId, tab.rootId));
    if (root) void openDocument(root, tab.path, true);
  }, [reloadSignal, activeTabId, openTabs, rootByKey, openDocument]);

  // Ensure persisted active tab loads its content when shown
  useEffect(() => {
    if (!active || !activeTabId) return;
    const tab = openTabs.find((t) => t.id === activeTabId);
    if (!tab || tab.data || tab.loading || tab.error) return;
    const root = rootByKey.get(rootKeyOf(tab.environmentId, tab.rootId));
    if (root) void openDocument(root, tab.path, true);
  }, [active, activeTabId, openTabs, rootByKey, openDocument]);

  // Restore scroll position when returning to Explorer or switching document tabs
  useLayoutEffect(() => {
    if (activeTabId === null) {
      const el = treeRef.current;
      if (el) {
        el.scrollTop = explorerScrollTopRef.current;
        setTreeScrollTop(el.scrollTop);
        if (el.clientHeight > 0) setTreeViewportH(el.clientHeight);
      }
    } else {
      const el = viewerRef.current;
      if (el) {
        (el.querySelector(".cv-textarea,.cv") ?? el).scrollTop = docScrollMapRef.current.get(activeTabId) ?? 0;
      }
      const strip = docTabsRef.current;
      const current = strip?.querySelector<HTMLElement>(".gxp-tab-active");
      if (strip && current) {
        const reveal = () => {
          if (!current.isConnected) return;
          const left = current.getBoundingClientRect().left - strip.getBoundingClientRect().left;
          strip.scrollLeft += left < 0 ? left : Math.max(0, left + current.offsetWidth - strip.clientWidth);
        };
        reveal();
        if (typeof ResizeObserver !== "undefined") {
          const resize = new ResizeObserver(reveal);
          resize.observe(strip);
          return () => resize.disconnect();
        }
      }
    }
  }, [activeTabId, device, editingTabId, active, openTabs.length]);

  // Track tree viewport height for virtualization
  useEffect(() => {
    const el = treeRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (el.clientHeight > 0) setTreeViewportH(el.clientHeight);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [activeTabId, device, editingTabId, active, openTabs.length]);

  const menuRef = useRef<HTMLDivElement>(null);
  // Dismiss context menu on outside click or Escape
  useEffect(() => {
    if (!contextMenu) return;
    if (!active) {
      setContextMenu(null);
      return;
    }
    const close = () => setContextMenu(null);
    const menu = menuRef.current;
    const buttons = Array.from(menu?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    buttons[0]?.focus({ preventScroll: true });
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        (treeRef.current ?? docTabsRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]'))?.focus();
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[(i + buttons.length + (e.key === "ArrowDown" ? 1 : -1)) % buttons.length]?.focus();
      }
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [contextMenu, active]);

  const incompressibleIds = useMemo(() => {
    const s = new Set<ResourceId>();
    if (inlineOp?.kind === "rename") {
      s.add(makeResourceId(inlineOp.root.environmentId, inlineOp.root.id, inlineOp.targetPath));
    } else if (inlineOp) {
      s.add(makeResourceId(inlineOp.root.environmentId, inlineOp.root.id, inlineOp.parentPath));
    }
    return s;
  }, [inlineOp]);

  const rows = useMemo(
    () =>
      buildVisibleRows({
        roots,
        dirs,
        expanded,
        filter,
        showHidden,
        compactFolders,
        gitStatusByResource,
        incompressibleIds,
      }),
    [roots, dirs, expanded, filter, showHidden, compactFolders, gitStatusByResource, incompressibleIds],
  );

  const activeRowIndex = useMemo(() => {
    if (selectedId) {
      const idx = rows.findIndex((r) => rowHoldsId(r, selectedId));
      if (idx >= 0) return idx;
    }
    const firstChild = rows.findIndex((r) => r.kind !== "root");
    return firstChild >= 0 ? firstChild : 0;
  }, [rows, selectedId]);

  useLayoutEffect(() => {
    const el = treeRef.current;
    if (!el || el !== document.activeElement) return;
    const y = activeRowIndex * ROW_HEIGHT;
    if (y < el.scrollTop) el.scrollTop = y;
    else if (y + ROW_HEIGHT > el.scrollTop + el.clientHeight) el.scrollTop = y + ROW_HEIGHT - el.clientHeight;
  }, [activeRowIndex]);
  const tabSubtitles = useMemo(() => disambiguateTabLabels(openTabs), [openTabs]);
  const activeTab = useMemo(() => openTabs.find((t) => t.id === activeTabId) ?? null, [openTabs, activeTabId]);

  const flashNotice = useCallback((msg: string) => {
    setOpError(null);
    setStatusNotice(msg);
    setTimeout(() => setStatusNotice((cur) => (cur === msg ? null : cur)), 2500);
  }, []);

  const toggleDir = useCallback(
    (root: ExplorerRoot, relPath: string) => {
      const id = makeResourceId(root.environmentId, root.id, relPath);
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(id)) {
          next.delete(id);
        } else {
          next.add(id);
          if (!dirs[id]?.entries) void loadDir(root, relPath);
        }
        return next;
      });
    },
    [dirs, loadDir],
  );

  const collapseAll = useCallback(() => {
    setExpanded(() => {
      const next = new Set<ResourceId>();
      if (roots.length === 1 && roots[0]) {
        next.add(makeResourceId(roots[0].environmentId, roots[0].id, ""));
      }
      return next;
    });
  }, [roots]);

  const refreshAll = useCallback(() => {
    setOpError(null);
    for (const root of roots) {
      const prefix = resourceIdPrefix(root.environmentId, root.id);
      void loadDir(root, "");
      void loadGitStatus(root);
      for (const expId of expanded) {
        if (expId.startsWith(prefix)) {
          const rel = expId.slice(prefix.length);
          if (rel) void loadDir(root, rel);
        }
      }
    }
    // Reconcile currently open tabs for external modifications or deletions
    for (const tab of openTabs) {
      const root = rootByKey.get(rootKeyOf(tab.environmentId, tab.rootId));
      if (!root) continue;
      // One ticket (scope and epoch) and one request token per read: a late answer from another scope, or
      // from a read that a newer one superseded, changes neither the tabs nor the error banner.
      const ticket = gate.ticket();
      const seq = ++reqCounterRef.current;
      fileSeqRef.current.set(tab.id, seq);
      const own = () => fileSeqRef.current.get(tab.id) === seq;
      void fs
        .read(root, tab.path)
        .then((latest) => {
          gate.commit(ticket, () => {
            if (!own()) return;
            setOpenTabs((prev) =>
              prev.map((t) => {
                if (t.id !== tab.id) return t;
                const changed =
                  t.data !== undefined &&
                  ((latest.version !== undefined && t.data.version !== undefined && latest.version !== t.data.version) ||
                    latest.text !== t.data.text);
                return changed ? { ...t, stale: true, deleted: false } : { ...t, deleted: false };
              }),
            );
          });
        })
        .catch((error) => {
          gate.commit(ticket, () => {
            if (!own()) return;
            const deleted = /no such file|ENOENT|not found/i.test(errText(error));
            setOpError("Could not refresh " + tab.name + ": " + errText(error));
            setOpenTabs((prev) => prev.map((t) => (t.id === tab.id ? { ...t, deleted, stale: true } : t)));
          });
        });
    }
  }, [roots, expanded, loadDir, loadGitStatus, openTabs, rootByKey, fs, flashNotice, gate]);

  const revealInExplorer = useCallback(
    async (root: ExplorerRoot, relPath: string) => {
      const norm = normalizeRelPath(relPath);
      const targetId = makeResourceId(root.environmentId, root.id, norm);
      const ancestors = ancestorResourceIds(root.environmentId, root.id, norm, true);
      setActiveTabId(null);
      setExpanded((prev) => {
        const next = new Set(prev);
        for (const a of ancestors) next.add(a);
        return next;
      });
      setSelectedId(targetId);
      // Ensure every ancestor directory is loaded
      for (const a of ancestors) {
        const rel = a.slice(resourceIdPrefix(root.environmentId, root.id).length);
        if (!dirs[a]?.entries) await loadDir(root, rel);
      }
      requestAnimationFrame(() => {
        const idx = rows.findIndex((r) => rowHoldsId(r, targetId));
        if (idx >= 0 && treeRef.current) {
          treeRef.current.scrollTop = Math.max(0, idx * ROW_HEIGHT - treeViewportH / 2);
          explorerScrollTopRef.current = treeRef.current.scrollTop;
        }
        treeRef.current?.focus();
      });
    },
    [dirs, loadDir, rows, treeViewportH],
  );

  // Tab closing operations
  const dirty = openTabs.filter((t) => drafts[t.id] !== undefined && drafts[t.id]!.text !== t.data?.text);
  useEffect(() => {
    if (!dirty.length) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty.length]);
  const protect = useCallback(
    (matches: (tab: OpenDocumentTab) => boolean) => {
      if (
        !openTabs.some(
          (t) => matches(t) && (savingTabId === t.id || (drafts[t.id] !== undefined && drafts[t.id]!.text !== t.data?.text)),
        )
      )
        return false;
      setOpError("Save or revert the affected drafts first.");
      return true;
    },
    [openTabs, drafts, savingTabId],
  );
  const protectPath = useCallback(
    (root: ExplorerRoot, path: string) => {
      if (
        protect(
          (t) =>
            t.rootId === root.id &&
            t.environmentId === root.environmentId &&
            (t.path === path || t.path.startsWith(path + "/")),
        )
      )
        throw Error("Save or revert the affected drafts first.");
    },
    [protect],
  );
  const closeTab = useCallback(
    (id: ResourceId) => {
      if (protect((t) => t.id === id)) return;
      docScrollMapRef.current.delete(id);
      setOpenTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === id);
        const next = prev.filter((t) => t.id !== id);
        setActiveTabId((cur) => {
          if (cur !== id) return cur;
          if (next.length === 0) return null; // Closing last document returns to Explorer
          return next[Math.min(idx, next.length - 1)]?.id ?? null;
        });
        return next;
      });
      if (editingTabId === id) setEditingTabId(null);
    },
    [editingTabId, protect],
  );

  const closeOtherTabs = useCallback(
    (keepId: ResourceId) => {
      if (protect((t) => t.id !== keepId)) return;
      setOpenTabs((prev) => prev.filter((t) => t.id === keepId));
      setActiveTabId(keepId);
    },
    [protect, openTabs],
  );

  const closeTabsToRight = useCallback(
    (pivotId: ResourceId) => {
      if (protect((t) => openTabs.indexOf(t) > openTabs.findIndex((tab) => tab.id === pivotId))) return;
      setOpenTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === pivotId);
        if (idx < 0) return prev;
        const kept = prev.slice(0, idx + 1);
        setActiveTabId((cur) => (cur && kept.some((t) => t.id === cur) ? cur : pivotId));
        return kept;
      });
    },
    [protect, openTabs],
  );

  const closeAllTabs = useCallback(() => {
    if (protect(() => true)) return;
    docScrollMapRef.current.clear();
    setOpenTabs([]);
    setActiveTabId(null);
    setEditingTabId(null);
  }, [protect, openTabs]);

  // Copy path helpers
  const copyText = useCallback(
    async (value: string, key: string, label: string) => {
      try {
        await navigator.clipboard.writeText(value);
        setCopiedKey(key);
        flashNotice(label);
        setTimeout(() => setCopiedKey((c) => (c === key ? null : c)), 1500);
      } catch {
        setOpError("Clipboard write was blocked by the browser.");
      }
    },
    [flashNotice],
  );

  const absolutePathFor = (root: ExplorerRoot, relPath: string): string => {
    if (!root.rootPath) return relPath || root.name;
    // The root row copies the path as given ("/" stays "/", "C:\\" stays "C:\\"); only a join strips separators.
    if (!relPath) return root.rootPath;
    let end = root.rootPath.length;
    while (end > 0 && (root.rootPath[end - 1] === "/" || root.rootPath[end - 1] === "\\")) end--;
    return `${root.rootPath.slice(0, end)}/${relPath}`;
  };

  // Inline create / rename start & commit
  const beginCreate = useCallback(
    (kind: "create-file" | "create-dir", root: ExplorerRoot, parentPath: string) => {
      if (kind === "create-file" && !root.capabilities.createFile) {
        setOpError(`Creating files is not authorized in "${root.name}" (read-only).`);
        return;
      }
      if (kind === "create-dir" && !root.capabilities.createDirectory) {
        setOpError(`Creating folders is not authorized in "${root.name}" (read-only).`);
        return;
      }
      const parentId = makeResourceId(root.environmentId, root.id, parentPath);
      setExpanded((prev) => {
        const next = new Set(prev);
        next.add(parentId);
        return next;
      });
      if (!dirs[parentId]?.entries) void loadDir(root, parentPath);
      setOpError(null);
      setInlineErr(null);
      setInlineValue("");
      setInlineOp({ kind, root, parentPath });
    },
    [dirs, loadDir],
  );

  const beginRename = useCallback((row: ExplorerRow) => {
    if (row.kind === "root") return;
    if (!row.root.capabilities.rename) {
      setOpError(`Renaming is not authorized in "${row.root.name}" (read-only).`);
      return;
    }
    setOpError(null);
    setInlineErr(null);
    setInlineValue(baseName(row.path));
    setInlineOp({
      kind: "rename",
      root: row.root,
      targetPath: row.path,
      entryKind: row.kind,
      initialName: baseName(row.path),
    });
  }, []);

  /**
   * Apply a completed rename or move to the CURRENT tab, selection, draft and read state in single
   * transitions. The provider call is awaited first, so nothing captured before it may be reinstalled:
   * unrelated tabs opened, closed or edited meanwhile are preserved, and reads still keyed by an old id
   * are invalidated and restarted under the new one.
   */
  const applyRename = useCallback(
    (root: ExplorerRoot, from: string, to: string, retire: readonly ResourceId[] = []) => {
      const remap = (id: ResourceId) => remapResourceId(id, root.environmentId, root.id, from, to);
      // A clean tab already open at the destination is retired by the rename, so ids stay unique.
      for (const id of retire) fileSeqRef.current.delete(id);
      for (const t of openTabsRef.current) {
        const moved = remap(t.id);
        if (!moved) continue;
        fileSeqRef.current.delete(t.id);
        restartReadsRef.current.add(moved);
      }
      setOpenTabs((prev) =>
        reconcileTabsOnRename(
          prev.filter((t) => !retire.includes(t.id)),
          root.environmentId,
          root.id,
          from,
          to,
        ).tabs,
      );
      setActiveTabId((cur) => (cur ? (remap(cur) ?? cur) : cur));
      setSelectedId((cur) => (cur ? (remap(cur) ?? cur) : cur));
      setEditingTabId((cur) => (cur ? (remap(cur) ?? cur) : cur));
      setDrafts((prev) => {
        const next: Record<ResourceId, Draft> = {};
        for (const [id, draft] of Object.entries(prev)) if (!retire.includes(id)) next[remap(id) ?? id] = draft;
        return next;
      });
    },
    [],
  );
  /**
   * Before the provider moves anything onto `to`: refuse when a tab open at that id holds unsaved work, and
   * otherwise name the clean tab (including a retained deleted one) to retire with the rename.
   */
  const destinationTabs = useCallback((root: ExplorerRoot, to: string): ResourceId[] => {
    const id = makeResourceId(root.environmentId, root.id, normalizeRelPath(to));
    const tab = openTabsRef.current.find((t) => t.id === id);
    if (!tab) return [];
    const draft = draftsRef.current[id];
    if (savingRef.current === id || (draft !== undefined && draft.text !== tab.data?.text))
      throw Error(`Save or revert ${tab.name} first.`);
    return [id];
  }, []);
  useEffect(() => {
    if (!restartReadsRef.current.size) return;
    for (const t of openTabs) {
      if (!restartReadsRef.current.delete(t.id) || !t.loading) continue;
      const root = rootByKey.get(rootKeyOf(t.environmentId, t.rootId));
      if (root) void readTab(root, t.id, t.path);
    }
  }, [openTabs, rootByKey, readTab]);

  const commitInlineOp = useCallback(async () => {
    if (!inlineOp || inlineBusy) return;
    const rawVal = inlineInputRef.current?.value ?? inlineValue;
    const validation = validateEntryName(rawVal);
    if (validation) {
      setInlineErr(validation);
      return;
    }
    const cleanName = rawVal.trim();
    setInlineBusy(true);
    setInlineErr(null);
    const ticket = gate.ticket();
    try {
      if (inlineOp.kind === "create-file") {
        if (!fs.createFile) throw new Error("Creating files is not authorized in this workspace.");
        const newPath = joinRelPath(inlineOp.parentPath, cleanName);
        try {
          await fs.createFile(inlineOp.root, newPath, "");
        } catch (err) {
          // Whatever the failure left behind must be visible, so the parent is listed again.
          void loadDir(inlineOp.root, inlineOp.parentPath);
          throw err;
        }
        await loadDir(inlineOp.root, inlineOp.parentPath);
        if (!gate.current(ticket)) return;
        setInlineOp(null);
        await openDocument(inlineOp.root, newPath, true);
        gate.commit(ticket, () => flashNotice(`Created ${cleanName}`));
      } else if (inlineOp.kind === "create-dir") {
        if (!fs.createDirectory) throw new Error("Creating folders is not authorized in this workspace.");
        const newPath = joinRelPath(inlineOp.parentPath, cleanName);
        await fs.createDirectory(inlineOp.root, newPath);
        await loadDir(inlineOp.root, inlineOp.parentPath);
        gate.commit(ticket, () => {
          setSelectedId(makeResourceId(inlineOp.root.environmentId, inlineOp.root.id, newPath));
          setInlineOp(null);
          flashNotice(`Created folder ${cleanName}`);
        });
      } else {
        if (cleanName === inlineOp.initialName) {
          setInlineOp(null);
          return;
        }
        if (!fs.rename) throw new Error("Renaming is not authorized in this workspace.");
        const parent = parentRelPath(inlineOp.targetPath);
        const nextPath = joinRelPath(parent, cleanName);
        protectPath(inlineOp.root, inlineOp.targetPath);
        const retire = destinationTabs(inlineOp.root, nextPath);
        await fs.rename(inlineOp.root, inlineOp.targetPath, nextPath);
        if (!gate.current(ticket)) return;
        await loadDir(inlineOp.root, parent);
        gate.commit(ticket, () => {
          applyRename(inlineOp.root, inlineOp.targetPath, nextPath, retire);
          setSelectedId(makeResourceId(inlineOp.root.environmentId, inlineOp.root.id, nextPath));
          setInlineOp(null);
          flashNotice(`Renamed to ${cleanName}`);
        });
      }
    } catch (e) {
      gate.commit(ticket, () => setInlineErr(errText(e)));
    } finally {
      setInlineBusy(false);
    }
  }, [inlineOp, inlineBusy, inlineValue, fs, loadDir, openDocument, applyRename, protectPath, destinationTabs, flashNotice, gate]);

  // Execute confirmed delete
  const confirmDelete = useCallback(async () => {
    if (!deleteConfirm) return;
    const { root, path, kind, name } = deleteConfirm;
    setDeleteConfirm(null);
    setOpError(null);
    const ticket = gate.ticket();
    try {
      if (!fs.delete) throw new Error("Deleting resources is not authorized in this workspace.");
      protectPath(root, path);
      await fs.delete(root, path, kind);
      await loadDir(root, parentRelPath(path));
      gate.commit(ticket, () => {
        setOpenTabs((prev) => reconcileTabsOnDelete(prev, root.environmentId, root.id, path));
        flashNotice(`Deleted ${name}`);
      });
    } catch (e) {
      gate.commit(ticket, () => setOpError(errText(e)));
    }
  }, [deleteConfirm, fs, loadDir, protectPath, flashNotice, gate]);

  // Paste from internal clipboard (copy or cut/move)
  const pasteInto = useCallback(
    async (destRoot: ExplorerRoot, destDirPath: string) => {
      if (!clipboard) return;
      if (clipboard.root.environmentId !== destRoot.environmentId || clipboard.root.id !== destRoot.id) {
        setOpError("Cross-workspace paste is not supported.");
        return;
      }
      const destPath = joinRelPath(destDirPath, baseName(clipboard.path));
      setOpError(null);
      const ticket = gate.ticket();
      try {
        if (clipboard.mode === "copy") {
          if (!destRoot.capabilities.copy || !fs.copy) throw new Error("Copying is not authorized in this workspace.");
          try {
            await fs.copy(destRoot, clipboard.path, destPath);
          } catch (err) {
            // A failed copy can leave a partial result behind: list the destination again so it is visible.
            void loadDir(destRoot, destDirPath);
            throw err;
          }
          await loadDir(destRoot, destDirPath);
          gate.commit(ticket, () => flashNotice(`Copied ${baseName(clipboard.path)}`));
        } else {
          if (!destRoot.capabilities.move || !fs.rename) throw new Error("Moving is not authorized in this workspace.");
          protectPath(destRoot, clipboard.path);
          const retire = destinationTabs(destRoot, destPath);
          await fs.rename(destRoot, clipboard.path, destPath);
          if (!gate.current(ticket)) return;
          await loadDir(destRoot, parentRelPath(clipboard.path));
          await loadDir(destRoot, destDirPath);
          gate.commit(ticket, () => {
            applyRename(destRoot, clipboard.path, destPath, retire);
            setClipboard(null);
            flashNotice(`Moved ${baseName(clipboard.path)}`);
          });
        }
      } catch (e) {
        gate.commit(ticket, () => setOpError(errText(e)));
      }
    },
    [clipboard, fs, loadDir, applyRename, protectPath, destinationTabs, flashNotice, gate],
  );

  // Move via Drag-and-Drop within the same writable root
  const handleDropOnRow = useCallback(
    async (e: DragEvent, targetRow: ExplorerRow) => {
      e.preventDefault();
      setDropTargetId(null);
      const raw = e.dataTransfer.getData("application/x-godspeed-explorer-item");
      if (!raw) return;
      let dragged: { environmentId: string; rootId: string; path: string };
      try {
        dragged = JSON.parse(raw);
      } catch {
        return;
      }
      if (dragged.environmentId !== targetRow.root.environmentId || dragged.rootId !== targetRow.root.id) return;
      const destDir =
        targetRow.kind === "directory" || targetRow.kind === "root" ? targetRow.path : parentRelPath(targetRow.path);
      const destPath = joinRelPath(destDir, baseName(dragged.path));
      if (destPath === dragged.path || destPath.startsWith(`${dragged.path}/`)) return;
      if (!targetRow.root.capabilities.move || !fs.rename) {
        setOpError(`Moving files is not authorized in "${targetRow.root.name}" (read-only).`);
        return;
      }
      setOpError(null);
      const ticket = gate.ticket();
      try {
        protectPath(targetRow.root, dragged.path);
        const retire = destinationTabs(targetRow.root, destPath);
        await fs.rename(targetRow.root, dragged.path, destPath);
        if (!gate.current(ticket)) return;
        await loadDir(targetRow.root, parentRelPath(dragged.path));
        await loadDir(targetRow.root, destDir);
        gate.commit(ticket, () => {
          applyRename(targetRow.root, dragged.path, destPath, retire);
          flashNotice(`Moved ${baseName(dragged.path)}`);
        });
      } catch (err) {
        gate.commit(ticket, () => setOpError(errText(err)));
      }
    },
    [fs, loadDir, applyRename, protectPath, destinationTabs, flashNotice, gate],
  );

  // Save inline document edits when root supports `fs.write`
  const saveDocument = useCallback(
    async (tab: OpenDocumentTab) => {
      const root = rootByKey.get(rootKeyOf(tab.environmentId, tab.rootId));
      const draft = drafts[tab.id];
      if (!root || draft === undefined || !fs.write || savingTabId || draft.text === tab.data?.text) return;
      setSavingTabId(tab.id);
      setOpError(null);
      const ticket = gate.ticket();
      try {
        const res = await fs.write(root, tab.path, draft.text, draft.base);
        const version = res?.version ?? tab.data?.version;
        // The write landed, whichever scope is shown now. Retire exactly the edit session that was saved,
        // wherever it lives: shown, or kept for a scope that was left (and possibly came back).
        if (gate.scope === ticket.scope) {
          setOpenTabs((prev) =>
            prev.map((t) =>
              t.id === tab.id && t.data
                ? { ...t, data: { ...t.data, text: draft.text, version }, stale: false, dirty: false }
                : t,
            ),
          );
          setDrafts((prev) => retireSaved(prev, tab.id, draft, version));
          setEditingTabId((cur) => (cur === tab.id && draftsRef.current[tab.id]?.rev === draft.rev ? null : cur));
          flashNotice(`Saved ${tab.name}`);
        } else {
          sessionsRef.current.retireParked(ticket.scope, tab.id, draft, version, draft.text);
        }
      } catch (e) {
        gate.commit(ticket, () => setOpError(errText(e)));
      } finally {
        setSavingTabId(null);
      }
    },
    [rootByKey, drafts, fs, savingTabId, flashNotice, gate],
  );

  // Activate a row (toggle folder or open file)
  const activateRow = useCallback(
    (row: ExplorerRow) => {
      if (row.kind === "root") {
        toggleDir(row.root, "");
        return;
      }
      if (row.kind === "directory") {
        toggleDir(row.root, row.path);
        return;
      }
      if (row.kind === "file") {
        void openDocument(row.root, row.path);
      }
    },
    [roots.length, toggleDir, openDocument],
  );

  // Keyboard navigation on the Explorer tree
  const onTreeKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (inlineOp) return;
    const row = rows[activeRowIndex];
    if (row && (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) {
      e.preventDefault();
      const target = document.getElementById("gxp-row-" + row.key);
      const bounds = target?.getBoundingClientRect();
      target?.dispatchEvent(
        new window.MouseEvent("contextmenu", {
          bubbles: true,
          clientX: (bounds?.left ?? 0) + 24,
          clientY: bounds?.bottom ?? 0,
        }),
      );
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = rows[Math.min(rows.length - 1, activeRowIndex + 1)];
      if (next) setSelectedId(next.key);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const prev = rows[Math.max(0, activeRowIndex - 1)];
      if (prev) setSelectedId(prev.key);
    } else if (e.key === "ArrowRight" && row && (row.kind === "directory" || row.kind === "root")) {
      e.preventDefault();
      if (!row.expanded) toggleDir(row.root, row.path);
      else {
        const next = rows[Math.min(rows.length - 1, activeRowIndex + 1)];
        if (next) setSelectedId(next.key);
      }
    } else if (e.key === "ArrowLeft" && row) {
      e.preventDefault();
      if ((row.kind === "directory" || row.kind === "root") && row.expanded) {
        toggleDir(row.root, row.path);
      } else {
        const parentP = parentRelPath(row.path);
        const parentKey = makeResourceId(row.root.environmentId, row.root.id, parentP);
        if (rows.some((r) => r.key === parentKey)) setSelectedId(parentKey);
      }
    } else if ((e.key === "Enter" || e.key === " ") && row) {
      e.preventDefault();
      activateRow(row);
    } else if (e.key === "Home" && rows[0]) {
      e.preventDefault();
      setSelectedId(rows[0].key);
    } else if (e.key === "End" && rows[rows.length - 1]) {
      e.preventDefault();
      setSelectedId(rows[rows.length - 1]!.key);
    } else if (e.key === "F2" && row && row.kind !== "root") {
      e.preventDefault();
      beginRename(row);
    } else if (e.key === "Delete" && row && row.kind !== "root") {
      e.preventDefault();
      if (row.root.capabilities.delete) {
        setDeleteConfirm({ root: row.root, path: row.path, name: baseName(row.path), kind: row.kind });
      } else {
        setOpError(`Deleting is not authorized in "${row.root.name}" (read-only).`);
      }
    }
  };

  // Determine the active target root & parent dir for toolbar "New File" / "New Folder" buttons
  const activeTarget = useMemo(() => {
    const selectedRow = selectedId ? rows[activeRowIndex] : undefined;
    if (selectedRow) {
      const parentPath =
        selectedRow.kind === "directory" || selectedRow.kind === "root"
          ? selectedRow.path
          : parentRelPath(selectedRow.path);
      return { root: selectedRow.root, parentPath };
    }
    return roots[0] ? { root: roots[0], parentPath: "" } : undefined;
  }, [rows, activeRowIndex, roots, selectedId]);

  // Virtualization window for large trees
  const virtualized = rows.length > VIRTUALIZE_THRESHOLD;
  const startIdx = virtualized ? Math.max(0, Math.floor(treeScrollTop / ROW_HEIGHT) - OVERSCAN) : 0;
  const endIdx = virtualized
    ? Math.min(rows.length, Math.ceil((treeScrollTop + treeViewportH) / ROW_HEIGHT) + OVERSCAN)
    : rows.length;
  const visibleSlice = virtualized ? rows.slice(startIdx, endIdx) : rows;
  const topSpacer = virtualized ? startIdx * ROW_HEIGHT : 0;
  const bottomSpacer = virtualized ? Math.max(0, (rows.length - endIdx) * ROW_HEIGHT) : 0;

  const activeDocRoot = activeTab ? rootByKey.get(rootKeyOf(activeTab.environmentId, activeTab.rootId)) : undefined;
  const activeDocPassage =
    openRequest &&
    activeTab &&
    (!openRequest.environmentId || openRequest.environmentId === activeTab.environmentId) &&
    openRequest.rootId === activeTab.rootId &&
    normalizeRelPath(openRequest.path) === activeTab.path
      ? openRequest.passage
      : undefined;

  const activeDraft = activeTab ? drafts[activeTab.id] : undefined;
  const isEditingActive = Boolean(activeTab && editingTabId === activeTab.id && activeDraft !== undefined);

  return (
    <div className="gxp">
      {/* Tab Bar: Explorer is ALWAYS first, permanent, non-closable, pinned left on overflow */}
      <div
        onKeyDown={(e) => {
          if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key)) return;
          const tabs = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]"));
          const i = tabs.indexOf(e.target as HTMLButtonElement);
          if (i < 0) return;
          e.preventDefault();
          e.stopPropagation();
          const next =
            tabs[
              e.key === "Home"
                ? 0
                : e.key === "End"
                  ? tabs.length - 1
                  : (i + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length
            ];
          next?.focus();
          next?.click();
        }}
        className="gxp-tabs"
        role="tablist"
        aria-label="Files and open documents"
      >
        <button
          type="button"
          role="tab"
          aria-selected={!device && activeTabId === null}
          className={`gxp-tab gxp-tab-explorer${!device && activeTabId === null ? " gxp-tab-active" : ""}`}
          onClick={() => {
            showDevice(false);
            setActiveTabId(null);
          }}
        >
          <ExplorerTabSvg />
          <span>Explorer</span>
        </button>
        <div ref={docTabsRef} className="gxp-doc-tabs">
          {openTabs.map((tab) => {
            const isSelected = !device && tab.id === activeTabId;
            const subtitle = tabSubtitles[tab.id];
            const isDirty = drafts[tab.id] !== undefined && drafts[tab.id]!.text !== tab.data?.text;
            const tooltip = `${tab.environmentLabel ? `[${tab.environmentLabel}] ` : ""}${tab.rootName}/${tab.path}`;
            return (
              <div
                key={tab.id}
                role="presentation"
                className={`gxp-tab gxp-tab-doc${isSelected ? " gxp-tab-active" : ""}${tab.deleted ? " gxp-tab-deleted" : ""}`}
                onAuxClick={(e: MouseEvent) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    closeTab(tab.id);
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setContextMenu({ kind: "tab", x: e.clientX, y: e.clientY, tab });
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  title={tooltip}
                  aria-description={tooltip + ". Press Delete to close."}
                  aria-keyshortcuts="Delete"
                  className="gxp-tab-main"
                  onClick={() => {
                    showDevice(false);
                    setActiveTabId(tab.id);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Delete") {
                      const strip = e.currentTarget.closest(".gxp-tabs");
                      const next =
                        e.currentTarget.parentElement?.nextElementSibling ??
                        e.currentTarget.parentElement?.previousElementSibling;
                      closeTab(tab.id);
                      requestAnimationFrame(() => {
                        if (!document.activeElement || document.activeElement === document.body)
                          (
                            next?.querySelector<HTMLElement>("[role=tab]") ??
                            strip?.querySelector<HTMLElement>(".gxp-tab-explorer")
                          )?.focus();
                      });
                    }
                  }}
                >
                  <span className="gxp-tab-name">{tab.name}</span>
                  {subtitle && <span className="gxp-tab-sub">{subtitle}</span>}
                  {isDirty && (
                    <span className="gxp-tab-dot" aria-label="Unsaved changes">
                      ●
                    </span>
                  )}
                  {tab.stale && !tab.deleted && (
                    <span className="gxp-tab-stale" title="Changed on disk">
                      ↻
                    </span>
                  )}
                  <span
                    className="gxp-tab-close"
                    aria-hidden="true"
                    aria-label={`Close ${tab.name}`}
                    title={`Close ${tab.name} (Delete)`}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(tab.id);
                    }}
                  >
                    ×
                  </span>
                </button>
              </div>
            );
          })}
        </div>
        {devicePane && (
          <button
            type="button"
            role="tab"
            title="Open individual files from this device"
            aria-selected={device}
            className={"gxp-tab gxp-device" + (device ? " gxp-tab-active" : "")}
            onClick={() => showDevice(true)}
          >
            Device files{deviceDirty ? " •" : ""}
          </button>
        )}
      </div>

      {/* Transient feedback / error banners */}
      {opError && (
        <div className="gxp-banner gxp-banner-error" role="alert">
          <span>{opError}</span>
          <button type="button" className="gxp-banner-x" aria-label="Dismiss error" onClick={() => setOpError(null)}>
            ×
          </button>
        </div>
      )}
      {!opError && statusNotice && (
        <div className="gxp-banner gxp-banner-info" role="status">
          {statusNotice}
        </div>
      )}

      {/* Delete confirmation bar (never silent deletion) */}
      {deleteConfirm && (
        <div className="gxp-confirm" role="alertdialog" aria-label="Confirm delete">
          <span>
            Delete {deleteConfirm.kind === "directory" ? "folder" : "file"} <strong>{deleteConfirm.name}</strong>?
          </span>
          <div className="gxp-confirm-actions">
            <button type="button" className="gxp-btn gxp-btn-danger" onClick={() => void confirmDelete()}>
              Delete
            </button>
            <button type="button" className="gxp-btn" onClick={() => setDeleteConfirm(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Single Viewport: EITHER Explorer OR the active Document Tab (never split sidebar) */}
      {device ? (
        devicePane
      ) : activeTabId === null ? (
        <div
          className="gxp-explorer"
          onContextMenu={(e) => {
            if (e.target === e.currentTarget && roots[0]) {
              e.preventDefault();
              setContextMenu({ kind: "empty", x: e.clientX, y: e.clientY, root: roots[0] });
            }
          }}
        >
          <div className="gxp-toolbar">
            <input
              type="search"
              className="gxp-filter"
              placeholder="Filter files…"
              aria-label="Filter files"
              value={filterInput}
              onChange={(e) => setFilterInput(e.target.value)}
            />
            {activeTarget && (
              <>
                <button
                  type="button"
                  className="gxp-icon-btn"
                  aria-label="New file"
                  title={activeTarget.root.capabilities.createFile ? "New File" : "New File (read-only workspace)"}
                  disabled={!activeTarget.root.capabilities.createFile}
                  onClick={() => beginCreate("create-file", activeTarget.root, activeTarget.parentPath)}
                >
                  <FileSvg /> +
                </button>
                <button
                  type="button"
                  className="gxp-icon-btn"
                  aria-label="New folder"
                  title={
                    activeTarget.root.capabilities.createDirectory ? "New Folder" : "New Folder (read-only workspace)"
                  }
                  disabled={!activeTarget.root.capabilities.createDirectory}
                  onClick={() => beginCreate("create-dir", activeTarget.root, activeTarget.parentPath)}
                >
                  <FolderSvg /> +
                </button>
              </>
            )}
            <button
              type="button"
              className={`gxp-icon-btn${compactFolders ? " gxp-icon-btn-on" : ""}`}
              aria-label="Compact folders"
              aria-pressed={compactFolders}
              title={compactFolders ? "Compact single-child folders: On" : "Compact single-child folders: Off"}
              onClick={() => setCompactFolders((v) => !v)}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" fill="none">
                <path d="M2 2v8h5m-2-2 2 2-2 2M9 6h5v7H9z" />
              </svg>
            </button>
            <button
              type="button"
              className={`gxp-icon-btn${showHidden ? " gxp-icon-btn-on" : ""}`}
              aria-label="Toggle hidden files"
              aria-pressed={showHidden}
              title={showHidden ? "Hidden files: Shown" : "Hidden files: Hidden"}
              onClick={() => setShowHidden((v) => !v)}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" fill="none">
                <path d="M1 8Q8-2 15 8Q8 18 1 8Z" />
                <circle cx="8" cy="8" r="2" />
              </svg>
            </button>
            <button
              type="button"
              className="gxp-icon-btn"
              aria-label="Collapse all folders"
              title="Collapse All"
              onClick={collapseAll}
            >
              <CollapseAllSvg />
            </button>
            <button
              type="button"
              className="gxp-icon-btn"
              aria-label="Refresh Explorer"
              title="Refresh"
              onClick={refreshAll}
            >
              <RefreshSvg />
            </button>
            {canMount && (
              <button
                type="button"
                className="gxp-icon-btn"
                aria-label="Open local folder"
                title="Open local folder"
                onClick={() => void mountFolder()}
              >
                <FolderSvg open />
              </button>
            )}
            {headerActions}
          </div>

          {/* Inline Create Form (shown above tree when creating inside a directory) */}
          {inlineOp && (inlineOp.kind === "create-file" || inlineOp.kind === "create-dir") && (
            <form
              className="gxp-inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                void commitInlineOp();
              }}
            >
              <label className="gxp-inline-label">
                {inlineOp.kind === "create-file" ? "New file" : "New folder"} in{" "}
                <code>{inlineOp.parentPath || inlineOp.root.name}</code>:
              </label>
              <div className="gxp-inline-row">
                <input
                  ref={inlineInputRef}
                  autoFocus
                  type="text"
                  className="gxp-inline-input"
                  aria-label={inlineOp.kind === "create-file" ? "New file name" : "New folder name"}
                  value={inlineValue}
                  disabled={inlineBusy}
                  onChange={(e) => {
                    setInlineValue(e.target.value);
                    setInlineErr(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setInlineOp(null);
                  }}
                />
                <button type="submit" className="gxp-btn gxp-btn-primary" disabled={inlineBusy}>
                  Create
                </button>
                <button type="button" className="gxp-btn" onClick={() => setInlineOp(null)}>
                  Cancel
                </button>
              </div>
              {inlineErr && (
                <div className="gxp-inline-err" role="alert">
                  {inlineErr}
                </div>
              )}
            </form>
          )}

          {roots.length === 0 ? (
            <div className="gxp-empty">
              {emptyState ?? (
                <>
                  <p className="gxp-empty-title">No workspace selected</p>
                  <p className="gxp-empty-hint">Select a workspace or open a local folder to explore its files.</p>
                </>
              )}
            </div>
          ) : (
            <div
              ref={treeRef}
              className="gxp-tree"
              role="tree"
              aria-label="Workspace files"
              tabIndex={0}
              aria-activedescendant={rows[activeRowIndex] ? `gxp-row-${rows[activeRowIndex]!.key}` : undefined}
              onKeyDown={onTreeKeyDown}
              onScroll={(e) => {
                const top = e.currentTarget.scrollTop;
                explorerScrollTopRef.current = top;
                if (virtualized) setTreeScrollTop(top);
              }}
              onContextMenu={(e) => {
                if (e.target === e.currentTarget && roots[0]) {
                  e.preventDefault();
                  setContextMenu({ kind: "empty", x: e.clientX, y: e.clientY, root: roots[0] });
                }
              }}
            >
              {topSpacer > 0 && <div style={{ height: topSpacer }} aria-hidden="true" />}
              {visibleSlice.map((row, localIdx) => {
                const idx = startIdx + localIdx;
                const isSelected = idx === activeRowIndex && (selectedId === null || rowHoldsId(row, selectedId));
                const isDir = row.kind === "directory" || row.kind === "root";
                const isRenaming =
                  inlineOp?.kind === "rename" &&
                  inlineOp.root.id === row.root.id &&
                  inlineOp.root.environmentId === row.root.environmentId &&
                  inlineOp.targetPath === row.path;
                const isCut =
                  clipboard?.mode === "cut" && clipboard.root.id === row.root.id && clipboard.path === row.path;

                return (
                  <div key={row.key}>
                    <div
                      id={`gxp-row-${row.key}`}
                      role="treeitem"
                      aria-level={row.depth + 1}
                      aria-selected={isSelected}
                      {...(isDir ? { "aria-expanded": Boolean(row.expanded) } : {})}
                      draggable={row.kind !== "root"}
                      onDragStart={(e) => {
                        if (row.kind === "file") {
                          e.dataTransfer.setData("application/x-cognate-file", row.path);
                        }
                        e.dataTransfer.setData(
                          "application/x-godspeed-explorer-item",
                          JSON.stringify({
                            environmentId: row.root.environmentId,
                            rootId: row.root.id,
                            path: row.path,
                          }),
                        );
                      }}
                      onDragOver={(e) => {
                        if (row.root.capabilities.move && (row.kind === "directory" || row.kind === "root")) {
                          e.preventDefault();
                          if (dropTargetId !== row.key) setDropTargetId(row.key);
                        }
                      }}
                      onDragLeave={() => {
                        if (dropTargetId === row.key) setDropTargetId(null);
                      }}
                      onDrop={(e) => void handleDropOnRow(e, row)}
                      className={`gxp-row${row.kind === "root" ? " gxp-row-root" : ""}${isSelected ? " gxp-row-selected" : ""}${dropTargetId === row.key ? " gxp-row-drop" : ""}${isCut ? " gxp-row-cut" : ""}`}
                      style={{ paddingLeft: 6 + row.depth * 14 }}
                      onClick={() => {
                        setSelectedId(row.key);
                        activateRow(row);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setSelectedId(row.key);
                        setContextMenu({ kind: "row", x: e.clientX, y: e.clientY, row });
                      }}
                    >
                      <span className="gxp-chev">{isDir ? <ChevronSvg open={Boolean(row.expanded)} /> : null}</span>
                      <span className="gxp-ico">
                        {isDir ? (
                          <FolderSvg open={Boolean(row.expanded)} />
                        ) : fileGlyph(row.name) ? (
                          <span className="gxp-glyph">{fileGlyph(row.name)}</span>
                        ) : (
                          <FileSvg />
                        )}
                      </span>

                      {isRenaming ? (
                        <form
                          className="gxp-rename-form"
                          onClick={(e) => e.stopPropagation()}
                          onSubmit={(e) => {
                            e.preventDefault();
                            void commitInlineOp();
                          }}
                        >
                          <input
                            ref={inlineInputRef}
                            autoFocus
                            type="text"
                            className="gxp-rename-input"
                            aria-label="Rename resource"
                            value={inlineValue}
                            disabled={inlineBusy}
                            onChange={(e) => {
                              setInlineValue(e.target.value);
                              setInlineErr(null);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") {
                                e.stopPropagation();
                                setInlineOp(null);
                              }
                            }}
                            onBlur={() => {
                              if (!inlineBusy) void commitInlineOp();
                            }}
                          />
                        </form>
                      ) : row.segments ? (
                        <span className="gxp-name gxp-compact" title={row.path}>
                          {row.segments.map((seg, si) => (
                            <span key={seg.resourceId} className="gxp-seg-wrap">
                              {si > 0 && <span className="gxp-seg-sep">/</span>}
                              <button
                                type="button"
                                className="gxp-seg"
                                title={seg.path}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSelectedId(seg.resourceId);
                                  toggleDir(row.root, seg.path);
                                }}
                              >
                                {seg.name}
                              </button>
                            </span>
                          ))}
                        </span>
                      ) : (
                        <span className="gxp-name" title={row.path || row.root.rootPath || row.name}>
                          {row.name}
                        </span>
                      )}

                      {row.kind === "root" && row.root.environmentLabel && (
                        <span className="gxp-badge gxp-badge-env">{row.root.environmentLabel}</span>
                      )}
                      {row.kind === "root" && row.root.readOnly && (
                        <span className="gxp-badge gxp-badge-ro" title="Read-only under current authority">
                          RO
                        </span>
                      )}
                      {row.kind === "symlink" && (
                        <span className="gxp-badge gxp-badge-sym" title="Symbolic link (not followed)">
                          link
                        </span>
                      )}
                      {row.gitStatus && (
                        <span
                          className={`gxp-git gxp-git-${row.gitStatus.toLowerCase()}`}
                          title={`Git status: ${row.gitStatus}`}
                        >
                          {row.gitStatus}
                        </span>
                      )}
                    </div>

                    {isRenaming && inlineErr && (
                      <div className="gxp-row-hint gxp-err" role="alert" style={{ paddingLeft: 32 + row.depth * 14 }}>
                        {inlineErr}
                      </div>
                    )}
                    {isDir && row.expanded && row.loading && !dirs[row.key]?.entries && (
                      <div className="gxp-row-hint" style={{ paddingLeft: 32 + row.depth * 14 }}>
                        Loading…
                      </div>
                    )}
                    {isDir && row.expanded && row.error && (
                      <div className="gxp-row-hint gxp-err" role="alert" style={{ paddingLeft: 32 + row.depth * 14 }}>
                        {row.error}{" "}
                        <button type="button" className="gxp-link" onClick={() => void loadDir(row.root, row.path)}>
                          Retry
                        </button>
                      </div>
                    )}
                    {isDir && row.expanded && dirs[row.key]?.entries?.length === 0 && !row.loading && !row.error && (
                      <div className="gxp-row-hint" style={{ paddingLeft: 32 + row.depth * 14 }}>
                        Empty folder
                      </div>
                    )}
                    {isDir && row.expanded && row.truncated && (
                      <div className="gxp-row-hint" style={{ paddingLeft: 32 + row.depth * 14 }}>
                        Listing truncated
                      </div>
                    )}
                  </div>
                );
              })}
              {bottomSpacer > 0 && <div style={{ height: bottomSpacer }} aria-hidden="true" />}
              {filter && rows.every((r) => r.kind === "root") && (
                <div className="gxp-empty">
                  <p className="gxp-empty-title">No matching files in loaded folders</p>
                </div>
              )}
            </div>
          )}
        </div>
      ) : activeTab ? (
        <div
          ref={viewerRef}
          className="gxp-viewer"
          onScrollCapture={(e) => {
            docScrollMapRef.current.set(activeTab.id, (e.target as HTMLElement).scrollTop);
          }}
        >
          <div className="gxp-vbar">
            <span className="gxp-lang">{activeTab.data?.language ?? "text"}</span>
            {activeTab.environmentLabel && (
              <span className="gxp-badge gxp-badge-env">{activeTab.environmentLabel}</span>
            )}
            {activeDocRoot?.readOnly && <span className="gxp-badge gxp-badge-ro">RO</span>}
            <span className="gxp-vpath" title={`${activeTab.rootName}/${activeTab.path}`}>
              {activeTab.path}
            </span>
            {activeDocRoot && (
              <button
                type="button"
                className="gxp-icon-btn"
                aria-label="Reveal in Explorer"
                title="Reveal in Explorer"
                onClick={() => void revealInExplorer(activeDocRoot, activeTab.path)}
              >
                <RevealSvg />
              </button>
            )}
            {activeDocRoot && (
              <button
                type="button"
                className="gxp-icon-btn"
                aria-label="Reload file"
                title="Reload"
                onClick={() => void openDocument(activeDocRoot, activeTab.path, true)}
              >
                <RefreshSvg />
              </button>
            )}
            <label className="gxp-wrap">
              <input
                type="checkbox"
                checked={wrap}
                onChange={(e) =>
                  setNowrap((prev) => {
                    const next = new Set(prev);
                    if (e.target.checked) next.delete(activeTab.id);
                    else next.add(activeTab.id);
                    return next;
                  })
                }
              />{" "}
              Wrap
            </label>
            <button
              type="button"
              className="gxp-icon-btn"
              aria-label="Copy file contents"
              title={copiedKey === activeTab.id ? "Copied" : "Copy contents"}
              disabled={!activeTab.data?.text}
              onClick={() => {
                if (activeTab.data?.text) void copyText(activeTab.data.text, activeTab.id, "Copied file contents");
              }}
            >
              {copiedKey === activeTab.id ? "✓" : <CopySvg />}
            </button>
            {!activeTab.data?.readOnly &&
              activeDocRoot?.capabilities.write &&
              activeTab.data &&
              !activeTab.data.binary &&
              !activeTab.data.truncated &&
              (isEditingActive ? (
                <>
                  <button
                    type="button"
                    className="gxp-btn gxp-btn-primary"
                    disabled={!!savingTabId || activeDraft?.text === activeTab.data.text}
                    onClick={() => void saveDocument(activeTab)}
                  >
                    {savingTabId === activeTab.id ? "Saving…" : "Save"}
                  </button>
                  <button type="button" className="gxp-btn" onClick={() => setEditingTabId(null)}>
                    Reader
                  </button>
                  <button
                    type="button"
                    className="gxp-btn"
                    onClick={() => {
                      setOpError(null);
                      setDrafts((prev) => {
                        const next = { ...prev };
                        delete next[activeTab.id];
                        return next;
                      });
                      setEditingTabId(null);
                    }}
                  >
                    Revert
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="gxp-btn"
                  onClick={() => {
                    setDrafts((prev) => ({
                      ...prev,
                      // A new edit session starts from the version on screen; a restored draft keeps its own.
                      [activeTab.id]: prev[activeTab.id] ?? newDraft(activeTab.data?.text ?? "", activeTab.data?.version),
                    }));
                    setEditingTabId(activeTab.id);
                  }}
                >
                  Edit
                </button>
              ))}
            {!activeDocRoot?.capabilities.write &&
              activeDocRoot?.environmentId === "local" &&
              onEditReadOnlyLocal &&
              activeTab.data &&
              !activeTab.data.binary &&
              !activeTab.data.truncated && (
                <button
                  type="button"
                  className="gxp-btn"
                  title="Choose the matching file on your device to authorize editing"
                  onClick={() =>
                    void Promise.resolve(
                      onEditReadOnlyLocal({
                        name: activeTab.name,
                        path: activeTab.path,
                        text: activeTab.data?.text ?? "",
                      }),
                    ).then((ok) => {
                      if (ok) showDevice(true);
                    })
                  }
                >
                  Edit
                </button>
              )}
          </div>

          {activeTab.deleted && (
            <div className="gxp-banner gxp-banner-error" role="alert">
              <span>This resource was deleted or moved on disk.</span>
              <button type="button" className="gxp-btn" onClick={() => closeTab(activeTab.id)}>
                Close tab
              </button>
            </div>
          )}
          {activeTab.stale && !activeTab.deleted && activeDocRoot && (
            <div className="gxp-banner gxp-banner-info" role="status">
              <span>File changed on disk.</span>
              <button
                type="button"
                className="gxp-btn"
                onClick={() => void openDocument(activeDocRoot, activeTab.path, true)}
              >
                Reload
              </button>
            </div>
          )}

          {activeTab.error ? (
            <div className="gxp-banner gxp-banner-error" role="alert">
              <span>{activeTab.error}</span>
              {activeDocRoot && (
                <button
                  type="button"
                  className="gxp-btn"
                  onClick={() => void openDocument(activeDocRoot, activeTab.path, true)}
                >
                  Retry
                </button>
              )}
            </div>
          ) : !activeDocRoot ? (
            <p role="alert">Source folder unavailable. Close this tab or reconnect the original workspace.</p>
          ) : activeTab.loading || !activeTab.data ? (
            <p className="gxp-row-hint">Loading…</p>
          ) : activeTab.data.binary ? (
            <div className="gxp-empty">
              <p className="gxp-empty-title">Binary file</p>
              <p className="gxp-empty-hint">{activeTab.data.size.toLocaleString()} bytes, not shown.</p>
            </div>
          ) : isEditingActive ? (
            <CodeView
              text={activeDraft!.text}
              label={`Edit ${activeTab.name}`}
              language={activeTab.data.language}
              onChange={(next) =>
                setDrafts((prev) => ({ ...prev, [activeTab.id]: typeInto(prev[activeTab.id], next, activeTab.data?.version) }))
              }
              onSave={() => void saveDocument(activeTab)}
            />
          ) : (
            <>
              {activeTab.data.truncated && <p className="gxp-row-hint gxp-err">Truncated at 512 KiB</p>}
              <SourceReader
                key={activeTab.id}
                source={{
                  rootId: activeTab.rootId,
                  environmentId: activeTab.environmentId,
                  path: activeTab.path,
                  name: activeTab.name,
                  start: 0,
                  end: 0,
                }}
                text={activeTab.data.text ?? ""}
                language={activeTab.data.language}
                wrap={wrap}
                passage={activeDocPassage}
                insert={activeTab.data.truncated ? undefined : onHighlight}
                discuss={activeTab.data.truncated ? undefined : onDiscuss}
              />
            </>
          )}
        </div>
      ) : null}

      {/* Context Menu */}
      {contextMenu && (
        <div
          ref={menuRef}
          className="gxp-menu"
          role="menu"
          style={{
            left: Math.min(contextMenu.x, (typeof window === "undefined" ? 800 : window.innerWidth) - 200),
            top: Math.min(contextMenu.y, (typeof window === "undefined" ? 600 : window.innerHeight) - 260),
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {contextMenu.kind === "row" && (
            <>
              {contextMenu.row.kind === "file" && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setContextMenu(null);
                    void openDocument(contextMenu.row.root, contextMenu.row.path);
                  }}
                >
                  Open
                </button>
              )}
              {(contextMenu.row.kind === "directory" || contextMenu.row.kind === "root") && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!contextMenu.row.root.capabilities.createFile}
                    onClick={() => {
                      setContextMenu(null);
                      beginCreate("create-file", contextMenu.row.root, contextMenu.row.path);
                    }}
                  >
                    New File… {!contextMenu.row.root.capabilities.createFile && "(read-only)"}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!contextMenu.row.root.capabilities.createDirectory}
                    onClick={() => {
                      setContextMenu(null);
                      beginCreate("create-dir", contextMenu.row.root, contextMenu.row.path);
                    }}
                  >
                    New Folder… {!contextMenu.row.root.capabilities.createDirectory && "(read-only)"}
                  </button>
                  {clipboard && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={
                        clipboard.mode === "copy"
                          ? !contextMenu.row.root.capabilities.copy
                          : !contextMenu.row.root.capabilities.move
                      }
                      onClick={() => {
                        setContextMenu(null);
                        void pasteInto(contextMenu.row.root, contextMenu.row.path);
                      }}
                    >
                      Paste {baseName(clipboard.path)}
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setContextMenu(null);
                      void loadDir(contextMenu.row.root, contextMenu.row.path);
                    }}
                  >
                    Refresh
                  </button>
                </>
              )}
              {contextMenu.row.kind !== "root" && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!contextMenu.row.root.capabilities.rename}
                    onClick={() => {
                      setContextMenu(null);
                      beginRename(contextMenu.row);
                    }}
                  >
                    Rename {!contextMenu.row.root.capabilities.rename && "(read-only)"}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!contextMenu.row.root.capabilities.copy}
                    onClick={() => {
                      setContextMenu(null);
                      setClipboard({
                        mode: "copy",
                        root: contextMenu.row.root,
                        path: contextMenu.row.path,
                        kind: contextMenu.row.kind as "file" | "directory" | "symlink",
                      });
                      flashNotice(`Copied ${baseName(contextMenu.row.path)} to clipboard`);
                    }}
                  >
                    Copy {!contextMenu.row.root.capabilities.copy && "(read-only)"}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!contextMenu.row.root.capabilities.move}
                    onClick={() => {
                      setContextMenu(null);
                      setClipboard({
                        mode: "cut",
                        root: contextMenu.row.root,
                        path: contextMenu.row.path,
                        kind: contextMenu.row.kind as "file" | "directory" | "symlink",
                      });
                      flashNotice(`Cut ${baseName(contextMenu.row.path)}`);
                    }}
                  >
                    Cut {!contextMenu.row.root.capabilities.move && "(read-only)"}
                  </button>
                </>
              )}
              <div className="gxp-menu-sep" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setContextMenu(null);
                  void copyText(absolutePathFor(contextMenu.row.root, contextMenu.row.path), "copy-abs", "Copied path");
                }}
              >
                Copy Path
              </button>
              {contextMenu.row.kind !== "root" && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setContextMenu(null);
                    void copyText(contextMenu.row.path, "copy-rel", "Copied relative path");
                  }}
                >
                  Copy Relative Path
                </button>
              )}
              {contextMenu.row.kind !== "root" && (
                <>
                  <div className="gxp-menu-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="gxp-menu-danger"
                    disabled={!contextMenu.row.root.capabilities.delete}
                    onClick={() => {
                      setContextMenu(null);
                      setDeleteConfirm({
                        root: contextMenu.row.root,
                        path: contextMenu.row.path,
                        name: baseName(contextMenu.row.path),
                        kind: contextMenu.row.kind as "file" | "directory" | "symlink",
                      });
                    }}
                  >
                    Delete {!contextMenu.row.root.capabilities.delete && "(read-only)"}
                  </button>
                </>
              )}
            </>
          )}

          {contextMenu.kind === "empty" && (
            <>
              <button
                type="button"
                role="menuitem"
                disabled={!contextMenu.root.capabilities.createFile}
                onClick={() => {
                  setContextMenu(null);
                  beginCreate("create-file", contextMenu.root, "");
                }}
              >
                New File… {!contextMenu.root.capabilities.createFile && "(read-only)"}
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!contextMenu.root.capabilities.createDirectory}
                onClick={() => {
                  setContextMenu(null);
                  beginCreate("create-dir", contextMenu.root, "");
                }}
              >
                New Folder… {!contextMenu.root.capabilities.createDirectory && "(read-only)"}
              </button>
              {clipboard && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setContextMenu(null);
                    void pasteInto(contextMenu.root, "");
                  }}
                >
                  Paste {baseName(clipboard.path)}
                </button>
              )}
              <div className="gxp-menu-sep" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setContextMenu(null);
                  refreshAll();
                }}
              >
                Refresh
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setContextMenu(null);
                  collapseAll();
                }}
              >
                Collapse All
              </button>
            </>
          )}

          {contextMenu.kind === "tab" && (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setContextMenu(null);
                  closeTab(contextMenu.tab.id);
                }}
              >
                Close
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setContextMenu(null);
                  closeOtherTabs(contextMenu.tab.id);
                }}
              >
                Close Others
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setContextMenu(null);
                  closeTabsToRight(contextMenu.tab.id);
                }}
              >
                Close to the Right
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setContextMenu(null);
                  closeAllTabs();
                }}
              >
                Close All
              </button>
              <div className="gxp-menu-sep" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setContextMenu(null);
                  const r = rootByKey.get(rootKeyOf(contextMenu.tab.environmentId, contextMenu.tab.rootId));
                  if (r) void revealInExplorer(r, contextMenu.tab.path);
                }}
              >
                Reveal in Explorer
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setContextMenu(null);
                  const r = rootByKey.get(rootKeyOf(contextMenu.tab.environmentId, contextMenu.tab.rootId));
                  void copyText(
                    r ? absolutePathFor(r, contextMenu.tab.path) : contextMenu.tab.path,
                    "copy-tab-abs",
                    "Copied path",
                  );
                }}
              >
                Copy Path
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setContextMenu(null);
                  void copyText(contextMenu.tab.path, "copy-tab-rel", "Copied relative path");
                }}
              >
                Copy Relative Path
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
