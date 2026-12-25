/** Changed stretches of lines between the saved text and the text being written. `at` and `to` are line indexes; `from` is what was there. */
export type Change = { was: number; from: string[]; at: number; to: string[] };

const LIMIT = 4_000_000;
export function changes(saved: string, now: string): Change[] {
  if (saved === now) return [];
  const a = saved.split("\n"), b = now.split("\n");
  let head = 0, tail = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.slice(head, a.length - tail), y = b.slice(head, b.length - tail);
  // Two long, unrelated texts would need a table of millions of cells; they are one change instead.
  if (x.length * y.length > LIMIT) return [{ was: head, from: x, at: head, to: y }];
  const w = y.length + 1, t = new Uint32Array((x.length + 1) * w);
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) t[i * w + j] = x[i] === y[j] ? t[(i + 1) * w + j + 1]! + 1 : Math.max(t[(i + 1) * w + j]!, t[i * w + j + 1]!);
  const out: Change[] = [];
  let i = 0, j = 0, open: Change | undefined;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) { open = undefined; i++; j++; continue; }
    if (!open) out.push((open = { was: head + i, from: [], at: head + j, to: [] }));
    if (j >= y.length || (i < x.length && t[(i + 1) * w + j]! >= t[i * w + j + 1]!)) open.from.push(x[i++]!); else open.to.push(y[j++]!);
  }
  return out;
}

/** The text with one change put back as it was saved. */
export function putBack(now: string, c: Change): string {
  const lines = now.split("\n");
  lines.splice(c.at, c.to.length, ...c.from);
  return lines.join("\n");
}
