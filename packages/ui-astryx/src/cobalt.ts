export const cobaltCss = `:root {
  color-scheme: light;

  /* ---- Cobalt palette (DESIGN.md § Theme) — cool engineered paper, one electric signal ---- */
  --cg-bg: oklch(96.5% 0.006 250);
  --cg-surface: oklch(98.5% 0.004 250);
  --cg-surface-raised: oklch(99% 0.003 250);
  --cg-surface-sunken: oklch(94% 0.008 250);
  --cg-border: oklch(88% 0.008 255);
  --cg-border-strong: oklch(80% 0.01 255);
  --cg-text: oklch(24% 0.02 258);
  --cg-text-muted: oklch(52% 0.014 257);
  --cg-text-faint: oklch(53.5% 0.012 256);
  /* One signal accent (Hallmark color.md: "one accent, ≤3-5% of viewport") — replaces the prior
   * two-accent (near-black CTA / separate blue interactive) scheme; hallmark-audit.md finding 1.
   * Lightness tuned to 52% (darker than Cobalt's reference 58%) so white button text clears
   * WCAG 4.5:1 against it — color.md's own contrast table, not just the "large text" 3:1 floor. */
  --cg-accent: oklch(52% 0.19 256);
  --cg-accent-contrast: oklch(99% 0.006 256);
  --cg-accent-interactive: var(--cg-accent);
  --cg-accent-interactive-contrast: var(--cg-accent-contrast);
  --cg-message-bubble-bg: oklch(94% 0.03 256);
  --cg-message-bubble-text: var(--cg-text);
  --cg-danger: oklch(52% 0.19 25);
  --cg-danger-bg: oklch(96% 0.03 25);
  --cg-success: oklch(55% 0.14 152);
  --cg-code-bg: oklch(93% 0.01 255);
  --cg-placeholder: oklch(53% 0.012 257);
  --cg-hover: oklch(24% 0.02 258 / 0.045);
  --cg-active: oklch(24% 0.02 258 / 0.08);
  --cg-shadow: 0 1px 2px oklch(24% 0.02 258 / 0.06), 0 1px 3px oklch(24% 0.02 258 / 0.08);
  /* The "consequential" surface register (DESIGN.md § Surface/elevation) — approval + plan-review
   * cards get a deliberately stronger lift than ambient cards; nothing else uses this token. */
  --cg-shadow-consequential: 0 4px 16px oklch(24% 0.02 258 / 0.14), 0 1px 2px oklch(24% 0.02 258 / 0.1);
  /* The "graphite" register — code/diff/tool-call surfaces (Cobalt's "code is the hero" move). */
  --cg-graphite: oklch(22% 0.016 260);
  --cg-graphite-ink: oklch(94% 0.01 258);

  /* ---- Radii — Cobalt's tight technical scale, replacing the reference's 4/8/12/16/20/28 ---- */
  --cg-radius-xs: 4px;
  --cg-radius-sm: 6px;
  --cg-radius-md: 8px;
  --cg-radius-lg: 10px;
  --cg-radius-xl: 12px;
  --cg-radius-panel: 14px;

  --cg-sidebar-width: 280px;
  --cg-sidebar-min: 264px;
  --cg-sidebar-max: 420px;
  --cg-sidebar-collapsed: 56px;
  --cg-center-min: 400px;
  --cg-chat-column-max-width: 790px;

  /* ---- Typography — Space Grotesk display, Inter body, JetBrains Mono outlier (DESIGN.md) ---- */
  --cg-font-display: "Space Grotesk", ui-sans-serif, system-ui, sans-serif;
  --cg-font: "Inter", ui-sans-serif, system-ui, sans-serif;
  --cg-font-mono: "JetBrains Mono", ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;

  --cg-ease-out: cubic-bezier(0.16, 1, 0.3, 1);

  /* ---- Aliases: names the stylesheet already referenced but never defined. They resolve to real
   * tokens (and so follow the dark overrides below) instead of silently falling back to a light-mode
   * hex literal. New rules should use the canonical names on the left of each alias. ---- */
  --cg-fg: var(--cg-text);
  --cg-fg-muted: var(--cg-text-muted);
  --cg-muted: var(--cg-text-muted);
  --cg-focus: var(--cg-accent);
  --cg-paper-2: var(--cg-surface-sunken);
  --cg-panel: var(--cg-surface);
  --cg-mono: var(--cg-font-mono);
  --cg-radius: var(--cg-radius-md);
  --cg-danger-text: var(--cg-danger);
  --cg-danger-border: var(--cg-danger);
  --cg-accent-soft: color-mix(in oklch, var(--cg-accent) 14%, transparent);
  /* oklab, so the shade keeps its hue whatever accent a person chooses. */
  --cg-accent-hover: color-mix(in oklab, var(--cg-accent) 82%, var(--cg-text));
  accent-color: var(--cg-accent);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --cg-bg: oklch(14% 0.01 258);
    --cg-surface: oklch(16% 0.012 258);
    --cg-surface-raised: oklch(19% 0.014 258);
    --cg-surface-sunken: oklch(12% 0.01 258);
    --cg-border: oklch(28% 0.012 258);
    --cg-border-strong: oklch(36% 0.014 258);
    --cg-text: oklch(94% 0.008 258);
    --cg-text-muted: oklch(74% 0.012 257);
    --cg-text-faint: oklch(58% 0.012 257);
    --cg-accent: oklch(66% 0.17 256);
    --cg-accent-contrast: oklch(14% 0.012 258);
    --cg-accent-interactive: var(--cg-accent);
    --cg-accent-interactive-contrast: var(--cg-accent-contrast);
    --cg-message-bubble-bg: oklch(28% 0.05 256);
    --cg-message-bubble-text: var(--cg-text);
    --cg-danger: oklch(68% 0.17 25);
    --cg-danger-bg: oklch(24% 0.05 25);
    --cg-success: oklch(72% 0.15 152);
    --cg-code-bg: oklch(19% 0.012 258);
    --cg-hover: oklch(94% 0.008 258 / 0.06);
    --cg-active: oklch(94% 0.008 258 / 0.14);
    --cg-shadow: 0 1px 2px oklch(0% 0 0 / 0.4), 0 1px 3px oklch(0% 0 0 / 0.5);
    --cg-shadow-consequential: 0 4px 16px oklch(0% 0 0 / 0.5), 0 1px 2px oklch(0% 0 0 / 0.4);
    /* Dark-mode recipe: elevated surfaces are lighter, not darker (color.md) — graphite becomes the
     * *raised* surface here, the inverse of light mode where it's the one deliberate dark band. */
    --cg-graphite: oklch(26% 0.018 260);
    --cg-graphite-ink: oklch(94% 0.01 258);
  }
}

:root[data-theme="dark"] {
  color-scheme: dark;
  --cg-bg: oklch(14% 0.01 258);
  --cg-surface: oklch(16% 0.012 258);
  --cg-surface-raised: oklch(19% 0.014 258);
  --cg-surface-sunken: oklch(12% 0.01 258);
  --cg-border: oklch(28% 0.012 258);
  --cg-border-strong: oklch(45% 0.014 258);
  --cg-text: oklch(94% 0.008 258);
  --cg-text-muted: oklch(74% 0.012 257);
  --cg-text-faint: oklch(58% 0.012 257);
  --cg-accent: oklch(66% 0.17 256);
  --cg-accent-contrast: oklch(14% 0.012 258);
  --cg-accent-interactive: var(--cg-accent);
  --cg-accent-interactive-contrast: var(--cg-accent-contrast);
  --cg-message-bubble-bg: oklch(28% 0.05 256);
  --cg-message-bubble-text: var(--cg-text);
  --cg-danger: oklch(68% 0.17 25);
  --cg-danger-bg: oklch(24% 0.05 25);
  --cg-success: oklch(72% 0.15 152);
  --cg-code-bg: oklch(19% 0.012 258);
  --cg-hover: oklch(94% 0.008 258 / 0.06);
  --cg-placeholder: oklch(62% 0.012 257);
  --cg-active: oklch(94% 0.008 258 / 0.14);
  --cg-shadow: 0 1px 2px oklch(0% 0 0 / 0.4), 0 1px 3px oklch(0% 0 0 / 0.5);
  --cg-shadow-consequential: 0 4px 16px oklch(0% 0 0 / 0.5), 0 1px 2px oklch(0% 0 0 / 0.4);
  --cg-graphite: oklch(26% 0.018 260);
  --cg-graphite-ink: oklch(94% 0.01 258);
}
`;
