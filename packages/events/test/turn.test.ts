import { expect, test } from "bun:test";
import { takeTurn } from "../src/index.ts";

test("a loop that takes turns lets a timer fire, and pays for a turn only now and then", async () => {
  let fired = false;
  setTimeout(() => (fired = true), 5);
  let turns = 0;
  let steps = 0;
  while (!fired) {
    steps++;
    const turn = takeTurn();
    if (turn) turns++;
    await turn;
  }
  expect(steps).toBeGreaterThan(turns);
});

test("what waits for the process in the same turn still runs when the caller then waits with rejects", async () => {
  const until = performance.now() + 30;
  while (performance.now() < until);
  const turn = takeTurn();
  // As the PostgreSQL driver does to send a query.
  const sent = new Promise<void>((resolve) => setImmediate(resolve));
  await turn;
  await expect(sent.then(() => Promise.reject(new Error("answered")))).rejects.toThrow("answered");
}, 2000);
