// The runtime's own call context: what was in progress when the current code was reached through a
// capability invocation. Set by the invoker around the provider call it dispatches; read at run start and
// cleared before store commit listeners run, so a listener never inherits the invocation that caused
// its commit. An agent cannot set or forge it: it is established by the runtime's dispatch, not by a caller.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Json } from "@godspeedai/cognate-events";

export interface CallContext {
  /** An invocation made from inside a run, or one made through the service from outside any run. */
  readonly kind: "run-invocation" | "service-invocation";
  readonly capability: string;
  /** The invoking run, for a run invocation. */
  readonly runId?: string;
  /** The invoking run's last event when the call was made: ties the start to that invocation record. */
  readonly causationId?: string;
  readonly correlationId: string;
}

const contexts = new AsyncLocalStorage<CallContext | undefined>();

export function currentCallContext(): CallContext | undefined {
  return contexts.getStore();
}

export function runInCallContext<T>(context: CallContext, fn: () => T): T {
  return contexts.run(context, fn);
}

/** Run `fn` with no call context, whatever invoked the code that calls this. */
export function withoutCallContext<T>(fn: () => T): T {
  return contexts.run(undefined, fn);
}

/** The `startContext` metadata for a run's first event, or undefined when nothing was in progress. */
export function startContextMetadata(context: CallContext | undefined): Json | undefined {
  if (!context) return undefined;
  return {
    kind: context.kind,
    capability: context.capability,
    ...(context.runId !== undefined ? { runId: context.runId } : {}),
    ...(context.causationId !== undefined ? { causationId: context.causationId } : {}),
    correlationId: context.correlationId,
  };
}
