/** @jsxImportSource react */
// The Observatory: one trajectory seen as a story, on a timeline, as a map of what led to what, beside what was
// expected, and beside another trajectory. All of them show the same selected thing and the same moment. Everything here
// is read; the few actions are the host's own and are handed in.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type UIEvent } from "react";
import { Glyph, type GlyphName } from "./glyphs.tsx";
import {
  around, asOf, BASIS, compare, count, duration, KIND, lanes, lineage, LINK, moments, money, outcomes, rows, running, scale, search, shownLinks, STATE, totals,
  type Link, type Neighbour, type Outcome, type Scale, type Thing, type ThingKind, type ThingState, type Trajectory, type TrajectorySummary,
} from "./trajectory.ts";

export type TrajectoryTab = "story" | "time" | "map" | "expected" | "compare" | "reuse";
export type TrajectoryViewProps = {
  trajectory: Trajectory | undefined;
  loading?: boolean;
  problem?: string;
  retry?: () => void;
  /** The other trajectories, to go to or to compare with. */
  all?: readonly TrajectorySummary[];
  pick?: (id: string) => void;
  read?: (id: string) => Promise<Trajectory>;
  /** Opens the thing itself: a file, a conversation, an objective. */
  open?: (where: NonNullable<Thing["open"]>) => void;
  /** The whole text of one step. Rows carry a shortened one. */
  step?: (record: NonNullable<Thing["record"]>) => Promise<{ sent?: string; got?: string }>;
  correct?: (link: Link, verdict: "confirmed" | "rejected", reason?: string) => Promise<void>;
  /** Starts a new conversation from before this step. The recorded one stays as it is. */
  fork?: (thing: Thing) => void;
  /** What a person can do about work that is under way or waiting for them. */
  act?: (thing: Thing) => ReactNode;
  reuse?: ReactNode;
  selected?: string;
  tab?: TrajectoryTab;
  onTab?: (tab: TrajectoryTab) => void;
};

const GLYPH: Partial<Record<ThingKind, GlyphName>> = { purpose: "select", conversation: "ask", plan: "flow", task: "check", requirement: "tag", team: "board", expert: "select", assignment: "flow", run: "play", request: "ask", tool: "keys", file: "file", check: "find", evidence: "seal", message: "ask", decision: "gaps", settlement: "seal", finding: "find" };
const clock = (ms: number, day = false) => new Date(ms).toLocaleString(undefined, day ? { dateStyle: "medium", timeStyle: "medium" } : { timeStyle: "medium" });
const took = (x: Thing) => (x.start !== undefined && x.end !== undefined && x.end > x.start ? duration(x.end - x.start) : "");
const cx = (...all: (string | false | undefined)[]) => all.filter(Boolean).join(" ");

function Dot({ state }: { state: ThingState | undefined }) {
  return <span className={cx("tj-dot", `is-${state ?? "none"}`)} aria-hidden="true" />;
}
/** Rows in view only, so that ten thousand steps scroll like twenty. */
function useWindow(total: number, height: number) {
  const [el, box] = useState<HTMLDivElement | null>(null), [at, setAt] = useState({ top: 0, tall: 600 });
  // Watched from the moment it is there: a story can begin empty and fill later.
  useLayoutEffect(() => {
    if (!el) return;
    const see = () => setAt((had) => (had.top === el.scrollTop && had.tall === el.clientHeight ? had : { top: el.scrollTop, tall: el.clientHeight }));
    see();
    const watch = new ResizeObserver(see);
    watch.observe(el);
    return () => watch.disconnect();
  }, [el]);
  const from = Math.max(0, Math.floor(at.top / height) - 8), to = Math.min(total, Math.ceil((at.top + at.tall) / height) + 8);
  const onScroll = useCallback((e: UIEvent<HTMLDivElement>) => { const el = e.currentTarget; setAt({ top: el.scrollTop, tall: el.clientHeight }); }, []);
  const reveal = useCallback((n: number) => {
    if (!el || n < 0) return;
    if (n * height < el.scrollTop) el.scrollTop = n * height;
    else if ((n + 1) * height > el.scrollTop + el.clientHeight) el.scrollTop = (n + 1) * height - el.clientHeight;
  }, [el, height]);
  return { box, from, to, onScroll, reveal };
}

