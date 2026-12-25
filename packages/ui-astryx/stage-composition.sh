#!/usr/bin/env bash
# Add the feature files to a disposable consumer install without replacing other SDK versions.
set -eu
src="$(cd "$(dirname "$0")" && pwd)/src"
for app in "$@"; do
  dest="$app/node_modules/@godspeedai/cognate-ui-astryx/src"
  test -f "$dest/index.tsx"
  manifest="$dest/../package.json"
  jq '.exports["./notebooks"]="./src/notebooks.ts" | .exports["./composition"]="./src/Workspace.tsx" | .exports["./artifacts"]="./src/artifacts.ts" | .exports["./surfaces"]="./src/personal-surface.ts" | .exports["./personal-surfaces"]="./src/PersonalSurfaces.tsx" | .exports["./explorer"]="./src/explorer.ts"' "$manifest" > "$manifest.new"
  mv "$manifest.new" "$manifest"
  for f in glyphs.tsx menu.tsx prose.tsx cards.tsx markdown.ts argument.ts model.ts ask.ts artifacts.ts Artifacts.tsx Findings.tsx host-link.ts rendered-range.ts personal-surface.ts PersonalSurfaces.tsx diff.ts DocumentEditor.tsx CodeView.tsx ResizeHandle.tsx PaneHeader.tsx Sources.tsx notebooks.ts notebook-client.ts composition.ts branch-route.ts Workspace.tsx cobalt.ts composition-css.ts explorer-model.ts explorer-workspace-model.ts explorer-fs.ts explorer-pane.tsx explorer-css.ts explorer.ts; do
    cp "$src/$f" "$dest/$f.new" && mv "$dest/$f.new" "$dest/$f" || exit 1
  done
  # Bun shares installed files between checkouts by hard link. Never write into one: replace it, so only this install changes.
  add() { grep -qF "$2" "$1" || { cp "$1" "$1.new"; echo "$2" >> "$1.new"; mv "$1.new" "$1"; }; }
  models="$app/node_modules/@godspeedai/cognate-domainforge/src"
  cp "$src/../../domainforge/src/model.ts" "$models/model.ts.new" && mv "$models/model.ts.new" "$models/model.ts"
  add "$models/index.ts" 'export * from "./model.ts";'
  claims="$app/node_modules/@godspeedai/cognate-realitytrace/src"
  cp "$src/../../realitytrace/src/claims.ts" "$claims/claims.ts.new" && mv "$claims/claims.ts.new" "$claims/claims.ts"
  add "$claims/index.ts" 'export * from "./claims.ts";'
  # Folder listings carry sizes.
  listing="$app/node_modules/@godspeedai/cognate-execution/src"
  if [ -d "$listing" ]; then for f in command types; do cp "$src/../../execution/src/$f.ts" "$listing/$f.ts.new" && mv "$listing/$f.ts.new" "$listing/$f.ts"; done; fi
  sdk="$app/node_modules/@godspeedai/cognate-runtime-bun/src"
  cp "$src/../../runtime-bun/src/sea-forge-authority.ts" "$sdk/sea-forge-authority.ts.new" && mv "$sdk/sea-forge-authority.ts.new" "$sdk/sea-forge-authority.ts"
  grep -qE '^export .*\bexchange\b' "$sdk/index.ts" || add "$sdk/index.ts" 'export { exchange } from "./sea-forge-authority.ts";'
  for f in index.tsx styles.ts; do
    sed '/^export .*from "\.\/\(Workspace.tsx\|cobalt.ts\|composition-css.ts\|explorer-css.ts\)"/d' "$dest/$f" > "$dest/$f.new"
    grep '^export .*from "\./\(Workspace.tsx\|cobalt.ts\|composition-css.ts\|explorer-css.ts\)"' "$src/$f" >> "$dest/$f.new"
    mv "$dest/$f.new" "$dest/$f"
  done
done
