/** @jsxImportSource react */
// One stroke icon set for the composition tools: 24-unit grid, 1.8 stroke, current colour.
const paths = {
  select: "M5 3l6.5 16 2.3-6.2L20 10.5z",
  hand: "M8 12V6a1.5 1.5 0 0 1 3 0v5-7a1.5 1.5 0 0 1 3 0v7-5a1.5 1.5 0 0 1 3 0v8c0 4-2.5 7-6 7-3 0-4.6-1.6-6-4.2L3.6 14a1.5 1.5 0 0 1 2.5-1.6L8 14.5",
  note: "M4 4h16v11l-5 5H4zM15 20v-5h5",
  text: "M5 6V4h14v2M12 4v16M9 20h6",
  shape: "M4 6h11v11H4zM15 9.5a5.5 5.5 0 1 1-5.5 7.5",
  frame: "M7 2v20M17 2v20M2 7h20M2 17h20",
  image: "M3 4h18v16H3zM3 16l5-5 4 4 3-3 6 6M15.5 8.5h.01",
  plus: "M12 5v14M5 12h14",
  minus: "M5 12h14",
  undo: "M9 7L4 12l5 5M4 12h10a6 6 0 0 1 0 12h-1",
  redo: "M15 7l5 5-5 5M20 12H10a6 6 0 0 0 0 12h1",
  link: "M4 18a3 3 0 1 0 6 0 3 3 0 0 0-6 0M14 6a3 3 0 1 0 6 0 3 3 0 0 0-6 0M9 16l6-8",
  ask: "M4 4h16v12H9l-5 5zM8 9h8M8 12h5",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6M14 11v6",
  copy: "M8 8h12v12H8zM16 8V4H4v12h4",
  flow: "M4 5h16M4 10h16M4 15h10M4 20h7",
  board: "M3 4h7v6H3zM14 8h7v6h-7zM6 14h7v6H6z",
  fit: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
  find: "M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13M15.5 15.5L21 21",
  play: "M7 4l13 8-13 8z",
  prev: "M15 5l-7 7 7 7",
  next: "M9 5l7 7-7 7",
  down: "M6 9l6 6 6-6",
  check: "M5 12.5l4.5 4.5L19 7",
  close: "M6 6l12 12M18 6L6 18",
  split: "M3 4h18v16H3zM12 4v16",
  gaps: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 7.5v5.5M12 16.5h.01",
  seal: "M12 3a5.5 5.5 0 100 11 5.5 5.5 0 000-11zM8.6 13l-1.4 8 4.8-2.6 4.8 2.6-1.4-8",
  model: "M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12L4 7.5",
  source: "M6 3h8l5 5v13H6zM14 3v5h5M9 13h7M9 17h5",
  web: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18",
  tag: "M3 12V4h8l10 10-7 7zM7.5 8.5h.01",
  file: "M6 3h8l5 5v13H6zM14 3v5h5",
  keys: "M3 6h18v12H3zM7 10h.01M11 10h.01M15 10h.01M8 14h8",
  grip: "M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01",
} as const;
export type GlyphName = keyof typeof paths;
export function Glyph({ name }: { name: GlyphName }) {
  const dots = name === "more" || name === "grip";
  return (
    <svg className="cw-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={dots ? 3 : 1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}
