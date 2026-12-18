export const compositionCss = `
.cw-library,.cw-panes {display:flex;flex:1;min-height:0;min-width:0}
.cw-library {flex-direction:column;container-type:inline-size}
.cw-library>.cw-switch {padding:2px 10px}
.cw-library>.cw-switch select {margin:0;max-width:50%;font-weight:600;background:var(--cg-surface)}
.cw-library>.cw-switch label select {max-width:160px}
.cw-library>.cw-switch button:last-child {margin-left:auto}
.cw-panes>.cw+.cw {border-left:1px solid var(--cg-border-strong)}
.cw-review {overflow:auto;max-height:45%;padding:10px}
.cw-review textarea {display:block;width:100%;min-height:80px;background:var(--cg-bg);color:var(--cg-text)}
@container (max-width:640px){.cw-panes{flex-direction:column;overflow:auto}.cw-panes>.cw{min-height:380px}}
.cw, .cw-switch {font:14px/1.5 var(--cg-font);color:var(--cg-text);background:var(--cg-surface)}
.cw {display:flex;flex-direction:column;position:relative;min-height:230px;flex:1;overflow:hidden}
.cw * {box-sizing:border-box}
.cw-tools,.cw-switch {display:flex;align-items:center;flex-wrap:wrap;gap:4px;padding:6px 10px;border-block-end:1px solid var(--cg-border)}
.cw-tools:last-child {border-top:1px solid var(--cg-border)}
.cw-tools small,.cw-switch select {margin-left:auto}
.cw-tools small {color:var(--cg-text-muted)}
.cw :is(button,select,input),.cw-switch :is(button,select) {color:inherit;cursor:pointer;background:transparent;border:1px solid transparent;padding:4px 8px;min-height:30px;font:inherit;border-radius:6px}
.cw select,.cw input:not([type=checkbox]) {max-width:150px;border-color:var(--cg-border-strong);background:var(--cg-surface)}
.cw button:hover,.cw-switch button:hover {background:var(--cg-hover)}
.cw button:disabled {opacity:.45;cursor:default}
.cw button[aria-pressed=true],.cw-switch button[aria-pressed=true]{background:var(--cg-accent-soft);color:var(--cg-accent)}
.cw button.cw-add {background:var(--cg-accent);color:var(--cg-accent-contrast)}
.cw :focus-visible,.cw-switch :focus-visible {outline:2px solid var(--cg-accent);outline-offset:-2px}
.cw-menu {max-height:150px;overflow:auto}
.cw-board,.cw-page {position:relative;flex:1;min-height:0;background:var(--cg-bg);overflow:hidden}
.cw-board {overflow:clip;touch-action:none;cursor:grab;background-image:radial-gradient(var(--cg-border-strong) 1px,transparent 1.2px)}
.cw-world {transform-origin:0 0;position:absolute}
.cw-links {overflow:visible;color:var(--cg-accent);position:absolute;z-index:1}
.cw-links g {cursor:pointer}
.cw-links g:hover .cw-edge {stroke-width:3}
.cw-links.cw-draft {pointer-events:none;z-index:4}
.cw-world > article[data-target=true] {outline:3px solid var(--cg-accent);outline-offset:3px}
.cw .cw-board .cw-port {position:absolute;z-index:3;display:grid;place-items:center;min-height:0;width:24px;height:24px;padding:0;border:0;border-radius:50%;cursor:crosshair;background:transparent;touch-action:none;left:50%;top:50%}
.cw .cw-board .cw-port[data-side=left] {left:-1px}
.cw .cw-board .cw-port[data-side=right] {left:calc(100% + 1px)}
.cw .cw-board .cw-port[data-side=top] {top:-1px}
.cw .cw-board .cw-port[data-side=bottom] {top:calc(100% + 1px)}
.cw-port:before {content:"";width:8px;height:8px;border-radius:50%;background:var(--cg-surface-raised);border:1.5px solid var(--cg-accent)}
.cw-port:is(:hover,:focus-visible):before {background:var(--cg-accent);box-shadow:0 0 0 4px color-mix(in srgb,var(--cg-accent) 20%,transparent)}
.cw-board[data-hand=true] * {cursor:grab!important}
.cw-board[data-panning=true],.cw-board[data-panning=true] * {cursor:grabbing!important;user-select:none}
.cw-tools button {white-space:nowrap}
.cw:has(.cw-board)>.cw-tools input[aria-label=Relationship] {cursor:text;min-width:135px}
.cw-links text {fill:var(--cg-text);paint-order:stroke;stroke:var(--cg-bg);stroke-width:5px}
.cw-world > article {position:absolute;background:var(--cg-surface-raised);box-shadow:var(--cg-shadow);border:1px solid var(--cg-border-strong);border-radius:10px;cursor:auto;display:flex;flex-direction:column;z-index:2}
.cw-world > article[data-kind=Frame] {z-index:0;background:var(--cg-hover);border-style:dashed;pointer-events:none}
.cw-world > article[data-kind=Frame]>* {pointer-events:auto}
.cw-world > article[data-kind=Frame] .cw-content {flex:none;height:32px;padding:0 10px}
.cw-world > article[data-kind=Note] {background:color-mix(in oklch,var(--cg-surface-raised) 86%,var(--cg-accent))}
.cw-world > article[data-kind=Shape] {border-radius:40px;text-align:center}
.cw .cw-grip {flex:none;text-align:left;cursor:move;font-size:12px;color:var(--cg-text-muted);touch-action:none}
.cw .cw-size {position:absolute;bottom:0;right:0;cursor:nwse-resize;color:var(--cg-accent);touch-action:none;padding:2px 5px}
.cw-content {overflow:auto;min-height:0;flex:1;padding:6px 12px 14px;overflow-wrap:anywhere}
.cw [data-selected=true] {outline:2px solid var(--cg-accent)}
.cw [contenteditable] {white-space:pre-wrap;min-height:30px;cursor:text;outline:none;padding:3px;flex:1}
.cw [contenteditable]:empty:before {content:attr(data-hint);color:var(--cg-text-muted)}
.cw [data-kind=Heading] [contenteditable] {font:600 24px var(--cg-font-display)}
.cw [data-kind=Code] [contenteditable] {font:14px var(--cg-mono);background:var(--cg-code-bg)}
.cw [data-kind=List] .cw-content:before {content:"• ";padding:3px}
.cw :is([data-kind=List],[data-kind=Checklist],[data-kind=Section]) .cw-content {display:flex;align-items:start}
.cw-page {background:var(--cg-surface);overflow:auto;padding:6% 5% 20%}
.cw-row {display:flex;align-items:start;max-width:820px;border-radius:5px;margin-block:6px}
.cw-row>.cw-content {font-size:16px;padding:0 6px}
.cw-row>button {padding:2px;color:var(--cg-text-muted);min-width:28px}
.cw-row>button:first-child {cursor:grab}
.cw .cw-start {font-size:19px;color:var(--cg-text-muted)}
.cw-welcome {position:absolute;top:44%;width:100%;text-align:center;pointer-events:none;color:var(--cg-text-muted)}
.cw-marquee {position:absolute;background:var(--cg-accent-soft);border:1px solid var(--cg-accent)}
.cw img {max-width:100%;max-height:100%;object-fit:contain}
.cw .cw-photo {height:85%;padding:0;cursor:zoom-in}
.cw-preview {position:absolute;inset:0;z-index:4;overflow:auto;background:var(--cg-bg)}
.cw-preview button {position:sticky;top:0;left:0;background:var(--cg-surface)}
.cw-preview img {max-width:none;max-height:none;display:block}
.cw-map {display:block;width:min(100%,480px);max-height:240px;color:var(--cg-text)}
.cw-row[data-kind=Frame] .cw-content button {width:100%;text-align:left;background:var(--cg-bg)}
.cw-chart {display:flex;align-items:end;height:60px;gap:4px}
.cw-chart span {flex:1;background:var(--cg-accent-soft);border-bottom:3px solid var(--cg-accent)}
.cw td {padding:3px 8px;border:1px solid var(--cg-border)}

.cw [data-kind=Highlight]>.cw-content {display:flex;min-width:0;overflow:hidden;padding:4px 10px 8px}
.cw-world>article[data-kind=Highlight] {min-height:140px;min-width:185px}
.cw-excerpt {display:flex;flex-direction:column;min-height:0;min-width:0;flex:1;gap:5px;cursor:auto}
.cw-excerpt strong {white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:12px;color:var(--cg-text-muted)}
.cw-excerpt>div {white-space:pre-wrap;overflow-wrap:anywhere;overflow-y:auto;scrollbar-gutter:stable;flex:1;min-height:0;cursor:text;user-select:text;overscroll-behavior:contain;line-height:1.55;padding:4px 10px;background:var(--cg-accent-soft);border-inline-start:3px solid var(--cg-accent)}
.cw-excerpt>button {align-self:start;color:var(--cg-accent);font-weight:600}
.cw-page .cw-excerpt {max-height:70vh;min-height:130px;resize:vertical;overflow:hidden}
.cw-page .cw-excerpt>div {flex:1 1 auto;max-height:var(--excerpt-max, 190px)}
.cw-page .cw-excerpt[style*="height"]>div {max-height:none}
.resize-handle {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 9px;
  z-index: 6;
  cursor: col-resize;
  touch-action: none;
  background: transparent;
}
.resize-handle-left { left: -5px; }
.resize-handle-right { right: -5px; }
.resize-handle::after {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 4px;
  width: 1px;
  background: transparent;
  transition: background-color 120ms, width 120ms, left 120ms;
}
.resize-handle:hover::after,
.resize-handle:focus-visible::after,
body.is-col-resizing .resize-handle:active::after {
  left: 3px;
  width: 3px;
  background: var(--cg-accent);
}
.resize-handle:focus-visible { outline: none; }
.inspector-head {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 52px;
  padding: 0 8px 0 10px;
  border-bottom: 1px solid var(--cg-border);
  flex-shrink: 0;
}
.inspector-tabs {
  display: flex;
  gap: 2px;
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.inspector-tabs::-webkit-scrollbar { display: none; }
.inspector-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  padding: 6px 10px;
  border: 0;
  border-radius: var(--cg-radius-sm);
  background: transparent;
  color: var(--cg-text-muted);
  font-size: 13px;
  cursor: pointer;
  position: relative;
}
.inspector-head { container-type: inline-size; container-name: inspector-head; }
.inspector-tab-label { white-space: nowrap; }
/* D-13: labels show at the default 340px inspector width — icon-only kicks in only when the
 * operator drags the panel genuinely narrow (the old 460px threshold made every default-width
 * tab icon-only but the active one). The strip scrolls if a narrow width still overflows. */
.inspector-tabs { overflow-x: auto; scrollbar-width: none; }
@container inspector-head (max-width: 330px) {
  .inspector-tab:not([aria-selected="true"]) .inspector-tab-label { display: none; }
  .inspector-tab:not([aria-selected="true"]) { padding: 6px 8px; }
}
.inspector-tab svg { width: 14px; height: 14px; }
.inspector-tab:hover { background: var(--cg-hover); color: var(--cg-text); }
.inspector-tab[aria-selected="true"] { color: var(--cg-text); font-weight: 600; background: var(--cg-active); }
.inspector-tab[aria-selected="true"] svg { color: var(--cg-accent); }
.inspector-tab:focus-visible { outline: 2px solid var(--cg-accent); outline-offset: -2px; }
.cv { flex: 1; min-width: 0; min-height: 160px; border: 1px solid var(--cg-border); display: flex; background: var(--cg-graphite); color: var(--cg-graphite-ink); border-radius: var(--cg-radius-sm); overflow: auto; font: 12px/1.55 var(--cg-font-mono); }
.cv-body { display: flex; min-width: 100%; width: max-content; }
.cv-wrap .cv-body { width: 100%; }
.cv-gutter { flex: none; padding: 8px 8px 8px 10px; text-align: right; color: color-mix(in oklch, var(--cg-graphite-ink) 45%, transparent); user-select: none; overflow: hidden; }
.cv-ln { height: 1.55em; }
.cv-ln-error { background: var(--cg-danger); color: var(--cg-accent-contrast); }
.cv-code { margin: 0; padding: 8px 10px 8px 4px; flex: 1; font: inherit; tab-size: 2; }
.cv-line { white-space: pre; height: 1.55em; }
.cv-wrap .cv-line { white-space: pre-wrap; overflow-wrap: anywhere; height: auto; min-height: 1.55em; }
.cv-wrap .cv-gutter { align-self: flex-start; }
.cv-edit { overflow: hidden; min-height: 240px; }
.cv-edit .cv-body { width: 100%; }
.cv-textarea { flex: 1; min-width: 0; resize: none; border: 0; outline: 0; background: transparent; color: inherit; font: inherit; padding: 8px 10px 8px 4px; white-space: pre; overflow: auto; tab-size: 2; }
.cv-edit:focus-within { outline: 2px solid var(--cg-focus); outline-offset: -2px; }
.cv-textarea, .cv { scrollbar-width: auto; scrollbar-color: color-mix(in oklch, var(--cg-graphite-ink) 40%, transparent) transparent; }
.cv-textarea::-webkit-scrollbar, .cv::-webkit-scrollbar { height: 10px; width: 10px; }
.cv-textarea::-webkit-scrollbar-thumb, .cv::-webkit-scrollbar-thumb { background: color-mix(in oklch, var(--cg-graphite-ink) 35%, transparent); border-radius: 6px; border: 2px solid transparent; background-clip: padding-box; }
.cv-textarea::-webkit-scrollbar-track, .cv::-webkit-scrollbar-track { background: transparent; }
.cv-edit { position: relative; }
.cv-edit::after { content: ""; position: absolute; top: 0; right: 0; bottom: 10px; width: 20px; pointer-events: none; background: linear-gradient(to right, transparent, color-mix(in oklch, var(--cg-graphite) 85%, transparent)); }

.cw .cw-excerpt[data-folded=true]{height:auto!important;min-height:0;resize:none}
.cw .cw-excerpt[data-folded=true]>div{display:none}
.cw .cw-excerpt .excerpt-size{font-size:12px;color:var(--cg-text-muted);padding:0 4px}
.cw-world article[data-kind=Highlight] .cw-content {overflow:hidden}
.cw-grip,.cw-size {user-select:none}
.source-files,.source-reader {display:flex;flex-direction:column;gap:8px;min-width:0;min-height:0;flex:1;font:13px/1.45 var(--cg-font);color:var(--cg-text)}
.source-files {padding:10px;overflow:auto}
.source-files [hidden]{display:none!important}
.source-bar,.source-tabs {display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.source-tabs {overflow:auto;flex-wrap:nowrap;flex:none;border-bottom:1px solid var(--cg-border)}
.source-tabs button {white-space:nowrap;max-width:220px;overflow:hidden;text-overflow:ellipsis;flex:none}
.source-bar button,.source-tabs button,.inspector-head .icon-btn,.device-switch button {background:transparent;border:1px solid var(--cg-border);color:var(--cg-text);padding:5px 8px;border-radius:var(--cg-radius-sm);font:inherit;cursor:pointer}
.source-bar button:hover,.source-tabs button:hover,.device-switch button:hover,.source-tabs button[aria-pressed=true],.device-switch button[aria-pressed=true] {background:var(--cg-active)}
.source-bar button:disabled{opacity:.55;cursor:default}
.source-bar .source-insert:enabled{background:var(--cg-accent);color:var(--cg-accent-contrast)}
.source-bar input[type=search]{width:95px;min-width:75px;flex:1;background:var(--cg-bg);border:1px solid var(--cg-border-strong);color:var(--cg-text);padding:6px;border-radius:var(--cg-radius-sm)}
.source-files small,.source-reader small {color:var(--cg-text-muted);font-size:12px}
.source-files [role=alert],.source-reader [role=alert]{color:var(--cg-danger);overflow-wrap:anywhere}
.source-reader .cv-code {min-width:0}
.cv-code mark {background:#53482b;color:#ffe8ad}
.cv-keyword {color:#9ccfff}
.cv-string {color:#c0e6b9}
.cv-wrap .cv-gutter{display:none}
.cv-wrap .cv-line{padding-left:3.5em;position:relative;counter-increment:source-line}
.cv-wrap .cv-code{counter-reset:source-line}
.cv-wrap .cv-line::before{content:counter(source-line);position:absolute;left:0;width:2.9em;text-align:right;user-select:none;color:color-mix(in oklch,var(--cg-graphite-ink) 65%,transparent)}
.source-max {position:fixed!important;inset:0!important;z-index:30!important;background:var(--cg-surface)}
.inspector-head .icon-btn {width:26px;height:28px;flex:none;display:grid;place-content:center;border:none;font-size:16px}
.inspector-head .inspector-tab {padding:6px;gap:4px}
@container inspector-head (max-width:500px) {.inspector-tab:not([aria-selected=true]) .inspector-tab-label{display:none}}
.device-switch{display:flex;gap:4px;padding:8px 10px 0;font-size:12px}
`;
