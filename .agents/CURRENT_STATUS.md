# Current status

**Status revision:** 112

**Stage:** SEA-Forge#215 Cognate prerequisites: read-only bubblewrap verifier execution (B2) and criterion decision client (B3)

**Summary:** SEA-Forge#215 Cognate prerequisites: read-only verifier execution and criterion decision client. (B2) ExecSpec and the process.exec capability input accept readOnlyWorkspace; the bubblewrap provider binds the workspace read-only (--ro-bind) for that execution only, with cwd/env/timeout unchanged, and absent-flag launches are exactly as in 0.18.0. The containment filesystem fact derives access from the execution's actual init mountinfo: ro is shown with a read-only scope (never silently rw, never refuted for being ro) under the existing all-facts-shown evidence rule, rw keeps the exact prior scope, and neither/both/missing/host-home mounts are refuted. (B3) SeaForgeAuthority.settle gains an optional CriterionEvidenceChain (SEA serde wire names verbatim), sent as criterion_evidence after fail-closed non-empty-object validation before any send; interpretSettlement surfaces criterion_decision / criterion_decision_refused as the additive criterionDecision field ({kind:"decision",decision} or {kind:"refused",refusal}), absent when SEA-Forge reported none or the field was malformed, with the receipt shape otherwise unchanged. The process.exec capability also forwards invocation ({id, attempt}) and readOnlyWorkspace, and surfaces a provider-produced showing unchanged.

**Verified:**

- TDD red first: containment ro derivation 2 fail (ro refuted; both-rw-ro shown), capability forwarding 1 fail (invocation/readOnlyWorkspace dropped), settle criterion decision 5 fail (decision/refusal not surfaced) — each reproduced before its fix
- bun run typecheck: exit 0; bun run check: Substrate check passed (81 requirements, 0 blocked); bun scripts/check-readmes.mjs: OK (46 packages)
- bun test packages/execution/test/containment.test.ts packages/execution/test/capabilities.test.ts: 13 pass / 0 fail (ro/rw/neither/missing/host-home mountinfo fixtures; capability forwards both fields, omits them when absent, surfaces showing)
- bun test packages/execution (incl. execution-ssh/wsl prefixes): 113 pass / 11 skip / 0 fail on rerun; one ssh host-key case flaked under parallel load and passed alone (25 pass) and on rerun
- bun test sea-forge-authority + settlement-receipt + sea-forge-busy + receipt-relay + governance-env: 129 pass / 3 skip / 0 fail (fake-socket: evidence verbatim on wire, decision and refusal surfaced, legacy request/result shapes unchanged, malformed evidence sends nothing)
- Real bubblewrap gate on this host (COGNATE_BWRAP_TESTS=1, /tmp attestation naming the local bwrap 0.13.1 with its computed SHA-256; functional run only): bun test packages/execution/test/bubblewrap.test.ts: 16 pass / 0 fail, including the new read-only case (reads material, in-sandbox workspace write fails and leaves no host file, showing evidence-eligible with read-only filesystem scope, default rw write still succeeds)
- remote job 20261210-142556-70b74d (rb.sh; bun install --frozen-lockfile first): succeeded exit 0 — typecheck clean, 233 pass / 13 skip / 0 fail across execution + sea-forge-authority/settlement-receipt/sea-forge-busy/governed-operation suites, bun run check and check-readmes pass; bwrap is not present on the worker so the gated OS suite skipped there (previous job 20261210-142508-094dfe: 256 pass / 20 fail, every failure a receipt-relay worker-environment case whose suites pass locally)

**Limits:**

- PostgreSQL/pg0 suites NOT_RUN (not claimed).
- The real bubblewrap run is functional evidence on this host's bwrap 0.13.1 only; the /tmp attestation was not committed and is not reviewed patched-binary provenance. The worker has no bwrap, so the gated suite did not run remotely.
- Client-side criterion validation is shape-only (non-empty, JSON-serializable object): SEA-Forge judges chain content server-side and its refusal is surfaced typed, never pre-empted here.
- A response carrying both criterion_decision and criterion_decision_refused, or either field malformed, degrades to no criterionDecision (no decision reported); a decision is never fabricated from a defective field.
- The launch profile id remains the provider-level identity and does not encode the per-execution readOnlyWorkspace flag; the actual access is carried by the filesystem fact's scope derived from mountinfo.

**Next:** Coordinator publishes ticket/215-provider-client; Workbench #215 then launches the verifier host-side (or via process.exec) with readOnlyWorkspace and presents its CriterionEvidenceChain through settle's third argument, consuming criterionDecision from the receipt.

**Evidence:** `packages/execution/src/types.ts`, `packages/execution/src/bubblewrap.ts`, `packages/execution/src/containment.ts`, `packages/execution/src/capabilities.ts`, `packages/execution/test/containment.test.ts`, `packages/execution/test/bubblewrap.test.ts`, `packages/execution/test/capabilities.test.ts`, `packages/runtime-bun/src/sea-forge-authority.ts`, `packages/runtime-bun/src/index.ts`, `packages/runtime-bun/test/sea-forge-authority.test.ts`, `packages/runtime-bun/test/settlement-receipt.test.ts`, `docs/contracts/linux-bubblewrap-world.md`
