// A surface a person makes for themselves: how the interface looks, what it shows and what it offers.
//
// It is data, never code. Everything it can name comes from a list the host supplies (parts to hide,
// actions to run, live lists to show), so a surface written by an agent can only do what the person
// could already do by hand. Approvals, confirmations and source labels are in no host's list: they
// cannot be hidden, restyled or imitated. Every panel is framed with its surface's name.
import type { DurableStore } from "@godspeedai/cognate-events";

export const SURFACE_LANG = "surface";
const FONTS = { default: "", serif: 'ui-serif, Georgia, "Times New Roman", serif', mono: "var(--cg-font-mono)", system: "system-ui, sans-serif", readable: '"Atkinson Hyperlegible", Verdana, "Trebuchet MS", sans-serif' };
const CORNERS = { square: 0, normal: 1, round: 1.7 };
const TEXT = { small: 0.92, normal: 1, large: 1.13, larger: 1.27 };
const WIDTH = { narrow: "640px", normal: "", wide: "1080px" };
const one = <T extends object>(set: T) => Object.keys(set) as (keyof T)[];

export type Look = {
  theme?: "light" | "dark" | "system"; accent?: string; font?: keyof typeof FONTS; text?: keyof typeof TEXT;
  corners?: keyof typeof CORNERS; width?: keyof typeof WIDTH; motion?: "none";
};
/** A command runs one of the host's own actions, or puts words in the composer for the person to send. */
export type SurfaceCommand = { label: string; keys?: string } & ({ do: string; ask?: undefined } | { ask: string; do?: undefined });
export type PanelBlock =
  | { kind: "text"; text: string }
  | { kind: "callout"; tone: "info" | "warning" | "neutral"; text: string }
  | { kind: "facts"; rows: { label: string; value?: string; count?: string }[] }
  | { kind: "list"; from: string; limit?: number; empty?: string }
  | { kind: "buttons"; commands: SurfaceCommand[] };
export type SurfacePanel = { title: string; place: "top" | "side"; blocks: PanelBlock[] };
export type PersonalSurface = {
  name: string; purpose: string; look?: Look; hide?: string[]; start?: string; commands?: SurfaceCommand[]; panels?: SurfacePanel[];
};

/** What this host lets a surface name. Selectors and callbacks stay here; a surface only ever holds the ids. */
export type SurfaceHost = {
  parts: Readonly<Record<string, { label: string; selector: string }>>;
  actions: Readonly<Record<string, { label: string; run: () => void }>>;
  lists: Readonly<Record<string, { label: string; items: readonly { id: string; label: string; detail?: string; open?: () => void }[] }>>;
};
type Names = { parts: readonly string[]; actions: readonly string[]; lists: readonly string[] };
export const namesOf = (h: SurfaceHost): Names => ({ parts: Object.keys(h.parts), actions: Object.keys(h.actions), lists: Object.keys(h.lists) });

export type Read = { surface: PersonalSurface; problems: [] } | { surface: undefined; problems: string[] };

