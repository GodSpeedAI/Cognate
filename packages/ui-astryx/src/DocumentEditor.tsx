/** @jsxImportSource react */
// The editor for a real file. It is a textarea, so the keyboard, undo, spelling, selection and screen
// readers behave as they do everywhere else; colour is a layer drawn behind it from the same text.
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { changes, putBack } from "./diff.ts";
import { fromMarkdown } from "./markdown.ts";
import { Reading } from "./prose.tsx";

export const isMarkdown = (language: string | undefined, name: string) => /^(md|markdown|mdx)$/i.test(language ?? "") || /\.(md|markdown|mdx)$/i.test(name);
/** Past this size colour is left out, so typing stays immediate. */
const COLOUR_LIMIT = 200_000;
const MARKUP = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\[[^\]\n]*\]\([^)\n]*\)|(?<![*\w])\*[^*\s][^*\n]*\*|~~[^~\n]+~~)/g;
const CODE = /(\/\/[^\n]*|\b(?:const|let|var|function|return|class|interface|type|import|from|export|default|def|if|else|for|while|match|true|false|null|None|async|await|fn|pub|struct|enum|impl|use|Entity|Resource|Role|Relation|Flow|Policy|Unit|Metric|Instance)\b|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\b\d[\d_.]*\b)/g;

