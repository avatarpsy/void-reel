/**
 * Follows something in a clip's footage and hands the way it went to a mask of
 * that clip, or to a title, graphic or clip pinned to it. The panel and the
 * agent both come through here. What is saved is ordinary: a mask's motion
 * points, or position and size keyframes.
 */
import { create } from "zustand";
import { PatchTracker, animateTransform, clipSourceTime, isAdjustmentClip, maskAt, withPath, type Clip, type GrayFrame, type Keyframe, type MaskPlace, type PathPoint } from "@openreel/core";
import type { CanvasSink } from "mediabunny";
import { saidPath, storedPath } from "../agent/inspector-surfaces/position";
import { useProjectStore } from "../stores/project-store";
import { asUndoStep } from "./clip-engine-state";
import { fetchMediaBytes } from "./media-fetch-scheduler";
import { findClip } from "./motion-path";
import { clipTimeOf, masksOf, toFramePixels, updateMask } from "./picture-tools";

const store = () => useProjectStore.getState();

/** 0..1 of the clip's own picture, x,y its middle, like a mask. */
export interface TrackedBox { x: number; y: number; width: number; height: number }
type Seen = TrackedBox & { t: number };

export interface Track {
  clipId: string;
  /** `t` in source seconds, one a frame, earliest first. */
  points: Seen[];
  /** The marked frame's own source second. */
  marked: number;
  /** Clip seconds. */
  from: number;
  to: number;
  /** It was followed to only here, after or before the mark. Null: as far as the clip goes. */
  lostAfter: number | null;
  lostBefore: number | null;
  /** Clip seconds from which on, or before which, it looks quite unlike what was marked. It may sit beside the thing there. */
  checkFrom: number | null;
  checkBefore: number | null;
}

export class TrackingStopped extends Error { constructor() { super("Tracking was stopped."); } }

/** The longer side of the picture it compares. */
const LOOK = 640;
/** A miss this long is lost. Something small may pass in front for less. */
const PATIENCE = 0.3;
/** Under this likeness to what was marked, a person should look. */
const UNLIKE = 0.5;

export interface TrackOptions {
  /** Seconds into the clip where the box is. */
  time?: number;
  /** 0-1, how sure it has to be. */
  strictness?: number;
  /** Go on with the path this mask has: back from `time` it is followed only to where that path ends. */
  goOnWith?: string;
  signal?: AbortSignal;
  onProgress?: (done: number) => void;
}

function gray({ data, width, height }: ImageData): GrayFrame {
  const out = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) out[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
  return { data: out, width, height };
}

/** Follows what is in the box through the footage the clip shows. Throws in plain words. */
export async function follow(clip: Clip, box: TrackedBox, { time = 0, strictness, goOnWith, signal, onProgress }: TrackOptions = {}): Promise<Track> {
  const item = store().getMediaItem(clip.mediaId);
  if (isAdjustmentClip(clip) || item?.type !== "video") throw new Error("Only a video clip can be tracked.");
  const bytes = await fetchMediaBytes(item);
  if (!bytes) throw new Error("The footage could not be read.");
  const { ALL_FORMATS, BlobSource, CanvasSink, Input } = await import("mediabunny");
  const input = new Input({ source: new BlobSource(bytes), formats: ALL_FORMATS });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new Error("This file has no picture.");
    const k = Math.min(1, LOOK / Math.max(video.displayWidth, video.displayHeight));
    const width = Math.round(video.displayWidth * k), height = Math.round(video.displayHeight * k);
    const small = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true })!;
    // Twice the size, then halved: a big picture shrunk in one go flickers from frame to frame.
    const sink = new CanvasSink(video, { width: width * 2, height: height * 2, fit: "fill", poolSize: 1 });
    const grayOf = (canvas: HTMLCanvasElement | OffscreenCanvas) => {
      small.drawImage(canvas, 0, 0, width, height);
      return gray(small.getImageData(0, 0, width, height));
    };

    const start = await sink.getCanvas(clipSourceTime(clip, time));
    if (!start) throw new Error("There is no picture at this moment of the clip.");
    const first = grayOf(start.canvas), marked = start.timestamp;
    const patch = { x: box.x * width, y: box.y * height, width: box.width * width, height: box.height * height };
    if (!PatchTracker.canFollow(first, patch)) {
      throw new Error("There is nothing in this box to follow: it is one plain colour. Put it round an edge, a face, a logo or a pattern.");
    }

    const go = async (frames: AsyncIterable<{ t: number; frame: GrayFrame }>, goal: number) => {
      const tracker = new PatchTracker(first, patch, strictness);
      const points: Seen[] = [];
      let last = marked, missing = false, unlike: number | null = null;
      for await (const { t, frame } of frames) {
        if (signal?.aborted) throw new TrackingStopped();
        onProgress?.(++seen / total);
        const at = tracker.next(frame);
        missing = !at.found;
        if (at.found) {
          points.push({ t, x: at.x / width, y: at.y / height, width: at.width / width, height: at.height / height });
          last = t;
          if (at.match < UNLIKE) unlike ??= t;
        } else if (Math.abs(t - last) > PATIENCE) break;
      }
      return { points, lost: missing && Math.abs(last - goal) > 0.1 ? last : null, unlike };
    };
    // Seen as footage the clip is one stretch, whichever way it plays.
    const had = goOnWith ? pathBefore(clip, goOnWith, marked) : [], ends = had.map((p) => p.t);
    const low = clip.reversed || !ends.length ? clip.inPoint : Math.max(...ends);
    const high = clip.reversed && ends.length ? Math.min(...ends) : clip.outPoint;
    const total = Math.max(1, (high - low) * ((await video.computePacketStats(60)).averagePacketRate || 30));
    let seen = 0;
    const later = await go(onward(sink, marked, high, grayOf), high);
    const earlier = await go(backward(sink, marked, low, grayOf), low);

    const points = [...earlier.points.reverse(), { t: marked, ...box }, ...later.points];
    const said = (t: number | null) => (t === null ? null : clipTimeOf(clip, t));
    const [after, before] = clip.reversed ? [earlier, later] : [later, earlier];
    const reach = [clipTimeOf(clip, points[0].t), clipTimeOf(clip, points[points.length - 1].t)];
    return {
      clipId: clip.id, points, marked, from: Math.min(...reach), to: Math.max(...reach),
      lostAfter: said(after.lost), lostBefore: said(before.lost), checkFrom: said(after.unlike), checkBefore: said(before.unlike),
    };
  } finally {
    input.dispose();
  }
}