/** Strict: an unknown field is a problem with a reason, never something quietly dropped. */
export function readSurfaceText(raw: string, names?: Names): Read {
  let v: unknown;
  if (raw.length > 20_000) return { surface: undefined, problems: ["It is longer than 20,000 characters."] };
  try { v = JSON.parse(raw); } catch (e) { return { surface: undefined, problems: ["It is not valid JSON: " + (e as Error).message] }; }
  const problems: string[] = [];
  const no = (m: string) => void problems.push(m);
  const obj = (x: unknown, at: string, keys: string[]): Record<string, unknown> => {
    if (!x || typeof x !== "object" || Array.isArray(x)) { no(`${at} must be an object.`); return {}; }
    for (const k of Object.keys(x)) if (!keys.includes(k)) no(`${at} has an unknown field "${k}". It can have: ${keys.join(", ")}.`);
    return x as Record<string, unknown>;
  };
  const str = (x: unknown, at: string, max: number) => { if (typeof x !== "string" || !x.trim() || x.length > max) no(`${at} must be text of 1 to ${max} characters.`); };
  const list = (x: unknown, at: string, max: number): unknown[] => { if (x === undefined) return []; if (!Array.isArray(x) || x.length > max) { no(`${at} must be a list of at most ${max}.`); return []; } return x; };
  const known = (x: unknown, at: string, set: readonly string[] | undefined) => {
    // Only text is quoted back: turning some other value into text can itself throw.
    if (typeof x !== "string") no(`${at} must be text.`);
    else if (set && !set.includes(x)) no(`${at} "${x}" is not available here.${set.length ? " Available: " + set.join(", ") + "." : ""}`);
  };
  const command = (x: unknown, at: string) => {
    const c = obj(x, at, ["label", "keys", "do", "ask"]);
    str(c.label, at + ".label", 60);
    if ((c.do === undefined) === (c.ask === undefined)) no(`${at} needs exactly one of "do" and "ask".`);
    if (c.do !== undefined) known(c.do, at + ".do", names?.actions);
    if (c.ask !== undefined) str(c.ask, at + ".ask", 2000);
    // Alt+Shift is free in both apps and in browsers, so a surface can never take a key that already means something.
    if (c.keys !== undefined && !(typeof c.keys === "string" && /^Alt\+Shift\+[A-Z1-9]$/.test(c.keys))) no(`${at}.keys must be Alt+Shift+ and one letter or a digit from 1 to 9.`);
  };
  const needed = (x: unknown, at: string, max: number) => (x === undefined ? (no(`${at} is missing.`), []) : list(x, at, max));
  const s = obj(v, "The surface", ["name", "purpose", "look", "hide", "start", "commands", "panels"]);
  str(s.name, "name", 60); str(s.purpose, "purpose", 200);
  if (s.look !== undefined) {
    const l = obj(s.look, "look", ["theme", "accent", "font", "text", "corners", "width", "motion"]);
    const pick = (k: string, set: readonly string[]) => { if (l[k] !== undefined && !set.includes(l[k] as string)) no(`look.${k} must be one of ${set.join(", ")}.`); };
    pick("theme", ["light", "dark", "system"]); pick("font", one(FONTS)); pick("text", one(TEXT)); pick("corners", one(CORNERS)); pick("width", one(WIDTH)); pick("motion", ["none"]);
    if (l.accent !== undefined && !(typeof l.accent === "string" && /^#[0-9a-fA-F]{6}$/.test(l.accent))) no("look.accent must be a colour such as #2f7d5b.");
  }
  list(s.hide, "hide", 20).forEach((p) => known(p, "hide", names?.parts));
  if (s.start !== undefined) known(s.start, "start", names?.actions);
  list(s.commands, "commands", 12).forEach((c, i) => command(c, `commands[${i}]`));
  list(s.panels, "panels", 6).forEach((x, i) => {
    const at = `panels[${i}]`, p = obj(x, at, ["title", "place", "blocks"]);
    str(p.title, at + ".title", 60);
    if (p.place !== "top" && p.place !== "side") no(`${at}.place must be top or side.`);
    needed(p.blocks, at + ".blocks", 12).forEach((y, j) => {
      const b = `${at}.blocks[${j}]`, kind = (y as PanelBlock | null)?.kind;
      if (kind === "text") str(obj(y, b, ["kind", "text"]).text, b + ".text", 2000);
      else if (kind === "callout") { const c = obj(y, b, ["kind", "tone", "text"]); str(c.text, b + ".text", 600); if (!["info", "warning", "neutral"].includes(c.tone as string)) no(`${b}.tone must be info, warning or neutral.`); }
      else if (kind === "facts") needed(obj(y, b, ["kind", "rows"]).rows, b + ".rows", 12).forEach((r, n) => {
        const row = obj(r, `${b}.rows[${n}]`, ["label", "value", "count"]); str(row.label, `${b}.rows[${n}].label`, 60);
        if ((row.value === undefined) === (row.count === undefined)) no(`${b}.rows[${n}] needs exactly one of "value" and "count".`);
        if (row.value !== undefined) str(row.value, `${b}.rows[${n}].value`, 200); else known(row.count, `${b}.rows[${n}].count`, names?.lists);
      });
      else if (kind === "list") { const l = obj(y, b, ["kind", "from", "limit", "empty"]); known(l.from, b + ".from", names?.lists); if (l.limit !== undefined && !(Number.isInteger(l.limit) && (l.limit as number) > 0 && (l.limit as number) <= 50)) no(`${b}.limit must be a whole number from 1 to 50.`); if (l.empty !== undefined) str(l.empty, b + ".empty", 200); }
      else if (kind === "buttons") needed(obj(y, b, ["kind", "commands"]).commands, b + ".commands", 8).forEach((c, n) => command(c, `${b}.commands[${n}]`));
      else no(`${b}.kind must be text, callout, facts, list or buttons.`);
    });
  });
  return problems.length ? { surface: undefined, problems } : { surface: v as PersonalSurface, problems: [] };
}

/** Surfaces offered in an agent's reply, as their raw text. Only a closed fence counts, so a reply still arriving offers nothing. */
export const surfacesIn = (text: string): string[] => [...text.matchAll(/^```surface[ \t]*\n([\s\S]*?)\n```[ \t]*$/gm)].map((m) => m[1]!);

/** What an agent needs to know to write one for this host. Built from the host's own lists, so it cannot drift from them. */
type Labels = Readonly<Record<string, { label: string }>>;
export function surfaceGuide(h: { parts: Labels; actions: Labels; lists: Labels }): string {
  const rows = (x: Labels) => Object.entries(x).map(([k, v]) => `${k} (${v.label})`).join(", ") || "none";
  return [
    "A surface changes this person's interface. When they ask for such a change, answer in text with one short sentence and one ```surface block holding JSON. Call no tool and write no file: the app reads the block from your answer, they try it at once and choose to keep it. To change one, answer with the whole surface under the same name.",
    `Fields: name, purpose (both required); look { theme: light|dark|system, accent: "#rrggbb", font: ${one(FONTS).join("|")}, text: ${one(TEXT).join("|")}, corners: ${one(CORNERS).join("|")}, width: ${one(WIDTH).join("|")}, motion: none }; hide [part]; start: action; commands [{ label, keys?: "Alt+Shift+K", and either do: action or ask: "words for the composer" }]; panels [{ title, place: top|side, blocks }].`,
    'Blocks: { kind: "text", text }, { kind: "callout", tone: info|warning|neutral, text }, { kind: "facts", rows: [{ label, value or count: list }] }, { kind: "list", from: list, limit?, empty? }, { kind: "buttons", commands }.',
    `Parts: ${rows(h.parts)}.`, `Actions: ${rows(h.actions)}.`, `Lists: ${rows(h.lists)}.`,
    `Leave out every field the person did not ask about. A whole answer to "a calmer dark look" is:\nA darker, calmer look.\n\`\`\`surface\n{ "name": "Calm evening", "purpose": "A darker, calmer look", "look": { "theme": "dark", "motion": "none" } }\n\`\`\``,
    "Use only these names. It cannot run code, load files or change what needs approval.",
  ].join("\n");
}

/**
 * An answer to someone who asked for a surface. There the block is one whether it is marked `surface` or `json`.
 * `again` says what to put right when there is no usable one, in words for the agent.
 */
export function surfaceAnswered(text: string, names: Parameters<typeof readSurfaceText>[1]): { text: string; again?: string } {
  const marked = text.replace(/^```json[ \t]*$/gm, "```surface"), found = surfacesIn(marked);
  if (!found.length) return { text, again: "Your last answer had no ```surface block with JSON in it." };
  const read = readSurfaceText(found.at(-1)!, names);
  return read.surface ? { text: marked } : { text: marked, again: `Your last surface could not be used. ${read.problems.join(" ")}` };
}

/** What a surface would do, in plain words, so the person knows before trying it. */
export function describeSurface(s: PersonalSurface, h: Pick<SurfaceHost, "parts" | "actions">): string[] {
  // A surface may spell out what is already so. That is no change, so it is not announced as one.
  const l = Object.fromEntries(Object.entries(s.look ?? {}).filter(([k, v]) => v !== "default" && (v !== "normal" || k === "accent"))) as Look, names = { theme: "theme", accent: "accent colour", font: "font", text: "text size", corners: "corners", width: "reading width", motion: "motion" };
  const looks = one(l as Required<Look>).map((k) => names[k]), commands = commandsOf([s]), join = (x: string[]) => x.length < 2 ? x.join("") : x.slice(0, -1).join(", ") + " and " + x.at(-1);
  return [
    looks.length ? `Changes the ${join(looks)}` : "",
    s.hide?.length ? `Hides ${join(s.hide.map((p) => h.parts[p]?.label ?? p))}` : "",
    s.panels?.length ? `Adds ${join(s.panels.map((p) => p.title))}` : "",
    s.start ? `Starts with: ${h.actions[s.start]?.label ?? s.start}` : "",
    commands.length ? `Adds ${commands.length} command${commands.length > 1 ? "s" : ""}` : "",
  ].filter(Boolean);
}

/** Whether a message asks for a surface, so a host can tell an agent that was given no standing instructions how to write one. */
export const asksForSurface = (message: string): boolean => /\b(make|create|build|write|design|add|change|update|adjust|fix)\b[^.\n]{0,80}\bsurface\b/i.test(message);

// ---- applying -------------------------------------------------------------------------------

type Rgb = [number, number, number];
const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const lum = (c: Rgb) => { const [r, g, b] = c.map((v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }) as Rgb; return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const contrast = (a: Rgb, b: Rgb) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number]; return (x + 0.05) / (y + 0.05); };
const GROUND: Record<"light" | "dark", Rgb> = { light: [238, 241, 246], dark: [28, 33, 42] };
/** The nearest shade of the chosen colour that text can be read in (4.6 to 1) on this theme's grounds, and the ink to put on it. */
export function legible(hex: string, theme: "light" | "dark"): { accent: Rgb; ink: Rgb } {
  const from = rgb(hex), to = theme === "light" ? 0 : 255;
  let accent = from;
  for (let i = 0; i <= 50 && contrast(accent, GROUND[theme]) < 4.6; i++) accent = from.map((v) => Math.round(v + (to - v) * (i / 50))) as Rgb;
  const white: Rgb = [255, 255, 255], black: Rgb = [10, 12, 16];
  return { accent, ink: contrast(white, accent) >= contrast(black, accent) ? white : black };
}

const RADII = { xs: 4, sm: 6, md: 8, lg: 10, xl: 12, panel: 14 };
/** One stylesheet for every surface that is on; a later one wins where two set the same thing. */
export function surfaceCss(on: readonly PersonalSurface[], h: Pick<SurfaceHost, "parts">, reading: string): string {
  const look: Look = Object.assign({}, ...on.map((s) => s.look ?? {}));
  const css: string[] = [], root: string[] = [];
  if (look.font && look.font !== "default") root.push(`--cg-font:${FONTS[look.font]}`, `--cg-font-display:${FONTS[look.font]}`);
  if (look.corners && look.corners !== "normal") for (const [k, v] of Object.entries(RADII)) root.push(`--cg-radius-${k}:${Math.round(v * CORNERS[look.corners])}px`);
  if (look.width && look.width !== "normal") root.push(`--cg-chat-column-max-width:${WIDTH[look.width]}`);
  if (root.length) css.push(`:root:root{${root.join(";")}}`);
  if (look.accent) {
    const paint = (t: "light" | "dark") => { const { accent, ink } = legible(look.accent!, t); return `{--cg-accent:rgb(${accent});--cg-accent-contrast:rgb(${ink});--cg-focus:rgb(${accent})}`; };
    css.push(`:root:root${paint("light")}`, `@media (prefers-color-scheme:dark){:root:root:not([data-theme="light"])${paint("dark")}}`, `:root:root[data-theme="dark"]${paint("dark")}`);
  }
  if (look.text && look.text !== "normal") css.push(`${reading}{zoom:${TEXT[look.text]}}`);
  if (look.motion === "none") css.push("*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}");
  const hide = [...new Set(on.flatMap((s) => s.hide ?? []))].flatMap((p) => h.parts[p]?.selector ?? []);
  if (hide.length) css.push(`${hide.join(",")}{display:none!important}`);
  return css.join("\n");
}

/** Every command that is reachable, in the order surfaces were turned on. A key belongs to the first that asked for it. */
export function commandsOf(on: readonly PersonalSurface[]): (SurfaceCommand & { from: string })[] {
  const taken = new Set<string>();
  return on.flatMap((s) => [...(s.commands ?? []), ...(s.panels ?? []).flatMap((p) => p.blocks.flatMap((b) => (b.kind === "buttons" ? b.commands : [])))].map((c) => {
    const { keys, ...rest } = c;
    if (!keys || taken.has(keys)) return { ...rest, from: s.name } as SurfaceCommand & { from: string };
    taken.add(keys); return { ...c, from: s.name };
  }));
}

/** The JSON a request carries, read no further than `max` bytes. `undefined` when there is more, `null` when it is not JSON. */
export async function boundedJson(request: Request, max: number): Promise<unknown> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (request.body ?? []) as AsyncIterable<Uint8Array>) {
    if ((size += part.byteLength) > max) return undefined;
    parts.push(part);
  }
  try { return JSON.parse(await new Blob(parts as BlobPart[]).text()); } catch { return null; }
}

