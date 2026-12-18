import { decode } from "./composition.ts";

export type NotebookEndpoint = { url: string; token?: string | undefined };
type Row = { name: string; raw: string; version: number };
export const localRoot = (scope: string) => "astryx:composition:1:" + encodeURIComponent(scope);
const keyOf = (root: string, name: string) => (name === "Notebook" ? root : root + ":book/" + encodeURIComponent(name));
const warnOf = () => (e: BeforeUnloadEvent) => {
  e.preventDefault();
  e.returnValue = true;
};

/**
 * Drafts a closed shelf never sent, kept per authority identity until a shelf with the same identity adopts them.
 * They are never sent automatically: the adopting shelf shows them as failed saves, so the user decides (Retry).
 * The registry owns its own page-exit warning while it holds anything.
 */
const unsent = new Map<string, Map<string, Row>>();
const unsentWarn = warnOf();
const syncUnsentWarning = () => {
  if (unsent.size) window.addEventListener("beforeunload", unsentWarn);
  else window.removeEventListener("beforeunload", unsentWarn);
};

class Conflict extends Error {}
class Closed extends Error {}
const digest = async (raw: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw))), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
let shelves = 0;
/** A short non-reversible fingerprint (cyrb53). Lets a draft be tied to a principal without storing the token. */
const fingerprint = (text: string) => {
  let a = 0xdeadbeef,
    b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
};
export type ShelfSnapshot = { message: string; failed: boolean; conflicted: boolean };

