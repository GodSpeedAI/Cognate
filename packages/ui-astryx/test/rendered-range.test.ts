import { expect, test } from "bun:test";
import { rangeInSource } from "../src/rendered-range.ts";
const src = "# Plan\n\nThe **ledger** balances, see [the log](https://x.y/ledger).\n\n- The ledger closes at noon.\n- Done.\n";
const cut = (sel: string, before = "") => { const r = rangeInSource(src, sel, before); return r && src.slice(...r); };
test("selected words come back as the file has them", () => {
  expect(cut("The ledger balances,")).toBe("The **ledger** balances,");
  expect(cut("see the log.")).toBe("see [the log](https://x.y/ledger).");
  expect(cut("closes at noon.")).toBe("closes at noon.");
});
test("what the page shows above decides between repeats, and a hidden link target is never matched", () => {
  const first = rangeInSource(src, "ledger", "Plan The ")!, second = rangeInSource(src, "ledger", "Plan The ledger balances, see the log. The ")!;
  expect(src.slice(0, first[0])).toBe("# Plan\n\nThe **");
  expect(src.slice(0, second[0]).endsWith("- The ")).toBe(true);
});
test("code and emphasis stay closed", () => {
  const line = "Run `bun x` and **stop now**";
  expect(line.slice(...rangeInSource(line, "Run bun x")!)).toBe("Run `bun x`");
  expect(line.slice(...rangeInSource(line, "and stop now")!)).toBe("and **stop now**");
});
test("words that are not in the file give nothing", () => { expect(cut("profit")).toBeNull(); expect(cut(" … ")).toBeNull(); });
