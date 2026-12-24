// Execution-bound containment showing. Implements the SLP G9 mechanism for exactly one backend
// (the Linux bubblewrap provider): the trusted launch boundary reads what the kernel records about
// the exact execution it launched and binds it to that execution.
//
// The showing carries SEA-Forge's minimum common semantics in four parts — how the execution ended
// (`ExecutionStatus`), what lifecycle mechanism held (`LifecycleContainment`, `no_process`
// included), each required property with its result and coverage, and which execution in which
// world from which provider. Launch configuration, the provider's name and any process-tree report
// are separate inputs, read on the provider side, and are never presented as the showing.
import { createHash, randomUUID } from "node:crypto";
import type {
  ContainmentFact,
  ContainmentReading,
  ContainmentResult,
  ContainmentShowing,
  ExecutionStatus,
  LifecycleContainment,
} from "./types.ts";

/** Reads kernel files for one execution. Injected so the showing's assembly is testable without a live sandbox. */
export interface KernelReader {
  read(path: string): Promise<string | undefined>;
  readLink(path: string): Promise<string | undefined>;
}

/** The effective launch profile a provider mints showings under. Its identity is stable across launches. */
export interface LaunchProfile {
  readonly executable: string;
  readonly binarySha256: string;
  readonly workspace: string;
  readonly runtimeRoots: readonly string[];
  readonly bunExecutable?: string;
  readonly readOnlyToolMounts?: readonly { readonly hostPath: string; readonly sandboxPath: string; readonly addToPath?: boolean }[];
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

/** What a showing binds to: one exact execution, the world and provider that produced it, under one profile. */
export interface ShowingBinding {
  readonly executionId: string;
  readonly invocation?: { readonly id: string; readonly attempt: number };
  readonly world: { readonly id: string; readonly kind: string };
  readonly providerName: string;
  readonly binarySha256: string;
  readonly profileId: string;
}

/** A stable identity for the effective launch profile, so a showing cannot be moved to another profile. */
export function launchProfileId(profile: LaunchProfile): string {
  const toolMounts = (profile.readOnlyToolMounts ?? [])
    .map((m) => ({ hostPath: m.hostPath, sandboxPath: m.sandboxPath, addToPath: Boolean(m.addToPath) }))
    .sort((a, b) => a.sandboxPath.localeCompare(b.sandboxPath) || a.hostPath.localeCompare(b.hostPath));
  const canonical = JSON.stringify({
    executable: profile.executable,
    binarySha256: profile.binarySha256,
    workspace: profile.workspace,
    runtimeRoots: [...profile.runtimeRoots].sort(),
    bunExecutable: profile.bunExecutable ?? null,
    ...(toolMounts.length > 0 ? { readOnlyToolMounts: toolMounts } : {}),
    timeoutMs: profile.timeoutMs,
    maxOutputBytes: profile.maxOutputBytes,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

const fieldLine = (text: string | undefined, key: string): string | undefined => {
  if (text === undefined) return undefined;
  const prefix = `${key}:`;
  const line = text.split("\n").find((candidate) => candidate.startsWith(prefix));
  return line?.slice(prefix.length).trim();
};

interface MountEntry {
  readonly mountPoint: string;
  readonly options: readonly string[];
  readonly fstype: string;
}

const parseMounts = (mountinfo: string): readonly MountEntry[] =>
  mountinfo
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [fields = "", tail = ""] = line.split(" - ");
      const head = fields.split(" ");
      const kind = tail.split(" ");
      return { mountPoint: head[4] ?? "", options: (head[5] ?? "").split(","), fstype: kind[0] ?? "" };
    });

const networkInterfaces = (netDev: string): readonly string[] =>
  netDev
    .split("\n")
    .map((line) => /^\s+([A-Za-z0-9_.-]+):/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined);

const reading = async (reader: KernelReader, path: string): Promise<ContainmentReading> => ({
  source: path,
  value: await reader.read(path),
});
const linkReading = async (reader: KernelReader, path: string): Promise<ContainmentReading> => ({
  source: path,
  value: await reader.readLink(path),
});
/** `unsupported` when any cited reading failed; otherwise `shown`/`refuted` from the predicate. */
const classify = (readings: readonly ContainmentReading[], holds: boolean): ContainmentResult =>
  readings.some((entry) => entry.value === undefined) ? "unsupported" : holds ? "shown" : "refuted";

/**
 * Reads the containment facts for exactly one execution from that process's kernel record. Every
 * reading cites `/proc/<pid>/…` for the measured process; nothing here is launch configuration, the
 * provider's name or a process-tree report. `pid` is undefined when the enclosed process could not
 * be located, which reads every fact as `unsupported` rather than as shown or refuted.
 */
export async function observeContainment(pid: number | undefined, reader: KernelReader): Promise<readonly ContainmentFact[]> {
  const base = pid === undefined ? "/proc/<unlocated>" : `/proc/${pid}`;
  const ns = (name: string) => linkReading(reader, `${base}/ns/${name}`);
  const selfNs = (name: string) => reader.readLink(`/proc/self/ns/${name}`);
  const differs = async (name: string): Promise<boolean> => {
    const [child, self] = await Promise.all([ns(name), selfNs(name)]);
    return child.value !== undefined && self !== undefined && child.value !== self;
  };

  const status = await reading(reader, `${base}/status`);
  const capEff = fieldLine(status.value, "CapEff");
  const nspid = fieldLine(status.value, "NSpid");
  const mountinfo = await reading(reader, `${base}/mountinfo`);
  const netDev = await reading(reader, `${base}/net/dev`);
  const [mntNs, userNs, pidNs, netNs] = await Promise.all([ns("mnt"), ns("user"), ns("pid"), ns("net")]);

  const mounts = mountinfo.value === undefined ? [] : parseMounts(mountinfo.value);
  const root = mounts.find((entry) => entry.mountPoint === "/");
  const workspace = mounts.find((entry) => entry.mountPoint === "/workspace");
  const hostHome = mounts.some((entry) => entry.mountPoint === "/home" || entry.mountPoint.startsWith("/home/"));
  const interfaces = netDev.value === undefined ? [] : networkInterfaces(netDev.value);
  const lastNspid = nspid?.split(/\s+/).filter(Boolean).at(-1);

  // The workspace access is read from the actual mount, never from the requested profile: a
  // read-only bind is shown as read-only, a read-write bind keeps the original scope, and a mount
  // that is neither (or ambiguously both) does not hold.
  const workspaceAccess =
    workspace !== undefined && workspace.options.includes("ro") && !workspace.options.includes("rw")
      ? "ro"
      : workspace !== undefined && workspace.options.includes("rw") && !workspace.options.includes("ro")
        ? "rw"
        : undefined;
  // A read-only bind's submount remount can skip a nested mount on EACCES, leaving it rw under
  // /workspace/: the ro claim then does not hold, however the top mount reads. The guard scopes to
  // the ro claim it protects — a read-write launch's fact never asserted anything about nested
  // mounts, and its behaviour stays exactly as before.
  const nestedWritable = mounts.some((entry) => entry.mountPoint.startsWith("/workspace/") && entry.options.includes("rw"));
  const readOnlyHolds = workspaceAccess === "ro" && !nestedWritable;
  const filesystemScope = readOnlyHolds
    ? "the workspace bind is read-only; no writes reach the host through the workspace; runtime roots are read-only; scratch is a private tmpfs"
    : "writes reach the host only through the workspace bind; runtime roots are read-only; scratch is a private tmpfs";

  const isolation = classify([mntNs, userNs, status], (await differs("mnt")) && (await differs("user")) && /^0+$/.test(capEff ?? ""));
  const filesystem = classify([mountinfo], root?.fstype === "tmpfs" && workspaceAccess !== undefined && !hostHome && !(workspaceAccess === "ro" && nestedWritable));
  const network = classify([netNs, netDev], (await differs("net")) && interfaces.length === 1 && interfaces[0] === "lo");
  const lifecycle = classify([pidNs, status], (await differs("pid")) && lastNspid === "1");

  return [
    {
      property: "isolation",
      result: isolation,
      scope: "the execution has its own mount and user namespaces and no effective capabilities",
      observed: [mntNs, userNs, status],
      unverified: [
        "a bind-mounted directory that pre-exists inside the workspace is still visible; the provider does not classify its contents",
      ],
    },
    {
      property: "filesystem",
      result: filesystem,
      scope: filesystemScope,
      observed: [mountinfo],
      unverified: [
        "no aggregate disk or inode quota",
        "a pre-existing hard link inside the workspace is already host data",
        "individual file modes are not enforced",
      ],
    },
    {
      property: "network",
      result: network,
      scope: "the execution has no host network namespace; only a private loopback interface is present",
      observed: [netNs, netDev],
      unverified: [
        "a socket inherited through a mounted path is not covered",
        "loopback reachability between co-isolated executions is not shown absent",
      ],
    },
    {
      property: "lifecycle",
      result: lifecycle,
      scope: "the execution is PID 1 in a private pid namespace and ends with the provider parent",
      observed: [pidNs, status],
      unverified: [
        "descendants a payload detaches are not individually enumerated; termination rests on the pid namespace and the provider parent, not a per-process check",
      ],
    },
  ];
}

/** A showing is evidence-eligible only when it is bound to a process and every required fact is shown. */
export function isEvidenceEligible(lifecycle: LifecycleContainment, facts: readonly ContainmentFact[]): boolean {
  return lifecycle !== "no_process" && facts.length > 0 && facts.every((fact) => fact.result === "shown");
}

export function showingScope(facts: readonly ContainmentFact[]): string {
  return facts.map((fact) => `${fact.property}: ${fact.scope}`).join("; ");
}

/** Assembles the showing for one execution from its binding and the facts read for it. */
export function assembleShowing(
  binding: ShowingBinding,
  status: ExecutionStatus,
  lifecycle: LifecycleContainment,
  facts: readonly ContainmentFact[],
): ContainmentShowing {
  return {
    id: randomUUID(),
    producer: { kind: "trusted-launch-boundary", id: binding.providerName },
    world: { id: binding.world.id, kind: binding.world.kind },
    provider: { name: binding.providerName, binarySha256: binding.binarySha256 },
    profile: { id: binding.profileId },
    execution: {
      id: binding.executionId,
      invocation: binding.invocation?.id,
      attempt: binding.invocation?.attempt,
    },
    status,
    lifecycle,
    facts,
    scope: showingScope(facts),
    evidenceEligible: isEvidenceEligible(lifecycle, facts),
  };
}

/**
 * The record of a launch that produced no process. It states the absence in `LifecycleContainment`'s
 * own terms, `no_process`, carries no facts and is never evidence-eligible.
 */
export function noProcessShowing(binding: ShowingBinding, status: "spawn_failed"): ContainmentShowing {
  return assembleShowing(binding, status, "no_process", []);
}
