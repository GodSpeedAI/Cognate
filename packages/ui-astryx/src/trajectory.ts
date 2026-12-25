/**
 * A trajectory: one purpose and everything recorded about pursuing it, across agents, runs and files.
 *
 * This is the shape both Workbench and Horizon show. It names recorded things and how they relate; it holds no
 * authority and decides nothing. A host builds it from its own durable records. Every link says how it is known, so a
 * guess can never read as a fact, and what the records do not hold is listed as a gap instead of being filled in.
 */

/** How a link is known. `corrected` means a person said so afterwards; the record under it is kept. */
export type Basis = "observed" | "declared" | "inferred" | "proposed" | "unknown";
export type ThingKind =
  | "purpose" | "conversation" | "plan" | "task" | "requirement" | "team" | "expert" | "assignment" | "run" | "request"
  | "tool" | "file" | "check" | "evidence" | "message" | "decision" | "settlement" | "finding";
export type ThingState = "waiting" | "running" | "done" | "failed" | "stopped" | "blocked" | "unknown";

export type Thing = {
  readonly id: string;
  readonly kind: ThingKind;
  readonly title: string;
  /** One line a person can read without opening anything. */
  readonly note?: string;
  readonly state?: ThingState;
  /** Milliseconds since the epoch, from the records' own times. */
  readonly start?: number;
  readonly end?: number;
  /** Who did it: the ID of an expert, an agent or a person. One lane per actor. */
  readonly actor?: string;
  /** What this happened inside of. */
  readonly inside?: string;
  readonly tokensIn?: number;
  readonly tokensOut?: number;
  /** Used where a record gives one number for both directions. */
  readonly tokens?: number;
  /** Absent when no price was recorded. Never estimated here. */
  readonly costUsd?: number;
  /** What was sent and what came back, shortened by the host and with secrets already taken out. */
  readonly sent?: string;
  readonly got?: string;
  readonly facts?: readonly (readonly [string, string])[];
  /** The durable record this was read from. */
  readonly record?: { readonly runId?: string; readonly eventId?: string };
  /** Where the host can open it: a path, a conversation, an address. */
  readonly open?: { readonly kind: "file" | "conversation" | "assignment" | "task" | "assurance"; readonly ref: string };
};

export type LinkKind =
  | "serves" | "asked" | "plans" | "requires" | "assigned" | "delegated" | "performed" | "used" | "read" | "changed"
  | "checked" | "returned" | "verifies" | "told" | "decided" | "settled" | "cites" | "contradicts" | "supports" | "follows" | "member";
export type Link = {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: LinkKind;
  readonly basis: Basis;
  /** Why a link that was not observed is shown. */
  readonly why?: string;
  /** The recorded event that says so. */
  readonly eventId?: string;
  readonly at?: number;
  /** Set when a person corrected it. `rejected` links stay in the record and leave the views. */
  readonly corrected?: { readonly by: string; readonly at: string; readonly verdict: "confirmed" | "rejected"; readonly reason?: string };
};

/** Something the records should hold and do not. */
export type Gap = { readonly id: string; readonly about?: string; readonly words: string };

/** Someone who did something. */
export type Actor = { readonly id: string; readonly name: string; readonly kind: "person" | "expert" | "agent" | "team" | "system"; readonly model?: string };

export type Trajectory = {
  readonly schema: 1;
  readonly id: string;
  readonly title: string;
  readonly state: ThingState;
  readonly start?: number;
  readonly end?: number;
  /** The place in the durable log this was read up to. */
  readonly through: number;
  readonly things: readonly Thing[];
  readonly links: readonly Link[];
  readonly actors: readonly Actor[];
  readonly gaps: readonly Gap[];
  /** The steps left out of `things` because there were too many, and how to ask for them. */
  readonly folded?: number;
  /** What the work was given, so two trajectories can be judged by the same yardstick. */
  readonly terms: Terms;
};
export type Terms = {
  readonly objective: string;
  readonly acceptance: readonly string[];
  readonly workspace?: string;
  readonly mode?: string;
  readonly models: readonly string[];
  readonly team?: string;
  readonly arrangement?: string;
};

