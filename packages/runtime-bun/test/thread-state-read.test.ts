// Reading a thread's state costs the same however often it was written, and gives what a fold of everything gives.
import { expect, test } from "bun:test";
import type { DurableStore, Json } from "@godspeedai/cognate-events";
import { foldState } from "@godspeedai/cognate-runtime-api";
import { createMemoryStore } from "@godspeedai/cognate-store-memory";
import { readThreadState, threadStateStream } from "../src/fold.ts";

const stream = threadStateStream("t", "thread");
async function write(store: DurableStore, payload: Json): Promise<void> {
  await store.commit({
    appends: [{ streamId: stream, expectedVersion: await store.streamVersion(stream), events: [{ eventType: "state.changed", schemaVersion: 1, occurredAt: new Date().toISOString(), tenant: "t", correlationId: "thread", causationId: null, runId: null, scopeId: "root", payload }] }],
  });
}
function counting(inner: DurableStore): { store: DurableStore; read: () => number } {
  let read = 0;
  return { store: { ...inner, readStream: async (id, options) => { const events = await inner.readStream(id, options); read += events.length; return events; } }, read: () => read };
}
const whole = async (store: DurableStore) => foldState(await store.readStream(stream));

test("a state written as snapshots is read from the last one alone", async () => {
  const { store, read } = counting(createMemoryStore());
  for (let n = 0; n < 40; n++) await write(store, { snapshot: { n } });
  expect(await readThreadState(store, "t", "thread")).toMatchObject({ state: { n: 39 }, version: 40 });
  expect(read()).toBe(1);
});

test("patches after a snapshot, patches alone, an unusable event and an empty thread all give the whole fold", async () => {
  const add = (path: string, value: Json): Json => ({ patch: [{ op: "add", path, value }] });
  const cases: Json[][] = [
    [],
    [add("/a", 1), add("/b", 2)],
    [{ snapshot: { old: true } }, { snapshot: { a: 0 } }, ...Array.from({ length: 12 }, (_, i) => add(`/p${i}`, i))],
    [{ snapshot: { kept: true } }, null, { patch: [{ op: "remove", path: "/missing" }] }],
  ];
  for (const payloads of cases) {
    const store = createMemoryStore();
    for (const payload of payloads) await write(store, payload);
    expect(await readThreadState(store, "t", "thread")).toMatchObject({ state: await whole(store), version: payloads.length });
  }
});
