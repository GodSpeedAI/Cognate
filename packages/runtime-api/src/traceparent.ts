// W3C traceparent (SEA-Forge#142, coordinator rulings R1/R2/R8): the trace carrier is a
// `traceparent` header on the Connect transport (extracted by the serving layer) or, for
// in-process callers, the optional `traceparent` field on startRun/invoke requests — no header
// is needed in-process. Downstream fields (run metadata, SEA authority extension, sxr
// interaction correlation) carry only the trace-id part (32 lowercase hex), never the whole
// header. Correlation ids (`session:…`, `expert:…`, random UUIDs) are unchanged: trace_id is
// a separate field everywhere.
//
// Validation is deliberately minimal — the version-traceid-spanid-flags *shape* only
// (2-hex, 32-hex, 16-hex, 2-hex, all lowercase, nothing trailing). A malformed value is
// ignored by every caller (yields `undefined` here): it never fails a request.

/** A parsed W3C `traceparent` header value. */
export interface ParsedTraceparent {
  /** The normalized (trimmed) `version-traceid-spanid-flags` value. */
  readonly traceparent: string;
  /** The trace-id part (32 lowercase hex) — the only part downstream fields carry. */
  readonly traceId: string;
}

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const TRACE_ID = /^[0-9a-f]{32}$/;

/** True only for exactly 32 lowercase hex characters (the trace-id part, SEA-Forge#142 R2/R4). */
export function isTraceId(value: unknown): value is string {
  return typeof value === "string" && TRACE_ID.test(value);
}

/**
 * Parse a `traceparent` value (header or in-process request field). Returns the normalized
 * value and its trace-id part, or `undefined` for absent/malformed input — never throws.
 * Surrounding whitespace is trimmed; anything beyond the four-part shape is malformed.
 */
export function parseTraceparent(value: unknown): ParsedTraceparent | undefined {
  if (typeof value !== "string") return undefined;
  const traceparent = value.trim();
  const match = TRACEPARENT.exec(traceparent);
  if (!match) return undefined;
  return { traceparent, traceId: match[2]! };
}

/** The trace-id part of a `traceparent` value, or `undefined` when absent/malformed. */
export function traceIdFromTraceparent(value: unknown): string | undefined {
  return parseTraceparent(value)?.traceId;
}