export type TrajectorySummary = {
  readonly id: string;
  readonly title: string;
  readonly state: ThingState;
  readonly start?: number;
  readonly end?: number;
  readonly kind: "conversation" | "assignment" | "task" | "gauntlet" | "verification";
  readonly actors: readonly string[];
  readonly settled?: "accepted" | "revision";
  readonly workspace?: string;
};

const known = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n);
export const running = (state: ThingState | undefined): boolean => state === "running" || state === "waiting" || state === "blocked";

/** Links a person has not rejected. */
export const shownLinks = (t: Trajectory): readonly Link[] => t.links.filter((l) => l.corrected?.verdict !== "rejected");

/**
 * The trajectory as its records stood at `at`. Nothing runs again: this only leaves out what was recorded later. A
 * thing that had started and not ended is shown as running, because at that moment it was.
 */
export function asOf(t: Trajectory, at: number): Trajectory {
  const things = t.things.flatMap((x): Thing[] => {
    if (known(x.start) && x.start > at) return [];
    if (!known(x.end) || x.end <= at) return [x];
    // What it came to was not known yet, and neither was the line that sums it up.
    const { end: _end, got: _got, note: _note, tokensOut: _out, tokensIn: _in, tokens: _all, costUsd: _cost, ...rest } = x;
    return [{ ...rest, state: "running" }];
  });
  const kept = new Set(things.map((x) => x.id));
  // A thing with no time of its own, such as a file or an expert, exists once something recorded has touched it.
  const links = t.links.filter((l) => kept.has(l.from) && kept.has(l.to) && !(known(l.at) && l.at > at)).map((l): Link => {
    if (!l.corrected || !(Date.parse(l.corrected.at) > at)) return l;
    const { corrected: _later, ...then } = l;
    return then;
  });
  const touched = new Set(links.flatMap((l) => [l.from, l.to]));
  const now = things.filter((x) => known(x.start) || touched.has(x.id) || x.kind === "purpose");
  const ids = new Set(now.map((x) => x.id));
  return {
    ...t, things: now, links: links.filter((l) => ids.has(l.from) && ids.has(l.to)),
    ...(known(t.end) && t.end > at ? { state: "running" as const, end: undefined } : {}),
    gaps: t.gaps.filter((g) => !g.about || ids.has(g.about)),
  };
}

export type Lane = { readonly actor: Actor; readonly bars: readonly (Thing & { readonly row: number })[]; readonly rows: number };
const TIMED: ReadonlySet<ThingKind> = new Set(["run", "request", "tool", "check", "assignment"]);
/** One lane per actor, with overlapping work on rows of its own so that no bar hides another. */
/** Adds to a list in place. Copying it each time would take a moment longer for every step already there. */
function push<K, V>(to: Map<K, V[]>, key: K, value: V): void { const had = to.get(key); if (had) had.push(value); else to.set(key, [value]); }

export function lanes(t: Trajectory): readonly Lane[] {
  const by = new Map<string, Thing[]>();
  for (const x of t.things) if (TIMED.has(x.kind) && known(x.start) && x.actor) push(by, x.actor, x);
  const last = span(t)[1];
  return t.actors.flatMap((actor) => {
    const mine = by.get(actor.id);
    if (!mine) return [];
    const free: number[] = [];
    const bars = [...mine].sort((a, b) => a.start! - b.start! || (b.end ?? last) - (a.end ?? last)).map((x) => {
      let row = free.findIndex((until) => until <= x.start!);
      if (row < 0) row = free.push(0) - 1;
      free[row] = Math.max(x.end ?? last, x.start! + 1);
      return { ...x, row };
    });
    return [{ actor, bars, rows: free.length }];
  });
}

