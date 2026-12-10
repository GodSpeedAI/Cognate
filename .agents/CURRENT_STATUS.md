# Current status

**Status revision:** 110

**Stage:** SEA-Forge#214 Cognate: approved criterion binding carried into the governed run

**Summary:** Runtime-API half of #214. New criterion-binding.ts mirrors the frozen cge.admission-binding.v1 shape and SEA-Forge validate_admission_binding (version, qualified refs, sha256/jcs-nfc-v1 digests with authenticated sources, criterion-digest source agreement, relies_on bound). GovernedOperation may carry admissionBinding; the Governor validates it at the choke point in both modes and refuses malformed bindings without consulting the authority. SeaForgeAuthority stamps principal from the authenticated actor/delegation (refusing a mismatched supplied principal before sending), puts the canonical binding in the authority_request extension, and accepts a granting decision only when criterion_binding echoes exactly what was sent; the signed-proof verifier applies the same agreement check over the committed envelope. At run start, RuntimeOptions.criterionBindingResolver (host trusted admitted state; the wp23 assignment-admission substrate is not on main and remains the host resolver's deferred input) is asked with the authenticated caller and validated case context — never payload claims. The runtime stamps invocation (run id) and attempt ids, carries the binding on the run.start authority request, freezes the authority's stamped/echoed binding on run.started, includes the approved parts in the start fingerprint, and the executor stamps that frozen binding on every append while refusing agent-supplied admissionBinding metadata. A managed start (caseContext) with a configured resolver returning nothing is refused (admission_binding_missing); standalone starts and no-resolver legacy starts are unchanged.

**Verified:**

- bun run typecheck: exit 0
- bun run check: Substrate check passed (81 requirements, 0 blocked); bun scripts/check-readmes.mjs: OK (46 packages)
- bun test packages/runtime-bun/test/sea-forge-authority.test.ts test/governed-operation.test.ts test/authority-decision-proof.test.ts: 126 pass / 0 fail (2 CEP-gated skips)
- bun test service/assignment/event-authority/sea-forge-busy/settlement-receipt/governance-escalation/governance-env/authority-claims: 140 pass / 0 fail; receipt-relay + settlement-receipt locally: 35 pass / 0 fail
- remote job 20261210-040342-903d2f (full runtime-bun suite): 543 pass / 18 skip / 28 fail / 2 errors — fails confined to receipt-relay (worker environment; same files pass locally) and PostgreSQL cases; remote job 20261210-041004-6996ff (receipt-relay + the three seam suites): 138 pass, 19 receipt-relay environment fails, seam suites green within the pass count

**Limits:**

- PostgreSQL suites NOT_RUN (pg0 absent on worker and locally unconfigured); not claimed.
- Assignment-admission (packages/runtime-api/src/assignment-admission.ts) exists only on origin/feat/wp23-verified-assignment-start, not on main: verified-assignment resolution at start is deferred to the host resolver once wp23 lands; no second guard mechanism was added and the Workbench row-8 guard was not duplicated.
- The binding is carried on the run.start authority operation; per-capability-operation bindings inside a run are the Workbench/settlement lane, unchanged here.
- In governance-off mode a resolved binding is recorded from the trusted resolver without SEA-Forge approval verification (the resolver is the approval witness there); in sea-forge mode SEA-Forge binds and denies unapproved/mismatched bindings itself.
- Managed-start refusal requires a configured resolver: hosts that set none keep legacy caseContext behaviour until the Workbench lane wires the resolver.

**Next:** Workbench lane (#214) wires its admitted state into criterionBindingResolver and pins the released Cognate version; wp23 assignment admission, once on main, becomes the resolver's verified-assignment input.

**Evidence:** `packages/runtime-bun/src/criterion-binding.ts`, `packages/runtime-bun/src/governed-operation.ts`, `packages/runtime-bun/src/sea-forge-authority.ts`, `packages/runtime-bun/src/authority-decision-proof.ts`, `packages/runtime-bun/src/service.ts`, `packages/runtime-bun/src/executor.ts`, `packages/runtime-bun/src/index.ts`, `packages/runtime-bun/src/core.ts`, `packages/runtime-bun/src/runtime.ts`, `packages/runtime-bun/test/sea-forge-authority.test.ts`, `packages/runtime-bun/test/governed-operation.test.ts`, `packages/runtime-bun/test/authority-decision-proof.test.ts`
