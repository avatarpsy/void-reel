/**
 * A VIDEO WRITTEN DOWN, FOR A PHONE TO MAKE BY ITSELF.
 *
 * A phone freezes the page the moment the person leaves the app, so an export in the page stops there. This says what
 * the finished video is (which moment of which file is seen where, the titles and captions as pictures) and the phone's
 * own code makes the file from it while the person does something else (the app's ios/Runner/FilmMaker.swift).
 *
 * Every place, opacity and source moment is asked of the export's own renderer, frame by frame, never worked out a second
 * way here. What the phone cannot draw is refused by name, and the page exports that video itself, as it always did.
 */
import type { Clip, Timeline, Track, Transform } from "../types/timeline";
import type { MediaItem, Project } from "../types/project";
import type { TextClip } from "../text/types";
import { emphasisAt } from "../animation/emphasis";
import { paintOrder } from "../video/paint-order";
import { fitPicture, isTilted } from "../video/picture-draw";
import { isCurrentTransition } from "../video/transition-looks";
import { TransitionEngine } from "../video/transition-engine";
import { renderAnimatedCaption } from "../text/caption-animation-renderer";
import { textAnimationEngine } from "../text/text-animation";

/** x, y, width, height on the canvas, opacity, second of the file. */
export type FilmPose = [number, number, number, number, number, number];

export interface FilmClip {
  /** A media item's id, or a picture's from `pictures`. */
  file: string;
  start: number;
  end: number;
  from?: number;
  speed?: number;
  picture?: true;
  x: number;
  y: number;
  width: number;
  height: number;
  opacity?: number;
  /** One for each frame, when the clip moves, fades, or does not play at one speed. */
  poses?: FilmPose[];
}

export interface FilmPicture { id: string; blob: Blob; x: number; y: number; width: number; height: number }

export interface FilmPlan {
  width: number;
  height: number;
  fps: number;
  duration: number;
  bitrate?: number;
  clips: FilmClip[];
}

export type FilmAnswer =
  | { ok: true; plan: FilmPlan; pictures: FilmPicture[]; media: string[] }
  | { ok: false; why: string };

export interface FilmHelp {
  /** How long the export makes it, seconds. */
  duration: number;
  /** The clip as the export draws it at a moment. */
  poseOf: (clip: Clip, time: number, settings: Project["settings"]) => { pose: Transform; sourceTime: number };
  /** The upright size of a file's picture. */
  sizeOf: (item: MediaItem) => Promise<{ width: number; height: number } | null>;
  /** The titles and graphics alone at a moment, cut to what is painted; null when nothing is. */
  overlayAt: (project: Project, time: number) => Promise<Omit<FilmPicture, "id"> | null>;
  overlays: { text: readonly TextClip[]; other: readonly OverlayClip[] };
  /** Has the app put colours on this clip that are not in its effects? */
  graded?: (clipId: string) => boolean;
  stopped?: () => boolean;
}

interface OverlayClip {
  readonly id: string; readonly trackId: string; readonly startTime: number; readonly duration: number;
  readonly keyframes?: readonly unknown[]; readonly blendMode?: string; readonly particles?: readonly unknown[];
  readonly animation?: unknown; readonly entryAnimation?: unknown; readonly exitAnimation?: unknown; readonly emphasisAnimation?: { type: string };
}

/** Past this many pictures the titles are moving all the time, and drawing them in the page is no longer quick. */
const MOST_PICTURES = 900;
const NEAR = 1e-6;

class Refused extends Error {}
const refuse = (why: string): never => { throw new Refused(why); };

const activeAt = (c: { startTime: number; duration: number }, t: number) => t >= c.startTime && t < c.startTime + c.duration;
const isOverlay = (t: Track) => t.type === "text" || t.type === "graphics";
const isPicture = (t: Track) => t.type === "video" || t.type === "image";

