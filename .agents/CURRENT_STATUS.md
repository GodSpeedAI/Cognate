# Cognate Current Status

**Status revision:** 97

**Stage:** PR #94 nested RLM marker correction

**Summary:** Runtime-created RLM children carry the modern parent-history marker, allowing an admitted child to create a nested attempt while unmarked histories remain conservative.

## Verified

- The input-state mutation and repeated SQLite erasure regressions reproduced before the fixes.
- The focused SQLite, crash and purity run passed 41 tests. All 24 named model regressions and both updated purity tests passed.
- The replay regression retains the restart invariant check and compares the complete child output with the accepted outcome while checking zero fresh-facade invokes.
- Full local typecheck passed with the locked dependencies available. The typed fold-purity and accepted-outcome replay regressions each passed on the follow-up.
- Concurrent erasure recovery reproduced a stale completion conflict before the fix.
- PostgreSQL concurrent completion and first-erasure races passed in the hosted-included rlm-recovery suite (2 tests); bun run typecheck passed.
- The refusal replay, clock-dependent admission, unchecked legacy release and erased unmarked-parent regressions failed before their corrections.
- Focused RLM and purity tests passed 102/102; named model regressions passed 31/31; seed 20261128 model smoke passed 5/5; bun run typecheck passed.
- A nested attempt from an admitted RLM child failed on 6b228db with the unmarked-history refusal and passed after the marker correction.
- On 6b228db, the one-process runtime suite reported 455 pass, 17 live-service skips and 0 fail; SQLite model passed 2000/2000 and PostgreSQL model passed 50/50 (seed 20261128). Those results precede this correction.

## Limits

- This correction still needs exact-head typecheck, full runtime, 2000-run SQLite model, 50-run PostgreSQL model, hosted, substrate and live gates. Local typecheck was interrupted because available memory fell below the 2.5 GB preflight threshold.
- DEBT-034 and DEBT-037 still apply. Mixed-version RLM fleets remain unsupported.
- The effect runner can repeat provider cancellation. The provider must record a cancellation even if its run has not started.
- Workbench consumes this work after Cognate releases and Workbench updates its dependency pins.
- Pre-marker parents remain conservatively blocked from new RLM admissions: an operator must verify and recover ambiguous history outside this runtime before migration; no automatic clearance is provided.

## Next

Review this exact commit and run its typecheck, full runtime, 2000-case SQLite model, 50-case PostgreSQL model and remaining hosted and live gates.

## Evidence

- `packages/runtime-bun/src/rlm-invocation.ts`
- `packages/runtime-bun/test/rlm-invocation-purity.test.ts`
- `packages/runtime-bun/test/rlm-model.test.ts`
- `packages/store-sqlite/src/index.ts`
- `packages/store-sqlite/test/erasure-file.test.ts`
- `packages/runtime-bun/src/runtime.ts`
- `packages/runtime-bun/test/rlm-recovery.test.ts`
- `packages/runtime-bun/src/service.ts`
- `packages/runtime-bun/src/EGM.md`

Spec: `.agents/specs/software-design-spec-cognate.-frameworkmd`. Ledger: `requirements/ledger.yaml`.
