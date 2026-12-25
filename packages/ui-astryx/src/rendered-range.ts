// Find in a Markdown source the words someone selected on the page made from it, so an excerpt always
// keeps the file's own text and position, never a copy of how it happened to look.
const word = /[\p{L}\p{N}]/u;
type Letters = { text: string; at: number[] };
/** The letters and digits a page shows, each with its place in the source. Link targets and block languages are not shown. */
function shown(source: string): Letters {
  const hidden = [...source.matchAll(/\]\([^)\n]*\)|^[ \t]*(?:```|~~~)[^\n]*$|<https?:[^>\s]*>/gm)].map((m) => [m.index!, m.index! + m[0].length] as const);
  const text: string[] = [], at: number[] = [];
  let h = 0;
  for (let i = 0; i < source.length; i++) {
    while (h < hidden.length && hidden[h]![1] <= i) h++;
    if (h < hidden.length && i >= hidden[h]![0]) continue;
    const c = source[i]!;
    if (word.test(c) || /[\uD800-\uDFFF]/.test(c)) { text.push(c); at.push(i); }
  }
  return { text: text.join(""), at };
}
const letters = (s: string) => [...s].filter((c) => word.test(c) || c.length > 1).join("");

/**
 * The part of `source` that shows as `selected`, or null when it cannot be told.
 * `before` is everything the page shows above the selection; it decides between repeated phrases.
 */
export function rangeInSource(source: string, selected: string, before = ""): [number, number] | null {
  const want = letters(selected);
  if (!want) return null;
  const page = shown(source), lead = letters(before);
  let nth = 0;
  for (let i = lead.indexOf(want); i >= 0 && i + want.length <= lead.length; i = lead.indexOf(want, i + 1)) nth++;
  let found = page.text.indexOf(want);
  while (nth-- > 0 && found >= 0) found = page.text.indexOf(want, found + 1);
  if (found < 0) return null;
  const start = page.at[found]!;
  let end = page.at[found + want.length - 1]! + 1;
  // A link is kept whole: half of one would not read as a link again.
  const part = source.slice(start, end), target = /^\]\([^)\n]*\)/.exec(source.slice(end))?.[0];
  if (target && part.lastIndexOf("[") > part.lastIndexOf("]")) end += target.length;
  // So is code or emphasis that opened inside the selection.
  const mark = /^(`+|\*+|_+|~~)/.exec(source.slice(end))?.[0];
  if (mark && source.slice(start, end).split(mark).length % 2 === 0) end += mark.length;
  // Keep the punctuation that was selected with the last word.
  for (const c of /[^\p{L}\p{N}]*$/u.exec(selected.trimEnd())?.[0] ?? "") { if (source[end] !== c) break; end++; }
  return [start, end];
}
