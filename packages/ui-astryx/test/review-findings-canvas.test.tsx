/** @jsxImportSource react */
import "./setup-dom.ts";
import { afterEach, expect, test } from "bun:test";
import { act, cleanup, createEvent, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { useArtifacts, Artifacts, type ArtifactState } from "../src/Artifacts.tsx";
import { caretOf, ModelCard, passageUrl, placeCaret } from "../src/cards.tsx";
import { decode, emptyBook, encode, type Item } from "../src/composition.ts";
import { checkable, lapsed, useFindings, type Finding } from "../src/Findings.tsx";
import { CompositionWorkspace } from "../src/Workspace.tsx";

const real = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = real; });
const item = (id: string, kind: string, text: string, more: object = {}) => ({ id, kind, text, x: 0, y: 0, w: 200, h: 100, ...more }) as Item;
const store = (scope: string, items: Item[], order: string[] = [], links: object[] = []) => localStorage.setItem("astryx:composition:1:" + scope, encode({ ...emptyBook(), items, order, links } as never));
const kept = (scope: string) => decode(localStorage.getItem("astryx:composition:1:" + scope)!);

/** A host whose answers arrive when the test says so. */
function host() {
  const waiting: { url: string; method: string; answer: (body: object) => Promise<void> }[] = [];
  globalThis.fetch = ((url: string, init: RequestInit = {}) => new Promise((done) => {
    waiting.push({ url, method: init.method ?? "GET", answer: (body) => act(async () => { done(Response.json(body)); await Bun.sleep(1); }) });
  })) as never;
  return waiting;
}
const holdings = (name: string) => ({ ok: true, artifacts: [{ id: "art_1", name }], works: [], gates: [], rights: [] });

test("what one ledger said is not shown for another, and its late answers are dropped", async () => {
  const waiting = host();
  const h = renderHook(({ url }: { url?: string }) => useArtifacts(url ? ({ url } as never) : undefined, true), { initialProps: { url: "/a" } as { url?: string } });
  await waiting.shift()!.answer(holdings("from A"));
  expect(h.result.current.held!.artifacts[0]!.name).toBe("from A");
  let said: { ok: boolean } | undefined;
  act(() => { void h.result.current.send({ op: "register" }).then((r) => { said = r; }); });
  const post = waiting.shift()!;
  h.rerender({ url: "/b" });
  expect(h.result.current.held).toBeUndefined();
  await post.answer({ ok: true, artifact_id: "art_9" });
  expect(said!.ok).toBe(false);
  expect(waiting.map((w) => w.url)).toEqual(["/b"]);
  await waiting.shift()!.answer({ ok: false, message: "Down" });
  expect(h.result.current).toMatchObject({ held: undefined, problem: "Down" });
  h.rerender({});
  expect(h.result.current.problem).toContain("not connected");
});

const finding = (more: object = {}) => ({ id: "f1", claim: "c", check: { kind: "model", source: "old" }, direction: "supports", now: "same", at: "2026-01-01T00:00:00Z", ...more }) as unknown as Finding;
test("findings belong to the connection that gave them", async () => {
  const waiting = host();
  const h = renderHook(({ url }: { url: string }) => useFindings({ url } as never, true), { initialProps: { url: "/a" } });
  await waiting.shift()!.answer({ ok: true, findings: [finding()], can: { passage: true, model: true } });
  expect(h.result.current.all).toHaveLength(1);
  let said: { ok: boolean } | undefined;
  act(() => { void h.result.current.look("c", { kind: "model", source: "x" }).then((r) => { said = r; }); });
  const post = waiting.shift()!;
  h.rerender({ url: "/b" });
  await post.answer({ ok: true, finding: finding({ id: "f2" }) });
  expect(said!.ok).toBe(false);
  expect(h.result.current).toMatchObject({ all: [], can: undefined });
});

test("a finding about a model lapses when that model changes", () => {
  expect(lapsed(finding(), "c", "old")).toBe("");
  expect(lapsed(finding(), "c", "new")).toContain("model was changed");
});

test("the same path in two environments is two choices, each sent with its own", () => {
  const at = (id: string, environmentId: string) => item(id, "Highlight", "w", { highlight: { path: "a.md", name: "a.md", rootId: "r", environmentId } });
  const options = checkable({ ...emptyBook(), items: [at("1", "one"), at("2", "two")] }, item("c", "Note", "claim"));
  expect(options.map((o) => (o.check("w") as { subject: { environmentId?: string } }).subject.environmentId)).toEqual(["one", "two"]);
});

test("a form that was closed cannot close the one opened after it", async () => {
  let finish!: (r: { ok: boolean; artifact_id: string }) => void;
  const state = { held: { ...holdings("x"), artifacts: [] }, problem: "", refresh: async () => {}, read: async () => ({ ok: false }), send: () => new Promise((r) => { finish = r as never; }) } as unknown as ArtifactState;
  const draft = (id: string) => ({ id, label: id, name: id + ".md", type: "evidence_file", content: "x", sources: [], from: [] }) as never;
  const shown: string[] = [], v = render(<Artifacts state={state} drafts={[draft("one"), draft("two")]} placed={[]} shown="" show={(id) => shown.push(id)} place={() => {}} copy={() => {}} />);
  fireEvent.click(v.getByText("one"));
  fireEvent.change(v.getByLabelText("Rights profile"), { target: { value: "r@1" } });
  fireEvent.submit(v.container.querySelector("form")!);
  fireEvent.click(v.getByText("Cancel"));
  fireEvent.click(v.getByText("two"));
  await act(async () => { finish({ ok: true, artifact_id: "art_1" }); await Bun.sleep(1); });
  expect((v.getByLabelText("Name") as HTMLInputElement).value).toBe("two");
  expect(shown).toEqual([]);
});

