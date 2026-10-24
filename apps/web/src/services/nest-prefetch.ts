import { expandCompoundPictures, flattenCompoundAudio, type Project } from "@openreel/core";
import { useProjectStore } from "../stores/project-store";

/**
 * BACKGROUND DOWNLOAD OF WHAT IS INSIDE NESTED SEQUENCES, NEAREST FIRST.
 *
 * A compiled film, or another project inserted as a sequence, arrives with
 * remote media only (URLs, no bytes). Flat clips get their bytes as they come
 * on screen; a nest's inner media had nothing fetching it ahead of time, so
 * playback reached a scene and stalled on downloads. This fetches the media
 * of the nested clips around the playhead — closest first, a few at a time,
 * within a bounded window — and hands the bytes to the library, where the
 * preview, the audio and the filmstrips all pick them up.
 */
const WINDOW_BEHIND = 5;
const WINDOW_AHEAD = 90;
const MAX_PER_RUN = 8;


/** Media ids used by nested clips near `playhead`, nearest first. Pure. */
export function nestedMediaNear(project: Project, playhead: number): string[] {
  if (!project.compoundClips?.length) return [];
  const clips = [
    ...expandCompoundPictures(project).flatMap((t) => t.clips),
    ...flattenCompoundAudio(project).tracks.flatMap((t) => t.clips),
  ].filter((c) => c.id.includes("::"));
  const from = playhead - WINDOW_BEHIND;
  const to = playhead + WINDOW_AHEAD;
  const dist = new Map<string, number>();
  for (const c of clips) {
    const s = c.startTime, e = c.startTime + c.duration;
    if (e < from || s > to) continue;
    const d = playhead >= s && playhead < e ? 0 : Math.min(Math.abs(s - playhead), Math.abs(e - playhead));
    const prev = dist.get(c.mediaId);
    if (prev === undefined || d < prev) dist.set(c.mediaId, d);
  }
  return [...dist.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id);
}

/**
 * Warm the opening bytes of the pictures about to play (the container header
 * and the range around each clip's in-point), at "prefetch" priority so it
 * never jumps ahead of what is playing. Sound is kept ahead by Preview's
 * segment decoder; whole files are never fetched here.
 */
export async function prefetchNestedMedia(playhead: number): Promise<number> {
  const project = useProjectStore.getState().project;
  const byId = new Map(project.mediaLibrary.items.map((m) => [m.id, m] as const));
  const ids = nestedMediaNear(project, playhead)
    .filter((id) => { const m = byId.get(id); return !!m && m.type === "video" && !(m.blob instanceof Blob) && !!m.originalUrl; })
    .slice(0, MAX_PER_RUN);
  const at = nestedClipTimes(project);
  const { mediaSize, readBlock, BLOCK } = await import("./media-ranges");
  const results = await Promise.all(ids.map(async (id) => {
    const m = byId.get(id)!;
    const hint = { kind: "prefetch" as const, at: at.get(id)?.time ?? playhead };
    const size = await mediaSize(m.originalUrl!, hint);
    if (!size) return false;
    const dur = m.metadata?.duration || 0;
    const inPoint = at.get(id)?.inPoint ?? 0;
    const b = dur > 0 ? Math.floor(((inPoint / dur) * size) / BLOCK) : 0;
    await readBlock(m.originalUrl!, Math.max(0, b), hint);
    return true;
  }));
  return results.filter(Boolean).length;
}

/** First time (and in-point) each nested media item is needed on the master clock. */
function nestedClipTimes(project: Project): Map<string, { time: number; inPoint: number }> {
  const out = new Map<string, { time: number; inPoint: number }>();
  for (const c of [
    ...expandCompoundPictures(project).flatMap((t) => t.clips),
    ...flattenCompoundAudio(project).tracks.flatMap((t) => t.clips),
  ]) {
    if (!c.id.includes("::")) continue;
    const prev = out.get(c.mediaId);
    if (prev === undefined || c.startTime < prev.time) out.set(c.mediaId, { time: c.startTime, inPoint: c.inPoint || 0 });
  }
  return out;
}
