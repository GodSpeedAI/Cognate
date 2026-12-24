// Filesystem provider port for the shared File Explorer, plus a browser File System Access API
// directory adapter so both Horizon and Cognate Workbench can browse and (when authorized by the
// operator's browser permission prompt) mutate real local folders without coupling UI to a backend.

import {
  assertWritableText,
  baseName,
  compareEntries,
  joinRelPath,
  normalizeRelPath,
  parentRelPath,
  type ExplorerCapabilities,
  type ExplorerEntry,
  type ExplorerFileContent,
  type ExplorerRoot,
  type GitFileStatus,
} from "./explorer-model.ts";

export interface ExplorerListResult {
  readonly entries: readonly ExplorerEntry[];
  readonly truncated?: boolean | undefined;
}

export interface ExplorerFsPort {
  list(root: ExplorerRoot, relPath: string): Promise<ExplorerListResult>;
  read(root: ExplorerRoot, relPath: string): Promise<ExplorerFileContent>;
  /** Optional revision probe for a file without reading its content, used before conditional delete. */
  revision?(root: ExplorerRoot, relPath: string): Promise<string | undefined>;
  createFile?(root: ExplorerRoot, relPath: string, content?: string): Promise<void>;
  createDirectory?(root: ExplorerRoot, relPath: string): Promise<void>;
  rename?(root: ExplorerRoot, oldRelPath: string, newRelPath: string): Promise<void>;
  /**
   * Remove a resource. For a file, `expectedVersion` is the revision the user confirmed (the `version` a read
   * returned): a provider that can check it refuses when the file has changed since, rather than removing whatever
   * now has that name. A provider that cannot check it removes by path.
   */
  delete?(root: ExplorerRoot, relPath: string, kind: "file" | "directory" | "symlink", expectedVersion?: string): Promise<void>;
  copy?(root: ExplorerRoot, srcRelPath: string, destRelPath: string): Promise<void>;
  write?(
    root: ExplorerRoot,
    relPath: string,
    content: string,
    expectedVersion?: string,
  ): Promise<{ readonly version?: string | undefined } | void>;
  gitStatus?(root: ExplorerRoot): Promise<Readonly<Record<string, GitFileStatus>>>;
}

const LANGUAGES: Readonly<Record<string, string>> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  json: "json",
  jsonc: "json",
  md: "markdown",
  markdown: "markdown",
  py: "python",
  rs: "rust",
  go: "go",
  css: "css",
  scss: "scss",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  sql: "sql",
  txt: "text",
  sea: "sea",
};

export function inferLanguage(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower === "dockerfile") return "dockerfile";
  if (lower === "justfile") return "just";
  if (lower === "makefile") return "makefile";
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return undefined;
  return LANGUAGES[lower.slice(dot + 1)];
}

export const READ_ONLY_CAPABILITIES: ExplorerCapabilities = {
  read: true,
  write: false,
  createFile: false,
  createDirectory: false,
  rename: false,
  delete: false,
  move: false,
  copy: false,
  revealInOs: false,
  gitStatus: false,
};

export const FULL_LOCAL_CAPABILITIES: ExplorerCapabilities = {
  read: true,
  write: true,
  createFile: true,
  createDirectory: true,
  rename: false,
  delete: true,
  move: false,
  copy: true,
  revealInOs: false,
  gitStatus: false,
};

// Minimal structural types for the browser File System Access API (no DOM lib dependency required).
export interface BrowserFileHandle {
  readonly kind: "file";
  readonly name: string;
  getFile(): Promise<File>;
  isSameEntry?(other: BrowserFileHandle): Promise<boolean>;
  createWritable(): Promise<{
    write(data: string | Uint8Array | Blob): Promise<void>;
    close(): Promise<void>;
    abort(): Promise<void>;
  }>;
}

export interface BrowserDirectoryHandle {
  readonly kind: "directory";
  readonly name: string;
  isSameEntry?(other: BrowserDirectoryHandle): Promise<boolean>;
  entries(): AsyncIterableIterator<[string, BrowserFileHandle | BrowserDirectoryHandle]>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<BrowserDirectoryHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<BrowserFileHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  queryPermission?(desc?: { mode?: "read" | "readwrite" }): Promise<"granted" | "denied" | "prompt">;
  requestPermission?(desc?: { mode?: "read" | "readwrite" }): Promise<"granted" | "denied" | "prompt">;
}

