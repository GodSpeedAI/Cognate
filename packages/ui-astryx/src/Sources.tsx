/** @jsxImportSource react */
import { useEffect, useRef, useState } from "react";
import { CodeView } from "./CodeView.tsx";
import { assertWritableText } from "./explorer-model.ts";
import type { Highlight } from "./composition.ts";

export type Passage = { source: Highlight; excerpt: string };
export type FileSelection = { source: Highlight; text: string };
export type ViewerRequest = { passage?: Passage | undefined; path?:string; resource?:import("./composition.ts").Item["resource"] };
type Insert = ((s: FileSelection) => void) | undefined;
export async function revision(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return "sha256:" + Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, "0")).join("");
}
export function matchesPassage(text: string, hash: string, p: Passage) {
  const { start, end, revision } = p.source;
  return (!revision || hash === revision) && text.slice(start, end) === p.excerpt;
}
export function SourceReader({
  source,
  text,
  passage,
  insert,
  language,
  wrap = true,
  discuss,
}: {
  source: Highlight;
  text: string;
  passage?: Passage | undefined;
  insert?: Insert;
  language?: string | undefined;
  wrap?: boolean;
  discuss?: ((q: string) => void) | undefined;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [range, select] = useState<[number, number]>();
  const [query, search] = useState("");
  const [match, find] = useState(-1);
  const [notice, tell] = useState("");
  const [hash, setHash] = useState("");
  useEffect(() => {
    let alive = true;
    select(undefined);
    setHash("");
    tell("");
    search("");
    find(-1);
    void revision(text).then(
      (value) => {
        if (alive) setHash(value);
      },
      () => {
        if (alive) tell("Could not verify this revision.");
      },
    );
    return () => {
      alive = false;
    };
  }, [text, passage, source.path, source.sourceId]);
  const stale = !!(hash && passage && !matchesPassage(text, hash, passage));
  const anchor = passage && hash && !stale ? passage.source : undefined;
  useEffect(() => {
    const el = ref.current!;
    const code = el.querySelector(".cv-code");
    if (!code) return;
    const lines = text.split("\n");
    let offset = 0;
    const offsets = lines.map((l) => {
      const n = offset;
      offset += l.length + 1;
      return n;
    });
    const pos = (node: Node, i: number) => {
      if (node === code) return offsets[i] ?? text.length;
      const line = (node.nodeType === 3 ? node.parentElement : (node as Element))?.closest(".cv-line");
      if (!line || !code.contains(line)) return -1;
      const n = Number(line.getAttribute("data-line"));
      const r = document.createRange();
      r.selectNodeContents(line);
      r.setEnd(node, i);
      return offsets[n]! + Math.min(lines[n]!.length, r.toString().length);
    };
    const update = () => {
      const sel = window.getSelection();
      if (!sel?.rangeCount) return;
      const r = sel.getRangeAt(0);
      if (!code.contains(r.startContainer)) return;
      const start = pos(r.startContainer, r.startOffset),
        end = pos(r.endContainer, r.endOffset);
      select(start >= 0 && end > start && text.slice(start, end).trim() ? [start, end] : undefined);
      tell("");
    };
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, [text]);
  const start = query ? match : (anchor?.start ?? -1);
  const end = query ? match + query.length : (anchor?.end ?? -1);
  useEffect(() => {
    if (start >= 0) ref.current?.querySelector("mark")?.scrollIntoView({ block: "center", inline: "nearest" });
  }, [start, end, passage, wrap]);
  const choice =
    range ?? (start >= 0 && end > start && text.slice(start, end).trim() ? ([start, end] as const) : undefined);
  const selected =
    choice && hash ? { source: { ...source, start: choice[0], end: choice[1], revision: hash }, text } : undefined;
  function next(q: string, from: number) {
    select(undefined);
    tell("");
    const index = text.indexOf(q, from);
    find(index < 0 ? text.indexOf(q) : index);
  }
  return (
    <div ref={ref} className="source-reader">
      <div className="source-bar">
        <input
          type="search"
          aria-label="Find in file"
          placeholder="Find in file"
          value={query}
          onChange={(e) => {
            search(e.target.value);
            next(e.target.value, 0);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              next(query, match + 1);
            }
            if (e.key === "Escape") {
              e.stopPropagation();
              search("");
              next("", 0);
            }
          }}
        />
        {query &&
          (match < 0 ? (
            <span role="status">No match</span>
          ) : (
            <button onClick={() => next(query, match + 1)}>Next</button>
          ))}
        {insert && (
          <button
            className="source-insert"
            disabled={!selected}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              if (selected) {
                insert(selected);
                tell("Excerpt inserted");
              }
            }}
          >
            Insert excerpt
          </button>
        )}
        {discuss && selected && (
          <button
            onClick={() =>
              discuss(
                "Explain this source selection (read only)\n" +
                  describe(selected.source, text.slice(selected.source.start, selected.source.end)),
              )
            }
          >
            Discuss
          </button>
        )}
      </div>
      {stale && (
        <span role="alert">
          Source changed. The saved excerpt is unchanged. Select a new passage to capture this revision.
        </span>
      )}
      <small role="status" title={hash}>
        {notice ||
          (selected
            ? (range ? "Selection" : query ? "Match" : "Saved passage") +
              " · line " +
              text.slice(0, selected.source.start).split("\n").length +
              " · " +
              (selected.source.end - selected.source.start) +
              " characters"
            : insert
              ? "Select text to insert an excerpt."
              : "Read only")}
      </small>
      <CodeView
        text={text}
        wrap={wrap}
        label={"Contents of " + source.name}
        language={language}
        markStart={start}
        markEnd={end}
      />
    </div>
  );
}
export function describe(h: Highlight, excerpt: string) {
  return JSON.stringify({
    source: h.path ?? h.sourceId ?? h.name,
    environment: h.environmentId, root: h.rootId,
    file: h.name,
    revision: h.revision ?? h.modified ?? "unversioned",
    start: h.start,
    end: h.end,
    unit: "UTF-16",
    excerpt,
  });
}

