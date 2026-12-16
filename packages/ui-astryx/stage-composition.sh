#!/usr/bin/env bash
# Add the feature files to a disposable consumer install without replacing other SDK versions.
set -eu
src="$(cd "$(dirname "$0")" && pwd)/src"
for app in "$@"; do
  dest="$app/node_modules/@godspeedai/cognate-ui-astryx/src"
  test -f "$dest/index.tsx"
  manifest="$dest/../package.json"
  jq '.exports["./notebooks"]="./src/notebooks.ts" | .exports["./composition"]="./src/Workspace.tsx"' "$manifest" > "$manifest.new"
  mv "$manifest.new" "$manifest"
  for f in CodeView.tsx ResizeHandle.tsx PaneHeader.tsx Sources.tsx notebooks.ts notebook-client.ts composition.ts Workspace.tsx cobalt.ts composition-css.ts; do
    cp "$src/$f" "$dest/$f.new" && mv "$dest/$f.new" "$dest/$f"
  done
  for f in index.tsx styles.ts; do
    sed '/^export .*from "\.\/\(Workspace.tsx\|cobalt.ts\|composition-css.ts\)"/d' "$dest/$f" > "$dest/$f.new"
    grep '^export .*from "\./\(Workspace.tsx\|cobalt.ts\|composition-css.ts\)"' "$src/$f" >> "$dest/$f.new"
    mv "$dest/$f.new" "$dest/$f"
  done
done
