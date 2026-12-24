// The Explorer's document and listing state as ONE pure state machine.
//
// Every async completion (read, refresh, save, listing, move) is an event addressed to the scope it was
// started in and carrying the token it was started with. `reduce` is the only writer of tab, draft, save
// and listing state, so the token rules live in exactly one place and no completion can touch a scope it
// did not start in. No React, no fs.

import {
  baseName,
  joinRelPath,
  makeResourceId,
  normalizeRelPath,
  type ExplorerDirState,
  type ExplorerEntry,
  type ExplorerFileContent,
  remapResourceId,
  type OpenDocumentTab,
  type ResourceId,
} from "./explorer-model.ts";

export type ScopeKey = string | undefined;

/** One edit session of one document: the text, the file version it started from, and its identity. */
export type Draft = { readonly text: string; readonly base: string | undefined; readonly rev: number };

/** Why a tab holds two copies of a path. The tab itself and its draft are kept so nothing typed is lost. */
export type Conflict = {
  readonly kind: "destination-replaced" | "moved-over";
  readonly message: string;
};

export type TabModel = OpenDocumentTab & {
  /** The user's unsaved text and the version it started from. Present as long as the edit session lives. */
  readonly draft?: Draft | undefined;
  /** A save of `rev` is in flight. `base` is exactly what the write was sent with. */
  readonly saving?: { readonly rev: number; readonly text: string; readonly base: string | undefined } | undefined;
  /** The last save of this edit session failed. Shown while that draft is still the one displayed. */
  readonly saveError?: { readonly rev: number; readonly message: string } | undefined;
  /** The one read allowed to settle this tab. `refresh` reads compare, full reads install. */
  readonly read?: { readonly token: number; readonly refresh: boolean } | undefined;
  readonly conflict?: Conflict | undefined;
  /** Which opening of this document the tab shows: a new tab or a reload is a new instance. */
  readonly inst?: number | undefined;
};

export type DirModel = ExplorerDirState & { readonly token?: number | undefined };

type MoveLock = {
  readonly token: number;
  readonly environmentId: string;
  readonly rootId: string;
  readonly from: string;
  readonly to: string;
  /** The tab instances under the source, in every scope, when the move started: only these follow it. */
  readonly insts: ReadonlySet<string>;
};

export type ScopeModel = {
  readonly tabs: readonly TabModel[];
  readonly dirs: Readonly<Record<ResourceId, DirModel>>;
  /** Moves between start and commit: tabs under them cannot start a save. */
  readonly locks: readonly MoveLock[];
  /** Old id to new id of the last committed move, for remapping UI state that holds ids. */
  readonly lastIdMap: ReadonlyMap<ResourceId, ResourceId>;
  /** The shown document tab (null: the tree). Lives here so a settled move remaps it with its tab. */
  readonly activeTabId: ResourceId | null;
  /** The selected tree resource. Remapped with moves, like the active tab. */
  readonly selectedId: ResourceId | null;
};

export type WorkspaceModel = {
  readonly scopes: ReadonlyMap<ScopeKey, ScopeModel>;
  readonly active: ScopeKey;
  /** Bumped on every scope switch. */
  readonly epoch: number;
  /** One monotonic counter for every token and edit-session id. Never reset. */
  readonly clock: number;
};

export type BaseTab = Pick<
  OpenDocumentTab,
  "id" | "environmentId" | "rootId" | "rootName" | "environmentLabel" | "path" | "name"
>;

const EMPTY_IDMAP: ReadonlyMap<ResourceId, ResourceId> = new Map();
export type ScopeSeed = { readonly activeTabId?: ResourceId | null | undefined; readonly selectedId?: ResourceId | null | undefined };
const emptyScope = (tabs: readonly TabModel[] = [], seed: ScopeSeed = {}): ScopeModel => ({
  tabs,
  dirs: {},
  locks: [],
  lastIdMap: EMPTY_IDMAP,
  // A restored active tab that is not among the restored tabs is dropped.
  activeTabId: seed.activeTabId && tabs.some((t) => t.id === seed.activeTabId) ? seed.activeTabId : null,
  selectedId: seed.selectedId ?? null,
});