/** From the first recorded moment to the last. */
export function span(t: Trajectory): readonly [number, number] {
  let from = Infinity, to = -Infinity;
  for (const x of t.things) for (const n of [x.start, x.end]) if (known(n)) { if (n < from) from = n; if (n > to) to = n; }
  if (known(t.start)) from = Math.min(from, t.start);
  if (known(t.end)) to = Math.max(to, t.end);
  return Number.isFinite(from) ? [from, Math.max(to, from + 1)] : [0, 1];
}

export type Neighbour = { readonly link: Link; readonly thing: Thing };
/** Links that point back in time: a check comes after what it checks, a settlement after what it settles. */
const LOOKS_BACK: ReadonlySet<LinkKind> = new Set(["serves", "cites", "supports", "contradicts", "checked", "verifies", "settled", "follows"]);
export type NeighbourGroup = { readonly kind: LinkKind; readonly out: boolean; readonly all: readonly Neighbour[] };
export type Neighbours = { readonly before: readonly NeighbourGroup[]; readonly after: readonly NeighbourGroup[] };

type Mutable = { readonly kind: LinkKind; readonly out: boolean; readonly all: Neighbour[] };
/** What led to a thing and what it led to, grouped by how. One step at a time, so it stays readable at any size. */
export function around(t: Trajectory, id: string): Neighbours {
  const things = new Map(t.things.map((x) => [x.id, x])), before = new Map<string, Mutable>(), after = new Map<string, Mutable>();
  for (const link of shownLinks(t)) {
    if (link.from !== id && link.to !== id) continue;
    const out = link.from === id, thing = things.get(out ? link.to : link.from);
    if (!thing) continue;
    // The words follow the direction of the link; the side follows what came first.
    const side = out === LOOKS_BACK.has(link.kind) ? before : after, key = `${link.kind}/${out}`, had = side.get(key);
    if (had) had.all.push({ link, thing }); else side.set(key, { kind: link.kind, out, all: [{ link, thing }] });
  }
  const list = (side: Map<string, Mutable>): readonly NeighbourGroup[] => [...side.values()].map((g) => ({ ...g, all: g.all.sort((a, b) => (a.thing.start ?? 0) - (b.thing.start ?? 0)) }));
  return { before: list(before), after: list(after) };
}

/** The way from a thing back to the purpose it serves, nearest first. */
export function lineage(t: Trajectory, id: string): readonly Thing[] {
  const things = new Map(t.things.map((x) => [x.id, x])), up = new Map<string, string>();
  const goal = t.things.find((x) => x.kind === "purpose")?.id;
  for (const x of t.things) if (x.inside) up.set(x.id, x.inside);
  const into = new Map<string, string[]>();
  // Backwards in time, so along a link that points back and against one that points on.
  for (const l of shownLinks(t)) if (LOOKS_BACK.has(l.kind)) push(into, l.from, l.to); else push(into, l.to, l.from);
  const seen = new Set([id]), queue: string[][] = [[id]];
  while (queue.length) {
    const path = queue.shift()!, at = path.at(-1)!;
    if (at === goal) return path.slice(1).flatMap((x) => things.get(x) ?? []);
    for (const next of [up.get(at), ...(into.get(at) ?? [])]) if (next && things.has(next) && !seen.has(next)) { seen.add(next); queue.push([...path, next]); }
  }
  return [];
}

/** Words of a search, matched against what a person can see. Kinds and states work as words too: "failed tool". */
export function search(t: Trajectory, words: string): readonly Thing[] {
  const want = words.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!want.length) return [];
  const who = new Map(t.actors.map((a) => [a.id, a.name]));
  return t.things.filter((x) => {
    const hay = [x.kind, KIND[x.kind], x.state, x.state && STATE[x.state], x.title, x.note, x.sent, x.got, x.actor && who.get(x.actor)].filter(Boolean).join(" ").toLocaleLowerCase();
    return want.every((w) => hay.includes(w));
  });
}

export type Totals = {
  readonly took?: number; readonly working: number; readonly requests: number; readonly tools: number; readonly failures: number;
  readonly tokensIn: number; readonly tokensOut: number; readonly tokens: number; readonly unmeasured: number;
  readonly costUsd?: number; readonly unpriced: number; readonly delegations: number; readonly messages: number; readonly retries: number; readonly files: number;
};
/**
 * The steps in which something was really done. A run counts itself only when its own steps are not on record, as with a
 * round of the Gauntlet; otherwise its steps do.
 */
