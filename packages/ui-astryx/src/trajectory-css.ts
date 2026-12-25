/** Styles of the Observatory. Colour is kept for state and for the one thing that is selected. */
export const trajectoryCss = `
.tj { container: tj / inline-size; display: flex; flex-direction: column; min-width: 0; min-height: 0; flex: 1; height: 100%; color: var(--cg-text); font-family: var(--cg-font); font-size: 13px; line-height: 1.45; background: var(--cg-bg); }
.tj button { font: inherit; color: inherit; }
/* A host page has rules of its own for bare elements. These undo them at the lowest weight, so every rule below still wins. */
:where(.tj, .tjl) :where(button) { min-height: 0; border-radius: 0; }
:where(.tj, .tjl) :where(h2, h3, h4, p, ul, ol, pre) { margin: 0; }
.tj :focus-visible { outline: 2px solid var(--cg-focus); outline-offset: 1px; }
.tj-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.tj .cw-glyph { width: 14px; height: 14px; flex: none; }
.tj-head { display: flex; align-items: flex-start; gap: 16px; padding: 16px 20px 10px; }
.tj-title { flex: 1; min-width: 0; }
.tj-title h2 { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: -0.01em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tj-title p { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 14px; margin: 4px 0 0; color: var(--cg-text-muted); font-variant-numeric: tabular-nums; }
.tj-title p > button { border: 0; min-height: 0; padding: 0; background: none; color: var(--cg-accent-interactive, var(--cg-accent)); cursor: pointer; }
.tj-title p > button.tj-state { color: var(--cg-text); }
.tj-title p > button.is-bad { color: var(--cg-danger-text); }
.tj-title p > button:hover, .tj-gaps button:hover { text-decoration: underline; }
.tj-gaps { position: relative; }
.tj-gaps summary { cursor: pointer; }
.tj-gaps ul { position: absolute; z-index: 5; right: 0; top: 24px; width: min(360px, 80vw); max-height: 280px; overflow: auto; margin: 0; padding: 8px 12px; list-style: none; background: var(--cg-surface-raised); border: 1px solid var(--cg-border-strong); border-radius: var(--cg-radius-md); box-shadow: var(--cg-shadow-md, var(--cg-shadow)); color: var(--cg-text); }
.tj-gaps li { padding: 5px 0; }
.tj-gaps li button { border: 0; padding: 0; background: none; text-align: left; cursor: pointer; }
.tj-state { display: inline-flex; align-items: center; gap: 6px; }
.tj-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--cg-border-strong); }
.tj-dot.is-done { background: var(--cg-success); }
.tj-dot.is-failed { background: var(--cg-danger); }
.tj-dot.is-running { background: var(--cg-accent); animation: tj-breathe 1.8s ease-in-out infinite; }
.tj-dot.is-blocked { background: none; box-shadow: inset 0 0 0 2px var(--cg-accent); }
.tj-dot.is-waiting, .tj-dot.is-unknown { background: none; box-shadow: inset 0 0 0 1.5px var(--cg-text-muted); }
.tj-dot.is-none { background: none; }
@keyframes tj-breathe { 50% { opacity: 0.35; } }
.tj-find { display: flex; align-items: center; gap: 7px; width: 210px; height: 32px; padding: 0 9px; border: 1px solid var(--cg-border); border-radius: var(--cg-radius-md); background: var(--cg-surface); color: var(--cg-text-muted); }
.tj-find:focus-within { border-color: var(--cg-accent); }
.tj-find input { flex: 1; width: auto; min-width: 0; padding: 0; border: 0; border-radius: 0; background: none; color: var(--cg-text); font: inherit; outline: none; }
.tj-find input::-webkit-search-cancel-button { display: none; }
.tj-bar-row { display: flex; align-items: flex-end; gap: 16px; padding: 0 20px; border-bottom: 1px solid var(--cg-border); flex: none; }
.tj-bar-row .tj-find { margin: 0 0 7px auto; height: 28px; }
.tj-tabs { display: flex; gap: 18px; min-width: 0; overflow-x: auto; scrollbar-width: none; }
.tj-tabs button { position: relative; padding: 7px 0 9px; border: 0; background: none; color: var(--cg-text-muted); cursor: pointer; white-space: nowrap; }
.tj-tabs button:hover { color: var(--cg-text); }
.tj-tabs button[aria-selected="true"] { color: var(--cg-text); font-weight: 550; }
.tj-tabs button[aria-selected="true"]::after { content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 2px; border-radius: 2px 2px 0 0; background: var(--cg-accent); }
.tj-main { display: flex; flex: 1; min-height: 0; position: relative; }
.tj-panel { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.tj-rows { flex: 1; overflow: auto; position: relative; outline-offset: -2px !important; }
.tj-rows > div { position: relative; }
.tj-row { position: absolute; left: 0; right: 0; display: grid; grid-template-columns: 18px 7px minmax(120px, 1fr) minmax(0, 190px) 66px minmax(90px, 26%); align-items: center; gap: 8px; padding: 0 20px 0 calc(12px + var(--depth) * 16px); cursor: default; }
.tj-row:hover { background: var(--cg-hover); }
.tj-row.is-chosen { background: var(--cg-accent-soft); }
.tj-rows:focus-visible .tj-row.is-here { box-shadow: inset 2px 0 0 var(--cg-accent); }
.tj-row-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tj-row-title small { margin-left: 10px; color: var(--cg-text-muted); font-size: 12px; }
.tj-row-title small.is-failed { color: var(--cg-danger-text); }
.tj-row.is-fold .tj-row-title { color: var(--cg-text-muted); }
.tj-row-kind { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--cg-text-muted); font-size: 12px; }
.tj-row-took { text-align: right; color: var(--cg-text-muted); font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.tj-row-fall { position: relative; height: 8px; }
.tj-row-fall i { position: absolute; top: 0; height: 8px; border-radius: 2px; background: var(--cg-border-strong); }
.tj-row-fall .is-failed { background: var(--cg-danger); }
.tj-row-fall .is-running { background: var(--cg-accent); }
.tj-row-fall .k-assignment, .tj-row-fall .k-run { height: 3px; top: 2.5px; }
.tj-twist { display: grid; place-items: center; width: 18px; height: 18px; padding: 0; border: 0; background: none; color: var(--cg-text-muted) !important; cursor: pointer; border-radius: 4px; }
.tj-twist:hover { background: var(--cg-active); }
.tj-twist .cw-glyph { width: 11px; height: 11px; transition: transform 160ms var(--cg-ease-out); }
.tj-twist.is-open .cw-glyph { transform: rotate(90deg); }
.tj-twist.is-none { visibility: hidden; }
.tj-time { position: relative; flex: 1; min-height: 0; display: flex; }
.tj-zoom { position: absolute; right: 14px; bottom: 14px; z-index: 4; display: flex; border: 1px solid var(--cg-border); border-radius: var(--cg-radius-md); background: var(--cg-surface-raised); overflow: hidden; }
.tj-zoom button, .tj-icon { display: grid; place-items: center; width: 32px; height: 32px; border: 0; background: none; cursor: pointer; }
.tj-zoom button:hover, .tj-icon:hover { background: var(--cg-hover); }
.tj-zoom button:disabled { opacity: 0.35; cursor: default; }
.tj-lanes { flex: 1; overflow: auto; }
.tj-lanes > div { position: relative; min-height: 100%; }
.tj-lane { position: absolute; left: 0; right: 0; display: flex; border-bottom: 1px solid var(--cg-border); }
.tj-lane-name { position: sticky; left: 0; z-index: 3; width: 140px; flex: none; box-sizing: border-box; padding: 9px 10px 0 20px; background: var(--cg-bg); border-right: 1px solid var(--cg-border); display: flex; flex-direction: column; overflow: hidden; }
.tj-lane-name b, .tj-lane-name span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 550; }
.tj-lane-name span { color: var(--cg-text-muted); font-size: 11.5px; font-weight: 400; }
.tj-lane-bars { position: relative; flex: none; }
.tj-bar { position: absolute; height: 13px; box-sizing: border-box; padding: 0 5px; border: 0; border-radius: 3px; background: var(--cg-active); overflow: hidden; text-align: left; cursor: pointer; font-size: 10.5px !important; line-height: 13px; }
.tj-bar span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tj-bar.k-assignment { background: none; box-shadow: inset 0 0 0 1px var(--cg-border-strong); }
.tj-bar.k-run { background: var(--cg-surface-sunken); box-shadow: inset 0 0 0 1px var(--cg-border); }
.tj-bar.k-request { background: var(--cg-accent-soft); }
.tj-bar.k-check { box-shadow: inset 0 -2px 0 var(--cg-success); }
.tj-bar.is-running { box-shadow: inset 0 0 0 1px var(--cg-accent); }
.tj-bar.is-failed { background: var(--cg-danger-bg); box-shadow: inset 0 0 0 1px var(--cg-danger); }
.tj-bar.is-many { background: var(--cg-border-strong); cursor: zoom-in; }
.tj-bar.is-many.is-failed { background: var(--cg-danger); }
.tj-bar.is-dim { opacity: 0.25; }
.tj-bar:hover { filter: brightness(0.95); }
.tj-bar.is-chosen { outline: 2px solid var(--cg-accent); outline-offset: 1px; z-index: 2; }
.tj-given { position: absolute; pointer-events: none; overflow: visible; }
.tj-given path { fill: none; stroke: var(--cg-text-muted); stroke-width: 1; opacity: 0.65; }
.tj-given path.is-told { stroke-dasharray: 3 3; }
.tj-axis { position: absolute; left: 140px; top: 0; height: 25px; border-bottom: 1px solid var(--cg-border); color: var(--cg-text-muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.tj-axis > span { position: absolute; top: 5px; padding-left: 5px; white-space: nowrap; }
.tj-axis > span::before { content: ""; position: absolute; left: 0; top: 0; height: 20px; width: 1px; background: var(--cg-border); }
.tj-axis i { position: absolute; top: 0; box-sizing: border-box; border: dashed var(--cg-border); border-width: 0 1px; background: var(--cg-surface-sunken); opacity: 0.75; font-style: normal; overflow: hidden; }
.tj-axis em { display: block; padding-top: 5px; text-align: center; font-style: normal; white-space: nowrap; }
.tj-map, .tj-expected, .tj-compare { flex: 1; overflow: auto; padding: 16px 20px 28px; }
.tj-way { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; margin: 0 0 18px; color: var(--cg-text-muted); }
.tj-way > span { display: inline-flex; align-items: center; gap: 2px; min-width: 0; }
.tj-way .cw-glyph { width: 11px; height: 11px; }
.tj-way button, .tj-way b { max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tj-way button { border: 0; padding: 2px 4px; background: none; cursor: pointer; border-radius: var(--cg-radius-xs, 4px); }
.tj-way button:hover { background: var(--cg-hover); color: var(--cg-text); }
.tj-way b { padding: 2px 4px; color: var(--cg-text); font-weight: 550; }
.tj-map-cols { display: grid; grid-template-columns: minmax(0, 1fr) minmax(180px, 0.9fr) minmax(0, 1fr); gap: 36px; align-items: start; }
.tj-near h4, .tj-detail h4 { margin: 0 0 8px; font-size: 12px; font-weight: 550; color: var(--cg-text-muted); }
.tj-near section { margin-bottom: 14px; }
.tj-near h5 { margin: 0 0 5px; font-size: 13px; font-weight: 550; }
.tj-link { position: relative; margin-bottom: 5px; }
.tj-link::after { content: ""; position: absolute; top: 15px; width: 22px; border-top: 1.5px solid var(--cg-border-strong); }
.is-before .tj-link::after { left: calc(100% + 4px); }
.is-after .tj-link::after { right: calc(100% + 4px); }
.tj-link.b-declared::after { border-top-width: 1px; }
.tj-link.b-inferred::after, .tj-link.b-proposed::after, .tj-link.b-unknown::after { border-top-style: dashed; }
.tj-link > button { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 31px; padding: 4px 10px; box-sizing: border-box; border: 1px solid var(--cg-border); border-radius: var(--cg-radius-sm); background: var(--cg-surface-raised); text-align: left; cursor: pointer; }
.tj-link.b-inferred > button, .tj-link.b-proposed > button { border-style: dashed; }
.tj-link > button:hover { border-color: var(--cg-border-strong); background: var(--cg-hover); }
.tj-link > button span:nth-child(2) { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tj-link small { color: var(--cg-text-muted); font-size: 11.5px; }
.tj-link p { margin: 3px 0 8px 10px; font-size: 12px; color: var(--cg-text-muted); }
.tj-say button { margin-left: 8px; border: 0; padding: 0; background: none; color: var(--cg-accent-interactive, var(--cg-accent)); cursor: pointer; }
.tj-say button:hover { text-decoration: underline; }
.tj-focus { position: sticky; top: 0; padding: 14px 16px; border: 1px solid var(--cg-accent); border-radius: var(--cg-radius-lg); background: var(--cg-surface-raised); display: flex; flex-direction: column; gap: 6px; overflow-wrap: anywhere; }
.tj-focus b { font-size: 15px; font-weight: 600; letter-spacing: -0.005em; }
.tj-focus p { margin: 0; color: var(--cg-text-muted); }
.tj-focus-kind { display: inline-flex; align-items: center; gap: 6px; color: var(--cg-text-muted); font-size: 12px; }
.tj-quiet { color: var(--cg-text-muted); }
.tj-more, .tj-acts button, .tj-nothing button { min-height: 30px; padding: 3px 11px; border: 1px solid var(--cg-border); border-radius: var(--cg-radius-sm); background: var(--cg-surface-raised); cursor: pointer; }
.tj-more:hover, .tj-acts button:hover, .tj-nothing button:hover { background: var(--cg-hover); }
.tj-detail { width: min(360px, 42%); flex: none; display: flex; flex-direction: column; border-left: 1px solid var(--cg-border); background: var(--cg-surface); animation: tj-in 180ms var(--cg-ease-out); }
@keyframes tj-in { from { opacity: 0; transform: translateX(8px); } }
.tj-detail > header { display: flex; align-items: center; justify-content: space-between; padding: 6px 8px 0 16px; }
.tj-detail-body { flex: 1; overflow: auto; padding: 2px 16px 24px; overflow-wrap: anywhere; }
.tj-detail h3 { margin: 0 0 6px; font-size: 15px; font-weight: 600; letter-spacing: -0.005em; }
.tj-detail p { margin: 0 0 10px; }
.tj-detail section { margin-top: 18px; }
.tj-facts-line { display: flex; flex-wrap: wrap; gap: 2px 12px; color: var(--cg-text-muted); font-variant-numeric: tabular-nums; }
.tj-acts { display: flex; flex-wrap: wrap; gap: 6px; }
.tj-detail pre { margin: 0; max-height: 300px; overflow: auto; padding: 10px 12px; border-radius: var(--cg-radius-sm); background: var(--cg-code-bg); font: 12px/1.5 var(--cg-font-mono); white-space: pre-wrap; }
.tj-detail dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 14px; margin: 0; }
.tj-detail dl > div { display: contents; }
.tj-detail dt { color: var(--cg-text-muted); }
.tj-detail dd { margin: 0; }
.tj-detail code { font: 11.5px var(--cg-font-mono); }
.tj-go { display: flex; align-items: center; gap: 8px; width: 100%; padding: 5px 6px; margin: 0 -6px; border: 0; border-radius: var(--cg-radius-sm); background: none; text-align: left; cursor: pointer; }
.tj-go:hover { background: var(--cg-hover); }
.tj-problem { color: var(--cg-danger-text); }
.tj-gap { display: flex; gap: 7px; margin-top: 10px !important; color: var(--cg-text-muted); }
.tj-gap .cw-glyph { margin-top: 2px; }
.tj-expected table, .tj-compare table { width: 100%; border-collapse: collapse; }
.tj-expected th, .tj-compare th { text-align: left; font-weight: 550; color: var(--cg-text-muted); }
.tj-expected th, .tj-expected td, .tj-compare th, .tj-compare td { padding: 9px 16px 9px 0; border-bottom: 1px solid var(--cg-border); vertical-align: top; overflow-wrap: anywhere; }
.tj-expected td:first-child { width: 42%; }
.tj-expected td button { display: block; border: 0; padding: 0; background: none; text-align: left; cursor: pointer; }
.tj-expected td button:hover { text-decoration: underline; }
.tj-expected tr.is-chosen td { background: var(--cg-accent-soft); }
.tj-verdict { white-space: nowrap; }
.tj-sum { display: flex; flex-wrap: wrap; gap: 4px 18px; margin: 0 0 10px; font-size: 14px; font-weight: 550; }
.v-met { color: var(--cg-success); }
.v-contradicted { color: var(--cg-danger-text); }
.v-unseen, .v-changed { color: var(--cg-text-muted); }
.tj-compare > label { display: block; margin-bottom: 5px; color: var(--cg-text-muted); }
.tj-compare select { width: min(520px, 100%); height: 34px; padding: 0 9px; border: 1px solid var(--cg-border-strong); border-radius: var(--cg-radius-sm); background: var(--cg-surface-raised); color: var(--cg-text); font: inherit; }
.tj-says { margin: 16px 0 12px; font-size: 14px; max-width: 68ch; }
.tj-compare thead th { color: var(--cg-text); }
.tj-compare thead small { display: block; color: var(--cg-text-muted); font-weight: 400; }
.tj-compare td { font-variant-numeric: tabular-nums; }
.tj-compare .tj-group th { padding-top: 20px; color: var(--cg-text); }
.tj-compare .is-better { font-weight: 600; }
.tj-compare .is-breaking td, .tj-compare .is-breaking th { color: var(--cg-danger-text); }
.tj-nothing { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; padding: 40px 24px; text-align: center; }
.tj-nothing b { font-size: 15px; font-weight: 600; }
.tj-nothing p { margin: 0 0 8px; max-width: 46ch; color: var(--cg-text-muted); }
.tj-moment { display: flex; align-items: center; gap: 14px; padding: 9px 20px; border-top: 1px solid var(--cg-border); color: var(--cg-text-muted); font-variant-numeric: tabular-nums; }
.tj-moment.is-past { background: var(--cg-surface-sunken); color: var(--cg-text); }
.tj-moment input { flex: 1; min-width: 90px; accent-color: var(--cg-accent); height: 20px; margin: 0; }
.tj-moment button { border: 0; padding: 0; background: none; color: var(--cg-accent-interactive, var(--cg-accent)); cursor: pointer; white-space: nowrap; }
@container tj (max-width: 820px) {
  .tj-row { grid-template-columns: 18px 7px minmax(0, 1fr) 60px; padding-right: 14px; }
  .tj-row-kind, .tj-row-fall { display: none; }
  .tj-map-cols { grid-template-columns: minmax(0, 1fr); gap: 18px; }
  .tj-focus { position: static; order: -1; }
  .tj-link::after { display: none; }
  .tj-detail { position: absolute; z-index: 6; inset: auto 0 0 0; width: auto; max-height: 72%; border-left: 0; border-top: 1px solid var(--cg-border-strong); border-radius: var(--cg-radius-lg) var(--cg-radius-lg) 0 0; box-shadow: var(--cg-shadow); }
  .tj-head { flex-wrap: wrap; padding: 12px 14px 8px; gap: 8px; }
  .tj-title { flex-basis: 100%; }
  .tj-bar-row { padding: 0 14px; }
  .tj-bar-row .tj-find { width: 170px; }
}
@container tj (min-width: 600px) and (max-width: 820px) {
  .tj-row { grid-template-columns: 18px 7px minmax(0, 1fr) minmax(0, 130px) 64px; }
  .tj-row-kind { display: block; }
}
@container tj (max-width: 560px) {
  .tj-title p > button { min-height: 24px; }
  .tj-bar-row { flex-direction: column-reverse; align-items: stretch; gap: 2px; }
  .tj-bar-row .tj-find { width: 100%; height: 40px; margin: 0; box-sizing: border-box; }
  .tj-tabs button { padding: 11px 0; }
}
.tjl { flex: 1; min-height: 0; min-width: 0; display: flex; flex-direction: column; background: var(--cg-bg); color: var(--cg-text); container: tjl / inline-size; }
.tjl button { font: inherit; color: inherit; }
.tjl-day { margin: 0; padding: 16px 12px 4px; color: var(--cg-text-muted); font-size: 12px; font-weight: 550; }
.tjl header { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px; padding: 16px 20px 12px; border-bottom: 1px solid var(--cg-border); }
.tjl h2 { margin: 0 auto 0 0; font-size: 16px; font-weight: 600; letter-spacing: -0.01em; }
.tjl input { width: 210px; height: 32px; box-sizing: border-box; padding: 0 10px; border: 1px solid var(--cg-border); border-radius: var(--cg-radius-md); background: var(--cg-surface); color: var(--cg-text); font: inherit; font-size: 13px; }
.tjl header > div { display: flex; border: 1px solid var(--cg-border); border-radius: var(--cg-radius-md); overflow: hidden; }
.tjl header > div button { height: 30px; padding: 0 11px; border: 0; background: none; color: var(--cg-text-muted); font-size: 12.5px; cursor: pointer; }
.tjl header > div button[aria-pressed="true"] { background: var(--cg-active); color: var(--cg-text); font-weight: 550; }
.tjl > ul { flex: 1; overflow: auto; margin: 0; padding: 4px 8px 20px; list-style: none; }
.tjl > ul button { display: grid; grid-template-columns: 7px minmax(0, 1fr) minmax(0, 170px) 104px 76px; align-items: center; gap: 12px; width: 100%; min-height: 40px; padding: 4px 12px; border: 0; border-radius: var(--cg-radius-sm); background: none; text-align: left; font-size: 13px; cursor: pointer; }
.tjl > ul button:hover { background: var(--cg-hover); }
.tjl-title, .tjl-who { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tjl-who, .tjl-state, .tjl time { color: var(--cg-text-muted); font-size: 12.5px; }
.tjl time { text-align: right; font-variant-numeric: tabular-nums; }
.tjl > ul button.tjl-more { display: block; text-align: center; color: var(--cg-text-muted); }
.tjl-empty { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; padding: 40px 24px; text-align: center; font-size: 13px; }
.tjl-empty b { font-size: 15px; font-weight: 600; }
.tjl-empty p { margin: 0 0 8px; max-width: 46ch; color: var(--cg-text-muted); }
.tjl-empty button { min-height: 32px; padding: 0 14px; border: 1px solid var(--cg-border-strong); border-radius: var(--cg-radius-sm); background: var(--cg-surface-raised); cursor: pointer; }
@container tjl (max-width: 720px) {
  .tjl header { padding: 12px 14px; }
  .tjl input { width: 100%; height: 40px; order: 2; }
  .tjl header > div { width: 100%; order: 3; overflow-x: auto; }
  .tjl header > div button { flex: 1; height: 40px; white-space: nowrap; }
  .tjl > ul button { grid-template-columns: 7px minmax(0, 1fr) auto; min-height: 48px; }
  .tjl-who, .tjl time { display: none; }
}
@media (prefers-reduced-motion: reduce) { .tj *, .tj *::after { animation: none !important; transition: none !important; } }
`;