export function createWorkspaceModel(active: ScopeKey, tabs: readonly BaseTab[] = [], seed: ScopeSeed = {}): WorkspaceModel {
  return { scopes: new Map([[active, emptyScope(tabs.map((t) => ({ ...t })), seed)]]), active, epoch: 0, clock: 0 };
}

// ---------------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------------
type Addr = { readonly scope: ScopeKey };
type TabAddr = Addr & { readonly id: ResourceId };
type Tok = { readonly token: number };

export type WorkspaceEvent =
  | (Addr & { t: "Open"; tab: BaseTab; reload: boolean; limit: number })
  | (TabAddr & { t: "ReadStarted" })
  | (TabAddr & { t: "RefreshStarted" })
  | (TabAddr & Tok & { t: "ReadDone"; data: ExplorerFileContent })
  | (TabAddr & Tok & { t: "ReadFailed"; message: string })
  | (TabAddr & { t: "Edit"; text: string })
  | (TabAddr & { t: "Revert" })
  | (TabAddr & { t: "SaveStarted" })
  | (TabAddr & { t: "SaveDone"; rev: number; version: string | undefined })
  | (TabAddr & { t: "SaveFailed"; rev: number; message: string })
  | (Addr & { t: "ListStarted"; dir: ResourceId })
  | (Addr & Tok & { t: "ListDone"; dir: ResourceId; entries: readonly ExplorerEntry[]; truncated: boolean | undefined })
  | (Addr & Tok & { t: "ListFailed"; dir: ResourceId; message: string })
  | (Addr & { t: "MoveStarted"; environmentId: string; rootId: string; from: string; to: string })
  | (Addr & Tok & { t: "MoveCommitted"; environmentId: string; rootId: string; from: string; to: string })
  | (Addr & Tok & { t: "MoveAborted" })
  | (Addr & { t: "Deleted"; environmentId: string; rootId: string; path: string; insts: ReadonlySet<string> })
  | (Addr & { t: "ExternalChanged"; environmentId?: string | undefined; rootId: string; path: string })
  | (Addr & { t: "Close"; ids: readonly ResourceId[] })
  | (Addr & { t: "Activate"; id: ResourceId | null })
  | (Addr & { t: "Select"; id: ResourceId | null })
  | { t: "SwitchScope"; to: ScopeKey; initial?: readonly BaseTab[]; seed?: ScopeSeed };

// ---------------------------------------------------------------------------------------------------
// Queries (pure)
// ---------------------------------------------------------------------------------------------------
export const isDirty = (t: TabModel): boolean => t.draft !== undefined && t.draft.text !== t.data?.text;
/** A tab whose user-visible work must survive: unsaved text, or a save still in flight. */
export const holdsWork = (t: TabModel): boolean => isDirty(t) || t.saving !== undefined;
export const scopeOf = (m: WorkspaceModel, scope: ScopeKey): ScopeModel | undefined => m.scopes.get(scope);
/** The tabs of exactly this scope. `undefined` is the unkeyed scope, never "the active one". */
export const tabsOf = (m: WorkspaceModel, scope: ScopeKey): readonly TabModel[] => m.scopes.get(scope)?.tabs ?? [];
/** The tabs of the scope on screen. */
export const activeTabs = (m: WorkspaceModel): readonly TabModel[] => tabsOf(m, m.active);
/** The page-exit warning is decided from the whole model: unsaved text or a save in flight in ANY scope. */
export const needsUnloadWarning = (m: WorkspaceModel): boolean => {
  for (const s of m.scopes.values()) if (s.tabs.some(holdsWork)) return true;
  return false;
};
export const draftsOf = (tabs: readonly TabModel[]): Readonly<Record<ResourceId, Draft>> => {
  const out: Record<ResourceId, Draft> = {};
  for (const t of tabs) if (t.draft) out[t.id] = t.draft;
  return out;
};
const findTab = (m: WorkspaceModel, scope: ScopeKey, id: ResourceId): TabModel | undefined =>
  m.scopes.get(scope)?.tabs.find((t) => t.id === id);

/** A tab that says it is loading must have a read that will settle it. The runner starts one when it does not. */
export const needsRead = (t: TabModel): boolean => Boolean(t.loading && !t.read);

