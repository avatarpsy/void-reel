import {
  textAnimationEngine,
  type TextClip,
  type ShapeClip,
  type SVGClip,
  type StickerClip,
  getBackgroundRemovalEngine,
  AnimationEngine,
  type Keyframe,
  type EmphasisAnimation,
  renderCaptionWordHighlight,
  wrapTextToWidth,
} from "@openreel/core";
import { blendOpacityOf, drawBlended, hasEffectKeyframes } from "@openreel/core";
import * as THREE from "three";

type GraphicClipUnion = ShapeClip | SVGClip | StickerClip;
import { getEffectsBridge } from "../../../bridges/effects-bridge";
import type { ClipTransform } from "./types";
import { DEFAULT_TRANSFORM } from "./types";
import { ThreeJSLayerRenderer } from "./threejs-layer-renderer";

let lastEffectsLogTime = 0;
let threeJSRenderer: ThreeJSLayerRenderer | null = null;
const animationEngine = new AnimationEngine();

interface EmphasisState {
  opacity: number;
  scale: number;
  scaleX: number;
  scaleY: number;
  offsetX: number;
  offsetY: number;
  rotation: number;
}

const DEFAULT_EMPHASIS_STATE: EmphasisState = {
  opacity: 1,
  scale: 1,
  scaleX: 1,
  scaleY: 1,
  offsetX: 0,
  offsetY: 0,
  rotation: 0,
};

