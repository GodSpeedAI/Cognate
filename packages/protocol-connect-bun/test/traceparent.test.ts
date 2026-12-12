// SEA-Forge#142 (S2): serveRuntime extracts the traceparent header — valid form reaches the
// service's startRun (frozen trace-id), malformed form is ignored and never fails the request,
// absent header changes nothing. The remote client sends a request's traceparent as a header.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createRemoteRuntimeService } from "@godspeedai/cognate-protocol-connect";
import type { AgentDefinition, Caller } from "@godspeedai/cognate-runtime-api";
import { createRuntime, type Runtime } from "@godspeedai/cognate-runtime-bun";
import { connectTransport, devToken, devTokenAuthenticator, serveRuntime, traceparentFromHeaders, type RuntimeServer } from "../src/index.ts";

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`;
const alice: Caller = { actor: { id: "alice", kind: "user" }, tenant: "tenant-a" };

const agents: AgentDefinition[] = [{ id: "agent.echo", version: "1.0.0", run: async (input) => ({ echo: input }) }];

let runtime: Runtime;
let server: RuntimeServer;

beforeAll(async () => {
  runtime = await createRuntime({
    store: ":memory:",
    agents,
    policy: { authorize: () => ({ allow: true, policyId: "p", reason: "ok" }) },
    actions: { authorize: () => ({ allow: true, reason: "ok" }) },
  });
  server = serveRuntime({ service: runtime.service, authenticate: devTokenAuthenticator, port: 0 });
});
afterAll(async () => {
  await server.stop();
  await runtime.close();
});

const startedMetadata = async (runId: string) => {
  const events: Record<string, unknown>[] = [];
  for await (const e of runtime.service.events(alice, { runId })) events.push({ eventType: e.eventType, metadata: e.metadata });
  return events.find((e) => e.eventType === "run.started")?.metadata as Record<string, unknown> | undefined;
};

const startOverHttp = (key: string, traceparent?: string) =>
  fetch(`${server.url}/cognate.v1.RuntimeService/StartRun`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer tenant-a:alice",
      ...(traceparent !== undefined ? { traceparent } : {}),
    },
    body: JSON.stringify({ agent: "agent.echo", input: {}, idempotencyKey: key }),
  });

describe("traceparentFromHeaders", () => {
  test("valid header parses to traceparent + traceId", () => {
    expect(traceparentFromHeaders(new Headers({ traceparent: TRACEPARENT }))).toEqual({ traceparent: TRACEPARENT, traceId: TRACE_ID });
  });

  test("absent or malformed header yields undefined", () => {
    expect(traceparentFromHeaders(new Headers())).toBeUndefined();
    expect(traceparentFromHeaders(new Headers({ traceparent: "garbage" }))).toBeUndefined();
    expect(traceparentFromHeaders(new Headers({ traceparent: `${TRACEPARENT}-extra` }))).toBeUndefined();
  });
});

describe("serveRuntime traceparent extraction", () => {
  test("valid traceparent header freezes its trace-id on run.started", async () => {
    const response = await startOverHttp("tp-valid", TRACEPARENT);
    expect(response.status).toBe(200);
    const { runId } = (await response.json()) as { runId: string };
    expect((await startedMetadata(runId))?.traceId).toBe(TRACE_ID);
  });

  test("malformed traceparent header is ignored and the request still succeeds", async () => {
    const response = await startOverHttp("tp-malformed", "00-nothex-00f067aa0ba902b7-01");
    expect(response.status).toBe(200);
    const { runId } = (await response.json()) as { runId: string };
    expect(await startedMetadata(runId)).not.toHaveProperty("traceId");
  });

  test("absent traceparent header: run.started carries no traceId", async () => {
    const response = await startOverHttp("tp-absent");
    expect(response.status).toBe(200);
    const { runId } = (await response.json()) as { runId: string };
    expect(await startedMetadata(runId)).not.toHaveProperty("traceId");
  });

  test("remote client sends the startRun traceparent field as the header", async () => {
    const service = createRemoteRuntimeService(connectTransport(server.url), devToken);
    const run = await service.startRun(alice, { agent: "agent.echo", input: {}, idempotencyKey: "tp-remote", traceparent: TRACEPARENT });
    expect((await startedMetadata(run.runId))?.traceId).toBe(TRACE_ID);
    const bad = await service.startRun(alice, { agent: "agent.echo", input: {}, idempotencyKey: "tp-remote-bad", traceparent: "garbage" });
    expect(await startedMetadata(bad.runId)).not.toHaveProperty("traceId");
  });
});
