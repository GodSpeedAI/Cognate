// Fail-fast PostgreSQL precondition for the store-backed suites (SEA-Forge #155 / T18).
//
// A suite that needs PostgreSQL used to produce a run of per-test connect timeouts when no database
// was reachable, which reads as a regression to anyone who did not start one first. Instead each
// suite states its precondition ONCE and fails fast and clearly:
//
//   - reachable database      -> the suite runs unchanged (the gate returns `bunTest`)
//   - unreachable, not required -> one named precondition result, and no per-test failures
//   - COGNATE_REQUIRE_POSTGRES=1 and unreachable -> one named failure quoting the variable and the
//     start command; a required-database run stays possible.
//
// The probe is TCP-connect only. A reachable port is the precondition; the suite's own store open
// reports everything deeper (wrong credentials, missing schema) with the store's own error, so this
// helper never hides a real failure.
import type { test as BunTest } from "bun:test";

export interface PostgresGate {
  readonly available: boolean;
  readonly required: boolean;
  readonly message: string;
}

/** The development URL every store-backed suite defaults to when COGNATE_TEST_POSTGRES_URL is unset. */
export const postgresUrlFor = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): string => env.COGNATE_TEST_POSTGRES_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/postgres";

/** An explicit opt-in that turns "no database" from a precondition into a failure. */
export const postgresRequired = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean => {
  const value = env.COGNATE_REQUIRE_POSTGRES?.trim().toLowerCase();
  return value === "1" || value === "true";
};

export const postgresPreconditionMessage = (suite: string, url: string): string =>
  `${suite}: PostgreSQL precondition — no database is reachable at ${url}. ` +
  `Start one (e.g. \`just db-up\` for the bundled pg0) and export COGNATE_TEST_POSTGRES_URL, ` +
  `or set COGNATE_REQUIRE_POSTGRES=1 to make a missing database a failure.`;

/** One TCP probe per process; a reachable port is the precondition this suite needs. */
export async function probePostgres(url: string, timeoutMs = 750): Promise<boolean> {
  let host = "127.0.0.1";
  let port = 5432;
  try {
    const parsed = new URL(url);
    host = parsed.hostname;
    if (parsed.port) port = Number(parsed.port);
  } catch {
    return false;
  }
  const attempt = Bun.connect({
    hostname: host,
    port,
    socket: {
      data() {},
      open(socket) {
        socket.end();
      },
      error() {},
    },
  }).then(
    () => true,
    () => false,
  );
  const deadline = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([attempt, deadline]);
}

/**
 * Build the `test` a suite should use. When the database is reachable the real `bunTest` passes
 * through; otherwise the first registration becomes the single named precondition result and every
 * later registration is a no-op, so the suite reports exactly one result and no failures. A
 * required run substitutes a single named failure.
 */
export function postgresGate(bunTest: typeof BunTest, gate: PostgresGate): typeof BunTest {
  if (gate.required && !gate.available) {
    bunTest(gate.message, () => {
      throw new Error(gate.message);
    });
    return (() => undefined) as unknown as typeof BunTest;
  }
  if (gate.available) return bunTest;
  let announced = false;
  return ((name: string, fn: unknown, timeout?: number) => {
    if (announced) return undefined;
    announced = true;
    return bunTest(gate.message, () => {});
  }) as unknown as typeof BunTest;
}

export interface PostgresGateFor {
  /** Use this in place of the `test` import from `bun:test`. */
  readonly test: typeof BunTest;
  /** Whether a database was reachable (hooks should guard on this). */
  readonly available: boolean;
  /** Whether COGNATE_REQUIRE_POSTGRES is set. */
  readonly required: boolean;
}

/** Probe once for this suite and return the gated `test` plus the probe facts for hook guards. */
export async function postgresGateFor(
  suite: string,
  bunTest: typeof BunTest,
  url: string = postgresUrlFor(),
): Promise<PostgresGateFor> {
  const available = await probePostgres(url);
  const required = postgresRequired();
  const gate: PostgresGate = { available, required, message: postgresPreconditionMessage(suite, url) };
  return { test: postgresGate(bunTest, gate), available, required };
}
