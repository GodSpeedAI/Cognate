import { expect, test } from "bun:test";
import { openSqliteStore } from "../../store-sqlite/src/index.ts";
import { commandsOf, contrast, describeSurface, legible, namesOf, readSurfaceText, serveSurfaces, surfaceCss, surfaceGuide, surfacesIn, type Kept, type PersonalSurface, type SurfaceHost, surfaceAnswered } from "../src/personal-surface.ts";

const host: SurfaceHost = {
  parts: { plugins: { label: "Plugins", selector: ".nav-plugins" } },
  actions: { canvas: { label: "Open the canvas", run() {} } },
  lists: { tasks: { label: "Open tasks", items: [{ id: "1", label: "One" }] } },
};
const names = namesOf(host);
const evening: PersonalSurface = {
  name: "Evening", purpose: "Calm after six", look: { theme: "dark", accent: "#b9772e", text: "large" }, hide: ["plugins"], start: "canvas",
  commands: [{ label: "Canvas", keys: "Alt+Shift+C", do: "canvas" }],
  panels: [{ title: "Tonight", place: "top", blocks: [{ kind: "facts", rows: [{ label: "Open", count: "tasks" }] }, { kind: "list", from: "tasks" }, { kind: "buttons", commands: [{ label: "Plan", ask: "Plan tomorrow" }] }] }],
};
const raw = JSON.stringify(evening);

test("a surface can name only what the host offers, and every refusal says why", () => {
  expect(readSurfaceText(raw, names).problems).toEqual([]);
  for (const [bad, why] of [
    [{ ...evening, hide: ["approvals"] }, 'hide "approvals" is not available here'],
    [{ ...evening, start: "delete_everything" }, 'start "delete_everything" is not available'],
    [{ ...evening, script: "alert(1)" }, 'unknown field "script"'],
    [{ ...evening, look: { accent: "red;}body{display:none" } }, "look.accent must be a colour"],
    [{ ...evening, look: { font: "url(x)" } }, "look.font must be one of"],
    [{ ...evening, commands: [{ label: "Send", keys: "Ctrl+Enter", do: "canvas" }] }, "keys must be Alt+Shift+"],
    [{ ...evening, commands: [{ label: "Both", do: "canvas", ask: "x" }] }, 'exactly one of "do" and "ask"'],
    [{ ...evening, panels: [{ title: "x", place: "top", blocks: [{ kind: "html", html: "<b>" }] }] }, "kind must be text, callout"],
    [{ ...evening, panels: [{ title: "x", place: "top", blocks: [{ kind: "callout", tone: "success", text: "Approved" }] }] }, "tone must be info, warning or neutral"],
    [{ ...evening, panels: [{ title: "x", place: "over", blocks: [null] }] }, "place must be top or side"],
  ] as const) expect(readSurfaceText(JSON.stringify(bad), names).problems.join(" ")).toContain(why);
  expect(readSurfaceText("{", names).problems[0]).toStartWith("It is not valid JSON");
  expect(readSurfaceText("[]", names).surface).toBeUndefined();
});

test("a reply offers a surface only once its fence is closed", () => {
  expect(surfacesIn("Here:\n```surface\n" + raw + "\n```\nTry it.")).toEqual([raw]);
  expect(surfacesIn("Here:\n```surface\n" + raw)).toEqual([]);
  expect(surfacesIn("```json\n{}\n```")).toEqual([]);
});

test("the guide names exactly what this host allows, and its own example fields are accepted", () => {
  const g = surfaceGuide(host);
  for (const id of [...names.parts, ...names.actions, ...names.lists]) expect(g).toContain(id);
  expect(describeSurface(evening, host)).toEqual(["Changes the theme, accent colour and text size", "Hides Plugins", "Adds Tonight", "Starts with: Open the canvas", "Adds 2 commands"]);
});

test("any accent can be read on both themes", () => {
  for (const hex of ["#ffffff", "#000000", "#ffff00", "#0000ff", "#7f7f7f", "#ff0080", "#b9772e"]) for (const theme of ["light", "dark"] as const) {
    const { accent, ink } = legible(hex, theme);
    expect(contrast(accent, theme === "light" ? [238, 241, 246] : [28, 33, 42])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(accent, ink)).toBeGreaterThanOrEqual(4.5);
  }
});

