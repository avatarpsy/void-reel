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

/**
 * HEAL A STALE ENGINE ENTRY. A plain retime (no ramp, no freeze frames) whose
 * clip fields agree with each other (duration × speed = the source span the
 * clip uses) is the truth the inspector and timeline show. If the engine
 * disagrees, it is a leftover: in one saved project the clip read 1× while
 * the engine kept 2×, so playback and export ran the scene double speed and
 * held its last frame (24 Dec 2026). Ramps and freezes are never touched.
 */
function reconcile(): void {
  const engine = getSpeedEngine();
  const fps = useProjectStore.getState().project.settings?.frameRate || 30;
  for (const t of useProjectStore.getState().project.timeline.tracks) for (const c of t.clips) {
    const data = engine.getClipSpeedData(c.id);
    if (!data) continue;
    if ((data.keyframes?.length ?? 0) > 0 || (data.freezeFrames?.length ?? 0) > 0) continue;
    const speed = Number(c.speed) || 1;
    const reversed = c.reversed === true;
    const span = (c.outPoint ?? 0) - (c.inPoint ?? 0);
    if (!(span > 0) || Math.abs(c.duration * speed - span) > 1.5 / fps) continue;
    if ((data.baseSpeed || 1) !== speed) engine.setClipSpeed(c.id, speed, span);
    if ((data.reverse === true) !== reversed) engine.setReverse(c.id, reversed, span);
  }
}

export function startSpeedSync(): void {
  if (started) return;
  started = true;
  let prev = snapshot();
  let prevTracks = useProjectStore.getState().project.timeline.tracks;
  let prevProjectId = useProjectStore.getState().project.id;
  let healTimer: ReturnType<typeof setTimeout> | null = null;
  // And once at start, for a project that was already open when this began.
  healTimer = setTimeout(reconcile, 3000);
  useProjectStore.subscribe((s) => {
    const tracks = s.project.timeline.tracks;
    if (tracks === prevTracks) return;
    prevTracks = tracks;
    // A project was opened: the saved speedState is restored right after
    // the tracks, so check the pair once that has settled.
    if (s.project.id !== prevProjectId) {
      prevProjectId = s.project.id;
      if (healTimer) clearTimeout(healTimer);
      healTimer = setTimeout(reconcile, 1500);
    }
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
