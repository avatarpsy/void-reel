import React, { useEffect, useState } from "react";
import { isVideoFileUrl } from "../../services/media-thumbs";
import { Layers, Plus, Loader2, Film } from "lucide-react";
import { toast } from "../../stores/notification-store";
import { useTimelineStore } from "../../stores/timeline-store";
import {
  PROJECT_DRAG_TYPE,
  insertProjectSequence,
  listOtherProjects,
  type ProjectChoice,
} from "../../services/project-sequence";

/**
 * Your other video projects, to use as nested sequences — Premiere's way of
 * dragging one sequence into another. Drag a project onto the timeline, or
 * press + to put it at the playhead. It comes in as ONE sequence clip named
 * after the project (a copy: the source project is never changed).
 */
export const ProjectsTab: React.FC = () => {
  const [items, setItems] = useState<ProjectChoice[] | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    listOtherProjects()
      .then((list) => { if (live) setItems(list); })
      .catch((e) => { if (live) setError(String((e as Error)?.message ?? e)); });
    return () => { live = false; };
  }, []);

  const insert = async (p: ProjectChoice) => {
    setBusy(p.id);
    try {
      const r = await insertProjectSequence(p.id, {
        startTime: useTimelineStore.getState().playheadPosition,
        name: p.name,
      });
      if (r.ok) toast.success("Added as a nested sequence", r.name);
      else toast.error("Couldn't add the project", r.error);
    } finally {
      setBusy(null);
    }
  };

  if (error) return <p className="px-5 text-xs text-text-muted">Couldn't load your projects. {error}</p>;
  if (items === null) {
    return <p className="px-5 text-xs text-text-muted">Sign in to use your other projects here.</p>;
  }
  if (!items) {
    return (
      <div className="px-5 flex items-center gap-2 text-xs text-text-muted">
        <Loader2 size={14} className="animate-spin" /> Loading your projects…
      </div>
    );
  }
  if (!items.length) {
    return <p className="px-5 text-xs text-text-muted">No other video projects yet.</p>;
  }

  return (
    <div className="px-5 pb-5 overflow-y-auto" data-projects-tab>
      <p className="text-[11px] text-text-muted mb-3">
        Drag a project onto the timeline, or press + to add it at the playhead. It comes in as one nested sequence.
      </p>
      <ul className="space-y-1.5">
        {items.map((p) => (
          <li
            key={p.id}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData("application/json", JSON.stringify({ type: PROJECT_DRAG_TYPE, sceneListId: p.id, name: p.name }));
              e.dataTransfer.effectAllowed = "copy";
            }}
            className="group flex items-center gap-2.5 p-1.5 rounded-lg border border-transparent hover:border-border hover:bg-background-tertiary cursor-grab"
            title={`${p.name}\nDrag onto the timeline`}
          >
            <div className="w-14 h-8 rounded bg-background-tertiary overflow-hidden shrink-0 flex items-center justify-center">
              {p.thumbnailUrl && !isVideoFileUrl(p.thumbnailUrl)
                ? <img src={p.thumbnailUrl} alt="" className="w-full h-full object-cover" draggable={false} />
                : <Film size={14} className="text-text-muted" />}
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-xs text-text-primary truncate flex items-center gap-1">
                <Layers size={10} className="shrink-0 opacity-70" />
                <span className="truncate">{p.name}</span>
              </div>
              {p.updatedAt > 0 && (
                <div className="text-[10px] text-text-muted">{new Date(p.updatedAt).toLocaleDateString()}</div>
              )}
            </div>
            <button
              onClick={() => void insert(p)}
              disabled={busy !== null}
              aria-label={`Add ${p.name} as a nested sequence`}
              title="Add at the playhead as a nested sequence"
              className="shrink-0 p-1 rounded text-text-muted hover:text-text-primary hover:bg-background-elevated disabled:opacity-40"
            >
              {busy === p.id ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
};
