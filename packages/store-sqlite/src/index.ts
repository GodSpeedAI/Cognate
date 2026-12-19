// Authoritative DurableStore on bun:sqlite (spec §13). Single-process writer; see README.md.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { ConcurrencyError, RecordConflictError, IdempotencyMismatchError, CheckpointConflictError, NotFoundError, RunOwnershipHeldError, StaleRunOwnerError, assertCommitBefore, validateNewEvent } from "@godspeedai/cognate-events";
import type {
  DurableStore,
  NewEvent,
  StoredEvent,
  RecordWrite,
  StoredRecord,
  CommitRequest,
  CommitOutcome,
  IdempotencyRecord,
  OutboxItem,
  OutboxStatus,
  OutboxSettlement,
  ProjectionCheckpoint,
  ProjectionCommit,
  ProjectionSnapshot,
  RunOwnershipClaim,
  RunOwnershipIdentity,
  RunOwnershipLease,
  Json,
} from "@godspeedai/cognate-events";
import { migrate } from "./schema.ts";

export interface SqliteStoreOptions {
  /** Database file path (its parent directory is created if missing), ":memory:", or a `file:` URI. */
  readonly path: string;
}

// A row shape as returned by bun:sqlite; kept loosely typed at the boundary and mapped
// into the exact DurableStore shapes below.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = any;

const EVENT_SELECT = "SELECT e.*, p.payload AS payload FROM events e LEFT JOIN payloads p ON p.event_id = e.event_id";

function mapEventRow(row: Row): StoredEvent {
  const event: Row = {
    eventId: row.event_id,
    streamId: row.stream_id,
    streamSequence: row.stream_sequence,
    position: row.position,
    eventType: row.event_type,
    schemaVersion: row.schema_version,
    occurredAt: row.occurred_at,
    recordedAt: row.recorded_at,
    tenant: row.tenant,
    correlationId: row.correlation_id,
    causationId: row.causation_id,
    runId: row.run_id,
    scopeId: row.scope_id,
    payload: row.payload != null ? JSON.parse(row.payload as string) : null,
  };
  if (row.component_id != null) event.componentId = row.component_id;
  if (row.fiber_id != null) event.fiberId = row.fiber_id;
  if (row.semantic_ref != null) event.semanticRef = JSON.parse(row.semantic_ref as string);
  if (row.metadata != null) event.metadata = JSON.parse(row.metadata as string);
  if (row.erasure_reason != null) event.erasure = { reason: row.erasure_reason, erasedAt: row.erasure_at };
  return event as StoredEvent;
}

function mapRecordRow(row: Row): StoredRecord {
  return { collection: row.collection, id: row.id, version: row.version, value: JSON.parse(row.value as string) };
}

// Priority order, most to least selective: a correlationId (one thread/session) or agent narrows to a small
// slice of the tenant's runs; tenant alone is the least selective (every run of that tenant), so it is only
// picked when nothing more selective was asked for. Field iteration order in `where` must not decide this —
// runtime-bun always builds `{ tenant, correlationId?, agent? }` with tenant first.
const RUNS_INDEX_PRIORITY: readonly (readonly [string, string])[] = [
  ["correlationId", "records_runs_correlation_idx"],
  ["agent", "records_runs_agent_idx"],
  ["tenant", "records_runs_tenant_idx"],
];

/**
 * Builds the exact SQL `listRecords` executes (exported so tests can prove, via `EXPLAIN QUERY PLAN` on this
 * same text, which index the real code path chooses — not a hand-written approximation of it).
 *
 * Equality filters push down as `json_extract(value, '$.<field>')` so a matching field can be served by an
 * expression index (schema.ts migration 3) instead of loading every row in the collection and filtering in
 * JS. The partial indexes are conditioned on a literal `collection = 'runs'`, which SQLite only matches
 * against a literal in the query (a bound `?` parameter defeats partial-index selection even when its value
 * happens to be "runs"), so a collection name safe to embed literally is inlined. Without an `INDEXED BY`
 * hint, SQLite's planner may still favor the always-present `(collection, id)` primary key over a selective
 * partial index on a small table (no `ANALYZE` statistics); the hint keeps the lookup scoped to the matching
 * slice of runs regardless of table size, which is the DEBT-019 concern.
 */