export type OpenOutcome = "load" | "present" | "limit" | "dirty";
/** What `Open` will do, so the caller can report it. */
export function openOutcome(m: WorkspaceModel, scope: ScopeKey, id: ResourceId, reload: boolean, limit: number): OpenOutcome {
  const tab = findTab(m, scope, id);
  // A stale or deleted tab is not a cache hit, unless it holds a draft: the draft is protected first.
  if (tab && tab.data && !tab.error && !reload && (isDirty(tab) || !(tab.stale || tab.deleted))) return "present";
  if (!tab && (m.scopes.get(scope)?.tabs.length ?? 0) >= limit) return "limit";
  if (tab && isDirty(tab)) return "dirty";
  return "load";
}

/** Does the read this token started still own its tab? Callers use it before reporting a read's error. */
export const ownsRead = (m: WorkspaceModel, scope: ScopeKey, id: ResourceId, token: number): boolean =>
  findTab(m, scope, id)?.read?.token === token;

const under = (path: string, base: string) => path === base || (base !== "" && path.startsWith(`${base}/`));
const overlaps = (a: string, b: string) => a === "" || b === "" || under(a, b) || under(b, a);
const inRoot = (t: OpenDocumentTab, environmentId: string, rootId: string) => t.environmentId === environmentId && t.rootId === rootId;

/** A tab instance across scopes. Provider facts (moves, deletes) bind to these, never to whatever holds a path later. */
const instKey = (scope: ScopeKey, t: TabModel) => JSON.stringify([scope ?? null, t.id, t.inst ?? 0]);
/** Every scope's tabs on one root: the provider has one file tree per root, whichever view shows it. */
function* rootTabs(m: WorkspaceModel, environmentId: string, rootId: string): Generator<readonly [ScopeKey, TabModel]> {
  for (const [scope, s] of m.scopes) for (const t of s.tabs) if (inRoot(t, environmentId, rootId)) yield [scope, t];
}
/** The tab instances, in every scope, that a move or delete of `path` starting now applies to. */
export function captureInstances(m: WorkspaceModel, environmentId: string, rootId: string, path: string): ReadonlySet<string> {
  const p = normalizeRelPath(path);
  const out = new Set<string>();
  for (const [scope, t] of rootTabs(m, environmentId, rootId)) if (under(t.path, p)) out.add(instKey(scope, t));
  return out;
}

/** One move in flight per affected path, in any scope: the provider has one file tree per root. */
function moveBlockedByLock(m: WorkspaceModel, environmentId: string, rootId: string, from: string, to: string): boolean {
  const f = normalizeRelPath(from);
  const d = normalizeRelPath(to);
  for (const s of m.scopes.values())
    for (const l of s.locks)
      if (l.environmentId === environmentId && l.rootId === rootId && (overlaps(f, l.from) || overlaps(f, l.to) || overlaps(d, l.from) || overlaps(d, l.to))) return true;
  return false;
}

/** Why a move may not start: unsaved or saving work under the source, or a save in flight under the destination. */
export function moveBlock(m: WorkspaceModel, scope: ScopeKey, environmentId: string, rootId: string, from: string, to: string): string | undefined {
  const f = normalizeRelPath(from);
  const d = normalizeRelPath(to);
  if (moveBlockedByLock(m, environmentId, rootId, f, d)) return "Another move is still in progress there.";
  // Work in any scope on this root protects its file: every view of the root shares one file tree.
  void scope;
  const tabs = [...rootTabs(m, environmentId, rootId)].map(([, t]) => t);
  for (const t of tabs) if (under(t.path, f) && holdsWork(t)) return "Save or revert the affected drafts first.";
  // A destination tab with work of its own is never replaced: the user resolves it first. Edits made after this
  // check, while the provider works, are kept at commit time instead (see `applyMove`).
  const landing = new Set<string>([d]);
  for (const t of tabs) if (under(t.path, f)) landing.add(t.path === f ? d : joinRelPath(d, t.path.slice(f ? f.length + 1 : 0)));
  for (const t of tabs) if (!under(t.path, f) && landing.has(t.path) && holdsWork(t)) return `Save or revert ${t.name} first.`;
  return undefined;
}

