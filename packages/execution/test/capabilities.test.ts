import { describe, expect, test } from "bun:test";
import { createCordisKernel } from "@godspeedai/cognate-kernel-cordis";
import { allowCapabilities, isUnavailable } from "@godspeedai/cognate-kernel-api";
import type { Component, InvocationContext } from "@godspeedai/cognate-kernel-api";
import { EXECUTION_CAPABILITY_IDS, createExecutionWorldRegistry, executionWorldsComponent, memoryExecutionWorld } from "../src/index.ts";
import type { ContainmentShowing, ExecResult, ExecSpec, ExecutionWorldProvider } from "../src/index.ts";

const ctx: InvocationContext = { actor: { id: "test", kind: "user" }, correlationId: "execution-test", tenant: "test" };

async function kernelWith(components: readonly Component[]) {
  const kernel = await createCordisKernel({ tenant: "test", principal: { id: "system", kind: "system" }, policy: allowCapabilities("execution-test", EXECUTION_CAPABILITY_IDS) });
  for (const component of components) await (await kernel.mount(component)).waitFor("ACTIVE", 5_000);
  return kernel;
}

async function invoke(kernel: Awaited<ReturnType<typeof kernelWith>>, capability: string, input: unknown) {
  const lease = kernel.resolve({ capability });
  if (isUnavailable(lease)) return { ok: false as const, reason: lease.reason };
  return lease.invoke(input, ctx);
}

