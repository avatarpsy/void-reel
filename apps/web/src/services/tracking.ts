/**
 * Follows something in a clip's footage and hands the way it went to a mask of
 * that clip, or to a title, graphic or clip pinned to it. The panel and the
 * agent both come through here. What is saved is ordinary: a mask's motion
 * points, or a pin with the position and size keyframes made from it (pins.ts).
 */
import { create } from "zustand";
import { PatchTracker, animateTransform, clipSourceTime, isAdjustmentClip, maskAt, type Clip, type GrayFrame, type MaskParams, type MaskPlace, type Pin } from "@openreel/core";
import type { CanvasSink } from "mediabunny";
import { saidPath } from "../agent/inspector-surfaces/position";
import { useProjectStore } from "../stores/project-store";
import { asUndoStep } from "./clip-engine-state";
import { fetchMediaBytes } from "./media-fetch-scheduler";
import { findClip } from "./motion-path";
import { clipTimeOf, masksOf, toFramePixels, updateMask } from "./picture-tools";
import { pinOf, pinnedKeyframes, setPinned, thingAt, wayOf as movesOf } from "./pins";
import { placeAt, thinned, type TrackedBox } from "./track-path";

const store = () => useProjectStore.getState();

export { placeAt, thinned, type TrackedBox };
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
  /** Stretches of the clip where it was not seen, between two parts of the way. */
  gaps: Array<[number, number]>;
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
  /** An earlier track that lost it before `time`: the new part is added to it. */
  goOn?: Track;
  signal?: AbortSignal;
  onProgress?: (done: number) => void;
}

function gray({ data, width, height }: ImageData): GrayFrame {
  const out = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) out[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
  return { data: out, width, height };
}

/** Follows what is in the box through the footage the clip shows. Throws in plain words. */
export async function follow(clip: Clip, box: TrackedBox, { time = 0, strictness, goOn, signal, onProgress }: TrackOptions = {}): Promise<Track> {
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
    const had = (goOn?.points ?? []).filter((p) => (clip.reversed ? p.t > marked + 1e-3 : p.t < marked - 1e-3));
    const low = clip.reversed || !had.length ? clip.inPoint : had[had.length - 1].t;
    const high = clip.reversed && had.length ? had[0].t : clip.outPoint;
    const total = Math.max(1, (high - low) * ((await video.computePacketStats(60)).averagePacketRate || 30));
    let seen = 0;
    const later = await go(onward(sink, marked, high, grayOf), high);
    const earlier = await go(backward(sink, marked, low, grayOf), low);

    const added = [...earlier.points.reverse(), { t: marked, ...box }, ...later.points].filter((p) => !had.length || (clip.reversed ? p.t < high : p.t > low));
    const points = clip.reversed ? [...added, ...had] : [...had, ...added];
    const said = (t: number | null) => (t === null ? null : clipTimeOf(clip, t));
    const [after, before] = clip.reversed ? [earlier, later] : [later, earlier];
    const reach = [clipTimeOf(clip, points[0].t), clipTimeOf(clip, points[points.length - 1].t)];
    const on = had.length ? goOn : undefined;
    const lostBefore = said(before.lost), checkFrom = said(after.unlike), checkBefore = said(before.unlike);
    return {
      clipId: clip.id, points, marked: on?.marked ?? marked, from: Math.min(...reach), to: Math.max(...reach), lostAfter: said(after.lost),
      lostBefore: on ? on.lostBefore : lostBefore,
      gaps: [...(on?.gaps ?? []), ...(on && lostBefore !== null ? [[on.to, lostBefore] as [number, number]] : [])],
      checkFrom: on?.checkFrom ?? (on && checkBefore !== null ? on.to : checkFrom),
      checkBefore: on ? on.checkBefore : checkBefore,
    };
  } finally {
    input.dispose();
  }
}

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

export interface Use {
  /** Pixels of the frame, added to where it stands. */
  offset?: { x: number; y: number };
  /** It grows and shrinks with the thing. Default true. */
  followSize?: boolean;
  /** 0-1, how much to even out the way. */
  smoothing?: number;
}

/** Up to a fifth of a second to each side. */
const evenOut = (track: Track, smoothing = 0) => smoothed(track.points, smoothing * 0.2, track.marked);

/** The mask keeps its place on the thing. One undo step. How many points it took. */
export function maskFollows(track: Track, maskId: string, { offset, followSize = true, smoothing }: Use = {}): number {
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
  const motion = thinned(way, (p) => p.t, { x: 0.0005, y: 0.0005, width: 0.001, height: 0.001 });
  asUndoStep(track.clipId, "Track mask", () => updateMask(track.clipId, maskId, { motion }), true);
  return motion.length;
}

