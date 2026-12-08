// Prove the release is consumable, not merely visible: a clean install of the closure from the public registry must
// resolve every package at the exact SDK version. Visibility alone misses a partially published release, and "it is on
// npm" is not the same claim as "a consumer can install it".
//
// The expected set comes from the release manifests through loadReleaseTargets — never a hand-kept list — so the
// closure cannot drift from what Release Please will publish.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { loadReleaseTargets } from "./verify-sdk-publication.mjs";

const run = promisify(execFile);

/** Every package whose installed version differs from the release version, plus any that did not install at all. */
export function closureMismatches(packages, version, installed) {
  const failures = [];
  for (const target of packages) {
    const found = installed[target.name];
    if (found === undefined) failures.push(`${target.name}: not installed (expected ${version})`);
    else if (found !== version) failures.push(`${target.name}: installed ${found} (expected ${version})`);
  }
  return failures;
}

async function installedVersions(directory, packages) {
  const installed = {};
  for (const target of packages) {
    try {
      const pkg = JSON.parse(await readFile(join(directory, "node_modules", ...target.name.split("/"), "package.json"), "utf8"));
      installed[target.name] = pkg.version;
    } catch {
      // Absent from the tree: reported by closureMismatches as "not installed".
    }
  }
  return installed;
}

/**
 * Install the whole closure into an empty directory from the public registry and check what resolved. `installer`
 * exists so a test can model resolution without a network.
 */
export async function verifyClosureInstall({
  packages,
  version,
  installer = async (directory) => {
    await run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel", "error"], { cwd: directory, timeout: 10 * 60_000 });
    return installedVersions(directory, packages);
  },
}) {
  const directory = await mkdtemp(join(tmpdir(), "cognate-closure-"));
  try {
    await writeFile(join(directory, "package.json"), `${JSON.stringify({
      name: "cognate-closure-check",
      private: true,
      version: "0.0.0",
      // Depend on every member directly: that is how a consumer pins the SDK, and it exercises the whole closure
      // rather than whatever the umbrella happens to re-export.
      dependencies: Object.fromEntries(packages.map((target) => [target.name, version])),
    }, null, 2)}\n`);
    const installed = await installer(directory);
    const failures = closureMismatches(packages, version, installed);
    if (failures.length > 0) {
      throw new Error(`A clean install did not resolve the complete ${version} closure: ${failures.join("; ")}`);
    }
    return { version, installedCount: packages.length };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function main() {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const { version, packages } = await loadReleaseTargets(root);
  const result = await verifyClosureInstall({ packages, version });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "Closure install verification failed"}\n`);
    process.exitCode = 1;
  });
}
