import { setHostMediaFetcher } from "@openreel/core";
import { useProjectStore } from "../stores/project-store";
import { loadMediaBlobForProject, saveMediaBlob } from "./media-storage";
import { fetchMediaBlob } from "./voidspace-loader";

/**
 * ONE QUEUE FOR EVERY MEDIA DOWNLOAD, NEAREST THE PLAYHEAD FIRST.
 *
 * Playback audio, the picture's decoders, background prefetch, filmstrips and
 * waveforms each used to fetch whole remote files on their own, all at once
 * and in no order. On a film whose media is remote (a fresh compile, or a
 * project inserted as a nested sequence) the scene under the playhead then
 * waited behind a dozen 26 MB downloads for thumbnails of scenes nobody was
 * looking at — live, a nested film played 25 s with no sound.
 *
 * Now every byte comes through here:
 *  • one download per media item, ever (shared by all callers);
 *  • at most MAX_ACTIVE downloads at once;
 *  • the next one to start is the request whose clip is NEAREST the playhead
 *    (re-ranked each time a slot frees, so a seek re-orders the queue);
 *  • thumbnail/waveform work is lowest priority and does not start at all
 *    while playing;
 *  • bytes already stored on this device (IndexedDB) are used first, and new
 *    downloads are stored there, as the flat timeline always did.
 */
export type FetchKind = "play" | "prefetch" | "thumb";

const MAX_ACTIVE = 2;

interface Request {
  id: string;
  url: string;
  projectId: string;
  /** Timeline second this media is needed at (undefined = "now"). */
  at?: number;
  kind: FetchKind;
  /** Carries the sound at `at` (narration, music, a video's own audio). */
  audible?: boolean;
  waiters: Array<(b: Blob | null) => void>;
}

let playhead = 0;
let playing = false;
let active = 0;
const queue = new Map<string, Request>();
const inFlight = new Map<string, Promise<Blob | null>>();
const done = new Map<string, Blob>();

/** Where the playhead is and whether it is moving. Cheap: call freely. */
export function setPlaybackHint(time: number, isPlaying: boolean): void {
  const wasPlaying = playing;
  playhead = time;
  playing = isPlaying;
  if (wasPlaying && !isPlaying) pump(); // thumbnails may run again
}

function priority(r: Request): number {
  const dist = r.at === undefined ? 0 : r.at + 0.001 < playhead ? (playhead - r.at) * 4 : r.at - playhead;
  // Sound under or just ahead of the playhead beats every picture: a late
  // frame is a held frame, late audio is silence.
  if (r.kind === "play" && r.audible && dist < 8) return -1000 + dist;
  if (r.kind === "play") return dist;
  if (r.kind === "prefetch") return dist + 0.5;
  return 1e6 + dist; // thumbnails last
}

function pickNext(limit: number): Request | null {
  let best: Request | null = null;
  let bestP = Infinity;
  for (const r of queue.values()) {
    if (r.kind === "thumb" && playing) continue;
    const p = priority(r);
    if (active >= limit && p >= 0) continue; // the spare slot is for urgent sound only
    if (p < bestP) { bestP = p; best = r; }
  }
  return best;
}

function pump(): void {
  // MAX_ACTIVE downloads, plus one spare slot that only urgent sound may take,
  // so the narration under the playhead never waits for two big videos.
  while (active < MAX_ACTIVE + 1) {
    const r = pickNext(MAX_ACTIVE);
    if (!r) return;
    queue.delete(r.id);
    active++;
    const job = (async () => {
      let blob: Blob | null = null;
      try {
        blob = r.projectId ? await loadMediaBlobForProject(r.projectId, r.id).catch(() => null) : null;
        if (!blob) {
          blob = await fetchMediaBlob(r.url, 30_000).catch(() => null);
          if (blob && r.projectId) {
            try { void saveMediaBlob(r.projectId, r.id, blob, {} as never); } catch { /* best-effort */ }
          }
        }
      } finally {
        active--;
      }
      if (blob) {
        done.set(r.id, blob);
        try { useProjectStore.getState().setMediaBlob(r.id, blob); } catch { /* store gone */ }
      }
      return blob;
    })();
    inFlight.set(r.id, job);
    void job.then((b) => {
      inFlight.delete(r.id);
      for (const w of r.waiters) w(b);
      pump();
    });
  }
}

/**
 * The bytes of a media item, downloaded in playhead order.
 * Resolves null when there is no source or the download failed (callers
 * retry later; a failure is not remembered here).
 */
export function fetchMediaBytes(
  item: { id: string; originalUrl?: string | null; blob?: Blob | null } | null | undefined,
  opts: { kind: FetchKind; at?: number; projectId?: string; audible?: boolean } = { kind: "play" },
): Promise<Blob | null> {
  if (!item) return Promise.resolve(null);
  if (item.blob instanceof Blob) return Promise.resolve(item.blob);
  const have = done.get(item.id);
  if (have) return Promise.resolve(have);
  const running = inFlight.get(item.id);
  if (running) return running;
  if (!item.originalUrl) return Promise.resolve(null);

  return new Promise((resolve) => {
    const existing = queue.get(item.id);
    if (existing) {
      // Upgrade: the most urgent caller decides where it sits.
      const rank = { play: 0, prefetch: 1, thumb: 2 } as const;
      if (rank[opts.kind] < rank[existing.kind]) existing.kind = opts.kind;
      if (opts.at !== undefined && (existing.at === undefined || Math.abs(opts.at - playhead) < Math.abs(existing.at - playhead))) existing.at = opts.at;
      if (opts.audible) existing.audible = true;
      existing.waiters.push(resolve);
    } else {
      queue.set(item.id, {
        id: item.id,
        url: item.originalUrl!,
        projectId: opts.projectId ?? useProjectStore.getState().project.id ?? "",
        at: opts.at,
        kind: opts.kind,
        audible: opts.audible,
        waiters: [resolve],
      });
    }
    pump();
  });
}

/** For tests and diagnostics. */
export function _schedulerState() {
  return { active, queued: [...queue.values()].map((r) => ({ id: r.id, kind: r.kind, at: r.at, p: priority(r) })), playhead, playing };
}

export function _resetScheduler(): void {
  queue.clear(); inFlight.clear(); done.clear(); active = 0; playhead = 0; playing = false;
}

// Core's own loaders (the audio graph, the frame engine) download through here too.
setHostMediaFetcher((item, hint) => fetchMediaBytes(item, { kind: "play", audible: hint.audible }));