const MAX_BROWSER_READ_BYTES = 512 * 1024;
const FULL_HASH_BYTES = 64 * 1024 * 1024;
/**
 * A file's revision, used as the precondition for writes and deletes. Up to FULL_HASH_BYTES it hashes every byte.
 * A larger file is not read whole into memory: its revision is the hash of its first FULL_HASH_BYTES together with
 * its size and modification time, so a change past that point is detected through the size or the timestamp.
 */
async function fileVersion(file: File) {
  const whole = file.size <= FULL_HASH_BYTES;
  const hex = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", await file.slice(0, FULL_HASH_BYTES).arrayBuffer())),
    (n) => n.toString(16).padStart(2, "0"),
  ).join("");
  return whole ? hex : `${hex}:${file.size}:${file.lastModified}`;
}
/**
 * Reject a new name that resolves to an existing entry under the volume's own case rules. A listing
 * comparison is not enough: on a case-insensitive volume `Report.md` resolves to `report.md`, and
 * `getFileHandle(name, { create: true })` would hand back that file for `createWritable()` to truncate.
 * Asking the volume (a lookup without `create`) applies whatever rules it really has.
 */
async function ensureNew(root: BrowserDirectoryHandle, path: string) {
  const dir = await resolveDirHandle(root, parentRelPath(path));
  const name = baseName(path);
  const exists = async (lookup: () => Promise<unknown>): Promise<boolean> => {
    try {
      await lookup();
      return true;
    } catch (err) {
      const kind = (err as { name?: string } | null)?.name;
      if (kind === "NotFoundError") return false;
      // The name exists, but as the other kind of entry.
      if (kind === "TypeMismatchError") return true;
      throw err;
    }
  };
  if ((await exists(() => dir.getFileHandle(name))) || (await exists(() => dir.getDirectoryHandle(name))))
    throw Error("A resource with that name already exists.");
  // Providers that cannot look a name up still get the exact-name check.
  for await (const [entry] of dir.entries()) if (entry === name) throw Error("A resource with that name already exists.");
}
/**
 * Undo a single file this operation created. Never recursive: a directory tree is never removed on
 * failure, because a handle cannot prove that everything under it is ours. `parent` and `created` are the
 * handles captured when the file was created, so cleanup looks nothing up again; where the provider can
 * compare entries, a name that now resolves to a different entry (another writer's file) is left alone.
 * When cleanup is refused or fails the caller learns that the file may remain; when it works the original
 * error is kept.
 */
async function removeCreatedFile(
  parent: BrowserDirectoryHandle,
  name: string,
  created: BrowserFileHandle,
  original: unknown,
): Promise<never> {
  const why = original instanceof Error ? original.message : String(original);
  const remains = Error(`${why} The incomplete file "${name}" may remain; refresh the folder and remove it.`);
  try {
    if (created.isSameEntry && !(await created.isSameEntry(await parent.getFileHandle(name)))) throw remains;
    await parent.removeEntry(name, { recursive: false });
  } catch {
    throw remains;
  }
  throw original;
}
/**
 * True when the source directory is the destination parent or one of its ancestors, decided by handle
 * identity from the root down, so a case-insensitive spelling cannot hide a copy into itself. Providers
 * without `isSameEntry` fall back to the caller's path-string guard.
 */
async function containsDestination(root: BrowserDirectoryHandle, source: BrowserDirectoryHandle, destParent: string) {
  if (!source.isSameEntry) return false;
  let cur = root;
  if (await source.isSameEntry(cur)) return true;
  for (const part of normalizeRelPath(destParent).split("/").filter(Boolean)) {
    cur = await cur.getDirectoryHandle(part);
    if (await source.isSameEntry(cur)) return true;
  }
  return false;
}
/** True when the text mixes CRLF with bare LF, which a single-ending rewrite would silently convert. */
export function hasMixedLineEndings(text: string) {
  return text.includes("\r\n") && /(^|[^\r])\n/.test(text);
}
const MAX_BROWSER_LIST_ENTRIES = 500;

async function resolveDirHandle(
  rootHandle: BrowserDirectoryHandle,
  relPath: string,
  create = false,
): Promise<BrowserDirectoryHandle> {
  let cur = rootHandle;
  const parts = normalizeRelPath(relPath).split("/").filter(Boolean);
  for (const part of parts) {
    if (part === ".." || part === ".git" || part === ".cognate") throw new Error("Access to that path is refused.");
    cur = await cur.getDirectoryHandle(part, { create });
  }
  return cur;
}

