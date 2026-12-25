import { GlobalRegistrator } from "./setup-dom.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fromMarkdown } from "../src/markdown.ts";
import { Reading } from "../src/prose.tsx";
import { rangeInSource } from "../src/rendered-range.ts";

let registeredHere = false;
beforeAll(() => { if (!GlobalRegistrator.isRegistered) { GlobalRegistrator.register(); registeredHere = true; } });
afterAll(async () => { if (registeredHere) await GlobalRegistrator.unregister(); });

function read(source: string) {
  const page = document.createElement("div");
  page.innerHTML = renderToStaticMarkup(createElement(Reading, { blocks: fromMarkdown(source, () => "").blocks }));
  const chars: { node: Text; at: number }[] = [];
  const walk = (n: Node) => {
    if (n.nodeType !== 3) return void n.childNodes.forEach(walk);
    if (!n.parentElement!.closest("[aria-hidden]")) for (let at = 0; at < (n as Text).data.length; at++) chars.push({ node: n as Text, at });
  };
  walk(page);
  const text = chars.map((c) => c.node.data[c.at]).join("");
  const range = (i: number, j: number) => rangeInSource(source, page, { startContainer: chars[i]!.node, startOffset: chars[i]!.at, endContainer: chars[j - 1]!.node, endOffset: chars[j - 1]!.at + 1 });
  const cut = (words: string, nth = 0) => {
    let i = text.indexOf(words);
    while (nth-- > 0) i = text.indexOf(words, i + 1);
    const r = range(i, i + words.length);
    return r && source.slice(...r);
  };
  return { page, text, range, cut };
}
const src = "# Plan\n\nThe **ledger** balances, see [the log](https://x.y/ledger).\n\n- The ledger closes at noon.\n- Done.\n";

test("selected words come back as the file has them", () => {
  const { cut } = read(src);
  expect(cut("The ledger balances,")).toBe("The **ledger** balances,");
  expect(cut("see the log.")).toBe("see [the log](https://x.y/ledger).");
  expect(cut("closes at noon.")).toBe("closes at noon.");
});
test("code and emphasis stay closed", () => {
  const { cut } = read("Run `bun x` and **stop now**");
  expect(cut("Run bun x")).toBe("Run `bun x`");
  expect(cut("and stop now")).toBe("and **stop now**");
  expect(cut("x and")).toBe("x` and");
});
test("punctuation, overlapping repeats and fenced text are placed exactly", () => {
  expect(read("say (word) now").cut("(word)")).toBe("(word)");
  const banana = read("banana");
  expect(banana.range(3, 6)).toEqual([3, 6]);
  const source = "```\n[x](ledger)\n```\n\nledger\n\nledger\n", fenced = read(source);
  expect(fenced.cut("[x](ledger)")).toBe("[x](ledger)");
  const first = source.indexOf("\nledger\n") + 1, i = fenced.text.indexOf("ledger", 11);
  expect(fenced.range(i, i + 6)).toEqual([first, first + 6]);
});
test("a selection between elements, table cells, and a block that cannot be pointed at", () => {
  const source = "| a | b\\|c |\r\n| - | - |\r\n| d | **e** |\r\n\r\nlast\r\n";
  const table = read(source);
  expect(table.cut("b|c")).toBe("b\\|c");
  expect(table.cut("e")).toBe("e");
  const p = table.page.querySelector("p")!;
  const r = rangeInSource(source, table.page, { startContainer: p, startOffset: 0, endContainer: p, endOffset: 1 })!;
  expect(source.slice(...r)).toBe("last");
  const carried = '<!-- cognate:block {"id":"a","kind":"Paragraph","text":"same","shown":"0"} -->\nsame\n<!-- /cognate:block -->\n\nsame\n';
  const c = read(carried);
  expect(c.range(0, 4)).toBeUndefined();
});

test("seeded model: a mapped range is the true one, or none", () => {
  let seed = 7;
  const next = (n: number) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0, (seed >>> 8) % n);
  const word = () => ["ana", "banana", "ledger", "(x)", "a.b,", "the"][next(6)]!;
  let tried = 0, mapped = 0;
  for (let doc = 0; doc < 60; doc++) {
    let source = "";
    const at: number[] = []; // where each shown character sits
    const hide = (s: string) => { source += s; };
    const show = (s: string) => { for (let i = 0; i < s.length; i++) at.push(source.length + i); source += s; };
    const inline = () => {
      for (let n = 2 + next(5), k = 0; k < n; k++) {
        if (k) show(" ");
        const how = next(5), mark = ["", "**", "`", "*", "["][how]!;
        hide(mark); show(word()); hide(how === 4 ? "](https://a.b/ana)" : mark);
      }
    };
    for (let n = 1 + next(5), k = 0; k < n; k++) {
      const kind = next(6);
      if (kind === 0) { hide("## "); inline(); }
      else if (kind === 1) { hide("- "); inline(); }
      else if (kind === 2) { hide("> "); inline(); show("\n"); hide("> "); inline(); }
      else if (kind === 3) { hide("```js\n"); show(`[${word()}](ana)\n  ${word()} **ana**`); hide("\n```"); }
      else if (kind === 4) { show("1"); hide("\\"); show(". "); inline(); }
      else { inline(); show("\n"); inline(); }
      hide("\n\n");
    }
    const page = read(source);
    expect(page.text.length).toBe(at.length);
    for (let s = 0; s < 25; s++) {
      let i = next(at.length), j = i + 1 + next(Math.min(30, at.length - i));
      while (i < j && !page.text[i]!.trim()) i++;
      while (j > i && !page.text[j - 1]!.trim()) j--;
      if (i >= j) continue;
      tried++;
      const r = page.range(i, j);
      if (!r) continue;
      mapped++;
      expect(r[0]).toBeLessThanOrEqual(at[i]!);
      expect(r[1]).toBeGreaterThanOrEqual(at[j - 1]! + 1);
      // Anything taken beyond the selected characters is only a mark around them.
      expect(source.slice(r[0], at[i]!)).toMatch(/^[*`[]*$/);
      expect(source.slice(at[j - 1]! + 1, r[1])).toMatch(/^(?:[*`]|\]\([^)]*\))*$/);
    }
  }
  expect(tried).toBeGreaterThan(1000);
  expect(mapped).toBe(tried);
});
