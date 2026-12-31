/**
 * Where a picture has to go to be seen. A higher row covers a lower one, and an
 * image added over a video used to land on a new row under it.
 */
import { paintOrder, type Track } from "@openreel/core";
import { useProjectStore } from "../stores/project-store";
import { allGraphicClips } from "./clip-engine-state";

const tracks = () => useProjectStore.getState().project.timeline.tracks;
const isPicture = (t: Track) => t.type === "video" || t.type === "image";
const plays = (t: Track, from: number, to: number) =>
  t.clips.some((c) => c.startTime < to - 1e-3 && c.startTime + c.duration > from + 1e-3);

/** The rows a picture may use at that time and be on top, and the row it has to be above. */
export function rowsSeenAt(type: Track["type"], from: number, to: number): { free: Track[]; above?: number } {
  const top = tracks().findIndex((t) => isPicture(t) && !t.hidden && plays(t, from, to));
  const free = tracks().filter((t, i) =>
    t.type === type && !t.locked && !t.hidden && !plays(t, from, to) && (top < 0 || i < top));
  return { free, above: top < 0 ? undefined : top };
}

/** A video or image track on which a clip at that time covers what plays there. */
export async function trackSeenAt(type: "video" | "image", from: number, to: number): Promise<string | null> {
  const { free, above } = rowsSeenAt(type, from, to);
  if (free.length) return free[0].id;
  const had = new Set(tracks().map((t) => t.id));
  const made = await useProjectStore.getState().addTrack(type, above);
  return made.success ? tracks().find((t) => !had.has(t.id))?.id ?? null : null;
}

export interface Cover { clipId: string; trackId: string; trackName: string; from: number; to: number }

/** What lies over a clip, title or graphic at any moment it is on. */
export function coverOf(clipId: string): Cover[] {
  const overlays = [...useProjectStore.getState().getAllTextClips(), ...allGraphicClips()] as Array<{ id: string; trackId: string; startTime: number; duration: number }>;
  const rows = tracks().map((t) => (isPicture(t) ? t.clips : overlays.filter((c) => c.trackId === t.id)));
  const row = rows.findIndex((r) => r.some((c) => c.id === clipId));
  if (row < 0) return [];
  const own = rows[row].find((c) => c.id === clipId)!;
  // What is painted later covers it. Words over a picture are meant to be there and do not count.
  const painted = paintOrder(tracks(), own.startTime).map((s) => s.track.id);
  const at = painted.lastIndexOf(tracks()[row].id);
  return tracks().flatMap((t, i) => (painted.lastIndexOf(t.id) > at && !(t.type === "text" && isPicture(tracks()[row])) ? rows[i] : [])
    .map((c) => ({ clipId: c.id, trackId: t.id, trackName: t.name, from: Math.max(c.startTime, own.startTime), to: Math.min(c.startTime + c.duration, own.startTime + own.duration) }))
    .filter((c) => c.to - c.from > 1e-3));
}
