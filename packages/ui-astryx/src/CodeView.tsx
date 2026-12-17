/** @jsxImportSource react */
// CodeView: a line-numbered monospace surface, read-only or editable. Shared by the Files viewer
// and the Config editor. Edit mode is a <textarea> over a synced gutter (no editor dependency).
import { useRef, type KeyboardEvent, type UIEvent } from "react";

export interface CodeViewProps {
  readonly markStart?: number;
  readonly markEnd?: number;
  readonly text: string;
  readonly language?: string | undefined;
  readonly wrap?: boolean;
  readonly label: string;
  /** Present => editable. */
  readonly onChange?: (next: string) => void;
  readonly onSave?: () => void;
  /** 1-based line to highlight (e.g. a JSON error). */
  readonly errorLine?: number | undefined;
}

const HIGHLIGHT_LANGUAGES = /^(js|jsx|ts|tsx|javascript|typescript|json|py|python|rs|rust|go)$/i;
const TOKEN = /(\b(?:const|let|var|function|return|class|import|export|def|if|else|true|false|null|async|await|fn|pub|struct)\b|"(?:[^"\\]|\\.)*")/g;
/**
 * The string alternative rescans an unterminated string once per quote, so highlighting work grows
 * quadratically with line length. Past this many characters a line renders as plain text.
 */
export const MAX_HIGHLIGHT_LINE = 2000;

function highlightLine(v: string) {
  if (v.length > MAX_HIGHLIGHT_LINE) return v;
  return v.split(TOKEN).map((token, j) =>
    j % 2 ? (
      <span key={j} className={token.startsWith('"') ? "cv-string" : "cv-keyword"}>
        {token}
      </span>
    ) : (
      token
    ),
  );
}

export function CodeView({
  text,
  language,
  markStart = -1,
  markEnd = -1,
  wrap = false,
  label,
  onChange,
  onSave,
  errorLine,
}: CodeViewProps) {
  let offset = 0;
  const lines = text.split("\n");
  const gutterRef = useRef<HTMLDivElement>(null);
  const gutter = (
    <div className="cv-gutter" ref={gutterRef} aria-hidden="true">
      {lines.map((_, i) => (
        <div key={i} className={`cv-ln${errorLine === i + 1 ? " cv-ln-error" : ""}`}>
          {i + 1}
        </div>
      ))}
    </div>
  );
  const highlighted = HIGHLIGHT_LANGUAGES.test(language ?? "");
  if (!onChange) {
    return (
      <div className={`cv${wrap ? " cv-wrap" : ""}`} role="region" aria-label={label} tabIndex={0}>
        <div className="cv-body">
          <div className="cv-gutter" aria-hidden="true">
            {lines.map((_, i) => (
              <div key={i} className="cv-ln">
                {i + 1}
              </div>
            ))}
          </div>
          <pre className="cv-code">
            {lines.map((l, i) => {
              const a = Math.max(0, markStart - offset),
                b = Math.min(l.length, markEnd - offset);
              offset += l.length + 1;
              const highlight = (v: string) => (highlighted ? highlightLine(v) : v);
              return (
                <div key={i} data-line={i} className="cv-line">
                  {!l ? (
                    "​"
                  ) : a < b ? (
                    <>
                      {highlight(l.slice(0, a))}
                      <mark>{l.slice(a, b)}</mark>
                      {highlight(l.slice(b))}
                    </>
                  ) : (
                    highlight(l)
                  )}
                </div>
              );
            })}
          </pre>
        </div>
      </div>
    );
  }
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      onSave?.();
    } else if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const ta = e.currentTarget;
      const { selectionStart: s, selectionEnd: en } = ta;
      onChange(ta.value.slice(0, s) + "  " + ta.value.slice(en));
      requestAnimationFrame(() => {
        ta.selectionStart = ta.selectionEnd = s + 2;
      });
    }
  };
  const onScroll = (e: UIEvent<HTMLTextAreaElement>) => {
    if (gutterRef.current) gutterRef.current.scrollTop = e.currentTarget.scrollTop;
  };
  return (
    <div className="cv cv-edit">
      <div className="cv-body">
        {gutter}
        <textarea
          className="cv-textarea"
          aria-label={label}
          value={text}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          wrap="off"
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          onScroll={onScroll}
        />
      </div>
    </div>
  );
}
