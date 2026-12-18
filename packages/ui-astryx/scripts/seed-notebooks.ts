// Shared preview fixture. Run only against an explicit disposable host via its seed script.
import { join } from "node:path";
import { existsSync, writeFileSync, readFileSync } from "node:fs";
import { decode, emptyBook, type Item } from "../src/composition.ts";
import { putNotebook, notebookId, type Owner } from "../src/notebooks.ts";
import type { DurableStore } from "@godspeedai/cognate-events";

const fieldNotes = `Harbour Walk · field notebook
Illustrative observations for a wayfinding study

08:15   Ferry landing
People leaving the ferry can see the clock tower across the water. The entrance to the riverside path is behind the ticket office. Three people paused at the fork to look for a street name.

08:40   Market steps
A visitor carrying a suitcase turned around at the first stair. The accessible route starts one block earlier at Cedar Lane. Its sign faces the market instead of the landing.

09:05   Library bridge
The bridge is the first place where both ends of the walk are visible. People stopped beside the rail to compare the skyline with their paper maps. A small overview here could help visitors decide how much farther to go.

09:30   Rain shelter
A printed map was easy to read from the bench, even in drizzle. The nearest sign had a reflective finish. It disappeared into the glare when seen from the direction of the ferry.

10:15   Return walk
Test a reversible sign at the landing before changing permanent markers. Repeat the walk with a wheelchair user, a parent pushing a stroller and someone arriving after dark. Check the return trip separately.
`;

export async function seedBooks(store: DurableStore, owner: Owner, folder: string, atlas: string) {
  const file = join(folder, "Harbour Walk.txt");
  if (!existsSync(file)) writeFileSync(file, fieldNotes, { flag: "wx" });
  const body = readFileSync(file, "utf8");
  if (body !== fieldNotes) throw Error("The preview source has been edited. Keeping your file.");
  const b = emptyBook();
  function add(
    id: string,
    kind: Item["kind"],
    text: string,
    x: number,
    y: number,
    w: number,
    h: number,
    extra: Partial<Item> = {},
  ) {
    b.items.push({ id, kind, text, x, y, w, h, ...extra });
    b.order.push(id);
  }
  const start = body.indexOf("08:15"),
    end = body.indexOf("10:15") - 2;
  add("title", "Heading", "Harbour Walk", 0, 0, 240, 90, { flowOnly: true });
  add(
    "intro",
    "Paragraph",
    "How can first-time visitors find the step-free path from the ferry to the market?",
    0,
    0,
    240,
    100,
    { flowOnly: true },
  );
  add("observations", "Highlight", body.slice(start, end), 24, 28, 284, 226, {
    highlight: { name: "Harbour Walk.txt", body, start, end },
  });
  add(
    "issue",
    "Note",
    "The step-free turn comes before the sign. Move the cue closer to the ferry.",
    406,
    28,
    228,
    166,
  );
  add("figures", "Table", "Stop,Pauses\nLanding,8\nMarket,5\nBridge,2", 24, 320, 230, 186);
  add("trial", "Checklist", "Test a temporary sign at Cedar Lane", 406, 320, 228, 150);
  add("later", "Section", "Next walk", 0, 0, 230, 120, { flowOnly: true });
  add("plan", "List", "Compare the outbound and return routes after sunset.", 0, 0, 230, 150, { flowOnly: true });
  b.links.push(
    { from: "observations", to: "issue", label: "suggests", directed: true, dashed: true },
    { from: "issue", to: "trial", label: "test", directed: true, dashed: false },
  );
  b.route = ["observations", "issue", "figures", "trial"];
  const entries = [
    ["Notebook", JSON.stringify(b)],
    ["UX Atlas", readFileSync(atlas, "utf8")],
  ] as const;
  for (const [name, raw] of entries) {
    decode(raw);
    if (!(await store.getRecord("cognate-composition-v1", notebookId(owner, name))))
      await putNotebook(store, owner, name, raw, 0);
  }
}
