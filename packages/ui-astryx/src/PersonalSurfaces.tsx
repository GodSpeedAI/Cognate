/** @jsxImportSource react */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Glyph } from "./glyphs.tsx";
import { commandsOf, describeSurface, namesOf, readSurfaceText, surfaceCss, surfaceGuide, surfacesIn, type Kept, type PanelBlock, type PersonalSurface, type SurfaceCommand, type SurfaceHost } from "./personal-surface.ts";

type Offer = { raw: string; source: string };
/** `base` is the kept version the previewed words were written against. */
type Trying = Offer & { surface: PersonalSurface; base: number };
/** An edit in progress: whose source it is, and the version it started from. */
type Edit = { name: string; base: number };
export type SurfaceOptions = {
  endpoint: { url: string; token?: string | undefined };
  host: SurfaceHost;
  /** The agent's replies on screen, oldest first. */
  replies: readonly { source: string; text: string }[];
  /** Puts words in the composer. The person sends them. */
  onAsk: (text: string) => void;
  /** What the text size applies to. */
  reading: string;
  starters?: readonly PersonalSurface[];
  /** The host tells its agents how to write a surface, so the person's message holds only their own words. */
  taught?: boolean;
  /** Said while an agent writes one, so the wait is seen. */
  asking?: string;
  /** What came of asking, when it was not a surface. */
  told?: string;
};
const DISMISSED = "cognate-surface-dismissed", channel = "cognate-surfaces";
const same = (raw: string) => { try { return JSON.stringify(JSON.parse(raw)); } catch { return raw; } };