// One serial writer per notebook. A later gesture can replace the waiting snapshot, never an in-flight one.
export class NotebookShelf {
  private rows = new Map<string, Row>();
  /** The per-key operation queues. A key is busy exactly while its queue is non-empty. */
  private tails = new Map<string, Promise<void>>();
  private depth = new Map<string, number>();
  private flushWaiting = new Set<string>();
  private snap: ShelfSnapshot = { message: "", failed: false, conflicted: false };
  private errors = new Map<string, string>();
  /** Server copies that refused a write because their revision moved on. */
  private conflicts = new Map<string, Row>();
  /** Distinguishes shelves, so page-lifetime recovery state is never shared between them. */
  readonly id = ++shelves;
  /** Stable across shelf instances: scope, endpoint and principal. Never contains the token itself. */
  readonly identity: string;
  private listeners = new Set<() => void>();
  /** This shelf's own page-exit warning: its lifetime follows this shelf's obligations, not any other shelf's. */
  private warn = warnOf();
  /** Keys whose latest text the server has not acknowledged. */
  private unacked = new Set<string>();
  private closed = false;
  private headers: Record<string, string> = { "content-type": "application/json" };
  constructor(
    private endpoint: NotebookEndpoint,
    private root: string,
  ) {
    if (endpoint.token) this.headers.authorization = "Bearer " + endpoint.token;
    this.identity = [root, endpoint.url, endpoint.token ? fingerprint(endpoint.token) : ""].join("\u0000");
  }
  private get busy() {
    return this.depth.size > 0;
  }
  /** The only way to run work for a key. Operations for one key never overlap. */
  private enqueue(key: string, op: () => Promise<void>) {
    this.depth.set(key, (this.depth.get(key) ?? 0) + 1);
    const run = (this.tails.get(key) ?? Promise.resolve()).then(async () => {
      try {
        await op();
      } finally {
        const left = (this.depth.get(key) ?? 1) - 1;
        if (left > 0) this.depth.set(key, left);
        else {
          this.depth.delete(key);
          this.tails.delete(key);
        }
        this.notify();
      }
    });
    this.tails.set(key, run.catch(() => {}));
    this.notify();
    return run;
  }
  getItem(key: string) {
    return this.rows.get(key)?.raw ?? null;
  }
  keys() {
    return [...this.rows.keys()];
  }
  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };
  state = () => [...this.errors.values()][0] || (this.busy ? "Saving…" : "Saved to database");
  /** One object per state: useSyncExternalStore sees the same reference until something changes. */
  snapshot = (): ShelfSnapshot => {
    const message = this.state(),
      failed = this.failed(),
      conflicted = this.conflicted();
    const cur = this.snap;
    if (cur.message !== message || cur.failed !== failed || cur.conflicted !== conflicted)
      this.snap = { message, failed, conflicted };
    return this.snap;
  };
  failed() {
    return this.errors.size > 0;
  }
  conflicted() {
    return this.conflicts.size > 0;
  }
  private notify() {
    if (!this.closed && (this.busy || this.errors.size)) window.addEventListener("beforeunload", this.warn);
    else window.removeEventListener("beforeunload", this.warn);
    for (const cb of this.listeners) cb();
  }
  /**
   * The workspace that authorized this shelf is gone. A write already sent finishes under the authority it was
   * sent with; nothing queued is sent afterwards. Text the server has not acknowledged is kept for a later shelf with
   * the same identity, which offers it as a failed save instead of sending it.
   */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.keepUnsent();
    this.notify();
  }
  private keepUnsent() {
    if (!this.unacked.size) return;
    const kept = unsent.get(this.identity) ?? new Map<string, Row>();
    for (const key of this.unacked) {
      const row = this.rows.get(key);
      if (row) kept.set(key, { ...row });
    }
    unsent.set(this.identity, kept);
    syncUnsentWarning();
  }
  /** Our own write landed after close: a kept draft typed on top of it is now based on that revision. */
  private rebase(key: string, version: number) {
    const kept = this.closed ? unsent.get(this.identity)?.get(key) : undefined;
    if (kept) kept.version = version;
  }
  /** A write that was already in flight when this shelf closed landed after all: it is not unsent. */
  private settled(key: string, raw: string) {
    if (!this.closed) return;
    const kept = unsent.get(this.identity);
    if (kept?.get(key)?.raw !== raw) return;
    kept.delete(key);
    if (!kept.size) unsent.delete(this.identity);
    syncUnsentWarning();
  }
  /** Bring back drafts an earlier shelf with this identity could not send, as failed saves awaiting Retry. */
  private adoptUnsent() {
    const kept = unsent.get(this.identity);
    if (!kept) return;
    unsent.delete(this.identity);
    syncUnsentWarning();
    for (const [key, row] of kept) {
      // Keep the revision the draft was based on: a server copy that moved on since then is a conflict.
      this.rows.set(key, { ...row });
      this.unacked.add(key);
      this.errors.set(key, row.name + " has changes that were not saved before the workspace changed. Retry to save them.");
    }
  }
  async load() {
    const res = await fetch(this.endpoint.url, { headers: this.headers, cache: "no-store" });
    if (!res.ok) throw Error("Cannot open notebooks");
    for (const row of (await res.json()) as Row[]) {
      decode(row.raw);
      this.rows.set(keyOf(this.root, row.name), row);
    }
    // Keep legacy keys as backups. Mark each successful migration independently.
    for (const key of Object.keys(localStorage)) {
      if (key !== this.root && (!key.startsWith(this.root + ":book/") || key.endsWith(":view"))) continue;
      const marker = "migrated:" + key;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      // The marker records the browser revision that was migrated. A local notebook edited since (for
      // example while it was opened without an endpoint) has a different revision and goes through the
      // same conflict-copy path again. A bare "1" marks a migration whose revision was not recorded.
      const migrated = localStorage.getItem(marker);
      const revision = await digest(raw);
      if (migrated === "1" || (migrated !== null && this.migratedRevision(migrated) === revision)) continue;
      try {
        decode(raw);
      } catch {
        throw Error("Unreadable browser notebook. Original retained.");
      }
      const name = this.name(key);
      let dest = key;
      for (let n = 1; this.rows.has(dest) && this.getItem(dest) !== raw; n++)
        dest = keyOf(this.root, name + " (browser " + n + ")");
      if (!this.rows.has(dest)) {
        const row = { name: this.name(dest), raw, version: 0 };
        row.version = await this.send(row);
        this.rows.set(dest, row);
      }
      localStorage.setItem(marker, JSON.stringify({ revision, destination: dest }));
    }
    this.adoptUnsent();
    this.notify();
    return this;
  }
  private migratedRevision(marker: string) {
    try {
      return (JSON.parse(marker) as { revision?: string }).revision;
    } catch {
      return undefined;
    }
  }
  private name(key: string) {
    return key === this.root ? "Notebook" : decodeURIComponent(key.slice((this.root + ":book/").length));
  }
  private async send(row: Row) {
    // Checked when the request would start: a queued write never runs under a successor's authority.
    if (this.closed) throw new Closed("Shelf closed");
    const res = await fetch(this.endpoint.url, { method: "POST", headers: this.headers, body: JSON.stringify(row) });
    if (res.status === 409) throw new Conflict("Save refused");
    if (!res.ok) throw Error("Save refused");
    return ((await res.json()) as { version: number }).version;
  }
  setItem(key: string, raw: string) {
    const row = this.rows.get(key) ?? { name: this.name(key), raw, version: 0 };
    row.raw = raw;
    this.rows.set(key, row);
    this.unacked.add(key);
    if (this.closed) return this.keepUnsent();
    // A flush that has not started yet will send the newest raw, so one waiting flush is enough.
    if (this.flushWaiting.has(key)) return;
    this.flushWaiting.add(key);
    void this.enqueue(key, async () => {
      this.flushWaiting.delete(key);
      await this.flush(key, row);
    });
  }
  retry() {
    for (const key of [...this.errors.keys()]) {
      if (this.conflicts.has(key)) void this.enqueue(key, () => this.reconcile(key));
      else this.setItem(key, this.rows.get(key)!.raw);
    }
  }
  /**
   * Explicit recovery: replace the server copy with this browser's draft. The command carries the precondition the
   * user acted on: the conflict revision on screen when the button was pressed. If reconciliation replaced that
   * conflict before the command runs, the newer conflict is kept and another request is needed.
   */
  overwrite() {
    for (const [key, shown] of [...this.conflicts])
      void this.enqueue(key, async () => {
        const server = this.conflicts.get(key);
        const row = this.rows.get(key);
        // Decided when it runs: an earlier queued operation may already have settled or replaced the conflict.
        if (!server || !row || server.version !== shown.version) return;
        this.conflicts.delete(key);
        this.errors.delete(key);
        row.version = server.version;
        await this.flush(key, row);
      });
  }
  /** After a refused write, learn what the server holds before sending anything again. Runs inside the key's queue. */
  private async reconcile(key: string) {
    const row = this.rows.get(key);
    if (!row || this.closed) return;
    const mine = row.raw;
    this.notify();
    try {
      const res = await fetch(this.endpoint.url, { headers: this.headers, cache: "no-store" });
      if (!res.ok) throw Error("Cannot open notebooks");
      const server = ((await res.json()) as Row[]).find((r) => r.name === row.name);
      if (server && server.raw === row.raw) {
        // The write did land (another tab, or a lost response): acknowledge it.
        row.version = server.version;
        if (row.raw === mine) {
          this.unacked.delete(key);
          this.settled(key, mine);
        }
        this.conflicts.delete(key);
        this.errors.delete(key);
        // Typed while we were asking: that edit still needs its own write.
        if (row.raw !== mine) this.setItem(key, row.raw);
      } else if (server && server.version !== row.version) {
        this.conflicts.set(key, server);
        this.errors.set(key, row.name + " changed elsewhere. Your draft is kept; overwrite the other copy only if you mean to.");
      } else {
        // The revision is current, so the server refused the content itself. Resending cannot help.
        this.errors.set(key, row.name + " was refused by the server. Download a copy before reloading.");
      }
    } catch {
      this.errors.set(key, row.name + " was not saved. Check the connection or download a copy before reloading.");
    }
  }
  /** Runs inside the key's queue. While a conflict is recorded, learn the server state instead of sending. */
  private async flush(key: string, row: Row) {
    if (this.conflicts.has(key)) return this.reconcile(key);
    this.errors.delete(key);
    this.notify();
    try {
      let sent: string;
      do {
        sent = row.raw;
        row.version = await this.send(row);
        this.rebase(key, row.version);
      } while (row.raw !== sent);
      this.unacked.delete(key);
      this.settled(key, sent);
    } catch (err) {
      if (err instanceof Closed) return;
      this.errors.set(key, row.name + " was not saved. Check the connection or download a copy before reloading.");
      if (err instanceof Conflict) await this.reconcile(key);
    }
  }
}
