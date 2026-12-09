// Convergent governed execution #206: the one versioned surface contract shared by Workbench and
// Horizon, rendered only by the trusted closed dispatch in surface-renderers.tsx.
//
// Three separations this module enforces:
//  * Reference vs placement. A reference names material; a placement (SurfacePlacement) or an
//    attention record (AttentionState) says where/how it is shown. Neither is part of the immutable
//    surface revision (surfaceRevision).
//  * Governed vs supplied. Source labels and badges arrive from the governed record projection
//    (SurfaceProjection); capability-supplied block content cannot carry them.
//  * Validated vs raw. readSurface validates bounded blocks strictly; unknown or malformed input
//    becomes visible "unavailable" material carrying its raw payload as a safe historical read.
import type { Json, RefSelector, SemanticRef } from "@godspeedai/cognate-kernel-api";
import { referenceIdentity, referenceKey, referenceSelector } from "@godspeedai/cognate-kernel-api";

export { referenceIdentity, referenceKey } from "@godspeedai/cognate-kernel-api";

/** The live contract version this package writes. */
export const SURFACE_SCHEMA_VERSION = "cognate.surface/2";
/** Contract versions the live reader accepts during rollout: the current version and its adjacent. */
export const LIVE_SCHEMA_VERSIONS = ["cognate.surface/2", "cognate.surface/1"] as const;
/** Superseded versions whose readers are retained so preserved history still renders. */
export const HISTORICAL_SCHEMA_VERSIONS = ["cognate.surface/0"] as const;

/** Bounds on a validated envelope; a block, entry or text past these is rejected as malformed. */
export const SURFACE_LIMITS = { maxBlocks: 100, maxReferences: 100, maxOperations: 100, maxTextLength: 8192, maxEntries: 100 } as const;

export type SurfaceTone = "neutral" | "info" | "warning" | "danger" | "success";

const SURFACE_TONES: readonly SurfaceTone[] = ["neutral", "info", "warning", "danger", "success"];

/** A bounded, data-only representation block. It carries no renderer and no source label/badge. */
export type SurfaceBlock =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "callout"; readonly tone: SurfaceTone; readonly text: string }
  | { readonly kind: "keyValues"; readonly entries: readonly { readonly key: string; readonly value: string }[] }
  | { readonly kind: "reference"; readonly refId: string; readonly label: string };

export type SurfaceBlockKind = SurfaceBlock["kind"];

const SURFACE_BLOCK_KINDS: readonly SurfaceBlockKind[] = ["text", "callout", "keyValues", "reference"];

/** The closed set of block kinds the trusted dispatch can render. Capability content cannot extend it. */
export function surfaceBlockKinds(): readonly SurfaceBlockKind[] {
  return [...SURFACE_BLOCK_KINDS];
}

/** A declared contextual operation a capability binds to a referent kind; invocation is checked at the runtime. */
export interface SurfaceOperation {
  readonly id: string;
  readonly label: string;
  readonly referentKind: string;
}

/** An immutable surface revision: schema version, stable identity, owner, bounded blocks, references and operations. */
export interface SurfaceEnvelope {
  readonly schemaVersion: string;
  readonly surfaceId: string;
  readonly owner: string;
  readonly references: readonly SemanticRef[];
  readonly blocks: readonly SurfaceBlock[];
  readonly operations: readonly SurfaceOperation[];
}

/** Where a surface revision is shown. Mutable and deliberately outside the revision. */
export interface SurfacePlacement {
  readonly surfaceId: string;
  readonly pane?: string;
  readonly slot?: number;
}

/** Which surface (and optional reference) an operator's attention is on. Outside the revision. */
export interface AttentionState {
  readonly principal: string;
  readonly surfaceId: string;
  readonly refId?: string;
}

/** A governed source label and optional badge, derived from records, never from block content. */
export interface SourceLabel {
  readonly label: string;
  readonly badge?: string;
}

/** The governed record projection a surface reads badges from, keyed by surface and reference identity. */
export interface SurfaceProjection {
  readonly surface?: SourceLabel;
  readonly references?: Readonly<Record<string, SourceLabel>>;
}

