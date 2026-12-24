// Shared VS Code-grade File Explorer model, canonical resource identity, tree compression,
// sorting, tab disambiguation, and state reconciliation.
//
// Upstream provenance & attribution:
//   Algorithms for compressed single-child directory chains (`buildVisibleRows` compression),
//   directory-first natural sorting (`compareEntries`), and shortest-distinguishing tab labels
//   (`disambiguateTabLabels`) are adapted from Microsoft Visual Studio Code (MIT License)
//   at commit 9cd22d7c5b164966d6459e20a48434278cb92eb2:
//     - src/vs/base/browser/ui/tree/compressedObjectTreeModel.ts
//     - src/vs/workbench/contrib/files/common/explorerModel.ts
//     - src/vs/workbench/contrib/files/browser/views/explorerViewer.ts
//   Copyright (c) Microsoft Corporation. All rights reserved. Licensed under the MIT License.

export type ResourceKind = "file" | "directory" | "symlink";

export type GitFileStatus = "M" | "A" | "D" | "U" | "R";

export interface ExplorerCapabilities {
  readonly read: boolean;
  readonly write?: boolean;
  readonly createFile?: boolean;
  readonly createDirectory?: boolean;
  readonly rename?: boolean;
  readonly delete?: boolean;
  /** True when the provider deletes files by path without needing a prior content read / revision check. */
  readonly deleteByPath?: boolean;
  readonly move?: boolean;
  readonly copy?: boolean;
  readonly revealInOs?: boolean;
  readonly gitStatus?: boolean;
}

export interface ExplorerRoot {
  /** Stable identifier for this root within its environment (e.g. workspaceId or folder id). */
  readonly id: string;
  /** Human-readable root name shown in the Explorer header. */
  readonly name: string;
  /** Execution environment identity (e.g. "local", "ssh:prod", "wsl:ubuntu", "device"). */
  readonly environmentId: string;
  /** Optional concise badge label for non-local environments (e.g. "SSH", "WSL", "Device"). */
  readonly environmentLabel?: string | undefined;
  /** Optional absolute root path in the root's own environment, used for Copy Path. */
  readonly rootPath?: string | undefined;
  /** True when the root is read-only under the current authority boundary. */
  readonly readOnly?: boolean | undefined;
  readonly capabilities: ExplorerCapabilities;
}

export interface ExplorerEntry {
  readonly name: string;
  /** "/"-separated path relative to its ExplorerRoot (never leading "/"). */
  readonly path: string;
  readonly kind: ResourceKind;
  readonly size?: number | undefined;
  readonly readOnly?: boolean | undefined;
  readonly gitStatus?: GitFileStatus | undefined;
}

export interface ExplorerDirState {
  readonly entries?: readonly ExplorerEntry[] | undefined;
  readonly truncated?: boolean | undefined;
  readonly loading?: boolean | undefined;
  readonly error?: string | undefined;
}

export interface ExplorerFileContent {
  readonly size: number;
  readonly text?: string | undefined;
  readonly binary: boolean;
  readonly truncated: boolean;
  readonly language?: string | undefined;
  readonly version?: string | undefined;
  readonly readOnly?: boolean | undefined;
}

/**
 * Canonical resource identity string: `${environmentId}::${rootId}::${relativePath}`.
 * Keeps local, remote, device, and multi-root resources strictly distinct even when
 * relative paths are identical (e.g. `README.md` in two roots or environments).
 *
 * The environment and root fields are escaped (`%` and `:`), so neither can contain the `::`
 * separator and the first two separators always delimit them; the relative path follows verbatim.
 */
export type ResourceId = string;

const escapeIdField = (v: string) => v.replace(/%/g, "%25").replace(/:/g, "%3A");
const unescapeIdField = (v: string) => v.replace(/%3A/g, ":").replace(/%25/g, "%");

/** The `${environmentId}::${rootId}` key that identifies a root (collision-free, see {@link ResourceId}). */
export function rootKeyOf(environmentId: string, rootId: string): string {
  return `${escapeIdField(environmentId)}::${escapeIdField(rootId)}`;
}

/** Prefix shared by every ResourceId under one root. */
export function resourceIdPrefix(environmentId: string, rootId: string): string {
  return `${rootKeyOf(environmentId, rootId)}::`;
}

export function makeResourceId(environmentId: string, rootId: string, relPath: string): ResourceId {
  return `${resourceIdPrefix(environmentId, rootId)}${normalizeRelPath(relPath)}`;
}

