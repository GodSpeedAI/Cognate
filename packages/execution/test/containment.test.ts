import { describe, expect, test } from "bun:test";
import type { ContainmentFact, ContainmentProperty } from "../src/types.ts";
import {
  assembleShowing,
  launchProfileId,
  noProcessShowing,
  observeContainment,
  type KernelReader,
  type LaunchProfile,
  type ShowingBinding,
} from "../src/containment.ts";

/** A kernel reader backed by a fixed table; a missing path reads as undefined (the kernel refused). */
const readerFrom = (files: Readonly<Record<string, string | undefined>>): KernelReader => ({
  read: async (path) => files[path],
  readLink: async (path) => files[path],
});

const SELF = "self";
const CHILD = 42;
const nsLink = (scope: string, id: number) => `${scope}:[${id}]`;
const rootMount = "465 380 0:91 /newroot / rw,nosuid,nodev,relatime - tmpfs tmpfs rw,uid=1000,gid=1000";
const workspaceMount = "700 465 0:91 /opencode/ws /workspace rw,nosuid,nodev - tmpfs tmpfs rw";
const usrMount = "469 465 8:48 /usr /usr ro,nosuid,nodev,relatime - ext4 /dev/sdd rw";

/** The exact namespace/mount/capability facts a real `--unshare-all --cap-drop ALL` execution shows. */
const containedFiles = (): Record<string, string | undefined> => ({
  [`/proc/${CHILD}/ns/mnt`]: nsLink("mnt", 2),
  [`/proc/${CHILD}/ns/user`]: nsLink("user", 2),
  [`/proc/${CHILD}/ns/pid`]: nsLink("pid", 2),
  [`/proc/${CHILD}/ns/net`]: nsLink("net", 2),
  [`/proc/${SELF}/ns/mnt`]: nsLink("mnt", 1),
  [`/proc/${SELF}/ns/user`]: nsLink("user", 1),
  [`/proc/${SELF}/ns/pid`]: nsLink("pid", 1),
  [`/proc/${SELF}/ns/net`]: nsLink("net", 1),
  [`/proc/${CHILD}/status`]: "Name:\tbash\nNSpid:\t286944\t1\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\n",
  [`/proc/${CHILD}/net/dev`]: "Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n    lo:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0\n",
  [`/proc/${CHILD}/mountinfo`]: `${rootMount}\n${usrMount}\n${workspaceMount}\n`,
});

const binding = (executionId = "exec-1"): ShowingBinding => ({
  executionId,
  world: { id: "bwrap-test", kind: "linux-bubblewrap" },
  providerName: "linux-bubblewrap",
  binarySha256: "a".repeat(64),
  profileId: "profile-1",
});

const factOf = (facts: readonly ContainmentFact[], property: ContainmentProperty) =>
  facts.find((fact) => fact.property === property);

