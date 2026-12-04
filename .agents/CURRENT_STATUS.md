# Current status

**Status revision:** 101

**Stage:** T18 (#155): store-backed suites state a PostgreSQL precondition instead of timing out per test

**Summary:** A shared tests/support/postgres-precondition.ts probes PostgreSQL once per suite. With a reachable database the gated test is the real bunTest, so the nine store-backed suites are unchanged; without one the suite reports exactly one named precondition result quoting COGNATE_TEST_POSTGRES_URL and the start command, with no per-test failures; with COGNATE_REQUIRE_POSTGRES=1 an unreachable database is one named failure, so a required-database run stays possible. A reachable TCP port is the precondition; deeper failures still surface from the store's own open.

**Verified:**

- bun run typecheck: exit 0
- no database (COGNATE_TEST_POSTGRES_URL at a dead port): 9 files -> 9 pass / 0 fail, one precondition result per suite
- required run (COGNATE_REQUIRE_POSTGRES=1 at a dead port): each suite -> one named failure, 0 pass
- with PostgreSQL: 87 pass / 0 fail across the nine suites (store-postgres conformance included), exit 0

**Limits:**

- Scoped to Cognate: the reported false-failure signal was packages/runtime-bun/test/rlm-recovery.test.ts. Cognate-Workbench's default store is SQLite (T3) and its PostgreSQL path is an explicit COGNATE_POSTGRES_URL opt-in, so it does not produce the per-test timeouts and was not changed.
- The probe is TCP-only by design; a reachable port with unusable credentials still fails in the suite's own store open.

**Next:** T6 (#142) and T16 (#153) are the next frontier tickets.

**Evidence:** `tests/support/postgres-precondition.ts`, `packages/store-postgres/test/`, `packages/runtime-bun/test/rlm-recovery.test.ts`
