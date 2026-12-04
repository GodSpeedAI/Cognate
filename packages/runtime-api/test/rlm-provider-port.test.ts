import { describe, expect, test } from "bun:test";
import { checkRlmCancelPort, type RlmCancelPort } from "@godspeedai/cognate-events/conformance";
import type { RlmProvider } from "../src/rlm.ts";

// The kit lives in `events`, which cannot import `runtime-api` (that would be a package cycle), so it declares the
// method it needs structurally. This test is what keeps that structural type aligned with the real port: if the port's
// `cancel` signature changes, this file stops compiling instead of the kit silently checking a stale shape.
type PortCancel = RlmCancelPort["cancel"];

describe("the provider-stop kit's structural port matches RlmProvider", () => {
  test("an RlmProvider's cancel is assignable to the kit's port", async () => {
    const stopped = new Set<string>();
    const cancel: RlmProvider["cancel"] = async (runId) => {
      stopped.add(runId);
    };
    const port: PortCancel = cancel;
    expect(typeof port).toBe("function");

    const findings = await checkRlmCancelPort(
      { cancel: port },
      {
        attemptStart: async (runId) => {
          if (stopped.has(runId)) return false; // a recorded stop keeps the run from starting
          stopped.add(runId);
          return true;
        },
      },
    );
    expect(findings).toEqual([]);
  });

  test("a provider that behaves does not fail the kit through the structural port", async () => {
    const stopped = new Set<string>();
    const provider: Pick<RlmProvider, "cancel"> = {
      async cancel(runId) {
        stopped.add(runId);
      },
    };
    const findings = await checkRlmCancelPort({ cancel: provider.cancel }, { attemptStart: async () => false });
    expect(findings).toEqual([]);
  });
});
