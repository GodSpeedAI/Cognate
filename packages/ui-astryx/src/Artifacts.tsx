/** @jsxImportSource react */
// Work a person can own, as SEA-Forge records it. The panel shows what the ledger says and asks for one
// decision at a time. Being on a canvas is not being registered, and being registered is not being verified.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { stages, steps, type Draft, type Holding, type Holdings, type Stage, type Work } from "./artifacts.ts";
import { Glyph } from "./glyphs.tsx";
import { MOVED, useHostLink, type HostLink } from "./host-link.ts";
import type { NotebookEndpoint } from "./notebook-client.ts";

const typeWords: Record<string, string> = { sea_model: "Domain model", evidence_file: "Document", generated_contract: "Contract", other: "Other" };
const stageWords: Record<Stage, string> = {
  cognitive: "Work that exists and has an owner. Nothing about it has been judged.",
  intellectual: "Accepted as a distinct piece of intellectual work, on the evidence its gate asked for.",
  product: "Accepted as something that can be offered to others.",
  capital: "Accepted as an asset, with rights and value evidence.",
};
const stepWords: Record<string, string> = { synthesize: "Submit as intellectual work", productize: "Submit as a product", capitalize: "Submit as capital", demote: "Move back" };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const when = (iso: string) => { const d = new Date(iso); return Number.isNaN(+d) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }); };

/** SEA-Forge's reason codes in words. A reason that is not known here is shown as it came. */
const refusal = (message = "SEA-Forge refused this.") => !/settlement was not accepted/.test(message) ? message
  : /authority_deny/.test(message) ? "SEA-Forge's policy does not allow this step here, so nothing was judged. The stage is unchanged."
  : `The gate looked at the work and did not accept it. The stage is unchanged.${/\(([^)]+)\)/.exec(message) ? ` Reason: ${/\(([^)]+)\)/.exec(message)![1]!.replaceAll("_", " ")}.` : ""}`;

const UNCONNECTED = "This workspace is not connected to SEA-Forge.";
type Answer = { ok: boolean; code?: string; message?: string; artifact_id?: string; content?: string };
/** After these answers the work may still be done, or is still waiting. A retry keeps its ID, so nothing is done twice. */
const UNSETTLED = ["unreachable", "awaiting_local_confirmation", "request_timeout"];

export type ArtifactState = {
  held: Holdings | undefined;
  problem: string;
  refresh: () => Promise<void>;
  send: (body: Record<string, unknown>) => Promise<Answer>;
  read: (digest: string) => Promise<Answer>;
};

/** The ledger as this page last read it. Read again on focus, and after every change. */
export function useArtifacts(endpoint: NotebookEndpoint | undefined, wanted: boolean): ArtifactState {
  const link = useHostLink(endpoint), { url, token } = link;
  const [kept, keep] = useState<{ link: HostLink; held?: Holdings | undefined; problem: string }>();
  const held = kept?.link === link ? kept.held : undefined, problem = !url ? UNCONNECTED : kept?.link === link ? kept.problem : "";
  const call = useCallback(async (query = "", init: RequestInit = {}): Promise<Answer & Partial<Holdings>> => {
    if (!url) return { ok: false, message: UNCONNECTED };
    const reply = await fetch(url + (query ? (url.includes("?") ? "&" : "?") + query : ""), { ...init, headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...(init.body ? { "content-type": "application/json" } : {}) } });
    const body: unknown = await reply.json().catch(() => null);
    return body && typeof body === "object" ? (body as Answer) : { ok: false, message: reply.status === 403 ? "You cannot see artifacts here." : "SEA-Forge could not be reached." };
  }, [url, token]);
  const refresh = useCallback(async () => {
    if (!link.live) return;
    const turn = ++link.turn;
    const reply = await call().catch(() => ({ ok: false, message: "SEA-Forge could not be reached." }) as Answer & Partial<Holdings>);
    if (!link.live || turn !== link.turn) return;
    if (reply.ok && reply.artifacts && reply.works) return keep({ link, held: reply as Holdings, problem: "" });
    const why = /no response within/.test(reply.message ?? "") ? "SEA-Forge is still checking its records and has not answered yet." : reply.message ?? "SEA-Forge could not be reached.";
    keep((k) => ({ link, held: k?.link === link ? k.held : undefined, problem: why }));
  }, [call, link]);
  useEffect(() => {
    if (!url || !wanted) return;
    void refresh();
    const again = () => { if (document.visibilityState === "visible") void refresh(); };
    window.addEventListener("focus", again);
    return () => { link.turn++; window.removeEventListener("focus", again); };
  }, [url, wanted, refresh, link]);
  const send = useCallback(async (body: Record<string, unknown>) => {
    const reply = await call("", { method: "POST", body: JSON.stringify(body) }).catch(() => ({ ok: false, code: "unreachable", message: "The answer was lost. Try again: the same request cannot be applied twice." }) as Answer);
    if (!link.live) return { ok: false, code: "unreachable", message: MOVED };
    await refresh();
    return reply;
  }, [call, refresh, link]);
  const read = useCallback((digest: string) => call("digest=" + encodeURIComponent(digest)).catch(() => ({ ok: false, message: "The content could not be read." }) as Answer), [call]);
  return useMemo(() => ({ held, problem, refresh, send, read }), [held, problem, refresh, send, read]);
}

