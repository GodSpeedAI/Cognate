// Explorer pane state that outlives a scope switch, and the one gate every async result commits through.
// Kept free of React so the rules can be tested directly.

import type { BrowserDirectoryHandle } from "./explorer-fs.ts";
import type { ExplorerRoot, OpenDocumentTab, ResourceId } from "./explorer-model.ts";

/**
 * One edit session of one document. The text and the file version it was based on always move together,
 * so discarding a draft discards its baseline, and a restored draft keeps the version it started from.
 * `rev` identifies the edit session: typing keeps it, a new Edit after a revert or save gets a new one.
 */
export type Draft = { readonly text: string; readonly base: string | undefined; readonly rev: number };
export type Drafts = Readonly<Record<ResourceId, Draft>>;

let revisions = 0;
export const newDraft = (text: string, base: string | undefined): Draft => ({ text, base, rev: ++revisions });
export const typeInto = (draft: Draft | undefined, text: string, base: string | undefined): Draft =>
  draft ? { ...draft, text } : newDraft(text, base);

/** A mounted-folder tab with the directory handle that makes it usable. Handles are never persisted. */
export type DeviceEntry = { readonly tab: OpenDocumentTab; readonly root: ExplorerRoot; readonly handle: BrowserDirectoryHandle };
export type ScopeSession = { drafts: Record<ResourceId, Draft>; device: DeviceEntry[] };

/** Retire `saved` from a set of drafts if, and only if, that exact edit session still holds it. */
export function retireSaved(drafts: Drafts, id: ResourceId, saved: Draft, version: string | undefined): Drafts {
  const held = drafts[id];
  if (!held || held.rev !== saved.rev) return drafts;
  const next = { ...drafts };
  // Typed while the save was in flight: that text is still unsaved, and now starts from the saved version.
  if (held.text !== saved.text) next[id] = { ...held, base: version ?? held.base };
  else delete next[id];
  return next;
}

/** In-memory sessions for the life of the pane: switching scope swaps the active one, it never moves entries. */
export class SessionStore {
  private sessions = new Map<string | undefined, ScopeSession>();
  get(scope: string | undefined): ScopeSession {
    let s = this.sessions.get(scope);
    if (!s) this.sessions.set(scope, (s = { drafts: {}, device: [] }));
    return s;
  }
  /**
   * Leave a scope: keep what is worth coming back to. Drafts of tabs that are no longer open are kept
   * as they were; dirty mounted-folder tabs are kept with their handles.
   */
  park(scope: string | undefined, input: { drafts: Drafts; tabs: readonly OpenDocumentTab[]; roots: readonly ExplorerRoot[]; handles: ReadonlyMap<string, BrowserDirectoryHandle> }) {
    const session = this.get(scope);
    const open = new Set(input.tabs.map((t) => t.id));
    const drafts: Record<ResourceId, Draft> = {};
    for (const [id, d] of Object.entries(session.drafts)) if (!open.has(id)) drafts[id] = d;
    const device: DeviceEntry[] = [];
    for (const tab of input.tabs) {
      const d = input.drafts[tab.id];
      if (!d || d.text === tab.data?.text) continue;
      drafts[tab.id] = d;
      if (tab.environmentId !== "device") continue;
      const root = input.roots.find((r) => r.id === tab.rootId && r.environmentId === "device");
      const handle = input.handles.get(tab.rootId);
      if (root && handle) device.push({ tab, root, handle });
    }
    session.drafts = drafts;
    session.device = device;
  }
  /** Enter a scope: the drafts for the given open tabs, and the mounted-folder tabs that were kept. */
  enter(scope: string | undefined, openIds: ReadonlySet<ResourceId>) {
    const session = this.get(scope);
    const drafts: Record<ResourceId, Draft> = {};
    const device = session.device;
    for (const e of device) openIds = new Set([...openIds, e.tab.id]);
    for (const id of openIds) {
      const d = session.drafts[id];
      if (d) drafts[id] = d;
    }
    return { drafts, device };
  }
  /** Retire a saved draft from a scope that is not active (its drafts and any kept mounted-folder tab). */
  retireParked(scope: string | undefined, id: ResourceId, saved: Draft, version: string | undefined, text: string) {
    const session = this.get(scope);
    if (session.drafts[id]?.rev !== saved.rev) return;
    session.drafts = { ...retireSaved(session.drafts, id, saved, version) };
    if (!session.drafts[id]) {
      for (const e of session.device)
        if (e.tab.id === id && e.tab.data)
          (e as { tab: OpenDocumentTab }).tab = { ...e.tab, data: { ...e.tab.data, text, version: version ?? e.tab.data.version } };
    }
  }
}

export type Ticket = { readonly scope: string | undefined; readonly epoch: number };
/** Every async result commits through here, so a result for a scope that is no longer shown is dropped. */
export function createCommitGate(initial: string | undefined) {
  let scope = initial;
  let epoch = 0;
  const gate = {
    get scope() {
      return scope;
    },
    enter(next: string | undefined) {
      scope = next;
      epoch += 1;
    },
    /** Take before the first await. */
    ticket: (): Ticket => ({ scope, epoch }),
    current: (t: Ticket) => t.scope === scope && t.epoch === epoch,
    /** Run `fn` only if the ticket's scope is still the one shown. Returns whether it ran. */
    commit(t: Ticket, fn: () => void) {
      if (!gate.current(t)) return false;
      fn();
      return true;
    },
  };
  return gate;
}