export function parseResourceId(id: ResourceId): {
  readonly environmentId: string;
  readonly rootId: string;
  readonly relPath: string;
} {
  const first = id.indexOf("::");
  if (first < 0) return { environmentId: "local", rootId: "", relPath: normalizeRelPath(id) };
  const second = id.indexOf("::", first + 2);
  if (second < 0) {
    return {
      environmentId: unescapeIdField(id.slice(0, first)),
      rootId: unescapeIdField(id.slice(first + 2)),
      relPath: "",
    };
  }
  return {
    environmentId: unescapeIdField(id.slice(0, first)),
    rootId: unescapeIdField(id.slice(first + 2, second)),
    relPath: id.slice(second + 2),
  };
}

/**
 * The reader's text rules, applied to outgoing text so nothing is written that reading back would
 * reject or represent differently: no NUL (read as binary), well-formed UTF-16 (a lone surrogate
 * encodes to U+FFFD), and within the reader's byte limit.
 */
export function assertWritableText(text: string, maxBytes: number): void {
  if (text.includes("\0")) throw Error("Text containing NUL characters cannot be saved.");
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text))
    throw Error("Text contains characters that cannot be saved as UTF-8.");
  if (new TextEncoder().encode(text).length > maxBytes)
    throw Error(`Text exceeds ${maxBytes >= 1_000_000 ? `${maxBytes / 1_000_000} MB` : `${maxBytes / 1024} KiB`}.`);
}

/** True when a visible row is, or (compacted into its chain) contains, the folder with this ResourceId. */
export function rowHoldsId(row: ExplorerRow, id: ResourceId | null): boolean {
  if (!id) return false;
  return row.key === id || (row.segments?.some((s) => s.resourceId === id) ?? false);
}

/** The ResourceId a resource takes after `oldRelPath` is renamed to `newRelPath`, or undefined when unaffected. */
export function remapResourceId(
  id: ResourceId,
  environmentId: string,
  rootId: string,
  oldRelPath: string,
  newRelPath: string,
): ResourceId | undefined {
  const parsed = parseResourceId(id);
  if (parsed.environmentId !== environmentId || parsed.rootId !== rootId) return undefined;
  const oldNorm = normalizeRelPath(oldRelPath);
  const newNorm = normalizeRelPath(newRelPath);
  if (parsed.relPath === oldNorm) return makeResourceId(environmentId, rootId, newNorm);
  const prefix = oldNorm ? `${oldNorm}/` : "";
  if (prefix && parsed.relPath.startsWith(prefix))
    return makeResourceId(environmentId, rootId, joinRelPath(newNorm, parsed.relPath.slice(prefix.length)));
  return undefined;
}

export function normalizeRelPath(raw: string): string {
  const parts = raw
    .replace(/\\/g, "/")
    .split("/")
    .filter((p) => p !== "" && p !== ".");
  return parts.join("/");
}

export function parentRelPath(relPath: string): string {
  const norm = normalizeRelPath(relPath);
  const idx = norm.lastIndexOf("/");
  return idx < 0 ? "" : norm.slice(0, idx);
}

export function baseName(relPath: string): string {
  const norm = normalizeRelPath(relPath);
  const idx = norm.lastIndexOf("/");
  return idx < 0 ? norm : norm.slice(idx + 1);
}

export function joinRelPath(parent: string, child: string): string {
  const p = normalizeRelPath(parent);
  const c = normalizeRelPath(child);
  if (!p) return c;
  if (!c) return p;
  return `${p}/${c}`;
}

/** Validate a single file or folder name entered inline by the operator. */
export function validateEntryName(name: string): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return "A file or folder name must be provided.";
  if (trimmed === "." || trimmed === "..") return `"${trimmed}" is not a valid name.`;
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
    return "Names cannot contain path separators or NUL characters.";
  }
  if (trimmed === ".git") return '".git" is reserved and cannot be created here.';
  return undefined;
}