/** Where a piece of work stands. The words carry it; the marks repeat it. */
function Track({ stage }: { stage: Stage }) {
  const at = stages.indexOf(stage);
  return <ol className="cw-track" aria-label={`Stage: ${stage}, ${at + 1} of ${stages.length}`}>{stages.map((s, n) => <li key={s} data-done={n <= at || undefined} aria-current={n === at ? "step" : undefined}>{cap(s)}</li>)}</ol>;
}

/** An artifact placed on a canvas or in a document: always the ledger's current record, never a copy of it. */
export function ArtifactCard({ id, state, open }: { id: string; state: ArtifactState; open: () => void }) {
  const a = state.held?.artifacts.find((x) => x.id === id);
  return (
    <div className="cw-record cw-artifact">
      <header><Glyph name="seal" /><span>{a?.name ?? "Registered artifact"}</span></header>
      {a ? (
        <>
          <Track stage={a.stage} />
          <p>{typeWords[a.type] ?? a.type} {a.version}, owned by {a.owner}. {a.identity === "attested" ? "Identity attested." : "Identity not attested."}</p>
        </>
      ) : <p>{state.problem || (state.held ? "This cell has no such artifact." : "Reading what SEA-Forge has recorded…")}</p>}
      {a && <button type="button" className="cw-tool" data-link="" onClick={open}>Open record</button>}
    </div>
  );
}

type Pick = { draft?: Draft; work?: Work };
function Register({ pick, state, placed, done, cancel }: { pick: Pick; state: ArtifactState; placed: Holding[]; done: (id: string) => void; cancel: () => void }) {
  const { draft, work } = pick, known = state.held?.rights ?? [];
  const [name, setName] = useState(draft?.label ?? work?.name ?? ""), [version, setVersion] = useState("1");
  const [rights, setRights] = useState(known.at(-1) ?? ""), [license, setLicense] = useState("internal");
  const [from, setFrom] = useState<string[]>(draft?.from ?? []);
  const [busy, setBusy] = useState(false), [said, say] = useState("");
  // The same bytes are one artifact. Meeting them again leads to the record that exists, not to a dead end.
  const held = /already registered as (art_\w+)/.exec(said)?.[1];
  // One attempt keeps one ID until its terms change, so a retry can never register the work twice.
  const terms = JSON.stringify([name, version, rights, license, from, draft?.name, draft?.type, draft?.content, work?.evidence_id]), attempt = useRef({ terms, id: crypto.randomUUID() });
  if (attempt.current.terms !== terms) attempt.current = { terms, id: crypto.randomUUID() };
  // A form that was closed has nothing more to say: another one may be open in its place.
  const open = useRef(true);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  async function submit() {
    setBusy(true); say("");
    const reply = await state.send({
      op: "register", request_id: attempt.current.id, name, version, rights, derived_from: from,
      ...(draft ? { license, draft: { name: draft.name, type: draft.type, content: draft.content, sources: draft.sources } } : { evidence_id: work!.evidence_id }),
    });
    if (!open.current) return;
    setBusy(false);
    if (reply.ok && reply.artifact_id) return done(reply.artifact_id);
    say(reply.message ?? "SEA-Forge refused this.");
    // A refusal is an answer. Asking again after something changed is a new request.
    if (!reply.ok && !UNSETTLED.includes(reply.code ?? "")) attempt.current = { terms, id: crypto.randomUUID() };
  }
  return (
    <form className="cw-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <p>{draft ? <>SEA-Forge keeps these exact {draft.content.length.toLocaleString()} characters as a draft you made.</> : <>Made by run {work!.run_id}. SEA-Forge already holds these bytes.</>} Registering records ownership and rights. It does not check, approve or value the work.</p>
      <label>Name<input required autoFocus maxLength={200} value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label>Version<input required maxLength={40} value={version} onChange={(e) => setVersion(e.target.value)} /></label>
      <label>Rights profile<input required maxLength={200} list="cw-rights" placeholder="For example, internal-use@1" value={rights} onChange={(e) => setRights(e.target.value)} /></label>
      <datalist id="cw-rights">{known.map((r) => <option key={r} value={r} />)}</datalist>
      {draft && <label>Licence<input required maxLength={200} value={license} onChange={(e) => setLicense(e.target.value)} /></label>}
      {placed.length > 0 && <fieldset><legend>Built from</legend>{placed.map((a) => <label key={a.id} className="cw-tick"><input type="checkbox" checked={from.includes(a.id)} onChange={(e) => setFrom((f) => (e.target.checked ? [...f, a.id] : f.filter((x) => x !== a.id)))} />{a.name}</label>)}</fieldset>}
      {draft && draft.sources.length > 0 && <details><summary>{draft.sources.length} source{draft.sources.length > 1 ? "s" : ""} recorded with it</summary><ul>{draft.sources.map((s) => <li key={s}>{s}</li>)}</ul></details>}
      {said && <p role="alert">{said}</p>}
      {held && <button type="button" className="cw-tool" onClick={() => done(held)}>Use that record</button>}
      <footer><button type="submit" className="cw-tool cw-primary" disabled={busy}>{busy ? "Registering…" : "Register"}</button><button type="button" className="cw-tool" onClick={cancel}>Cancel</button></footer>
    </form>
  );
}

