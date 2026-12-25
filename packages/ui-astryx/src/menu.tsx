/** @jsxImportSource react */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Glyph, type GlyphName } from "./glyphs.tsx";

export type Choice = { label: string; run: () => void; icon?: GlyphName; hint?: string; checked?: boolean; danger?: boolean; disabled?: boolean; group?: string; swatch?: string };
export type Entry = Choice | "-";

/** A button and its menu. Arrow keys move, typing jumps, Escape returns to the button. */
export function Menu({ label, icon, text, choices, up, end, disabled, className }: {
  label: string; icon?: GlyphName; text?: ReactNode; choices: readonly Entry[] | (() => readonly Entry[]);
  up?: boolean; end?: boolean; disabled?: boolean; className?: string;
}) {
  const [open, show] = useState(false);
  const root = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null), id = useId();
  const typed = useRef({ text: "", at: 0 });
  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>("[role^=menuitem]:not(:disabled)")?.focus({ preventScroll: true });
    const away = (e: Event) => { if (!root.current?.contains(e.target as Node)) show(false); };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [open]);
  const close = () => { show(false); button.current?.focus({ preventScroll: true }); };
  const entries = open ? (typeof choices === "function" ? choices() : choices) : [];
  return (
    <div className={"cw-menu " + (className ?? "")} ref={root} onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <button ref={button} type="button" className="cw-tool" title={label} aria-label={label} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} disabled={disabled} onClick={() => show(!open)}>
        {icon && <Glyph name={icon} />}{text}
      </button>
      {open && (
        <div id={id} role="menu" aria-label={label} className="cw-pop" data-up={up} data-end={end} onKeyDown={(e) => {
          e.stopPropagation();
          const all = [...e.currentTarget.querySelectorAll<HTMLElement>("[role^=menuitem]:not(:disabled)")];
          const at = all.indexOf(document.activeElement as HTMLElement);
          const to = (n: number) => { e.preventDefault(); all[(n + all.length) % all.length]?.focus(); };
          if (e.key === "ArrowDown") to(at + 1);
          else if (e.key === "ArrowUp") to(at - 1);
          else if (e.key === "Home") to(0);
          else if (e.key === "End") to(all.length - 1);
          else if (e.key === "Escape") { e.preventDefault(); close(); }
          else if (e.key === "Tab") show(false);
          else if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey) {
            const now = Date.now(), t = typed.current;
            t.text = (now - t.at < 700 ? t.text : "") + e.key.toLowerCase();
            t.at = now;
            all.find((b) => (b.dataset.label ?? "").toLowerCase().startsWith(t.text))?.focus();
          }
        }}>
          {entries.map((c, n) => c === "-" ? <hr key={n} /> : (
            <div key={n} role="none">
              {c.group && <span className="cw-group" role="presentation">{c.group}</span>}
              <button type="button" role={c.checked === undefined ? "menuitem" : "menuitemradio"} aria-checked={c.checked} data-label={c.label} data-danger={c.danger} disabled={c.disabled} onClick={() => { close(); c.run(); }}>
                {c.swatch ? <i className="cw-swatch" data-tone={c.swatch} /> : c.icon ? <Glyph name={c.icon} /> : <i />}
                <span>{c.label}</span>
                {c.checked ? <Glyph name="check" /> : c.hint ? <kbd>{c.hint}</kbd> : null}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