/** Keeps the person's surfaces applied, live. A kept change shows here at once and in every other window of this browser. */
export function usePersonalSurfaces({ endpoint, host, replies, onAsk, reading, starters = [], taught = false, asking = "", told = "" }: SurfaceOptions) {
  const [kept, setKept] = useState<Kept[]>([]), [trying, setTrying] = useState<Trying | null>(null), [plain, setPlain] = useState(false);
  const [note, setNote] = useState(""), [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem(DISMISSED) ?? "[]"); } catch { return []; } });
  const say = (text: string) => onAsk(taught ? text : `${text}\n\n${surfaceGuide(host)}`);
  const names = useMemo(() => namesOf(host), [Object.keys(host.parts).join(), Object.keys(host.actions).join(), Object.keys(host.lists).join()]);
  const latest = useRef(host); latest.current = host;
  const { url, token } = endpoint;
  const call = useCallback((init?: RequestInit) => fetch(url, { cache: "no-store", ...init, headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...init?.headers } }), [url, token]);
  // Only the newest read may speak: an older answer can arrive after a change it does not know about.
  const asked = useRef(0);
  const refresh = useCallback(async () => {
    const mine = ++asked.current;
    const r = await call().catch(() => undefined), read = r?.ok ? await r.json().catch(() => undefined) : undefined;
    if (mine !== asked.current) return;
    if (read) setKept(read); else setNote("Your surfaces could not be read. The interface is as it was made.");
  }, [call]);
  useEffect(() => {
    void refresh();
    const bus = typeof BroadcastChannel === "undefined" ? undefined : new BroadcastChannel(channel);
    if (bus) bus.onmessage = () => void refresh();
    return () => bus?.close();
  }, [refresh]);
  // Versions this window moved on without changing the words, so an open draft is not taken for stale.
  const moved = useRef(new Map<string, number>());
  const save = async (body: Record<string, unknown>, done: string, name = String(body.name ?? "")): Promise<boolean> => {
    setBusy(true);
    const r = await call({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => undefined);
    if (r?.ok && (body.op === "keep" || body.op === "set")) {
      const now = ((await r.json().catch(() => undefined)) as { version?: number } | undefined)?.version;
      if (now) moved.current.set(`${name}@${body.version}`, now);
    }
    const why = r?.ok ? "" : ((await r?.json().catch(() => undefined)) as { message?: string } | undefined)?.message ?? "It was not saved. Check the connection and try again.";
    await refresh();
    setNote(why || done); setBusy(false);
    if (!why && typeof BroadcastChannel !== "undefined") { const bus = new BroadcastChannel(channel); bus.postMessage(0); bus.close(); }
    return !why;
  };

  const read = useMemo(() => kept.map((k) => ({ ...k, ...readSurfaceText(k.raw, names) })), [kept, names]);
  const active = useMemo(() => {
    if (plain) return [];
    const on = read.flatMap((k) => (k.on && k.surface && k.name !== trying?.surface.name ? [k.surface] : []));
    return trying ? [...on, trying.surface] : on;
  }, [read, trying, plain]);

  // Adopted sheets are allowed under both apps' content policies, where an inline style element is not.
  useLayoutEffect(() => {
    const css = surfaceCss(active, latest.current, reading);
    if (!css) return;
    const sheet = new CSSStyleSheet(); sheet.replaceSync(css);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    return () => { document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet); };
  }, [active, reading]);
  const theme = active.reduce<string | undefined>((t, s) => s.look?.theme ?? t, undefined);
  useLayoutEffect(() => {
    if (!theme) return;
    // The app's own shell may carry the theme too, so each place that names one is set and then put back.
    const at = [document.documentElement, ...document.querySelectorAll<HTMLElement>("body [data-theme]")], was = at.map((e) => e.dataset.theme);
    const system = theme === "system" ? matchMedia("(prefers-color-scheme: dark)") : undefined;
    const paint = () => { for (const e of at) e.dataset.theme = (system ? system.matches : theme === "dark") ? "dark" : "light"; };
    paint();
    // "system" means whatever the system says now, so it is followed while the surface is on.
    system?.addEventListener("change", paint);
    return () => { system?.removeEventListener("change", paint); at.forEach((e, i) => { if (was[i] === undefined) delete e.dataset.theme; else e.dataset.theme = was[i]; }); };
  }, [theme]);

  const run = (c: SurfaceCommand) => (c.do !== undefined ? latest.current.actions[c.do]?.run() : onAsk(c.ask));
  const commands = useMemo(() => commandsOf(active), [active]);
  const act = useRef({ commands, run }); act.current = { commands, run };
  useEffect(() => {
    const press = (e: KeyboardEvent) => {
      if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey || e.repeat) return;
      const key = /^(?:Key|Digit)([A-Z0-9])$/.exec(e.code)?.[1];
      if (key === "0") { e.preventDefault(); setPlain((p) => !p); return; }
      const hit = key && act.current.commands.find((c) => c.keys === "Alt+Shift+" + key);
      if (hit) { e.preventDefault(); act.current.run(hit); }
    };
    addEventListener("keydown", press);
    return () => removeEventListener("keydown", press);
  }, []);
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !kept.length) return;
    started.current = true;
    const first = active.find((s) => s.start)?.start;
    if (first) latest.current.actions[first]?.run();
  }, [kept, active]);

  // The newest surface an agent wrote that the person has neither kept nor put aside.
  const offer = useMemo<Offer | undefined>(() => {
    const mine = new Set([...kept.map((k) => same(k.raw)), ...dismissed]);
    for (const r of [...replies].reverse()) { const raw = surfacesIn(r.text).at(-1); if (raw) return mine.has(same(raw)) ? undefined : { raw, source: r.source }; }
  }, [replies, kept, dismissed]);
  const putAside = (raw: string) => setDismissed((d) => { const next = [...d, same(raw)].slice(-50); try { localStorage.setItem(DISMISSED, JSON.stringify(next)); } catch { /* private window: it is offered again next time */ } return next; });
  const versionOf = (name: string) => kept.find((k) => k.name === name && !k.from)?.version ?? 0;
  const keep = async (t: Trying) => { if (await save({ op: "keep", raw: t.raw, origin: t.source, version: t.base }, `${t.surface.name} is kept.`, t.surface.name)) setTrying((now) => (now === t ? null : now)); };
  const attempt = (o: Offer, edit?: Edit) => {
    const r = readSurfaceText(o.raw, names);
    if (!r.surface) return;
    let base = edit?.name === r.surface.name ? edit.base : versionOf(r.surface.name);
    for (let next; (next = moved.current.get(`${r.surface.name}@${base}`)) !== undefined && next > base; ) base = next;
    setPlain(false); setTrying({ ...o, surface: r.surface, base }); setNote("");
  };

  const shown: Offer | undefined = trying ?? offer, seen = shown && readSurfaceText(shown.raw, names);
  const bar = plain && (kept.some((k) => k.on) || trying) ? (
    <div className="ps-bar" role="status"><Glyph name="board" /><p><b>Plain interface</b><span>Your surfaces are paused in this window.</span></p>
      <button type="button" className="ps-main" onClick={() => setPlain(false)}>Show surfaces</button></div>
  ) : shown && seen ? (
    <div className="ps-bar" role="status" data-on={trying ? "" : undefined}>
      <Glyph name="board" />
      {seen.surface ? <>
        <p><b>{seen.surface.name}</b><span>{describeSurface(seen.surface, host).join(". ") || seen.surface.purpose}</span></p>
        {trying ? <><button type="button" onClick={() => setTrying(null)}>Stop trying</button><button type="button" className="ps-main" disabled={busy} onClick={() => void keep(trying)}>{versionOf(trying.surface.name) ? "Keep the change" : "Keep"}</button></>
          : <><button type="button" onClick={() => putAside(shown.raw)}>Not now</button><button type="button" className="ps-main" onClick={() => attempt(shown)}>Try it</button></>}
      </> : <>
        <p><b>This surface cannot be used yet</b><span>{seen.problems[0]}{seen.problems.length > 1 ? ` And ${seen.problems.length - 1} more.` : ""}</span></p>
        <button type="button" onClick={() => putAside(shown.raw)}>Dismiss</button>
        <button type="button" className="ps-main" onClick={() => say(`Fix the surface you wrote. It cannot be used:\n${seen.problems.map((p) => "- " + p).join("\n")}`)}>Ask for a fix</button>
      </>}
    </div>
  ) : null;

  const panels = (place: "top" | "side"): ReactNode => {
    const here = active.flatMap((s) => (s.panels ?? []).filter((p) => p.place === place).map((p) => ({ s, p })));
    return here.length ? <div className="ps-panels" data-place={place}>{here.map(({ s, p }) => (
      <section key={s.name + p.title} className="ps-panel" aria-label={`${p.title}, from your surface ${s.name}`}>
        <header><h3>{p.title}</h3><span title="A surface you added">{s.name}</span></header>
        {p.blocks.map((b, i) => <Block key={i} block={b} host={host} run={run} />)}
      </section>
    ))}</div> : null;
  };
  const manager = <Manager {...{ read, host, starters, busy, note: told || note, names, asking, onAsk: say, plain, setPlain, trying }} tryIt={(raw, source, edit) => attempt({ raw, source }, edit)} save={save} stop={() => setTrying(null)} />;
  return { bar, top: panels("top"), side: panels("side"), manager, commands: commands.map((c) => ({ label: c.label, keys: c.keys, from: c.from, run: () => run(c) })) };
}