export function work(t: Trajectory): readonly Thing[] {
  const step = (x: Thing) => x.kind === "request" || x.kind === "tool" || x.kind === "check" || x.kind === "run", holds = new Set(t.things.filter((x) => step(x) && x.inside).map((x) => x.inside!));
  return t.things.filter((x) => step(x) && (x.kind !== "run" || !holds.has(x.id)));
}

/** Whether a step says what went in and what came out, and not only both together. */
const split = (x: Thing): boolean => x.tokensIn !== undefined || x.tokensOut !== undefined;

export function totals(t: Trajectory): Totals {
  const of = (kind: ThingKind) => t.things.filter((x) => x.kind === kind), did = work(t);
  // Work whose steps are not on record, such as a Gauntlet round, still says what it used as a whole.
  const whole = did.filter((x) => x.kind === "run").filter((x) => x.tokens !== undefined || x.costUsd !== undefined), requests = of("request"), tools = [...of("tool"), ...of("check")], priced = [...requests, ...whole].filter((x) => x.costUsd !== undefined);
  // Time in which at least one agent was working, so that waiting for a person is not counted as work.
  const busy = did.filter((x) => known(x.start) && known(x.end)).sort((a, b) => a.start! - b.start!);
  let working = 0, until = -Infinity;
  for (const x of busy) { working += Math.max(0, x.end! - Math.max(until, x.start!)); until = Math.max(until, x.end!); }
  const live = shownLinks(t);
  return {
    ...(known(t.start) && known(t.end) ? { took: t.end - t.start } : {}), working, requests: requests.length, tools: tools.length,
    failures: did.filter((x) => x.state === "failed").length,
    tokensIn: requests.reduce((n, x) => n + (x.tokensIn ?? 0), 0), tokensOut: requests.reduce((n, x) => n + (x.tokensOut ?? 0), 0),
    tokens: requests.reduce((n, x) => n + (split(x) ? (x.tokensIn ?? 0) + (x.tokensOut ?? 0) : x.tokens ?? 0), 0) + whole.reduce((n, x) => n + (x.tokens ?? 0), 0),
    unmeasured: requests.filter((x) => !split(x) && x.tokens === undefined).length,
    ...(priced.length ? { costUsd: priced.reduce((n, x) => n + x.costUsd!, 0) } : {}), unpriced: requests.filter((x) => x.costUsd === undefined).length,
    delegations: live.filter((l) => l.kind === "delegated").length, messages: of("message").length,
    retries: live.filter((l) => l.kind === "follows").length,
    files: new Set(live.filter((l) => l.kind === "changed").map((l) => l.to)).size,
  };
}

export type Outcome = {
  readonly id: string;
  /** What was asked for or expected, in the words it was asked in. */
  readonly expected: string;
  readonly basis: Basis;
  /** `unseen` means nobody recorded a look. It is not a failure and not a pass. */
  readonly verdict: "met" | "contradicted" | "unseen" | "changed";
  readonly observed: string;
  readonly by: readonly Thing[];
};
const SURE: readonly Basis[] = ["observed", "declared", "inferred"];
/** What was expected beside what was recorded. An agent saying it is done is not an observation. */
export function outcomes(t: Trajectory): readonly Outcome[] {
  const things = new Map(t.things.map((x) => [x.id, x]));
  const live = shownLinks(t);
  return t.things.filter((x) => x.kind === "requirement" || x.kind === "finding").map((x): Outcome => {
    if (x.kind === "finding") {
      const link = live.find((l) => l.from === x.id && (l.kind === "supports" || l.kind === "contradicts"));
      const stale = x.state === "unknown";
      return { id: x.id, expected: x.title, basis: link?.basis ?? "declared", verdict: stale ? "changed" : x.state === "failed" ? "contradicted" : x.state === "done" ? "met" : "unseen", observed: x.note ?? "", by: [x] };
    }
    const about = live.filter((l) => l.to === x.id && ["supports", "contradicts", "checked", "settled"].includes(l.kind) && l.basis !== "proposed" && l.basis !== "unknown");
    const against = about.filter((l) => l.kind === "contradicts"), decisive = about.filter((l) => l.kind === "supports" || l.kind === "settled");
    const by = (against.length ? against : about).flatMap((l) => things.get(l.from) ?? []), deciding = against.length ? against : decisive;
    return {
      // The verdict is as sure as the surest thing it rests on.
      id: x.id, expected: x.title, basis: SURE.find((b) => deciding.some((l) => l.basis === b)) ?? "declared", by,
      verdict: against.length ? "contradicted" : decisive.length ? "met" : "unseen",
      observed: by.length ? by.map((b) => b.note ?? b.title).join(" · ") : "Nothing recorded looks at this.",
    };
  });
}

