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
  createFile?(root: ExplorerRoot, relPath: string, content?: string): Promise<void>;
  createDirectory?(root: ExplorerRoot, relPath: string): Promise<void>;
  rename?(root: ExplorerRoot, oldRelPath: string, newRelPath: string): Promise<void>;
  delete?(root: ExplorerRoot, relPath: string, kind: "file" | "directory" | "symlink"): Promise<void>;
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
async function fileVersion(file: File) {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", await file.slice(0, MAX_BROWSER_READ_BYTES + 1).arrayBuffer()),
    ),
    (n) => n.toString(16).padStart(2, "0"),
  ).join("");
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
async function removeCreated(parent: BrowserDirectoryHandle, name: string) {
  await parent.removeEntry(name, { recursive: true }).catch(() => {});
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
      let text = new TextDecoder("utf-8", { fatal: !truncated }).decode(slice);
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

    async createFile(root, relPath, content = "") {
      const rh = requireHandle(root);
      await ensureWrite(rh);
      await ensureNew(rh, relPath);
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
        // ensureNew proved the name was free, so the empty file is this call's own leftover.
        await removeCreated(await resolveDirHandle(rh, parentRelPath(normalizeRelPath(relPath))), baseName(normalizeRelPath(relPath)));
        throw err;
      }
    },

    async createDirectory(root, relPath) {
      const rh = requireHandle(root);
      await ensureWrite(rh);
      await ensureNew(rh, relPath);
      await resolveDirHandle(rh, relPath, true);
    },

    async write(root, relPath, content, expectedVersion) {
      assertWritableText(content, MAX_BROWSER_READ_BYTES);
      const rh = requireHandle(root);
      await ensureWrite(rh);
      const fh = await resolveFileHandle(rh, relPath, false);
      const before = await fh.getFile();
      if (before.size > MAX_BROWSER_READ_BYTES || !expectedVersion || (await fileVersion(before)) !== expectedVersion)
        throw Error("File changed on disk. Your draft is kept.");
      const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await before.arrayBuffer());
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
    },

    async delete(root, relPath, kind) {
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
      await parent.removeEntry(baseName(norm), { recursive: false });
    },

    async copy(root, srcRelPath, destRelPath) {
      const rh = requireHandle(root);
      await ensureWrite(rh);
      const srcNorm = normalizeRelPath(srcRelPath);
      const destNorm = normalizeRelPath(destRelPath);
      if (!srcNorm || !destNorm || destNorm.startsWith(srcNorm + "/")) throw Error("Invalid copy destination.");
      await ensureNew(rh, destNorm);
      try {
        const srcFile = await resolveFileHandle(rh, srcNorm, false);
        const f = await srcFile.getFile();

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
          await removeCreated(await resolveDirHandle(rh, parentRelPath(destNorm)), baseName(destNorm));
          throw err;
        }
      } catch (err) {
        if ((err as Error).name !== "TypeMismatchError") throw err;
        const srcDir = await resolveDirHandle(rh, srcNorm, false);
        await assertNoProtectedDescendants(srcDir);
        const destDir = await resolveDirHandle(rh, destNorm, true);
        try {
          await copyDirectoryRecursive(srcDir, destDir);
        } catch (copyErr) {
          // ensureNew proved the destination was free, so everything under it is this copy's own.
          await removeCreated(await resolveDirHandle(rh, parentRelPath(destNorm)), baseName(destNorm));
          throw copyErr;
        }
      }
    },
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
    delete: (root, relPath, kind) => {
      const p = portFor(root);
      if (!p.delete) throw new Error("Deleting resources is not authorized in this workspace.");
      return p.delete(root, relPath, kind);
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
