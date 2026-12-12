**Status revision:** 120

**Stage:** PR #135 CodeRabbit fix: fix-typed subject for a releasable DomainForge 0.23.0 bump

**Summary:** Corrected revision 119's release expectation (CodeRabbit minor on PR #135, .agents/CURRENT_STATUS.md:23). Cognate merges by squash, so release-please reads the PR title as the merge-commit subject; the revision-119 `build(domainforge):` subject is not a releasable type (release-please-config.json has no releasable-types override), so merging as-is would open no release -- the cited 7356512 patch precedent does not hold for a build commit alone. Fix: this commit's subject is amended to `fix(domainforge): bump the DomainForge binding to 0.23.0` (body kept, note added why the fix type: releasable patch), and the coordinator retitled PR #135 to match. Expected next linked SDK release is patch 0.22.1 via the fix-typed squash title; if other feat commits are pending at merge time it may instead ride a minor. No code, pin, lockfile, or test changes beyond the commit subject and these status files.

**Verified:**

- git amended log subject shown: fix(domainforge): bump the DomainForge binding to 0.23.0 (body retained plus note: fix type used because build is not releasable under release-please defaults and Cognate squash-merges the PR title)
- PR #135 title confirmed via gh GraphQL as fix(domainforge): bump the DomainForge binding to 0.23.0 (coordinator retitle to match the amended commit)
- bun run check (local): Substrate check passed including status-pair gates for revision 120
- git diff stat vs dc626366 proves only commit subject + .agents/CURRENT_STATUS.yaml/.md changed; no code/pin/lockfile/test files touched, so no remote re-verify bundle was run for this docs/subject-only change

**Limits:**

- PostgreSQL (pg0) suites NOT_RUN: not applicable to this subject/status-only correction.
- Release expectation corrected honestly: patch 0.22.1 via the fix-typed squash title alone; a minor only if feat commits are pending at merge time (release-please linked versions takes the highest bump in the group).

**Next:** Coordinator: merge PR #135 as-is (title already fix(domainforge): ...); release-please then opens the linked release at patch 0.22.1 (or minor if feats are pending). Do not merge from this lane; thread PRRT_kwDOUpqziM7DMM2T resolved after the force-push citing the retitle+amend.

**Evidence:**

- `.agents/CURRENT_STATUS.yaml`
- `.agents/CURRENT_STATUS.md`

**Spec:** .agents/specs/software-design-spec-cognate.-frameworkmd

**Ledger:** requirements/ledger.yaml

