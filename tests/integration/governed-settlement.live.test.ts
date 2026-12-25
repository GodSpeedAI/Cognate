// Stage 8 end to end, live: a governed Cognate operation -> execution_trace delivered to RealityTrace (the
// released CLI) -> RealityTrace's own evidence -> GodSpeed evidence_packet -> SEA-Forge records it and settles.
//
// Needs a real sea-forge-server (SEA_FORGE_SERVER_BIN), the `domainforge` CLI, the pinned RealityTrace binary
// (`just setup-realitytrace`) and cargo. Without SEA_FORGE_SERVER_BIN the suite is reported as skipped, which is
// NOT a pass; `just sea-forge-live` fails instead of skipping.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Component } from "@godspeedai/cognate-kernel-api";
import { createSxrCliPort, evidencePacketEnvelope, governedTraceFor, ObservationDelivery, observationIntent, type SxrEvidenceRow } from "@godspeedai/cognate-realitytrace";
import type { AgentDefinition } from "@godspeedai/cognate-runtime-api";
import { createRuntime, SeaForgeAuthority, type GovernanceDecision, type Runtime, type PendingEvent } from "@godspeedai/cognate-runtime-bun";

// `sxr verify` really compiles and runs `cargo test`; the default 5s is not enough on a cold build.
setDefaultTimeout(240_000);

const BIN = process.env.SEA_FORGE_SERVER_BIN;
const SXR = process.env.SXR_BIN ?? join(import.meta.dir, "..", "..", ".tmp", "realitytrace", "bin", "realitytrace");
const CEP_REPO = process.env.CEP_REPO;

const SRC = '@namespace "t"\nentity "Tank" { key id: uuid }\n';
const POLICY = ['version: "0.1"', "rules:", ...["cognate_action", "cognate_capability", "evidence_mutation", "settlement_declaration"].flatMap((kind) => [`  - name: ${kind}`, "    verdict: allow", "    actor_role: service", `    operation_kind: ${kind}`]), ""].join("\n");

const alice = { tenant: "tenant-a", actor: { id: "alice", kind: "user" as const } };
const tool: Component = { id: "tool-provider", provides: [{ id: "tool.ping", version: "1.0.0" }], activate: (fiber) => fiber.provide({ id: "tool.ping", version: "1.0.0" }, () => ({ pong: true })) };
const pinger: AgentDefinition = { id: "agent.pinger", version: "1.0.0", async run(_i, ctx) { return { output: await ctx.invoke("tool.ping", {}) }; } };

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function cepErrors(profile: string, envelope: unknown): string[] {
  const script = "import json,sys; from cep.godspeed import validate_profile, verify_semantics; e=json.load(sys.stdin); p=sys.argv[1]; print(json.dumps(validate_profile(e,p)+verify_semantics(e,p)))";
  const out = Bun.spawnSync(["uv", "run", "--project", CEP_REPO!, "python", "-c", script, profile], { stdin: new TextEncoder().encode(JSON.stringify(envelope)) });
  expect(out.exitCode, out.stderr.toString()).toBe(0);
  return JSON.parse(out.stdout.toString());
}

