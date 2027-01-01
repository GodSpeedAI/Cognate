**Status revision:** 127

**Stage:** Shared Explorer and excerpt integration, release blocked

**Summary:** Shared Explorer, anchored SourceReader and document lifecycle in Astryx. The building-with-cognate skill rewritten from source; its TypeScript examples are typechecked by bun run typecheck.

**Verified:**

- Typecheck and 37 UI tests passed. Two host Explorer and highlight journeys passed.
- bun run typecheck passed with 13 skill example blocks; it failed on a deliberately wrong example and on a changed RunContext signature, then passed after restore. bun run check, just docs and 34 architecture tests passed.

**Limits:**

- Staged SDK, trusted test folders and in-memory editor drafts. No production release, governed co-editing proof or comprehensive experiential settlement.
- See Horizon .agents/reports/composition/secondary.md on feat/compositional-workspace for verification scope and remaining blockers. Existing release and authority requirements still apply.
- Skill drift check covers fenced TypeScript only, not CLI commands or prose. just verify was not run for this change.

**Next:** Verify draft recovery across workspace changes, remote provider access and multi-source attention before release. Recheck both hosts with a compatible SDK distribution.

**Evidence:**

- packages/ui-astryx/test/explorer.test.tsx
- packages/ui-astryx/THIRD_PARTY_VSCODE.md
- scripts/check-skill-examples.ts

**Spec:** Cognate surface/2 and existing host contracts, no normative revision

**Ledger:** requirements/ledger.yaml
