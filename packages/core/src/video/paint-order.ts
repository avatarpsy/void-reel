import type { Clip } from "../types/timeline";

type PaintTrack = { readonly type: string; readonly hidden?: boolean; readonly clips: ReadonlyArray<Pick<Clip, "startTime" | "duration"> & Partial<Pick<Clip, "effects">>> };

const inFront = (track: PaintTrack, time: number) =>
  track.clips.some((c) => time >= c.startTime && time < c.startTime + c.duration &&
    c.effects?.some((e) => e.type === "cutout" && e.enabled !== false && e.params.inFront === true));

/**
 * The tracks to paint at a moment, bottom first; the export and the preview
 * both ask here. The first track of the list is on top. Titles and graphics lie
 * over the footage wherever their track is in the list, because captions tracks
 * get appended at its end. Only a subject cut out to stand in front of them
 * takes its own place among them.
 */
export function paintOrder<T extends PaintTrack>(tracks: readonly T[], time: number): T[] {
  const over = (t: T) => (t.type === "text" || t.type === "graphics" || inFront(t, time) ? 1 : 0);
  return tracks
    .map((track, index) => ({ track, index, over: over(track) }))
    .filter(({ track }) => track.type !== "audio" && !track.hidden)
    .sort((a, b) => a.over - b.over || b.index - a.index)
    .map(({ track }) => track);
}
