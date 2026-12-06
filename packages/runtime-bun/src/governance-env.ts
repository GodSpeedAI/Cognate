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

/** A decimal uid, or an account name resolved once with `id -u`. Throws if it does not resolve. */
function resolveServerUid(value: string): number {
  if (/^[0-9]+$/.test(value)) {
    const uid = Number(value);
    if (!Number.isSafeInteger(uid) || uid > 4_294_967_294) throw new Error(`${ENV_SERVER_UID} is not a valid uid: '${value}'`);
    return uid;
  }
  if (!/^[a-z_][a-z0-9_.-]*\$?$/i.test(value)) throw new Error(`${ENV_SERVER_UID} must be a decimal uid or an account name, got '${value}'`);
  const out = Bun.spawnSync(["id", "-u", "--", value], { stdout: "pipe", stderr: "ignore", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
  const text = out.stdout.toString().trim();
  if (out.exitCode !== 0 || !/^[0-9]+$/.test(text)) throw new Error(`${ENV_SERVER_UID} account '${value}' does not resolve to a uid`);
  return Number(text);
}

/**
 * `COGNATE_GOVERNANCE=sea-forge` needs `COGNATE_SEA_FORGE_SOCKET` and `COGNATE_WORLD_REF`
 * (`COGNATE_SEA_FORGE_ACTOR` optionally names the service identity, default `cognate-service`).
 * `COGNATE_SEA_FORGE_RECEIPT_RELAY` (absolute path of the `sea-forge` binary) and `COGNATE_SEA_FORGE_SERVER_UID`
 * (uid or account name of the SEA-Forge server) must be set together or not at all; without them receipts stay refused.
 * `off` or unset gives `{ mode: "off" }`. Anything else throws.
 */
export function governanceFromEnv(env: Readonly<Record<string, string | undefined>>): GovernanceOptions {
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
  if (Boolean(relayPath) !== Boolean(serverUid)) throw new Error(`${ENV_RELAY} and ${ENV_SERVER_UID} must be set together; refusing to fall back`);
  if (relayPath && !relayPath.startsWith("/")) throw new Error(`${ENV_RELAY} must be an absolute path`);
  const receiptRelay = relayPath && serverUid ? { binaryPath: relayPath, serverUid: resolveServerUid(serverUid) } : undefined;
  return {
    mode: "sea-forge",
    worldRef,
    authority: new SeaForgeAuthority({ socketPath, ...(receiptRelay ? { receiptRelay } : {}), ...(actorId ? { actor: { actor_id: actorId, role: "service" } } : {}) }),
    enforcers: { timeout_secs: timeoutSecsEnforcer },
  };
}
