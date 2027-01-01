# From an Interaction Domain Model (`.sea`) to Cognate

Bridges a validated IDM in `.sea/interaction/` (see
`.agents/skills/deriving-interaction-domain-models/references/output-and-validation.md`) to Cognate
constructs. Paths are as in `cognate-api.md`.

## What the DomainForge adapter does

`packages/domainforge/src/index.ts` (npm `@godspeedai/cognate-domainforge`) links the
`@godspeedai/domainforge` native binding; it runs no CLI subprocess. The pinned binding version is
`BINDING` in `src/types.ts`.

- `loadSemanticProjection(source, { uri })` parses **one** module and returns
  `{ ok: true, projection } | { ok: false, error }`.
- `loadSemanticWorld({ entry, sources, worldName, registryContentHash? })` resolves a
  multi-module world and also returns `worldRef`. Use it whenever there are imports.
- A projection is read-only `SemanticObject`s (`{ ref, kind, name, namespace, fields }`) and
  `relations`. `mappingTable` lists every kind: Entity, Resource, Flow, Role, Relation, Instance,
  EntityInstance, Pattern, ConceptChange, Policy, Metric, Dimension, Unit, Mapping, Projection are
  mapped; `External` has no SEA declaration and is not.
- A `Policy` is a referenced constraint. It is never evaluated, and `bindCapabilities` refuses to
  bind it.
- `bindCapabilities(projection, bindings)` is the only path from a semantic object to a
  `CapabilityContract`. Nothing is inferred; an unknown id throws.
- `SemanticRegistry` archives projections by source digest. A rename is a new identity; record it
  with a reviewed `alias()`.

Nothing reads `.sea/interaction/` automatically. `cognate dev` reads `domain/**/*.sea`
(see `cli.md`).

## Mapping table

| IDM concept | Cognate construct | Status |
|---|---|---|
| Actor / role | `Role` semantic object; at run time `Caller.actor: Principal` | object enforced by the adapter; the principal mapping is convention |
| Intention / job | `AgentDefinition.id`, or a `correlationId` thread | convention |
| Affordance | `Requirement` | convention |
| Canonical journey | `AgentDefinition.run` (no model needed) plus a stable `correlationId` | convention |
| Journey step | `ctx.step` or `ctx.invoke` | convention |
| Capability / action | `CapabilityContract` from a `Component`, carrying `semanticRef` from `bindCapabilities` | explicit binding enforced; the `Component` is hand-written |
| State transition | an event type, or `state.changed` | convention |
| Resource / artifact | `Resource` semantic object for the modeled thing; `ctx.artifact` for a produced file | convention |
| Policy / authority | `.sea` `Policy` (read-only) versus kernel `Policy` and `ActionPolicy` you write to match it | convention |
| Human decision | `ctx.waitFor`, resolved with `resolveContinuation` | convention |
| External effect / payment | `CommitmentService` record (`packages/continuations/src/commitments.ts`) | convention |
| Outcome / evidence / settlement | run `output`, projections, artifacts, optional RealityTrace | you decide what counts as settlement |
| Failure / recovery | `InvocationFailure`, `InvocationFailedError`, `ContinuationClosedError`, `run.failed` | failure shape typed; handling is yours |
| Surface | Astryx `Approvals`, React hooks, frontend capability, protocol adapters | convention |

Only the read-only projection and explicit binding are enforced. Nothing checks that a program's
steps match the IDM's journey steps.

## Traceability rules

1. Name capability ids after the IDM ("approve refund" becomes `refund.approve`) and bind them so
   the contract carries `semanticRef`.
2. The runtime records that `semanticRef` on the `run.invocation` event
   (`packages/runtime-bun/src/executor.ts`), and `WaitSpec.semanticRef` on the wait events.
   `ctx.emit` takes no semantic reference.
3. One test file per canonical journey, named after it, asserting the events and the final output,
   artifact or commitment that the catalog names as settlement.
4. A passing test proves the code path ran, not that the settlement condition was observed. Record
   the observable evidence.
5. Update the IDM's `source-translation-map.md` when a capability id, event type or test name
   changes.
6. A changed `.sea` source has a new digest and therefore new refs. Do not silently repoint a
   capability at the new object; `SemanticRegistry.alias(from, to, { reviewedBy, meaningCheck })`.

## Worked example

Based on `examples/domainforge/index.ts`.

```ts
import { bindCapabilities, loadSemanticProjection, SemanticRegistry } from "@godspeedai/cognate-domainforge";

const source = `
Entity "Warehouse" in logistics
Entity "Factory" in manufacturing
Resource "Cameras" units in equipment
Flow "Cameras" from "Warehouse" to "Factory" quantity 10
`.trim();

const result = loadSemanticProjection(source, { uri: "example:///logistics.sea" });
if (!result.ok) throw new Error(JSON.stringify(result.error));

// No implicit capability. Bind exactly one, by hand, with provenance.
const [contract] = bindCapabilities(result.projection, [
  { semanticId: "logistics::Warehouse", capability: { id: "warehouse.read", version: "1.0.0" } },
]);
const registry = new SemanticRegistry();
registry.register(result.projection);
if (contract?.semanticRef) console.log(registry.resolve(contract.semanticRef).kind); // "resolved"
```

You still write the `Component` that provides `warehouse.read`.

## Gaps

- No CLI or adapter step wires `.sea/interaction/` to `domain/`. Decide (copy, link or import) and
  record it in the app's docs.
- There is no journey-test or settlement-gate tool; the rules above are this skill's convention.
