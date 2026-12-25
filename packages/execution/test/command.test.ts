import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandFileSystem } from "../src/command.ts";

const root = mkdtempSync(join(tmpdir(), "command-fs-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("one listing command answers for every file, with its size", async () => {
  for (let i = 0; i < 40; i++) writeFileSync(join(root, `f${i}`), "x".repeat(i));
  symlinkSync("f1", join(root, "link"));
  let commands = 0;
  const fs = commandFileSystem(async (script) => {
    commands++;
    const p = Bun.spawnSync(["sh", "-c", script]);
    return { exitCode: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() } as never;
  });
  const entries = await fs.list(root);
  expect(entries).toHaveLength(41);
  expect(entries.find((e) => e.name === "f7")).toEqual({ name: "f7", kind: "file", size: 7 });
  expect(entries.find((e) => e.name === "link")).toEqual({ name: "link", kind: "other" });
  expect(commands).toBeLessThan(5);
});
