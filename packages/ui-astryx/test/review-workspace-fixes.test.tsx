import { GlobalRegistrator } from "./setup-dom.ts";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { matches, replaceEvery } from "../src/DocumentEditor.tsx";
import { ExplorerPane, FULL_LOCAL_CAPABILITIES, type ExplorerFsPort, type ExplorerRoot } from "../src/explorer.ts";
import { usePersonalSurfaces } from "../src/PersonalSurfaces.tsx";
import { readSurfaceText, serveSurfaces, type Kept, type SurfaceHost } from "../src/personal-surface.ts";
import { Inline } from "../src/prose.tsx";

let registeredHere = false;
beforeAll(() => { if (!GlobalRegistrator.isRegistered) { GlobalRegistrator.register(); registeredHere = true; } });
afterAll(async () => { if (registeredHere) await GlobalRegistrator.unregister(); });
const realFetch = globalThis.fetch, realMedia = globalThis.matchMedia;
afterEach(() => { cleanup(); localStorage.clear(); globalThis.fetch = realFetch; globalThis.matchMedia = realMedia; });
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

test("search offsets are those of the text as written, and Replace all has no limit", () => {
  expect(matches("İ x", "x")).toEqual([2]);
  expect(replaceEvery("İ x X (x)", "x", "$&")).toBe("İ $& $& ($&)");
  const many = "x ".repeat(5001);
  expect(matches(many, "x")).toHaveLength(5000);
  expect(replaceEvery(many, "x", "y")).not.toContain("x");
});

test("long delimiter runs are quick, and words past the token limit are still shown", () => {
  const began = performance.now();
  for (const mark of ["`", "*", "_", "~", "[", "*a ", "` ", "**a ", "[["]) renderToStaticMarkup(<Inline text={"text " + mark.repeat(32_000) + " tail"} />);
  expect(performance.now() - began).toBeLessThan(5000);
  const text = "`a` ".repeat(2001) + "tail";
  const html = renderToStaticMarkup(<Inline text={text} />);
  const last = /<span data-at="(\d+)">([^<]*tail)<\/span>$/.exec(html)!;
  expect(text.slice(Number(last[1]))).toBe(last[2]!);
});

test("values that are not text are reported, never turned into text", async () => {
  const hostile = '{"name":"X","purpose":"Y","hide":[{"toString":null,"valueOf":null}]}';
  expect(readSurfaceText(hostile, { parts: [], actions: [], lists: [] }).problems).toEqual(["hide must be text."]);
  for (const field of ["name", "origin"]) {
    const body = `{"op":"set","version":0,"${field}":{"toString":null,"valueOf":null}}`;
    const res = await serveSurfaces(new Request("http://x/", { method: "POST", headers: { "content-type": "application/json" }, body }), {} as never, { tenant: "t", operator: "o" });
    expect(res.status).toBe(400);
  }
});

const host: SurfaceHost = { parts: {}, actions: {}, lists: {} };
const surface = (name: string, extra: object = {}) => JSON.stringify({ name, purpose: "p", ...extra });
const kept = (version: number, on = true, extra: object = {}): Kept => ({ name: "Calm", raw: surface("Calm", extra), on, origin: "", version, earlier: 0 });
function Harness() {
  const s = usePersonalSurfaces({ endpoint: { url: "http://x/" }, host, replies: [], onAsk: () => {}, reading: ".r", starters: [{ name: "One", purpose: "first" }, { name: "Two", purpose: "second" }] });
  return <>{s.bar}{s.manager}</>;
}
/** A server whose answers the test releases by hand. */
function server() {
  const gets: ((rows: Kept[]) => void)[] = [], posts: { body: Record<string, unknown>; answer: () => void }[] = [];
  globalThis.fetch = ((_url: string, init?: RequestInit) => new Promise<Response>((resolve) => {
    if (init?.method === "POST") posts.push({ body: JSON.parse(init.body as string), answer: () => resolve(Response.json({ version: 9 })) });
    else gets.push((rows) => resolve(Response.json(rows)));
  })) as typeof fetch;
  return { gets, posts };
}
const click = (el: Element) => act(async () => { fireEvent.click(el); });
const answer = async (run: () => void) => { await act(async () => { run(); }); await flush(); };
const other = async () => { const bus = new BroadcastChannel("cognate-surfaces"); bus.postMessage(0); await flush(); bus.close(); };

test("an older read that answers late changes nothing", async () => {
  const s = server(), ui = render(<Harness />);
  await other();
  expect(s.gets).toHaveLength(2);
  await answer(() => s.gets[1]!([kept(2, false)]));
  await answer(() => s.gets[0]!([kept(1, true)]));
  expect(ui.getByRole("switch").getAttribute("aria-checked")).toBe("false");
});

