**Status revision:** 122

**Stage:** SEA-Forge#153 Cognate half (T16): wire stream envelopes, store head query, terminal invalid_cursor

**Summary:** Implemented the Cognate half of SEA-Forge#153 on ticket/153-cognate-envelopes (base origin/main fd5f7b95, 0.23.0), committed locally only (not pushed). R1 wire-only envelope: proto StreamEvents now returns stream StreamEventEnvelope{sequence_cursor, request_id, event} and StreamEventsRequest gains optional request_id; the Event message is unchanged; regenerated packages/proto (gen diff confined to runtime_pb.ts: new envelope message, new request field, stream return type; event_pb.ts untouched). protocol-connect maps sequence_cursor=event.position monotonic plus request_id echo on binary and JSON in both directions, and the remote client unwraps to StoredEvent (TS RuntimeService.events API unchanged; optional requestId added for correlation echo per R4, dispatch dedupe stays the existing unary idempotency keys). Terminal validation at stream open only (R3): malformed (negative/non-integer) or beyond-head cursors fail once with the named invalid_cursor error and the stream closes, no hang under follow — runtime-bun eventStream checks the new store head query once before subscribe/catchup (no per-wake query), and protocol-connect validates malformed cursors at both the handler and the remote client so generic services get the same terminal. R7 outcome: new ServiceErrorCode invalid_cursor ADDED, wire-mapped to FailedPrecondition with a mandatory `invalid_cursor:` message prefix (the fallback wire form), because although @connectrpc/connect 2.2.0 has Code.OutOfRange=11, a 0.23 client's reverse map has no entry for it and falls back to unavailable, mislabelling this terminal error as retryable; FailedPrecondition is in every client's table, so old clients degrade to failed_precondition plus the named message while new TS clients recover the typed code via the prefix-aware reverse map (invalid_cursor excluded from the reverse map so plain failed_precondition errors are not hijacked). Store head query: optional DurableStore.headPosition() (maximum committed position, 0 when empty) implemented in store-memory (position counter), store-sqlite and store-postgres (COALESCE(MAX(position),0)); the events storeHeadPosition helper derives it from readAll for legacy stores; the conformance kit asserts it for every store. Client Engine: a terminal invalid_cursor (typed code or wire prefix) stops the reconnect loop, closes the status, and surfaces the named ServiceError on the new CognateClient.terminalError readable instead of retrying forever; resume-from-cursor exactly-once is unchanged. The in-repo generated-client consumer tests/integration/second-process.test.ts now reads envelope.event.eventType.

**Verified:**

- TDD red first: new conformance headPosition test failed with 'store does not implement headPosition' for store-memory and store-sqlite (59 pass, 2 fail); new packages/protocol-connect/test/stream-envelope.test.ts 0 pass / 12 fail; new client terminal test failed (client.terminalError undefined, 10 pass / 1 fail) — all before implementation
- bun test --timeout 120000 (local): stream-envelope + store-memory/sqlite conformance + client.test.ts: 84 pass, 0 fail (365 expect() calls) — envelope shape monotonic+echo on binary and JSON, duplicate token over wire -> one run.started/same runId via raw generated client, resume suffix exactness after mid-stream disconnect, head+999 and negative/non-integer cursors -> exactly one terminal invalid_cursor error and stream closed (manual iterator second next() is done), two concurrent follow streams disjoint-complete and monotonic, restart over the same sqlite store resumes from the pre-restart cursor
- bun test --timeout 120000 (local): protocol-connect service.test.ts (runtime conformance over Connect, binary+JSON, sqlite restart) + runtime-bun service.test.ts + proto codegen.test.ts + client projection-convergence + ag-ui reconnect.test.ts: 119 pass, 0 fail; tests/integration/second-process.test.ts (separate Bun process, raw generated client): 1 pass
- bun test --timeout 120000 (local): packages/events + ag-ui + runtime-api + protocol-connect + protocol-connect-bun + client + store-memory + store-sqlite + proto: 352 pass, 7 skip, 0 fail
- bun run typecheck (local): exit 0; bun run check: Substrate check passed (81 requirements, 0 blocked); bun scripts/check-readmes.mjs: OK (46 published packages)
- Remote: rb.sh final job submitted on this exact tree after this status commit (bun install inside; typecheck + targeted suites); job ID and check-current freshness recorded in the lane report to the coordinator (no file changes after that job)

**Limits:**

- PostgreSQL live NOT_RUN: store-postgres headPosition is SQL-logic and typecheck only here (no pg0 locally or on the worker); its conformance assertion runs only where pg exists. Real DERP drops and browser AG-UI SSE live are NOT_RUN per brief (fake-seam suites cover the shapes).
- Wire breaking change by design (notes risk 1): StreamEvents return type Event -> StreamEventEnvelope breaks raw generated clients, so both consumers must pin the single Cognate release containing this change (expected linked 0.24.0 minor, coordinator releases); mixed old-server/new-client streaming is not supported within the wave. The Event message itself is unchanged.
- invalid_cursor is a new ServiceErrorCode union member: exhaustive consumer switches over the union will fail typecheck on upgrade until handled — intentional forcing function of the coordinated pin bump; runtime old clients degrade to failed_precondition with the named message (see summary).
- Cursor precision: uint64 positions convert through the pre-existing toNumber (lossy above 2^53); the head check inherits that bound (notes risk 2, unchanged).
- Legacy stores without a native headPosition pay a full readAll scan through the storeHeadPosition fallback (correct, never wrong); all in-repo stores implement it natively. No store event pruning or retention was added (R5: WB-side checkpoint TTL only). The client Engine buffer stays an unbounded in-memory list (R8 bounded hot ring is the WB consumer lane).
- No version bump, publish, push, PR or merge from this lane.

**Next:** Coordinator: review/merge ticket/153-cognate-envelopes on origin/main fd5f7b95 (feat commit + this status commit, no push from this lane), cut the Cognate 0.24.0 minor release (feat type for release visibility), then the Workbench and Horizon lanes bump their pins once (0.23.0 -> 0.24.0) and implement checkpoint persistence/terminal handling per rulings R6/R8; run pg conformance where pg0 exists.

**Evidence:**

- `proto/cognate/v1/runtime.proto`
- `packages/proto/src/gen/cognate/v1/runtime_pb.ts`
- `packages/protocol-connect/src/index.ts`
- `packages/protocol-connect/test/stream-envelope.test.ts`
- `packages/runtime-api/src/types.ts`
- `packages/runtime-api/src/index.ts`
- `packages/runtime-bun/src/service.ts`
- `packages/events/src/types.ts`
- `packages/events/src/snapshot.ts`
- `packages/events/src/conformance.ts`
- `packages/store-memory/src/index.ts`
- `packages/store-sqlite/src/index.ts`
- `packages/store-postgres/src/index.ts`
- `packages/client/src/index.ts`
- `packages/client/test/client.test.ts`
- `tests/integration/second-process.test.ts`
- `.agents/CURRENT_STATUS.yaml`
- `.agents/CURRENT_STATUS.md`

**Spec:** SEA-Forge#153 (T16 resumable idempotent Connect RPC stream envelopes, incl. #143 ACs g-i carried); coordinator rulings R1-R8 (lane notes cge-153-envelopes.md)

**Ledger:** requirements/ledger.yaml