export function deleteBlock(m: WorkspaceModel, scope: ScopeKey, environmentId: string, rootId: string, path: string): string | undefined {
  const p = normalizeRelPath(path);
  void scope;
  for (const [, t] of rootTabs(m, environmentId, rootId)) if (under(t.path, p) && holdsWork(t)) return "Save or revert the affected drafts first.";
  return undefined;
}

export function canSave(m: WorkspaceModel, scope: ScopeKey, id: ResourceId): boolean {
  const s = m.scopes.get(scope);
  const t = s?.tabs.find((x) => x.id === id);
  if (!s || !t || !t.data || !t.draft || t.saving || t.draft.text === t.data.text) return false;
  // A move reserves its paths in every scope: the provider has one file tree per root.
  for (const other of m.scopes.values())
    if (other.locks.some((l) => inRoot(t, l.environmentId, l.rootId) && (under(t.path, l.from) || under(t.path, l.to)))) return false;
  return true;
}

const looksDeleted = (msg: string) => /no such file|ENOENT|not found/i.test(msg);

// ---------------------------------------------------------------------------------------------------
// Reducer
// ---------------------------------------------------------------------------------------------------
const withScope = (m: WorkspaceModel, scope: ScopeKey, next: ScopeModel | undefined): WorkspaceModel => {
  const cur = m.scopes.get(scope);
  if (!cur || !next || next === cur) return m;
  const scopes = new Map(m.scopes);
  scopes.set(scope, next);
  return { ...m, scopes };
};

function mapTab(m: WorkspaceModel, scope: ScopeKey, id: ResourceId, fn: (t: TabModel) => TabModel | undefined): WorkspaceModel {
  const s = m.scopes.get(scope);
  if (!s) return m;
  const idx = s.tabs.findIndex((t) => t.id === id);
  if (idx < 0) return m;
  const cur = s.tabs[idx]!;
  const next = fn(cur);
  if (next === undefined || next === cur) return m;
  const tabs = s.tabs.slice();
  tabs[idx] = next;
  return withScope(m, scope, { ...s, tabs });
}

