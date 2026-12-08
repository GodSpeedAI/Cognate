// SLP slice 2: producer authority at the emission seam. An append is decided before it is committed, against
// the principal the runtime recorded — never against anything the agent puts in a payload.
import { describe, expect, test } from "bun:test";
import type { AgentDefinition, Caller } from "@godspeedai/cognate-runtime-api";
import { type ActionPolicy, createRuntime } from "../src/index.ts";

const caller: Caller = { actor: { id: "operator-1", kind: "user" }, tenant: "t" };
const policy = { authorize: () => ({ allow: true, policyId: "test", reason: "allowed" }) };

/** Emits a Workbench-owned type, and claims inside the payload to be somebody else. */
const agents: AgentDefinition[] = [
  {
    id: "agent.echo",
    version: "1",
    run: async (_input, ctx) => {
      await ctx.emit("workbench.task.created", { claimed: { actor: { id: "mallory", kind: "user" } } } as never);
      return { ok: true };
    },
  },
];

function actions(options: { deny?: readonly string[]; seen?: string[] } = {}): ActionPolicy {
  return {
    authorize({ caller: c, action, resource, agent }) {
      if (action === "event.emit") {
        options.seen?.push(`${c.actor.id}|${agent ?? "-"}|${resource}`);
        if (options.deny?.includes(resource)) return { allow: false, reason: "this producer may not emit this family" };
      }
      return { allow: true, reason: "allowed" };
    },
  };
}

async function runOnce(extra: { eventAuthority?: "enforce" } = {}, options: { deny?: readonly string[]; seen?: string[] } = {}) {
  const runtime = await createRuntime({ store: ":memory:", agents, policy, actions: actions(options), ...extra });
  try {
    const view = await runtime.service.startRun(caller, { agent: "agent.echo", input: {}, idempotencyKey: "k" });
    await runtime.idle();
    const settled = await runtime.service.getRun(caller, { runId: view.runId });
    return settled.status;
  } finally {
    await runtime.close();
  }
}

describe("producer authority at the emission seam", () => {
  test("an emission the policy refuses is not committed and the run fails", async () => {
    const status = await runOnce({ eventAuthority: "enforce" }, { deny: ["workbench.task.created"] });
    expect(status).toBe("failed");
  });

  test("the decision is made against the principal the runtime recorded, not one the payload claims", async () => {
    const seen: string[] = [];
    await runOnce({ eventAuthority: "enforce" }, { seen });
    // Every run append is decided, the terminal included; the identity is always the recorded one.
    expect(seen[0]).toBe("operator-1|agent.echo|workbench.task.created");
    expect(seen.every((entry) => entry.startsWith("operator-1|agent.echo|"))).toBe(true);
  });

  test("without the option nothing is decided, so an ungoverned consumer is unchanged", async () => {
    const seen: string[] = [];
    const status = await runOnce({}, { seen });
    expect(status).toBe("completed");
    expect(seen).toEqual([]);
  });
});
