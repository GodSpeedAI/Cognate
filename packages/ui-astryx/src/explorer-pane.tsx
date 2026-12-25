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
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { DocumentEditor, isMarkdown } from "./DocumentEditor.tsx";
import { fromMarkdown } from "./markdown.ts";
import { Reading } from "./prose.tsx";
import { describe, revision, SourceReader, type FileSelection, type Passage } from "./Sources.tsx";
import { rangeInSource } from "./rendered-range.ts";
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
  parseResourceId,
  resourceIdPrefix,
  rootKeyOf,
  rowHoldsId,
  savePersistedExplorerState,
  validateEntryName,
  type ExplorerEntry,
  type ExplorerRoot,
  type ExplorerRow,
  type GitFileStatus,
  type OpenDocumentTab,
  type PersistedExplorerState,
  type ResourceId,
} from "./explorer-model.ts";
import {
  activeTabs,
  canSave,
  draftsOf,
  holdsWork,
  moveBlock,
  deleteBlock,
  captureInstances,
  needsRead,
  needsUnloadWarning,
  openOutcome,
  ownsRead,
  tabsOf,
  WorkspaceStore,
  type ScopeKey,
  type TabModel,
  type Ticket,
} from "./explorer-workspace-model.ts";

const EMPTY_DIRS: Readonly<Record<ResourceId, import("./explorer-workspace-model.ts").DirModel>> = {};
const NO_TABS: readonly TabModel[] = [];
const ROW_HEIGHT = 26;
const VIRTUALIZE_THRESHOLD = 120;
const OVERSCAN = 15;
const FILTER_DEBOUNCE_MS = 120;
const MAX_TABS = 24;

// Hydration-aware reads. A never-notifying store gives useSyncExternalStore exactly the split the
// browser-only values need: the server snapshot serves the server render and the first hydration
// render, the client snapshot serves a client-only mount, and React re-reads once hydration is done.
const subscribeNever = (): (() => void) => () => {};
const readHydrated = (): boolean => true;
const readUnhydrated = (): boolean => false;
const readNoSavedState = (): PersistedExplorerState | undefined => undefined;
// Stands in as the store's scope while a hydrating mount has not adopted the saved workspace yet.
// Real scope keys always carry the `godspeed.explorer.v1:` prefix, so this never collides.
const HOLDING_SCOPE = "godspeed.explorer.v1-holding";

const isDirtyTab = (t: TabModel) => t.draft !== undefined && t.draft.text !== t.data?.text;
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

