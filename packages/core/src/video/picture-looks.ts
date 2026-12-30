/**
 * The looks that move or spread light: glow, motion blur, radial blur, colour
 * fringes, and blur with its edges kept. Sizes arrive in pixels of the picture.
 */
type Canvas = OffscreenCanvas;
type Source = ImageBitmap | OffscreenCanvas;

/**
 * Effects made or changed since these looks were drawn carry this version. An
 * effect saved without it keeps the picture it was saved with: the ones that
 * drew nothing still draw nothing.
 */
export const LOOKS_VERSION = 2;
const REDRAWN = new Set(["blur", "grain", "sharpen", "shadow", "glow", "motion-blur", "radial-blur", "chromatic-aberration", "temperature", "tint"]);
/** What to add to the settings of an effect that is made or changed now. */
export const currentLook = (type: string): { v?: number } => (REDRAWN.has(type) ? { v: LOOKS_VERSION } : {});
export const isCurrentLook = (params: object): boolean => ((params as { v?: number }).v ?? 0) >= LOOKS_VERSION;

const blank = (width: number, height: number): [Canvas, OffscreenCanvasRenderingContext2D] => {
  const canvas = new OffscreenCanvas(width, height);
  return [canvas, canvas.getContext("2d")!];
};

/** The picture with its outermost pixels carried on for `margin` pixels. */
function withMargin(source: Source, margin: number): Canvas {
  const { width: w, height: h } = source;
  const [wide, a] = blank(w + 2 * margin, h);
  a.drawImage(source, 0, 0, 1, h, 0, 0, margin, h);
  a.drawImage(source, w - 1, 0, 1, h, w + margin, 0, margin, h);
  a.drawImage(source, margin, 0);
  const [full, b] = blank(wide.width, h + 2 * margin);
  b.drawImage(wide, 0, 0, wide.width, 1, 0, 0, wide.width, margin);
  b.drawImage(wide, 0, h - 1, wide.width, 1, 0, h + margin, wide.width, margin);
  b.drawImage(wide, 0, margin);
  return full;
}

/** A blur that does not fade the edges of the frame out. */
export function blurred(source: Source, radius: number, before = ""): Canvas {
  const margin = Math.ceil(radius * 3);
  const [out, ctx] = blank(source.width, source.height);
  ctx.filter = `${before} blur(${radius}px)`;
  ctx.drawImage(margin > 0 ? withMargin(source, margin) : source, -margin, -margin);
  return out;
}

/** The even average of a picture drawn in two places. */
function average(source: Source, place: (ctx: OffscreenCanvasRenderingContext2D, side: -1 | 1) => void): Canvas {
  const [out, ctx] = blank(source.width, source.height);
  ctx.globalAlpha = 0.5;
  ctx.globalCompositeOperation = "lighter";
  for (const side of [-1, 1] as const) {
    ctx.save();
    place(ctx, side);
    ctx.drawImage(source, 0, 0);
    ctx.restore();
  }
  return out;
}

export function motionBlurred(source: Source, distance: number, angle: number): Source {
  const margin = Math.ceil(distance);
  if (margin < 1) return source;
  const dx = Math.cos((angle * Math.PI) / 180), dy = Math.sin((angle * Math.PI) / 180);
  let picture = withMargin(source, margin);
  // Each pass halves the step, so a few passes stand for a full smear.
  for (let step = distance / 4; step > 0.25; step /= 2) {
    picture = average(picture, (ctx, side) => ctx.translate(dx * step * side, dy * step * side));
  }
  const [out, ctx] = blank(source.width, source.height);
  ctx.drawImage(picture, -margin, -margin);
  return out;
}

/** Speed lines out of a point given in percent of the picture. */
export function radialBlurred(source: Source, amount: number, centerX: number, centerY: number): Source {
  const x = (source.width * centerX) / 100, y = (source.height * centerY) / 100;
  const reach = Math.max(source.width, source.height);
  let picture = source;
  for (let zoom = amount / 400; zoom * reach > 0.5; zoom /= 2) {
    picture = average(picture, (ctx, side) => {
      const s = side < 0 ? 1 : 1 + zoom;
      ctx.translate(x - x * s, y - y * s);
      ctx.scale(s, s);
    });
  }
  return picture;
}

/** The bright parts of the picture spill light over what is round them. */
export function glowing(source: Source, radius: number, intensity: number): Canvas {
  const light = blurred(source, radius, "brightness(0.85) contrast(1.5)");
  const [out, ctx] = blank(source.width, source.height);
  ctx.drawImage(source, 0, 0);
  ctx.globalCompositeOperation = "screen";
  for (let left = intensity * 0.6; left > 0.001; left -= 1) {
    ctx.globalAlpha = Math.min(1, left);
    ctx.drawImage(light, 0, 0);
  }
  return out;
}

/** Red moves one way and blue the other. */
export function fringe(data: Uint8ClampedArray, width: number, height: number, amount: number, angle: number): void {
  const dx = Math.round(amount * Math.cos((angle * Math.PI) / 180)), dy = Math.round(amount * Math.sin((angle * Math.PI) / 180));
  if (!dx && !dy) return;
  const was = data.slice();
  const at = (x: number, y: number) =>
    (Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))) * 4;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = was[at(x - dx, y - dy)];
      data[i + 2] = was[at(x + dx, y + dy) + 2];
    }
  }
}

/** Sharpening over a wider edge than the pixel next door. */
export function sharpened(ctx: OffscreenCanvasRenderingContext2D, amount: number, radius: number): void {
  const { width, height } = ctx.canvas;
  const soft = blurred(ctx.canvas, radius).getContext("2d")!.getImageData(0, 0, width, height).data;
  const picture = ctx.getImageData(0, 0, width, height);
  const { data } = picture;
  for (let i = 0; i < data.length; i++) {
    if (i % 4 !== 3) data[i] = data[i] + (data[i] - soft[i]) * amount;
  }
  ctx.putImageData(picture, 0, 0);
}

/** Film grain. `size` is the width of one grain in pixels. */
export function grained(ctx: OffscreenCanvasRenderingContext2D, amount: number, size: number): void {
  const { width, height } = ctx.canvas;
  const [grain, g] = blank(Math.ceil(width / size) + 1, Math.ceil(height / size) + 1);
  const noise = g.createImageData(grain.width, grain.height);
  for (let i = 0; i < noise.data.length; i += 4) {
    noise.data[i] = noise.data[i + 1] = noise.data[i + 2] = Math.random() * 256;
    noise.data[i + 3] = 255;
  }
  g.putImageData(noise, 0, 0);
  const [, s] = blank(width, height);
  s.drawImage(grain, 0, 0, grain.width * size, grain.height * size);
  const { data: n } = s.getImageData(0, 0, width, height);
  const picture = ctx.getImageData(0, 0, width, height);
  const { data } = picture;
  for (let i = 0; i < data.length; i += 4) {
    const by = (n[i] / 255 - 0.5) * amount * 70;
    data[i] += by;
    data[i + 1] += by;
    data[i + 2] += by;
  }
  ctx.putImageData(picture, 0, 0);
}
