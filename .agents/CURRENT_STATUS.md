# Cognate Current Status

**Status revision:** 94

**Stage:** PR #94 aggregate review follow-up

**Summary:** The RLM fold preserves its input state, the accepted-outcome replay test observes calls through a fresh provider facade, and repeated SQLite erasure keeps the first tombstone while retrying the WAL checkpoint.

## Verified

- The input-state mutation and repeated SQLite erasure regressions reproduced before the fixes.
- The focused SQLite, crash and purity run passed 41 tests. All 24 named model regressions and both updated purity tests passed.
- The replay regression retains the restart invariant check and compares the complete child output with the accepted outcome while checking zero fresh-facade invokes.
- Full local typecheck passed with the locked dependencies available. The typed fold-purity and accepted-outcome replay regressions each passed on the follow-up.

## Limits

- The current head still needs the full finite model, PostgreSQL, substrate and live gates. Prior-head evidence is recorded at revision 92.
- DEBT-034 and DEBT-037 still apply. Mixed-version RLM fleets remain unsupported.
- The effect runner can repeat provider cancellation. The provider must record a cancellation even if its run has not started.
- Workbench consumes this work after Cognate releases and Workbench updates its dependency pins.

## Next

Run the full gates and independently review I1–I7 before merging PR #94. Release only after verifying scope, version and Workbench readiness.

## Evidence

- `packages/runtime-bun/src/rlm-invocation.ts`
- `packages/runtime-bun/test/rlm-invocation-purity.test.ts`
- `packages/runtime-bun/test/rlm-model.test.ts`
- `packages/store-sqlite/src/index.ts`
- `packages/store-sqlite/test/erasure-file.test.ts`

Spec: `.agents/specs/software-design-spec-cognate.-frameworkmd`. Ledger: `requirements/ledger.yaml`.
