export const compositionCss = `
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

.cw-library{height:100%;min-height:0;min-width:0;display:flex;flex-direction:column;background:var(--cg-bg);color:var(--cg-text);font:14px/1.5 var(--cg-font);--cw-line:color-mix(in oklch,var(--cg-text) 11%,transparent);--cw-lift:0 0 0 1px var(--cw-line),0 6px 20px -8px oklch(20% .03 258/.28),0 2px 5px -2px oklch(20% .03 258/.16);--cw-blue:oklch(62% .13 252);--cw-green:oklch(62% .12 155);--cw-amber:oklch(72% .13 75);--cw-rose:oklch(62% .15 15);--cw-violet:oklch(60% .13 300);--cw-ease:cubic-bezier(.22,1,.36,1)}
.cw-panes{flex:1;min-height:0;display:flex}
.cw{flex:1 1 0;min-width:0;min-height:0;display:flex;flex-direction:column;container:cw/inline-size}
.cw+.cw{border-inline-start:1px solid var(--cg-border)}
.cw button,.cw input,.cw select,.cw textarea{font:inherit;color:inherit}
.cw :focus-visible{outline:2px solid var(--cg-focus);outline-offset:1px}
.cw-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.cw-glyph{width:17px;height:17px;flex:none;display:block}
.cw-quiet{color:var(--cg-text-muted);font-size:13px;margin:0;overflow-wrap:anywhere}

.cw-bar{display:flex;align-items:center;gap:4px;padding:5px 8px;min-height:44px;box-sizing:border-box;border-block-end:1px solid var(--cg-border);background:var(--cg-surface);position:relative;z-index:30;flex:none}
.cw-gap{flex:1;min-width:4px}
.cw-lead,.cw-lead form{display:flex;align-items:center;gap:4px;min-width:0}
.cw-lead [role=alert]{color:var(--cg-danger);font-size:12.5px}
.cw-lead [role=status],.cw-status{color:var(--cg-text-muted);font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.cw-over{display:flex;align-items:center;gap:14px;margin:0 0 14px;padding:12px 14px;border:1px solid var(--cg-border);border-radius:var(--cg-radius,10px);color:var(--cg-text-muted);font-size:14px;line-height:1.5}.cw-over p{margin:0;flex:1}.cw-over .cw-tool{flex:none;border:1px solid var(--cg-border-strong)}
.cw-wait[data-busy]::after{content:"";width:100%;height:96px;border-radius:8px;background:repeating-linear-gradient(var(--cg-surface-sunken) 0 40px,transparent 40px 52px);animation:cw-breathe 1.4s ease-in-out infinite alternate}@keyframes cw-breathe{from{opacity:.45}to{opacity:1}}@media (prefers-reduced-motion:reduce){.cw-wait[data-busy]::after{animation:none}}
.cw-wait{display:grid;gap:10px;justify-items:start;color:var(--cg-text-muted);font-size:14px;line-height:1.5}.cw-wait p{margin:0}.cw-wait .cw-tool{border:1px solid var(--cg-border-strong)}
.cw-closed{display:grid;place-content:center;justify-items:center;gap:10px;flex:1;min-height:0;margin:0;color:var(--cg-text-muted);font:400 14px/1.5 var(--cg-font)}.cw-closed .cw-tool{border:1px solid var(--cg-border-strong)}
.cw-paused{display:flex;align-items:center;gap:12px;padding:6px 8px 6px 16px;border-block-end:1px solid var(--cg-border);background:var(--cg-surface);color:var(--cg-danger);font-size:13px;flex:none}.cw-paused p{margin:0;flex:1;min-width:0}.cw-paused .cw-tool{color:var(--cg-text)}
.cw-bar select,.cw-side select{appearance:none;border:0;background:transparent;border-radius:7px;height:32px;padding:0 22px 0 9px;max-width:220px;text-overflow:ellipsis;cursor:pointer;background-image:linear-gradient(45deg,transparent 50%,var(--cg-text-muted) 50%),linear-gradient(-45deg,transparent 50%,var(--cg-text-muted) 50%);background-size:4px 4px;background-position:calc(100% - 13px) 14px,calc(100% - 9px) 14px;background-repeat:no-repeat}
.cw-bar select option,.cw-side select option{background:var(--cg-surface-raised);color:var(--cg-text)}
.cw-lead>select{font-weight:600}
.cw-bar .cw-links{max-width:132px;color:var(--cg-text-muted)}
.cw-bar select:hover,.cw-side select:hover{background-color:var(--cg-hover)}
.cw-lead input{height:30px;width:180px;border:1px solid var(--cg-border-strong);border-radius:7px;padding:0 9px;background:var(--cg-surface-raised)}
.cw-tool{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;min-width:32px;padding:0 7px;border:0;border-radius:7px;background:transparent;cursor:pointer;white-space:nowrap;font-size:13px;transition:background-color .15s,color .15s}
.cw-tool:hover:not(:disabled){background:var(--cg-hover)}
.cw-tool:active:not(:disabled){background:color-mix(in oklch,var(--cg-text) 10%,transparent)}
.cw-tool[aria-pressed=true],.cw-tool[aria-expanded=true]{background:var(--cg-accent-soft);color:var(--cg-accent)}
.cw-tool:disabled{opacity:.38;cursor:default}
.cw .cw-primary{background:var(--cg-accent-interactive);color:var(--cg-accent-interactive-contrast);padding:0 12px}
.cw .cw-primary:hover{background:var(--cg-accent-hover)}
.cw-seg{display:inline-flex;padding:2px;border-radius:8px;background:var(--cg-surface-sunken);gap:1px;flex:none}
.cw-seg button{border:0;background:transparent;border-radius:6px;padding:0 11px;height:27px;font-size:13px;color:var(--cg-text-muted);cursor:pointer;transition:color .15s}
.cw-seg button:hover{color:var(--cg-text)}
.cw-seg button[aria-pressed=true]{background:var(--cg-surface-raised);color:var(--cg-text);box-shadow:var(--cg-shadow);font-weight:550}

.cw-menu{position:relative;display:inline-flex}
.cw-pop{position:absolute;z-index:60;inset-block-start:calc(100% + 6px);inset-inline-start:0;min-width:208px;max-width:320px;max-height:min(420px,60vh);overflow:auto;overscroll-behavior:contain;padding:5px;border-radius:11px;background:var(--cg-surface-raised);box-shadow:var(--cw-lift);animation:cw-in .14s var(--cw-ease);text-align:start}
.cw-pop[data-up=true]{inset-block:auto calc(100% + 8px)}
.cw-pop[data-end=true]{inset-inline:auto 0}
.cw-pop button{display:flex;align-items:center;gap:9px;width:100%;border:0;background:transparent;border-radius:7px;padding:0 8px;min-height:32px;font-size:13.5px;text-align:start;cursor:pointer}
.cw-pop button>span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cw-pop button .cw-glyph{color:var(--cg-text-muted);width:16px;height:16px}
.cw-pop button>i:first-child:empty{width:16px}
.cw-pop button:hover:not(:disabled),.cw-pop button:focus-visible,.cw-pop button[aria-selected=true]{background:var(--cg-accent-soft)}
.cw-pop button:focus-visible{outline:2px solid var(--cg-focus);outline-offset:-2px}
.cw-pop button:disabled{opacity:.4;cursor:default}
.cw-pop [data-danger=true],.cw-pop [data-danger=true] .cw-glyph{color:var(--cg-danger)}
.cw-pop hr{border:0;border-block-start:1px solid var(--cg-border);margin:5px 8px}
.cw-pop kbd{color:var(--cg-text-muted);font:12px var(--cg-font)}
.cw-group{display:block;padding:7px 8px 3px;font-size:12px;color:var(--cg-text-muted)}
@keyframes cw-in{from{opacity:0;transform:translateY(3px)}}
.cw-swatch{display:inline-block;width:14px!important;height:14px;border-radius:50%;background:var(--cw-tone,transparent);box-shadow:inset 0 0 0 1.5px var(--cw-tone,var(--cg-text-muted))}
.cw [data-tone=blue]{--cw-tone:var(--cw-blue)}.cw [data-tone=green]{--cw-tone:var(--cw-green)}.cw [data-tone=amber]{--cw-tone:var(--cw-amber)}.cw [data-tone=rose]{--cw-tone:var(--cw-rose)}.cw [data-tone=violet]{--cw-tone:var(--cw-violet)}

.cw-main{flex:1;min-height:0;display:flex;position:relative}
.cw-stage{flex:1;min-width:0;min-height:0;position:relative;overflow:hidden}
.cw-area{position:absolute;inset:0;outline-offset:-3px!important}
.cw-area:has([data-selected]):focus-visible{outline:0}
.cw[data-mode=Freeform] .cw-area{overflow:hidden;touch-action:none;user-select:none;cursor:default;background-image:radial-gradient(circle,color-mix(in oklch,var(--cg-text) 15%,transparent) 1px,transparent 1.2px)}
.cw[data-mode=Freeform] .cw-area:focus-visible{outline-width:1px}
.cw-area[data-hand=true]{cursor:grab!important}.cw-area[data-panning]{cursor:grabbing!important}.cw-area[data-connecting]{cursor:crosshair}
.cw-world{position:absolute;inset:0 auto auto 0;width:0;height:0;transform-origin:0 0}
.cw-area[data-panning] .cw-world{will-change:transform}
.cw-lines{position:absolute;overflow:visible;width:1px;height:1px;pointer-events:none}
.cw-line{pointer-events:stroke;cursor:pointer;--w:color-mix(in oklch,var(--cg-text) 46%,var(--cg-bg))}
.cw-line[data-kind=for]{--w:var(--cg-success)}.cw-line[data-kind=against]{--w:var(--cg-danger)}.cw-line[data-kind=on]{--w:var(--cg-accent)}
.cw-line[data-dim]{opacity:.42}
.cw-hit{fill:none;stroke:transparent;stroke-width:calc(14px*var(--cw-z))}
.cw-wire{fill:none;stroke:var(--w);stroke-width:calc(1.6px*var(--cw-z));transition:stroke .15s}
.cw-line:hover .cw-wire,.cw-line[data-kind=on] .cw-wire{stroke-width:calc(2.4px*var(--cw-z))}
.cw-lines marker path{stroke:color-mix(in oklch,var(--cg-text) 46%,var(--cg-bg))}.cw-tip-for path{stroke:var(--cg-success)!important}.cw-tip-against path{stroke:var(--cg-danger)!important}.cw-tip-on path{stroke:var(--cg-accent)!important}
.cw-words{z-index:2}.cw-words text[data-dim]{fill:color-mix(in oklch,var(--cg-text) 45%,var(--cg-bg))}.cw-words text{font:500 12.5px var(--cg-font);text-anchor:middle;dominant-baseline:central;fill:var(--cg-text);paint-order:stroke;stroke:var(--cg-bg);stroke-width:7px;stroke-linejoin:round;pointer-events:all}
.cw-draft{fill:none;stroke:var(--cg-accent);stroke-width:calc(2px*var(--cw-z));stroke-dasharray:5 5}
.cw-guide{stroke:var(--cg-accent);stroke-width:calc(1px*var(--cw-z));opacity:.7}

.cw article{position:absolute;inset:0 auto auto 0;box-sizing:border-box;display:flex;flex-direction:column;border-radius:9px;background:var(--cw-tone,var(--cg-surface-raised));background:color-mix(in oklab,var(--cw-tone,var(--cg-surface-raised)) 13%,var(--cg-surface-raised));box-shadow:0 0 0 1px var(--cw-line),0 1px 2px oklch(20% .03 258/.06);cursor:default;transition:box-shadow .15s}
.cw article:hover{box-shadow:0 0 0 1px color-mix(in oklch,var(--cg-text) 24%,transparent),0 2px 6px -2px oklch(20% .03 258/.14)}
.cw article[data-selected]{box-shadow:0 0 0 calc(2px*var(--cw-z)) var(--cg-accent)}
.cw article[data-target]{box-shadow:0 0 0 calc(3px*var(--cw-z)) var(--cg-accent),0 0 0 calc(8px*var(--cw-z)) var(--cg-accent-soft)}
.cw article:focus-visible{outline-offset:calc(3px*var(--cw-z))}
.cw-area[data-moving] article[data-selected]{box-shadow:0 0 0 calc(2px*var(--cw-z)) var(--cg-accent),0 14px 30px -14px oklch(20% .03 258/.4)}
.cw article[data-kind=Paragraph]:not([data-tone]),.cw article[data-kind=Heading]:not([data-tone]),.cw article[data-kind=Divider]{background:transparent;box-shadow:none}
.cw article:is([data-kind=Paragraph],[data-kind=Heading]):not([data-tone]):hover{box-shadow:0 0 0 1px var(--cw-line)}
.cw article:is([data-kind=Paragraph],[data-kind=Heading],[data-kind=Divider])[data-selected]{box-shadow:0 0 0 calc(2px*var(--cw-z)) var(--cg-accent)}
.cw article[data-kind=Shape]{align-items:stretch;justify-content:center;text-align:center;border-radius:14px;box-shadow:inset 0 0 0 1.5px color-mix(in oklab,var(--cw-tone,var(--cg-text)) 55%,transparent)}
.cw article[data-kind=Shape] .cw-content{flex:none}
.cw article[data-kind=Shape][data-selected]{box-shadow:inset 0 0 0 1.5px color-mix(in oklab,var(--cw-tone,var(--cg-text)) 55%,transparent),0 0 0 calc(2px*var(--cw-z)) var(--cg-accent)}
.cw article[data-kind=Frame]{background:color-mix(in oklab,var(--cw-tone,var(--cg-text)) 4%,transparent);border-radius:14px;box-shadow:inset 0 0 0 1px color-mix(in oklab,var(--cw-tone,var(--cg-text)) 20%,transparent)}
.cw article[data-kind=Frame][data-selected]{box-shadow:0 0 0 calc(2px*var(--cw-z)) var(--cg-accent)}
.cw-frame-name{position:absolute;inset-block-end:calc(100% + 5px);inset-inline-start:2px;max-width:100%;font-weight:600;font-size:calc(14px*min(var(--cw-z),2.4));white-space:nowrap}
.cw-frame-name>span{display:block;overflow:hidden;text-overflow:ellipsis}
.cw-frame-name .cw-prose{min-width:120px}
.cw-content{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;padding:11px 13px;box-sizing:border-box;scrollbar-width:thin}
.cw article:is([data-kind=Image],[data-kind=Highlight],[data-kind=Model],[data-kind=File]) .cw-content{padding:0;overflow:hidden;display:flex;flex-direction:column;border-radius:inherit}
.cw article[data-kind=Heading] .cw-content{padding:4px 8px}
.cw article[data-kind=Heading] .cw-prose{font-size:25px;line-height:1.2;font-weight:650;letter-spacing:-.012em}
.cw article[data-inside] .cw-content{user-select:text;cursor:text}
.cw-grip{position:absolute;inset-inline:0;inset-block-start:-7px;height:13px;cursor:grab;z-index:2}
.cw article[data-inside] .cw-grip::after{content:"";position:absolute;inset:6px auto auto 50%;width:26px;height:3px;margin-inline-start:-13px;border-radius:2px;background:var(--cg-accent)}
.cw-port{position:absolute;z-index:3;width:calc(24px*var(--cw-z));height:calc(24px*var(--cw-z));padding:0;border:0;background:transparent;cursor:crosshair;display:grid;place-items:center}
.cw-port::after{content:"";width:calc(9px*var(--cw-z));height:calc(9px*var(--cw-z));border-radius:50%;background:var(--cg-surface-raised);box-shadow:0 0 0 calc(1.8px*var(--cw-z)) var(--cg-accent);transition:background-color .15s}
.cw-port:hover::after,.cw-port:focus-visible::after{background:var(--cg-accent)}
.cw-port[data-side=top]{inset:auto auto calc(100% + 1px*var(--cw-z)) 50%;translate:-50% 0}.cw-port[data-side=bottom]{inset:calc(100% + 1px*var(--cw-z)) auto auto 50%;translate:-50% 0}
.cw-port[data-side=left]{inset:50% calc(100% + 1px*var(--cw-z)) auto auto;translate:0 -50%}.cw-port[data-side=right]{inset:50% auto auto calc(100% + 1px*var(--cw-z));translate:0 -50%}
.cw-corner{position:absolute;z-index:4;width:calc(18px*var(--cw-z));height:calc(18px*var(--cw-z));display:grid;place-items:center}
.cw-corner::after{content:"";width:calc(8px*var(--cw-z));height:calc(8px*var(--cw-z));border-radius:2px;background:var(--cg-surface-raised);box-shadow:0 0 0 calc(1.5px*var(--cw-z)) var(--cg-accent)}
.cw-corner[data-x="-1"]{inset-inline-start:calc(-9px*var(--cw-z))}.cw-corner[data-x="1"]{inset-inline-end:calc(-9px*var(--cw-z))}.cw-corner[data-y="-1"]{inset-block-start:calc(-9px*var(--cw-z))}.cw-corner[data-y="1"]{inset-block-end:calc(-9px*var(--cw-z))}
.cw-corner[data-x="1"][data-y="1"],.cw-corner[data-x="-1"][data-y="-1"]{cursor:nwse-resize}.cw-corner[data-x="1"][data-y="-1"],.cw-corner[data-x="-1"][data-y="1"]{cursor:nesw-resize}
.cw-stop{position:absolute;inset:-10px auto auto -10px;min-width:22px;height:22px;box-sizing:border-box;border-radius:11px;background:var(--cg-accent-interactive);color:var(--cg-accent-interactive-contrast);font:600 12px/22px var(--cg-font);text-align:center;padding:0 5px;z-index:2}
.cw-role{display:flex;gap:7px;align-items:baseline;padding:8px 13px 0;font-size:12px;color:var(--cg-text-muted)}
.cw-role b{font-weight:600;color:var(--cg-text);text-transform:capitalize}
.cw-role[data-against] span{color:var(--cg-danger)}
.cw-role+.cw-content{padding-block-start:3px}
.cw-origin{display:block;padding:0 13px 8px;color:var(--cg-text-muted);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

.cw-prose .cw-row-text{display:block}.cw-prose .cw-row-entry{display:grid;grid-template-columns:1.25em minmax(0,1fr)}
.cw-prose{min-height:1.5em;white-space:pre-wrap;overflow-wrap:anywhere;outline:0!important;font-size:inherit}
.cw-prose[data-empty]::before,.cw-prose[contenteditable]:empty::before{content:attr(data-hint);color:var(--cg-text-muted);pointer-events:none}
.cw article:not([data-inside]) .cw-prose[data-empty]::before{opacity:.7}
.cw-prose code,.cw-reading code,.cw-grid code{font:.9em var(--cg-font-mono);background:var(--cg-code-bg);padding:1px 4px;border-radius:4px}
.cw a,.cw-reading a{color:var(--cg-accent);text-underline-offset:2px;overflow-wrap:anywhere}
.cw-ref{border:0;padding:0 1px;background:transparent;color:var(--cg-accent)!important;font:inherit;cursor:pointer;border-block-end:1px solid color-mix(in oklch,var(--cg-accent) 40%,transparent)}
.cw-excerpt{margin:0;display:flex;flex-direction:column;min-height:0;flex:1;container-type:inline-size}
.cw-excerpt blockquote{margin:0;flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;padding:12px 15px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px;line-height:1.55;scrollbar-width:thin;outline-offset:-3px!important}
.cw-excerpt blockquote[hidden]{display:none}
.cw-excerpt figcaption{display:flex;align-items:center;gap:6px;min-height:34px;padding:0 6px 0 10px;font-size:12.5px;color:var(--cg-text-muted);background:color-mix(in oklch,var(--cg-text) 4%,transparent)}
.cw-excerpt figcaption .cw-glyph{width:15px;height:15px}
.cw-excerpt figcaption>span{flex:0 1 auto;min-width:30px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--cg-text)}
.cw-excerpt figcaption>small{flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.cw-excerpt figcaption>:is(button,a){border:0;background:transparent;border-radius:6px;padding:4px 7px;cursor:pointer;color:var(--cg-accent);white-space:nowrap;text-decoration:none;flex:none}
.cw-excerpt figcaption>button[aria-expanded]{padding:4px 2px;margin-inline-start:-5px;color:inherit}
.cw-excerpt figcaption>:is(button,a):hover:not(:disabled){background:var(--cg-hover)}
.cw-excerpt figcaption>button:disabled{opacity:.45;cursor:default}
@container(max-width:250px){.cw-excerpt figcaption>small{display:none}}
.cw-image{margin:0;display:flex;flex-direction:column;min-height:0;flex:1}
.cw-image img{display:block;width:100%;flex:1;min-height:0;object-fit:cover}
.cw-image figcaption{padding:7px 11px;font-size:13px;color:var(--cg-text-muted);display:flex;gap:10px}
.cw-image figcaption a{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cw-side footer .cw-tool:not(.cw-primary){border:1px solid var(--cg-border-strong)}.cw-flow .cw-role{padding-inline:0}
.cw-record{display:flex;flex-direction:column;min-height:0;flex:1}
.cw-record>header{display:flex;gap:7px;align-items:center;padding:8px 12px;font-size:13px;font-weight:600}
.cw-record>header span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cw-scroll{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;padding:2px 12px 12px;scrollbar-width:thin}
.cw-file{display:flex;gap:10px;align-items:center;flex:1;border:0;background:transparent;padding:12px 14px;text-align:start;cursor:pointer;min-width:0}
.cw-file:disabled{cursor:default}
.cw-file span{min-width:0;font-weight:550;overflow-wrap:anywhere}.cw-file small{display:block;color:var(--cg-text-muted);font-weight:400;font-size:12.5px}
.cw-code pre,.cw-code .cw-prose{margin:0;font:13px/1.55 var(--cg-font-mono);white-space:pre;overflow-x:auto;tab-size:2}
.cw-code small{color:var(--cg-text-muted);font-size:12px}
.cw article[data-kind=Code]{background:var(--cg-code-bg)}
.cw-link{display:flex;gap:8px;align-items:center;min-width:0}.cw-link .cw-glyph{color:var(--cg-text-muted)}.cw-link .cw-prose{flex:1}
.cw-check{display:flex;gap:9px;align-items:flex-start}.cw-check>div{flex:1;min-width:0}
.cw-check input{width:17px;height:17px;margin:2.5px 0 0;accent-color:var(--cg-accent);flex:none}
.cw-check [data-done=true]{color:var(--cg-text-muted);text-decoration:line-through}
.cw-grid{overflow:auto;scrollbar-width:thin}.cw-grid table{border-collapse:collapse;font-size:13.5px;font-variant-numeric:tabular-nums;min-width:100%}
.cw-grid :is(th,td){text-align:start;padding:6px 11px;border-block-end:1px solid var(--cw-line,var(--cg-border));vertical-align:top}.cw-grid th{font-weight:600;white-space:nowrap}
.cw-data{margin-block-start:7px;font-size:13px}.cw-data summary{color:var(--cg-text-muted);cursor:pointer;width:max-content;border-radius:5px}.cw-data .cw-prose{font:13px/1.55 var(--cg-font-mono);padding:7px 9px;background:var(--cg-surface-sunken);border-radius:7px;margin-block-start:5px}
.cw-bars{display:grid;gap:6px;font-size:13px;font-variant-numeric:tabular-nums}.cw-bars>div{display:grid;grid-template-columns:minmax(48px,auto) 1fr auto;align-items:center;gap:9px}
.cw-bars span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.cw-bars i{height:14px;border-radius:0 4px 4px 0;background:var(--cg-accent);min-width:2px}.cw-bars b{font-weight:550}
.cw-map{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;opacity:0}

.cw-model{display:flex;flex-direction:column;min-height:0;flex:1}
.cw-model-bar{display:flex;align-items:center;gap:9px;padding:6px 6px 6px 8px;font-size:12.5px;color:var(--cg-text-muted)}
.cw-model-bar>[role=status]{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cw-model[data-ok=true] .cw-model-bar>[role=status]{color:color-mix(in oklch,var(--cg-success) 72%,var(--cg-text))}.cw-model[data-ok=false] .cw-model-bar>[role=status]{color:var(--cg-danger)}
.cw-model textarea{flex:1;min-height:150px;resize:none;border:0;padding:10px 14px;background:var(--cg-code-bg);font:13px/1.6 var(--cg-font-mono);tab-size:2;white-space:pre;overflow:auto;outline-offset:-3px!important}
.cw-diagram{flex:1;min-height:120px;width:100%;padding:6px;box-sizing:border-box}
.cw-diagram[data-stale=true]{opacity:.45}
.cw-diagram path{fill:none;stroke:color-mix(in oklch,var(--cg-text) 42%,transparent);stroke-width:1.5}.cw-diagram [data-kind=relation]>path{stroke-dasharray:4 4}
.cw-diagram circle{fill:color-mix(in oklch,var(--cg-text) 60%,var(--cg-surface-raised))}
.cw-diagram text{font:13px var(--cg-font);fill:var(--cg-text);text-anchor:middle}.cw-diagram g[data-kind]>text{font-size:11.5px;fill:var(--cg-text-muted);paint-order:stroke;stroke:var(--cg-surface-raised);stroke-width:5px}
.cw-concept{cursor:pointer}.cw-concept rect{fill:var(--cg-accent-soft);stroke:color-mix(in oklch,var(--cg-accent) 55%,transparent)}.cw-concept:is(:hover,:focus-visible) rect{stroke:var(--cg-accent);stroke-width:2.2}
.cw-problems{list-style:none;margin:0;padding:8px 14px;font-size:12.5px;line-height:1.5;border-block-start:1px solid var(--cg-border);overflow-wrap:anywhere}
.cw-model .cw-quiet{padding:12px 14px}

.cw-float{position:absolute;z-index:20;transform:translate(-50%,-100%);animation:cw-fade .13s}
.cw-float[data-below]{transform:translate(-50%,0)}
.cw-float.cw-low{inset:auto auto 16px 50%;transform:translate(-50%,0)}
@keyframes cw-fade{from{opacity:0}}
.cw-tools,.cw-dock,.cw-zoom>div{display:flex;align-items:center;gap:2px;padding:4px;border-radius:12px;background:var(--cg-surface-raised);box-shadow:var(--cw-lift)}
.cw-tools input{height:32px;width:168px;border:0;border-radius:7px;padding:0 9px;background:var(--cg-surface-sunken)}
.cw-tools .cw-tool{text-transform:none}.cw-tools .cw-menu>.cw-tool{text-transform:capitalize}
.cw-count{padding:0 9px;font-size:13px;color:var(--cg-text-muted);white-space:nowrap;max-width:260px;overflow:hidden;text-overflow:ellipsis}
/* What the canvas says stands above the dock, clear of the bar that belongs to a selection. */.cw-area:has(.cw-world)>.cw-hint,.cw-area:has(.cw-world)~.cw-hint{inset-block:auto 76px}
.cw-dock{position:absolute;z-index:15;inset:auto auto 16px 50%;translate:-50% 0}
.cw-dock .cw-tool{height:38px;min-width:38px}.cw-dock .cw-glyph{width:19px;height:19px}
.cw-dock>i{width:1px;height:20px;background:var(--cg-border);margin:0 3px}
.cw-zoom{position:absolute;z-index:14;inset:auto 16px 16px auto;display:flex;flex-direction:column;align-items:flex-end;gap:8px}
.cw-pct{min-width:50px!important;font-variant-numeric:tabular-nums;color:var(--cg-text-muted)}
.cw-overview{width:168px;height:108px;border-radius:10px;background:var(--cg-surface-raised);box-shadow:var(--cw-lift);cursor:crosshair;touch-action:none}
.cw-overview rect{fill:color-mix(in oklab,var(--cw-tone,var(--cg-text)) 34%,transparent)}.cw-overview rect[data-kind=Frame]{fill:color-mix(in oklch,var(--cg-text) 8%,transparent)}
.cw-overview .cw-port-box{fill:var(--cg-accent-soft);stroke:var(--cg-accent);stroke-width:1.5px;vector-effect:non-scaling-stroke}
.cw-hint{position:absolute;z-index:25;inset:14px auto auto 50%;translate:-50% 0;max-width:min(520px,86%);padding:8px 14px;border-radius:10px;background:var(--cg-text);color:var(--cg-bg);font-size:13px;animation:cw-fade .15s;pointer-events:none;overflow-wrap:anywhere}
.cw-hint+.cw-hint{inset-block-start:60px}
.cw-empty{position:absolute;inset:0;display:grid;align-content:center;justify-items:center;gap:4px;color:var(--cg-text-muted);pointer-events:none;padding:0 24px 60px;text-align:center}.cw-empty p{margin:0}.cw-empty p:first-child{font-size:19px;color:var(--cg-text);font-weight:550}
.cw-marquee{position:absolute;border:1px solid var(--cg-accent);background:var(--cg-accent-soft);border-radius:3px;pointer-events:none}

.cw[data-mode=Flow] .cw-area{overflow:auto;overscroll-behavior:contain;background:var(--cg-surface);scrollbar-gutter:stable}
.cw-doc{max-width:720px;margin:0 auto;padding:44px 24px 96px 64px;box-sizing:border-box;font-size:16px;line-height:1.62;min-height:100%;display:flex;flex-direction:column}
.cw-row{position:relative;display:flex;gap:9px;padding:3px 6px;border-radius:6px;scroll-margin:70px}
.cw-row[data-selected]{background:var(--cg-accent-soft)}
.cw-row[data-drop]::after{content:"";position:absolute;inset-inline:0;height:3px;border-radius:2px;background:var(--cg-accent)}.cw-row[data-drop=before]::after{inset-block-start:-2px}.cw-row[data-drop=after]::after{inset-block-end:-2px}
.cw-block{flex:1;min-width:0}
.cw-row .cw-role{padding:2px 0 0}.cw-row .cw-role:has(+.cw-record,+*>.cw-record){padding:10px 13px 0}.cw-row .cw-origin{padding:2px 0 0}
.cw-gutter{position:absolute;inset-inline-end:100%;inset-block-start:4px;display:flex;align-items:center;gap:0;opacity:0;transition:opacity .12s;color:var(--cg-text-muted)}
.cw-row:is(:hover,:focus-within,[data-selected])>.cw-gutter{opacity:1}
.cw-gutter button,.cw-gutter .cw-handle{display:grid;place-items:center;width:24px;height:26px;border:0;padding:0;background:transparent;border-radius:5px;cursor:pointer;color:inherit}.cw-gutter .cw-handle{cursor:grab;touch-action:none}
.cw-gutter :is(button,.cw-handle):hover{background:var(--cg-hover);color:var(--cg-text)}
.cw-fold{position:absolute;inset-inline-start:-15px;inset-block-start:0;height:100%;max-height:44px;width:20px;border:0;padding:0;background:transparent;cursor:pointer;color:var(--cg-text-muted);opacity:0;display:grid;place-items:center;z-index:1}.cw-fold .cw-glyph{width:14px;height:14px}
.cw-row:hover>.cw-fold,.cw-fold:focus-visible,.cw-fold[aria-expanded=false]{opacity:1}
.cw-row:has(>.cw-fold)>.cw-gutter{inset-inline-end:calc(100% + 13px)}
.cw-row[data-kind=Heading]{margin-block-start:20px}.cw-row[data-kind=Heading] .cw-prose{font-size:28px;line-height:1.22;font-weight:680;letter-spacing:-.016em}
.cw-row[data-kind=Heading][data-level="2"] .cw-prose{font-size:22px}.cw-row[data-kind=Heading][data-level="3"] .cw-prose{font-size:18px;letter-spacing:-.005em}
.cw-row[data-kind=Heading]:first-child{margin-block-start:0}
.cw-row[data-kind=Section] .cw-prose{font-weight:620}
.cw-row[data-kind=Quote] .cw-prose{font-style:italic;color:color-mix(in oklch,var(--cg-text) 78%,var(--cg-bg));padding-inline-start:18px;border-inline-start:1px solid var(--cg-border-strong)}
.cw-mark{flex:none;min-width:17px;text-align:end;color:var(--cg-text-muted);font-variant-numeric:tabular-nums}
.cw-row[data-kind=Code] .cw-code{background:var(--cg-code-bg);border-radius:8px;padding:11px 14px}
.cw-row:is([data-kind=Model],[data-kind=Highlight],[data-kind=File]) .cw-block{border-radius:9px;box-shadow:0 0 0 1px var(--cw-line);background:var(--cg-surface-raised);overflow:clip;margin-block:5px}
.cw-row[data-kind=Highlight] blockquote{max-height:320px}.cw-row[data-kind=Model] .cw-diagram{height:300px;flex:none}.cw-row[data-kind=File] .cw-scroll{max-height:380px}
.cw-row[data-kind=Model] .cw-block{overflow:visible}
.cw-row[data-kind=Image] img{border-radius:9px;object-fit:contain;max-height:520px;width:auto;max-width:100%;align-self:flex-start}
.cw-row[data-kind=Divider] hr{border:0;border-block-start:1px solid var(--cg-border-strong);margin:14px 0}
.cw-row[data-tone] .cw-block{background:color-mix(in oklab,var(--cw-tone) 13%,transparent);border-radius:7px;padding:5px 11px}
.cw-slash{inset-block-start:100%;width:272px;font-size:14px;line-height:1.4}
.cw-tail{flex:1;min-height:120px;border:0;background:transparent;text-align:start;padding:4px 6px;color:var(--cg-text-muted)!important;cursor:text;align-self:stretch;display:flex;align-items:flex-start;outline-offset:-6px!important}

.cw-side{width:310px;flex:none;display:flex;flex-direction:column;gap:9px;padding:9px 12px 12px;box-sizing:border-box;border-inline-start:1px solid var(--cg-border);background:var(--cg-surface);min-height:0;overflow:auto}
.cw-side header{display:flex;align-items:center;justify-content:space-between}.cw-side h2{font-size:14px;margin:0;font-weight:620}
.cw-side>input{height:34px;border:1px solid var(--cg-border-strong);border-radius:8px;padding:0 10px;background:var(--cg-surface-raised)}
.cw-side footer{display:flex;gap:4px;flex-wrap:wrap}
.cw-side>.cw-scroll{padding:0 4px;font-size:14px}
.cw-list{list-style:none;margin:0 -6px;padding:0}.cw-list button{display:block;width:100%;border:0;background:transparent;text-align:start;padding:7px 8px;border-radius:7px;cursor:pointer}.cw-list button:hover{background:var(--cg-hover)}
.cw-list button>time{float:inline-end;margin-inline-start:10px;color:var(--cg-text-muted);font-size:12px;line-height:1.7;font-variant-numeric:tabular-nums}
.cw-cue{float:inline-end;margin-inline-start:10px;padding:2px 10px;border:1px solid var(--cg-border-strong);border-radius:7px;font-size:12.5px;font-weight:500}.cw-list button:hover .cw-cue{background:var(--cg-surface-raised)}
.cw-list b{display:block;font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.cw-list small{color:var(--cg-text-muted);font-size:12.5px}.cw-list small[data-kind=disputed]{color:var(--cg-danger)}
.cw-side h3{font-size:12.5px;font-weight:600;margin:8px 0 -2px;color:var(--cg-text-muted)}.cw-side p{margin:0;font-size:13.5px;line-height:1.5}.cw-side [role=alert]{color:var(--cg-danger)}
.cw-form{display:flex;flex-direction:column;gap:10px}.cw-holdings .cw-form{padding:4px 8px 14px}.cw-holdings button[aria-expanded=true]{background:var(--cg-hover)}
.cw-form>label{display:grid;gap:4px;font-size:13px;font-weight:550}.cw-form input:not([type=checkbox]){height:32px;border:1px solid var(--cg-border-strong);border-radius:8px;padding:0 10px;background:var(--cg-surface-raised);font-weight:400;min-width:0}
.cw-form fieldset{border:0;margin:0;padding:0;font-size:13px}.cw-form legend{font-weight:550;padding:0}.cw-tick{display:flex;gap:8px;align-items:center;padding:4px 0}.cw-form summary{cursor:pointer;font-size:13px;padding:3px 0}.cw-form ul{margin:4px 0;padding-inline-start:18px;font-size:12.5px;overflow-wrap:anywhere}
.cw-facts{margin:0;display:grid;gap:5px;font-size:13px}.cw-facts>div{display:grid;grid-template-columns:78px 1fr;gap:8px}.cw-facts dt{color:var(--cg-text-muted)}.cw-facts dd{margin:0;overflow-wrap:anywhere}.cw-facts code{font-size:12px}
.cw-track{list-style:none;display:grid;grid-template-columns:repeat(4,1fr);gap:4px;margin:0;padding:0;font-size:11.5px}.cw-track li{border-block-start:3px solid var(--cg-border-strong);padding-block-start:4px;color:var(--cg-text-muted);overflow:hidden;text-overflow:ellipsis}.cw-track li[data-done]{border-color:var(--cg-accent)}.cw-track li[aria-current]{color:var(--cg-text);font-weight:620}
.cw-finding{gap:6px;padding-block-end:8px}.cw-finding>:not(header){margin:0 12px}.cw-finding p{font-size:13px;line-height:1.45}.cw-finding>header{padding-block-end:2px}
.cw-finding[data-points=supports]>header .cw-glyph{color:var(--cg-success)}.cw-finding[data-points=contradicts]>header .cw-glyph{color:var(--cg-danger)}.cw-finding[data-old]>header{color:var(--cg-text-muted)}.cw-finding[data-old]>header .cw-glyph{color:inherit}
.cw-looked{color:var(--cg-text-muted);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.cw-old{font-size:13px;color:var(--cg-warning)}
.cw-finding>footer{display:flex;align-items:center;gap:8px;min-height:28px;margin-block-start:auto!important;font-size:12px;color:var(--cg-text-muted)}.cw-finding>footer time{margin-inline-start:auto;white-space:nowrap;font-variant-numeric:tabular-nums}
.cw-from{border:0;background:transparent;padding:0;font:inherit;color:var(--cg-accent);cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.cw-from:hover{text-decoration:underline}
.cw-claimed{margin:0;padding:10px 12px;border-radius:8px;background:var(--cg-hover);font-size:13.5px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}
.cw-form textarea,.cw-form select{border:1px solid var(--cg-border-strong);border-radius:8px;padding:8px 10px;background:var(--cg-surface-raised);color:var(--cg-text);font:400 13px/1.5 var(--cg-font);width:100%;box-sizing:border-box;resize:vertical}.cw-form select{height:32px;padding-block:0}
.cw-side h3{margin:14px 0 4px;font-size:13px;font-weight:600}.cw-checks li{padding:6px 2px}.cw-checks small{white-space:normal}
.cw-artifact{gap:9px;padding-block-end:10px}.cw-artifact>:not(header){margin:0 12px}.cw-artifact p{font-size:13px;line-height:1.45}.cw-artifact>.cw-tool{align-self:flex-start;margin-inline-start:6px}
.cw-keys{margin:0;display:grid;gap:7px;font-size:13.5px}.cw-keys>div{display:flex;justify-content:space-between;gap:12px}.cw-keys dd{margin:0;color:var(--cg-text-muted);text-align:end}.cw-keys kbd{font:12.5px var(--cg-font);font-weight:550}
.cw-lightbox{position:fixed;inset:0;z-index:200;display:grid;place-items:center;padding:36px;background:oklch(12% .01 258/.86);animation:cw-fade .15s}.cw-lightbox img{max-width:100%;max-height:calc(100vh - 72px);border-radius:6px}.cw-lightbox .cw-tool{position:absolute;inset:14px 14px auto auto;color:oklch(98% .003 250)}
.cw[data-presenting] .cw-bar{display:none}
.cw-reading{overflow-wrap:anywhere;line-height:1.62}.cw-reading :is(h1,h2,h3,h4,h5,h6){line-height:1.25;margin:1.3em 0 .4em;letter-spacing:-.012em;font-weight:650}.cw-reading h1{font-size:1.75em}.cw-reading h2{font-size:1.36em}.cw-reading h3{font-size:1.14em}.cw-reading :is(h4,h5,h6){font-size:1em}.cw-reading>:first-child{margin-block-start:0}
.cw-reading p{margin:.55em 0;white-space:pre-wrap}.cw-reading blockquote{margin:.8em 0;padding-inline-start:20px;font-style:italic;white-space:pre-wrap}.cw-reading pre{background:var(--cg-code-bg);border-radius:8px;padding:11px 14px;overflow:auto;font:13px/1.55 var(--cg-font-mono)}.cw-reading pre code{background:none;padding:0;font:inherit}.cw-reading hr{border:0;border-block-start:1px solid var(--cg-border-strong);margin:1.4em 0}.cw-entry{display:flex;gap:9px;margin:.2em 0}.cw-other small{color:var(--cg-text-muted)}

@container cw (max-width:1100px){.cw-main:has(.cw-side) .cw-zoom{inset-block-end:76px}}
.cw-lead:has(form) [role=status]{display:none}
@container cw (max-width:560px){.cw-bar{flex-wrap:wrap}}
@container cw (max-width:900px){.cw-bar:has(.cw-lead form)>:not(.cw-lead){display:none}.cw-bar .cw-tool:has(.cw-glyph){font-size:0;gap:0}.cw-bar .cw-links{display:none}}
@container cw (max-width:640px){.cw-status:not([data-paused]){display:none}.cw-bar{gap:1px;padding-inline:5px}.cw-lead{flex:0 0 auto}.cw-lead>select{max-width:92px}.cw-overview{display:none}.cw-zoom{inset:auto 10px 74px auto}.cw-zoom .cw-tool:not(.cw-pct):not(:last-child){display:none}.cw-doc{padding:28px 14px 80px 54px}.cw-side{position:absolute;inset:0 0 0 auto;z-index:40;width:min(310px,92%);box-shadow:var(--cw-lift)}}
@container cw (max-width:480px){.cw-bar [aria-label=Redo],.cw-lead>.cw-tool{display:none}.cw-seg button{padding:0 8px}.cw-bar .cw-tool{min-width:28px;padding:0 4px}.cw-dock .cw-tool{min-width:34px;padding:0 5px}.cw-tools input{width:120px}}
@media (pointer:coarse){.cw-tool{height:40px;min-width:40px}.cw-pop button{min-height:42px}.cw-gutter{opacity:1}}
@media (prefers-reduced-motion:reduce){.cw *{animation:none!important;transition:none!important}}
.ps-bar{display:flex;align-items:center;gap:10px;flex:none;width:min(720px,100% - 24px);margin:10px auto;padding:8px 8px 8px 12px;box-sizing:border-box;border:1px solid var(--cg-border);border-radius:var(--cg-radius-xl);background:var(--cg-surface-raised);color:var(--cg-text);font:13px/1.4 var(--cg-font);animation:ps-in .22s var(--cg-ease-out)}
.ps-bar[data-on]{border-color:color-mix(in oklch,var(--cg-accent) 45%,var(--cg-border))}
.ps-bar svg{flex:none;color:var(--cg-accent)}
.ps-bar p{flex:1;min-width:0;margin:0;display:grid}
.ps-bar p span{color:var(--cg-text-muted);overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2}
@keyframes ps-in{from{opacity:0;transform:translateY(-6px)}}
.ps-bar button,.ps button,.ps-panel button{font:500 13px/1.3 var(--cg-font);color:var(--cg-text);cursor:pointer}
.ps-bar button,.ps-acts button,.ps-buttons button,.ps-ask button,.ps-quiet{flex:none;min-height:30px;padding:0 11px;border:1px solid transparent;border-radius:var(--cg-radius-md);background:transparent;transition:background .15s}
.ps-bar button:hover,.ps-acts button:hover,.ps-quiet:hover{background:var(--cg-hover)}
.ps-bar .ps-main,.ps .ps-main{background:var(--cg-accent-interactive);color:var(--cg-accent-interactive-contrast)}
.ps-bar .ps-main:hover,.ps .ps-main:hover:not(:disabled){background:var(--cg-accent-hover)}
.ps button:disabled,.ps-bar button:disabled{opacity:.45;cursor:default}
.ps-bar button:focus-visible,.ps button:focus-visible,.ps-panel button:focus-visible,.ps textarea:focus-visible{outline:2px solid var(--cg-focus);outline-offset:1px}
.ps{display:grid;gap:12px;color:var(--cg-text);font:13px/1.5 var(--cg-font)}
.ps>header{display:flex;align-items:center;justify-content:space-between}
.ps h3,.ps-panel h3{margin:0;font:600 14px/1.3 var(--cg-font);color:var(--cg-text)}
.ps h4{margin:6px 0 -4px;font:600 12px/1.3 var(--cg-font);color:var(--cg-text-muted)}
.ps p{margin:0}
.ps-quiet{color:var(--cg-text-muted)!important}
.ps-lead,.ps-none,.ps-mine span,.ps-ready span,.ps-list span{color:var(--cg-text-muted)}
.ps-ask{display:grid;grid-template-columns:1fr auto;align-items:end;gap:6px;padding:8px;border:1px solid var(--cg-border-strong);border-radius:var(--cg-radius-lg);background:var(--cg-surface-raised)}
.ps-ask:focus-within{border-color:var(--cg-focus)}
.ps textarea{width:100%;box-sizing:border-box;resize:vertical;border:0;background:transparent;color:var(--cg-text);font:13px/1.5 var(--cg-font)}
.ps .ps-ask textarea{resize:none;outline:0;field-sizing:content;max-height:160px}
.ps textarea::placeholder{color:var(--cg-placeholder)}
.ps-note{padding:7px 10px;border-radius:var(--cg-radius-md);background:var(--cg-surface-sunken)}
.ps ul{list-style:none;margin:0;padding:0}
.ps-mine>li{padding:12px 0;border-top:1px solid var(--cg-border)}
.ps-mine>li:last-child{border-bottom:1px solid var(--cg-border)}
.ps-row{display:flex;align-items:flex-start;gap:12px}
.ps-row>div{flex:1;min-width:0;display:grid;overflow-wrap:anywhere}
.ps-row small{font-size:12px;color:var(--cg-text-muted)}
.ps-mine>li[data-off] .ps-row>div{color:var(--cg-text-muted)}
.ps .ps-switch{flex:none;width:38px;height:24px;padding:0;border:0;border-radius:12px;background:var(--cg-text-muted);transition:background .2s;position:relative}
.ps .ps-switch::after{content:"";position:absolute;inset:-6px}
.ps .ps-switch i{position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:9px;background:var(--cg-surface);transition:transform .2s var(--cg-ease-out)}
.ps .ps-switch[aria-checked=true]{background:var(--cg-accent-interactive)}
.ps .ps-switch[aria-checked=true] i{transform:translateX(14px)}
.ps-acts{display:flex;flex-wrap:wrap;gap:2px;margin:6px 0 0 -11px}
.ps-acts button{color:var(--cg-text-muted)}
.ps .ps-danger{color:var(--cg-danger-text)}
.ps-edit{margin-top:8px}
.ps .ps-edit textarea{padding:10px;border:1px solid var(--cg-border);border-radius:var(--cg-radius-md);background:var(--cg-surface-sunken);font:12px/1.55 var(--cg-font-mono)}
.ps-edit [role=alert]{margin-top:6px;color:var(--cg-danger-text)}
.ps-ready{display:grid;gap:6px}
.ps-ready button{display:grid;width:100%;padding:10px 12px;text-align:left;border:1px solid var(--cg-border);border-radius:var(--cg-radius-lg);background:transparent;transition:background .15s}
.ps-ready button:hover{background:var(--cg-hover)}
.ps-ready button[aria-pressed=true]{border-color:var(--cg-accent);background:var(--cg-accent-soft)}
.ps-ready span{font-weight:400}
.ps-panels{display:flex;gap:10px}
.ps-panels[data-place=side]{flex-direction:column;margin-bottom:16px}
.ps-panels[data-place=top]{flex:none;padding:10px 16px;overflow-x:auto;border-bottom:1px solid var(--cg-border)}
.ps-panels[data-place=top] .ps-panel{flex:1 1 260px;min-width:220px;max-width:460px;max-height:210px;overflow-y:auto}
.ps-panel{display:grid;align-content:start;gap:8px;padding:12px;border:1px solid var(--cg-border);border-radius:var(--cg-radius-lg);background:var(--cg-surface-raised);color:var(--cg-text);font:13px/1.5 var(--cg-font)}
.ps-panel header{display:flex;align-items:baseline;justify-content:space-between;gap:10px}
.ps-panel header span{font-size:12px;color:var(--cg-text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ps-panel p{margin:0;overflow-wrap:anywhere}
.ps-text{white-space:pre-wrap}
.ps-callout{padding:8px 10px;border-radius:var(--cg-radius-md);background:var(--cg-surface-sunken)}
.ps-callout[data-tone=info]{background:var(--cg-accent-soft)}
.ps-callout[data-tone=warning]{background:var(--cg-danger-bg)}
.ps-facts{display:grid;gap:2px;margin:0}
.ps-facts div{display:flex;justify-content:space-between;gap:12px}
.ps-facts dt{color:var(--cg-text-muted)}
.ps-facts dd{margin:0;font-variant-numeric:tabular-nums;font-weight:600}
.ps-list{list-style:none;margin:0 -8px;padding:0}
.ps-list button,.ps-list div{display:grid;width:100%;box-sizing:border-box;padding:6px 8px;border:0;border-radius:var(--cg-radius-md);background:transparent;text-align:left}
.ps-list button:hover{background:var(--cg-hover)}
.ps-list b{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ps-list span{font-weight:400;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ps-buttons{display:flex;flex-wrap:wrap;gap:6px}
.ps-buttons button{border-color:var(--cg-border-strong)}
.ps-buttons button:hover{background:var(--cg-hover)}
@media (pointer:coarse){.ps-bar button,.ps-acts button,.ps-buttons button,.ps-ask button{min-height:42px}}
@media (max-width:640px){.ps-bar{flex-wrap:wrap}.ps-bar p{flex-basis:calc(100% - 40px)}}
@media (prefers-reduced-motion:reduce){.ps-bar{animation:none}.ps *{transition:none!important}}
.de{container:de/inline-size;display:flex;flex-direction:column;flex:1;min-height:320px;min-width:0;border:1px solid var(--cg-border);border-radius:var(--cg-radius-md);overflow:hidden;background:var(--cg-surface);color:var(--cg-text);font:13px/1.5 var(--cg-font)}
.de-bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px;border-bottom:1px solid var(--cg-border)}
.de button{min-height:28px;padding:0 9px;border:0;border-radius:var(--cg-radius-sm);background:transparent;color:var(--cg-text);font:500 12.5px/1 var(--cg-font);cursor:pointer}
.de button:hover:not(:disabled){background:var(--cg-hover)}
.de button:disabled{opacity:.4;cursor:default}
.de button:focus-visible,.de input:focus-visible,.de-page:focus-visible,.de-diff:focus-visible{outline:2px solid var(--cg-focus);outline-offset:-2px}
.de-modes{display:inline-flex;gap:1px;padding:2px;border-radius:var(--cg-radius-md);background:var(--cg-surface-sunken)}
.de-modes button{min-height:24px;color:var(--cg-text-muted)}
.de-modes button[aria-pressed=true]{background:var(--cg-surface-raised);color:var(--cg-text);box-shadow:0 1px 2px color-mix(in oklch,var(--cg-text) 14%,transparent)}
.de-tools{display:inline-flex}
.de-tools button,.de .de-find{display:inline-grid;place-items:center;width:28px;padding:0}
.de-tools b,.de-tools i,.de-tools span{font-size:14px}.de-tools i{font-family:Georgia,serif}.de-tools code{font:600 11px/1 var(--cg-font-mono)}
.de .de-find{margin-inline-start:auto}
.de .de-find[aria-pressed=true]{background:var(--cg-accent-soft);color:var(--cg-accent)}
.de .de-ask{background:var(--cg-accent-interactive);color:var(--cg-accent-interactive-contrast)}
.de .de-ask:hover{background:var(--cg-accent-hover)!important}
.de-search{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px;border-bottom:1px solid var(--cg-border)}
.de-search input{flex:1 1 120px;min-width:0;height:28px;box-sizing:border-box;padding:0 8px;border:1px solid var(--cg-border-strong);border-radius:var(--cg-radius-sm);background:var(--cg-surface-raised);color:var(--cg-text);font:13px var(--cg-font)}
.de-search span{color:var(--cg-text-muted);font-size:12px;min-width:62px}
.de-body{flex:1;min-height:0;display:flex}
.de-body>*{flex:1 1 0;min-width:0;min-height:0}
.de-write{display:flex;font:12.5px/20px var(--cg-font-mono)}
.de-write:focus-within{box-shadow:inset 0 0 0 2px var(--cg-focus)}
.de-gutter{flex:none;overflow:hidden;padding:10px 8px 60px 10px;text-align:right;color:var(--cg-text-faint);user-select:none;font-variant-numeric:tabular-nums}
.de-stack{position:relative;flex:1;min-width:0}
.de-layer,.de-stack textarea{position:absolute;inset:0;box-sizing:border-box;margin:0;padding:10px 14px 60px calc(var(--de-digits,2)*1ch + 26px);border:0;font:inherit;tab-size:2;letter-spacing:0;white-space:pre;scrollbar-gutter:stable;scrollbar-width:thin}
.de-stack:has([data-plain]) textarea{padding-left:6px}
.de-stack[data-folds] :is(.de-layer,textarea){white-space:pre-wrap;overflow-wrap:break-word;word-break:normal}
.de-layer{overflow:hidden;pointer-events:none;counter-reset:line}
.de-layer div{position:relative;min-height:20px;counter-increment:line}
.de-layer div::before{content:counter(line);position:absolute;left:calc(-1ch*var(--de-digits,2) - 14px);width:calc(var(--de-digits,2)*1ch);text-align:right;color:var(--cg-text-muted);font-weight:400;font-style:normal}
.de-stack textarea{width:100%;height:100%;resize:none;outline:0;overflow:auto;background:transparent;color:transparent;caret-color:var(--cg-text)}
.de .de-stack textarea:focus-visible{outline:0!important}
.de-stack textarea[data-plain]{color:inherit}
.de-stack textarea::selection{background:color-mix(in oklch,var(--cg-accent) 28%,transparent)}
.de-head{font-weight:700}.de-mark{color:var(--cg-accent);font-style:normal}.de-em{font-weight:700}.de-link,.de-word{color:var(--cg-accent)}.de-note{color:var(--cg-text-muted);font-style:italic}.de-code,.de-text,.de-num{color:color-mix(in oklch,var(--cg-success) 72%,var(--cg-text))}
.gxp-reading-modes{align-self:flex-start;margin:0 0 8px}
.gxp-reading-modes button{padding:0 10px;border:0;border-radius:var(--cg-radius-sm);background:transparent;font:500 12.5px/1 var(--cg-font);cursor:pointer}
.gxp-reading-modes button:focus-visible{outline:2px solid var(--cg-focus)}
.cw-artifact>.cw-tool[data-link]{color:var(--cg-accent);font-weight:500}
.gxp-page{position:relative}.gxp-page::after{content:"";display:block;position:sticky;inset-block-end:-1px;height:26px;margin-block-start:-26px;background:linear-gradient(to top,var(--cg-surface),transparent);pointer-events:none}.gxp-page pre:focus-visible{outline:2px solid var(--cg-focus,var(--cg-accent));outline-offset:2px}.gxp-told{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.gxp-pick{user-select:none;position:absolute;z-index:2;display:flex;gap:2px;padding:3px;border:1px solid var(--cg-border-strong);border-radius:10px;background:var(--cg-surface-raised);box-shadow:var(--cg-shadow-md,0 6px 18px rgb(0 0 0/.16))}
.gxp-pick button{height:28px;padding:0 10px;border:0;border-radius:7px;background:transparent;color:var(--cg-text);font:500 13px/1 var(--cg-font);white-space:nowrap;cursor:pointer}.gxp-pick button:hover{background:var(--cg-hover)}.gxp-pick button:focus-visible{outline:2px solid var(--cg-focus)}
.gxp-page{flex:1;min-height:0;color:var(--cg-text);background:var(--cg-surface);border:1px solid var(--cg-border);border-radius:var(--cg-radius-md);font-family:var(--cg-font)}
.de-page{overflow:auto;padding:18px 22px 60px;font-size:14px}
.de[data-mode=split] .de-page{border-inline-start:1px solid var(--cg-border)}
.de-page .cw-reading{max-width:72ch;margin:0 auto}
.de-page .cw-reading>:first-child{margin-top:0}
.de-page pre{overflow:auto;padding:10px 12px;border-radius:var(--cg-radius-md);background:var(--cg-code-bg);font:12.5px/1.6 var(--cg-font-mono)}
.de-page pre code{padding:0;background:none}
.de-none{color:var(--cg-text-muted)}
.de-diff{overflow:auto;padding:10px;font:12.5px/20px var(--cg-font-mono)}
.de-diff section{margin-bottom:12px;border:1px solid var(--cg-border);border-radius:var(--cg-radius-md);overflow:hidden}
.de-diff header{display:flex;align-items:center;justify-content:space-between;padding:2px 4px 2px 10px;font:12px var(--cg-font);color:var(--cg-text-muted)}
.de-diff [data-was],.de-diff [data-now]{padding:0 10px 0 24px;position:relative;white-space:pre-wrap;overflow-wrap:anywhere}
.de-diff [data-was]{background:color-mix(in oklch,var(--cg-danger) 11%,transparent)}
.de-diff [data-now]{background:color-mix(in oklch,var(--cg-success) 13%,transparent)}
.de-diff [data-was]::before,.de-diff [data-now]::before{position:absolute;left:10px;content:"−"}.de-diff [data-now]::before{content:"+"}
.de-diff .de-none{font:13px var(--cg-font)}
.de-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.de-foot{display:flex;justify-content:space-between;padding:4px 10px;border-top:1px solid var(--cg-border);color:var(--cg-text-muted);font-size:12px;font-variant-numeric:tabular-nums}
@container de (max-width:560px){.de[data-mode=split] .de-body,.de-body:has(.de-page):has(.de-write){flex-direction:column}.de-body:has(.de-write) .de-page{border-inline-start:0!important;border-top:1px solid var(--cg-border)}}
@media (pointer:coarse){.de button{min-height:40px}.de-tools button,.de .de-find{width:40px}}
`;
