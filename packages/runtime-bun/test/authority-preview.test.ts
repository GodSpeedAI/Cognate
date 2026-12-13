import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssignmentView } from "@godspeedai/cognate-runtime-api";
import { assignmentBudgetRemaining, buildAuthorityRequest, type GovernedOperation, SeaForgeAuthority } from "../src/index.ts";

const WORLD = `world:demo@sha256:${"a".repeat(64)}`;
const alice = { tenant: "tenant-a", actor: { id: "alice", kind: "user" as const } };
const action: GovernedOperation = { kind: "action", action: "run.start", caller: alice, resource: "agent.echo" };
type Obj = Record<string, any>;

describe("SeaForgeAuthority.previewAuthority (#111)", () => {
  const sockets: string[] = [];
  const servers: { stop(close?: boolean): void }[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.stop(true);
    for (const p of sockets.splice(0)) rmSync(p, { force: true });
  });
  const fake = (answer: (request: Obj) => string | null) => {
    const path = join(tmpdir(), `cg-pv-${process.pid}-${sockets.length}-${Math.random().toString(36).slice(2, 8)}.sock`);
    sockets.push(path);
    const seen: Obj[] = [];
    servers.push(
      Bun.listen({
        unix: path,
        socket: {
          data(socket, chunk) {
            const request = JSON.parse(chunk.toString("utf8").split("\n")[0]!);
            seen.push(request);
            const reply = answer(request);
            if (reply === null) socket.end();
            else socket.write(`${reply}\n`);
          },
        },
      }),
    );
    return { path, seen };
  };
  const ok = (preview: Obj) => JSON.stringify({ ok: true, authority_preview: { authority_claim: false, committed: false, ...preview } });
  const envelope = () => buildAuthorityRequest(action, WORLD).envelope;

  test("sends authority_preview with the envelope and actor, and no request_id", async () => {
    const { path, seen } = fake(() => ok({ outcome: "would_allow", reasons: [] }));
    const env = envelope();
    const actor = { actor_id: "svc", role: "service" };
    await new SeaForgeAuthority({ socketPath: path, actor }).previewAuthority(env);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.verb).toBe("authority_preview");
    expect(seen[0]!.actor).toEqual(actor);
    expect(seen[0]!.envelope).toEqual(JSON.parse(JSON.stringify(env)));
    expect("request_id" in seen[0]!).toBe(false);
  });

  test("parses would_allow, would_deny and requires_approval with reasons", async () => {
    for (const [outcome, reasons] of [["would_allow", []], ["would_deny", ["policy_deny"]], ["requires_approval", ["approval_required", "high_risk"]]] as const) {
      const { path } = fake(() => ok({ outcome, reasons }));
      expect(await new SeaForgeAuthority({ socketPath: path }).previewAuthority(envelope())).toEqual({ outcome, reasons: [...reasons] });
    }
  });

  test("an older server's unknown-verb rejection is indeterminate with its code", async () => {
    const { path } = fake(() => JSON.stringify({ ok: false, error_class: "unknown_verb", error: "unknown verb authority_preview" }));
    expect(await new SeaForgeAuthority({ socketPath: path }).previewAuthority(envelope())).toEqual({ outcome: "indeterminate", reasons: ["unknown_verb"] });
  });

  test("transport failure and hang-up are indeterminate, never allow", async () => {
    const a = await new SeaForgeAuthority({ socketPath: join(tmpdir(), "cg-pv-none.sock"), timeoutMs: 200 }).previewAuthority(envelope());
    expect(a.outcome).toBe("indeterminate");
    expect(a.reasons).toEqual(["unreachable"]);
    const { path } = fake(() => null);
    expect((await new SeaForgeAuthority({ socketPath: path, timeoutMs: 200 }).previewAuthority(envelope())).outcome).toBe("indeterminate");
  });

  test("malformed responses are indeterminate", async () => {
    const bodies = [
      "not json",
      JSON.stringify([]),
      JSON.stringify({ ok: true }),
      JSON.stringify({ ok: true, authority_preview: "x" }),
      JSON.stringify({ ok: true, authority_preview: { outcome: "maybe", reasons: [], authority_claim: false, committed: false } }),
      JSON.stringify({ ok: true, authority_preview: { outcome: "would_allow", reasons: "nope", authority_claim: false, committed: false } }),
      JSON.stringify({ ok: true, authority_preview: { outcome: "would_allow", reasons: [1], authority_claim: false, committed: false } }),
      JSON.stringify({ ok: false, authority_preview: { outcome: "would_allow", reasons: [], authority_claim: false, committed: false } }),
    ];
    for (const body of bodies) {
      const { path } = fake(() => body);
      const result = await new SeaForgeAuthority({ socketPath: path }).previewAuthority(envelope());
      expect(result.outcome).toBe("indeterminate");
      expect(result.reasons.length).toBe(1);
    }
  });

  test("a response without authority_claim:false and committed:false is indeterminate even when it says would_allow", async () => {
    const variants: Obj[] = [{}, { authority_claim: true }, { committed: true }, { authority_claim: true, committed: true }, { authority_claim: "false", committed: false }];
    for (const v of variants) {
      const { path } = fake(() => JSON.stringify({ ok: true, authority_preview: { outcome: "would_allow", reasons: [], authority_claim: false, committed: false, ...v, ...(Object.keys(v).length === 0 ? { authority_claim: undefined, committed: undefined } : {}) } }));
      const result = await new SeaForgeAuthority({ socketPath: path }).previewAuthority(envelope());
      expect(result).toEqual({ outcome: "indeterminate", reasons: ["preview_disclaimer_missing"] });
    }
  });

  test("an unserializable or non-authority_request envelope is indeterminate before sending", async () => {
    const { path, seen } = fake(() => ok({ outcome: "would_allow", reasons: [] }));
    const authority = new SeaForgeAuthority({ socketPath: path });
    expect((await authority.previewAuthority({} as never)).outcome).toBe("indeterminate");
    expect((await authority.previewAuthority({ ...envelope(), envelope_kind: "other" } as never)).outcome).toBe("indeterminate");
    expect(seen).toHaveLength(0);
  });
});

