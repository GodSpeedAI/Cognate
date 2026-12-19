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
