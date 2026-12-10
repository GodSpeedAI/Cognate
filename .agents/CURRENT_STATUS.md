# Current status

**Status revision:** 113

**Stage:** SEA-Forge#215 Cognate prerequisites: PR #126 CodeRabbit fixes (invocation validation, nested-mount guard, serialized criterion snapshot)

**Summary:** PR #126 CodeRabbit review fixes on ticket/215-provider-client (c243119b) for the SEA-Forge#215 prerequisites. (1) The process.exec capability validates invocation before forwarding: absent stays absent and a valid {id, attempt} is forwarded unchanged, while anything else (non-string or empty id, non-number or non-finite attempt, non-object) is rejected with a capability error and nothing executes. (2) The containment filesystem fact no longer reports the read-only scope or evidence-eligibility while any nested mount under /workspace/ is rw in the execution's actual mountinfo (a bubblewrap submount remount can skip on EACCES): ro with nested rw is refuted, ro with nested ro stays shown ro. Judgment call, documented in the test name: the guard scopes to the ro claim it protects, so a read-write launch ignores nested mounts exactly as before and default behaviour stays byte-identical. (3) SeaForgeAuthority.settle validates the SERIALIZED criterion evidence — JSON.stringify then JSON.parse must yield a non-empty plain object, so {toJSON(){return undefined}}, {foo: undefined} (-> {}), arrays and primitives fail closed pre-send as invalid_input with nothing sent — and sends that parsed snapshot, never the caller's live object; the omitted-argument path is unchanged.

**Verified:**

- TDD red first: malformed invocation was forwarded and executed (capabilities 1 fail), ro workspace with nested rw mount was shown/eligible (containment 1 fail), {toJSON(){return undefined}}/{foo:undefined} evidence passed the guard and the caller's live object was sent (sea-forge-authority 2 fail) — each reproduced before its fix
- bun run typecheck: exit 0; bun run check: Substrate check passed (81 requirements, 0 blocked); bun scripts/check-readmes.mjs: OK (46 packages)
- Local targeted suites (sea-forge-authority + settlement-receipt + containment + capabilities + bubblewrap ungated): 105 pass / 13 skip / 0 fail; bubblewrap OS tests skip without the gate
- Real bubblewrap gate repeated on this host (COGNATE_BWRAP_TESTS=1, /tmp attestation for local bwrap 0.13.1, functional only as in rev 112): 16 pass / 0 fail, so the nested-mount guard does not false-refute real mountinfo and the read-only case still shows eligible with writes failing inside
- remote job 20261210-144216-ccaa9b (rb.sh; bun install --frozen-lockfile first): succeeded exit 0 — typecheck clean, 239 pass / 13 skip / 0 fail across execution + sea-forge-authority/settlement-receipt/sea-forge-busy/governed-operation suites, bun run check and check-readmes pass

**Limits:**

- PostgreSQL/pg0 suites NOT_RUN (not claimed).
- A read-write launch still ignores nested mounts under /workspace/ by the documented judgment call above (byte-identical default); only the read-only claim is guarded against writable nested mounts.
- Real bubblewrap evidence remains functional on this host only; the gated suite skips on the worker (no bwrap) as in rev 112.

**Next:** Coordinator merges PR #126 once the three threads resolve; Workbench #215 consumes the prereq APIs as recorded in rev 112.

**Evidence:** `packages/execution/src/capabilities.ts`, `packages/execution/src/containment.ts`, `packages/execution/test/capabilities.test.ts`, `packages/execution/test/containment.test.ts`, `packages/runtime-bun/src/sea-forge-authority.ts`, `packages/runtime-bun/test/sea-forge-authority.test.ts`, `packages/runtime-bun/README.md`