export const applyEmphasisAnimation = (
  animation: EmphasisAnimation,
  time: number,
): EmphasisState => {
  const { type, speed, intensity, loop, startTime, animationDuration } =
    animation;

  const animStart = startTime ?? 0;
  if (time < animStart) {
    return DEFAULT_EMPHASIS_STATE;
  }

  if (animationDuration !== undefined && animationDuration > 0) {
    const animEnd = animStart + animationDuration;
    if (time > animEnd) {
      return DEFAULT_EMPHASIS_STATE;
    }
  }

  const adjustedTime = time - animStart;
  const cycleTime = loop
    ? (adjustedTime * speed) % 1
    : Math.min(adjustedTime * speed, 1);
  const t = cycleTime * Math.PI * 2;

  switch (type) {
    case "pulse": {
      const pulseScale = 1 + Math.sin(t) * 0.1 * intensity;
      return {
        opacity: 1,
        scale: pulseScale,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
        rotation: 0,
      };
    }

    case "shake": {
      const shakeX = Math.sin(t * 5) * 0.02 * intensity;
      const shakeY = Math.cos(t * 5) * 0.02 * intensity;
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: shakeX,
        offsetY: shakeY,
        rotation: 0,
      };
    }

    case "bounce": {
      const bounceY = Math.abs(Math.sin(t)) * -0.05 * intensity;
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: bounceY,
        rotation: 0,
      };
    }

    case "float": {
      const floatY = Math.sin(t) * 0.03 * intensity;
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: floatY,
        rotation: 0,
      };
    }

    case "spin": {
      const spinRotation = cycleTime * 360 * intensity;
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
        rotation: spinRotation,
      };
    }

    case "flash": {
      const flashOpacity = 0.5 + Math.abs(Math.sin(t)) * 0.5;
      return {
        opacity: flashOpacity,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
        rotation: 0,
      };
    }

    case "heartbeat": {
      const phase = cycleTime * 4;
      let heartScale = 1;
      if (phase < 1)
        heartScale = 1 + 0.15 * intensity * Math.sin(phase * Math.PI);
      else if (phase < 2)
        heartScale = 1 + 0.1 * intensity * Math.sin((phase - 1) * Math.PI);
      return {
        opacity: 1,
        scale: heartScale,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
        rotation: 0,
      };
    }

    case "swing": {
      const swingRotation = Math.sin(t) * 15 * intensity;
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
        rotation: swingRotation,
      };
    }

    case "wobble": {
      const wobbleRotation = Math.sin(t * 3) * 5 * intensity;
      const wobbleX = Math.sin(t) * 0.02 * intensity;
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: wobbleX,
        offsetY: 0,
        rotation: wobbleRotation,
      };
    }

    case "jello": {
      const jelloScaleX = 1 + Math.sin(t * 2) * 0.1 * intensity;
      const jelloScaleY = 1 - Math.sin(t * 2) * 0.1 * intensity;
      return {
        opacity: 1,
        scale: 1,
        scaleX: jelloScaleX,
        scaleY: jelloScaleY,
        offsetX: 0,
        offsetY: 0,
        rotation: 0,
      };
    }

    case "rubber-band": {
      const rubberScaleX = 1 + Math.sin(t) * 0.2 * intensity;
      const rubberScaleY = 1 - Math.sin(t) * 0.1 * intensity;
      return {
        opacity: 1,
        scale: 1,
        scaleX: rubberScaleX,
        scaleY: rubberScaleY,
        offsetX: 0,
        offsetY: 0,
        rotation: 0,
      };
    }

    case "tada": {
      const tadaRotation = Math.sin(t * 4) * 10 * intensity;
      const tadaScale = 1 + Math.sin(t * 2) * 0.1 * intensity;
      return {
        opacity: 1,
        scale: tadaScale,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
        rotation: tadaRotation,
      };
    }

    case "vibrate": {
      const vibrateX = (Math.random() - 0.5) * 0.02 * intensity;
      const vibrateY = (Math.random() - 0.5) * 0.02 * intensity;
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: vibrateX,
        offsetY: vibrateY,
        rotation: 0,
      };
    }

    case "flicker": {
      const flickerOpacity = Math.random() > 0.1 ? 1 : 0.3;
      return {
        opacity: flickerOpacity,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
        rotation: 0,
      };
    }

    case "glow": {
      const glowScale = 1 + Math.sin(t) * 0.05 * intensity;
      const glowOpacity = 0.8 + Math.sin(t) * 0.2;
      return {
        opacity: glowOpacity,
        scale: glowScale,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
        rotation: 0,
      };
    }

    case "breathe": {
      const breatheScale = 1 + Math.sin(t * 0.5) * 0.08 * intensity;
      return {
        opacity: 1,
        scale: breatheScale,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
        rotation: 0,
      };
    }

    case "wave": {
      const waveY = Math.sin(t + time * 2) * 0.03 * intensity;
      const waveRotation = Math.sin(t) * 5 * intensity;
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: waveY,
        rotation: waveRotation,
      };
    }

    case "tilt": {
      const tiltRotation = Math.sin(t * 0.5) * 10 * intensity;
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
        rotation: tiltRotation,
      };
    }

    case "zoom-pulse": {
      const zoomScale = 1 + Math.sin(t) * 0.15 * intensity;
      return {
        opacity: 1,
        scale: zoomScale,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
        rotation: 0,
      };
    }

    case "focus-zoom": {
      const focusPoint = animation.focusPoint || { x: 0.5, y: 0.5 };
      const zoomAmount = animation.zoomScale || 1.5;
      const holdDuration = animation.holdDuration || 0.3;
      const zoomInPhase = 0.3;
      const zoomOutPhase = 1 - holdDuration - zoomInPhase;

      let focusScale = 1;
      let focusOffsetX = 0;
      let focusOffsetY = 0;

      if (cycleTime < zoomInPhase) {
        const zoomProgress = cycleTime / zoomInPhase;
        const eased = 1 - Math.pow(1 - zoomProgress, 3);
        focusScale = 1 + (zoomAmount - 1) * eased * intensity;
        focusOffsetX = (0.5 - focusPoint.x) * (focusScale - 1);
        focusOffsetY = (0.5 - focusPoint.y) * (focusScale - 1);
      } else if (cycleTime < zoomInPhase + holdDuration) {
        focusScale = zoomAmount * intensity;
        focusOffsetX = (0.5 - focusPoint.x) * (focusScale - 1);
        focusOffsetY = (0.5 - focusPoint.y) * (focusScale - 1);
      } else {
        const zoomOutProgress =
          (cycleTime - zoomInPhase - holdDuration) / zoomOutPhase;
        const eased = Math.pow(zoomOutProgress, 3);
        focusScale = zoomAmount - (zoomAmount - 1) * eased * intensity;
        focusOffsetX = (0.5 - focusPoint.x) * (focusScale - 1);
        focusOffsetY = (0.5 - focusPoint.y) * (focusScale - 1);
      }

      return {
        opacity: 1,
        scale: focusScale,
        scaleX: 1,
        scaleY: 1,
        offsetX: focusOffsetX,
        offsetY: focusOffsetY,
        rotation: 0,
      };
    }

    case "pan-left": {
      const panLeftX = -cycleTime * 0.2 * intensity;
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: panLeftX,
        offsetY: 0,
        rotation: 0,
      };
    }

    case "pan-right": {
      const panRightX = cycleTime * 0.2 * intensity;
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: panRightX,
        offsetY: 0,
        rotation: 0,
      };
    }

    case "pan-up": {
      const panUpY = -cycleTime * 0.2 * intensity;
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: panUpY,
        rotation: 0,
      };
    }

    case "pan-down": {
      const panDownY = cycleTime * 0.2 * intensity;
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: panDownY,
        rotation: 0,
      };
    }

    case "ken-burns": {
      const kbZoom = 1 + cycleTime * 0.3 * intensity;
      const kbX = cycleTime * 0.1 * intensity;
      const kbY = cycleTime * 0.05 * intensity;
      return {
        opacity: 1,
        scale: kbZoom,
        scaleX: 1,
        scaleY: 1,
        offsetX: kbX,
        offsetY: kbY,
        rotation: 0,
      };
    }

    case "none":
    default:
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
        rotation: 0,
      };
  }
};

