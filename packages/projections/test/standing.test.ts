// SLP (decision 13/14/19): the fold derives each event's standing once, from what the runtime recorded about the
// event's origin, and hands it to the projection. A projection that cannot tell a claim from a decision cannot
// refuse to establish state from it.
import { afterEach, describe, expect, test } from "bun:test";
import { event } from "@godspeedai/cognate-events/conformance";
import type { DurableStore, StoredEvent } from "@godspeedai/cognate-events";
import { storeCases } from "../../../tests/support/stores.ts";
import { ProjectionRunner, type Projection, type Standing } from "../src/index.ts";

/** Records the standing each event was folded under, and writes it to a row so the test reads it through the runner. */
function standingRecorder(): Projection & { seen: (Standing | undefined)[] } {
  const projection = {
    name: "standing",
    version: "1",
    seen: [] as (Standing | undefined)[],
    apply(e: StoredEvent, _state: { get(key: string): unknown }, standing?: Standing) {
      projection.seen.push(standing);
      return [{ key: `row:${e.eventId}`, value: (standing ?? "none") as string }];
    },
  };
  return projection;
}

async function append(store: DurableStore, stream: string, ...payloads: Record<string, unknown>[]) {
  const version = await store.streamVersion(stream);
  await store.commit({ appends: [{ streamId: stream, expectedVersion: version, events: payloads.map((p) => event("money.moved", p as never)) }] });
}

for (const storeCase of storeCases) {
  describe(`standing at the fold on ${storeCase.name}`, () => {
    const cleanups: (() => Promise<void>)[] = [];
    afterEach(async () => {
      for (const cleanup of cleanups.splice(0)) await cleanup();
    });
    const open = async () => {
      const handle = await storeCase.open();
      cleanups.push(handle.dispose);
      return handle;
    };

    test("a projection receives the standing the resolver derived for each event", async () => {
      const { store } = await open();
      const projection = standingRecorder();
      const runner = new ProjectionRunner(store, projection, { standing: () => "claim" });
      await append(store, "s1", { amount: 1 }, { amount: 2 });

      const result = await runner.catchUp();
      expect(result.status).toBe("ok");
      expect(projection.seen).toEqual(["claim", "claim"]);

      const rows = await store.listProjection("standing");
      expect(rows.map((row) => row.value)).toEqual(["claim", "claim"]);
    });

    test("a rebuild derives standing again for every replayed event", async () => {
      const { store } = await open();
      const projection = standingRecorder();
      const runner = new ProjectionRunner(store, projection, { standing: () => "claim" });
      await append(store, "s1", { amount: 1 }, { amount: 2 });
      await runner.catchUp();

      projection.seen.length = 0;
      expect((await runner.rebuild()).status).toBe("ok");
      // Replay is judged by the event's origin, never by the age of the record: the resolver runs again.
      expect(projection.seen).toEqual(["claim", "claim"]);
    });

    test("an ungoverned consumer's apply is called with two arguments, and a governed one with three", async () => {
      const { store } = await open();
      const arities: number[] = [];
      const projection: Projection = {
        name: "arity",
        version: "1",
        apply(e: StoredEvent, _state: { get(key: string): unknown }, ...rest: unknown[]) {
          arities.push(rest.length);
          return [{ key: `row:${e.eventId}`, value: 1 }];
        },
      };
      await append(store, "s1", { amount: 1 });

      await new ProjectionRunner(store, {
        ...projection,
        name: "arity-plain",
        version: "1",
      }).catchUp();
      expect(arities).toEqual([0]);

      arities.length = 0;
      await new ProjectionRunner(store, { ...projection, name: "arity-governed", version: "1" }, { standing: () => "claim" }).catchUp();
      expect(arities).toEqual([1]);
    });


    test("without a resolver the runtime's own record is the source: metadata.standing is the standing", async () => {
      const { store } = await open();
      const projection = standingRecorder();
      const runner = new ProjectionRunner(store, projection);
      // What the runtime writes when it decides the append; a caller cannot choose it (append refuses it).
      const version = await store.streamVersion("s2");
      await store.commit({
        appends: [{ streamId: "s2", expectedVersion: version, events: [
          { ...event("money.moved", { amount: 1 } as never), metadata: { standing: "claim" } },
          { ...event("money.moved", { amount: 2 } as never), metadata: { standing: "decision" } },
          // Pre-existing record: no field, so it must be applied exactly as before, with no standing.
          event("money.moved", { amount: 3 } as never),
        ] }],
      });

      expect((await runner.catchUp()).status).toBe("ok");
      expect(projection.seen).toEqual(["claim", "decision", undefined]);
    });

    test("a record written before the runtime recorded standing gets none, so it is applied as before", async () => {
      const { store } = await open();
      const projection = standingRecorder();
      const runner = new ProjectionRunner(store, projection);
      await append(store, "s1", { amount: 1 });

      expect((await runner.catchUp()).status).toBe("ok");
      expect(projection.seen).toEqual([undefined]);
    });
  });
}
