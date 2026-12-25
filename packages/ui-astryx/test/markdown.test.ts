import { expect, test } from "bun:test";
import { cells, flowMarkdown, fromCells, fromMarkdown, toMarkdown } from "../src/markdown.ts";
import { decode, emptyBook, type Item, type Kind } from "../src/composition.ts";

let n = 0;
const item = (kind: Kind, text: string, rest: Partial<Item> = {}): Item => ({ id: "i" + n++, kind, text, x: 0, y: 0, w: 200, h: 100, ...rest });
const bare = (blocks: readonly object[]) => blocks.map((b) => { const { id, x, y, w, h, ...rest } = b as Item; return rest; });

test("ordinary writing converts both ways without loss and reads as normal Markdown", () => {
  const doc = [
    item("Heading", "Why the gate refused"),
    item("Heading", "Background", { level: 2 }),
    item("Paragraph", "The **server** checks `actor` first.\nIt then checks the [policy](https://example.org/a)."),
    item("List", "one"),
    item("List", "nested", { depth: 1 }),
    item("List", "two"),
    item("List", "first", { ordered: true }),
    item("List", "second", { ordered: true }),
    item("Checklist", "done", { checked: true }),
    item("Checklist", "open"),
    item("Quote", "A quoted line\nand another"),
    item("Code", "const a = 1;\n\n```\nnot the end\n```", { lang: "ts" }),
    item("Divider", ""),
    item("Table", fromCells([["Name", "Rule"], ["a|b", "x, y"], ["", "\\"]])),
  ];
  const md = toMarkdown(doc);
  expect(md).not.toContain("cognate:block");
  expect(md).toContain("1. first\n2. second");
  const back = fromMarkdown(md);
  expect(bare(back.blocks)).toEqual(bare(doc));
  expect(toMarkdown(back.blocks as Item[])).toBe(md);
});

test("prose that looks like Markdown syntax stays prose", () => {
  for (const text of ["# not a heading", "- not a list", "1. not a list", "> not a quote", "---", "```", "| not a table", "<!-- cognate:block {} -->", "a\n- b\n# c"]) {
    const back = fromMarkdown(toMarkdown([item("Paragraph", text)]));
    expect(bare(back.blocks)).toEqual([{ kind: "Paragraph", text }]);
  }
});

test("an excerpt keeps its identity, anchor, revision and web source; other editors see a quotation", () => {
  const excerpt = item("Highlight", "a -- b --> c", {
    highlight: { name: "Spec", start: 0, end: 12, body: "a -- b --> c", revision: "sha256:" + "a".repeat(64) },
    web: { url: "https://example.org/spec", title: "The [spec]", captured: "2026-12-24T00:00:00.000Z", before: "x" },
    role: "observation",
  });
  const md = toMarkdown([excerpt]);
  expect(md).toContain("> a -- b --> c");
  expect(md).toContain("> Source: [The spec](https://example.org/spec)");
  const { blocks, edited } = fromMarkdown(md);
  const { x, y, w, h, ...expected } = excerpt;
  expect(blocks).toEqual([expected]);
  expect(edited).toEqual([]);
});

test("a change made to the readable part in another editor is kept beside the original, not dropped", () => {
  const model = item("Model", 'Entity "Lab"');
  const md = toMarkdown([model]).replace('Entity "Lab"\n', 'Entity "Office"\n');
  const { blocks, edited } = fromMarkdown(md);
  expect(edited).toEqual([model.id]);
  expect(blocks.map((b) => b.text)).toEqual(['Entity "Lab"', 'Entity "Office"']);
});

test("quoted cells survive commas, quotes and line breaks", () => {
  const rows = [["a,b", 'say "hi"'], ["line\nbreak", ""]];
  expect(cells(fromCells(rows))).toEqual(rows);
});