test("Keep sends the version the edit started from, and a finished save leaves a newer preview alone", async () => {
  const s = server(), ui = render(<Harness />);
  await answer(() => s.gets[0]!([kept(1)]));
  await click(ui.getByRole("button", { name: "Edit" }));
  fireEvent.change(ui.getByLabelText("Source of Calm"), { target: { value: surface("Calm", { hide: [] }) } });
  await click(within(ui.container.querySelector(".ps-edit") as HTMLElement).getByRole("button", { name: "Try it" }));
  await other();
  await answer(() => s.gets.at(-1)!([kept(2, true, { start: undefined })]));
  await click(ui.getByRole("button", { name: "Keep the change" }));
  expect(s.posts[0]!.body.version).toBe(1);
  await click(ui.getAllByRole("button", { name: "Stop trying" })[0]!);
  await click(ui.getByRole("button", { name: /Two/ }));
  await answer(() => s.posts[0]!.answer());
  await answer(() => s.gets.at(-1)!([kept(2)]));
  expect(ui.getByRole("button", { name: /Two/ }).getAttribute("aria-pressed")).toBe("true");
});

test("a system theme follows the system while it is on, and stops listening after", async () => {
  const media = { matches: false, heard: new Set<() => void>(), addEventListener: (_: string, f: () => void) => void media.heard.add(f), removeEventListener: (_: string, f: () => void) => void media.heard.delete(f) };
  globalThis.matchMedia = (() => media) as never;
  document.adoptedStyleSheets ??= [];
  const s = server(), ui = render(<Harness />);
  await answer(() => s.gets[0]!([kept(1, true, { look: { theme: "system" } })]));
  expect(document.documentElement.dataset.theme).toBe("light");
  media.matches = true;
  for (const f of media.heard) f();
  expect(document.documentElement.dataset.theme).toBe("dark");
  ui.unmount();
  expect(media.heard.size).toBe(0);
});

const root: ExplorerRoot = { id: "w", name: "w", environmentId: "local", capabilities: FULL_LOCAL_CAPABILITIES };
const files: Record<string, string> = { "a.md": "# A\n\nwords\n", "b.md": "# B\n" };
const fs: ExplorerFsPort = {
  async list() { return { entries: Object.keys(files).map((p) => ({ name: p, path: p, kind: "file" as const })) }; },
  async read(_r, rel) { return { size: files[rel]!.length, text: files[rel]!, binary: false, truncated: false, version: "1" }; },
  async write() { return { version: "2" }; },
};
const open = (path: string, passage = false) => ({ rootId: "w", environmentId: "local", path, ...(passage ? { passage: { source: { rootId: "w", environmentId: "local", path, name: path, start: 2, end: 3 }, excerpt: "A" } } : {}) });

test("a new passage request turns to the source, and the person may turn back", async () => {
  const ui = render(<ExplorerPane roots={[root]} fs={fs} active openRequest={open("a.md")} />);
  await flush();
  const view = (name: string) => within(ui.getByRole("group", { name: "View" })).getByRole("button", { name });
  await click(view("Source"));
  await click(view("Read"));
  ui.rerender(<ExplorerPane roots={[root]} fs={fs} active openRequest={open("a.md", true)} />);
  await flush();
  expect(view("Source").getAttribute("aria-pressed")).toBe("true");
  await click(view("Read"));
  await flush();
  expect(view("Read").getAttribute("aria-pressed")).toBe("true");
});

test("scroll position returns to the page reader and to the editor", async () => {
  const ui = render(<ExplorerPane roots={[root]} fs={fs} active openRequest={open("a.md")} />);
  await flush();
  const show = async (path: string) => { ui.rerender(<ExplorerPane roots={[root]} fs={fs} active openRequest={open(path)} />); await flush(); };
  const scrollThere = async (selector: string) => {
    const el = ui.container.querySelector(selector) as HTMLElement;
    el.scrollTop = 40; fireEvent.scroll(el);
    await click(ui.getByRole("tab", { name: /b\.md/ }));
    await click(ui.getByRole("tab", { name: /a\.md/ }));
    return (ui.container.querySelector(selector) as HTMLElement).scrollTop;
  };
  await show("b.md");
  await show("a.md");
  expect(await scrollThere(".de-page")).toBe(40);
  await click(ui.getByRole("button", { name: /^Edit/ }));
  expect(await scrollThere(".de-write textarea")).toBe(40);
});