/** Directory-first, case-insensitive natural sort (adapted from VS Code FileSorter). */
const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function compareEntries(a: ExplorerEntry, b: ExplorerEntry): number {
  const ad = a.kind === "directory" ? 0 : 1;
  const bd = b.kind === "directory" ? 0 : 1;
  if (ad !== bd) return ad - bd;
  const cmp = naturalCollator.compare(a.name, b.name);
  if (cmp !== 0) return cmp;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

export function isHiddenName(name: string): boolean {
  return name.startsWith(".");
}

/**
 * One segment in a compressed directory chain (e.g. `src` / `ui` / `explorer`).
 * Adapted from VS Code's `ICompressedTreeNode`.
 */
export interface CompressedSegment {
  readonly name: string;
  readonly path: string;
  readonly resourceId: ResourceId;
}

export interface ExplorerRow {
  readonly key: ResourceId;
  readonly root: ExplorerRoot;
  readonly kind: "root" | ResourceKind;
  /** Primary (tail) path relative to root ("" for root row). */
  readonly path: string;
  readonly name: string;
  readonly depth: number;
  readonly expanded?: boolean | undefined;
  readonly loading?: boolean | undefined;
  readonly error?: string | undefined;
  readonly truncated?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
  readonly gitStatus?: GitFileStatus | undefined;
  readonly size?: number | undefined;
  /** Non-empty when compactFolders compressed 2+ single-child directories into this row. */
  readonly segments?: readonly CompressedSegment[] | undefined;
}

export interface BuildRowsOptions {
  readonly roots: readonly ExplorerRoot[];
  readonly dirs: Readonly<Record<ResourceId, ExplorerDirState>>;
  readonly expanded: ReadonlySet<ResourceId>;
  readonly filter: string;
  readonly showHidden: boolean;
  readonly compactFolders: boolean;
  readonly gitStatusByResource?: Readonly<Record<ResourceId, GitFileStatus>> | undefined;
  /** Resource IDs that must not be compressed (e.g. currently being renamed or receiving a new child). */
  readonly incompressibleIds?: ReadonlySet<ResourceId> | undefined;
}

/**
 * Flatten the workspace roots and loaded directory states into visible tree rows,
 * applying hidden-file filtering, directory-first sorting, search filtering, and
 * VS Code-style compressed single-child directory chains.
 */
export function buildVisibleRows(opts: BuildRowsOptions): readonly ExplorerRow[] {
  const { roots, dirs, expanded, showHidden, compactFolders, gitStatusByResource, incompressibleIds } = opts;
  const q = opts.filter.trim().toLowerCase();
  const rows: ExplorerRow[] = [];

  for (const root of roots) {
    const rootId = makeResourceId(root.environmentId, root.id, "");
    const rootDir = dirs[rootId];
    const rootExpanded = expanded.has(rootId);

    rows.push({
      key: rootId,
      root,
      kind: "root",
      path: "",
      name: root.name,
      depth: 0,
      expanded: rootExpanded,
      loading: rootDir?.loading,
      error: rootDir?.error,
      truncated: rootDir?.truncated,
      readOnly: root.readOnly,
    });

    if (!rootExpanded) continue;

    const visibleChildren = (relPath: string): readonly ExplorerEntry[] => {
      const dirId = makeResourceId(root.environmentId, root.id, relPath);
      const raw = dirs[dirId]?.entries;
      if (!raw) return [];
      const filtered = showHidden ? [...raw] : raw.filter((e) => !isHiddenName(e.name));
      filtered.sort(compareEntries);
      return filtered;
    };

    const walk = (parentPath: string, depth: number) => {
      const children = visibleChildren(parentPath);
      for (const entry of children) {
        const entryId = makeResourceId(root.environmentId, root.id, entry.path);
        const entryGit = entry.gitStatus ?? gitStatusByResource?.[entryId];

        if (entry.kind === "directory") {
          // Compact single-child directory chain (VS Code compressedObjectTreeModel.ts `compress`)
          if (compactFolders && !q) {
            const segments: CompressedSegment[] = [{ name: entry.name, path: entry.path, resourceId: entryId }];
            let tail = entry;
            let tailId = entryId;
            while (
              expanded.has(tailId) &&
              !incompressibleIds?.has(tailId) &&
              dirs[tailId]?.entries !== undefined &&
              !dirs[tailId]?.error
            ) {
              const nextChildren = visibleChildren(tail.path);
              if (nextChildren.length !== 1) break;
              const only = nextChildren[0]!;
              const onlyId = makeResourceId(root.environmentId, root.id, only.path);
              if (only.kind !== "directory" || incompressibleIds?.has(onlyId)) break;
              segments.push({ name: only.name, path: only.path, resourceId: onlyId });
              tail = only;
              tailId = onlyId;
            }
            const tailDir = dirs[tailId];
            const isOpen = expanded.has(tailId);
            rows.push({
              key: tailId,
              root,
              kind: "directory",
              path: tail.path,
              name: segments.length > 1 ? segments.map((s) => s.name).join(" / ") : tail.name,
              depth,
              expanded: isOpen,
              loading: tailDir?.loading,
              error: tailDir?.error,
              truncated: tailDir?.truncated,
              readOnly: tail.readOnly ?? root.readOnly,
              gitStatus: tail.gitStatus ?? gitStatusByResource?.[tailId],
              ...(segments.length > 1 ? { segments } : {}),
            });
            if (isOpen) walk(tail.path, depth + 1);
            continue;
          }

          const dirState = dirs[entryId];
          const isOpen = expanded.has(entryId);
          const matches = !q || entry.name.toLowerCase().includes(q) || entry.path.toLowerCase().includes(q);
          if (matches) {
            rows.push({
              key: entryId,
              root,
              kind: "directory",
              path: entry.path,
              name: entry.name,
              depth: q ? 1 : depth,
              expanded: isOpen,
              loading: dirState?.loading,
              error: dirState?.error,
              truncated: dirState?.truncated,
              readOnly: entry.readOnly ?? root.readOnly,
              gitStatus: entryGit,
            });
          }
          if (isOpen) walk(entry.path, depth + 1);
          continue;
        }

        const matches = !q || entry.name.toLowerCase().includes(q) || entry.path.toLowerCase().includes(q);
        if (matches) {
          rows.push({
            key: entryId,
            root,
            kind: entry.kind,
            path: entry.path,
            name: entry.name,
            depth: q ? 1 : depth,
            size: entry.size,
            readOnly: entry.readOnly ?? root.readOnly,
            gitStatus: entryGit,
          });
        }
      }
    };

    walk("", 1);
  }

  return rows;
}

export interface OpenDocumentTab {
  readonly id: ResourceId;
  readonly environmentId: string;
  readonly rootId: string;
  readonly rootName: string;
  readonly environmentLabel?: string | undefined;
  readonly path: string;
  readonly name: string;
  readonly data?: ExplorerFileContent | undefined;
  readonly loading?: boolean | undefined;
  readonly error?: string | undefined;
  readonly stale?: boolean | undefined;
  readonly deleted?: boolean | undefined;
  readonly dirty?: boolean | undefined;
  readonly scrollTop?: number | undefined;
}

/**
 * Compute shortest distinguishing subtitle for duplicate filenames across open tabs
 * (e.g. `cognate/README.md`, `Horizon/README.md`, `remote-workspace/README.md`).
 */
export function disambiguateTabLabels(tabs: readonly OpenDocumentTab[]): Readonly<Record<ResourceId, string>> {
  const byName = new Map<string, OpenDocumentTab[]>();
  for (const t of tabs) {
    const key = t.name.toLowerCase();
    const list = byName.get(key) ?? [];
    list.push(t);
    byName.set(key, list);
  }

  const subtitles: Record<ResourceId, string> = {};
  for (const group of byName.values()) {
    if (group.length <= 1) continue;
    // Build reversed ancestor segments: [parentDir, ..., rootName, environmentLabel?]
    const chains = group.map((t) => {
      const dir = parentRelPath(t.path);
      const segs = dir ? dir.split("/").reverse() : [];
      segs.push(t.rootName);
      if (t.environmentLabel) segs.push(t.environmentLabel);
      else if (t.environmentId !== "local") segs.push(t.environmentId);
      return { tab: t, segs };
    });

    for (const item of chains) {
      let chosen = item.segs.slice(0, 1).reverse().join("/");
      for (let len = 1; len <= item.segs.length; len++) {
        const candidate = item.segs.slice(0, len).reverse().join("/");
        const collision = chains.some(
          (other) => other.tab.id !== item.tab.id && other.segs.slice(0, len).reverse().join("/") === candidate,
        );
        chosen = candidate;
        if (!collision) break;
      }
      subtitles[item.tab.id] = chosen;
    }
  }
  return subtitles;
}

/** Reconcile open tabs after a resource rename or move within a root. */
export function reconcileTabsOnRename(
  tabs: readonly OpenDocumentTab[],
  environmentId: string,
  rootId: string,
  oldRelPath: string,
  newRelPath: string,
): { readonly tabs: readonly OpenDocumentTab[]; readonly idMap: ReadonlyMap<ResourceId, ResourceId> } {
  const oldNorm = normalizeRelPath(oldRelPath);
  const newNorm = normalizeRelPath(newRelPath);
  const prefix = oldNorm ? `${oldNorm}/` : "";
  const idMap = new Map<ResourceId, ResourceId>();

  const next = tabs.map((tab) => {
    if (tab.environmentId !== environmentId || tab.rootId !== rootId) return tab;
    if (tab.path === oldNorm) {
      const nextId = makeResourceId(environmentId, rootId, newNorm);
      idMap.set(tab.id, nextId);
      return { ...tab, id: nextId, path: newNorm, name: baseName(newNorm) };
    }
    if (prefix && tab.path.startsWith(prefix)) {
      const suffix = tab.path.slice(prefix.length);
      const updatedPath = joinRelPath(newNorm, suffix);
      const nextId = makeResourceId(environmentId, rootId, updatedPath);
      idMap.set(tab.id, nextId);
      return { ...tab, id: nextId, path: updatedPath, name: baseName(updatedPath) };
    }
    return tab;
  });

  return { tabs: next, idMap };
}

/** Reconcile open tabs after a file or directory deletion. */
export function reconcileTabsOnDelete(
  tabs: readonly OpenDocumentTab[],
  environmentId: string,
  rootId: string,
  deletedRelPath: string,
): readonly OpenDocumentTab[] {
  const norm = normalizeRelPath(deletedRelPath);
  const prefix = norm ? `${norm}/` : "";
  return tabs.map((tab) => {
    if (tab.environmentId !== environmentId || tab.rootId !== rootId) return tab;
    if (tab.path === norm || (prefix && tab.path.startsWith(prefix))) {
      return { ...tab, deleted: true, stale: true };
    }
    return tab;
  });
}

/** All ancestor directory ResourceIds for a given relative path (excluding root "" unless includeRoot). */
export function ancestorResourceIds(
  environmentId: string,
  rootId: string,
  relPath: string,
  includeRoot = true,
): readonly ResourceId[] {
  const out: ResourceId[] = [];
  if (includeRoot) out.push(makeResourceId(environmentId, rootId, ""));
  const parts = normalizeRelPath(relPath).split("/").filter(Boolean);
  let cur = "";
  for (let i = 0; i < parts.length - 1; i++) {
    cur = cur ? `${cur}/${parts[i]}` : parts[i]!;
    out.push(makeResourceId(environmentId, rootId, cur));
  }
  return out;
}

export interface PersistedExplorerState {
  readonly expanded: readonly ResourceId[];
  readonly openTabs: readonly {
    readonly id: ResourceId;
    readonly environmentId: string;
    readonly rootId: string;
    readonly rootName: string;
    readonly environmentLabel?: string | undefined;
    readonly path: string;
    readonly name: string;
  }[];
  readonly activeTabId: ResourceId | null;
  readonly selectedId: ResourceId | null;
  readonly filter: string;
  readonly showHidden: boolean;
  readonly compactFolders: boolean;
  readonly scrollTop: number;
}

export function loadPersistedExplorerState(storageKey: string): PersistedExplorerState | undefined {
  try {
    if (typeof window === "undefined" || !window.localStorage) return undefined;
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<PersistedExplorerState>;
    if (!parsed || typeof parsed !== "object") return undefined;
    const openTabs = Array.isArray(parsed.openTabs)
      ? parsed.openTabs
          .filter(
            (t) =>
              t &&
              [t.path, t.name, t.rootName, t.rootId, t.environmentId].every((v) => typeof v === "string" && !!v) &&
              t.id === makeResourceId(t.environmentId, t.rootId, t.path) &&
              !t.path.split("/").includes(".."),
          )
          .slice(0, 24)
      : [];
    return {
      expanded: Array.isArray(parsed.expanded) ? parsed.expanded.filter((x): x is string => typeof x === "string") : [],
      openTabs,
      activeTabId:
        typeof parsed.activeTabId === "string" && openTabs.some((t) => t.id === parsed.activeTabId)
          ? parsed.activeTabId
          : null,
      selectedId: typeof parsed.selectedId === "string" ? parsed.selectedId : null,
      filter: typeof parsed.filter === "string" ? parsed.filter : "",
      showHidden: typeof parsed.showHidden === "boolean" ? parsed.showHidden : true,
      compactFolders: typeof parsed.compactFolders === "boolean" ? parsed.compactFolders : true,
      scrollTop: typeof parsed.scrollTop === "number" && Number.isFinite(parsed.scrollTop) ? parsed.scrollTop : 0,
    };
  } catch {
    return undefined;
  }
}

export function savePersistedExplorerState(storageKey: string, state: PersistedExplorerState): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(storageKey, JSON.stringify(state));
  } catch {
    /* storage unavailable or quota exceeded */
  }
}
