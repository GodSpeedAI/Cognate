let lastTurn = performance.now();
let turn: Promise<void> | undefined;

/**
 * Lets the process's sockets and timers run, when 25 ms or more have passed since they last could; otherwise
 * returns undefined at once. Await it inside a long loop of work that never waits for anything outside the process,
 * such as reads of a store that answers synchronously: awaiting those alone never leaves the microtask queue.
 */
export function takeTurn(): Promise<void> | undefined {
  if (performance.now() - lastTurn < 25) return undefined;
  return (turn ??= new Promise<void>((resolve) =>
    setImmediate(() => {
      turn = undefined;
      lastTurn = performance.now();
      resolve();
    }),
  ));
}