export type Measure = { readonly name: string; readonly a: string; readonly b: string; readonly better?: "a" | "b" };
export type Comparison = {
  /** Conditions that were not the same, so the difference in outcome cannot be put down to the approach alone. */
  readonly differs: readonly { readonly name: string; readonly a: string; readonly b: string; readonly breaks: boolean }[];
  readonly fair: boolean;
  readonly measures: readonly Measure[];
  readonly says: string;
};
const same = (a: readonly string[], b: readonly string[]) => { const x = [...a].sort(), y = [...b].sort(); return x.length === y.length && x.every((v, i) => v === y[i]); };
export function compare(a: Trajectory, b: Trajectory): Comparison {
  const differs: { name: string; a: string; b: string; breaks: boolean }[] = [];
  const put = (name: string, x: string | undefined, y: string | undefined, breaks: boolean) => { if ((x ?? "") !== (y ?? "")) differs.push({ name, a: x || "Not recorded", b: y || "Not recorded", breaks }); };
  put("Objective", a.terms.objective.trim(), b.terms.objective.trim(), true);
  if (!same(a.terms.acceptance, b.terms.acceptance)) differs.push({ name: "Acceptance", a: a.terms.acceptance.join("; ") || "None", b: b.terms.acceptance.join("; ") || "None", breaks: true });
  put("Workspace", a.terms.workspace, b.terms.workspace, true);
  put("Access", a.terms.mode, b.terms.mode, true);
  put("Team", a.terms.team, b.terms.team, false);
  put("Arrangement", a.terms.arrangement, b.terms.arrangement, false);
  if (!same(a.terms.models, b.terms.models)) differs.push({ name: "Models", a: a.terms.models.join(", ") || "Not recorded", b: b.terms.models.join(", ") || "Not recorded", breaks: false });
  const x = totals(a), y = totals(b), met = (t: Trajectory) => outcomes(t).filter((o) => o.verdict === "met").length, all = (t: Trajectory) => outcomes(t).length;
  const fair = !differs.some((d) => d.breaks);
  // Quicker or cheaper is only better between two that were given the same, got equally far, and got somewhere.
  const level = fair && all(a) === all(b) && met(a) === met(b) && met(a) > 0;
  const less = (p: number | undefined, q: number | undefined): "a" | "b" | undefined => (!level || p === undefined || q === undefined || p === q ? undefined : p < q ? "a" : "b");
  const row = (name: string, p: number | undefined, q: number | undefined, say: (n: number) => string, better = less(p, q)): Measure => ({ name, a: p === undefined ? "Not recorded" : say(p), b: q === undefined ? "Not recorded" : say(q), ...(better ? { better } : {}) });
  const settled = (t: Trajectory) => t.things.filter((s) => s.kind === "settlement" && s.actor !== undefined).at(-1);
  const measures: Measure[] = [
    { name: "Requirements met", a: `${met(a)} of ${all(a)}`, b: `${met(b)} of ${all(b)}`, ...(fair && all(a) === all(b) && met(a) !== met(b) ? { better: met(a) > met(b) ? "a" as const : "b" as const } : {}) },
    { name: "Settled", a: settled(a)?.title ?? "No", b: settled(b)?.title ?? "No" },
    row("Time from start to end", x.took, y.took, duration), row("Time agents worked", x.working, y.working, duration),
    row("Tokens", x.unmeasured ? undefined : x.tokens, y.unmeasured ? undefined : y.tokens, count),
    row("Cost", x.unpriced ? undefined : x.costUsd, y.unpriced ? undefined : y.costUsd, money),
    row("Failed steps", x.failures, y.failures, count), row("Handoffs and messages", x.delegations + x.messages, y.delegations + y.messages, count),
    row("Tries after a failure", x.retries, y.retries, count),
  ];
  return {
    differs, fair, measures,
    says: fair && met(a) + met(b) === 0
      ? "Both were given the same terms, and neither is on record as meeting any of them. Less time or fewer tokens is not better here."
      : fair
      ? "Both were given the same terms. One run of each shows what happened. It does not show which is better in general."
      : "These were not given the same terms, so the numbers cannot say which approach is better.",
  };
}

