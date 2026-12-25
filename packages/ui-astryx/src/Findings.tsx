/** @jsxImportSource react */
// A claim beside what RealityTrace found when it looked. The person says what should be there; RealityTrace
// writes that down, looks, and says which way it points. A card shows that record and whether it still holds.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Book, Item } from "./composition.ts";
import { Glyph } from "./glyphs.tsx";
import { MOVED, useHostLink, type HostLink } from "./host-link.ts";
import type { NotebookEndpoint } from "./notebook-client.ts";

export type FindingSubject = { path: string; rootId?: string; environmentId?: string };
export type FindingCheck = { kind: "passage"; words: string; subject: FindingSubject } | { kind: "model"; source: string };
export type Finding = {
  id: string; claim: string; check: FindingCheck; at: string; digest: string; position: string; reliability: string;
  direction: "supports" | "contradicts" | "unknown"; now: "same" | "changed" | "gone" | "unread";
};
type Answer = { ok: boolean; message?: string; findings?: Finding[]; finding?: Finding; can?: { passage: boolean; model: boolean } };
export type FindingState = { all: Finding[]; can: { passage: boolean; model: boolean } | undefined; problem: string; look: (claim: string, check: FindingCheck) => Promise<Answer> };

const PRE = "record:evidence:";
export const findingRef = (id: string) => PRE + id;
export const findingOf = (text = "") => (text.startsWith(PRE) ? text.slice(PRE.length) : undefined);
const base = (path: string) => path.split(/[/\\]/).at(-1)!;
const when = (iso: string) => { const d = new Date(iso); return Number.isNaN(+d) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }); };

type Kept = { link?: HostLink; all: Finding[]; can: FindingState["can"]; problem: string };
const NOTHING: Kept = { all: [], can: undefined, problem: "" };
/** What RealityTrace has recorded for this person, read again when the page is looked at again. */
export function useFindings(endpoint: NotebookEndpoint | undefined, wanted: boolean): FindingState {
  const link = useHostLink(endpoint), { url, token } = link;
  const [kept, keep] = useState<Kept>(), { all, can, problem } = kept?.link === link ? kept : NOTHING;
  const call = useCallback(async (init: RequestInit = {}): Promise<Answer> => {
    if (!url) return { ok: false, message: "This workspace is not connected to RealityTrace." };
    const reply = await fetch(url, { ...init, headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...(init.body ? { "content-type": "application/json" } : {}) } }).catch(() => null);
    const body = (await reply?.json().catch(() => null)) as Answer | null | undefined;
    return body && typeof body === "object" ? body : { ok: false, message: reply?.status === 403 ? "You cannot check claims here." : "RealityTrace could not be reached." };
  }, [url, token]);
  const refresh = useCallback(async () => {
    if (!link.live) return;
    const turn = ++link.turn, reply = await call();
    if (!link.live || turn !== link.turn) return;
    keep((k) => reply.ok ? { link, all: reply.findings ?? [], can: reply.can, problem: "" }
      : { ...(k?.link === link ? k : NOTHING), link, problem: reply.message ?? "RealityTrace could not be reached." });
  }, [call, link]);
  useEffect(() => {
    if (!url || !wanted) return;
    void refresh();
    const again = () => { if (document.visibilityState === "visible") void refresh(); };
    window.addEventListener("focus", again);
    return () => { link.turn++; window.removeEventListener("focus", again); };
  }, [url, wanted, refresh, link]);
  const look = useCallback(async (claim: string, check: FindingCheck) => {
    const reply = await call({ method: "POST", body: JSON.stringify({ claim, check }) });
    if (!link.live) return { ok: false, message: MOVED };
    if (reply.ok && reply.finding) {
      const made = reply.finding;
      link.turn++;
      keep((k) => { const was = k?.link === link ? k : NOTHING; return { ...was, link, all: [...was.all.filter((f) => f.id !== made.id), made] }; });
    }
    return reply;
  }, [call, link]);
  return useMemo(() => ({ all, can, problem, look }), [all, can, problem, look]);
}

/** The outcome in the words of what was looked for, so it is not mistaken for a verdict on the claim's truth. */
export function outcome(f: Finding): string {
  if (f.direction === "unknown") return "No clear answer";
  const yes = f.direction === "supports";
  return f.check.kind === "model" ? (yes ? "DomainForge reads this model" : "DomainForge refuses this model") : yes ? "The words are there" : "The words are not there";
}
/** Why a record may no longer speak for what is on the page. */
export function lapsed(f: Finding, claim?: string, model?: string): string {
  if (f.now === "changed") return "The file has changed since.";
  if (f.now === "gone") return "The file is no longer there.";
  if (claim !== undefined && claim.trim() !== f.claim) return "The claim was reworded since.";
  if (f.check.kind === "model" && model !== undefined && model !== f.check.source) return "The model was changed since.";
  return f.now === "unread" ? "The file could not be read again just now." : "";
}

