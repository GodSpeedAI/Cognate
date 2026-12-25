/** @jsxImportSource react */
import {
  useSyncExternalStore,
  useLayoutEffect,
  useMemo,
  useState,
  useRef,
  useEffect,
  useId,
  type ReactNode,
  type PointerEvent,
  type KeyboardEvent,
} from "react";
import { type FileSelection, type Passage } from "./Sources.tsx";
export * from "./Sources.tsx";
export * from "./PaneHeader.tsx";
export * from "./ResizeHandle.tsx";
export * from "./CodeView.tsx";
export * from "./model.ts";
import { anchor, route, caption, facing, type Point } from "./branch-route.ts";
import { sides, encode, type Side, type Highlight, type WebSource, type Role, type Relation, type Edge, roles, tones, relations, webUrl, emptyBook, connect, remove, decode, snapshot, type Item, type Book, type Kind } from "./composition.ts";
import { NotebookShelf, localRoot, type NotebookEndpoint } from "./notebook-client.ts";
import type { AttentionState } from "./semantic-surface.ts";
import { Glyph, type GlyphName } from "./glyphs.tsx";
import { Menu, type Entry } from "./menu.tsx";
import { Grid, Reading } from "./prose.tsx";
import { Bars, caretOf, atEdge, placeCaret, Excerpt, FrameMap, ModelCard, Prose, type Focus } from "./cards.tsx";
import { flowMarkdown, fromMarkdown, toMarkdown, type Block } from "./markdown.ts";
import { gaps, standing } from "./argument.ts";
import { arrange, draftModel, sketchOf, type Semantics } from "./model.ts";
import { Artifacts, ArtifactCard, useArtifacts } from "./Artifacts.tsx";
import { artifactOf, artifactRef, draftsOf } from "./artifacts.ts";
import { CheckClaim, FindingCard, findingOf, findingRef, lapsed, outcome, useFindings, type Finding } from "./Findings.tsx";
import { question, readReply, type Intent } from "./ask.ts";

type Source = { id: string; label: string; view: ReactNode };
type Proposal = { source: string; text: string };
/** Material captured outside the composition, for example in the managed browser. */
export type Clip = { text: string; web: WebSource; image?: string; consume: () => void };
type Props = {
  scope: string;
  endpoint?: NotebookEndpoint;
  shelf?: NotebookShelf;
  proposals?: Proposal[];
  /** Said on the canvas while an agent works on a question from here. The answer opens for review. */
  asking?: string | undefined;
  sources?: Source[];
  onDiscuss?: (question: string, focus: Pick<AttentionState, "surfaceId" | "refId">[]) => void;
  fileSelection?: (FileSelection & {consume:()=>void}) | undefined;
  clip?: Clip | undefined;
  /** Open a captured page again in the host's own browser. */
  openWeb?: ((web: WebSource, words: string) => void) | undefined;
  /** DomainForge, as the host runs it. Without it a model is kept but not checked. */
  semantics?: Semantics | undefined;
  /** Where the host serves SEA-Forge's artifact ledger. Without it, work here cannot be registered. */
  artifacts?: NotebookEndpoint | undefined;
  /** Where the host puts a claim to RealityTrace. Without it, claims here are only argued. */
  checks?: NotebookEndpoint | undefined;
  /** Write Markdown to a file the person owns. Resolves to where it was written. */
  saveMarkdown?: ((name: string, text: string) => Promise<string>) | undefined;
  reveal?: (passage?:Passage)=>void;
  destination?: "main"|"right";
  setDestination?:(side:"main"|"right")=>void;
  openFile?: (path: string,resource?: Item["resource"]) => void;
};
/** Save under the first free name. A file that is already there may be somebody's work, so it is never replaced. */
export async function saveUnderFreeName(name: string, create: (path: string) => Promise<unknown>): Promise<string> {
  const [, stem, end] = /^(.*?)(\.[^.]*)?$/.exec(name)!;
  for (let n = 1; n <= 30; n++) {
    const path = n === 1 ? name : `${stem} ${n}${end ?? ""}`;
    try { await create(path); return path; }
    catch (error) { if (!/exist/i.test(error instanceof Error ? error.message : "")) throw error; }
  }
  throw new Error("Files with this name already exist. Rename the notebook first.");
}
type Mode = "Freeform" | "Flow";
const uid = () => crypto.randomUUID();
const clamp = (z: number) => Math.min(4, Math.max(0.05, z));
const label = (i: Item) => (findingOf(i.text) ? "Evidence" : artifactOf(i.text) ? "Registered artifact" : i.kind === "File" ? i.text.split(/[/\\]/).at(-1)! : i.text.split("\n").find((l) => l.trim()) ?? "").slice(0, 60) || i.kind;
const byId = (b: Book, id: string) => b.items.find((i) => i.id === id)!;
const initial = { x: 0, y: 0, z: 1 };
// Recovery lasts for this page only. Never overwrite a newer revision on remount.
type Pending = { book: Book; baseline: string | null; error: string; message: string };
const pending = new Map<string, Pending>();
// Cookie-only shelves (no principal/token) carry no cross-shelf owner evidence: scope their paused drafts to the
// live shelf instance only so switching notebooks within one shelf keeps them, while closing/replacing the shelf
// discards them and never leaks drafts across users.
const shelfPending = new WeakMap<NotebookShelf, Map<string, Pending>>();
// A book key means a different notebook on a different shelf. Recovery state is scoped to the shelf's authority
// (scope, endpoint, principal fingerprint), so it survives a shelf being rebuilt but never crosses authorities.
const pendingKeyOf = (key: string, shelf?: NotebookShelf) => (shelf ? shelf.identity : "") + "\u0001" + key;
const getPending = (key: string, shelf?: NotebookShelf): Pending | undefined =>
  shelf && !shelf.canPark ? shelfPending.get(shelf)?.get(key) : pending.get(pendingKeyOf(key, shelf));
const hasPending = (key: string, shelf?: NotebookShelf): boolean =>
  shelf && !shelf.canPark ? Boolean(shelfPending.get(shelf)?.has(key)) : pending.has(pendingKeyOf(key, shelf));
const setPending = (key: string, shelf: NotebookShelf | undefined, value: Pending): void => {
  if (shelf && !shelf.canPark) {
    let map = shelfPending.get(shelf);
    if (!map) shelfPending.set(shelf, (map = new Map()));
    map.set(key, value);
    return;
  }
  pending.set(pendingKeyOf(key, shelf), value);
};
const deletePending = (key: string, shelf?: NotebookShelf): void => {
  if (shelf && !shelf.canPark) shelfPending.get(shelf)?.delete(key);
  else pending.delete(pendingKeyOf(key, shelf));
};
function read(key: string, shelf?:NotebookShelf): Pending {
  const draft = getPending(key, shelf);
  if (draft) return draft;
  try {
    const baseline = (shelf ?? localStorage).getItem(key);
    const book = baseline === null ? emptyBook() : decode(baseline);
    for (const link of book.links) link.id ??= uid();
    return { book, baseline, error: "", message: "" };
  } catch {
    return { book: emptyBook(), baseline: null, message: "", error: "Cannot read local work. Saving disabled." };
  }
}
export function CompositionWorkspace(props: Props) {
  return props.endpoint
    ? <Connected key={props.scope} {...props} endpoint={props.endpoint} />
    : <Library key={props.scope} {...props} />;
}

function Connected(props:Props & {endpoint:NotebookEndpoint}) {
  const [shelf,ready] = useState<NotebookShelf>();
  const [error,fail] = useState(false);
  const [attempt,retry] = useState(0);
  useEffect(() => {
    let active = true;
    // A different shelf must never be edited through the previous one's notebooks, baselines or history.
    // Drop the old library now, show the loading state, and mount a fresh one when this shelf arrives.
    ready(undefined);
    fail(false);
    const db = new NotebookShelf(props.endpoint,localRoot(props.scope));
    db.load().then(s => { if(active) ready(s); }).catch(() => { if(active) fail(true); });
    // The shelf lives exactly as long as the authority that opened it: nothing queued is sent after this.
    return () => { active=false; db.close(); };
  },[attempt,props.scope,props.endpoint.url,props.endpoint.token,props.endpoint.principal]);
  if (error) return <div role="alert" className="cw-closed"><p>Your notebooks could not be opened. Nothing in them has changed.</p><button type="button" className="cw-tool" onClick={() => {fail(false);retry(attempt+1)}}>Retry</button></div>;
  if (!shelf) return <p role="status" className="cw-closed">Opening notebooks…</p>;
  return <Library key={shelf.id} {...props} shelf={shelf}/>;
}

function SaveState({shelf}:{shelf:NotebookShelf}) {
  const { message, failed, conflicted } = useSyncExternalStore(shelf.subscribe, shelf.snapshot, shelf.snapshot);
  return (
    <small role="status">
      {message}
      {failed && <button onClick={() => shelf.retry()}>Retry save</button>}
      {conflicted && <button onClick={() => shelf.overwrite()}>Overwrite with my draft</button>}
    </small>
  );
}

function Library(props: Props) {
  const root = localRoot(props.scope);
  const storage = props.shelf ?? localStorage;
  const [naming, rename] = useState(false);
  const [error, report] = useState("");
  const [names, setNames] = useState(() => {
    const found = ["Notebook"];
    try {
      for (const k of props.shelf?.keys() ?? Object.keys(localStorage))
        if (k.startsWith(root + ":book/") && !k.slice((root + ":book/").length).includes(":"))
          found.push(decodeURIComponent(k.slice((root + ":book/").length)));
    } catch {}
    return found;
  });
  // Coming back means coming back to the notebook that was open, in this browser. A name that is gone falls back.
  const [name, show] = useState(() => { try { const last = localStorage.getItem(root + ":last"); if (last && names.includes(last)) return last; } catch { /* Start from the first. */ } return "Notebook"; });
  const open = (title: string) => { show(title); try { localStorage.setItem(root + ":last", title); } catch { /* This visit only. */ } };
  const bookKey = (title: string) => title === "Notebook" ? root : root + ":book/" + encodeURIComponent(title);
  const key = bookKey(name);
  const [rightName, setRightName] = useState("");
  const restore = useRef<HTMLInputElement>(null);
  function create(title: string) {
    report("");
    try {
      const k = bookKey(title);
      if (!names.includes(title) && !storage.getItem(k)) storage.setItem(k, JSON.stringify(emptyBook()));
    } catch {
      report("Cannot create a notebook. Check local storage.");
      return false;
    }
    if (!names.includes(title)) setNames((list) => [...list, title]);
    open(title);
    return true;
  }
  async function restoreCopy(file: File) {
    report("");
    try {
      if (file.size > 4_000_000) throw Error();
      const book = snapshot(await file.text());
      const title = file.name.slice(0, 48) + " · " + uid().slice(0, 8);
      const k = root + ":book/" + encodeURIComponent(title);
      if (storage.getItem(k) !== null) throw Error();
      storage.setItem(k, JSON.stringify(book));
      setNames((list) => [...list, title]);
      open(title);
    } catch {
      report("Cannot restore. Choose a self-contained snapshot under 4 MB without file or agent references and check storage space.");
    }
  }
  const [destination,setDestination]=useState<"main"|"right">("main");
  const [split, setSplit] = useState(false);
  const others: Entry[] = [
    { label: "Open a saved copy…", icon: "file", run: () => restore.current?.click() },
  ];
  const lead = (
    <div className="cw-lead">
      <select aria-label="Notebook" value={name} onChange={(e) => open(e.target.value)}>
        {names.map((n) => <option key={n}>{n}</option>)}
      </select>
      {naming ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const title = String(new FormData(e.currentTarget).get("name") || "").trim();
            if (!title) return;
            if (create(title)) rename(false);
          }}
        >
          <input autoFocus name="name" aria-label="New notebook name" placeholder="Notebook name" maxLength={64} required onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); rename(false); } }} />
          <button className="cw-tool">Create</button>
        </form>
      ) : (
        <button className="cw-tool" title="New notebook" aria-label="New" onClick={() => rename(true)}><Glyph name="plus" /></button>
      )}
      <input hidden type="file" ref={restore} accept=".json" onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void restoreCopy(file);
      }} />
      {props.shelf && <SaveState shelf={props.shelf}/>}
      {error && <span role="alert">{error}</span>}
    </div>
  );
  const tail = (
    <>
      {split && (
        <select aria-label="Right notebook" value={rightName} onChange={(e) => setRightName(e.target.value)}>
          <option value="">Same notebook</option>
          {names.map((n) => <option key={n}>{n}</option>)}
        </select>
      )}
      <button className="cw-tool" title={split ? "Close split" : "Work side by side"} aria-label={split ? "Close split" : "Split"} aria-pressed={split} onClick={() => { setDestination("main"); setSplit(!split); }}>
        <Glyph name="split" />
      </button>
    </>
  );
  /** A [[title]] opens that composition, and makes it when it does not exist yet. */
  function visit(title: string) {
    const found = names.find((n) => n.toLowerCase() === title.toLowerCase());
    if (found) open(found);
    else create(title.slice(0, 64));
  }
  const page = { names, visit, others };
  return (
    <div className="cw-library">
      <div className="cw-panes">
        <Pages key={key} {...props} {...page} title={name} lead={lead} tail={tail} destination={split?destination:"main"} setDestination={setDestination} storageKey={key} split={split && (!rightName || rightName === name)} />
        {split && rightName && rightName !== name && (
          <Pages key={bookKey(rightName)} {...props} {...page} title={rightName} destination={split?destination:"main"} setDestination={setDestination} storageKey={bookKey(rightName)} secondary />
        )}
      </div>
    </div>
  );
}
function useBook(key: string, shelf?: NotebookShelf) {
  const pendingKey = pendingKeyOf(key, shelf);
  const [start] = useState(() => read(key,shelf));
  const [book, setBook] = useState(start.book),
    current = useRef(book);
  const [message, status] = useState(start.message || start.error);
  const previous = useRef(start.baseline);
  const [unsaved, setUnsaved] = useState(() => hasPending(key, shelf));
  useEffect(() => {
    if (!unsaved) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);
  const undo = useRef<Book[]>([]),
    redo = useRef<Book[]>([]);
  const editing = useRef(""), touched = useRef(0);
  // Counts committed book changes (edits, undo, redo) from any pane. A gesture holding a preview compares
  // it with the value it started from to learn that the book it was based on has been superseded.
  const revision = useRef(0);
  return { start, book, setBook, current, message, status, unsaved, setUnsaved, previous, undo, redo, editing, touched, key, revision, pendingKey };
}
type Page = { title: string; names: string[]; visit: (title: string) => void; others: Entry[]; lead?: ReactNode; tail?: ReactNode };
function Pages(props: Props & Page & { storageKey: string; split?: boolean; secondary?: boolean }) {
  const shared = useBook(props.storageKey,props.shelf);
  return (
    <>
      <Workspace key={props.secondary ? "right" : "main"} {...props} shared={shared} side={props.secondary ? "right" : "main"} />
      {props.split && <Workspace key="right" {...props} lead={undefined} tail={undefined} shared={shared} side="right" />}
    </>
  );
}
/** What a card holds. When there is more than fits, the keyboard can reach it and scroll it. */
function Content({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const see = new ResizeObserver(() => {
      const more = el.scrollHeight > el.clientHeight + 1 && getComputedStyle(el).overflowY !== "hidden";
      if (more) el.tabIndex = 0; else el.removeAttribute("tabindex");
    });
    see.observe(el);
    for (const child of el.children) see.observe(child);
    return () => see.disconnect();
  }, [children]);
  return (
    <div ref={box} className="cw-content" onKeyDown={(e) => {
      // Arrows scroll here. On the card itself they move the card.
      if (e.target === e.currentTarget && !e.ctrlKey && !e.metaKey && /^(Arrow|Page|Home|End| )/.test(e.key)) e.stopPropagation();
    }}>{children}</div>
  );
}
/** What one card holds. */
const CARD_TEXT = 20_000;
const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
const CLIP = "application/x-cognate-items";
const writes = "input,textarea,select,[contenteditable=plaintext-only],[contenteditable=true]";
/** Items whose text is written in place. The rest are material: shown, moved and connected. */
/** What the Explorer puts on a drag: which file, and which folder it belongs to. */
const FILE_DRAG = "application/x-godspeed-explorer-item";
function draggedFile(data: string): { path: string; resource: NonNullable<Item["resource"]> } | undefined {
  try {
    const { path, rootId, environmentId } = JSON.parse(data) as Record<string, unknown>;
    if ([path, rootId, environmentId].every((v) => typeof v === "string" && v && v.length <= 512)) return { path: path as string, resource: { rootId: rootId as string, environmentId: environmentId as string } };
  } catch { /* not one of ours */ }
  return undefined;
}
const written = (i: Item) => !["Highlight", "File", "Image", "Divider", "Model"].includes(i.kind);
const hints: Partial<Record<Kind, string>> = { Paragraph: "Write, or press / for more", Heading: "Heading", Note: "Note", List: "List", Checklist: "To do", Section: "Section", Code: "Code", Shape: "Label", Table: "Name,Value", Chart: "Before: 12", Link: "https://", Quote: "Quote", Image: "Caption", Frame: "Frame" };
type Offer = { label: string; icon: GlyphName; hint?: string; run: () => void };
const starts: Record<string, Partial<Item>> = {
  "# ": { kind: "Heading" }, "## ": { kind: "Heading", level: 2 }, "### ": { kind: "Heading", level: 3 }, "- ": { kind: "List" }, "* ": { kind: "List" },
  "1. ": { kind: "List", ordered: true }, "[] ": { kind: "Checklist" }, "[ ] ": { kind: "Checklist" }, "> ": { kind: "Quote" }, "```": { kind: "Code" }, "---": { kind: "Divider" },
};
/** Change what a block is without carrying over fields that only suit the old kind. */
function recast(i: Item, to: Partial<Item>) {
  delete i.level; delete i.ordered; delete i.lang; delete i.checked; delete i.collapsed; delete i.basis;
  Object.assign(i, to);
}
const rounded = (p: Point[]) => {
  let d = `M${p[0]!.x} ${p[0]!.y}`;
  for (let n = 1; n < p.length - 1; n++) {
    const a = p[n - 1]!, b = p[n]!, c = p[n + 1]!;
    const r = Math.min(10, Math.hypot(b.x - a.x, b.y - a.y) / 2, Math.hypot(c.x - b.x, c.y - b.y) / 2);
    const toward = (q: Point) => { const l = Math.hypot(q.x - b.x, q.y - b.y) || 1; return `${b.x + ((q.x - b.x) / l) * r} ${b.y + ((q.y - b.y) / l) * r}`; };
    d += ` L${toward(a)} Q${b.x} ${b.y} ${toward(c)}`;
  }
  return d + ` L${p.at(-1)!.x} ${p.at(-1)!.y}`;
};
const bounds = (items: readonly Item[]) => {
  const x = Math.min(...items.map((i) => i.x)), y = Math.min(...items.map((i) => i.y));
  return { x, y, w: Math.max(...items.map((i) => i.x + i.w)) - x, h: Math.max(...items.map((i) => i.y + i.h)) - y };
};

