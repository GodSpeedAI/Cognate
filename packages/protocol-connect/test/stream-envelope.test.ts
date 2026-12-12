// SEA-Forge#153 (T16): resumable Connect RPC stream envelopes over the wire.
// Cursor := global store position (R2); envelope is wire-only (R1) — the TS RuntimeService
// keeps yielding StoredEvent. Terminal cursor validation happens once at stream open (R3).
import { describe, expect, test } from "bun:test";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { fromJson } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { RuntimeService as RuntimeServiceDesc, type StreamEventEnvelope } from "@godspeedai/cognate-proto";
import { connectTransport, devToken, devTokenAuthenticator, serveRuntime } from "@godspeedai/cognate-protocol-connect-bun";
import { alice } from "@godspeedai/cognate-runtime-api/conformance";
import { createRuntime } from "@godspeedai/cognate-runtime-bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRemoteRuntimeService } from "../src/index.ts";

const agents = [
  {
    id: "agent.echo",
    version: "1.0.0",
    async run(input: { readonly hi?: number } | null) {
      return { echo: input };
    },
  },
];
const policies = {
  policy: { authorize: () => ({ allow: true, policyId: "test", reason: "test" }) },
  actions: { authorize: () => ({ allow: true, reason: "test" }) },
};

async function setup(binary: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "cognate-envelope-"));
  const path = join(dir, "app.sqlite");
  const make = async () => {
    const runtime = await createRuntime({ store: path, agents, ...policies });
    const server = serveRuntime({ service: runtime.service, authenticate: devTokenAuthenticator, port: 0 });
    const transport = connectTransport(server.url, { useBinaryFormat: binary });
    return {
      runtime,
      server,
      service: createRemoteRuntimeService(transport, devToken),
      raw: createClient(RuntimeServiceDesc, transport),
    };
  };
  let current = await make();
  return {
    get cur() {
      return current;
    },
    async restart() {
      await current.server.stop();
      await current.runtime.close();
      current = await make();
    },
    async close() {
      await current.server.stop();
      await current.runtime.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const headers = () => ({ authorization: `Bearer ${devToken(alice)}` });

async function withTimeout<T>(work: Promise<T>, what: string, ms = 8000): Promise<T> {
  return Promise.race([
    work,
    Bun.sleep(ms).then(() => {
      throw new Error(`timed out after ${ms}ms: ${what}`);
    }),
  ]);
}

async function untilCompleted(service: { getRun: (c: typeof alice, r: { runId: string }) => Promise<{ status: string }> }, runId: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if ((await service.getRun(alice, { runId })).status === "completed") return;
    await Bun.sleep(10);
  }
  throw new Error(`run ${runId} did not complete`);
}

async function collectEnvelopes(stream: AsyncIterable<StreamEventEnvelope>): Promise<StreamEventEnvelope[]> {
  const out: StreamEventEnvelope[] = [];
  for await (const envelope of stream) out.push(envelope);
  return out;
}

function expectMonotonic(cursors: readonly bigint[]): void {
  for (let i = 1; i < cursors.length; i++) expect(cursors[i]!).toBeGreaterThan(cursors[i - 1]!);
}

for (const binary of [false, true]) {
  const transport = binary ? "binary" : "JSON";

  test(`envelope echoes request_id with monotonic sequence_cursor = position (${transport})`, async () => {
    const env = await setup(binary);
    try {
      const { service, raw } = env.cur;
      const { runId } = await service.startRun(alice, { agent: "agent.echo", input: { hi: 1 }, idempotencyKey: "shape-1" });
      await untilCompleted(service, runId);
      const envelopes = await collectEnvelopes(raw.streamEvents({ afterPosition: 0n, requestId: "req-shape", follow: false }, { headers: headers() }));
      expect(envelopes.length).toBeGreaterThan(0);
      for (const envelope of envelopes) {
        expect(envelope.requestId).toBe("req-shape");
        expect(envelope.sequenceCursor).toBe(envelope.event!.position);
      }
      expectMonotonic(envelopes.map((e) => e.sequenceCursor));
      const direct = await Array.fromAsync(env.cur.runtime.service.events(alice, {}));
      expect(envelopes.map((e) => e.event!.eventId)).toEqual(direct.map((e) => e.eventId));
    } finally {
      await env.close();
    }
  });

  test(`duplicate dispatch token over the wire dispatches once; duplicate stream open replays identically (${transport})`, async () => {
    const env = await setup(binary);
    try {
      const { service, raw } = env.cur;
      const input = fromJson(ValueSchema, { hi: 7 });
      const a = await raw.startRun({ agent: "agent.echo", input, idempotencyKey: "dup-token-1" }, { headers: headers() });
      const b = await raw.startRun({ agent: "agent.echo", input, idempotencyKey: "dup-token-1" }, { headers: headers() });
      expect(b.runId).toBe(a.runId);
      await untilCompleted(service, a.runId);
      const first = await collectEnvelopes(raw.streamEvents({ afterPosition: 0n, requestId: "tok-dup", follow: false }, { headers: headers() }));
      const second = await collectEnvelopes(raw.streamEvents({ afterPosition: 0n, requestId: "tok-dup", follow: false }, { headers: headers() }));
      expect(second.map((e) => e.event!.eventId)).toEqual(first.map((e) => e.event!.eventId));
      expect(first.filter((e) => e.event!.eventType === "run.started" && e.event!.runId === a.runId)).toHaveLength(1);
    } finally {
      await env.close();
    }
  });

  test(`resume from last cursor after disconnect yields the exact suffix (${transport})`, async () => {
    const env = await setup(binary);
    try {
      const { service, raw } = env.cur;
      for (const key of ["resume-1", "resume-2"]) {
        const { runId } = await service.startRun(alice, { agent: "agent.echo", input: { hi: 1 }, idempotencyKey: key });
        await untilCompleted(service, runId);
      }
      const all = await collectEnvelopes(raw.streamEvents({ afterPosition: 0n, follow: false }, { headers: headers() }));
      expect(all.length).toBeGreaterThan(2);
      // Disconnect mid-follow-stream, then resume from the last cursor actually seen.
      const stream = raw.streamEvents({ afterPosition: 0n, follow: true }, { headers: headers() });
      const iterator = stream[Symbol.asyncIterator]();
      const first = await withTimeout(iterator.next(), "first live envelope");
      expect(first.done).toBe(false);
      const cut = first.value!.sequenceCursor;
      await iterator.return?.().catch(() => {});
      const resumed = await collectEnvelopes(raw.streamEvents({ afterPosition: cut, follow: false }, { headers: headers() }));
      expect(resumed.map((e) => e.event!.eventId)).toEqual(all.filter((e) => e.sequenceCursor > cut).map((e) => e.event!.eventId));
      expectMonotonic(resumed.map((e) => e.sequenceCursor));
      expect(resumed[0]!.sequenceCursor).toBeGreaterThan(cut);
    } finally {
      await env.close();
    }
  });

  test(`unknown cursor yields exactly one terminal invalid_cursor error and closes (${transport})`, async () => {
    const env = await setup(binary);
    try {
      const { service, raw } = env.cur;
      const { runId } = await service.startRun(alice, { agent: "agent.echo", input: { hi: 1 }, idempotencyKey: "oob-1" });
      await untilCompleted(service, runId);
      const all = await collectEnvelopes(raw.streamEvents({ afterPosition: 0n, follow: false }, { headers: headers() }));
      const head = all.at(-1)!.sequenceCursor;

      // Beyond head, under follow: terminal at open, no hang, stream closes after the one error.
      const iterator = raw.streamEvents({ afterPosition: head + 999n, requestId: "req-oob", follow: true }, { headers: headers() })[Symbol.asyncIterator]();
      let error: unknown;
      try {
        await withTimeout(iterator.next(), "terminal cursor error");
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ConnectError);
      expect((error as ConnectError).code).toBe(Code.FailedPrecondition);
      expect((error as ConnectError).rawMessage || (error as ConnectError).message).toStartWith("invalid_cursor:");
      const after = await withTimeout(iterator.next(), "stream closed after terminal error");
      expect(after.done).toBe(true);

      // The TS remote service surfaces the typed code, also under follow without hanging.
      await expect(
        withTimeout(Array.fromAsync(service.events(alice, { afterPosition: Number(head) + 999, follow: true })), "remote terminal cursor error"),
      ).rejects.toMatchObject({ code: "invalid_cursor" });
      // Negative and non-integer cursors are malformed terminals at every layer.
      await expect(Array.fromAsync(service.events(alice, { afterPosition: -5 }))).rejects.toMatchObject({ code: "invalid_cursor" });
      await expect(Array.fromAsync(service.events(alice, { afterPosition: 1.5 }))).rejects.toMatchObject({ code: "invalid_cursor" });
      await expect(Array.fromAsync(env.cur.runtime.service.events(alice, { afterPosition: -1 }))).rejects.toMatchObject({ code: "invalid_cursor" });
      await expect(Array.fromAsync(env.cur.runtime.service.events(alice, { afterPosition: 2.5 }))).rejects.toMatchObject({ code: "invalid_cursor" });
      await expect(Array.fromAsync(env.cur.runtime.service.events(alice, { afterPosition: Number(head) + 999, follow: true }))).rejects.toMatchObject({ code: "invalid_cursor" });
    } finally {
      await env.close();
    }
  });

  test(`two concurrent follow streams stay disjoint-complete with monotonic cursors (${transport})`, async () => {
    const env = await setup(binary);
    try {
      const { service, raw } = env.cur;
      const collectRun = (correlationId: string, requestId: string, sink: StreamEventEnvelope[]) => {
        const controller = new AbortController();
        const reader = (async () => {
          try {
            for await (const envelope of raw.streamEvents({ afterPosition: 0n, correlationId, requestId, follow: true }, { headers: headers(), signal: controller.signal })) {
              sink.push(envelope);
              if (envelope.event!.eventType === "run.completed") controller.abort();
            }
          } catch {
            if (!controller.signal.aborted) throw new Error("stream failed before its run completed");
          }
        })();
        return { reader, controller };
      };
      const a: StreamEventEnvelope[] = [];
      const b: StreamEventEnvelope[] = [];
      const taskA = collectRun("conc-a", "req-conc-a", a);
      const taskB = collectRun("conc-b", "req-conc-b", b);
      await Bun.sleep(50);
      const runA = await service.startRun(alice, { agent: "agent.echo", input: { hi: 1 }, idempotencyKey: "conc-a-run", correlationId: "conc-a" });
      const runB = await service.startRun(alice, { agent: "agent.echo", input: { hi: 2 }, idempotencyKey: "conc-b-run", correlationId: "conc-b" });
      await withTimeout(Promise.all([taskA.reader, taskB.reader]), "concurrent streams complete");
      taskA.controller.abort();
      taskB.controller.abort();
      await untilCompleted(service, runA.runId);
      await untilCompleted(service, runB.runId);

      const onlyA = a.filter((e) => e.event!.runId === runA.runId);
      const onlyB = b.filter((e) => e.event!.runId === runB.runId);
      // Each stream's cursor sequence is monotonic and echoes its own request token throughout.
      expectMonotonic(a.map((e) => e.sequenceCursor));
      expectMonotonic(b.map((e) => e.sequenceCursor));
      expect(a.every((e) => e.requestId === "req-conc-a")).toBe(true);
      expect(b.every((e) => e.requestId === "req-conc-b")).toBe(true);
      expect(onlyA.map((e) => e.event!.eventType)).toContain("run.completed");
      expect(onlyB.map((e) => e.event!.eventType)).toContain("run.completed");
      const idsA = new Set(a.map((e) => e.event!.eventId));
      expect(b.some((e) => idsA.has(e.event!.eventId))).toBe(false);
      const all = await Array.fromAsync(service.events(alice, {}));
      const union = [...a, ...b].map((e) => e.event!.eventId).sort();
      expect(union).toEqual(all.filter((e) => e.runId === runA.runId || e.runId === runB.runId).map((e) => e.eventId).sort());
    } finally {
      await env.close();
    }
  });

  test(`restart over the same sqlite store resumes from the pre-restart cursor (${transport})`, async () => {
    const env = await setup(binary);
    try {
      const { service, raw } = env.cur;
      const { runId } = await service.startRun(alice, { agent: "agent.echo", input: { hi: 3 }, idempotencyKey: "restart-1" });
      await untilCompleted(service, runId);
      const all = await collectEnvelopes(raw.streamEvents({ afterPosition: 0n, follow: false }, { headers: headers() }));
      const cut = all[Math.floor(all.length / 2)]!.sequenceCursor;

      await env.restart();
      const { headPosition } = env.cur.runtime.store;
      expect(headPosition).toBeFunction();
      expect(await headPosition!()).toBe(Number(all.at(-1)!.sequenceCursor));

      const resumed = await collectEnvelopes(env.cur.raw.streamEvents({ afterPosition: cut, follow: false }, { headers: headers() }));
      expect(resumed.map((e) => e.event!.eventId)).toEqual(all.filter((e) => e.sequenceCursor > cut).map((e) => e.event!.eventId));
      expectMonotonic(resumed.map((e) => e.sequenceCursor));
    } finally {
      await env.close();
    }
  });
}
