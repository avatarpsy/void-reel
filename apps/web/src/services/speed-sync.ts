/**
 * KEEP THE PLAYBACK SPEED IN STEP WITH THE CLIP.
 *
 * A clip's retime lives twice: on the clip (`speed`, `reversed`, and the
 * shortened `duration` the timeline draws) and in the core SpeedEngine that
 * the preview and export read. The inspector writes both. Undo and redo only
 * restore the clip, so after Ctrl+Z on a 2× change the timeline showed 1×
 * while the preview still played 2× (24 Dec 2026).
 *
 * This watches each clip's `speed` / `reversed` and, when either CHANGES on
 * the clip, sets the engine to match. Only changes: a speed ramp lives in the
 * engine alone with no clip field, and comparing absolute values would wipe it.
 */
import { getSpeedEngine } from "@openreel/core";
import { useProjectStore } from "../stores/project-store";

let started = false;

type Seen = Map<string, { speed: number; reversed: boolean }>;

function snapshot(): Seen {
  const out: Seen = new Map();
  for (const t of useProjectStore.getState().project.timeline.tracks)
    for (const c of t.clips) out.set(c.id, { speed: Number(c.speed) || 1, reversed: c.reversed === true });
  return out;
}

export function startSpeedSync(): void {
  if (started) return;
  started = true;
  let prev = snapshot();
  let prevTracks = useProjectStore.getState().project.timeline.tracks;
  useProjectStore.subscribe((s) => {
    const tracks = s.project.timeline.tracks;
    if (tracks === prevTracks) return;
    prevTracks = tracks;
    const next = snapshot();
    const engine = getSpeedEngine();
    for (const t of tracks) for (const c of t.clips) {
      const was = prev.get(c.id);
      const now = next.get(c.id)!;
      if (!was || (was.speed === now.speed && was.reversed === now.reversed)) continue;
      const span = (c.outPoint ?? 0) - (c.inPoint ?? 0) > 0 ? c.outPoint - c.inPoint : c.duration * now.speed;
      if ((engine.getClipSpeed(c.id) || 1) !== now.speed) engine.setClipSpeed(c.id, now.speed, span);
      if (engine.isReverse(c.id) !== now.reversed) engine.setReverse(c.id, now.reversed, span);
    }
    prev = next;
  });
}
