import { setHostMediaFetcher, setHostMediaSource } from "@openreel/core";

/**
 * ONE QUEUE FOR EVERY MEDIA READ, NEAREST THE PLAYHEAD FIRST.
 *
 * Playback audio, the picture's decoders, background prefetch, filmstrips and
 * waveforms each used to fetch whole remote files on their own, all at once
 * and in no order — live, a nested film played 25 s with no sound while the
 * scene under the playhead waited behind downloads nobody was looking at.
 *
 * Now every network read is a JOB here, and jobs are byte RANGES of a file
 * (media-ranges.ts), not whole files, so:
 *  • the next job to start is the one needed NEAREST the playhead (re-ranked
 *    each time a slot frees, so a seek re-orders the queue at once);
 *  • sound near the playhead beats every picture, and may take a spare slot;
 *  • thumbnail/waveform work is lowest priority and does not start at all
 *    while playing — and because it is cut into small ranges too, a running
 *    one never holds a slot for more than a moment;
 *  • each job runs once, however many callers ask for it.
 */
export type FetchKind = "play" | "prefetch" | "thumb";

export interface JobHint {
  kind: FetchKind;
  /** Timeline second the bytes are needed at (undefined = "now"). */
  at?: number;
  /** Carries the sound at `at` (narration, music, a video's own audio). */
  audible?: boolean;
}

const MAX_ACTIVE = 3;

interface Job extends JobHint {
  key: string;
  run: () => Promise<unknown>;
  waiters: Array<(v: unknown) => void>;
}

let playhead = 0;
let playing = false;
let active = 0;
/** Running jobs by kind: background work yields bandwidth to the playhead. */
const activeKinds = { play: 0, prefetch: 0, thumb: 0 };
let urgentWaits = 0;
const queue = new Map<string, Job>();
const inFlight = new Map<string, Promise<unknown>>();

/** Where the playhead is and whether it is moving. Cheap: call freely. */
export function setPlaybackHint(time: number, isPlaying: boolean): void {
  const wasPlaying = playing;
  playhead = time;
  playing = isPlaying;
  if (wasPlaying !== isPlaying || queue.size) pump();
}

export function getPlaybackHint(): { time: number; playing: boolean } {
  return { time: playhead, playing };
}

function priority(r: JobHint): number {
  const dist = r.at === undefined ? 0 : r.at + 0.001 < playhead ? (playhead - r.at) * 4 : r.at - playhead;
  // A late frame is a held frame; late audio is silence.
  if (r.kind === "play" && r.audible && dist < 8) return -1000 + dist;
  if (r.kind === "play") return dist;
  if (r.kind === "prefetch") return dist + (r.audible ? 0 : 0.5);
  return 1e6 + dist; // thumbnails last
}

function pickNext(limit: number): Job | null {
  let best: Job | null = null;
  let bestP = Infinity;
  // Bandwidth is shared: every background read running beside a playhead
  // read slows it down. While anything the playhead needs is waiting or
  // running, thumbnails do not start and prefetch runs one at a time.
  let urgent = activeKinds.play > 0 || urgentWaits > 0;
  if (!urgent) for (const r of queue.values()) if (r.kind === "play") { urgent = true; break; }
  for (const r of queue.values()) {
    if (r.kind === "thumb" && (playing || urgent || activeKinds.thumb > 0)) continue;
    if (r.kind === "prefetch" && urgent && activeKinds.prefetch > 0) continue;
    const p = priority(r);
    if (active >= limit && p >= 0) continue; // the spare slot is for urgent sound only
    if (p < bestP) { bestP = p; best = r; }
  }
  return best;
}

function pump(): void {
  while (active < MAX_ACTIVE + 1) {
    const r = pickNext(MAX_ACTIVE);
    if (!r) return;
    queue.delete(r.key);
    active++;
    const kind = r.kind;
    activeKinds[kind]++;
    const job = (async () => {
      try { return await r.run(); } catch { return null; } finally { active--; activeKinds[kind]--; }
    })();
    inFlight.set(r.key, job);
    void job.then((v) => {
      inFlight.delete(r.key);
      for (const w of r.waiters) w(v);
      pump();
    });
  }
}

/**
 * Run `run` once for `key`, when its turn comes. Callers asking for the same
 * key share the one run; the most urgent caller decides where it queues.
 * Resolves null if the job threw.
 */
export function scheduleJob<T>(key: string, hint: JobHint, run: () => Promise<T>): Promise<T | null> {
  const running = inFlight.get(key);
  if (running) {
    // The playhead now waits on a read that started as background work:
    // count it as urgent until it lands, so nothing else crowds the network.
    if (hint.kind === "play") {
      urgentWaits++;
      void running.finally(() => { urgentWaits--; pump(); });
    }
    return running as Promise<T | null>;
  }
  return new Promise((resolve) => {
    const existing = queue.get(key);
    if (existing) {
      const rank = { play: 0, prefetch: 1, thumb: 2 } as const;
      if (rank[hint.kind] < rank[existing.kind]) existing.kind = hint.kind;
      if (hint.audible) existing.audible = true;
      if (hint.at !== undefined && (existing.at === undefined || Math.abs(hint.at - playhead) < Math.abs(existing.at - playhead))) existing.at = hint.at;
      existing.waiters.push(resolve as (v: unknown) => void);
    } else {
      queue.set(key, { key, ...hint, run, waiters: [resolve as (v: unknown) => void] });
    }
    pump();
  });
}

/**
 * Hold background work back while the playhead waits on a read that does NOT
 * go through this queue: the <video> element streaming the frame under a
 * paused playhead. Counted exactly like a playhead read that is already in
 * flight (thumbnails wait, prefetch runs one at a time), so the first frame
 * of a project is not fighting filmstrips and waveforms for the line.
 */
export function holdForPlayhead<T>(p: Promise<T>): Promise<T> {
  urgentWaits++;
  return p.finally(() => {
    urgentWaits--;
    pump();
  });
}

/**
 * The whole bytes of a media item (thumbnails, waveforms, images, export) —
 * read through the same ranges playback uses, so nothing is downloaded twice
 * and a long download never blocks the playhead.
 */
export async function fetchMediaBytes(
  item: { id: string; originalUrl?: string | null; blob?: Blob | null; type?: string } | null | undefined,
  opts: JobHint & { projectId?: string } = { kind: "play" },
): Promise<Blob | null> {
  if (!item) return null;
  if (item.blob instanceof Blob) return item.blob;
  const { readWholeMedia } = await import("./media-ranges");
  return readWholeMedia(item, opts);
}

/** For tests and diagnostics. */
export function _schedulerState() {
  return { active, queued: [...queue.values()].map((r) => ({ key: r.key, kind: r.kind, at: r.at, audible: r.audible, p: priority(r) })), playhead, playing };
}

export function _resetScheduler(): void {
  queue.clear(); inFlight.clear(); active = 0; activeKinds.play = activeKinds.prefetch = activeKinds.thumb = 0; urgentWaits = 0; playhead = 0; playing = false;
}

// Core's own loaders (the frame engine, the audio graph) read through here too.
setHostMediaFetcher((item, hint) => fetchMediaBytes(item, { kind: "play", audible: hint.audible }));
setHostMediaSource((item, hint) => {
  if (!item.originalUrl || item.blob instanceof Blob) return null;
  // Lazy: media-ranges pulls in mediabunny.
  return import("./media-ranges").then((m) => m.streamSourceFor(item, () => ({ kind: "play", at: hint.at ?? getPlaybackHint().time, audible: hint.audible })));
});
