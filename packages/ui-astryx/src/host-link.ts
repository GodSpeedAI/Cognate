import { useEffect, useMemo } from "react";
import type { NotebookEndpoint } from "./notebook-client.ts";

/** One connection to a host. What it answered belongs to it. */
export type HostLink = { readonly url: string | undefined; readonly token: string | undefined; live: boolean; turn: number };
/**
 * The connection an endpoint stands for. A new address, credential or owner is a new connection: what the old one
 * said is kept with the old one, and an answer that arrives after the change finds `live` false and is dropped.
 */
export function useHostLink(endpoint: NotebookEndpoint | undefined): HostLink {
  const url = endpoint?.url, token = endpoint?.token, owner = endpoint?.principal;
  const link = useMemo<HostLink>(() => ({ url, token, live: true, turn: 0 }), [url, token, owner]);
  useEffect(() => { link.live = true; return () => { link.live = false; }; }, [link]);
  return link;
}
export const MOVED = "The connection changed before the answer came. Look at the record before you try again.";
