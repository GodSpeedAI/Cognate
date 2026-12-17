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
] as const;
export type Kind = (typeof kinds)[number];
export type Highlight = {name:string; start:number; end:number; modified?:number; revision?:string; sourceId?:string; body?:string; rootId?:string; environmentId?:string; path?:string};
export type Item = {
  highlight?: Highlight;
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
export type Edge = { id?: string; side?: Side; from: string; to: string; label: string; dashed: boolean; directed: boolean };
export type Book = { version: 1; items: Item[]; order: string[]; links: Edge[]; route: string[] };
export const emptyBook = (): Book => ({ version: 1, items: [], order: [], links: [], route: [] });
export function connect(b: Book, from: string, to: string, side?: Side) {
  if (from === to || ![from, to].every((id) => b.items.some((i) => i.id === id && !i.flowOnly)))
    throw Error("Choose two different objects");
  if (b.links.some(e => e.from === from && e.to === to)) return;
  b.links.push({ id: crypto.randomUUID(), from, to, side, label: "", directed: true, dashed: false });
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
