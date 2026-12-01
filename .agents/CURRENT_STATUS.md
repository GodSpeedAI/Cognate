# Cognate Current Status

**Status revision:** 95

**Stage:** PR #94 erasure recovery race follow-up

**Summary:** Concurrent erasure job creation and recovery converge on the durable winning job while preserving its erasure reason.

## Verified

- The input-state mutation and repeated SQLite erasure regressions reproduced before the fixes.
- The focused SQLite, crash and purity run passed 41 tests. All 24 named model regressions and both updated purity tests passed.
- The replay regression retains the restart invariant check and compares the complete child output with the accepted outcome while checking zero fresh-facade invokes.
- Full local typecheck passed with the locked dependencies available. The typed fold-purity and accepted-outcome replay regressions each passed on the follow-up.
- Concurrent erasure recovery reproduced a stale completion conflict before the fix.
- PostgreSQL concurrent completion and first-erasure races passed in the hosted-included rlm-recovery suite (2 tests); bun run typecheck passed.

## Limits

- The current head still needs the full finite model, PostgreSQL model, substrate and live gates. Prior-head evidence is recorded at revision 92.
- DEBT-034 and DEBT-037 still apply. Mixed-version RLM fleets remain unsupported.
- The effect runner can repeat provider cancellation. The provider must record a cancellation even if its run has not started.
- Workbench consumes this work after Cognate releases and Workbench updates its dependency pins.

## Next

Review the fix, then run the full model and remaining required gates before merging PR #94.

## Evidence

- `packages/runtime-bun/src/rlm-invocation.ts`
- `packages/runtime-bun/test/rlm-invocation-purity.test.ts`
- `packages/runtime-bun/test/rlm-model.test.ts`
- `packages/store-sqlite/src/index.ts`
- `packages/store-sqlite/test/erasure-file.test.ts`
- `packages/runtime-bun/src/runtime.ts`
- `packages/runtime-bun/test/rlm-recovery.test.ts`

Spec: `.agents/specs/software-design-spec-cognate.-frameworkmd`. Ledger: `requirements/ledger.yaml`.
