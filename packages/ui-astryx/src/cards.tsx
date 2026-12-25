/** @jsxImportSource react */
// What an item looks like, wherever it is shown. Freeform and Flow render the same material through these.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { Book, Highlight, Item, WebSource } from "./composition.ts";
import { Glyph } from "./glyphs.tsx";
import { hasMarkup, Lines, offsetAt } from "./prose.tsx";
import { arrange, type ModelReading, type Semantics } from "./model.ts";

/** The length of what a range holds, where a drawn line break counts as the character it stands for. */
const measure = (r: Range) => r.toString().length + r.cloneContents().querySelectorAll("br").length;
const lengthOf = (el: HTMLElement) => el.textContent!.length + el.querySelectorAll("br").length;
/** Selection offsets inside an editable element, counted in its own text. */
export function caretOf(el: HTMLElement): [number, number] {
  const s = window.getSelection();
  if (!s?.rangeCount || !el.contains(s.anchorNode)) return [el.innerText.length, el.innerText.length];
  const r = s.getRangeAt(0), before = r.cloneRange();
  before.selectNodeContents(el);
  before.setEnd(r.startContainer, r.startOffset);
  const start = measure(before);
  return [start, start + measure(r)];
}
export function placeCaret(el: HTMLElement, start: number, end = start) {
  const find = (at: number): [Node, number] => {
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let left = at, end: [Node, number] = [el, 0];
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (n.nodeName === "BR") {
        const place = [...n.parentNode!.childNodes].indexOf(n as ChildNode);
        if (left <= 0) return [n.parentNode!, place];
        left--;
        end = [n.parentNode!, place + 1];
      } else if (n.nodeType === Node.TEXT_NODE) {
        const size = n.textContent!.length;
        if (left <= size) return [n, left];
        left -= size;
        end = [n, size];
      }
    }
    return end;
  };
  const r = document.createRange();
  r.setStart(...find(start));
  r.setEnd(...find(end));
  const s = window.getSelection();
  s?.removeAllRanges();
  s?.addRange(r);
}
/** Is the caret on the first (or last) visual line? Then an arrow key leaves the block. */
export function atEdge(el: HTMLElement, side: "top" | "bottom"): boolean {
  const s = window.getSelection();
  if (!s?.rangeCount || !s.isCollapsed) return false;
  const [at] = caretOf(el), size = lengthOf(el);
  if (side === "top" ? at === 0 : at >= size) return true;
  const caret = s.getRangeAt(0).getClientRects()[0], box = el.getBoundingClientRect();
  if (!caret) return false;
  return side === "top" ? caret.top - box.top < caret.height : box.bottom - caret.bottom < caret.height;
}

export type Focus = { id: string; at?: number };
/**
 * Text that reads as formatted Markdown and edits as its source. A click lands on the letter under the
 * pointer in either form. `live` is false while the item is only an object to move.
 */
export function Prose({ item, live, change, keys, hint, focus, open, leave }: {
  item: Item; live: boolean; change: (text: string, caret: number, el: HTMLElement) => void;
  keys: (e: KeyboardEvent<HTMLDivElement>) => void; hint: string; focus?: Focus | undefined; open?: ((title: string) => void) | undefined; leave?: () => void;
}) {
  const [on, set] = useState(false), node = useRef<HTMLDivElement>(null), caret = useRef<number | undefined>(undefined);
  const editable = live && (on || !hasMarkup(item.text));
  useLayoutEffect(() => {
    const el = node.current;
    if (!el || !editable || el.innerText === item.text) return;
    const held = document.activeElement === el, was = el.innerText;
    el.innerText = item.text;
    if (held) {
      // Undo or another pane changed this text: leave the caret at the end of what changed.
      let tail = 0;
      while (tail < Math.min(was.length, item.text.length) && was.at(-1 - tail) === item.text.at(-1 - tail)) tail++;
      placeCaret(el, item.text.length - tail);
    }
  }, [item.text, editable]);
  const settled = useRef<Focus | undefined>(undefined);
  const settle = (at: number | undefined) => {
    const el = node.current;
    if (!el) return;
    el.focus({ preventScroll: false });
    placeCaret(el, at ?? lengthOf(el));
  };
  useLayoutEffect(() => {
    if (!focus || !live || settled.current === focus) return;
    settled.current = focus;
    if (editable) settle(focus.at);
    else { caret.current = focus.at ?? item.text.length; set(true); }
  }, [focus, live]);
  useLayoutEffect(() => {
    if (!on || caret.current === undefined) return;
    const at = caret.current;
    caret.current = undefined;
    settle(at);
  }, [on]);
  if (!editable)
    return (
      <div key="read" className="cw-prose" data-edit={live ? item.id : undefined} data-hint={hint} data-empty={!item.text || undefined}
        {...(live ? { role: "textbox", "aria-label": hint, "aria-multiline": true, tabIndex: 0 } : {})}
        onPointerDown={(e) => {
          if (!live || e.button !== 0 || (e.target as Element).closest("a,button")) return;
          e.preventDefault();
          caret.current = offsetAt(e.currentTarget, e.clientX, e.clientY) ?? item.text.length;
          set(true);
        }}
        onFocus={(e) => { if (live && e.target === e.currentTarget) { caret.current ??= item.text.length; set(true); } }}>
        <Lines text={item.text} open={open} />
      </div>
    );
  return (
    <div key="write" ref={node} className="cw-prose" data-edit={item.id} role="textbox" aria-label={hint} aria-multiline="true" data-hint={hint}
      contentEditable="plaintext-only" suppressContentEditableWarning spellCheck={item.kind !== "Code"}
      onInput={(e) => change(e.currentTarget.innerText.replace(/\u200b/g, ""), caretOf(e.currentTarget)[0], e.currentTarget)}
      onFocus={() => set(true)}
      onBlur={() => { set(false); leave?.(); }}
      onKeyDown={keys} />
  );
}