describe.skipIf(!BIN)("governed operation -> RealityTrace -> evidence -> SEA-Forge settlement (live)", () => {
  let home = "";
  let socket = "";
  let server: ReturnType<typeof Bun.spawn> | undefined;
  let world = "";
  let meaning: Record<string, any> = {};
  let policyFile = "";
  let runtime: Runtime;
  let authority: SeaForgeAuthority;
  let delivery: ObservationDelivery;
  let port: ReturnType<typeof createSxrCliPort>;
  let workflow: Awaited<ReturnType<typeof port.prepare>>;
  const captured: { eventId: string; correlationId: string; occurredAt: string; metadata: Record<string, any> }[] = [];
  const sxrEnv = () => ({ ...process.env, XDG_DATA_HOME: join(home, "xdg-data"), XDG_STATE_HOME: join(home, "xdg-state") });
  const sxr = (args: string[]) => {
    const p = Bun.spawnSync([SXR, ...args], { cwd: join(home, "repo"), env: sxrEnv() });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };

  beforeAll(async () => {
    expect(existsSync(SXR), `RealityTrace binary not found at ${SXR}; run \`just setup-realitytrace\``).toBe(true);
    home = mkdtempSync(join(tmpdir(), "cg-settle-"));
    socket = join(tmpdir(), `cg-settle-${process.pid}-${Math.random().toString(36).slice(2, 8)}.sock`);
    const cell = join(home, "cell");
    mkdirSync(join(cell, "worlds"), { recursive: true });
    writeFileSync(join(cell, "worlds/demo.sea"), SRC);
    writeFileSync(join(cell, "sea-forge-policy.yaml"), POLICY);
    writeFileSync(join(cell, "server.yaml"), JSON.stringify({
      socket_path: socket, root: cell,
      identity: { bindings: [{ uid: process.getuid!(), actor_id: "cognate-service", roles: ["service"] }] },
      cep_authority: { enabled: true, policy: "sea-forge-policy.yaml", worlds: [{ name: "demo", base: "worlds", entry: "demo.sea", files: ["demo.sea"] }] },
    }));
    const cli = Bun.spawnSync(["domainforge", "envelope", "--emit", "cep", "--world-name", "demo", "demo.sea"], { cwd: join(cell, "worlds") });
    expect(cli.exitCode, cli.stderr.toString()).toBe(0);
    meaning = JSON.parse(cli.stdout.toString());
    world = meaning.scope.world_ref;
    policyFile = join(cell, "sea-forge-policy.yaml");
    server = Bun.spawn([BIN!], { env: { ...process.env, SEA_FORGE_ROOT: cell, SEA_FORGE_SOCKET: socket }, stdout: "ignore", stderr: "ignore" });
    for (let i = 0; i < 500 && !existsSync(socket); i++) await Bun.sleep(10);
    expect(existsSync(socket)).toBe(true);

    // RealityTrace's repository: a real cargo project with one passing test, so `sxr verify` can run a real verifier.
    const repo = join(home, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "Cargo.toml"), '[package]\nname = "toy-project"\nversion = "0.1.0"\nedition = "2021"\n\n[lib]\npath = "src/lib.rs"\n');
    writeFileSync(join(repo, "src/lib.rs"), "pub fn add(a: i32, b: i32) -> i32 { a + b }\n#[cfg(test)]\nmod tests { use super::*; #[test] fn it_adds() { assert_eq!(add(2, 2), 4); } }\n");
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
    Bun.spawnSync(["git", "add", "-A"], { cwd: repo });
    Bun.spawnSync(["git", "-c", "user.email=d@e.com", "-c", "user.name=D", "commit", "-qm", "init"], { cwd: repo });
    port = createSxrCliPort({ bin: SXR, repoDir: repo, env: { XDG_DATA_HOME: join(home, "xdg-data"), XDG_STATE_HOME: join(home, "xdg-state") } });
    workflow = await port.prepare({ title: "does the governed operation reach its declared state" });

    authority = new SeaForgeAuthority({ socketPath: socket, timeoutMs: 5_000 });
    runtime = await createRuntime({
      store: ":memory:",
      policy: { authorize: () => ({ allow: true, policyId: "p", reason: "ok" }) },
      actions: { authorize: () => ({ allow: true, reason: "ok" }) },
      agents: [pinger],
      components: [tool],
      governance: { mode: "sea-forge", worldRef: world, authority },
      outboxFor: (event: PendingEvent) => {
        if (event.eventType !== "run.invocation") return [];
        const trace = governedTraceFor(event as never);
        const capabilityId = typeof event.metadata?.capability === "string" ? event.metadata.capability : undefined;
        return [observationIntent(event, { classification: "reversible_effect", ...(capabilityId ? { capabilityId } : {}), ...(trace ? { trace: trace as never } : {}) })];
      },
    });
    runtime.store.onCommitted((events) => {
      for (const e of events) if (e.eventType === "run.invocation") captured.push({ eventId: e.eventId, correlationId: e.correlationId, occurredAt: e.occurredAt, metadata: (e.metadata ?? {}) as Record<string, any> });
    });
    delivery = new ObservationDelivery(runtime.store, { port, backoff: { baseMs: 20, maxMs: 200, maxAttempts: 5 } });
  });

  afterAll(async () => {
    await runtime?.close();
    server?.kill();
    rmSync(home, { recursive: true, force: true });
    rmSync(socket, { force: true });
  });

  /** One governed run; returns the captured invocation event and the delivered observation's RealityTrace id. */
  async function governedRun(key: string) {
    const before = captured.length;
    const run = await runtime.service.startRun(alice, { agent: pinger.id, input: {}, idempotencyKey: key });
    await runtime.idle();
    expect((await runtime.service.getRun(alice, { runId: run.runId })).status).toBe("completed");
    const event = captured[before]!;
    for (let i = 0; i < 50 && !(await delivery.isRecorded(event.eventId)); i++) {
      await delivery.drain();
      await Bun.sleep(20);
    }
    expect(await delivery.isRecorded(event.eventId)).toBe(true);
    const status = (await delivery.status(event.eventId))!;
    return { event, authorityRef: event.metadata.decision.authority as { operationId: string; decisionEnvelopeId: string; worldRef: string }, targetRef: status.targetRef! };
  }

  const sxrObservationOf = (targetRef: string): string => {
    const [ledgerId, ordinal] = [targetRef.slice(0, targetRef.lastIndexOf(":")), Number(targetRef.slice(targetRef.lastIndexOf(":") + 1))];
    const rows = JSON.parse(sxr(["ledger", "export", "--repo", workflow.repoId]).out) as { ledger_id: string; append_ordinal: number; payload: any }[];
    const row = rows.find((r) => r.ledger_id === ledgerId && r.append_ordinal === ordinal)!;
    return row.payload.observations[0].observation_id;
  };

  const packetFor = async (authorityRef: { operationId: string; decisionEnvelopeId: string }, pick: (row: SxrEvidenceRow) => boolean) => {
    const { question, rows } = await port.readEvidence();
    return evidencePacketEnvelope({ worldRef: world, authority: authorityRef, question, rows: rows.filter(pick) }) as Record<string, unknown>;
  };

  test("the run's recorded decision names the SEA-Forge decision, and the trace RealityTrace records is that decision's trace", async () => {
    const { event, authorityRef, targetRef } = await governedRun("settle-1");
    expect(authorityRef.worldRef).toBe(world);
    expect(authorityRef.decisionEnvelopeId).toBe(`env-authority_decision-${authorityRef.operationId}`);

    const trace = governedTraceFor(event as never)!;
    expect(trace.envelope_kind).toBe("execution_trace");
    expect((trace.lineage_refs as string[])[0]).toBe(authorityRef.decisionEnvelopeId);
    expect((trace.scope as any).world_ref).toBe(world);
    expect((trace.extensions as any)["godspeed.execution_trace"]).toMatchObject({ operation_id: authorityRef.operationId, outcome: "completed" });
    if (CEP_REPO) expect(cepErrors("execution_trace", trace)).toEqual([]);

    // RealityTrace holds exactly those bytes, content-addressed.
    const ledger = JSON.parse(sxr(["ledger", "export", "--repo", workflow.repoId]).out) as { ledger_id: string; append_ordinal: number; payload: any }[];
    const row = ledger.find((r) => `${r.ledger_id}:${r.append_ordinal}` === targetRef)!;
    expect(row.payload.extensions.cognate.observationId).toBe(`obs-${event.eventId}`);
    const stored = row.payload.representations?.[0]?.content_hash ?? JSON.stringify(row.payload.representations);
    expect(String(stored)).toContain(sha(JSON.stringify(trace)));
  });

  test("completion alone is not settlement: a trace's own evidence is `unknown`, and SEA-Forge answers unsettled", async () => {
    const { authorityRef, targetRef } = await governedRun("settle-2");
    const observationId = sxrObservationOf(targetRef);
    await port.deriveEvidence(observationId, "execution_trace");
    const packet = await packetFor(authorityRef, (r) => String(r.evidence.representation_ref).includes(observationId));
    expect((packet.evidence as any[])[0].direction).toBe("unknown");
    if (CEP_REPO) expect(cepErrors("evidence_packet", packet)).toEqual([]);

    const receipt = await authority.submitEvidence(packet);
    expect(receipt.ok, JSON.stringify(receipt)).toBe(true);
    const settled = await authority.settle(authorityRef.operationId, world);
    expect(settled.ok, JSON.stringify(settled)).toBe(true);
    if (settled.ok) {
      expect(settled.status).toBe("unsettled");
      expect(settled.final).toBe(false);
      expect(settled.envelope.envelope_kind).toBe("settlement_packet");
      if (CEP_REPO) expect(cepErrors("settlement_packet", settled.envelope)).toEqual([]);
    }
  });

  test("a real verifier's supporting evidence settles the operation, finally, and the settlement is SEA-Forge's", async () => {
    const { authorityRef } = await governedRun("settle-3");
    // RealityTrace runs a real verifier (cargo test in its repo) under a second run and derives evidence.
    const run2 = JSON.parse(sxr(["run", "begin", "--repo", workflow.repoId, "--snapshot", "snapshot:genesis", "--question", workflow.questionId, "--threshold", workflow.thresholdId, "--json"]).out).run_id;
    expect(sxr(["plan", "create", "--run", run2, "--verifier", "cargo-test", "--target", workflow.target, "--json"]).code).toBe(0);
    const verified = JSON.parse(sxr(["verify", "run", "--run", run2, "--json"]).out).observations[0];
    expect(verified.exit_code).toBe(0);
    expect(sxr(["evidence", "create", "--run", run2, "--observation", verified.observation_id, "--derive", "--json"]).code).toBe(0);

    const packet = await packetFor(authorityRef, (r) => String(r.evidence.representation_ref).includes(verified.observation_id));
    const item = (packet.evidence as any[])[0];
    expect(item).toMatchObject({ direction: "supports", reliability: "medium", source: "realitytrace" });
    if (CEP_REPO) expect(cepErrors("evidence_packet", packet)).toEqual([]);

    expect((await authority.submitEvidence(packet)).ok).toBe(true);
    const settled = await authority.settle(authorityRef.operationId, world);
    expect(settled.ok, JSON.stringify(settled)).toBe(true);
    if (!settled.ok) return;
    expect(settled.status).toBe("settled");
    expect(settled.final).toBe(true);
    if (CEP_REPO) expect(cepErrors("settlement_packet", settled.envelope)).toEqual([]);
    // Asking again returns the recorded settlement; it is not made twice.
    const again = await authority.settle(authorityRef.operationId, world);
    expect(again.ok && again.replayed && again.status === "settled").toBe(true);
    // RealityTrace's own settlement is a different fact and is never read as this one.
    expect(JSON.stringify(settled.envelope)).not.toContain("realitytrace-settlement");
  });

  test("a contradicting verifier result rejects the operation", async () => {
    const { authorityRef } = await governedRun("settle-4");
    // Break the test in RealityTrace's repo, then verify again under a new run.
    const lib = join(home, "repo", "src/lib.rs");
    const original = await Bun.file(lib).text();
    writeFileSync(lib, original.replace("assert_eq!(add(2, 2), 4)", "assert_eq!(add(2, 2), 5)"));
    try {
      const run3 = JSON.parse(sxr(["run", "begin", "--repo", workflow.repoId, "--snapshot", "snapshot:genesis", "--question", workflow.questionId, "--threshold", workflow.thresholdId, "--json"]).out).run_id;
      sxr(["plan", "create", "--run", run3, "--verifier", "cargo-test", "--target", workflow.target, "--json"]);
      const verified = JSON.parse(sxr(["verify", "run", "--run", run3, "--json"]).out).observations[0];
      expect(verified.exit_code).not.toBe(0);
      sxr(["evidence", "create", "--run", run3, "--observation", verified.observation_id, "--derive", "--json"]);
      const packet = await packetFor(authorityRef, (r) => String(r.evidence.representation_ref).includes(verified.observation_id));
      expect((packet.evidence as any[])[0].direction).toBe("contradicts");
      expect((await authority.submitEvidence(packet)).ok).toBe(true);
      const settled = await authority.settle(authorityRef.operationId, world);
      expect(settled.ok && settled.status === "rejected" && settled.final).toBe(true);
    } finally {
      writeFileSync(lib, original);
    }
  });

  test("the chain cannot be forged: wrong operation, wrong decision, other world, and no allow all fail closed", async () => {
    const { authorityRef } = await governedRun("settle-5");
    const good = await packetFor(authorityRef, () => true);
    const tamper = (mutate: (p: any) => void) => {
      const p = structuredClone(good) as any;
      mutate(p);
      return authority.submitEvidence(p);
    };
    expect((await tamper((p) => (p.extensions["godspeed.evidence_packet"].operation_id = "op-someone-else"))).ok).toBe(false);
    expect((await tamper((p) => (p.extensions["godspeed.evidence_packet"].authority_decision_ref = "env-authority_decision-op-other"))).ok).toBe(false);
    expect((await tamper((p) => (p.scope.world_ref = `world:demo@sha256:${"9".repeat(64)}`))).ok).toBe(false);
    expect((await tamper((p) => (p.lineage_refs = ["env-unrelated"]))).ok).toBe(false);
    // And settling an operation that was never allowed has nothing to stand on.
    const ghost = await authority.settle("op-never-allowed", world);
    expect(ghost.ok).toBe(false);
    // The genuine packet is still accepted afterwards: none of the above poisoned the record.
    const accepted = await authority.submitEvidence(good);
    expect(accepted.ok, JSON.stringify(accepted)).toBe(true);
  });

  // The five-stage work chain of CEP (godspeed.semantic_trace), over the records the real systems just made. Each system
  // keeps its own record; the chain only names it. CEP's own code seals and checks it.
  test.skipIf(!CEP_REPO)("one chain runs through all five systems, and once SEA-Forge denies the same work, CEP holds the chain to it", async () => {
    const cep = await import(join(CEP_REPO!, "contracts/typescript/src/index.ts"));
    const digest = (v: unknown): string => cep.identityDigest(v), T = (ms: number) => new Date(ms).toISOString();
    type Ref = { ref: string; held_by: string; record_digest?: string; authority_ref?: string; withheld?: string; rests_on?: string };
    type Said = readonly [state: "holds" | "broken" | "open", words: string, refs: Ref[]];
    const chain = (work: string, said: readonly Said[], authorities: object[], effects: object[]) => {
      let above: string = cep.workDigest(work);
      const stages = cep.STAGES.map(([stage, meaning_owner]: [string, string], i: number) => {
        const [state, words, refs] = said[i]!, body = { stage, meaning_owner, state, words, missing: [], refs: refs.map((r) => (r.rests_on === "evidence" ? { ...r, rests_on: above } : r)) };
        above = cep.stageDigest(above, body);
        return { ...body, digest: above };
      });
      const stop = stages.find((x: any) => x.state === "broken") ?? stages.find((x: any) => x.state === "open");
      return {
        envelope_id: `env-chain-${work}`, cep_version: "1.0.0", envelope_version: "1.0", envelope_kind: "semantic_trace", created_at: T(Date.now()), created_by: "cognate-live-test",
        scope: { evaluation_context: "governed operation", world_ref: world },
        boundary_record: { scope: "one governed operation", included_sections: ["questions", "provenance"], excluded_sections: [], known_omissions: ["the records themselves"], unknowns: [], redactions: [], compression_notes: [], out_of_scope_entities: [], limitations: [] },
        completeness_status: "partial", omission_status: "marked", conformance_status: "unknown", provenance_refs: ["prov-1"], lineage_refs: [],
        provenance: [{ provenance_id: "prov-1", source_system_refs: ["sea-forge", "realitytrace", "domainforge"], production_method: "worked out from their records", created_at: T(Date.now()) }],
        questions: [{ question_id: "q-chain", question_form: "Does this work hold from its goal to what was kept?" }],
        extensions: { "cep.profile": { profile_id: "godspeed.semantic_trace", profile_version: "1.0.0" }, "godspeed.work_chain": { work_ref: work, judged_at: T(Date.now()), state: stop?.state ?? "holds", ...(stop ? { stops_at: stop.stage } : {}), stages, authorities, effects } },
      };
    };

    const { event, authorityRef, targetRef } = await governedRun("chain-1");
    const run = JSON.parse(sxr(["run", "begin", "--repo", workflow.repoId, "--snapshot", "snapshot:genesis", "--question", workflow.questionId, "--threshold", workflow.thresholdId, "--json"]).out).run_id;
    sxr(["plan", "create", "--run", run, "--verifier", "cargo-test", "--target", workflow.target, "--json"]);
    const verified = JSON.parse(sxr(["verify", "run", "--run", run, "--json"]).out).observations[0];
    sxr(["evidence", "create", "--run", run, "--observation", verified.observation_id, "--derive", "--json"]);
    const packet = await packetFor(authorityRef, (row) => String(row.evidence.representation_ref).includes(verified.observation_id));
    expect((await authority.submitEvidence(packet)).ok).toBe(true);
    const settled = await authority.settle(authorityRef.operationId, world);
    if (!settled.ok || settled.status !== "settled") throw new Error(JSON.stringify(settled));

    const access = authorityRef.decisionEnvelopeId, done = { effect_ref: authorityRef.operationId, authority_ref: access, state: "committed", committed_at: T(Date.parse(event.occurredAt)) };
    const goal: Said = ["holds", "The operation is defined in this world.", [{ ref: String(meaning.envelope_id), held_by: "domainforge", record_digest: digest(meaning) }]];
    const rules: Said = ["holds", "The operation was put to the rules and allowed.", [{ ref: access, held_by: "sea-forge" }]];
    const seen: Said = ["holds", "The operation ran and its trace is on record.", [{ ref: targetRef, held_by: "realitytrace", record_digest: digest(governedTraceFor(event as never)) }]];
    const shown: Said = ["holds", "A verifier bears it out, and it was settled.", [{ ref: String(packet.envelope_id), held_by: "realitytrace", record_digest: digest(packet) }, { ref: String(settled.envelope.envelope_id), held_by: "sea-forge", record_digest: digest(settled.envelope) }]];
    const whole = chain(authorityRef.operationId, [goal, rules, seen, shown, ["holds", "The run was kept, on exactly this evidence.", [{ ref: event.eventId, held_by: "cognate", rests_on: "evidence" }]]], [{ authority_ref: access, held_by: "sea-forge", state: "in_force" }], [done]);
    expect(whole.extensions["godspeed.work_chain"].state).toBe("holds");
    expect(cepErrors("semantic_trace", whole)).toEqual([]);

    // The policy no longer allows it. SEA-Forge has no "revoked" mark on an earlier decision: what it says is a denial of the same
    // work from now on. The chain takes the end of the authority from that denial, and only a real one counts here.
    const allowed = await Bun.file(policyFile).text(), before = captured.length, said: GovernanceDecision[] = [], decide = authority.decide.bind(authority);
    authority.decide = async (...asked) => { const d = await decide(...asked); said.push(d); return d; };
    writeFileSync(policyFile, allowed.replaceAll("verdict: allow", "verdict: deny"));
    const ended = T(Date.now());
    try {
      const late = await runtime.service.startRun(alice, { agent: pinger.id, input: {}, idempotencyKey: "chain-late" }).then((r) => r.runId, () => undefined);
      await runtime.idle();
      const denial = said.at(-1)!;
      expect(said.map((d) => d.disposition), JSON.stringify(said)).toEqual(["deny"]);
      expect(denial.authority!.worldRef).toBe(world); expect(denial.authority!.operationId).not.toBe(authorityRef.operationId);
      expect(denial.authority!.decisionEnvelopeId).toBe(`env-authority_decision-${denial.authority!.operationId}`);
      if (late) expect((await runtime.service.getRun(alice, { runId: late })).status).toBe("failed");
      // Nothing took place: there is no completed call on record.
      expect(captured.slice(before).filter((e) => (governedTraceFor(e as never)?.extensions as any)?.["godspeed.execution_trace"]?.outcome === "completed")).toEqual([]);
      const over = [{ authority_ref: access, held_by: "sea-forge", state: "revoked", ended_at: ended }], none: Said = ["open", "Nothing on record shows that it holds.", []];
      const hidden: Ref = { ref: targetRef, held_by: "realitytrace", authority_ref: access, withheld: "authority_revoked" };
      const after = (record: Ref, state: string) => cepErrors("semantic_trace", chain(authorityRef.operationId, [goal, rules, ["open", "What was recorded can no longer be looked at.", [record]], none, ["open", "Nothing has been kept.", []]], over, [done, { effect_ref: denial.authority!.operationId, authority_ref: access, state }]));
      expect(after(hidden, "void")).toEqual([]);
      expect(after(hidden, "pending").join()).toContain("still pending under ended authority");
      expect(after({ ref: targetRef, held_by: "realitytrace", authority_ref: access }, "void").join()).toContain("still visible under ended authority");
    } finally { writeFileSync(policyFile, allowed); authority.decide = decide; }
  });
});
