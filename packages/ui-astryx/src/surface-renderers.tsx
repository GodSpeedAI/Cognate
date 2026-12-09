// Trusted rendering for the surface contract in ./semantic-surface.ts. The dispatch below is a
// module-private, closed table: a block is validated first, then rendered by its validated `kind`.
// Capability-supplied content can never name a renderer, and source labels/badges arrive only from
// the governed projection, never from block content.
import { Card, CodeBlock, Text } from "@astryxdesign/core";
import type { ReactNode } from "react";
import type { SurfaceBlock, SurfaceBlockKind, SurfaceProjection, SurfaceReadOutcome, SurfaceViewModel } from "./semantic-surface.ts";
import { readSurface } from "./semantic-surface.ts";

interface RenderContext {
  readonly view: SurfaceViewModel;
}

const DISPATCH: Readonly<Record<SurfaceBlockKind, (block: SurfaceBlock, context: RenderContext) => ReactNode>> = {
  text: (block) => (block.kind === "text" ? <Text>{block.text}</Text> : null),
  callout: (block) =>
    block.kind === "callout" ? (
      <Card>
        <Text weight="semibold">{calloutTitle(block.tone)}</Text>
        <Text>{block.text}</Text>
      </Card>
    ) : null,
  keyValues: (block) =>
    block.kind === "keyValues" ? (
      <Card>
        {block.entries.map((entry) => (
          <Text key={entry.key}>{`${entry.key}: ${entry.value}`}</Text>
        ))}
      </Card>
    ) : null,
  reference: (block) => (block.kind === "reference" ? <Text>{block.label}</Text> : null),
};

function calloutTitle(tone: string): string {
  switch (tone) {
    case "success":
      return "Verified";
    case "warning":
      return "Warning";
    case "danger":
      return "Attention";
    case "info":
      return "Note";
    default:
      return "Info";
  }
}

function renderBlock(block: SurfaceBlock, context: RenderContext): ReactNode {
  return DISPATCH[block.kind](block, context);
}

/** Render one validated surface revision. Placement and attention are the host's, not the envelope's. */
export function SurfaceView({ envelope, projection }: { readonly envelope: unknown; readonly projection?: SurfaceProjection }): ReactNode {
  const outcome = readSurface(envelope, projection ?? {});
  return outcome.status === "ok" ? <SurfaceMaterial view={outcome.view} /> : <SurfaceUnavailable outcome={outcome} />;
}

function SourceBadge({ label, badge }: { readonly label: string; readonly badge?: string }): ReactNode {
  return (
    <Text>
      {badge === undefined ? label : `${label} · ${badge}`}
    </Text>
  );
}

function SurfaceMaterial({ view }: { readonly view: SurfaceViewModel }): ReactNode {
  const context: RenderContext = { view };
  return (
    <Card>
      <SourceBadge label={view.source.label} {...(view.source.badge === undefined ? {} : { badge: view.source.badge })} />
      {view.blocks.map((block, index) => (
        <div key={`${view.surfaceId}:${index}`}>{renderBlock(block, context)}</div>
      ))}
      {view.operations.length === 0 ? null : <Text>{view.operations.map((operation) => `${operation.label} (${operation.referentKind})`).join(" · ")}</Text>}
    </Card>
  );
}

/** Visible unavailable material: never an error, never blank, always with a safe historical read. */
function SurfaceUnavailable({ outcome }: { readonly outcome: Extract<SurfaceReadOutcome, { status: "unavailable" }> }): ReactNode {
  const surfaceId = readSurfaceId(outcome.historic);
  return (
    <Card>
      <Text weight="semibold">Material unavailable</Text>
      <Text>{reasonText(outcome)}</Text>
      {surfaceId === null ? null : <Text>{`Surface: ${surfaceId}`}</Text>}
      <details>
        <summary>Historical payload</summary>
        <CodeBlock code={JSON.stringify(outcome.historic ?? null, null, 2) ?? "null"} language="json" />
      </details>
    </Card>
  );
}

function reasonText(outcome: Extract<SurfaceReadOutcome, { status: "unavailable" }>): string {
  return outcome.reason === "unsupported_version" ? `Unsupported schema version ${outcome.schemaVersion ?? "unknown"}` : "Malformed surface data";
}

function readSurfaceId(historic: unknown): string | null {
  return typeof historic === "object" && historic !== null && !Array.isArray(historic) && typeof (historic as Record<string, unknown>).surfaceId === "string"
    ? ((historic as Record<string, unknown>).surfaceId as string)
    : null;
}
