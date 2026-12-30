import type { BlendMode } from "./types";

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
interface Blendable {
  readonly blendMode?: BlendMode | string;
  /** 0 to 100. */
  readonly blendOpacity?: number;
}

export const blendOpacityOf = (layer: Blendable): number =>
  Math.max(0, Math.min(100, layer.blendOpacity ?? 100)) / 100;

/**
 * Draws a title or graphic onto the frame with its blend mode and blend
 * opacity, for preview and export alike. The export read neither, and the
 * preview blended against an empty canvas, which is no blend at all.
 *
 * The layer is drawn whole first, so its outline and fill meet the picture as
 * one thing. A layer that uses neither is drawn straight onto the frame.
 */
export function drawBlended(
  ctx: Ctx2D,
  layer: Blendable,
  width: number,
  height: number,
  draw: (ctx: OffscreenCanvasRenderingContext2D) => void,
): void {
  const opacity = blendOpacityOf(layer);
  const mode = layer.blendMode ?? "normal";
  if (mode === "normal" && opacity === 1) {
    draw(ctx as OffscreenCanvasRenderingContext2D);
    return;
  }
  const canvas = new OffscreenCanvas(width, height);
  draw(canvas.getContext("2d")!);
  ctx.save();
  ctx.globalAlpha = opacity;
  // Canvas and BlendMode share their names.
  ctx.globalCompositeOperation = (mode === "normal" ? "source-over" : mode) as GlobalCompositeOperation;
  ctx.drawImage(canvas, 0, 0, width, height);
  ctx.restore();
}