type Handle = {
  getFile: () => Promise<File>;
  createWritable: () => Promise<{
    write: (body: string) => Promise<void>;
    close: () => Promise<void>;
    abort: () => Promise<void>;
  }>;
};
type Picker = () => Promise<Handle[]>;
type Doc = {
  editing?: boolean;
  id: string;
  name: string;
  text: string;
  modified?: number;
  handle?: Handle;
  draft?: string | undefined;
  passage?: Passage | undefined;
  attached?: boolean;
  raw?: string;
  revision?: string;
  target?: { readonly rootId: string; readonly environmentId?: string | undefined; readonly path: string } | undefined;
};
async function read(file: File) {
  if (file.size > 2_000_000) throw Error("Choose a UTF-8 text file up to 2 MB.");
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
  } catch {
    throw Error("This file is not UTF-8 text.");
  }
  if (raw.includes("\0")) throw Error("Binary files cannot be edited here.");
  return {
    raw,
    text: raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"),
    modified: file.lastModified,
    name: file.name,
  };
}
export async function saveDeviceRevision(handle: Handle, baseline: string | undefined, draft: string) {
  // Apply the reader's rules before the file is touched: a draft it would reject must never replace the
  // last readable revision, and a post-write check can no longer undo that.
  assertWritableText(draft, 2_000_000);
  if (draft.includes("\r")) throw Error("Draft line endings must be LF. Your draft is kept.");
  const before = await read(await handle.getFile());
  if (before.raw !== baseline) throw Error("File changed on disk. Your draft is kept. Reopen the file to compare.");
  if (/\r(?!\n)/.test(before.raw) || (/\r\n/.test(before.raw) && /(^|[^\r])\n/.test(before.raw)))
    throw Error("Mixed or unsupported line endings. Save in a source editor.");
  const raw =
    (before.raw.startsWith("\uFEFF") ? "\uFEFF" : "") +
    (before.raw.includes("\r\n") ? draft.replace(/\n/g, "\r\n") : draft);
  if (new TextEncoder().encode(raw).length > 2_000_000) throw Error("Draft exceeds 2 MB.");
  const writable = await handle.createWritable();
  try {
    // Permission prompts can stay open while another editor changes the file.
    if ((await read(await handle.getFile())).raw !== before.raw)
      throw Error("File changed while awaiting permission. Draft retained.");
    await writable.write(raw);
    await writable.close();
  } catch (e) {
    await writable.abort().catch(() => {});
    throw e;
  }
  const after = await read(await handle.getFile());
  if (after.raw !== raw) throw Error("Could not verify the saved revision. Your draft is kept.");
  return after;
}
export function useDeviceFiles(
  request: ViewerRequest | undefined,
  insert: Insert,
  discuss?: ((q: string) => void) | undefined,
) {
  const [docs, set] = useState<Doc[]>([]);
  const [current, open] = useState("");
  const [error, report] = useState("");
  const [saving, busy] = useState(false);
  const [wrap, toggle] = useState(true);
  const [changes, record] = useState<string[]>([]);
  const [lastSaved, setLastSaved] = useState<
    { readonly rootId: string; readonly environmentId?: string | undefined; readonly path: string } | undefined
  >(undefined);
  const doc = docs.find((d) => d.id === current);
  const input = useRef<HTMLInputElement>(null);
  const picker =
    typeof window === "undefined" ? undefined : (window as Window & { showOpenFilePicker?: Picker }).showOpenFilePicker;
  const dirty = docs.some((d) => d.draft !== undefined && d.draft !== d.text);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  function add(d: Doc) {
    set((prev) => [...prev, d]);
    open(d.id);
    report("");
  }
  function update(id: string, patch: Partial<Doc>) {
    set((prev) => prev.map((d) => (d.id === id ? { ...d, ...patch } : d)));
  }
  useEffect(() => {
    const p = request?.passage;
    if (!p || p.source.path || p.source.body === undefined) return;
    const h = p.source;
    const existing = docs.find((d) => d.id === h.sourceId || (d.attached && d.name === h.name && d.text === h.body));
    if (existing) {
      open(existing.id);
      update(existing.id, { passage: p, editing: false });
      report("");
      if (existing.handle && (existing.draft === undefined || existing.draft === existing.text))
        void existing.handle
          .getFile()
          .then(read)
          .then((data) => {
            set((prev) =>
              prev.map((d) =>
                d.id === existing.id && !d.editing && (d.draft === undefined || d.draft === d.text)
                  ? { ...d, ...data, draft: undefined }
                  : d,
              ),
            );
          })
          .catch(() => report("File unavailable. Showing the last loaded revision."));
    } else
      add({ id: h.sourceId ?? crypto.randomUUID(), name: h.name, text: p.source.body, passage: p, attached: true });
  }, [request]);
  async function load(
    file: File,
    handle?: Handle,
    editing = false,
    target?: { readonly rootId: string; readonly environmentId?: string | undefined; readonly path: string },
  ) {
    try {
      const data = await read(file);
      add({
        id: crypto.randomUUID(),
        ...data,
        ...(handle ? { handle } : {}),
        ...(editing ? { draft: data.text, editing: true } : {}),
        ...(target ? { target } : {}),
      });
    } catch (e) {
      report((e as Error).message);
    }
  }
  async function editFile(
    expected?: {
      name: string;
      text: string;
      id?: string;
      rootId?: string | undefined;
      environmentId?: string | undefined;
      path?: string | undefined;
    },
    editing = true,
  ) {
    if (!picker) return;
    try {
      const [h] = await picker.call(window);
      if (h) {
        const f = await h.getFile();
        if (expected && (f.name !== expected.name || (await read(f)).text !== expected.text.replace(/\r\n?/g, "\n"))) {
          report("Different file or revision. Select the matching device file or open it separately.");
          return false;
        }
        const target =
          expected?.rootId && expected.path
            ? { rootId: expected.rootId, ...(expected.environmentId ? { environmentId: expected.environmentId } : {}), path: expected.path }
            : undefined;
        if (expected?.id) {
          const data = await read(f);
          update(expected.id, { ...data, handle: h, editing: true, draft: data.text, attached: false, ...(target ? { target } : {}) });
          report("");
        } else await load(f, h, editing, target);
        return true;
      }
    } catch (e) {
      if ((e as Error).name !== "AbortError") report("Could not open file. Check browser permissions.");
    }
  }
  async function save() {
    const savedDoc = doc;
    if (!savedDoc?.handle || savedDoc.draft === undefined || savedDoc.draft === savedDoc.text || saving) return;
    const handle = savedDoc.handle;
    const draft = savedDoc.draft;
    busy(true);
    report("");
    try {
      const after = await saveDeviceRevision(handle, savedDoc.raw, draft);
      update(savedDoc.id, { ...after, draft: undefined, editing: false });
      record((prev) => ["Saved " + savedDoc.name + " · " + new Date().toLocaleTimeString(), ...prev]);
      if (savedDoc.target) setLastSaved({ ...savedDoc.target });
    } catch (e) {
      report(
        ["AbortError", "NotAllowedError"].includes((e as Error).name)
          ? "Save cancelled or denied. Your draft is kept."
          : (e as Error).message || "Save denied. Draft retained.",
      );
    } finally {
      busy(false);
    }
  }
  const pane = (
    <div className="source-files">
      <div className="source-bar">
        <input
          ref={input}
          hidden
          type="file"
          aria-label="Open text file"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void load(f);
          }}
        />
        <button onClick={() => (picker ? void editFile(undefined, false) : input.current?.click())}>Open file</button>
        {picker && <button onClick={() => void editFile()}>Open for editing</button>}
      </div>
      {error && <div role="alert">{error}</div>}
      {!doc && <p>Open a text file from this device. Select a passage to use it in Freeform or Flow.</p>}
      {docs.length > 0 && (
        <div className="source-tabs" aria-label="Device files">
          {docs.map((d) => (
            <button
              key={d.id}
              aria-pressed={d === doc}
              title={d.name}
              onClick={() => {
                report("");
                open(d.id);
              }}
            >
              {d.attached ? "Copy · " : d.handle ? "Disk · " : "Read · "}
              {d.name}
              {d.draft !== undefined && d.draft !== d.text ? " •" : ""}
            </button>
          ))}
        </div>
      )}
      {doc && (
        <>
          <div className="source-bar">
            <small>{doc.attached ? "Attached revision" : doc.handle ? "Device file" : "Read only"}</small>
            {doc.editing ? (
              <button onClick={() => update(doc.id, { editing: false })}>Reader</button>
            ) : doc.handle ? (
              <button onClick={() => update(doc.id, { editing: true, draft: doc.draft ?? doc.text })}>Edit</button>
            ) : picker ? (
              <button title="Choose the matching file on this device to edit" onClick={() => void editFile(doc)}>
                Edit
              </button>
            ) : null}
            {doc.draft !== undefined && doc.draft !== doc.text ? (
              <>
                <button disabled={saving} onClick={() => void save()}>
                  Save
                </button>
                <button
                  disabled={saving}
                  onClick={() => {
                    report("");
                    update(doc.id, { draft: undefined, editing: false });
                  }}
                >
                  Revert
                </button>
                <small>{doc.editing ? "Unsaved draft" : "Showing saved text · draft kept"}</small>
              </>
            ) : (
              <button
                aria-label="Close file"
                onClick={() => {
                  report("");
                  set(docs.filter((d) => d !== doc));
                  open(docs.find((d) => d !== doc)?.id ?? "");
                }}
              >
                Close
              </button>
            )}
            {!doc.editing && (
              <label>
                <input type="checkbox" checked={wrap} onChange={() => toggle(!wrap)} /> Wrap
              </label>
            )}
          </div>
          {doc.editing && doc.draft !== undefined ? (
            <CodeView
              text={doc.draft}
              label={"Edit " + doc.name}
              onChange={(draft) => {
                if (!saving) update(doc.id, { draft });
              }}
              onSave={() => void save()}
            />
          ) : (
            <>
              <SourceReader
                key={doc.id}
                text={doc.text}
                source={{
                  sourceId: doc.id,
                  name: doc.name,
                  body: doc.text,
                  start: 0,
                  end: 0,
                  ...(doc.modified === undefined ? {} : { modified: doc.modified }),
                }}
                wrap={wrap}
                passage={doc.passage}
                insert={insert}
                discuss={discuss}
                language={doc.name.split(".").pop()}
              />
              {insert && <small>Inserting attaches a read-only copy of the full file to this notebook.</small>}
            </>
          )}
        </>
      )}
    </div>
  );
  return { pane, changes, lastSaved, dirty, editFile, canEdit: !!picker, error };
}
