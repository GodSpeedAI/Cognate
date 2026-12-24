// Framework-owned execution-world contracts (spec §8.2, §28). No transport or library types cross
// this boundary: SSH, WSL, containers, and the local machine are providers of the same ports.
export {
  PathEscapeError,
  WorldUnavailableError,
} from "./types.ts";
export type {
  ContainmentFact,
  ContainmentProperty,
  ContainmentReading,
  ContainmentResult,
  ContainmentShowing,
  DirEntry,
  ExecOptions,
  SendOptions,
  ExecResult,
  ExecSpec,
  ExecutionIdentity,
  ExecutionInvocation,
  ExecutionStatus,
  ExecutionWorldProvider,
  FileStat,
  FileSystemPort,
  LifecycleContainment,
  ProcessPort,
  WorldDescriptor,
  WorldKind,
} from "./types.ts";

export { createExecutionWorldRegistry } from "./registry.ts";
export type { ExecutionWorldRegistry } from "./registry.ts";

export {
  EXECUTION_CAPABILITY_IDS,
  EXECUTION_CAPABILITY_VERSION,
  FILESYSTEM_CAPABILITIES,
  PROCESS_CAPABILITY,
  executionWorldsComponent,
} from "./capabilities.ts";
export type {
  ExecutionWorldsComponentOptions,
  ExecInput,
  ListInput,
  ListResult,
  PathInput,
  ReadInput,
  ReadResult,
  ResolveInput,
  ResolveResult,
  StatResult,
  VersionInput,
  VersionResult,
  WriteInput,
  WriteResult,
} from "./capabilities.ts";

export { localExecutionWorld, resolveLocal } from "./local.ts";
export type { LocalExecutionWorldOptions } from "./local.ts";
export { bubblewrapExecutionWorld } from "./bubblewrap.ts";
export type { BubblewrapExecutionWorldOptions, BubblewrapReadOnlyMount } from "./bubblewrap.ts";

export { assembleShowing, isEvidenceEligible, launchProfileId, noProcessShowing, observeContainment, showingScope } from "./containment.ts";
export type { KernelReader, LaunchProfile, ShowingBinding } from "./containment.ts";

export { memoryExecutionWorld, resolveMemory } from "./memory.ts";
export type { MemoryExecutionWorldOptions } from "./memory.ts";
export { askBeforeSend } from "./ask.ts";
export { commandFileSystem, nanoseconds } from "./command.ts";
export type { RunScript, ScriptResult } from "./command.ts";
export { createRootGuard, execScript, resolvePosix, shellQuote, supervisedExecScript } from "./posix.ts";

export { PROGRAM_CAPABILITY, PROGRAM_CAPABILITY_VERSION, ProgramCommandFailedError, ProgramRefusedError, applyHunks, parsePatch, programExecutorComponent, sha256Hex } from "./program.ts";
export type { ProgramExecutorOptions, ProgramRefusal, ProgramRunInput, ProgramRunResult } from "./program.ts";
