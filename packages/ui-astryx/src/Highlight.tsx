/** @jsxImportSource react */
import { useRef, useEffect, useState } from "react";
import type { Highlight } from "./composition.ts";

export function HighlightViewer({
  source,
  close,
  insert,
}: {
  source?: Highlight | undefined;
  close: () => void;
  insert: (h: Highlight) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const [file, read] = useState(source);
  const [error, report] = useState("");
  const [range, select] = useState<[number, number]>([0, 0]);
  const [start, end] = range;
  const text = file?.body ?? "";
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    const el = field.current;
    if (!el || !file) return;
    el.focus();
    el.setSelectionRange(file.start, file.end);
    select([file.start, file.end]);
    if (file.end > file.start) {
      const pre = document.createElement("div");
      pre.style.cssText = "position:absolute;visibility:hidden;white-space:pre-wrap;overflow-wrap:anywhere";
      pre.style.width = el.clientWidth + "px";
      pre.style.font = getComputedStyle(el).font;
      pre.textContent = text.slice(0, file.start);
      el.parentElement!.append(pre);
      el.scrollTop = Math.max(0, pre.offsetHeight - el.clientHeight / 3);
      pre.remove();
    }
  }, [file]);
  async function load(f: File) {
    read(undefined);
    report("");
    try {
      if (f.size > 2_000_000) throw Error();
      const body = new TextDecoder("utf-8", { fatal: true }).decode(await f.arrayBuffer()).replace(/\r\n?/g, "\n");
      if (!body.trim() || body.includes("\0")) throw Error();
      read({ name: f.name, body, start: 0, end: 0, modified: f.lastModified });
    } catch {
      report("Choose a nonempty UTF-8 text file up to 2 MB.");
    }
  }
  return (
    <dialog
      ref={dialog}
      aria-label="File viewer"
      className="cw-reader"
      onKeyDown={(e) => e.stopPropagation()}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <header>
        <strong>{file?.name ?? "Highlight from a file"}</strong>
        <button onClick={close}>Close viewer</button>
      </header>
      {!source && (
        <label>
          Choose a text file{" "}
          <input
            type="file"
            aria-label="Highlight source file"
            onChange={(e) => {
              const f = e.currentTarget.files?.[0];
              if (f) void load(f);
            }}
          />
        </label>
      )}
      {error && <p role="alert">{error}</p>}
      {file && (
        <textarea
          ref={field}
          aria-label="Full file"
          value={text}
          readOnly
          wrap="soft"
          onKeyUp={(e) => select([e.currentTarget.selectionStart, e.currentTarget.selectionEnd])}
          onPointerUp={(e) => select([e.currentTarget.selectionStart, e.currentTarget.selectionEnd])}
          onSelect={(e) => select([e.currentTarget.selectionStart, e.currentTarget.selectionEnd])}
        />
      )}
      <footer>
        <span>
          {source
            ? "Attached file revision"
            : "Select text to highlight. Attaching saves a read-only copy of the full file in this notebook."}
          {end > start && " · " + (end - start) + " characters selected"}
        </span>
        <button
          className="cw-add"
          disabled={!file || !text.slice(start, end).trim()}
          onClick={() => {
            if (file) insert({ ...file, start, end });
          }}
        >
          {source ? "Insert selection" : "Attach file and insert highlight"}
        </button>
      </footer>
    </dialog>
  );
}