const line = { width: 14, height: 14, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;
const WrapSvg = () => <svg {...line}><path d="M2 4h12M2 8h9.5a2.25 2.25 0 0 1 0 4.5H8M9.5 11 8 12.5 9.5 14M2 12.5h3" /></svg>;
const DeviceSvg = () => <svg {...line}><rect x="2.5" y="3" width="11" height="7.5" rx="1.2" /><path d="M1.5 13h13" /></svg>;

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

export interface ExplorerReloadSignal {
  readonly rootId: string;
  readonly environmentId?: string | undefined;
  readonly path: string;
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
    | ((file: {
        readonly name: string;
        readonly path: string;
        readonly text: string;
        readonly rootId: string;
        readonly environmentId: string;
      }) => Promise<boolean>)
    | undefined;
  /** Optional extra toolbar/empty-state buttons (e.g. "Open Folder", "Device Files"). */
  readonly headerActions?: ReactNode | undefined;
  /** Optional empty-state content when `roots` is empty. */
  readonly emptyState?: ReactNode | undefined;
  /** Signal that an external save finished: names `{ rootId, environmentId?, path }` to reload/stale only that document (or a legacy counter for the active document). */
  readonly reloadSignal?: ExplorerReloadSignal | number | undefined;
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
  /** A file's revision when the question was asked: conditional where supported, or "path-only" when declared by the provider. */
  readonly revision?: "pending" | "failed" | "path-only" | { readonly version?: string | undefined } | undefined;
};

/** The one root an open request names: by environment when given, else the only root with that id. */
function resolveOpenRoot(roots: readonly ExplorerRoot[], req: ExplorerOpenRequest): ExplorerRoot | undefined {
  const matches = roots.filter((r) => r.id === req.rootId && (!req.environmentId || r.environmentId === req.environmentId));
  return matches.length === 1 ? matches[0] : undefined;
}

type OpenResult = "present" | "limit" | "dirty" | "loaded";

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
  // The picker exists only in browsers that have it, but a hydrating mount must not show the button
  // while it is still keeping the server markup: the server rendered none. `hydrated` is false on the
  // server and through the first hydration render, true immediately for a client-only mount.
  const hydrated = useSyncExternalStore(subscribeNever, readHydrated, readUnhydrated);
  const canMount = hydrated && "showDirectoryPicker" in window;
  async function mountFolder() {
    // The result belongs to the workspace visit that asked for it: checked after every await, before anything is published.
    const ticket = store.ticket();
    try {
      const handle = await (
        window as unknown as { showDirectoryPicker(): Promise<BrowserDirectoryHandle> }
      ).showDirectoryPicker();
      if (!store.current(ticket)) return;
      for (const existing of [...handles.current.values()]) {
        const same = await handle.isSameEntry?.(existing);
        if (!store.current(ticket)) return;
        if (same) {
          flashNotice("Folder already open");
          return;
        }
      }
      if (!store.current(ticket)) return;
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
      if ((error as Error).name !== "AbortError") store.commit(ticket, () => setOpError(errText(error)));
    }
  }
  const storageKey = persistenceKey ? `godspeed.explorer.v1:${persistenceKey}` : undefined;
  // The saved workspace joins the first render only when no server markup is kept: on the server and
  // through the first hydration render the read answers nothing (the server had no storage), React
  // re-reads the client snapshot right after hydration, and a client-only mount reads storage during
  // its first render. The value is cached per key: getSnapshot must return the same reference until
  // the key changes.
  const savedRef = useRef<{ key: ScopeKey | null; value: PersistedExplorerState | undefined }>({ key: null, value: undefined });
  const readSaved = useCallback((): PersistedExplorerState | undefined => {
    if (savedRef.current.key !== storageKey) {
      savedRef.current = { key: storageKey, value: storageKey ? loadPersistedExplorerState(storageKey) : undefined };
    }
    return savedRef.current.value;
  }, [storageKey]);
  const restored = useSyncExternalStore(subscribeNever, readSaved, readNoSavedState);

  // The one model of tabs, drafts, saves and listings. Every async result is an event addressed to the scope
  // that started it; nothing below writes that state any other way.
  const storeRef = useRef<WorkspaceStore | null>(null);
  if (!storeRef.current) {
    // A mount that is keeping server markup starts on the holding scope: its saved workspace is
    // adopted by the scope effect below after hydration, never during the render that must still
    // match the server HTML. A client-only mount seeds the real scope here, without a flash.
    const initial = !hydrated && storageKey !== undefined ? HOLDING_SCOPE : storageKey;
    storeRef.current = new WorkspaceStore(initial, restored?.openTabs ?? [], { activeTabId: restored?.activeTabId, selectedId: restored?.selectedId });
  }
  const store = storeRef.current;
  const model = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const scopeModel = model.scopes.get(model.active);
  const dirs = scopeModel?.dirs ?? EMPTY_DIRS;
  const openTabs: readonly TabModel[] = scopeModel?.tabs ?? NO_TABS;
  const drafts = useMemo(() => draftsOf(openTabs), [openTabs]);
  const gate = store;
  const [expanded, setExpanded] = useState<ReadonlySet<ResourceId>>(() => new Set(restored?.expanded ?? []));
  // The shown tab and the selection live in the scope model, so a settled move remaps them with their tab.
  const selectedId = scopeModel?.selectedId ?? null;
  const setSelectedId = useCallback(
    (v: ResourceId | null | ((cur: ResourceId | null) => ResourceId | null)) => {
      const scope = store.active;
      const cur = store.getSnapshot().scopes.get(scope)?.selectedId ?? null;
      store.dispatch({ t: "Select", scope, id: typeof v === "function" ? v(cur) : v });
    },
    [store],
  );
  const [filterInput, setFilterInput] = useState(() => restored?.filter ?? "");
  const [filter, setFilter] = useState(() => restored?.filter ?? "");
  const [showHidden, setShowHidden] = useState(() => restored?.showHidden ?? true);
  const [compactFolders, setCompactFolders] = useState(() => restored?.compactFolders ?? true);

  const activeTabId = scopeModel?.activeTabId ?? null;
  const setActiveTabId = useCallback(
    (v: ResourceId | null | ((cur: ResourceId | null) => ResourceId | null)) => {
      const scope = store.active;
      const cur = store.getSnapshot().scopes.get(scope)?.activeTabId ?? null;
      store.dispatch({ t: "Activate", scope, id: typeof v === "function" ? v(cur) : v });
    },
    [store],
  );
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
  // Scroll preservation for Explorer tree & per-document viewport
  const explorerScrollTopRef = useRef<number>(restored?.scrollTop ?? 0);
  const treeRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const docTabsRef = useRef<HTMLDivElement>(null);
  const docScrollMapRef = useRef<Map<ResourceId, number>>(new Map());
  const [treeScrollTop, setTreeScrollTop] = useState(0);
  const [treeViewportH, setTreeViewportH] = useState(480);

  // Mounted-folder roots and handles of scopes that were left. Handles stay in memory, never in storage.
  const deviceByScope = useRef(new Map<ScopeKey, { folders: ExplorerRoot[]; handles: Map<string, BrowserDirectoryHandle> }>());
  const foldersRef = useRef<readonly ExplorerRoot[]>([]);
  foldersRef.current = folders;
  const loadedRootsRef = useRef<Set<string>>(new Set());

  // Debounce filter input
  useEffect(() => {
    const t = setTimeout(() => setFilter(filterInput), FILTER_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [filterInput]);

  // Persistence scope changes (e.g. switching Cognate workspace). The model keeps every scope's tabs, drafts and
  // saves; only what the screen shows is reset here. Mounted-folder handles are kept per scope, in memory.
  useEffect(() => {
    if (store.active === storageKey) return;
    const previousScope = store.active;
    if (previousScope !== HOLDING_SCOPE) {
      deviceByScope.current.set(previousScope, { folders: [...foldersRef.current], handles: new Map(handles.current) });
    }
    loadedRootsRef.current = new Set();
    const next = storageKey ? loadPersistedExplorerState(storageKey) : undefined;
    store.dispatch({
      t: "SwitchScope",
      to: storageKey,
      initial: next?.openTabs ?? [],
      seed: { activeTabId: next?.activeTabId, selectedId: next?.selectedId },
    });
    const device = deviceByScope.current.get(storageKey);
    handles.current.clear();
    for (const [id, h] of device?.handles ?? []) handles.current.set(id, h);
    setFolders(device?.folders ?? []);
    showDevice(false);
    setExpanded(new Set(next?.expanded ?? []));
    setFilterInput(next?.filter ?? "");
    setFilter(next?.filter ?? "");
    setShowHidden(next?.showHidden ?? true);
    setCompactFolders(next?.compactFolders ?? true);
    setGitStatusByResource({});
    setInlineOp(null);
    setContextMenu(null);
    setDeleteConfirm(null);
    setEditingTabId(null);
    docScrollMapRef.current.clear();
    setClipboard(null);
    setOpError(null);
    setStatusNotice(null);
    explorerScrollTopRef.current = next?.scrollTop ?? 0;
  }, [storageKey]);

  // Persist scoped state
  useEffect(() => {
    if (!storageKey || store.active !== storageKey) return;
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

  /**
   * List a directory for the shown scope, or for the scope a caller started in when it passes one.
   * The scope is taken from the argument count, not a default parameter: an explicit `undefined` is
   * the unkeyed scope and must never be read as "whatever is shown now".
   */
  const loadDir = useCallback(
    async (...args: [root: ExplorerRoot, relPath: string] | [root: ExplorerRoot, relPath: string, scope: ScopeKey]) => {
      const [root, relPath] = args;
      const scope: ScopeKey = args.length === 3 ? args[2] : store.active;
      // No listing is started for a scope that is not shown: it is listed afresh when it is entered.
      if (scope !== store.active) return;
      const norm = normalizeRelPath(relPath);
      const dir = makeResourceId(root.environmentId, root.id, norm);
      const token = store.begin({ t: "ListStarted", scope, dir });
      if (token === undefined) return;
      try {
        const res = await fs.list(root, norm);
        store.dispatch({ t: "ListDone", scope, dir, token, entries: res.entries, truncated: res.truncated });
      } catch (e) {
        store.dispatch({ t: "ListFailed", scope, dir, token, message: errText(e) });
      }
    },
    [fs, store],
  );

  const loadGitStatus = useCallback(
    async (root: ExplorerRoot) => {
      if (!root.capabilities.gitStatus || !fs.gitStatus) return;
      const ticket = gate.ticket();
      try {
        const map = await fs.gitStatus(root);
        gate.commit(ticket, () =>
          setGitStatusByResource((prev) => {
            // The response is this root's whole status: entries it no longer lists are clean now.
            const next: Record<ResourceId, GitFileStatus> = {};
            for (const [id, st] of Object.entries(prev)) {
              const p = parseResourceId(id as ResourceId);
              if (p.environmentId !== root.environmentId || p.rootId !== root.id) next[id as ResourceId] = st;
            }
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
    [fs, store],
  );

  // Lazy load roots only when the Files panel is visible (and after hydration adopts the real scope)
  useEffect(() => {
    if (!active || model.active === HOLDING_SCOPE) return;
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
  }, [active, model.active, roots, loadDir, loadGitStatus]);

  /** Read a document into its tab. The result is addressed to the scope and token that started the read. */
  const readTab = useCallback(
    async (root: ExplorerRoot, id: ResourceId, norm: string, scope: ScopeKey = store.active) => {
      const token = store.begin({ t: "ReadStarted", scope, id });
      if (token === undefined) return;
      try {
        const data = await fs.read(root, norm);
        store.dispatch({ t: "ReadDone", scope, id, token, data });
      } catch (e) {
        store.dispatch({ t: "ReadFailed", scope, id, token, message: errText(e) });
      }
    },
    [fs, store],
  );

  /** Open (or reload) a document. The outcome says what happened, so callers never guess from the error banner. */
  const openDocument = useCallback(
    async (root: ExplorerRoot, relPath: string, reload = false): Promise<OpenResult> => {
      const norm = normalizeRelPath(relPath);
      const id = makeResourceId(root.environmentId, root.id, norm);
      const scope = store.active;
      setActiveTabId(id);
      setSelectedId(id);
      const outcome = openOutcome(store.getSnapshot(), scope, id, reload, MAX_TABS);
      if (outcome === "present") return "present";
      if (outcome === "limit") {
        setActiveTabId(null);
        setOpError("Close a document before opening another.");
        return "limit";
      }
      if (outcome === "dirty") {
        setOpError("Save or revert your draft before reloading this file.");
        return "dirty";
      }
      if (tabsOf(store.getSnapshot(), scope).some((t) => t.id === id && t.draft && t.data)) setEditingTabId((cur) => (cur === id ? null : cur));
      store.dispatch({
        t: "Open",
        scope,
        reload,
        limit: MAX_TABS,
        tab: {
          id,
          environmentId: root.environmentId,
          rootId: root.id,
          rootName: root.name,
          environmentLabel: root.environmentLabel,
          path: norm,
          name: baseName(norm) || norm,
        },
      });
      await readTab(root, id, norm, scope);
      return "loaded";
    },
    [store, readTab],
  );

  // Never reinterpret an unmounted or remote source against the first available root.
  const handled = useRef<ExplorerOpenRequest | undefined>(undefined);
  // The root a request resolved to when it was handled; its passage binds to that root only, even if
  // the roots change while the same request object stays set.
  const [boundRequest, setBoundRequest] = useState<
    { readonly request: ExplorerOpenRequest; readonly environmentId: string; readonly rootId: string } | undefined
  >(undefined);
  useEffect(() => {
    if (!openRequest || !active || handled.current === openRequest) return;
    if (!openRequest.path) {
      handled.current = openRequest;
      showDevice(true);
      return;
    }
    const root = resolveOpenRoot(roots, openRequest);
    showDevice(false);
    if (!root) {
      setActiveTabId(null);
      setOpError("Source folder unavailable. The captured excerpt is unchanged.");
      return;
    }
    handled.current = openRequest;
    setBoundRequest({ request: openRequest, environmentId: root.environmentId, rootId: root.id });
    setOpError(null);
    setEditingTabId(null);
    void openDocument(root, openRequest.path, true);
  }, [openRequest, active, roots, openDocument]);

  // Reload or mark stale when an external save completes (`reloadSignal`).
  // A structured target `{ rootId, environmentId?, path }` marks matching tabs stale across all
  // scopes and reloads only that open document in the active scope (never an unrelated workspace).
  const lastReloadRef = useRef<ExplorerReloadSignal | number | undefined>(reloadSignal);
  useEffect(() => {
    if (reloadSignal === lastReloadRef.current) return;
    lastReloadRef.current = reloadSignal;
    if (reloadSignal === undefined) return;
    if (typeof reloadSignal === "number") {
      if (!activeTabId) return;
      const tab = openTabs.find((t) => t.id === activeTabId);
      if (!tab) return;
      const root = rootByKey.get(rootKeyOf(tab.environmentId, tab.rootId));
      if (root) void openDocument(root, tab.path, true);
      return;
    }
    store.dispatch({
      t: "ExternalChanged",
      scope: store.active,
      environmentId: reloadSignal.environmentId,
      rootId: reloadSignal.rootId,
      path: reloadSignal.path,
    });
    const norm = normalizeRelPath(reloadSignal.path);
    const root = resolveOpenRoot(roots, {
      rootId: reloadSignal.rootId,
      environmentId: reloadSignal.environmentId,
      path: norm,
    });
    if (!root) return;
    const id = makeResourceId(root.environmentId, root.id, norm);
    const tab = openTabs.find((t) => t.id === id);
    if (tab && !isDirtyTab(tab)) {
      void readTab(root, tab.id, tab.path, store.active);
    }
  }, [reloadSignal, activeTabId, openTabs, roots, rootByKey, openDocument, readTab, store]);

  // Ensure persisted or stale active tab loads its content when shown (never clobbering a dirty draft)
  useEffect(() => {
    if (!active || !activeTabId) return;
    const tab = openTabs.find((t) => t.id === activeTabId);
    if (!tab || tab.loading || tab.error || tab.deleted) return;
    if (tab.data && (!tab.stale || isDirtyTab(tab))) return;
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
        (el.querySelector(".de-write textarea,.de-page,.cv-textarea,.cv") ?? el).scrollTop = docScrollMapRef.current.get(activeTabId) ?? 0;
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
    // Reconcile currently open tabs for external modifications or deletions. Each refresh is an event
    // addressed to the scope and token it started with; a tab that is still loading takes it as its read.
    const scope = store.active;
    const ticket = store.ticket();
    for (const tab of openTabs) {
      const root = rootByKey.get(rootKeyOf(tab.environmentId, tab.rootId));
      if (!root) continue;
      const token = store.begin({ t: "RefreshStarted", scope, id: tab.id });
      if (token === undefined) continue;
      void fs
        .read(root, tab.path)
        .then((data) => store.dispatch({ t: "ReadDone", scope, id: tab.id, token, data }))
        .catch((error) => {
          // Only the read that still owns the tab may report its failure, and only to the scope that asked.
          const owned = ownsRead(store.getSnapshot(), scope, tab.id, token);
          store.dispatch({ t: "ReadFailed", scope, id: tab.id, token, message: errText(error) });
          if (owned) store.commit(ticket, () => setOpError("Could not refresh " + tab.name + ": " + errText(error)));
        });
    }
  }, [roots, expanded, loadDir, loadGitStatus, openTabs, rootByKey, fs, store]);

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
  const dirty = openTabs.filter((t) => isDirtyTab(t));
  // The page-exit warning covers every scope's unsaved work, parked drafts included; badges stay on the shown one.
  const unloadWarning = needsUnloadWarning(model);
  useEffect(() => {
    if (!unloadWarning) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unloadWarning]);
  const protect = useCallback(
    (matches: (tab: TabModel) => boolean) => {
      if (!activeTabs(store.getSnapshot()).some((t) => matches(t) && holdsWork(t))) return false;
      setOpError("Save or revert the affected drafts first.");
      return true;
    },
    [store],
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
  /** Close tabs and move the active tab to a neighbour of the first one closed when it was among them. */
  const closeTabs = useCallback(
    (ids: readonly ResourceId[], keep?: ResourceId) => {
      const scope = store.active;
      const before = tabsOf(store.getSnapshot(), scope);
      const firstIdx = Math.min(...ids.map((id) => before.findIndex((t) => t.id === id)).filter((i) => i >= 0));
      for (const id of ids) docScrollMapRef.current.delete(id);
      store.dispatch({ t: "Close", scope, ids });
      const next = tabsOf(store.getSnapshot(), scope);
      setActiveTabId((cur) => {
        if (keep !== undefined) return keep;
        if (cur === null || next.some((t) => t.id === cur)) return cur;
        if (next.length === 0) return null; // Closing the last document returns to Explorer
        return next[Math.min(Number.isFinite(firstIdx) ? firstIdx : 0, next.length - 1)]?.id ?? null;
      });
      setEditingTabId((cur) => (cur !== null && !next.some((t) => t.id === cur) ? null : cur));
    },
    [store],
  );
  const closeTab = useCallback(
    (id: ResourceId) => {
      if (protect((t) => t.id === id)) return;
      closeTabs([id]);
    },
    [protect, closeTabs],
  );

  const closeOtherTabs = useCallback(
    (keepId: ResourceId) => {
      if (protect((t) => t.id !== keepId)) return;
      closeTabs(openTabs.filter((t) => t.id !== keepId).map((t) => t.id), keepId);
    },
    [protect, closeTabs, openTabs],
  );

  const closeTabsToRight = useCallback(
    (pivotId: ResourceId) => {
      const idx = openTabs.findIndex((t) => t.id === pivotId);
      if (idx < 0) return;
      const right = openTabs.slice(idx + 1);
      if (protect((t) => right.some((r) => r.id === t.id))) return;
      closeTabs(right.map((t) => t.id));
    },
    [protect, closeTabs, openTabs],
  );

  const closeAllTabs = useCallback(() => {
    if (protect(() => true)) return;
    closeTabs(openTabs.map((t) => t.id));
    setActiveTabId(null);
    setEditingTabId(null);
  }, [protect, closeTabs, openTabs]);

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
   * Start a move: refuse it where unsaved or saving work is in the way, and reserve the affected tabs (a tab
   * under a move cannot start a save until it settles). Returns the token the commit or abort must carry.
   */
  const beginMove = useCallback(
    (ticket: Ticket, root: ExplorerRoot, from: string, to: string): number => {
      protectPath(root, from);
      const block = moveBlock(store.getSnapshot(), ticket.scope, root.environmentId, root.id, from, to);
      if (block) throw Error(block);
      const token = store.begin({ t: "MoveStarted", scope: ticket.scope, environmentId: root.environmentId, rootId: root.id, from, to });
      if (token === undefined) throw Error("Could not start the move.");
      return token;
    },
    [store, protectPath],
  );
  /**
   * The provider has moved `from` to `to`. The model learns it whichever scope is shown (the file did move) and
   * decides any collision with open destination tabs on its state at this moment, and remaps the scope's active tab
   * and selection with them. Only UI-local state (editing) and the notice follow the original visit.
   */
  const commitMove = useCallback(
    (ticket: Ticket, root: ExplorerRoot, from: string, to: string, token: number) => {
      store.dispatch({ t: "MoveCommitted", scope: ticket.scope, token, environmentId: root.environmentId, rootId: root.id, from, to });
      const idMap = store.getSnapshot().scopes.get(ticket.scope)?.lastIdMap;
      store.commit(ticket, () => {
        setEditingTabId((cur) => (cur ? (idMap?.get(cur) ?? cur) : cur));
      });
    },
    [store],
  );
  const abortMove = useCallback((ticket: Ticket, token: number) => void store.dispatch({ t: "MoveAborted", scope: ticket.scope, token }), [store]);

  // A tab that says it is loading always has a read in flight: start one for any that does not (for example
  // after a move voided the read keyed by the old path).
  useEffect(() => {
    for (const t of openTabs) {
      if (!needsRead(t)) continue;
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
    const ticket = store.ticket();
    try {
      if (inlineOp.kind === "create-file") {
        if (!fs.createFile) throw new Error("Creating files is not authorized in this workspace.");
        const newPath = joinRelPath(inlineOp.parentPath, cleanName);
        try {
          await fs.createFile(inlineOp.root, newPath, "");
        } catch (err) {
          // Whatever the failure left behind must be visible, so the parent is listed again.
          void loadDir(inlineOp.root, inlineOp.parentPath, ticket.scope);
          throw err;
        }
        await loadDir(inlineOp.root, inlineOp.parentPath, ticket.scope);
        if (!store.current(ticket)) return;
        setInlineOp(null);
        const outcome = await openDocument(inlineOp.root, newPath, true);
        store.commit(ticket, () => {
          switch (outcome) {
            case "limit":
              setOpError(`Created ${cleanName}, but it could not be opened: close a document before opening another.`);
              break;
            case "dirty":
              setOpError(`Created ${cleanName}, but its open tab has unsaved changes: save or revert them to reload it.`);
              break;
            case "loaded":
            case "present":
              flashNotice(`Created ${cleanName}`);
              break;
          }
        });
      } else if (inlineOp.kind === "create-dir") {
        if (!fs.createDirectory) throw new Error("Creating folders is not authorized in this workspace.");
        const newPath = joinRelPath(inlineOp.parentPath, cleanName);
        try {
          await fs.createDirectory(inlineOp.root, newPath);
        } catch (err) {
          void loadDir(inlineOp.root, inlineOp.parentPath, ticket.scope);
          throw err;
        }
        await loadDir(inlineOp.root, inlineOp.parentPath, ticket.scope);
        store.commit(ticket, () => {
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
        const move = beginMove(ticket, inlineOp.root, inlineOp.targetPath, nextPath);
        try {
          await fs.rename(inlineOp.root, inlineOp.targetPath, nextPath);
        } catch (err) {
          abortMove(ticket, move);
          throw err;
        }
        await loadDir(inlineOp.root, parent, ticket.scope);
        commitMove(ticket, inlineOp.root, inlineOp.targetPath, nextPath, move);
        store.commit(ticket, () => {
          setSelectedId(makeResourceId(inlineOp.root.environmentId, inlineOp.root.id, nextPath));
          setInlineOp(null);
          flashNotice(`Renamed to ${cleanName}`);
        });
      }
    } catch (e) {
      store.commit(ticket, () => setInlineErr(errText(e)));
    } finally {
      setInlineBusy(false);
    }
  }, [inlineOp, inlineBusy, inlineValue, fs, loadDir, openDocument, beginMove, commitMove, abortMove, flashNotice, store]);

  /**
   * Ask before deleting. By default a file's question is pinned to its current revision (via `fs.revision` when
   * provided, else `fs.read`), and the delete carries it so a provider refuses if the file changed since. When a
   * provider explicitly declares `deleteByPath`, deletion proceeds by path without reading content and says so.
   */
  const askDelete = useCallback(
    (root: ExplorerRoot, path: string, kind: "file" | "directory" | "symlink") => {
      const pathOnly = kind === "file" && root.capabilities.deleteByPath === true;
      const ask: DeleteConfirmState = {
        root,
        path,
        name: baseName(path),
        kind,
        revision: kind !== "file" ? undefined : pathOnly ? "path-only" : "pending",
      };
      setDeleteConfirm(ask);
      if (kind !== "file" || pathOnly) return;
      const settle = (revision: DeleteConfirmState["revision"]) =>
        setDeleteConfirm((cur) => (cur === ask ? { ...ask, revision } : cur));
      const probe = fs.revision
        ? fs.revision(root, path).then((v) => (v !== undefined ? v : fs.read(root, path).then((c) => c.version)))
        : fs.read(root, path).then((c) => c.version);
      probe.then(
        (version) => settle({ version }),
        () => settle("failed"),
      );
    },
    [fs],
  );

  // Execute confirmed delete
  const confirmDelete = useCallback(async () => {
    if (!deleteConfirm) return;
    const { root, path, kind, name, revision } = deleteConfirm;
    if (revision === "pending" || revision === "failed") return;
    setDeleteConfirm(null);
    setOpError(null);
    const ticket = store.ticket();
    try {
      if (!fs.delete) throw new Error("Deleting resources is not authorized in this workspace.");
      protectPath(root, path);
      // Unsaved work in any view of this root protects the file: every scope shares the root's one file tree.
      const block = deleteBlock(store.getSnapshot(), ticket.scope, root.environmentId, root.id, path);
      if (block) throw Error(block);
      // The delete applies to the documents open at the path now, not to one opened there while it settles.
      const insts = captureInstances(store.getSnapshot(), root.environmentId, root.id, path);
      try {
        const expectedVersion = revision === "path-only" || revision === undefined ? undefined : revision.version;
        await fs.delete(root, path, kind, expectedVersion);
      } catch (err) {
        void loadDir(root, parentRelPath(path), ticket.scope);
        throw err;
      }
      await loadDir(root, parentRelPath(path), ticket.scope);
      store.dispatch({ t: "Deleted", scope: ticket.scope, environmentId: root.environmentId, rootId: root.id, path, insts });
      store.commit(ticket, () => flashNotice(`Deleted ${name}`));
    } catch (e) {
      store.commit(ticket, () => setOpError(errText(e)));
    }
  }, [deleteConfirm, fs, loadDir, protectPath, flashNotice, store]);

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
      const ticket = store.ticket();
      try {
        if (clipboard.mode === "copy") {
          if (!destRoot.capabilities.copy || !fs.copy) throw new Error("Copying is not authorized in this workspace.");
          try {
            await fs.copy(destRoot, clipboard.path, destPath);
          } catch (err) {
            // A failed copy can leave a partial result behind: list the destination again so it is visible.
            void loadDir(destRoot, destDirPath, ticket.scope);
            throw err;
          }
          await loadDir(destRoot, destDirPath, ticket.scope);
          store.commit(ticket, () => flashNotice(`Copied ${baseName(clipboard.path)}`));
        } else {
          if (!destRoot.capabilities.move || !fs.rename) throw new Error("Moving is not authorized in this workspace.");
          const move = beginMove(ticket, destRoot, clipboard.path, destPath);
          try {
            await fs.rename(destRoot, clipboard.path, destPath);
          } catch (err) {
            abortMove(ticket, move);
            throw err;
          }
          await loadDir(destRoot, parentRelPath(clipboard.path), ticket.scope);
          await loadDir(destRoot, destDirPath, ticket.scope);
          commitMove(ticket, destRoot, clipboard.path, destPath, move);
          store.commit(ticket, () => {
            setClipboard(null);
            flashNotice(`Moved ${baseName(clipboard.path)}`);
          });
        }
      } catch (e) {
        store.commit(ticket, () => setOpError(errText(e)));
      }
    },
    [clipboard, fs, loadDir, beginMove, commitMove, abortMove, flashNotice, store],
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
      const ticket = store.ticket();
      try {
        const move = beginMove(ticket, targetRow.root, dragged.path, destPath);
        try {
          await fs.rename(targetRow.root, dragged.path, destPath);
        } catch (err) {
          abortMove(ticket, move);
          throw err;
        }
        await loadDir(targetRow.root, parentRelPath(dragged.path), ticket.scope);
        await loadDir(targetRow.root, destDir, ticket.scope);
        commitMove(ticket, targetRow.root, dragged.path, destPath, move);
        store.commit(ticket, () => flashNotice(`Moved ${baseName(dragged.path)}`));
      } catch (err) {
        store.commit(ticket, () => setOpError(errText(err)));
      }
    },
    [fs, loadDir, beginMove, commitMove, abortMove, flashNotice, store],
  );

  // Save inline document edits when root supports `fs.write`. The write carries the base the draft started from,
  // and its outcome is an event addressed to this scope and edit session, wherever the user is by then.
  const saveDocument = useCallback(
    async (tab: OpenDocumentTab) => {
      const root = rootByKey.get(rootKeyOf(tab.environmentId, tab.rootId));
      const scope = store.active;
      if (!root || !fs.write || !canSave(store.getSnapshot(), scope, tab.id)) return;
      store.dispatch({ t: "SaveStarted", scope, id: tab.id });
      const saving = tabsOf(store.getSnapshot(), scope).find((t) => t.id === tab.id)?.saving;
      if (!saving) return;
      setOpError(null);
      const ticket = store.ticket();
      try {
        const res = await fs.write(root, tab.path, saving.text, saving.base);
        store.dispatch({ t: "SaveDone", scope, id: tab.id, rev: saving.rev, version: res?.version });
        store.commit(ticket, () => {
          const left = tabsOf(store.getSnapshot(), scope).find((t) => t.id === tab.id);
          if (!left?.draft) setEditingTabId((cur) => (cur === tab.id ? null : cur));
          flashNotice(`Saved ${tab.name}`);
        });
      } catch (e) {
        store.dispatch({ t: "SaveFailed", scope, id: tab.id, rev: saving.rev, message: errText(e) });
        store.commit(ticket, () => {
          // The open document states its own failed save. The pane speaks only when that document is not the one shown.
          const left = store.getSnapshot().scopes.get(scope);
          if (left?.activeTabId === tab.id && left.tabs.some((t) => t.id === tab.id && t.saveError)) return;
          setOpError(`Could not save ${tab.name}: ${errText(e)}`);
        });
      }
    },
    [rootByKey, fs, flashNotice, store],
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
        askDelete(row.root, row.path, row.kind);
      } else {
        setOpError(`Deleting is not authorized in "${row.root.name}" (read-only).`);
      }
    }
  };

  // Determine the active target root & parent dir for toolbar "New File" / "New Folder" buttons
  const activeTarget = useMemo(() => {
    // The target is the selection itself, never the keyboard row: a hidden selection has no target, and a
    // compact folder row targets the segment that was selected.
    const selectedRow = selectedId ? rows.find((r) => rowHoldsId(r, selectedId)) : undefined;
    if (selectedRow && selectedId) {
      const parentPath =
        selectedRow.key !== selectedId
          ? parseResourceId(selectedId).relPath
          : selectedRow.kind === "directory" || selectedRow.kind === "root"
            ? selectedRow.path
            : parentRelPath(selectedRow.path);
      return { root: selectedRow.root, parentPath };
    }
    return roots[0] ? { root: roots[0], parentPath: "" } : undefined;
  }, [rows, roots, selectedId]);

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
  const requestRoot = openRequest && boundRequest?.request === openRequest ? boundRequest : undefined;
  const activeDocPassage =
    openRequest &&
    activeTab &&
    requestRoot !== undefined &&
    requestRoot.environmentId === activeTab.environmentId &&
    requestRoot.rootId === activeTab.rootId &&
    normalizeRelPath(openRequest.path) === activeTab.path
      ? openRequest.passage
      : undefined;

  const activeDraft = activeTab ? drafts[activeTab.id] : undefined;
  const [sourceView, setSourceView] = useState<Record<string, boolean>>({});
  // Each new request for a passage turns the file to its source; the person may turn it back afterwards.
  const passageShown = useRef<typeof openRequest>(undefined);
  useLayoutEffect(() => {
    if (!activeDocPassage || !activeTab || passageShown.current === openRequest) return;
    passageShown.current = openRequest;
    setSourceView((was) => ({ ...was, [activeTab.id]: true }));
  }, [activeDocPassage, activeTab, openRequest]);
  // A Markdown file opens as it reads. A saved passage needs its exact characters, so that opens the source.
  const asPage = Boolean(activeTab?.data && isMarkdown(activeTab.data.language, activeTab.name) && !(sourceView[activeTab.id] ?? Boolean(activeDocPassage)));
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
          <span className="gxp-tab-words">Explorer</span>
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
            aria-label={"Device files" + (deviceDirty ? ", unsaved changes" : "")}
            aria-selected={device}
            className={"gxp-tab gxp-device" + (device ? " gxp-tab-active" : "")}
            onClick={() => showDevice(true)}
          >
            <DeviceSvg />
            <span className="gxp-tab-words">Device files</span>{deviceDirty ? " •" : ""}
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
            {deleteConfirm.revision === "failed" && " Its current revision could not be read, so it cannot be deleted from here."}
            {deleteConfirm.revision === "path-only" && " Deletes by path without checking whether the file changed since."}
            {deleteConfirm.kind === "file" &&
              typeof deleteConfirm.revision === "object" &&
              deleteConfirm.revision.version !== undefined &&
              " Only this revision will be deleted."}
          </span>
          <div className="gxp-confirm-actions">
            <button
              type="button"
              className="gxp-btn gxp-btn-danger"
              disabled={deleteConfirm.revision === "pending" || deleteConfirm.revision === "failed"}
              onClick={() => void confirmDelete()}
            >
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
            <label className="gxp-wrap" title={wrap ? "Lines wrap to the pane" : "Lines keep their length"}>
              <WrapSvg />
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
              />
              <span className="gxp-sr">Wrap</span>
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
                    disabled={!!activeTab.saving || activeDraft?.text === activeTab.data.text}
                    onClick={() => void saveDocument(activeTab)}
                  >
                    {activeTab.saving ? "Saving…" : "Save"}
                  </button>
                  <button type="button" className="gxp-btn" onClick={() => setEditingTabId(null)}>
                    Stop editing
                  </button>
                  <button
                    type="button"
                    className="gxp-btn"
                    onClick={() => {
                      setOpError(null);
                      store.dispatch({ t: "Revert", scope: store.active, id: activeTab.id });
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
                  disabled={(activeTab.loading || activeTab.deleted) && !activeDraft}
                  onClick={() => {
                    // A new edit session starts from the version on screen; a restored draft keeps its own.
                    store.dispatch({ t: "Edit", scope: store.active, id: activeTab.id, text: activeDraft?.text ?? activeTab.data?.text ?? "" });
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
                        rootId: activeTab.rootId,
                        environmentId: activeTab.environmentId,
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

          {activeTab.saveError && activeTab.draft?.rev === activeTab.saveError.rev && (
            <div className="gxp-banner gxp-banner-error" role="alert">
              <span>Save failed: {activeTab.saveError.message}</span>
            </div>
          )}
          {activeTab.conflict && (
            <div className="gxp-banner gxp-banner-error" role="alert">
              <span>{activeTab.conflict.message}</span>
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
            <DocumentEditor
              key={activeTab.id}
              text={activeDraft!.text}
              saved={activeTab.data.text ?? ""}
              name={activeTab.name}
              language={activeTab.data.language}
              wrap={wrap}
              onChange={(next) => store.dispatch({ t: "Edit", scope: store.active, id: activeTab.id, text: next })}
              onSave={() => void saveDocument(activeTab)}
              onAsk={onDiscuss && (({ text, line }) => onDiscuss(`About ${activeTab.path}, line ${line}:\n\n${text}\n\n`))}
            />
          ) : (
            <>
              {activeTab.data.truncated && <p className="gxp-row-hint gxp-err">Truncated at 512 KiB</p>}
              {isMarkdown(activeTab.data.language, activeTab.name) && (
                <div className="de-modes gxp-reading-modes" role="group" aria-label="View">
                  {(["Read", "Source"] as const).map((m) => <button type="button" key={m} aria-pressed={(m === "Read") === asPage} onClick={() => setSourceView((was) => ({ ...was, [activeTab.id]: m === "Source" }))}>{m}</button>)}
                </div>
              )}
              {asPage ? <PageReader key={activeTab.id} name={activeTab.name} text={activeTab.data.text ?? ""}
                source={{ rootId: activeTab.rootId, environmentId: activeTab.environmentId, path: activeTab.path, name: activeTab.name, start: 0, end: 0 }}
                insert={activeTab.data.truncated ? undefined : onHighlight} discuss={activeTab.data.truncated ? undefined : onDiscuss} /> : <SourceReader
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
              />}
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
                      askDelete(contextMenu.row.root, contextMenu.row.path, contextMenu.row.kind as "file" | "directory" | "symlink");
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

/** A Markdown file as it reads. Words selected here become an excerpt of the file itself, with its place and revision. */
function PageReader({ name, text, source, insert, discuss }: { name: string; text: string; source: FileSelection["source"]; insert: ((s: FileSelection) => void) | undefined; discuss: ((q: string) => void) | undefined }) {
  const page = useRef<HTMLDivElement>(null), [at, setAt] = useState<{ x: number; y: number; range: [number, number] }>(), [hash, setHash] = useState(""), [told, tell] = useState("");
  useEffect(() => { let live = true; setHash(""); setAt(undefined); void revision(text).then((h) => { if (live) setHash(h); }, () => {}); return () => { live = false; }; }, [text]);
  useEffect(() => {
    if (!insert && !discuss) return;
    const update = () => {
      const box = page.current, sel = window.getSelection();
      if (!box || !sel?.rangeCount || sel.isCollapsed || !box.contains(sel.getRangeAt(0).startContainer) || !box.contains(sel.getRangeAt(0).endContainer)) return setAt(undefined);
      const r = sel.getRangeAt(0), range = rangeInSource(text, box, r);
      if (!range) return setAt(undefined);
      const line = r.getClientRects()[0] ?? r.getBoundingClientRect(), frame = box.getBoundingClientRect();
      const top = line.top - frame.top + box.scrollTop;
      setAt({ range, x: Math.max(8, Math.min(line.left - frame.left, box.clientWidth - 210)), y: top - 42 >= box.scrollTop ? top - 42 : r.getBoundingClientRect().bottom - frame.top + box.scrollTop + 8 });
      tell("");
    };
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, [text, insert, discuss]);
  const take = (use: (s: FileSelection) => void, said: string) => {
    if (!at || !hash) return;
    use({ source: { ...source, start: at.range[0], end: at.range[1], revision: hash }, text });
    window.getSelection()?.removeAllRanges(); setAt(undefined); tell(said);
  };
  return (
    <div ref={page} className="de-page gxp-page" tabIndex={0} role="region" aria-label={`${name}, as it reads`}>
      <MarkdownPage text={text} />
      {at && hash && (
        <div className="gxp-pick" role="toolbar" aria-label="Selected words" style={{ left: at.x, top: at.y }} onMouseDown={(e) => e.preventDefault()}>
          {insert && <button type="button" onClick={() => take(insert, "Excerpt added")}>Add to canvas</button>}
          {discuss && <button type="button" onClick={() => take((s) => discuss("Explain this source selection (read only)\n" + describe(s.source, text.slice(s.source.start, s.source.end))), "Added to your message")}>Ask</button>}
        </div>
      )}
      <span className="gxp-told" role="status">{told}</span>
    </div>
  );
}
const MarkdownPage = memo(function MarkdownPage({ text }: { text: string }) {
  return <Reading blocks={useMemo(() => fromMarkdown(text, () => "").blocks, [text])} />;
});
