import type { ExecOptions } from "./types.ts";

/**
 * Asks `beforeSend`, for a provider whose wait for a connection or session is over. Send only on "send":
 * an abort or the time limit ends the asking, and a yes that arrives after that changes nothing.
 * A rejection of `beforeSend` is passed on.
 */
export async function askBeforeSend(options: ExecOptions | undefined, timeoutMs: number): Promise<"send" | "aborted" | "timedOut"> {
  const { signal, beforeSend } = options ?? {};
  if (signal?.aborted) return "aborted";
  if (!beforeSend) return "send";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = () => {};
  try {
    // Listening starts before the asking, which may itself abort.
    const ended = new Promise<"aborted" | "timedOut">((resolve) => {
      onAbort = () => resolve("aborted");
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => resolve("timedOut"), timeoutMs);
    });
    return await Promise.race([ended, beforeSend().then(() => (signal?.aborted ? "aborted" as const : "send" as const))]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
