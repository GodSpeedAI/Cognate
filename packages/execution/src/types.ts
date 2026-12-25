// Framework-owned execution-world contracts (spec §8.2, §28). No transport or library types may
// appear in this file: SSH, WSL, containers and the local machine are providers of these ports, not
// kinds of contract. Everything here is what an app-level tool is allowed to know.

/** A provider-declared world kind. Open by design — `local`, `ssh`, `memory`, later `wsl`, `container`. */
export type WorldKind = string;

/** One filesystem entry's identity. `version` is a provider-owned staleness token, opaque above here. */
export interface FileStat {
  readonly kind: "file" | "directory" | "other";
  readonly size: number;
  readonly version: string;
}

export interface DirEntry {
  readonly name: string;
  readonly kind: "file" | "directory" | "other";
  /** Bytes in a file, when the listing already knows. Without it a caller asks `stat`, once per entry. */
  readonly size?: number;
}

/**
 * The admitted operation a launch realises, so a containment showing binds to the exact invocation
 * and attempt under measurement rather than to the execution request the agent fills.
 */
export interface ExecutionInvocation {
  readonly id: string;
  readonly attempt: number;
}

/**
 * One process launch. `argv[0]` is the program; `cwd` is a provider-owned root (an OS path for the
 * local provider, a POSIX path for the SSH provider) and is only meaningful to the provider that
 * minted it.
 */
export interface ExecSpec {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  /** The caller-known invocation/attempt this execution realises. Bound into the showing when present. */
  readonly invocation?: ExecutionInvocation;
  /**
   * Mount the workspace read-only for this execution (the bubblewrap provider binds it with
   * `--ro-bind` instead of `--bind`). Absent or false is the provider's default profile, unchanged.
   */
  readonly readOnlyWorkspace?: boolean;
}

export interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
  /** The execution-bound containment showing, when the provider produced one. Absent is not eligible. */
  readonly showing?: ContainmentShowing;
}

/**
 * How a measured execution ended, in SEA-Forge's `ExecutionStatus` terms. A spawn that never
 * produced a process is kept apart from one that ran.
 */
export type ExecutionStatus = "completed" | "timed_out" | "cancelled" | "terminated" | "spawn_failed";

/**
 * The lifecycle mechanism that actually held, in SEA-Forge's `LifecycleContainment` terms.
 * `no_process` states a spawn that never succeeded and is never read as shown.
 */
export type LifecycleContainment = "pid_namespace" | "no_process";

/** The containment properties a showing must account for (requirement 8). */
export type ContainmentProperty = "isolation" | "filesystem" | "network" | "lifecycle";

/**
 * The outcome of reading one property for the exact execution. `unsupported` is a fact that could
 * not be read; `refuted` is a fact that was read and did not hold. Neither is ever read as shown.
 */
export type ContainmentResult = "shown" | "unsupported" | "refuted";

/** One kernel-backed reading of the exact execution. `value` is undefined when the kernel refused the read. */
export interface ContainmentReading {
  readonly source: string;
  readonly value: string | undefined;
}

/**
 * One required property, shown from kernel-backed reads of the exact execution. Launch
 * configuration, the provider's name and any process-tree report are separate inputs and never
 * appear here: `observed` holds only `/proc/<pid>/…` readings for the measured process.
 */
export interface ContainmentFact {
  readonly property: ContainmentProperty;
  readonly result: ContainmentResult;
  /** What the reading covers for this execution — the actual scope, not the requested posture. */
  readonly scope: string;
  readonly observed: readonly ContainmentReading[];
  /** Cases this reading does not verify, named rather than implied. */
  readonly unverified: readonly string[];
}

/** The identity of the exact execution a showing describes. */
export interface ExecutionIdentity {
  readonly id: string;
  readonly invocation: string | undefined;
  readonly attempt: number | undefined;
}

/**
 * An execution-bound containment showing, produced at the trusted launch boundary and bound to one
 * execution. It is authored by the runtime from kernel reads of that execution; it cannot be moved
 * to another execution, and a launch that produced none is not evidence-eligible.
 */
export interface ContainmentShowing {
  readonly id: string;
  readonly producer: { readonly kind: "trusted-launch-boundary"; readonly id: string };
  readonly world: { readonly id: string; readonly kind: WorldKind };
  readonly provider: { readonly name: string; readonly binarySha256: string };
  readonly profile: { readonly id: string };
  readonly execution: ExecutionIdentity;
  readonly status: ExecutionStatus;
  readonly lifecycle: LifecycleContainment;
  readonly facts: readonly ContainmentFact[];
  /** The scope this showing covers, aggregated from the facts' own scopes. */
  readonly scope: string;
  /** True only when the showing is bound and every required fact is shown. */
  readonly evidenceEligible: boolean;
}

export interface SendOptions {
  /**
   * Awaited by a provider that first has to wait (for a connection, a reconnect) once that wait is over,
   * last thing before the command or the write leaves. A rejection means nothing is sent, and the call
   * rejects with it. Permission given before the wait may no longer hold after it.
   */
  readonly beforeSend?: () => Promise<void>;
}

export interface ExecOptions extends SendOptions {
  /** Aborted when the invoking run is cancelled; a provider must terminate the process. */
  readonly signal?: AbortSignal;
}

/**
 * Filesystem operations a tool may need. `resolve` is the containment boundary: it must return the
 * canonical path for `path` under `root` and throw `PathEscapeError` for anything outside it.
 */
export interface FileSystemPort {
  resolve(root: string, path: string): string;
  stat(path: string): Promise<FileStat | undefined>;
  exists(path: string): Promise<boolean>;
  readText(path: string): Promise<string>;
  list(path: string): Promise<readonly DirEntry[]>;
  writeText(path: string, content: string, options?: SendOptions): Promise<void>;
  /**
   * Optional: the fully symlink-resolved path of `path`, or `undefined` when it does not exist (or is a dangling link).
   * Providers whose paths can traverse symlinks implement it so callers that must not follow links (`program.run`) can verify.
   */
  realPath?(path: string): Promise<string | undefined>;
  /** Staleness token for `path`, or `undefined` when it does not exist. */
  version(path: string): Promise<string | undefined>;
}

export interface ProcessPort {
  exec(spec: ExecSpec, options?: ExecOptions): Promise<ExecResult>;
}

/**
 * One live execution location. `metadata` is safe for durable state, projections and logs (host,
 * user, root label) — never credentials, keys, or tokens.
 */
export interface ExecutionWorldProvider {
  readonly worldId: string;
  readonly kind: WorldKind;
  readonly metadata: Readonly<Record<string, string>>;
  readonly fileSystem: FileSystemPort;
  readonly process: ProcessPort;
  /** Release every reversible resource this provider owns (connections, handles). Idempotent. */
  dispose(): Promise<void>;
}

/** A provider's identity without its ports — what `list()` and durable state may carry. */
export interface WorldDescriptor {
  readonly worldId: string;
  readonly kind: WorldKind;
  readonly metadata: Readonly<Record<string, string>>;
}

/** The world named by the caller is not registered, or its provider is gone. Fail closed, never fall back. */
export class WorldUnavailableError extends Error {
  override readonly name: string = "WorldUnavailableError";
  constructor(readonly worldId: string, reason: string) {
    super(reason);
  }
}

/** A path resolved outside its workspace root. Raised by the provider/contract boundary. */
export class PathEscapeError extends Error {
  override readonly name = "PathEscapeError";
  constructor(readonly attempted: string) {
    super(`path escapes the workspace root: ${attempted}`);
  }
}