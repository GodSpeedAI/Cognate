**Status revision:** 121

**Stage:** SEA-Forge#142 S2+S3 Cognate: traceparent propagation to frozen traceId, authority trace_id, and interaction correlation.trace_id

**Summary:** S2+S3 of SEA-Forge#142 on ticket/142-cognate-trace (base origin/main 84832fb5, 0.22.1), committed locally only (62764d62 core, b08683ed schema; not pushed). S2: serveRuntime extracts a shape-valid W3C traceparent header (malformed stripped and ignored, never a failed request; helper traceparentFromHeaders) and the Connect handler threads it into startRun/startAssignedRun/invoke as the optional traceparent field (public additive in runtime-api types; in-process callers pass the field directly, no header needed). runtime-bun parses it with the new runtime-api traceparent helpers (version-traceid-spanid-flags shape only, lowercase hex), freezes the trace-id part as traceId on run.started beside caseContext, and stamps it wherever admissionBinding stamps (executor appends including lifecycle pairs and thread-state writes, assignment lifecycle/terminals, seeded and caller state.changed, cancels); absent/malformed leaves events byte-identical (no traceId key, start fingerprint unchanged). S3: GovernedOperation.traceId rides to SeaForgeAuthority as the trace_id authority-request extension (valid 32-hex only; buildAuthorityRequest/decide, and verbatim through requestDecision like operation_type), and a valid echoed trace_id is recorded additively as GovernanceDecision.traceId/GovernedResult.traceId and in the recorded capability decision (malformed/absent omitted, disposition unchanged); interaction events carry correlation.trace_id when frozen metadata has a valid trace-id. Schema amendment (sxr PR #31 finding): Cognate's vendored godspeed.interaction_event.v1.json copy gains optional correlation.trace_id (^[0-9a-f]{32}$) ONLY (+5 lines in correlation; emitter.signature description text preserved byte-for-byte, file not overwritten from sxr); pinned test sha256 updated edc73a14eb665bd1300dbf61245511b7cc180805cfc848ffc8478035d52fbbc2 -> b59c06257726330de64124fc56a2d10296663903664886978b47ed6e81131d5d. CorrelationId grammars unchanged (R8).

**Verified:**

- TDD red first: new traceparent/trace-correlation/interaction/authority tests failed before implementation (runtime-api+runtime-bun+protocol-connect-bun new files failing, realitytrace interaction-event 2 fail on trace correlation, sea-forge-authority 2 fail on trace_id describe block); existing tests in those files passed
- bun run typecheck (local): exit 0
- bun test --timeout 120000 (local): packages/runtime-bun/test/trace-correlation.test.ts+sea-forge-authority+governed-operation+authority-claims+invoker+governance-escalation+governed-system-reads+event-authority: 196 pass, 2 skip, 0 fail; service+assignment+assignment-lifecycle+authority-decision-proof+settlement-receipt+sea-forge-busy+observation: 189 pass, 0 fail; protocol-connect+protocol-connect-bun (no-store/limits/sea-admission/traceparent): 89 pass, 0 fail; realitytrace interaction-event+assignment-at17+runtime-api traceparent: 29 pass, 0 fail (includes schema valid/malformed/absent trace_id coverage and the updated schema pin)
- bun run check (local): Substrate check passed, 81 requirements (81 implemented, 0 blocked, 0 candidate); bun scripts/check-readmes.mjs: OK (46 published packages)
- Remote: rb.sh final job submitted on this exact tree after this status commit (bun install inside; typecheck + targeted suites); job ID and check-current freshness recorded in the lane report to the coordinator (no file changes after that job)

**Limits:**

- PostgreSQL (pg0) suites NOT_RUN: packages/runtime-bun/test/async-admission.test.ts PostgreSQL cases time out locally against 127.0.0.1:5432 (3 fail, pg0 not running); all non-PG cases in the same combined run passed. Per brief pg0 is NOT_RUN for this lane.
- Live SEA leg NOT_RUN: no live SEA-Forge authority round-trip; SEA S6 lane parses/stores the trace_id extension and WB/Horizon lanes re-prove the joined journey; live leg also waits on the owner gateway install.
- packages/realitytrace/test/sxr-cli.test.ts NOT_RUN locally: SXR binary absent at .tmp/realitytrace/bin/realitytrace in this lane (pre-existing environment requirement, unrelated to this change; the file fails in beforeAll before any test).
- Runtime-internal RLM child starts do not inherit a traceparent (they are admitted from the parent aggregate, not a startRun request); trace propagation for RLM children is out of S2 scope.
- No push/PR/merge performed; branch ticket/142-cognate-trace is 2 feat commits ahead of origin/main plus this status commit, for the coordinator to merge/release (additive minor).

**Next:** Coordinator: merge ticket/142-cognate-trace (62764d62 + b08683ed + this status commit) and cut the additive Cognate minor so Horizon (S1) and Workbench (S5+S7) lanes can pin it; SEA S6 lane consumes the trace_id extension independently. Live joined leg remains NOT_RUN until the owner gateway install.

**Evidence:**

- `.agents/CURRENT_STATUS.yaml`
- `.agents/CURRENT_STATUS.md`

**Spec:** .agents/specs/software-design-spec-cognate.-frameworkmd

**Ledger:** requirements/ledger.yaml
