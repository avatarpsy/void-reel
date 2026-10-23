import { expandCompoundPictures, flattenCompoundAudio, rewriteToProxy, type Project } from "@openreel/core";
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
const CONCURRENCY = 3;

const inFlight = new Set<string>();
const failed = new Map<string, number>();
const RETRY_MS = 30_000;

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

export async function prefetchNestedMedia(playhead: number): Promise<number> {
  const store = useProjectStore.getState();
  const project = store.project;
  const byId = new Map(project.mediaLibrary.items.map((m) => [m.id, m] as const));
  const now = Date.now();
  const todo = nestedMediaNear(project, playhead)
    .map((id) => byId.get(id))
    .filter((m): m is NonNullable<typeof m> =>
      !!m && !(m.blob instanceof Blob) && !!m.originalUrl && !inFlight.has(m.id)
      && (now - (failed.get(m.id) ?? 0)) > RETRY_MS)
    .slice(0, MAX_PER_RUN);
  let done = 0;
  const queue = [...todo];
  const worker = async () => {
    while (queue.length) {
      const m = queue.shift()!;
      inFlight.add(m.id);
      try {
        const res = await fetch(rewriteToProxy(m.originalUrl!), { mode: "cors" });
        if (!res.ok) throw new Error(String(res.status));
        const blob = await res.blob();
        if (blob.size > 0) { useProjectStore.getState().setMediaBlob(m.id, blob); done++; }
      } catch {
        failed.set(m.id, Date.now());
      } finally {
        inFlight.delete(m.id);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  return done;
}
