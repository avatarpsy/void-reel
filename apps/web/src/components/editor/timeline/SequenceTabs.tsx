import React from "react";
import { X, Layers } from "lucide-react";
import { useProjectStore } from "../../../stores/project-store";

/**
 * Sequence tabs, as in Premiere: the top-left of the timeline panel.
 *
 * "Master" is always first and cannot be closed; each nested sequence you
 * open (double-click, or right-click → Open in Timeline) gets a closable tab
 * after it. Clicking a tab switches the timeline and the preview; × returns you
 * to wherever you were.
 *
 * The row is ALWAYS present, so opening the first sequence adds nothing and
 * nothing below it moves. Same underline tab style as the Assets panel.
 */
export const SequenceTabs: React.FC = () => {
  const tabs = useProjectStore((s) => s.sequenceTabs);
  const active = useProjectStore((s) => s.sequenceFrame?.compoundId ?? null);
  const compounds = useProjectStore((s) => s.project.compoundClips);
  const openSequence = useProjectStore((s) => s.openSequence);
  const closeSequenceTab = useProjectStore((s) => s.closeSequenceTab);
  const nameOf = (id: string) => compounds?.find((c) => c.id === id)?.name ?? "Sequence";

  const underline = (
    <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-primary rounded-t-full shadow-[0_-2px_8px_rgba(99,102,241,0.5)]" />
  );
  const tabClass = (on: boolean) =>
    `relative flex items-center gap-1.5 pb-1.5 shrink-0 max-w-[200px] transition-all ${
      on ? "text-text-primary" : "hover:text-text-secondary"
    }`;

  return (
    <div
      role="tablist"
      aria-label="Sequences"
      data-sequence-tabs
      className="h-8 shrink-0 flex items-end gap-5 px-3 border-b border-border bg-background-secondary text-[11px] font-medium text-text-muted overflow-x-auto overflow-y-hidden"
    >
      <button
        role="tab"
        aria-selected={active === null}
        className={tabClass(active === null)}
        onClick={() => openSequence(null)}
        title="The whole film"
      >
        Master
        {active === null && underline}
      </button>
      {tabs.map((id) => (
        <div key={id} role="tab" aria-selected={active === id} className={tabClass(active === id)}>
          <button className="flex items-center gap-1.5 min-w-0" title={nameOf(id)} onClick={() => openSequence(id)}>
            <Layers size={11} className="shrink-0 opacity-80" />
            <span className="truncate">{nameOf(id)}</span>
          </button>
          <button
            aria-label={`Close ${nameOf(id)}`}
            title="Close"
            className="shrink-0 rounded p-0.5 opacity-50 hover:opacity-100 hover:bg-background-tertiary"
            onClick={() => closeSequenceTab(id)}
          >
            <X size={10} />
          </button>
          {active === id && underline}
        </div>
      ))}
    </div>
  );
};
