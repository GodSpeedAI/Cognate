/** @jsxImportSource react */
// Inline Markdown shown as formatted text. Block text stays Markdown source; this is only its reading
// view. It builds React elements from a small closed grammar, so page or agent text cannot add markup.
import { Fragment, memo, type ReactNode } from "react";
import { webUrl } from "./composition.ts";
import { cells, type Block } from "./markdown.ts";

// A long run of one mark is plain text, taken whole so it is never retried at each length. Delimiter
// runs count only whole, and a span has a longest length, so a hostile line cannot stall the page.
const INLINE = /(?:`{9,}|\*{5,}|_{5,}|~{5,})|(?<!`)(`{1,8})(?!`)(.{1,4000}?)(?<!`)\1(?!`)|\[\[([^\][\n]{1,200})\]\]|!?\[([^\][\n]*)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)?)\)|(\*\*|__)(?=\S)(.{1,4000}?)(?<=\S)\6|~~(?=\S)(.{1,4000}?)(?<=\S)~~|(\*|_)(?=\S)(.{1,4000}?)(?<=\S)\9(?![\w*])|(https?:\/\/[^\s<>()"']+[^\s<>()"'.,;:!?])/;
/** A list entry or a heading inside a note: its indent, its mark, and the words after it. */
const LINE = /^( *)(?:([-*+]|\d+[.)])|(#{1,6})) +(?=\S)/;
export const hasMarkup = (text: string) => INLINE.test(text) || text.split("\n").some((l) => LINE.test(l));
type Open = ((title: string) => void) | undefined;

/** `at` is where this text starts in the source, so a click in the reading view lands on the same letter. */
export const Inline = memo(function Inline({ text, at = 0, open }: { text: string; at?: number; open?: Open }): ReactNode {
  const out: ReactNode[] = [];
  let rest = text, from = at;
  for (let guard = 0; rest && guard < 2000; guard++) {
    const m = INLINE.exec(rest);
    // An underscore inside a word (snake_case) is a letter, not emphasis.
    const word = m && (m[9] === "_" || m[6] === "__") && /\w$/.test(rest.slice(0, m.index));
    if (!m || word) {
      const cut = m ? m.index + 1 : rest.length;
      out.push(<span key={from} data-at={from}>{rest.slice(0, cut)}</span>);
      rest = rest.slice(cut);
      from += cut;
      continue;
    }
    if (m.index) out.push(<span key={from} data-at={from}>{rest.slice(0, m.index)}</span>);
    const p = from + m.index, key = "m" + p;
    if (m[2] !== undefined) out.push(<code key={key} data-at={p + m[1]!.length}>{m[2]}</code>);
    else if (m[3] !== undefined) {
      const title = m[3];
      out.push(open ? <button key={key} type="button" className="cw-ref" data-at={p + 2} onClick={() => open(title)}>{title}</button> : <span key={key} className="cw-ref" data-at={p + 2}>{title}</span>);
    } else if (m[5] !== undefined) {
      const mark = m[0].startsWith("!") ? 2 : 1, words = m[4] || m[5];
      // With no label the address itself is shown, and it starts later in the source.
      const lead = m[4] ? mark : mark + 2;
      out.push(webUrl(m[5]) ? <a key={key} href={m[5]} target="_blank" rel="noopener noreferrer"><Inline text={words} at={p + lead} /></a> : <span key={key} title={m[5]}><Inline text={words} at={p + lead} open={open} /></span>);
    } else if (m[7] !== undefined) out.push(<strong key={key}><Inline text={m[7]} at={p + 2} open={open} /></strong>);
    else if (m[8] !== undefined) out.push(<s key={key}><Inline text={m[8]} at={p + 2} open={open} /></s>);
    else if (m[10] !== undefined) out.push(<em key={key}><Inline text={m[10]} at={p + 1} open={open} /></em>);
    else if (m[11] !== undefined) out.push(<a key={key} data-at={p} href={m[11]} target="_blank" rel="noopener noreferrer">{m[11]}</a>);
    else out.push(<span key={key} data-at={p}>{m[0]}</span>);
    rest = rest.slice(m.index + m[0].length);
    from = p + m[0].length;
  }
  // Past the limit the words are still shown, only without their formatting.
  if (rest) out.push(<span key={from} data-at={from}>{rest}</span>);
  return <>{out}</>;
});

/** A note as it reads: list entries and headings by line, everything else as it was typed. */
export function Lines({ text, open }: { text: string; open?: Open }): ReactNode {
  const lines = text.split("\n");
  if (!lines.some((l) => LINE.test(l))) return <Inline text={text} open={open} />;
  let at = 0;
  return lines.map((line) => {
    const from = at, m = LINE.exec(line), last = from + line.length === text.length;
    at += line.length + 1;
    if (!m) return <Fragment key={from}><Inline text={line} at={from} open={open} />{last ? null : "\n"}</Fragment>;
    const words = <Inline text={line.slice(m[0].length)} at={from + m[0].length} open={open} />;
    return m[3] ? <strong key={from} className="cw-row-text">{words}</strong>
      : <span key={from} className="cw-row-text cw-row-entry" style={{ marginInlineStart: `${m[1]!.length * 0.55}em` }}><span aria-hidden="true" data-at={from + m[1]!.length}>{/\d/.test(m[2]!) ? m[2] : "•"}</span><span>{words}</span></span>;
  });
}

/** The source offset under a point in the reading view. */
export function offsetAt(root: Element, x: number, y: number): number | undefined {
  const d = document as unknown as { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null };
  const range = d.caretPositionFromPoint ? undefined : (document as { caretRangeFromPoint?: (x: number, y: number) => Range | null }).caretRangeFromPoint?.(x, y);
  const hit = d.caretPositionFromPoint?.(x, y);
  const node = hit?.offsetNode ?? range?.startContainer, offset = hit?.offset ?? range?.startOffset ?? 0;
  const holder = (node?.nodeType === 3 ? node.parentElement : (node as Element | undefined))?.closest?.("[data-at]");
  return holder && root.contains(holder) ? Number(holder.getAttribute("data-at")) + offset : undefined;
}

export function Grid({ text, open }: { text: string; open?: Open }) {
  const [head, ...rows] = cells(text);
  return (
    <div className="cw-grid">
      <table>
        <thead><tr>{head!.map((c, k) => <th key={k} scope="col"><Inline text={c} open={open} /></th>)}</tr></thead>
        <tbody>{rows.map((r, n) => <tr key={n}>{r.map((c, k) => <td key={k}><Inline text={c} open={open} /></td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

/** A whole document, read only: the reading view of a Markdown file. */
export function Reading({ blocks, open, code }: { blocks: readonly Block[]; open?: Open; code?: (b: Block) => ReactNode }) {
  let ordinal: number[] = [];
  return (
    <div className="cw-reading">
      {blocks.map((b, n) => {
        const depth = b.depth ?? 0, list = b.kind === "List" || b.kind === "Checklist";
        if (!list) ordinal = [];
        else { ordinal = ordinal.slice(0, depth + 1); ordinal[depth] = b.ordered ? (ordinal[depth] ?? 0) + 1 : 0; }
        const H = ("h" + Math.min(6, (b.level ?? 1))) as "h1";
        const words = <Inline text={b.text} open={open} />;
        return (
          <Fragment key={n}>
            {b.kind === "Heading" ? <H data-block={n}>{words}</H>
              : b.kind === "Divider" ? <hr data-block={n} />
              : b.kind === "Quote" ? <blockquote data-block={n}>{words}</blockquote>
              : b.kind === "Code" ? (code?.(b) ?? <pre data-block={n} data-lang={b.lang} tabIndex={0} role="group" aria-label={b.lang ? `Code, ${b.lang}` : "Code"}><code data-at={0}>{b.text}</code></pre>)
              : b.kind === "Table" ? <div data-block={n}><Grid text={b.text} open={open} /></div>
              : list ? (
                <div className="cw-entry" data-block={n} style={{ marginInlineStart: depth * 22 }}>
                  <span className="cw-mark" aria-hidden="true">{b.kind === "Checklist" ? (b.checked ? "☑" : "☐") : b.ordered ? ordinal[depth] + "." : "•"}</span>
                  <span>{words}</span>
                </div>
              ) : b.kind === "Paragraph" ? <p data-block={n}>{words}</p>
              : <p data-block={n} className="cw-other"><small>{b.kind}</small> {b.text}</p>}
          </Fragment>
        );
      })}
    </div>
  );
}
