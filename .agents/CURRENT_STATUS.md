# Current status

**Status revision:** 106

**Stage:** SEA-Forge#117 Cognate half: CodeRabbit review threads addressed

**Summary:** SeaForgeAuthority.settleReceipt spawns the native `sea-forge receipt-relay --socket --server-uid`, which checks the server peer uid before sending the 4-key authority_settle_receipt request, and accepts only a final, allowlisted receipt projection for the requested operation and world. COGNATE_SEA_FORGE_RECEIPT_RELAY and COGNATE_SEA_FORGE_SERVER_UID (decimal uid only; account names are not resolved) are set together or startup fails; neither set keeps receipts refused (receipt_peer_unverified). Only the receipt exchange uses the relay. Review fixes: peerVerified literal separates authentic receipts (settleReceipt) from governed attempts (settle); relay binary trust check (receipt_relay_untrusted); decimal uid only; stdin write checked and stdout read concurrently; fatal UTF-8 decode; presence-based env pairing; interpretReceiptProjection no longer exported. Round 2: whole-chain path trust (StrictModes), interpreter module-private, exact envelope-id pattern, reader cancel on timeout, mode-independent env pairing, threat-model README. Round 3: no sticky exception; the relay chain is checked once in the SeaForgeAuthority constructor (RelayUntrustedError) and the resolved path is spawned with no per-request realpath or stat. README example now sets COGNATE_WORLD_REF; fake-relay test scripts shell-quote every interpolated path.

**Verified:**

- bun run typecheck: exit 0
- receipt-relay.test.ts: 31 pass / 0 fail (six-suite run at eafb9476: 131 pass / 0 fail / 3 skip)

**Limits:**

- Scoped to Cognate: the reported false-failure signal was packages/runtime-bun/test/rlm-recovery.test.ts. Cognate-Workbench's default store is SQLite (T3) and its PostgreSQL path is an explicit COGNATE_POSTGRES_URL opt-in, so it does not produce the per-test timeouts and was not changed.
- The probe is TCP-only by design; a reachable port with unusable credentials still fails in the suite's own store open.
- No joined proof against the live godspeed-sea-forge gateway yet (guarded live test not run); an independent hardening review precedes merge.
- The relay is Linux only; a failure after the relay connected is ambiguous and must not be retried automatically.

**Next:** Independent hardening review of the #117 Cognate PR, then the joined proof against the live gateway once it starts.

**Evidence:** `packages/runtime-bun/src/sea-forge-authority.ts`, `packages/runtime-bun/src/governance-env.ts`, `packages/runtime-bun/test/receipt-relay.test.ts`, `packages/runtime-bun/README.md`
