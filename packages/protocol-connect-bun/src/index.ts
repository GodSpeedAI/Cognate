// Serves RuntimeService on Bun.serve with authentication, payload limits, and a default deadline
// (spec §32). HTTP/1.1 only: unary + server streaming (DEBT-004).
import { createConnectRouter } from "@connectrpc/connect";
import type { ConnectRouter, ConnectRouterOptions, Transport } from "@connectrpc/connect";
import { createFetchHandler } from "@connectrpc/connect/protocol";
import { createConnectTransport } from "@connectrpc/connect-web";
import { registerRuntimeService } from "@godspeedai/cognate-protocol-connect";
import { parseTraceparent, type AssignmentAdmission, type Caller, type ParsedTraceparent, type RuntimeService } from "@godspeedai/cognate-runtime-api";

export { seaAssignmentAdmission, seaAssignmentAdmissionFromEnv, ENV_SEA_ASSIGNMENT_SOCKET, ENV_SEA_ASSIGNMENT_ACTOR, ENV_SEA_ASSIGNMENT_SEMANTIC_REF } from "./sea-admission.ts";
export type { SeaAdmissionOptions } from "./sea-admission.ts";

export interface ServeOptions {
  readonly service: RuntimeService;
  readonly authenticate: (headers: Headers) => Caller | undefined | Promise<Caller | undefined>;
  readonly assignmentAdmission?: AssignmentAdmission;
  readonly port?: number;
  readonly hostname?: string;
  readonly limits?: {
    /** Reject request bodies larger than this (default 1 MiB) with resource_exhausted. */
    readonly maxBodyBytes?: number;
    /** Reject JSON values nested deeper than this (default 32) with invalid_argument. */
    readonly maxJsonDepth?: number;
    /** Server-side deadline applied to unary calls without a shorter client deadline (default 30 s). */
    readonly defaultDeadlineMs?: number;
  };
}

export interface RuntimeServer {
  readonly url: string;
  stop(): Promise<void>;
}

const CONNECT_TIMEOUT_HEADER = "Connect-Timeout-Ms";

function connectErrorResponse(code: string, message: string, status: number): Response {
  return new Response(JSON.stringify({ code, message }), { status, headers: { "content-type": "application/json" } });
}

// Modeled on @connectrpc/connect-node's connectNodeAdapter: there is no first-party Bun adapter, so
// we index a ConnectRouter's UniversalHandlers by requestPath and bridge each to the Fetch API via
// the ready-made universal-handler↔fetch bridge (compatibility/phase0/connect/API_NOTES.md).
function createConnectFetchHandler(options: { routes: (router: ConnectRouter) => void } & ConnectRouterOptions): (req: Request) => Promise<Response> {
  const router = createConnectRouter(options);
  options.routes(router);
  const handlersByPath = new Map<string, (req: Request) => Promise<Response>>();
  for (const uHandler of router.handlers) {
    handlersByPath.set(uHandler.requestPath, createFetchHandler(uHandler, { httpVersion: "1.1" }));
  }
  return async (req: Request) => {
    const handler = handlersByPath.get(new URL(req.url).pathname);
    return handler ? handler(req) : new Response("not found", { status: 404 });
  };
}

