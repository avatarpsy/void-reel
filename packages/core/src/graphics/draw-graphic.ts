/**
 * Shapes, SVGs and stickers, drawn for the preview and the export alike, in
 * PROJECT pixels: at another output size the caller scales the context.
 *
 * There were two sets of these. They disagreed on outline width, on arrows,
 * polygons and hollow shapes, on a faded shape (the file ignored its opacity),
 * and on every SVG entrance beyond the first ten. The screen's version is the
 * one kept, because it is what people have been looking at.
 */
import { emphasisAt } from "../animation/emphasis";
import type { Transform } from "../types/timeline";
import { animateTransform, drawTurned } from "../video/picture-draw";
import type { GradientStyle, GraphicAnimationType, ShapeClip, StickerClip, SVGClip } from "./types";

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export type AnyGraphic = ShapeClip | SVGClip | StickerClip;

/** The address an SVG's text is loaded from. Kept, so a frame does not reload it. */
export function svgUrl(svgContent: string): string {
  let url = svgUrls.get(svgContent);
  if (!url) {
    url = URL.createObjectURL(new Blob([svgContent], { type: "image/svg+xml" }));
    svgUrls.set(svgContent, url);
  }
  return url;
}
const svgUrls = new Map<string, string>();

/** Where a graphic sits `localTime` seconds after its start. */
export function graphicPose(clip: AnyGraphic, localTime: number, frame: { width: number; height: number }): Transform {
  const t = animateTransform(clip.transform, clip.keyframes, localTime, frame);
  if (!clip.emphasisAnimation || clip.emphasisAnimation.type === "none") return t;
  const e = emphasisAt(clip.emphasisAnimation, localTime);
  return {
    ...t,
    opacity: t.opacity * e.opacity,
    scale: { x: t.scale.x * e.scale * e.scaleX, y: t.scale.y * e.scale * e.scaleY },
    position: { x: t.position.x + e.offsetX, y: t.position.y + e.offsetY },
    rotation: t.rotation + e.rotation,
  };
}

/** `image` is the loaded SVG or sticker; a shape needs none. */
export function drawGraphic(
  ctx: Ctx, clip: AnyGraphic, transform: Transform, localTime: number,
  width: number, height: number, image?: HTMLImageElement,
): void {
  drawTurned(ctx, transform, width, height, (to, pose) => drawFlat(to, clip, pose, localTime, width, height, image));
}

function drawFlat(
  ctx: Ctx, clip: AnyGraphic, transform: Transform, localTime: number,
  width: number, height: number, image?: HTMLImageElement,
): void {
  ctx.save();
  try {
    if (transform.blur) ctx.filter = `blur(${transform.blur * Math.hypot(ctx.getTransform().a, ctx.getTransform().b)}px)`;
    if (clip.type === "shape") drawShape(ctx, clip as ShapeClip, transform, width, height);
    else if (image?.complete && image.naturalWidth) {
      if (clip.type === "svg") drawSVG(ctx, clip as SVGClip, transform, localTime, width, height, image);
      else drawSticker(ctx, transform, width, height, image);
    }
  } finally {
    ctx.restore();
  }
}

function drawSticker(ctx: Ctx, transform: Transform, width: number, height: number, image: HTMLImageElement): void {
  const crop = transform.crop ?? { x: 0, y: 0, width: 1, height: 1 };
  const w = crop.width * image.naturalWidth, h = crop.height * image.naturalHeight;
  const anchor = transform.anchor ?? { x: 0.5, y: 0.5 };
  ctx.save();
  ctx.translate(transform.position.x * width, transform.position.y * height);
  ctx.rotate((transform.rotation * Math.PI) / 180);
  ctx.scale(transform.scale.x, transform.scale.y);
  ctx.globalAlpha = transform.opacity;
  ctx.drawImage(image, crop.x * image.naturalWidth, crop.y * image.naturalHeight, w, h, -w * anchor.x, -h * anchor.y, w, h);
  ctx.restore();
}

function gradientFill(ctx: Ctx, gradient: GradientStyle, size: number): CanvasGradient {
  const angle = ((gradient.angle || 0) * Math.PI) / 180;
  const x = (Math.cos(angle) * size) / 2, y = (Math.sin(angle) * size) / 2;
  const fill = gradient.type === "linear"
    ? ctx.createLinearGradient(-x, -y, x, y) : ctx.createRadialGradient(0, 0, 0, 0, 0, size / 2);
  for (const stop of gradient.stops) fill.addColorStop(stop.offset, stop.color);
  return fill;
}