export interface SurfaceReferenceView {
  readonly key: string;
  readonly ref: SemanticRef;
  readonly owner: string;
  readonly materialKind: string;
  readonly materialId: string;
  readonly anchor?: string;
  readonly selector: RefSelector;
  readonly source: SourceLabel;
}

export interface SurfaceViewModel {
  readonly schemaVersion: string;
  readonly surfaceId: string;
  readonly owner: string;
  readonly source: SourceLabel;
  readonly blocks: readonly SurfaceBlock[];
  readonly references: readonly SurfaceReferenceView[];
  readonly operations: readonly SurfaceOperation[];
}

export type SurfaceUnavailableReason = "unsupported_version" | "malformed";

/** The result of reading an envelope. `unavailable` is visible material, not an error or a blank. */
export type SurfaceReadOutcome =
  | { readonly status: "ok"; readonly envelope: SurfaceEnvelope; readonly view: SurfaceViewModel }
  | { readonly status: "unavailable"; readonly reason: SurfaceUnavailableReason; readonly schemaVersion: string | null; readonly historic: Json | null };

// --- reference resolution -------------------------------------------------------------------

export interface ReferenceIdentity {
  readonly owner: string;
  readonly materialKind: string;
  readonly materialId: string;
  readonly anchor?: string;
}

export interface ReferenceRead {
  readonly identity: ReferenceIdentity;
  readonly selector: RefSelector;
}

export type ReferenceReadResult =
  | { readonly status: "resolved"; readonly revision: string; readonly digest: string; readonly value: Json }
  | { readonly status: "unavailable"; readonly reason: string };

/** The authority that resolves material for an authorised read. Live reads see the current value. */
export interface ReferenceReader {
  read(request: ReferenceRead): ReferenceReadResult | Promise<ReferenceReadResult>;
}

/**
 * Resolve one owner-qualified reference through a reader: a `live` reference is read as of now; a
 * `pinned` reference names an immutable revision or digest and is resolved exactly. A reference
 * with no stable material identity, or a pinned reference with neither revision nor digest,
 * resolves as explicit unavailable material.
 */
export async function resolveReference(ref: SemanticRef, reader: ReferenceReader): Promise<ReferenceReadResult> {
  const identity = referenceIdentity(ref);
  if (identity === null) return { status: "unavailable", reason: "incomplete_reference" };
  const selector = referenceSelector(ref);
  if (selector.mode === "pinned" && !("revision" in selector) && !("digest" in selector)) return { status: "unavailable", reason: "pinned_reference_without_identity" };
  return reader.read({ identity, selector });
}

// --- immutable revision ---------------------------------------------------------------------

/** A stable content fingerprint of the immutable envelope. Placement and attention are not inputs. */
export function surfaceRevision(envelope: SurfaceEnvelope): string {
  return `surface-${fingerprint(canonical(envelope))}`;
}

// --- reading -------------------------------------------------------------------------------

const isLiveVersion = (version: string): boolean => (LIVE_SCHEMA_VERSIONS as readonly string[]).includes(version);
const isHistoricalVersion = (version: string): boolean => (HISTORICAL_SCHEMA_VERSIONS as readonly string[]).includes(version);

/**
 * Read an envelope into a validated view model, or into visible unavailable material. Never throws
 * and never renders blank: an unknown version or malformed payload keeps its raw form for a safe
 * historical read.
 */
export function readSurface(raw: unknown, projection: SurfaceProjection = {}): SurfaceReadOutcome {
  if (!isRecord(raw)) return unavailable("malformed", null, toHistoric(raw));
  const version = typeof raw.schemaVersion === "string" ? raw.schemaVersion : null;
  if (version === null) return unavailable("malformed", null, toHistoric(raw));
  if (!isLiveVersion(version) && !isHistoricalVersion(version)) return unavailable("unsupported_version", version, toHistoric(raw));
  const validated = validateEnvelope(migrate(version, raw));
  if (!validated.ok) return unavailable("malformed", version, toHistoric(raw));
  return { status: "ok", envelope: validated.value, view: buildView(validated.value, projection) };
}

// --- validation ----------------------------------------------------------------------------

type Validated<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));

