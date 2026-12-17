import { decode } from "./composition.ts";

export type NotebookEndpoint = { url: string; token?: string | undefined };
type Row = { name: string; raw: string; version: number };
export const localRoot = (scope: string) => "astryx:composition:1:" + encodeURIComponent(scope);
const keyOf = (root: string, name: string) => (name === "Notebook" ? root : root + ":book/" + encodeURIComponent(name));
const warn = (e: BeforeUnloadEvent) => {
  e.preventDefault();
  e.returnValue = true;
};

class Conflict extends Error {}
const digest = async (raw: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw))), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
let shelves = 0;

// One serial writer per notebook. A later gesture can replace the waiting snapshot, never an in-flight one.
export class NotebookShelf {
  private rows = new Map<string, Row>();
  private busy = new Set<string>();
  private errors = new Map<string, string>();
  /** Server copies that refused a write because their revision moved on. */
  private conflicts = new Map<string, Row>();
  /** Distinguishes shelves, so page-lifetime recovery state is never shared between them. */
  readonly id = ++shelves;
  private listeners = new Set<() => void>();
  private headers: Record<string, string> = { "content-type": "application/json" };
  constructor(
    private endpoint: NotebookEndpoint,
    private root: string,
  ) {
    if (endpoint.token) this.headers.authorization = "Bearer " + endpoint.token;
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
  state = () => [...this.errors.values()][0] || (this.busy.size ? "Saving…" : "Saved to database");
  failed() {
    return this.errors.size > 0;
  }
  conflicted() {
    return this.conflicts.size > 0;
  }
  private notify() {
    if (this.busy.size || this.errors.size) window.addEventListener("beforeunload", warn);
    else window.removeEventListener("beforeunload", warn);
    for (const cb of this.listeners) cb();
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
    const res = await fetch(this.endpoint.url, { method: "POST", headers: this.headers, body: JSON.stringify(row) });
    if (res.status === 409) throw new Conflict("Save refused");
    if (!res.ok) throw Error("Save refused");
    return ((await res.json()) as { version: number }).version;
  }
  setItem(key: string, raw: string) {
    const row = this.rows.get(key) ?? { name: this.name(key), raw, version: 0 };
    row.raw = raw;
    this.rows.set(key, row);
    if (!this.busy.has(key)) void this.flush(key, row);
  }
  retry() {
    for (const key of [...this.errors.keys()]) {
      if (this.conflicts.has(key)) void this.reconcile(key);
      else this.setItem(key, this.rows.get(key)!.raw);
    }
  }
  /** Explicit recovery: replace the server copy with this browser's draft. */
  overwrite() {
    for (const [key, server] of [...this.conflicts]) {
      const row = this.rows.get(key);
      this.conflicts.delete(key);
      this.errors.delete(key);
      if (!row) continue;
      row.version = server.version;
      void this.flush(key, row);
    }
    this.notify();
  }
  /** After a refused write, learn what the server holds before sending anything again. */
  private async reconcile(key: string) {
    const row = this.rows.get(key);
    if (!row) return;
    const mine = row.raw;
    this.busy.add(key);
    this.notify();
    try {
      const res = await fetch(this.endpoint.url, { headers: this.headers, cache: "no-store" });
      if (!res.ok) throw Error("Cannot open notebooks");
      const server = ((await res.json()) as Row[]).find((r) => r.name === row.name);
      if (server && server.raw === row.raw) {
        // The write did land (another tab, or a lost response): acknowledge it.
        row.version = server.version;
        this.conflicts.delete(key);
        this.errors.delete(key);
        // Typed while we were asking: that edit still needs its own write.
        if (row.raw !== mine) queueMicrotask(() => void this.flush(key, row));
      } else if (server && server.version !== row.version) {
        this.conflicts.set(key, server);
        this.errors.set(key, row.name + " changed elsewhere. Your draft is kept; overwrite the other copy only if you mean to.");
      } else {
        // The revision is current, so the server refused the content itself. Resending cannot help.
        this.errors.set(key, row.name + " was refused by the server. Download a copy before reloading.");
      }
    } catch {
      this.errors.set(key, row.name + " was not saved. Check the connection or download a copy before reloading.");
    } finally {
      this.busy.delete(key);
      this.notify();
    }
  }
  private async flush(key: string, row: Row) {
    this.busy.add(key);
    this.errors.delete(key);
    this.notify();
    try {
      let sent: string;
      do {
        sent = row.raw;
        row.version = await this.send(row);
      } while (row.raw !== sent);
    } catch (err) {
      this.errors.set(key, row.name + " was not saved. Check the connection or download a copy before reloading.");
      if (err instanceof Conflict) {
        this.busy.delete(key);
        await this.reconcile(key);
        return;
      }
    } finally {
      this.busy.delete(key);
      this.notify();
    }
  }
}
