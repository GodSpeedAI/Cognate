**Status revision:** 115

**Stage:** WP-23 verified-assignment admission ported into Cognate main (#120): runtime-synthesized verified_assignment in startRunCore

**Summary:** WP-23 (#120) ported from feat/wp23-verified-assignment-start onto origin/main 3ea00246 (0.19.0) as four cherry-picks (32e09dd8 verified-delegation admission, 3aae0d86 store deadline during admission, e2ec279b SEA binding-read provider, 03fe68c3 live SEA suite; docs/status commits skipped, proto regenerated with zero drift) plus two port commits. Cherry-pick conflicts resolved as unions against main's #124/#128 architecture: runtime-api index/types keep scopeId + assignmentLinkId/assignmentRef; events types keep getIdempotency + commitBefore; service.ts keeps startRunCore ordering (assignment validated before authorize, resolver seam, epoch guard, standing stamps) with the branch assignmentLinkId guard, run.started link metadata, pre-commit expiry and commitBefore threading ported in, fingerprint carrying both assignmentLinkId and canonicalApprovedBinding. R1 synthesis: verified_assignment = {owner: sea-forge, kind: case_assignment, identity: <Case Assignment id from the SEA assignment_binding_get answer>, revision: <binding_digest verbatim>} via synthesizeVerifiedAssignment in runtime-api; SEA's joined read carries no owner member, so owner is the fixed issuer namespace per the admission-binding.v1 vectors, never a client payload field. R2 producer: service.startRunCore re-verifies via RuntimeOptions.seaAssignmentAdmission when assignmentLinkId is present, before the binding freeze; the synthesized ref merges into the host resolver's approved parts and a disagreeing host ref refuses fail-closed; the protocol StartAssignedRun layer still passes only assignmentLinkId. No seaAssignmentAdmission configured refuses an assigned start fail-closed; with no criterionBindingResolver the verified assignment alone admits (standalone posture, frozen as verifiedAssignment on run.started without an admissionBinding). R3: admission runs regardless of correlation; absent correlationId stays runtime-generated. R4 epoch: bound-for-epoch is approvedBinding present OR verified_assignment present (run.start.v2), fingerprint includes assignmentLinkId + canonicalApprovedBinding with the merged ref (verifiedAssignment standalone-fingerprinted when no approved binding); cross-epoch guard unchanged. Production wiring (R8 Cognate half): seaAssignmentAdmission validates binding_digest hex64 and returns the synthesized ref; seaAssignmentAdmissionFromEnv builds it from COGNATE_SEA_FORGE_SOCKET/COGNATE_SEA_FORGE_ACTOR/COGNATE_SEMANTIC_REF (governanceFromEnv precedents), wired in the harness standalone composition root (profiles/harness where governanceFromEnv(process.env) is built) and exposed to the CLI dev server's serveRuntime. Workbench HandoffSource untouched (separate lane).

**Verified:**

- bun run typecheck: exit 0; bun run check: Substrate check passed (81 requirements, 0 blocked); bun scripts/check-readmes.mjs: OK (46 packages)
- New runtime WP-23 tests (assignment.test.ts, verified assignment admission describe): synthesized verified_assignment frozen on run.started and echoed by the authority with principal stamped; host/runtime mismatch refused with zero runs; assigned replay returns the same run retaining assignmentLinkId+linkExpiresAt and cross-epoch same-key starts refused both directions; no-resolver standalone admission freezes verifiedAssignment without admissionBinding; resolver-returns-nothing still refuses; expired/superseded/wrong-delegate/missing-verifier refused — 34 pass in assignment.test.ts incl. picked branch tests updated to the runtime seam
- Branch suites updated to current seams: sea-admission.test.ts asserts bindingDigest + verifiedAssignment from the served binding (real unix-socket stub); verified-assignment.test.ts real-lifecycle case shares one admission across handler+runtime and asserts the frozen ref and runtime-generated correlation; assignment-wire suite green
- Remote job 20261211-042813-5f1223 (rb.sh; bun install && typecheck && check && check-readmes && assignment/governed-operation/sea-admission/verified-assignment/assignment-wire/store-memory+sqlite conformance): succeeded, exit 0
- Remote job 20261211-042935-e06a5a (rb.sh; bun install && harness/service/event-authority/append-path-conformance suites): succeeded, exit 0; harness suite also green locally (10 pass)

**Limits:**

- Live SEA journey NOT_RUN: no WP23_JOINED_LIVE cell (real sea-forge-server + socket) was available; sea-admission.live.test.ts stays env-gated and was updated to share one provider across handler and runtime, but its pass is not claimed. The landed SEA slice (PR #240 assignment_binding_get + bind-at-delegate on SEA main 7c489623) is the verifier this port consumes; the joined run at pinned refs remains for the coordinator.
- PostgreSQL suites NOT_RUN (pg0 absent locally and on the worker): store-postgres commitBefore threading and deadline cases are typecheck/logic only here, as before. commit-order deadline tests ported with both main and branch blocks kept.
- A configured criterionBindingResolver that returns nothing still refuses a managed assigned start (admission_binding_missing): runtime verification satisfies the refusal only when composed with resolver-supplied approved parts, or standalone when no resolver is configured at all. A host resolver keyed only on session:/expert: correlations must learn the assignmentId request field (already supplied) in the Workbench follow-up lane.
- Copilot profile composition does not wire seaAssignmentAdmission (only the harness standalone root does); CLI dev wires the harness branch only. Production binding is constructible via seaAssignmentAdmissionFromEnv + RuntimeOptions.seaAssignmentAdmission, not yet default-on in every profile.
- R1 discrepancy recorded: SEA's assignment_binding_get joined answer has no owner field (fields are assignment{assignment_id,...}, link_id, binding_digest, world_ref, episode_kind, ...), so owner is the fixed issuer namespace sea-forge per admission-binding.v1.vectors.json:110; identity and revision are verbatim read fields. Runtime re-verification is a second SEA read (protocol lookup+verify, then runtime verify); supersede between reads is bounded by the link expiry enforced inside commitBefore.

**Next:** Coordinator review/publish of ticket/120-wp23-cognate (no push from this lane). Then: joined SEA-Cognate live journey at pinned refs (SEA PR #240 cell + WP23_JOINED_LIVE), pg conformance where pg0 exists, Cognate 0.20.0 release + Workbench pin bump and HandoffSource/criterion-resolver wiring (separate lane).

**Evidence:**
- `packages/runtime-api/src/assignment-admission.ts`
- `packages/runtime-bun/src/service.ts`
- `packages/runtime-bun/src/core.ts`
- `packages/runtime-bun/src/index.ts`
- `packages/runtime-bun/src/runtime.ts`
- `packages/runtime-bun/test/assignment.test.ts`
- `packages/protocol-connect-bun/src/sea-admission.ts`
- `packages/protocol-connect-bun/src/index.ts`
- `packages/protocol-connect-bun/test/sea-admission.test.ts`
- `packages/protocol-connect-bun/test/sea-admission.live.test.ts`
- `packages/protocol-connect/test/verified-assignment.test.ts`
- `profiles/harness/src/index.ts`
- `packages/cli/src/index.ts`
- `packages/events/src/types.ts`
- `packages/store-memory/src/index.ts`
- `packages/store-sqlite/src/index.ts`
- `packages/store-postgres/src/index.ts`
- `proto/cognate/v1/execution.proto`
- `proto/cognate/v1/runtime.proto`

**Spec:** SEA-Forge#120 (parent #108, gates #226); coordinator landing map cge-120-wp23-landing.md (lane notes, outside this repo); SEA assignment-binding.v1 + admission-binding.v1 vectors

**Ledger:** requirements/ledger.yaml
