export const kinds = [
  "Paragraph",
  "Heading",
  "Note",
  "List",
  "Checklist",
  "Section",
  "Code",
  "Shape",
  "Table",
  "Chart",
  "Link",
  "Image",
  "Highlight",
  "Frame",
  "File",
  "Quote",
  "Divider",
  "Model",
] as const;
export type Kind = (typeof kinds)[number];
export type Highlight = {name:string; start:number; end:number; modified?:number; revision?:string; sourceId?:string; body?:string; rootId?:string; environmentId?:string; path?:string};
/** Where captured web material came from. A record of what the page showed, never proof that it is true. */
export type WebSource = {
  url: string;
  title: string;
  captured: string;
  /** How to find the passage or element again on the live page. */
  selector?: string;
  before?: string;
  after?: string;
};
/** What an item is to the argument being built. Optional, and never more than the author's own reading. */
export const roles = ["question", "assumption", "claim", "expectation", "observation", "decision"] as const;
export type Role = (typeof roles)[number];
/**
 * What a connection means. `supports` and `contradicts` are CEP's evidence directions. All of them are the
 * author's exploratory reading: none is a verification result or a formal DomainForge relation.
 */
export const relations = ["supports", "contradicts", "explains", "depends on", "leads to", "part of", "derived from"] as const;
export type Relation = (typeof relations)[number];
/** The author's own grouping by colour. Carries no meaning to any system. */
export const tones = ["blue", "green", "amber", "rose", "violet"] as const;
export type Tone = (typeof tones)[number];
export type Item = {
  tone?: Tone;
  highlight?: Highlight;
  web?: WebSource;
  role?: Role;
  /** Heading level, 1 to 3. */
  level?: number;
  /** A numbered rather than bulleted list entry. */
  ordered?: boolean;
  /** Language of a code block. */
  lang?: string;
  /** What this was made about: the notes a model was drafted from, or the claim a check looked into. */
  basis?: string[];
  resource?: {rootId:string;environmentId:string};
  id: string;
  origin?: string;
  kind: Kind;
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  flowOnly?: boolean;
  checked?: boolean;
  collapsed?: boolean;
  parent?: string;
  depth?: number;
  image?: string;
};
export const sides = ["top", "right", "bottom", "left"] as const;
export type Side = (typeof sides)[number];
export type Edge = { id?: string; relation?: Relation; side?: Side; from: string; to: string; label: string; dashed: boolean; directed: boolean };
export type Book = { version: 1; items: Item[]; order: string[]; links: Edge[]; route: string[] };
export const emptyBook = (): Book => ({ version: 1, items: [], order: [], links: [], route: [] });
export function connect(b: Book, from: string, to: string, side?: Side) {
  if (from === to || ![from, to].every((id) => b.items.some((i) => i.id === id && !i.flowOnly)))
    throw Error("Choose two different objects");
  if (b.links.some(e => e.from === from && e.to === to)) return;
  b.links.push({ id: crypto.randomUUID(), from, to, side, label: "", directed: true, dashed: false });
}
/** Only http and https addresses may be stored or opened. */
export function webUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 8000) return false;
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}
export function remove(b: Book, ids: string[]) {
  b.items = b.items.filter((i) => !ids.includes(i.id));
  for (const i of b.items) if (i.parent && ids.includes(i.parent)) delete i.parent;
  b.links = b.links.filter((e) => !ids.includes(e.from) && !ids.includes(e.to));
  b.order = b.order.filter((id) => !ids.includes(id));
  b.route = b.route.filter((id) => !ids.includes(id));
}
export const MAX_ITEMS = 2000;
export const MAX_LINKS = 10000;
export const MAX_RAW = 8_000_000;
/**
 * Serialize a book for storage, enforcing every rule `decode` applies on the way back in. A book that
 * would not reopen is refused here, with the limit it broke, rather than replacing the last readable one.
 */