function drawShape(ctx: Ctx, clip: ShapeClip, transform: Transform, canvasWidth: number, canvasHeight: number): void {
  const { shapeType, style } = clip;
  const baseSize = Math.min(canvasWidth, canvasHeight);
  const shapeSize = baseSize * 0.15;
  const halfSize = shapeSize / 2;
  // Corners and outlines keep one thickness when a shape is wider than it is tall.
  const sx = Math.abs(transform.scale.x) || 1, sy = Math.abs(transform.scale.y) || 1, even = Math.min(sx, sy);

  ctx.save();
  ctx.translate(transform.position.x * canvasWidth, transform.position.y * canvasHeight);
  ctx.rotate((transform.rotation * Math.PI) / 180);
  ctx.scale(transform.scale.x, transform.scale.y);

  if (style.shadow?.blur && style.shadow.blur > 0) {
    ctx.shadowColor = style.shadow.color || "#000000";
    ctx.shadowBlur = style.shadow.blur;
    ctx.shadowOffsetX = style.shadow.offsetX || 0;
    ctx.shadowOffsetY = style.shadow.offsetY || 0;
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
          { x: (Math.min(radius, halfSize) * even) / sx, y: (Math.min(radius, halfSize) * even) / sy },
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
      // The exported file's arrow, with a real shaft: the screen drew the shaft as a hairline.
      const tail = shapeSize * 0.15, head = shapeSize * 0.3, neck = halfSize - shapeSize * 0.3;
      ctx.moveTo(-halfSize, -tail);
      ctx.lineTo(neck, -tail);
      ctx.lineTo(neck, -head);
      ctx.lineTo(halfSize, 0);
      ctx.lineTo(neck, head);
      ctx.lineTo(neck, tail);
      ctx.lineTo(-halfSize, tail);
      ctx.closePath();
      break;
    }
    case "line": {
      ctx.moveTo(-halfSize, 0);
      ctx.lineTo(halfSize, 0);
      break;
    }
    case "polygon": {
      const sides = Math.max(3, style.points || 6);
      const corners = clip.points && clip.points.length >= 3
        ? clip.points.map((c) => ({ x: c.x - 0.5, y: c.y - 0.5 }))
        : Array.from({ length: sides }, (_, i) => ({
            x: Math.sin((i / sides) * Math.PI * 2) / 2, y: -Math.cos((i / sides) * Math.PI * 2) / 2,
          }));
      for (const c of corners) ctx.lineTo(c.x * shapeSize, c.y * shapeSize);
      ctx.closePath();
      break;
    }
    default: {
      ctx.rect(-halfSize, -halfSize, shapeSize, shapeSize);
    }
  }

  if (style.fill?.type !== "none") {
    ctx.globalAlpha = transform.opacity * (style.fill?.opacity ?? 1);
    ctx.fillStyle = style.fill?.type === "gradient" && style.fill.gradient
      ? gradientFill(ctx, style.fill.gradient, shapeSize) : style.fill?.color || "#3b82f6";
    ctx.fill();
  }
  if (style.stroke?.width && style.stroke.width > 0) {
    ctx.globalAlpha = transform.opacity * (style.stroke.opacity ?? 1);
    ctx.strokeStyle = style.stroke.color || "#1d4ed8";
    ctx.lineWidth = style.stroke.width * (baseSize / 1080);
    ctx.scale(even / sx, even / sy);
    ctx.lineCap = style.stroke.lineCap || "butt";
    ctx.lineJoin = style.stroke.lineJoin || "miter";
    ctx.setLineDash(style.stroke.dashArray ?? []);
    ctx.lineDashOffset = style.stroke.dashOffset || 0;
    ctx.stroke();
  }
  ctx.restore();
}

/** What an SVG's way in or out does to it. Moves are parts of the frame, the window parts of the SVG. */
interface SvgMove {
  opacity: number; scaleX: number; scaleY: number; x: number; y: number; turn: number; draw: number;
  window?: [x: number, y: number, width: number, height: number];
  /** Show what is outside the window instead. */
  outside?: boolean;
}

