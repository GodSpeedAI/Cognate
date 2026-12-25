export const explorerCss = `
/* Shared VS Code-grade File Explorer & Tabbed Document Viewport */
.gxp {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  min-width: 0;
  height: 100%;
  font: 12.5px/1.4 var(--cg-font);
  color: var(--cg-text);
  background: var(--cg-surface);
  container-type: inline-size;
}
.gxp .gxp-device { font: inherit; padding: 4px 8px; cursor:pointer; border-left:1px solid var(--cg-border) }
.gxp .gxp-device:hover { background:var(--cg-hover) }
.gxp .gxp-icon-btn svg {width:15px;height:15px}
.gxp .gxp-icon-btn {padding:0 3px}
.gxp .gxp-filter {width:0;min-width:76px}
.gxp .source-files {padding:8px}
.gxp * { box-sizing: border-box; }

/* Tab strip: Explorer tab is pinned sticky on the left so overflow never hides it */
.gxp-tabs {
  display: flex;
  align-items: stretch;
  flex: none;
  min-height: 33px;
  border-bottom: 1px solid var(--cg-border);
  background: var(--cg-bg);
  overflow: hidden;
}
.gxp-tab {
  display: inline-flex;
  align-items: center;
  flex: none;
  border: 0;
  border-right: 1px solid var(--cg-border);
  background: transparent;
  color: var(--cg-text-muted);
  font: inherit;
  position: relative;
}
.gxp-tab-explorer {
  position: sticky;
  left: 0;
  z-index: 2;
  gap: 6px;
  padding: 6px 11px;
  cursor: pointer;
  font-weight: 600;
  background: var(--cg-bg);
  box-shadow: 2px 0 6px -2px color-mix(in oklch, var(--cg-text) 12%, transparent);
}
.gxp-tab-explorer:hover { background: var(--cg-hover); color: var(--cg-text); }
.gxp-doc-tabs {
  display: flex;
  align-items: stretch;
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: thin;
}
.gxp-tab-doc { max-width: min(210px,100%); }
.gxp .gxp-tab-active {
  background: var(--cg-surface);
  color: var(--cg-text);
  transition:none;
}
.gxp-tab-active::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  background: var(--cg-accent);
}
.gxp-tab-deleted .gxp-tab-name { text-decoration: line-through; color: var(--cg-danger); }
.gxp-tab-main {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  padding: 3px 1px 3px 10px;
  cursor: pointer;
  min-width: 0;
  overflow: hidden;
}
.gxp-tab-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gxp-tab-sub {
  font-size: 11px;
  color: var(--cg-text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 80px;
  flex:none;
}
.gxp-tab-dot { color: var(--cg-accent); font-size: 10px; flex: none; }
.gxp-tab-stale { color: var(--cg-danger); font-size: 11px; flex: none; }
.gxp-tab-close {
  flex:none; min-width:24px; min-height:24px; display:grid; place-items:center;
  border: 0;
  background: none;
  color: inherit;
  padding: 4px 7px;
  cursor: pointer;
  border-radius: var(--cg-radius-xs, 3px);
  font-size: 14px;
  line-height: 1;
  opacity: 0.7;
}
.gxp-tab-close:hover { background: var(--cg-hover); opacity: 1; color: var(--cg-text); }
.gxp :focus-visible { outline: 2px solid var(--cg-focus, var(--cg-accent)); outline-offset: -2px; }

.gxp .gxp-device { gap: 6px; padding-inline: 10px; white-space: nowrap; }
.gxp-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
/* Narrow: the two fixed tabs keep their icon and name themselves in a tooltip, so files keep the room. */
@container (max-width: 480px) {
  .gxp .gxp-tab-explorer, .gxp .gxp-device { padding-inline: 10px; }
  .gxp .gxp-tabs:has(.gxp-tab-doc) .gxp-tab-words { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .gxp .gxp-lang { display: none; }
}
.gxp-tab-sub::before {content:"· "}
.gxp .gxp-vbar {row-gap:4px;min-height:32px}
.gxp .gxp-menu {max-height:min(50vh,250px);overflow:auto}
/* Banners & Delete confirmation */
.gxp-banner, .gxp-confirm {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  font-size: 12px;
  border-bottom: 1px solid var(--cg-border);
  flex: none;
}
.gxp-banner-error { background: var(--cg-danger-bg, color-mix(in oklch, var(--cg-danger) 12%, transparent)); color: var(--cg-danger); }
.gxp-banner-info { background: var(--cg-active); color: var(--cg-text); }
.gxp-banner-x { border: 0; background: none; color: inherit; cursor: pointer; font-size: 15px; padding: 0 4px; }
.gxp-confirm { background: color-mix(in oklch, var(--cg-danger) 10%, var(--cg-surface)); }
.gxp-confirm-actions { display: flex; gap: 6px; flex: none; }

/* Explorer viewport */
.gxp-explorer {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  min-width: 0;
}
.gxp-toolbar {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--cg-border);
  flex: none;
  flex-wrap: wrap;
}
.gxp-filter {
  flex: 1;
  min-width: 90px;
  padding: 4px 8px;
  border: 1px solid var(--cg-border);
  border-radius: var(--cg-radius-sm, 5px);
  background: var(--cg-bg);
  color: var(--cg-text);
  font: inherit;
}
.gxp-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 24px;
  height: 24px;
  padding: 0 5px;
  border: 1px solid transparent;
  border-radius: var(--cg-radius-sm, 5px);
  background: transparent;
  color: var(--cg-text-muted);
  font: 600 11px var(--cg-font-mono);
  cursor: pointer;
  flex: none;
}
.gxp-icon-btn:hover:not(:disabled) { background: var(--cg-hover); color: var(--cg-text); }
.gxp-icon-btn:disabled { opacity: 0.38; cursor: default; }
.gxp-icon-btn-on { background: var(--cg-active); color: var(--cg-accent); border-color: var(--cg-border); }

.gxp-btn {
  padding: 3px 9px;
  border: 1px solid var(--cg-border);
  border-radius: var(--cg-radius-sm, 5px);
  background: var(--cg-surface);
  color: var(--cg-text);
  font: 500 12px var(--cg-font);
  cursor: pointer;
}
.gxp-btn:hover:not(:disabled) { background: var(--cg-hover); }
.gxp-btn:disabled { opacity: 0.45; cursor: default; }
.gxp-btn-primary { background: var(--cg-accent); border-color: var(--cg-accent); color: var(--cg-accent-contrast, #fff); }
.gxp-btn-danger { background: var(--cg-danger); border-color: var(--cg-danger); color: #fff; }

/* Inline create / rename */
.gxp-inline-form {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--cg-border);
  background: var(--cg-bg);
  flex: none;
}
.gxp-inline-label { font-size: 11.5px; color: var(--cg-text-muted); }
.gxp-inline-row { display: flex; gap: 5px; align-items: center; }
.gxp-inline-input, .gxp-rename-input {
  flex: 1;
  min-width: 0;
  padding: 3px 6px;
  border: 1px solid var(--cg-accent);
  border-radius: var(--cg-radius-xs, 3px);
  background: var(--cg-surface);
  color: var(--cg-text);
  font: inherit;
}
.gxp-rename-form { flex: 1; display: flex; min-width: 0; }
.gxp-inline-err, .gxp-err { color: var(--cg-danger); font-size: 11.5px; }

/* Tree rows */
.gxp-tree {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 4px 0 12px;
  outline: none;
}
.gxp-row {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding-right: 8px;
  cursor: pointer;
  white-space: nowrap;
  user-select: none;
}
.gxp-row:hover { background: var(--cg-hover); }
.gxp-row-selected { background: var(--cg-active); color: var(--cg-text); }
.gxp-tree:focus-visible .gxp-row-selected { outline: 1px solid var(--cg-focus, var(--cg-accent)); outline-offset: -1px; }
.gxp-row-root {
  font-weight: 600;
  text-transform: uppercase;
  font-size: 11px;
  letter-spacing: 0.04em;
  color: var(--cg-text-muted);
}
.gxp-row-drop { outline: 1px dashed var(--cg-accent); background: var(--cg-accent-soft, var(--cg-active)); }
.gxp-row-cut { opacity: 0.55; }
.gxp-chev, .gxp-ico { display: inline-flex; width: 14px; justify-content: center; flex: none; color: var(--cg-text-muted); }
.gxp-glyph { font: 600 10px var(--cg-font-mono); color: var(--cg-text); }
.gxp-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.gxp-compact { display: inline-flex; align-items: center; gap: 1px; }
.gxp-seg-wrap { display: inline-flex; align-items: center; }
.gxp-seg-sep { color: var(--cg-text-muted); padding: 0 2px; }
.gxp-seg { border: 0; background: none; color: inherit; font: inherit; padding: 0 2px; border-radius: 3px; cursor: pointer; }
.gxp-seg:hover { background: var(--cg-active); text-decoration: underline; }

.gxp-badge {
  flex: none;
  font: 600 9.5px var(--cg-font-mono);
  padding: 1px 5px;
  border-radius: 999px;
  border: 1px solid var(--cg-border);
  color: var(--cg-text-muted);
}
.gxp-badge-env { color: var(--cg-accent); border-color: color-mix(in oklch, var(--cg-accent) 40%, transparent); }
.gxp-badge-ro { color: var(--cg-text-muted); }
.gxp-badge-sym { font-style: italic; }

.gxp-git { flex: none; font: 700 10.5px var(--cg-font-mono); width: 14px; text-align: center; }
.gxp-git-m { color: #d19a66; }
.gxp-git-a, .gxp-git-u { color: var(--cg-success, #73c991); }
.gxp-git-d { color: var(--cg-danger, #e06c75); }
.gxp-git-r { color: var(--cg-accent); }

.gxp-row-hint { color: var(--cg-text-muted); font-size: 11.5px; padding: 2px 8px; }
.gxp-link { background: none; border: 0; color: var(--cg-accent); text-decoration: underline; cursor: pointer; font: inherit; padding: 0 4px; }

/* Document viewer viewport */
.gxp-viewer {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  min-width: 0;
  padding: 8px 10px;
  gap: 8px;
  overflow: auto;
}
.gxp-vbar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
  flex-wrap: wrap;
}
.gxp-lang { font: 600 10.5px var(--cg-font-mono); text-transform: uppercase; color: var(--cg-text-muted); }
.gxp-vpath {
  flex: 1;
  min-width: 60px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--cg-text-muted);
  font-size: 11.5px;
}
.gxp-wrap { position: relative; display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 24px; border-radius: var(--cg-radius-sm, 5px); color: var(--cg-text-muted); cursor: pointer; }
.gxp-wrap input { position: absolute; inset: 0; margin: 0; opacity: 0; cursor: pointer; } .gxp-wrap:hover { background: var(--cg-hover); color: var(--cg-text); }
.gxp-wrap:has(:checked) { color: var(--cg-accent); } .gxp-wrap:has(:focus-visible) { outline: 2px solid var(--cg-focus, var(--cg-accent)); outline-offset: -2px; }

/* Empty state */
.gxp-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 28px 16px;
  gap: 6px;
  color: var(--cg-text-muted);
  flex: 1;
}
.gxp-empty-title { margin: 0; font-weight: 600; color: var(--cg-text); }
.gxp-empty-hint { margin: 0; font-size: 12px; max-width: 280px; }

/* Context Menu */
.gxp-menu {
  position: fixed;
  z-index: 60;
  min-width: 184px;
  padding: 4px;
  border: 1px solid var(--cg-border-strong, var(--cg-border));
  border-radius: var(--cg-radius-sm, 6px);
  background: var(--cg-surface-raised, var(--cg-surface));
  box-shadow: var(--cg-shadow, 0 8px 24px rgba(0, 0, 0, 0.25));
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.gxp-menu button {
  text-align: left;
  border: 0;
  background: transparent;
  color: var(--cg-text);
  padding: 5px 10px;
  border-radius: 4px;
  font: 12.5px var(--cg-font);
  cursor: pointer;
}
.gxp-menu button:hover:not(:disabled) { background: var(--cg-hover); }
.gxp-menu button:disabled { opacity: 0.45; cursor: default; }
.gxp-menu-danger:not(:disabled) { color: var(--cg-danger) !important; }
.gxp-menu-sep { height: 1px; margin: 3px 4px; background: var(--cg-border); }
`;
