# Current status

**Status revision:** 107

**Stage:** SEA-Forge#206 Cognate: owner-qualified reference selector and shared surface contract

**Summary:** Extended kernel-api `SemanticRef` (additive) with owner namespace, material kind, stable material identity and anchor and a `RefSelector` (live | pinned revision/digest), plus `referenceOwner`/`referenceSelector`/`referenceIdentity`/`referenceKey`/`isPinnedReference`. Added `@godspeedai/cognate-ui-astryx` `semantic-surface.ts` (versioned envelope: schema version, surface id, owner, bounded validated blocks, references, declared operation bindings; `readSurface`; `resolveReference`; immutable `surfaceRevision`; separate `SurfacePlacement`/`AttentionState`; migration for adjacent/historical versions) and `surface-renderers.tsx` (`SurfaceView` renders only through a module-private closed dispatch keyed by validated block kind). Source labels/badges read only from the governed record projection; unknown version or malformed payload renders as visible unavailable material carrying its raw payload as a safe historical read. Fixtures for current (/2), adjacent (/1) and historical (/0).

**Verified:**

- bun run typecheck: exit 0
- bun test packages/ui-astryx/test/semantic-surface.test.tsx: 18 pass / 0 fail
- bun test packages/ui-astryx packages/kernel-api: 21 pass / 0 fail
- bun run check: Substrate check passed
- bun scripts/check-readmes.mjs: OK (46 packages)
- bun test tests/proof-routing.test.ts: 5 pass / 0 fail; tests/release-publication.test.mjs: 18 pass / 0 fail
- gates CG-KRN-001..009 and CG-UI-001..003: PASS

**Limits:**

- npm publication not performed: the release-please linked-version bump and publish need release authority. This change readies the packages (public exports, README, manifest, lock) for the next release.
- `just verify` exits non-zero in this environment only because CG-EVT-009 (Postgres multiprocess integration) cannot run: pg0 is not installed (`just db-setup`). Unrelated to this change.
- Consumer cutover (Workbench first, Horizon second switching writers) is out of scope; the contract and reader are delivered reader-first per Q41.

**Next:** Release `@godspeedai/cognate-ui-astryx` and `@godspeedai/cognate-kernel-api` carrying the contract and compatible reader, then adopt in Workbench first and Horizon second.

**Evidence:** `packages/kernel-api/src/types.ts`, `packages/kernel-api/src/reference.ts`, `packages/ui-astryx/src/semantic-surface.ts`, `packages/ui-astryx/src/surface-renderers.tsx`, `packages/ui-astryx/test/semantic-surface.test.tsx`