function Workspace({
  scope, sources = [], proposals = [], asking, onDiscuss, openFile, fileSelection, clip, openWeb, semantics, artifacts, checks, saveMarkdown, reveal,
  destination, setDestination, shelf, shared, side, title, names, visit, others, lead, tail,
}: Props & Page & { shared: ReturnType<typeof useBook>; side: "main"|"right" }) {
  const { start, book, setBook, current, message, status, previous, undo, redo, editing, touched, key, revision } = shared;
  const viewportKey = key + (side === "main" ? "" : ":right") + ":view";
  const modeKey = viewportKey + ":mode";
  const [mode, setMode] = useState<Mode>(() => {
    try { const m = localStorage.getItem(modeKey); if (m === "Flow" || m === "Freeform") return m; } catch { /* Start from the default. */ }
    return side === "main" ? "Freeform" : "Flow";
  });
  const flow = mode === "Flow";
  const area = useRef<HTMLDivElement>(null), picker = useRef<HTMLInputElement>(null), nameInput = useRef<HTMLInputElement>(null);
  const scroll = useRef(0);
  function switchMode(next: Mode) {
    if (mode === "Flow") scroll.current = area.current?.scrollTop ?? 0;
    try { localStorage.setItem(modeKey, next); } catch { /* This visit only. */ }
    setInside(""); setPanMode(false); setSlash(null); setPresent(-1);
    setMode(next);
    if (next === "Flow") requestAnimationFrame(() => { if (area.current) area.current.scrollTop = scroll.current; });
  }

  // ---- selection ------------------------------------------------------------------------------------
  const [selected, select] = useState<string[]>([]);
  /** The one item whose content is being worked in, rather than moved as an object. */
  const [inside, setInside] = useState("");
  // A relationship is tracked by identity: deleting another one must not move the inspector.
  const [linkId, setLinkId] = useState("");
  const edge = linkId ? book.links.findIndex((l) => l.id === linkId) : -1;
  const relation = book.links[edge];
  const [focusOn, focus] = useState<Focus>();
  const [slash, setSlash] = useState<null | { id: string; mark: "/" | "[["; query: string; from: number; x: number }>(null);
  const [option, setOption] = useState(0);
  const [panel, setPanel] = useState<"" | "find" | "gaps" | "keys" | "artifacts" | "check">("");
  const [review, setReview] = useState<Proposal | null>(null);
  const [connecting, setConnecting] = useState<{item: Item; side: Side} | null>(null);
  const [notice, say] = useState("");
  const anchorRow = useRef("");
  useEffect(() => { if (selected.some((id) => !byId(book, id))) select((s) => s.filter((id) => byId(book, id))); if (inside && !byId(book, inside)) setInside(""); }, [book]);
  useEffect(() => { if (linkId && edge < 0) setLinkId(""); }, [linkId, edge]);
  // The answer to a question asked here opens by itself. Nothing in it is taken until the person says so.
  const asked = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (asking) { asked.current ??= proposals[0]?.source ?? ""; return; }
    if (asked.current !== undefined && proposals[0] && proposals[0].source !== asked.current) setReview(proposals[0]);
    asked.current = undefined;
  }, [asking]);
  useEffect(() => { if (review && !proposals.some((p) => p.source === review.source)) setReview(null); }, [proposals, review]);
  useEffect(() => { if (!notice) return; const t = setTimeout(() => say(""), 5000); return () => clearTimeout(t); }, [notice]);
  function choose(ids: string[]) {
    select(ids); setLinkId(""); setConnecting(null); setSlash(null);
    setInside((now) => (ids.length === 1 && ids[0] === now ? now : ""));
    editing.current = "";
  }
  const active = selected.map((id) => byId(book, id)).filter(Boolean);
  const first = active[0];
  const board = useMemo(() => book.items.filter((i) => !i.flowOnly), [book.items]);
  const missing = useMemo(() => gaps(book), [book]);
  const placed = useMemo(() => book.items.flatMap((i) => (i.kind === "File" && artifactOf(i.text)) || artifactOf(i.origin) || []), [book.items]);
  const ledger = useArtifacts(artifacts, panel === "artifacts" || placed.length > 0);
  const cited = useMemo(() => book.items.some((i) => findingOf(i.text)), [book.items]);
  const findings = useFindings(checks, panel === "check" || cited);
  const [record, showRecord] = useState("");

  // ---- saving and history -----------------------------------------------------------------------------
  function save(b: Book) {
    function pause(message: string) {
      setPending(key, shelf, { book: b, baseline: previous.current, error: start.error, message });
      shared.setUnsaved(true);
      status(message);
    }
    if (start.error) return pause(start.error);
    try {
      const stored = (shelf ?? localStorage).getItem(key);
      if (stored !== previous.current) return pause("Changed in another tab. Saving paused.");
      let serialized: string;
      try {
        serialized = encode(b);
      } catch (e) {
        // The reader would reject this book. Keep the last readable one and say why.
        return pause("Not saved • " + (e as Error).message);
      }
      (shelf ?? localStorage).setItem(key, serialized);
      previous.current = serialized;
      deletePending(key, shelf);
      shared.setUnsaved(false);
      status(shelf ? "" : "Saved locally");
    } catch {
      pause("Not saved • storage full. Undo or remove an image.");
    }
  }
  function display(b: Book) { current.current = b; revision.current++; setBook(b); }
  function remember(b: Book) { undo.current = [...undo.current.slice(-199), b]; redo.current = []; }
  /** Typing in one place groups into one step until the person pauses. */
  function edit(fn: (b: Book) => void, typing = "") {
    const prev = current.current, now = Date.now();
    const b: Book = { ...prev, items: prev.items.map((i) => ({ ...i })), links: prev.links.map((l) => ({ ...l })), order: [...prev.order], route: [...prev.route] };
    fn(b);
    if (!typing || editing.current !== typing || now - touched.current > 900) remember(prev);
    editing.current = typing;
    touched.current = now;
    display(b);
    save(b);
  }
  function history(back = true) {
    const a = back ? undo : redo, b = back ? redo : undo, next = a.current.pop();
    if (!next) return;
    b.current.push(current.current);
    editing.current = "";
    display(next);
    save(next);
    select((s) => s.filter((id) => byId(next, id)));
    setConnecting(null); setSlash(null);
  }

  // ---- camera -----------------------------------------------------------------------------------------
  const [view, setView] = useState(() => {
    try {
      const v = JSON.parse(localStorage.getItem(viewportKey) || "null");
      if (v && [v.x, v.y, v.z].every(Number.isFinite) && v.z > 0) return v as typeof initial;
    } catch {}
    return initial;
  });
  const camera = useRef(view);
  camera.current = view;
  const flight = useRef(0);
  useEffect(() => {
    const t = setTimeout(() => { try { localStorage.setItem(viewportKey, JSON.stringify(view)); } catch {} }, 150);
    return () => clearTimeout(t);
  }, [viewportKey, view]);
  useEffect(() => () => cancelAnimationFrame(flight.current), []);
  function glide(to: typeof initial) {
    cancelAnimationFrame(flight.current);
    if (reduced()) return setView(to);
    const from = camera.current, began = performance.now();
    const tick = (now: number) => {
      const k = Math.min(1, Math.max(0, (now - began) / 260)), e = 1 - (1 - k) ** 4;
      setView(k === 1 ? to : { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, z: from.z + (to.z - from.z) * e });
      if (k < 1) flight.current = requestAnimationFrame(tick);
    };
    flight.current = requestAnimationFrame(tick);
  }
  function fit(items: readonly Item[], most = 1) {
    const el = area.current;
    if (!el || !items.length) return;
    const b = bounds(items), z = clamp(Math.min((el.clientWidth - 96) / b.w, (el.clientHeight - 136) / b.h, most));
    if (el.clientWidth) glide({ x: (el.clientWidth - b.w * z) / 2 - b.x * z, y: (el.clientHeight - 64 - b.h * z) / 2 - b.y * z, z });
  }
  // A notebook opens where it was left. When a narrower pane would now hide most of it, it opens on all of it instead.
  const opened = useRef(false);
  useLayoutEffect(() => {
    const el = area.current;
    if (opened.current || !el?.clientWidth) return;
    opened.current = true;
    if (mode !== "Freeform" || !board.length) return;
    const v = camera.current, b = bounds(board);
    const seen = board.filter((i) => { const l = i.x * v.z + v.x, t = i.y * v.z + v.y; return l >= -8 && t >= -8 && l + i.w * v.z <= el.clientWidth + 8 && t + i.h * v.z <= el.clientHeight + 8; });
    if (seen.length * 2 < board.length && Math.min((el.clientWidth - 96) / b.w, (el.clientHeight - 136) / b.h) >= 0.4) fit(board);
  });
  /** Move only as far as needed, and never zoom, so the person keeps their bearings. */
  function bring(items: readonly Item[]) {
    const el = area.current, v = camera.current;
    if (!el?.clientWidth || !items.length) return;
    const b = bounds(items), l = b.x * v.z + v.x, t = b.y * v.z + v.y, r = l + b.w * v.z, m = t + b.h * v.z;
    if (l >= 16 && t >= 56 && r <= el.clientWidth - 16 && m <= el.clientHeight - 72) return;
    if (b.w * v.z > el.clientWidth - 32 || b.h * v.z > el.clientHeight - 128) return fit(items, v.z);
    glide({ ...v, x: v.x + (l < 16 ? 16 - l : Math.min(0, el.clientWidth - 16 - r)), y: v.y + (t < 56 ? 56 - t : Math.min(0, el.clientHeight - 72 - m)) });
  }
  function zoom(factor: number, x = (area.current?.clientWidth ?? 0) / 2, y = (area.current?.clientHeight ?? 0) / 2) {
    cancelAnimationFrame(flight.current);
    setView((v) => { const z = clamp(v.z * factor); return { x: x - ((x - v.x) * z) / v.z, y: y - ((y - v.y) * z) / v.z, z }; });
  }
  const zoomTo = (z: number) => {
    const el = area.current, v = camera.current;
    if (el) glide({ x: el.clientWidth / 2 - ((el.clientWidth / 2 - v.x) * z) / v.z, y: el.clientHeight / 2 - ((el.clientHeight / 2 - v.y) * z) / v.z, z });
  };
  const world = (x: number, y: number): Point => {
    const r = area.current!.getBoundingClientRect(), v = camera.current;
    return { x: (x - r.left - v.x) / v.z, y: (y - r.top - v.y) / v.z };
  };
  const lastPan = useRef(0);
  useEffect(() => {
    const el = area.current;
    if (!el || flow) return;
    function wheel(e: WheelEvent) {
      if (!el) return;
      if (gesture.current) return e.preventDefault();
      const r = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        return zoom(Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * 0.0085), e.clientX - r.left, e.clientY - r.top);
      }
      // Content that scrolls keeps the wheel, unless the person is already travelling across the canvas.
      if (Date.now() - lastPan.current > 180)
        for (let n = e.target as HTMLElement | null; n && n !== el; n = n.parentElement)
          if (n.scrollHeight > n.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(n).overflowY)) return;
      e.preventDefault();
      cancelAnimationFrame(flight.current);
      lastPan.current = Date.now();
      const unit = e.deltaMode === 1 ? 18 : e.deltaMode === 2 ? el.clientHeight : 1;
      const dx = (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * unit, dy = (e.shiftKey && !e.deltaX ? 0 : e.deltaY) * unit;
      setView((v) => ({ ...v, x: v.x - dx, y: v.y - dy }));
    }
    // The toolbars float over the canvas, so the wheel keeps working above them.
    const stage = el.parentElement ?? el;
    stage.addEventListener("wheel", wheel, { passive: false });
    return () => stage.removeEventListener("wheel", wheel);
  }, [flow]);

  // ---- pointer gestures -------------------------------------------------------------------------------
  const [space, setHand] = useState(false), [panMode, setPanMode] = useState(false), hand = space || panMode;
  const [panning, setPanning] = useState(false), [moving, setMoving] = useState(false);
  const [box, marquee] = useState<null | { left: number; top: number; width: number; height: number }>(null);
  const [draft, setDraft] = useState<{start:Point; end:Point; target?:string | undefined} | null>(null);
  const [guides, setGuides] = useState<{ x?: number; y?: number }>({});
  const pointer = useRef<number | null>(null), captured = useRef(false), dragged = useRef(false);
  const gesture = useRef<null | ((x: number, y: number, end: boolean, free: boolean) => void)>(null);
  function stopGesture(discard: boolean) {
    gesture.current = null;
    captured.current = false;
    setPanning(false); setMoving(false); setDraft(null); marquee(null); setGuides({});
    if (discard) setBook(current.current);
  }
  function begin(e: PointerEvent, run: NonNullable<typeof gesture.current>, now = false) {
    pointer.current = e.pointerId;
    dragged.current = false;
    gesture.current = run;
    if (now) capture();
  }
  // Take the pointer only once it moves, so a plain click still reaches the control under it.
  function capture() {
    dragged.current = true;
    if (captured.current || pointer.current === null) return;
    captured.current = true;
    try { area.current?.setPointerCapture(pointer.current); } catch { /* The pointer already left. */ }
  }
  useEffect(() => {
    const up = (e: globalThis.PointerEvent) => { if (gesture.current && e.pointerId === pointer.current) { gesture.current(e.clientX, e.clientY, true, e.altKey); stopGesture(false); } };
    window.addEventListener("pointerup", up);
    return () => window.removeEventListener("pointerup", up);
  });
  useEffect(() => {
    if (flow) return;
    function down(e: globalThis.KeyboardEvent) {
      if (e.code !== "Space" || e.altKey || e.metaKey || e.ctrlKey || (e.target as Element).closest?.("input,textarea,select,button,a,[contenteditable]")) return;
      if (area.current?.matches(":hover, :focus-within")) { e.preventDefault(); setHand(true); }
    }
    const reset = () => setHand(false), up = (e: globalThis.KeyboardEvent) => { if (e.code === "Space") reset(); };
    window.addEventListener("keydown", down); window.addEventListener("keyup", up); window.addEventListener("blur", reset);
    return () => { window.removeEventListener("keydown", down); window.removeEventListener("keyup", up); window.removeEventListener("blur", reset); };
  }, [flow]);

  /** Empty canvas: drag to travel, Shift-drag to select a region. */
  function ground(e: PointerEvent) {
    if ((e.button !== 0 && e.button !== 1) || !area.current || gesture.current) return;
    e.preventDefault(); e.stopPropagation();
    cancelAnimationFrame(flight.current);
    area.current.focus({ preventScroll: true });
    const r = area.current.getBoundingClientRect(), x = e.clientX, y = e.clientY, from = camera.current;
    const pan = hand || e.button === 1 || !e.shiftKey, had = e.shiftKey ? selected : [];
    let moved = false;
    begin(e, (cx, cy, end) => {
      moved ||= Math.hypot(cx - x, cy - y) > 3;
      if (!moved) { if (end && !hand && e.button === 0) choose([]); return; }
      capture();
      if (pan) { setPanning(true); setView({ ...from, x: from.x + cx - x, y: from.y + cy - y }); return; }
      const left = Math.min(cx, x) - r.left, top = Math.min(cy, y) - r.top, width = Math.abs(cx - x), height = Math.abs(cy - y), v = camera.current;
      marquee({ left, top, width, height });
      const hit = board.filter((o) => o.kind === "Frame"
        ? o.x * v.z + v.x > left && (o.x + o.w) * v.z + v.x < left + width && o.y * v.z + v.y > top && (o.y + o.h) * v.z + v.y < top + height
        : o.x * v.z + v.x < left + width && (o.x + o.w) * v.z + v.x > left && o.y * v.z + v.y < top + height && (o.y + o.h) * v.z + v.y > top).map((o) => o.id);
      const ids = [...new Set([...had, ...hit])];
      select((s) => (s.length === ids.length && s.every((id, n) => id === ids[n]) ? s : ids));
    });
  }
  /** An item: drag it from anywhere on it. Working inside it takes a double click, Enter, or typing. */
  function grab(e: PointerEvent, i: Item, corner?: { x: -1 | 0 | 1; y: -1 | 0 | 1 }) {
    if (hand || e.button !== 0) return;
    e.stopPropagation();
    if (gesture.current) return;
    const target = e.target as Element;
    if (!corner && (target.closest(writes) || (inside === i.id && !target.closest(".cw-handle")))) return;
    if (!corner && !target.closest("button,a,summary")) { e.preventDefault(); (e.currentTarget as HTMLElement).focus?.({ preventScroll: true }); }
    const was = selected.includes(i.id);
    const ids = corner ? [i.id] : e.shiftKey ? (was ? selected.filter((id) => id !== i.id) : [...selected, i.id]) : was ? selected : [i.id];
    if (ids !== selected) choose(ids);
    if (!corner && !ids.includes(i.id)) return;
    const moved = new Set(corner ? [i.id] : ids);
    if (!corner) for (let grew = true; grew; ) { grew = false; for (const o of board) if (o.parent && moved.has(o.parent) && !moved.has(o.id)) { moved.add(o.id); grew = true; } }
    // The preview starts from the committed book. If Undo or another pane changes it meanwhile, the
    // gesture stops instead of overwriting the newer revision.
    const base = current.current, started = revision.current, x = e.clientX, y = e.clientY, far = base.items.filter((o) => !o.flowOnly && !moved.has(o.id));
    const from = bounds(base.items.filter((o) => moved.has(o.id))), min = i.highlight ? { w: 180, h: 110 } : i.kind === "Model" ? { w: 260, h: 170 } : { w: 96, h: 48 };
    let going = false;
    begin(e, (cx, cy, end, free) => {
      if (revision.current !== started) return stopGesture(true);
      const z = camera.current.z;
      let dx = (cx - x) / z, dy = (cy - y) / z;
      if (!going && Math.hypot(cx - x, cy - y) < 4) {
        if (end && !e.shiftKey && !corner && selected.length > 1 && was) choose([i.id]);
        return;
      }
      if (!going) { going = true; capture(); setMoving(true); }
      const lines: { x?: number; y?: number } = {};
      if (!free) {
        const near = 6 / z, xs = corner ? (corner.x < 0 ? [from.x] : corner.x > 0 ? [from.x + from.w] : []) : [from.x, from.x + from.w / 2, from.x + from.w];
        const ys = corner ? (corner.y < 0 ? [from.y] : corner.y > 0 ? [from.y + from.h] : []) : [from.y, from.y + from.h / 2, from.y + from.h];
        const pull = (mine: number[], d: number, axis: "x" | "y") => {
          let best = near, shift = d;
          for (const o of far) for (const line of [o[axis], o[axis] + (axis === "x" ? o.w : o.h) / 2, o[axis] + (axis === "x" ? o.w : o.h)])
            for (const m of mine) { const gap = Math.abs(line - m - d); if (gap < best) { best = gap; shift = line - m; lines[axis] = line; } }
          return shift;
        };
        dx = pull(xs, dx, "x"); dy = pull(ys, dy, "y");
      }
      const b: Book = { ...base, items: base.items.map((o) => {
        if (!moved.has(o.id)) return o;
        if (!corner) return { ...o, x: Math.round(o.x + dx), y: Math.round(o.y + dy) };
        const w = Math.max(min.w, o.w + dx * corner.x), h = Math.max(min.h, o.h + dy * corner.y);
        return { ...o, w: Math.round(w), h: Math.round(h), x: Math.round(corner.x < 0 ? o.x + o.w - w : o.x), y: Math.round(corner.y < 0 ? o.y + o.h - h : o.y) };
      }) };
      if (!end) { setGuides(lines); setBook(b); return; }
      // Dropping into a frame joins it; dragging out leaves it.
      if (!corner) b.items = b.items.map((o) => {
        if (!ids.includes(o.id)) return o;
        const home = b.items.filter((f) => f.kind === "Frame" && !f.flowOnly && f.id !== o.id && !within(b, f, o.id) && o.x + o.w / 2 > f.x && o.x + o.w / 2 < f.x + f.w && o.y + o.h / 2 > f.y && o.y + o.h / 2 < f.y + f.h)
          .sort((p, q) => p.w * p.h - q.w * q.h)[0];
        const { parent: _, ...rest } = o;
        return home && (o.kind !== "Frame" || home.w * home.h > o.w * o.h) ? { ...rest, parent: home.id } : rest;
      });
      remember(base); editing.current = ""; display(b); save(b);
    }, !!corner);
  }
  const within = (b: Book, i: Item, id: string): boolean => { for (let p = i.parent, n = 0; p && n < 64; p = byId(b, p)?.parent, n++) if (p === id) return true; return false; };

  // ---- connections -------------------------------------------------------------------------------------
  function inspectLink(index: number) {
    select([]); setInside(""); setConnecting(null);
    setLinkId(book.links[index]?.id ?? "");
    area.current?.focus({ preventScroll: true });
  }
  function deleteBranch() {
    if (!relation) return;
    edit((b) => b.links.splice(edge, 1));
    choose([]);
    area.current?.focus({ preventScroll: true });
  }
  function join(item: Item, from: Side, target: string) {
    const existing = book.links.findIndex((l) => l.from === item.id && l.to === target);
    if (existing >= 0) return inspectLink(existing);
    edit((b) => connect(b, item.id, target, from));
    select([]); setConnecting(null);
    setLinkId(current.current.links.at(-1)!.id!);
  }
  function beginLink(e: PointerEvent, item: Item, from: Side) {
    if (e.button !== 0 || gesture.current || !area.current) return;
    e.preventDefault(); e.stopPropagation();
    const startAt = anchor(item, from), el = area.current;
    let moved = false;
    begin(e, (x, y, end) => {
      moved ||= Math.hypot(x - e.clientX, y - e.clientY) > 4;
      const hit = document.elementFromPoint?.(x, y)?.closest<HTMLElement>("[data-object]");
      const target = hit && el.contains(hit) && hit.dataset.object !== item.id ? hit.dataset.object : undefined;
      const p = world(x, y);
      if (!end) { if (moved) setDraft({ start: startAt, end: p, target }); return; }
      if (!moved) { choose([item.id]); setConnecting({ item, side: from }); }
      else if (target && byId(current.current, target)?.kind !== "Frame") join(item, from, target);
      // Letting go over empty canvas means "and this leads to something I have not written yet".
      else add("Note", "", { at: { x: p.x - (from === "left" ? 224 : from === "right" ? 0 : 112), y: p.y - (from === "top" ? 120 : from === "bottom" ? 0 : 60) }, from: { item, side: from } });
    }, true);
  }

  // ---- making, removing and arranging --------------------------------------------------------------------
  type Extra = { at?: Point; from?: { item: Item; side: Side }; quiet?: boolean; after?: string } & Partial<Item>;
  const sizes: Partial<Record<Kind, [number, number]>> = { Heading: [320, 64], Paragraph: [300, 96], Table: [320, 180], Chart: [320, 180], Code: [360, 180], Model: [460, 320], Image: [320, 240], Highlight: [340, 200], File: [340, 220], Frame: [560, 400], Shape: [180, 90], Divider: [240, 20] };
  /** A free place near an item that keeps the whole board compact, so all of it can still be read at once. */
  function beside(i: Item, w: number, h: number): Point {
    const solid = current.current.items.filter((o) => !o.flowOnly && o.kind !== "Frame"), all = bounds(solid);
    const free = (p: Point) => solid.every((o) => o.x + o.w + 14 <= p.x || o.y + o.h + 14 <= p.y || p.y + h + 14 <= o.y || p.x + w + 14 <= o.x);
    const cost = (p: Point) => Math.hypot(p.x + w / 2 - i.x - i.w / 2, p.y + h / 2 - i.y - i.h / 2)
      + Math.max(0, all.x - p.x, p.x + w - all.x - all.w) + 1.4 * Math.max(0, all.y - p.y, p.y + h - all.y - all.h);
    const spots = [48, 72, 120, 200, 320, 480].flatMap((gap): Point[] => {
      const [l, r, t, b] = [i.x - w - gap, i.x + i.w + gap, i.y - h - gap, i.y + i.h + gap], [end, foot] = [i.x + i.w - w, i.y + i.h - h];
      return [{ x: i.x, y: b }, { x: end, y: b }, { x: r, y: i.y }, { x: r, y: foot }, { x: l, y: i.y }, { x: l, y: foot }, { x: i.x, y: t }, { x: end, y: t }, { x: r, y: b }, { x: l, y: b }, { x: r, y: t }, { x: l, y: t }];
    }).filter(free).sort((a, b) => cost(a) - cost(b));
    return spots[0] ?? { x: i.x, y: all.y + all.h + 64 };
  }
  function room(w: number, h: number): Point {
    // Free space in what the person can see, nearest its middle; otherwise beside everything else.
    const el = area.current, v = camera.current;
    const l = (24 - v.x) / v.z, t = (24 - v.y) / v.z, r = ((el?.clientWidth || 900) - 24 - v.x) / v.z - w, m = ((el?.clientHeight || 600) - 84 - v.y) / v.z - h;
    const solid = current.current.items.filter((i) => !i.flowOnly && i.kind !== "Frame");
    const free = (x: number, y: number) => solid.every((o) => o.x + o.w + 14 <= x || o.y + o.h + 14 <= y || y + h + 14 <= o.y || x + w + 14 <= o.x);
    const mid = { x: (l + r) / 2, y: (t + m) / 2 };
    const spots = [mid, ...solid.slice(-60).flatMap((o) => [{ x: o.x + o.w + 24, y: o.y }, { x: o.x, y: o.y + o.h + 24 }, { x: o.x - w - 24, y: o.y }, { x: o.x, y: o.y - h - 24 }])]
      .filter((p) => p.x >= l && p.x <= r && p.y >= t && p.y <= m && free(p.x, p.y))
      .sort((a, b) => Math.hypot(a.x - mid.x, a.y - mid.y) - Math.hypot(b.x - mid.x, b.y - mid.y));
    const spot = spots[0] ?? (solid.length ? { x: Math.max(...solid.map((o) => o.x + o.w)) + 24, y: Math.min(...solid.map((o) => o.y)) } : mid);
    return { x: Math.round(spot.x), y: Math.round(spot.y) };
  }
  /** The frame a new item lands in, so it belongs where it is seen. */
  const homeOf = (i: Item, b = current.current) => (i.kind === "Frame" ? undefined : b.items.filter((f) => f.kind === "Frame" && !f.flowOnly && i.x >= f.x && i.x + i.w <= f.x + f.w && i.y >= f.y && i.y + i.h <= f.y + f.h).sort((p, q) => p.w * p.h - q.w * q.h)[0]?.id);
  function add(kind: Kind, text = "", { at, from, quiet, after, ...rest }: Extra = {}) {
    const id = rest.id ?? uid(), [w, h] = sizes[kind] ?? [224, 120], p = at ?? room(w, h);
    const i: Item = { id, kind, text, x: Math.round(p.x), y: Math.round(p.y), w, h, ...rest, ...(flow ? { flowOnly: true } : {}) };
    const home = flow ? undefined : homeOf(i);
    if (home) i.parent = home;
    edit((b) => {
      if (kind === "Frame") b.items.unshift(i); else b.items.push(i);
      if (flow) { const here = after ?? selected.at(-1); b.order.splice(here && b.order.includes(here) ? b.order.indexOf(here) + 1 : b.order.length, 0, id); }
      if (from) connect(b, from.item.id, id, from.side);
    });
    choose([id]);
    if (!quiet && written(i)) { setInside(id); focus({ id }); }
    if (!flow) bring([i]);
    return id;
  }
  /** Returns false, leaving the selection unconsumed, when the excerpt cannot be stored. */
  function addHighlight(h: Highlight, body = h.body ?? "", web?: WebSource): boolean {
    const excerpt = body.slice(h.start, h.end);
    if (!excerpt.trim()) return true;
    // Reading the book back rejects an excerpt with neither a path nor its own text.
    if (h.path === undefined && h.body === undefined) {
      status("Cannot add this excerpt: its source has no path or attached text.");
      return false;
    }
    const lines = Math.ceil(excerpt.length / 46) + excerpt.split("\n").length;
    add("Highlight", excerpt, { quiet: true, highlight: h, ...(web ? { web } : {}), h: Math.min(320, Math.max(120, 62 + lines * 21)) });
    say(web ? "Added with its page and time" : "Added with its source and revision");
    return true;
  }
  const handled = useRef<unknown>(undefined);
  useEffect(() => {
    if (side !== (destination ?? "main") || !fileSelection || fileSelection === handled.current) return;
    handled.current = fileSelection;
    if (addHighlight(fileSelection.source, fileSelection.text)) fileSelection.consume();
  }, [fileSelection, side]);
  const clipped = useRef<unknown>(undefined);
  useEffect(() => {
    if (side !== (destination ?? "main") || !clip || clip === clipped.current || !webUrl(clip.web.url)) return;
    clipped.current = clip;
    if (clip.image) { add("Image", clip.text, { quiet: true, image: clip.image, web: clip.web }); say("Added with its page and time"); }
    else addHighlight({ name: clip.web.title.slice(0, 200) || clip.web.url, start: 0, end: clip.text.length, body: clip.text }, clip.text, clip.web);
    clip.consume();
  }, [clip, side]);
  function importImage(file: File, at?: Point) {
    if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) return say("Choose a PNG, JPEG, WebP or GIF image");
    const reader = new FileReader();
    reader.onload = () => {
      const image = String(reader.result), shape = new Image();
      const put = (w = 320, h = 240) => {
        const k = Math.min(1, 420 / w, 420 / h);
        add("Image", file.name.replace(/\.\w+$/, ""), { quiet: true, image, w: Math.max(96, Math.round(w * k)), h: Math.max(64, Math.round(h * k)), ...(at ? { at } : {}) });
      };
      shape.onload = () => put(shape.naturalWidth || undefined, shape.naturalHeight || undefined);
      shape.onerror = () => put();
      shape.src = image;
    };
    reader.onerror = () => say("That image could not be read");
    reader.readAsDataURL(file);
  }
  function frame(items: Item[]) {
    if (!items.length) { add("Frame", ""); return; }
    const id = uid(), b0 = bounds(items);
    edit((b) => {
      b.items.unshift({ id, kind: "Frame", text: "", x: b0.x - 24, y: b0.y - 24, w: b0.w + 48, h: b0.h + 48 });
      for (const i of items) byId(b, i.id).parent = id;
    });
    choose([id]); setInside(id); focus({ id });
  }
  function duplicate(items: Item[]) {
    const ids = new Map(items.map((i) => [i.id, uid()]));
    edit((b) => {
      for (const i of items) {
        const { parent, ...rest } = i, id = ids.get(i.id)!;
        b.items.push({ ...rest, id, x: i.x + 28, y: i.y + 28, ...(flow ? { flowOnly: true } : {}), ...(parent ? { parent: ids.get(parent) ?? parent } : {}) });
        if (flow) b.order.splice(b.order.indexOf(items.at(-1)!.id) + 1 + items.indexOf(i), 0, id);
      }
      if (!flow) for (const l of current.current.links) { const from = ids.get(l.from), to = ids.get(l.to); if (from && to) b.links.push({ ...l, id: uid(), from, to }); }
    });
    choose([...ids.values()]);
  }
  /** Removing something from one view never takes it out of the other. */
  function drop(ids: string[]) {
    if (!ids.length) return;
    const kept = ids.filter((id) => (flow ? !byId(book, id)?.flowOnly : book.order.includes(id)));
    const at = Math.max(0, book.order.indexOf(ids[0]!) - 1);
    edit((b) => {
      remove(b, ids.filter((id) => !kept.includes(id)));
      if (flow) b.order = b.order.filter((id) => !kept.includes(id));
      else {
        for (const id of kept) { const i = byId(b, id); i.flowOnly = true; delete i.parent; }
        b.links = b.links.filter((l) => !kept.includes(l.from) && !kept.includes(l.to));
        b.route = b.route.filter((id) => !kept.includes(id));
        for (const i of b.items) if (i.parent && kept.includes(i.parent)) delete i.parent;
      }
    });
    if (kept.length) say(flow ? "Still on the canvas" : "Still in the document");
    const next = flow ? current.current.order[at] : undefined;
    choose(next ? [next] : []);
    area.current?.focus({ preventScroll: true });
  }
  function project() {
    const ids = active.map((i) => i.id);
    edit((b) => {
      for (const id of ids) {
        const i = byId(b, id);
        if (!flow) { if (!b.order.includes(id)) b.order.push(id); }
        else if (i.flowOnly) { delete i.flowOnly; const [w, h] = sizes[i.kind] ?? [224, 120]; Object.assign(i, { w, h, ...room(w, h) }); current.current = b; }
      }
    });
    switchMode(flow ? "Freeform" : "Flow");
    requestAnimationFrame(() => { choose(ids); if (flow) fit(ids.map((id) => byId(current.current, id)), 1); else area.current?.querySelector(`[data-row="${ids[0]}"]`)?.scrollIntoView({ block: "center" }); });
  }
  const mark = (fn: (i: Item) => void, ids = selected) => edit((b) => { for (const id of ids) fn(byId(b, id)); });
  function line(how: "left" | "top" | "row" | "column") {
    const b0 = bounds(active);
    edit((b) => {
      if (how === "left") for (const i of active) byId(b, i.id).x = b0.x;
      if (how === "top") for (const i of active) byId(b, i.id).y = b0.y;
      if (how === "row" || how === "column") {
        const row = how === "row", sorted = [...active].sort((p, q) => (row ? p.x - q.x : p.y - q.y));
        let at = row ? b0.x : b0.y;
        for (const s of sorted) { const i = byId(b, s.id); if (row) { i.x = at; i.y = b0.y; at += i.w + 24; } else { i.y = at; i.x = b0.x; at += i.h + 24; } }
      }
    });
  }

  // ---- formal models --------------------------------------------------------------------------------------
  function formalize(items: Item[]) {
    const ids = new Set(items.map((i) => i.id)), made = draftModel(items, book.links.filter((l) => ids.has(l.from) && ids.has(l.to)), semantics?.known);
    if (!made.source) return say("Select notes that name things, and connect them");
    const b0 = bounds(items), [w, h] = sizes.Model ?? [224, 120];
    add("Model", made.source, { quiet: true, basis: made.basis, at: beside({ ...items[0]!, x: b0.x, y: b0.y, w: b0.w, h: b0.h }, w, h) });
    say(made.left.length ? `Drafted. Left out: ${made.left.slice(0, 2).join("; ")}${made.left.length > 2 ? `, and ${made.left.length - 2} more` : ""}` : "Drafted from your sketch. The sketch is unchanged.");
  }
  // ---- evidence -------------------------------------------------------------------------------------------
  /** Point the record at the claim the way RealityTrace says it points. No direction means no relation. */
  const points = (b: Book, card: string, claim: string, f: Finding) => {
    if ([card, claim].some((id) => !b.items.some((i) => i.id === id && !i.flowOnly))) return;
    if (!b.links.some((l) => l.from === card && l.to === claim)) connect(b, card, claim);
    const l = b.links.find((x) => x.from === card && x.to === claim)!;
    if (f.direction === "unknown") delete l.relation; else l.relation = f.direction;
  };
  function cite(f: Finding, claim: Item) {
    if (!claim.role) mark((i) => { i.role = "claim"; }, [claim.id]);
    const about = f.check, seen = about.kind === "model" ? [claim, ...current.current.items].find((i) => i.kind === "Model" && i.text === about.source) : undefined;
    const card = add("File", findingRef(f.id), { quiet: true, w: 300, h: 150, role: "observation", basis: [claim.id, ...(seen ? [seen.id] : [])], ...(flow ? { after: claim.id } : { at: beside(claim, 300, 150) }) });
    edit((b) => points(b, card, claim.id, f));
    choose([claim.id]); say(outcome(f));
  }
  /** Look again and let the same card carry the new record. The earlier one stays in RealityTrace. */
  const recheck = (card: Item) => async (f: Finding) => {
    const claim = card.basis?.[0] ? byId(current.current, card.basis[0]) : undefined;
    // A checked model may have been edited since. What is asked again is what it says now.
    const about = f.check, model = card.basis?.[1] ? byId(current.current, card.basis[1]) : undefined;
    if (about.kind === "model" && !model) return "The model that was checked is no longer in this notebook. Check the claim again.";
    const reply = await findings.look(claim?.text.trim() || f.claim, about.kind === "model" ? { kind: "model", source: model!.text } : about);
    if (!reply.ok || !reply.finding) return reply.message ?? "The check could not be recorded.";
    const made = reply.finding;
    edit((b) => { const i = byId(b, card.id); if (!i) return; i.text = findingRef(made.id); if (claim) points(b, card.id, claim.id, made); });
    return "";
  };
  /** Put a model's concepts on the canvas as ordinary notes and named connections. */
  async function sketch(model: Item) {
    const r = await semantics?.read(model.text).catch(() => undefined);
    if (!r?.ok || !r.concepts.length) return say("Only a valid model can be laid out");
    const ids = new Map(r.concepts.map((c) => [c.name, uid()]));
    edit((b) => {
      for (const p of arrange(r.concepts, r.links, { x: 300, y: 150 })) b.items.push({ id: ids.get(p.name)!, kind: "Note", text: p.name, x: model.x + p.x, y: model.y + model.h + 60 + p.y, w: 200, h: 80 });
      for (const l of r.links) { const from = ids.get(l.from), to = ids.get(l.to); if (from && to) { connect(b, from, to); const e = b.links.find((x) => x.from === from && x.to === to); if (e && !e.label) e.label = l.label; } }
      const m = byId(b, model.id); m.basis = [...ids.values()];
    });
    choose([...ids.values()]);
    fit([model, ...[...ids.values()].map((id) => byId(current.current, id))]);
  }
  const pick = (model: Item) => (name: string) => {
    const found = sketchOf(current.current, model, name).filter((i) => !i.flowOnly);
    if (!found.length) return say(`No note is named “${name}”`);
    if (flow) switchMode("Freeform");
    requestAnimationFrame(() => { choose(found.map((i) => i.id)); fit(found, 1); });
  };
  async function exportModel(model: Item, id: string, file: string) {
    try { download(file, await semantics!.project!(model.text, id)); } catch (e) { say(e instanceof Error ? e.message : "The model could not be exported"); }
  }
  function download(name: string, text: string) {
    const a = document.createElement("a"), url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---- asking, and receiving ---------------------------------------------------------------------------------
  function ask(intent: Intent, items: Item[]) {
    const ids = items.map((i) => i.id);
    const links = relation && !items.length ? [relation] : book.links.filter((l) => ids.includes(l.from) && ids.includes(l.to));
    const said = (i: Item) => {
      const f = findings.all.find((x) => x.id === findingOf(i.text));
      if (!f) return undefined;
      const what = f.check.kind === "passage" ? `RealityTrace looked for ${JSON.stringify(f.check.words.slice(0, 400))} in ${f.check.subject.path}` : "DomainForge was asked to read a model";
      return `${what}. ${outcome(f)} (${f.direction}, ${f.at.slice(0, 16)}). ${lapsed(f)}`.trim();
    };
    onDiscuss?.(question(intent, items, links, said), ids.map((refId) => ({ surfaceId: key, refId })));
  }
  const reply = useMemo(() => (review ? readReply(review.text, book.items) : undefined), [review, book.items]);
  function accept() {
    if (!review || !reply) return;
    const words = reply.blocks.filter((b) => ["Paragraph", "Heading", "List", "Checklist", "Quote", "Divider"].includes(b.kind)), things = reply.blocks.filter((b) => !words.includes(b));
    const cards: Block[] = flow ? reply.blocks : [...(words.length ? [{ id: uid(), kind: "Note" as const, text: toMarkdown(words as Item[]).trim() }] : []), ...things];
    const ids: string[] = [];
    edit((b) => {
      const at = first ? b.order.indexOf(first.id) + 1 : b.order.length;
      // The reply arrives together, in clear space, so it can be read before it is mixed in.
      const sized = cards.map((c) => { const [w, h] = sizes[c.kind] ?? [280, 140]; return { c, w: c.kind === "Note" ? 280 : w, h: c.kind === "Note" ? Math.min(420, Math.max(80, 50 + Math.ceil(c.text.length / 38) * 21)) : h }; });
      const spot = flow || !sized.length ? { x: 0, y: 0 } : room(Math.max(...sized.map((s) => s.w)), sized.reduce((h, s) => h + s.h + 40, -40));
      sized.forEach(({ c, w, h }, n) => {
        const made: Item = { ...c, origin: review.source, w, h, x: spot.x, y: spot.y, ...(flow ? { flowOnly: true } : {}) };
        spot.y += h + 40;
        const home = flow ? undefined : homeOf(made, b);
        b.items.push(home ? { ...made, parent: home } : made);
        ids.push(c.id);
        if (flow) b.order.splice(at + n, 0, c.id);
      });
      for (const l of reply.links) {
        // A connection lives on the canvas, so both of its ends must be there, whichever view this was accepted in.
        if ([l.from, l.to].some((id) => { const i = byId(b, id); return !i || i.flowOnly; })) continue;
        connect(b, l.from, l.to);
        const e = b.links.find((x) => x.from === l.from && x.to === l.to)!;
        e.dashed = true; e.label ||= l.label;
        if (l.relation) e.relation ??= l.relation;
      }
    });
    setReview(null);
    choose(ids);
    // The panel that held the focus is gone; keep the keyboard, and so Undo, on the work.
    area.current?.focus({ preventScroll: true });
    if (reply.links.length) say(`${reply.links.length} proposed connection${reply.links.length > 1 ? "s" : ""} added, dashed until you confirm`);
    if (!flow && ids.length) requestAnimationFrame(() => fit(ids.map((id) => byId(current.current, id)).filter(Boolean), 1));
  }

  // ---- presenting a route --------------------------------------------------------------------------------------
  const [present, setPresent] = useState(-1);
  function go(n: number) {
    const stop = book.route[(n + book.route.length) % book.route.length];
    if (!stop) return setPresent(-1);
    setPresent(book.route.indexOf(stop));
    choose([]);
    fit([byId(book, stop)], 2);
    area.current?.focus({ preventScroll: true });
  }

  // ---- keyboard and clipboard -----------------------------------------------------------------------------------
  const isTyping = (e: { target: EventTarget | null }) => !!(e.target as Element | null)?.closest?.("input,textarea,select,[contenteditable]");
  function keys(e: KeyboardEvent) {
    const typing = isTyping(e), cmd = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (cmd && !e.altKey && k === "z" && !(e.target as Element).closest?.("input,textarea")) { e.preventDefault(); return history(!e.shiftKey); }
    if (cmd && k === "y" && !typing) { e.preventDefault(); return history(false); }
    if (cmd && k === "f") { e.preventDefault(); e.stopPropagation(); return setPanel("find"); }
    if (e.key === "Escape") {
      if (gesture.current) return stopGesture(true);
      e.stopPropagation();
      if (present >= 0) return setPresent(-1);
      if (panMode) setPanMode(false);
      else if (inside || (flow && typing)) { const id = inside || selected[0]; setInside(""); (document.activeElement as HTMLElement | null)?.blur?.(); if (id) select([id]); }
      else { setPanel(""); setReview(null); choose([]); show(""); }
      return area.current?.focus({ preventScroll: true });
    }
    if (typing) return;
    if (present >= 0) {
      if (["ArrowRight", "ArrowDown", " ", "PageDown", "Enter"].includes(e.key)) { e.preventDefault(); go(present + 1); }
      else if (["ArrowLeft", "ArrowUp", "PageUp"].includes(e.key)) { e.preventDefault(); go(present - 1); }
      return;
    }
    if ((e.target as Element).closest?.("[role=menu],.cw-side,.cw-float,.cw-dock,.cw-bar") ) return;
    if (relation && !cmd && !e.altKey) {
      if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); return deleteBranch(); }
      if (e.key === "Enter" || e.key === "F2" || (e.key.length === 1 && e.key !== " ")) {
        e.preventDefault();
        nameInput.current?.select();
        if (e.key.length === 1) edit((b) => (b.links[edge]!.label = e.key), "edge" + linkId);
        return;
      }
    }
    const step = e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 1;
    if (cmd && k === "a") choose(flow ? [...book.order] : board.map((i) => i.id));
    else if (cmd && k === "d") { if (active.length) duplicate(active); }
    else if (cmd && (k === "=" || k === "+")) zoom(1.25);
    else if (cmd && k === "-") zoom(0.8);
    else if (cmd && k === "0") zoomTo(1);
    else if (cmd) return;
    else if (e.key === "?") setPanel(panel === "keys" ? "" : "keys");
    else if (e.key === "Delete" || e.key === "Backspace") { if (selected.length) drop(selected); else return; }
    else if (flow && e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) shift(step);
    else if (flow && (e.key === "ArrowUp" || e.key === "ArrowDown") && first) {
      const shownIds = rows.map((r) => r.item.id), at = shownIds.indexOf(selected.at(-1)!), next = shownIds[at + step];
      if (!next) return e.preventDefault();
      if (e.shiftKey) { const a = shownIds.indexOf(anchorRow.current || first.id), z = at + step; select(shownIds.slice(Math.min(a, z), Math.max(a, z) + 1).sort((p, q) => step * (shownIds.indexOf(p) - shownIds.indexOf(q)))); }
      else { anchorRow.current = next; select([next]); }
      area.current?.querySelector(`[data-row="${next}"]`)?.scrollIntoView({ block: "nearest" });
    }
    else if (!flow && active.length && e.key.startsWith("Arrow")) {
      const all = new Set(selected);
      for (const o of board) if (o.parent && all.has(o.parent)) all.add(o.id);
      edit((b) => { for (const id of all) byId(b, id)[e.key === "ArrowUp" || e.key === "ArrowDown" ? "y" : "x"] += step * (e.shiftKey ? 24 : 4); }, "nudge" + selected.join());
    }
    else if ((e.key === "Enter" || e.key === "F2") && first) enter(first);
    else if (!flow && !e.altKey && k === "n") add("Note");
    else if (!flow && !e.altKey && k === "t") add("Paragraph");
    else if (!flow && !e.altKey && k === "f") frame(active);
    else if (!flow && !e.altKey && k === "h") setPanMode(!panMode);
    else if (!flow && !e.altKey && k === "v") setPanMode(false);
    else if (!flow && !e.altKey && e.shiftKey && e.code === "Digit1") fit(board);
    else if (!flow && !e.altKey && e.shiftKey && e.code === "Digit2") fit(active);
    else if (flow && !e.altKey && e.key.length === 1 && e.key !== " " && !first) add("Paragraph", e.key === "/" ? "" : e.key);
    else return;
    e.preventDefault();
  }
  const writeIn = (i: Item) => { choose([i.id]); setInside(i.id); focus({ id: i.id }); };
  function enter(i: Item, on?: Element) {
    if (i.kind === "Image") return on?.closest("figcaption") ? writeIn(i) : show(i.id);
    if (i.kind === "File" && !source(i) && openFile && !/^(record|surface):/.test(i.text)) return openFile(i.text, i.resource);
    choose([i.id]); setInside(i.id);
    if (written(i)) focus({ id: i.id });
    else requestAnimationFrame(() => area.current?.querySelector<HTMLElement>(`[data-object="${i.id}"] :is(blockquote,textarea,button)`)?.focus());
  }
  /** Copies as Markdown for other programs and as whole items for any composition. */
  function copyOut(e: React.ClipboardEvent, cut: boolean) {
    if (isTyping(e) || !active.length || !window.getSelection()?.isCollapsed) return;
    e.preventDefault();
    const ids = new Set(selected), items = (flow ? book.order.filter((id) => ids.has(id)).map((id) => byId(book, id)) : active);
    e.clipboardData.setData("text/plain", toMarkdown(items.filter((i) => i.kind !== "Frame")).trim());
    e.clipboardData.setData(CLIP, JSON.stringify({ ...emptyBook(), items: items.map(({ parent, flowOnly, ...i }) => (parent && ids.has(parent) ? { ...i, parent } : i)), links: flow ? [] : book.links.filter((l) => ids.has(l.from) && ids.has(l.to)) }));
    if (cut) drop(selected);
    else say(items.length > 1 ? `Copied ${items.length} items` : "Copied");
  }
  function pasteIn(e: React.ClipboardEvent) {
    const typing = isTyping(e), file = e.clipboardData.files[0];
    if ((e.target as Element).closest?.("input,textarea")) return;
    if (file?.type.startsWith("image/")) { e.preventDefault(); return importImage(file); }
    const whole = e.clipboardData.getData(CLIP), text = e.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
    if (whole) {
      try {
        const from = decode(whole), ids = new Map(from.items.map((i) => [i.id, uid()]));
        e.preventDefault();
        const b0 = bounds(from.items), p = flow ? { x: 0, y: 0 } : room(b0.w, b0.h);
        edit((b) => {
          const at = first ? b.order.indexOf(selected.at(-1)!) + 1 : b.order.length;
          from.items.forEach((i, n) => {
            const { parent, basis, ...rest } = i, home = parent && ids.get(parent), id = ids.get(i.id)!;
            const made: Item = { ...rest, id, x: i.x - b0.x + p.x, y: i.y - b0.y + p.y, ...(home ? { parent: home } : {}), ...(basis ? { basis: basis.map((x) => ids.get(x) ?? x) } : {}), ...(flow ? { flowOnly: true } : {}) };
            if (made.kind === "Frame") b.items.unshift(made); else b.items.push(made);
            if (flow) b.order.splice(at + n, 0, id);
          });
          if (!flow) for (const l of from.links) b.links.push({ ...l, id: uid(), from: ids.get(l.from)!, to: ids.get(l.to)! });
        });
        choose([...ids.values()]);
        return;
      } catch { /* Not ours: paste it as text. */ }
    }
    if (!text.trim()) return;
    const bare = text.trim(), el = (e.target as Element).closest?.<HTMLElement>("[contenteditable]");
    if (typing && el) {
      const [a, z] = caretOf(el), i = byId(book, el.dataset.edit!);
      if (webUrl(bare) && z > a && i) {
        e.preventDefault();
        const linked = `[${i.text.slice(a, z)}](${bare})`;
        edit((b) => (byId(b, i.id).text = i.text.slice(0, a) + linked + i.text.slice(z)));
        return focus({ id: i.id, at: a + linked.length });
      }
      if (!flow || !text.trim().includes("\n") || i?.kind === "Code") return;
      e.preventDefault();
      return insertBlocks(fromMarkdown(text).blocks, i, [a, z]);
    }
    e.preventDefault();
    if (flow) return insertBlocks(fromMarkdown(text).blocks);
    const link: boolean = webUrl(bare);
    if (link) return void add("Link", bare, { quiet: true });
    const blocks = fromMarkdown(text).blocks;
    if (blocks.length === 1 && !["Paragraph", "List", "Checklist", "Quote", "Heading"].includes(blocks[0]!.kind)) { const { id, kind, text: t, ...rest } = blocks[0]!; return void add(kind, t, { ...rest, quiet: true }); }
    const lines = Math.ceil(bare.length / 34) + bare.split("\n").length;
    add("Note", bare, { quiet: true, w: bare.length > 200 ? 320 : 224, h: Math.min(420, Math.max(80, 30 + lines * 20)) });
  }
  /** Long text becomes several cards, side by side, because one card holds a limited amount. Nothing is left out. */
  function addText(text: string, at?: { x: number; y: number }, origin?: string) {
    const parts: string[] = [];
    for (let rest = text; rest || !parts.length;) {
      const cut = rest.length <= CARD_TEXT ? rest.length : Math.max(rest.lastIndexOf("\n", CARD_TEXT - 1) + 1, 0) || CARD_TEXT - (/[\uD800-\uDBFF]/.test(rest[CARD_TEXT - 1]!) ? 1 : 0);
      parts.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    const from = at ?? (parts.length > 1 && !flow ? room(parts.length * 364, 320) : undefined);
    parts.forEach((part, n) => add("Note", part, { quiet: true, w: 340, h: 320, ...(from ? { at: { x: from.x + n * 364, y: from.y } } : {}), ...(origin ? { origin } : {}) }));
    if (parts.length > 1) say(`Added as ${parts.length} cards, in order`);
  }
  /** Put blocks after the one being written in. With a selection, they replace it and the text around it is kept. */
  function insertBlocks(blocks: Block[], into?: Item, [a, z]: [number, number] = [into?.text.length ?? 0, into?.text.length ?? 0]) {
    if (!blocks.length) return;
    const ids: string[] = [];
    edit((b) => {
      let at = into ? b.order.indexOf(into.id) + 1 : selected.length ? b.order.indexOf(selected.at(-1)!) + 1 : b.order.length;
      for (const block of blocks) {
        const id = b.items.some((i) => i.id === block.id) ? uid() : block.id;
        b.items.push({ ...block, id, x: 0, y: 0, w: 320, h: 120, flowOnly: true });
        b.order.splice(at++, 0, id);
        ids.push(id);
      }
      const held = into && byId(b, into.id), rest = held?.text.slice(z) ?? "", ahead = !!held && !a && !!rest;
      if (held) held.text = ahead ? rest : held.text.slice(0, a);
      // Written before the first letter: the block keeps its words and place on the canvas, and follows what came in.
      if (ahead) { b.order = b.order.filter((id) => id !== held!.id); b.order.splice(b.order.indexOf(ids.at(-1)!) + 1, 0, held!.id); }
      else if (held && rest) {
        const id = uid();
        b.items.push({ id, kind: held.kind, text: rest, ...(held.depth ? { depth: held.depth } : {}), x: 0, y: 0, w: 320, h: 120, flowOnly: true });
        b.order.splice(at, 0, id);
      }
      if (into && held && !held.text) { if (into.flowOnly) remove(b, [into.id]); else b.order = b.order.filter((id) => id !== into.id); }
    });
    choose([ids.at(-1)!]);
    focus({ id: ids.at(-1)! });
  }

  // ---- writing in Flow ---------------------------------------------------------------------------------------------
  const rows = useMemo(() => {
    const out: { item: Item; number: number }[] = [], count: number[] = [];
    let fold: { depth: number; level: number } | undefined;
    for (const id of book.order) {
      const i = byId(book, id);
      if (!i) continue;
      const depth = i.depth ?? 0, level = i.kind === "Heading" ? (i.level ?? 1) : i.kind === "Section" ? 0 : 9;
      if (fold && (level > fold.level || (fold.level === 0 && level === 9) || (fold.level === 0 && depth > fold.depth))) continue;
      fold = i.collapsed && (i.kind === "Heading" || i.kind === "Section") ? { depth, level } : undefined;
      if (i.kind !== "List" && i.kind !== "Checklist") count.length = 0;
      else { count.length = Math.min(count.length, depth + 1); count[depth] = i.ordered ? (count[depth] ?? 0) + 1 : 0; }
      out.push({ item: i, number: count[depth] ?? 0 });
    }
    return out;
  }, [book]);
  function shift(by: number) {
    const ids = book.order.filter((id) => selected.includes(id));
    if (!ids.length) return;
    const at = book.order.indexOf(by < 0 ? ids[0]! : ids.at(-1)!) + by;
    if (at < 0 || at >= book.order.length) return;
    const over = book.order[at]!;
    edit((b) => { b.order = b.order.filter((id) => !ids.includes(id)); b.order.splice(b.order.indexOf(over) + (by > 0 ? 1 : 0), 0, ...ids); });
  }
  function reorder(ids: string[], over: string, after: boolean) {
    if (ids.includes(over)) return;
    edit((b) => { b.order = b.order.filter((id) => !ids.includes(id)); b.order.splice(b.order.indexOf(over) + (after ? 1 : 0), 0, ...ids); });
  }
  const textual = (i: Item | undefined): boolean => !!i && written(i) && i.kind !== "Table" && i.kind !== "Chart";
  function neighbour(id: string, by: number, at?: number) {
    const n = rows.findIndex((r) => r.item.id === id), next = rows[n + by]?.item;
    if (!next) return false;
    choose([next.id]);
    if (written(next)) focus({ id: next.id, ...(at === undefined ? {} : { at }) });
    else { (document.activeElement as HTMLElement | null)?.blur?.(); area.current?.focus({ preventScroll: true }); area.current?.querySelector(`[data-row="${next.id}"]`)?.scrollIntoView({ block: "nearest" }); }
    return true;
  }
  function typed(i: Item, text: string, caret: number, el: HTMLElement) {
    if (flow && i.kind === "Paragraph") {
      const lead = Object.keys(starts).find((k) => text.startsWith(k) && caret === k.length && i.text !== text);
      if (lead) {
        const to = starts[lead]!;
        const rest = text.slice(lead.length);
        if (to.kind === "Divider") {
          const id = uid();
          edit((b) => { recast(byId(b, i.id), to); byId(b, i.id).text = ""; b.items.push({ id, kind: "Paragraph", text: rest, x: 0, y: 0, w: 300, h: 96, flowOnly: true }); b.order.splice(b.order.indexOf(i.id) + 1, 0, id); });
          return focus({ id, at: 0 });
        }
        edit((b) => { recast(byId(b, i.id), to); byId(b, i.id).text = rest; });
        return focus({ id: i.id, at: 0 });
      }
    }
    edit((b) => {
      const o = byId(b, i.id);
      o.text = text;
      // A note grows with its writing, so nothing typed is hidden.
      if (!flow && ["Note", "Paragraph", "Heading", "List", "Quote", "Shape", "Checklist"].includes(i.kind)) {
        const holder = el.closest<HTMLElement>(".cw-content");
        if (holder && holder.scrollHeight > holder.clientHeight + 1) o.h = Math.min(520, o.h + holder.scrollHeight - holder.clientHeight);
      }
    }, i.id);
    if (!flow) return;
    const m = /(^|\s)\/([\w ]{0,24})$|\[\[([^\]\n]{0,60})$/.exec(text.slice(0, caret));
    if (!m) return setSlash(null);
    const wiki = m[3] !== undefined, from = wiki ? caret - m[3]!.length - 2 : caret - m[2]!.length - 1;
    const at = window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0).getClientRects()[0] : undefined, row = el.closest<HTMLElement>(".cw-row")?.getBoundingClientRect();
    setSlash({ id: i.id, mark: wiki ? "[[" : "/", query: (wiki ? m[3]! : m[2]!).toLowerCase(), from, x: at && row ? Math.min(at.left - row.left, row.width - 260) : 0 });
    setOption(0);
  }
  const source = (i: Item) => sources.find((s) => s.id === i.text);
  const blocks: { label: string; icon: GlyphName; hint?: string; to: Partial<Item> }[] = [
    { label: "Text", icon: "text", to: { kind: "Paragraph" } }, { label: "Heading", icon: "text", hint: "#", to: { kind: "Heading" } },
    { label: "Subheading", icon: "text", hint: "##", to: { kind: "Heading", level: 2 } }, { label: "Bulleted list", icon: "flow", hint: "-", to: { kind: "List" } },
    { label: "Numbered list", icon: "flow", hint: "1.", to: { kind: "List", ordered: true } }, { label: "To do", icon: "check", hint: "[]", to: { kind: "Checklist" } },
    { label: "Quote", icon: "ask", hint: ">", to: { kind: "Quote" } }, { label: "Code", icon: "keys", hint: "```", to: { kind: "Code" } },
    { label: "Table", icon: "board", to: { kind: "Table", text: "Name,Value\nFirst,1\nSecond,2" } }, { label: "Chart", icon: "board", to: { kind: "Chart", text: "Before: 12\nAfter: 7" } },
    { label: "Formal model", icon: "model", to: { kind: "Model", text: "" } }, { label: "Collapsible section", icon: "down", to: { kind: "Section" } }, { label: "Divider", icon: "minus", hint: "---", to: { kind: "Divider" } },
  ];
  function offers(at: NonNullable<typeof slash>): Offer[] {
    const has = (s: string) => s.toLowerCase().includes(at.query.trim());
    const swap = (words: string) => {
      const i = byId(current.current, at.id), before = i.text.slice(0, at.from), rest = i.text.slice(at.from + at.mark.length + at.query.length);
      edit((b) => (byId(b, at.id).text = before + words + rest));
      setSlash(null);
      return { i, before, rest, empty: !(before + rest).trim() };
    };
    if (at.mark === "[[") {
      const linkTo = (t: string) => () => { swap(`[[${t}]]`); focus({ id: at.id, at: at.from + t.length + 4 }); };
      const known = (semantics?.known ?? []).filter((c) => has(c.name)).slice(0, 8);
      return [
        ...names.filter((n) => n !== title && has(n)).slice(0, 8).map((n) => ({ label: n, icon: "flow" as const, hint: "Notebook", run: linkTo(n) })),
        ...known.map((c) => ({ label: c.name, icon: "model" as const, hint: c.kind, run: linkTo(c.name) })),
        ...(at.query.trim() && !names.some((n) => n.toLowerCase() === at.query.trim()) ? [{ label: at.query.trim(), icon: "plus" as const, hint: "New notebook", run: linkTo(at.query.trim()) }] : []),
      ];
    }
    const put = (kind: Kind, text: string, rest: Partial<Item> = {}) => () => {
      const { i, empty } = swap("");
      if (empty) { edit((b) => { const o = byId(b, i.id); recast(o, { kind, text, ...rest }); }); if (written({ ...i, kind })) focus({ id: i.id }); else choose([i.id]); }
      else add(kind, text, { ...rest, after: i.id });
    };
    const loose = board.filter((i) => !book.order.includes(i.id) && has(label(i))).slice(0, 12);
    return [
      ...blocks.filter((b) => has(b.label)).map((b) => { const { kind, text = "", ...rest } = b.to; return { label: b.label, icon: b.icon, ...(b.hint ? { hint: b.hint } : {}), run: put(kind!, text, rest) }; }),
      ...(has("image") ? [{ label: "Image…", icon: "image" as const, run: () => { swap(""); picker.current?.click(); } }] : []),
      ...(has("excerpt from a file") && reveal ? [{ label: "Excerpt from a file…", icon: "source" as const, run: () => { swap(""); reveal(); } }] : []),
      ...loose.map((i) => ({ label: label(i), icon: "board" as const, hint: "Canvas", run: () => {
        const { i: here, empty } = swap("");
        edit((b) => { b.order.splice(b.order.indexOf(here.id) + 1, 0, i.id); if (empty) { if (here.flowOnly) remove(b, [here.id]); else b.order = b.order.filter((x) => x !== here.id); } });
        choose([i.id]);
      } })),
      ...sources.filter((s) => has(s.label)).slice(0, 12).map((s) => ({ label: s.label, icon: "file" as const, hint: "Record", run: put("File", s.id) })),
    ];
  }
  const offered = slash ? offers(slash) : [];
  function writing(e: KeyboardEvent<HTMLDivElement>, i: Item) {
    if (e.nativeEvent.isComposing) return;
    const el = e.currentTarget, cmd = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (cmd && ["b", "i", "e"].includes(k) && i.kind !== "Code") {
      e.preventDefault(); e.stopPropagation();
      const [a, z] = caretOf(el), m = k === "b" ? "**" : k === "i" ? "*" : "`", on = i.text.slice(a - m.length, a) === m && i.text.slice(z, z + m.length) === m;
      edit((b) => (byId(b, i.id).text = on ? i.text.slice(0, a - m.length) + i.text.slice(a, z) + i.text.slice(z + m.length) : i.text.slice(0, a) + m + i.text.slice(a, z) + m + i.text.slice(z)));
      const d = on ? -m.length : m.length;
      requestAnimationFrame(() => placeCaret(el, a + d, z + d));
      return;
    }
    if (!flow) return;
    if (slash && offered.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); return setOption((option + (e.key === "ArrowDown" ? 1 : -1) + offered.length) % offered.length); }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); return offered[Math.min(option, offered.length - 1)]!.run(); }
    }
    if (slash && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); return setSlash(null); }
    const [a, z] = caretOf(el), at = book.order.indexOf(i.id);
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); shift(e.key === "ArrowUp" ? -1 : 1); return focus({ id: i.id, at: a }); }
    if (!e.shiftKey && !cmd && e.key === "ArrowUp" && atEdge(el, "top")) { if (neighbour(i.id, -1)) e.preventDefault(); return; }
    if (!e.shiftKey && !cmd && e.key === "ArrowDown" && atEdge(el, "bottom")) { if (neighbour(i.id, 1, 0)) e.preventDefault(); return; }
    if (e.key === "Enter" && !e.shiftKey && ((i.kind !== "Code" && i.kind !== "Table" && i.kind !== "Chart") || cmd)) {
      e.preventDefault();
      const list = i.kind === "List" || i.kind === "Checklist";
      if (list && !i.text) return edit((b) => { const o = byId(b, i.id); if (o.depth) o.depth--; else recast(o, { kind: "Paragraph" }); });
      const id = uid(), cut = cmd && i.kind === "Code" ? i.text.length : a;
      edit((b) => {
        const o = byId(b, i.id);
        o.text = i.text.slice(0, cut);
        b.items.push({ id, kind: list ? i.kind : "Paragraph", text: i.text.slice(cmd && i.kind === "Code" ? cut : z), flowOnly: true, x: 0, y: 0, w: 300, h: 96, ...(i.depth ? { depth: i.depth } : {}), ...(i.ordered ? { ordered: true } : {}) });
        b.order.splice(at + 1, 0, id);
      });
      choose([id]);
      return focus({ id, at: 0 });
    }
    if (e.key === "Tab") {
      e.preventDefault();
      if (i.kind === "Code") return void document.execCommand("insertText", false, "  ");
      const depth = Math.min(6, Math.max(0, (i.depth ?? 0) + (e.shiftKey ? -1 : 1)));
      return edit((b) => { const o = byId(b, i.id); if (depth) o.depth = depth; else delete o.depth; });
    }
    if (e.key === "Backspace" && a === 0 && z === 0) {
      e.preventDefault();
      if (i.kind !== "Paragraph" && textual(i)) { edit((b) => recast(byId(b, i.id), { kind: "Paragraph" })); return focus({ id: i.id, at: 0 }); }
      if (i.depth) { edit((b) => { const o = byId(b, i.id); if (o.depth! > 1) o.depth!--; else delete o.depth; }); return focus({ id: i.id, at: 0 }); }
      const prev = rows[rows.findIndex((r) => r.item.id === i.id) - 1]?.item;
      if (!prev) return;
      if (i.text && !textual(prev)) return choose([prev.id]);
      edit((b) => {
        if (i.text) byId(b, prev.id).text = prev.text + i.text;
        if (i.flowOnly) remove(b, [i.id]); else b.order = b.order.filter((id) => id !== i.id);
      });
      choose([prev.id]);
      if (written(prev)) focus({ id: prev.id, at: prev.text.length }); else area.current?.focus({ preventScroll: true });
    }
  }

  // ---- what an item shows ---------------------------------------------------------------------------------------
  const [shown, show] = useState("");
  const openSource = (i: Item) => () => {
    const h = i.highlight!;
    if (reveal) reveal({ source: h, excerpt: i.text });
    else if (h.path && openFile) openFile(h.path, i.resource);
  };
  const setText = (i: Item) => (text: string) => edit((b) => (byId(b, i.id).text = text), i.id);
  function modelActions(i: Item) {
    const entries: Entry[] = [
      ...(semantics ? [{ label: "Lay out on the canvas", icon: "board" as const, run: () => void sketch(i), disabled: flow }] : []),
      ...(semantics?.project ? (semantics.exports ?? []).map((x, n) => ({ label: x.label, icon: "file" as const, ...(n ? {} : { group: "Export" }), run: () => void exportModel(i, x.id, x.file) })) : []),
    ];
    return entries.length ? <Menu label="Model actions" icon="more" end choices={entries} /> : null;
  }
  const adapted = (origin: string) => { const id = artifactOf(origin); return id ? ledger.held?.artifacts.find((a) => a.id === id)?.name ?? "a registered artifact" : /^(evt_)?[0-9a-f-]{20,}$/i.test(origin) ? "an agent's answer" : origin; };
  const body = (i: Item): ReactNode => {
    const live = flow || inside === i.id, s = source(i);
    const prose = (hint = hints[i.kind] ?? "Write") => (
      <Prose item={i} live={live} hint={hint} open={visit} focus={focusOn?.id === i.id ? focusOn : undefined}
        change={(text, caret, el) => typed(i, text, caret, el)} keys={(e) => writing(e, i)} leave={() => (editing.current = "")} />
    );
    if (i.highlight || i.kind === "Highlight")
      return <Excerpt item={i} folded={!!i.collapsed} toggle={() => mark((o) => { if (o.collapsed) delete o.collapsed; else o.collapsed = true; }, [i.id])} open={reveal || (i.highlight?.path && openFile) ? openSource(i) : undefined} openWeb={openWeb} />;
    switch (i.kind) {
      case "Image": return (
        <figure className="cw-image">
          {i.image && <img src={i.image} alt={i.text || "Image"} draggable={false} />}
          {(live || i.text) && <figcaption>{prose()}{i.web && <a href={i.web.url} target="_blank" rel="noopener noreferrer">{i.web.title || i.web.url}</a>}</figcaption>}
        </figure>
      );
      case "File": { const held = artifactOf(i.text); if (held) return <ArtifactCard id={held} state={ledger} open={() => { showRecord(held); setPanel("artifacts"); }} />;
        const seenAs = findingOf(i.text); if (seenAs) {
          const f = findings.all.find((x) => x.id === seenAs), at = f?.check.kind === "passage" ? f.check.subject : undefined;
          return <FindingCard id={seenAs} state={findings} claim={i.basis?.[0] ? byId(book, i.basis[0])?.text : undefined} model={i.basis?.[1] ? byId(book, i.basis[1])?.text : undefined} again={live ? recheck(i) : undefined}
            open={at && openFile ? () => openFile(at.path, at.rootId && at.environmentId ? { rootId: at.rootId, environmentId: at.environmentId } : undefined) : undefined} />;
        } }
        return s ? <div className="cw-record"><header><Glyph name="file" /><span>{s.label}</span></header><div className="cw-scroll" tabIndex={0} aria-label={s.label}>{s.view}</div></div>
        : <button type="button" className="cw-file" disabled={!openFile || i.text.startsWith("record:") || i.text.startsWith("surface:")} onClick={() => openFile?.(i.text, i.resource)}><Glyph name="file" /><span>{label(i)}<small>{/^(record|surface):/.test(i.text) ? "Not available here" : i.text}</small></span></button>;
      case "Model": return <ModelCard item={i} semantics={semantics} live={live} change={setText(i)} pick={pick(i)} actions={modelActions(i)} />;
      case "Table": return <>{!(live && (inside === i.id || focusOn?.id === i.id)) && <Grid text={i.text || "Name,Value"} open={visit} />}{live && <details className="cw-data" open={!flow && inside === i.id}><summary>Edit values</summary>{prose()}</details>}</>;
      case "Chart": return <><Bars text={i.text} />{live && <details className="cw-data" open={!flow && inside === i.id}><summary>Edit values</summary>{prose()}</details>}</>;
      case "Code": return <div className="cw-code">{live ? prose() : <pre><code>{i.text}</code></pre>}{i.lang && <small>{i.lang}</small>}</div>;
      case "Divider": return <hr />;
      case "Link": return live && !flow ? prose() : <div className="cw-link"><Glyph name="web" />{webUrl(i.text) && !flow ? <a href={i.text} target="_blank" rel="noopener noreferrer">{i.text.replace(/^https?:\/\/(www\.)?/, "")}</a> : prose()}</div>;
      case "Checklist": return <div className="cw-check"><input type="checkbox" checked={!!i.checked} aria-label={"Done: " + label(i)} onChange={(e) => mark((o) => { if (e.target.checked) o.checked = true; else delete o.checked; }, [i.id])} /><div data-done={i.checked}>{prose()}</div></div>;
      default: return prose();
    }
  };
  /** The kind of statement this is and how it stands, in words. Colour only repeats it. */
  const statement = (i: Item) => {
    if (!i.role) return null;
    const s = standing(book, i.id), judged = i.role === "claim" || i.role === "decision" || i.role === "assumption";
    const how = s.against.length ? `${s.for.length} for, ${s.against.length} against` : s.backing === "none" ? "no support yet" : s.backing === "reasoned" ? "reasoned" : s.backing === "cited" ? "source cited" : "record linked";
    const looked = [...s.for, ...s.against].flatMap((x) => { const f = findings.all.find((y) => y.id === findingOf(x.text)); return f ? [f] : []; });
    const stale = looked.some((f) => lapsed(f, i.text));
    return <div className="cw-role" data-role={i.role} data-against={!!s.against.length || undefined}><b>{i.role}</b>{judged && <span>{stale ? "check is out of date" : looked.length && !s.against.length ? "checked" : how}</span>}</div>;
  };

  // ---- the canvas -----------------------------------------------------------------------------------------------
  // A large board draws only what is near the view. Whatever is selected or being edited always stays drawn.
  const seen = useMemo(() => {
    const el = area.current;
    if (flow || board.length < 120 || !el?.clientWidth) return "";
    const pad = 400, l = (-view.x - pad) / view.z, t = (-view.y - pad) / view.z, r = (el.clientWidth - view.x + pad) / view.z, m = (el.clientHeight - view.y + pad) / view.z;
    return "|" + board.filter((i) => i.x < r && i.x + i.w > l && i.y < m && i.y + i.h > t).map((i) => i.id).join("|") + "|";
  }, [flow, board, view]);
  const drawn = (id: string) => !seen || seen.includes("|" + id + "|") || selected.includes(id) || inside === id;
  const far = view.z < 0.32;
  const lines = useMemo(() => {
    if (flow) return [];
    const at = new Map(board.map((i) => [i.id, i]));
    return book.links.flatMap((l, n) => {
      const a = at.get(l.from), b = at.get(l.to);
      if (!a || !b) return [];
      const near = board.length > 60 ? board.filter((o) => o === a || o === b || (o.x < Math.max(a.x + a.w, b.x + b.w) + 80 && o.x + o.w > Math.min(a.x, b.x) - 80 && o.y < Math.max(a.y + a.h, b.y + b.h) + 80 && o.y + o.h > Math.min(a.y, b.y) - 80)) : board;
      return [{ l, n, points: route(near, a, b, l.side) }];
    });
  }, [flow, book.links, board]);
  const objects = useMemo(() => flow ? null : board.map((i) => {
    if (!drawn(i.id)) return null;
    const on = selected.includes(i.id), work = inside === i.id, stop = book.route.indexOf(i.id);
    return (
      <article key={i.id} data-object={i.id} data-kind={i.kind} data-tone={i.tone} data-role={i.role} data-selected={on || undefined} data-inside={work || undefined} data-target={draft?.target === i.id || undefined}
        tabIndex={0} aria-label={[i.role ?? (i.kind === "Highlight" ? "Excerpt" : i.kind), label(i)].join(": ")} aria-current={on || undefined}
        style={{ transform: `translate(${i.x}px,${i.y}px)`, width: i.w, height: i.collapsed && i.highlight ? "auto" : i.h }}
        onPointerDown={(e) => {
          if (connecting && connecting.item.id !== i.id && i.kind !== "Frame") { e.preventDefault(); e.stopPropagation(); return join(connecting.item, connecting.side, i.id); }
          grab(e, i);
        }}
        onFocus={(e) => { if (e.target === e.currentTarget && !selected.includes(i.id) && !connecting && !gesture.current) choose([i.id]); }}
        onKeyDown={(e) => { if (e.key === "Enter" && connecting && connecting.item.id !== i.id && e.target === e.currentTarget) { e.preventDefault(); e.stopPropagation(); join(connecting.item, connecting.side, i.id); } }}
        onClickCapture={(e) => { if (dragged.current) { dragged.current = false; e.preventDefault(); e.stopPropagation(); } }}
        onDoubleClick={(e) => { e.stopPropagation(); if (!(e.target as Element).closest("button,a,summary")) enter(i, e.target as Element); }}>
        <span className="cw-grip cw-handle" aria-hidden="true" />
        {i.kind === "Frame" ? (
          <><header className="cw-frame-name">{work ? body(i) : <span>{i.text || "Frame"}</span>}</header>{far && <FrameMap frame={i} book={book} />}</>
        ) : (
          <>{statement(i)}<Content>{body(i)}</Content>{i.origin && <small className="cw-origin">Adapted from {adapted(i.origin)}</small>}</>
        )}
        {stop >= 0 && <i className="cw-stop" title={`Stop ${stop + 1} on the route`}>{stop + 1}</i>}
        {on && selected.length === 1 && !hand && (
          <>
            {i.kind !== "Frame" && sides.map((s) => (
              <button key={s} type="button" className="cw-port cw-handle" data-side={s} aria-label={"Connect from " + s} title="Drag to connect, or click and choose" onPointerDown={(e) => beginLink(e, i, s)} onClick={(e) => { if (e.detail === 0) { setConnecting({ item: i, side: s }); } }} />
            ))}
            {([[-1, -1], [1, -1], [-1, 1], [1, 1]] as const).map(([x, y]) => (
              <span key={x + "," + y} className="cw-corner cw-handle" data-x={x} data-y={y} aria-hidden="true" onPointerDown={(e) => grab(e, i, { x, y })} />
            ))}
          </>
        )}
      </article>
    );
  }), [flow, book, board, selected, inside, seen, far, hand, connecting, focusOn, draft?.target, sources, ledger, findings, semantics, reveal, openFile, openWeb, visit]);

  // ---- the document -----------------------------------------------------------------------------------------------
  const [dropAt, setDropAt] = useState<{ id: string; after: boolean } | null>(null);
  function dragRow(e: PointerEvent, i: Item) {
    if (e.button !== 0 || gesture.current) return;
    e.preventDefault(); e.stopPropagation();
    const ids = selected.includes(i.id) ? book.order.filter((id) => selected.includes(id)) : [i.id], y0 = e.clientY;
    if (!selected.includes(i.id)) choose([i.id]);
    let spot: { id: string; after: boolean } | null = null;
    begin(e, (x, y, end) => {
      if (Math.abs(y - y0) < 4 && !spot) return;
      const el = area.current!, box = el.getBoundingClientRect();
      if (y < box.top + 40) el.scrollTop -= 12; else if (y > box.bottom - 40) el.scrollTop += 12;
      const all = [...el.querySelectorAll<HTMLElement>("[data-row]")];
      const over = all.find((r) => y < r.getBoundingClientRect().bottom) ?? all.at(-1);
      if (!over) return;
      const r = over.getBoundingClientRect();
      spot = { id: over.dataset.row!, after: y > r.top + r.height / 2 };
      if (!end) return setDropAt(spot);
      setDropAt(null);
      reorder(ids, spot.id, spot.after);
    }, true);
  }
  const turnInto = (i: Item): Entry[] => blocks.filter((b) => !["Table", "Chart", "Model", "Divider"].includes(b.to.kind!)).map((b) => ({
    label: b.label, icon: b.icon, checked: i.kind === b.to.kind && (i.level ?? 1) === (b.to.level ?? 1) && !!i.ordered === !!b.to.ordered,
    run: () => mark((o) => { if (written(o)) recast(o, b.to); }),
  }));
  const document_ = flow && (
    <div className="cw-doc">
      {rows.map(({ item: i, number }) => (
        <div key={i.id} className="cw-row" data-row={i.id} data-kind={i.kind} data-level={i.level ?? 1} data-tone={i.tone} data-selected={selected.includes(i.id) && !focusedIn(i.id) ? true : undefined}
          data-drop={dropAt?.id === i.id ? (dropAt.after ? "after" : "before") : undefined} style={i.depth ? { marginInlineStart: i.depth * 24 } : undefined}
          onFocus={() => { if (selected.length !== 1 || selected[0] !== i.id) { select([i.id]); setLinkId(""); } anchorRow.current = i.id; }}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            if (e.shiftKey && selected.length && selected[0] !== i.id) {
              e.preventDefault();
              const ids = rows.map((r) => r.item.id), a = ids.indexOf(anchorRow.current || selected[0]!), z = ids.indexOf(i.id);
              (document.activeElement as HTMLElement | null)?.blur?.();
              area.current?.focus({ preventScroll: true });
              select(ids.slice(Math.min(a, z), Math.max(a, z) + 1));
            } else if (!written(i) && !(e.target as Element).closest("button,a,input,textarea,summary,blockquote")) { choose([i.id]); anchorRow.current = i.id; area.current?.focus({ preventScroll: true }); }
          }}>
          <div className="cw-gutter">
            <button type="button" className="cw-plus" aria-label="Add a block below" title="Add a block below" onClick={() => { const id = add("Paragraph", "/", { after: i.id }); setSlash({ id, mark: "/", query: "", from: 0, x: 0 }); setOption(0); }}><Glyph name="plus" /></button>
            <span className="cw-handle" onPointerDown={(e) => dragRow(e, i)} title="Drag to move"><Glyph name="grip" /></span>
          </div>
          {(i.kind === "Heading" || i.kind === "Section") && <button type="button" className="cw-fold" aria-expanded={!i.collapsed} aria-label={i.collapsed ? "Expand" : "Collapse"} onClick={() => mark((o) => { if (o.collapsed) delete o.collapsed; else o.collapsed = true; }, [i.id])}><Glyph name={i.collapsed ? "next" : "down"} /></button>}
          {i.kind === "List" && <span className="cw-mark" aria-hidden="true">{i.ordered ? number + "." : "•"}</span>}
          <div className="cw-block">{statement(i)}{body(i)}{i.origin && <small className="cw-origin">Adapted from {adapted(i.origin)}</small>}</div>
          {slash?.id === i.id && offered.length > 0 && (
            <div className="cw-pop cw-slash" role="listbox" aria-label={slash.mark === "/" ? "Insert" : "Link to"} style={{ insetInlineStart: Math.max(0, slash.x) }}>
              {offered.map((o, n) => (
                <button key={n} type="button" role="option" aria-selected={n === Math.min(option, offered.length - 1)} ref={(el) => { if (el && n === option) el.scrollIntoView?.({ block: "nearest" }); }} onPointerDown={(e) => e.preventDefault()} onPointerMove={() => n !== option && setOption(n)} onClick={o.run}>
                  <Glyph name={o.icon} /><span>{o.label}</span>{o.hint && <kbd>{o.hint}</kbd>}
                </button>
              ))}
            </div>
          )}
        </div>
      ))}
      {!book.order.length && board.some((i) => i.kind !== "Frame") && <div className="cw-over" role="note">
        <p>{board.length === 1 ? "One object is" : `${board.length} objects are`} on this notebook’s canvas. This page shows only what you add to it.</p>
        <button type="button" className="cw-tool" onClick={() => edit((b) => { b.order.push(...board.filter((i) => i.kind !== "Frame").sort((a, z) => a.y - z.y || a.x - z.x).map((i) => i.id)); })}>Add them all</button>
      </div>}
      <button type="button" className="cw-tail" onClick={() => {
        const last = byId(book, book.order.at(-1)!);
        if (last?.kind === "Paragraph" && !last.text) { choose([last.id]); focus({ id: last.id }); } else add("Paragraph", "", { after: book.order.at(-1)! });
      }}>{book.order.length ? <span className="cw-sr">Continue writing</span> : "Write, or press / for headings, tables, models and excerpts"}</button>
    </div>
  );

  // ---- controls -----------------------------------------------------------------------------------------------------
  const roleMenu: Entry[] = [
    ...roles.map((r) => ({ label: r[0]!.toUpperCase() + r.slice(1), checked: !!first && active.every((i) => i.role === r), run: () => mark((i) => { i.role = r as Role; }) })),
    "-", { label: "No label", checked: active.every((i) => !i.role), run: () => mark((i) => { delete i.role; }) },
  ];
  const askMenu = (): Entry[] => [
    { label: "Explain this", icon: "ask", run: () => ask("explain", active) },
    { label: "How do these relate?", icon: "link", run: () => ask("relate", active) },
    { label: "What is missing?", icon: "gaps", run: () => ask("gaps", active) },
    { label: "Propose a formal model", icon: "model", run: () => ask("model", active) },
  ];
  const moreMenu = (): Entry[] => {
    const one = active.length === 1 ? first : undefined, solid = active.filter((i) => i.kind !== "Frame");
    return [
      ...(!flow && active.length > 1 ? [
        { label: "Align left edges", icon: "flow" as const, run: () => line("left") }, { label: "Align top edges", icon: "flow" as const, run: () => line("top") },
        { label: "Space in a row", icon: "board" as const, run: () => line("row") }, { label: "Space in a column", icon: "board" as const, run: () => line("column") }, "-" as const] : []),
      ...(!flow && one && one.kind !== "Frame" ? [{ label: "Connect to…", icon: "link" as const, run: () => setConnecting({ item: one, side: "right" }) }] : []),
      ...(!flow && solid.length ? [{ label: "Make a model", icon: "model" as const, run: () => formalize(active) }] : []),
      ...(!flow && active.length ? [{ label: active.every((i) => book.route.includes(i.id)) ? "Remove from route" : "Add to route", icon: "play" as const, run: () => edit((b) => { const all = active.every((i) => b.route.includes(i.id)); b.route = b.route.filter((id) => !selected.includes(id)); if (!all) b.route.push(...selected); }) }] : []),
      ...(!flow ? [{ label: "Bring to front", icon: "next" as const, run: () => edit((b) => { b.items = [...b.items.filter((i) => !selected.includes(i.id)), ...b.items.filter((i) => selected.includes(i.id))]; }) }] : []),
      ...(flow ? [{ label: "Move up", icon: "undo" as const, hint: "Alt ↑", run: () => shift(-1) }, { label: "Move down", icon: "redo" as const, hint: "Alt ↓", run: () => shift(1) }] : []),
      ...(!flow && one?.kind === "Image" ? [{ label: one.text ? "Edit caption" : "Add a caption", icon: "text" as const, run: () => writeIn(one) }] : []),
      { label: "Duplicate", icon: "copy", hint: "Ctrl D", run: () => duplicate(active) },
      "-", { label: "Delete", icon: "trash", hint: "Del", danger: true, run: () => drop(selected) },
    ];
  };
  const typing = flow && !!first && focusedIn(first.id);
  const actions = !!active.length && !typing && !moving && !panning && !box && present < 0 && (
    <div className="cw-tools" role="toolbar" aria-label="Selection">
      {active.length > 1 && <span className="cw-count">{active.length} selected</span>}
      {active.every((i) => written(i) && i.kind !== "Frame" && i.kind !== "Table" && i.kind !== "Chart") && <Menu label="Turn into" icon="text" choices={turnInto(first!)} up={flow} />}
      {active.every((i) => i.kind !== "Frame" && i.kind !== "Divider") && <Menu label="Label as" icon="tag" text={active.length === 1 && first!.role ? first!.role : undefined} choices={roleMenu} up={flow} />}
      <Menu label="Colour" text={<i className="cw-swatch" data-tone={first!.tone} />} up={flow} choices={[...tones.map((t) => ({ label: t[0]!.toUpperCase() + t.slice(1), swatch: t, checked: active.every((i) => i.tone === t), run: () => mark((i) => { i.tone = t; }) })), "-", { label: "No colour", checked: active.every((i) => !i.tone), run: () => mark((i) => { delete i.tone; }) }]} />
      {!flow && active.length > 1 && <button type="button" className="cw-tool" title="Put a frame around these" aria-label="Frame selection" onClick={() => frame(active)}><Glyph name="frame" /></button>}
      {active.some((i) => (flow ? i.flowOnly : !book.order.includes(i.id) && i.kind !== "Frame")) && <button type="button" className="cw-tool" title={flow ? "Place on the canvas" : "Add to the document"} aria-label={flow ? "Place on canvas" : "Add to Flow"} onClick={project}><Glyph name={flow ? "board" : "flow"} /></button>}
      {checks && active.length === 1 && first!.text.trim() && ["Note", "Text", "Heading", "Highlight", "Quote", "Model", "Callout", "Task", "List"].includes(first!.kind) && <button type="button" className="cw-tool" title="Check this against a file or model" aria-pressed={panel === "check"} onClick={() => setPanel(panel === "check" ? "" : "check")}><Glyph name="check" />Check</button>}
      {onDiscuss && <Menu label="Ask about this" icon="ask" text="Ask" choices={askMenu} up={flow} />}
      <Menu label="More actions" icon="more" choices={moreMenu} end up={flow} />
    </div>
  );
  const linkTools = relation && !flow && !moving && present < 0 && (
    <div className="cw-tools" role="toolbar" aria-label="Connection">
      <Menu label="Kind of connection" icon="link" text={relation.relation ?? "Connected"} choices={[...relations.map((r) => ({ label: r[0]!.toUpperCase() + r.slice(1), checked: relation.relation === r, run: () => edit((b) => { b.links[edge]!.relation = r as Relation; }) })), "-", { label: "Just connected", checked: !relation.relation, run: () => edit((b) => { delete b.links[edge]!.relation; }) }]} />
      <input ref={nameInput} aria-label="Connection name" placeholder="Name relationship" value={relation.label} maxLength={120} onChange={(e) => edit((b) => (b.links[edge]!.label = e.target.value), "edge" + linkId)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); area.current?.focus({ preventScroll: true }); } }} />
      {relation.dashed && <button type="button" className="cw-tool" onClick={() => edit((b) => (b.links[edge]!.dashed = false))}><Glyph name="check" />Confirm</button>}
      <Menu label="More about this connection" icon="more" end choices={[
        { label: "Swap direction", icon: "redo", run: () => edit((b) => { const l = b.links[edge]!; [l.from, l.to] = [l.to, l.from]; delete l.side; }) },
        { label: relation.directed ? "Remove arrow" : "Add arrow", icon: "next", run: () => edit((b) => (b.links[edge]!.directed = !relation.directed)) },
        ...(relation.dashed ? [] : [{ label: "Mark as proposed", icon: "minus" as const, run: () => edit((b) => (b.links[edge]!.dashed = true)) }]),
        "-", { label: "Delete connection", icon: "trash", danger: true, run: deleteBranch },
      ]} />
    </div>
  );
  const spotFor = (): { left: number; top: number; below: boolean } | undefined => {
    // The bar must not cover what it is about: a connection's bar sits clear of both of its ends.
    const ends = relation ? [byId(book, relation.from), byId(book, relation.to)].filter(Boolean) : active;
    const box = ends.length ? bounds(ends) : undefined;
    if (!box) return;
    const top = box.y * view.z + view.y, bottom = (box.y + box.h) * view.z + view.y, high = area.current?.clientHeight ?? 600, wide = area.current?.clientWidth ?? 900;
    const gap = active.length === 1 && first!.kind !== "Frame" ? 28 : first?.kind === "Frame" ? 34 : 16, half = 180, tall = 44;
    // Of the places beside it, the one that hides least of the other cards; above and centred when nothing is lost.
    const others = board.filter((o) => o.kind !== "Frame" && !ends.includes(o)).map((o) => [o.x * view.z + view.x, o.y * view.z + view.y, (o.x + o.w) * view.z + view.x, (o.y + o.h) * view.z + view.y] as const);
    const start = box.x * view.z + view.x, end = (box.x + box.w) * view.z + view.x, keep = (x: number) => Math.min(Math.max(x, half + 10), Math.max(half + 10, wide - half - 10));
    const places = [(start + end) / 2, start + half, end - half].map(keep).flatMap((left, n) => [
      // Near the upper edge it may sit closer than usual, as long as the card itself stays clear.
      { left, top: Math.min(Math.max(top - gap, tall + 4), high - 76), below: false, y: Math.min(Math.max(top - gap, tall + 4), high - 76) - tall, bad: tall + 8 > top, far: 0 },
      { left, top: Math.max(12, Math.min(bottom + gap, high - 120)), below: true, y: Math.max(12, Math.min(bottom + gap, high - 120)), bad: bottom + gap > high - 120, far: 0 },
      // With cards on every side it waits at the foot of the canvas instead of lying over one of them.
      { left, top: high - 120, below: true, y: high - 120, bad: bottom > high - 128, far: 4000 },
    ].map((p, k) => ({ ...p, cost: n * 2 + k + p.far + (p.bad ? 1e6 : 0) + others.reduce((sum, [l, t, r, b]) => sum + Math.max(0, Math.min(r, left + half) - Math.max(l, left - half)) * Math.max(0, Math.min(b, p.y + tall) - Math.max(t, p.y)), 0) })));
    const best = places.reduce((a, b) => (b.cost < a.cost ? b : a));
    return best.bad ? { left: places[0]!.left, top: top < 84 ? Math.max(12, Math.min(bottom + gap, high - 120)) : Math.min(top - gap, high - 76), below: top < 84 } : { left: best.left, top: best.top, below: best.below };
  };
  const spot = flow ? undefined : spotFor();
  const makeMenu: Entry[] = [
    { label: "Table", icon: "board", run: () => add("Table", "Name,Value\nFirst,1\nSecond,2", { quiet: true }) }, { label: "Chart", icon: "board", run: () => add("Chart", "Before: 12\nAfter: 7", { quiet: true }) },
    { label: "Code", icon: "keys", run: () => add("Code") }, { label: "To do", icon: "check", run: () => add("Checklist", "", { h: 64 }) },
    { label: "Formal model", icon: "model", run: () => { const id = add("Model", 'Entity "First"\nEntity "Second"\nResource "Request"\n\nFlow "Request" from "First" to "Second"\n', { quiet: true }); setInside(id); } },
    ...(reveal ? ["-" as const, { label: "Excerpt from a file…", icon: "source" as const, run: () => reveal() }] : []),
    ...sources.slice(0, 40).map((s, n) => ({ label: s.label, icon: "file" as const, ...(n ? {} : { group: "Records" }), run: () => add("File", s.id, { quiet: true }) })),
  ];
  const safe = title.replace(/[^\w .-]+/g, " ").trim() || "Composition";
  async function keepMarkdown() {
    const text = flowMarkdown(book);
    if (!saveMarkdown) return download(safe + ".md", text);
    try { say("Saved to " + (await saveMarkdown(safe + ".md", text))); } catch (e) { say(e instanceof Error ? e.message : "The file could not be saved"); }
  }
  const saveCopy = () => { try { download(safe + ".json", snapshot(encode(book)) && encode(book)); } catch (e) { say(e instanceof Error ? e.message : "This copy could not be made"); } };
  const bookMenu: Entry[] = [
    { label: "Save as Markdown", icon: "file", disabled: !book.order.length, run: () => void keepMarkdown() },
    { label: "Copy as Markdown", icon: "copy", disabled: !book.order.length, run: () => void navigator.clipboard?.writeText(flowMarkdown(book)).then(() => say("Copied"), () => say("The clipboard is not available")) },
    "-", ...others, { label: "Save a copy", icon: "file", run: saveCopy },
    "-", { label: "Keyboard shortcuts", icon: "keys", hint: "?", run: () => setPanel("keys") },
  ];
  // ---- find ------------------------------------------------------------------------------------------------------------
  const [wanted, want] = useState("");
  const found = useMemo(() => {
    const q = wanted.trim().toLowerCase();
    return q ? book.items.filter((i) => [i.text, i.role, i.web?.title, i.web?.url, i.highlight?.path, i.highlight?.name, i.origin].some((t) => t?.toLowerCase().includes(q))).slice(0, 60) : [];
  }, [wanted, book.items]);
  function reach(i: Item) {
    const there = flow ? book.order.includes(i.id) : !i.flowOnly;
    if (!there) switchMode(flow ? "Freeform" : "Flow");
    requestAnimationFrame(() => {
      choose([i.id]);
      if (flow === there) { anchorRow.current = i.id; area.current?.querySelector(`[data-row="${i.id}"]`)?.scrollIntoView({ block: "center" }); }
      else fit([i], 1);
    });
  }
  const shortcuts: [string, string][] = flow
    ? [["/", "Insert anything"], ["[[", "Link to a notebook or concept"], ["Enter", "New block"], ["Shift Enter", "New line"], ["Tab", "Nest"], ["Alt ↑ ↓", "Move a block"], ["Shift click", "Select a range"], ["Ctrl B, I, E", "Bold, italic, code"], ["Esc", "Select the block"], ["Ctrl F", "Find"], ["Ctrl Z", "Undo"]]
    : [["Double-click", "Write a note"], ["N, T, F", "Note, text, frame"], ["Scroll", "Move around"], ["Ctrl scroll", "Zoom"], ["Drag empty space", "Move around"], ["Shift drag", "Select a region"], ["Enter", "Work inside an item"], ["Esc", "Step back out"], ["Alt drag", "Ignore alignment"], ["Shift 1, Shift 2", "Fit all, fit selection"], ["Ctrl D", "Duplicate"], ["Ctrl F", "Find"], ["Ctrl Z", "Undo"]];

  const sideTitle = review ? "Agent text" : { "": "", find: "Find", gaps: "What this still needs", keys: "Shortcuts", artifacts: "Artifacts", check: "Check a claim" }[panel];
  const paused = shared.unsaved, stops = book.route.length;
  const full = byId(book, shown);
  return (
    <section className="cw" data-mode={mode} data-presenting={present >= 0 || undefined} aria-label={title + ", " + mode} onKeyDown={keys} onCopy={(e) => copyOut(e, false)} onCut={(e) => copyOut(e, true)} onPaste={pasteIn}>
      <header className="cw-bar">
        {lead}
        <div className="cw-seg cw-switch" role="group" aria-label="View">
          <button type="button" aria-pressed={!flow} onClick={() => !flow || switchMode("Freeform")}>Freeform</button>
          <button type="button" aria-pressed={flow} onClick={() => flow || switchMode("Flow")}>Flow</button>
        </div>
        <span className="cw-gap" />
        {message && !paused && <span className="cw-status" role="status">{message}</span>}
        {proposals.length > 0 && <button type="button" className="cw-tool" aria-pressed={!!review} onClick={() => setReview(review ? null : proposals[0]!)}><Glyph name="ask" />Review agent text</button>}
        {missing.length > 0 && <button type="button" className="cw-tool" aria-pressed={panel === "gaps"} title="What this work still needs" onClick={() => setPanel(panel === "gaps" ? "" : "gaps")}><Glyph name="gaps" />{missing.length} open</button>}
        {!flow && book.links.length > 0 && (
          <select className="cw-links" aria-label="Links" value={edge} onChange={(e) => { const n = Number(e.target.value); const l = book.links[n]; if (!l) return; inspectLink(n); bring([byId(book, l.from), byId(book, l.to)]); }}>
            <option value={-1}>Connections</option>
            {book.links.map((l, n) => <option key={l.id ?? n} value={n}>{label(byId(book, l.from))} → {l.label || l.relation || ""} {label(byId(book, l.to))}</option>)}
          </select>
        )}
        <button type="button" className="cw-tool" title="Undo (Ctrl Z)" aria-label="Undo" disabled={!undo.current.length} onClick={() => history()}><Glyph name="undo" /></button>
        <button type="button" className="cw-tool" title="Redo (Ctrl Shift Z)" aria-label="Redo" disabled={!redo.current.length} onClick={() => history(false)}><Glyph name="redo" /></button>
        {artifacts && <button type="button" className="cw-tool" title="Register this work and see what is registered" aria-pressed={panel === "artifacts"} onClick={() => setPanel(panel === "artifacts" ? "" : "artifacts")}><Glyph name="seal" />Artifacts</button>}
        <button type="button" className="cw-tool" title="Find (Ctrl F)" aria-label="Find" aria-pressed={panel === "find"} onClick={() => setPanel(panel === "find" ? "" : "find")}><Glyph name="find" /></button>
        {!flow && stops > 0 && <button type="button" className="cw-tool" title="Walk through the route" onClick={() => go(0)}><Glyph name="play" />Present</button>}
        <Menu label="Notebook actions" icon="more" choices={bookMenu} end />
        {tail}
      </header>
      {paused && <div className="cw-paused"><p role="alert">{message}</p><button type="button" className="cw-tool" onClick={saveCopy}>Download local copy</button></div>}
      <div className="cw-main">
        <div className="cw-stage">
          <div ref={area} role="group" className="cw-area" data-hand={hand} data-panning={panning || undefined} data-moving={moving || undefined} data-connecting={!!connecting || !!draft || undefined} tabIndex={0} aria-label={flow ? "Document" : "Canvas"}
            style={flow ? undefined : { backgroundPosition: `${view.x}px ${view.y}px`, backgroundSize: `${24 * view.z * (view.z < 0.4 ? 4 : 1)}px ${24 * view.z * (view.z < 0.4 ? 4 : 1)}px` }}
            onPointerDown={(e) => { if (!flow) ground(e); else if (e.target === e.currentTarget) choose([]); }}
            onPointerMove={(e) => { if (gesture.current && e.pointerId === pointer.current) gesture.current(e.clientX, e.clientY, false, e.altKey); }}
            onPointerCancel={() => stopGesture(true)}
            onDoubleClick={(e) => { if (flow || hand || (e.target as Element).closest("article,button,.cw-line")) return; const p = world(e.clientX, e.clientY); add("Note", "", { at: { x: p.x - 112, y: p.y - 24 } }); }}
            onDragOver={(e) => { if (["Files", FILE_DRAG].some((t) => e.dataTransfer.types.includes(t))) e.preventDefault(); }}
            onDrop={(e) => {
              const files = [...e.dataTransfer.files], p = flow ? undefined : world(e.clientX, e.clientY), held = draggedFile(e.dataTransfer.getData(FILE_DRAG));
              if (held) {
                e.preventDefault();
                add("File", held.path, { quiet: true, resource: held.resource, ...(p ? { at: p } : {}) });
                return;
              }
              if (!files.length) return;
              e.preventDefault();
              for (const f of files.slice(0, 12)) {
                if (f.type.startsWith("image/")) importImage(f, p);
                else if (/\.(md|markdown|txt)$/i.test(f.name) && f.size < 400_000) void f.text().then((t) => { if (flow) insertBlocks(fromMarkdown(t).blocks); else addText(t, p); });
                else say("Drop an image or a text file");
              }
            }}>
            {flow ? document_ : (
              <div className="cw-world" style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.z})`, "--cw-z": Math.min(3, 1 / view.z) } as React.CSSProperties}>
                <svg className="cw-lines" aria-hidden="true">
                  <defs>{["plain", "for", "against", "on"].map((k) => <marker key={k} id={`cw-${side}-${k}`} className={"cw-tip-" + k} viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1.5L8.5 5L1 8.5" fill="none" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></marker>)}</defs>
                  {lines.map(({ l, n, points }) => {
                    const on = n === edge, kind = on ? "on" : l.relation === "supports" ? "for" : l.relation === "contradicts" ? "against" : "plain";
                    return (
                      <g key={l.id ?? n} className="cw-line" data-kind={kind} data-dim={(selected.length > 0 && !selected.includes(l.from) && !selected.includes(l.to)) || undefined} onPointerDown={(e) => { if (e.button !== 0 || hand) return; e.stopPropagation(); e.preventDefault(); inspectLink(n); }}>
                        <path className="cw-hit" d={rounded(points)} />
                        <path className="cw-wire" d={rounded(points)} strokeDasharray={l.dashed ? "6 5" : undefined} markerEnd={l.directed ? `url(#cw-${side}-${kind})` : undefined} />
                      </g>
                    );
                  })}
                  {draft && <path className="cw-draft" d={`M${draft.start.x} ${draft.start.y} L${draft.end.x} ${draft.end.y}`} />}
                  {guides.x !== undefined && <line className="cw-guide" x1={guides.x} x2={guides.x} y1={-1e5} y2={1e5} />}
                  {guides.y !== undefined && <line className="cw-guide" y1={guides.y} y2={guides.y} x1={-1e5} x2={1e5} />}
                </svg>
                {objects}
                {/* What a connection says is read above the cards it runs behind. */}
                {!far && <svg className="cw-lines cw-words" aria-hidden="true">{lines.map(({ l, n, points }) => {
                  const c = caption(points), words = [l.relation, l.label].filter(Boolean).join(" · ") || (l.dashed ? "proposed" : "");
                  return words && <text key={l.id ?? n} x={c.x} y={c.y} data-dim={(selected.length > 0 && !selected.includes(l.from) && !selected.includes(l.to)) || undefined} onPointerDown={(e) => { if (e.button !== 0 || hand) return; e.stopPropagation(); e.preventDefault(); inspectLink(n); }}>{words.length > 40 ? words.slice(0, 39) + "…" : words}</text>;
                })}</svg>}
              </div>
            )}
          </div>
          {!flow && !board.length && <div className="cw-empty"><p>Double-click anywhere to write.</p><p>Paste text, a link or an image to place it here.</p></div>}
          {box && <div className="cw-marquee" style={box} />}
          {!flow && spot && !connecting && !draft && (actions || linkTools) && <div className="cw-float" data-below={spot.below || undefined} style={{ left: spot.left, top: spot.top }}>{relation ? linkTools : actions}</div>}
          {flow && actions && <div className="cw-float cw-low">{actions}</div>}
          {connecting && <div className="cw-hint" role="status">Choose what “{label(connecting.item).slice(0, 30)}” connects to. Esc cancels.</div>}
          {(notice || asking) && <div className="cw-hint" role="status">{notice || asking}</div>}
          {!flow && present < 0 && (
            <div className="cw-dock" role="toolbar" aria-label="Create">
              <button type="button" className="cw-tool" title="Move around (H)" aria-label="Pan" aria-pressed={panMode} onClick={() => setPanMode(!panMode)}><Glyph name="hand" /></button>
              <i />
              <button type="button" className="cw-tool" title="Note (N)" aria-label="Note" onClick={() => add("Note")}><Glyph name="note" /></button>
              <button type="button" className="cw-tool" title="Text (T)" aria-label="Text" onClick={() => add("Paragraph")}><Glyph name="text" /></button>
              <button type="button" className="cw-tool" title="Shape" aria-label="Shape" onClick={() => add("Shape")}><Glyph name="shape" /></button>
              <button type="button" className="cw-tool" title="Frame (F)" aria-label="Frame" onClick={() => frame(active)}><Glyph name="frame" /></button>
              <button type="button" className="cw-tool" title="Image" aria-label="Image" onClick={() => picker.current?.click()}><Glyph name="image" /></button>
              <Menu label="Add something else" icon="plus" choices={makeMenu} up end />
            </div>
          )}
          {!flow && present < 0 && (
            <div className="cw-zoom" role="group" aria-label="Zoom">
              {board.length > 5 && <Overview board={board} view={view} area={area.current} go={(x, y) => { const el = area.current!; setView((v) => ({ ...v, x: el.clientWidth / 2 - x * v.z, y: el.clientHeight / 2 - y * v.z })); }} />}
              <div>
                <button type="button" className="cw-tool" aria-label="Zoom out" title="Zoom out (Ctrl -)" onClick={() => zoom(0.8)}><Glyph name="minus" /></button>
                <button type="button" className="cw-tool cw-pct" aria-label={`Zoom ${Math.round(view.z * 100)}%, reset to 100%`} title="Reset to 100% (Ctrl 0)" onClick={() => zoomTo(1)}>{Math.round(view.z * 100)}%</button>
                <button type="button" className="cw-tool" aria-label="Zoom in" title="Zoom in (Ctrl +)" onClick={() => zoom(1.25)}><Glyph name="plus" /></button>
                <button type="button" className="cw-tool" aria-label="Fit everything" title="Fit everything (Shift 1)" disabled={!board.length} onClick={() => fit(board)}><Glyph name="fit" /></button>
              </div>
            </div>
          )}
          {present >= 0 && (
            <div className="cw-dock" role="toolbar" aria-label="Route">
              <button type="button" className="cw-tool" aria-label="Previous stop" onClick={() => go(present - 1)}><Glyph name="prev" /></button>
              <span className="cw-count" role="status">{present + 1} of {stops}: {label(byId(book, book.route[present]!) ?? ({ kind: "Note", text: "" } as Item))}</span>
              <button type="button" className="cw-tool" aria-label="Next stop" onClick={() => go(present + 1)}><Glyph name="next" /></button>
              <button type="button" className="cw-tool" onClick={() => setPresent(-1)}>Done</button>
            </div>
          )}
        </div>
        {(review || panel) && (
          <aside className="cw-side" aria-label={sideTitle}>
            <header>
              <h2>{sideTitle}</h2>
              <button type="button" className="cw-tool" aria-label="Close panel" onClick={() => { if (review) setReview(null); else setPanel(""); area.current?.focus({ preventScroll: true }); }}><Glyph name="close" /></button>
            </header>
            {review && reply ? (
              <>
                {proposals.length > 1 && <select aria-label="Agent reply" value={review.source} onChange={(e) => setReview(proposals.find((p) => p.source === e.target.value) ?? null)}>{proposals.map((p) => <option key={p.source} value={p.source}>{p.text.split("\n")[0]!.slice(0, 60) || p.source}</option>)}</select>}
                <div className="cw-scroll" tabIndex={0} aria-label="Agent reply text"><Reading blocks={reply.blocks} /></div>
                {reply.links.length > 0 && <p className="cw-quiet">Proposes {reply.links.length} connection{reply.links.length > 1 ? "s" : ""}. They stay dashed until you confirm them.</p>}
                {reply.ignored.length > 0 && <p className="cw-quiet">Left out {reply.ignored.length} line{reply.ignored.length > 1 ? "s" : ""} that point to nothing here.</p>}
                <footer>
                  <button type="button" className="cw-tool cw-primary" onClick={accept}>Add as draft</button>
                  {active.length === 1 && textual(first) && <button type="button" className="cw-tool" onClick={() => { edit((b) => Object.assign(byId(b, first!.id), { text: review.text, origin: review.source })); setReview(null); }}>Replace selected</button>}
                  <button type="button" className="cw-tool" onClick={() => { setReview(null); area.current?.focus({ preventScroll: true }); }}>Reject</button>
                </footer>
              </>
            ) : panel === "find" ? (
              <>
                <input autoFocus type="search" aria-label="Find in this notebook" placeholder="Words, sources, labels" value={wanted} onChange={(e) => want(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && found[0]) reach(found[0]); }} />
                <ul className="cw-list">{found.map((i) => <li key={i.id}><button type="button" onClick={() => reach(i)}><b>{label(i)}</b><small>{[i.role ?? (i.kind === "Highlight" ? "excerpt" : i.kind.toLowerCase()), i.web?.title ?? i.highlight?.name, i.flowOnly ? "document" : book.order.includes(i.id) ? "canvas and document" : "canvas"].filter(Boolean).join(" · ")}</small></button></li>)}</ul>
                {wanted.trim() && !found.length && <p className="cw-quiet">Nothing here matches.</p>}
              </>
            ) : panel === "gaps" ? (
              <>
                <p className="cw-quiet">Read from the labels and connections you made. It shows what is missing, not what is true.</p>
                <ul className="cw-list">{missing.map((g) => <li key={g.id}><button type="button" onClick={() => reach(g.about)}><b>{label(g.about)}</b><small data-kind={g.kind}>{g.says}</small></button></li>)}</ul>
                {!missing.length && <p className="cw-quiet">Every claim, question and expectation is connected to something.</p>}
                {onDiscuss && missing.length > 0 && <footer><button type="button" className="cw-tool" onClick={() => ask("gaps", missing.map((g) => g.about))}><Glyph name="ask" />Ask what would settle these</button></footer>}
              </>
            ) : panel === "check" ? (
              active.length === 1 && first!.text.trim() && first!.kind !== "File" ? <CheckClaim key={first!.id} item={first!} book={book} state={findings} done={(f) => cite(f, first!)} /> : <p className="cw-quiet">Select one statement to check.</p>
            ) : panel === "artifacts" ? (
              <Artifacts state={ledger} drafts={draftsOf(book, active, title)} placed={placed} shown={record} show={showRecord}
                place={(id, madeFrom) => {
                  if (book.items.some((i) => i.kind === "File" && i.text === artifactRef(id))) return say("It is already here");
                  const card = add("File", artifactRef(id), { quiet: true, w: 300, h: 178 });
                  if (madeFrom && !flow && byId(book, madeFrom)) edit((b) => { b.links.push({ id: uid(), from: card, to: madeFrom, relation: "derived from", label: "", dashed: false, directed: true }); });
                }}
                copy={(a, content) => {
                  const origin = artifactRef(a.id);
                  if (a.type === "sea_model") add("Model", content, { quiet: true, origin });
                  else if (flow) insertBlocks(fromMarkdown(content).blocks.map((b) => ({ ...b, origin })));
                  else addText(content, undefined, origin);
                  say("Added a copy you can change. The registered artifact stays as it is.");
                }} />
            ) : <dl className="cw-keys">{shortcuts.map(([k, v]) => <div key={k}><dt><kbd>{k}</kbd></dt><dd>{v}</dd></div>)}</dl>}
          </aside>
        )}
      </div>
      {full?.image && (
        <div className="cw-lightbox" role="dialog" aria-modal="true" aria-label={full.text || "Image"} onClick={() => show("")}>
          <img src={full.image} alt={full.text || "Image"} />
          <button type="button" className="cw-tool" autoFocus aria-label="Close image" onClick={() => show("")}><Glyph name="close" /></button>
        </div>
      )}
      <input ref={picker} type="file" hidden accept="image/png,image/jpeg,image/webp,image/gif" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) importImage(f); }} />
    </section>
  );
}
/** Whether the caret is in this block's text, as opposed to the block being selected as a whole. */
const focusedIn = (id: string) => typeof document !== "undefined" && document.activeElement instanceof HTMLElement && document.activeElement.dataset.edit === id;

