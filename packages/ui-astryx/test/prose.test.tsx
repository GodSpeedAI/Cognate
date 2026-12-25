/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { hasMarkup, Lines } from "../src/prose.tsx";

test("a note reads as lists and headings, and every word knows its place in the source", () => {
  const text = "## Plan\nFirst, then:\n- one **bold** word\n  2. two\nx - y is no list";
  const html = renderToStaticMarkup(<Lines text={text} />);
  expect(html).not.toContain("##");
  expect(html.match(/cw-row-entry/g)).toHaveLength(2);
  expect(html).toContain("x - y is no list");
  for (const [, at, words] of html.matchAll(/data-at="(\d+)">([^<•]+)</g)) expect(text.slice(Number(at)).startsWith(words!)).toBe(true);
  expect(hasMarkup("- one")).toBe(true);
  expect(hasMarkup("a-b, 5 - 3")).toBe(false);
});
