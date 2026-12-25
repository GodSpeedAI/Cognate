// Flow <-> Markdown. A block's text already is Markdown, so prose, headings, lists, code, quotes and
// tables convert both ways without loss. Blocks Markdown cannot express (excerpts, images, models,
// references) are written as readable Markdown inside a pair of comments that carry the whole block,
// so other editors show something useful and reading the file back restores identity and provenance.
// A block is written plain only when the reader gives the same block back; anything else is wrapped.
import { type Book, type Item, type Kind } from "./composition.ts";

const OPEN = "<!-- cognate:block ";
const CLOSE = "<!-- /cognate:block -->";
/** The closing comment can occur inside a block, so body lines like it carry one more backslash. */
const CLOSING = /^\\*<!-- \/cognate:block -->$/;
const hide = (body: string) => body.split("\n").map((l) => (CLOSING.test(l) ? "\\" + l : l)).join("\n");
const show = (body: string) => body.split("\n").map((l) => (l.startsWith("\\") && CLOSING.test(l) ? l.slice(1) : l)).join("\n");
/** Block fields that belong to the material. Board geometry stays in the composition. */
const FIELDS = [
  "id", "kind", "text", "highlight", "web", "role", "resource", "origin", "image", "basis", "level",
  "ordered", "lang", "checked", "collapsed", "depth", "tone",
] as const;
export type Block = Pick<Item, "id" | "kind" | "text"> & Partial<Item>;

const plain = new Set<Kind>(["Paragraph", "Heading", "List", "Checklist", "Code", "Quote", "Divider", "Table"]);

