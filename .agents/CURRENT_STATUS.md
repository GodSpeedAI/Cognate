# Current status

**Status revision:** 108

**Stage:** SEA-Forge#209 Cognate: execution-bound containment showing at the bubblewrap launch boundary

**Summary:** Added an execution-bound `ContainmentShowing` produced at the linux-bubblewrap launch boundary. `process.exec` now returns `ExecResult.showing` and calls a runtime-registered `onShowing` listener. The showing carries a provider-assigned execution id, the caller's invocation and attempt when supplied, the world, the provider and a stable launch-profile id, with SEA-Forge-terms outcome (`ExecutionStatus`) and lifecycle (`LifecycleContainment`, `no_process` included). Containment facts for isolation, filesystem, network and lifecycle are read from `/proc/<pid>` for the exact execution (bubblewrap's init once it has forked the workload); each states its scope and named unverified cases and is `shown` / `unsupported` / `refuted`, never enforced. A launch that produced no process is recorded as `no_process` and is not evidence-eligible. New `containment.ts` module with an injectable `KernelReader`; `types.ts` additions are additive.

**Verified:**

- bun run typecheck: exit 0
- bun run check: Substrate check passed (81 requirements, 0 blocked)
- bun test packages/execution: 119 pass / 0 fail (10 OS-gated skips)
- bun test packages/execution-ssh packages/execution-wsl: 45 pass / 0 fail
- COGNATE_BWRAP_TESTS=1 with the reviewed upstream 0.12.0 attestation: bun test packages/execution/test/bubblewrap.test.ts: 15 pass / 0 fail (real contained execution; showing bound, facts shown, callback delivered)

**Limits:**

- The real-execution gate is explicit and ran on this WSL2 host only, against the reviewed upstream 0.12.0 binary (sha256 `44f8437bfc9a54233d765590038b497fb7a3726e797b611da29e2bc8f4d6cee1`). CI parity and other hosts were not exercised.
- Kernel reads run for measured `process.exec` launches only; the namespace preflight and the filesystem helper launches are provider plumbing and carry no showing.
- `bun run test` (whole workspace) does not terminate in this environment: an unrelated docs-viewer test starts a server and hangs; `packages/runtime-bun` also hangs; `packages/realitytrace` has one environment failure (SXR binary not installed, `just setup-realitytrace`). None is caused by this change.
- Consumer wiring (Workbench correlating the showing to the measurement and attempt, #215) and the SLP runtime admission gate (#214) are out of scope.

**Next:** Workbench (#215) consumes the showing: launch the verifier through the provider boundary, register `onShowing`, and bind the showing's execution id, invocation and attempt to the measurement; keep the outcome unsettled when it is absent.

**Evidence:** `packages/execution/src/containment.ts`, `packages/execution/src/types.ts`, `packages/execution/src/bubblewrap.ts`, `packages/execution/src/index.ts`, `packages/execution/test/containment.test.ts`, `packages/execution/test/bubblewrap.test.ts`, `docs/contracts/linux-bubblewrap-world.md`
