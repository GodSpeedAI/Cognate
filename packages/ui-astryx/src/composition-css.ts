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
.cw-board {touch-action:none;cursor:grab;background-image:radial-gradient(var(--cg-border-strong) 1px,transparent 1.2px)}
.cw-world {transform-origin:0 0;position:absolute}
.cw-links {overflow:visible;color:var(--cg-accent);position:absolute;z-index:1}
.cw-links g {cursor:pointer}
.cw-links text {fill:var(--cg-text);paint-order:stroke;stroke:var(--cg-bg);stroke-width:5px}
.cw-world > article {position:absolute;background:var(--cg-surface-raised);box-shadow:var(--cg-shadow);border:1px solid var(--cg-border-strong);border-radius:10px;cursor:auto;display:flex;flex-direction:column;z-index:2}
.cw-world > article[data-kind=Frame] {z-index:0;background:var(--cg-hover);border-style:dashed;pointer-events:none}
.cw-world > article[data-kind=Frame]>* {pointer-events:auto}
.cw-world > article[data-kind=Frame] .cw-content {flex:none;height:32px;padding:0 10px}
.cw-world > article[data-kind=Note] {background:color-mix(in oklch,var(--cg-surface-raised) 86%,var(--cg-accent))}
.cw-world > article[data-kind=Shape] {border-radius:40px;text-align:center;overflow:hidden}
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
.cw-page .cw-excerpt {max-height:70vh;min-height:105px;resize:vertical;overflow:hidden}
.cw-page .cw-excerpt>div {flex:1 1 auto;max-height:var(--excerpt-max, 190px)}
.cw-page .cw-excerpt[style*="height"]>div {max-height:none}
.cw-reader {color:var(--cg-text);background:var(--cg-surface);border:1px solid var(--cg-border-strong);border-radius:12px;width:min(820px,92vw);max-height:88vh;padding:18px}
.cw-reader[open] {display:flex;flex-direction:column;gap:12px}
.cw-reader::backdrop {background:rgb(0 0 0 / .42)}
.cw-reader header,.cw-reader footer {display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap}
.cw-reader header strong {overflow-wrap:anywhere}
.cw-reader footer span {font-size:13px;color:var(--cg-text-muted);flex:1;min-width:180px}
.cw .cw-reader input[type=file] {max-width:100%}
.cw-reader textarea {padding:16px;min-height:100px;height:58vh;width:100%;font:15px/1.6 var(--cg-font);background:var(--cg-bg);color:var(--cg-text);border:1px solid var(--cg-border);resize:none;white-space:pre-wrap;overflow-wrap:anywhere}
`;