/** The part of a mask's path that comes before this moment, the way the clip plays. */
const pathBefore = (clip: Clip, maskId: string, marked: number) =>
  (masksOf(clip.id).find((m) => m.id === maskId)?.motion ?? []).filter((p) => (clip.reversed ? p.t > marked + 1e-3 : p.t < marked - 1e-3));

type GrayOf = (canvas: HTMLCanvasElement | OffscreenCanvas) => GrayFrame;

async function* onward(sink: CanvasSink, from: number, to: number, grayOf: GrayOf) {
  for await (const shot of sink.canvases(from, to)) if (shot.timestamp > from + 1e-4) yield { t: shot.timestamp, frame: grayOf(shot.canvas) };
}

/** Video only decodes forwards, so it goes back a second at a time. */
async function* backward(sink: CanvasSink, from: number, to: number, grayOf: GrayOf) {
  for (let end = from; end > to + 1e-4; end -= 1) {
    const part: Array<{ t: number; frame: GrayFrame }> = [];
    const begin = Math.max(to, end - 1);
    for await (const shot of sink.canvases(begin, end)) {
      // The first one may have begun earlier: then it belongs to the second before.
      if (shot.timestamp < end - 1e-4 && (shot.timestamp >= begin - 1e-4 || begin === to)) part.push({ t: shot.timestamp, frame: grayOf(shot.canvas) });
    }
    yield* part.reverse();
  }
}

// ── What is made of it ─────────────────────────────────────────────────────

/** Evens out the way over about `seconds` to each side. The mark itself stays put. */
export function smoothed(points: Seen[], seconds: number, marked: number): Seen[] {
  if (seconds <= 0) return points;
  const even = points.map((p) => {
    let sum = 0;
    const to = { x: 0, y: 0, width: 0, height: 0 };
    // Near an end it looks equally far to both sides, or the end would be pulled inwards.
    const reach = Math.min(seconds * 2.5, p.t - points[0].t, points[points.length - 1].t - p.t) + 1e-6;
    for (const q of points) {
      if (Math.abs(q.t - p.t) > reach) continue;
      const w = Math.exp(-(((q.t - p.t) / seconds) ** 2) / 2);
      sum += w;
      for (const k of ["x", "y", "width", "height"] as const) to[k] += q[k] * w;
    }
    return { t: p.t, x: to.x / sum, y: to.y / sum, width: to.width / sum, height: to.height / sum };
  });
  const i = points.findIndex((p) => p.t === marked);
  const dx = points[i].x - even[i].x, dy = points[i].y - even[i].y;
  return even.map((p) => ({ ...p, x: p.x + dx, y: p.y + dy }));
}

