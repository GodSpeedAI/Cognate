**Status revision:** 123

**Stage:** SEA-Forge#117 Cognate: caller-chosen settle receipt request id (settleReceipt options.requestId, mintSettleReceiptRequestId)

**Summary:** Added an optional third parameter settleReceipt(operationId, worldRef, {requestId}) and exported mintSettleReceiptRequestId(operationId), so a consumer can persist the recovery id before the send and recover with recoverReceipt after a crash. A caller id must match the one shared settle request id regex (also used by recoverReceipt) and its operation part must equal operationId, else invalid_input with no exchange; buildSettleReceiptRelayRequest still validates actor and operation and receives the id. The exchange still goes through relayReceipt, so peer verification, projection and ledger proof are unchanged.

**Verified:**

- bun run typecheck: pass (tsc -p tsconfig.json)
- bun test test/receipt-relay.test.ts test/receipt-proof.test.ts in packages/runtime-bun: 67 pass, 1 skip, 0 fail, including 4 new caller-chosen-id tests
- bun test in packages/runtime-bun: 681 pass, 18 skip, 8 fail, 5 errors; every failure and error is PostgreSQL unreachable at 127.0.0.1:5432 (no pg0 here), none touches receipts

**Limits:**

- PostgreSQL-backed runtime-bun suites NOT_RUN (no database reachable); the live receipt relay test stays skipped without a relay binary.

**Next:** Review and merge the PR; Cognate-Workbench then replaces its private relayReceipt call with mintSettleReceiptRequestId plus settleReceipt(..., {requestId}).

**Evidence:**

- `packages/runtime-bun/src/sea-forge-authority.ts`
- `packages/runtime-bun/src/index.ts`
- `packages/runtime-bun/test/receipt-relay.test.ts`
- `packages/runtime-bun/README.md`

**Spec:** SEA-Forge#117 owner ruling: a relay failure must not permanently prevent recovering a committed receipt

**Ledger:** requirements/ledger.yaml
