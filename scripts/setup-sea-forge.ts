// Install the pinned SEA-Forge release (checksum-verified) into .tmp/sea-forge, for `just sea-forge-live`.
// The digest is of the released archive, recorded here like the pg0 and RealityTrace pins.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const VERSION = "0.10.0";
const DIGESTS: Record<string, string> = {
  "x86_64-unknown-linux-gnu": "9724a36de9803cfd092bcfbb5d62d77c1900df042072d1fc420f257e64863dc1",
};

if (process.platform !== "linux" || process.arch !== "x64") {
  throw new Error(`setup-sea-forge: no pinned release for ${process.platform}-${process.arch}; set SEA_FORGE_SERVER_BIN`);
}
const target = "x86_64-unknown-linux-gnu";
const folder = ".tmp/sea-forge";
const mark = join(folder, "installed");
const digest = DIGESTS[target]!;
const name = `sea-forge-${VERSION}-${target}`;
const server = join(folder, name, "sea-forge-server");
if (existsSync(server) && existsSync(mark) && readFileSync(mark, "utf8") === digest) {
  console.log(`setup-sea-forge: ${VERSION} is already installed`);
  process.exit(0);
}

const url = `https://github.com/GodSpeedAI/SEA-Forge/releases/download/v${VERSION}/${name}.tar.gz`;
console.log(`setup-sea-forge: downloading ${url}`);
const response = await fetch(url);
if (!response.ok) throw new Error(`setup-sea-forge: download failed: ${response.status} ${response.statusText}`);
const bytes = Buffer.from(await response.arrayBuffer());
const actual = createHash("sha256").update(bytes).digest("hex");
if (actual !== digest) throw new Error(`setup-sea-forge: sha256 mismatch: got ${actual}, want ${digest}`);

rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });
const archive = join(folder, "release.tar.gz");
writeFileSync(archive, bytes);
const unpacked = Bun.spawnSync(["tar", "-xzf", archive, "-C", folder], { stderr: "pipe" });
if (unpacked.exitCode !== 0) throw new Error(`setup-sea-forge: ${unpacked.stderr.toString()}`);
rmSync(archive);
if (!existsSync(server)) throw new Error(`setup-sea-forge: the release has no ${server}`);
writeFileSync(mark, digest);
console.log(`setup-sea-forge: ${VERSION} installed in ${folder} (sha256 verified)`);