/** Comma-separated rows with standard quoting: a cell may hold commas, quotes and line breaks. */
export function cells(text: string): string[][] {
  const rows: string[][] = [[""]];
  let quoted = false;
  for (let n = 0; n < text.length; n++) {
    const c = text[n]!;
    const row = rows.at(-1)!;
    if (quoted) {
      if (c === '"' && text[n + 1] === '"') { row[row.length - 1] += '"'; n++; }
      else if (c === '"') quoted = false;
      else row[row.length - 1] += c;
    } else if (c === '"' && row.at(-1) === "") quoted = true;
    else if (c === ",") row.push("");
    else if (c === "\n") rows.push([""]);
    else row[row.length - 1] += c;
  }
  return rows;
}
export const fromCells = (rows: readonly (readonly string[])[]) =>
  rows.map((r) => r.map((c) => (/[",\n]/.test(c) ? '"' + c.replaceAll('"', '""') + '"' : c)).join(",")).join("\n");

const LEAD = /^(\s*)(#{1,6}\s|>|[-*+]\s|\d+[.)]\s|`{3,}|~{3,}|\||<!-- |(?:[-*_]\s*){3,}$)/;
/** Keep a prose line prose when the file is read back. Spacing the author typed stays as typed. */
const guard = (line: string) =>
  line.replace(LEAD, (all) => {
    const space = /^\s*/.exec(all)![0], mark = all.slice(space.length);
    return space + (/^\d/.test(mark) ? mark.replace(/([.)])/, "\\$1") : "\\" + mark);
  });
const unguard = (line: string) => line.replace(/^(\s*)\\(?=[#>*+\-`~|<_])/, "$1").replace(/^(\s*\d+)\\([.)]\s)/, "$1$2");

function readable(i: Item): string {
  const said = i.text.trim();
  if (i.kind === "Highlight" || (i.web && i.kind !== "Image")) {
    const from = i.web ? `[${i.web.title.replace(/[[\]]/g, "") || i.web.url}](${i.web.url})` : (i.highlight?.path ?? i.highlight?.name ?? "");
    return said.split("\n").map((l) => "> " + l).join("\n") + (from ? "\n>\n> Source: " + from : "");
  }
  if (i.kind === "Model") return "```sea\n" + i.text + "\n```";
  if (i.kind === "Code") return fence(i);
  if (i.kind === "Image") return `*Image: ${said || "untitled"}*`;
  if (i.kind === "Table" || i.kind === "Chart") return "```csv\n" + i.text + "\n```";
  if (i.kind === "Heading" || i.kind === "Section") return "#".repeat(i.level ?? 2) + " " + (said || "Untitled");
  if (i.kind === "File") return `*Reference: ${said}*`;
  if (i.kind === "Divider") return "---";
  return said ? said.split("\n").map(guard).join("\n") : "*Empty*";
}
function fence(i: Item) {
  const longest = Math.max(2, ...[...i.text.matchAll(/`+/g)].map((m) => m[0].length));
  const marks = "`".repeat(longest + 1);
  return marks + (i.lang ?? "") + "\n" + i.text + "\n" + marks;
}
function wrap(i: Item): string {
  const data = Object.fromEntries(FIELDS.filter((f) => i[f] !== undefined).map((f) => [f, i[f]]));
  const body = hide(readable(i).replace(/\r\n?/g, "\n"));
  // "--" cannot appear inside a comment; its JSON escape can, and reads back the same.
  const json = JSON.stringify({ ...data, shown: digest(body) }).replaceAll("--", "\\u002d\\u002d");
  return OPEN + json + " -->\n" + body + "\n" + CLOSE;
}
function bare(i: Item, position: number): string {
  switch (i.kind) {
    case "Heading": return "#".repeat(i.level ?? 1) + " " + i.text;
    case "List": return "    ".repeat(i.depth ?? 0) + (i.ordered ? position + ". " : "- ") + i.text;
    case "Checklist": return "    ".repeat(i.depth ?? 0) + (i.checked ? "- [x] " : "- [ ] ") + i.text;
    case "Quote": return i.text.split("\n").map((l) => "> " + l).join("\n");
    case "Divider": return "---";
    case "Code": return fence(i);
    case "Table": {
      const [head, ...rows] = cells(i.text);
      const line = (r: string[]) => "| " + r.map((c) => c.replaceAll("\\", "\\\\").replaceAll("|", "\\|")).join(" | ") + " |";
      return [line(head!), "| " + head!.map(() => "---").join(" | ") + " |", ...rows.map(line)].join("\n");
    }
    default: return i.text.split("\n").map(guard).join("\n");
  }
}
/** What a block says, apart from its id and depth. Unset and default values are the same thing. */
const said = (b: Block) =>
  JSON.stringify(FIELDS.map((f) => {
    // A folded heading is how the page is being looked at, not something to carry in the file.
    if (f === "id" || f === "depth" || (f === "collapsed" && b.kind === "Heading")) return null;
    if (f === "text") return b.text;
    return (f === "level" && b.level === 1) || !b[f] ? null : b[f];
  }));
/** Ask the reader itself, so the writer cannot drift from what it can recover. Depth is judged by the caller. */
function readsBack(i: Item): boolean {
  if (!plain.has(i.kind)) return false;
  const back = fromMarkdown(bare({ ...i, depth: 0 }, 1), () => "").blocks;
  return back.length === 1 && said(back[0]!) === said(i);
}
const isList = (i: Block) => i.kind === "List" || i.kind === "Checklist";
/** Small and stable: it only answers "did someone change the readable part in another editor?" */
function digest(text: string) {
  let h = 0x811c9dc5;
  for (let n = 0; n < text.length; n++) h = Math.imul(h ^ text.charCodeAt(n), 0x01000193) >>> 0;
  return h.toString(16);
}

/** `referred` names blocks something outside `items` points at; they keep their ids. */
export function toMarkdown(items: readonly Item[], referred: Iterable<string> = []): string {
  const kept = new Set([...referred, ...items.flatMap((i) => i.basis ?? [])]);
  let out = "", before: Item | undefined, tidy = false;
  // How deep the reader can place the next plain entry: one below the entry above it.
  let reach = 0;
  const count: number[] = [];
  for (const i of items) {
    if (!i.text && i.kind === "Paragraph" && !i.role && !i.origin && !i.web && !kept.has(i.id)) continue; // an empty line is not material
    const list = isList(i), depth = i.depth ?? 0;
    if (!list) count.length = 0;
    else { count.length = Math.min(count.length, depth + 1); count[depth] = i.kind === "List" && i.ordered ? (count[depth] ?? 0) + 1 : 0; }
    const simple = !kept.has(i.id) && (list ? depth <= reach : !depth) && readsBack(i);
    const tight = list && before && isList(before) && simple && tidy;
    out += (before ? (tight ? "\n" : "\n\n") : "") + (simple ? bare(i, count[depth] ?? 1) : wrap(i));
    reach = list ? depth + 1 : 0;
    before = i;
    tidy = simple;
  }
  return out ? out + "\n" : "";
}
export const flowMarkdown = (b: Book) => {
  const all = new Map(b.items.map((i) => [i.id, i]));
  const referred = [...b.items.flatMap((i) => i.basis ?? []), ...b.links.flatMap((l) => [l.from, l.to])];
  return toMarkdown(b.order.map((id) => all.get(id)!).filter(Boolean), referred);
};

/**
 * Read Markdown as blocks. Anything without a block of its own stays as text exactly as written.
 * `edited` lists blocks whose readable part was changed elsewhere: both versions are kept.
 */
export function fromMarkdown(source: string, id: () => string = () => crypto.randomUUID()): { blocks: Block[]; edited: string[] } {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [], edited: string[] = [];
  const add = (kind: Kind, text: string, rest: Partial<Item> = {}) => { blocks.push({ id: id(), kind, text, ...rest }); };
  for (let n = 0; n < lines.length; ) {
    const line = lines[n]!;
    if (!line.trim()) { n++; continue; }
    if (line.startsWith(OPEN) && line.endsWith(" -->")) {
      const end = lines.indexOf(CLOSE, n + 1);
      const data = end < 0 ? undefined : parse(line.slice(OPEN.length, -4));
      if (data) {
        const { shown, ...block } = data;
        const body = lines.slice(n + 1, end).join("\n");
        blocks.push(block);
        // Entries after a wrapped one nest against its depth.
        if (isList(block)) widths.set(blocks, Array.from({ length: Math.min(6, Math.max(0, Number(block.depth) || 0)) + 1 }, (_, k) => k * 4));
        if (shown !== digest(body)) {
          edited.push(block.id);
          for (const b of fromMarkdown(show(body), id).blocks) blocks.push(b);
        }
        n = end + 1;
        continue;
      }
    }
    const open = /^(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/.exec(line);
    if (open) {
      let end = n + 1;
      while (end < lines.length && !(lines[end]!.startsWith(open[1]!) && !lines[end]!.replaceAll(open[1]![0]!, "").trim())) end++;
      add("Code", lines.slice(n + 1, end).join("\n"), open[2] ? { lang: open[2].slice(0, 32) } : {});
      n = end + 1;
      continue;
    }
    const heading = /^(#{1,3})\s+(.*?)\s*$/.exec(line);
    if (heading?.[2]) { add("Heading", heading[2], heading[1]!.length === 1 ? {} : { level: heading[1]!.length }); n++; continue; }
    if (/^ {0,3}(?:-\s*){3,}$|^ {0,3}(?:\*\s*){3,}$|^ {0,3}(?:_\s*){3,}$/.test(line)) { add("Divider", ""); n++; continue; }
    const entry = /^(\s*)(?:[-*+]|(\d+)[.)])\s+(?:\[([ xX])\]\s+)?(.*?)\s*$/.exec(line);
    if (entry?.[4]) {
      const width = entry[1]!.replaceAll("\t", "    ").length;
      const depth = nest(blocks, width);
      add(entry[3] === undefined ? "List" : "Checklist", entry[4], {
        ...(depth ? { depth } : {}),
        ...(entry[2] !== undefined && entry[3] === undefined ? { ordered: true } : {}),
        ...(entry[3] !== undefined && entry[3] !== " " ? { checked: true } : {}),
      });
      n++;
      continue;
    }
    if (line.startsWith(">")) {
      const from = n;
      while (n < lines.length && lines[n]!.startsWith(">")) n++;
      const text = lines.slice(from, n).map((l) => l.replace(/^> ?/, "")).join("\n");
      // One quotation per run of lines; an empty quoted line starts a new one.
      for (const part of text.split(/\n\s*\n/)) if (part.trim()) add("Quote", part.trim());
      continue;
    }
    if (line.startsWith("|") && /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[n + 1] ?? "")) {
      const from = n;
      while (n < lines.length && lines[n]!.startsWith("|")) n++;
      const rows = [lines[from]!, ...lines.slice(from + 2, n)].map(columns), width = rows[0]!.length;
      add("Table", fromCells(rows.map((r) => Array.from({ length: Math.max(width, r.length) }, (_, k) => r[k] ?? ""))));
      continue;
    }
    const from = n++;
    while (n < lines.length && lines[n]!.trim() && !lines[n]!.startsWith(OPEN) && !LEAD.test(lines[n]!)) n++;
    add("Paragraph", lines.slice(from, n).map((l, k) => unguard(k ? l : l.trimStart())).join("\n").trimEnd());
  }
  return { blocks, edited };
}
/** Indentation differs between editors: a deeper line nests one level below the entry above it. */
const widths = new WeakMap<Block[], number[]>();
function nest(blocks: Block[], width: number): number {
  const last = blocks.at(-1);
  const stack = last && isList(last) ? (widths.get(blocks) ?? []) : [];
  while (stack.length && stack.at(-1)! >= width) stack.pop();
  const depth = Math.min(6, stack.length);
  stack.push(width);
  widths.set(blocks, stack);
  return depth;
}
function columns(line: string): string[] {
  const out: string[] = [];
  let cell = "";
  const body = line.trim().replace(/^\|/, "");
  for (let n = 0; n < body.length; n++) {
    const c = body[n]!;
    if (c === "\\" && (body[n + 1] === "|" || body[n + 1] === "\\")) cell += body[++n]!;
    else if (c === "|") { out.push(cell.trim()); cell = ""; if (n === body.length - 1) return out; }
    else cell += c;
  }
  return [...out, cell.trim()];
}
/** The caller still validates blocks through `decode`; this only refuses what is plainly not one. */
function parse(json: string): (Block & { shown?: string }) | undefined {
  try {
    const v = JSON.parse(json);
    if (typeof v?.id !== "string" || typeof v.kind !== "string" || typeof v.text !== "string") return;
    return Object.fromEntries(Object.entries(v).filter(([k]) => k === "shown" || (FIELDS as readonly string[]).includes(k))) as Block;
  } catch {
    return;
  }
}
