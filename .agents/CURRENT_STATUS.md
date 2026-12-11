**Status revision:** 117

**Stage:** SEA-Forge#221 Cognate PR #131 CodeRabbit fixes: builder envelope typing + requestDecision snapshot

**Summary:** CodeRabbit review fixes on PR #131 (two minor threads, both verified valid against 85416182 before fixing). (1) Type-only: buildAuthorityRequest now returns { envelope: AuthorityRequestEnvelope; operationId: string } instead of Record<string, unknown>, so builder output passes straight to SeaForgeAuthority.requestDecision(envelope) with no type assertion — the parameter's required fields are kept (not broadened to arbitrary objects); the requestDecision tests now call builder->requestDecision cast-free and the whole workspace typechecks with no fallout in the decide path (the typed envelope remains assignable to the Record<string, unknown> shapes interpretDecision/verified consume). (2) Behaviour: requestDecision snapshots the caller's envelope once (JSON round-trip, wire-identical since the exchange sends JSON) before the async exchange and uses that snapshot for the send and every later interpretation/proof-verification read, so a caller mutating the envelope in flight (e.g. replacing admission_binding) can no longer flip the criterion-binding echo check or skip it by removal; an unserializable envelope (BigInt, cycle) is a typed unknown ('not serializable') before anything is sent, never a rejection. Additive-only posture preserved: no decide/resolveApproval/listApprovals/approvalState signature or behaviour change; requestDecision's public signature is unchanged.

**Verified:**

- TDD red first: cast-free builder->requestDecision calls failed typecheck (Type 'Obj' is missing envelope_id/envelope_kind/scope/extensions); mutation-during-flight test returned unknown instead of allow; BigInt envelope surfaced 'sea-forge unreachable: JSON.stringify cannot serialize BigInt' instead of the typed not-serializable unknown
- bun run typecheck (local): exit 0 across the whole workspace after the builder return-type change (decide path included)
- bun test packages/runtime-bun/test/sea-forge-authority.test.ts packages/runtime-bun/test/governed-operation.test.ts packages/runtime-bun/test/authority-claims.test.ts (local): 129 pass, 2 skip (CEP_REPO-gated), 0 fail — includes the deterministic mutation-during-flight test (delayed-reply fake: wire and echo carry the original admission_binding while the caller object is mutated after receipt, still allows with the original criterionBinding) and the BigInt test (typed unknown, nothing sent), plus all pre-existing sea-forge-authority/governed-operation/authority-claims coverage unchanged
- bun run check: Substrate check passed (81 requirements, 0 blocked); bun scripts/check-readmes.mjs: OK (46 packages)

**Limits:**

- Live SEA journey NOT_RUN (unchanged from revision 116): no real sea-forge-server cell run here; Workbench lane re-proves on 0.21.0.
- PostgreSQL (pg0) suites NOT_RUN: not applicable to this typing + in-process snapshot change.
- Snapshot semantics edge: JSON round-trip drops undefined-valued fields and functions from the caller's envelope — identical to what the exchange's JSON.stringify already dropped on the wire before this fix; only the post-await interpretation source changes (snapshot instead of live caller object).

**Next:** Push ticket/221-sdk-authority-send fix commit, reply to and resolve the two CodeRabbit threads on PR #131 with this evidence, coordinator merge; Cognate 0.21.0 minor release then Workbench adoption unchanged from revision 116.

**Evidence:**
- `packages/runtime-bun/src/sea-forge-authority.ts`
- `packages/runtime-bun/test/sea-forge-authority.test.ts`
- `.agents/CURRENT_STATUS.yaml`
- `.agents/CURRENT_STATUS.md`

**Spec:** SEA-Forge#221 (Cognate PR #131 CodeRabbit review threads on requestDecision)

**Ledger:** requirements/ledger.yaml
