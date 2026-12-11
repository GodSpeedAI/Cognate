**Status revision:** 116

**Stage:** SEA-Forge#221 Cognate: generic typed authority-request send (SeaForgeAuthority.requestDecision)

**Summary:** Added a public generic authority-request send to SeaForgeAuthority (coordinator option (a) for SEA-Forge#221; envelope hooks on decide and a dedicated mint method were rejected): `requestDecision(envelope: AuthorityRequestEnvelope)` takes a caller-shaped CEP authority_request envelope with no socket verb/principal/transport fields, stamps verb `authority_request` plus the client's configured actor and the envelope's operation id internally, sends the envelope verbatim over the existing exchange path (extension fields the SDK builder does not emit — operation_type, extension-level scope, claims, others — travel unchanged and the caller's object is not mutated), and returns the same GovernanceDecision decide() returns by reusing interpretDecision and the ledger-proof verified() gate (allow/escalate/deny and every defect map identically; an escalation surfaces approvalId for resolveApproval, and an approval_id in the extension binds the decision exactly as decide's approval argument does). Operation id and world are read from the envelope (godspeed.authority_request.operation_id, scope.world_ref); an envelope that cannot name its envelope id, operation or world, or is not an authority_request, is unknown before anything is sent, and a transport failure is unknown (sea-forge unreachable), never a fallback allow. New exported types AuthorityRequestEnvelope and AuthorityRequestProfileExtension are exported at the runtime-bun package root (and thus through the @godspeedai/cognate/runtime umbrella's export-*). No change to decide/resolveApproval/listApprovals/approvalState behavior or signatures, and no socket verb literal is needed in consumer source: the Workbench criterion-admission mint becomes buildAuthorityRequest-shaped envelope -> requestDecision -> resolveApproval({approvalId, resolution, onBehalfOf}) -> decide({approvalId}). Public API addition only; the version stays 0.20.0 in this lane (next Cognate release is a minor, coordinator-handled).

**Verified:**

- TDD red first: 7 new requestDecision tests failed with 'requestDecision is not a function' (75 existing sea-forge-authority tests still passed) before implementation
- bun test packages/runtime-bun/test/sea-forge-authority.test.ts (local): 82 pass, 2 skip (CEP_REPO-gated profile conformance), 0 fail — covers verb+actor stamping with envelope verbatim (operation_type=library_activate, extension scope=global, claims and a custom field preserved, caller object unmutated), escalation approvalId/expiresAt identical to decide, allow/deny passthrough, transport failure as typed unknown, malformed-envelope refusal before any send, extension approval_id binding, and package-root export surface (prototype method + AuthorityRequestEnvelope type import)
- bun test packages/runtime-bun/test/governed-operation.test.ts + authority-claims.test.ts (local): green unchanged (part of the 121-pass combined local run with sea-forge-authority)
- bun run typecheck: exit 0; bun run check: Substrate check passed (81 requirements, 0 blocked); bun scripts/check-readmes.mjs: OK (46 packages)
- Remote job 20261211-185536-e262e3 (rb.sh submit --wait; bun install --frozen-lockfile && typecheck && check && check-readmes && sea-forge-authority/governed-operation/authority-claims suites): succeeded, exit 0; status --check-current exit 0 (fresh for this tree)

**Limits:**

- Live SEA journey NOT_RUN: no real sea-forge-server cell was run here; the Workbench lane re-proves the mint->resolve->present journey live on the next Cognate minor (0.21.0).
- PostgreSQL (pg0) suites NOT_RUN: not applicable to this transport-only additive method and not run locally or remotely.
- No version bump in this lane: packages stay 0.20.0; the coordinator's release makes this public API addition a minor (0.21.0) and the Workbench pin bump/adoption is a separate lane. Workbench src still contains its hand-written socket exchange until that lane rewires criterionAdmission to requestDecision.
- requestDecision sends with the client's configured actor only (no delegation/on_behalf_of argument, unlike decide); mint usage needs none because resolveApproval carries the operator on_behalf_of. Adding delegation later is additive if a consumer needs it.

**Next:** Coordinator review/merge of ticket/221-sdk-authority-send on origin/main 6882a120 (no push from this lane), Cognate 0.21.0 minor release, then the Workbench lane rewires criterionAdmission's mint to requestDecision (deleting its local socket exchange) and re-proves the live journey.

**Evidence:**
- `packages/runtime-bun/src/sea-forge-authority.ts`
- `packages/runtime-bun/src/index.ts`
- `packages/runtime-bun/test/sea-forge-authority.test.ts`
- `packages/runtime-bun/README.md`
- `.agents/CURRENT_STATUS.yaml`
- `.agents/CURRENT_STATUS.md`

**Spec:** SEA-Forge#221 (coordinator ruling option (a): public typed generic authority-request send; options (b) envelope hooks on decide and (c) dedicated mint method rejected)

**Ledger:** requirements/ledger.yaml
