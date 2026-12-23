// A view whose first read fails must not stay empty: nothing else would ask again.
import { expect, test } from "bun:test";
import { createClient } from "@godspeedai/cognate-client";
import { createRuntime } from "@godspeedai/cognate-runtime-bun";
import { createMemoryStore } from "@godspeedai/cognate-store-memory";
import { type RuntimeService, ServiceError } from "@godspeedai/cognate-runtime-api";
import { alice } from "@godspeedai/cognate-runtime-api/conformance";

/** A client whose first reads fail as given, before the real service answers. */
async function failing(failures: readonly Error[]) {
  const runtime = await createRuntime({
    store: { store: createMemoryStore() },
    policy: { authorize: () => ({ allow: true, policyId: "p", reason: "ok" }) },
    actions: { authorize: () => ({ allow: true, reason: "ok" }) },
    agents: [],
    projections: [{ projection: { name: "items", version: "1", apply: () => [] }, public: true }],
  });
  let reads = 0;
  const service = new Proxy(runtime.service, {
    get(target, key, receiver) {
      if (key !== "readProjection") return Reflect.get(target, key, receiver);
      return (...args: Parameters<RuntimeService["readProjection"]>) => {
        const failure = failures[reads++];
        return failure ? Promise.reject(failure) : target.readProjection(...args);
      };
    },
  });
  const client = createClient({ service, caller: alice });
  return { view: client.projection("items"), reads: () => reads, done: async () => { await client.close(); await runtime.close(); } };
}

test("a first read that fails is tried again until it is answered", async () => {
  const { view, reads, done } = await failing([new Error("network changed"), new ServiceError("unavailable", "restarting")]);
  for (let i = 0; i < 200 && view.get() === undefined; i++) await Bun.sleep(10);
  expect(view.get()).toEqual([]);
  expect(reads()).toBe(3);
  await done();
});

test("a refused read is not repeated", async () => {
  const { view, reads, done } = await failing([new ServiceError("permission_denied", "no")]);
  await Bun.sleep(500);
  expect([view.get(), reads()]).toEqual([undefined, 1]);
  await done();
});
