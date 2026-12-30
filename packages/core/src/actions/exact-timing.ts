import type { Project } from "../types/project";
import type { Clip, Track } from "../types/timeline";
import { getSpeedEngine } from "../video/speed-engine";
import type { ClipSpeedData } from "../video/speed-engine";

/**
 * WHAT A CUT CAME TO, SO UNDO AND REDO PUT IT BACK INSTEAD OF WORKING IT OUT.
 *
 * A trim or split is stored as "cut here", and a retimed clip's length is
 * worked out from its speed. Redoing one from a project saved by an older
 * build, which worked it out differently, moved the end of a real saved clip
 * by a tenth of a second. The times are kept beside the action instead.
 *
 * Times only: a colour or a level set later, outside the history, must not be
 * taken back by undoing a trim.
 */
export interface ExactTiming {
  clipId: string;
  startTime: number;
  duration: number;
  inPoint: number;
  outPoint: number;
  speed: ClipSpeedData | null;
}

export const isCut = (type: string): boolean => type === "clip/trim" || type === "clip/split";

export function exactTiming(project: Project, clipIds: unknown[]): ExactTiming[] {
  const speed = getSpeedEngine();
  return project.timeline.tracks
    .flatMap((t) => t.clips)
    .filter((c) => clipIds.includes(c.id))
    .map((c) => ({
      clipId: c.id,
      startTime: c.startTime,
      duration: c.duration,
      inPoint: c.inPoint,
      outPoint: c.outPoint,
      speed: structuredClone(speed.getClipSpeedData(c.id) ?? null),
    }));
}

export function installExactTiming(project: Project, exact: ExactTiming[]): void {
  const byId = new Map(exact.map((e) => [e.clipId, e]));
  const speed = getSpeedEngine();
  const timeline = project.timeline as { tracks: Track[] };
  timeline.tracks = timeline.tracks.map((t) =>
    t.clips.some((c) => byId.has(c.id))
      ? {
          ...t,
          clips: t.clips.map((c): Clip => {
            const e = byId.get(c.id);
            if (!e) return c;
            speed.setClipSpeedData(c.id, e.speed);
            return { ...c, startTime: e.startTime, duration: e.duration, inPoint: e.inPoint, outPoint: e.outPoint };
          }),
        }
      : t,
  );
}
