// Server only. The host supplies its authenticated operator and workspace, never the browser.
import type { DurableStore } from "@godspeedai/cognate-events";
import { decode } from "./composition.ts";

const collection = "cognate-composition-v1";
export type Owner = { tenant: string; operator: string; scope: string };
export function notebookId(owner: Owner, name: string) {
  return JSON.stringify([owner.tenant, owner.operator, owner.scope, name]);
}

export async function putNotebook(store: DurableStore, owner: Owner, name: string, raw: string, version: number) {
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 128 ||
    typeof raw !== "string" ||
    raw.length > 8_000_000 ||
    !Number.isSafeInteger(version) ||
    version < 0
  )
    throw Error("Invalid notebook");
  decode(raw);
  const id = notebookId(owner, name);
  await store.commit({
    appends: [],
    records: [{ collection, id, expectedVersion: version, value: { ...owner, name, raw } }],
  });
  return version + 1;
}

export async function serveNotebooks(request: Request, store: DurableStore, owner: Owner) {
  const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
  if (request.method === "GET") {
    const rows = await store.listRecords(collection, { tenant: owner.tenant });
    return Response.json(
      rows
        .filter(
          ({ value }) =>
            value.tenant === owner.tenant && value.operator === owner.operator && value.scope === owner.scope,
        )
        .map(({ version, value }) => ({ version, name: value.name, raw: value.raw })),
      { headers },
    );
  }
  if (request.method !== "POST" || request.headers.get("content-type") !== "application/json")
    return new Response(null, { status: 415, headers });
  try {
    const { name, raw, version } = (await request.json()) as { name: string; raw: string; version: number };
    const next = await putNotebook(store, owner, name, raw, version);
    return Response.json({ version: next }, { headers });
  } catch {
    return new Response(null, { status: 409, headers });
  }
}
