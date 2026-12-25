// Find in a Markdown source the words someone selected on the page made from it, so an excerpt always
// keeps the file's own text and position, never a copy of how it happened to look.
// Nothing is searched or counted: each end of the selection is followed back through the renderer's own
// `data-at` marks and the same parse it used. An end that cannot be followed gives no range at all.
import { cells, fromMarkdown, type Block } from "./markdown.ts";

type Point = { node: Text; at: number };
type Selected = Pick<Range, "startContainer" | "startOffset" | "endContainer" | "endOffset">;

/** The first and last selected characters. A selection may start or end between elements, not in a word. */
function ends(page: Node, range: Selected): [Point, Point] | undefined {
  let inside = false, first: Point | undefined, last: Point | undefined;
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const t = node as Text;
      let from = 0, to = t.data.length;
      if (t === range.startContainer) { inside = true; from = range.startOffset; }
      const on = inside;
      if (t === range.endContainer) { to = range.endOffset; inside = false; }
      // Bullets and boxes are drawn by the page; they are not words of the file.
      if (!on || t.parentElement?.closest("[aria-hidden]")) return;
      const s = t.data.slice(from, to);
      if (!s.trim()) return;
      first ??= { node: t, at: from + s.length - s.trimStart().length };
      last = { node: t, at: from + s.trimEnd().length - 1 };
      return;
    }
    const kids = node.childNodes;
    for (let i = 0; i <= kids.length; i++) {
      if (node === range.startContainer && i === range.startOffset) inside = true;
      if (node === range.endContainer && i === range.endOffset) inside = false;
      if (i < kids.length) walk(kids[i]!);
    }
  };
  walk(page);
  return first && last ? [first, last] : undefined;
}

const textsOf = (node: Node): Text[] => (node.nodeType === 3 ? [node as Text] : [...node.childNodes].flatMap(textsOf));

/** The source line each block starts on, asked of the parser itself so the two cannot disagree. */
function startOf(lines: readonly string[], n: number): number | undefined {
  const regions: [number, number][] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]!.startsWith("<!-- cognate:block ")) continue;
    const end = lines.indexOf("<!-- /cognate:block -->", i + 1);
    if (end >= 0) { regions.push([i, end]); i = end; }
  }
  const stops = lines.map((_, i) => i).filter((i) => !regions.some(([a, b]) => i > a && i < b));
  let lo = 0, hi = stops.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (fromMarkdown(lines.slice(0, stops[mid]! + 1).join("\n"), () => "").blocks.length > n) hi = mid; else lo = mid + 1;
  }
  const at = stops[lo];
  // A block carried in a comment is drawn from the comment, not from lines that can be pointed at.
  return at === undefined || regions.some(([a, b]) => at >= a && at <= b) ? undefined : at;
}

/** Where character `at` of `text` sits in the source line that shows it. */
function column(line: string, text: string, at: number): number | undefined {
  const bare = text.trimEnd();
  if (line.endsWith(text)) return line.length - text.length + at;
  if (line.trimEnd().endsWith(bare)) return line.trimEnd().length - bare.length + at;
  // A prose line may carry a backslash that keeps it prose; the page does not show it.
  const guard = /^(\s*(?:\d+)?)\\/.exec(line)?.[1]?.length;
  if (guard === undefined) return;
  const found = column(line.slice(0, guard) + line.slice(guard + 1), text, at);
  return found === undefined || found < guard ? found : found + 1;
}

/** The same cell splitting as the parser's, keeping where each character came from. */
function cellColumns(line: string): { text: string; at: number[] }[] {
  const lead = line.length - line.trimStart().length, body = line.trim().replace(/^\|/, ""), shift = lead + line.trim().length - body.length;
  const out: { text: string; at: number[] }[] = [];
  let chars: [string, number][] = [];
  const close = () => {
    while (chars.length && !chars[0]![0].trim()) chars.shift();
    while (chars.length && !chars.at(-1)![0].trim()) chars.pop();
    out.push({ text: chars.map((c) => c[0]).join(""), at: chars.map((c) => c[1]) });
    chars = [];
  };
  for (let n = 0; n < body.length; n++) {
    const c = body[n]!;
    if (c === "\\" && (body[n + 1] === "|" || body[n + 1] === "\\")) { n++; chars.push([body[n]!, shift + n]); }
    else if (c === "|") { close(); if (n === body.length - 1) return out; }
    else chars.push([c, shift + n]);
  }
  close();
  return out;
}

