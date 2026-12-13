// Governance configuration from the environment. Opt-in and explicit: nothing set means `off`, and a
// partially or wrongly set environment is an error, never a silent fallback to a weaker mode.
import { isWorldRef, type GovernanceOptions, timeoutSecsEnforcer } from "./governed-operation.ts";
import { SeaForgeAuthority } from "./sea-forge-authority.ts";

export const ENV_MODE = "COGNATE_GOVERNANCE";
export const ENV_SOCKET = "COGNATE_SEA_FORGE_SOCKET";
export const ENV_WORLD = "COGNATE_WORLD_REF";
export const ENV_ACTOR = "COGNATE_SEA_FORGE_ACTOR";
export const ENV_RELAY = "COGNATE_SEA_FORGE_RECEIPT_RELAY";
export const ENV_SERVER_UID = "COGNATE_SEA_FORGE_SERVER_UID";

/** A decimal uid. Account names are not resolved: that would trust `id` on PATH to name the peer. */
function parseServerUid(value: string): number {
  const uid = /^[0-9]+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(uid) || uid < 1 || uid > 4_294_967_294) throw new Error(`${ENV_SERVER_UID} must be a decimal uid, got '${value}'`);
  return uid;
}

/**
 * `COGNATE_GOVERNANCE=sea-forge` needs `COGNATE_SEA_FORGE_SOCKET` and `COGNATE_WORLD_REF`
 * (`COGNATE_SEA_FORGE_ACTOR` optionally names the service identity, default `cognate-service`).
 * `COGNATE_SEA_FORGE_RECEIPT_RELAY` (absolute path of the `sea-forge` binary) and `COGNATE_SEA_FORGE_SERVER_UID`
 * (decimal uid of the SEA-Forge server) must be set together or not at all; without them receipts stay refused.
 * `off` or unset gives `{ mode: "off" }`. Anything else throws.
 */
export function governanceFromEnv(env: Readonly<Record<string, string | undefined>>): GovernanceOptions {
  // Pairing is by presence, in every governance mode: a set but blank value, or exactly one of the two, is an error.
  if ((env[ENV_RELAY] !== undefined) !== (env[ENV_SERVER_UID] !== undefined)) throw new Error(`${ENV_RELAY} and ${ENV_SERVER_UID} must be set together; refusing to fall back`);
  if (env[ENV_RELAY] !== undefined && (env[ENV_RELAY]!.trim() === "" || env[ENV_SERVER_UID]!.trim() === "")) throw new Error(`${ENV_RELAY} and ${ENV_SERVER_UID} must not be empty when set`);
  const mode = env[ENV_MODE]?.trim();
  if (mode === undefined || mode === "" || mode === "off") {
    const stray = [ENV_SOCKET, ENV_WORLD, ENV_ACTOR, ENV_RELAY, ENV_SERVER_UID].filter((name) => env[name] !== undefined && env[name] !== "");
    if (stray.length) throw new Error(`${stray.join(", ")} set but ${ENV_MODE} is not 'sea-forge'; refusing to guess`);
    return { mode: "off" };
  }
  if (mode !== "sea-forge") throw new Error(`${ENV_MODE} must be 'sea-forge' or 'off', got '${mode}'`);
  const socketPath = env[ENV_SOCKET]?.trim();
  if (!socketPath) throw new Error(`${ENV_SOCKET} is required when ${ENV_MODE}=sea-forge`);
  const worldRef = env[ENV_WORLD]?.trim();
  if (!isWorldRef(worldRef)) throw new Error(`${ENV_WORLD} must be world:<name>@sha256:<64 hex>`);
  const actorId = env[ENV_ACTOR]?.trim();
  const relayPath = env[ENV_RELAY]?.trim();
  const serverUid = env[ENV_SERVER_UID]?.trim();
  if (relayPath !== undefined && !relayPath.startsWith("/")) throw new Error(`${ENV_RELAY} must be an absolute path`);
  const receiptRelay = relayPath !== undefined && serverUid !== undefined ? { binaryPath: relayPath, serverUid: parseServerUid(serverUid) } : undefined;
  return {
    mode: "sea-forge",
    worldRef,
    authority: new SeaForgeAuthority({ socketPath, ...(receiptRelay ? { receiptRelay } : {}), ...(actorId ? { actor: { actor_id: actorId, role: "service" } } : {}) }),
    enforcers: { timeout_secs: timeoutSecsEnforcer },
  };
}
