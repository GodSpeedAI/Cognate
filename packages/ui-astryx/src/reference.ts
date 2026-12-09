// Owner-qualified reference helpers (convergent governed execution, Q9). The reference SHAPE lives
// in `@godspeedai/cognate-kernel-api` (types only). These pure derivations are the surface/reader's
// own machinery, so they live here rather than enlarging the kernel-api runtime surface, which the
// profile invariant ("the kernel-api runtime surface is fixed") pins. No engine types.
import type { RefSelector, SemanticRef } from "@godspeedai/cognate-kernel-api";

/** The owner namespace of a reference, defaulting to `namespace` for references predating the owner-qualified shape. */
export function referenceOwner(ref: SemanticRef): string {
  return ref.owner ?? ref.namespace;
}

/** The resolution selector, defaulting to `live` when a reference carries none. */
export function referenceSelector(ref: SemanticRef): RefSelector {
  return ref.selector ?? { mode: "live" };
}

/** Whether a reference names an immutable revision or digest rather than resolving live. */
export function isPinnedReference(ref: SemanticRef): boolean {
  return ref.selector?.mode === "pinned";
}

/** The stable owner-qualified material identity a reference names, or `null` when it lacks one. */
export function referenceIdentity(ref: SemanticRef): { readonly owner: string; readonly materialKind: string; readonly materialId: string; readonly anchor?: string } | null {
  if (ref.materialKind === undefined || ref.materialKind === "" || ref.materialId === undefined || ref.materialId === "") return null;
  const identity = { owner: referenceOwner(ref), materialKind: ref.materialKind, materialId: ref.materialId };
  return ref.anchor === undefined || ref.anchor === "" ? identity : { ...identity, anchor: ref.anchor };
}

/** A stable key for a reference's material identity (owner, kind, id and anchor). */
export function referenceKey(ref: SemanticRef): string {
  const identity = referenceIdentity(ref);
  if (identity === null) return `${ref.namespace}:${ref.id}`;
  return `${identity.owner}:${identity.materialKind}:${identity.materialId}${identity.anchor === undefined ? "" : `#${identity.anchor}`}`;
}
