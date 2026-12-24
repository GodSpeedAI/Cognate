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
import {describe,type FileSelection,type Passage} from "./Sources.tsx";
export * from "./Sources.tsx";
export * from "./PaneHeader.tsx";
export * from "./ResizeHandle.tsx";
export * from "./CodeView.tsx";
import {anchor, route, caption, type Point} from "./branch-route.ts";
import { sides, encode, type Side, type Highlight, emptyBook, connect, remove, decode, snapshot, kinds, type Item, type Book, type Kind } from "./composition.ts";
import { NotebookShelf, localRoot, type NotebookEndpoint } from "./notebook-client.ts";
import type { AttentionState } from "./semantic-surface.ts";

type Source = { id: string; label: string; view: ReactNode };
type Proposal = { source: string; text: string };
type Props = {
  scope: string;
  endpoint?: NotebookEndpoint;
  shelf?: NotebookShelf;
  proposals?: Proposal[];
  sources?: Source[];
  onDiscuss?: (question: string, focus: Pick<AttentionState, "surfaceId" | "refId">[]) => void;
  fileSelection?: (FileSelection & {consume:()=>void}) | undefined;
  reveal?: (passage?:Passage)=>void;
  destination?: "main"|"right";
  setDestination?:(side:"main"|"right")=>void;
  openFile?: (path: string,resource?: Item["resource"]) => void;
};
type Mode = "Freeform" | "Flow";
const uid = () => crypto.randomUUID();
const clamp = (z: number) => Math.min(4, Math.max(0.08, z));
const label = (i: Item) => i.text.slice(0, 48) || i.kind;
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
function Text({
  item,
  change,
  keys,
}: {
  item: Item;
  change: (text: string) => void;
  keys: (e: KeyboardEvent<HTMLDivElement>) => void;
}) {
  const node = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = node.current;
    if (el && el.innerText !== item.text) el.innerText = item.text;
  }, [item.text]);
  return (
    <div
      ref={node}
      data-edit={item.id}
      role="textbox"
      aria-label={item.kind}
      data-hint={item.kind === "Paragraph" ? "Type or press / to insert" : item.kind}
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      onInput={(e) => change(e.currentTarget.innerText)}
      onKeyDown={keys}
    />
  );
}
/** A live spatial index into a frame. Opening it returns to the original placements. */
function FrameMap({ frame, book }: { frame: Item; book: Book }) {
  const contents = book.items.filter((item) => item.parent === frame.id);
  const nodes = new Map(contents.map((item) => [item.id, item]));
  return (
    <svg
      className="cw-map"
      viewBox={[frame.x, frame.y, frame.w, frame.h].join(" ")}
      aria-label={"Contents of " + label(frame)}
      role="img"
    >
      {book.links.map((edge, index) => {
        const a = nodes.get(edge.from),
          b = nodes.get(edge.to);
        return a && b ? (
          <line
            key={index}
            x1={a.x + a.w / 2}
            y1={a.y + a.h / 2}
            x2={b.x + b.w / 2}
            y2={b.y + b.h / 2}
            stroke="currentColor"
            strokeDasharray={edge.dashed ? "6 4" : undefined}
            strokeWidth="3"
          />
        ) : null;
      })}
      {contents.map((item) => (
        <g key={item.id}>
          <rect x={item.x} y={item.y} width={item.w} height={item.h} rx="8" stroke="currentColor" fill="var(--cg-surface)" />
          {item.image && <image x={item.x} y={item.y} width={item.w} height={item.h - 28} href={item.image} />}
          <text x={item.x + 8} y={item.y + (item.image ? item.h - 8 : 24)} fill="currentColor">
            {label(item).slice(0, Math.floor(item.w / 9))}
          </text>
        </g>
      ))}
    </svg>
  );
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
  if (error) return <div role="alert">Could not open notebooks. Browser drafts are intact. <button onClick={() => {fail(false);retry(attempt+1)}}>Retry</button></div>;
  if (!shelf) return <p role="status">Opening notebooks…</p>;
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
  const [name, open] = useState("Notebook");
  const [naming, rename] = useState(false);
  const [error, report] = useState("");
  const [names, setNames] = useState(() => {
    const found = ["Notebook"];
    try {
      for (const k of props.shelf?.keys() ?? Object.keys(localStorage))
        if (k.startsWith(root + ":book/") && !k.endsWith(":view"))
          found.push(decodeURIComponent(k.slice((root + ":book/").length)));
    } catch {}
    return found;
  });
  const bookKey = (title: string) => title === "Notebook" ? root : root + ":book/" + encodeURIComponent(title);
  const key = bookKey(name);
  const [rightName, setRightName] = useState("");
  const restore = useRef<HTMLInputElement>(null);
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
  return (
    <div className="cw-library">
      <div className="cw-switch">
        <select aria-label="Composition" value={name} onChange={(e) => open(e.target.value)}>
          {names.map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>
        {naming ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const title = String(new FormData(e.currentTarget).get("name") || "").trim();
              if (!title) return;
              report("");
              try {
                const k = root + ":book/" + encodeURIComponent(title);
                if (!names.includes(title) && !storage.getItem(k)) storage.setItem(k, JSON.stringify(emptyBook()));
              } catch {
                report("Cannot create a composition. Check local storage.");
                return;
              }
              if (!names.includes(title)) setNames([...names, title]);
              open(title);
              rename(false);
            }}
          >
            <input
              autoFocus
              name="name"
              aria-label="New composition name"
              placeholder="Composition name"
              maxLength={64}
              required
            />
            <button>Create</button>
            <button type="button" onClick={() => rename(false)}>
              Cancel
            </button>
          </form>
        ) : (
          <button onClick={() => rename(true)}>New</button>
        )}
        <input hidden type="file" ref={restore} accept=".json" onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void restoreCopy(file);
        }} />
        <button title="Open a self-contained JSON snapshot as a new composition" onClick={() => restore.current?.click()}>
          Restore copy
        </button>
        {props.shelf && <SaveState shelf={props.shelf}/>}
        {error && <span role="alert">{error}</span>}
        {split && (
          <label>
            <select aria-label="Insert excerpts into" value={destination} onChange={e=>setDestination(e.target.value==="right"?"right":"main")}>
              <option value="main">Insert left</option><option value="right">Insert right</option>
            </select>
            Right{" "}
            <select aria-label="Right composition" value={rightName} onChange={(e) => setRightName(e.target.value)}>
              <option value="">Same composition</option>
              {names.map((n) => <option key={n}>{n}</option>)}
            </select>
          </label>
        )}
        <button aria-pressed={split} onClick={() => {setDestination("main");setSplit(!split)}}>
          {split ? "Close split" : "Split"}
        </button>
      </div>
      <div className="cw-panes">
        <Pages key={key} {...props} destination={split?destination:"main"} setDestination={setDestination} storageKey={key} split={split && (!rightName || rightName === name)} />
        {split && rightName && rightName !== name && (
          <Pages key={bookKey(rightName)} {...props} destination={split?destination:"main"} setDestination={setDestination} storageKey={bookKey(rightName)} secondary />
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
  const editing = useRef("");
  // Counts committed book changes (edits, undo, redo) from any pane. A gesture holding a preview compares
  // it with the value it started from to learn that the book it was based on has been superseded.
  const revision = useRef(0);
  return { start, book, setBook, current, message, status, unsaved, setUnsaved, previous, undo, redo, editing, key, revision, pendingKey };
}
function Pages(props: Props & { storageKey: string; split?: boolean; secondary?: boolean }) {
  const shared = useBook(props.storageKey,props.shelf);
  return (
    <>
      <Workspace key={props.secondary ? "right" : "main"} {...props} shared={shared} side={props.secondary ? "right" : "main"} />
      {props.split && <Workspace key="right" {...props} shared={shared} side="right" />}
    </>
  );
}
function Workspace({
  scope,
  sources = [],
  proposals = [],
  onDiscuss,
  openFile,
  fileSelection,reveal,destination,setDestination,
  shelf,
  shared,
  side,
}: Props & { shared: ReturnType<typeof useBook>; side: "main"|"right" }) {
  const { start, book, setBook, current, message, status, previous, undo, redo, editing, key, revision, pendingKey } = shared;
  const viewportKey = key + (side === "main" ? "" : ":right") + ":view";
  const [mode, setMode] = useState<Mode>(side === "main" ? "Freeform" : "Flow");
  const scroll = useRef(0);
  function switchMode(next: Mode) {
    if (mode === "Flow") scroll.current = area.current?.scrollTop ?? 0;
    setMode(next);
    if (next === "Flow")
      requestAnimationFrame(() => {
        if (area.current) area.current.scrollTop = scroll.current;
      });
  }

  const [review, setReview] = useState<Proposal | null>(null);
  useEffect(() => {
    if (review && !proposals.some((p) => p.source === review.source)) setReview(null);
  }, [proposals, review]);
  const flow = mode === "Flow";

  useEffect(() => {
    if (selected.some((id) => !byId(book, id))) choose([]);
  }, [book]);

  const [selected, select] = useState<string[]>([]);
  // The inspected relationship is tracked by identity, not array position: deleting another link
  // (here or in the other pane) must not move the inspector onto a different one.
  const [linkId, setLinkId] = useState("");
  const edge = linkId ? book.links.findIndex((l) => l.id === linkId) : -1;
  const setEdge = (index: number) => setLinkId(book.links[index]?.id ?? "");
  useEffect(() => {
    if (linkId && edge < 0) setLinkId("");
  }, [linkId, edge]);
  const [menu, setMenu] = useState(false);
  const [help, toggleHelp] = useState(false);
  const [option, setOption] = useState(0);
  const options = kinds.filter((k) => k !== "File" && k !== "Frame");
  const [pendingFocus, focus] = useState("");
  useLayoutEffect(() => {
    if (!pendingFocus) return;
    area.current?.querySelector<HTMLElement>('[data-edit="' + pendingFocus + '"]')?.focus();
    focus("");
  }, [pendingFocus]);

  const [view, setView] = useState(() => {
    try {
      const v = JSON.parse(localStorage.getItem(viewportKey) || "null");
      if (v && [v.x, v.y, v.z].every(Number.isFinite) && v.z > 0) return v as typeof initial;
    } catch {}
    return initial;
  });
  const [box, marquee] = useState<null | { left: number; top: number; width: number; height: number }>(null);

  const [preview, show] = useState("");
  const [connecting, setConnecting] = useState<{item: Item; side: Side} | null>(null);
  const [draft, setDraft] = useState<{start:Point; end:Point; target?:string} | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const [space, setHand] = useState(false);
  const [panMode, setPanMode] = useState(false);
  const hand = space || panMode;
  const [panning, setPanning] = useState(false);
  const pointer = useRef<number | null>(null);
  const [routeIndex, step] = useState(-1);
  const area = useRef<HTMLDivElement>(null),
    picker = useRef<HTMLInputElement>(null);

  const copy = useRef<Item[]>([]);
  const marker = useId();
  const gesture = useRef<null | ((x: number, y: number, end: boolean) => void)>(null);

  const active = selected.map((id) => byId(book, id)).filter(Boolean);
  const first = active[0],
    relation = book.links[edge];
  const board = useMemo(() => book.items.filter((i) => !i.flowOnly), [book.items]);
  const paths = useMemo(() => flow ? [] : book.links.map(l =>
    route(board, byId(book,l.from), byId(book,l.to), l.side)), [flow,book,board]);

  function inspectLink(index:number) {
    choose([]);
    setEdge(index);
    area.current?.focus({preventScroll:true});
  }
  function deleteBranch() {
    if(!relation)return;
    edit(b=>b.links.splice(edge,1));
    choose([]);
    area.current?.focus({preventScroll:true});
  }
  function join(item:Item, side:Side, target:string) {
    const existing=book.links.findIndex(l=>l.from===item.id && l.to===target);
    if (existing>=0) return inspectLink(existing);
    edit(b=>connect(b,item.id,target,side));
    choose([item.id]);
  }
  function beginLink(e:PointerEvent, item:Item, side:Side) {
    const el=area.current;
    if(!el || e.button!==0 || gesture.current)return;
    e.preventDefault();
    e.stopPropagation();
    pointer.current=e.pointerId;
    el.setPointerCapture(e.pointerId);
    el.focus({preventScroll:true});
    const start=anchor(item,side), r=el.getBoundingClientRect();
    let moved=false;
    gesture.current=(x,y,end)=>{
      moved ||= Math.hypot(x-e.clientX,y-e.clientY)>4;
      const hit=document.elementFromPoint(x,y)?.closest<HTMLElement>("[data-object]");
      const target=hit && el.contains(hit) && hit.dataset.object!==item.id ? hit.dataset.object : undefined;
      if(!end){
        if(moved)setDraft({start,end:{x:(x-r.left-view.x)/view.z,y:(y-r.top-view.y)/view.z},target});
        return;
      }
      setDraft(null);
      if(!moved) openTargets(item,side);
      else if(target) join(item,side,target);
    };
  }
  function openTargets(item:Item,side:Side) {
    choose([item.id]);
    setConnecting({item,side});
  }
  function discuss(items:Item[]) {
    const ids=items.map(i=>i.id);
    const links=relation ? [relation] : book.links.filter(l=>ids.includes(l.from) || ids.includes(l.to));
    const context=items.map(i=>key+"#"+i.id + " • " + (i.highlight ? describe(i.highlight,i.text) :
      i.resource ? JSON.stringify({...i.resource,path:i.text}) : i.text));
    if(links.length) context.push("Exploratory relationships (data): "+JSON.stringify(links.map(
      ({from,to,label,directed})=>({from,to,label,directed}))));
    onDiscuss?.((items.length===1 ? "Explain this exploratory item and suggest revised wording:" :
      "Explain the relationships between these exploratory items:")+"\n"+context.join("\n"),
      ids.map(refId=>({surfaceId:key,refId})));
  }
  const source = (i: Item) => sources.find((s) => s.id === i.text);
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
  function display(b: Book) {
    current.current = b;
    revision.current++;
    setBook(b);
  }
  /** Show a gesture's uncommitted result without touching the committed book or its revision. */
  function showPreview(b: Book) {
    setBook(b);
  }
  function discardPreview() {
    setBook(current.current);
  }
  function remember(b: Book) {
    undo.current = [...undo.current.slice(-59), b];
    redo.current = [];
  }
  function edit(fn: (b: Book) => void, typing = "") {
    const prev = current.current,
      b: Book = {
        ...prev,
        items: prev.items.map((item) => ({ ...item })),
        links: prev.links.map((edge) => ({ ...edge })),
        order: [...prev.order],
        route: [...prev.route],
      };
    fn(b);
    if (!typing || editing.current !== typing) remember(prev);
    editing.current = typing;
    display(b);
    save(b);
  }
  function history(back = true) {
    const a = back ? undo : redo,
      b = back ? redo : undo;
    const next = a.current.pop();
    if (!next) return;
    b.current.push(current.current);
    editing.current = "";
    display(next);
    save(next);
    select([]);
    setEdge(-1);
    setConnecting(null);
    setMenu(false);
  }
  function choose(ids: string[]) {
    select(ids);
    setEdge(-1);
    setConnecting(null);
    setMenu(false);
    editing.current = "";
  }

  function add(kind: Kind, text = "", image?: string, at?: { x: number; y: number }, from?: {item:Item;side:Side}, origin?: string, highlight?:Highlight, resource?:Item["resource"]) {
    const id = uid();
    const n = current.current.items.filter((i) => !i.flowOnly).length % 8;
    const i: Item = {
      id,
      kind,
      text,
      origin,
      x: at?.x ?? (44 - view.x) / view.z + (n % 2) * 254,
      y: at?.y ?? (44 - view.y) / view.z + Math.floor(n / 2) * 168,
      ...(highlight ? {highlight} : {}),
      ...(resource?{resource}:{}),
      w: highlight ? 340 : 224,
      h: highlight ? 208 : kind === "File" && sources.some((s) => s.id === text) ? 240 : 144,
      flowOnly: flow,
      ...(image ? { image } : {}),
    };
    if (highlight && !flow && !at && area.current) {
      // Prefer free space within the visible board. Pan only when it has no room.
      const left=(20-view.x)/view.z, top=(20-view.y)/view.z;
      const right=(area.current.clientWidth-20-view.x)/view.z;
      const bottom=(area.current.clientHeight-20-view.y)/view.z;
      const xs=[left,...board.map(o=>o.x+o.w+24).filter(x=>x>=left && x+i.w<=right)];
      const ys=[top,...board.map(o=>o.y+o.h+24).filter(y=>y>=top && y+i.h<=bottom)];
      i.x=Math.max(left,...board.map(o=>o.x+o.w+24));
      i.y=top;
      outer: for (const y of ys.slice(0,32)) for(const x of xs.slice(0,32)) {
        if(board.every(o=>o.x+o.w+12<=x || o.y+o.h+12<=y || y+i.h+12<=o.y || x+i.w+12<=o.x)) {
          i.x=x; i.y=y; break outer;
        }
      }
      if(i.x+i.w>right || i.y+i.h>bottom) fit([i]);
    }
    edit((b) => {
      b.items.push(i);
      if (flow) b.order.splice(first ? b.order.indexOf(first.id) + 1 : b.order.length, 0, id);
      if (from) connect(b, from.item.id, id, from.side);
    });
    choose([id]);
    focus(id);
  }
  /** Returns false, leaving the selection unconsumed, when the excerpt cannot be stored. */
  function addHighlight(h:Highlight, body = h.body ?? ""): boolean {
    const excerpt = body.slice(h.start,h.end);
    if (!excerpt.trim()) return true;
    // A stored highlight must name its source (a scoped path) or carry its own text. Without either,
    // reading the book back rejects it, so do not insert it and do not consume the selection.
    if (h.path === undefined && h.body === undefined) {
      status("Cannot add this excerpt: its source has no path or attached text.");
      return false;
    }
    if (flow && first?.kind==="Paragraph" && first.text==="/") {
      edit(b=>Object.assign(byId(b,first.id),{kind:"Highlight",text:excerpt,highlight:h,w:340,h:208}));
      setMenu(false);
    } else add("Highlight",excerpt,undefined,undefined,undefined,undefined,h);
    return true;
  }
  const handled=useRef<Props["fileSelection"]>(undefined);
  useEffect(()=>{
    if(side!==(destination??"main") || !fileSelection || fileSelection===handled.current) return;
    handled.current=fileSelection;
    if(addHighlight(fileSelection.source,fileSelection.text)) fileSelection.consume();
  },[fileSelection,side]);
  function insert(kind: Kind) {
    if(kind==="Highlight"){ setMenu(false); reveal?.(); return; }
    if (kind === "Image") {
      picker.current?.click();
      return;
    }
    const value = kind === "Table" ? "Name,Value\nA,1\nB,2" : kind === "Chart" ? "4,7,3,9" : "";
    if (flow && first?.text === "/" && first.kind !== "File" && first.kind !== "Highlight") {
      edit((b) => Object.assign(byId(b, first.id), { kind, text: value }));
      setMenu(false);
      focus(first.id);
    } else add(kind, value);
  }
  function importImage(file: File) {
    if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
      status("Choose PNG, JPEG, WebP or GIF");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (!area.current) return;
      const image = String(reader.result);
      if (flow && first?.kind === "Paragraph" && first.text === "/" && byId(current.current, first.id)?.text === "/") {
        edit((b) => Object.assign(byId(b, first.id), { kind: "Image", text: file.name, image }));
        setMenu(false);
      } else add("Image", file.name, image);
    };
    reader.onerror = () => status("Could not read image");
    reader.readAsDataURL(file);
  }
  function arrange() {
    if (!active.length) return;
    const id = uid(),
      x = Math.min(...active.map((i) => i.x)) - 20,
      y = Math.min(...active.map((i) => i.y)) - 50;
    edit((b) => {
      b.items.unshift({
        id,
        kind: "Frame",
        text: "Frame",
        x,
        y,
        w: Math.max(...active.map((i) => i.x + i.w)) - x + 20,
        h: Math.max(...active.map((i) => i.y + i.h)) - y + 20,
      });
      for (const i of active) byId(b, i.id).parent = id;
    });
    choose([id]);
  }
  function duplicate(items: Item[]) {
    const ids = items.map(() => uid());
    edit((b) =>
      items.forEach((i, k) => {
        const id = ids[k]!;
        b.items.push({ ...i, id, x: i.x + 32, y: i.y + 32, flowOnly: flow, parent: undefined });
        if (flow) b.order.push(id);
      }),
    );
    choose(ids);
  }
  function project() {
    edit((b) => {
      let position = 0;
      for (const i of active) {
        if (flow) {
          const target = byId(b, i.id);
          if (target.flowOnly) {
            target.flowOnly = false;
            target.x = (40 - view.x) / view.z + (position % 2) * 260;
            target.y = (40 - view.y) / view.z + Math.floor(position / 2) * 175;
            position++;
          }
        } else if (!b.order.includes(i.id)) b.order.push(i.id);
      }
    });
    switchMode(flow ? "Freeform" : "Flow");
  }
  function fit(items: Item[]) {
    const el = area.current;
    if (!el || !items.length) return;
    const x = Math.min(...items.map((i) => i.x)),
      y = Math.min(...items.map((i) => i.y));
    const w = Math.max(...items.map((i) => i.x + i.w)) - x,
      h = Math.max(...items.map((i) => i.y + i.h)) - y;
    const z = clamp(Math.min((el.clientWidth - 60) / w, (el.clientHeight - 60) / h, 2));
    setView({ x: (el.clientWidth - w * z) / 2 - x * z, y: (el.clientHeight - h * z) / 2 - y * z, z });
  }
  function zoom(factor: number, x = (area.current?.clientWidth ?? 0) / 2, y = (area.current?.clientHeight ?? 0) / 2) {
    setView((v) => {
      const z = clamp(v.z * factor);
      return { x: x - ((x - v.x) * z) / v.z, y: y - ((y - v.y) * z) / v.z, z };
    });
  }
  useEffect(() => {
    try {
      localStorage.setItem(viewportKey, JSON.stringify(view));
    } catch {}
  }, [viewportKey, view]);
  useEffect(() => {
    const el = area.current;
    if (!el || flow) return;
    function wheel(e: WheelEvent) {
      if (gesture.current) {
        e.preventDefault();
        return;
      }
      if (!el || (e.target as Element).closest(".cw-excerpt") || ((e.target as Element).closest(".cw-content") && !e.ctrlKey)) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoom(Math.exp(-e.deltaY * 0.002), e.clientX - r.left, e.clientY - r.top);
    }
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [flow]);
  useEffect(()=>{
    if(flow)return;
    function down(e:globalThis.KeyboardEvent){
      if(e.code!=="Space" || e.altKey || e.metaKey || e.ctrlKey ||
        (e.target as Element).closest("input,textarea,select,button,[contenteditable]"))return;
      if(area.current?.matches(":hover, :focus-within")){
        e.preventDefault();
        setHand(true);
      }
    }
    function reset(){setHand(false)}
    function up(e:globalThis.KeyboardEvent){if(e.code==="Space")reset()}
    window.addEventListener("keydown",down);
    window.addEventListener("keyup",up);
    window.addEventListener("blur",reset);
    return ()=>{
      window.removeEventListener("keydown",down);
      window.removeEventListener("keyup",up);
      window.removeEventListener("blur",reset);
    };
  },[flow]);
  function startDrag(e: PointerEvent, i?: Item, resize = false) {
    if ((e.button !== 0 && e.button !== 1) || !area.current || gesture.current) return;
    e.stopPropagation();
    e.preventDefault();
    pointer.current=e.pointerId;
    const el = area.current,
      r = el.getBoundingClientRect(),
      x = e.clientX,
      y = e.clientY;
    el.setPointerCapture(e.pointerId);
    el.focus({preventScroll:true});
    if (!i) {
      const pan = hand || e.button===1 || !e.shiftKey;
      setPanning(pan);
      let moved=false;
      gesture.current = (cx, cy, end) => {
        if (pan) {
          moved ||= Math.hypot(cx-x,cy-y)>2;
          if(!moved){
            if(end && !hand && e.button===0)choose([]);
            return;
          }
          setView({ ...view, x: view.x + cx - x, y: view.y + cy - y });
          return;
        }
        const left = Math.min(cx, x) - r.left,
          top = Math.min(cy, y) - r.top,
          width = Math.abs(cx - x),
          height = Math.abs(cy - y);
        marquee(end ? null : { left, top, width, height });
        if (end)
          choose(
            board
              .filter(
                (o) =>
                  o.x * view.z + view.x < left + width &&
                  (o.x + o.w) * view.z + view.x > left &&
                  o.y * view.z + view.y < top + height &&
                  (o.y + o.h) * view.z + view.y > top,
              )
              .map((o) => o.id),
          );
      };
      return;
    }
    const ids = selected.includes(i.id)
      ? e.shiftKey
        ? selected.filter((id) => id !== i.id)
        : selected
      : e.shiftKey
        ? [...selected, i.id]
        : [i.id];
    choose(ids);
    const moving = new Set(ids);
    for (const item of board) if (item.parent && moving.has(item.parent)) moving.add(item.id);
    let moved = false;
    // The preview is built from the committed book as of pointer-down. If Undo, Redo or another pane
    // changes that book meanwhile, the gesture is cancelled instead of overwriting the newer revision.
    const base = current.current,
      started = revision.current;
    gesture.current = (cx, cy, end) => {
      if (revision.current !== started) {
        gesture.current = null;
        setPanning(false);
        discardPreview();
        return;
      }
      const dx = (cx - x) / view.z,
        dy = (cy - y) / view.z;
      if (!moved && Math.hypot(dx, dy) < 2) {
        if (end && !e.shiftKey && ids.length > 1) choose([i.id]);
        return;
      }
      moved = true;
      const b = {
        ...base,
        items: base.items.map((o) =>
          resize
            ? o.id === i.id
              ? { ...o, w: Math.max(i.highlight?180:128, i.w + dx), h: Math.max(i.highlight?144:84, i.h + dy) }
              : o
            : moving.has(o.id)
              ? { ...o, x: o.x + dx, y: o.y + dy }
              : o,
        ),
      };
      if (end) {
        remember(base);
        display(b);
        save(b);
      } else showPreview(b);
    };
  }
  function reorder(id: string, index: number) {
    edit((b) => {
      b.order.splice(b.order.indexOf(id), 1);
      b.order.splice(Math.max(0, index), 0, id);
    });
  }
  function keys(e: KeyboardEvent) {
    const typing = (e.target as Element).closest("input,textarea,select,[contenteditable]");
    const cmd = e.ctrlKey || e.metaKey;
    if (!typing && e.key === "?") {
      toggleHelp(!help);
      return;
    }
    if (e.key === "Escape") {
      if(gesture.current){
        gesture.current=null;
        setPanning(false);
        setDraft(null);
        marquee(null);
        discardPreview();
        return;
      }
      if(panMode){
        setPanMode(false);
        area.current?.focus({preventScroll:true});
        return;
      }
      toggleHelp(false);
      choose([]);
      show("");
      area.current?.focus();
      return;
    }
    if (cmd && e.key.toLowerCase() === "z" && !typing) {
      e.preventDefault();
      history(!e.shiftKey);
      return;
    }
    if (typing) return;
    if (relation && e.target===area.current && !cmd && !e.altKey) {
      if(e.key==="Delete" || e.key==="Backspace"){
        e.preventDefault();
        deleteBranch();
        return;
      }
      if(e.key==="Enter" || e.key==="F2" || (e.key.length===1 && e.key!==" ")) {
        e.preventDefault();
        nameInput.current?.select();
        if(e.key.length===1)edit(b=>b.links[edge]!.label=e.key,"edge"+linkId);
        return;
      }
    }
    if (cmd && e.key === "a") choose(flow ? book.order : board.map((i) => i.id));
    else if (cmd && e.key === "d") duplicate(active);
    else if (cmd && e.key === "c") copy.current = active;
    else if (cmd && e.key === "v" && copy.current.length) duplicate(copy.current);
    else if (e.key === "Delete" && active.length) erase();
    else if (first && e.key.startsWith("Arrow")) {
      const d = e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 1;
      if (flow) reorder(first.id, book.order.indexOf(first.id) + d);
      else
        edit((b) => {
          for (const i of active)
            byId(b, i.id)[e.key === "ArrowUp" || e.key === "ArrowDown" ? "y" : "x"] += d * (e.shiftKey ? 10 : 1);
        });
    } else return;
    e.preventDefault();
  }
  function erase() {
    edit((b) => remove(b, selected));
    choose([]);
  }
  function content(i: Item) {
    if (flow && i.kind === "Frame")
      return (
        <button
          onClick={() => {
            setMode("Freeform");
            requestAnimationFrame(() => fit([i]));
          }}
        >
          Open frame • {label(i)}
          <FrameMap frame={i} book={book} />
        </button>
      );
    if (i.kind === "Highlight" && i.highlight) {
      const h=i.highlight;
      return <div className="cw-excerpt" data-folded={flow && !!i.collapsed} onPointerDown={e=>e.stopPropagation()} onFocus={e=>e.stopPropagation()}>
        <strong title={h.path??h.name}>{h.name}{h.revision && <small title={h.revision}> · {h.revision.slice(7,14)}</small>}</strong>
        <div hidden={flow && !!i.collapsed} data-edit={flow ? i.id : undefined} tabIndex={0} role="region" aria-label={"Highlighted text from "+h.name} onKeyDown={e=>e.stopPropagation()}>{i.text}</div>
        {flow && <button className="excerpt-size" onClick={()=>edit(b=>{const item=byId(b,i.id);item.collapsed=!item.collapsed})}>{i.collapsed?"Expand excerpt":"Collapse excerpt"}</button>}
        <button disabled={!reveal && !(h.path && openFile)} onClick={()=>reveal ? reveal({source:h,excerpt:i.text}):h.path && openFile?.(h.path)}>Open in Viewer</button>
      </div>;
    }
    if (i.kind === "File")
      return (
        <>
          {source(i)?.view ??
            (openFile && !i.text.startsWith("surface:") ? (
              <button onClick={() => openFile(i.text,i.resource)}>{i.text}</button>
            ) : (
              <span>Source unavailable • {i.text}</span>
            ))}
        </>
      );
    const values = i.kind === "Chart" ? i.text.split(",").map(Number).filter(Number.isFinite) : [];
    return (
      <>
        {i.kind === "Image" && (
          <button className="cw-photo" onClick={() => show(i.id)}>
            <img src={i.image} alt={i.text} />
          </button>
        )}
        {i.kind === "Checklist" && (
          <input
            type="checkbox"
            aria-label="Complete"
            checked={!!i.checked}
            onChange={() => edit((b) => (byId(b, i.id).checked = !i.checked))}
          />
        )}
        {i.kind === "Section" && (
          <button
            aria-label="Toggle section"
            aria-expanded={!i.collapsed}
            onClick={() => edit((b) => (byId(b, i.id).collapsed = !i.collapsed))}
          >
            {i.collapsed ? "▸" : "▾"}
          </button>
        )}
        {i.kind === "Table" && (
          <table>
            <tbody>
              {i.text.split("\n").map((row, n) => (
                <tr key={n}>
                  {row.split(",").map((c, j) => (
                    <td key={j}>{c}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {i.kind === "Chart" && (
          <div className="cw-chart">
            {values.slice(0, 80).map((v, n) => (
              <span key={n} style={{ height: Math.max(3, (v / Math.max(1, ...values.slice(0, 80))) * 100) + "%" }}>
                {v}
              </span>
            ))}
          </div>
        )}
        {i.kind === "Link" && /^https?:\/\//i.test(i.text) && (
          <a href={i.text} target="_blank" rel="noopener noreferrer">
            Open link ↗
          </a>
        )}
        {i.origin && <small>Adapted from {i.origin}</small>}
        <Text
          item={i}
          change={(text) => {
            edit((b) => (byId(b, i.id).text = text), i.id);
            if (flow) {
              setMenu(text === "/");
              setOption(0);
            }
          }}
          keys={(e) => {
            if (!flow || e.nativeEvent.isComposing) return;
            if (e.key === "Escape" && menu && i.text === "/") {
              edit((b) => (byId(b, i.id).text = ""));
              setMenu(false);
              e.stopPropagation();
              return;
            }
            if (menu && i.text === "/") {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setOption((option + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                insert(options[option]!);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey && i.kind !== "Code") {
              e.preventDefault();
              const range = window.getSelection();
              const before = range?.rangeCount ? range.getRangeAt(0).cloneRange() : null;
              let offset = i.text.length;
              if (before && e.currentTarget.contains(before.startContainer)) {
                before.setStart(e.currentTarget, 0);
                offset = before.toString().length;
              }
              const id = uid();
              const kind = i.kind === "Checklist" || i.kind === "List" ? i.kind : "Paragraph";
              edit((b) => {
                byId(b, i.id).text = i.text.slice(0, offset);
                b.items.push({
                  id,
                  kind,
                  text: i.text.slice(offset + (range?.toString().length ?? 0)),
                  flowOnly: true,
                  depth: i.depth,
                  x: i.x,
                  y: i.y + i.h + 24,
                  w: i.w,
                  h: i.h,
                });
                b.order.splice(b.order.indexOf(i.id) + 1, 0, id);
              });
              choose([id]);
              focus(id);
            }
            if (e.key === "Tab" && (e.shiftKey ? (i.depth ?? 0) > 0 : (i.depth ?? 0) < 6)) {
              e.preventDefault();
              edit((b) => (byId(b, i.id).depth = Math.min(6, Math.max(0, (i.depth ?? 0) + (e.shiftKey ? -1 : 1)))));
            }
            if (e.key === "Backspace" && !i.text) {
              e.preventDefault();
              const prev = book.order[book.order.indexOf(i.id) - 1];
              edit((b) => {
                if (i.flowOnly) remove(b, [i.id]);
                else b.order = b.order.filter((id) => id !== i.id);
              });
              choose(prev ? [prev] : []);
              if (prev) focus(prev);
            }
          }}
        />
      </>
    );
  }
  let hidden = false;
  const image = byId(book, preview);
  return (
    <section
      className="cw" onPointerDownCapture={()=>setDestination?.(side)} onFocusCapture={()=>setDestination?.(side)}
      aria-label="Composition"
      onKeyDown={keys}
      onPaste={(e) => {
        const file = e.clipboardData.files[0];
        if (file) {
          e.preventDefault();
          void importImage(file);
        }
      }}
    >
      <div className="cw-tools">
        {(["Freeform", "Flow"] as const).map((m) => (
          <button
            key={m}
            aria-pressed={mode === m}
            onClick={() => {
              setPanMode(false);
              switchMode(m);
              choose([]);
            }}
          >
            {m}
          </button>
        ))}
        <button className="cw-add" onClick={() => setMenu(!menu)} aria-expanded={menu}>
          + Insert
        </button>
        <button onClick={() => insert(flow ? "Paragraph" : "Note")}>{flow ? "Paragraph" : "Note"}</button>
        <button disabled={!undo.current.length} onClick={() => history()}>
          Undo
        </button>
        <button disabled={!redo.current.length} onClick={() => history(false)}>
          Redo
        </button>
        <button title="Keyboard shortcuts (?)" aria-expanded={help} onClick={() => toggleHelp(!help)}>
          Keys
        </button>
        {proposals.length > 0 && <button onClick={() => setReview(proposals[0]!)}>Review agent text</button>}
        {(message || !shelf) && <small role="status">{message || "Local draft"}</small>}
        {(shared.unsaved || help) && (
          <a
            download="composition.json"
            href={"data:application/json;charset=utf-8," + encodeURIComponent(JSON.stringify(book))}
          >
            Download local copy
          </a>
        )}
        <input
          ref={picker}
          hidden
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void importImage(f);
            e.target.value = "";
          }}
        />
      </div>
      {review && (
        <div className="cw-review">
          <strong>Agent text · exploratory draft</strong>
          <select
            aria-label="Agent source"
            value={review.source}
            onChange={(e) => setReview(proposals.find((p) => p.source === e.target.value) ?? null)}
          >
            {proposals.map((p) => (
              <option key={p.source}>{p.source}</option>
            ))}
          </select>
          <textarea
            aria-label="Proposed text"
            value={review.text}
            onChange={(e) => setReview({ ...review, text: e.target.value })}
          />
          <button
            onClick={() => {
              add(flow ? "Paragraph" : "Note", review.text, undefined, undefined, undefined, review.source);
              setReview(null);
            }}
          >
            Add as draft
          </button>
          {active.length === 1 && first && !["Image", "File", "Highlight"].includes(first.kind) && (
            <button
              onClick={() => {
                edit((b) => Object.assign(byId(b, first.id), { text: review.text, origin: review.source }));
                setReview(null);
              }}
            >
              Replace selected text
            </button>
          )}
          <button onClick={() => setReview(null)}>Reject</button>
        </div>
      )}
      {help && (
        <div className="cw-tools">
          Drag from a circle to another item, or click a circle for options. Click a line and type to name it, or press Delete to remove it. Shift-click handles to select together. Shift-drag empty space for a box. Arrows move a selection. Ctrl/⌘ D
          duplicates. In Flow, / opens Insert, arrows choose and Enter inserts. Esc leaves editing.
        </div>
      )}
      {menu && (
        <div className="cw-tools cw-menu">
          {options.map((k, n) => (
            <button aria-pressed={first?.text === "/" && option === n} key={k} onClick={() => insert(k)}>
              {k}
            </button>
          ))}
          {!flow &&
            book.items
              .filter((i) => i.flowOnly)
              .map((i) => (
                <button
                  key={i.id}
                  onClick={() => {
                    edit((b) => {
                      const item = byId(b, i.id);
                      item.flowOnly = false;
                      item.x = (48 - view.x) / view.z;
                      item.y = (48 - view.y) / view.z;
                    });
                    choose([i.id]);
                  }}
                >
                  From Flow • {label(i)}
                </button>
              ))}
          {sources.map((s) => (
            <button key={s.id} onClick={() => add("File", s.id)}>
              {s.label}
            </button>
          ))}
        </div>
      )}
      {first && (
        <div className="cw-tools">
          {!flow && (
            <>
              {connecting && <>
                <select autoFocus aria-label="Connect to" value="" onChange={e=>join(connecting.item,connecting.side,e.target.value)}>
                  <option disabled value="">Connect to…</option>
                  {board.filter(i=>i.id!==first.id).map(i=><option key={i.id} value={i.id}>{label(i)}</option>)}
                </select>
                <button onClick={()=>{
                  const {side}=connecting;
                  const p=anchor(first,side);
                  add("Note","",undefined,{
                    x:p.x+(side==="right"?80:side==="left"?-304:-112),
                    y:p.y+(side==="bottom"?80:side==="top"?-224:-72)
                  },connecting);
                }}>New connected note</button>
                <button onClick={()=>setConnecting(null)}>Cancel</button>
              </>}
              <button onClick={arrange}>Frame</button>
              <button
                onClick={() =>
                  edit((b) => {
                    if (!b.route.includes(first.id)) b.route.push(first.id);
                    else b.route = b.route.filter((id) => id !== first.id);
                  })
                }
              >
                {book.route.includes(first.id) ? "Remove stop" : "+ Route"}
              </button>
              {active.length > 1 && (
                <button onClick={() => edit((b) => active.forEach((i) => (byId(b, i.id).y = first.y)))}>Align top</button>
              )}
            </>
          )}
          <button onClick={project}>{flow ? "Show in Freeform" : "Add to Flow"}</button>
          {onDiscuss && (
            <button onClick={()=>discuss(active)}>
              Discuss
            </button>
          )}
          <button onClick={() => duplicate(active)}>Duplicate</button>
          <button onClick={erase} title="Remove from both views">
            Delete everywhere
          </button>
        </div>
      )}
      {relation && (
        <div className="cw-tools">
          <button onClick={deleteBranch}>Delete branch</button>
          {(["from", "to"] as const).map((end) => (
            <select
              key={end}
              aria-label={end}
              value={relation[end]}
              onChange={(e) => edit((b) => (b.links[edge]![end] = e.target.value))}
            >
              {board
                .filter(i=>i.id!==relation[end==="from"?"to":"from"] &&
                  !book.links.some((l,n)=>n!==edge && l.from===(end==="from"?i.id:relation.from)
                    && l.to===(end==="to"?i.id:relation.to)))
                .map((i) => (
                  <option key={i.id} value={i.id}>
                    {label(i)}
                  </option>
                ))}
            </select>
          ))}
          <input
            ref={nameInput}
            aria-label="Relationship"
            placeholder="Name relationship"
            onKeyDown={e=>{if(e.key==="Enter") area.current?.focus({preventScroll:true})}}
            value={relation.label}
            onChange={(e) => edit((b) => (b.links[edge]!.label = e.target.value), "edge" + linkId)}
          />
          {onDiscuss && <button onClick={()=>discuss([byId(book,relation.from),byId(book,relation.to)])}>Discuss</button>}
          <button aria-pressed={relation.dashed} onClick={() => edit((b) => (b.links[edge]!.dashed = !relation.dashed))}>
            Dashed
          </button>
          <button
            aria-pressed={relation.directed}
            onClick={() => edit((b) => (b.links[edge]!.directed = !relation.directed))}
          >
            Arrow
          </button>
        </div>
      )}
      <div
        ref={area}
        tabIndex={0}
        className={flow ? "cw-page" : "cw-board"}
        style={
          flow
            ? {}
            : {
                backgroundPosition: view.x + "px " + view.y + "px",
                backgroundSize: 24 * view.z + "px " + 24 * view.z + "px",
              }
        }
        onAuxClick={e=>{if(!flow && e.button===1)e.preventDefault()}}
        data-hand={hand}
        data-panning={panning}
        onPointerDownCapture={e=>{
          if(!flow && (hand || e.button===1))startDrag(e);
        }}
        onPointerDown={e=>{if(!flow)startDrag(e)}}
        onPointerMove={e=>{
          if(pointer.current===e.pointerId)gesture.current?.(e.clientX,e.clientY,false)
        }}
        onPointerUp={e=>{
          if(pointer.current!==e.pointerId)return;
          gesture.current?.(e.clientX,e.clientY,true);
          gesture.current=null;
          setPanning(false);
        }}
        onLostPointerCapture={e=>{
          if(pointer.current!==e.pointerId || !gesture.current)return;
          gesture.current=null;
          setDraft(null);
          setPanning(false);
          marquee(null);
          discardPreview();
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          const ref = e.dataTransfer.getData("application/x-cognate-material");
          const path = e.dataTransfer.getData("application/x-cognate-file"),
            file = e.dataTransfer.files[0];
          if (file) void importImage(file);
          else if ((path && openFile) || sources.some((s) => s.id === ref)) {
            const r = e.currentTarget.getBoundingClientRect();
            let resource: Item["resource"];
            const raw = e.dataTransfer.getData("application/x-godspeed-explorer-item");
            if(path && raw) {
              try {
                const data = JSON.parse(raw);
                if(data.path!==path || ![data.rootId,data.environmentId].every(v=>typeof v==="string"&&!!v&&v.length<=512))return;
                resource={rootId:data.rootId,environmentId:data.environmentId};
              } catch {return}
            }
            add("File", path && openFile ? path : ref, undefined, {
              x: (e.clientX - r.left - view.x) / view.z,
              y: (e.clientY - r.top - view.y) / view.z,
            },undefined,undefined,undefined,resource);
          }
        }}
      >
        {flow ? (
          <>
            {board.some((i) => !book.order.includes(i.id)) && (
              <select
                aria-label="Reference Freeform material"
                value=""
                onChange={(e) => {
                  const id = e.target.value;
                  if (id) {
                    edit((b) => b.order.push(id));
                    choose([id]);
                  }
                }}
              >
                <option value="">From Freeform…</option>
                {board
                  .filter((i) => !book.order.includes(i.id))
                  .map((i) => (
                    <option key={i.id} value={i.id}>
                      {label(i)}
                    </option>
                  ))}
              </select>
            )}
            {!book.order.length && (
              <button className="cw-start" onClick={() => add("Paragraph")}>
                Start writing…
              </button>
            )}
            {book.order.map((id, index) => {
              const i = byId(book, id);
              if (i.kind === "Section") hidden = !!i.collapsed;
              else if (hidden) return null;
              return (
                <div
                  key={id}
                  className="cw-row"
                  data-kind={i.kind}
                  data-selected={selected.includes(id)}
                  style={{ marginLeft: (i.depth ?? 0) * 24 }}
                  onFocus={(e) => {
                    if ((e.target as Element).closest(".cw-content button")) return;
                    if (!selected.includes(id)) choose([id]);
                  }}
                  onDrop={(e) => {
                    const from = e.dataTransfer.getData("application/x-flow");
                    if (book.order.includes(from)) {
                      e.preventDefault();
                      e.stopPropagation();
                      reorder(from, index);
                    }
                  }}
                >
                  <button
                    draggable
                    onDragStart={(e) => e.dataTransfer.setData("application/x-flow", id)}
                    aria-label={"Move " + label(i)}
                    onClick={() => choose([id])}
                  >
                    ⋮⋮
                  </button>
                  <button
                    aria-label="Insert below"
                    onClick={() => {
                      choose([id]);
                      setMenu(true);
                    }}
                  >
                    +
                  </button>
                  <div className="cw-content">{content(i)}</div>
                </div>
              );
            })}
          </>
        ) : (
          <>
            {!board.length && <div className="cw-welcome">Add a note or drop an image here</div>}
            <div
              className="cw-world"
              style={{ transform: "translate(" + view.x + "px," + view.y + "px) scale(" + view.z + ")" }}
            >
              <svg width="1" height="1" className="cw-links">
                <defs>
                  <marker id={marker} markerUnits="userSpaceOnUse" markerWidth="12" markerHeight="12" viewBox="0 0 8 8" refX="10" refY="4" orient="auto">
                    <path d="M0,0 L8,4 L0,8Z" fill="currentColor" />
                  </marker>
                </defs>
                {book.links.map((l, n) => {
                  const points=paths[n]!, center=caption(points);
                  const d="M"+points.map(p=>p.x+","+p.y).join(" L");
                  return (
                    <g key={n} onPointerDown={e=>{
                      e.stopPropagation();
                      if(e.button===0){
                        e.preventDefault();
                        inspectLink(n);
                      }
                    }}>
                      <path d={d} fill="none" stroke="transparent" strokeWidth={16/view.z} />
                      <path className="cw-edge" d={d} fill="none" stroke="currentColor"
                        strokeWidth={edge===n?3:2} strokeDasharray={l.dashed?"6 4":undefined}
                        markerEnd={l.directed?"url(#"+marker+")":undefined} />
                      {l.label && <text x={center.x} y={center.y-5} textAnchor="middle">{l.label}</text>}
                    </g>
                  );
                })}
              </svg>
              {draft && <svg width="1" height="1" className="cw-links cw-draft">
                <line x1={draft.start.x} y1={draft.start.y} x2={draft.end.x} y2={draft.end.y}
                  stroke="currentColor" strokeWidth="2" markerEnd={"url(#"+marker+")"}/>
              </svg>}
              {board.map((i) => (
                <article
                  key={i.id}
                  data-kind={i.kind}
                  data-object={i.id}
                  data-target={draft?.target===i.id}
                  data-selected={selected.includes(i.id)}
                  style={{ left: i.x, top: i.y, width: i.w, height: i.h }}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    if ((e.target as Element).closest(".cw-content button")) return;
                    if (!selected.includes(i.id)) choose([i.id]);
                  }}
                  onFocus={(e) => {
                    if ((e.target as Element).closest(".cw-content button")) return;
                    if (!selected.includes(i.id)) choose([i.id]);
                  }}
                >
                  <button
                    className="cw-grip"
                    aria-label={"Move " + label(i)}
                    onPointerDown={(e) => startDrag(e, i)}
                    onClick={(e) => {
                      if (e.detail === 0) choose([i.id]);
                    }}
                  >
                    ⋮⋮ {i.kind === "File" && source(i) ? "Reference" : i.kind}
                  </button>
                  <div className="cw-content">{content(i)}</div>
                  {sides.map(side=><button key={side} type="button" className="cw-port"
                    data-side={side}
                    style={{transform:"translate(-50%, -50%) scale("+Math.min(2,1/view.z)+")"}}
                    title="Drag to another item or click for options"
                    aria-label={"Connect from "+side+" of "+label(i)}
                    onPointerDown={e=>beginLink(e,i,side)}
                    onClick={e=>{if(e.detail===0)openTargets(i,side)}}
                  />)}
                  <button
                    className="cw-size"
                    aria-label={"Resize " + label(i)}
                    onKeyDown={(e) => {
                      if (e.key.startsWith("Arrow")) {
                        e.stopPropagation();
                        e.preventDefault();
                        edit((b) => {
                          const o = byId(b, i.id);
                          o.w = Math.max(o.highlight?180:128, o.w + (e.key === "ArrowRight" ? 10 : e.key === "ArrowLeft" ? -10 : 0));
                          o.h = Math.max(o.highlight?144:84, o.h + (e.key === "ArrowDown" ? 10 : e.key === "ArrowUp" ? -10 : 0));
                        });
                      }
                    }}
                    onPointerDown={(e) => startDrag(e, i, true)}
                  >
                    ◢
                  </button>
                </article>
              ))}
            </div>
            {box && <div className="cw-marquee" style={box} />}
          </>
        )}
      </div>
      {!flow && (
        <div className="cw-tools">
          <select
            aria-label="Objects"
            value={first?.id ?? ""}
            onChange={(e) => {
              const id = e.target.value;
              if (id) {
                choose([id]);
                fit([byId(book, id)]);
              }
            }}
          >
            <option value="">Objects ({board.length})</option>
            {board.map((i) => (
              <option value={i.id} key={i.id}>
                {label(i)}
              </option>
            ))}
          </select>
          {!!book.links.length && (
            <select
              aria-label="Links"
              value={edge}
              onChange={(e) => {
                inspectLink(+e.target.value);
              }}
            >
              <option value={-1}>Links</option>
              {book.links.map((l, n) => (
                <option key={n} value={n}>
                  {label(byId(book, l.from))} • {l.label} • {label(byId(book, l.to))}
                </option>
              ))}
            </select>
          )}
          {!!book.route.length && (
            <button
              onClick={() => {
                const n = (routeIndex + 1) % book.route.length;
                step(n);
                fit([byId(book, book.route[n]!)]);
              }}
            >
              Next stop {routeIndex + 1}/{book.route.length}
            </button>
          )}
          <small>{panMode ? "Drag anywhere · Esc to exit" : "Drag circles to connect"}</small>
          <button aria-pressed={panMode} title="Pan anywhere (hold Space or drag with the middle mouse button)"
            onClick={()=>{
              setPanMode(!panMode);
              area.current?.focus({preventScroll:true});
            }}>Pan</button>
          <button aria-label="Zoom out" onClick={() => zoom(0.8)}>
            −
          </button>
          {Math.round(view.z * 100)}%
          <button aria-label="Zoom in" onClick={() => zoom(1.25)}>
            +
          </button>
          {active.length>0 && <button onClick={() => fit(active)}>Fit selection</button>}
          <button onClick={() => fit(board)}>Fit all</button>
        </div>
      )}
      {image && (
        <div className="cw-preview">
          <button onClick={() => show("")}>Close image</button>
          <img src={image.image} alt={image.text} />
        </div>
      )}
    </section>
  );
}