test("the caret counts a drawn line break as the character it stands for", () => {
  const el = document.body.appendChild(document.createElement("div"));
  el.innerHTML = "a<br>b<br>";
  for (const at of [0, 1, 2, 3, 4]) { placeCaret(el, at); expect(caretOf(el)).toEqual([at, at]); }
  placeCaret(el, 1, 3);
  expect(caretOf(el)).toEqual([1, 3]);
  el.remove();
});

test("the page address keeps its own place and gets one mark for the words", () => {
  const at = (url: string) => passageUrl({ url } as never, "new excerpt");
  expect(at("https://e.org/r#:~:text=old")).toBe("https://e.org/r#:~:text=new%20excerpt");
  expect(at("https://e.org/r#part:~:text=old")).toBe("https://e.org/r#part:~:text=new%20excerpt");
  expect(at("https://e.org/r")).toBe("https://e.org/r#:~:text=new%20excerpt");
});

test("an edited model is not called valid on the strength of its earlier text", async () => {
  const semantics = { read: async () => ({ ok: true, problems: [], concepts: [{ name: "A", kind: "Entity" }], links: [], other: [] }) } as never;
  const card = (text: string) => <ModelCard item={item("m", "Model", text)} semantics={semantics} change={() => {}} live />;
  const v = render(card("one"));
  await waitFor(() => expect(v.getByRole("status").textContent).toStartWith("Valid"));
  v.rerender(card("two"));
  expect(v.getByRole("status").textContent).toBe("Checking…");
  expect(v.container.querySelector(".cw-diagram")!.getAttribute("data-stale")).toBe("true");
  await waitFor(() => expect(v.getByRole("status").textContent).toStartWith("Valid"));
});

test("a reply about a document-only item is accepted on the canvas without its connection", () => {
  store("mixed", [item("aaaaaa11-0000-4000-8000-000000000001", "Note", "on canvas"), item("bbbbbb22-0000-4000-8000-000000000002", "Paragraph", "in document", { flowOnly: true })], ["bbbbbb22-0000-4000-8000-000000000002"]);
  const v = render(<CompositionWorkspace scope="mixed" proposals={[{ source: "s", text: "They agree.\n\n```graph\n#aaaaaa -> supports -> #bbbbbb\n```" }]} />);
  fireEvent.click(v.getByRole("button", { name: "Review agent text" }));
  fireEvent.click(v.getByRole("button", { name: "Add as draft" }));
  expect(kept("mixed")).toMatchObject({ links: [], items: { length: 3 } });
});

test("keys pressed with Alt are left for the person's own shortcuts", () => {
  store("alt", [], []);
  const v = render(<CompositionWorkspace scope="alt" />);
  fireEvent.click(v.getByRole("button", { name: "Flow" }));
  fireEvent.keyDown(v.container.querySelector(".cw")!, { key: "®", altKey: true });
  expect(kept("alt").items).toHaveLength(0);
});

test("a long text file becomes several cards with every character in them", async () => {
  store("long", []);
  const v = render(<CompositionWorkspace scope="long" />), text = Array.from({ length: 5_000 }, (_, n) => "line " + n).join("\n");
  const file = new File([text], "long.txt", { type: "text/plain" });
  const on = v.container.querySelector(".cw-area")!, drop = createEvent.drop(on, { dataTransfer: { files: [file], types: ["Files"], getData: () => "" } });
  Object.defineProperties(drop, { clientX: { value: 40 }, clientY: { value: 40 } });
  fireEvent(on, drop);
  await waitFor(() => expect(kept("long").items.length).toBeGreaterThan(1));
  expect(kept("long").items.map((i) => i.text).join("")).toBe(text);
});

test("several lines pasted into a paragraph go in at the selection and keep what is around it", () => {
  store("paste", [item("p", "Paragraph", "before|after", { flowOnly: true })], ["p"]);
  const v = render(<CompositionWorkspace scope="paste" />);
  fireEvent.click(v.getByRole("button", { name: "Flow" }));
  const el = v.container.querySelector<HTMLElement>('[data-edit="p"]')!;
  act(() => el.focus());
  const live = v.container.querySelector<HTMLElement>('[contenteditable][data-edit="p"]')!;
  placeCaret(live, 6, 7);
  fireEvent.paste(live, { clipboardData: { files: [], getData: (t: string) => (t === "text/plain" ? "X\n\nY" : "") } });
  const b = kept("paste");
  expect(b.order.map((id) => b.items.find((i) => i.id === id)!.text)).toEqual(["before", "X", "Y", "after"]);
});