const ROW = 34;
function Story({ t, line, chosen, choose, found }: { t: Trajectory; line: Scale; chosen: string | undefined; choose: (id: string) => void; found: ReadonlySet<string> | undefined }) {
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set()), [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const all = useMemo(() => {
    const every = rows(t, opened, closed);
    // While searching, what matches is shown flat, wherever it is folded away.
    return found ? t.things.filter((x) => found.has(x.id)).map((thing) => ({ id: thing.id, depth: 0, thing, children: 0, open: false, fold: undefined })) : every;
  }, [t, opened, closed, found]);
  const who = useMemo(() => new Map(t.actors.map((a) => [a.id, a.name])), [t.actors]);
  const { box, from, to, onScroll, reveal } = useWindow(all.length, ROW), [cursor, setCursor] = useState<string>(), at = cursor ?? chosen, base = useId();
  const here = Math.max(0, all.findIndex((r) => r.id === at));
  // Only when the choice came from somewhere else is the row brought into view.
  const due = useRef<string>(undefined);
  useEffect(() => { due.current = chosen; if (chosen) setCursor(undefined); }, [chosen]);
  useEffect(() => {
    const id = due.current;
    if (!id) return;
    const n = all.findIndex((r) => r.id === id);
    if (n >= 0 || found) { due.current = undefined; reveal(n); return; }
    // It is folded away. Open what holds it and nothing else, then look again.
    const up = new Set<string>(), things = new Map(t.things.map((x) => [x.id, x]));
    for (let x = things.get(id)?.inside; x && !up.has(x); x = things.get(x)?.inside) up.add(x);
    const still = new Set([...closed].filter((x) => !up.has(x))), fold = rows(t, opened, still).find((r) => r.fold?.some((x) => x.id === id));
    if (still.size === closed.size && !fold) { due.current = undefined; return; }
    if (still.size !== closed.size) setClosed(still);
    if (fold) setOpened(new Set([...opened, fold.id]));
  }, [chosen, all, reveal]); // eslint-disable-line react-hooks/exhaustive-deps
  const flip = (id: string, fold: boolean, open: boolean) => {
    const change = (had: ReadonlySet<string>) => { const next = new Set(had); if (next.has(id)) next.delete(id); else next.add(id); return next; };
    if (fold) setOpened(change); else setClosed(change);
    void open;
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const row = all[here];
    if (!row) return;
    const go = (n: number) => { const next = all[Math.max(0, Math.min(all.length - 1, n))]!; setCursor(next.id); reveal(all.indexOf(next)); if (next.thing) choose(next.id); };
    if (e.key === "ArrowDown") go(here + 1);
    else if (e.key === "ArrowUp") go(here - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(all.length - 1);
    else if (e.key === "ArrowRight" && row.children && !row.open) flip(row.id, !!row.fold, true);
    else if (e.key === "ArrowLeft" && row.open) flip(row.id, !!row.fold, false);
    else if (e.key === "ArrowLeft") { let n = here; while (n > 0 && all[n]!.depth >= row.depth) n--; go(n); }
    else if ((e.key === "Enter" || e.key === " ") && row.children) flip(row.id, !!row.fold, !row.open);
    else return;
    e.preventDefault();
  };
  if (!all.length) return <Nothing title={found ? "Nothing matches" : "Nothing was recorded yet"} hint={found ? "Try fewer words, or a state such as “failed”." : "Steps appear here as they happen."} />;
  return (
    <div className="tj-rows" role="tree" aria-label="What happened" tabIndex={0} ref={box} onScroll={onScroll} onKeyDown={onKeyDown} aria-activedescendant={all[here] ? `${base}-${here}` : undefined}>
      <div style={{ height: all.length * ROW }}>
        {all.slice(from, to).map((row, n) => {
          const x = row.thing, i = from + n, first = x ?? row.fold![0]!, last = x ?? row.fold!.at(-1)!, a = first.start, b = last.end ?? (running(last.state) ? line.to : last.start);
          return (
            <div key={row.id} id={`${base}-${i}`} role="treeitem" aria-level={row.depth + 1} aria-expanded={row.children ? row.open : undefined} aria-selected={row.id === chosen} aria-posinset={i + 1} aria-setsize={all.length}
              className={cx("tj-row", row.id === chosen && "is-chosen", i === here && "is-here", !x && "is-fold")} style={{ top: i * ROW, height: ROW, "--depth": Math.min(row.depth, 6) } as CSSProperties}
              onClick={() => { setCursor(row.id); if (x) choose(x.id); else flip(row.id, true, true); }}>
              <button type="button" tabIndex={-1} className={cx("tj-twist", row.open && "is-open", !row.children && "is-none")} aria-hidden="true" onClick={(e) => { e.stopPropagation(); flip(row.id, !!row.fold, !row.open); }}><Glyph name="next" /></button>
              {x ? <Dot state={x.state} /> : <span className="tj-dot is-none" />}
              <span className="tj-row-title">{x ? x.title : `${count(row.fold!.length)} steps that worked`}{x?.note && (x.state === "failed" || x.state === "blocked") && <small className={`is-${x.state}`}>{x.note}</small>}</span>
              <span className="tj-row-kind">{x ? [KIND[x.kind], x.actor && who.get(x.actor)].filter(Boolean).join(" · ") : [...new Set(row.fold!.flatMap((y) => y.facts?.find(([k]) => k === "Tool")?.[1] ?? "answers"))].slice(0, 4).join(", ")}</span>
              <span className="tj-row-took">{x ? took(x) : a !== undefined && b !== undefined ? duration(b - a) : ""}</span>
              <span className="tj-row-fall" aria-hidden="true">{a !== undefined && b !== undefined && <i className={`is-${first.state ?? "none"} k-${x?.kind ?? "fold"}`} style={{ left: `${line.at(a) * 100}%`, width: `max(3px, ${(line.at(b) - line.at(a)) * 100}%)` }} />}</span>
              {x && <span className="tj-sr">{x.state ? STATE[x.state] : ""}{x.note ? `. ${x.note}` : ""}</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const BAR = 16, HEAD = 12;
function Time({ t, line, now, chosen, choose, found }: { t: Trajectory; line: Scale; /** The moment looked at. Work under way then is drawn up to it and no further. */ now: number; chosen: string | undefined; choose: (id: string) => void; found: ReadonlySet<string> | undefined }) {
  const all = useMemo(() => lanes(t), [t]), [el, box] = useState<HTMLDivElement | null>(null), [zoom, setZoom] = useState(1), [view, setView] = useState({ left: 0, wide: 800 });
  useLayoutEffect(() => {
    if (!el) return;
    const see = () => setView({ left: el.scrollLeft, wide: Math.max(200, el.clientWidth - 140) });
    see();
    const watch = new ResizeObserver(see);
    watch.observe(el);
    return () => watch.disconnect();
  }, [el]);
  const wide = view.wide * zoom;
  const top = useMemo(() => { let y = 0; return new Map(all.map((l) => { const at = y; y += l.rows * BAR + HEAD * 2; return [l.actor.id, at] as const; })); }, [all]);
  const tall = all.reduce((n, l) => n + l.rows * BAR + HEAD * 2, 0);
  const near = useCallback((to: number) => {
    setZoom((had) => {
      const next = Math.max(1, Math.min(200, to));
      if (el) { const mid = (el.scrollLeft + view.wide / 2) / (view.wide * had); requestAnimationFrame(() => { el.scrollLeft = mid * view.wide * next - view.wide / 2; }); }
      return next;
    });
  }, [el, view.wide]);
  useEffect(() => {
    if (!el) return;
    const wheel = (e: WheelEvent) => { if (!e.ctrlKey && !e.metaKey) return; e.preventDefault(); near(zoom * Math.exp(-e.deltaY / 240)); };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [el, near, zoom]);
  const order = useMemo(() => all.flatMap((l) => l.bars).sort((a, b) => a.start! - b.start!), [all]);
  const onKeyDown = (e: KeyboardEvent) => {
    const at = order.findIndex((x) => x.id === chosen);
    const go = (n: number) => {
      const next = order[Math.max(0, Math.min(order.length - 1, n))];
      if (!next) return;
      choose(next.id);
      const x = line.at(next.start!) * wide;
      if (el && (x < el.scrollLeft || x > el.scrollLeft + view.wide - 40)) el.scrollLeft = Math.max(0, x - view.wide / 3);
    };
    if (e.key === "ArrowRight") go(at + 1);
    else if (e.key === "ArrowLeft") go(at < 0 ? 0 : at - 1);
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const cur = order[at], lane = all.findIndex((l) => l.actor.id === cur?.actor), other = all[lane + (e.key === "ArrowDown" ? 1 : -1)];
      if (other) go(order.indexOf([...other.bars].sort((a, b) => Math.abs(a.start! - (cur?.start ?? 0)) - Math.abs(b.start! - (cur?.start ?? 0)))[0]!));
    } else if (e.key === "+" || e.key === "=") near(zoom * 1.5);
    else if (e.key === "-") near(zoom / 1.5);
    else if (e.key === "0") near(1);
    else return;
    e.preventDefault();
  };
  const given = useMemo(() => { const things = new Map(t.things.map((x) => [x.id, x])); return shownLinks(t).flatMap((l) => { if (l.kind !== "delegated" && l.kind !== "told") return []; const a = things.get(l.from), b = things.get(l.to), when = l.at ?? b?.start; return a?.actor && b?.actor && a.actor !== b.actor && top.has(a.actor) && top.has(b.actor) && when !== undefined ? [{ id: l.id, from: top.get(a.actor)!, to: top.get(b.actor)!, at: line.at(when), told: l.kind === "told" }] : []; }); }, [t, top, line]);
  if (!all.length) return <Nothing title="Nothing to place in time" hint="No step with a recorded time is in view." />;
  const edge = [(view.left - 100) / wide, (view.left + view.wide + 100) / wide] as const;
  return (
    <div className="tj-time">
      <div className="tj-zoom">
        <button type="button" onClick={() => near(zoom / 1.5)} disabled={zoom <= 1} aria-label="Show more time"><Glyph name="minus" /></button>
        <button type="button" onClick={() => near(1)} aria-label="Show everything"><Glyph name="fit" /></button>
        <button type="button" onClick={() => near(zoom * 1.5)} disabled={zoom >= 200} aria-label="Look closer"><Glyph name="plus" /></button>
      </div>
      <div className="tj-lanes" ref={box} tabIndex={0} role="group" aria-label="Timeline. Use the arrow keys to go from step to step, plus and minus to look closer." onKeyDown={onKeyDown} onScroll={(e) => setView({ left: e.currentTarget.scrollLeft, wide: Math.max(200, e.currentTarget.clientWidth - 140) })}>
        <div style={{ width: wide + 140, height: tall + 26 }}>
          {all.map((l) => (
            <div key={l.actor.id} className="tj-lane" style={{ top: top.get(l.actor.id)! + 26, height: l.rows * BAR + HEAD * 2 }}>
              <div className="tj-lane-name"><b>{l.actor.name}</b>{l.actor.model && <span title={l.actor.model}>{l.actor.model.split("/").at(-1)}</span>}</div>
              <div className="tj-lane-bars" style={{ width: wide }}>{bars(l.bars, line, wide, edge, now).map((b) => b.more
                ? <span key={b.x.id} className={cx("tj-bar is-many", b.bad && "is-failed")} style={{ left: b.left, width: b.width, top: HEAD + b.x.row * BAR }} title={`${b.more} steps. Look closer to tell them apart.`} onClick={() => near(zoom * 3)} />
                : <button key={b.x.id} type="button" tabIndex={-1} className={cx("tj-bar", `is-${b.x.state} k-${b.x.kind}`, b.x.id === chosen && "is-chosen", found && !found.has(b.x.id) && "is-dim")} style={{ left: b.left, width: b.width, top: HEAD + b.x.row * BAR }} title={`${b.x.title}${took(b.x) ? `, ${took(b.x)}` : ""}`} aria-label={`${KIND[b.x.kind]}: ${b.x.title}. ${b.x.state ? STATE[b.x.state] : ""} ${took(b.x)}`} aria-pressed={b.x.id === chosen} onClick={() => choose(b.x.id)}>{b.width > 60 && <span>{b.x.title}</span>}</button>)}</div>
            </div>
          ))}
          <svg className="tj-given" style={{ left: 140, top: 26, width: wide, height: tall }} aria-hidden="true">{given.filter((g) => g.at > edge[0] && g.at < edge[1]).slice(0, 300).map((g) => <path key={g.id} className={g.told ? "is-told" : undefined} d={`M${g.at * wide} ${g.from + HEAD + 6}V${g.to + (g.to > g.from ? HEAD - 1 : HEAD + 6)}`} />)}</svg>
          <div className="tj-axis" style={{ width: wide }}>
            {ticks(line, wide, view).map((k) => <span key={k.x} style={{ left: k.x }}>{k.words}</span>)}
            {line.quiet.map((q) => <i key={q.from} style={{ left: q.left * wide, width: (q.right - q.left) * wide, height: tall + 26 }} title={`Nothing was recorded for ${duration(q.to - q.from)}.`}><em>{duration(q.to - q.from)}</em></i>)}
          </div>
        </div>
      </div>
    </div>
  );
}
type Bar = ReturnType<typeof lanes>[number]["bars"][number];
/** Bars that would be thinner than a hair are drawn as one, and only those in view are drawn at all. */
function bars(all: readonly Bar[], line: Scale, wide: number, [from, to]: readonly [number, number], now: number): { x: Bar; left: number; width: number; more?: number; bad?: boolean }[] {
  const out: { x: Bar; left: number; width: number; more?: number; bad?: boolean }[] = [], last = new Map<number, { x: Bar; left: number; width: number; more?: number; bad?: boolean }>();
  for (const x of all) {
    const a = line.at(x.start!), b = line.at(x.end ?? now);
    if (b < from || a > to) continue;
    const left = a * wide, width = Math.max(3, (b - a) * wide - 1), had = last.get(x.row);
    if (had && width <= 4 && left < had.left + had.width + 1 && had.width < 40) { had.more = (had.more ?? 1) + 1; had.width = Math.max(had.width, left + width - had.left); had.bad ||= x.state === "failed"; continue; }
    const bar = { x, left, width, bad: x.state === "failed" };
    out.push(bar); if (width <= 4) last.set(x.row, bar); else last.delete(x.row);
  }
  return out;
}
function ticks(line: Scale, wide: number, view: { left: number; wide: number }): { x: number; words: string }[] {
  const out: { x: number; words: string }[] = [], n = Math.floor(wide / 130);
  for (let i = Math.max(0, Math.floor(view.left / 130) - 1); i <= n && i * 130 < view.left + view.wide + 130; i++) {
    const x = i * 130;
    if (line.quiet.some((q) => x > q.left * wide - 80 && x < q.right * wide + 4)) continue;
    // The scale only runs one way, so the time at a place is found by halving.
    let lo = line.from, hi = line.to;
    for (let k = 0; k < 40; k++) { const mid = (lo + hi) / 2; if (line.at(mid) * wide < x) lo = mid; else hi = mid; }
    out.push({ x, words: `+${duration(lo - line.from)}` });
  }
  return out;
}

const MANY = 6;
function MapView({ t, chosen, choose, correct }: { t: Trajectory; chosen: string; choose: (id: string) => void; correct?: TrajectoryViewProps["correct"] }) {
  const x = t.things.find((y) => y.id === chosen) ?? t.things.find((y) => y.kind === "purpose"), id = x?.id ?? "";
  const near = useMemo(() => around(t, id), [t, id]), way = useMemo(() => lineage(t, id), [t, id]), [wide, setWide] = useState<ReadonlySet<string>>(new Set());
  if (!x) return <Nothing title="Nothing is selected" hint="Choose a step to see what led to it." />;
  const side = (all: typeof near.before, n: 0 | 1) => (
    <div className={n ? "tj-near is-before" : "tj-near is-after"}>
      <h4>{n ? "Led here" : "Led to"}</h4>
      {!all.length && <p className="tj-quiet">{n ? "Nothing recorded led to this." : "Nothing recorded came of this."}</p>}
      {all.map(({ kind, out, all: these }) => {
        const key = `${id}/${n}/${kind}/${out}`, shown = wide.has(key) ? these : these.slice(0, MANY);
        return (
          <section key={key}>
            <h5>{LINK[kind][out ? 0 : 1]}</h5>
            {shown.map((near) => <Near key={near.link.id} near={near} choose={choose} correct={correct} />)}
            {these.length > shown.length && <button type="button" className="tj-more" onClick={() => setWide(new Set([...wide, key]))}>{`Show ${count(these.length - shown.length)} more`}</button>}
          </section>
        );
      })}
    </div>
  );
  return (
    <div className="tj-map">
      <Way way={way} x={x} choose={choose} />
      <div className="tj-map-cols">
        {side(near.before, 1)}
        <div className={cx("tj-focus", `is-${x.state ?? "none"}`)}><span className="tj-focus-kind"><Glyph name={GLYPH[x.kind] ?? "tag"} />{KIND[x.kind]}</span><b>{x.title}</b>{x.state && <span className="tj-state"><Dot state={x.state} />{STATE[x.state]}</span>}{x.note && <p>{x.note}</p>}</div>
        {side(near.after, 0)}
      </div>
    </div>
  );
}
function Way({ way, x, choose }: { way: readonly Thing[]; x: Thing; choose: (id: string) => void }) {
  if (!way.length) return x.kind === "purpose" ? null : <p className="tj-way tj-quiet">No recorded way back to the purpose.</p>;
  return <nav className="tj-way" aria-label="The way back to the purpose">{[...way].reverse().map((y) => <span key={y.id}><button type="button" onClick={() => choose(y.id)} title={y.title}>{y.kind === "purpose" ? "Purpose" : y.title}</button><Glyph name="next" /></span>)}<b>{x.title}</b></nav>;
}
function Near({ near: { link, thing }, choose, correct }: { near: Neighbour; choose: (id: string) => void; correct?: TrajectoryViewProps["correct"] }) {
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState(""), open = correct && (link.basis === "inferred" || link.basis === "proposed") && !link.corrected;
  const say = async (verdict: "confirmed" | "rejected") => { setBusy(true); setProblem(""); try { await correct!(link, verdict); } catch (e) { setProblem(e instanceof Error ? e.message : "This could not be recorded."); } setBusy(false); };
  return (
    <div className={`tj-link b-${link.corrected ? "observed" : link.basis}`}>
      <button type="button" onClick={() => choose(thing.id)}><Dot state={thing.state} /><span>{thing.title}</span><small>{KIND[thing.kind]}</small></button>
      {(link.basis !== "observed" && link.basis !== "declared" || link.corrected) && <p>{link.corrected ? "Confirmed by a person." : `${BASIS[link.basis]}. ${link.why ?? ""}`}{open && <span className="tj-say"><button type="button" disabled={busy} onClick={() => void say("confirmed")}>Right</button><button type="button" disabled={busy} onClick={() => void say("rejected")}>Wrong</button></span>}</p>}
      {problem && <p role="alert" className="tj-problem">{problem}</p>}
    </div>
  );
}

const VERDICT: Readonly<Record<Outcome["verdict"], string>> = { met: "Borne out", contradicted: "Contradicted", unseen: "Nobody looked", changed: "Changed since" };
function Expected({ t, choose, chosen }: { t: Trajectory; choose: (id: string) => void; chosen: string | undefined }) {
  const all = useMemo(() => outcomes(t), [t]);
  if (!all.length) return <Nothing title="Nothing was expected in words" hint="When work starts with requirements, each one is shown here beside what was seen." />;
  const n = (v: Outcome["verdict"]) => all.filter((o) => o.verdict === v).length;
  return (
    <div className="tj-expected">
      <p className="tj-sum">{(["contradicted", "changed", "unseen", "met"] as const).filter(n).map((v) => <span key={v} className={`v-${v}`}>{`${n(v)} ${VERDICT[v].toLocaleLowerCase()}`}</span>)}</p>
      <table>
        <thead><tr><th scope="col">Expected</th><th scope="col">Observed</th><th scope="col">So far</th></tr></thead>
        <tbody>{[...all].sort((a, b) => ORDER[a.verdict] - ORDER[b.verdict]).map((o) => (
          <tr key={o.id} className={o.id === chosen ? "is-chosen" : undefined}>
            <td><button type="button" onClick={() => choose(o.id)}>{o.expected}</button></td>
            <td>{o.by.length ? o.by.map((x) => <button key={x.id} type="button" onClick={() => choose(x.id)}>{x.note ?? x.title}</button>) : <span className="tj-quiet">{o.observed}</span>}</td>
            <td><span className={`tj-verdict v-${o.verdict}`}>{VERDICT[o.verdict]}</span></td>
          </tr>
        ))}</tbody>
      </table>
      <p className="tj-quiet">An agent saying that its own work is done does not count as someone having looked.</p>
    </div>
  );
}
const ORDER: Readonly<Record<Outcome["verdict"], number>> = { contradicted: 0, changed: 1, unseen: 2, met: 3 };

function Compare({ t, all, read }: { t: Trajectory; all: readonly TrajectorySummary[]; read: NonNullable<TrajectoryViewProps["read"]> }) {
  const [other, setOther] = useState<Trajectory>(), [problem, setProblem] = useState(""), [busy, setBusy] = useState(false), wanted = useRef(""), pick = useId();
  const choices = all.filter((x) => x.id !== t.id), c = useMemo(() => (other ? compare(t, other) : undefined), [t, other]);
  const choose = async (id: string) => {
    wanted.current = id; setProblem(""); setOther(undefined);
    if (!id) return;
    setBusy(true);
    try { const got = await read(id); if (wanted.current === id) setOther(got); } catch (e) { if (wanted.current === id) setProblem(e instanceof Error ? e.message : "It could not be read."); }
    if (wanted.current === id) setBusy(false);
  };
  if (!choices.length) return <Nothing title="Nothing to compare with yet" hint="When a second piece of work is on record, you can put the two side by side here." />;
  return (
    <div className="tj-compare">
      <label htmlFor={pick}>Compare with</label>
      <select id={pick} defaultValue="" onChange={(e) => void choose(e.target.value)}>
        <option value="">Choose another trajectory</option>
        {choices.map((x) => <option key={x.id} value={x.id}>{`${x.title} (${[STATE[x.state].toLocaleLowerCase(), x.end && clock(x.end, true)].filter(Boolean).join(", ")})`}</option>)}
      </select>
      {busy && <p role="status" className="tj-quiet">Reading the other trajectory…</p>}
      {problem && <p role="alert" className="tj-problem">{problem}</p>}
      {c && other && <>
        <p className={cx("tj-says", !c.fair && "is-unfair")}>{c.says}</p>
        <table>
          <thead><tr><th scope="col" /><th scope="col">{t.title}<small>This one</small></th><th scope="col">{other.title}<small>The other</small></th></tr></thead>
          {c.differs.length > 0 && <tbody><tr className="tj-group"><th scope="rowgroup" colSpan={3}>Conditions that were not the same</th></tr>{c.differs.map((d) => <tr key={d.name} className={d.breaks ? "is-breaking" : undefined}><th scope="row">{d.name}</th><td>{d.a}</td><td>{d.b}</td></tr>)}</tbody>}
          <tbody><tr className="tj-group"><th scope="rowgroup" colSpan={3}>What was measured</th></tr>{c.measures.map((m) => <tr key={m.name}><th scope="row">{m.name}</th><td className={m.better === "a" ? "is-better" : undefined}>{m.a}</td><td className={m.better === "b" ? "is-better" : undefined}>{m.b}</td></tr>)}</tbody>
        </table>
      </>}
    </div>
  );
}

function Nothing({ title, hint, children }: { title: string; hint: string; children?: ReactNode }) {
  return <div className="tj-nothing"><b>{title}</b><p>{hint}</p>{children}</div>;
}

function Detail({ t, x, close, choose, props, toMap, onMap }: { t: Trajectory; x: Thing; close: () => void; choose: (id: string) => void; props: TrajectoryViewProps; toMap: () => void; onMap: boolean }) {
  const who = t.actors.find((a) => a.id === x.actor), { open, step, fork, act } = props, [whole, setWhole] = useState<{ id: string; sent?: string; got?: string; problem?: string }>(), key = `${t.id}/${x.id}`, full = whole?.id === key ? whole : undefined;
  const cut = [x.sent, x.got].some((y) => y?.endsWith(" more characters")) && x.record?.eventId && step, gaps = t.gaps.filter((g) => g.about === x.id), cameOf = useMemo(() => around(t, x.id).after.filter((g) => g.kind === "changed" || g.kind === "returned" || g.kind === "delegated").flatMap((g) => g.all).slice(0, 5), [t, x.id]);
  const more = async () => { try { setWhole({ id: key, ...(await step!(x.record!)) }); } catch (e) { setWhole({ id: key, problem: e instanceof Error ? e.message : "It could not be read." }); } };
  const text = (name: string, words: string | undefined) => (words ? <section><h4>{name}</h4><pre tabIndex={0} aria-label={name}>{words}</pre></section> : null);
  return (
    <aside className="tj-detail" aria-label="Selected step">
      <header><span className="tj-focus-kind"><Glyph name={GLYPH[x.kind] ?? "tag"} />{KIND[x.kind]}</span><button type="button" className="tj-icon" onClick={close} aria-label="Close details"><Glyph name="close" /></button></header>
      <div className="tj-detail-body">
        <h3>{x.title}</h3>
        <p className="tj-facts-line">{x.state && <span className="tj-state"><Dot state={x.state} />{STATE[x.state]}</span>}{who && <span>{who.name}</span>}{took(x) && <span>{took(x)}</span>}{x.tokensIn !== undefined && <span>{`${count(x.tokensIn)} in, ${count(x.tokensOut ?? 0)} out`}</span>}{x.tokens !== undefined && <span>{`${count(x.tokens)} tokens`}</span>}{x.costUsd !== undefined && <span>{money(x.costUsd)}</span>}</p>
        {x.note && <p className={x.state === "failed" ? "tj-problem" : undefined}>{x.note}</p>}
        {act?.(x)}
        <div className="tj-acts">
          {x.open && open && <button type="button" onClick={() => open(x.open!)}>{{ file: "Open file", conversation: "Open conversation", assignment: "Open in Teams", task: "Open task", assurance: "Open in Assurance" }[x.open.kind]}</button>}
          {!onMap && <button type="button" onClick={toMap}>What led here</button>}
          {x.kind === "message" && x.record?.runId && fork && <button type="button" onClick={() => fork(x)} title="A new conversation with everything up to this message. This one stays as it is.">Continue from here</button>}
        </div>
        {gaps.map((g) => <p key={g.id} className="tj-gap"><Glyph name="gaps" />{g.words}</p>)}
        {text(x.kind === "request" ? "Last message sent" : x.kind === "tool" || x.kind === "check" ? "Given" : "In full", (x.sent && full?.sent) || x.sent)}
        {/* At an earlier moment nothing had come back yet, so the whole text does not show it either. */}
        {text(x.kind === "request" ? "Answer" : "Came back", (x.got && full?.got) || x.got)}
        {full?.problem && <p role="alert" className="tj-problem">{full.problem}</p>}
        {cut && (!full || full.problem) && <button type="button" className="tj-more" onClick={() => void more()}>{full ? "Try again" : "Show the whole text"}</button>}
        {!onMap && cameOf.length > 0 && <section><h4>Led to</h4>{cameOf.map((n) => <button type="button" key={n.link.id} className="tj-go" onClick={() => choose(n.thing.id)}><Dot state={n.thing.state} />{n.thing.title}</button>)}</section>}
        <section><h4>Record</h4><dl>{x.start !== undefined && <><dt>Began</dt><dd>{clock(x.start, true)}</dd></>}{x.facts?.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}{x.record?.runId && <><dt>Run</dt><dd><code>{x.record.runId}</code></dd></>}{x.record?.eventId && <><dt>Event</dt><dd><code>{x.record.eventId}</code></dd></>}</dl></section>
      </div>
    </aside>
  );
}

const TABS: readonly (readonly [TrajectoryTab, string])[] = [["story", "Story"], ["time", "Timeline"], ["map", "Map"], ["expected", "Expected"], ["compare", "Compare"], ["reuse", "Reuse"]];
export function TrajectoryView(props: TrajectoryViewProps) {
  const { trajectory: full, loading, problem, retry, all = [], read, reuse } = props;
  const [own, setOwn] = useState<TrajectoryTab>("story"), asked = props.tab ?? own, tab = (asked === "compare" && !read) || (asked === "reuse" && !reuse) ? "story" : asked, setTab = (next: TrajectoryTab) => { setOwn(next); props.onTab?.(next); };
  const [chosen, setChosen] = useState<string | undefined>(props.selected), [words, setWords] = useState(""), [upTo, setUpTo] = useState<number>(), base = useId(), root = useRef<HTMLElement>(null);
  const id = full?.id;
  useEffect(() => { setChosen(props.selected); setWords(""); setUpTo(undefined); }, [id, props.selected]);
  const steps = useMemo(() => (full ? moments(full) : []), [full]);
  const t = useMemo(() => (full && upTo !== undefined ? asOf(full, upTo) : full), [full, upTo]);
  const line = useMemo(() => (full ? scale(full) : undefined), [full]), sum = useMemo(() => (t ? totals(t) : undefined), [t]);
  const found = useMemo(() => (t && words.trim() ? new Set(search(t, words).map((x) => x.id)) : undefined), [t, words]);
  const choose = useCallback((to: string) => setChosen(to), []);
  if (!full || !t || !line || !sum) {
    return <section className="tj"><div className="tj-nothing" role={problem ? "alert" : "status"}>{problem ? <><b>This trajectory could not be read</b><p>{problem}</p>{retry && <button type="button" onClick={retry}>Try again</button>}</> : loading ? <p>Reading the records…</p> : <><b>No trajectory yet</b><p>Send a message, or give a team an objective. What happens is shown here as it happens.</p></>}</div></section>;
  }
  const x = t.things.find((y) => y.id === chosen), at = upTo === undefined ? steps.length - 1 : Math.max(0, steps.findLastIndex((s) => s <= upTo)), shown = TABS.filter(([k]) => (k !== "compare" || read) && (k !== "reuse" || reuse));
  const failed = t.things.find((y) => y.state === "failed" && (y.kind === "tool" || y.kind === "check" || y.kind === "request" || y.kind === "run")), needs = t.things.findLast((y) => (y.state === "blocked" && !t.things.some((z) => z.inside === y.id && z.state === "blocked")) || (y.kind === "decision" && y.state === "waiting"));
  const onTabKey = (e: KeyboardEvent) => {
    const i = shown.findIndex(([k]) => k === tab), next = e.key === "ArrowRight" ? shown[(i + 1) % shown.length] : e.key === "ArrowLeft" ? shown[(i - 1 + shown.length) % shown.length] : undefined;
    if (!next) return;
    e.preventDefault(); setTab(next[0]); document.getElementById(`${base}-${next[0]}`)?.focus();
  };
  return (
    <section className={cx("tj", x && tab !== "reuse" && tab !== "compare" && "has-detail")} aria-label="Trajectory" ref={root} onKeyDown={(e) => { if (e.key === "/" && !(e.target as HTMLElement).closest("input,textarea,select")) { e.preventDefault(); root.current?.querySelector<HTMLInputElement>(".tj-find input")?.focus(); } if (e.key === "Escape" && chosen && !e.defaultPrevented) { e.stopPropagation(); setChosen(undefined); } }}>
      <header className="tj-head">
        <div className="tj-title">
          <h2 title={full.terms.objective}>{full.title}</h2>
          <p>
            {needs ? <button type="button" className="tj-state" onClick={() => choose(needs.id)}><Dot state="blocked" />Needs a person</button> : <span className="tj-state"><Dot state={t.state} />{STATE[t.state]}</span>}
            {sum.took !== undefined && <span>{duration(sum.took)}</span>}
            <span>{`${t.actors.filter((a) => a.kind !== "person" && a.kind !== "system").map((a) => a.name).join(", ")}`}</span>
            {(sum.requests > 0 || sum.tokens > 0) && <span title={sum.unmeasured ? `${count(sum.unmeasured)} of ${count(sum.requests)} answers came without a token count.` : undefined}>{`${count(sum.tokens)} tokens${sum.unmeasured ? ", not all counted" : ""}`}</span>}
            {sum.costUsd !== undefined && <span>{`${money(sum.costUsd)}${sum.unpriced ? ", partly" : ""}`}</span>}
            {failed && <button type="button" className="is-bad" onClick={() => choose(failed.id)}>{`${count(sum.failures || 1)} failed`}</button>}
            {t.gaps.length > 0 && <details className="tj-gaps"><summary>{`${count(t.gaps.length)} ${t.gaps.length === 1 ? "gap" : "gaps"} in the records`}</summary><ul>{t.gaps.slice(0, 40).map((g) => <li key={g.id}>{g.about && t.things.some((y) => y.id === g.about) ? <button type="button" onClick={() => choose(g.about!)}>{g.words}</button> : g.words}</li>)}</ul></details>}
          </p>
        </div>
      </header>
      <div className="tj-bar-row">
      <div className="tj-tabs" role="tablist" aria-label="Ways to look at this trajectory" onKeyDown={onTabKey}>
        {shown.map(([k, name]) => <button key={k} id={`${base}-${k}`} type="button" role="tab" aria-selected={tab === k} aria-controls={`${base}-panel`} tabIndex={tab === k ? 0 : -1} onClick={() => setTab(k)}>{name}</button>)}
      </div>
      <label className="tj-find"><Glyph name="find" /><input type="search" value={words} onChange={(e) => setWords(e.target.value)} placeholder="Find a step" aria-label="Find a step" />{found && <span role="status">{count(found.size)}</span>}</label>
      </div>
      <div className="tj-main">
        <div className="tj-panel" role="tabpanel" id={`${base}-panel`} aria-labelledby={`${base}-${tab}`}>
          {tab === "story" && <Story t={t} line={line} chosen={chosen} choose={choose} found={found} />}
          {tab === "time" && <Time t={t} line={line} now={upTo ?? line.to} chosen={chosen} choose={choose} found={found} />}
          {tab === "map" && <MapView t={t} chosen={chosen ?? "purpose"} choose={choose} correct={props.correct} />}
          {tab === "expected" && <Expected t={t} choose={choose} chosen={chosen} />}
          {tab === "compare" && read && <Compare key={full.id} t={full} all={all} read={read} />}
          {tab === "reuse" && reuse}
        </div>
        {x && tab !== "reuse" && tab !== "compare" && <Detail t={t} x={x} close={() => setChosen(undefined)} choose={choose} props={props} toMap={() => setTab("map")} onMap={tab === "map"} />}
      </div>
      {steps.length > 1 && tab !== "compare" && tab !== "reuse" && (
        <footer className={cx("tj-moment", upTo !== undefined && "is-past")}>
          <input type="range" min={0} max={steps.length - 1} value={at} aria-label="Moment" aria-valuetext={upTo === undefined ? "Everything recorded" : `As recorded by ${clock(steps[at]!)}`} onChange={(e) => { const n = Number(e.target.value); setUpTo(n >= steps.length - 1 ? undefined : steps[n]); }} style={{ "--at": `${(at / (steps.length - 1)) * 100}%` } as CSSProperties} />
          <span role="status">{upTo === undefined ? (full.folded ? `Everything recorded, without ${count(full.folded)} early steps that worked` : "Everything recorded") : `As recorded by ${clock(steps[at]!)}. Nothing runs again.`}</span>
          {upTo !== undefined && <button type="button" onClick={() => setUpTo(undefined)}>Show everything</button>}
        </footer>
      )}
    </section>
  );
}

const when = (x: TrajectorySummary) => x.end ?? x.start;
const day = (x: TrajectorySummary): string => {
  const at = when(x), now = new Date(), midnight = (back: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - back).getTime();
  return at === undefined ? "No time on record" : at >= midnight(0) ? "Today" : at >= midnight(1) ? "Yesterday" : new Date(at).toLocaleDateString(undefined, { dateStyle: "long" });
};

/** How it stands, in the words its row shows. */
const stands = (x: TrajectorySummary): string => (x.settled === "accepted" ? "Accepted" : x.settled === "revision" ? "Sent back" : STATE[x.state]);
/** Every piece of work on record, newest first. What has no time comes last. */
export function TrajectoryList({ title = "Trajectories", all, problem, onPick, retry }: { readonly title?: string; readonly all: readonly TrajectorySummary[] | undefined; readonly problem: string; readonly onPick: (id: string) => void; readonly retry: () => void }) {
  const [words, setWords] = useState(""), [only, setOnly] = useState<"all" | "now" | "person" | "failed">("all"), [shown, setShown] = useState(60);
  const match = useMemo(() => {
    const want = words.toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return (all ?? []).filter((x) => (only === "all" || (only === "now" ? x.state === "running" || x.state === "waiting" : only === "person" ? x.state === "blocked" : x.state === "failed" || x.settled === "revision"))
      && want.every((w) => `${x.title} ${x.actors.join(" ")} ${STATE[x.state]} ${stands(x)}`.toLocaleLowerCase().includes(w))).sort((a, b) => (when(b) ?? -Infinity) - (when(a) ?? -Infinity) || 0);
  }, [all, words, only]);
  if (problem) return <div className="tjl"><div className="tjl-empty" role="alert"><b>The records could not be read</b><p>{problem}</p><button type="button" onClick={retry}>Try again</button></div></div>;
  if (!all) return <div className="tjl"><div className="tjl-empty" role="status"><p>Reading the records…</p></div></div>;
  return (
    <div className="tjl">
      <header>
        <h2>{title}</h2>
        <input type="search" value={words} onChange={(e) => { setWords(e.target.value); setShown(60); }} placeholder="Find work" aria-label="Find work" />
        <div role="group" aria-label="Show">{([["all", "All"], ["now", "Under way"], ["person", "Needs a person"], ["failed", "Failed"]] as const).map(([k, name]) => <button key={k} type="button" aria-pressed={only === k} onClick={() => { setOnly(k); setShown(60); }}>{name}</button>)}</div>
      </header>
      {match.length === 0 ? <div className="tjl-empty"><b>{all.length ? "Nothing matches" : "No work on record yet"}</b><p>{all.length ? "Try fewer words, or show all." : "Send a message, or give a team an objective. It appears here as it happens."}</p></div> : (
        <ul>
          {match.slice(0, shown).map((x, n) => (
            <li key={x.id}>{day(x) !== (n ? day(match[n - 1]!) : "") && <h3 className="tjl-day">{day(x)}</h3>}<button type="button" onClick={() => onPick(x.id)}>
              <span className={`tj-dot is-${x.state}`} aria-hidden="true" />
              <span className="tjl-title">{x.title}</span>
              <span className="tjl-who">{x.kind === "gauntlet" ? "Gauntlet run" : x.kind === "verification" ? "Verification" : x.actors.join(", ") || "Task"}</span>
              <span className="tjl-state">{stands(x)}</span>
              <time dateTime={when(x) ? new Date(when(x)!).toISOString() : undefined} title={when(x) ? new Date(when(x)!).toLocaleString() : undefined}>{when(x) ? new Date(when(x)!).toLocaleTimeString(undefined, { timeStyle: "short" }) : ""}</time>
            </button></li>
          ))}
          {match.length > shown && <li><button type="button" className="tjl-more" onClick={() => setShown(shown + 120)}>{`Show ${Math.min(120, match.length - shown)} more of ${match.length}`}</button></li>}
        </ul>
      )}
    </div>
  );
}
