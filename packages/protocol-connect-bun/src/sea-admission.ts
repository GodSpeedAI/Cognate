// Production AssignmentAdmission over SEA's SFWP private channel (WP-23, handoff §2.3).
//
// The Connect layer's assigned-start handler is delegate-only and re-checks everything this
// provider returns (assignmentBindingMatches, verifiedAssignmentMatches); this module resolves
// the current link and the approved inputs on the SEA server, never from the caller. Every
// deviation — wrong tenant, hidden or malformed answer, mismatched ref, a non-agent caller,
// an unreadable socket, a blown deadline — resolves to `undefined`/throws nothing: fail closed.
import {
  validateAssignment,
  type AssignmentAdmission,
  type Assignment,
  type Caller,
  type SeaAssignmentRef,
} from "@godspeedai/cognate-runtime-api";

/** `assignment_binding_get`'s answered binding, as SEA serves it (assignment-binding.v1). */
interface ServedBinding {
  readonly assignment: unknown;
  readonly link: { readonly link_id: string; readonly delegate: string; readonly delegator: string; readonly expires_at: string };
  readonly world_ref: string;
  readonly episode_kind: "evaluated" | "exploratory";
  /** SHA-256 over the binding's members: the `verified_assignment` revision verbatim (R1). */
  readonly binding_digest: string;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface SeaAdmissionOptions {
  /** Unix-socket path of the SEA cell's SFWP channel. */
  readonly endpoint: string;
  /** Principal this server authenticates as for the read (the delegate agent or the delegator). */
  readonly principal: { readonly actorId: string; readonly role: string };
  /** Cognate tenant entitled to a case (default: the case id). */
  readonly tenantOf?: (caseId: string) => string;
  /** Declared element the run addresses (`namespace::name`); CaseContext requires it. */
  readonly semanticRef: string;
  /** SOP role recorded on the run's case context (default `executor`). */
  readonly role?: string;
  /** Agent id the resolved assignment runs on (default: the link's delegate principal id). */
  readonly agentOf?: (binding: ServedBinding, assignment: Assignment) => string;
  /** Per-read deadline in ms (default 10 000). */
  readonly deadlineMs?: number;
  /** Transport override (tests); default: one NDJSON request per unix-socket connection. */
  readonly send?: (request: unknown) => Promise<unknown>;
}

/** One newline-delimited JSON request/response over a fresh unix socket. */
function ndjsonRequest(endpoint: string, request: unknown, deadlineMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    // Raw bytes accumulate until the newline and decode once: decoding per chunk would corrupt a
    // multibyte UTF-8 character split across chunk boundaries (#129). Once settled (deadline,
    // answer or error) the socket is closed and late data is ignored, so a silent peer cannot
    // retain the connection or grow the buffer after the read has failed.
    let pending = new Uint8Array(0);
    let settled = false;
    let live: { end(): void } | undefined;
    const finish = (settle: () => void, close = true) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (close) {
        try { live?.end(); } catch { /* already gone */ }
      }
      settle();
    };
    const timer = setTimeout(() => finish(() => reject(new Error("SFWP read deadline exceeded"))), deadlineMs);
    Bun.connect({
      unix: endpoint,
      socket: {
        open(socket) {
          if (settled) {
            try { socket.end(); } catch { /* already gone */ }
            return;
          }
          live = socket;
          socket.write(`${JSON.stringify(request)}\n`);
        },
        data(socket, chunk) {
          if (settled) return;
          const bytes = chunk instanceof Uint8Array ? chunk : new TextEncoder().encode(String(chunk));
          const merged = new Uint8Array(pending.length + bytes.length);
          merged.set(pending);
          merged.set(bytes, pending.length);
          pending = merged;
          const end = pending.indexOf(0x0a);
          if (end < 0) return;
          const line = new TextDecoder().decode(pending.slice(0, end));
          finish(() => {
            try {
              resolve(JSON.parse(line));
            } catch (error) {
              reject(new Error(`SFWP answer is not JSON: ${String(error)}`));
            }
          });
        },
        error(_socket, error) {
          finish(() => reject(error), false);
        },
      },
    }).catch((error) => finish(() => reject(error), false));
  });
}

/**
 * The production provider: `assignment_binding_get` resolves both ports from the same
 * authoritative read. `verify` maps the served link; `lookup` composes the assignment and its
 * case context from the binding (world and kind travel on it).
 */