describe("executionWorldsComponent", () => {
  test("publishes every filesystem/process capability and routes by worldId", async () => {
    const registry = createExecutionWorldRegistry([memoryExecutionWorld({ worldId: "world-a", files: { "/workspace/readme.md": "hello" } })]);
    const kernel = await kernelWith([executionWorldsComponent(registry)]);
    const read = await invoke(kernel, "filesystem.readText", { worldId: "world-a", path: "/workspace/readme.md" });
    expect(read.ok).toBe(true);
    expect(read.ok && (read.value as { content: string }).content).toBe("hello");
    expect(isUnavailable(kernel.resolve({ capability: "process.exec" }))).toBe(false);
  });

  test("process.exec forwards invocation and readOnlyWorkspace to the provider and surfaces its showing", async () => {
    const specs: ExecSpec[] = [];
    const showing: ContainmentShowing = {
      id: "showing-1",
      producer: { kind: "trusted-launch-boundary", id: "linux-bubblewrap" },
      world: { id: "world-a", kind: "linux-bubblewrap" },
      provider: { name: "linux-bubblewrap", binarySha256: "a".repeat(64) },
      profile: { id: "profile-1" },
      execution: { id: "exec-1", invocation: "verify-1", attempt: 2 },
      status: "completed",
      lifecycle: "pid_namespace",
      facts: [],
      scope: "fake",
      evidenceEligible: false,
    };
    const provider: ExecutionWorldProvider = {
      worldId: "world-a",
      kind: "linux-bubblewrap",
      metadata: {},
      fileSystem: {
        resolve: (_root, path) => path,
        stat: async () => undefined,
        exists: async () => false,
        readText: async () => "",
        list: async () => [],
        writeText: async () => {},
        version: async () => undefined,
      },
      process: {
        exec: async (spec): Promise<ExecResult> => {
          specs.push(spec);
          return { stdout: "out", stderr: "", exitCode: 0, timedOut: false, showing };
        },
      },
      dispose: async () => {},
    };
    const registry = createExecutionWorldRegistry([provider]);
    const kernel = await kernelWith([executionWorldsComponent(registry)]);
    const result = await invoke(kernel, "process.exec", {
      worldId: "world-a",
      argv: ["/usr/bin/true"],
      cwd: "/workspace",
      invocation: { id: "verify-1", attempt: 2 },
      readOnlyWorkspace: true,
    });
    expect(result.ok).toBe(true);
    expect(specs).toEqual([{ argv: ["/usr/bin/true"], cwd: "/workspace", invocation: { id: "verify-1", attempt: 2 }, readOnlyWorkspace: true }]);
    const value = result.ok ? (result.value as ExecResult) : undefined;
    expect(value?.showing).toEqual(showing);

    // Absent fields stay absent: a legacy call reaches the provider byte-identically (no keys added).
    const legacy = await invoke(kernel, "process.exec", { worldId: "world-a", argv: ["/usr/bin/true"], cwd: "/workspace" });
    expect(legacy.ok).toBe(true);
    expect(specs.at(-1)).toEqual({ argv: ["/usr/bin/true"], cwd: "/workspace" });
    expect(Object.keys(specs.at(-1)!)).toEqual(["argv", "cwd"]);
  });

  test("a malformed invocation is rejected before anything executes; absent stays absent", async () => {
    const specs: ExecSpec[] = [];
    const provider: ExecutionWorldProvider = {
      worldId: "world-a",
      kind: "linux-bubblewrap",
      metadata: {},
      fileSystem: {
        resolve: (_root, path) => path,
        stat: async () => undefined,
        exists: async () => false,
        readText: async () => "",
        list: async () => [],
        writeText: async () => {},
        version: async () => undefined,
      },
      process: {
        exec: async (spec): Promise<ExecResult> => {
          specs.push(spec);
          return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
        },
      },
      dispose: async () => {},
    };
    const kernel = await kernelWith([executionWorldsComponent(createExecutionWorldRegistry([provider]))]);
    for (const invocation of [
      { id: 123, attempt: "bad" },
      { id: "", attempt: 1 },
      { id: "verify-1", attempt: "2" },
      { id: "verify-1", attempt: Number.NaN },
      { id: "verify-1", attempt: Number.POSITIVE_INFINITY },
      { id: "verify-1" },
      { attempt: 1 },
      null,
      "verify-1",
    ]) {
      const result = await invoke(kernel, "process.exec", { worldId: "world-a", argv: ["/usr/bin/true"], cwd: "/workspace", invocation });
      expect(result.ok, JSON.stringify(invocation)).toBe(false);
      const failure = (result as { failure?: { error?: Error } }).failure;
      expect(failure?.error?.message).toMatch(/invocation/);
    }
    expect(specs).toEqual([]);
    // A valid invocation is still forwarded unchanged afterwards.
    const valid = await invoke(kernel, "process.exec", { worldId: "world-a", argv: ["/usr/bin/true"], cwd: "/workspace", invocation: { id: "verify-1", attempt: 2 } });
    expect(valid.ok).toBe(true);
    expect(specs).toEqual([{ argv: ["/usr/bin/true"], cwd: "/workspace", invocation: { id: "verify-1", attempt: 2 } }]);
  });

  test("an unknown worldId fails the invocation instead of executing elsewhere", async () => {
    const registry = createExecutionWorldRegistry([memoryExecutionWorld({ worldId: "world-a" })]);
    const kernel = await kernelWith([executionWorldsComponent(registry)]);
    const result = await invoke(kernel, "filesystem.readText", { worldId: "world-b", path: "/workspace/readme.md" });
    expect(result.ok).toBe(false);
    const failure = (result as { failure?: { kind: string; error?: Error } }).failure;
    expect(failure?.kind).toBe("failed");
    expect(failure?.error?.name).toBe("WorldUnavailableError");
  });

  test("removing a provider makes dependent resolution fail cleanly; restoring it reactivates", async () => {
    const registry = createExecutionWorldRegistry([memoryExecutionWorld({ worldId: "world-a" })]);
    const consumer: Component = {
      id: "consumer",
      requires: { fs: { capability: "filesystem.readText" } },
      provides: [{ id: "consumer.ping", version: "1.0.0" }],
      activate(fiber) {
        fiber.provide({ id: "consumer.ping", version: "1.0.0" }, () => ({ ok: true }));
      },
    };
    const kernel = await createCordisKernel({ tenant: "test", principal: { id: "system", kind: "system" }, policy: allowCapabilities("execution-test", EXECUTION_CAPABILITY_IDS) });
    // Mount the consumer alone: it must stay WAITING, not activate, with no execution provider.
    const consumerHandle = await kernel.mount(consumer);
    await Bun.sleep(20);
    expect(consumerHandle.state).toBe("WAITING");
    expect(consumerHandle.fiberId).toBeUndefined();
    expect(isUnavailable(kernel.resolve({ capability: "consumer.ping" }))).toBe(true);

    const providerHandle = await kernel.mount(executionWorldsComponent(registry));
    await providerHandle.waitFor("ACTIVE", 5_000);
    await Bun.sleep(20);
    expect(isUnavailable(kernel.resolve({ capability: "consumer.ping" }))).toBe(false);

    // Removing the provider withdraws the capability again — no silent local fallback.
    await providerHandle.dispose("provider removed");
    await Bun.sleep(20);
    expect(isUnavailable(kernel.resolve({ capability: "consumer.ping" }))).toBe(true);

    // Restoring it re-enables the behaviour without touching the consumer.
    const restored = await kernel.mount(executionWorldsComponent(registry));
    await restored.waitFor("ACTIVE", 5_000);
    await Bun.sleep(20);
    expect(isUnavailable(kernel.resolve({ capability: "consumer.ping" }))).toBe(false);
    await kernel.shutdown("test end");
  });
});