function Record({ a, state, place, copy }: { a: Holding; state: ArtifactState; place: (id: string) => void; copy: (a: Holding, content: string) => void }) {
  const next = steps(a, state.held?.gates ?? []), names = new Map(state.held?.artifacts.map((x) => [x.id, x.name]));
  const [busy, setBusy] = useState(""), [said, say] = useState<{ ok: boolean; words: string }>();
  const ids = useRef(new Map<string, string>());
  async function act(key: string, body: Record<string, unknown>) {
    const id = ids.current.get(key) ?? crypto.randomUUID();
    ids.current.set(key, id);
    setBusy(key); say(undefined);
    const reply = await state.send({ ...body, artifact_id: a.id, request_id: id });
    setBusy("");
    if (!UNSETTLED.includes(reply.code ?? "")) ids.current.delete(key);
    say({ ok: reply.ok, words: reply.ok ? reply.message ?? "Recorded." : refusal(reply.message) });
  }
  async function open() {
    const reply = await state.read(a.digest);
    if (reply.ok && reply.content) copy(a, reply.content); else say({ ok: false, words: reply.message || "The content could not be read as text." });
  }
  return (
    <div className="cw-form">
      <Track stage={a.stage} />
      <p>{stageWords[a.stage]}</p>
      <dl className="cw-facts">
        <div><dt>Kind</dt><dd>{typeWords[a.type] ?? a.type}, version {a.version}</dd></div>
        <div><dt>Owner</dt><dd>{a.owner}</dd></div>
        <div><dt>Rights</dt><dd>{a.rights}, licence {a.license}</dd></div>
        <div><dt>Identity</dt><dd>{a.identity === "attested" ? "Attested" : "Not attested"}</dd></div>
        <div><dt>Review</dt><dd>{cap(a.review.replaceAll("_", " "))}</dd></div>
        <div><dt>Registered</dt><dd>{when(a.at)}</dd></div>
        {a.derived.length > 0 && <div><dt>Built from</dt><dd>{a.derived.map((d) => names.get(d) ?? d).join(", ")}</dd></div>}
      </dl>
      <details><summary>Evidence and history</summary>
        <dl className="cw-facts">
          <div><dt>Artifact</dt><dd><code>{a.id}</code></dd></div>
          <div><dt>Content</dt><dd><code>{a.digest}</code></dd></div>
          <div><dt>Evidence</dt><dd><code>{a.evidence.join(", ")}</code></dd></div>
          {a.history.map((h) => <div key={h.id}><dt>{cap(h.kind)}</dt><dd>{cap(h.from)} to {h.to}, by {h.actor}, {when(h.at)}. Gate {h.gate}.</dd></div>)}
          {!a.history.length && <div><dt>History</dt><dd>No stage changes yet.</dd></div>}
        </dl>
      </details>
      {said && <p role={said.ok ? "status" : "alert"}>{said.words}</p>}
      <footer>
        <button type="button" className="cw-tool" onClick={() => place(a.id)}>Place here</button>
        <button type="button" className="cw-tool" onClick={() => void open()}>Work from a copy</button>
        {next.map((s) => <button key={s.gate.hash} type="button" className={s.kind === "demote" ? "cw-tool" : "cw-tool cw-primary"} title={`Gate ${s.gate.ref}`} disabled={!!busy} onClick={() => void act(s.gate.hash, { op: "advance", gate: s.gate.hash })}>{busy === s.gate.hash ? "Checking the evidence…" : stepWords[s.kind] ?? cap(s.kind)}{s.kind === "demote" ? ` to ${s.to}` : ""}</button>)}
        {a.identity !== "attested" && <button type="button" className="cw-tool" disabled={!!busy} onClick={() => void act("attest", { op: "attest" })}>{busy === "attest" ? "Attesting…" : "Attest identity"}</button>}
      </footer>
      {!next.some((s) => s.kind !== "demote") && a.stage !== "capital" && <p className="cw-quiet">This cell has no gate for the next stage of this kind of work, so it stays here until one is defined.</p>}
    </div>
  );
}

