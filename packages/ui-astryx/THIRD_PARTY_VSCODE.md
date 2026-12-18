# Upstream Provenance & Third-Party Attribution — Shared File Explorer

The shared File Explorer implementation in `@godspeedai/cognate-ui-astryx` (`src/explorer-model.ts`, `src/explorer-fs.ts`, `src/explorer-pane.tsx`) adapts proven Explorer algorithms and interaction patterns from Microsoft Visual Studio Code without importing Electron, the VS Code workbench, or its internal DI container.

## Pinned Upstream Source

- **Repository**: https://github.com/microsoft/vscode
- **Pinned Commit**: `9cd22d7c5b164966d6459e20a48434278cb92eb2` (2026-12-16)
- **License**: MIT License (https://github.com/microsoft/vscode/blob/9cd22d7c5b164966d6459e20a48434278cb92eb2/LICENSE.txt)

## Adapted Algorithms & Original Paths

1. **Compressed Single-Child Directory Chains** (`buildVisibleRows` in `src/explorer-model.ts`):
   - Adapted from `src/vs/base/browser/ui/tree/compressedObjectTreeModel.ts` (`compress`) and `src/vs/workbench/contrib/files/browser/views/explorerViewer.ts` (`isIncompressible`).
   - Modifications: Implemented as a pure functional pass over lazy-loaded directory maps with per-segment clickable targets and incompressible guards during inline rename/create.
2. **Directory-First Natural Sorting** (`compareEntries` in `src/explorer-model.ts`):
   - Adapted from `src/vs/workbench/contrib/files/browser/views/explorerViewer.ts` (`FileSorter`).
   - Modifications: Uses `Intl.Collator(undefined, { numeric: true, sensitivity: "base" })` with deterministic lexicographic tie-breaking.
3. **Resource Identity, Reconciliation, and Tab Disambiguation** (`makeResourceId`, `disambiguateTabLabels`, `reconcileTabsOnRename`, `reconcileTabsOnDelete` in `src/explorer-model.ts`):
   - Informed by `src/vs/workbench/contrib/files/common/explorerModel.ts` (`ExplorerItem`, `mergeLocalWithDisk`) and VS Code editor tab disambiguation.
   - Modifications: Scoped by `${environmentId}::${rootId}::${relativePath}` to isolate local, SSH, WSL, contained, and device environments.

## MIT License Notice

```text
MIT License

Copyright (c) 2015 - present Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