// ---- keeping (server) -----------------------------------------------------------------------

export type Kept = { name: string; raw: string; on: boolean; origin: string; version: number; earlier: number; from?: string };
type Row = { tenant: string; operator: string; name: string; raw: string; on: boolean; origin: string; earlier: string[]; at: number };
const collection = "cognate-personal-surface-v1";

/**
 * The person's own surfaces: GET lists them, POST keeps, turns on or off, steps back, or removes one.
 * `carried` are surfaces that come with an active capability. They are offered, never on by themselves:
 * the interface changes only when a person tries a surface and keeps it.
 */
export async function serveSurfaces(request: Request, store: DurableStore, owner: { tenant: string; operator: string }, carried: readonly { from: string; raw: string }[] = []): Promise<Response> {
  const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
  const refuse = (status: number, message: string) => Response.json({ message }, { status, headers });
  if (request.method === "GET") {
    const rows = (await store.listRecords(collection, { tenant: owner.tenant })).map((r) => ({ version: r.version, value: r.value as unknown as Row }))
      .filter(({ value: v }) => v.operator === owner.operator && v.raw !== "").sort((a, b) => a.value.at - b.value.at);
    return Response.json([
      ...carried.map(({ from, raw }): Kept => ({ name: (JSON.parse(raw) as PersonalSurface).name, raw, on: false, origin: "", version: 0, earlier: 0, from })).filter((c) => !rows.some((r) => r.value.name === c.name)),
      ...rows.map(({ version, value: v }): Kept => ({ name: v.name, raw: v.raw, on: v.on, origin: v.origin, version, earlier: v.earlier.length })),
    ], { headers });
  }
  if (request.method !== "POST" || request.headers.get("content-type") !== "application/json") return refuse(415, "Send JSON.");
  const sent = await boundedJson(request, 256 * 1024);
  if (sent === undefined) return refuse(413, "This surface is too large.");
  const { op, name, raw, on, origin, version } = (sent ?? {}) as { op?: string; name?: string; raw?: string; on?: boolean; origin?: string; version?: number };
  if (op === "keep" && typeof raw !== "string") return refuse(400, "A surface is kept as its text.");
  if ([name, origin].some((v) => v !== undefined && v !== null && typeof v !== "string")) return refuse(400, "A surface's name and origin are text.");
  const read = op === "keep" ? readSurfaceText(raw!) : undefined;
  if (read && !read.surface) return refuse(400, read.problems.join(" "));
  const called = read ? read.surface!.name : name ?? "", id = JSON.stringify([owner.tenant, owner.operator, called]);
  const row = await store.getRecord(collection, id), was = row?.value as unknown as Row | undefined;
  // The version says which one the person was looking at. If it moved in another window, nothing is overwritten.
  if ((row?.version ?? 0) !== version && !(op === "keep" && was?.raw === "" && version === 0)) return refuse(409, "This surface changed in another window. It has been read again.");
  if (!was?.raw && op !== "keep") return refuse(404, "There is no surface with that name.");
  const base: Row = was ?? { ...owner, name: called, raw: "", on: true, origin: "", earlier: [], at: Date.now() };
  let next: Row;
  if (op === "keep") next = { ...base, raw: raw!, on: true, origin: (origin ?? "").slice(0, 200), earlier: base.raw && base.raw !== raw ? [...base.earlier, base.raw].slice(-20) : base.earlier, at: base.raw ? base.at : Date.now() };
  else if (op === "set") next = { ...base, on: on === true };
  else if (op === "back" && base.earlier.length) next = { ...base, raw: base.earlier.at(-1)!, earlier: base.earlier.slice(0, -1) };
  else if (op === "remove") next = { ...base, raw: "", on: false, earlier: [] };
  else return refuse(400, "That is not something a surface can do.");
  try { await store.commit({ appends: [], records: [{ collection, id, expectedVersion: row?.version ?? 0, value: next as never }] }); }
  catch { return refuse(409, "This surface changed in another window. It has been read again."); }
  return Response.json({ version: (row?.version ?? 0) + 1 }, { headers });
}