/** As few points as say the same: none left out is further off than `within` says. */
export function thinned<T extends object>(points: T[], time: (p: T) => number, within: Partial<Record<keyof T, number>>): T[] {
  const keep = new Set([0, points.length - 1]);
  const split = (a: number, b: number) => {
    let worst = 1, at = -1;
    for (let i = a + 1; i < b; i++) {
      const f = (time(points[i]) - time(points[a])) / (time(points[b]) - time(points[a]));
      for (const k in within) {
        const value = (p: T) => p[k] as number;
        const off = Math.abs(value(points[i]) - value(points[a]) - (value(points[b]) - value(points[a])) * f) / within[k]!;
        if (off > worst) [worst, at] = [off, i];
      }
    }
    if (at < 0) return;
    keep.add(at);
    split(a, at);
    split(at, b);
  };
  split(0, points.length - 1);
  return points.filter((_, i) => keep.has(i));
}

const placeAt = (points: Seen[], t: number): Seen => {
  const after = points.findIndex((p) => p.t >= t);
  if (after <= 0) return points[after === 0 ? 0 : points.length - 1];
  const a = points[after - 1], b = points[after], f = (t - a.t) / (b.t - a.t);
  const mix = (k: keyof TrackedBox) => a[k] + (b[k] - a[k]) * f;
  return { t, x: mix("x"), y: mix("y"), width: mix("width"), height: mix("height") };
};

export interface Use {
  /** Pixels of the frame, added to where it stands. */
  offset?: { x: number; y: number };
  /** It grows and shrinks with the thing. Default true. */
  followSize?: boolean;
  /** 0-1, how much to even out the way. */
  smoothing?: number;
  /** Keep the way a mask already has before the mark: goes on after it was lost. */
  goOn?: boolean;
}

/** Up to a fifth of a second to each side. */
const evenOut = (track: Track, smoothing = 0) => smoothed(track.points, smoothing * 0.2, track.marked);

/** The mask keeps its place on the thing. One undo step. How many points it took. */
export function maskFollows(track: Track, maskId: string, { offset, followSize = true, smoothing, goOn }: Use = {}): number {
  const clip = store().getClip(track.clipId);
  const mask = masksOf(track.clipId).find((m) => m.id === maskId);
  if (!clip || !mask) throw new Error("The mask is gone.");
  const { width, height } = store().project.settings;
  const nudge = offset ? (() => {
    const o = toFramePixels(clip, { x: 0, y: 0 }, width, height), a = toFramePixels(clip, { x: 1, y: 0 }, width, height), b = toFramePixels(clip, { x: 0, y: 1 }, width, height);
    const ax = a.x - o.x, ay = a.y - o.y, bx = b.x - o.x, by = b.y - o.y, d = ax * by - ay * bx;
    return { x: (offset.x * by - offset.y * bx) / d, y: (offset.y * ax - offset.x * ay) / d };
  })() : { x: 0, y: 0 };
  const own = maskAt(mask, track.marked), points = evenOut(track, smoothing), base = placeAt(points, track.marked);
  const way = points.map((p) => {
    const s = followSize ? p.width / base.width : 1;
    return {
      t: p.t, x: p.x + (own.x - base.x) * s + nudge.x, y: p.y + (own.y - base.y) * s + nudge.y,
      width: own.width * s, height: own.height * s, rotation: own.rotation,
    } satisfies MaskPlace & { t: number };
  });
  const kept = goOn ? pathBefore(clip, maskId, track.marked) : [];
  const fine = thinned(way, (p) => p.t, { x: 0.0005, y: 0.0005, width: 0.001, height: 0.001 });
  // Where the two meet, the old path goes first.
  const added = clip.reversed ? fine.filter((p) => !kept.length || p.t < kept[0].t) : fine.filter((p) => !kept.length || p.t > kept[kept.length - 1].t);
  const motion = clip.reversed ? [...added, ...kept] : [...kept, ...added];
  asUndoStep(track.clipId, "Track mask", () => updateMask(track.clipId, maskId, { motion }), true);
  return motion.length;
}

const SIZE = "kf-track-size-";