const BLOCK_KEYS: Readonly<Record<SurfaceBlockKind, readonly string[]>> = {
  text: ["kind", "text"],
  callout: ["kind", "tone", "text"],
  keyValues: ["kind", "entries"],
  reference: ["kind", "refId", "label"],
};

function validateBlock(raw: unknown): SurfaceBlock | null {
  if (!isRecord(raw) || typeof raw.kind !== "string" || !SURFACE_BLOCK_KINDS.includes(raw.kind as SurfaceBlockKind)) return null;
  const kind = raw.kind as SurfaceBlockKind;
  if (!onlyKeys(raw, BLOCK_KEYS[kind])) return null;
  switch (kind) {
    case "text":
      return isString(raw.text) && raw.text.length <= SURFACE_LIMITS.maxTextLength ? { kind, text: raw.text } : null;
    case "callout":
      return isString(raw.tone) && SURFACE_TONES.includes(raw.tone as SurfaceTone) && isString(raw.text) && raw.text.length <= SURFACE_LIMITS.maxTextLength
        ? { kind, tone: raw.tone as SurfaceTone, text: raw.text }
        : null;
    case "keyValues": {
      if (!Array.isArray(raw.entries) || raw.entries.length > SURFACE_LIMITS.maxEntries) return null;
      const entries: { key: string; value: string }[] = [];
      for (const entry of raw.entries) {
        if (!isRecord(entry) || !onlyKeys(entry, ["key", "value"]) || !isString(entry.key) || !isString(entry.value)) return null;
        entries.push({ key: entry.key, value: entry.value });
      }
      return { kind, entries };
    }
    case "reference":
      return isString(raw.refId) && isString(raw.label) ? { kind, refId: raw.refId, label: raw.label } : null;
  }
}

const REF_KEYS = ["namespace", "id", "kind", "source", "projectionVersion", "owner", "materialKind", "materialId", "anchor", "selector"] as const;

function validateSelector(raw: unknown): RefSelector | null {
  if (!isRecord(raw)) return null;
  if (raw.mode === "live") return onlyKeys(raw, ["mode"]) ? { mode: "live" } : null;
  if (raw.mode !== "pinned") return null;
  if (!onlyKeys(raw, ["mode", "revision", "digest"])) return null;
  if (isString(raw.revision)) return { mode: "pinned", revision: raw.revision };
  if (isString(raw.digest)) return { mode: "pinned", digest: raw.digest };
  return null;
}

function validateRef(raw: unknown): SemanticRef | null {
  if (!isRecord(raw) || !onlyKeys(raw, REF_KEYS)) return null;
  if (!isString(raw.namespace) || !isString(raw.id) || !isString(raw.projectionVersion)) return null;
  if (!isRecord(raw.source) || !onlyKeys(raw.source, ["uri", "digest"]) || !isString(raw.source.uri) || !isString(raw.source.digest)) return null;
  for (const key of ["kind", "owner", "materialKind", "materialId", "anchor"] as const) {
    if (raw[key] !== undefined && !isString(raw[key])) return null;
  }
  let selector: RefSelector | undefined;
  if (raw.selector !== undefined) {
    const parsed = validateSelector(raw.selector);
    if (parsed === null) return null;
    selector = parsed;
  }
  return {
    namespace: raw.namespace,
    id: raw.id,
    source: { uri: raw.source.uri, digest: raw.source.digest },
    projectionVersion: raw.projectionVersion,
    ...(isString(raw.kind) ? { kind: raw.kind } : {}),
    ...(isString(raw.owner) ? { owner: raw.owner } : {}),
    ...(isString(raw.materialKind) ? { materialKind: raw.materialKind } : {}),
    ...(isString(raw.materialId) ? { materialId: raw.materialId } : {}),
    ...(isString(raw.anchor) ? { anchor: raw.anchor } : {}),
    ...(selector === undefined ? {} : { selector }),
  };
}

function validateOperation(raw: unknown): SurfaceOperation | null {
  if (!isRecord(raw) || !onlyKeys(raw, ["id", "label", "referentKind"])) return null;
  return isString(raw.id) && isString(raw.label) && isString(raw.referentKind) ? { id: raw.id, label: raw.label, referentKind: raw.referentKind } : null;
}

