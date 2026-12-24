// Hold a sandbox executable open by file descriptor so the bytes that are inspected, hashed, and
// executed are guaranteed to be the same inode—eliminating path-swap TOCTOU races between check and launch.
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, open, readlink, type FileHandle } from "node:fs/promises";
import { WorldUnavailableError } from "./types.ts";

/** Bubblewrap is well under 1 MiB; refuse anything beyond 16 MiB before reading it into memory. */
export const MAX_PROGRAM_BYTES = 16 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;

export interface CheckedProgram {
  readonly fd: number;
  readonly info: Stats;
  /** Canonical path resolved from the open descriptor itself (for profile identity & workspace overlap checks). */
  readonly canonicalPath: string;
  /** Kernel procfs descriptor path so execve runs this exact open file, whatever the original path now names. */
  readonly runPath: string;
  readonly sha256: string;
  /** Re-validates metadata and streams the digest directly from the open descriptor before each launch. */
  verify(): Promise<void>;
  close(): Promise<void>;
}

async function streamSha256(file: FileHandle): Promise<string | undefined> {
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(STREAM_CHUNK_BYTES);
  for (let offset = 0; ; ) {
    const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
    if (bytesRead === 0) return hash.digest("hex");
    offset += bytesRead;
    if (offset > MAX_PROGRAM_BYTES) return undefined;
    hash.update(chunk.subarray(0, bytesRead));
  }
}

function assertDescriptorMetadata(info: Stats, worldId: string): void {
  if (!info.isFile()) {
    throw new WorldUnavailableError(worldId, "bubblewrap executable must be a regular file");
  }
  const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
  if (info.uid !== 0 && (euid === undefined || info.uid !== euid)) {
    throw new WorldUnavailableError(worldId, "bubblewrap executable must be owned by root or the current user");
  }
  if ((info.mode & 0o022) !== 0) {
    throw new WorldUnavailableError(worldId, "bubblewrap executable must not be group- or world-writable");
  }
  if ((info.mode & 0o111) === 0) {
    throw new WorldUnavailableError(worldId, "bubblewrap executable must have execute permission");
  }
  if (info.size > MAX_PROGRAM_BYTES) {
    throw new WorldUnavailableError(worldId, `bubblewrap executable exceeds maximum allowed size (${MAX_PROGRAM_BYTES} bytes)`);
  }
}

export async function openCheckedProgram(
  executablePath: string,
  expectedSha256: string,
  worldId: string,
): Promise<CheckedProgram> {
  let file: FileHandle;
  try {
    // O_NONBLOCK prevents a FIFO at executablePath from stalling the process on open().
    file = await open(executablePath, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    throw new WorldUnavailableError(worldId, "bubblewrap executable could not be opened");
  }

  let closed = false;
  const closeOnce = async () => {
    if (closed) return;
    closed = true;
    await file.close().catch(() => {});
  };

  let held = false;
  try {
    const runPath = `/proc/${process.pid}/fd/${file.fd}`;
    const info = await file.stat();
    assertDescriptorMetadata(info, worldId);
    const executable = await access(runPath, constants.X_OK).then(
      () => true,
      () => false,
    );
    if (!executable) {
      throw new WorldUnavailableError(worldId, "bubblewrap executable is not executable by the current user");
    }
    const canonicalPath = await readlink(runPath).catch(() => executablePath);
    const sha256 = await streamSha256(file);
    if (sha256 === undefined) {
      throw new WorldUnavailableError(worldId, `bubblewrap executable exceeds maximum allowed size (${MAX_PROGRAM_BYTES} bytes)`);
    }
    if (sha256 !== expectedSha256) {
      throw new WorldUnavailableError(worldId, "bubblewrap executable changed since operator verification");
    }

    const verify = async (): Promise<void> => {
      if (closed) throw new WorldUnavailableError(worldId, "bubblewrap executable descriptor is closed");
      const current = await file.stat();
      assertDescriptorMetadata(current, worldId);
      const canExec = await access(runPath, constants.X_OK).then(
        () => true,
        () => false,
      );
      if (!canExec) {
        throw new WorldUnavailableError(worldId, "bubblewrap executable is no longer executable");
      }
      const digest = await streamSha256(file);
      if (digest !== expectedSha256) {
        throw new WorldUnavailableError(worldId, "bubblewrap executable changed since operator verification");
      }
    };

    held = true;
    return {
      fd: file.fd,
      info,
      canonicalPath,
      runPath,
      sha256,
      verify,
      close: closeOnce,
    };
  } finally {
    if (!held) await closeOnce();
  }
}
