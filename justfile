# Cognate workspace commands. `just verify` is the regression baseline; `just gates` reports every ledger gate honestly.

# Build and serve the landing page in the background on the first free port at or above 4321 (flags: --port N, --no-build)
site-up *args:
    cd landing && (test -d node_modules || bun install) && bun scripts/site.ts up {{args}}

# Stop the landing page server started by `just site-up`
site-down:
    cd landing && bun scripts/site.ts down

# Show whether the landing page server is running, and where
site-status:
    cd landing && bun scripts/site.ts status

# Build and publish the landing page to https://cognate.gspeedai.com (needs `bun x wrangler login` once)
site-deploy:
    cd landing && (test -d node_modules || bun install) && bun run build && bun x wrangler deploy

# Inspect available commands and prerequisites
setup:
    @bun --version
    @just --version

# Launch the Artifact Viewer over the documentation tree (loopback only; Ctrl+C to stop)
show-documents *args:
    bun scripts/show-documents.ts {{args}}

# Show the latest complete agent status without reading its history
status:
    @tail -n 1 .agents/CURRENT_STATUS.yaml

# Check workbench routing, ledger identities, statuses, and debt bindings
check:
    bun run check

# Type-check every package, profile, test, and script
typecheck:
    bun run typecheck

# Run every workspace test, including contract suites still RED for unimplemented requirements
test:
    bun run test

# Published-package README gate (docs/package-readme-standard.md)
docs:
    bun scripts/check-readmes.mjs

# Regression baseline: substrate check, typecheck, gate-runner tests, README gate, and every gate claimed implemented
verify: check typecheck docs
    bun test ./tests/proof-routing.test.ts
    bun test ./tests/release-publication.test.mjs
    bun scripts/gate.ts --implemented

# Run one requirement's proof gate, e.g. `just gate CG-KRN-001`; unmet gates fail
gate id:
    bun scripts/gate.ts {{id}}

# Report every ledger gate (PASS/FAIL) and status drift; exits non-zero while any gate is unmet
gates:
    bun scripts/gate.ts --all

# Install the pinned RealityTrace CLI from crates.io (0.4.0, carries DomainForge 0.21.2; accepts --stdin-format json) used by AK-006 and CG-RT-002 (no local checkout needed)
setup-realitytrace:
    cargo install realitytrace --version 0.4.0 --locked --root .tmp/realitytrace

# Install the pinned, checksum-verified SEA-Forge release into .tmp/sea-forge (Linux x86_64)
setup-sea-forge:
    bun scripts/setup-sea-forge.ts

# Install the pinned, checksum-verified pg0 binary (v0.15.2: PostgreSQL 18.1 + pgvector) into .tmp/pg0
db-setup:
    bun scripts/setup-pg0.ts

# Start the local pg0 PostgreSQL instance used by store-postgres tests and apps (starts if needed)
db-up:
    bun scripts/db.ts up

# Stop the local pg0 PostgreSQL instance (data persists under ~/.pg0/instances)
db-down:
    bun scripts/db.ts down

# Show the local pg0 instance status and connection URI
db-status:
    bun scripts/db.ts status

# Apply the store-postgres versioned schema migrations to the local instance
db-migrate:
    bun scripts/db.ts migrate

# Dump the Cognate schema from the local instance into .tmp/backups/
db-backup:
    bun scripts/db.ts backup

# Restore a backup file written by db-backup into the local instance
db-restore *args:
    bun scripts/db.ts restore {{args}}

# Reclaim dead bytes left by erased payloads (spec §32 operator action); safe while apps run
db-vacuum:
    bun scripts/db.ts vacuum

# Build a user-space OpenSSH (sshd) into .tmp/openssh for the live remote-workspace gate (no root, no system install)
setup-openssh:
    bun scripts/setup-openssh.ts

# Live gate: SSH and WSL execution-world providers and the full app against a REAL sshd and a REAL WSL distro (fails, never skips, without them)
remote-workspaces-live:
    bun scripts/remote-workspaces-live.ts

# Live CEP authority loop: real sea-forge-server + DomainForge CLI + CEP validators. Fails, never skips.
# Needs the pinned SEA-Forge release (`just setup-sea-forge`, or SEA_FORGE_SERVER_BIN), `domainforge` on PATH, CEP_REPO,
# the pinned RealityTrace binary (`just setup-realitytrace`, or SXR_BIN) and cargo (its verifier runs `cargo test`).
sea-forge-live:
    #!/usr/bin/env bash
    set -euo pipefail
    fail() { echo "sea-forge-live: $1" >&2; exit 1; }
    export SEA_FORGE_SERVER_BIN="${SEA_FORGE_SERVER_BIN:-$(ls "$PWD"/.tmp/sea-forge/*/sea-forge-server 2>/dev/null || true)}"
    [ -x "$SEA_FORGE_SERVER_BIN" ] || fail "sea-forge-server not found (run just setup-sea-forge, or set SEA_FORGE_SERVER_BIN)"
    [ -n "${CEP_REPO:-}" ] && [ -d "$CEP_REPO" ] || fail "CEP_REPO must name a canonical-evaluation-protocol checkout"
    [ -d "$CEP_REPO/contracts/typescript/node_modules" ] || fail "run bun install in $CEP_REPO/contracts/typescript"
    command -v domainforge >/dev/null || fail "the domainforge CLI must be on PATH"
    command -v uv >/dev/null || fail "uv is required to run the CEP validators"
    command -v cargo >/dev/null || fail "cargo is required: RealityTrace's verifier runs cargo test"
    sxr_bin="${SXR_BIN:-.tmp/realitytrace/bin/realitytrace}"
    [ -x "$sxr_bin" ] || fail "RealityTrace binary not found at $sxr_bin (run just setup-realitytrace, or set SXR_BIN)"
    out=$(bun test packages/runtime-bun/test/sea-forge-live.test.ts packages/runtime-bun/test/sea-forge-authority.test.ts tests/integration/governed-settlement.live.test.ts 2>&1) && status=0 || status=$?
    [ "$status" -eq 0 ] || { echo "$out"; fail "tests failed"; }
    echo "$out" | tail -8
    if echo "$out" | grep -Eq '^ *[1-9][0-9]* skip'; then fail "tests were skipped; a skip is not a pass"; fi

# Activate the committed pre-commit hooks for this clone (idempotent; run once after clone)
hooks-install:
    bash scripts/install-security-hooks.sh

# Launch the DeepSeek reconstruction harness (mock model on :4010, workspace, and Cognate Console on :3180)
harness-up *args:
    bun scripts/harness.ts up {{args}}

# Tear down the running DeepSeek reconstruction harness
harness-down *args:
    bun scripts/harness.ts down {{args}}

# Launch the reconstructed Cognate Copilot app (Cognate UI & Runtime on :3190, AG-UI on :3190/agui)
copilot-up *args:
    bun scripts/copilot.ts up {{args}}

# Tear down the running reconstructed Cognate Copilot app
copilot-down *args:
    bun scripts/copilot.ts down {{args}}

