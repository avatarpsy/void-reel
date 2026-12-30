import {
  type TextClip,
  type ShapeClip,
  type SVGClip,
  type StickerClip,
  type Keyframe,
  type EmphasisAnimation,
  titleEngine,
} from "@openreel/core";
import {
  animateTransform, blendOpacityOf, drawBlended, drawGraphic, drawParticles, drawPicture, emphasisAt, graphicPose, hasEffectKeyframes, paintOrder, svgUrl, type Clip,
} from "@openreel/core";

type GraphicClipUnion = ShapeClip | SVGClip | StickerClip;
import { getEffectsBridge, type EffectMoment } from "../../../bridges/effects-bridge";
import type { ClipTransform } from "./types";
import { DEFAULT_TRANSFORM } from "./types";

let lastEffectsLogTime = 0;

export { emphasisAt as applyEmphasisAnimation };

export const getAnimatedTransform = (
  baseTransform: ClipTransform,
  keyframes: Keyframe[] | undefined,
  clipLocalTime: number,
): ClipTransform => animateTransform(baseTransform, keyframes, clipLocalTime);

const fontLoadingPromises = new Map<string, Promise<void>>();

const ensureFontLoaded = async (
  fontFamily: string,
  fontSize: number,
): Promise<void> => {
  const fontKey = `${fontSize}px "${fontFamily}"`;

  if (!fontLoadingPromises.has(fontKey)) {
    const loadPromise = document.fonts.load(fontKey).then(() => {});
    fontLoadingPromises.set(fontKey, loadPromise);
    setTimeout(() => fontLoadingPromises.delete(fontKey), 30000);
  }

  try {
    await Promise.race([
      fontLoadingPromises.get(fontKey),
      new Promise((resolve) => setTimeout(resolve, 100)),
    ]);
  } catch {
    // Font load failed, continue with fallback
  }
};

const renderTextClipToCanvasUnsafe = (
  ctx: CanvasRenderingContext2D,
  textClip: TextClip,
  canvasWidth: number,
  canvasHeight: number,
  time: number,
): void => {
  ensureFontLoaded(textClip.style.fontFamily, textClip.style.fontSize);

  ctx.save();
  try {
    ctx.shadowColor = "transparent";
    titleEngine.drawText(ctx, textClip, canvasWidth, canvasHeight, time - textClip.startTime);
  } finally {
    ctx.restore();
  }
};

// Warn once per clip id — a persistently broken clip would otherwise spam the
// console at 60 fps from the playback loops.
const warnedTextClipIds = new Set<string>();

/**
 * Exception-safe text render. Every caller (paused direct render, fallback
 * render, native + multi-track playback loops) invokes this in a hot path
 * where an uncaught throw either kills the frame's fallback or kills the
 * playback RAF loop outright — the canvas is left black/frozen ("preview
 * went black" bug). One bad clip must only cost its own pixels, never the
 * frame or the loop.
 */
export const renderTextClipToCanvas = (
  ctx: CanvasRenderingContext2D,
  textClip: TextClip,
  canvasWidth: number,
  canvasHeight: number,
  time: number,
): void => {
  try {
    const bare = { ...textClip, blendMode: undefined, blendOpacity: undefined };
    drawBlended(ctx, textClip, canvasWidth, canvasHeight, (c) =>
      renderTextClipToCanvasUnsafe(c as unknown as CanvasRenderingContext2D, bare, canvasWidth, canvasHeight, time));
  } catch (e) {
    const id = String((textClip as { id?: string })?.id ?? "unknown");
    if (!warnedTextClipIds.has(id)) {
      warnedTextClipIds.add(id);
      console.warn(`[canvas-renderers] text clip ${id} failed to render (skipping it):`, e);
    }
  }
};

export const getActiveTextClips = (
  allTextClips: TextClip[],
  currentTime: number,
): TextClip[] => {
  return allTextClips.filter((clip) => {
    const clipEnd = clip.startTime + clip.duration;
    return currentTime >= clip.startTime && currentTime < clipEnd;
  });
};

export const getActiveShapeClips = (
  allShapeClips: GraphicClipUnion[],
  currentTime: number,
): GraphicClipUnion[] => {
  return allShapeClips.filter((clip) => {
    const clipEnd = clip.startTime + clip.duration;
    return currentTime >= clip.startTime && currentTime < clipEnd;
  });
};

const graphicImages = new Map<string, HTMLImageElement>();

let imageLoadCallback: (() => void) | null = null;

export const setImageLoadCallback = (callback: (() => void) | null): void => {
  imageLoadCallback = callback;
};