export const getAnimatedTransform = (
  baseTransform: ClipTransform,
  keyframes: Keyframe[] | undefined,
  clipLocalTime: number,
): ClipTransform => {
  if (!keyframes || keyframes.length === 0) {
    return baseTransform;
  }

  const result: ClipTransform = { ...baseTransform };

  // Group keyframes by property to efficiently interpolate each transform component
  const posXKeyframes = keyframes.filter((kf) => kf.property === "position.x");
  const posYKeyframes = keyframes.filter((kf) => kf.property === "position.y");
  const scaleXKeyframes = keyframes.filter((kf) => kf.property === "scale.x");
  const scaleYKeyframes = keyframes.filter((kf) => kf.property === "scale.y");
  const rotationKeyframes = keyframes.filter(
    (kf) => kf.property === "rotation",
  );
  const opacityKeyframes = keyframes.filter((kf) => kf.property === "opacity");

  if (posXKeyframes.length > 0) {
    const { value } = animationEngine.getValueAtTime(
      posXKeyframes,
      clipLocalTime,
    );
    if (typeof value === "number") {
      result.position = { ...result.position, x: value };
    }
  }

  if (posYKeyframes.length > 0) {
    const { value } = animationEngine.getValueAtTime(
      posYKeyframes,
      clipLocalTime,
    );
    if (typeof value === "number") {
      result.position = { ...result.position, y: value };
    }
  }

  if (scaleXKeyframes.length > 0) {
    const { value } = animationEngine.getValueAtTime(
      scaleXKeyframes,
      clipLocalTime,
    );
    if (typeof value === "number") {
      result.scale = { ...result.scale, x: value };
    }
  }

  if (scaleYKeyframes.length > 0) {
    const { value } = animationEngine.getValueAtTime(
      scaleYKeyframes,
      clipLocalTime,
    );
    if (typeof value === "number") {
      result.scale = { ...result.scale, y: value };
    }
  }

  if (rotationKeyframes.length > 0) {
    const { value } = animationEngine.getValueAtTime(
      rotationKeyframes,
      clipLocalTime,
    );
    if (typeof value === "number") {
      result.rotation = value;
    }
  }

  if (opacityKeyframes.length > 0) {
    const { value } = animationEngine.getValueAtTime(
      opacityKeyframes,
      clipLocalTime,
    );
    if (typeof value === "number") {
      result.opacity = value;
    }
  }

  return result;
};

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
    const emphasisState = applyEmphasisAnimation(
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

const svgImageCache = new Map<string, HTMLImageElement>();
const stickerImageCache = new Map<string, HTMLImageElement>();

let imageLoadCallback: (() => void) | null = null;

export const setImageLoadCallback = (callback: (() => void) | null): void => {
  imageLoadCallback = callback;
};

const renderStickerClip = (
  ctx: CanvasRenderingContext2D,
  stickerClip: StickerClip,
  canvasWidth: number,
  canvasHeight: number,
  currentTime: number,
): void => {
  const { imageUrl, transform, keyframes } = stickerClip;

  const clipLocalTime = currentTime - stickerClip.startTime;
  const animatedTransform =
    keyframes && keyframes.length > 0
      ? getAnimatedTransform(transform, keyframes, clipLocalTime)
      : transform;

  ctx.save();

  const posX = animatedTransform.position.x * canvasWidth;
  const posY = animatedTransform.position.y * canvasHeight;

  ctx.translate(posX, posY);
  ctx.rotate((animatedTransform.rotation * Math.PI) / 180);
  ctx.globalAlpha = animatedTransform.opacity;

  let img = stickerImageCache.get(imageUrl);
  if (!img) {
    img = new Image();
    img.onload = () => imageLoadCallback?.();
    img.src = imageUrl;
    stickerImageCache.set(imageUrl, img);
  }

  if (img.complete && img.naturalHeight !== 0) {
    const imgWidth = img.naturalWidth;
    const imgHeight = img.naturalHeight;
    const scaleX = animatedTransform.scale.x;
    const scaleY = animatedTransform.scale.y;

    const anchorX = animatedTransform.anchor?.x ?? 0.5;
    const anchorY = animatedTransform.anchor?.y ?? 0.5;

    if (animatedTransform.crop) {
      const sx = animatedTransform.crop.x * imgWidth;
      const sy = animatedTransform.crop.y * imgHeight;
      const sWidth = animatedTransform.crop.width * imgWidth;
      const sHeight = animatedTransform.crop.height * imgHeight;

      ctx.drawImage(
        img,
        sx,
        sy,
        sWidth,
        sHeight,
        -sWidth * scaleX * anchorX,
        -sHeight * scaleY * anchorY,
        sWidth * scaleX,
        sHeight * scaleY,
      );
    } else {
      ctx.drawImage(
        img,
        -imgWidth * scaleX * anchorX,
        -imgHeight * scaleY * anchorY,
        imgWidth * scaleX,
        imgHeight * scaleY,
      );
    }
  }

  ctx.restore();
};

const renderSVGClip = (
  ctx: CanvasRenderingContext2D,
  svgClip: SVGClip,
  canvasWidth: number,
  canvasHeight: number,
  currentTime: number,
): void => {
  const {
    svgContent,
    viewBox,
    colorStyle,
    entryAnimation,
    exitAnimation,
  } = svgClip;

  const clipLocalTime = currentTime - svgClip.startTime;

  let transform = svgClip.transform;
  if (svgClip.keyframes && svgClip.keyframes.length > 0) {
    transform = getAnimatedTransform(svgClip.transform, svgClip.keyframes, clipLocalTime);
  }

  ctx.save();

  const posX = transform.position.x * canvasWidth;
  const posY = transform.position.y * canvasHeight;

  ctx.translate(posX, posY);
  ctx.rotate((transform.rotation * Math.PI) / 180);

  let animationScale = { x: transform.scale.x, y: transform.scale.y };
  let animationOpacity = transform.opacity;
  let animationTranslateX = 0;
  let animationTranslateY = 0;

  const clipEndLocalTime = svgClip.duration;

  let clipRect: { x: number; y: number; width: number; height: number } | null =
    null;
  let drawProgress = 0;

  // Apply entry animation if clip is in entry phase
  if (entryAnimation && clipLocalTime < entryAnimation.duration) {
    const progress = clipLocalTime / entryAnimation.duration;
    const eased = progress;

    switch (entryAnimation.type) {
      case "fade":
        animationOpacity *= eased;
        break;
      case "scale":
        const scale = eased;
        animationScale = {
          x: animationScale.x * scale,
          y: animationScale.y * scale,
        };
        break;
      case "slide-left":
        animationTranslateX = -(1 - eased) * canvasWidth;
        break;
      case "slide-right":
        animationTranslateX = (1 - eased) * canvasWidth;
        break;
      case "slide-up":
        animationTranslateY = -(1 - eased) * canvasHeight;
        break;
      case "slide-down":
        animationTranslateY = (1 - eased) * canvasHeight;
        break;
      case "rotate":
        ctx.rotate((1 - eased) * Math.PI * 2);
        animationOpacity *= eased;
        break;
      case "bounce":
        const bounceProgress =
          eased < 0.5 ? 2 * eased * eased : 1 - Math.pow(-2 * eased + 2, 2) / 2;
        animationScale = {
          x: animationScale.x * bounceProgress,
          y: animationScale.y * bounceProgress,
        };
        animationOpacity *= eased;
        break;
      case "pop":
        const popScale = eased < 0.5 ? eased * 2.2 : 1 + (1 - eased) * 0.2;
        animationScale = {
          x: animationScale.x * popScale,
          y: animationScale.y * popScale,
        };
        break;
      case "draw":
        drawProgress = eased;
        animationOpacity *= Math.min(1, eased * 2);
        break;
      case "wipe-left":
        clipRect = {
          x: 0,
          y: 0,
          width: (viewBox?.width || 200) * eased,
          height: viewBox?.height || 200,
        };
        break;
      case "wipe-right":
        clipRect = {
          x: (viewBox?.width || 200) * (1 - eased),
          y: 0,
          width: (viewBox?.width || 200) * eased,
          height: viewBox?.height || 200,
        };
        break;
      case "wipe-up":
        clipRect = {
          x: 0,
          y: (viewBox?.height || 200) * (1 - eased),
          width: viewBox?.width || 200,
          height: (viewBox?.height || 200) * eased,
        };
        break;
      case "wipe-down":
        clipRect = {
          x: 0,
          y: 0,
          width: viewBox?.width || 200,
          height: (viewBox?.height || 200) * eased,
        };
        break;
      case "reveal-center":
        const centerScale = eased;
        animationScale = {
          x: animationScale.x * centerScale,
          y: animationScale.y * centerScale,
        };
        clipRect = {
          x: (viewBox?.width || 200) * (1 - eased) * 0.5,
          y: (viewBox?.height || 200) * (1 - eased) * 0.5,
          width: (viewBox?.width || 200) * eased,
          height: (viewBox?.height || 200) * eased,
        };
        break;
      case "reveal-edges":
        clipRect = {
          x: (viewBox?.width || 200) * eased * 0.5,
          y: (viewBox?.height || 200) * eased * 0.5,
          width: (viewBox?.width || 200) * (1 - eased),
          height: (viewBox?.height || 200) * (1 - eased),
        };
        break;
      case "elastic":
        const elasticScale =
          eased < 0.5
            ? 4 * eased * eased * eased
            : 1 - Math.pow(-2 * eased + 2, 3) / 2;
        const overshoot = elasticScale > 1 ? elasticScale : elasticScale;
        animationScale = {
          x: animationScale.x * overshoot,
          y: animationScale.y * overshoot,
        };
        break;
      case "flip-horizontal":
        animationScale = {
          x: animationScale.x * Math.cos(eased * Math.PI),
          y: animationScale.y,
        };
        animationOpacity *= Math.abs(Math.cos((eased * Math.PI) / 2));
        break;
      case "flip-vertical":
        animationScale = {
          x: animationScale.x,
          y: animationScale.y * Math.cos(eased * Math.PI),
        };
        animationOpacity *= Math.abs(Math.cos((eased * Math.PI) / 2));
        break;
    }
  }

  if (
    exitAnimation &&
    clipLocalTime > clipEndLocalTime - exitAnimation.duration
  ) {
    const exitStartTime = clipEndLocalTime - exitAnimation.duration;
    const exitProgress =
      (clipLocalTime - exitStartTime) / exitAnimation.duration;
    const eased = exitProgress;

    switch (exitAnimation.type) {
      case "fade":
        animationOpacity *= 1 - eased;
        break;
      case "scale":
        const scale = 1 - eased;
        animationScale = {
          x: animationScale.x * scale,
          y: animationScale.y * scale,
        };
        break;
      case "slide-left":
        animationTranslateX = -eased * canvasWidth;
        break;
      case "slide-right":
        animationTranslateX = eased * canvasWidth;
        break;
      case "slide-up":
        animationTranslateY = -eased * canvasHeight;
        break;
      case "slide-down":
        animationTranslateY = eased * canvasHeight;
        break;
      case "rotate":
        ctx.rotate(eased * Math.PI * 2);
        animationOpacity *= 1 - eased;
        break;
      case "bounce":
        const bounceOut =
          1 -
          (eased < 0.5
            ? 2 * eased * eased
            : 1 - Math.pow(-2 * eased + 2, 2) / 2);
        animationScale = {
          x: animationScale.x * bounceOut,
          y: animationScale.y * bounceOut,
        };
        animationOpacity *= 1 - eased;
        break;
      case "pop":
        const popOutScale = eased < 0.5 ? 1 - eased * 0.2 : 1 - eased * 2.2;
        animationScale = {
          x: animationScale.x * Math.max(0, popOutScale),
          y: animationScale.y * Math.max(0, popOutScale),
        };
        break;
      case "draw":
        drawProgress = 1 - eased;
        animationOpacity *= Math.max(0, 1 - eased * 2);
        break;
      case "wipe-left":
        clipRect = {
          x: (viewBox?.width || 200) * eased,
          y: 0,
          width: (viewBox?.width || 200) * (1 - eased),
          height: viewBox?.height || 200,
        };
        break;
      case "wipe-right":
        clipRect = {
          x: 0,
          y: 0,
          width: (viewBox?.width || 200) * (1 - eased),
          height: viewBox?.height || 200,
        };
        break;
      case "wipe-up":
        clipRect = {
          x: 0,
          y: 0,
          width: viewBox?.width || 200,
          height: (viewBox?.height || 200) * (1 - eased),
        };
        break;
      case "wipe-down":
        clipRect = {
          x: 0,
          y: (viewBox?.height || 200) * eased,
          width: viewBox?.width || 200,
          height: (viewBox?.height || 200) * (1 - eased),
        };
        break;
      case "reveal-center":
        clipRect = {
          x: (viewBox?.width || 200) * eased * 0.5,
          y: (viewBox?.height || 200) * eased * 0.5,
          width: (viewBox?.width || 200) * (1 - eased),
          height: (viewBox?.height || 200) * (1 - eased),
        };
        break;
      case "reveal-edges":
        clipRect = {
          x: (viewBox?.width || 200) * (1 - eased) * 0.5,
          y: (viewBox?.height || 200) * (1 - eased) * 0.5,
          width: (viewBox?.width || 200) * eased,
          height: (viewBox?.height || 200) * eased,
        };
        break;
      case "elastic":
        const elasticOut =
          1 -
          (eased < 0.5
            ? 4 * eased * eased * eased
            : 1 - Math.pow(-2 * eased + 2, 3) / 2);
        animationScale = {
          x: animationScale.x * Math.max(0, elasticOut),
          y: animationScale.y * Math.max(0, elasticOut),
        };
        break;
      case "flip-horizontal":
        animationScale = {
          x: animationScale.x * Math.cos((1 - eased) * Math.PI + Math.PI),
          y: animationScale.y,
        };
        animationOpacity *= Math.abs(Math.cos(((1 - eased) * Math.PI) / 2));
        break;
      case "flip-vertical":
        animationScale = {
          x: animationScale.x,
          y: animationScale.y * Math.cos((1 - eased) * Math.PI + Math.PI),
        };
        animationOpacity *= Math.abs(Math.cos(((1 - eased) * Math.PI) / 2));
        break;
    }
  }

  ctx.translate(animationTranslateX, animationTranslateY);
  ctx.scale(animationScale.x, animationScale.y);
  ctx.globalAlpha = animationOpacity;

  // Maintain cache of SVG images to avoid recreating blob URLs and Image objects on every frame
  const cacheKey = svgClip.id;
  let img = svgImageCache.get(cacheKey);

  if (!img) {
    img = new Image();
    const blob = new Blob([svgContent], { type: "image/svg+xml" });
    img.onload = () => imageLoadCallback?.();
    img.src = URL.createObjectURL(blob);
    svgImageCache.set(cacheKey, img);
    // Limit cache size to prevent unbounded memory growth, remove oldest on overflow
    if (svgImageCache.size > 50) {
      const firstKey = svgImageCache.keys().next().value;
      if (firstKey) {
        const oldImg = svgImageCache.get(firstKey);
        if (oldImg?.src?.startsWith("blob:")) {
          URL.revokeObjectURL(oldImg.src);
        }
        svgImageCache.delete(firstKey);
      }
    }
  }

  if (img.complete && img.naturalWidth > 0) {
    const svgWidth = viewBox?.width || 200;
    const svgHeight = viewBox?.height || 200;

    const tempCanvas = document.createElement("canvas");
    tempCanvas.width = svgWidth;
    tempCanvas.height = svgHeight;
    const tempCtx = tempCanvas.getContext("2d");

    if (tempCtx) {
      tempCtx.drawImage(img, 0, 0, svgWidth, svgHeight);

      // Apply color tint to SVG by using 'source-in' composite mode
      // This multiplies the tint color only where the SVG pixels exist
      if (
        colorStyle &&
        colorStyle.colorMode &&
        colorStyle.colorMode !== "none"
      ) {
        if (
          colorStyle.colorMode === "tint" ||
          colorStyle.colorMode === "replace"
        ) {
          tempCtx.globalCompositeOperation = "source-in";
          tempCtx.fillStyle = colorStyle.tintColor || "#ffffff";
          tempCtx.globalAlpha = colorStyle.tintOpacity ?? 1;
          tempCtx.fillRect(0, 0, svgWidth, svgHeight);
        }
      }

      if (clipRect) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(
          -svgWidth / 2 + clipRect.x,
          -svgHeight / 2 + clipRect.y,
          clipRect.width,
          clipRect.height,
        );
        ctx.clip();
      }

      // Draw animation: uses line dash offset to progressively reveal the SVG
      // As drawProgress goes from 0 to 1, the offset decreases, revealing more of the image
      if (drawProgress > 0 && drawProgress < 1) {
        const dashLength = Math.max(svgWidth, svgHeight) * 4;
        const offset = dashLength * (1 - drawProgress);
        tempCtx.globalCompositeOperation = "destination-in";
        tempCtx.strokeStyle = "#000";
        tempCtx.lineWidth = Math.max(svgWidth, svgHeight);
        tempCtx.setLineDash([dashLength]);
        tempCtx.lineDashOffset = offset;
        tempCtx.strokeRect(0, 0, svgWidth, svgHeight);
        tempCtx.setLineDash([]);
      }

      ctx.drawImage(
        tempCanvas,
        -svgWidth / 2,
        -svgHeight / 2,
        svgWidth,
        svgHeight,
      );

      if (clipRect) {
        ctx.restore();
      }
    }
  }

  ctx.restore();
};

