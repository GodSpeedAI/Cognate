import { decode } from "./composition.ts";

export type NotebookEndpoint = { url: string; token?: string | undefined };
type Row = { name: string; raw: string; version: number };
export const localRoot = (scope: string) => "astryx:composition:1:" + encodeURIComponent(scope);
const keyOf = (root: string, name: string) => (name === "Notebook" ? root : root + ":book/" + encodeURIComponent(name));
const warn = (e: BeforeUnloadEvent) => {
  e.preventDefault();
  e.returnValue = true;
};

// One serial writer per notebook. A later gesture can replace the waiting snapshot, never an in-flight one.
export class NotebookShelf {
  private rows = new Map<string, Row>();
  private busy = new Set<string>();
  private errors = new Map<string, string>();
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
      if (localStorage.getItem(marker)) continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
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
      localStorage.setItem(marker, "1");
    }
    return this;
  }
  private name(key: string) {
    return key === this.root ? "Notebook" : decodeURIComponent(key.slice((this.root + ":book/").length));
  }
  private async send(row: Row) {
    const res = await fetch(this.endpoint.url, { method: "POST", headers: this.headers, body: JSON.stringify(row) });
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
    for (const key of [...this.errors.keys()]) this.setItem(key, this.rows.get(key)!.raw);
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
    } catch {
      this.errors.set(key, row.name + " was not saved. Check the connection or download a copy before reloading.");
    } finally {
      this.busy.delete(key);
      this.notify();
    }
  }
}