/** The title, graphic or clip keeps its place beside the thing, for as long as both show. One undo step. */
export function clipFollows(track: Track, clipId: string, { offset = { x: 0, y: 0 }, followSize = true, smoothing }: Use = {}): number {
  const footage = store().getClip(track.clipId), found = findClip(clipId);
  if (!footage || !found) throw new Error("The clip is gone.");
  const { clip, kind } = found, { settings } = store().project;
  const begin = Math.max(clip.startTime, footage.startTime), end = Math.min(clip.startTime + clip.duration, footage.startTime + footage.duration);
  if (clipId === track.clipId || end - begin < 0.05) throw new Error("It has to be another clip that shows at the same time as the tracked one.");
  // What an earlier pin made is not the clip's own.
  const old = pinOf(clipId), before = old?.before ?? movesOf(clip.keyframes);
  const points = thinned(evenOut(track, smoothing), (p) => p.t, { x: 0.0002, y: 0.0002, width: 0.0004 }).map(({ t, x, y, width, height }) => ({ t, x, y, width, height }));
  const mark = Math.max(begin, Math.min(end, footage.startTime + clipTimeOf(footage, track.marked)));
  const own = animateTransform(clip.transform, clip.keyframes, mark - clip.startTime, kind === "video" ? undefined : settings);
  const [stood] = saidPath(kind, [{ time: 0, ...own.position, easing: "linear" }], settings), base = thingAt(footage, points, mark);
  const share = (p: { x: number; y: number }) => ({ x: p.x / settings.width, y: p.y / settings.height });
  const scale = !followSize && old?.followSize ? animateTransform(clip.transform, before, mark - clip.startTime).scale : own.scale;
  const pin: Pin = {
    clipId: track.clipId, mediaId: footage.mediaId, points, size: base.size, scale: { ...scale }, followSize,
    beside: share({ x: stood.x - base.x, y: stood.y - base.y }), offset: share(offset), before,
  };
  const keyframes = pinnedKeyframes(clip, kind, pin)!;
  asUndoStep(clipId, "Pin to tracked object", () => setPinned(clipId, keyframes, pin), true);
  return keyframes.filter((k) => k.property === "position.x").length;
}

// ── Putting it on something, and taking it off again ───────────────────────

/** A mask of the tracked clip, or another clip. */
export interface Target { kind: "mask" | "clip"; id: string }

type Place = Partial<MaskParams>;
const placeOf = (clipId: string, maskId: string): Place | null => {
  const mask = masksOf(clipId).find((m) => m.id === maskId);
  return mask ? { x: mask.x, y: mask.y, width: mask.width, height: mask.height, motion: mask.motion } : null;
};

/** What a mask was before, for this sitting. A pinned clip keeps that in its pin. */
export interface Applied { before: Place; after: string }

/** Is what was put on still there? An undo takes it off too. */
export function stillOn(clipId: string, target: Target): boolean {
  if (target.kind === "clip") return pinOf(target.id)?.clipId === clipId;
  const applied = useTracking.getState().applied[target.id];
  return !!applied && JSON.stringify(placeOf(clipId, target.id)) === applied.after;
}

const stepFor = (clipId: string, target: Target) => (target.kind === "mask" ? clipId : target.id);

/** Puts the last track of a clip on a target. Again with other settings it starts over, never on top of itself. */
export function putOn(clipId: string, target: Target, use: Use): void {
  const found = useTracking.getState().tracks[clipId];
  if (!found) throw new Error("Nothing was tracked yet.");
  asUndoStep(stepFor(clipId, target), "Apply tracking", () => {
    takeOff(clipId, target);
    if (target.kind === "clip") return void clipFollows(found, target.id, use);
    const before = structuredClone(placeOf(clipId, target.id));
    if (!before) throw new Error("It is gone.");
    maskFollows(found, target.id, use);
    const applied: Applied = { before, after: JSON.stringify(placeOf(clipId, target.id)) };
    useTracking.setState((s) => ({ applied: { ...s.applied, [target.id]: applied } }));
  });
}

export function takeOff(clipId: string, target: Target): void {
  if (!stillOn(clipId, target)) return;
  asUndoStep(stepFor(clipId, target), "Remove tracking", () => {
    if (target.kind === "clip") {
      const { clip } = findClip(target.id)!, moves = movesOf(clip.keyframes);
      return setPinned(target.id, [...clip.keyframes.filter((k) => !moves.includes(k)), ...pinOf(target.id)!.before], undefined);
    }
    const { before } = useTracking.getState().applied[target.id];
    updateMask(clipId, target.id, { ...before, motion: before.motion });
  });
}

// ── In words ───────────────────────────────────────────────────────────────

const s = (t: number) => `${t.toFixed(1)} s`;

/** What a person has to know about it, or nothing when it was followed all the way. Clip seconds. */
export function trackNotes({ lostAfter, lostBefore, gaps, checkFrom, checkBefore }: Track): string[] {
  return [
    lostAfter === null ? "" : `Lost at ${s(lostAfter)}: from there on it stays where it last was. Mark it again where it shows next to go on.`,
    lostBefore === null ? "" : `Before ${s(lostBefore)} it could not be found.`,
    ...gaps.map(([a, b]) => `From ${s(a)} to ${s(b)} it was not seen: there it goes straight across.`),
    checkFrom === null ? "" : `Check from ${s(checkFrom)}: it looks unlike what was marked there, so the place may be wrong.`,
    checkBefore === null ? "" : `Check everything before ${s(checkBefore)}: it looks unlike what was marked there, so the place may be wrong.`,
  ].filter(Boolean);
}

// ── Running it ─────────────────────────────────────────────────────────────

export interface TrackJob { done: number; cancel: () => void }
/** What is being tracked now and what the last run of each clip found, for this sitting. */
export const useTracking = create<{
  jobs: Record<string, TrackJob>;
  tracks: Record<string, Track>;
  /** By mask. */
  applied: Record<string, Applied>;
  /** What the panel shows over the preview: the box being marked, or else the way that was found. */
  box: { clipId: string; marked?: TrackedBox } | null;
}>(() => ({ jobs: {}, tracks: {}, applied: {}, box: null }));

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
