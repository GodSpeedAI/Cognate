// Convergent governed execution #206: the one owner-qualified reference shape and the one
// versioned surface contract shared by Workbench and Horizon. The contract, the trusted closed
// renderer dispatch and the reference reader live in this package; the reference shape lives in
// @godspeedai/cognate-kernel-api and is consumed here.
//
// Rendered with renderToString only (no happy-dom): this file must not register or unregister the
// global DOM, because `bun test` runs every file in one process and setup-dom.ts's registration is
// owned by surfaces.test.tsx (see the comment there).
import { describe, expect, test } from "bun:test";
import { Theme } from "@astryxdesign/core";
import { neutralTheme } from "@astryxdesign/theme-neutral";
import type { SemanticRef } from "@godspeedai/cognate-kernel-api";
import { renderToString } from "react-dom/server";
import {
  HISTORICAL_SCHEMA_VERSIONS,
  LIVE_SCHEMA_VERSIONS,
  SURFACE_SCHEMA_VERSION,
  readSurface,
  referenceKey,
  resolveReference,
  surfaceBlockKinds,
  surfaceRevision,
  type ReferenceReader,
  type SurfaceProjection,
} from "../src/semantic-surface.ts";
import { SurfaceView } from "../src/surface-renderers.tsx";

const fixture = async (name: string): Promise<unknown> =>
  Bun.file(new URL(`./fixtures/${name}`, import.meta.url)).json();

const render = (node: React.ReactNode): string =>
  renderToString(<Theme theme={neutralTheme} mode="light">{node}</Theme>);

const pinnedRef = (revision: string): SemanticRef => ({
  namespace: "acme",
  id: "acme::Observation/refl-1",
  kind: "observation",
  source: { uri: "realitytrace://acme/obs/refl-1", digest: `sha256:${"a".repeat(64)}` },
  projectionVersion: "1",
  owner: "acme",
  materialKind: "observation",
  materialId: "refl-1",
  anchor: "line-12",
  selector: { mode: "pinned", revision },
});

const liveRef = (): SemanticRef => ({
  namespace: "acme",
  id: "acme::Observation/refl-1",
  kind: "observation",
  source: { uri: "realitytrace://acme/obs/refl-1", digest: `sha256:${"a".repeat(64)}` },
  projectionVersion: "1",
  owner: "acme",
  materialKind: "observation",
  materialId: "refl-1",
  selector: { mode: "live" },
});

describe("#206 reference selector (live vs pinned)", () => {
  test("a live reference resolves the value current at read time, again on each read", async () => {
    let latest = "rev-1";
    const reader: ReferenceReader = {
      read: ({ selector }) => ({ status: "resolved", revision: selector.mode === "live" ? latest : "unused", digest: "sha256:x", value: { current: latest } }),
    };
    const first = await resolveReference(liveRef(), reader);
    latest = "rev-2";
    const second = await resolveReference(liveRef(), reader);
    expect(first).toMatchObject({ status: "resolved", revision: "rev-1" });
    expect(second).toMatchObject({ status: "resolved", revision: "rev-2" });
  });

  test("a pinned reference resolves exactly its pinned revision, even after the live value moves", async () => {
    let latest = "rev-9";
    const reader: ReferenceReader = {
      read: ({ selector }) => ({ status: "resolved", revision: selector.mode === "pinned" && "revision" in selector ? selector.revision : latest, digest: "sha256:x", value: null }),
    };
    latest = "rev-10";
    expect(await resolveReference(pinnedRef("rev-7"), reader)).toMatchObject({ status: "resolved", revision: "rev-7" });
    expect(await resolveReference(liveRef(), reader)).toMatchObject({ status: "resolved", revision: "rev-10" });
  });

  test("a pinned reference may carry an immutable digest selector instead of a revision", async () => {
    const seen: string[] = [];
    const reader: ReferenceReader = {
      read: ({ selector }) => {
        seen.push(selector.mode === "pinned" && "digest" in selector ? selector.digest : "");
        return { status: "resolved", revision: "ignored", digest: selector.mode === "pinned" && "digest" in selector ? selector.digest : "", value: null };
      },
    };
    const ref: SemanticRef = { ...liveRef(), selector: { mode: "pinned", digest: `sha256:${"b".repeat(64)}` } };
    const result = await resolveReference(ref, reader);
    expect(result).toMatchObject({ status: "resolved", digest: `sha256:${"b".repeat(64)}` });
    expect(seen).toEqual([`sha256:${"b".repeat(64)}`]);
  });

  test("a reference without stable material identity resolves as an explicit unavailable", async () => {
    const reader: ReferenceReader = { read: () => ({ status: "resolved", revision: "r", digest: "d", value: null }) };
    const bare: SemanticRef = { namespace: "acme", id: "acme::Thing/x", source: { uri: "u", digest: "d" }, projectionVersion: "1" };
    const result = await resolveReference(bare, reader);
    expect(result).toMatchObject({ status: "unavailable", reason: "incomplete_reference" });
  });
});

