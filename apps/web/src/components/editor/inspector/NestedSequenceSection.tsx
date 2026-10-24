import React, { useEffect, useState } from "react";
import { compoundIdOfClip } from "@openreel/core";
import { useProjectStore } from "../../../stores/project-store";

interface NestedSequenceSectionProps {
  clipId: string;
}

/** The selected nest's clip, wherever the open timeline holds it. */
function useInstance(clipId: string) {
  return useProjectStore((s) => {
    for (const t of s.project.timeline.tracks) {
      const c = t.clips.find((x) => x.id === clipId);
      if (c) return c;
    }
    return undefined;
  });
}

/**
 * A nested sequence's name and length — nothing else (Premiere keeps this
 * minimal too). Editing the inside happens in the timeline: Open in Timeline,
 * double-click, or right-click.
 */
export const NestedSequenceSection: React.FC<NestedSequenceSectionProps> = ({ clipId }) => {
  const clip = useInstance(clipId);
  const compoundId = clip ? compoundIdOfClip(clip) : null;
  const compound = useProjectStore((s) =>
    compoundId ? s.project.compoundClips?.find((c) => c.id === compoundId) : undefined);
  const openSequence = useProjectStore((s) => s.openSequence);
  const renameSequence = useProjectStore((s) => s.renameSequence);
  const [name, setName] = useState(compound?.name ?? "");
  useEffect(() => setName(compound?.name ?? ""), [compound?.name]);

  if (!clip || !compound) return null;
  const commit = () => {
    if (name.trim() && name.trim() !== compound.name) renameSequence(compound.id, name);
    else setName(compound.name);
  };

  return (
    <div className="space-y-2" data-nested-sequence={compound.id}>
      <label className="block text-[10px] text-text-muted">Name</label>
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") { setName(compound.name); (e.target as HTMLInputElement).blur(); }
        }}
        aria-label="Sequence name"
        className="w-full px-2 py-1 text-xs bg-background-tertiary border border-border rounded text-text-primary focus:outline-none focus:border-primary"
      />
      <div className="flex items-center justify-between text-[11px] text-text-secondary">
        <span>Sequence length</span>
        <span className="font-mono">{compound.content.duration.toFixed(2)}s</span>
      </div>
      <button
        type="button"
        onClick={() => openSequence(compound.id)}
        className="w-full py-1.5 text-xs rounded bg-background-tertiary border border-border text-text-primary hover:border-primary"
      >
        Open in Timeline
      </button>
    </div>
  );
};
