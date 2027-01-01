// Drift gate for the building-with-cognate skill: every ts/tsx fence in its Markdown must typecheck against
// the workspace packages. Part of `bun run typecheck`.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const skill = join(root, ".agents/skills/building-with-cognate");
const out = join(root, ".tmp/skill-examples");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const sources = new Map<string, string>(); // extracted file name -> "doc.md:line"
for await (const doc of new Bun.Glob("**/*.md").scan({ cwd: skill })) {
  const lines = readFileSync(join(skill, doc), "utf8").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const fence = /^(\s*)(`{3,}|~{3,})\s*(ts|tsx|typescript)\b/.exec(lines[i]!);
    if (!fence) continue;
    const [, indent, marker, language] = fence;
    const start = i + 1;
    let end = start;
    // CommonMark: the closing fence repeats the opening character, is at least as long, and carries no text.
    const closing = new RegExp(`^\\s*${marker![0]}{${marker!.length},}\\s*$`);
    while (end < lines.length && !closing.test(lines[end]!)) end += 1;
    if (end === lines.length) throw new Error(`${doc}:${i + 1}: unterminated fence`);
    const name = `${doc.replaceAll("/", "-").replace(/\.md$/, "")}-${start}.${language === "tsx" ? "tsx" : "ts"}`;
    const body = lines.slice(start, end).map((line) => line.slice(indent!.length));
    // `export {}` makes every example its own module, so names do not collide between blocks.
    writeFileSync(join(out, name), `${body.join("\n")}\nexport {};\n`);
    sources.set(name, `${relative(root, join(skill, doc))}:${start}`);
    i = end;
  }
}
if (sources.size === 0) throw new Error(`no TypeScript examples found under ${relative(root, skill)}`);

writeFileSync(join(out, "tsconfig.json"), JSON.stringify({ extends: "../../tsconfig.json", include: ["./*.ts", "./*.tsx"] }));

const tsc = Bun.spawnSync(["bun", "x", "tsc", "-p", join(out, "tsconfig.json"), "--pretty", "false"], { cwd: root });
if (tsc.exitCode !== 0) {
  console.error(tsc.stdout.toString() + tsc.stderr.toString());
  console.error("Skill examples do not typecheck. Extracted file -> source (first line of the block):");
  for (const [name, source] of sources) console.error(`  ${name} -> ${source}`);
  process.exit(1);
}
console.log(`Skill examples typecheck: ${sources.size} blocks`);