/** The title, graphic or clip keeps its place beside the thing, for as long as both show. One undo step. */
export function clipFollows(track: Track, clipId: string, { offset = { x: 0, y: 0 }, followSize = true, smoothing }: Use = {}): number {
  const footage = store().getClip(track.clipId), found = findClip(clipId);
  if (!footage || !found) throw new Error("The clip is gone.");
  // Sizes an earlier run gave it go; ones of its own stay unless it follows the size now.
  const pinned = { ...found.clip, keyframes: found.clip.keyframes.filter((k) => !k.id.startsWith(SIZE)) };
  const { kind } = found, { settings } = store().project;
  const begin = Math.max(pinned.startTime, footage.startTime), end = Math.min(pinned.startTime + pinned.duration, footage.startTime + footage.duration);
  if (clipId === track.clipId || end - begin < 0.05) throw new Error("It has to be another clip that shows at the same time as the tracked one.");
  const points = evenOut(track, smoothing);
  const thingAt = (time: number) => {
    const local = time - footage.startTime;
    const p = placeAt(points, clipSourceTime(footage, local));
    const now = { ...footage, transform: animateTransform(footage.transform, footage.keyframes, local) };
    return { ...toFramePixels(now, p, settings.width, settings.height), size: p.width * now.transform.scale.x };
  };
  const frame = kind === "video" ? undefined : settings;
  const mark = Math.max(begin, Math.min(end, footage.startTime + clipTimeOf(footage, track.marked)));
  const own = animateTransform(pinned.transform, pinned.keyframes, mark - pinned.startTime, frame);
  const [stood] = saidPath(kind, [{ time: 0, ...own.position, easing: "linear" }], settings), base = thingAt(mark);

  const count = Math.max(1, Math.round((end - begin) * (settings.frameRate || 30)));
  const way = Array.from({ length: count + 1 }, (_, i) => {
    const time = begin + ((end - begin) * i) / count, at = thingAt(time), s = followSize ? at.size / base.size : 1;
    return { time: time - pinned.startTime, x: at.x + (stood.x - base.x) * s + offset.x, y: at.y + (stood.y - base.y) * s + offset.y, s };
  });
  const fine = thinned(way, (p) => p.time, { x: 0.5, y: 0.5, ...(followSize ? { s: 0.004 } : {}) });
  const path: PathPoint[] = fine.map(({ time, x, y }) => ({ time, x, y, easing: "linear" }));
  const sizes: Keyframe[] = followSize ? (["x", "y"] as const).flatMap((axis) => fine.map(({ time, s }) => ({
    id: `${SIZE}${axis}-${time.toFixed(4)}`, time, property: `scale.${axis}`, value: own.scale[axis] * s, easing: "linear" as const,
  }))) : [];
  const rest = withPath(pinned.keyframes, storedPath(kind, path, settings)).filter((k) => !followSize || !k.property.startsWith("scale."));
  asUndoStep(clipId, "Pin to tracked object", () => store().updateClipKeyframes(clipId, [...rest, ...sizes]), true);
  return fine.length;
}

// ── In words ───────────────────────────────────────────────────────────────

const s = (t: number) => `${t.toFixed(1)} s`;

/** What a person has to know about it, or nothing when it was followed all the way. Clip seconds. */
export function trackNotes({ lostAfter, lostBefore, checkFrom, checkBefore }: Track): string[] {
  return [
    lostAfter === null ? "" : `Lost at ${s(lostAfter)}: from there on it stays where it last was. Mark it again where it shows next to go on.`,
    lostBefore === null ? "" : `Before ${s(lostBefore)} it could not be found.`,
    checkFrom === null ? "" : `Check from ${s(checkFrom)}: it looks unlike what was marked there, so the place may be wrong.`,
    checkBefore === null ? "" : `Check everything before ${s(checkBefore)}: it looks unlike what was marked there, so the place may be wrong.`,
  ].filter(Boolean);
}

// ── Running it ─────────────────────────────────────────────────────────────

export interface TrackJob { done: number; cancel: () => void }
/** What is being tracked now and what the last run of each clip found, for this sitting. */
export const useTracking = create<{ jobs: Record<string, TrackJob>; tracks: Record<string, Track> }>(() => ({ jobs: {}, tracks: {} }));

export async function track(clipId: string, box: TrackedBox, options: Omit<TrackOptions, "signal" | "onProgress"> = {}): Promise<Track> {
  const clip = store().getClip(clipId);
  if (!clip) throw new Error("The clip is gone.");
  if (useTracking.getState().jobs[clipId]) throw new Error("This clip is being tracked already. Wait for it, or stop it.");
  const stop = new AbortController();
  const set = (done: number) => useTracking.setState(({ jobs }) => ({ jobs: { ...jobs, [clipId]: { done: Math.min(1, done), cancel: () => stop.abort() } } }));
  set(0);
  let shown = 0;
  try {
    const found = await follow(clip, box, { ...options, signal: stop.signal, onProgress: (d) => { if (d - shown > 0.01) set(shown = d); } });
    useTracking.setState(({ tracks }) => ({ tracks: { ...tracks, [clipId]: found } }));
    return found;
  } finally {
    useTracking.setState(({ jobs: { [clipId]: _, ...jobs } }) => ({ jobs }));
  }
}