export function buildListRecordsQuery(collection: string, where?: { readonly [field: string]: string | number | boolean | null }): { readonly sql: string; readonly params: readonly unknown[] } {
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(collection)) throw new Error(`listRecords: invalid collection name "${collection}"`);
  const indexHint = collection === "runs" && where ? RUNS_INDEX_PRIORITY.find(([f]) => f in where)?.[1] : undefined;
  let sql = `SELECT * FROM records${indexHint ? ` INDEXED BY ${indexHint}` : ""} WHERE collection = '${collection}'`;
  const params: unknown[] = [];
  for (const [field, value] of Object.entries(where ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) throw new Error(`listRecords: invalid field name "${field}"`);
    sql += value === null ? ` AND json_extract(value, '$.${field}') IS NULL` : ` AND json_extract(value, '$.${field}') = ?`;
    if (value !== null) params.push(value);
  }
  sql += " ORDER BY id";
  return { sql, params };
}

function mapOutboxRow(row: Row): OutboxItem {
  const item: OutboxItem = {
    id: row.id,
    topic: row.topic,
    payload: JSON.parse(row.payload as string),
    status: row.status as OutboxStatus,
    attempts: row.attempts,
    availableAt: row.claimed_until,
    lastError: row.last_error ?? null,
    receipt: row.receipt != null ? JSON.parse(row.receipt as string) : null,
    createdAt: row.created_at,
  };
  if (row.lease_owner != null) return { ...item, lease: { ownerId: row.lease_owner, generation: row.lease_generation, expiresAt: row.claimed_until } };
  return item;
}

function mapCheckpointRow(row: Row): ProjectionCheckpoint {
  return {
    name: row.name,
    version: row.version,
    position: row.position,
    status: row.status,
    error: row.error_event_id != null ? { position: row.error_position, eventId: row.error_event_id, message: row.error_message } : null,
  };
}

