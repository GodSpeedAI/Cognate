import { expect, test } from "bun:test";
import { describe as reference, matchesPassage, revision, saveDeviceRevision } from "../src/Sources.tsx";
test("revision changes invalidate the range even when a quote is repeated", async () => {
  const text = "secret\nCedar Lane\nnext";
  const source = { name: "walk", body: text, start: 7, end: 17, revision: await revision(text) };
  const passage = { source, excerpt: "Cedar Lane" };
  expect(matchesPassage(text, await revision(text), passage)).toBe(true);
  expect(matchesPassage(text, await revision(text + "!"), passage)).toBe(false);
  expect(matchesPassage(text, source.revision, { ...passage, excerpt: "different" })).toBe(false);
  const description = reference(source, passage.excerpt);
  expect(description).not.toContain("secret");
  expect(JSON.parse(description)).toMatchObject({ start: 7, end: 17, revision: source.revision });
});

test("device writes check the file again after permission and preserve the UTF-8 BOM and CRLF", async () => {
  const previous = "\uFEFFFirst\r\nsecond";
  let raw = previous,
    conflict = true,
    aborted = false,
    writes = 0;
  const handle = {
    getFile: async () => new File([raw], "file.txt"),
    createWritable: async () => {
      if (conflict) raw = "external";
      return {
        write: async (value: string) => {
          writes++;
          raw = value;
        },
        close: async () => {},
        abort: async () => {
          aborted = true;
        },
      };
    },
  };
  await expect(saveDeviceRevision(handle, previous, "New\nsecond")).rejects.toThrow("awaiting permission");
  expect(aborted).toBe(true);
  expect(writes).toBe(0);
  expect(raw).toBe("external");
  await expect(saveDeviceRevision(handle, previous, "New")).rejects.toThrow("changed on disk");
  raw = previous;
  conflict = false;
  const result = await saveDeviceRevision(handle, previous, "New\nsecond");
  expect(result.text).toBe("New\nsecond");
  expect(raw).toBe("\uFEFFNew\r\nsecond");
  expect(writes).toBe(1);
});
