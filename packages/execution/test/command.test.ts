import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandFileSystem } from "../src/command.ts";

const root = mkdtempSync(join(tmpdir(), "command-fs-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let commands = 0;
const fs = commandFileSystem(async (script) => {
  commands++;
  const p = Bun.spawnSync(["sh", "-c", script]);
  return { exitCode: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() } as never;
});

test("one listing command answers for every file, with its size", async () => {
  for (let i = 0; i < 40; i++) writeFileSync(join(root, `f${i}`), "x".repeat(i));
  symlinkSync("f1", join(root, "link"));
  commands = 0;
  const entries = await fs.list(root);
  expect(entries).toHaveLength(41);
  expect(entries.find((e) => e.name === "f7")).toEqual({ name: "f7", kind: "file", size: 7 });
  expect(entries.find((e) => e.name === "link")).toEqual({ name: "link", kind: "other" });
  expect(commands).toBeLessThan(5);
});

test.skipIf(process.getuid?.() === 0)("a folder that gives only its names is still listed; one that gives nothing is an error", async () => {
  const names = join(root, "names");
  mkdirSync(names);
  writeFileSync(join(names, "a"), "1");
  chmodSync(names, 0o444);
  try { expect(await fs.list(names)).toEqual([{ name: "a", kind: "file" }]); } finally { chmodSync(names, 0o700); }
  await expect(fs.list(join(root, "missing"))).rejects.toThrow();
});
