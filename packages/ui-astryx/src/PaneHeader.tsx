/** @jsxImportSource react */
import type { ReactNode, KeyboardEvent } from "react";
export function PaneHeader({
  tabs,
  tab,
  selectTab,
  expanded,
  onExpand,
  closeInspector,
  closeIcon = "×",
}: {
  tabs: readonly { id: string; label: string; icon?: ReactNode; badge?: string }[];
  tab: string | null | undefined;
  selectTab: (id: string) => void;
  expanded: boolean;
  onExpand: () => void;
  closeInspector: () => void;
  closeIcon?: ReactNode;
}) {
  const onTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = tabs.findIndex((t) => t.id === tab);
    let next = i;
    if (e.key === "ArrowRight") next = (i + 1) % tabs.length;
    else if (e.key === "ArrowLeft") next = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    else return;
    e.preventDefault();
    const target = tabs[next];
    if (!target) return;
    selectTab(target.id);
    requestAnimationFrame(() => document.getElementById("inspector-tab-" + target.id)?.focus());
  };

  return (
    <div className="inspector-head">
      <div className="inspector-tabs" role="tablist" aria-label="Inspector tabs" onKeyDown={onTabKeyDown}>
        {tabs.map((t) => (
          <button
            key={t.id}
            id={`inspector-tab-${t.id}`}
            type="button"
            role="tab"
            aria-selected={t.id === tab}
            aria-controls="inspector-panel"
            tabIndex={t.id === tab ? 0 : -1}
            className="inspector-tab"
            title={t.label}
            aria-label={t.badge ? `${t.label} (${t.badge})` : t.label}
            onClick={() => selectTab(t.id)}
          >
            {t.icon}
            <span className="inspector-tab-label">{t.label}</span>
            {t.badge && <span className="inspector-tab-badge">{t.badge}</span>}
          </button>
        ))}
      </div>
      <button
        type="button"
        className="icon-btn inspector-close"
        aria-label={expanded ? "Restore pane" : "Maximize pane"}
        title={expanded ? "Restore pane" : "Maximize pane"}
        onClick={onExpand}
      >
        {expanded ? "⤡" : "⤢"}
      </button>
      <button
        type="button"
        className="icon-btn inspector-close"
        aria-label="Hide inspector"
        title="Hide inspector"
        onClick={closeInspector}
      >
        {closeIcon}
      </button>
    </div>
  );
}