export function openSqliteStore(options: SqliteStoreOptions): DurableStore {
  if (options.path !== ":memory:" && !options.path.startsWith("file:")) mkdirSync(dirname(options.path), { recursive: true });
  const db = new Database(options.path, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  // Durability over speed: fsync on every commit (spec §31.2 "fail closed" — a decision must
  // never be reported committed before SQLite has actually persisted it). WAL + synchronous=FULL
  // fsyncs the WAL on every transaction commit, so a crash cannot lose or reorder a committed decision.
  db.exec("PRAGMA synchronous = FULL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  // Erased payload bytes are overwritten in place rather than merely unlinked, so `erasePayload`
  // (spec §32) leaves nothing recoverable from freed pages once the WAL is checkpointed.
  db.exec("PRAGMA secure_delete = ON");
  try {
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }

  let closed = false;
  const listeners = new Set<(events: readonly StoredEvent[]) => void>();

  function assertOpen(): void {
    if (closed) throw new Error("store-sqlite: store is closed");
  }

  function ensureStream(streamId: string): void {
    db.query("INSERT OR IGNORE INTO event_streams (stream_id, version) VALUES (?, 0)").run(streamId);
  }

  function streamVersionRow(streamId: string): number {
    const row = db.query("SELECT version FROM event_streams WHERE stream_id = ?").get(streamId) as { version: number } | null;
    return row?.version ?? 0;
  }

  function insertEventRow(streamId: string, sequence: number, event: NewEvent, recordedAt: string): StoredEvent {
    const eventId = event.eventId ?? crypto.randomUUID();
    db.query(
      `INSERT INTO events (event_id, stream_id, stream_sequence, event_type, schema_version, occurred_at, recorded_at, tenant, correlation_id, causation_id, run_id, scope_id, component_id, fiber_id, semantic_ref, metadata)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      eventId,
      streamId,
      sequence,
      event.eventType,
      event.schemaVersion,
      event.occurredAt,
      recordedAt,
      event.tenant,
      event.correlationId,
      event.causationId,
      event.runId,
      event.scopeId,
      event.componentId ?? null,
      event.fiberId ?? null,
      event.semanticRef ? JSON.stringify(event.semanticRef) : null,
      event.metadata ? JSON.stringify(event.metadata) : null,
    );
    db.query("INSERT INTO payloads (event_id, payload) VALUES (?, ?)").run(eventId, JSON.stringify(event.payload));
    const row = db.query(`${EVENT_SELECT} WHERE e.event_id = ?`).get(eventId) as Row;
    return mapEventRow(row);
  }

  function applyRecordWrite(write: RecordWrite): StoredRecord {
    const row = db.query("SELECT version FROM records WHERE collection = ? AND id = ?").get(write.collection, write.id) as { version: number } | null;
    const current = row?.version ?? 0;
    if (current !== write.expectedVersion) throw new RecordConflictError(write.collection, write.id, write.expectedVersion, current);
    const version = current + 1;
    db.query(
      `INSERT INTO records (collection, id, version, value) VALUES (?, ?, ?, ?)
       ON CONFLICT (collection, id) DO UPDATE SET version = excluded.version, value = excluded.value`,
    ).run(write.collection, write.id, version, JSON.stringify(write.value));
    return { collection: write.collection, id: write.id, version, value: write.value };
  }

  /**
   * A credential must match the run's current owner and generation exactly, so a stale pass is refused with nothing
   * appended. An uncredited write to an enrolled run is administrative (cancel, continuation resolution, artifacts) and
   * commits under its own authorization; an unenrolled run writes as before, but a credential for it is refused.
   */
  function assertRunOwnership(request: CommitRequest): void {
    const credentials = new Map<string, RunOwnershipIdentity>();
    for (const { runOwnership } of request.appends) {
      if (!runOwnership) continue;
      const prior = credentials.get(runOwnership.runId);
      if (prior && (prior.ownerId !== runOwnership.ownerId || prior.generation !== runOwnership.generation)) throw new StaleRunOwnerError(runOwnership.runId, undefined);
      credentials.set(runOwnership.runId, runOwnership);
    }
    for (const [runId, credential] of credentials) {
      const row = db.query("SELECT owner_id, generation FROM run_leases WHERE run_id = ?").get(runId) as Row | null;
      if (!row) throw new StaleRunOwnerError(runId, undefined);
      if (credential.ownerId !== (row.owner_id ?? "") || credential.generation !== row.generation) throw new StaleRunOwnerError(runId, { ownerId: row.owner_id, generation: row.generation });
    }
  }

  const commitTxn = db.transaction((request: CommitRequest, expiresAtMs?: number): CommitOutcome => {
    // Phase A — validate every envelope before anything is written (spec §10).
    for (const append of request.appends) for (const event of append.events) validateNewEvent(event);

    // Phase B — idempotency: duplicate replays the recorded result; a fingerprint mismatch is an error.
    if (request.idempotency) {
      const existing = db
        .query("SELECT fingerprint, result, event_ids FROM idempotency WHERE scope = ? AND key = ?")
        .get(request.idempotency.scope, request.idempotency.key) as { fingerprint: string; result: string; event_ids: string } | null;
      if (existing) {
        if (existing.fingerprint !== request.idempotency.fingerprint) {
          throw new IdempotencyMismatchError(request.idempotency.scope, request.idempotency.key);
        }
        const ids = JSON.parse(existing.event_ids) as string[];
        const events = ids.map((id) => mapEventRow(db.query(`${EVENT_SELECT} WHERE e.event_id = ?`).get(id) as Row));
        assertCommitBefore(expiresAtMs);
        return { kind: "duplicate", events, result: JSON.parse(existing.result) as Json };
      }
    }

    // Phase C — CAS every stream's expected version before writing any event.
    const streamVersions = new Map<string, number>();
    for (const append of request.appends) {
      ensureStream(append.streamId);
      const current = streamVersionRow(append.streamId);
      if (current !== append.expectedVersion) throw new ConcurrencyError(append.streamId, append.expectedVersion, current);
      streamVersions.set(append.streamId, current);
    }

    // Phase C2 — fenced run-write ownership (docs/contracts/run-write-ownership.md).
    assertRunOwnership(request);

    // Phase D — CAS every record write before applying any of them.
    for (const write of request.records ?? []) {
      const row = db.query("SELECT version FROM records WHERE collection = ? AND id = ?").get(write.collection, write.id) as { version: number } | null;
      const current = row?.version ?? 0;
      if (current !== write.expectedVersion) throw new RecordConflictError(write.collection, write.id, write.expectedVersion, current);
    }

    // Phase E — insert events; the store assigns sequence/position/id/recordedAt.
    const recordedAt = new Date().toISOString();
    const storedEvents: StoredEvent[] = [];
    for (const append of request.appends) {
      let sequence = streamVersions.get(append.streamId) ?? 0;
      for (const event of append.events) {
        sequence += 1;
        storedEvents.push(insertEventRow(append.streamId, sequence, event, recordedAt));
      }
      db.query("UPDATE event_streams SET version = ? WHERE stream_id = ?").run(sequence, append.streamId);
    }

    // Phase F — apply record writes (already validated above).
    const storedRecords = (request.records ?? []).map((write) => applyRecordWrite(write));

    // Phase G — outbox intents; a reused id fails the whole decision (unique constraint).
    for (const item of request.outbox ?? []) {
      db.query("INSERT INTO outbox (id, topic, payload, created_at) VALUES (?, ?, ?, ?)").run(item.id, item.topic, JSON.stringify(item.payload), recordedAt);
    }

    // Phase H — record the idempotency key against the result and the events it produced.
    const result: Json = request.result ?? null;
    if (request.idempotency) {
      db.query("INSERT INTO idempotency (scope, key, fingerprint, result, event_ids, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        request.idempotency.scope,
        request.idempotency.key,
        request.idempotency.fingerprint,
        JSON.stringify(result),
        JSON.stringify(storedEvents.map((e) => e.eventId)),
        recordedAt,
      );
    }

    assertCommitBefore(expiresAtMs);
    return { kind: "committed", events: storedEvents, records: storedRecords, result };
  });

  const claimRunOwnershipTxn = db.transaction(({ runId, ownerId, now, leaseMs }: RunOwnershipClaim): RunOwnershipLease => {
    const row = db.query("SELECT owner_id, generation, claimed_until FROM run_leases WHERE run_id = ?").get(runId) as Row | null;
    // The current owner refreshes its own lease and keeps the generation; anyone else waits for it to expire.
    const refresh = row !== null && row.owner_id === ownerId;
    if (row && !refresh && row.claimed_until > now) {
      throw new RunOwnershipHeldError(runId, { ownerId: row.owner_id ?? "", generation: row.generation, expiresAt: row.claimed_until });
    }
    const generation: number = row ? (refresh ? row.generation : row.generation + 1) : 1;
    db.query(
      `INSERT INTO run_leases (run_id, owner_id, generation, claimed_until) VALUES (?, ?, ?, ?)
       ON CONFLICT (run_id) DO UPDATE SET owner_id = excluded.owner_id, generation = excluded.generation, claimed_until = excluded.claimed_until`,
    ).run(runId, ownerId, generation, now + leaseMs);
    return { runId, ownerId, generation, expiresAt: now + leaseMs };
  });

  const claimOutboxTxn = db.transaction((topic: string, now: number, limit: number, leaseMs: number): OutboxItem[] => {
    const rows = db.query("SELECT * FROM outbox WHERE topic = ? AND status = 'pending' AND claimed_until <= ? AND lease_generation = 0 ORDER BY rowid LIMIT ?").all(topic, now, limit) as Row[];
    const claimedUntil = now + leaseMs;
    const items: OutboxItem[] = [];
    for (const row of rows) {
      db.query("UPDATE outbox SET attempts = attempts + 1, claimed_until = ?, lease_owner = NULL WHERE id = ? AND lease_generation = 0").run(claimedUntil, row.id);
      items.push(mapOutboxRow({ ...row, attempts: row.attempts + 1, claimed_until: claimedUntil, lease_owner: null }));
    }
    return items;
  });

  const claimOutboxLeasedTxn = db.transaction((topic: string, ownerId: string, now: number, limit: number, leaseMs: number): OutboxItem[] => {
    const rows = db.query("SELECT * FROM outbox WHERE topic = ? AND status = 'pending' AND claimed_until <= ? ORDER BY rowid LIMIT ?").all(topic, now, limit) as Row[];
    const expiresAt = now + leaseMs;
    return rows.map((row) => {
      const generation = row.lease_generation + 1;
      db.query("UPDATE outbox SET attempts = attempts + 1, claimed_until = ?, lease_owner = ?, lease_generation = ? WHERE id = ?").run(expiresAt, ownerId, generation, row.id);
      return mapOutboxRow({ ...row, attempts: row.attempts + 1, claimed_until: expiresAt, lease_owner: ownerId, lease_generation: generation });
    });
  });

  const renewOutboxLeaseTxn = db.transaction((id: string, ownerId: string, generation: number, now: number, leaseMs: number): boolean => {
    const result = db.query("UPDATE outbox SET claimed_until = ? WHERE id = ? AND status = 'pending' AND lease_owner = ? AND lease_generation = ? AND claimed_until > ?").run(now + leaseMs, id, ownerId, generation, now);
    return result.changes === 1;
  });

  const settleOutboxLeaseTxn = db.transaction((id: string, ownerId: string, generation: number, now: number, settlement: OutboxSettlement): boolean => {
    let result;
    if (settlement.kind === "delivered") {
      result = db.query("UPDATE outbox SET status = 'delivered', receipt = ?, last_error = NULL, lease_owner = NULL, lease_generation = lease_generation + 1 WHERE id = ? AND status = 'pending' AND lease_owner = ? AND lease_generation = ? AND claimed_until > ?").run(JSON.stringify(settlement.receipt), id, ownerId, generation, now);
    } else if (settlement.kind === "retry") {
      result = db.query("UPDATE outbox SET last_error = ?, claimed_until = ?, lease_owner = NULL, lease_generation = lease_generation + 1 WHERE id = ? AND status = 'pending' AND lease_owner = ? AND lease_generation = ? AND claimed_until > ?").run(settlement.error, settlement.retryAt, id, ownerId, generation, now);
    } else {
      result = db.query("UPDATE outbox SET status = 'poisoned', last_error = ?, lease_owner = NULL, lease_generation = lease_generation + 1 WHERE id = ? AND status = 'pending' AND lease_owner = ? AND lease_generation = ? AND claimed_until > ?").run(settlement.error, id, ownerId, generation, now);
    }
    return result.changes === 1;
  });

  const settleOutboxTxn = db.transaction((id: string, settlement: OutboxSettlement): void => {
    const row = db.query("SELECT lease_owner, lease_generation FROM outbox WHERE id = ?").get(id) as { lease_owner: string | null; lease_generation: number } | null;
    if (row?.lease_owner != null || (row?.lease_generation ?? 0) > 0) throw new Error(`outbox item ${id} uses fenced leases`);
    if (settlement.kind === "delivered") {
      db.query("UPDATE outbox SET status = 'delivered', receipt = ? WHERE id = ? AND lease_owner IS NULL AND lease_generation = 0").run(JSON.stringify(settlement.receipt), id);
    } else if (settlement.kind === "retry") {
      db.query("UPDATE outbox SET last_error = ?, claimed_until = ? WHERE id = ? AND lease_owner IS NULL AND lease_generation = 0").run(settlement.error, settlement.retryAt, id);
    } else {
      db.query("UPDATE outbox SET status = 'poisoned', last_error = ? WHERE id = ? AND lease_owner IS NULL AND lease_generation = 0").run(settlement.error, id);
    }
  });

  const commitProjectionTxn = db.transaction((commitReq: ProjectionCommit): void => {
    const row = db.query("SELECT position FROM projection_checkpoints WHERE name = ?").get(commitReq.name) as { position: number } | null;
    const current = row?.position ?? 0;
    if (current !== commitReq.fromPosition) {
      throw new CheckpointConflictError(`Projection ${commitReq.name} checkpoint is at ${current}, expected ${commitReq.fromPosition}`);
    }
    for (const write of commitReq.writes) {
      if (write.value === null) {
        db.query("DELETE FROM projection_state WHERE name = ? AND key = ?").run(commitReq.name, write.key);
      } else {
        db.query(
          `INSERT INTO projection_state (name, key, value) VALUES (?, ?, ?)
           ON CONFLICT (name, key) DO UPDATE SET value = excluded.value`,
        ).run(commitReq.name, write.key, JSON.stringify(write.value));
      }
    }
    db.query(
      `INSERT INTO projection_checkpoints (name, version, position, status, error_position, error_event_id, error_message)
       VALUES (?, ?, ?, 'ok', NULL, NULL, NULL)
       ON CONFLICT (name) DO UPDATE SET version = excluded.version, position = excluded.position, status = 'ok', error_position = NULL, error_event_id = NULL, error_message = NULL`,
    ).run(commitReq.name, commitReq.version, commitReq.toPosition);
  });

  const erasePayloadTxn = db.transaction((eventId: string, reason: string, actorId: string): StoredEvent | undefined => {
    const original = db.query(`${EVENT_SELECT} WHERE e.event_id = ?`).get(eventId) as Row;
    if (!original) throw new NotFoundError(`event ${eventId} not found`);
    if (original.erasure_reason != null) return undefined;
    const erasedAt = new Date().toISOString();
    db.query("DELETE FROM payloads WHERE event_id = ?").run(eventId);
    db.query("UPDATE events SET erasure_reason = ?, erasure_at = ? WHERE event_id = ?").run(reason, erasedAt, eventId);

    // Idempotency results are derived copies: a stored result may quote the erased payload (the
    // continuation-transition shape) or fold earlier events of the same stream (the updateState
    // shape). Erasure tombstones such results so replay can never re-disclose the content.
    db.query(
      `UPDATE idempotency SET result = ?
       WHERE EXISTS (SELECT 1 FROM json_each(idempotency.event_ids) je WHERE je.value = ?)
          OR EXISTS (SELECT 1 FROM json_each(idempotency.event_ids) je JOIN events e ON e.event_id = je.value WHERE e.stream_id = ?)`,
    ).run(JSON.stringify({ __erased: { reason, erasedAt } }), eventId, original.stream_id);

    ensureStream("$erasures");
    const sequence = streamVersionRow("$erasures") + 1;
    const tombstone = insertEventRow(
      "$erasures",
      sequence,
      {
        eventType: "erasure.recorded",
        schemaVersion: 1,
        occurredAt: erasedAt,
        tenant: original.tenant,
        correlationId: original.correlation_id,
        causationId: original.event_id,
        runId: original.run_id,
        scopeId: original.scope_id,
        payload: { eventId, reason, actorId },
        metadata: { standing: "enforcement" },
      },
      erasedAt,
    );
    db.query("UPDATE event_streams SET version = ? WHERE stream_id = ?").run(sequence, "$erasures");
    return tombstone;
  });

  // SQLite answers at once, so awaiting it never lets anything else run: a long chain of reads would hold every
  // socket and timer of the process until its end. A read first gives them a turn when the last one was a while ago.
  let lastTurn = performance.now();
  let turn: Promise<void> | undefined;
  const takeTurn = (): Promise<void> | undefined => {
    if (performance.now() - lastTurn < 25) return undefined;
    return (turn ??= new Promise<void>((resolve) => setImmediate(() => {
      turn = undefined;
      lastTurn = performance.now();
      resolve();
    })));
  };

  async function commit(request: CommitRequest, expiresAtMs?: number): Promise<CommitOutcome> {
    assertOpen();
    const outcome = commitTxn.immediate(request, expiresAtMs);
    if (outcome.kind === "committed" && outcome.events.length > 0) {
      for (const listener of listeners) listener(outcome.events);
    }
    return outcome;
  }

  const store: DurableStore = {
    commit,
    commitBefore: (request, expiresAtMs) => commit(request, expiresAtMs ?? NaN),

    async getIdempotency(scope: string, key: string): Promise<IdempotencyRecord | undefined> {
      assertOpen();
      const row = db.query("SELECT scope, key, fingerprint, result, event_ids, created_at FROM idempotency WHERE scope = ? AND key = ?").get(scope, key) as { scope: string; key: string; fingerprint: string; result: string; event_ids: string; created_at: string } | null;
      return row ? { scope: row.scope, key: row.key, fingerprint: row.fingerprint, result: JSON.parse(row.result) as Json, eventIds: JSON.parse(row.event_ids) as string[], createdAt: row.created_at } : undefined;
    },

    async streamVersion(streamId: string): Promise<number> {
      await takeTurn();
      assertOpen();
      return streamVersionRow(streamId);
    },

    async readStream(streamId: string, options?: { readonly afterSequence?: number; readonly limit?: number }): Promise<StoredEvent[]> {
      await takeTurn();
      assertOpen();
      let sql = `${EVENT_SELECT} WHERE e.stream_id = ?`;
      const params: unknown[] = [streamId];
      if (options?.afterSequence != null) {
        sql += " AND e.stream_sequence > ?";
        params.push(options.afterSequence);
      }
      sql += " ORDER BY e.stream_sequence";
      if (options?.limit != null) {
        sql += " LIMIT ?";
        params.push(options.limit);
      }
      const rows = db.query(sql).all(...(params as [])) as Row[];
      return rows.map(mapEventRow);
    },

    async readAll(options?: { readonly afterPosition?: number; readonly limit?: number }): Promise<StoredEvent[]> {
      await takeTurn();
      assertOpen();
      let sql = `${EVENT_SELECT} WHERE 1 = 1`;
      const params: unknown[] = [];
      if (options?.afterPosition != null) {
        sql += " AND e.position > ?";
        params.push(options.afterPosition);
      }
      sql += " ORDER BY e.position";
      if (options?.limit != null) {
        sql += " LIMIT ?";
        params.push(options.limit);
      }
      const rows = db.query(sql).all(...(params as [])) as Row[];
      return rows.map(mapEventRow);
    },

    async headPosition(): Promise<number> {
      assertOpen();
      const row = db.query("SELECT COALESCE(MAX(position), 0) AS head FROM events").get() as { head: number };
      return row.head;
    },

    async getEvent(eventId: string): Promise<StoredEvent | undefined> {
      assertOpen();
      const row = db.query(`${EVENT_SELECT} WHERE e.event_id = ?`).get(eventId) as Row;
      return row ? mapEventRow(row) : undefined;
    },

    onCommitted(listener: (events: readonly StoredEvent[]) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    async getRecord(collection: string, id: string): Promise<StoredRecord | undefined> {
      await takeTurn();
      assertOpen();
      const row = db.query("SELECT * FROM records WHERE collection = ? AND id = ?").get(collection, id) as Row;
      return row ? mapRecordRow(row) : undefined;
    },

    async listRecords(collection: string, where?: { readonly [field: string]: string | number | boolean | null }): Promise<StoredRecord[]> {
      await takeTurn();
      assertOpen();
      const { sql, params } = buildListRecordsQuery(collection, where);
      const rows = db.query(sql).all(...(params as [])) as Row[];
      return rows.map(mapRecordRow);
    },

    async claimOutbox(options: { readonly topic: string; readonly now: number; readonly limit: number; readonly leaseMs: number }): Promise<OutboxItem[]> {
      assertOpen();
      return claimOutboxTxn.immediate(options.topic, options.now, options.limit, options.leaseMs);
    },

    async claimOutboxLeased(options) {
      assertOpen();
      return claimOutboxLeasedTxn.immediate(options.topic, options.ownerId, options.now, options.limit, options.leaseMs);
    },

    async renewOutboxLease(lease) {
      assertOpen();
      return renewOutboxLeaseTxn.immediate(lease.id, lease.ownerId, lease.generation, lease.now, lease.leaseMs);
    },

    async settleOutboxLease(lease, settlement) {
      assertOpen();
      return settleOutboxLeaseTxn.immediate(lease.id, lease.ownerId, lease.generation, lease.now, settlement);
    },

    async claimRunOwnership(options) {
      assertOpen();
      return claimRunOwnershipTxn.immediate(options);
    },

    async renewRunOwnership(lease) {
      assertOpen();
      return db
        .query("UPDATE run_leases SET claimed_until = ? WHERE run_id = ? AND owner_id = ? AND generation = ? AND claimed_until > ?")
        .run(lease.now + lease.leaseMs, lease.runId, lease.ownerId, lease.generation, lease.now).changes === 1;
    },

    async releaseRunOwnership(lease) {
      assertOpen();
      // The row stays, ownerless and one generation on, so a late write from the released pass is refused for good.
      return db
        .query("UPDATE run_leases SET owner_id = NULL, claimed_until = 0, generation = generation + 1 WHERE run_id = ? AND owner_id = ? AND generation = ?")
        .run(lease.runId, lease.ownerId, lease.generation).changes === 1;
    },

    async settleOutbox(id: string, settlement: OutboxSettlement): Promise<void> {
      assertOpen();
      settleOutboxTxn.immediate(id, settlement);
    },

    async requeueOutbox(id: string, now: number): Promise<void> {
      assertOpen();
      db.query("UPDATE outbox SET status = 'pending', claimed_until = ?, lease_owner = NULL, lease_generation = CASE WHEN lease_generation > 0 THEN lease_generation + 1 ELSE 0 END WHERE id = ?").run(now, id);
    },

    async listOutbox(options?: { readonly topic?: string; readonly status?: OutboxStatus }): Promise<OutboxItem[]> {
      assertOpen();
      let sql = "SELECT * FROM outbox WHERE 1 = 1";
      const params: unknown[] = [];
      if (options?.topic != null) {
        sql += " AND topic = ?";
        params.push(options.topic);
      }
      if (options?.status != null) {
        sql += " AND status = ?";
        params.push(options.status);
      }
      sql += " ORDER BY rowid";
      const rows = db.query(sql).all(...(params as [])) as Row[];
      return rows.map(mapOutboxRow);
    },

    async getProjection(name: string): Promise<ProjectionCheckpoint | undefined> {
      await takeTurn();
      assertOpen();
      const row = db.query("SELECT * FROM projection_checkpoints WHERE name = ?").get(name) as Row;
      return row ? mapCheckpointRow(row) : undefined;
    },

    async commitProjection(commitReq: ProjectionCommit): Promise<void> {
      assertOpen();
      commitProjectionTxn.immediate(commitReq);
    },

    async failProjection(name: string, error: { readonly position: number; readonly eventId: string; readonly message: string }): Promise<void> {
      assertOpen();
      db.query(
        `INSERT INTO projection_checkpoints (name, version, position, status, error_position, error_event_id, error_message)
         VALUES (?, '', 0, 'error', ?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET status = 'error', error_position = excluded.error_position, error_event_id = excluded.error_event_id, error_message = excluded.error_message`,
      ).run(name, error.position, error.eventId, error.message);
    },

    async readProjection(name: string, key: string): Promise<Json | undefined> {
      await takeTurn();
      assertOpen();
      const row = db.query("SELECT value FROM projection_state WHERE name = ? AND key = ?").get(name, key) as { value: string } | null;
      return row ? (JSON.parse(row.value) as Json) : undefined;
    },

    async listProjection(name: string): Promise<{ readonly key: string; readonly value: Json }[]> {
      await takeTurn();
      assertOpen();
      const rows = db.query("SELECT key, value FROM projection_state WHERE name = ? ORDER BY key").all(name) as Row[];
      return rows.map((row) => ({ key: row.key, value: JSON.parse(row.value) as Json }));
    },

    async readProjectionSnapshot(name: string): Promise<ProjectionSnapshot> {
      await takeTurn();
      assertOpen();
      // One statement, one snapshot: the checkpoint can never be ahead of the rows it is returned
      // with, even with another process folding concurrently (DEBT-021).
      const row = db
        .query(
          `SELECT
             (SELECT json_object('name', name, 'version', version, 'position', position, 'status', status,
                                 'error_position', error_position, 'error_event_id', error_event_id, 'error_message', error_message)
              FROM projection_checkpoints WHERE name = ?1) AS checkpoint,
             (SELECT json_group_array(json_object('key', ordered.key, 'value', json(ordered.value)))
              FROM (SELECT key, value FROM projection_state WHERE name = ?1 ORDER BY key) AS ordered) AS rows`,
        )
        .get(name) as Row;
      const checkpoint = row.checkpoint ? JSON.parse(row.checkpoint as string) : undefined;
      return {
        checkpoint: checkpoint
          ? { ...checkpoint, error: checkpoint.error_event_id != null ? { position: checkpoint.error_position, eventId: checkpoint.error_event_id, message: checkpoint.error_message } : null }
          : undefined,
        rows: (JSON.parse(row.rows as string) as { key: string; value: Json }[]).map((entry) => ({ key: entry.key, value: entry.value })),
      };
    },

    async resetProjection(name: string): Promise<void> {
      assertOpen();
      const txn = db.transaction((n: string): void => {
        db.query("DELETE FROM projection_state WHERE name = ?").run(n);
        db.query("DELETE FROM projection_checkpoints WHERE name = ?").run(n);
      });
      txn.immediate(name);
    },

    async putBlob(bytes: Uint8Array): Promise<string> {
      assertOpen();
      const hash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      db.query("INSERT OR IGNORE INTO blobs (hash, bytes) VALUES (?, ?)").run(hash, bytes);
      return hash;
    },

    async getBlob(hash: string): Promise<Uint8Array | undefined> {
      assertOpen();
      const row = db.query("SELECT bytes FROM blobs WHERE hash = ?").get(hash) as { bytes: Uint8Array } | null;
      return row ? new Uint8Array(row.bytes) : undefined;
    },

    async deleteBlob(hash: string): Promise<void> {
      assertOpen();
      db.query("DELETE FROM blobs WHERE hash = ?").run(hash);
    },

    async erasePayload(eventId: string, reason: string, actorId: string): Promise<void> {
      assertOpen();
      const tombstone = erasePayloadTxn.immediate(eventId, reason, actorId);
      // Flush and truncate the WAL so the secure-delete-zeroed pages (and the tombstone) are the
      // only trace left on disk; the erased plaintext must not linger in either file (spec §32).
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      if (tombstone) for (const listener of listeners) listener([tombstone]);
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      db.close();
    },
  };

  return store;
}
