// DEBT-021 support: a consistent rows+checkpoint read for stores without a native snapshot read.
// Reading the checkpoint FIRST and the rows second guarantees the reported checkpoint is never ahead
// of the returned rows — the rows may be newer (a fold landed between the reads), never older.
import type { DurableStore, ProjectionSnapshot } from "./types.ts";

export async function readProjectionSnapshotFallback(store: DurableStore, name: string): Promise<ProjectionSnapshot> {
  const checkpoint = await store.getProjection(name);
  const rows = await store.listProjection(name);
  return { checkpoint, rows };
}

/** The store's native consistent snapshot when available, else the ordered fallback. */
export function readProjectionSnapshot(store: DurableStore, name: string): Promise<ProjectionSnapshot> {
  return store.readProjectionSnapshot ? store.readProjectionSnapshot(name) : readProjectionSnapshotFallback(store, name);
}

/** The highest committed store position, or 0 when empty (SEA-Forge#153 stream-cursor head).
 * Native when the store implements `headPosition`; otherwise derived from `readAll`, whose
 * contract is store-position order, so the last event's position is the head (a full scan —
 * only legacy stores without the native query pay it). */
export async function storeHeadPosition(store: DurableStore): Promise<number> {
  if (store.headPosition) return store.headPosition();
  const all = await store.readAll();
  return all.length === 0 ? 0 : all[all.length - 1]!.position;
}