/** Serve RuntimeService over the Connect protocol (HTTP/1.1: unary + server streaming; DEBT-004). */
export function serveRuntime(options: ServeOptions): RuntimeServer {
  const maxBodyBytes = options.limits?.maxBodyBytes ?? 1_048_576;
  const maxJsonDepth = options.limits?.maxJsonDepth ?? 32;
  const defaultDeadlineMs = options.limits?.defaultDeadlineMs ?? 30_000;

  const connectFetch = createConnectFetchHandler({
    routes(router) {
      registerRuntimeService(router, options.service, { authenticate: options.authenticate, maxJsonDepth, assignmentAdmission: options.assignmentAdmission });
    },
  });

  const server = Bun.serve({
    port: options.port ?? 0,
    hostname: options.hostname,
    async fetch(req) {
      const contentLength = req.headers.get("content-length");
      if (contentLength !== null) {
        const declared = Number(contentLength);
        if (Number.isFinite(declared) && declared > maxBodyBytes) {
          return connectErrorResponse("resource_exhausted", `request body exceeds maximum size of ${maxBodyBytes} bytes`, 429);
        }
      }

      let request = req;
      // SEA-Forge#142 (S2): extract the W3C `traceparent` header at the serving layer. A valid
      // form passes through to the Connect handler, which threads it into startRun/invoke; a
      // malformed header is stripped here so downstream never sees it — ignored, never a
      // failed request. Absent is untouched.
      const malformedTraceparent = request.headers.has("traceparent") && parseTraceparent(request.headers.get("traceparent")) === undefined;
      if (!request.headers.has(CONNECT_TIMEOUT_HEADER) || malformedTraceparent) {
        const headers = new Headers(request.headers);
        if (!headers.has(CONNECT_TIMEOUT_HEADER)) headers.set(CONNECT_TIMEOUT_HEADER, String(defaultDeadlineMs));
        if (malformedTraceparent) headers.delete("traceparent");
        request = new Request(request.url, { method: request.method, headers, body: request.body ?? undefined, duplex: request.body ? "half" : undefined } as RequestInit);
      }

      const response = await connectFetch(request);
      // Bun's fetch caches repeated identical unary POST responses (DEBT-027); the header protects
      // every client — including hand-rolled createConnectTransport calls without a fetch override.
      const headers = new Headers(response.headers);
      headers.set("cache-control", "no-store");
      return new Response(response.body, { status: response.status, headers });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    async stop() {
      await server.stop(true);
    },
  };
}

/** A fetch-based Connect transport usable from Bun and browsers.
 *
 * Bun's fetch caches repeated identical unary POST responses (observed on Bun 1.4.0: a client
 * re-reading a projection kept receiving its first response until the cache entry was bypassed;
 * recorded as DEBT-027), so this helper defaults to `cache: "no-store"` — a Bun runtime has no HTTP
 * cache to benefit from anyway. Pass `fetch` explicitly to override. */
export function connectTransport(baseUrl: string, options?: { readonly useBinaryFormat?: boolean }): Transport {
  const fetchNoCache = ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, { ...init, cache: "no-store" })) as typeof globalThis.fetch;
  return createConnectTransport({ baseUrl, useBinaryFormat: options?.useBinaryFormat ?? false, fetch: fetchNoCache });
}

/**
 * Test/dev authenticator: `Bearer <tenant>:<principalId>` (a user principal) or
 * `Bearer agent:<tenant>:<principalId>` (an agent principal, e.g. an assignment delegate the
 * SEA admission provider requires to be kind "agent"). Not for production use: identity stays
 * in transport authentication, never in the request payload (#129).
 */
export function devTokenAuthenticator(headers: Headers): Caller | undefined {
  const authorization = headers.get("authorization") ?? "";
  const agent = /^Bearer agent:([^:\s]+):([^:\s]+)$/.exec(authorization);
  if (agent) return { tenant: agent[1]!, actor: { id: agent[2]!, kind: "agent" } };
  const match = /^Bearer ([^:\s]+):([^:\s]+)$/.exec(authorization);
  return match ? { tenant: match[1]!, actor: { id: match[2]!, kind: "user" } } : undefined;
}

/**
 * Extract and validate the W3C `traceparent` header from request headers (SEA-Forge#142 S2):
 * the version-traceid-spanid-flags shape only. Valid yields `{ traceparent, traceId }` (the
 * trace-id part is what downstream fields carry); absent or malformed yields `undefined` —
 * the header is ignored, never a failed request. `serveRuntime` applies this on every
 * request (stripping malformed headers); the Connect handler re-reads the validated header.
 */
export function traceparentFromHeaders(headers: Headers): ParsedTraceparent | undefined {
  return parseTraceparent(headers.get("traceparent"));
}

export const devToken = (caller: Caller): string => `${caller.tenant}:${caller.actor.id}`;

/** Dev token for an agent principal (`agent:<tenant>:<principalId>`), counterpart of `devToken`. */
export const devAgentToken = (caller: Caller): string => `agent:${caller.tenant}:${caller.actor.id}`;