export function reduce(m: WorkspaceModel, ev: WorkspaceEvent): WorkspaceModel {
  switch (ev.t) {
    case "SwitchScope": {
      const existing = m.scopes.get(ev.to);
      const scopes = new Map(m.scopes);
      // Entering clears listings (they are re-listed) and drops their tokens; tabs, drafts and in-flight reads stay.
      scopes.set(ev.to, existing ? { ...existing, dirs: {} } : emptyScope((ev.initial ?? []).map((t) => ({ ...t })), ev.seed));
      return { ...m, scopes, active: ev.to, epoch: m.epoch + 1 };
    }

    case "Activate": {
      const s = m.scopes.get(ev.scope);
      return s && s.activeTabId !== ev.id ? withScope(m, ev.scope, { ...s, activeTabId: ev.id }) : m;
    }
    case "Select": {
      const s = m.scopes.get(ev.scope);
      return s && s.selectedId !== ev.id ? withScope(m, ev.scope, { ...s, selectedId: ev.id }) : m;
    }

    case "Open": {
      const s = m.scopes.get(ev.scope);
      if (!s) return m;
      const outcome = openOutcome(m, ev.scope, ev.tab.id, ev.reload, ev.limit);
      if (outcome !== "load") return m;
      const existing = s.tabs.find((t) => t.id === ev.tab.id);
      const inst = m.clock + 1;
      if (!existing) return { ...withScope(m, ev.scope, { ...s, tabs: [...s.tabs, { ...ev.tab, loading: true, inst }] }), clock: inst };
      return { ...mapTab(m, ev.scope, ev.tab.id, (t) => ({
        ...t,
        inst,
        loading: true,
        error: undefined,
        deleted: false,
        stale: false,
        // A clean draft that equals the displayed text belongs to the content about to be replaced.
        draft: t.draft && !t.saving ? undefined : t.draft,
        saveError: t.draft && !t.saving ? undefined : t.saveError,
      })), clock: inst };
    }

    case "ReadStarted":
      return begin(m, ev.scope, ev.id, (t, token) => ({ ...t, read: { token, refresh: false } }));
    case "RefreshStarted":
      // A refresh of a tab that is still loading, or has nothing to compare against, is a full read.
      return begin(m, ev.scope, ev.id, (t, token) => ({ ...t, read: { token, refresh: Boolean(t.data && !t.loading) } }));

    case "ReadDone":
      return mapTab(m, ev.scope, ev.id, (t) => {
        if (t.read?.token !== ev.token) return undefined;
        if (t.read.refresh) {
          const doc = t.data;
          const changed =
            doc !== undefined &&
            ((ev.data.version !== undefined && doc.version !== undefined && ev.data.version !== doc.version) || ev.data.text !== doc.text);
          return { ...t, read: undefined, deleted: false, stale: changed ? true : t.stale };
        }
        return { ...t, read: undefined, data: ev.data, loading: false, error: undefined, deleted: false, stale: false, conflict: undefined };
      });
    case "ReadFailed":
      return mapTab(m, ev.scope, ev.id, (t) => {
        if (t.read?.token !== ev.token) return undefined;
        const gone = looksDeleted(ev.message);
        if (t.read.refresh) return { ...t, read: undefined, deleted: gone, stale: true };
        return { ...t, read: undefined, loading: false, error: ev.message, deleted: gone };
      });

    case "Edit": {
      const cur = findTab(m, ev.scope, ev.id);
      if (!cur?.data) return m;
      // A deleted file takes no new draft; one already open keeps its text so it can be reverted or saved elsewhere.
      if (cur.deleted && !cur.draft) return m;
      // An edit never starts on a document that is being reloaded; an existing draft keeps accepting text.
      if (cur.loading && !cur.draft) return m;
      if (cur.draft) {
        if (cur.draft.text === ev.text && !cur.saveError) return m;
        return mapTab(m, ev.scope, ev.id, (t) => ({ ...t, draft: { ...cur.draft!, text: ev.text }, saveError: undefined }));
      }
      // A new edit session starts from the version the document displays now.
      const rev = m.clock + 1;
      return { ...mapTab(m, ev.scope, ev.id, (t) => ({ ...t, draft: { text: ev.text, base: t.data!.version, rev }, saveError: undefined })), clock: rev };
    }
    case "Revert":
      return mapTab(m, ev.scope, ev.id, (t) => (t.draft || t.saveError ? { ...t, draft: undefined, saveError: undefined } : undefined));

    case "SaveStarted": {
      if (!canSave(m, ev.scope, ev.id)) return m;
      return mapTab(m, ev.scope, ev.id, (t) => ({
        ...t,
        saving: { rev: t.draft!.rev, text: t.draft!.text, base: t.draft!.base },
        saveError: undefined,
      }));
    }
    case "SaveDone":
      return mapTab(m, ev.scope, ev.id, (t) => {
        const saving = t.saving;
        if (!saving || saving.rev !== ev.rev || !t.data) return undefined;
        const version = ev.version ?? t.data.version;
        let draft = t.draft;
        if (draft) {
          if (draft.rev === saving.rev && draft.text === saving.text) draft = undefined;
          // Typed while the write was in flight, or a new session started from the pre-save version: still
          // unsaved, and from now on it starts from the version that was just written.
          else if (draft.base === saving.base) draft = { ...draft, base: version ?? draft.base };
        }
        return {
          ...t,
          // The saved text and version are what the file is now, whether or not a newer draft remains.
          data: { ...t.data, text: saving.text, version },
          read: undefined,
          loading: false,
          error: undefined,
          stale: false,
          deleted: false,
          dirty: false,
          conflict: undefined,
          saving: undefined,
          saveError: undefined,
          draft,
        };
      });
    case "SaveFailed":
      return mapTab(m, ev.scope, ev.id, (t) => {
        if (!t.saving || t.saving.rev !== ev.rev) return undefined;
        return { ...t, saving: undefined, saveError: t.draft?.rev === ev.rev ? { rev: ev.rev, message: ev.message } : undefined };
      });

    case "ListStarted": {
      const s = m.scopes.get(ev.scope);
      if (!s) return m;
      const token = m.clock + 1;
      const prev = s.dirs[ev.dir];
      return { ...withScope(m, ev.scope, { ...s, dirs: { ...s.dirs, [ev.dir]: { ...prev, loading: true, error: undefined, token } } }), clock: token };
    }
    case "ListDone":
    case "ListFailed": {
      const s = m.scopes.get(ev.scope);
      const cur = s?.dirs[ev.dir];
      if (!s || !cur || cur.token !== ev.token) return m;
      const next: DirModel =
        ev.t === "ListDone"
          ? { entries: ev.entries, truncated: ev.truncated, loading: false, error: undefined, token: undefined }
          : { ...cur, loading: false, error: ev.message, token: undefined };
      return withScope(m, ev.scope, { ...s, dirs: { ...s.dirs, [ev.dir]: next } });
    }

    case "MoveStarted": {
      const s = m.scopes.get(ev.scope);
      if (!s) return m;
      if (moveBlockedByLock(m, ev.environmentId, ev.rootId, ev.from, ev.to)) return m;
      const token = m.clock + 1;
      const lock: MoveLock = {
        token,
        environmentId: ev.environmentId,
        rootId: ev.rootId,
        from: normalizeRelPath(ev.from),
        to: normalizeRelPath(ev.to),
        insts: captureInstances(m, ev.environmentId, ev.rootId, ev.from),
      };
      return { ...withScope(m, ev.scope, { ...s, locks: [...s.locks, lock] }), clock: token };
    }
    case "MoveAborted": {
      const s = m.scopes.get(ev.scope);
      if (!s || !s.locks.some((l) => l.token === ev.token)) return m;
      return withScope(m, ev.scope, { ...s, locks: s.locks.filter((l) => l.token !== ev.token) });
    }
    case "MoveCommitted": {
      const origin = m.scopes.get(ev.scope);
      const lock = origin?.locks.find((l) => l.token === ev.token);
      if (!origin || !lock) return m;
      // The move is a fact about the root's one file tree: every scope showing that root follows it, and only the
      // tab instances that were under the source when it started move. A tab opened at the old path since stays.
      const scopes = new Map(m.scopes);
      for (const [key, s] of m.scopes) {
        const { tabs, idMap } = applyMove(s.tabs, ev.environmentId, ev.rootId, ev.from, ev.to, (t) => lock.insts.has(instKey(key, t)));
        const touched = tabs !== s.tabs || key === ev.scope || (s.selectedId !== null && remapResourceId(s.selectedId, ev.environmentId, ev.rootId, ev.from, ev.to) !== undefined);
        if (!touched) continue;
        // The shown tab and the selection follow the move whichever visit settles it, only where they still point
        // at a moved resource; anything the user chose since is left alone.
        const activeTabId = s.activeTabId ? (idMap.get(s.activeTabId) ?? s.activeTabId) : s.activeTabId;
        const selectedId = s.selectedId ? (remapResourceId(s.selectedId, ev.environmentId, ev.rootId, ev.from, ev.to) ?? s.selectedId) : s.selectedId;
        const locks = key === ev.scope ? s.locks.filter((l) => l.token !== ev.token) : s.locks;
        scopes.set(key, { ...s, tabs, activeTabId, selectedId, locks, lastIdMap: key === ev.scope || idMap.size ? idMap : s.lastIdMap });
      }
      return { ...m, scopes };
    }

    case "Deleted": {
      // Every scope on the root. The tab instances that were there when the delete started are deleted. One opened
      // or reloaded at the path while it settled may hold the removed file or one recreated since: it is not marked
      // deleted, only stale, so it is read again before it is trusted.
      const p = normalizeRelPath(ev.path);
      const scopes = new Map(m.scopes);
      let changed = false;
      for (const [key, s] of m.scopes) {
        const hit = (t: TabModel) => inRoot(t, ev.environmentId, ev.rootId) && under(t.path, p);
        // Its read in flight may return the removed file: it is superseded, and a loading tab is read afresh.
        const unsure = (t: TabModel) => hit(t) && (!t.stale || t.read !== undefined);
        if (!s.tabs.some((t) => ev.insts.has(instKey(key, t)) || unsure(t))) continue;
        changed = true;
        scopes.set(key, {
          ...s,
          tabs: s.tabs.map((t) =>
            ev.insts.has(instKey(key, t)) ? { ...t, deleted: true, stale: true, read: undefined, loading: false } : unsure(t) ? { ...t, stale: true, read: undefined } : t,
          ),
        });
      }
      return changed ? { ...m, scopes } : m;
    }

    case "ExternalChanged": {
      // An external save changed one file on one root. Mark every open tab for that file across all
      // scopes as stale (dropping any superseded in-flight read) without touching unsaved drafts or
      // unrelated workspaces.
      const p = normalizeRelPath(ev.path);
      const scopes = new Map(m.scopes);
      let changed = false;
      for (const [key, s] of m.scopes) {
        const hit = (t: TabModel) =>
          t.rootId === ev.rootId && (!ev.environmentId || t.environmentId === ev.environmentId) && t.path === p;
        const unsure = (t: TabModel) => hit(t) && (!t.stale || t.read !== undefined);
        if (!s.tabs.some(unsure)) continue;
        changed = true;
        scopes.set(key, {
          ...s,
          tabs: s.tabs.map((t) => (unsure(t) ? { ...t, stale: true, read: undefined } : t)),
        });
      }
      return changed ? { ...m, scopes } : m;
    }

    case "Close": {
      const s = m.scopes.get(ev.scope);
      if (!s) return m;
      const drop = new Set(ev.ids);
      // A tab holding unsaved text or a save in flight is never closed by an event.
      const tabs = s.tabs.filter((t) => !drop.has(t.id) || holdsWork(t));
      return tabs.length === s.tabs.length ? m : withScope(m, ev.scope, { ...s, tabs });
    }
  }
}

