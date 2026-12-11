// Shared internals of one runtime instance (not exported from the package).
import type { ArtifactService } from "@godspeedai/cognate-artifacts";
import type { ContinuationService } from "@godspeedai/cognate-continuations";
import type { DurableStore, Json, OutboxIntent } from "@godspeedai/cognate-events";
import type { Kernel, Principal } from "@godspeedai/cognate-kernel-api";
import type { AgentDefinition, AssignmentAdmission } from "@godspeedai/cognate-runtime-api";
import type { Invoker } from "./invoker.ts";
import type { Governor } from "./governed-operation.ts";
import type { PendingEvent } from "./index.ts";
import type { CriterionBindingResolver } from "./criterion-binding.ts";
import type { RemoteOfferRegistry } from "./remote-offers.ts";

export interface RecallResultJson {
  readonly status: "ok" | "degraded";
  readonly items: readonly { readonly sourceRef: string; readonly score: number; readonly value: Json }[];
}

export interface Core {
  readonly store: DurableStore;
  readonly kernel: Kernel;
  readonly invoker: Invoker;
  readonly continuations: ContinuationService;
  readonly artifacts: ArtifactService;
  readonly governor: Governor;
  /** When `enforce`, every run append is decided by the governor's emission rule before it is committed. */
  readonly eventAuthority?: "enforce";
  readonly agents: ReadonlyMap<string, AgentDefinition>;
  readonly scopeId: string;
  /** The runtime's own principal (RuntimeOptions.system): attributed for work the runtime does on its own account. */
  readonly system: Principal;
  readonly recall: (query: { readonly text: string; readonly k: number; readonly actor: Principal; readonly tenant: string }) => Promise<RecallResultJson>;
  /** Extra outbox intents committed with each run event (RuntimeOptions.outboxFor). */
  readonly outboxFor: (event: PendingEvent) => readonly OutboxIntent[];
  /** Trusted admitted-state resolver for approved criterion bindings (RuntimeOptions.criterionBindingResolver). */
  readonly criterionBindingResolver?: CriterionBindingResolver;
  /** Trusted SEA assignment admission for assigned starts (RuntimeOptions.seaAssignmentAdmission, #120): when an
   * assigned start carries `assignmentLinkId`, startRunCore re-verifies it here and synthesizes `verified_assignment`
   * before the binding freeze. Absent: an assigned start is refused fail-closed. */
  readonly seaAssignmentAdmission?: AssignmentAdmission;
  /** Abort controllers of executions in progress, by run id (cancellation aborts `RunContext.signal`). */
  readonly controllers: Map<string, AbortController>;
  /** Stops cooperative execution without cancelling its durable objective. */
  readonly shutdownSignal: AbortSignal;
  readonly remoteOffers: RemoteOfferRegistry;
  /** Serialize and (re-)run a run's execution; replay-safe and idempotent. */
  execute(runId: string): Promise<void>;
  /** Ask the background loop to run soon. */
  kick(): void;
}