describe("#206 surface contract and closed renderer dispatch", () => {
  test("the current envelope renders through the package's trusted block dispatch", async () => {
    const outcome = readSurface(await fixture("surface-current.v2.json"));
    expect(outcome.status).toBe("ok");
    if (outcome.status !== "ok") throw new Error("unreachable");
    const html = render(<SurfaceView envelope={await fixture("surface-current.v2.json")} />);
    expect(html).toContain("Settlement accepted for criterion C-1.");
    expect(html).toContain("Qualified observation verified.");
    expect(html).toContain("realitytrace");
    expect(outcome.view.operations.map((operation) => operation.id)).toEqual(["evidence.why", "evidence.open"]);
  });

  test("the renderer dispatch is closed to the package's own block kinds", () => {
    expect(surfaceBlockKinds()).toEqual(["text", "callout", "keyValues", "reference"]);
  });

  test("capability content cannot select a renderer: an injected renderer field is rejected, never dispatched", async () => {
    const envelope = {
      schemaVersion: SURFACE_SCHEMA_VERSION,
      surfaceId: "surface.evil",
      owner: "acme",
      references: [],
      blocks: [{ kind: "text", text: "<b>hi</b>", renderer: "RawHtml" }],
      operations: [],
    };
    const outcome = readSurface(envelope);
    expect(outcome.status).toBe("unavailable");
    expect(outcome.status === "unavailable" && outcome.reason).toBe("malformed");
    const html = render(<SurfaceView envelope={envelope} />);
    // The block is rejected before dispatch, so no renderer runs and the value is never injected as
    // markup; the only trace of it is the escaped historical payload.
    expect(html).not.toContain("<b>hi</b>");
    expect(html).toContain("&lt;b&gt;hi&lt;/b&gt;");
  });

  test("the trusted text renderer escapes block content rather than injecting markup", async () => {
    const envelope = { schemaVersion: SURFACE_SCHEMA_VERSION, surfaceId: "surface.escape", owner: "acme", references: [], blocks: [{ kind: "text", text: "<script>alert(1)</script>" }], operations: [] };
    const html = render(<SurfaceView envelope={envelope} />);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  test("placement and attention are outside the immutable surface revision", async () => {
    const envelope = await fixture("surface-current.v2.json");
    const same = structuredClone(envelope);
    expect(surfaceRevision(envelope as never)).toBe(surfaceRevision(same as never));
    const withPlacement = { ...(envelope as Record<string, unknown>), placement: { pane: "viewer", slot: 2 }, attention: { principal: "operator" } };
    expect(readSurface(withPlacement).status).toBe("unavailable");
  });
});

describe("#206 source labels and badges come from the governed record projection", () => {
  test("a governed projection supplies the surface source label and badge", async () => {
    const envelope = await fixture("surface-current.v2.json");
    const projection: SurfaceProjection = { surface: { label: "SEA-Forge settlement", badge: "settled" } };
    const outcome = readSurface(envelope, projection);
    expect(outcome.status).toBe("ok");
    if (outcome.status !== "ok") throw new Error("unreachable");
    expect(outcome.view.source).toEqual({ label: "SEA-Forge settlement", badge: "settled" });
    const html = render(<SurfaceView envelope={envelope} projection={projection} />);
    expect(html).toContain("SEA-Forge settlement");
    expect(html).toContain("settled");
  });

  test("with no governed projection the surface carries no source badge", async () => {
    const envelope = await fixture("surface-current.v2.json");
    const outcome = readSurface(envelope);
    expect(outcome.status).toBe("ok");
    if (outcome.status !== "ok") throw new Error("unreachable");
    expect(outcome.view.source.badge).toBeUndefined();
  });

  test("capability content cannot set a source badge", async () => {
    const envelope = {
      schemaVersion: SURFACE_SCHEMA_VERSION,
      surfaceId: "surface.badge-forgery",
      owner: "acme",
      references: [],
      blocks: [{ kind: "text", text: "body", badge: "verified" }],
      operations: [],
    };
    const outcome = readSurface(envelope, { surface: { label: "governed" } });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.status === "unavailable" && outcome.reason).toBe("malformed");
  });
});

describe("#206 unsupported and malformed material renders visibly with a historical read path", () => {
  test("an unknown schema version renders as visible unavailable material with the raw payload retained", async () => {
    const envelope = { schemaVersion: "cognate.surface/99", surfaceId: "surface.future", owner: "acme", references: [], blocks: [], operations: [] };
    const outcome = readSurface(envelope);
    expect(outcome.status).toBe("unavailable");
    if (outcome.status !== "unavailable") throw new Error("unreachable");
    expect(outcome.reason).toBe("unsupported_version");
    expect(outcome.historic).toEqual(envelope);
    const html = render(<SurfaceView envelope={envelope} />);
    expect(html).toContain("unavailable");
    expect(html.toLowerCase()).toContain("cognate.surface/99");
    expect(html).toContain("surface.future");
  });

  test("malformed data renders as visible unavailable material, never an error or a blank", () => {
    const envelope = { schemaVersion: SURFACE_SCHEMA_VERSION, surfaceId: "surface.broken", owner: "acme", references: [], blocks: "not-an-array", operations: [] };
    const outcome = readSurface(envelope);
    expect(outcome.status).toBe("unavailable");
    expect(outcome.status === "unavailable" && outcome.reason).toBe("malformed");
    const html = render(<SurfaceView envelope={envelope} />);
    expect(html).toContain("unavailable");
    expect(html).toContain("surface.broken");
  });

  test("a non-object payload still reads as unavailable material rather than throwing", () => {
    expect(readSurface("nope").status).toBe("unavailable");
    expect(() => render(<SurfaceView envelope={"nope"} />)).not.toThrow();
  });
});

describe("#206 current, adjacent and historical fixtures", () => {
  test("current, adjacent and historical envelopes all read successfully", async () => {
    for (const name of ["surface-current.v2.json", "surface-adjacent.v1.json", "surface-historical.v0.json"]) {
      expect(readSurface(await fixture(name)).status, name).toBe("ok");
    }
  });

  test("a historical envelope still renders after the contract advances", async () => {
    // The live contract is at /2; /1 is the adjacent live reader and /0 was superseded but retained.
    expect(SURFACE_SCHEMA_VERSION).toBe("cognate.surface/2");
    expect(LIVE_SCHEMA_VERSIONS).toContain("cognate.surface/1");
    expect(HISTORICAL_SCHEMA_VERSIONS).toContain("cognate.surface/0");
    const historical = await fixture("surface-historical.v0.json");
    const outcome = readSurface(historical);
    expect(outcome.status).toBe("ok");
    if (outcome.status !== "ok") throw new Error("unreachable");
    expect(outcome.view.schemaVersion).toBe(SURFACE_SCHEMA_VERSION);
    expect(outcome.view.blocks.map((block) => block.kind)).toEqual(["text", "callout"]);
    const html = render(<SurfaceView envelope={historical} />);
    expect(html).toContain("Legacy surface body.");
    expect(html).toContain("Preserved history.");
  });

  test("reference identity is stable across the owner, material kind, id and anchor", () => {
    expect(referenceKey(pinnedRef("rev-1"))).toBe("acme:observation:refl-1#line-12");
  });
});