function validateEnvelope(raw: Record<string, unknown>): Validated<SurfaceEnvelope> {
  if (!onlyKeys(raw, ["schemaVersion", "surfaceId", "owner", "references", "blocks", "operations"])) return { ok: false };
  if (raw.schemaVersion !== SURFACE_SCHEMA_VERSION || !isString(raw.surfaceId) || !isString(raw.owner)) return { ok: false };
  if (!Array.isArray(raw.references) || raw.references.length > SURFACE_LIMITS.maxReferences) return { ok: false };
  if (!Array.isArray(raw.blocks) || raw.blocks.length > SURFACE_LIMITS.maxBlocks) return { ok: false };
  if (!Array.isArray(raw.operations) || raw.operations.length > SURFACE_LIMITS.maxOperations) return { ok: false };
  const references: SemanticRef[] = [];
  for (const candidate of raw.references) {
    const ref = validateRef(candidate);
    if (ref === null) return { ok: false };
    references.push(ref);
  }
  const blocks: SurfaceBlock[] = [];
  for (const candidate of raw.blocks) {
    const block = validateBlock(candidate);
    if (block === null) return { ok: false };
    blocks.push(block);
  }
  const operations: SurfaceOperation[] = [];
  for (const candidate of raw.operations) {
    const operation = validateOperation(candidate);
    if (operation === null) return { ok: false };
    operations.push(operation);
  }
  return { ok: true, value: { schemaVersion: raw.schemaVersion, surfaceId: raw.surfaceId, owner: raw.owner, references, blocks, operations } };
}

// --- migration -----------------------------------------------------------------------------

/** Read a superseded envelope shape into the current shape before validation. */
function migrate(version: string, raw: Record<string, unknown>): Record<string, unknown> {
  const operations = Array.isArray(raw.operations) ? raw.operations : [];
  if (version === SURFACE_SCHEMA_VERSION) return raw;
  if (version === "cognate.surface/1") return { ...raw, schemaVersion: SURFACE_SCHEMA_VERSION, operations };
  // cognate.surface/0: blocks carried a `type` discriminator before it was renamed to `kind`.
  const blocks = Array.isArray(raw.blocks)
    ? raw.blocks.map((block) => {
        if (!isRecord(block) || block.kind !== undefined || typeof block.type !== "string") return block;
        const { type, ...rest } = block;
        return { kind: type, ...rest };
      })
    : raw.blocks;
  return { ...raw, schemaVersion: SURFACE_SCHEMA_VERSION, blocks, operations };
}

// --- view model ----------------------------------------------------------------------------

function buildView(envelope: SurfaceEnvelope, projection: SurfaceProjection): SurfaceViewModel {
  const source: SourceLabel = projection.surface ?? { label: envelope.owner };
  const references: SurfaceReferenceView[] = envelope.references.map((ref) => {
    const identity = referenceIdentity(ref);
    const key = referenceKey(ref);
    const fallback: SourceLabel = { label: identity === null ? ref.namespace : `${identity.owner}/${identity.materialKind}/${identity.materialId}` };
    const view: SurfaceReferenceView = {
      key,
      ref,
      owner: identity?.owner ?? ref.namespace,
      materialKind: identity?.materialKind ?? "",
      materialId: identity?.materialId ?? "",
      selector: referenceSelector(ref),
      source: projection.references?.[key] ?? fallback,
    };
    return identity?.anchor === undefined ? view : { ...view, anchor: identity.anchor };
  });
  return { schemaVersion: envelope.schemaVersion, surfaceId: envelope.surfaceId, owner: envelope.owner, source, blocks: envelope.blocks, references, operations: envelope.operations };
}

// --- helpers -------------------------------------------------------------------------------

function unavailable(reason: SurfaceUnavailableReason, schemaVersion: string | null, historic: Json | null): SurfaceReadOutcome {
  return { status: "unavailable", reason, schemaVersion, historic };
}

/** The raw payload is kept only as a value; rendering it escapes it and never executes it. */
const toHistoric = (value: unknown): Json | null => (value === undefined ? null : (value as Json));

const canonical = (value: unknown): string => JSON.stringify(sortValue(value));

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = sortValue(value[key]);
    return out;
  }
  return value;
}

function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}