/** What a picture can be that the phone draws the same. */
function checkClip(clip: Clip, item: MediaItem | undefined, help: FilmHelp): asserts item is MediaItem {
  if (clip.metadata?.compoundClipId) refuse("a nested sequence");
  if (!item) refuse("a clip without its own file");
  if (item!.type === "audio") refuse("a sound on a picture track");
  if (item!.type === "image" && /gif|svg/i.test(`${item!.blob?.type ?? ""} ${item!.name}`)) refuse("a moving or drawn picture");
  if ((clip.effects ?? []).some((e) => e.enabled !== false)) refuse("an effect");
  if (help.graded?.(clip.id)) refuse("a colour look");
  if (clip.blendMode && clip.blendMode !== "normal") refuse("a blend");
  if (clip.particles?.length) refuse("particles");
}

/** Where the whole file is drawn for this pose. */
function boxOf(pose: Transform, size: { width: number; height: number }, W: number, H: number): [number, number, number, number] {
  if (pose.rotation % 360) refuse("a turned picture");
  if (isTilted(pose)) refuse("a tilted picture");
  if (pose.blur) refuse("a softened picture");
  if (pose.iris && pose.iris.open < 1) refuse("an opening shape");
  if (pose.borderRadius) refuse("round corners");
  if (!(pose.scale.x > 0 && pose.scale.y > 0)) refuse("a mirrored picture");
  const crop = pose.crop ?? { x: 0, y: 0, width: 1, height: 1 };
  if (!(crop.width > 0 && crop.height > 0)) refuse("an empty crop");
  const shown = fitPicture(crop.width * size.width, crop.height * size.height, W, H, pose.fitMode);
  const w = shown.width * pose.scale.x, h = shown.height * pose.scale.y;
  const x = W / 2 + pose.position.x - w * pose.anchor.x, y = H / 2 + pose.position.y - h * pose.anchor.y;
  // The phone draws the whole file. What a crop took away must fall outside the canvas, or it would be seen.
  const side = (cut: number, inside: boolean) => cut > 0.0005 && inside;
  if (side(crop.x, x > 0.5) || side(crop.y, y > 0.5) || side(1 - crop.x - crop.width, x + w < W - 0.5) || side(1 - crop.y - crop.height, y + h < H - 0.5)) {
    refuse("a crop with room beside it");
  }
  return [x - (crop.x / crop.width) * w, y - (crop.y / crop.height) * h, w / crop.width, h / crop.height];
}

interface Blend { start: number; end: number; share: (t: number) => number }

/** The crossfade at each cut of a track: into which clip, from which, and when. */
function blendsOf(track: Track, engine: TransitionEngine): Map<string, { into?: Blend; out?: Blend }> {
  const all = new Map<string, { into?: Blend; out?: Blend }>();
  for (const tr of track.transitions ?? []) {
    const a = track.clips.find((c) => c.id === tr.clipAId), b = tr.clipBId ? track.clips.find((c) => c.id === tr.clipBId) : undefined;
    if (!a || (tr.clipBId && !b)) continue;
    if (b && Math.abs(a.startTime + a.duration - b.startTime) > 0.05) continue;
    if (!(tr.duration > 0)) continue;
    if (!b || tr.type !== "crossfade" || !isCurrentTransition(tr.params)) refuse(`the "${tr.type}" transition`);
    const curve = (tr.params as { curve?: string }).curve ?? "ease";
    if (curve !== "ease" && curve !== "linear") refuse("a crossfade with a curve of its own");
    const { start, end } = engine.getTransitionWindow(tr, a);
    const share = (t: number) => {
      const p = Math.min(1, Math.max(0, (t - start) / Math.max(NEAR, end - start)));
      return curve === "ease" ? p * p * (3 - 2 * p) : p;
    };
    all.set(a.id, { ...all.get(a.id), out: { start, end, share } });
    all.set(b!.id, { ...all.get(b!.id), into: { start, end, share } });
  }
  // Two blends at once on one track: the export draws only the first.
  for (const { into, out } of all.values()) if (into && out && into.end > out.start + NEAR) refuse("two crossfades at once");
  return all;
}