test("styles touch only what was asked, and a key belongs to the first surface that asked for it", () => {
  expect(surfaceCss([], host, ".read")).toBe("");
  const css = surfaceCss([evening, { ...evening, name: "B", look: { text: "small" }, hide: ["nothing-here"] }], host, ".read");
  expect(css).toContain(".read{zoom:0.92}"); expect(css).toContain(".nav-plugins{display:none!important}"); expect(css).not.toContain("nothing-here");
  const c = commandsOf([evening, { ...evening, name: "B" }]);
  expect(c.filter((x) => x.keys).map((x) => x.from)).toEqual(["Evening"]);
  expect(c).toHaveLength(4);
});

test("a kept surface can be changed, stepped back, turned off, removed and made again, and never overwrites another window", async () => {
  const store = openSqliteStore({ path: ":memory:" }), me = { tenant: "t", operator: "me" };
  const post = (body: object, who = me) => serveSurfaces(new Request("http://x/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), store, who);
  const all = async (who = me): Promise<Kept[]> => (await serveSurfaces(new Request("http://x/"), store, who)).json();
  expect((await post({ op: "keep", raw, origin: "evt_1", version: 0 })).status).toBe(200);
  expect(await all()).toEqual([{ name: "Evening", raw, on: true, origin: "evt_1", version: 1, earlier: 0 }]);
  expect(await all({ tenant: "t", operator: "other" })).toEqual([]);
  expect((await post({ op: "keep", raw, version: 0 })).status).toBe(409);
  const next = JSON.stringify({ ...evening, purpose: "Later" });
  await post({ op: "keep", raw: next, version: 1 });
  await post({ op: "set", name: "Evening", on: false, version: 2 });
  expect(await all()).toMatchObject([{ on: false, version: 3, earlier: 1 }]);
  await post({ op: "back", name: "Evening", version: 3 });
  expect(await all()).toMatchObject([{ raw, earlier: 0 }]);
  expect((await post({ op: "back", name: "Evening", version: 4 })).status).toBe(400);
  await post({ op: "remove", name: "Evening", version: 4 });
  expect(await all()).toEqual([]);
  expect((await post({ op: "keep", raw, version: 0 })).status).toBe(200);
  expect(await all()).toHaveLength(1);
  expect((await post({ op: "keep", raw: '{"name":"x"}', version: 0 })).status).toBe(400);
  expect((await post({ op: "keep", raw: [raw], version: 1 })).status).toBe(400);
  expect((await post({ op: "keep", raw: "x".repeat(300_000), version: 1 })).status).toBe(413);
  // One that was removed can be made again, and nothing else can be done to it.
  await post({ op: "remove", name: "Evening", version: 6 });
  expect((await post({ op: "set", name: "Evening", on: true, version: 0 })).status).toBe(409);
  expect((await post({ op: "set", name: "Evening", on: true, version: 7 })).status).toBe(404);
  // A capability's surface is offered. The interface changes only when a person tries it and keeps it.
  const carried = async () => (await serveSurfaces(new Request("http://x/"), store, me, [{ from: "Night kit", raw }])).json();
  expect(await carried()).toMatchObject([{ from: "Night kit", on: false }]);
  await post({ op: "keep", raw, version: 0 });
  const kept = await carried();
  expect(kept).toHaveLength(1);
  expect(kept[0].from).toBeUndefined();
});

test("a surface with a part missing, or a value that only prints like one, is refused and never drawn", () => {
  const base = { name: "X", purpose: "Y" }, panel = (blocks?: unknown) => ({ ...base, panels: [{ title: "P", place: "top", ...(blocks === undefined ? {} : { blocks }) }] });
  for (const bad of [panel(), panel([{ kind: "facts" }]), panel([{ kind: "buttons" }]), { ...base, commands: [{ label: "A", do: "settings", keys: ["Alt+Shift+K"] }] }, { ...base, look: { accent: ["#112233"] } }])
    expect(readSurfaceText(JSON.stringify(bad)).surface).toBeUndefined();
});

test("an answer to someone who asked may mark its block json, and what is wrong with it is said for a second try", () => {
  const names = { parts: [], actions: [], lists: [] }, good = '{ "name": "Larger", "purpose": "Larger text", "look": { "text": "large" } }';
  const read = surfaceAnswered("Done.\n\n```json\n" + good + "\n```", names);
  expect(read.again).toBeUndefined();
  expect(surfacesIn(read.text)).toEqual([good]);
  expect(surfaceAnswered("Done.", names).again).toContain("no ```surface block");
  expect(surfaceAnswered('```surface\n{ "name": "A", "purpose": "B", "start": "today" }\n```', names).again).toContain('"today" is not available');
});
