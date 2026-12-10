import type { Json, StoredEvent } from "@godspeedai/cognate-events";

/** Read access to projection state inside a batch; reflects writes made earlier in the same batch. */
export interface ProjectionState {
  get(key: string): Json | undefined;
}

export interface ProjectionWrite {
  readonly key: string;
  /** `null` deletes the key. */
  readonly value: Json | null;
}

/**
 * The standing of an event, in the vocabulary SEA-Forge's RealityTrace already uses for its own security
 * records (SEA-Forge `crates/sea-forge-realitytrace/src/lib.rs:332-356`), so one record read in either place
 * means the same thing. `claim` establishes nothing; `legacy` cannot be established from what was recorded.
 *
 * The tuple is the single definition of the vocabulary: the union is derived from it, so adding a standing is one
 * edit rather than three.
 */
export const STANDINGS = ["decision", "enforcement", "observation", "claim", "legacy"] as const;
export type Standing = (typeof STANDINGS)[number];

/**
 * A deterministic derivation from events (spec §11). `apply` must depend only on the event and state:
 * nondeterministic inputs (clock, randomness, model output, remote responses) must already be recorded as events.
 */
export interface Projection {
  readonly name: string;
  /** Code version; a stored checkpoint with another version must be rebuilt, never silently reinterpreted. */
  readonly version: string;
  /**
   * `standing` is the runtime's own record of the event's origin, read from the metadata it wrote when it decided
   * the append. A projection that establishes state from an event is expected to refuse anything that is not
   * `decision` or `enforcement` — including `undefined`, which means the event carries no authority context and
   * must not be treated as authoritative. Absent only for records written before the runtime recorded standing.
   */
  apply(
    event: StoredEvent,
    state: ProjectionState,
    standing?: Standing,
  ): readonly ProjectionWrite[] | Promise<readonly ProjectionWrite[]>;
  /**
   * Evidence-only receipt for a `claim`-standing event, under an enforcement-required runner. The runner
   * gives a claim to `record` and never to `apply`: the producer may assert the event but may not establish
   * the state it describes. `record` may write evidence rows; it cannot establish authoritative state.
   * A projection without `record` does not receive claim events at all.
   */
  record?(
    event: StoredEvent,
    state: ProjectionState,
    standing?: Standing,
  ): readonly ProjectionWrite[] | Promise<readonly ProjectionWrite[]>;
}

export type CatchUpResult =
  | {
      readonly status: "ok";
      readonly position: number;
      readonly applied: number;
      /** Claim-standing events handed to `record` in this run (enforcement-required runners). */
      readonly recorded?: number;
      /** Refused events (legacy, or no authority context) that reached neither `apply` nor `record` in this run. */
      readonly refused?: number;
    }
  | { readonly status: "error"; readonly position: number; readonly error: { readonly position: number; readonly eventId: string; readonly message: string } }
  | { readonly status: "rebuild_required"; readonly storedVersion: string };