function Block({ block: b, host, run }: { block: PanelBlock; host: SurfaceHost; run: (c: SurfaceCommand) => void }) {
  if (b.kind === "text") return <p className="ps-text">{b.text}</p>;
  if (b.kind === "callout") return <p className="ps-callout" data-tone={b.tone}>{b.text}</p>;
  if (b.kind === "facts") return <dl className="ps-facts">{b.rows.map((r, i) => <div key={i}><dt>{r.label}</dt><dd>{r.count ? host.lists[r.count]?.items.length ?? 0 : r.value}</dd></div>)}</dl>;
  if (b.kind === "buttons") return <div className="ps-buttons">{b.commands.map((c, i) => <button type="button" key={i} title={c.keys?.replaceAll("+", " + ")} onClick={() => run(c)}>{c.label}</button>)}</div>;
  const items = host.lists[b.from]?.items ?? [], limit = b.limit ?? 5;
  if (!items.length) return <p className="ps-none">{b.empty ?? "Nothing here now."}</p>;
  return <>
    <ul className="ps-list">{items.slice(0, limit).map((i) => <li key={i.id}>{i.open ? <button type="button" onClick={i.open}><b>{i.label}</b>{i.detail && <span>{i.detail}</span>}</button> : <div><b>{i.label}</b>{i.detail && <span>{i.detail}</span>}</div>}</li>)}</ul>
    {items.length > limit && <p className="ps-none">{items.length - limit} more</p>}
  </>;
}

