# @godspeedai/cognate-ui-astryx

Reference chat-application surfaces for Cognate, built with the [Astryx](https://www.npmjs.com/package/@astryxdesign/core) design system: an application shell, chat panel, approval cards, artifact viewer, and run/state inspectors, with light/dark theming included.

**When to use this package:** you want a working, accessible Cognate UI out of the box, or a concrete reference while composing your own. It is a renderer, not the ontology — everything here composes [`@godspeedai/cognate-react`](https://www.npmjs.com/package/@godspeedai/cognate-react) hooks and Cognate types only, so swapping the design system means replacing this package and nothing else. For bindings without components, use `@godspeedai/cognate-react` directly.

## Installation

```sh
bun add @godspeedai/cognate-ui-astryx
```

Requires [Bun](https://bun.sh) >= 1.4.0 and **React 19.3.0** with **react-dom 19.3.0** (both declared as peer dependencies). Astryx itself (`@astryxdesign/core`, `@astryxdesign/theme-neutral`) is a regular dependency. The packages ship Bun-native TypeScript source; if you type-check outside Bun, add `@types/bun` and `@types/node`.

## Quick start

```tsx
import { useState } from "react";
import { createClient } from "@godspeedai/cognate-client";
import { CognateProvider } from "@godspeedai/cognate-react";
import { Approvals, ChatPanel, CognateShell, RunInspector } from "@godspeedai/cognate-ui-astryx";

const client = createClient({ service: runtime.service, caller }); // runtime from @godspeedai/cognate-runtime-bun

function App() {
  const [runId, setRunId] = useState<string>();
  return (
    <CognateProvider client={client}>
      <CognateShell title="Support copilot">
        <ChatPanel agent="agent.support" placeholder="Ask about a refund" onRunStarted={setRunId} />
        <Approvals runId={runId} />
        <RunInspector runId={runId} />
      </CognateShell>
    </CognateProvider>
  );
}
```

Type a message and the panel starts a run of the agent; streamed assistant text appears as it is emitted; approval-style continuations render as Approve/Reject cards that resolve through the client; the inspector follows status, open continuations, and artifacts. The shell works under server-side rendering (`renderToString` produces the accessible markup in light and dark modes) and hydrates against a live runtime.

## Surfaces

| Component | Purpose |
| --- | --- |
| `CognateShell({ title, mode?, onModeChange?, children })` | Astryx theme wrapper with a header (title, light/dark toggle) and main region; stamps `data-cognate-theme` on its root |
| `ChatPanel({ agent, placeholder?, onRunStarted? })` | message form that starts runs via `useAgent`; shows the streamed reply |
| `ApprovalCard({ continuation, onResolve })` | one continuation's type and payload with Approve/Reject buttons |
| `Approvals({ runId })` | all open approval-style continuations of a run as cards, resolved through `useContinuations` |
| `ArtifactViewer({ artifactId })` | `text/*` as text, JSON objects as an accessible key/value table, anything else as a download link |
| `RunInspector({ runId })` | status, error, open-continuation and artifact counts |
| `StateInspector({ runId })` | the run's derived shared state as formatted JSON |

## Shared surface contract

Beyond the fixed chat/artifact surfaces above, this package carries the one versioned surface contract that Cognate's products share, and the trusted renderer dispatch for it. Placing it here keeps *what* to render (data) separate from *where* (placement) and from *who says so* (the governed record projection).

```tsx
import { readSurface, SurfaceView } from "@godspeedai/cognate-ui-astryx";

// A surface envelope is data: a schema version, stable surface identity, owner, bounded blocks,
// references and declared operations. The projection carries governed source labels/badges.
const outcome = readSurface(envelope, { surface: { label: "SEA-Forge settlement", badge: "settled" } });
outcome.status; // "ok" | "unavailable"

<SurfaceView envelope={envelope} projection={projection} />;
```

- **`readSurface(envelope, projection?)`** validates an envelope into a view model or into visible unavailable material. It never throws and never renders blank.
- **`SurfaceView({ envelope, projection? })`** renders through a closed, module-private dispatch keyed by the validated block kind. Capability content cannot name a renderer, and source labels/badges come only from the governed projection — a smuggled `renderer` or `badge` field is rejected as malformed.
- **Versioning** — `SURFACE_SCHEMA_VERSION` is the written version; `LIVE_SCHEMA_VERSIONS` is the current plus adjacent version the live reader accepts; `HISTORICAL_SCHEMA_VERSIONS` are superseded versions whose readers are retained, so a historical envelope still renders after the contract advances. An unknown version or malformed payload renders as visible unavailable material with its raw payload kept for a safe historical read.
- **References** — an envelope carries owner-qualified `SemanticRef` values. `resolveReference(ref, reader)` resolves a `live` reference as of the authorised read and a `pinned` reference to exactly its revision or digest. Placement (`SurfacePlacement`) and attention (`AttentionState`) are separate from the immutable revision (`surfaceRevision`), so moving a surface never changes what it is.

## Serving the stylesheets

Astryx ships pre-compiled CSS (no style build step). `stylesheetPaths()` from the `./styles` subpath resolves the absolute paths of the two stylesheets a host page must link or serve:

```ts
import { stylesheetPaths } from "@godspeedai/cognate-ui-astryx/styles";

for (const path of stylesheetPaths()) registerStylesheet(path); // host-app specific
```

Without those stylesheets the components render and function, but not with Astryx's intended look.

## Limitations

- These are reference surfaces, not a component framework: there is no public theming API beyond Astryx's own `Theme`/`mode` mechanism surfaced by `CognateShell`.
- The chat panel covers one agent and the latest run's text; multi-run conversation views are yours to compose with `@godspeedai/cognate-react` hooks.
- Only text, JSON-object, and download-link artifact rendering is provided.

## Related packages

- [`@godspeedai/cognate-react`](https://www.npmjs.com/package/@godspeedai/cognate-react) — the hooks every surface here is built from.
- [`@godspeedai/cognate-client`](https://www.npmjs.com/package/@godspeedai/cognate-client) — the headless client underneath.
- [`@godspeedai/cognate-profile-copilot`](https://www.npmjs.com/package/@godspeedai/cognate-profile-copilot) — a composed application profile that ships these surfaces.
- [`@godspeedai/cognate`](https://www.npmjs.com/package/@godspeedai/cognate) — the SDK umbrella.

## License

Apache-2.0

## Exploratory composition

`CompositionWorkspace` is exported from the package and the `/composition` subpath. Serve `cobaltCss` and `compositionCss` from `/styles` in the application's stylesheet. Pass a stable local scope and only sources the current observer is entitled to see. Trusted host React views are resolved by ID. Source views are never serialized. Local edits are presentation state and do not dispatch runtime operations. Agent text requires explicit review and retains its source identifier.

The current implementation targets a single operator per local browser profile. Keep it out of shared profiles. A named notebook contains a material list, Freeform placements and exploratory links, a route and ordered Flow references. Split panes share one book and undo history. Navigation is independent. Uploaded images are snapshots and count toward browser storage limits. Ordinary file references keep the workspace path. This feature is not a synchronization or settlement service.

Before publication use `bash packages/ui-astryx/stage-composition.sh ../Horizon ../cognate-workbench` from Cognate with disposable consumer installs only. See Workbench's `scripts/composition.md` for a full integration run.

### What the workspace offers

`Workspace` is one notebook with two views. Freeform is the canvas and Flow is the document. An item keeps its identity, source and connections in both.

- **Sources.** An excerpt from a file or a page keeps its path or address, its revision and the place it came from. **Open source** shows the real file beside the notebook.
- **Models.** Notes and named connections become a DomainForge model with **Make a model**. DomainForge says whether it is valid. It exports to RDF, CALM, ArchiMate and BPMN.
- **Checks.** A note labelled Claim can be checked against a file. The host passes the question to RealityTrace, which records what the file says. A finding shows what was found. It does not show that the claim is right.
- **Artifacts.** The Artifacts panel shows what SEA-Forge has recorded and the stage changes its gates allow. Nothing here changes a stage. The host asks SEA-Forge, and the panel shows the answer.
- **Agents.** **Ask** sends the selected items. What comes back is a draft: connections stay dashed until a person confirms them.

A host turns each of these on by passing its port (`semantics`, `checks`, `artifacts`, `onDiscuss`, `saveMarkdown`). Without `checks`, `artifacts` or `onDiscuss` the control is not drawn. Without `semantics`, **Make a model** still drafts a model, but nothing checks it. Without `saveMarkdown`, **Save as Markdown** downloads the document.

### Personal surfaces

A personal surface changes how an app looks and what it shows for one person. It is JSON, checked against the parts, actions and lists that the host names. It cannot run code, load a file or change what needs approval.

An agent proposes a surface in a `surface` block. The person sees it at once with **Try it**, then **Keep** or **Stop trying**. Kept surfaces are listed under **Config**, where they can be paused, changed, stepped back or removed. A capability can carry a surface too. It is offered and never switched on by itself.

Use `usePersonalSurfaces` in the app, `serveSurfaces` on the server and `surfaceGuide` to tell an agent what the host allows.

### Secondary panes and source excerpts

The composition entry point exports Workbench’s `PaneHeader`, `ResizeHandle`, `CodeView`, the shared `SourceReader` and `useDeviceFiles`. Keep the device hook mounted above any conditional tab portal. Keep handles in memory. These objects convey a browser-mediated file choice and must never be serialized into notebook data, provided by a model or substituted for host access checks.

Wire `reveal` to the host Files tab and pass a fresh `fileSelection` with a consume callback for each insert. The active split pane receives the excerpt. The existing Highlight stores the captured text, a half-open UTF-16 range and a SHA-256 digest over the text representation. Browser device text normalizes newlines to LF. Workbench tree references retain their workspace path. Device excerpts attach the full read-only text revision for offline examination, as indicated before insertion. A notebook can therefore contain sensitive source text beyond the selected passage. Discuss serializes only the selected passage and locator. A digest detects change, it does not attest source authenticity.

Reader preserves the current edit draft and displays the saved revision. A save checks the original decoded bytes again after acquiring write permission, writes through the selected handle and reads back the result. This is optimistic conflict protection. The browser offers no atomic compare-and-swap against other programs. Revert discards the in-memory draft. Access to a workspace tree or a saved attachment never grants disk write permission.

## File Explorer

Import ExplorerPane and the ExplorerFsPort types from the explorer subpath and include explorerCss from styles. The host passes authenticated roots, a provider and a stable persistenceKey scoped by the current workspace and execution environment. Declare only actual provider capabilities. Read-only workspace resources stay read-only regardless of device permission. The pane owns tab order, tree navigation, a virtualized viewport and in-memory drafts. Keep it mounted across shell tab changes. It uses the shared SourceReader and CodeView. Opening a scoped passage requires the matching root and environment. Device folder handles live only for this session.

The browser provider asks for read access on mount and write access on the first mutation. It supports creating, copying, saving and removing files and creating or removing empty directories. It deliberately does not implement a move by recursively copying and deleting the source. Restore content through the provider, never from the tab metadata cache. See THIRD_PARTY_VSCODE.md for upstream references and the MIT notice.
