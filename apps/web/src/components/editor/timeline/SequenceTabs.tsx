import React from "react";
import { X } from "lucide-react";
import { useProjectStore } from "../../../stores/project-store";

/**
 * Sequence tabs, as in Premiere: "Master" plus one tab per nested sequence
 * opened (double-click a nest, or right-click → Open in Timeline). Clicking a
 * tab switches the timeline and the preview; × closes it and returns you to
 * wherever you were.
 *
 * Lives inside the timeline toolbar's existing row, in the space between its
 * left and right controls, so opening the first sequence adds no height and
 * moves nothing on screen.
 */
export const SequenceTabs: React.FC = () => {
  const tabs = useProjectStore((s) => s.sequenceTabs);
  const active = useProjectStore((s) => s.sequenceFrame?.compoundId ?? null);
  const compounds = useProjectStore((s) => s.project.compoundClips);
  const openSequence = useProjectStore((s) => s.openSequence);
  const closeSequenceTab = useProjectStore((s) => s.closeSequenceTab);

  if (!tabs.length) return <div className="flex-1 min-w-0" />;
  const nameOf = (id: string) => compounds?.find((c) => c.id === id)?.name ?? "Sequence";

  const tabClass = (on: boolean) =>
    `group flex items-center gap-1 h-7 max-w-[180px] px-2.5 rounded-md text-[11px] whitespace-nowrap border transition-colors ${
      on
        ? "bg-background-tertiary border-border text-text-primary"
        : "border-transparent text-text-muted hover:text-text-primary hover:bg-background-tertiary/60"
    }`;

  return (
    <div
      role="tablist"
      aria-label="Sequences"
      data-sequence-tabs
      className="flex-1 min-w-0 flex items-center justify-center gap-1 overflow-x-auto px-3"
    >
      <button
        role="tab"
        aria-selected={active === null}
        className={tabClass(active === null)}
        onClick={() => openSequence(null)}
      >
        Master
      </button>
      {tabs.map((id) => (
        <div key={id} role="tab" aria-selected={active === id} className={tabClass(active === id)}>
          <button className="truncate" title={nameOf(id)} onClick={() => openSequence(id)}>
            {nameOf(id)}
          </button>
          <button
            aria-label={`Close ${nameOf(id)}`}
            title="Close"
            className="shrink-0 rounded opacity-60 hover:opacity-100"
            onClick={() => closeSequenceTab(id)}
          >
            <X size={12} />
          </button>
        </div>
      ))}
    </div>
  );
};
