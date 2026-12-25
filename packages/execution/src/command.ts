// A FileSystemPort built from one primitive: "run a POSIX script on the world and give me its
// output". It is how a world with no native file API (a WSL distro, a container) satisfies the same
// `filesystem.*` contract, with no transport type crossing this boundary. Content travels as base64
// inside the script, so it is binary-safe and bounded only by the world's own limits.
import { createRootGuard, shellQuote } from "./posix.ts";
import type { DirEntry, ExecOptions, FileStat, FileSystemPort, SendOptions } from "./types.ts";

export interface ScriptResult { readonly stdout: string; readonly stderr: string; readonly exitCode: number }
export type RunScript = (script: string, options?: ExecOptions) => Promise<ScriptResult>;

const KIND: Record<string, FileStat["kind"]> = { f: "file", d: "directory" };

function kindFromBits(hex: string | undefined): FileStat["kind"] {
  const mode = Number.parseInt(hex ?? "0", 16);
  return (mode & 0o170000) === 0o100000 ? "file" : (mode & 0o170000) === 0o040000 ? "directory" : "other";
}

/** `%.9Y` prints `seconds.nnnnnnnnn`; drop the dot to get one integer nanosecond count. */
export function nanoseconds(secondsWithFraction: string | undefined): string {
  const text = (secondsWithFraction ?? "0").trim();
  const [whole = "0", frac = ""] = text.split(".");
  return `${whole}${frac.padEnd(9, "0").slice(0, 9)}`;
}

export function commandFileSystem(run: RunScript): FileSystemPort {
  const q = shellQuote;
  const ok = async (script: string, options?: SendOptions): Promise<string> => {
    const r = await run(script, options);
    if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `command failed (exit ${r.exitCode})`);
    return r.stdout;
  };
  const guard = createRootGuard(async (path) => {
    const r = await run(`realpath -- ${q(path)}`);
    return r.exitCode === 0 ? r.stdout.replace(/\n$/, "") : undefined;
  });
  const statOf = async (path: string): Promise<FileStat | undefined> => {
    await guard.assertContained(path);
    // %f (type bits, hex), %s (size), %.9Y (mtime seconds with nanoseconds), %i (inode). GNU stat.
    const precise = await run(`stat -c '%f|%s|%.9Y|%i' -- ${q(path)}`);
    if (precise.exitCode === 0) {
      const [bits, size, mtime, inode] = precise.stdout.trim().split("|");
      return { kind: kindFromBits(bits), size: Number(size), version: `${nanoseconds(mtime)}:${size}:${inode}` };
    }
    // BusyBox/BSD stat cannot print sub-second or inode fields: fall back to the legacy seconds form.
    const legacy = await run(`stat -c '%f|%s|%Y' -- ${q(path)}`);
    if (legacy.exitCode !== 0) return undefined;
    const [bits, size, mtime] = legacy.stdout.trim().split("|");
    return { kind: kindFromBits(bits), size: Number(size), version: `${mtime}:${size}` };
  };
  return {
    resolve: (root, path) => guard.resolve(root, path),
    stat: statOf,
    async exists(path) {
      return (await statOf(path)) !== undefined;
    },
    async readText(path) {
      await guard.assertContained(path);
      return Buffer.from((await ok(`base64 -w0 < ${q(path)}`)).trim(), "base64").toString("utf8");
    },
    async list(path) {
      await guard.assertContained(path);
      const find = `find ${q(path)} -mindepth 1 -maxdepth 1 -printf`, sized = await run(`${find} '%y\\0%f\\0%s\\0'`);
      // A folder may let its names be read and nothing more. Then the names are the answer, without sizes.
      const out = sized.exitCode === 0 ? sized.stdout : (await ok(`${find} '%y\\0%f\\0'`)).split("\0").flatMap((x, n) => (n % 2 ? [x, ""] : [x])).join("\0");
      const parts = out.split("\0");
      const entries: DirEntry[] = [];
      for (let i = 0; i + 2 < parts.length; i += 3) {
        const kind = (KIND[parts[i]!] ?? "other") as DirEntry["kind"];
        entries.push({ name: parts[i + 1]!, kind, ...(kind === "file" && parts[i + 2] ? { size: Number(parts[i + 2]) } : {}) });
      }
      return entries;
    },
    async writeText(path, content, options) {
      await guard.assertContained(path);
      const b64 = Buffer.from(content, "utf8").toString("base64");
      await ok(`printf %s ${q(b64)} | base64 -d > ${q(path)}`, options);
    },
    async version(path) {
      return (await statOf(path))?.version;
    },
  };
}
