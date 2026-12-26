import { randomUUID } from "node:crypto";
import { expect, test } from "bun:test";
import { createRuntime } from "../src/index.ts";

const allow = { authorize: () => ({ allow: true }) } as never;

test("idle says what it still waits for", async () => {
  let finish = () => {};
  const working = new Promise<void>((resolve) => { finish = resolve; });
  const runtime = await createRuntime({ store: ":memory:", policy: allow, actions: allow, agents: [{ id: "slow", version: "1.0.0", run: async () => { await working; return {}; } }] });
  try {
    const { runId } = await runtime.service.startRun({ actor: { id: "u", kind: "user" }, tenant: "local" }, { agent: "slow", input: {}, idempotencyKey: randomUUID() });
    await expect(runtime.idle(100)).rejects.toThrow(`waiting for runs: ${runId}`);
    finish();
    await runtime.idle();
  } finally {
    finish();
    await runtime.close();
  }
});