/** The SVG's or sticker's picture; it repaints the preview when it arrives. */
const graphicImage = (clip: GraphicClipUnion): HTMLImageElement | undefined => {
  if (clip.type === "shape") return undefined;
  const src = clip.type === "svg" ? svgUrl(clip.svgContent) : clip.imageUrl;
  let img = graphicImages.get(src);
  if (!img) {
    img = new Image();
    img.onload = () => imageLoadCallback?.();
    img.src = src;
    graphicImages.set(src, img);
    if (graphicImages.size > 50) graphicImages.delete(graphicImages.keys().next().value!);
  }
  return img;
};

const renderShapeClipToCanvasUnsafe = (
  ctx: CanvasRenderingContext2D,
  clip: GraphicClipUnion,
  canvasWidth: number,
  canvasHeight: number,
  time: number,
): void => {
  const clipLocalTime = time - clip.startTime;
  const transform = graphicPose(clip, clipLocalTime, { width: canvasWidth, height: canvasHeight });
  drawGraphic(ctx, clip, transform, clipLocalTime, canvasWidth, canvasHeight, graphicImage(clip));
};

const warnedShapeClipIds = new Set<string>();

/** Exception-safe shape/SVG/sticker render — same contract as
 *  renderTextClipToCanvas: one bad clip must never kill a frame or a
 *  playback loop (black/frozen preview). */
export const renderShapeClipToCanvas = (
  ctx: CanvasRenderingContext2D,
  clip: GraphicClipUnion,
  canvasWidth: number,
  canvasHeight: number,
  time: number,
): void => {
  try {
    const bare = { ...clip, blendMode: undefined, blendOpacity: undefined };
    drawBlended(ctx, clip, canvasWidth, canvasHeight, (c) =>
      renderShapeClipToCanvasUnsafe(c as unknown as CanvasRenderingContext2D, bare, canvasWidth, canvasHeight, time));
  } catch (e) {
    const id = String((clip as { id?: string })?.id ?? "unknown");
    if (!warnedShapeClipIds.has(id)) {
      warnedShapeClipIds.add(id);
      console.warn(`[canvas-renderers] graphic clip ${id} failed to render (skipping it):`, e);
    }
  }
};

export const drawFrameWithTransform = (
  ctx: CanvasRenderingContext2D,
  frame: ImageBitmap | OffscreenCanvas | HTMLCanvasElement | HTMLVideoElement,
  transform: ClipTransform | undefined,
  canvasWidth: number,
  canvasHeight: number,
  blendMode?: string,
): void =>
  drawPicture(
    ctx, frame, transform, canvasWidth, canvasHeight,
    // CSS and canvas blend names line up 1:1 with ours.
    blendMode && blendMode !== "normal" ? (blendMode as GlobalCompositeOperation) : undefined,
  );

// ─────────────────────────────────────────────────────────────────────────
// compositeTracksToCtx — THE single z-order painter.
//
// One implementation of the painter's algorithm shared by every preview path
// (paused/scrub, native playback, multi-track) AND intended to back export.
// It is PURE PAINTING: the caller pre-resolves every clip's frame (decode +
// effects, both async) and hands them in via `frameProvider` (synchronous
// lookup). The caller also owns the clear color, previewScale transform, and
// the blit — this function only draws already-ready frames onto the ctx.
//
// Ordering is the CANONICAL export order (packages/core video-engine): overlay
// tracks (text/graphics) composite ABOVE pixel tracks (video/image); within a
// layer, higher track index is further back (drawn first). This makes the
// preview match the exported MP4 and fixes the "captions show in preview but
// not in export" class of bugs.
// ─────────────────────────────────────────────────────────────────────────
export interface CompositorClip {
  id: string;
  mediaId: string;
  startTime: number;
  duration: number;
  inPoint?: number;
  transform?: ClipTransform;
  keyframes?: Keyframe[];
  emphasisAnimation?: EmphasisAnimation;
  blendMode?: string;
  blendOpacity?: number;
  effects?: Clip["effects"];
}
export interface CompositorTrack {
  id: string;
  type: string;
  hidden?: boolean;
  clips: CompositorClip[];
}
export type FrameProvider = (
  clip: CompositorClip,
  mediaTime: number,
) => ImageBitmap | HTMLVideoElement | HTMLCanvasElement | OffscreenCanvas | null;