export function FindingCard({ id, state, claim, model, again, open }: { id: string; state: FindingState; claim: string | undefined; model?: string | undefined; again: ((f: Finding) => Promise<string>) | undefined; open: (() => void) | undefined }) {
  const f = state.all.find((x) => x.id === id), [busy, setBusy] = useState(false), [told, setTold] = useState("");
  if (!f) return <div className="cw-record cw-finding"><header><Glyph name="find" /><span>Evidence</span></header><p>{state.problem || (state.can ? "RealityTrace has no such record here." : "Reading RealityTrace’s record…")}</p></div>;
  const old = lapsed(f, claim, model);
  return (
    <div className="cw-record cw-finding" data-points={f.direction} data-old={!!old || undefined}>
      <header><Glyph name={f.direction === "supports" ? "check" : f.direction === "contradicts" ? "close" : "find"} /><span>{outcome(f)}</span></header>
      <p className="cw-looked">{f.check.kind === "passage" ? <>“{f.check.words.replace(/\s+/g, " ").trim()}”</> : `${f.check.source.trim().split("\n").length} lines of model`}</p>
      {old && <p className="cw-old">{old}</p>}
      {told && <p className="cw-old" role="alert">{told}</p>}
      <footer>
        {f.check.kind === "passage" && open ? <button type="button" className="cw-from" title={f.check.subject.path} onClick={open}>{base(f.check.subject.path)}</button> : <span>{f.check.kind === "passage" ? base(f.check.subject.path) : "This notebook"}</span>}
        <time dateTime={f.at} title={`Recorded by RealityTrace at ${f.position}. Reliability: ${f.reliability}. Text sha256 ${f.digest}`}>{when(f.at)}</time>
        {old && again && <button type="button" className="cw-tool" disabled={busy} onClick={() => { setBusy(true); setTold(""); void again(f).then(setTold).finally(() => setBusy(false)); }}>{busy ? "Checking…" : "Check again"}</button>}
      </footer>
    </div>
  );
}

type Option = { id: string; label: string; words: string; check: (words: string) => FindingCheck; model?: true };
/** The files and models already in this notebook, those connected to the claim first. */
export function checkable(book: Book, item: Item): Option[] {
  const near = new Set(book.links.flatMap((l) => (l.to === item.id ? [l.from] : l.from === item.id ? [l.to] : [])));
  const out = new Map<string, Option>();
  for (const i of [item, ...book.items.filter((x) => near.has(x.id)), ...book.items]) {
    const h = i.highlight, path = h?.path ?? (i.kind === "File" && !/^(record|surface):/.test(i.text) ? i.text : undefined);
    if (i.kind === "Model" && i.text.trim()) out.has(i.id) || out.set(i.id, { id: i.id, model: true, label: `${/^\s*(?:Entity|Resource)\s+"([^"]+)"/m.exec(i.text)?.[1] ?? "Domain"} model`, words: "", check: () => ({ kind: "model", source: i.text }) });
    else if (path) {
      const rootId = h?.rootId ?? i.resource?.rootId, environmentId = h?.environmentId ?? i.resource?.environmentId, key = JSON.stringify([environmentId ?? "", rootId ?? "", path]);
      if (!out.has(key)) out.set(key, { id: key, label: path, words: h ? i.text : "", check: (words) => ({ kind: "passage", words, subject: { path, ...(rootId ? { rootId } : {}), ...(environmentId ? { environmentId } : {}) } }) });
    }
  }
  return [...out.values()];
}

/** State what would show a claim, then look. */
export function CheckClaim({ item, book, state, done }: { item: Item; book: Book; state: FindingState; done: (f: Finding) => void }) {
  const options = useMemo(() => checkable(book, item).filter((o) => !o.model || state.can?.model !== false), [book, item, state.can]);
  const [chosen, choose] = useState(options[0]?.id ?? ""), option = options.find((o) => o.id === chosen) ?? options[0];
  const [typed, type] = useState<string>(), words = typed ?? option?.words ?? "", [busy, setBusy] = useState(false), [told, setTold] = useState("");
  const claim = item.text.trim(), earlier = state.all.filter((f) => f.claim === claim).reverse();
  async function submit() {
    if (!option) return;
    setBusy(true); setTold("");
    const reply = await state.look(claim, option.check(words));
    setBusy(false);
    if (reply.ok && reply.finding) done(reply.finding); else setTold(reply.message ?? "The check could not be recorded.");
  }
  if (state.problem) return <p className="cw-quiet" role="status">{state.problem}</p>;
  return (
    <>
      <blockquote className="cw-claimed">{claim.slice(0, 400)}</blockquote>
      {options.length ? (
        <form className="cw-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <label>Look in<select value={option!.id} onChange={(e) => { choose(e.target.value); type(undefined); }}>{options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}</select></label>
          {option!.model ? <p className="cw-quiet">DomainForge should read this model without errors.</p>
            : <label>These words should be there<textarea required rows={4} maxLength={20_000} value={words} onChange={(e) => type(e.target.value)} /></label>}
          <p className="cw-quiet">RealityTrace writes down what you expect, then looks and records what it finds. It shows what the {option!.model ? "model" : "file"} says, not whether that is right.</p>
          {told && <p role="alert" className="cw-old">{told}</p>}
          <footer><button type="submit" className="cw-tool cw-primary" disabled={busy || (!option!.model && !words.trim())}>{busy ? "Checking…" : "Check"}</button></footer>
        </form>
      ) : <p className="cw-quiet">Add an excerpt, a file or a model to this notebook first. A claim is checked against something you can open.</p>}
      {earlier.length > 0 && <><h3>Checks of this claim</h3><ul className="cw-list cw-checks">{earlier.map((f) => <li key={f.id}><b>{outcome(f)}</b><small>{[f.check.kind === "passage" ? base(f.check.subject.path) : "Model", when(f.at), lapsed(f)].filter(Boolean).join(" · ")}</small></li>)}</ul></>}
    </>
  );
}