async function resolveFileHandle(
  rootHandle: BrowserDirectoryHandle,
  relPath: string,
  create = false,
): Promise<BrowserFileHandle> {
  const norm = normalizeRelPath(relPath);
  if (!norm) throw new Error("A file path is required.");
  const parent = await resolveDirHandle(rootHandle, parentRelPath(norm), create);
  const name = baseName(norm);
  if (name === ".git" || name === ".cognate" || name === "..") throw new Error("Access to that path is refused.");
  return parent.getFileHandle(name, { create });
}

/** Refuse a folder copy up front when any descendant is protected, before anything is created. */
async function assertNoProtectedDescendants(dir: BrowserDirectoryHandle): Promise<void> {
  for await (const [name, handle] of dir.entries()) {
    if (name === ".git" || name === ".cognate") throw Error("Folder contains protected resources.");
    if (handle.kind === "directory") await assertNoProtectedDescendants(handle);
  }
}

async function copyDirectoryRecursive(srcDir: BrowserDirectoryHandle, destDir: BrowserDirectoryHandle): Promise<void> {
  for await (const [name, handle] of srcDir.entries()) {
    if (name === ".git" || name === ".cognate") throw Error("Folder contains protected resources.");
    if (handle.kind === "directory") {
      const childDest = await destDir.getDirectoryHandle(name, { create: true });
      await copyDirectoryRecursive(handle, childDest);
    } else {
      const file = await handle.getFile();

      const destFile = await destDir.getFileHandle(name, { create: true });
      const writable = await destFile.createWritable();
      try {
        await writable.write(file);
        await writable.close();
      } catch (err) {
        await writable.abort().catch(() => {});
        throw err;
      }
    }
  }
}

/**
 * Create an `ExplorerFsPort` backed by a map of browser `FileSystemDirectoryHandle`s
 * keyed by `root.id`. Supports lazy enumeration, reading, and (when write permission is
 * granted by the user's browser) real create/rename/move/copy/delete/write operations.
 */
