// What a composition says about its own reasoning. Everything here is read from the connections the
// author drew. It reports structure ("nothing supports this yet"), never truth: a cited passage is not
// verification, and only a governed record can carry a verdict.
import type { Book, Item, Relation } from "./composition.ts";

/** How strongly an item is backed inside this composition. */
export type Backing = "none" | "reasoned" | "cited" | "recorded";
export type Standing = { for: Item[]; against: Item[]; backing: Backing };
export type Gap = { id: string; kind: "unsupported" | "disputed" | "untested" | "open" | "unobserved" | "loose"; about: Item; says: string };

// Registering an artifact records who owns it, so citing one is a citation and not a verdict.
const isRecord = (i: Item) => i.kind === "File" && i.text.startsWith("record:") && !i.text.startsWith("record:artifact:");
const isSource = (i: Item) => !!i.highlight || !!i.web || i.kind === "File";

// A dashed link is a proposal nobody has confirmed, so it backs, disputes and connects nothing.
const confirmed = (book: Book) => book.links.filter((l) => !l.dashed);

export function standing(book: Book, id: string): Standing {
  const items = new Map(book.items.map((i) => [i.id, i]));
  const toward = (relation: Relation) =>
    confirmed(book).filter((l) => l.to === id && l.relation === relation).map((l) => items.get(l.from)!).filter(Boolean);
  const supporting = toward("supports");
  const backing = supporting.some(isRecord) ? "recorded" : supporting.some(isSource) ? "cited" : supporting.length ? "reasoned" : "none";
  return { for: supporting, against: toward("contradicts"), backing };
}

export function gaps(book: Book): Gap[] {
  const out: Gap[] = [];
  const add = (kind: Gap["kind"], about: Item, says: string) => out.push({ id: kind + about.id, kind, about, says });
  const links = confirmed(book);
  const linked = new Set(links.flatMap((l) => [l.from, l.to]));
  for (const i of book.items) {
    if (i.role === "claim" || i.role === "decision") {
      const s = standing(book, i.id);
      if (s.against.length) add("disputed", i, s.for.length ? `${s.for.length} for, ${s.against.length} against` : `${s.against.length} against, none for`);
      else if (s.backing === "none") add("unsupported", i, "Nothing supports this yet");
      else if (s.backing === "reasoned") add("unsupported", i, "Supported only by other notes, no source");
    } else if (i.role === "assumption") {
      if (standing(book, i.id).backing === "none") add("untested", i, "Assumed, with nothing behind it");
    } else if (i.role === "question") {
      if (!links.some((l) => l.to === i.id && (l.relation === "explains" || l.relation === "supports"))) add("open", i, "No answer connected");
    } else if (i.role === "expectation") {
      const met = links.some((l) => (l.to === i.id || l.from === i.id) && book.items.some((o) => o.id === (l.to === i.id ? l.from : l.to) && (o.role === "observation" || isRecord(o))));
      if (!met) add("unobserved", i, "Nothing observed for this yet");
    } else if (isSource(i) && !i.flowOnly && !linked.has(i.id) && links.length) add("loose", i, "Collected but not connected");
  }
  const order: Gap["kind"][] = ["disputed", "unsupported", "unobserved", "untested", "open", "loose"];
  return out.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}
