/**
 * THE BEAT GRID, and what is cut to it. The panels and the agent's `beat-sync`
 * surface both work through here. The grid is `timeline.beatMarkers`, in
 * timeline seconds: drawn on the ruler, saved, undoable.
 */
import { MIN_BEAT_CONFIDENCE, detectBeats, getSpeedEngine, type Clip, type TimelineBeatMarker, type Track } from "@openreel/core";
import { areButted, canRoll, clampRollDelta, sourceDurationOf } from "../components/editor/timeline/fine-edit";
import { useEngineStore } from "../stores/engine-store";
import { asOneStep, useProjectStore } from "../stores/project-store";
import { hearClips } from "./timeline-sound";

const st = () => useProjectStore.getState();
const r3 = (n: number) => Math.round(n * 1000) / 1000;
export const beatGrid = (): TimelineBeatMarker[] => st().project.timeline.beatMarkers ?? [];

/** Listen to a clip and put its beats on the timeline. */
/** Seconds of the song listened to on each side of a trimmed clip. */
const AROUND_SEC = 150;

/** The clip with the song around it, placed so that nothing moves in time. */
function withSongAround(clip: Clip): Clip {
  const speed = getSpeedEngine().getClipSpeedData(clip.id);
  const file = st().getMediaItem(clip.mediaId)?.metadata.duration ?? 0;
  if (speed || clip.reversed || (clip.speed ?? 1) !== 1 || file < clip.outPoint) return clip;
  const inPoint = Math.max(0, clip.inPoint - AROUND_SEC);
  const outPoint = Math.min(file, clip.outPoint + AROUND_SEC);
  return { ...clip, startTime: clip.startTime - (clip.inPoint - inPoint), inPoint, outPoint, duration: outPoint - inPoint };
}

export async function analyzeBeats(clipId: string): Promise<{ bpm: number; confidence: number }> {
  const clip = st().getClip(clipId);
  if (!clip) throw new Error(`no clip "${clipId}"`);
  // A few bars can be counted in two ways, a longer stretch seldom.
  const song = withSongAround(clip);
  const { project } = st();
  const alone = { ...st().getTrack(clip.trackId)!, clips: [{ ...song, startTime: 0 }] };
  const { samples, sampleRate } = await hearClips({ ...project, timeline: { ...project.timeline, tracks: [alone] } }, [clipId], 0, song.duration);
  const { bpm, confidence, beats: all, downbeats } = detectBeats([samples], sampleRate);
  const beats = all
    .map((b) => ({ ...b, bar: downbeats.includes(b.time), time: song.startTime + b.time }))
    .filter((b) => b.time >= clip.startTime && b.time < clip.startTime + clip.duration);
  if (confidence < MIN_BEAT_CONFIDENCE) {
    throw new Error(`no steady beat found (confidence ${confidence.toFixed(2)}, ${MIN_BEAT_CONFIDENCE} is needed). This sound has no clear pulse to cut to`);
  }
  st().setBeatGrid(
    beats.map((b, index) => ({ time: r3(b.time), strength: b.strength, index, isDownbeat: b.bar })),
    { bpm: Math.round(bpm * 10) / 10, confidence, sourceClipId: clipId, analyzedAt: Date.now() },
  );
  return { bpm, confidence };
}

/** An even grid from the start of a clip to its end. */
export function setEvenBeats(clipId: string, bpm: number): void {
  const clip = st().getClip(clipId);
  if (!clip) return;
  const step = 60 / bpm;
  const beats = Array.from({ length: Math.floor(clip.duration / step + 1e-6) + 1 }, (_, index) => ({
    time: r3(clip.startTime + index * step), strength: 1, index, isDownbeat: index % 4 === 0,
  }));
  st().setBeatGrid(beats, { bpm, confidence: 1, sourceClipId: clipId, analyzedAt: Date.now() });
}

/** Split a clip on every `every`th beat, counted from a bar line. Returns the number of cuts. */
export async function cutOnBeats(clipId: string, every: number): Promise<number> {
  const clip = st().getClip(clipId);
  if (!clip) return 0;
  const inside = beatGrid().filter((b) => b.time > clip.startTime + 0.1 && b.time < clip.startTime + clip.duration - 0.1);
  const first = (inside.find((b) => b.isDownbeat) ?? inside[0])?.index ?? 0;
  const cuts = inside.filter((b) => (b.index - first) % every === 0).map((b) => b.time);
  let done = 0;
  await asOneStep(st().actionHistory, "Cut on beats", async () => {
    // From the end: the clip keeps its id left of each cut.
    for (const time of cuts.reverse()) if ((await st().splitClip(clipId, time)).success) done++;
  });
  return done;
}

