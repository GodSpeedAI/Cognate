import { expect, test } from "bun:test";
import { askBeforeSend } from "../src/ask.ts";

test("asking that aborts, or ends in an abort, sends nothing", async () => {
  const during = new AbortController();
  expect(await askBeforeSend({ signal: during.signal, beforeSend: async () => { during.abort(); } }, 1_000)).toBe("aborted");
  const pending = new AbortController();
  expect(await askBeforeSend({ signal: pending.signal, beforeSend: () => { pending.abort(); return new Promise(() => {}); } }, 1_000)).toBe("aborted");
  expect(await askBeforeSend({ beforeSend: async () => {} }, 1_000)).toBe("send");
  expect(await askBeforeSend({ beforeSend: () => new Promise(() => {}) }, 20)).toBe("timedOut");
  await expect(askBeforeSend({ beforeSend: async () => { throw new Error("no longer allowed"); } }, 1_000)).rejects.toThrow("no longer allowed");
});