export const KIND: Readonly<Record<ThingKind, string>> = {
  purpose: "Purpose", conversation: "Conversation", plan: "Plan", task: "Task", requirement: "Requirement", team: "Team", expert: "Expert", assignment: "Assignment",
  run: "Run", request: "Model answer", tool: "Tool", file: "File", check: "Check", evidence: "Evidence", message: "Message", decision: "Decision", settlement: "Settlement", finding: "Finding",
};
/** Each link read from the selected thing: what it did, and what was done to it. */
export const LINK: Readonly<Record<LinkKind, readonly [string, string]>> = {
  serves: ["Serves", "Served by"], asked: ["Asked for", "Asked for by"], plans: ["Planned", "Planned in"], requires: ["Requires", "Required by"],
  assigned: ["Assigned to", "Given"], delegated: ["Delegated", "Delegated by"], performed: ["Carried out as", "Carries out"], used: ["Steps", "Step of"],
  read: ["Read", "Read by"], changed: ["Changed", "Changed by"], checked: ["Looked at", "Looked at by"], returned: ["Returned", "Returned by"],
  verifies: ["Checks the work of", "Checked by"], told: ["Told", "Told by"], decided: ["Decided", "Decided by"], settled: ["Settles", "Settled by"],
  cites: ["Cites", "Cited by"], contradicts: ["Contradicts", "Contradicted by"], supports: ["Supports", "Supported by"], follows: ["Tries again after", "Tried again as"], member: ["Members", "Member of"],
};
export const BASIS: Readonly<Record<Basis, string>> = {
  observed: "Recorded as it happened", declared: "Stated by whoever set it up", inferred: "Worked out from the records", proposed: "Suggested, not confirmed", unknown: "Not known",
};
export const STATE: Readonly<Record<ThingState, string>> = { waiting: "Waiting", running: "Working", done: "Done", failed: "Failed", stopped: "Stopped", blocked: "Needs a person", unknown: "Not known" };

