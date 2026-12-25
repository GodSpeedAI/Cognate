// SEA-Forge answers `server_busy` (with `no_side_effect: true`) when its request admission is full. That is
// backpressure, not a decision: the client retries it inside its timeout and never turns it into a denial
// while time remains. Any other answer, and a busy answer without the no-side-effect promise, is not retried.
import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SeaForgeAuthority, exchange, isServerBusy } from "../src/sea-forge-authority.ts";

type Obj = Record<string, unknown>;
const BUSY = JSON.stringify({ error: "server request-work admission is full; retry after an admitted request settles", error_class: "server_busy", no_side_effect: true });

describe("SEA-Forge server_busy backpressure", () => {
  const sockets: string[] = [];
  const servers: { stop(close?: boolean): void }[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.stop(true);
    for (const p of sockets.splice(0)) rmSync(p, { force: true });
  });
  const fake = (answer: (n: number) => string) => {
    const path = join(tmpdir(), `cg-sf-busy-${process.pid}-${sockets.length}-${Math.random().toString(36).slice(2, 8)}.sock`);
    sockets.push(path);
    const seen: Obj[] = [];
    servers.push(Bun.listen({
      unix: path,
      socket: {
        data(socket, chunk) {
          seen.push(JSON.parse(chunk.toString("utf8").split("\n")[0]!));
          socket.write(`${answer(seen.length)}\n`);
        },
      },
    }));
    return { path, seen };
  };

  test("isServerBusy requires both the class and the no-side-effect promise", () => {
    expect(isServerBusy(JSON.parse(BUSY))).toBe(true);
    expect(isServerBusy({ error_class: "server_busy" })).toBe(false);
    expect(isServerBusy({ error_class: "server_busy", no_side_effect: "true" })).toBe(false);
    expect(isServerBusy({ error_class: "policy_denied", no_side_effect: true })).toBe(false);
    expect(isServerBusy(null)).toBe(false);
  });

  test("time in which this process was blocked does not count as SEA-Forge being silent", async () => {
    const sf = fake(() => JSON.stringify({ ok: true }));
    const answer = exchange(sf.path, { verb: "authority_approvals" }, 200, 1 << 16);
    Bun.sleepSync(400);
    expect(await answer).toEqual({ ok: true });
    // Real silence still ends at the limit.
    const path = join(tmpdir(), `cg-sf-silent-${process.pid}.sock`);
    sockets.push(path);
    servers.push(Bun.listen({ unix: path, socket: { data() {} } }));
    await expect(exchange(path, { verb: "authority_approvals" }, 200, 1 << 16)).rejects.toThrow("no response within");
  });

  test("busy answers are retried and the eventual answer is returned", async () => {
    const sf = fake((n) => (n <= 2 ? BUSY : JSON.stringify({ ok: true, answer: n })));
    const response = await exchange(sf.path, { verb: "authority_approvals" }, 5_000, 1 << 16);
    expect(response).toEqual({ ok: true, answer: 3 });
    expect(sf.seen.length).toBe(3);
    // The same request is sent each time (it had no side effect, so resending is the retry).
    expect(new Set(sf.seen.map((r) => JSON.stringify(r))).size).toBe(1);
  });

  test("a server that is not listening yet is tried again; one that never comes is named at the limit", async () => {
    const path = join(tmpdir(), `cg-sf-late-${process.pid}.sock`);
    sockets.push(path);
    const answer = exchange(path, { verb: "authority_approvals" }, 5_000, 1 << 16);
    await Bun.sleep(150);
    let seen = 0;
    servers.push(Bun.listen({ unix: path, socket: { data(socket) { seen++; socket.write('{"ok":true}\n'); } } }));
    expect(await answer).toEqual({ ok: true });
    expect(seen).toBe(1);
    await expect(exchange(join(tmpdir(), "cg-sf-never.sock"), {}, 200, 1 << 16)).rejects.toThrow(/connect/i);
  });

  test("a list a person waits for says at once that the server is not there", async () => {
    const authority = new SeaForgeAuthority({ socketPath: join(tmpdir(), "cg-sf-never.sock"), timeoutMs: 5_000 });
    const started = performance.now();
    expect(await authority.listApprovals()).toMatchObject({ ok: false, errorClass: "unreachable" });
    expect(await authority.listTransitions()).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("a connection that closes without an answer is not retried: the request may have been taken", async () => {
    const path = join(tmpdir(), `cg-sf-drop-${process.pid}.sock`);
    sockets.push(path);
    let seen = 0;
    servers.push(Bun.listen({ unix: path, socket: { data(socket) { seen++; socket.end(); } } }));
    await expect(exchange(path, {}, 2_000, 1 << 16)).rejects.toThrow("closed before a response");
    expect(seen).toBe(1);
  });

  test("a busy answer without the no-side-effect promise is returned as-is, not retried", async () => {
    const sf = fake(() => JSON.stringify({ error: "busy", error_class: "server_busy" }));
    const response = await exchange(sf.path, { verb: "authority_approvals" }, 5_000, 1 << 16);
    expect(response).toEqual({ error: "busy", error_class: "server_busy" });
    expect(sf.seen.length).toBe(1);
  });

  test("other refusals are never retried", async () => {
    const sf = fake(() => JSON.stringify({ error: "denied", error_class: "policy_denied", no_side_effect: true }));
    await exchange(sf.path, { verb: "authority_approvals" }, 5_000, 1 << 16);
    expect(sf.seen.length).toBe(1);
  });

  test("a server that stays busy gets the last busy answer back within the timeout budget", async () => {
    const sf = fake(() => BUSY);
    const started = Date.now();
    const response = await exchange(sf.path, { verb: "authority_approvals" }, 400, 1 << 16);
    const elapsed = Date.now() - started;
    expect(isServerBusy(response)).toBe(true);
    expect(sf.seen.length).toBeGreaterThan(1);
    expect(elapsed).toBeLessThan(400 + 150);
  });
});

test("a request larger than the socket's buffer arrives whole, and an answer split inside a character is read whole", async () => {
  const { exchange } = await import("../src/index.ts");
  const path = `${process.env.TMPDIR ?? "/tmp"}/cg-large-${process.pid}.sock`;
  const server = Bun.listen<{ size: number }>({
    unix: path,
    socket: {
      open(socket) { socket.data = { size: 0 }; },
      async data(socket, chunk) {
        socket.data.size += chunk.length;
        if (chunk.at(-1) !== 10) return;
        const answer = Buffer.from(`${JSON.stringify({ size: socket.data.size, word: "é" })}\n`), middle = answer.indexOf(0xc3) + 1;
        socket.write(answer.subarray(0, middle));
        await Bun.sleep(20);
        socket.write(answer.subarray(middle));
      },
    },
  });
  try {
    const request = { content: "é".repeat(500_000) };
    expect(await exchange(path, request, 5_000, 10_000)).toEqual({ size: Buffer.byteLength(JSON.stringify(request)) + 1, word: "é" });
  } finally { server.stop(true); }
});