export const host = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; } };
/** The live page at the captured words, for browsers that support text fragments. */
export const passageUrl = (w: WebSource, words: string) => {
  const lead = words.trim().split(/\s+/).slice(0, 8).join(" ");
  const page = w.url.split(":~:")[0]!.replace(/#$/, "");
  return page + (lead ? (page.includes("#") ? "" : "#") + ":~:text=" + encodeURIComponent(lead).replaceAll("-", "%2D") : "");
};

export function Excerpt({ item, folded, toggle, open, openWeb }: {
  item: Item; folded: boolean; toggle?: (() => void) | undefined; open?: (() => void) | undefined; openWeb?: ((w: WebSource, words: string) => void) | undefined;
}) {
  const h = item.highlight as Highlight, w = item.web;
  const name = w ? w.title || host(w.url) : h.name;
  const detail = w ? `${w.url}\nCaptured ${w.captured}` : [h.path ?? h.name, h.revision && "Revision " + h.revision].filter(Boolean).join("\n");
  return (
    <figure className="cw-excerpt" data-folded={folded}>
      <blockquote tabIndex={0} aria-label={"Excerpt from " + name} hidden={folded}>{item.text}</blockquote>
      <figcaption title={detail}>
        {toggle && <button type="button" aria-expanded={!folded} aria-label={folded ? "Expand excerpt" : "Collapse excerpt"} onClick={toggle}><Glyph name={folded ? "next" : "down"} /></button>}
        <Glyph name={w ? "web" : "source"} />
        <span>{name}</span>
        <small>{w ? host(w.url) : h.revision?.slice(7, 14)}</small>
        {w && !openWeb ? <a href={passageUrl(w, item.text)} target="_blank" rel="noopener noreferrer">Open page</a>
          : <button type="button" disabled={w ? false : !open} onClick={() => (w ? openWeb!(w, item.text) : open?.())}>{w ? "Open page" : "Open source"}</button>}
      </figcaption>
    </figure>
  );
}

export function Bars({ text }: { text: string }) {
  const rows = text.split(/\n|,/).map((s) => /^\s*(?:(.*?)\s*[:=]\s*)?(-?\d+(?:\.\d+)?)\s*$/.exec(s)).filter((m) => m !== null).slice(0, 80);
  const top = Math.max(1e-9, ...rows.map((m) => Math.abs(Number(m[2]))));
  if (!rows.length) return <p className="cw-quiet">Type values like “Before: 12”, one per line.</p>;
  return (
    <div className="cw-bars" role="img" aria-label={"Chart: " + rows.map((m) => [m[1], m[2]].filter(Boolean).join(" ")).join(", ")}>
      {rows.map((m, n) => (
        <div key={n}><span title={m[1]}>{m[1] ?? n + 1}</span><i style={{ width: (Math.abs(Number(m[2])) / top) * 100 + "%" }} /><b>{m[2]}</b></div>
      ))}
    </div>
  );
}

/** A live spatial index into a frame. */
export function FrameMap({ frame, book }: { frame: Item; book: Book }) {
  const inside = book.items.filter((i) => i.parent === frame.id && !i.flowOnly), at = new Map(inside.map((i) => [i.id, i]));
  return (
    <svg className="cw-map" viewBox={[frame.x, frame.y, frame.w, frame.h].join(" ")} role="img" aria-label={"Contents of " + (frame.text || "frame")}>
      {book.links.map((l, n) => {
        const a = at.get(l.from), b = at.get(l.to);
        return a && b ? <line key={l.id ?? n} x1={a.x + a.w / 2} y1={a.y + a.h / 2} x2={b.x + b.w / 2} y2={b.y + b.h / 2} data-relation={l.relation} strokeDasharray={l.dashed ? "6 4" : undefined} /> : null;
      })}
      {inside.map((i) => (
        <g key={i.id}>
          <rect x={i.x} y={i.y} width={i.w} height={i.h} rx="8" data-tone={i.tone} />
          {i.image && <image x={i.x} y={i.y} width={i.w} height={i.h} href={i.image} />}
          {!i.image && <text x={i.x + 10} y={i.y + 24}>{i.text.split("\n")[0]!.slice(0, Math.floor(i.w / 8.5))}</text>}
        </g>
      ))}
    </svg>
  );
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
/** A DomainForge model: its diagram, its source, and what DomainForge says about it. */
export function ModelCard({ item, semantics, change, live, pick, actions }: {
  item: Item; semantics?: Semantics | undefined; change: (source: string) => void; live: boolean; pick?: ((name: string) => void) | undefined; actions?: ReactNode;
}) {
  const [read, set] = useState<{ source: string; reading: ModelReading }>(), reading = read?.reading, [failed, fail] = useState(""), [side, show] = useState<"diagram" | "source">("diagram");
  useEffect(() => {
    if (!semantics) return;
    let current = true;
    const wait = setTimeout(() => {
      semantics.read(item.text).then((r) => { if (current) { set({ source: item.text, reading: r }); fail(""); } }, () => { if (current) fail("The model could not be checked. Your text is kept."); });
    }, reading ? 280 : 0);
    return () => { current = false; clearTimeout(wait); };
  }, [item.text, semantics]);
  // An answer about earlier text says nothing about this text.
  const fresh = read?.source === item.text;
  // While a line is half typed the last good diagram stays; the problem is shown beside it.
  const good = useRef<ModelReading>(undefined);
  if (reading?.ok) good.current = reading;
  const shown = reading?.ok ? reading : good.current;
  const placed = useMemo(() => (shown ? arrange(shown.concepts, shown.links, { x: 190 + Math.min(150, Math.max(30, ...shown.links.map((l) => l.label.length * 6.6))), y: 78 }) : []), [shown]);
  const at = new Map(placed.map((p) => [p.name, p]));
  const w = Math.max(200, ...placed.map((p) => p.x + 170)), h = Math.max(60, ...placed.map((p) => p.y + 52));
  const state = !semantics ? "Not checked here" : failed || (!reading || !fresh ? "Checking…" : reading.ok ? `Valid · ${count(reading.concepts.length, "concept")}, ${count(reading.links.length, "relationship")}` : `${reading.problems.length} to fix`);
  return (
    <div className="cw-model" data-ok={fresh ? reading?.ok : undefined}>
      <div className="cw-model-bar">
        <div className="cw-seg" role="group" aria-label="Model view">
          {(["diagram", "source"] as const).map((s) => <button key={s} type="button" aria-pressed={side === s} onClick={() => show(s)}>{s === "diagram" ? "Diagram" : "Source"}</button>)}
        </div>
        <span role="status">{state}</span>
        {actions}
      </div>
      {side === "source" ? (
        <textarea aria-label="Model source" value={item.text} readOnly={!live} spellCheck={false} onChange={(e) => change(e.target.value)} onKeyDown={(e) => { if (e.key !== "Escape") e.stopPropagation(); }} />
      ) : placed.length ? (
        <svg className="cw-diagram" style={{ maxWidth: (w + 20) * 1.15, alignSelf: "center" }} viewBox={`-10 -10 ${w + 20} ${h + 20}`} role={pick ? "group" : "img"} aria-label={"Diagram of " + placed.map((p) => p.name).join(", ")} data-stale={!fresh || !reading?.ok}>
          {shown!.links.map((l, n) => {
            const a = at.get(l.from), b = at.get(l.to);
            if (!a || !b) return null;
            const back = b.x <= a.x, x1 = a.x + (back ? 80 : 160), y1 = a.y + (back ? 42 : 21), x2 = b.x + (back ? 80 : 0), y2 = b.y + (back ? 42 : 21);
            const d = back ? `M${x1} ${y1} C${x1} ${y1 + 44} ${x2} ${y2 + 44} ${x2} ${y2}` : `M${x1} ${y1} C${x1 + 30} ${y1} ${x2 - 30} ${y2} ${x2} ${y2}`;
            return <g key={n} data-kind={l.kind}><path d={d} /><circle cx={x2} cy={y2} r="3" /><text x={(x1 + x2) / 2} y={(y1 + y2) / 2 + (back ? 40 : -6)}>{l.label.slice(0, 26)}</text></g>;
          })}
          {placed.map((p) => (
            <g key={p.name} className="cw-concept" transform={`translate(${p.x} ${p.y})`} {...(pick ? { role: "button", tabIndex: 0, "aria-label": "Show " + p.name + " in the sketch", onClick: () => pick(p.name), onKeyDown: (e: KeyboardEvent) => { if (e.key === "Enter") pick(p.name); } } : {})}>
              <title>{p.kind} {p.name}</title>
              <rect width="160" height="42" rx={p.kind === "Resource" ? 21 : 7} />
              <text x="80" y="26">{p.name.length > 22 ? p.name.slice(0, 21) + "…" : p.name}</text>
            </g>
          ))}
        </svg>
      ) : <p className="cw-quiet">{item.text.trim() ? "Nothing to draw yet." : "Write a model, or select notes on the canvas and choose Make a model."}</p>}
      {!!reading && !reading.ok && (
        <ul className="cw-problems">{reading.problems.slice(0, 4).map((p, n) => <li key={n}>{p.line > 0 && <b>Line {p.line}</b>} {p.message}</li>)}</ul>
      )}
    </div>
  );
}