type ManagerProps = {
  read: (Kept & { surface: PersonalSurface | undefined; problems: string[] })[]; host: SurfaceHost; starters: readonly PersonalSurface[]; busy: boolean; note: string; asking: string; names: ReturnType<typeof namesOf>;
  onAsk: (t: string) => void; plain: boolean; setPlain: (on: boolean) => void; trying: Trying | null;
  tryIt: (raw: string, source: string, edit?: Edit) => void; stop: () => void; save: (body: Record<string, unknown>, done: string) => Promise<unknown>;
};
function Manager({ read, host, starters, busy, note, asking, names, onAsk, plain, setPlain, trying, tryIt, stop, save }: ManagerProps) {
  const [wish, setWish] = useState(""), [edit, setEdit] = useState<Edit>(), [draft, setDraft] = useState(""), [sure, setSure] = useState("");
  const id = useId(), open = edit?.name ?? "", problems = open ? readSurfaceText(draft, names).problems : [];
  const ask = () => { if (!wish.trim()) return; onAsk(`Make me a surface: ${wish.trim()}`); setWish(""); };
  const fresh = starters.filter((s) => !read.some((k) => k.name === s.name));
  return (
    <section className="ps" aria-labelledby={id}>
      <header><h3 id={id}>Surfaces</h3>
        <button type="button" className="ps-quiet" aria-pressed={plain} title="Alt + Shift + 0" onClick={() => setPlain(!plain)}>{plain ? "Show surfaces" : "Pause all"}</button></header>
      <p className="ps-lead">Shape this app to how you work. Say what you want and an agent writes it. You try it here before you keep it.</p>
      <form className="ps-ask" onSubmit={(e) => { e.preventDefault(); ask(); }}>
        <textarea aria-label="Describe a surface" rows={2} value={wish} maxLength={1500} placeholder="A calm evening look with my open tasks on top" onChange={(e) => setWish(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); ask(); } }} />
        <button type="submit" className="ps-main" disabled={!wish.trim() || !!asking}>Ask</button>
      </form>
      {(asking || note) && <p className="ps-note" role="status" data-busy={!!asking || undefined}>{asking || note}</p>}
      {read.length > 0 && <ul className="ps-mine">{read.map((k) => {
        const label = k.name, editing = open === label, said = k.surface ? describeSurface(k.surface, host) : [];
        return <li key={(k.from ?? "") + label} data-off={!k.on || undefined}>
          <div className="ps-row">
            <div><b>{label}</b><span>{k.surface?.purpose ?? k.problems[0]}</span>{said.length > 0 && <small>{said.join(". ")}{k.from ? `. Comes with ${k.from}` : ""}</small>}</div>
            {k.from ? <button type="button" className="ps-try" disabled={busy || !k.surface} onClick={() => tryIt(k.raw, `Comes with ${k.from}`)}>Try it</button> : <button type="button" role="switch" aria-checked={k.on} aria-label={label} className="ps-switch" disabled={busy} onClick={() => void save({ op: "set", name: label, on: !k.on, version: k.version }, `${label} is ${k.on ? "off" : "on"}.`)}><i /></button>}
          </div>
          {!k.from && <div className="ps-acts">
            <button type="button" onClick={() => onAsk(`Change my surface "${label}": \n\nIt is now:\n\`\`\`json\n${k.raw}\n\`\`\``)}>Ask for a change</button>
            <button type="button" aria-expanded={editing} onClick={() => { setEdit(editing ? undefined : { name: label, base: k.version }); setDraft(JSON.stringify(JSON.parse(k.raw), null, 2)); }}>Edit</button>
            {k.earlier > 0 && <button type="button" disabled={busy} onClick={() => void save({ op: "back", name: label, version: k.version }, `${label} is back to how it was.`)}>Step back</button>}
            {sure === label ? <><button type="button" className="ps-danger" disabled={busy} onClick={() => { setSure(""); void save({ op: "remove", name: label, version: k.version }, `${label} is removed.`); }}>Remove it</button><button type="button" onClick={() => setSure("")}>Cancel</button></>
              : <button type="button" onClick={() => setSure(label)}>Remove</button>}
          </div>}
          {editing && <div className="ps-edit">
            <textarea aria-label={`Source of ${label}`} aria-invalid={problems.length > 0} spellCheck={false} rows={12} value={draft} onChange={(e) => setDraft(e.target.value)} />
            {problems.length > 0 ? <ul role="alert">{problems.slice(0, 4).map((p) => <li key={p}>{p}</li>)}</ul> : null}
            <div className="ps-acts"><button type="button" disabled={problems.length > 0} onClick={() => tryIt(draft, "you", edit)}>Try it</button>{trying && <button type="button" onClick={stop}>Stop trying</button>}</div>
          </div>}
        </li>;
      })}</ul>}
      {fresh.length > 0 && <><h4>Ready to try</h4><ul className="ps-ready">{fresh.map((s) => <li key={s.name}><button type="button" aria-pressed={trying?.surface.name === s.name} onClick={() => trying?.surface.name === s.name ? stop() : tryIt(JSON.stringify(s), "built in")}><b>{s.name}</b><span>{s.purpose}</span></button></li>)}</ul></>}
    </section>
  );
}