export function Artifacts({ state, drafts, placed, shown, show, place, copy }: {
  state: ArtifactState;
  /** What the notebook could hand over now. */
  drafts: Draft[];
  /** Artifacts this notebook already refers to. */
  placed: string[];
  shown: string;
  show: (id: string) => void;
  /** Refer to an artifact from this notebook, connected to the item it was made from when there is one. */
  place: (id: string, madeFrom?: string) => void;
  copy: (a: Holding, content: string) => void;
}) {
  const [pick, setPick] = useState<Pick>();
  const { held, problem } = state;
  if (!held) return <div className="cw-wait" role="status" data-busy={!problem || undefined}><p>{problem || "Reading what SEA-Forge has recorded…"}</p>{problem && <button type="button" className="cw-tool" onClick={() => void state.refresh()}>Try again</button>}</div>;
  const waiting = held.works.filter((w) => !w.artifact_id), here = held.artifacts.filter((a) => placed.includes(a.id));
  if (pick) return <Register pick={pick} state={state} placed={here} cancel={() => setPick(undefined)} done={(id) => { setPick(undefined); show(id); place(id, pick.draft?.id); }} />;
  return (
    <>
      {problem && <p role="alert">{problem} This is the last answer.</p>}
      <h3>Register from this notebook</h3>
      {drafts.length ? <ul className="cw-list">{drafts.map((d) => <li key={d.id}><button type="button" onClick={() => setPick({ draft: d })}><span className="cw-cue" aria-hidden="true">Register</span><b>{d.label}</b><small>{typeWords[d.type]}</small></button></li>)}</ul>
        : <p className="cw-quiet">Write in Flow, add a formal model, or select notes to hand them over.</p>}
      {waiting.length > 0 && <><h3>Made by runs</h3><ul className="cw-list">{waiting.toReversed().slice(0, 40).map((w) => <li key={w.evidence_id}><button type="button" onClick={() => setPick({ work: w })}><span className="cw-cue" aria-hidden="true">Register</span><b>{w.name}</b><small>{typeWords[w.descriptor.artifact_type]}, {w.run_id}</small></button></li>)}</ul></>}
      <h3>Registered</h3>
      {!held.artifacts.length && <p className="cw-quiet">Nothing is registered in this cell yet.</p>}
      <ul className="cw-list cw-holdings">{held.artifacts.toReversed().map((a) => (
        <li key={a.id}>
          <button type="button" aria-expanded={shown === a.id} onClick={() => show(shown === a.id ? "" : a.id)}><time dateTime={a.at}>{new Date(a.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</time><b>{a.name}</b><small>{cap(a.stage)}, {(typeWords[a.type] ?? a.type).toLowerCase()} {a.version}</small></button>
          {shown === a.id && <Record a={a} state={state} place={place} copy={copy} />}
        </li>
      ))}</ul>
    </>
  );
}