/** Nearest beat to `t`, or null when none is close enough to be meant. */
export function nearestBeat(
  beats: ReadonlyArray<TimelineBeatMarker>,
  t: number,
  opts: { maxShiftSec: number; downbeatsOnly: boolean },
): TimelineBeatMarker | null {
  let best: TimelineBeatMarker | null = null;
  for (const b of beats) {
    if (opts.downbeatsOnly && !b.isDownbeat) continue;
    if (!best || Math.abs(b.time - t) < Math.abs(best.time - t)) best = b;
  }
  return best && Math.abs(best.time - t) <= opts.maxShiftSec ? best : null;
}

/** Source in and out so that a clip lasts `duration`, or null without the footage. */
function windowFor(clip: Clip, duration: number): { inPoint: number; outPoint: number } | null {
  const length = sourceDurationOf(st().getMediaItem(clip.mediaId));
  const span = clip.outPoint - clip.inPoint;
  const speed = getSpeedEngine();
  const data = speed.getClipSpeedData(clip.id);
  if (!data) return clip.inPoint + duration <= length + 1e-3 ? { inPoint: clip.inPoint, outPoint: clip.inPoint + duration } : null;
  if (data.freezeFrames.length) return null;
  if (duration <= clip.duration) {
    const at = speed.getSourceTimeAtPlaybackTime(clip.id, duration);
    return data.reverse ? { inPoint: clip.inPoint + at, outPoint: clip.outPoint } : { inPoint: clip.inPoint, outPoint: clip.inPoint + at };
  }
  if (data.keyframes.length) return null;
  const longer = span * (duration / clip.duration);
  if (data.reverse) return clip.outPoint - longer >= 0 ? { inPoint: clip.outPoint - longer, outPoint: clip.outPoint } : null;
  return clip.inPoint + longer <= length + 1e-3 ? { inPoint: clip.inPoint, outPoint: clip.inPoint + longer } : null;
}

export interface SnapOptions { toleranceSec: number; maxShiftSec: number; downbeatsOnly: boolean }

/**
 * Move the picture cuts onto beats. A cut between two shots is rolled, so the
 * film gets no gap, no overlap, and everything else stays where it is. A shot
 * that stands alone is moved. `skipped` says which cuts could not go.
 */
export async function snapCuts(opts: SnapOptions): Promise<{ moved: number; largest: number; skipped: string[] }> {
  const beats = beatGrid();
  const skipped: string[] = [];
  let moved = 0;
  let largest = 0;
  await asOneStep(st().actionHistory, "Snap cuts to beats", async () => {
    for (const { id } of st().project.timeline.tracks.filter((t) => t.type === "video" || t.type === "image")) {
      const clipsNow = () => [...st().project.timeline.tracks.find((t) => t.id === id)!.clips].sort((a, b) => a.startTime - b.startTime);
      for (let i = 0; i < clipsNow().length; i++) {
        const clips = clipsNow();
        const clip = clips[i];
        // The film starts where it starts.
        if (clip.startTime <= 0.001) continue;
        const beat = nearestBeat(beats, clip.startTime, opts);
        const delta = beat ? beat.time - clip.startTime : 0;
        if (!beat || Math.abs(delta) <= opts.toleranceSec) continue;
        const before = clips[i - 1];
        const after = clips[i + 1];
        let result: { success: boolean } = { success: false };
        if (before && areButted(before, clip)) {
          const isStill = sourceDurationOf(st().getMediaItem(clip.mediaId)) === Infinity;
          // A still has no first frame to run out of.
          const right = isStill ? { ...clip, inPoint: Infinity } : clip;
          const fits = canRoll(before, clip) && Math.abs(clampRollDelta(delta, before, right, sourceDurationOf(st().getMediaItem(before.mediaId))) - delta) < 1e-6;
          if (fits && isStill) {
            result = await st().trimClip(before.id, before.inPoint, before.outPoint + delta);
            if (result.success) result = await st().trimClip(clip.id, 0, clip.duration - delta, beat.time);
          } else if (fits) result = await st().rollEdit(before.id, clip.id, delta);
        } else if ((!before || before.startTime + before.duration <= beat.time) && (!after || beat.time + clip.duration <= after.startTime + 1e-6)) {
          result = await st().moveClip(clip.id, beat.time);
        }
        if (!result.success) { skipped.push(clip.id); continue; }
        moved++;
        largest = Math.max(largest, Math.abs(delta));
      }
    }
  });
  return { moved, largest, skipped };
}

