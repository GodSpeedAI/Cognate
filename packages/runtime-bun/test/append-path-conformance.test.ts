// SLP append-path conformance (design constraint 2, "every path"): no append path outside the emission
// seam in `append` may take its event type from a caller-supplied value, and no handler or projection may
// be added outside the two registration lines. The runtime-owned paths (run start/cancel, state updates,
// observations, assignment and RLM control events, continuations, artifacts, the erasure tombstone) fix
// their types in runtime code. This scan fails on any dynamic `eventType` site that is not inventoried
// here with its justification, so a new bypass path is caught structurally, not by a static inventory
// that happens to pass today. The store handle itself remains the host trust boundary (design table).
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createRuntime } from "../src/index.ts";

const packagesRoot = join(import.meta.dir, "..", "..");
const policy = { authorize: () => ({ allow: true, policyId: "test", reason: "allowed" }) };
const actions = { authorize: () => ({ allow: true, reason: "allowed" }) };

type Site = { readonly file: string; readonly key: string };

/**
 * Every dynamic `eventType` value in one source text: template literals, identifier/dotted expressions,
 * and shorthand properties. String literals are runtime-fixed and pass; `eventType: string` type
 * positions are not values and are skipped.
 */
function dynamicEventTypeSites(source: string, file: string): Site[] {
  const sites: Site[] = [];
  for (const line of source.split("\n")) {
    for (const match of line.matchAll(/eventType\s*:\s*(`[^`]*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/g)) {
      const rhs = match[1]!;
      if (rhs.startsWith('"') || rhs.startsWith("'")) continue;
      if (rhs === "string") continue;
      sites.push({ file, key: `${file}::${rhs}` });
    }
    for (const match of line.matchAll(/(^|[\s{,(])eventType\s*[,}]/g)) {
      // `${eventType}` is a template interpolation (a read), not an object shorthand (a write).
      if (line.slice(0, (match.index ?? 0) + match[1]!.length).endsWith("${")) continue;
      if (line.includes("eventType:")) continue;
      sites.push({ file, key: `${file}::shorthand::${line.trim()}` });
    }
  }
  return sites;
}

/** Dynamic event types must never come from a caller: every site below is runtime plumbing, inventoried. */
const DYNAMIC_EVENT_TYPES: Readonly<Record<string, string>> = {
  // The emission seam itself: `append` builds the envelope from the append argument, decided for agent origin.
  "runtime-bun/src/executor.ts::event.eventType": "the append seam envelope; agent-origin appends are decided before commit",
  // The paired lifecycle event of a terminal/cancel append, typed by the runtime call sites below.
  "runtime-bun/src/executor.ts::lifecycle.eventType": "paired lifecycle envelope; callers pass runtime-fixed terminal types only",
  "runtime-bun/src/executor.ts::`assignment.${finish.name}`": "finish.name is the closed completed|failed union chosen by the runtime terminal",
  // The emit seam: the agent's requested type, decided in append. The one caller-supplied type, behind the check.
  "runtime-bun/src/executor.ts::shorthand::await append({ eventType, payload: toJson(payload), metadata: { stepId } });": "ctx.emit forwards to append, where the emission decision is made",
  // Assignment terminal chosen by the runtime fold from a closed union.
  "runtime-bun/src/assignment.ts::terminal.eventType": "missingRunTerminal returns only run.failed | run.completed",
  // RLM control events: the aggregate's planned events, built by buildControlEvents from decide() output.
  "runtime-bun/src/rlm-invocation.ts::input.eventType": "buildControlEvents copies the aggregate's planned event; decide() mints them from RLM_EVENTS constants",
  // Assignment lifecycle events at start: payload.event is the closed AssignmentEventName from lifecycleEvent().
  "runtime-bun/src/service.ts::`assignment.${payload.event}`": "lifecycleEvent() event names are the closed assignment lifecycle vocabulary",
  // Read-side CausalChain view fields, never committed.
  "runtime-bun/src/inspect.ts::event.eventType": "inspect view copies a stored event's type; not an append",
  // Erasure job record field naming the erased event, never committed as an event.
  "runtime-bun/src/runtime.ts::target.eventType": "erasure propagation job record; not an append",
  // Assignment envelope plumbing: callers pass string literals or the ASSIGNMENT_SPEND_EVENT constant (scanned below).
  "runtime-bun/src/assignment.ts::shorthand::eventType,": "envelope() copies its caller's runtime-fixed type into the lifecycle event",
  // Continuation transitions: resume passes its blocked/resumed ternary of literals; commitCas copies it.
  "continuations/src/continuations.ts::shorthand::eventType,": "continuation transition names are literals at the call sites; commitCas copies the chosen one",
  "continuations/src/continuations.ts::shorthand::const { id, stored, scope, key, fingerprintInput, eventId, eventType, eventPayload, newFields, outbox } = params;": "commitCas destructures its own typed parameter object",
};

function shorthandSites(runtimeFiles: readonly { file: string; source: string }[]): Site[] {
  return runtimeFiles.flatMap(({ file, source }) => dynamicEventTypeSites(source, file).filter((s) => s.key.includes("::shorthand::")));
}

function sourceFiles(dir: string, label: string): { file: string; source: string }[] {
  const out: { file: string; source: string }[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const path = join(d, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts")) out.push({ file: `${label}/${relative(dir, path)}`, source: readFileSync(path, "utf8") });
    }
  };
  walk(dir);
  return out;
}

const runtimeSources = [
  ...sourceFiles(join(packagesRoot, "runtime-bun", "src"), "runtime-bun/src"),
  ...sourceFiles(join(packagesRoot, "continuations", "src"), "continuations/src"),
  ...sourceFiles(join(packagesRoot, "artifacts", "src"), "artifacts/src"),
];

describe("append-path conformance", () => {
  test("the scanner flags a caller-supplied event type and passes a runtime-fixed one", () => {
    const synthetic = [
      `const bad = { eventType: userInput, payload: {} };`,
      `const alsoBad = { eventType: \`x.\${userInput}\`, payload: {} };`,
      `const good = { eventType: "run.started", payload: {} };`,
      `const typed: { readonly eventType: string } = good;`,
    ].join("\n");
    const found = dynamicEventTypeSites(synthetic, "synthetic.ts").map((s) => s.key);
    expect(found).toEqual(["synthetic.ts::userInput", "synthetic.ts::`x.${userInput}`"]);
  });

  test("every dynamic eventType site is inventoried above, with no stale entries", () => {
    const found = runtimeSources.flatMap(({ file, source }) => dynamicEventTypeSites(source, file));
    const foundKeys = new Set(found.map((s) => s.key));
    // Shorthand entries are keyed by their whole line; inventory them separately so a formatting change
    // names the exact line to re-audit instead of a token that matches many places.
    const shorthand = shorthandSites(runtimeSources);
    const colonKeys = new Set([...foundKeys].filter((k) => !k.includes("::shorthand::")));
    const inventoriedColon = new Set(Object.keys(DYNAMIC_EVENT_TYPES).filter((k) => !k.includes("::shorthand::")));
    expect([...colonKeys].filter((k) => !inventoriedColon.has(k))).toEqual([]);
    expect([...inventoriedColon].filter((k) => !colonKeys.has(k))).toEqual([]);
    for (const site of shorthand) {
      expect(Object.hasOwn(DYNAMIC_EVENT_TYPES, site.key), `${site.key} (see inventory)`).toBe(true);
    }
  });

  test("RLM planned events and assignment envelopes take only runtime constants", () => {
    for (const { file, source } of runtimeSources) {
      for (const match of source.matchAll(/planned\(\s*([A-Za-z_][\w.]*)/g)) {
        expect(match[1], file).toMatch(/^RLM_EVENTS\./);
      }
      for (const match of source.matchAll(/envelope\(events,\s*\d+,\s*("[^"]*"|[A-Za-z_]+)/g)) {
        expect(match[1] === "ASSIGNMENT_SPEND_EVENT" || match[1]!.startsWith('"'), file).toBe(true);
      }
    }
  });

  test("projections and continuation handlers are constructed only at the runtime registration lines", () => {
    const constructions = (needle: string) =>
      runtimeSources.filter(({ source }) => source.includes(needle)).map(({ file }) => file);
    expect(constructions("new ProjectionRunner(")).toEqual(["runtime-bun/src/runtime.ts"]);
    expect(constructions("new ContinuationService(")).toEqual(["runtime-bun/src/runtime.ts"]);
    // registerHandler: defined by the continuations package, called only for the resume handler in runtime.ts.
    const registrations = runtimeSources
      .flatMap(({ file, source }) => [...source.matchAll(/\.registerHandler\(/g)].map(() => file))
      .filter((f, i, all) => all.indexOf(f) === i);
    expect(registrations).toEqual(["runtime-bun/src/runtime.ts"]);
  });

  test("Q51 cutover: retired emissions have no remaining emit sites in runtime/continuations sources", () => {
    // commitment.* emissions, continuation.failed, and planned rlm.legacy.* events are removed;
    // the strings may survive only as historical fold vocabulary (RLM_EVENTS constants and the
    // evolve() cases that read old rows), never at an emission site.
    const forbidden: readonly RegExp[] = [
      /eventType:\s*"commitment\./,
      /"continuation\.failed"/,
      /planned\(\s*RLM_EVENTS\.legacy(Imported|Released)/,
      /eventType:\s*"rlm\.legacy\./,
    ];
    for (const { file, source } of runtimeSources) {
      for (const pattern of forbidden) expect(pattern.test(source), `${file} matches ${pattern}`).toBe(false);
    }
    // The builder refuses legacy types outright (its guard names them in a template, not literals).
    const rlmSource = runtimeSources.find((f) => f.file === "runtime-bun/src/rlm-invocation.ts")!.source;
    expect(rlmSource).toContain("legacy RLM emissions are retired");
    const continuationsSource = runtimeSources.find((f) => f.file === "continuations/src/continuations.ts")!.source;
    expect(/async fail\(/.test(continuationsSource)).toBe(false);
  });

  test("the runtime surface offers no post-construction registration", async () => {
    const runtime = await createRuntime({ store: ":memory:", agents: [], policy, actions });
    try {
      const surface = [...Object.keys(runtime), ...Object.keys(runtime.service)];
      expect(surface.filter((key) => /register|addProjection|addHandler/i.test(key))).toEqual([]);
      expect("projections" in runtime).toBe(false);
      const index = (await import("../src/index.ts")) as Record<string, unknown>;
      expect(Object.keys(index).filter((key) => /register/i.test(key))).toEqual([]);
    } finally {
      await runtime.close();
    }
  });
});