/** The whole board at a glance. Click or drag to travel. */
function Overview({ board, view, area, go }: { board: readonly Item[]; view: typeof initial; area: HTMLElement | null; go: (x: number, y: number) => void }) {
  const b = bounds(board), port = { x: -view.x / view.z, y: -view.y / view.z, w: (area?.clientWidth ?? 800) / view.z, h: (area?.clientHeight ?? 600) / view.z };
  const x = Math.min(b.x, port.x), y = Math.min(b.y, port.y), w = Math.max(b.x + b.w, port.x + port.w) - x, h = Math.max(b.y + b.h, port.y + port.h) - y;
  // Everything in view already needs no map.
  if (port.x <= b.x && port.y <= b.y && port.x + port.w >= b.x + b.w && port.y + port.h >= b.y + b.h) return null;
  const travel = (e: PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect(), k = Math.max(w / r.width, h / r.height);
    go(x + w / 2 + (e.clientX - r.left - r.width / 2) * k, y + h / 2 + (e.clientY - r.top - r.height / 2) * k);
  };
  return (
    <svg className="cw-overview" viewBox={`${x} ${y} ${w} ${h}`} aria-hidden="true" onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); travel(e); }} onPointerMove={(e) => { if (e.buttons) travel(e); }}>
      {board.map((i) => <rect key={i.id} data-kind={i.kind} data-tone={i.tone} x={i.x} y={i.y} width={i.w} height={i.h} />)}
      <rect className="cw-port-box" x={port.x} y={port.y} width={port.w} height={port.h} />
    </svg>
  );
}