function locate(page: Node, lines: readonly string[], starts: readonly number[], blocks: readonly Block[], { node, at }: Point): number | undefined {
  const holder = node.parentElement?.closest("[data-at]"), shown = holder?.closest("[data-block]");
  if (!holder || !shown || !page.contains(shown)) return;
  const n = Number(shown.getAttribute("data-block")), block = blocks[n], start = block && startOf(lines, n);
  if (!block || start === undefined) return;
  let pos = Number(holder.getAttribute("data-at")) + at;
  for (const t of textsOf(holder)) { if (t === node) break; pos += t.data.length; }
  const char = node.data[at];
  if (block.kind === "Table") {
    const cell = holder.closest("th,td"), tr = cell?.parentElement;
    if (!cell || !tr) return;
    const r = tr.parentElement?.tagName === "THEAD" ? 0 : [...tr.parentElement!.children].indexOf(tr) + 1, c = [...tr.children].indexOf(cell);
    const line = start + (r ? r + 1 : 0), found = cellColumns(lines[line] ?? "")[c];
    return found && found.text === cells(block.text)[r]?.[c] && found.text[pos] === char ? starts[line]! + found.at[pos]! : undefined;
  }
  if (block.text[pos] !== char) return;
  const before = block.text.slice(0, pos).split("\n"), k = before.length - 1, row = block.text.split("\n")[k]!;
  // Code starts on the line after its fence.
  const line = start + k + (block.kind === "Code" ? 1 : 0), col = column(lines[line] ?? "", row, before[k]!.length);
  return col !== undefined && lines[line]![col] === char ? starts[line]! + col : undefined;
}

const OPENER = /(?:`+|\*\*|__|~~|!?\[\[?|[*_])$/;
const CLOSER = /^(?:`+|\*\*|__|~~|\]\]|\]\([^()\s]*(?:\([^()\s]*\)[^()\s]*)?\)|[*_])/;
const marked = (el: Element) => (/^(STRONG|EM|S|A)$/.test(el.tagName) && el.getAttribute("href") !== el.textContent)
  || (el.tagName === "CODE" && el.parentElement?.tagName !== "PRE") || el.hasAttribute("title") || el.classList.contains("cw-ref");

/** Marks that open or close inside the selection are taken with it, so the excerpt still reads as written. */
function widen(page: Node, source: string, range: [number, number], first: Point, last: Point): [number, number] {
  let [start, end] = range;
  for (let el = last.node.parentElement; el && el !== page; el = el.parentElement) {
    const tail = textsOf(el).at(-1);
    if (marked(el) && !el.contains(first.node) && tail === last.node && last.at === tail.data.length - 1) end += CLOSER.exec(source.slice(end))?.[0].length ?? 0;
  }
  for (let el = first.node.parentElement; el && el !== page; el = el.parentElement) {
    if (marked(el) && !el.contains(last.node) && textsOf(el)[0] === first.node && first.at === 0) start -= OPENER.exec(source.slice(0, start))?.[0].length ?? 0;
  }
  return [start, end];
}

/** The part of `source` that shows as the selected part of `page`, or undefined when it cannot be told. */
export function rangeInSource(source: string, page: Node, range: Selected): [number, number] | undefined {
  const picked = ends(page, range);
  if (!picked) return;
  const parts = source.split(/(\r\n?|\n)/), lines: string[] = [], starts: number[] = [];
  for (let i = 0, at = 0; i < parts.length; i += 2) { lines.push(parts[i]!); starts.push(at); at += parts[i]!.length + (parts[i + 1]?.length ?? 0); }
  const { blocks } = fromMarkdown(source, () => "");
  const [first, last] = picked;
  const start = locate(page, lines, starts, blocks, first), end = locate(page, lines, starts, blocks, last);
  return start === undefined || end === undefined || end < start ? undefined : widen(page, source, [start, end + 1], first, last);
}