test("generated documents round-trip, and a second pass changes nothing", () => {
  let seed = 7;
  const next = (max: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % max;
  const bits = ["word", "# x", "- y", "> z", "**b**", "`c`", "|", "\\", "1. q", "--", "-->", "日本", "  ", "\n", "```", "[ ]", "_", "*", "<b>"];
  const kinds: Kind[] = ["Paragraph", "Heading", "List", "Checklist", "Code", "Quote", "Divider", "Table", "Note", "Section", "Link", "Model"];
  for (let run = 0; run < 1500; run++) {
    const doc = Array.from({ length: 1 + next(6) }, () => {
      const kind = kinds[next(kinds.length)]!;
      const text = Array.from({ length: next(6) }, () => bits[next(bits.length)]!).join(" ");
      return item(kind, kind === "Divider" ? "" : text, kind === "List" && next(2) ? { ordered: true } : {});
    }).filter((i) => i.text || i.kind !== "Paragraph");
    const md = toMarkdown(doc), back = fromMarkdown(md);
    expect({ md, blocks: bare(back.blocks) }).toEqual({ md, blocks: bare(doc) });
    expect(back.edited).toEqual([]);
    expect(toMarkdown(back.blocks as Item[])).toBe(md);
  }
});

test("web sources, roles and relations are validated; only web addresses are kept", () => {
  const web = { url: "https://example.org", title: "t", captured: "2026-12-24T00:00:00.000Z" };
  const book = (i: Partial<Item>) => JSON.stringify({ ...emptyBook(), items: [{ ...item("Note", "x"), ...i }] });
  expect(decode(book({ web, role: "claim" })).items[0]!.web).toEqual(web);
  expect(() => decode(book({ web: { ...web, url: "javascript:alert(1)" } }))).toThrow();
  expect(() => decode(book({ web: { ...web, captured: "yesterday-ish" } }))).toThrow();
  expect(() => decode(book({ role: "truth" as never }))).toThrow();
  expect(flowMarkdown(emptyBook())).toBe("");
});

test("any book reads back the same, however awkward its text", () => {
  let seed = 41;
  // High bits: the low ones of this generator repeat too quickly to mix choices well.
  const next = (max: number) => Math.floor(((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296) * max);
  const pick = <T,>(all: readonly T[]) => all[next(all.length)]!;
  const bits = [
    "word", "\\", "\\\\", "\\*literal*", "\\# x", "[x] ", "[ ] ", "- ", "# ", "> ", "1. ", "```", "````", "~~~", "|", "---", "--", "-->", " ", "\t", "\n", "\n\n", "\r\n", "\u2028",
    "<!-- /cognate:block -->", "\n<!-- /cognate:block -->\n", "\n\\<!-- /cognate:block -->\n", '<!-- cognate:block {"id":"z","kind":"Note","text":""} -->', "日本", "é", "🙂", "*", "_", "`",
  ];
  const kinds: Kind[] = ["Paragraph", "Heading", "List", "Checklist", "Code", "Quote", "Divider", "Table", "Note", "Section", "Link", "Model", "Highlight"];
  const words = () => Array.from({ length: next(7) }, () => pick(bits)).join(pick(["", " "]));
  const make = (): Item => {
    const kind = pick(kinds), list = kind === "List" || kind === "Checklist";
    const text = kind === "Divider" ? "" : kind === "Table" && next(2) ? fromCells([[words(), words()], [words(), words()]]) : words();
    return item(kind, text, {
      ...(list && next(2) ? { depth: 1 + next(3) } : {}),
      ...(kind === "Checklist" && next(2) ? { checked: true } : {}),
      ...(kind === "List" && next(2) ? { ordered: true } : {}),
      ...(kind === "Heading" && next(2) ? { level: 1 + next(3) } : {}),
      ...(kind === "Code" && next(2) ? { lang: pick(["ts", "sea", "csv"]) } : {}),
      ...(kind === "Highlight" ? { highlight: { name: "f", start: 0, end: text.length, body: text } } : {}),
    });
  };
  for (let run = 0; run < 3000; run++) {
    const all = Array.from({ length: 1 + next(6) }, make);
    const referred = new Set<string>();
    for (const i of all) if (next(5) === 0) referred.add(i.id);
    for (const i of all) if (i.kind === "Model" && next(2)) { const other = pick(all); i.basis = [other.id]; referred.add(other.id); }
    const doc = all.filter((i) => i.text || i.kind !== "Paragraph" || referred.has(i.id));
    const said = (blocks: readonly object[]) => (blocks as Item[]).map(({ id, x, y, w, h, level, ...rest }) => ({ ...rest, ...(level && level !== 1 ? { level } : {}), ...(referred.has(id) ? { id } : {}) }));
    const md = toMarkdown(doc, referred);
    // An editor may rewrite line endings, so none that matter may be left in the file.
    const back = fromMarkdown(md);
    const got = back.blocks.map((b, n) => ({ ...b, id: referred.has(doc[n]?.id ?? "") ? b.id : "" }));
    expect({ md, blocks: said(got), edited: back.edited }).toEqual({ md, blocks: said(doc), edited: [] });
    expect(toMarkdown(back.blocks as Item[], referred)).toBe(md);
  }
});

test("a book's references keep ids, and ordinary paragraphs stay clean", () => {
  const source = item("Paragraph", "Claims cost money."), other = item("Paragraph", "Just prose.");
  const model = item("Model", 'Entity "Claim"', { basis: [source.id] });
  const md = flowMarkdown({ ...emptyBook(), items: [source, other, model], order: [source.id, other.id, model.id] });
  expect(md).toContain("\n\nJust prose.\n\n");
  expect(fromMarkdown(md).blocks[0]!.id).toBe(source.id);
});

test("hand-written Markdown with a closing marker or an indented first item reads as before", () => {
  expect(bare(fromMarkdown("    - indented\n").blocks)).toEqual([{ kind: "List", text: "indented" }]);
  expect(bare(fromMarkdown("```\n<!-- /cognate:block -->\n```\n").blocks)).toEqual([{ kind: "Code", text: "<!-- /cognate:block -->" }]);
});