/** Run `fn` on a tab with a fresh token; the token is `clock` afterwards. */
function begin(m: WorkspaceModel, scope: ScopeKey, id: ResourceId, fn: (t: TabModel, token: number) => TabModel): WorkspaceModel {
  if (!findTab(m, scope, id)) return m;
  const token = m.clock + 1;
  return { ...mapTab(m, scope, id, (t) => fn(t, token)), clock: token };
}

/**
 * A rename or move, decided on the state at commit time over the whole destination subtree.
 *
 * Where a moved tab would land on the id of a tab that was already open there:
 * - the destination tab is clean: it is retired and the moved tab takes the id;
 * - the destination tab holds work (a draft or a save): it keeps its id, text and draft and is marked
 *   stale with a `destination-replaced` conflict; a clean moved tab is retired (its content is the file now
 *   at that id), and a moved tab that holds work of its own stays at its OLD id and path, marked deleted
 *   with a `moved-over` conflict. Ids stay unique and no draft text disappears.
 */
export function applyMove(
  tabs: readonly TabModel[],
  environmentId: string,
  rootId: string,
  from: string,
  to: string,
  carried: (t: TabModel) => boolean = () => true,
): { readonly tabs: readonly TabModel[]; readonly idMap: ReadonlyMap<ResourceId, ResourceId> } {
  const f = normalizeRelPath(from);
  const d = normalizeRelPath(to);
  const prefix = f ? `${f}/` : "";
  const atSource = (t: TabModel) => inRoot(t, environmentId, rootId) && (t.path === f || (prefix !== "" && t.path.startsWith(prefix)));
  const inSource = (t: TabModel) => atSource(t) && carried(t);
  if (!tabs.some(atSource) && !tabs.some((t) => inRoot(t, environmentId, rootId) && (t.path === d || t.path.startsWith(`${d}/`)))) return { tabs, idMap: new Map() };
  const newPath = (t: TabModel) => (t.path === f ? d : joinRelPath(d, t.path.slice(prefix.length)));
  const idMap = new Map<ResourceId, ResourceId>();
  const retired = new Set<ResourceId>();
  const patch = new Map<ResourceId, Partial<TabModel>>();
  const staysPut = new Set<ResourceId>();
  const dest = new Map<ResourceId, TabModel>();
  for (const t of tabs) if (!inSource(t)) dest.set(t.id, t);

  for (const t of tabs) {
    if (!inSource(t)) continue;
    const nid = makeResourceId(environmentId, rootId, newPath(t));
    const other = dest.get(nid);
    if (!other) continue;
    if (!holdsWork(other)) {
      retired.add(other.id);
    } else if (holdsWork(t)) {
      staysPut.add(t.id);
      patch.set(t.id, { deleted: true, stale: true, conflict: { kind: "moved-over", message: `${t.name} was moved onto ${other.name}, which has unsaved changes. Both are kept.` } });
      patch.set(other.id, { stale: true, read: undefined, conflict: { kind: "destination-replaced", message: `${other.name} was replaced on disk by a moved file. Your unsaved changes are kept.` } });
    } else {
      retired.add(t.id);
      idMap.set(t.id, nid);
      patch.set(other.id, { stale: true, read: undefined, conflict: { kind: "destination-replaced", message: `${other.name} was replaced on disk by a moved file.` } });
    }
  }

  const out: TabModel[] = [];
  for (const t of tabs) {
    if (retired.has(t.id)) continue;
    const p = patch.get(t.id);
    if (inSource(t) && !staysPut.has(t.id)) {
      const np = newPath(t);
      const nid = makeResourceId(environmentId, rootId, np);
      idMap.set(t.id, nid);
      // A read keyed by the old path is void; a tab that is still loading is read again under the new one. The move
      // succeeded, so the file exists at the destination: an old-path "missing" result is not carried over.
      out.push({ ...t, deleted: false, error: undefined, ...p, id: nid, path: np, name: baseName(np), read: undefined });
    } else if (atSource(t)) {
      // Opened at the old path after the move started: a different document, left where it is to be read again. A
      // read in flight may have seen the file before it moved: it is superseded.
      out.push({ ...t, ...p, stale: true, read: undefined });
    } else if (!p && inRoot(t, environmentId, rootId) && (t.path === d || t.path.startsWith(`${d}/`))) {
      // Under the destination but not met by a moved tab (here: another scope, or a file not open where the move
      // started): the move may have replaced it on disk, so it is read again rather than served from cache. A read
      // already in flight may hold the replaced file: it is superseded, and a loading tab is read afresh.
      out.push(t.stale && !t.read ? t : { ...t, stale: true, read: undefined });
    } else out.push(p ? { ...t, ...p } : t);
  }
  // Safety net: ids are unique by construction; if a case slipped through, keep both under distinct ids.
  const seen = new Set<ResourceId>();
  const unique = out.map((t) => {
    if (!seen.has(t.id)) {
      seen.add(t.id);
      return t;
    }
    let n = 1;
    while (seen.has(`${t.id}#conflict-${n}`)) n++;
    const id = `${t.id}#conflict-${n}`;
    seen.add(id);
    return { ...t, id, conflict: t.conflict ?? { kind: "moved-over" as const, message: `${t.name} collided with another open tab.` } };
  });
  return { tabs: unique, idMap };
}

