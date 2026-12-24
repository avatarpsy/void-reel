/**
 * Runs the scene-slot repair (scene-slot-heal.ts) whenever a project's video
 * lengths become known: after any load path (saved blob, local recovery, a
 * rebuild merge) and when a media item's measured length arrives later.
 * Waits while playing so the audio graph is never rebuilt mid-play.
 */
import { useProjectStore } from "../stores/project-store";
import { useTimelineStore } from "../stores/timeline-store";

let started = false;

export function startSceneSlotHealer(): void {
  if (started) return;
  started = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, 800);
  };
  const run = () => {
    timer = null;
    if (useTimelineStore.getState().playbackState === "playing") return schedule();
    try {
      useProjectStore.getState().healSceneSlots();
    } catch (e) {
      console.warn("[editor] scene slot repair skipped:", e);
    }
  };
  // Key = project id + every video's measured length + clip layout. Cheap to
  // build; changes exactly when a repair could newly apply.
  useProjectStore.subscribe(
    (s) => {
      const p = s.project;
      let key = p.id;
      for (const m of p.mediaLibrary.items) if (m.type === "video") key += `|${m.id}:${m.metadata?.duration ?? 0}`;
      for (const t of p.timeline.tracks) key += `#${t.clips.length}`;
      return key;
    },
    schedule,
  );
  schedule();
}
