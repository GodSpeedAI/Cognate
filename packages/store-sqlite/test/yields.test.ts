import { expect, test } from "bun:test";
import { openSqliteStore } from "../src/index.ts";

test("a long chain of reads lets timers run and sockets be answered", async () => {
  const store = openSqliteStore({ path: ":memory:" });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  let reading = true;
  let reads = 0;
  const chain = (async () => {
    while (reading) {
      await store.readStream("s");
      reads++;
    }
  })();
  try {
    // Without a turn for anything else, neither of these would ever finish.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await (await fetch(server.url)).text()).toBe("ok");
    expect(reads).toBeGreaterThan(0);
  } finally {
    reading = false;
    await chain;
    await server.stop(true);
    await store.close();
  }
});
