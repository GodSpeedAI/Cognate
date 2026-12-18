// Stateful property test of the Explorer workspace model against a fake filesystem that holds the ground truth.
// Generated interleavings of user actions and out-of-order async completions run through the pure reducer;
// invariants are checked after every step and after everything settles. The named cases below pin each
// review finding (thread suffix in the name) to the event and invariant that covers it.

import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  baseName,
  makeResourceId,
  type ExplorerEntry,
  type ExplorerFileContent,
  type ResourceId,
} from "../src/explorer-model.ts";
import {
  canSave,
  captureInstances,
  createWorkspaceModel,
  deleteBlock,
  holdsWork,
  isDirty,
  moveBlock,
  needsRead,
  openOutcome,
  ownsRead,
  reduce,
  needsUnloadWarning,
  tabsOf,
  activeTabs,
  type BaseTab,
  type ScopeKey,
  type TabModel,
  type WorkspaceEvent,
  type ScopeModel,
  type WorkspaceModel,
} from "../src/explorer-workspace-model.ts";

const ENV = "local";
const ROOT = "r";
const idOf = (p: string): ResourceId => makeResourceId(ENV, ROOT, p);
const baseTab = (p: string): BaseTab => ({ id: idOf(p), environmentId: ENV, rootId: ROOT, rootName: "r", path: p, name: baseName(p) });
const LIMIT = 5;

// ---------------------------------------------------------------------------------------------------
// Fake filesystem: the ground truth. Versions are global and strictly increasing; a file keeps its identity
// (`fid`) and history when it is renamed.
// ---------------------------------------------------------------------------------------------------
type FFile = { fid: number; version: number; text: string; hist: { version: number; src: string }[] };
class FakeFs {
  files = new Map<string, FFile>();
  texts = new Map<number, string>();
  private ver = 0;
  private fids = 0;
  put(path: string, text: string, src: string): number {
    const v = ++this.ver;
    this.texts.set(v, text);
    const f = this.files.get(path) ?? { fid: ++this.fids, version: v, text, hist: [] };
    f.version = v;
    f.text = text;
    f.hist.push({ version: v, src });
    this.files.set(path, f);
    return v;
  }
  read(path: string): ExplorerFileContent {
    const f = this.files.get(path);
    if (!f) throw new Error(`ENOENT: no such file ${path}`);
    return { size: f.text.length, text: f.text, binary: false, truncated: false, version: String(f.version) };
  }
  write(path: string, text: string, base: string | undefined, src: string): string {
    const f = this.files.get(path);
    if (!f) throw new Error(`ENOENT: no such file ${path}`);
    if (base !== undefined && base !== String(f.version)) throw new Error(`version conflict on ${path}`);
    return String(this.put(path, text, src));
  }
  remove(path: string) {
    this.files.delete(path);
  }
  hasFileUnder(dir: string): boolean {
    return [...this.files.keys()].some((p) => p === dir || p.startsWith(`${dir}/`));
  }
  isFree(p: string): boolean {
    if (this.hasFileUnder(p)) return false;
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) if (this.files.has(parts.slice(0, i).join("/"))) return false;
    return true;
  }
  /** A move is valid when the source exists, the destination is free and not inside the source, and no file is an ancestor of it. */
  canMove(from: string, to: string): boolean {
    if (!this.hasFileUnder(from)) return false;
    if (to === from || to.startsWith(`${from}/`)) return false;
    if (this.hasFileUnder(to)) return false;
    const parts = to.split("/");
    for (let i = 1; i < parts.length; i++) if (this.files.has(parts.slice(0, i).join("/"))) return false;
    return true;
  }
  move(from: string, to: string) {
    for (const [p, f] of [...this.files]) {
      if (p === from || p.startsWith(`${from}/`)) {
        this.files.delete(p);
        this.files.set(to + p.slice(from.length), f);
      }
    }
  }
  dirs(): string[] {
    const out = new Set<string>([""]);
    for (const p of this.files.keys()) {
      const parts = p.split("/");
      for (let i = 1; i < parts.length; i++) out.add(parts.slice(0, i).join("/"));
    }
    return [...out];
  }
  list(dir: string): ExplorerEntry[] {
    const prefix = dir ? `${dir}/` : "";
    const names = new Map<string, "file" | "directory">();
    for (const p of this.files.keys()) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length).split("/");
      names.set(rest[0]!, rest.length > 1 ? "directory" : "file");
    }
    return [...names].map(([name, kind]) => ({ name, path: prefix + name, kind }));
  }
}

const FILES = ["a.txt", "b.txt", "d1/n.txt", "d1/m.txt", "d2/n.txt", "d1/s/x.txt"];
const DESTS = ["a.txt", "b.txt", "c.txt", "d1", "d2", "d3", "d4", "d1/n.txt", "d2/n.txt", "d2/q.txt", "d3/n.txt", "d1/s", "d2/s"];
// The unkeyed scope is a scope of its own: it parks and returns like any other.
const SCOPES: ScopeKey[] = ["A", "B", undefined];

// ---------------------------------------------------------------------------------------------------
// Simulation
// ---------------------------------------------------------------------------------------------------
class Sim {
  model: WorkspaceModel = createWorkspaceModel("A");
  fs = new FakeFs();
  pending: (() => void)[] = [];
  private n = 0;
  /** What the user typed and has not seen saved or reverted: (scope|rev) to the latest text. */
  ledger = new Map<string, { scope: ScopeKey; rev: number; text: string }>();
  /** Save failures the user must still be able to see: (scope|rev). */
  failures = new Map<string, { scope: ScopeKey; rev: number }>();
  /** The versions a draft may legitimately be based on. */
  bases = new Map<string, Set<string | undefined>>();
  /** The newest version this scope saved for a tab, with the identity of the file it wrote. */
  lastSaved = new Map<string, { version: number; fid: number }>();
  /** The newest listing token started per (scope|dir); entering a scope forgets its own. */
  listLatest = new Map<string, number>();

  constructor() {
    for (const p of FILES) this.fs.put(p, `init ${p}`, "ext");
  }

  dispatch(ev: WorkspaceEvent): WorkspaceModel {
    const before = this.model;
    const next = reduce(before, ev);
    // 4. An event for scope X never changes scope Y, nor which scope is shown (unless it is the switch).
    //    Exception: provider facts (a committed move, a delete) are about the root's one file tree, so every scope
    //    showing that root follows them; even then another scope's listings, locks and drafts are untouched.
    const target = ev.t === "SwitchScope" ? ev.to : ev.scope;
    const rootFact = ev.t === "MoveCommitted" || ev.t === "Deleted";
    for (const [k, v] of before.scopes) {
      const after = next.scopes.get(k);
      if (k === target || after === v) continue;
      if (!rootFact) throw new Error(`event ${ev.t} for ${String(target)} changed scope ${String(k)}`);
      if (after!.dirs !== v.dirs || after!.locks !== v.locks) throw new Error(`${ev.t} changed another scope's listings or locks`);
      // Unsaved work only: a clean draft (equal to the displayed text) may be retired with its tab.
      const drafts = (sm: ScopeModel) => sm.tabs.filter((t) => t.draft && holdsWork(t)).map((t) => t.draft!.text).sort().join("\u0000");
      if (drafts(after!) !== drafts(v)) throw new Error(`${ev.t} lost or changed a draft in another scope`);
    }
    if (ev.t !== "SwitchScope" && next.active !== before.active) throw new Error(`${ev.t} changed the active scope`);
    this.model = next;
    return next;
  }
  begin(ev: WorkspaceEvent): number | undefined {
    const before = this.model.clock;
    return this.dispatch(ev).clock > before ? this.model.clock : undefined;
  }
  get active(): ScopeKey {
    return this.model.active;
  }
  tabs(...scope: [ScopeKey?]): readonly TabModel[] {
    return tabsOf(this.model, scope.length ? scope[0] : this.active);
  }