export const count = (n: number): string => n.toLocaleString("en-US");
export const money = (n: number): string => (n > 0 && n < 0.01 ? "less than $0.01" : `$${n.toFixed(2)}`);
export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min ${Math.round(s % 60)} s` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/**
 * Time as it is drawn: work keeps its proportions, and long stretches in which nothing happened are drawn short and
 * marked, so an hour of waiting does not turn a minute of work into a sliver.
 */
export type Scale = { readonly at: (ms: number) => number; readonly from: number; readonly to: number; readonly quiet: readonly { readonly from: number; readonly to: number; readonly left: number; readonly right: number }[] };
const QUIET = 0.03;
export function scale(t: Trajectory): Scale {
  const [from, to] = span(t);
  const busy = work(t).filter((x) => known(x.start)).map((x) => [x.start!, Math.max(x.end ?? (running(x.state) ? to : x.start!), x.start!)] as const).sort((a, b) => a[0] - b[0]);
  const gaps: [number, number][] = [];
  let until = from, spent = 0;
  for (const [a, b] of [...busy, [to, to] as const]) { if (a > until) gaps.push([until, a]); spent += Math.max(0, b - Math.max(until, a)); until = Math.max(until, b); }
  // Where only instants are on record there is nothing to give the room to, so time is drawn as it was.
  const cut = spent ? gaps.filter(([a, b]) => b - a > Math.max(30_000, spent * 0.15)).slice(0, 20) : [];
  const shown = to - from - cut.reduce((n, [a, b]) => n + b - a, 0), room = 1 - cut.length * QUIET, unit = shown > 0 ? room / shown : 0;
  const marks: { ms: number; x: number }[] = [{ ms: from, x: 0 }];
  let x = 0, last = from;
  const quiet = cut.map(([a, b]) => { const left = x + (a - last) * unit, right = left + QUIET; marks.push({ ms: a, x: left }, { ms: b, x: right }); x = right; last = b; return { from: a, to: b, left, right }; });
  marks.push({ ms: to, x: 1 });
  const at = (ms: number): number => {
    if (ms <= from) return 0;
    if (ms >= to) return 1;
    let lo = 0, hi = marks.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (marks[mid]!.ms <= ms) lo = mid; else hi = mid; }
    const a = marks[lo]!, b = marks[hi]!;
    return b.ms === a.ms ? b.x : a.x + ((ms - a.ms) / (b.ms - a.ms)) * (b.x - a.x);
  };
  return { at, from, to, quiet };
}

/** The moments at which something was recorded, for stepping through a trajectory one at a time. */
export const moments = (t: Trajectory): readonly number[] => [...new Set(t.things.flatMap((x) => [x.start, x.end]).filter(known))].sort((a, b) => a - b);

export type Row = { readonly id: string; readonly depth: number; readonly thing?: Thing; readonly fold?: readonly Thing[]; readonly children: number; readonly open: boolean };
const STORY: ReadonlySet<ThingKind> = new Set(["conversation", "plan", "task", "assignment", "run", "request", "tool", "check", "evidence", "message", "decision", "settlement", "finding"]);
const FOLD_AT = 4;
/**
 * The trajectory as nested rows. Steps that simply worked are folded together, so what needs attention stands out;
 * `opened` and `closed` are what the reader changed by hand.
 */
export function rows(t: Trajectory, opened: ReadonlySet<string>, closed: ReadonlySet<string>): readonly Row[] {
  const shown = t.things.filter((x) => STORY.has(x.kind)), ids = new Set(shown.map((x) => x.id)), kids = new Map<string, Thing[]>();
  for (const x of shown) { const up = x.inside && ids.has(x.inside) && x.inside !== x.id ? x.inside : ""; push(kids, up, x); }
  const out: Row[] = [], seen = new Set<string>();
  const walk = (up: string, depth: number): void => {
    // A thing with no time of its own comes after those that have one: a settlement follows the work.
    const all = [...(kids.get(up) ?? [])].sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity));
    for (let i = 0; i < all.length;) {
      let j = i;
      while (j < all.length && all[j]!.state === "done" && (all[j]!.kind === "request" || all[j]!.kind === "tool") && !kids.has(all[j]!.id)) j++;
      if (j - i >= FOLD_AT) {
        const fold = all.slice(i, j), id = `fold:${fold[0]!.id}`, open = opened.has(id);
        out.push({ id, depth, fold, children: fold.length, open });
        if (open) for (const x of fold) out.push({ id: x.id, depth: depth + 1, thing: x, children: 0, open: false });
        i = j; continue;
      }
      const x = all[i++]!;
      if (seen.has(x.id)) continue;
      seen.add(x.id);
      const children = kids.get(x.id)?.length ?? 0, open = children > 0 && !closed.has(x.id);
      out.push({ id: x.id, depth, thing: x, children, open });
      if (open) walk(x.id, depth + 1);
    }
  };
  walk("", 0);
  return out;
}
