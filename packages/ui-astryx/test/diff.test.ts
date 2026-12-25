import { expect, test } from "bun:test";
import { changes, putBack } from "../src/diff.ts";

test("each change says where it is, and putting all of them back gives the saved text", () => {
  const word = ["a", "b", "c", "", "d"];
  let seed = 7; const next = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let i = 0; i < 400; i++) {
    const make = () => Array.from({ length: next(12) }, () => word[next(5)]!).join("\n");
    const saved = make(), now = make();
    let text = now;
    for (const c of changes(saved, now).reverse()) { expect(now.split("\n").slice(c.at, c.at + c.to.length)).toEqual(c.to); text = putBack(text, c); }
    expect(text).toBe(saved);
  }
  expect(changes("one\ntwo\nthree", "one\n2\nthree\nfour")).toEqual([{ was: 1, from: ["two"], at: 1, to: ["2"] }, { was: 3, from: [], at: 3, to: ["four"] }]);
});
test("two long unrelated texts are compared at once", () => {
  const a = Array.from({ length: 9000 }, (_, i) => "a" + i).join("\n"), b = Array.from({ length: 9000 }, (_, i) => "b" + i).join("\n"), t = performance.now();
  expect(changes(a, b)).toHaveLength(1);
  expect(performance.now() - t).toBeLessThan(500);
});