export function createBrowserDirectoryFs(
  getHandle: (rootId: string) => BrowserDirectoryHandle | undefined,
): ExplorerFsPort {
  const requireHandle = (root: ExplorerRoot): BrowserDirectoryHandle => {
    const h = getHandle(root.id);
    if (!h) throw new Error(`Folder "${root.name}" is no longer mounted.`);
    return h;
  };

  // Every mutation of this adapter runs one at a time, so "the name is free" and "create it" cannot interleave.
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(op: () => Promise<T>): Promise<T> => {
    const run = tail.then(op, op);
    tail = run.catch(() => {});
    return run;
  };

  const ensureWrite = async (handle: BrowserDirectoryHandle): Promise<void> => {
    if (handle.queryPermission) {
      const cur = await handle.queryPermission({ mode: "readwrite" });
      if (cur === "granted") return;
      if (handle.requestPermission) {
        const res = await handle.requestPermission({ mode: "readwrite" });
        if (res === "granted") return;
      }
      throw new Error("Write permission was denied by the browser.");
    }
  };

  return {
    async list(root, relPath) {
      const dir = await resolveDirHandle(requireHandle(root), relPath, false);
      const entries: ExplorerEntry[] = [];
      for await (const [name, handle] of dir.entries()) {
        if (name === ".git" || name === ".cognate" || name.includes("\\")) continue;
        const entryPath = joinRelPath(relPath, name);
        if (handle.kind === "directory") {
          entries.push({ name, path: entryPath, kind: "directory" });
        } else {
          entries.push({ name, path: entryPath, kind: "file" });
        }
      }
      entries.sort(compareEntries);
      return {
        entries: entries.slice(0, MAX_BROWSER_LIST_ENTRIES),
        truncated: entries.length > MAX_BROWSER_LIST_ENTRIES,
      };
    },

    async read(root, relPath) {
      const fh = await resolveFileHandle(requireHandle(root), relPath, false);
      const file = await fh.getFile();
      const buf = new Uint8Array(await file.slice(0, MAX_BROWSER_READ_BYTES + 1).arrayBuffer());

      const language = inferLanguage(file.name);
      if (buf.includes(0)) {
        return { size: file.size, binary: true, truncated: false, language, version: await fileVersion(file) };
      }
      const truncated = buf.length > MAX_BROWSER_READ_BYTES;
      const slice = truncated ? buf.subarray(0, MAX_BROWSER_READ_BYTES) : buf;
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: !truncated }).decode(slice);
      } catch {
        // Not UTF-8: shown as binary, still with its revision, so it can be deleted or moved like any file.
        return { size: file.size, binary: true, truncated: false, language, version: await fileVersion(file) };
      }
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      // The editor works on LF text and `write` restores CRLF, so readers see LF text too: a saved
      // excerpt then hashes the same before and after a save. The version stays a hash of raw bytes.
      text = text.replace(/\r\n/g, "\n");
      return {
        size: file.size,
        text,
        binary: false,
        truncated,
        language,
        version: await fileVersion(file),
        readOnly: root.readOnly,
      };
    },

    createFile: (root, relPath, content = "") => serial(async () => {
      const rh = requireHandle(root);
      await ensureWrite(rh);
      await ensureNew(rh, relPath);
      const parent = await resolveDirHandle(rh, parentRelPath(normalizeRelPath(relPath)));
      const fh = await resolveFileHandle(rh, relPath, true);
      try {
        const writable = await fh.createWritable();
        try {
          await writable.write(content);
          await writable.close();
        } catch (err) {
          await writable.abort().catch(() => {});
          throw err;
        }
      } catch (err) {
        // ensureNew proved the name was free inside this adapter's queue, so this one file is ours.
        await removeCreatedFile(parent, baseName(normalizeRelPath(relPath)), fh, err);
      }
    }),

    createDirectory: (root, relPath) => serial(async () => {
      const rh = requireHandle(root);
      await ensureWrite(rh);
      await ensureNew(rh, relPath);
      await resolveDirHandle(rh, relPath, true);
    }),

    write: (root, relPath, content, expectedVersion) => serial(async () => {
      assertWritableText(content, MAX_BROWSER_READ_BYTES);
      const rh = requireHandle(root);
      await ensureWrite(rh);
      const fh = await resolveFileHandle(rh, relPath, false);
      const before = await fh.getFile();
      if (before.size > MAX_BROWSER_READ_BYTES || !expectedVersion || (await fileVersion(before)) !== expectedVersion)
        throw Error("File changed on disk. Your draft is kept.");
      const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await before.arrayBuffer());
      if (/\r(?!\n)/.test(raw)) throw Error("Mixed or unsupported line endings. Save in a source editor.");
      if (hasMixedLineEndings(raw))
        throw Error("This file mixes CRLF and LF line endings; saving would rewrite them. Your draft is kept.");
      const saved =
        (raw.startsWith("\ufeff") ? "\ufeff" : "") +
        (raw.includes("\r\n") ? content.replace(/\r?\n/g, "\r\n") : content);
      if (new TextEncoder().encode(saved).length > MAX_BROWSER_READ_BYTES) throw Error("Text exceeds 512 KiB.");
      const writable = await fh.createWritable();
      try {
        await writable.write(saved);
        if ((await fileVersion(await fh.getFile())) !== expectedVersion) throw Error("File changed during save.");
        await writable.close();
      } catch (err) {
        await writable.abort().catch(() => {});
        throw err;
      }
      const after = await fh.getFile();
      if (new TextDecoder("utf-8", { ignoreBOM: true }).decode(await after.arrayBuffer()) !== saved)
        throw Error("Could not verify the saved file.");
      return { version: await fileVersion(after) };
    }),

    delete: (root, relPath, kind, expectedVersion) => serial(async () => {
      const rh = requireHandle(root);
      await ensureWrite(rh);
      const norm = normalizeRelPath(relPath);
      if (!norm) throw new Error("Cannot delete the workspace root.");
      const parent = await resolveDirHandle(rh, parentRelPath(norm), false);
      if ([".git", ".cognate", ".."].includes(baseName(norm))) throw Error("Protected resource");
      // Browser handles cannot guarantee safe recursive deletion of hidden descendants.
      if (kind === "directory") {
        const dir = await parent.getDirectoryHandle(baseName(norm));
        for await (const _ of dir.entries()) throw Error("Only empty device folders can be removed.");
      }
      // The handle API has no conditional remove. The revision is checked after the permission prompt, immediately
      // before removal, so a file replaced while the question was open is refused, not removed.
      if (kind === "file") {
        if (!expectedVersion) throw Error("Deleting a device file needs the revision you confirmed.");
        const fh = await parent.getFileHandle(baseName(norm));
        // Above FULL_HASH_BYTES the revision does not cover every byte, so it cannot prove the file is unchanged.
        if ((await fh.getFile()).size > FULL_HASH_BYTES)
          throw Error(`${baseName(norm)} is larger than 64 MiB. Delete it outside the browser.`);
        if ((await fileVersion(await fh.getFile())) !== expectedVersion)
          throw Error(`${baseName(norm)} changed since you confirmed. Nothing was deleted.`);
      }
      await parent.removeEntry(baseName(norm), { recursive: false });
    }),

    copy: (root, srcRelPath, destRelPath) => serial(async () => {
      const rh = requireHandle(root);
      await ensureWrite(rh);
      const srcNorm = normalizeRelPath(srcRelPath);
      const destNorm = normalizeRelPath(destRelPath);
      if (!srcNorm || !destNorm || destNorm.startsWith(srcNorm + "/")) throw Error("Invalid copy destination.");
      await ensureNew(rh, destNorm);
      let srcFile: BrowserFileHandle | undefined;
      try {
        srcFile = await resolveFileHandle(rh, srcNorm, false);
      } catch (err) {
        if ((err as Error).name !== "TypeMismatchError") throw err;
      }
      if (srcFile) {
        const f = await srcFile.getFile();
        const destParent = await resolveDirHandle(rh, parentRelPath(destNorm));
        const destFile = await resolveFileHandle(rh, destNorm, true);
        try {
          const writable = await destFile.createWritable();
          try {
            await writable.write(f);
            await writable.close();
          } catch (err) {
            await writable.abort().catch(() => {});
            throw err;
          }
        } catch (err) {
          await removeCreatedFile(destParent, baseName(destNorm), destFile, err);
        }
        return;
      }
      const srcDir = await resolveDirHandle(rh, srcNorm, false);
      await assertNoProtectedDescendants(srcDir);
      // Handle identity, not spelling: "Src" and "src/child" are the same folder on a case-insensitive volume.
      if (await containsDestination(rh, srcDir, parentRelPath(destNorm))) throw Error("Invalid copy destination.");
      const destDir = await resolveDirHandle(rh, destNorm, true);
      try {
        await copyDirectoryRecursive(srcDir, destDir);
      } catch (copyErr) {
        // A copied tree is never removed on failure: report what is true instead.
        const why = copyErr instanceof Error ? copyErr.message : String(copyErr);
        throw Error(`Copy stopped; ${destNorm} may be incomplete. ${why}`);
      }
    }),
  };
}