/** `shown` runs 0 to 1 on the way in, and 1 to 0 on the way out. */
function svgMove(type: GraphicAnimationType | undefined, shown: number, leaving: boolean): SvgMove {
  const still: SvgMove = { opacity: 1, scaleX: 1, scaleY: 1, x: 0, y: 0, turn: 0, draw: 1 };
  if (!type || type === "none" || !(shown < 1)) return still;
  const p = Math.max(0, shown), gone = 1 - p;
  const sized = (s: number, opacity = 1) => ({ ...still, scaleX: s, scaleY: s, opacity });
  const inOut = (power: number) =>
    p < 0.5 ? 2 ** (power - 1) * p ** power : 1 - (2 - 2 * p) ** power / 2;
  switch (type) {
    case "fade": return { ...still, opacity: p };
    case "scale": return sized(p);
    case "slide-left": return { ...still, x: -gone };
    case "slide-right": return { ...still, x: gone };
    case "slide-up": return { ...still, y: -gone };
    case "slide-down": return { ...still, y: gone };
    case "rotate": return { ...still, turn: gone * Math.PI * 2, opacity: p };
    case "bounce": return sized(inOut(2), p);
    case "elastic": return sized(inOut(3));
    case "pop": return sized(p < 0.5 ? p * 2.2 : 1 + gone * 0.2);
    case "draw": return { ...still, draw: p, opacity: Math.min(1, p * 2) };
    // A wipe keeps going the same way on the way out.
    case "wipe-left": return { ...still, window: [leaving ? gone : 0, 0, p, 1] };
    case "wipe-right": return { ...still, window: [leaving ? 0 : gone, 0, p, 1] };
    case "wipe-up": return { ...still, window: [0, leaving ? 0 : gone, 1, p] };
    case "wipe-down": return { ...still, window: [0, leaving ? gone : 0, 1, p] };
    case "reveal-center": return { ...sized(leaving ? 1 : p), window: [gone / 2, gone / 2, p, p] };
    case "reveal-edges": return { ...still, window: [p / 2, p / 2, gone, gone], outside: true };
    case "flip-horizontal": return { ...still, scaleX: Math.cos(gone * Math.PI), opacity: Math.cos((gone * Math.PI) / 2) };
    case "flip-vertical": return { ...still, scaleY: Math.cos(gone * Math.PI), opacity: Math.cos((gone * Math.PI) / 2) };
    default: return still;
  }
}

function drawSVG(
  ctx: Ctx, clip: SVGClip, transform: Transform, clipLocalTime: number,
  canvasWidth: number, canvasHeight: number, image: HTMLImageElement,
): void {
  const { viewBox, colorStyle, entryAnimation, exitAnimation } = clip;
  const svgWidth = viewBox?.width || 200;
  const svgHeight = viewBox?.height || 200;

  ctx.save();
  ctx.translate(transform.position.x * canvasWidth, transform.position.y * canvasHeight);
  ctx.rotate((transform.rotation * Math.PI) / 180);

  const m1 = svgMove(entryAnimation?.type, entryAnimation ? clipLocalTime / entryAnimation.duration : 1, false);
  const m2 = svgMove(exitAnimation?.type, exitAnimation ? (clip.duration - clipLocalTime) / exitAnimation.duration : 1, true);
  let drawProgress = 1;
  for (const m of [m1, m2]) ctx.rotate(m.turn);
  for (const m of [m1, m2]) {
    ctx.translate(m.x * canvasWidth, m.y * canvasHeight);
    drawProgress = Math.min(drawProgress, m.draw);
  }
  ctx.scale(transform.scale.x * m1.scaleX * m2.scaleX, transform.scale.y * m1.scaleY * m2.scaleY);
  ctx.globalAlpha = Math.max(0, Math.min(1, transform.opacity * m1.opacity * m2.opacity));
  for (const { window: w, outside } of [m1, m2]) {
    if (!w) continue;
    ctx.beginPath();
    if (outside) ctx.rect(-svgWidth / 2, -svgHeight / 2, svgWidth, svgHeight);
    ctx.rect((w[0] - 0.5) * svgWidth, (w[1] - 0.5) * svgHeight, w[2] * svgWidth, w[3] * svgHeight);
    ctx.clip(outside ? "evenodd" : "nonzero");
  }

  const tint = colorStyle?.colorMode === "tint" || colorStyle?.colorMode === "replace";
  const drawing = drawProgress < 1;
  if (!tint && !drawing) {
    ctx.drawImage(image, -svgWidth / 2, -svgHeight / 2, svgWidth, svgHeight);
  } else {
    // Its own canvas, in as much detail as it is shown at.
    const m = ctx.getTransform();
    const shown = Math.max(1, Math.hypot(m.a, m.b), Math.hypot(m.c, m.d));
    const detail = Math.min(shown, 4096 / Math.max(svgWidth, svgHeight));
    const tempCanvas = new OffscreenCanvas(Math.max(1, Math.round(svgWidth * detail)), Math.max(1, Math.round(svgHeight * detail)));
    const tempCtx = tempCanvas.getContext("2d")!;
    tempCtx.scale(tempCanvas.width / svgWidth, tempCanvas.height / svgHeight);
    tempCtx.drawImage(image, 0, 0, svgWidth, svgHeight);
    if (tint) {
      // The colour only where the SVG has pixels.
      tempCtx.globalCompositeOperation = "source-in";
      tempCtx.fillStyle = colorStyle!.tintColor || "#ffffff";
      tempCtx.globalAlpha = colorStyle!.tintOpacity ?? 1;
      tempCtx.fillRect(0, 0, svgWidth, svgHeight);
      tempCtx.globalAlpha = 1;
    }
    // Draw animation: uses line dash offset to progressively reveal the SVG
    // As drawProgress goes from 0 to 1, the offset decreases, revealing more of the image
    if (drawing) {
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
    ctx.drawImage(tempCanvas, -svgWidth / 2, -svgHeight / 2, svgWidth, svgHeight);
  }
  ctx.restore();
}