export type FitMode = "smart" | "one-per-beat" | "preserve-duration";
export interface FitOptions {
  mode: FitMode;
  /** Points per beat to land on: 1, 2 or 4. */
  subdivision: number;
  /** Seconds the grid is moved by. */
  offsetSec: number;
  downbeatsOnly: boolean;
}
export interface Fit { id: string; isText: boolean; from: number; to: number; duration: number; window?: { inPoint: number; outPoint: number } }

type Placed = Pick<Clip, "id" | "startTime" | "duration">;

/** The clips of a track that can be laid on beats, with text clips. */
export function clipsToFit(track: Track): Placed[] {
  if (track.type === "text") return (useEngineStore.getState().getTitleEngine()?.getAllTextClips() ?? []).filter((c) => c.trackId === track.id);
  return track.type === "video" || track.type === "image" ? track.clips : [];
}

/** Lay the clips of these tracks out on the beats, one after another, each
 *  track from the beat nearest its first clip. */
export function planFit(trackIds: string[], opts: FitOptions): Fit[] {
  const beats = beatGrid().filter((b) => !opts.downbeatsOnly || b.isDownbeat).map((b) => b.time + opts.offsetSec);
  if (beats.length < 2) return [];
  const points = beats.flatMap((b, i) => (i + 1 < beats.length
    ? Array.from({ length: opts.subdivision }, (_, k) => b + ((beats[i + 1] - b) * k) / opts.subdivision) : [b])).filter((p) => p >= 0);
  const step = (points[points.length - 1] - points[0]) / (points.length - 1);
  // The grid goes on evenly before its first point and after its last.
  const next = (t: number) => (t + step * 1.25 < points[0] ? t + step : points.find((p) => p > t + step * 0.25) ?? t + step);
  const fits: Fit[] = [];
  for (const track of st().project.timeline.tracks.filter((t) => trackIds.includes(t.id))) {
    const clips = [...clipsToFit(track)].sort((a, b) => a.startTime - b.startTime);
    if (!clips.length) continue;
    const isText = track.type === "text";
    const start = clips[0].startTime;
    let at = Math.max(0, points[0] - Math.floor(points[0] / step + 1e-6) * step);
    while (next(at) - start < start - at) at = next(at);
    for (const clip of clips) {
      const stops = [next(at)];
      const enough = () => (opts.mode === "one-per-beat"
        || (opts.mode === "smart" ? stops.length >= Math.round(clip.duration / step) : stops[stops.length - 1] >= at + clip.duration - 0.02));
      while (!enough()) stops.push(next(stops[stops.length - 1]));
      let window: Fit["window"];
      if (opts.mode !== "preserve-duration" && !isText) {
        // As many beats as the footage has. Without one whole beat of it the
        // shot stays as long as it is.
        while (!(window = windowFor(clip as Clip, stops[stops.length - 1] - at) ?? undefined) && stops.length > 1) stops.pop();
      }
      const end = stops[stops.length - 1];
      const keeps = opts.mode === "preserve-duration" || (!isText && !window);
      fits.push({ id: clip.id, isText, from: clip.startTime, to: at, duration: keeps ? clip.duration : end - at, window });
      at = end;
    }
  }
  return fits;
}

export async function applyFit(fits: Fit[]): Promise<{ changed: number }> {
  let changed = 0;
  await asOneStep(st().actionHistory, "Fit clips to beats", async () => {
    for (const fit of fits) {
      const now = fit.isText ? useEngineStore.getState().getTitleEngine()?.getTextClip(fit.id) : st().getClip(fit.id);
      if (!now || (Math.abs(now.startTime - fit.to) < 5e-4 && Math.abs(now.duration - fit.duration) < 5e-4)) continue;
      const result = fit.isText ? await st().updateTextClip(fit.id, { startTime: fit.to, duration: fit.duration })
        : fit.window && Math.abs(now.duration - fit.duration) >= 5e-4 ? await st().trimClip(fit.id, fit.window.inPoint, fit.window.outPoint, fit.to)
        : await st().moveClip(fit.id, fit.to);
      if (!result.success) throw new Error(result.error?.message ?? `clip ${fit.id} could not be moved`);
      changed++;
    }
  });
  return { changed };
}
