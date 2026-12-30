import {
  textAnimationEngine,
  type TextClip,
  type ShapeClip,
  type SVGClip,
  type StickerClip,
  getBackgroundRemovalEngine,
  type Keyframe,
  type EmphasisAnimation,
  renderCaptionWordHighlight,
  wrapTextToWidth,
} from "@openreel/core";
import {
  animateTransform, blendOpacityOf, drawBlended, drawGraphic, drawPicture, emphasisAt, graphicPose, hasEffectKeyframes, svgUrl,
} from "@openreel/core";
import * as THREE from "three";

type GraphicClipUnion = ShapeClip | SVGClip | StickerClip;
import { getEffectsBridge, type EffectMoment } from "../../../bridges/effects-bridge";
import type { ClipTransform } from "./types";
import { DEFAULT_TRANSFORM } from "./types";
import { ThreeJSLayerRenderer } from "./threejs-layer-renderer";

let lastEffectsLogTime = 0;
let threeJSRenderer: ThreeJSLayerRenderer | null = null;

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
  const clipLocalTime = time - textClip.startTime;
  const animatedState = textAnimationEngine.getAnimatedState(
    textClip,
    clipLocalTime,
  );
  let { opacity, transform, style, visibleText, characterStates } =
    animatedState;

  if (opacity <= 0 || visibleText.length === 0) {
    return;
  }

  if (
    textClip.emphasisAnimation &&
    textClip.emphasisAnimation.type !== "none"
  ) {
    const emphasisState = emphasisAt(
      textClip.emphasisAnimation,
      clipLocalTime,
    );
    opacity = opacity * emphasisState.opacity;
    transform = {
      ...transform,
      scale: {
        x: transform.scale.x * emphasisState.scale * emphasisState.scaleX,
        y: transform.scale.y * emphasisState.scale * emphasisState.scaleY,
      },
      position: {
        x: transform.position.x + emphasisState.offsetX,
        y: transform.position.y + emphasisState.offsetY,
      },
      rotation: transform.rotation + emphasisState.rotation,
    };
  }

  // A 3D turn needs THREE.js; Canvas 2D has no perspective. Blend modes are
  // the caller's (drawBlended).
  const has3DTransforms =
    transform.rotate3d &&
    (transform.rotate3d.x !== 0 || transform.rotate3d.y !== 0);

  if (has3DTransforms) {
    // Lazy-initialize THREE.js renderer (reused for all 3D text rendering)
    if (!threeJSRenderer) {
      threeJSRenderer = new ThreeJSLayerRenderer(canvasWidth, canvasHeight);
    }

    if (
      threeJSRenderer.canvas.width !== canvasWidth ||
      threeJSRenderer.canvas.height !== canvasHeight
    ) {
      threeJSRenderer.resize(canvasWidth, canvasHeight);
    }

    threeJSRenderer.clear();

    const animatedTextClip: TextClip = {
      ...textClip,
      text: visibleText,
      style: style,
      transform: {
        ...transform,
        opacity: opacity,
      },
    };

    const mesh = threeJSRenderer.renderTextClip(
      animatedTextClip,
      canvasWidth,
      canvasHeight,
    );
    if (mesh) {
      threeJSRenderer.getScene().add(mesh);
      const threeCanvas = threeJSRenderer.render();
      ctx.drawImage(threeCanvas, 0, 0);
    }
    return;
  }

  ensureFontLoaded(style.fontFamily, style.fontSize);

  ctx.save();
  // finally-restore (bottom of function): a throw mid-render must never leak
  // the translate/rotate/alpha into the caller's ctx — a leaked transform
  // makes every subsequent layer draw offscreen, which reads as a dead
  // preview even though the loop is alive.
  try {

  const posX = transform.position.x * canvasWidth;
  const posY = transform.position.y * canvasHeight;

  ctx.translate(posX, posY);
  ctx.rotate((transform.rotation * Math.PI) / 180);
  ctx.scale(transform.scale.x, transform.scale.y);
  ctx.globalAlpha = opacity;

  const fontWeight =
    typeof style.fontWeight === "number"
      ? style.fontWeight
      : style.fontWeight === "bold"
        ? 700
        : 400;
  ctx.font = `${style.fontStyle} ${fontWeight} ${style.fontSize}px "${style.fontFamily}"`;
  ctx.textAlign = style.textAlign as CanvasTextAlign;
  ctx.textBaseline = "middle";

  if (style.shadowColor && style.shadowBlur) {
    ctx.shadowColor = style.shadowColor;
    ctx.shadowBlur = style.shadowBlur;
    ctx.shadowOffsetX = style.shadowOffsetX || 0;
    ctx.shadowOffsetY = style.shadowOffsetY || 0;
  }

  // Fit the frame — same rule as the export renderer (TitleEngine.renderText).
  if (!(textClip.captionWords && textClip.captionWords.length > 0)) {
    const sx = Math.max(0.01, Math.abs(transform.scale.x));
    visibleText = wrapTextToWidth((s) => ctx.measureText(s).width, visibleText, (canvasWidth * 0.9) / sx);
  }
  const lines = visibleText.split("\n");
  const lineHeight = style.fontSize * style.lineHeight;
  const totalHeight = lines.length * lineHeight;
  let startY = -totalHeight / 2 + lineHeight / 2;

  if (style.verticalAlign === "top") {
    startY = 0;
  } else if (style.verticalAlign === "bottom") {
    startY = -totalHeight;
  }

  if (characterStates && characterStates.length > 0) {
    // Render text with per-character animations (rotation, scale, opacity, offset)
    // Each character is transformed around its center before drawing
    let charIdx = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const y = startY + i * lineHeight;
      let xOffset = 0;

      const lineWidth = ctx.measureText(line).width;
      const startX =
        style.textAlign === "center"
          ? -lineWidth / 2
          : style.textAlign === "right"
            ? -lineWidth
            : 0;

      for (const char of line) {
        if (charIdx < characterStates.length) {
          const charState = characterStates[charIdx];
          const charWidth = ctx.measureText(char).width;

          ctx.save();
          ctx.globalAlpha = opacity * charState.opacity;
          // Translate to character center, apply transforms, then draw at origin
          ctx.translate(
            startX + xOffset + charState.offsetX + charWidth / 2,
            y + charState.offsetY,
          );
          ctx.rotate((charState.rotation * Math.PI) / 180);
          ctx.scale(charState.scale, charState.scale);

          if (style.strokeColor && style.strokeWidth) {
            ctx.strokeStyle = style.strokeColor;
            ctx.lineWidth = style.strokeWidth;
            ctx.strokeText(char, 0, 0);
          }
          ctx.fillStyle = style.color;
          ctx.fillText(char, 0, 0);
          ctx.restore();

          xOffset += charWidth;
        }
        charIdx++;
      }
      charIdx++;
    }
  } else if (
    textClip.captionWords &&
    textClip.captionWords.length > 0 &&
    textClip.captionHighlight !== false
  ) {
    // Kinetic caption: phrase drawn word-by-word, active word highlighted +
    // scaled in sync with speech. Shared renderer keeps preview == export.
    renderCaptionWordHighlight(ctx, textClip.captionWords, clipLocalTime, {
      color: style.color,
      highlightColor: textClip.captionHighlightColor || "#FFE600",
      strokeColor: style.strokeColor,
      strokeWidth: style.strokeWidth,
      fontSize: style.fontSize,
      centerY: startY,
      canvasWidth,
      backgroundColor: style.backgroundColor,
      animationStyle: textClip.captionAnimation,
    });
  } else {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const y = startY + i * lineHeight;

      if (style.backgroundColor) {
        const metrics = ctx.measureText(line);
        const bgWidth = metrics.width + 20;
        const bgHeight = lineHeight;
        ctx.fillStyle = style.backgroundColor;
        ctx.fillRect(-bgWidth / 2, y - bgHeight / 2, bgWidth, bgHeight);
      }

      if (style.strokeColor && style.strokeWidth) {
        ctx.strokeStyle = style.strokeColor;
        ctx.lineWidth = style.strokeWidth;
        ctx.strokeText(line, 0, y);
      }

      ctx.fillStyle = style.color;
      ctx.fillText(line, 0, y);
    }
  }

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
  const transform = graphicPose(clip, clipLocalTime);
  // For the 3D renderer, which reads the pose off the clip.
  const transformedClip = { ...clip, transform } as GraphicClipUnion;

  const has3DTransforms =
    transformedClip.transform.rotate3d &&
    (transformedClip.transform.rotate3d.x !== 0 ||
      transformedClip.transform.rotate3d.y !== 0);

  if (has3DTransforms) {
    if (!threeJSRenderer) {
      threeJSRenderer = new ThreeJSLayerRenderer(canvasWidth, canvasHeight);
    }

    if (
      threeJSRenderer.canvas.width !== canvasWidth ||
      threeJSRenderer.canvas.height !== canvasHeight
    ) {
      threeJSRenderer.resize(canvasWidth, canvasHeight);
    }

    threeJSRenderer.clear();

    let mesh: THREE.Mesh | null = null;
    if (transformedClip.type === "svg") {
      mesh = threeJSRenderer.renderSVGClip(
        transformedClip as SVGClip,
        canvasWidth,
        canvasHeight,
      );
    } else if (
      transformedClip.type === "sticker" ||
      transformedClip.type === "emoji"
    ) {
      mesh = threeJSRenderer.renderStickerClip(
        transformedClip as StickerClip,
        canvasWidth,
        canvasHeight,
      );
    } else {
      mesh = threeJSRenderer.renderShapeClip(
        transformedClip as ShapeClip,
        canvasWidth,
        canvasHeight,
      );
    }

    if (mesh) {
      threeJSRenderer.getScene().add(mesh);
      const threeCanvas = threeJSRenderer.render();
      ctx.drawImage(threeCanvas, 0, 0);
    }
    return;
  }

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