const Row = memo(function Row({ text, how }: { text: string; how: "md" | "code" | "fence" | "plain" }): ReactNode {
  if (how === "plain" || !text || text.length > 2000) return <div>{text || "\u200b"}</div>;
  if (how === "md") {
    const head = /^(#{1,6}\s)/.exec(text), mark = /^(\s*(?:[-*+]|\d+[.)])\s(?:\[[ xX]\]\s)?|\s*>\s?)/.exec(text)?.[1] ?? "";
    if (head) return <div className="de-head">{text}</div>;
    return <div>{mark && <i className="de-mark">{mark}</i>}{text.slice(mark.length).split(MARKUP).map((p, i) => i % 2 ? <span key={i} className={p[0] === "`" ? "de-code" : p[0] === "[" ? "de-link" : "de-em"}>{p}</span> : p)}</div>;
  }
  if (how === "fence") return <div className="de-mark">{text}</div>;
  return <div>{text.split(CODE).map((p, i) => i % 2 ? <span key={i} className={p.startsWith("//") ? "de-note" : /^["']/.test(p) ? "de-text" : /^\d/.test(p) ? "de-num" : "de-word"}>{p}</span> : p)}</div>;
});
function Colour({ text, markdown }: { text: string; markdown: boolean }) {
  let fence = false;
  return <>{text.split("\n").map((l, i) => {
    if (!markdown) return <Row key={i} text={l} how="code" />;
    if (/^\s*(```|~~~)/.test(l)) { fence = !fence; return <Row key={i} text={l} how="fence" />; }
    return <Row key={i} text={l} how={fence ? "code" : "md"} />;
  })}</>;
}

export type DocumentEditorProps = {
  text: string; saved: string; name: string; language?: string | undefined; wrap?: boolean;
  onChange: (next: string) => void; onSave: () => void;
  /** Hands a selected passage to the conversation. */
  onAsk?: ((passage: { text: string; line: number }) => void) | undefined;
};
/** Where `query` occurs, ignoring case, as offsets in the text as written: lowercasing can change its length. */
const finder = (query: string) => new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
export function matches(text: string, query: string, limit = 5000): number[] {
  const out: number[] = [];
  if (query) for (const m of text.matchAll(finder(query))) { if (out.length >= limit) break; out.push(m.index); }
  return out;
}
/** Every occurrence, however many are listed. */
export const replaceEvery = (text: string, query: string, swap: string) => (query ? text.replace(finder(query), () => swap) : text);

type Mode = "write" | "split" | "read" | "changes";

export function DocumentEditor({ text, saved, name, language, wrap: folds = true, onChange, onSave, onAsk }: DocumentEditorProps) {
  const markdown = isMarkdown(language, name), area = useRef<HTMLTextAreaElement>(null), layer = useRef<HTMLDivElement>(null), gutter = useRef<HTMLDivElement>(null), page = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<Mode>("write"), [finding, setFinding] = useState(false), [query, setQuery] = useState(""), [swap, setSwap] = useState(""), [picked, setPicked] = useState(false), [at, setAt] = useState({ line: 1, column: 1 });
  const slow = useDeferredValue(text), colour = text.length <= COLOUR_LIMIT, findBox = useRef<HTMLInputElement>(null);
  const blocks = useMemo(() => (markdown && (mode === "split" || mode === "read") ? fromMarkdown(slow, () => "").blocks : []), [slow, markdown, mode]);
  const diff = useMemo(() => changes(saved, slow), [saved, slow]);
  const hits = useMemo(() => (finding ? matches(slow, query) : []), [finding, query, slow]);
  const lines = text.split("\n").length, words = useMemo(() => slow.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)?.length ?? 0, [slow]);

  /** Types as the person would, so the browser's own undo covers every button here. */
  const type = (start: number, end: number, next: string, select: [number, number] = [start + next.length, start + next.length]) => {
    const el = area.current;
    if (!el) return;
    el.focus(); el.setSelectionRange(start, end);
    if (!document.execCommand?.(next ? "insertText" : "delete", false, next)) { el.setRangeText(next, start, end, "end"); onChange(el.value); }
    el.setSelectionRange(...select);
  };
  const wrap = (mark: string, end = mark) => {
    const el = area.current!, { selectionStart: s, selectionEnd: e, value: v } = el, inner = v.slice(s, e);
    if (v.slice(s - mark.length, s) === mark && v.slice(e, e + end.length) === end) return type(s - mark.length, e + end.length, inner, [s - mark.length, e - mark.length]);
    type(s, e, mark + inner + end, [s + mark.length, e + mark.length]);
  };
  const link = () => {
    const el = area.current!, { selectionStart: s, selectionEnd: e, value: v } = el, words = v.slice(s, e) || "link";
    type(s, e, `[${words}](https://)`, [s + words.length + 3, s + words.length + 11]);
  };
  /** Adds the mark to every chosen line, or takes it off when all of them have it. */
  const prefix = (mark: string, has: RegExp) => {
    const el = area.current!, v = el.value, s = v.lastIndexOf("\n", el.selectionStart - 1) + 1, e = (v.indexOf("\n", el.selectionEnd) + 1 || v.length + 1) - 1;
    const rows = v.slice(s, e).split("\n"), all = rows.every((r) => has.test(r) || !r.trim()) && rows.some((r) => has.test(r));
    const next = rows.map((r) => all ? r.replace(has, "") : has.test(r) || (!r.trim() && rows.length > 1) ? r : mark + r.replace(/^(#{1,6}|[-*+](?: \[[ xX]\])?|\d+[.)]|>)\s+/, "")).join("\n");
    type(s, e, next, [s, s + next.length]);
  };
  const go = (i: number) => {
    const el = area.current, n = hits.length, pos = hits[((i % n) + n) % n];
    if (!el || pos === undefined) return;
    el.setSelectionRange(pos, pos + query.length);
    const row = text.slice(0, pos).split("\n").length - 1, drawn = layer.current?.children[row] as HTMLElement | undefined;
    el.scrollTop = Math.max(0, (drawn ? drawn.offsetTop : row * lineHeight(el)) - 5 * lineHeight(el));
    track();
  };
  const current = () => { const s = area.current?.selectionStart ?? 0; return hits.findIndex((h) => h >= s); };
  const track = () => {
    const el = area.current;
    if (!el) return;
    const before = el.value.slice(0, el.selectionStart), n = before.lastIndexOf("\n");
    setAt({ line: before.split("\n").length, column: before.length - n }); setPicked(el.selectionEnd > el.selectionStart);
    for (const x of [layer.current, gutter.current]) if (x) x.scrollTop = el.scrollTop;
    if (layer.current) layer.current.scrollLeft = el.scrollLeft;
  };
  const scroll = () => {
    track();
    const el = area.current, out = page.current;
    if (el && out && mode === "split") out.scrollTop = (el.scrollTop / Math.max(1, el.scrollHeight - el.clientHeight)) * (out.scrollHeight - out.clientHeight);
  };
  useEffect(() => { if (mode === "write" || mode === "split") track(); }, [mode, text]);
  useEffect(() => { if (finding) findBox.current?.select(); }, [finding]);
  const openFind = () => { const el = area.current, chosen = el?.value.slice(el.selectionStart, el.selectionEnd) ?? ""; if (chosen && !chosen.includes("\n")) setQuery(chosen); if (mode === "read" || mode === "changes") setMode("write"); setFinding(true); findBox.current?.select(); };

  const keys = (e: KeyboardEvent) => {
    const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase(), done = () => { e.preventDefault(); e.stopPropagation(); };
    if (mod && !e.altKey && k === "s") { done(); onSave(); }
    else if (mod && !e.altKey && !e.shiftKey && k === "f") { done(); openFind(); }
    else if (e.target !== area.current) return;
    else if (markdown && mod && !e.altKey && !e.shiftKey && k === "b") { done(); wrap("**"); }
    else if (markdown && mod && !e.altKey && !e.shiftKey && k === "i") { done(); wrap("*"); }
    else if (markdown && mod && !e.altKey && !e.shiftKey && k === "k") { done(); link(); }
    else if (e.key === "Escape" && finding) { done(); setFinding(false); }
    else if (e.key === "Enter" && !mod && !e.shiftKey && !e.nativeEvent.isComposing) {
      // A new line keeps the indent, and carries a list on; an empty entry ends the list.
      const el = area.current!, v = el.value, s = el.selectionStart, start = v.lastIndexOf("\n", s - 1) + 1, row = v.slice(start, s);
      const m = markdown ? /^(\s*)([-*+]|(\d+)([.)]))\s(\[[ xX]\]\s)?/.exec(row) : null, indent = /^\s*/.exec(row)![0];
      if (m && row.length === m[0].length) { done(); type(start, s, ""); }
      else if (m) { done(); type(s, el.selectionEnd, "\n" + m[1] + (m[3] ? Number(m[3]) + 1 + m[4]! : m[2]) + " " + (m[5] ? "[ ] " : "")); }
      else if (indent) { done(); type(s, el.selectionEnd, "\n" + indent); }
    }
    // Tab indents a selection or a list; Escape then Tab leaves the editor, as in other code editors.
    else if (e.key === "Tab" && !mod && !e.altKey && !leaving.current) {
      const el = area.current!, v = el.value, s = v.lastIndexOf("\n", el.selectionStart - 1) + 1, many = v.slice(el.selectionStart, el.selectionEnd).includes("\n"), entry = markdown && /^\s*([-*+]|\d+[.)])\s/.test(v.slice(s));
      done();
      if (!many && !entry && !e.shiftKey) return type(el.selectionStart, el.selectionEnd, "  ");
      const end = (v.indexOf("\n", el.selectionEnd) + 1 || v.length + 1) - 1, was = v.slice(s, end), next = was.split("\n").map((r) => e.shiftKey ? r.replace(/^ {1,2}/, "") : r && "  " + r).join("\n"), by = next.length - was.length;
      if (by) type(s, end, next, many ? [s, s + next.length] : [Math.max(s, el.selectionStart + by), Math.max(s, el.selectionEnd + by)]);
    }
    leaving.current = e.key === "Escape";
  };
  const leaving = useRef(false);
  const tool = (label: string, key: string, face: ReactNode, run: () => void) => <button type="button" aria-label={label} title={key ? `${label} (${key})` : label} disabled={mode === "read" || mode === "changes"} onMouseDown={(e) => e.preventDefault()} onClick={run}>{face}</button>;
  const modes: [Mode, string][] = [["write", "Write"], ...(markdown ? [["split", "Split"], ["read", "Read"]] as [Mode, string][] : []), ["changes", diff.length ? `Changes ${diff.length}` : "Changes"]];
  const typed = mode === "write" || mode === "split";
  return (
    <div className="de" data-mode={mode} onKeyDown={keys}>
      <div className="de-bar" role="toolbar" aria-label="Document">
        <div className="de-modes" role="group" aria-label="View">{modes.map(([id, label]) => <button type="button" key={id} aria-pressed={mode === id} onClick={() => setMode(id)}>{label}</button>)}</div>
        {markdown && <div className="de-tools">
          {tool("Bold", "Ctrl B", <b>B</b>, () => wrap("**"))}{tool("Italic", "Ctrl I", <i>I</i>, () => wrap("*"))}{tool("Code", "", <code>{"<>"}</code>, () => wrap("`"))}{tool("Link", "Ctrl K", <Icon d="M10 14a4 4 0 0 0 6 .5l3-3a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6-.5l-3 3a4 4 0 0 0 6 6l1-1" />, link)}
          {tool("Heading", "", <span>H</span>, () => prefix("## ", /^#{1,6}\s+/))}{tool("Bulleted list", "", <Icon d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01" />, () => prefix("- ", /^\s*[-*+] (?!\[)/))}{tool("Checklist", "", <Icon d="M11 6h9M11 12h9M11 18h9M3.5 6l1.5 1.5 2.5-3M3.5 17.5l1.5 1.5 2.5-3" />, () => prefix("- [ ] ", /^\s*[-*+] \[[ xX]\] /))}{tool("Quote", "", <Icon d="M5 5v14M10 7h10M10 12h10M10 17h6" />, () => prefix("> ", /^>\s?/))}
        </div>}
        <button type="button" className="de-find" aria-label="Find and replace" title="Find and replace (Ctrl F)" aria-pressed={finding} onClick={() => (finding ? setFinding(false) : openFind())}><Icon d="M10.5 4a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13M15.5 15.5 20 20" /></button>
        {onAsk && picked && typed && <button type="button" className="de-ask" onMouseDown={(e) => e.preventDefault()} onClick={() => { const el = area.current!; onAsk({ text: el.value.slice(el.selectionStart, el.selectionEnd), line: el.value.slice(0, el.selectionStart).split("\n").length }); }}>Ask about this</button>}
      </div>
      {finding && typed && <div className="de-search" role="search" onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setFinding(false); area.current?.focus(); } }}>
        <input ref={findBox} aria-label="Find" placeholder="Find" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); const s = area.current!, here = hits.indexOf(s.selectionStart); go(e.shiftKey ? (here < 0 ? current() - 1 : here - 1) : here >= 0 && s.selectionEnd - s.selectionStart === query.length ? here + 1 : Math.max(0, current())); } }} />
        <span role="status">{query ? (hits.length ? `${hits.length} found` : "None found") : ""}</span>
        <input aria-label="Replace with" placeholder="Replace with" value={swap} onChange={(e) => setSwap(e.target.value)} />
        <button type="button" disabled={!hits.length} onClick={() => { const el = area.current!, i = hits.indexOf(el.selectionStart); if (i >= 0 && el.selectionEnd - el.selectionStart === query.length) type(el.selectionStart, el.selectionEnd, swap); else go(Math.max(0, current())); }}>Replace</button>
        <button type="button" disabled={!hits.length} onClick={() => type(0, text.length, replaceEvery(text, query, swap), [0, 0])}>All</button>
      </div>}
      <div className="de-body">
        {typed && <div className="de-write">
          {!colour && <div className="de-gutter" ref={gutter} aria-hidden="true">{Array.from({ length: lines }, (_, i) => <div key={i}>{i + 1}</div>)}</div>}
          <div className="de-stack" data-folds={(colour && folds) || undefined} style={{ "--de-digits": String(lines).length } as CSSProperties}>
            {colour && <div className="de-layer" ref={layer} aria-hidden="true"><Colour text={text} markdown={markdown} /></div>}
            <textarea ref={area} aria-label={`Edit ${name}`} data-plain={!colour || undefined} value={text} spellCheck={markdown} autoCapitalize="off" autoCorrect="off" wrap={colour && folds ? "soft" : "off"} onChange={(e) => onChange(e.target.value)} onSelect={track} onScroll={scroll} />
          </div>
        </div>}
        {(mode === "split" || mode === "read") && <div className="de-page" ref={page} tabIndex={0} role="region" aria-label={`${name}, as it reads`}><Reading blocks={blocks} />{!slow.trim() && <p className="de-none">Nothing written yet.</p>}</div>}
        {mode === "changes" && <div className="de-diff" tabIndex={0} role="region" aria-label="Changes since the last save">
          {diff.length === 0 ? <p className="de-none">This is the same as the saved file.</p> : diff.map((c, i) => <section key={i} aria-label={`Change at line ${c.at + 1}`}>
            <header><span>Line {c.at + 1}</span><button type="button" disabled={slow !== text} onClick={() => onChange(putBack(text, c))}>Put back</button></header>
            {c.from.map((l, n) => <div key={"a" + n} data-was=""><span className="de-sr">Was: </span>{l || "\u200b"}</div>)}{c.to.map((l, n) => <div key={"b" + n} data-now=""><span className="de-sr">Now: </span>{l || "\u200b"}</div>)}
          </section>)}
        </div>}
      </div>
      <div className="de-foot"><span>{typed ? `Line ${at.line}, column ${at.column}` : ""}</span><span>{words.toLocaleString()} word{words === 1 ? "" : "s"}</span></div>
    </div>
  );
}
const lineHeight = (el: HTMLElement) => parseFloat(getComputedStyle(el).lineHeight) || 20;
const Icon = ({ d }: { d: string }) => <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
