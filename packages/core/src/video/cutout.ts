/**
 * BACKGROUND REMOVAL IN THE VIDEO EDITOR. The matte is worked out once (package
 * `cutout`) and kept as a media item of the project: a black and white video of
 * the same moments, or a picture. Here every renderer reads it, tied to the
 * SOURCE's time, so a trim, split, speed change or copy uses the same one.
 */
import type { Effect } from "../types/timeline";
import type { CutoutRecord, MediaItem } from "../types/project";
import { PLAYING_POOL, PlayingFrames } from "../media/mediabunny-engine";
import type { MaskParams } from "./picture-effects";
import { paintCutout, type CutoutParams } from "./cutout-paint";

export * from "./cutout-paint";

/** The moment of a clip being drawn, put on its cutout by `animateEffects`. */
export interface CutoutMoment {
  clipId?: string;
  sourceTime?: number;
  /** This is the second painting of the clip (`paintsTwice`). */
  subject?: boolean;
}

type MediaSource = (mediaId: string) => { item: MediaItem; bytes: () => Promise<Blob | null> } | null;
let mediaOf: MediaSource = () => null;
/** The app says once where the project's media is. */
export function setCutoutMedia(source: MediaSource): void {
  mediaOf = source;
}

const OPEN_MATTES = 6;
const videos = new Map<string, Promise<PlayingFrames | null>>();
const pictures = new Map<string, Promise<ImageBitmap | null>>();

function keepNewest<T>(map: Map<string, Promise<T | null>>, key: string, make: () => Promise<T | null>, drop: (value: T) => void): Promise<T | null> {
  const had = map.get(key);
  const value = had ?? make().catch(() => null).then((v) => { if (!v) map.delete(key); return v; });
  map.delete(key);
  map.set(key, value);
  for (const [old, gone] of map) {
    if (map.size <= OPEN_MATTES) break;
    map.delete(old);
    void gone.then((v) => v && drop(v));
  }
  return value;
}

const pictureOf = (mediaId: string) =>
  keepNewest(pictures, mediaId, async () => {
    const blob = await mediaOf(mediaId)?.bytes();
    return blob ? createImageBitmap(blob) : null;
  }, (bitmap) => bitmap.close());

async function openMatte(blob: Blob): Promise<PlayingFrames | null> {
  const { ALL_FORMATS, BlobSource, CanvasSink, Input } = await import("mediabunny");
  const track = await new Input({ source: new BlobSource(blob), formats: ALL_FORMATS }).getPrimaryVideoTrack();
  return track ? new PlayingFrames(() => new CanvasSink(track, { poolSize: PLAYING_POOL })) : null;
}

/** The matte for this moment, or null when there is none. */
async function matteAt(params: Partial<CutoutParams> & CutoutMoment): Promise<CanvasImageSource | null> {
  const { matteId, clipId = "", sourceTime = 0 } = params;
  const media = matteId ? mediaOf(matteId) : null;
  if (!media) return null;
  if (media.item.type === "image") return pictureOf(matteId!);
  const { from = 0, to = Infinity } = media.item.metadata.cutout ?? {};
  if (!coversMoment({ from, to }, sourceTime)) return null;
  // One reader for each clip: two halves of a split may be on screen together.
  const frames = await keepNewest(videos, `${clipId}:${matteId}`, async () => {
    const blob = await media.bytes();
    return blob ? openMatte(blob) : null;
  }, (reader) => reader.close());
  const frame = await frames?.getCanvas(Math.min(Math.max(0, sourceTime - from), Math.max(0, to - from - 1e-3)));
  return frame?.canvas ?? null;
}

/** A frame's length of slack: the ends of a clip rarely sit exactly on a frame. */
const SLACK = 0.05;

export function coversMoment({ from, to }: Pick<CutoutRecord, "from" | "to">, sourceTime: number): boolean {
  return sourceTime >= from - SLACK && sourceTime <= to + SLACK;
}

/** Ties a cutout to the clip and the moment of the source on screen. */
export function placeCutouts(effects: Effect[], clipId: string, sourceTime: number): Effect[] {
  return effects.map((e) => (e.type === "cutout" ? { ...e, params: { ...e.params, clipId, sourceTime } } : e));
}

/** The clip's picture without its background, at the moment `placeCutouts` gave it. */
export async function drawCutout(
  picture: ImageBitmap | OffscreenCanvas,
  params: Partial<CutoutParams> & CutoutMoment,
  masks: MaskParams[],
): Promise<ImageBitmap | OffscreenCanvas> {
  if (params.mode === "original" && !params.subject) return picture;
  const matte = await matteAt(params);
  if (!matte) return params.subject ? new OffscreenCanvas(picture.width, picture.height) : picture;
  if (params.subject) return paintCutout(picture, matte, { ...params, mode: "transparent" }, masks);
  const behind = params.mode === "image" && params.backgroundImageId ? await pictureOf(params.backgroundImageId) : null;
  return paintCutout(picture, matte, params, masks, behind);
}
