// A request whose time runs out while its caller is being authenticated leaves work behind that nobody waits for. When
// that work fails, the failure must stay with it: as an unhandled rejection it would end the server's process.
import { expect, test } from "bun:test";
import { ServiceError, type Caller, type RuntimeService } from "@godspeedai/cognate-runtime-api";
import { serveRuntime } from "../src/index.ts";

test("work that fails after its request has timed out is not an unhandled rejection", async () => {
  const alice: Caller = { actor: { id: "alice", kind: "user" }, tenant: "tenant-a" };
  const loose: unknown[] = [];
  const note = (reason: unknown) => void loose.push(reason);
  process.on("unhandledRejection", note);
  let invoked = 0;
  const service = {
    invoke: async () => {
      invoked += 1;
      await Bun.sleep(5);
      throw new ServiceError("failed_precondition", "no such file");
    },
  } as unknown as RuntimeService;
  const server = serveRuntime({ service, port: 0, authenticate: async () => { await Bun.sleep(80); return alice; } });
  try {
    const answer = await fetch(`${server.url}/cognate.v1.RuntimeService/Invoke`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tenant-a:alice", "connect-timeout-ms": "30" },
      body: JSON.stringify({ capability: "x", idempotencyKey: "k" }),
    });
    expect(((await answer.json()) as { code: string }).code).toBe("deadline_exceeded");
    await Bun.sleep(150);
    expect(invoked).toBe(1);
    expect(loose).toEqual([]);
  } finally {
    process.off("unhandledRejection", note);
    await server.stop();
  }
});