  // --- reads --------------------------------------------------------------------------------------
  private snapshot(path: string): { data?: ExplorerFileContent; error?: string } {
    try {
      return { data: this.fs.read(path) };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }
  private deliverRead(scope: ScopeKey, id: ResourceId, token: number, snap: { data?: ExplorerFileContent; error?: string }) {
    this.pending.push(() => {
      if (snap.data) this.dispatch({ t: "ReadDone", scope, id, token, data: snap.data });
      else this.dispatch({ t: "ReadFailed", scope, id, token, message: snap.error! });
    });
  }
  /** The runner rule: a tab that is loading has a read in flight. */
  ensureReads(scope: ScopeKey) {
    for (const t of this.tabs(scope)) {
      if (!needsRead(t)) continue;
      const token = this.begin({ t: "ReadStarted", scope, id: t.id });
      if (token !== undefined) this.deliverRead(scope, t.id, token, this.snapshot(t.path));
    }
  }
  refresh(scope: ScopeKey, id: ResourceId, path: string) {
    const token = this.begin({ t: "RefreshStarted", scope, id });
    if (token !== undefined) this.deliverRead(scope, id, token, this.snapshot(path));
  }

  // --- user actions (active scope) ----------------------------------------------------------------
  open(path: string, reload: boolean) {
    this.dispatch({ t: "Open", scope: this.active, tab: baseTab(path), reload, limit: LIMIT });
    this.ensureReads(this.active);
  }
  private editable(i: number): TabModel | undefined {
    const withDoc = this.tabs().filter((t) => t.data);
    return withDoc.length ? withDoc[i % withDoc.length] : undefined;
  }
  edit(i: number, same: boolean) {
    const t = this.editable(i);
    if (!t) return;
    const scope = this.active;
    const text = same ? t.data!.text! : `typed ${++this.n}`;
    const had = t.draft;
    this.dispatch({ t: "Edit", scope, id: t.id, text });
    const after = this.tabs().find((x) => x.id === t.id)!;
    // A document that is being reloaded, or was deleted, refuses a new edit session.
    if (!after.draft) {
      if ((t.loading || t.deleted) && !had) return;
      throw new Error("an edit on a settled tab started no draft");
    }
    const rev = after.draft.rev;
    if (!had) this.bases.set(`${String(scope)}|${rev}`, new Set([t.data!.version]));
    for (const [k, f] of this.failures) if (f.scope === scope && f.rev === rev) this.failures.delete(k);
    const key = `${String(scope)}|${rev}`;
    // Typing back the displayed text, with no save in flight, leaves nothing to lose.
    if (same && !t.saving) this.ledger.delete(key);
    else this.ledger.set(key, { scope, rev, text });
  }
  revert(i: number) {
    const t = this.editable(i);
    if (!t?.draft) return;
    const key = `${String(this.active)}|${t.draft.rev}`;
    this.ledger.delete(key);
    this.failures.delete(key);
    this.dispatch({ t: "Revert", scope: this.active, id: t.id });
  }
  save(i: number) {
    const t = this.editable(i);
    if (!t || !canSave(this.model, this.active, t.id)) return;
    const scope = this.active;
    this.dispatch({ t: "SaveStarted", scope, id: t.id });
    const s = this.tabs().find((x) => x.id === t.id)!.saving!;
    const key = `${String(scope)}|${s.rev}`;
    // 5. The write carries the base the draft started from (or a version this scope itself saved since).
    if (!this.bases.get(key)?.has(s.base)) throw new Error(`save of rev ${s.rev} sent base ${String(s.base)}`);
    this.failures.delete(key);
    const path = t.path;
    let result: { version: string } | { error: string };
    try {
      result = { version: this.fs.write(path, s.text, s.base, String(scope)) };
    } catch (e) {
      result = { error: (e as Error).message };
    }
    const fid = this.fs.files.get(path)?.fid ?? -1;
    this.pending.push(() => {
      if ("version" in result) {
        this.dispatch({ t: "SaveDone", scope, id: t.id, rev: s.rev, version: result.version });
        const e = this.ledger.get(key);
        if (e && e.text === s.text) this.ledger.delete(key);
        for (const [k, set] of this.bases) if (k.startsWith(`${String(scope)}|`)) set.add(result.version);
        this.lastSaved.set(`${String(scope)}|${t.id}`, { version: Number(result.version), fid });
      } else {
        this.dispatch({ t: "SaveFailed", scope, id: t.id, rev: s.rev, message: result.error });
        this.failures.set(key, { scope, rev: s.rev });
      }
    });
  }
  doRefresh(i: number) {
    const ts = this.tabs();
    if (!ts.length) return;
    const t = ts[i % ts.length]!;
    this.refresh(this.active, t.id, t.path);
  }
  close(i: number) {
    const ts = this.tabs();
    if (!ts.length) return;
    this.dispatch({ t: "Close", scope: this.active, ids: [ts[i % ts.length]!.id] });
  }
  move(i: number, j: number) {
    const sources = [...new Set([...this.fs.files.keys(), ...this.fs.dirs().filter(Boolean)])];
    if (!sources.length) return;
    const from = sources[i % sources.length]!;
    const to = DESTS[j % DESTS.length]!;
    const scope = this.active;
    if (moveBlock(this.model, scope, ENV, ROOT, from, to)) return;
    const token = this.begin({ t: "MoveStarted", scope, environmentId: ENV, rootId: ROOT, from, to });
    if (token === undefined) return;
    const ok = this.fs.canMove(from, to);
    if (ok) this.fs.move(from, to);
    this.pending.push(() => {
      if (!ok) return void this.dispatch({ t: "MoveAborted", scope, token });
      this.dispatch({ t: "MoveCommitted", scope, token, environmentId: ENV, rootId: ROOT, from, to });
      // Keys of what this scope saved follow the tabs it moved.
      const idMap = this.model.scopes.get(scope)!.lastIdMap;
      for (const [k, v] of [...this.lastSaved]) {
        const [s, id] = [k.slice(0, k.indexOf("|")), k.slice(k.indexOf("|") + 1)];
        if (s !== String(scope)) continue;
        const nid = idMap.get(id);
        if (nid && nid !== id) {
          this.lastSaved.delete(k);
          this.lastSaved.set(`${s}|${nid}`, v);
        }
      }
    });
  }
  del(i: number) {
    const files = [...this.fs.files.keys()];
    if (!files.length) return;
    const path = files[i % files.length]!;
    const scope = this.active;
    if (deleteBlock(this.model, scope, ENV, ROOT, path)) return;
    const insts = captureInstances(this.model, ENV, ROOT, path);
    this.fs.remove(path);
    this.pending.push(() => void this.dispatch({ t: "Deleted", scope, environmentId: ENV, rootId: ROOT, path, insts }));
  }
  switchTo(i: number) {
    const to = SCOPES[i % SCOPES.length]!;
    if (to === this.active) return;
    this.dispatch({ t: "SwitchScope", to });
    for (const k of [...this.listLatest.keys()]) if (k.startsWith(`${String(to)}|`)) this.listLatest.delete(k);
    this.ensureReads(to);
    this.list(to, "");
  }
  list(scope: ScopeKey, dir: string) {
    const token = this.begin({ t: "ListStarted", scope, dir: idOf(dir) });
    if (token === undefined) return;
    const entries = this.fs.list(dir);
    const key = `${String(scope)}|${dir}`;
    this.listLatest.set(key, token);
    this.pending.push(() => {
      const before = this.model.scopes.get(scope)?.dirs[idOf(dir)];
      this.dispatch({ t: "ListDone", scope, dir: idOf(dir), token, entries, truncated: false });
      // 9D_H: only the newest listing started for a directory, in the visit it started in, may apply.
      const after = this.model.scopes.get(scope)?.dirs[idOf(dir)];
      if (this.listLatest.get(key) !== token && after !== before) throw new Error(`a superseded listing of "${dir}" was applied to ${String(scope)}`);
    });
  }
  extWrite(i: number) {
    const files = [...this.fs.files.keys()];
    if (files.length) this.fs.put(files[i % files.length]!, `external ${++this.n}`, "ext");
  }
  extCreate(i: number) {
    const p = DESTS[i % DESTS.length]!;
    if (this.fs.isFree(p)) this.fs.put(p, `created ${++this.n}`, "ext");
  }
  extDelete(i: number) {
    const files = [...this.fs.files.keys()];
    if (files.length) this.fs.remove(files[i % files.length]!);
  }
  deliver(i: number) {
    if (!this.pending.length) return;
    const [fn] = this.pending.splice(i % this.pending.length, 1);
    fn!();
  }

  // --- invariants ---------------------------------------------------------------------------------
  checkStep() {
    for (const [scope, s] of this.model.scopes) {
      // 1. Ids unique.
      const ids = s.tabs.map((t) => t.id);
      if (new Set(ids).size !== ids.length) throw new Error(`duplicate tab ids in ${String(scope)}: ${ids.join(", ")}`);
      for (const t of s.tabs) {
        // The model never invents a document: text and version are something the fs really held.
        if (t.data?.version !== undefined && this.fs.texts.get(Number(t.data.version)) !== t.data.text)
          throw new Error(`tab ${t.id} shows text that version ${t.data.version} never had`);
        // A save error belongs to the draft that failed, never to a replacement.
        if (t.saveError && t.saveError.rev !== t.draft?.rev) throw new Error(`save error attached to a replacement draft on ${t.id}`);
        // The newest version this scope saved is never replaced by an older read.
        const saved = this.lastSaved.get(`${String(scope)}|${t.id}`);
        if (saved && t.data && !t.conflict && !t.deleted && this.fs.files.get(t.path)?.fid === saved.fid && Number(t.data.version) < saved.version)
          throw new Error(`tab ${t.id} in ${String(scope)} shows v${t.data.version}, older than its own save v${saved.version}`);
      }
    }
    // 7. The page-exit warning is on exactly when some scope holds a draft or a save in flight.
    const unsaved = [...this.model.scopes.values()].some((s) => s.tabs.some((t) => (t.draft !== undefined && t.draft.text !== t.data?.text) || t.saving !== undefined));
    if (needsUnloadWarning(this.model) !== unsaved) throw new Error(`beforeunload needed=${needsUnloadWarning(this.model)} but unsaved work in some scope is ${unsaved}`);
    // 8. No two moves in flight overlap on the same root.
    const locks = [...this.model.scopes.values()].flatMap((s) => s.locks);
    const ov = (a: string, b: string) => a === "" || b === "" || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
    for (const x of locks) for (const y of locks) if (x !== y && [x.from, x.to].some((a) => [y.from, y.to].some((b) => ov(a, b)))) throw new Error(`overlapping moves in flight: ${x.from}>${x.to} and ${y.from}>${y.to}`);
    // 2. Nothing typed is lost unless it was saved or equals what the tab displays.
    for (const [key, e] of [...this.ledger]) {
      const tabs = tabsOf(this.model, e.scope);
      const mine = tabs.find((t) => t.draft?.rev === e.rev);
      // A draft that equals its document with no save in flight holds nothing: it is resolved.
      if (mine && mine.draft!.text === mine.data?.text && !mine.saving) {
        this.ledger.delete(key);
        continue;
      }
      const held = mine?.draft?.text === e.text;
      // Text equal to what a tab displays is not a loss: nothing differs from the document.
      const displayed = tabs.some((t) => t.data?.text === e.text);
      if (!held && !displayed) throw new Error(`typed text "${e.text}" (rev ${e.rev}, scope ${String(e.scope)}) was lost`);
    }
    // 6. A failed save stays visible on its draft until edit, revert or another save.
    for (const f of this.failures.values()) {
      const t = tabsOf(this.model, f.scope).find((x) => x.draft?.rev === f.rev);
      if (t && t.saveError?.rev !== f.rev) throw new Error(`save failure of rev ${f.rev} is no longer shown`);
    }
  }
  settle() {
    for (let guard = 0; guard < 200; guard++) {
      while (this.pending.length) this.pending.pop()!();
      for (const s of SCOPES) this.ensureReads(s);
      if (!this.pending.length) break;
    }
    // 3a. Nothing is still loading, and nothing is mid-move or mid-save.
    for (const [scope, s] of this.model.scopes) {
      if (s.locks.length) throw new Error(`move lock left in ${String(scope)}`);
      for (const t of s.tabs) if (t.loading || t.read || t.saving) throw new Error(`tab ${t.id} in ${String(scope)} did not settle`);
    }
    // Quiet pass: every tab is read once more with nothing else in flight.
    for (const [scope, s] of this.model.scopes) for (const t of s.tabs) if (t.data) this.refresh(scope, t.id, t.path);
    for (const [scope, s] of this.model.scopes) for (const d of Object.keys(s.dirs)) this.list(scope, d.slice(d.lastIndexOf("::") + 2));
    while (this.pending.length) this.pending.pop()!();
    for (const [scope, s] of this.model.scopes) {
      for (const [dir, state] of Object.entries(s.dirs)) {
        const rel = dir.slice(dir.lastIndexOf("::") + 2);
        const names = (state.entries ?? []).map((e) => e.name).sort().join();
        const truth = this.fs.list(rel).map((e) => e.name).sort().join();
        if (state.loading || names !== truth) throw new Error(`listing of "${rel}" in ${String(scope)} is ${names}, fs has ${truth}`);
      }
      for (const t of s.tabs) {
        if (!t.data) continue;
        const f = this.fs.files.get(t.path);
        // 3b. Deleted exactly when the file is gone; a tab that is not stale shows the file as it is.
        if (!f && !t.deleted) throw new Error(`tab ${t.id} in ${String(scope)} is not marked deleted but ${t.path} is gone`);
        if (f && t.deleted) throw new Error(`tab ${t.id} in ${String(scope)} is marked deleted but ${t.path} exists`);
        if (f && !t.stale && !t.conflict && (t.data.version !== String(f.version) || t.data.text !== f.text))
          throw new Error(`clean tab ${t.id} in ${String(scope)} shows v${t.data.version} "${t.data.text}", fs has v${f.version} "${f.text}"`);
      }
    }
    this.checkStep();
  }
}

type Cmd = { k: string; a: number; b: number };
const KINDS = ["open", "open", "open", "reload", "reload", "edit", "edit", "editSame", "revert", "save", "save", "refresh", "deliver", "deliver", "deliver", "extWrite", "extDelete", "extCreate", "move", "move", "del", "switch", "list", "close"] as const;
const cmdArb: fc.Arbitrary<Cmd> = fc.record({ k: fc.constantFrom(...KINDS), a: fc.nat(1000), b: fc.nat(1000) });

function run(cmds: readonly Cmd[]) {
  try {
    runInner(cmds);
  } catch (e) {
    // fast-check prints the shrunk commands but not the violated invariant.
    console.error("explorer-model invariant violated:", (e as Error).message);
    throw e;
  }
}
function runInner(cmds: readonly Cmd[]) {
  const sim = new Sim();
  for (const { k, a, b } of cmds) {
    switch (k) {
      case "open": sim.open(FILES[a % FILES.length]!, b % 2 === 0); break;
      case "reload": sim.open(sim.tabs()[a % Math.max(1, sim.tabs().length)]?.path ?? FILES[a % FILES.length]!, true); break;
      case "edit": sim.edit(a, false); break;
      case "editSame": sim.edit(a, true); break;
      case "revert": sim.revert(a); break;
      case "save": sim.save(a); break;
      case "refresh": sim.doRefresh(a); break;
      case "deliver": sim.deliver(a); break;
      case "extWrite": sim.extWrite(a); break;
      case "extDelete": sim.extDelete(a); break;
      case "extCreate": sim.extCreate(a); break;
      case "move": sim.move(a, b); break;
      case "del": sim.del(a); break;
      case "switch": sim.switchTo(a); break;
      case "list": sim.list(sim.active, ["", "d1", "d2"][a % 3]!); break;
      case "close": sim.close(a); break;
    }
    sim.ensureReads(sim.active);
    sim.checkStep();
  }
  sim.settle();
}

describe("explorer workspace model: stateful property against a fake filesystem", () => {
  test("interleavings of edits, saves, refreshes, moves, scope switches and out-of-order completions keep every invariant", () => {
    fc.assert(fc.property(fc.array(cmdArb, { minLength: 1, maxLength: 80 }), (cmds) => run(cmds)), { numRuns: 5000 });
  });
  test("longer sessions", () => {
    fc.assert(fc.property(fc.array(cmdArb, { minLength: 60, maxLength: 220 }), (cmds) => run(cmds)), { numRuns: 1000, ...(process.env.FC_SEED ? { seed: Number(process.env.FC_SEED) } : {}) });
  });
});

// ---------------------------------------------------------------------------------------------------
// Named cases: each review finding, by thread suffix, as a direct sequence of events.
// ---------------------------------------------------------------------------------------------------
const doc = (text: string, version: string): ExplorerFileContent => ({ size: text.length, text, binary: false, truncated: false, version });
const tok = (m: WorkspaceModel) => m.clock;
function start(m: WorkspaceModel, ev: WorkspaceEvent): [WorkspaceModel, number] {
  const n = reduce(m, ev);
  return [n, tok(n)];
}
function opened(paths: string[], scope: ScopeKey = "A", texts: Record<string, string> = {}): WorkspaceModel {
  let m = createWorkspaceModel(scope);
  for (const p of paths) {
    m = reduce(m, { t: "Open", scope, tab: baseTab(p), reload: true, limit: 24 });
    let tk: number;
    [m, tk] = start(m, { t: "ReadStarted", scope, id: idOf(p) });
    m = reduce(m, { t: "ReadDone", scope, id: idOf(p), token: tk, data: doc(texts[p] ?? `text ${p}`, "v1") });
  }
  return m;
}
const tab = (m: WorkspaceModel, p: string, scope: ScopeKey = m.active) => tabsOf(m, scope).find((t) => t.id === idOf(p));

describe("named review findings", () => {
  test("9D-6: refreshing a tab that is still loading settles it as a full read", () => {
    let m = reduce(createWorkspaceModel("A"), { t: "Open", scope: "A", tab: baseTab("a.txt"), reload: true, limit: 24 });
    let t1: number, t2: number;
    [m, t1] = start(m, { t: "ReadStarted", scope: "A", id: idOf("a.txt") });
    [m, t2] = start(m, { t: "RefreshStarted", scope: "A", id: idOf("a.txt") });
    m = reduce(m, { t: "ReadDone", scope: "A", id: idOf("a.txt"), token: t1, data: doc("old", "v1") }); // superseded
    expect(tab(m, "a.txt")!.loading).toBe(true);
    m = reduce(m, { t: "ReadDone", scope: "A", id: idOf("a.txt"), token: t2, data: doc("new", "v2") });
    expect(tab(m, "a.txt")).toMatchObject({ loading: false, data: { text: "new" } });
  });

  test("9D_M: a read started before a save cannot replace the saved revision", () => {
    let m = opened(["a.txt"]);
    let rd: number;
    [m, rd] = start(m, { t: "RefreshStarted", scope: "A", id: idOf("a.txt") }); // captured v1
    m = reduce(m, { t: "Edit", scope: "A", id: idOf("a.txt"), text: "mine" });
    m = reduce(m, { t: "SaveStarted", scope: "A", id: idOf("a.txt") });
    const rev = tab(m, "a.txt")!.saving!.rev;
    m = reduce(m, { t: "SaveDone", scope: "A", id: idOf("a.txt"), rev, version: "v2" });
    m = reduce(m, { t: "ReadDone", scope: "A", id: idOf("a.txt"), token: rd, data: doc("text a.txt", "v1") });
    expect(tab(m, "a.txt")!.data).toMatchObject({ text: "mine", version: "v2" });
    expect(tab(m, "a.txt")!.stale).toBe(false);
  });

  test("9D_O: a save that fails after A to B to A is shown on A's matching draft, and never on B's", () => {
    let m = opened(["a.txt"]);
    m = reduce(m, { t: "Edit", scope: "A", id: idOf("a.txt"), text: "mine" });
    m = reduce(m, { t: "SaveStarted", scope: "A", id: idOf("a.txt") });
    const rev = tab(m, "a.txt")!.saving!.rev;
    m = reduce(reduce(m, { t: "SwitchScope", to: "B" }), { t: "SwitchScope", to: "A" });
    const b = m.scopes.get("B");
    m = reduce(m, { t: "SaveFailed", scope: "A", id: idOf("a.txt"), rev, message: "disk full" });
    expect(tab(m, "a.txt")!.saveError).toEqual({ rev, message: "disk full" });
    expect(m.scopes.get("B")).toBe(b);
    // Typing clears it; a replacement draft never inherits it.
    m = reduce(m, { t: "Edit", scope: "A", id: idOf("a.txt"), text: "mine 2" });
    expect(tab(m, "a.txt")!.saveError).toBeUndefined();
    m = reduce(m, { t: "SaveStarted", scope: "A", id: idOf("a.txt") });
    const rev2 = tab(m, "a.txt")!.saving!.rev;
    m = reduce(m, { t: "Revert", scope: "A", id: idOf("a.txt") });
    m = reduce(m, { t: "SaveFailed", scope: "A", id: idOf("a.txt"), rev: rev2, message: "late" });
    expect(tab(m, "a.txt")!.saveError).toBeUndefined();
  });

  test("9D_S: a draft equal to the displayed text survives a scope switch while a save of different text is in flight", () => {
    let m = opened(["a.txt"], "A", { "a.txt": "old" });
    m = reduce(m, { t: "Edit", scope: "A", id: idOf("a.txt"), text: "new" });
    m = reduce(m, { t: "SaveStarted", scope: "A", id: idOf("a.txt") });
    const rev = tab(m, "a.txt")!.saving!.rev;
    m = reduce(m, { t: "Edit", scope: "A", id: idOf("a.txt"), text: "old" }); // typed back to the displayed text
    m = reduce(m, { t: "SwitchScope", to: "B" });
    expect(tab(m, "a.txt", "A")!.draft?.text).toBe("old");
    m = reduce(m, { t: "SaveDone", scope: "A", id: idOf("a.txt"), rev, version: "v2" });
    m = reduce(m, { t: "SwitchScope", to: "A" });
    expect(tab(m, "a.txt")).toMatchObject({ draft: { text: "old", base: "v2" }, data: { text: "new", version: "v2" } });
    expect(isDirty(tab(m, "a.txt")!)).toBe(true);
  });

  test("9D_T: a save that lands while the scope is parked updates the saved text and version even when a newer draft remains", () => {
    let m = opened(["a.txt"], "A", { "a.txt": "old" });
    m = reduce(m, { t: "Edit", scope: "A", id: idOf("a.txt"), text: "one" });
    m = reduce(m, { t: "SaveStarted", scope: "A", id: idOf("a.txt") });
    const rev = tab(m, "a.txt")!.saving!.rev;
    m = reduce(m, { t: "Edit", scope: "A", id: idOf("a.txt"), text: "one!" });
    m = reduce(m, { t: "SwitchScope", to: "B" });
    m = reduce(m, { t: "SaveDone", scope: "A", id: idOf("a.txt"), rev, version: "v2" });
    const t = tab(m, "a.txt", "A")!;
    expect(t.data).toMatchObject({ text: "one", version: "v2" });
    expect(t.draft).toMatchObject({ text: "one!", base: "v2" });
  });

  test("9D_H/1M/1e: a listing, read or move result addressed to A changes only A, whichever scope is shown", () => {
    let m = opened(["a.txt"]);
    let l: number;
    [m, l] = start(m, { t: "ListStarted", scope: "A", dir: idOf("") });
    m = reduce(m, { t: "SwitchScope", to: "B" });
    m = reduce(m, { t: "Open", scope: "B", tab: baseTab("a.txt"), reload: true, limit: 24 });
    const [m2, lb] = start(m, { t: "ListStarted", scope: "B", dir: idOf("") });
    const b = m2.scopes.get("B")!;
    const after = reduce(m2, { t: "ListDone", scope: "A", token: l, dir: idOf(""), entries: [{ name: "zzz", path: "zzz", kind: "file" }], truncated: false });
    expect(after.scopes.get("B")).toBe(b);
    // A's listing was cleared when A was left and again when it is re-entered: the old token is dropped.
    const back = reduce(reduce(after, { t: "SwitchScope", to: "A" }), { t: "ListDone", scope: "A", token: l, dir: idOf(""), entries: [], truncated: false });
    expect(back.scopes.get("A")!.dirs[idOf("")]).toBeUndefined();
    const done = reduce(m2, { t: "ListDone", scope: "B", token: lb, dir: idOf(""), entries: [], truncated: false });
    expect(done.scopes.get("B")!.dirs[idOf("")]!.loading).toBe(false);
    // A refresh error for A is not owned by B's read of the same id.
    expect(ownsRead(reduce(m2, { t: "ReadStarted", scope: "B", id: idOf("a.txt") }), "A", idOf("a.txt"), 999)).toBe(false);
  });

  test("9D_A: a destination tab edited while the rename is in flight is kept with its draft and both tabs survive", () => {
    let m = opened(["a.txt", "b.txt"]);
    let mv: number;
    [m, mv] = start(m, { t: "MoveStarted", scope: "A", environmentId: ENV, rootId: ROOT, from: "a.txt", to: "b.txt" });
    m = reduce(m, { t: "Edit", scope: "A", id: idOf("b.txt"), text: "typed during the rename" });
    expect(canSave(m, "A", idOf("b.txt"))).toBe(false); // reserved until the move settles
    m = reduce(m, { t: "MoveCommitted", scope: "A", token: mv, environmentId: ENV, rootId: ROOT, from: "a.txt", to: "b.txt" });
    const ids = tabsOf(m, "A").map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(tab(m, "b.txt")!.draft?.text).toBe("typed during the rename");
    expect(tab(m, "b.txt")!.conflict?.kind).toBe("destination-replaced");
    expect(canSave(m, "A", idOf("b.txt"))).toBe(true);
  });

  test("9D_A (clean): a clean destination tab is retired and the moved tab takes its id", () => {
    let m = opened(["a.txt", "b.txt"]);
    let mv: number;
    [m, mv] = start(m, { t: "MoveStarted", scope: "A", environmentId: ENV, rootId: ROOT, from: "a.txt", to: "b.txt" });
    m = reduce(m, { t: "MoveCommitted", scope: "A", token: mv, environmentId: ENV, rootId: ROOT, from: "a.txt", to: "b.txt" });
    expect(tabsOf(m, "A").map((t) => t.id)).toEqual([idOf("b.txt")]);
    expect(tab(m, "b.txt")!.data?.text).toBe("text a.txt");
  });

  test("9D_D/1W/4Z1W: moving a folder over a retained descendant keeps ids unique and a dirty tab's draft", () => {
    let m = opened(["src/n.txt", "old/n.txt"]);
    m = reduce(m, { t: "Deleted", scope: "A", environmentId: ENV, rootId: ROOT, path: "old", insts: captureInstances(m, ENV, ROOT, "old") });
    expect(tab(m, "old/n.txt")!.deleted).toBe(true);
    // Clean retained destination: retired, moved tab takes the id.
    let mv: number;
    [m, mv] = start(m, { t: "MoveStarted", scope: "A", environmentId: ENV, rootId: ROOT, from: "src", to: "old" });
    const clean = reduce(m, { t: "MoveCommitted", scope: "A", token: mv, environmentId: ENV, rootId: ROOT, from: "src", to: "old" });
    expect(tabsOf(clean, "A").map((t) => t.id)).toEqual([idOf("old/n.txt")]);
    expect(tab(clean, "old/n.txt")!.deleted).toBe(false);
    // Dirty destination and dirty source: both stay, under distinct ids, with both drafts. A deleted tab takes no
    // new draft, so the destination's draft is one typed while the delete was settling.
    let d = opened(["src/n.txt", "old/n.txt"]);
    d = reduce(d, { t: "Edit", scope: "A", id: idOf("old/n.txt"), text: "dest draft" });
    d = reduce(d, { t: "Deleted", scope: "A", environmentId: ENV, rootId: ROOT, path: "old", insts: captureInstances(d, ENV, ROOT, "old") });
    let dmv: number;
    [d, dmv] = start(d, { t: "MoveStarted", scope: "A", environmentId: ENV, rootId: ROOT, from: "src", to: "old" });
    d = reduce(d, { t: "Edit", scope: "A", id: idOf("src/n.txt"), text: "src draft" });
    d = reduce(d, { t: "MoveCommitted", scope: "A", token: dmv, environmentId: ENV, rootId: ROOT, from: "src", to: "old" });
    const tabs = tabsOf(d, "A");
    expect(new Set(tabs.map((t) => t.id)).size).toBe(2);
    expect(tabs.map((t) => t.draft?.text).sort()).toEqual(["dest draft", "src draft"]);
    expect(tabs.every((t) => t.conflict)).toBe(true);
    expect(tab(d, "src/n.txt")).toMatchObject({ deleted: true, conflict: { kind: "moved-over" } });
  });

  test("4Z1I: a dirty mounted-folder tab and its draft come back with the scope", () => {
    let m = createWorkspaceModel("A");
    const dev = { ...baseTab("a.txt"), environmentId: "device", id: makeResourceId("device", "m", "a.txt"), rootId: "m" };
    m = reduce(m, { t: "Open", scope: "A", tab: dev, reload: true, limit: 24 });
    let tk: number;
    [m, tk] = start(m, { t: "ReadStarted", scope: "A", id: dev.id });
    m = reduce(m, { t: "ReadDone", scope: "A", id: dev.id, token: tk, data: doc("old", "v1") });
    m = reduce(m, { t: "Edit", scope: "A", id: dev.id, text: "edited" });
    m = reduce(reduce(m, { t: "SwitchScope", to: "B" }), { t: "SwitchScope", to: "A" });
    expect(tabsOf(m, "A").find((t) => t.id === dev.id)).toMatchObject({ draft: { text: "edited", base: "v1" }, data: { text: "old" } });
  });

  test("0y/07/1p/12: a save retires exactly the edit session it saved; a newer session keeps its own baseline", () => {
    let m = opened(["f"], "A", { f: "base" });
    m = reduce(m, { t: "Edit", scope: "A", id: idOf("f"), text: "one" });
    m = reduce(m, { t: "SaveStarted", scope: "A", id: idOf("f") });
    const rev = tab(m, "f")!.saving!.rev;
    m = reduce(m, { t: "Revert", scope: "A", id: idOf("f") });
    m = reduce(m, { t: "Edit", scope: "A", id: idOf("f"), text: "two" });
    const newer = tab(m, "f")!.draft!;
    expect(newer.rev).toBeGreaterThan(rev);
    m = reduce(m, { t: "SaveDone", scope: "A", id: idOf("f"), rev, version: "v3" });
    expect(tab(m, "f")!.draft).toMatchObject({ rev: newer.rev, text: "two" });
    expect(tab(m, "f")!.saving).toBeUndefined();
  });

  test("9D_J: opening past the tab limit has an outcome the caller can report", () => {
    let m = createWorkspaceModel("A");
    for (let i = 0; i < 3; i++) m = reduce(m, { t: "Open", scope: "A", tab: baseTab(`f${i}`), reload: true, limit: 3 });
    expect(openOutcome(m, "A", idOf("new"), true, 3)).toBe("limit");
    expect(reduce(m, { t: "Open", scope: "A", tab: baseTab("new"), reload: true, limit: 3 })).toBe(m);
    expect(openOutcome(m, "A", idOf("f1"), true, 3)).toBe("load");
  });

  test("block checks: a draft under a move or delete source refuses it; a save under the destination refuses it", () => {
    let m = opened(["d/a.txt", "x/b.txt"]);
    m = reduce(m, { t: "Edit", scope: "A", id: idOf("d/a.txt"), text: "dirty" });
    expect(moveBlock(m, "A", ENV, ROOT, "d", "e")).toBeDefined();
    expect(deleteBlock(m, "A", ENV, ROOT, "d")).toBeDefined();
    expect(moveBlock(m, "A", ENV, ROOT, "x", "e")).toBeUndefined();
    expect(holdsWork(tab(m, "d/a.txt") as TabModel)).toBe(true);
  });
});

describe("round 4: pane state lives in the model, and the reducer rules that were missing", () => {
  const move = (m: WorkspaceModel, from: string, to: string, scope: ScopeKey = "A") => {
    const [n, token] = start(m, { t: "MoveStarted", scope, environmentId: ENV, rootId: ROOT, from, to });
    return { n, token, commit: (x: WorkspaceModel) => reduce(x, { t: "MoveCommitted", scope, token, environmentId: ENV, rootId: ROOT, from, to }) };
  };

  test("CQAm: the active tab and the selection follow a move that settles after A to B to A", () => {
    let m = opened(["a.txt", "b.txt"]);
    m = reduce(m, { t: "Activate", scope: "A", id: idOf("a.txt") });
    m = reduce(m, { t: "Select", scope: "A", id: idOf("a.txt") });
    const mv = move(m, "a.txt", "c.txt");
    m = reduce(reduce(mv.n, { t: "SwitchScope", to: "B" }), { t: "SwitchScope", to: "A" });
    m = mv.commit(m);
    const s = m.scopes.get("A")!;
    expect(s.activeTabId).toBe(idOf("c.txt"));
    expect(s.selectedId).toBe(idOf("c.txt"));
    expect(tab(m, "c.txt", "A")).toBeDefined();
  });

  test("CQAm: a tab the user chose after returning is not changed by the settling move", () => {
    let m = opened(["a.txt", "b.txt"]);
    m = reduce(m, { t: "Activate", scope: "A", id: idOf("a.txt") });
    const mv = move(m, "a.txt", "c.txt");
    m = reduce(mv.n, { t: "Activate", scope: "A", id: idOf("b.txt") });
    m = mv.commit(m);
    expect(m.scopes.get("A")!.activeTabId).toBe(idOf("b.txt"));
  });

  test("CQAm: a restored active tab that is not among the restored tabs is dropped", () => {
    const m = createWorkspaceModel("A", [baseTab("a.txt")], { activeTabId: idOf("zzz"), selectedId: idOf("a.txt") });
    expect(m.scopes.get("A")).toMatchObject({ activeTabId: null, selectedId: idOf("a.txt") });
  });

  test("CQAe: the page-exit warning is on while any scope holds a draft or a save, off when none does", () => {
    let m = opened(["a.txt"]);
    expect(needsUnloadWarning(m)).toBe(false);
    m = reduce(m, { t: "Edit", scope: "A", id: idOf("a.txt"), text: "typed" });
    m = reduce(m, { t: "SwitchScope", to: "B" }); // B is clean and shown; A's draft is parked
    expect(activeTabs(m)).toEqual([]);
    expect(needsUnloadWarning(m)).toBe(true);
    m = reduce(m, { t: "Revert", scope: "A", id: idOf("a.txt") });
    expect(needsUnloadWarning(m)).toBe(false);
    m = reduce(m, { t: "Edit", scope: "A", id: idOf("a.txt"), text: "typed" });
    m = reduce(m, { t: "SaveStarted", scope: "A", id: idOf("a.txt") });
    expect(needsUnloadWarning(m)).toBe(true);
  });

  test("CQBP: a stale or deleted tab is not a cache hit; a stale tab with a draft is", () => {
    let m = opened(["a.txt", "b.txt"]);
    m = reduce(m, { t: "Deleted", scope: "A", environmentId: ENV, rootId: ROOT, path: "a.txt", insts: captureInstances(m, ENV, ROOT, "a.txt") });
    expect(openOutcome(m, "A", idOf("a.txt"), false, 24)).toBe("load");
    expect(openOutcome(m, "A", idOf("b.txt"), false, 24)).toBe("present");
    let r: number;
    [m, r] = start(m, { t: "RefreshStarted", scope: "A", id: idOf("b.txt") });
    m = reduce(m, { t: "ReadDone", scope: "A", id: idOf("b.txt"), token: r, data: doc("changed", "v2") });
    expect(tab(m, "b.txt")!.stale).toBe(true);
    expect(openOutcome(m, "A", idOf("b.txt"), false, 24)).toBe("load");
    m = reduce(m, { t: "Edit", scope: "A", id: idOf("b.txt"), text: "mine" });
    expect(openOutcome(m, "A", idOf("b.txt"), false, 24)).toBe("present");
    expect(openOutcome(m, "A", idOf("b.txt"), true, 24)).toBe("dirty");
  });

  test("CQBZ: Deleted drops read ownership and settles loading; the old read is ignored", () => {
    let m = reduce(createWorkspaceModel("A"), { t: "Open", scope: "A", tab: baseTab("a.txt"), reload: true, limit: 24 });
    let rd: number;
    [m, rd] = start(m, { t: "ReadStarted", scope: "A", id: idOf("a.txt") });
    m = reduce(m, { t: "Deleted", scope: "A", environmentId: ENV, rootId: ROOT, path: "a.txt", insts: captureInstances(m, ENV, ROOT, "a.txt") });
    expect(tab(m, "a.txt")).toMatchObject({ loading: false, read: undefined, deleted: true });
    expect(needsRead(tab(m, "a.txt")!)).toBe(false);
    const after = reduce(m, { t: "ReadDone", scope: "A", id: idOf("a.txt"), token: rd, data: doc("ghost", "v1") });
    expect(after).toBe(m);
    expect(tab(after, "a.txt")!.data).toBeUndefined();
  });

  test("CQA1: a move that overlaps one in flight is refused, in either direction, until it settles", () => {
    let m = opened(["d/a.txt", "e/b.txt"]);
    const first = move(m, "d", "x");
    m = first.n;
    expect(moveBlock(m, "A", ENV, ROOT, "d/a.txt", "y")).toBeDefined(); // descendant of a held source
    expect(moveBlock(m, "A", ENV, ROOT, "z", "x/q")).toBeDefined(); // destination under a held destination
    expect(moveBlock(m, "A", ENV, ROOT, ".", "w")).toBeDefined(); // ancestor of everything
    expect(moveBlock(m, "A", ENV, ROOT, "e/b.txt", "w")).toBeUndefined();
    expect(reduce(m, { t: "MoveStarted", scope: "A", environmentId: ENV, rootId: ROOT, from: "d/a.txt", to: "y" })).toBe(m);
    // Another scope on the same root is held too.
    expect(moveBlock(reduce(m, { t: "SwitchScope", to: "B" }), "B", ENV, ROOT, "d", "q")).toBeDefined();
    m = first.commit(m);
    expect(moveBlock(m, "A", ENV, ROOT, "x", "d")).toBeUndefined();
  });

  test("GDw7q: a move in another scope on the same root reserves its paths against saves", () => {
    let m = opened(["d/a.txt", "e/c.txt"], "B");
    m = reduce(m, { t: "SwitchScope", to: "A" });
    m = move(m, "d", "x", "A").n;
    m = reduce(m, { t: "SwitchScope", to: "B" });
    m = reduce(m, { t: "Edit", scope: "B", id: idOf("d/a.txt"), text: "mine" });
    m = reduce(m, { t: "Edit", scope: "B", id: idOf("e/c.txt"), text: "other" });
    expect(canSave(m, "B", idOf("d/a.txt"))).toBe(false); // under A's pending move
    expect(reduce(m, { t: "SaveStarted", scope: "B", id: idOf("d/a.txt") })).toBe(m);
    expect(canSave(m, "B", idOf("e/c.txt"))).toBe(true); // unrelated path stays savable
  });

  test("CQBA: an edit cannot start on a loading tab; an existing draft keeps taking text", () => {
    let m = opened(["a.txt"]);
    m = reduce(m, { t: "Open", scope: "A", tab: baseTab("a.txt"), reload: true, limit: 24 }); // reload: loading, text retained
    expect(tab(m, "a.txt")!.loading).toBe(true);
    expect(reduce(m, { t: "Edit", scope: "A", id: idOf("a.txt"), text: "typed" })).toBe(m);
    const drafted = reduce(opened(["a.txt"]), { t: "Edit", scope: "A", id: idOf("a.txt"), text: "one" });
    const reloading = reduce(drafted, { t: "RefreshStarted", scope: "A", id: idOf("a.txt") });
    const typed = reduce({ ...reloading, scopes: new Map([["A", { ...reloading.scopes.get("A")!, tabs: reloading.scopes.get("A")!.tabs.map((t) => ({ ...t, loading: true })) }]]) }, { t: "Edit", scope: "A", id: idOf("a.txt"), text: "two" });
    expect(tab(typed, "a.txt")!.draft!.text).toBe("two");
  });

  test("CQBG: tabsOf names a scope exactly; the unkeyed scope is not the active one", () => {
    let m = createWorkspaceModel(undefined, [baseTab("u.txt")]);
    m = reduce(m, { t: "SwitchScope", to: "B", initial: [baseTab("b.txt")] });
    expect(tabsOf(m, undefined).map((t) => t.path)).toEqual(["u.txt"]);
    expect(tabsOf(m, "B").map((t) => t.path)).toEqual(["b.txt"]);
    expect(activeTabs(m).map((t) => t.path)).toEqual(["b.txt"]);
    m = reduce(m, { t: "SwitchScope", to: undefined });
    expect(activeTabs(m).map((t) => t.path)).toEqual(["u.txt"]);
  });
});

describe("provider facts bind to tab instances and apply to every scope on the root", () => {
  const moveStart = (m: WorkspaceModel, from: string, to: string, scope: ScopeKey = "A") =>
    start(m, { t: "MoveStarted", scope, environmentId: ENV, rootId: ROOT, from, to });
  const moveCommit = (m: WorkspaceModel, token: number, from: string, to: string, scope: ScopeKey = "A") =>
    reduce(m, { t: "MoveCommitted", scope, token, environmentId: ENV, rootId: ROOT, from, to });
  /** Scope B shows `paths` too, on the same root; A is shown afterwards. */
  const twoScopes = (paths: string[]) => {
    let m = opened(paths, "B");
    m = reduce(m, { t: "SwitchScope", to: "A" });
    for (const p of paths) {
      m = reduce(m, { t: "Open", scope: "A", tab: baseTab(p), reload: true, limit: 24 });
      let tk: number;
      [m, tk] = start(m, { t: "ReadStarted", scope: "A", id: idOf(p) });
      m = reduce(m, { t: "ReadDone", scope: "A", id: idOf(p), token: tk, data: doc(`text ${p}`, "v1") });
    }
    return m;
  };

  test("arch-2: a move carries only the tab instances that were under the source when it started", () => {
    let m = opened(["a.txt"]);
    let mv: number;
    [m, mv] = moveStart(m, "a.txt", "b.txt");
    // The file is replaced at the old path and reopened while the move's refresh is pending.
    m = reduce(m, { t: "Open", scope: "A", tab: baseTab("a.txt"), reload: true, limit: 24 });
    m = moveCommit(m, mv, "a.txt", "b.txt");
    expect(tab(m, "a.txt")).toBeDefined(); // the replacement stays where it was opened
    expect(tab(m, "a.txt")!.stale).toBe(true);
    expect(tab(m, "b.txt")).toBeUndefined();
  });

  test("arch-2/arch-5: a committed move reaches every scope on the root, and their drafts move with them", () => {
    let m = twoScopes(["d/a.txt"]);
    m = reduce(m, { t: "Edit", scope: "B", id: idOf("d/a.txt"), text: "typed in B" });
    expect(moveBlock(m, "A", ENV, ROOT, "d", "x")).toBeDefined(); // B's unsaved work protects the file
    m = reduce(m, { t: "Revert", scope: "B", id: idOf("d/a.txt") });
    let mv: number;
    [m, mv] = moveStart(m, "d", "x");
    m = reduce(m, { t: "Edit", scope: "B", id: idOf("d/a.txt"), text: "typed while moving" });
    m = moveCommit(m, mv, "d", "x");
    expect(tab(m, "d/a.txt", "B")).toBeUndefined();
    expect(tab(m, "x/a.txt", "B")!.draft!.text).toBe("typed while moving");
    expect(tab(m, "x/a.txt", "A")).toBeDefined();
  });

  test("arch-3/arch-5: a delete marks only the instances open when it started, in every scope", () => {
    let m = twoScopes(["a.txt", "b.txt"]);
    m = reduce(m, { t: "Edit", scope: "B", id: idOf("a.txt"), text: "typed in B" });
    expect(deleteBlock(m, "A", ENV, ROOT, "a.txt")).toBeDefined(); // B's unsaved work protects it
    const insts = captureInstances(m, ENV, ROOT, "b.txt");
    // b.txt is recreated and reopened in A while the delete settles.
    m = reduce(m, { t: "Open", scope: "A", tab: baseTab("b.txt"), reload: true, limit: 24 });
    m = reduce(m, { t: "Deleted", scope: "A", environmentId: ENV, rootId: ROOT, path: "b.txt", insts });
    expect(tab(m, "b.txt", "A")!.deleted).toBeFalsy(); // the replacement settles on its own
    expect(tab(m, "b.txt", "A")!.loading).toBe(true);
    expect(tab(m, "b.txt", "B")!.deleted).toBe(true); // B's view of the deleted file is told
  });

  test("arch-6: an old-path 'missing' result before the move settles is not carried to the destination", () => {
    let m = opened(["a.txt"]);
    let mv: number, rd: number;
    [m, mv] = moveStart(m, "a.txt", "b.txt");
    [m, rd] = start(m, { t: "RefreshStarted", scope: "A", id: idOf("a.txt") });
    m = reduce(m, { t: "ReadFailed", scope: "A", id: idOf("a.txt"), token: rd, message: "ENOENT: no such file" });
    m = moveCommit(m, mv, "a.txt", "b.txt");
    expect(tab(m, "b.txt")!.deleted).toBeFalsy();
    expect(tab(m, "b.txt")!.error).toBeUndefined();
  });

  test("r7: a reload that finished before the delete settled is read again, not served as the removed file", () => {
    let m = twoScopes(["a.txt"]);
    const insts = captureInstances(m, ENV, ROOT, "a.txt");
    // A reloads a.txt while the provider is removing it, and the read sees the file just before it goes.
    m = reduce(m, { t: "Open", scope: "A", tab: baseTab("a.txt"), reload: true, limit: 24 });
    let rd: number;
    [m, rd] = start(m, { t: "ReadStarted", scope: "A", id: idOf("a.txt") });
    m = reduce(m, { t: "ReadDone", scope: "A", id: idOf("a.txt"), token: rd, data: doc("text a.txt", "v1") });
    expect(tab(m, "a.txt", "A")!.stale).toBe(false);
    m = reduce(m, { t: "Deleted", scope: "A", environmentId: ENV, rootId: ROOT, path: "a.txt", insts });
    expect(tab(m, "a.txt", "A")!.deleted).toBeFalsy(); // it may be a recreated file: not declared deleted
    expect(tab(m, "a.txt", "A")!.stale).toBe(true); // but not trusted until read again
    expect(tab(m, "a.txt", "B")!.deleted).toBe(true);
  });

  test("r7: a move that replaces a file another scope holds marks that tab stale, so it is read again", () => {
    let m = opened(["y.txt"], "B");
    m = reduce(m, { t: "SwitchScope", to: "A" });
    m = reduce(m, { t: "Open", scope: "A", tab: baseTab("x.txt"), reload: true, limit: 24 });
    let rd: number;
    [m, rd] = start(m, { t: "ReadStarted", scope: "A", id: idOf("x.txt") });
    m = reduce(m, { t: "ReadDone", scope: "A", id: idOf("x.txt"), token: rd, data: doc("text x.txt", "v1") });
    expect(tab(m, "y.txt", "B")!.stale).toBeFalsy();
    let mv: number;
    [m, mv] = moveStart(m, "x.txt", "y.txt");
    m = moveCommit(m, mv, "x.txt", "y.txt");
    expect(tab(m, "y.txt", "A")).toBeDefined();
    expect(tab(m, "y.txt", "B")!.stale).toBe(true); // B's copy is the file the move replaced
  });

  test("r8: a read in flight when the delete settles is superseded, so it cannot install the removed file", () => {
    let m = twoScopes(["a.txt"]);
    const insts = captureInstances(m, ENV, ROOT, "a.txt");
    m = reduce(m, { t: "Open", scope: "A", tab: baseTab("a.txt"), reload: true, limit: 24 });
    let rd: number;
    [m, rd] = start(m, { t: "ReadStarted", scope: "A", id: idOf("a.txt") });
    m = reduce(m, { t: "Deleted", scope: "A", environmentId: ENV, rootId: ROOT, path: "a.txt", insts });
    m = reduce(m, { t: "ReadDone", scope: "A", id: idOf("a.txt"), token: rd, data: doc("removed text", "v0") });
    expect(tab(m, "a.txt", "A")!.stale).toBe(true);
    expect(tab(m, "a.txt", "A")!.data?.text).not.toBe("removed text");
    expect(needsRead(tab(m, "a.txt", "A")!)).toBe(true); // read afresh
  });

  test("r8: a deleted file takes no new draft; a draft already open keeps its text", () => {
    let m = twoScopes(["a.txt", "b.txt"]);
    m = reduce(m, { t: "Edit", scope: "A", id: idOf("b.txt"), text: "kept" });
    const insts = captureInstances(m, ENV, ROOT, "a.txt");
    m = reduce(m, { t: "Deleted", scope: "A", environmentId: ENV, rootId: ROOT, path: "a.txt", insts });
    expect(reduce(m, { t: "Edit", scope: "A", id: idOf("a.txt"), text: "new" })).toBe(m);
    const bInsts = new Set([...captureInstances(m, ENV, ROOT, "b.txt")]);
    m = reduce(m, { t: "Deleted", scope: "A", environmentId: ENV, rootId: ROOT, path: "b.txt", insts: bInsts });
    m = reduce(m, { t: "Edit", scope: "A", id: idOf("b.txt"), text: "kept, more" });
    expect(tab(m, "b.txt", "A")!.draft!.text).toBe("kept, more");
  });

  test("r8: a destination read in flight when a move commits is superseded", () => {
    let m = opened(["y.txt"], "B");
    m = reduce(m, { t: "SwitchScope", to: "A" });
    m = reduce(m, { t: "Open", scope: "A", tab: baseTab("x.txt"), reload: true, limit: 24 });
    let rd: number;
    [m, rd] = start(m, { t: "ReadStarted", scope: "A", id: idOf("x.txt") });
    m = reduce(m, { t: "ReadDone", scope: "A", id: idOf("x.txt"), token: rd, data: doc("text x.txt", "v1") });
    // B reloads y.txt (a full read) just before the move replaces it.
    m = reduce(m, { t: "Open", scope: "B", tab: baseTab("y.txt"), reload: true, limit: 24 });
    let rf: number;
    [m, rf] = start(m, { t: "ReadStarted", scope: "B", id: idOf("y.txt") });
    let mv: number;
    [m, mv] = moveStart(m, "x.txt", "y.txt");
    m = moveCommit(m, mv, "x.txt", "y.txt");
    m = reduce(m, { t: "ReadDone", scope: "B", id: idOf("y.txt"), token: rf, data: doc("old y", "v0") });
    expect(tab(m, "y.txt", "B")!.stale).toBe(true);
    expect(tab(m, "y.txt", "B")!.data?.text).not.toBe("old y");
    expect(needsRead(tab(m, "y.txt", "B")!)).toBe(true); // read afresh against the moved file
  });

  test("r9: a read in flight on a tab reopened at the old path is superseded when the move commits", () => {
    let m = opened(["a.txt"]);
    let mv: number;
    [m, mv] = moveStart(m, "a.txt", "b.txt");
    m = reduce(m, { t: "Open", scope: "A", tab: baseTab("a.txt"), reload: true, limit: 24 });
    let rd: number;
    [m, rd] = start(m, { t: "ReadStarted", scope: "A", id: idOf("a.txt") });
    m = moveCommit(m, mv, "a.txt", "b.txt");
    m = reduce(m, { t: "ReadDone", scope: "A", id: idOf("a.txt"), token: rd, data: doc("moved away", "v1") });
    expect(tab(m, "a.txt")!.stale).toBe(true);
    expect(tab(m, "a.txt")!.data?.text).not.toBe("moved away");
    expect(needsRead(tab(m, "a.txt")!)).toBe(true);
  });
});