/** Everything about the titles that changes with time, as text: the same text is the same picture. */
function overlayKey(help: FilmHelp, tracks: ReadonlySet<string>, t: number, frame: number, W: number, H: number): string {
  const parts: string[] = [];
  for (const c of help.overlays.text) {
    if (!tracks.has(c.trackId) || !activeAt(c, t)) continue;
    const own = t - c.startTime;
    const { opacity, transform, visibleText, characterStates } = textAnimationEngine.getAnimatedState(c, own, { width: W, height: H });
    const words = c.captionWords?.length && c.captionHighlight !== false
      ? renderAnimatedCaption({
          id: c.id, text: c.text, startTime: 0, endTime: Number.MAX_SAFE_INTEGER, animationStyle: c.captionAnimation ?? "word-highlight",
          words: c.captionWords.map((w) => ({ text: w.text, startTime: w.start, endTime: w.end })),
        } as Parameters<typeof renderAnimatedCaption>[0], own)
      : 0;
    const push = c.emphasisAnimation && c.emphasisAnimation.type !== "none" ? emphasisAt(c.emphasisAnimation, own) : 0;
    parts.push(JSON.stringify([c.id, opacity, transform, visibleText, characterStates, words, push]));
  }
  for (const c of help.overlays.other) {
    if (!tracks.has(c.trackId) || !activeAt(c, t)) continue;
    const moves = c.keyframes?.length || c.animation || c.entryAnimation || c.exitAnimation || (c.emphasisAnimation && c.emphasisAnimation.type !== "none");
    parts.push(moves ? `${c.id}@${frame}` : c.id);
  }
  return parts.join("|");
}

export async function filmPlanOf(project: Project, help: FilmHelp, bitrate?: number): Promise<FilmAnswer> {
  try {
    return await write(project, help, bitrate);
  } catch (e) {
    if (e instanceof Refused) return { ok: false, why: e.message };
    throw e;
  }
}

