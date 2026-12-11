**Status revision:** 118

**Stage:** SEA-Forge#229 Cognate: comparison-evidence seam on SeaForgeAuthority.settle

**Summary:** Added the Cognate comparison-evidence seam for SEA-Forge#229: SeaForgeAuthority.settle gains a fourth optional parameter `comparisonEvidence` (ComparisonEvidenceChain, exported at the runtime-bun package root with its declaration/rule/inputs sub-types, mirroring SEA-Forge's frozen ComparisonRequest wire names). When present, its JSON snapshot (validated as a non-empty serialized object before anything is sent, invalid_input pre-send exactly as criterionEvidence) is sent as `comparison_evidence` on authority_settle, the caller's live object never sent. The evidences are NOT mutually exclusive in SEA semantics: SEA's AuthoritySettle carries both as independent options (lib.rs:985,987, 'and/or') and cep_authority.rs processes criterion_evidence (765-779) and comparison_evidence (783-792) sequentially, so either or both may be presented and both ride one call here. SEA-Forge's comparison_settlement / comparison_settlement_refused response is decoded additively onto SettlementReceipt as `comparisonSettlement` ({kind:"settlement", settlement} with the route projection version/settlement_id/comparison/rule/outcome/eligible/decision/independent_unit/lineage/exclusions/unresolved, or {kind:"refused", refusal}), absent when SEA-Forge reported none or the field was malformed or both were present, mirroring criterionDecision; the receipt fields are otherwise unchanged. Absent parameters send no wire keys and return the legacy shape exactly. No change to decide/requestDecision/resolveApproval/settleReceipt signatures or behaviour. Public API addition only; the version stays 0.21.0 in this lane (coordinator handles the minor release).

**Verified:**

- TDD red first: 8 new comparison tests failed before implementation (comparison_evidence not sent, settlement/refusal not surfaced, malformed comparison not refused pre-send, snapshot/exports absent; 86 pre-existing sea-forge-authority tests still passed)
- Wire shape verified from SEA code, not guessed: request field `comparison_evidence` (sea-forge-server lib.rs:987 AuthoritySettle); ComparisonRequest fields (sea-forge-settlement comparison.rs:325-342), ExperimentDeclaration (75-96), ComparisonInputs tagged `kind` (159-182), Rule tagged `rule` (experiment_rules.rs:133-155); response projection comparison_settlement (cep_authority.rs:1004-1016) and comparison_settlement_refused (788-790)
- bun test --timeout 120000 packages/runtime-bun/test/sea-forge-authority.test.ts packages/runtime-bun/test/governed-operation.test.ts packages/runtime-bun/test/authority-claims.test.ts packages/runtime-bun/test/settlement-receipt.test.ts (local): 147 pass, 2 skip (CEP_REPO-gated), 0 fail — covers comparison envelope verbatim, snapshot-not-alias under caller mutation, malformed pre-send refusal with nothing sent, criterion+comparison together, settled/unsettled/rejected and top-level-refusal parity, absent-param legacy wire, malformed-response degradation, and package-root export surface (settle.length 4)
- bun run typecheck (local): exit 0; bun run check: Substrate check passed (81 requirements, 0 blocked); bun scripts/check-readmes.mjs: OK (46 packages)
- Remote job 20261211-205038-7a680b (rb.sh submit --wait; bun install --frozen-lockfile && typecheck && the four suites above with --timeout 120000 && check && check-readmes): succeeded, exit 0 (147 pass, 2 skip, 0 fail remotely); status --check-current exit 0 at submission tree

**Limits:**

- Live SEA comparison journey NOT_RUN: no real sea-forge-server cell was run here; the Workbench #229 lane re-proves it (SEA route conformance exists SEA-side in convergence_experiment_comparisons.rs).
- PostgreSQL (pg0) suites NOT_RUN: not applicable to this transport-only additive parameter and not run locally or remotely.
- Client-side comparison validation is shape-only (non-empty serialized JSON object), mirroring criterionEvidence: SEA-Forge judges the declaration, digests, rule inputs and lineage server-side and its refusal is surfaced typed, never pre-empted here.
- A response carrying both comparison_settlement and comparison_settlement_refused, or either malformed, degrades to no comparisonSettlement (no settlement reported); a settlement is never fabricated from a defective field, exactly as criterionDecision.
- No version bump in this lane: packages stay 0.21.0; the coordinator's release makes this public API addition a minor and the Workbench pin bump/adoption is a separate lane.

**Next:** Coordinator review/publish of ticket/229-comparison-evidence on origin/main d5521421 (no push from this lane), Cognate minor release, then the Workbench #229 lane presents ComparisonEvidenceChain through settle's fourth argument after the final round and consumes comparisonSettlement from the receipt.

**Evidence:**
- `packages/runtime-bun/src/sea-forge-authority.ts`
- `packages/runtime-bun/src/index.ts`
- `packages/runtime-bun/test/sea-forge-authority.test.ts`
- `packages/runtime-bun/README.md`
- `.agents/CURRENT_STATUS.yaml`
- `.agents/CURRENT_STATUS.md`

**Spec:** SEA-Forge#229 (parent #201); SEA comparison settlement route (sea-forge-server cep_authority.rs record_comparison_settlement, lib.rs AuthoritySettle) and ComparisonRequest/ExperimentDeclaration serde (sea-forge-settlement comparison.rs)

**Ledger:** requirements/ledger.yaml