/** Compose multiple ExplorerFsPorts by routing each root to its owning adapter. */
export function composeExplorerFs(resolvePort: (root: ExplorerRoot) => ExplorerFsPort | undefined): ExplorerFsPort {
  const portFor = (root: ExplorerRoot): ExplorerFsPort => {
    const p = resolvePort(root);
    if (!p) throw new Error(`No filesystem provider registered for "${root.name}".`);
    return p;
  };
  return {
    list: (root, relPath) => portFor(root).list(root, relPath),
    read: (root, relPath) => portFor(root).read(root, relPath),
    revision: async (root, relPath) => {
      const p = portFor(root);
      if (p.revision) {
        const rev = await p.revision(root, relPath);
        if (rev !== undefined) return rev;
      }
      return (await p.read(root, relPath)).version;
    },
    createFile: (root, relPath, content) => {
      const p = portFor(root);
      if (!p.createFile) throw new Error("Creating files is not authorized in this workspace.");
      return p.createFile(root, relPath, content);
    },
    createDirectory: (root, relPath) => {
      const p = portFor(root);
      if (!p.createDirectory) throw new Error("Creating folders is not authorized in this workspace.");
      return p.createDirectory(root, relPath);
    },
    rename: (root, oldRelPath, newRelPath) => {
      const p = portFor(root);
      if (!p.rename) throw new Error("Renaming or moving is not authorized in this workspace.");
      return p.rename(root, oldRelPath, newRelPath);
    },
    delete: (root, relPath, kind, expectedVersion) => {
      const p = portFor(root);
      if (!p.delete) throw new Error("Deleting resources is not authorized in this workspace.");
      return p.delete(root, relPath, kind, expectedVersion);
    },
    copy: (root, srcRelPath, destRelPath) => {
      const p = portFor(root);
      if (!p.copy) throw new Error("Copying resources is not authorized in this workspace.");
      return p.copy(root, srcRelPath, destRelPath);
    },
    write: (root, relPath, content, expectedVersion) => {
      const p = portFor(root);
      if (!p.write) throw new Error("Writing files is not authorized in this workspace.");
      return p.write(root, relPath, content, expectedVersion);
    },
    gitStatus: async (root) => {
      const p = portFor(root);
      if (!p.gitStatus) return {};
      return p.gitStatus(root);
    },
  };
}
