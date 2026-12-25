#!/usr/bin/env bash
# Add the feature files to a disposable consumer install without replacing other SDK versions.
set -eu
src="$(cd "$(dirname "$0")" && pwd)/src"
for app in "$@"; do
  dest="$app/node_modules/@godspeedai/cognate-ui-astryx/src"
  test -f "$dest/index.tsx"
  manifest="$dest/../package.json"
  jq '.exports["./notebooks"]="./src/notebooks.ts" | .exports["./composition"]="./src/Workspace.tsx" | .exports["./explorer"]="./src/explorer.ts"' "$manifest" > "$manifest.new"
  mv "$manifest.new" "$manifest"
  for f in glyphs.tsx menu.tsx prose.tsx cards.tsx markdown.ts argument.ts model.ts ask.ts CodeView.tsx ResizeHandle.tsx PaneHeader.tsx Sources.tsx notebooks.ts notebook-client.ts composition.ts branch-route.ts Workspace.tsx cobalt.ts composition-css.ts explorer-model.ts explorer-workspace-model.ts explorer-fs.ts explorer-pane.tsx explorer-css.ts explorer.ts; do
    cp "$src/$f" "$dest/$f.new" && mv "$dest/$f.new" "$dest/$f" || exit 1
  done
  for f in index.tsx styles.ts; do
    sed '/^export .*from "\.\/\(Workspace.tsx\|cobalt.ts\|composition-css.ts\|explorer-css.ts\)"/d' "$dest/$f" > "$dest/$f.new"
    grep '^export .*from "\./\(Workspace.tsx\|cobalt.ts\|composition-css.ts\|explorer-css.ts\)"' "$src/$f" >> "$dest/$f.new"
    mv "$dest/$f.new" "$dest/$f"
  done
done