async function write(project: Project, help: FilmHelp, bitrate?: number): Promise<FilmAnswer> {
  const timeline: Timeline = project.timeline;
  const { settings } = project;
  const W = settings.width, H = settings.height, fps = settings.frameRate || 30;
  if (W % 2 || H % 2) refuse("an odd size");
  const total = Math.ceil(help.duration * fps);
  if (!(total > 0)) refuse("an empty video");
  const seen = timeline.tracks.filter((t) => !t.hidden);
  const over = new Set(seen.filter(isOverlay).map((t) => t.id));
  for (const c of [...help.overlays.text, ...help.overlays.other]) {
    if (!over.has(c.trackId)) continue;
    if (c.blendMode && c.blendMode !== "normal") refuse("a blended title");
    if (c.particles?.length) refuse("particles");
  }

  const first = (t: number) => Math.max(0, Math.ceil(t * fps - NEAR)), clips: FilmClip[] = [];
  const media = new Set<string>(), sizes = new Map<string, { width: number; height: number }>();
  const engine = new TransitionEngine({ width: 1, height: 1 });
  const order = paintOrder(timeline.tracks, 0).filter((s) => isPicture(s.track));
  if (order.some((s) => s.subject)) refuse("a subject cut out");

  for (const { track } of order) {
    // A picture put over the titles would need the titles in two layers.
    if (track.overGraphics && over.size) refuse("a picture over the titles");
    const blends = blendsOf(track, engine);
    for (const clip of [...track.clips].sort((a, b) => a.startTime - b.startTime)) {
      const item = project.mediaLibrary.items.find((m) => m.id === clip.mediaId);
      checkClip(clip, item, help);
      const size = sizes.get(item.id) ?? await help.sizeOf(item) ?? refuse("a file that cannot be read");
      sizes.set(item.id, size);
      const { into, out } = blends.get(clip.id) ?? {};
      const from = first(into ? into.start : clip.startTime);
      const to = Math.min(total, first(out ? out.end : clip.startTime + clip.duration));
      if (to <= from) continue;
      const poses: FilmPose[] = [];
      for (let n = from; n < to; n++) {
        const t = n / fps;
        // Before its own start a clip shows what lies before its in point, or holds its first frame: as the export does.
        const own = into && t < clip.startTime ? Math.max(t, clip.startTime - Math.max(0, clip.inPoint ?? 0)) : t;
        const { pose, sourceTime } = help.poseOf(clip, own, settings);
        const box = boxOf(pose, size, W, H);
        const fading = (into && t < into.end) || (out && t >= out.start);
        if (fading && (pose.opacity < 1 || box[0] > 0.5 || box[1] > 0.5 || box[0] + box[2] < W - 0.5 || box[1] + box[3] < H - 0.5)) {
          refuse("a crossfade of pictures that do not fill the frame");
        }
        // The clip coming in is drawn over the one going out: together they always add up to one.
        poses.push([...box, Math.min(1, Math.max(0, pose.opacity)) * (into ? into.share(t) : 1), item.type === "image" ? 0 : Math.max(0, sourceTime)]);
      }
      if (poses.some((p, i) => i > 0 && p[5] < poses[i - 1][5] - NEAR)) refuse("a clip played backwards");
      media.add(item.id);
      clips.push(plain({ file: item.id, start: from / fps, end: to / fps, ...(item.type === "image" ? { picture: true as const } : {}) }, poses, fps));
    }
  }

  // Titles and captions: one picture for as long as nothing in it changes, and the same one again when it comes back.
  const pictures: FilmPicture[] = [], made = new Map<string, FilmPicture | null>();
  let key = "", since = 0;
  const close = async (n: number) => {
    if (!key) return;
    let p = made.get(key);
    if (p === undefined) {
      if (help.stopped?.()) throw new Error("stopped");
      if (pictures.length >= MOST_PICTURES) refuse("titles that move all the time");
      const drawn = await help.overlayAt(project, since / fps);
      p = drawn && { id: `t${pictures.length}`, ...drawn };
      made.set(key, p);
      if (p) pictures.push(p);
    }
    if (p) clips.push({ file: p.id, start: since / fps, end: n / fps, picture: true, x: p.x, y: p.y, width: p.width, height: p.height });
  };
  for (let n = 0; n < total; n++) {
    const now = overlayKey(help, over, n / fps, n, W, H);
    if (now === key) continue;
    await close(n);
    key = now;
    since = n;
  }
  await close(total);

  return { ok: true, plan: { width: W, height: H, fps, duration: total / fps, ...(bitrate ? { bitrate } : {}), clips }, pictures, media: [...media] };
}

const short = (n: number) => Math.round(n * 1e5) / 1e5;

/** A clip that stays where it is and plays at one speed needs no list of frames. */
function plain(clip: Pick<FilmClip, "file" | "start" | "end" | "picture">, poses: FilmPose[], fps: number): FilmClip {
  const [a] = poses, last = poses[poses.length - 1];
  const speed = poses.length > 1 ? ((last[5] - a[5]) / (poses.length - 1)) * fps : 1;
  const [x, y, width, height, opacity, from] = a;
  const still = poses.every((p, i) => p.every((v, k) => Math.abs(v - (k === 5 ? from + (i / fps) * speed : a[k])) < (k === 5 ? 1e-4 : 1e-3)));
  return {
    ...clip, x: short(x), y: short(y), width: short(width), height: short(height),
    ...(opacity < 1 ? { opacity: short(opacity) } : {}),
    ...(clip.picture ? {} : { from: short(from), ...(Math.abs(speed - 1) > 1e-4 && speed > 0 ? { speed: short(speed) } : {}) }),
    ...(still && (clip.picture || speed > 0) ? {} : { poses: poses.map((p) => p.map(short) as FilmPose) }),
  };
}