describe("assignmentBudgetRemaining (#111)", () => {
  const view = (budget: Obj[], spend: Obj[], budgetExceeded?: Obj[]): AssignmentView => ({ runId: "r", assignment: { budget } as never, status: "started", spend: spend as never, acceptedSpend: spend as never, ...(budgetExceeded ? { budgetExceeded: budgetExceeded as never } : {}), events: [] });
  test("numeric limit minus numeric spend, with the budget's unit", () => {
    const v = view([{ currency: "money", limit: 100, unit: "usd" }], [{ currency: "money", spent: 30 }]);
    expect(assignmentBudgetRemaining(v, "money")).toEqual({ unit: "usd", amount: 70 });
  });
  test("unknown limit, unknown spend, absent currency or no view are null, never zero", () => {
    expect(assignmentBudgetRemaining(view([{ currency: "money", limit: "unknown", unit: "usd" }], [{ currency: "money", spent: 1 }]), "money")).toBeNull();
    expect(assignmentBudgetRemaining(view([{ currency: "money", limit: 10, unit: "usd" }], [{ currency: "money", spent: "unknown" }]), "money")).toBeNull();
    expect(assignmentBudgetRemaining(view([{ currency: "time", limit: 10, unit: "s" }], [{ currency: "time", spent: 1 }]), "money")).toBeNull();
    expect(assignmentBudgetRemaining(undefined, "money")).toBeNull();
  });
  test("an overrun is zero remaining, not negative", () => {
    const v = view([{ currency: "time", limit: 10, unit: "s" }], [{ currency: "time", spent: 15 }], [{ currency: "time", limit: 10, spent: 15 }]);
    expect(assignmentBudgetRemaining(v, "time")).toEqual({ unit: "s", amount: 0 });
  });
  test("a currency with a limit but no spend entry is unknown", () => {
    expect(assignmentBudgetRemaining(view([{ currency: "risk", limit: 5, unit: "pts" }], []), "risk")).toBeNull();
  });
});