// ---------------------------------------------------------------------------------------------------
// Store: holds the model for React (useSyncExternalStore) and hands out tokens. No rules of its own.
// ---------------------------------------------------------------------------------------------------
export type Ticket = { readonly scope: ScopeKey; readonly epoch: number };

export class WorkspaceStore {
  private model: WorkspaceModel;
  private readonly listeners = new Set<() => void>();
  constructor(active: ScopeKey, tabs: readonly BaseTab[] = [], seed: ScopeSeed = {}) {
    this.model = createWorkspaceModel(active, tabs, seed);
  }
  getSnapshot = (): WorkspaceModel => this.model;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  dispatch(ev: WorkspaceEvent): WorkspaceModel {
    const next = reduce(this.model, ev);
    if (next !== this.model) {
      this.model = next;
      for (const l of [...this.listeners]) l();
    }
    return this.model;
  }
  /** Dispatch a start event and return the token it issued, or undefined when it was refused. */
  begin(ev: WorkspaceEvent): number | undefined {
    const before = this.model.clock;
    return this.dispatch(ev).clock > before ? this.model.clock : undefined;
  }
  get active(): ScopeKey {
    return this.model.active;
  }
  /** Take before the first await; `current` says the user is still in the scope and visit it was taken in. */
  ticket = (): Ticket => ({ scope: this.model.active, epoch: this.model.epoch });
  current = (t: Ticket): boolean => t.scope === this.model.active && t.epoch === this.model.epoch;
  /** Run UI-only feedback for a ticket that is still the one shown. Model updates never go through here. */
  commit(t: Ticket, fn: () => void): boolean {
    if (!this.current(t)) return false;
    fn();
    return true;
  }
}
