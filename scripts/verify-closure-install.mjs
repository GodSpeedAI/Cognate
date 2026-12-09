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
  /** Propagation window: a just-published tarball can answer 404 for minutes. Retried at the call site below. */
  attempts = 6,
  waitMs = 60_000,
  sleeper = (ms) => new Promise((done) => setTimeout(done, ms)),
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
    // A package that was published seconds ago can still answer 404 while npm propagates it, so a first-attempt
    // mismatch is not yet evidence of an incomplete release. Retry inside a bounded window; a genuinely missing
    // artifact still fails, just once the window has closed. Without this the gate is noisy enough to be ignored, which
    // is worse than not having it.
    let failures = [];
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (attempt > 1) {
        await rm(join(directory, "node_modules"), { recursive: true, force: true });
        await rm(join(directory, "package-lock.json"), { force: true });
        process.stderr.write(`closure incomplete (attempt ${attempt - 1}/${attempts}): ${failures.join("; ")} — retrying in ${waitMs / 1000}s
`);
        await sleeper(waitMs);
      }
      // A propagation window can make `npm install` itself fail with ETARGET rather than resolving a wrong version, so
      // the install has to be inside the retry too — otherwise the first attempt during that window ends the run, which
      // is the fail-on-propagation behaviour this gate exists to avoid. npm's own message is carried into `failures` so
      // a genuine gap still reads as one.
      let installed;
      try {
        installed = await installer(directory);
        failures = closureMismatches(packages, version, installed);
      } catch (error) {
        const detail = (error && typeof error === "object" && "stderr" in error && error.stderr) ? String(error.stderr).trim() : "";
        failures = [detail || (error instanceof Error ? error.message : String(error))];
      }
      if (failures.length === 0) return { version, installedCount: packages.length, attempts: attempt };
    }
    throw new Error(`A clean install did not resolve the complete ${version} closure after ${attempts} attempts: ${failures.join("; ")}`);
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
