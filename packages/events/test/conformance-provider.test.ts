import { describe, expect, test } from "bun:test";
import { checkRlmCancelPort, type RlmCancelPort } from "../src/conformance.ts";

type Probe = RlmCancelPort & { attemptStart: (runId: string) => Promise<boolean> };

/** Meets the obligation: stops are recorded by run id, repeats collapse, and a stop before a start sticks. */
function conforming(): Probe {
  const stopped = new Set<string>();
  return {
    async cancel(runId) {
      stopped.add(runId);
    },
    async attemptStart(runId) {
      if (stopped.has(runId)) return false;
      stopped.add(runId);
      return true;
    },
  };
}

/** Starts a run it was told to stop: the violation stickiness exists to prevent. */
function notSticky(): Probe {
  return {
    async cancel() {
      /* records nothing */
    },
    async attemptStart() {
      return true;
    },
  };
}

/** Rejects the second stop, as a provider does when an already-terminal run is "cancelled" again. */
function notIdempotent(): Probe {
  const stopped = new Set<string>();
  return {
    async cancel(runId) {
      if (stopped.has(runId)) throw new Error("already cancelled");
      stopped.add(runId);
    },
    async attemptStart() {
      return false;
    },
  };
}

const expectations = async (port: Probe) =>
  (await checkRlmCancelPort(port, { attemptStart: port.attemptStart })).map((f) => f.expectation);

describe("the provider-stop kit has teeth", () => {
  test("a conforming provider reports nothing", async () => {
    expect(await expectations(conforming())).toEqual([]);
  });

  test("a provider that rejects a repeated stop is named for it", async () => {
    const found = await expectations(notIdempotent());
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("repeated stop");
  });

  test("a provider that starts a run it was told to stop is named for violating stickiness", async () => {
    const found = await expectations(notSticky());
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("sticky");
  });
});