const overlayRank = (t: string): number => (t === "text" || t === "graphics" ? 1 : 0);

export const compositeTracksToCtx = (
  ctx: CanvasRenderingContext2D,
  opts: CompositeOpts,
): void => {
  const {
    tracks, time, canvasWidth, canvasHeight,
    frameProvider, textClips, shapeClips, getSourceMediaTime,
  } = opts;

  const renderable = tracks
    .map((track, originalIndex) => ({ track, originalIndex }))
    .filter(
      ({ track }) =>
        (track.type === "video" ||
          track.type === "image" ||
          track.type === "text" ||
          track.type === "graphics") &&
        !track.hidden,
    )
    .sort((a, b) => {
      const d = overlayRank(a.track.type) - overlayRank(b.track.type);
      return d !== 0 ? d : b.originalIndex - a.originalIndex;
    });

  for (const { track } of renderable) {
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

    const bgEngine = getBackgroundRemovalEngine();
    if (bgEngine && bgEngine.isInitialized()) {
      const settings = bgEngine.getSettings(clipId);
      if (settings.enabled) {
        try {
          const bgResult = await bgEngine.processFrame(
            clipId,
            processedFrame,
            processedFrame.width,
            processedFrame.height,
          );
          if (bgResult && bgResult.width > 0 && bgResult.height > 0) {
            processedFrame = bgResult;
          }
        } catch {}
      }
    }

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