export interface CompositeOpts {
  tracks: CompositorTrack[];
  time: number; // absolute timeline playhead
  canvasWidth: number; // PROJECT dims (not previewScale dims)
  canvasHeight: number;
  frameProvider: FrameProvider;
  textClips: TextClip[]; // already time-filtered by the caller
  shapeClips: GraphicClipUnion[]; // already time-filtered by the caller
  /** Override source-media time (speed/reverse). Default: inPoint + local. */
  getSourceMediaTime?: (clip: CompositorClip, clipLocalTime: number) => number;
}

export const compositeTracksToCtx = (
  ctx: CanvasRenderingContext2D,
  opts: CompositeOpts,
): void => {
  const {
    tracks, time, canvasWidth, canvasHeight,
    frameProvider, textClips, shapeClips, getSourceMediaTime,
  } = opts;

  for (const { track } of paintOrder(tracks, time)) {
    if (track.type === "video" || track.type === "image") {
      for (const clip of track.clips) {
        if (!(time >= clip.startTime && time < clip.startTime + clip.duration)) continue;
        const clipLocalTime = time - clip.startTime;
        const mediaTime = getSourceMediaTime
          ? getSourceMediaTime(clip, clipLocalTime)
          : (clip.inPoint || 0) + clipLocalTime;
        const frame = frameProvider(clip, mediaTime);
        if (!frame) continue;
        let transform = getAnimatedTransform(
          (clip.transform as ClipTransform) || DEFAULT_TRANSFORM,
          clip.keyframes,
          clipLocalTime,
        );
        if (clip.emphasisAnimation && clip.emphasisAnimation.type !== "none") {
          const e = emphasisAt(clip.emphasisAnimation, clipLocalTime);
          transform = {
            ...transform,
            opacity: transform.opacity * e.opacity,
            scale: {
              x: transform.scale.x * e.scale * e.scaleX,
              y: transform.scale.y * e.scale * e.scaleY,
            },
            position: {
              x: transform.position.x + e.offsetX * canvasWidth,
              y: transform.position.y + e.offsetY * canvasHeight,
            },
            rotation: transform.rotation + e.rotation,
          };
        }
        transform = { ...transform, opacity: transform.opacity * blendOpacityOf(clip) };
        drawFrameWithTransform(ctx, frame, transform, canvasWidth, canvasHeight, clip.blendMode);
      }
    } else if (track.type === "graphics") {
      for (const sc of shapeClips) {
        if ((sc as { trackId?: string }).trackId === track.id) {
          renderShapeClipToCanvas(ctx, sc, canvasWidth, canvasHeight, time);
        }
      }
    } else if (track.type === "text") {
      for (const tc of textClips) {
        if ((tc as { trackId?: string }).trackId === track.id) {
          renderTextClipToCanvas(ctx, tc, canvasWidth, canvasHeight, time);
        }
      }
    }
  }
  drawParticles(ctx, tracks, [...textClips, ...shapeClips], time, canvasWidth, canvasHeight);
};

export const applyEffectsToFrame = async (
  clipId: string,
  frame: ImageBitmap,
  /** The clip's keyframes and its local time, so animated effects play here
   *  exactly as they export (`animateEffects`). */
  animation?: EffectMoment,
): Promise<ImageBitmap> => {
  try {
    let processedFrame = frame;

    const effectsBridge = getEffectsBridge();
    const isInit = effectsBridge.isInitialized();
    if (!isInit) {
      return processedFrame;
    }

    const effects = effectsBridge.getEffects(clipId);
    const colorGrading = effectsBridge.getColorGrading(clipId);

    const now = Date.now();
    if (now - lastEffectsLogTime > 5000) {
      lastEffectsLogTime = now;
    }

    const enabledEffects = effects.filter((e) => e.enabled);
    if (enabledEffects.length > 0 || (animation && hasEffectKeyframes(animation.keyframes))) {
      try {
        const effectsResult = await effectsBridge.processEffects(
          clipId,
          processedFrame,
          animation,
        );
        if (
          effectsResult.image &&
          effectsResult.image.width > 0 &&
          effectsResult.image.height > 0
        ) {
          processedFrame = effectsResult.image;
        }
      } catch {}
    }

    if (Object.keys(colorGrading).length > 0) {
      try {
        const colorGradingResult = await effectsBridge.processColorGrading(
          clipId,
          processedFrame,
        );
        if (
          colorGradingResult.image &&
          colorGradingResult.image.width > 0 &&
          colorGradingResult.image.height > 0
        ) {
          processedFrame = colorGradingResult.image;
        }
      } catch {}
    }

    return processedFrame;
  } catch {
    return frame;
  }
};

