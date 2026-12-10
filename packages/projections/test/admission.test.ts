// SLP admission at the fold: with enforcement required, the runner keeps the emit/establish distinction.
// A claim-standing event reaches only `record` (evidence), never `apply`; a refused event (legacy, or no
// authority context at all) reaches neither and is counted, while the checkpoint still advances past it.
import { afterEach, describe, expect, test } from "bun:test";
import { event } from "@godspeedai/cognate-events/conformance";
import type { DurableStore, StoredEvent } from "@godspeedai/cognate-events";
import { storeCases } from "../../../tests/support/stores.ts";
import { ProjectionRunner, type Projection, type Standing } from "../src/index.ts";

interface Recorder extends Projection {
  applied: string[];
  recorded: string[];
}

function recorder(name = "admission"): Recorder {
  const projection: Recorder = {
    name,
    version: "1",
    applied: [],
    recorded: [],
    apply(e: StoredEvent) {
      projection.applied.push(e.eventId);
      return [{ key: `row:${e.eventId}`, value: "applied" }];
    },
    record(e: StoredEvent) {
      projection.recorded.push(e.eventId);
      return [{ key: `evidence:${e.eventId}`, value: "recorded" }];
    },
  };
  return projection;
}

async function appendStandings(store: DurableStore, standings: (Standing | undefined)[]) {
  const version = await store.streamVersion("s1");
  await store.commit({
    appends: [
      {
        streamId: "s1",
        expectedVersion: version,
        events: standings.map((standing) => {
          const base = event("money.moved", { amount: 1 } as never);
          return standing === undefined ? base : { ...base, metadata: { standing } };
        }),
      },
    ],
  });
}

for (const storeCase of storeCases) {
  describe(`admission at the fold on ${storeCase.name}`, () => {
    const cleanups: (() => Promise<void>)[] = [];
    afterEach(async () => {
      for (const cleanup of cleanups.splice(0)) await cleanup();
    });
    const open = async () => {
      const handle = await storeCase.open();
      cleanups.push(handle.dispose);
      return handle;
    };

    test("claim goes to record only; legacy and missing standing reach neither and are counted", async () => {
      const { store } = await open();
      const projection = recorder();
      const runner = new ProjectionRunner(store, projection, { enforcement: "enforce" });
      await appendStandings(store, ["decision", "claim", "legacy", undefined, "enforcement"]);

      const result = await runner.catchUp();
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.applied).toBe(2);
      expect(result.recorded).toBe(1);
      expect(result.refused).toBe(2);
      expect(projection.applied).toHaveLength(2);
      expect(projection.recorded).toHaveLength(1);

      const rows = await store.listProjection("admission");
      expect(rows.filter((row) => row.key.startsWith("row:"))).toHaveLength(2);
      expect(rows.filter((row) => row.key.startsWith("evidence:"))).toHaveLength(1);

      expect(runner.refusedCount).toBe(2);
      expect(runner.firstRefusedPosition).toBe(3);
      expect(runner.lastRefusedPosition).toBe(4);
      // The fold advanced past the refused events: they stay in the log, unapplied, not a stall.
      expect(result.position).toBe(5);
    });

    test("a claim reaches a projection without record nowhere, and the checkpoint still advances", async () => {
      const { store } = await open();
      const projection = recorder("admission-norecord");
      delete (projection as { record?: unknown }).record;
      const runner = new ProjectionRunner(store, projection, { enforcement: "enforce" });
      await appendStandings(store, ["claim", "decision"]);

      const result = await runner.catchUp();
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.applied).toBe(1);
      expect(projection.applied).toHaveLength(1);
      expect(result.position).toBe(2);
    });

    test("without enforcement the runner is unchanged: claim still reaches apply with its standing", async () => {
      const { store } = await open();
      const projection = recorder("admission-off");
      const runner = new ProjectionRunner(store, projection);
      await appendStandings(store, ["claim", "legacy"]);

      const result = await runner.catchUp();
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.applied).toBe(2);
      expect(projection.recorded).toEqual([]);
      expect(runner.refusedCount).toBe(0);
    });

    test("a rebuild re-judges every event and recounts refusals from scratch", async () => {
      const { store } = await open();
      const projection = recorder("admission-rebuild");
      const runner = new ProjectionRunner(store, projection, { enforcement: "enforce" });
      await appendStandings(store, ["legacy", "claim"]);
      await runner.catchUp();
      expect(runner.refusedCount).toBe(1);

      projection.applied.length = 0;
      projection.recorded.length = 0;
      const result = await runner.rebuild();
      expect(result.status).toBe("ok");
      expect(runner.refusedCount).toBe(1);
      expect(runner.firstRefusedPosition).toBe(1);
      expect(projection.applied).toEqual([]);
      expect(projection.recorded).toHaveLength(1);
    });
  });
}