describe("execution-bound containment showing", () => {
  test("reads containment facts from the exact execution's kernel record, not from configuration", async () => {
    const facts = await observeContainment(CHILD, readerFrom(containedFiles()));
    expect(facts.map((fact) => fact.property)).toEqual(["isolation", "filesystem", "network", "lifecycle"]);
    for (const fact of facts) expect(fact.result).toBe("shown");
    // Every asserted fact cites a kernel path read for that pid — never a launch flag or provider name.
    for (const fact of facts) {
      expect(fact.observed.length).toBeGreaterThan(0);
      for (const reading of fact.observed) expect(reading.source).toMatch(new RegExp(`^/proc/${CHILD}/`));
    }
    expect(facts.every((fact) => fact.scope.length > 0)).toBe(true);
  });

  test("a read-only workspace mount is shown as read-only, never silently rw and never refuted for being ro", async () => {
    const files = containedFiles();
    files[`/proc/${CHILD}/mountinfo`] = `${rootMount}\n${usrMount}\n700 465 0:91 /opencode/ws /workspace ro,nosuid,nodev,relatime - tmpfs tmpfs rw\n`;
    const facts = await observeContainment(CHILD, readerFrom(files));
    const filesystem = factOf(facts, "filesystem");
    expect(filesystem?.result).toBe("shown");
    expect(filesystem?.scope).toContain("read-only");
    expect(filesystem?.scope).not.toContain("only writable");
    for (const fact of facts) expect(fact.result).toBe("shown");
    const showing = assembleShowing(binding("exec-ro"), "completed", "pid_namespace", facts);
    expect(showing.evidenceEligible).toBe(true);
  });

  test("a read-write workspace mount keeps the exact pre-existing filesystem scope", async () => {
    const facts = await observeContainment(CHILD, readerFrom(containedFiles()));
    expect(factOf(facts, "filesystem")?.result).toBe("shown");
    expect(factOf(facts, "filesystem")?.scope).toBe(
      "writes reach the host only through the workspace bind; runtime roots are read-only; scratch is a private tmpfs",
    );
  });

  test("a workspace mount that is neither rw nor ro, is missing, or exposes the host home is refuted", async () => {
    for (const mountinfo of [
      // Neither rw nor ro in the mount options.
      `${rootMount}\n700 465 0:91 /opencode/ws /workspace nosuid,nodev - tmpfs tmpfs rw\n`,
      // Both rw and ro: ambiguous access is not a readable fact.
      `${rootMount}\n700 465 0:91 /opencode/ws /workspace rw,ro,nosuid,nodev - tmpfs tmpfs rw\n`,
      // No /workspace mount at all.
      `${rootMount}\n${usrMount}\n`,
      // Read-only workspace, but the host home is also exposed.
      `${rootMount}\n700 465 0:91 /opencode/ws /workspace ro,nosuid,nodev - tmpfs tmpfs rw\n701 465 8:48 /home/me /home/me rw,nosuid,nodev - ext4 /dev/sdd rw\n`,
    ]) {
      const files = containedFiles();
      files[`/proc/${CHILD}/mountinfo`] = mountinfo;
      const facts = await observeContainment(CHILD, readerFrom(files));
      expect(factOf(facts, "filesystem")?.result).toBe("refuted");
      const showing = assembleShowing(binding("exec-other"), "completed", "pid_namespace", facts);
      expect(showing.evidenceEligible).toBe(false);
    }
  });

  test("a read-only workspace with a writable nested mount is refuted and never evidence-eligible (ro scope must not be reported)", async () => {
    const files = containedFiles();
    // bubblewrap's submount remount can skip a nested mount on EACCES, leaving it rw under /workspace/.
    files[`/proc/${CHILD}/mountinfo`] =
      `${rootMount}\n700 465 0:91 /opencode/ws /workspace ro,nosuid,nodev,relatime - tmpfs tmpfs rw\n` +
      `701 700 0:92 /ws/sub /workspace/sub rw,nosuid,nodev - ext4 /dev/sdd rw\n`;
    const facts = await observeContainment(CHILD, readerFrom(files));
    const filesystem = factOf(facts, "filesystem");
    expect(filesystem?.result).toBe("refuted");
    expect(filesystem?.scope).not.toContain("the workspace bind is read-only");
    const showing = assembleShowing(binding("exec-nested-rw"), "completed", "pid_namespace", facts);
    expect(showing.evidenceEligible).toBe(false);
  });

  test("a read-only workspace whose nested mounts are all read-only is shown as read-only", async () => {
    const files = containedFiles();
    files[`/proc/${CHILD}/mountinfo`] =
      `${rootMount}\n700 465 0:91 /opencode/ws /workspace ro,nosuid,nodev,relatime - tmpfs tmpfs rw\n` +
      `701 700 0:92 /ws/sub /workspace/sub ro,nosuid,nodev - ext4 /dev/sdd rw\n`;
    const facts = await observeContainment(CHILD, readerFrom(files));
    expect(factOf(facts, "filesystem")?.result).toBe("shown");
    expect(factOf(facts, "filesystem")?.scope).toContain("read-only");
    expect(assembleShowing(binding("exec-nested-ro"), "completed", "pid_namespace", facts).evidenceEligible).toBe(true);
  });

  test("a read-write workspace launch ignores nested mounts exactly as before (byte-identical default behaviour)", async () => {
    // Judgment call: the pre-existing fact semantics claim only that writes reach the host through
    // the workspace bind; nested mounts were never part of the rw predicate. Refuting rw launches
    // over nested mounts would change default 0.18.0 behaviour, so the nested-rw guard scopes to
    // the read-only claim it protects.
    const files = containedFiles();
    files[`/proc/${CHILD}/mountinfo`] =
      `${rootMount}\n700 465 0:91 /opencode/ws /workspace rw,nosuid,nodev - tmpfs tmpfs rw\n` +
      `701 700 0:92 /ws/sub /workspace/sub rw,nosuid,nodev - ext4 /dev/sdd rw\n`;
    const facts = await observeContainment(CHILD, readerFrom(files));
    expect(factOf(facts, "filesystem")?.result).toBe("shown");
    expect(factOf(facts, "filesystem")?.scope).toBe(
      "writes reach the host only through the workspace bind; runtime roots are read-only; scratch is a private tmpfs",
    );
  });

  test("a fact that cannot be read is an explicit unsupported state, never shown", async () => {
    const files = containedFiles();
    delete files[`/proc/${CHILD}/mountinfo`];
    const facts = await observeContainment(CHILD, readerFrom(files));
    expect(factOf(facts, "filesystem")?.result).toBe("unsupported");
    expect(factOf(facts, "isolation")?.result).toBe("shown");
  });

  test("a fact that is read but does not hold is refuted, never shown", async () => {
    const files = containedFiles();
    // The process stayed in the provider's own mount and user namespaces: containment did not hold.
    files[`/proc/${CHILD}/ns/mnt`] = nsLink("mnt", 1);
    files[`/proc/${CHILD}/ns/user`] = nsLink("user", 1);
    const facts = await observeContainment(CHILD, readerFrom(files));
    expect(factOf(facts, "isolation")?.result).toBe("refuted");
  });

  test("a showing is bound to its execution and only evidence-eligible when every fact is shown", async () => {
    const facts = await observeContainment(CHILD, readerFrom(containedFiles()));
    const showing = assembleShowing(binding(), "completed", "pid_namespace", facts);
    expect(showing.execution.id).toBe("exec-1");
    expect(showing.id).not.toBe("exec-1");
    expect(showing.provider.name).toBe("linux-bubblewrap");
    expect(showing.provider.binarySha256).toBe("a".repeat(64));
    expect(showing.lifecycle).toBe("pid_namespace");
    expect(showing.status).toBe("completed");
    expect(showing.evidenceEligible).toBe(true);

    const degraded = assembleShowing(binding("exec-2"), "completed", "pid_namespace", [
      { property: "isolation", result: "unsupported", scope: "unread", observed: [{ source: `/proc/${CHILD}/ns/mnt`, value: undefined }], unverified: ["not read"] },
    ]);
    expect(degraded.evidenceEligible).toBe(false);
  });

  test("a launch that produced no process is recorded as no_process and is not evidence-eligible", () => {
    const showing = noProcessShowing(binding("exec-3"), "spawn_failed");
    expect(showing.execution.id).toBe("exec-3");
    expect(showing.lifecycle).toBe("no_process");
    expect(showing.status).toBe("spawn_failed");
    expect(showing.facts).toEqual([]);
    expect(showing.evidenceEligible).toBe(false);
  });

  test("the profile identity is stable across launches while the execution identity is not", async () => {
    const profile: LaunchProfile = {
      executable: "/usr/bin/bwrap",
      binarySha256: "b".repeat(64),
      workspace: "/srv/cognate/workspace",
      runtimeRoots: ["/usr/bin", "/usr/lib"],
      timeoutMs: 30000,
      maxOutputBytes: 1048576,
    };
    const sameProfile: LaunchProfile = { ...profile, runtimeRoots: ["/usr/lib", "/usr/bin"] };
    expect(launchProfileId(profile)).toBe(launchProfileId(sameProfile));

    const facts = await observeContainment(CHILD, readerFrom(containedFiles()));
    const first = assembleShowing(binding("exec-a"), "completed", "pid_namespace", facts);
    const second = assembleShowing(binding("exec-b"), "completed", "pid_namespace", facts);
    expect(first.profile.id).toBe(second.profile.id);
    expect(first.execution.id).not.toBe(second.execution.id);
  });
});