export function seaAssignmentAdmission(options: SeaAdmissionOptions): AssignmentAdmission {
  const tenantOf = options.tenantOf ?? ((caseId: string) => caseId);
  const deadlineMs = options.deadlineMs ?? 10_000;
  const send = options.send ?? ((request: unknown) => ndjsonRequest(options.endpoint, request, deadlineMs));

  async function readBinding(caller: Caller, ref: SeaAssignmentRef): Promise<ServedBinding | undefined> {
    // Wrong tenant never reaches SEA: the binding would be hidden anyway.
    if (caller.tenant !== tenantOf(ref.caseId)) return undefined;
    // Assigned starts are delegate-only: the caller must be an agent principal.
    if (caller.actor.kind !== "agent") return undefined;
    let answer: unknown;
    try {
      answer = await send({
        verb: "assignment_binding_get",
        case_id: ref.caseId,
        assignment_id: ref.assignmentId,
        actor: { actor_id: options.principal.actorId, role: options.principal.role },
      });
    } catch {
      return undefined; // unreadable socket, malformed answer, blown deadline: fail closed
    }
    if (typeof answer !== "object" || answer === null) return undefined;
    const binding = (answer as { binding?: unknown }).binding;
    if (typeof binding !== "object" || binding === null) return undefined; // SEA's hidden answer carries no binding
    const served = binding as Partial<ServedBinding> & { assignment?: unknown };
    if (
      typeof served.link !== "object" || served.link === null ||
      typeof served.link.delegate !== "string" || typeof served.link.expires_at !== "string" ||
      typeof served.world_ref !== "string" ||
      (served.episode_kind !== "evaluated" && served.episode_kind !== "exploratory") ||
      typeof served.binding_digest !== "string" || !SHA256_HEX.test(served.binding_digest)
    ) {
      return undefined;
    }
    // The exact link, on the exact assignment, for this exact delegate.
    if (served.link.link_id !== ref.linkId) return undefined;
    if (caller.actor.id !== served.link.delegate) return undefined;
    const parsed = validateAssignment(served.assignment);
    if (!parsed.ok) return undefined;
    const assignment = parsed.value;
    if (
      assignment.assignment_id !== ref.assignmentId || assignment.case_id !== ref.caseId ||
      assignment.episode_ref !== ref.episodeRef
    ) {
      return undefined;
    }
    return { ...served, assignment } as unknown as ServedBinding & { assignment: Assignment };
  }

  return {
    async verify(caller, ref) {
      const served = await readBinding(caller, ref);
      if (!served) return undefined;
      return {
        ...ref,
        tenant: caller.tenant,
        delegate: { id: served.link.delegate, kind: "agent" as const },
        expiresAt: served.link.expires_at,
        bindingDigest: served.binding_digest,
        verifiedAssignment: { owner: "sea-forge", kind: "case_assignment", identity: ref.assignmentId, revision: served.binding_digest },
      };
    },
    async lookup(caller, ref) {
      const served = await readBinding(caller, ref);
      if (!served) return undefined;
      const assignment = served.assignment as Assignment;
      return {
        assignment,
        caseContext: {
          worldRef: served.world_ref,
          semanticRef: options.semanticRef,
          caseId: ref.caseId,
          planItemId: assignment.step_id,
          role: options.role ?? "executor",
          kind: served.episode_kind,
          episodeRef: ref.episodeRef,
          assignmentId: ref.assignmentId,
        },
        agent: options.agentOf ? options.agentOf(served, assignment) : served.link.delegate,
        // A plain JSON clone: the validated brief is data, not a live view of SEA's answer.
        input: { brief: JSON.parse(JSON.stringify(assignment.brief)) },
      };
    },
  };
}

/** Env names mirroring `governanceFromEnv` (runtime-bun `governance-env.ts`): same socket and actor variables. */
export const ENV_SEA_ASSIGNMENT_SOCKET = "COGNATE_SEA_FORGE_SOCKET";
export const ENV_SEA_ASSIGNMENT_ACTOR = "COGNATE_SEA_FORGE_ACTOR";
export const ENV_SEA_ASSIGNMENT_SEMANTIC_REF = "COGNATE_SEMANTIC_REF";

/**
 * Build the production provider from the environment (the standalone composition root's wiring,
 * #120 R8 Cognate half). Admission is independently opt-in: it wires only when BOTH the socket
 * and a semantic ref are set. A governance-only environment (socket set for `governanceFromEnv`,
 * no semantic ref) yields `undefined` here and must not break harness startup (#129) — assigned
 * starts then fail closed, exactly as when no admission is configured. The principal defaults
 * as in `governanceFromEnv`
 * (`cognate-service`/`service`); it must name an actor SEA entitles to read the binding (the
 * link's delegate or delegator).
 */
export function seaAssignmentAdmissionFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly semanticRef?: string; readonly role?: string; readonly tenantOf?: SeaAdmissionOptions["tenantOf"]; readonly deadlineMs?: number } = {},
): AssignmentAdmission | undefined {
  const endpoint = env[ENV_SEA_ASSIGNMENT_SOCKET]?.trim();
  if (!endpoint) return undefined;
  const semanticRef = options.semanticRef ?? env[ENV_SEA_ASSIGNMENT_SEMANTIC_REF]?.trim();
  if (!semanticRef) return undefined;
  const actorId = env[ENV_SEA_ASSIGNMENT_ACTOR]?.trim() || "cognate-service";
  return seaAssignmentAdmission({
    endpoint,
    principal: { actorId, role: "service" },
    semanticRef,
    ...(options.role ? { role: options.role } : {}),
    ...(options.tenantOf ? { tenantOf: options.tenantOf } : {}),
    ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
  });
}