export function encode(b: Book): string {
  if (b.items.length > MAX_ITEMS)
    throw Error(`A composition holds at most ${MAX_ITEMS} items; this edit would make ${b.items.length}.`);
  if (b.links.length > MAX_LINKS)
    throw Error(`A composition holds at most ${MAX_LINKS} relationships; this edit would make ${b.links.length}.`);
  const raw = JSON.stringify(b);
  if (raw.length > MAX_RAW) throw Error("This composition is too large to store. Remove an image or some items.");
  try {
    decode(raw);
  } catch {
    throw Error("This composition would not reopen. Undo the last change.");
  }
  return raw;
}
export function decode(raw: string): Book {
  const b: Book = JSON.parse(raw);
  function check(v: unknown) {
    if (!v) throw Error("Invalid composition");
  }
  check(b.version === 1 && [b.items, b.links, b.route, b.order].every(Array.isArray));
  check(b.items.length <= MAX_ITEMS && b.links.length <= MAX_LINKS);
  const ids = new Set<string>(),
    board = new Set<string>();
  for (const i of b.items) {
    check(
      typeof i.id === "string" &&
        /^[\w-]+$/.test(i.id) &&
        !ids.has(i.id) &&
        kinds.includes(i.kind) &&
        typeof i.text === "string" &&
        [i.x, i.y, i.w, i.h].every(Number.isFinite) &&
        i.w > 0 &&
        i.h > 0,
    );
    check(
      i.image === undefined ||
        (typeof i.image === "string" && /^data:image\/(png|jpeg|webp|gif);base64,[a-zA-Z0-9+/=]+$/.test(i.image)),
    );
    check([i.flowOnly, i.collapsed, i.checked].every((x) => x === undefined || typeof x === "boolean"));
    check(i.parent === undefined || typeof i.parent === "string");
    if(i.resource!==undefined)check(i.kind==="File" && [i.resource.rootId,i.resource.environmentId].every(v=>typeof v==="string"&&!!v&&v.length<=512));
    if(i.kind === "Highlight") {
      const h=i.highlight;
      if(!h) throw Error("Missing highlight");
      check(typeof h.name==="string" && h.name.length>0 && Number.isSafeInteger(h.start) &&
        Number.isSafeInteger(h.end) && h.start>=0 && h.end>h.start && h.end-h.start===i.text.length);
      check(h.modified===undefined || Number.isSafeInteger(h.modified));
      check(h.revision===undefined || (typeof h.revision==="string" && /^sha256:[a-f0-9]{64}$/.test(h.revision)));
      check(h.sourceId===undefined || (typeof h.sourceId==="string" && /^[a-z0-9-]{36}$/.test(h.sourceId)));
      if(h.rootId!==undefined || h.environmentId!==undefined) check(!!h.path && [h.rootId,h.environmentId].every(id=>typeof id==="string" && id.length>0 && id.length<=512));
      if(h.path!==undefined) check(typeof h.path==="string" && !!h.path && h.body===undefined);
      else check(typeof h.body==="string" && h.end<=h.body.length && h.body.slice(h.start,h.end)===i.text);
    } else check(i.highlight===undefined);
    check(i.kind !== "Image" || typeof i.image === "string");
    check(i.origin === undefined || typeof i.origin === "string");
    check(i.depth === undefined || (Number.isInteger(i.depth) && i.depth >= 0 && i.depth <= 6));
    if (i.web !== undefined) {
      const w = i.web;
      check(typeof w === "object" && w !== null && webUrl(w.url) && typeof w.title === "string" && w.title.length <= 1000);
      check(typeof w.captured === "string" && Number.isFinite(Date.parse(w.captured)));
      check([w.selector, w.before, w.after].every((v) => v === undefined || (typeof v === "string" && v.length <= 4000)));
    }
    check(i.role === undefined || roles.includes(i.role));
    check(i.tone === undefined || tones.includes(i.tone));
    check(i.level === undefined || (i.kind === "Heading" && [1, 2, 3].includes(i.level)));
    check(i.ordered === undefined || (i.kind === "List" && typeof i.ordered === "boolean"));
    check(i.lang === undefined || (i.kind === "Code" && typeof i.lang === "string" && /^[\w+#.-]{0,32}$/.test(i.lang)));
    check(i.basis === undefined || ((i.kind === "Model" || (i.kind === "File" && i.text.startsWith("record:evidence:"))) && Array.isArray(i.basis) && i.basis.length <= MAX_ITEMS && i.basis.every((id) => typeof id === "string")));
    ids.add(i.id);
    if (!i.flowOnly) board.add(i.id);
  }
  const parents = new Map(b.items.map((item) => [item.id, item]));
  for (const item of b.items) {
    const chain = new Set([item.id]);
    let id = item.parent;
    while (id !== undefined) {
      const parent = parents.get(id);
      check(parent?.kind === "Frame" && !chain.has(id));
      chain.add(id);
      id = parent?.parent;
    }
  }
  check(
    new Set(b.order).size === b.order.length && b.order.every((id) => ids.has(id)) && b.route.every((id) => board.has(id)),
  );
  const linkIds = new Set<string>();
  for (const e of b.links) {
    // A relationship's identity survives edits that move or retarget it; older books may lack one.
    if (e.id !== undefined) {
      check(typeof e.id === "string" && /^[\w-]{1,64}$/.test(e.id) && !linkIds.has(e.id));
      linkIds.add(e.id);
    }
    check(
      board.has(e.from) &&
        board.has(e.to) &&
        e.from !== e.to &&
        (e.side === undefined || sides.includes(e.side)) &&
        (e.relation === undefined || relations.includes(e.relation)) &&
        typeof e.label === "string" &&
        typeof e.directed === "boolean" &&
        typeof e.dashed === "boolean",
    );
  }
  return b;
}

// A portable snapshot cannot grant source access or attest to an actor.
export function snapshot(raw: string): Book {
  if (raw.length > 4_000_000) throw Error("Snapshot too large");
  const data = JSON.parse(raw);
  if (!Array.isArray(data?.items) || data.items.length > 500 || !Array.isArray(data.links) || data.links.length > 2000)
    throw Error("Invalid snapshot size");
  const book = decode(raw);
  if (book.items.some((item) => item.kind === "File" || item.highlight?.path !== undefined || item.origin !== undefined))
    throw Error("Source and agent references require the original workspace");
  return book;
}