const renderShapeOnly = (
  ctx: CanvasRenderingContext2D,
  shapeClip: ShapeClip,
  canvasWidth: number,
  canvasHeight: number,
): void => {
  const { shapeType, style, transform } = shapeClip;

  ctx.save();

  const posX = transform.position.x * canvasWidth;
  const posY = transform.position.y * canvasHeight;

  ctx.translate(posX, posY);
  ctx.rotate((transform.rotation * Math.PI) / 180);
  ctx.scale(transform.scale.x, transform.scale.y);
  ctx.globalAlpha = transform.opacity;

  if (style.shadow?.blur && style.shadow.blur > 0) {
    ctx.shadowColor = style.shadow.color || "#000000";
    ctx.shadowBlur = style.shadow.blur;
    ctx.shadowOffsetX = style.shadow.offsetX || 0;
    ctx.shadowOffsetY = style.shadow.offsetY || 0;
  }

  const baseSize = Math.min(canvasWidth, canvasHeight);
  const shapeSize = baseSize * 0.15;
  const halfSize = shapeSize / 2;

  const strokeScale = baseSize / 1080;
  ctx.fillStyle = style.fill?.color || "#3b82f6";
  ctx.strokeStyle = style.stroke?.color || "#1d4ed8";
  ctx.lineWidth = (style.stroke?.width || 2) * strokeScale;

  if (style.stroke?.dashArray && style.stroke.dashArray.length > 0) {
    ctx.setLineDash(style.stroke.dashArray);
  }

  ctx.beginPath();

  switch (shapeType) {
    case "rectangle": {
      const radius = style.cornerRadius || 0;
      if (radius > 0) {
        ctx.roundRect(
          -halfSize,
          -halfSize,
          shapeSize,
          shapeSize,
          Math.min(radius, halfSize),
        );
      } else {
        ctx.rect(-halfSize, -halfSize, shapeSize, shapeSize);
      }
      break;
    }
    case "circle":
    case "ellipse": {
      ctx.ellipse(0, 0, halfSize, halfSize, 0, 0, Math.PI * 2);
      break;
    }
    case "triangle": {
      ctx.moveTo(0, -halfSize);
      ctx.lineTo(halfSize, halfSize);
      ctx.lineTo(-halfSize, halfSize);
      ctx.closePath();
      break;
    }
    case "star": {
      const points = style.points || 5;
      const innerRadius = (style.innerRadius || 0.5) * halfSize;
      for (let i = 0; i < points * 2; i++) {
        const radius = i % 2 === 0 ? halfSize : innerRadius;
        const angle = (i * Math.PI) / points - Math.PI / 2;
        const x = Math.cos(angle) * radius;
        const y = Math.sin(angle) * radius;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      break;
    }
    case "arrow": {
      ctx.moveTo(-halfSize, 0);
      ctx.lineTo(halfSize * 0.3, 0);
      ctx.lineTo(halfSize * 0.3, -halfSize * 0.4);
      ctx.lineTo(halfSize, 0);
      ctx.lineTo(halfSize * 0.3, halfSize * 0.4);
      ctx.lineTo(halfSize * 0.3, 0);
      ctx.closePath();
      break;
    }
    case "line": {
      ctx.moveTo(-halfSize, 0);
      ctx.lineTo(halfSize, 0);
      break;
    }
    default: {
      ctx.rect(-halfSize, -halfSize, shapeSize, shapeSize);
    }
  }

  ctx.globalAlpha = transform.opacity * (style.fill?.opacity ?? 1);
  ctx.fill();

  if (style.stroke?.width && style.stroke.width > 0) {
    ctx.globalAlpha = transform.opacity * (style.stroke?.opacity ?? 1);
    ctx.stroke();
  }

  ctx.restore();
};

const renderShapeClipToCanvasUnsafe = (
  ctx: CanvasRenderingContext2D,
  clip: GraphicClipUnion,
  canvasWidth: number,
  canvasHeight: number,
  time: number,
): void => {
  const clipLocalTime = time - clip.startTime;

  let baseTransform = clip.transform;
  if (clip.keyframes && clip.keyframes.length > 0) {
    baseTransform = getAnimatedTransform(clip.transform, clip.keyframes, clipLocalTime);
  }

  let transformedClip = { ...clip, transform: baseTransform } as GraphicClipUnion;

  if (clip.emphasisAnimation && clip.emphasisAnimation.type !== "none") {
    const emphasisState = applyEmphasisAnimation(
      clip.emphasisAnimation,
      clipLocalTime,
    );
    transformedClip = {
      ...transformedClip,
      transform: {
        ...baseTransform,
        opacity: baseTransform.opacity * emphasisState.opacity,
        scale: {
          x:
            baseTransform.scale.x * emphasisState.scale * emphasisState.scaleX,
          y:
            baseTransform.scale.y * emphasisState.scale * emphasisState.scaleY,
        },
        position: {
          x: baseTransform.position.x + emphasisState.offsetX,
          y: baseTransform.position.y + emphasisState.offsetY,
        },
        rotation: baseTransform.rotation + emphasisState.rotation,
      },
    } as GraphicClipUnion;
  }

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

  if (transformedClip.type === "svg") {
    renderSVGClip(
      ctx,
      transformedClip as SVGClip,
      canvasWidth,
      canvasHeight,
      time,
    );
  } else if (
    transformedClip.type === "sticker" ||
    transformedClip.type === "emoji"
  ) {
    renderStickerClip(
      ctx,
      transformedClip as StickerClip,
      canvasWidth,
      canvasHeight,
      time,
    );
  } else {
    renderShapeOnly(
      ctx,
      transformedClip as ShapeClip,
      canvasWidth,
      canvasHeight,
    );
  }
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
): void => {
  const t: ClipTransform = {
    ...DEFAULT_TRANSFORM,
    ...transform,
    position: {
      x: transform?.position?.x ?? DEFAULT_TRANSFORM.position.x,
      y: transform?.position?.y ?? DEFAULT_TRANSFORM.position.y,
    },
    scale: {
      x: transform?.scale?.x ?? DEFAULT_TRANSFORM.scale.x,
      y: transform?.scale?.y ?? DEFAULT_TRANSFORM.scale.y,
    },
    anchor: {
      x: transform?.anchor?.x ?? DEFAULT_TRANSFORM.anchor.x,
      y: transform?.anchor?.y ?? DEFAULT_TRANSFORM.anchor.y,
    },
  };

  ctx.save();
  ctx.globalAlpha = t.opacity ?? 1;
  // Per-clip blend (AE blending modes) — CSS/canvas blend names line up 1:1
  // with our BlendMode union, so it maps straight to globalCompositeOperation.
  // The layer blends against whatever the compositor already drew beneath it.
  if (blendMode && blendMode !== "normal") {
    ctx.globalCompositeOperation = blendMode as GlobalCompositeOperation;
  }

  const centerX = canvasWidth / 2;
  const centerY = canvasHeight / 2;

  ctx.translate(centerX + t.position.x, centerY + t.position.y);
  ctx.rotate((t.rotation * Math.PI) / 180);
  ctx.scale(t.scale.x, t.scale.y);

  let sourceWidth: number;
  let sourceHeight: number;
  if (frame instanceof HTMLVideoElement) {
    sourceWidth = frame.videoWidth || canvasWidth;
    sourceHeight = frame.videoHeight || canvasHeight;
  } else {
    sourceWidth = "width" in frame ? frame.width : canvasWidth;
    sourceHeight = "height" in frame ? frame.height : canvasHeight;
  }

  // Calculate draw size to fit frame within canvas while preserving aspect ratio
  // Uses 'cover' fit mode: fills canvas while maintaining aspect ratio
  const sourceAspect = sourceWidth / sourceHeight;
  const canvasAspect = canvasWidth / canvasHeight;

  let drawWidth: number;
  let drawHeight: number;

  if (sourceAspect > canvasAspect) {
    drawWidth = canvasWidth;
    drawHeight = canvasWidth / sourceAspect;
  } else {
    drawHeight = canvasHeight;
    drawWidth = canvasHeight * sourceAspect;
  }

  const drawX = -drawWidth * t.anchor.x;
  const drawY = -drawHeight * t.anchor.y;

  const roundCorners = (x: number, y: number, w: number, h: number) => {
    if (!t.borderRadius) return;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, Math.min(t.borderRadius, w / 2, h / 2));
    ctx.clip();
  };

  if (t.crop) {
    const sx = t.crop.x * sourceWidth;
    const sy = t.crop.y * sourceHeight;
    const sWidth = t.crop.width * sourceWidth;
    const sHeight = t.crop.height * sourceHeight;

    const croppedAspect = sWidth / sHeight;
    let cropDrawWidth: number;
    let cropDrawHeight: number;

    if (croppedAspect > canvasAspect) {
      cropDrawWidth = canvasWidth;
      cropDrawHeight = canvasWidth / croppedAspect;
    } else {
      cropDrawHeight = canvasHeight;
      cropDrawWidth = canvasHeight * croppedAspect;
    }

    const cropDrawX = -cropDrawWidth * t.anchor.x;
    const cropDrawY = -cropDrawHeight * t.anchor.y;

    roundCorners(cropDrawX, cropDrawY, cropDrawWidth, cropDrawHeight);
    ctx.drawImage(
      frame,
      sx,
      sy,
      sWidth,
      sHeight,
      cropDrawX,
      cropDrawY,
      cropDrawWidth,
      cropDrawHeight,
    );
  } else {
    roundCorners(drawX, drawY, drawWidth, drawHeight);
    ctx.drawImage(frame, drawX, drawY, drawWidth, drawHeight);
  }

  ctx.restore();
};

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
          const e = applyEmphasisAnimation(clip.emphasisAnimation, clipLocalTime);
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
  animation?: { keyframes: Keyframe[]; localTime: number },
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

