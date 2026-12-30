/**
 * GREEN SCREEN AND MASKS: the entries of a clip's effect chain that decide what
 * part of the picture stays. They live in the chain, so preview, export, save,
 * undo, split and copy treat them like every other effect.
 */
import type { Effect } from "../types/timeline";

// ── Green screen ───────────────────────────────────────────────────────────

export interface RGB {
  r: number;
  g: number;
  b: number;
}

export interface ChromaKeyParams {
  /** 0..1 each. Only its hue matters: the screen itself is measured per frame. */
  keyColor?: RGB;
  /** 0..1. How far from the screen's own colour still counts as screen. */
  tolerance?: number;
  /** 0..1. From a hard cut to a wide, feathered edge. */
  edgeSoftness?: number;
  /** 0..1. 0.5 takes the reflected colour off, more also catches nearby hues. */
  spillSuppression?: number;
}

export const CHROMA_KEY_DEFAULTS = {
  keyColor: { r: 0, g: 1, b: 0 },
  tolerance: 0.3,
  edgeSoftness: 0.1,
  spillSuppression: 0.5,
};

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Key colours with less colour than this (black, white, grey) have no hue to key on. */
const MIN_KEY_CHROMA = 0.12;

/**
 * Takes the screen out of `data` in place.
 *
 * A real screen is never the picked colour and never even, so its colour is
 * measured in a grid over the frame first. Each pixel is then read as a mix of
 * subject and the screen at that spot: the mix is its transparency, and the
 * screen's share is taken out of its colour, which is what removes the green
 * rim and the green light on skin.
 */
export function applyChromaKey(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  params: ChromaKeyParams,
): void {
  const key = params.keyColor ?? CHROMA_KEY_DEFAULTS.keyColor;
  const tolerance = clamp01(params.tolerance ?? CHROMA_KEY_DEFAULTS.tolerance);
  const softness = clamp01(params.edgeSoftness ?? CHROMA_KEY_DEFAULTS.edgeSoftness);
  const spill = clamp01(params.spillSuppression ?? CHROMA_KEY_DEFAULTS.spillSuppression);

  const kCb = -0.169 * key.r - 0.331 * key.g + 0.5 * key.b;
  const kCr = 0.5 * key.r - 0.419 * key.g - 0.081 * key.b;
  const kChroma = Math.hypot(kCb, kCr);
  if (kChroma < MIN_KEY_CHROMA) {
    keyByDistance(data, key, tolerance, softness);
    return;
  }
  const ux = kCb / kChroma;
  const uy = kCr / kChroma;
  /** How much of the key's hue a colour carries, 0..255. */
  const keyness = (r: number, g: number, b: number, narrow: number) => {
    const cb = -0.169 * r - 0.331 * g + 0.5 * b;
    const cr = 0.5 * r - 0.419 * g - 0.081 * b;
    return cb * ux + cr * uy - Math.abs(cb * uy - cr * ux) * narrow;
  };

  // The screen, measured. A pixel is clearly screen when most of its colour is
  // the key's hue; real screens are far duller than the pure key colour.
  const wanted = Math.min(kChroma / Math.max(key.r, key.g, key.b), 0.3) * 0.7;
  const cols = 24;
  const rows = Math.max(1, Math.round((cols * height) / width));
  const cells = cols * rows;
  const sums = new Float32Array(cells * 5);
  for (let y = 0; y < height; y += 2) {
    const row = Math.min(rows - 1, ((y * rows) / height) | 0) * cols;
    for (let x = 0; x < width; x += 2) {
      const i = (y * width + x) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const top = r > g ? (r > b ? r : b) : g > b ? g : b;
      const found = keyness(r, g, b, 1);
      if (found < wanted * Math.max(top, 40)) continue;
      const c = (row + Math.min(cols - 1, ((x * cols) / width) | 0)) * 5;
      // Weighted, so half-covered pixels at an edge hardly count.
      const weight = found * found;
      sums[c] += r * weight;
      sums[c + 1] += g * weight;
      sums[c + 2] += b * weight;
      sums[c + 3] += weight;
      sums[c + 4] += 1;
    }
  }
  const enough = ((width / cols / 2) * (height / rows / 2)) * 0.15;
  const plate = fillPlate(sums, cols, rows, enough);
  if (!plate) return; // no screen in this frame: leave it as it is

  const alphas = new Float32Array(width * height);
  const low = Math.min(0.9, tolerance * 0.5);
  const high = low + (1 - low) * (0.3 + 0.7 * Math.min(1, softness * 8));
  const spillStrength = Math.min(1, spill * 2);
  const spillNarrow = spill <= 0.5 ? 1 : 1 - 1.4 * (spill - 0.5);
  for (let y = 0; y < height; y++) {
    const fy = Math.min(rows - 1, Math.max(0, ((y + 0.5) * rows) / height - 0.5));
    const y0 = fy | 0;
    const y1 = Math.min(rows - 1, y0 + 1);
    const ty = fy - y0;
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const i = p * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const found = keyness(r, g, b, 1);
      const reflected = spillNarrow === 1 ? found : keyness(r, g, b, spillNarrow);
      if (found <= 0 && reflected <= 0) {
        alphas[p] = 1;
        continue;
      }
      const fx = Math.min(cols - 1, Math.max(0, ((x + 0.5) * cols) / width - 0.5));
      const x0 = fx | 0;
      const x1 = Math.min(cols - 1, x0 + 1);
      const tx = fx - x0;
      const a = (y0 * cols + x0) * 3, c = (y0 * cols + x1) * 3;
      const d = (y1 * cols + x0) * 3, e = (y1 * cols + x1) * 3;
      const at = (n: number) =>
        (plate[a + n] * (1 - tx) + plate[c + n] * tx) * (1 - ty) + (plate[d + n] * (1 - tx) + plate[e + n] * tx) * ty;
      const sr = at(0), sg = at(1), sb = at(2);
      const full = Math.max(8, keyness(sr, sg, sb, 1));
      const subject = 1 - clamp01(found / full);
      alphas[p] = clamp01((subject - low) / (high - low));
      const out = Math.min(0.85, clamp01(reflected / full) * spillStrength);
      data[i] = (r - out * sr) / (1 - out);
      data[i + 1] = (g - out * sg) / (1 - out);
      data[i + 2] = (b - out * sb) / (1 - out);
    }
  }
  // At the rim the subject's own hue hides part of the screen's (a blue sleeve
  // on green), and a thin line of it stays. Close to an edge, take all of it.
  const near = boxBlur(alphas, width, height, (2 * Math.min(width, height)) / 720);
  for (let p = 0; p < near.length; p++) {
    if (near[p] < 0.04) alphas[p] = 0; // a lone speck of compression noise
    else if (near[p] < 0.98) {
      const i = p * 4;
      const left = keyness(data[i], data[i + 1], data[i + 2], 0.2) * spillStrength;
      if (left <= 0) continue;
      const cb = -ux * left, cr = -uy * left;
      data[i] += 1.402 * cr;
      data[i + 1] += -0.344 * cb - 0.714 * cr;
      data[i + 2] += 1.772 * cb;
    }
  }
  const smooth = boxBlur(alphas, width, height, softness * 0.01 * Math.min(width, height));
  for (let p = 0; p < smooth.length; p++) data[p * 4 + 3] *= smooth[p];
}

/** Mean screen colour per cell; cells the subject covers take their neighbours'. */
function fillPlate(sums: Float32Array, cols: number, rows: number, enough: number): Float32Array | null {
  const plate = new Float32Array(cols * rows * 3);
  let known: number[] = [];
  const done = new Uint8Array(cols * rows);
  for (let c = 0; c < done.length; c++) {
    if (sums[c * 5 + 4] < enough) continue;
    for (let k = 0; k < 3; k++) plate[c * 3 + k] = sums[c * 5 + k] / sums[c * 5 + 3];
    done[c] = 1;
    known.push(c);
  }
  if (known.length === 0) return null;
  while (known.length) {
    const next = new Map<number, number[]>();
    for (const c of known) {
      const x = c % cols;
      for (const n of [x > 0 ? c - 1 : -1, x < cols - 1 ? c + 1 : -1, c - cols, c + cols]) {
        if (n < 0 || n >= done.length || done[n]) continue;
        next.set(n, [...(next.get(n) ?? []), c]);
      }
    }
    for (const [n, from] of next) {
      for (let k = 0; k < 3; k++) plate[n * 3 + k] = from.reduce((s, c) => s + plate[c * 3 + k], 0) / from.length;
    }
    known = [...next.keys()];
    for (const n of known) done[n] = 1;
  }
  return plate;
}

/** Black, white and grey have no hue: the plain colour distance. */
function keyByDistance(data: Uint8ClampedArray, key: RGB, tolerance: number, softness: number): void {
  const low = tolerance - softness;
  const span = Math.max(1e-3, softness * 2);
  for (let i = 0; i < data.length; i += 4) {
    const dist = Math.hypot(data[i] - key.r * 255, data[i + 1] - key.g * 255, data[i + 2] - key.b * 255) / 441.67;
    const t = clamp01((dist - low) / span);
    data[i + 3] *= t * t * (3 - 2 * t);
  }
}

/** One box pass each way; `radius` may be a fraction of a pixel. */
export function boxBlur(src: Float32Array, width: number, height: number, radius: number): Float32Array {
  if (radius < 0.05) return src;
  const whole = Math.floor(radius);
  const part = radius - whole;
  const size = 2 * radius + 1;
  const pass = (from: Float32Array, to: Float32Array, lines: number, length: number, line: number, step: number) => {
    for (let l = 0; l < lines; l++) {
      const start = l * line;
      const at = (i: number) => from[start + (i < 0 ? 0 : i >= length ? length - 1 : i) * step];
      let sum = 0;
      for (let i = -whole; i <= whole; i++) sum += at(i);
      for (let i = 0; i < length; i++) {
        to[start + i * step] = (sum + part * (at(i - whole - 1) + at(i + whole + 1))) / size;
        sum += at(i + whole + 1) - at(i - whole);
      }
    }
  };
  const mid = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  pass(src, mid, height, width, width, 1);
  pass(mid, out, width, height, 1, width);
  return out;
}

// ── Masks ──────────────────────────────────────────────────────────────────

export type MaskShape = "rectangle" | "ellipse" | "polygon";

/** Where a mask is at a moment of the SOURCE, so a trim, split, speed change or
 *  copy keeps it on the thing it covers. */
export interface MaskPlace {
  /** Centre, 0..1 of the clip's own frame. */
  x: number;
  y: number;
  /** Size, 0..1 of the frame. */
  width: number;
  height: number;
  /** Degrees, clockwise. */
  rotation: number;
}

export interface MaskParams extends MaskPlace {
  shape: MaskShape;
  /** For a polygon: corners, 0..1 inside the box x, y, width and height give. */
  points?: Array<{ x: number; y: number }>;
  /** Drawn by hand, so the panel can say so. */
  drawn?: boolean;
  /** Width of the soft edge, 0..1 of the frame's shorter side. */
  feather: number;
  /** Grows or shrinks the shape, -1..1 of the frame's shorter side. */
  expansion: number;
  /** Hides the shape instead of keeping it. */
  inverted: boolean;
  /** Never lets the shape go: it comes back where background removal or an inverted mask took it. */
  keep?: boolean;
  opacity: number;
  /** The mask's path, `t` in source seconds, earliest first. */
  motion?: Array<MaskPlace & { t: number }>;
}

export const MASK_DEFAULTS: MaskParams = {
  shape: "rectangle",
  x: 0.5,
  y: 0.5,
  width: 0.5,
  height: 0.5,
  rotation: 0,
  feather: 0,
  expansion: 0,
  inverted: false,
  opacity: 1,
};

const PLACE = ["x", "y", "width", "height", "rotation"] as const;

/** The mask as it stands at `sourceTime`. */
export function maskAt(params: Partial<MaskParams>, sourceTime: number): MaskParams {
  const mask = { ...MASK_DEFAULTS, ...params };
  const path = mask.motion;
  if (!path?.length) return mask;
  let after = path.findIndex((p) => p.t > sourceTime);
  if (after === -1) after = path.length;
  const a = path[Math.max(0, after - 1)];
  const b = path[Math.min(path.length - 1, after)];
  const f = b.t > a.t ? clamp01((sourceTime - a.t) / (b.t - a.t)) : 0;
  for (const k of PLACE) mask[k] = a[k] + (b[k] - a[k]) * f;
  return mask;
}

/** Puts every moving mask of a chain where it is at this moment of the source. */
export function placeMasks(effects: Effect[], sourceTime: number): Effect[] {
  return effects.map((e) =>
    e.type === "mask" && (e.params as Partial<MaskParams>).motion?.length
      ? { ...e, params: { ...maskAt(e.params as Partial<MaskParams>, sourceTime), motion: undefined } }
      : e,
  );
}

/**
 * Keeps what the masks of a clip show. Masks add up; an inverted one takes its
 * shape away from the others, or from the whole picture when it is alone.
 * One that keeps its shape has the last word.
 */
export function applyMasks(
  ctx: OffscreenCanvasRenderingContext2D,
  width: number,
  height: number,
  masks: MaskParams[],
): void {
  const matte = new OffscreenCanvas(width, height).getContext("2d")!;
  const kept = masks.filter((m) => m.keep);
  const away = masks.filter((m) => m.inverted && !m.keep);
  const shown = masks.filter((m) => !m.inverted && !m.keep);
  if (shown.length === 0) matte.fillRect(0, 0, width, height);
  for (const mask of [...shown, ...away, ...kept]) {
    matte.globalCompositeOperation = away.includes(mask) ? "destination-out" : "source-over";
    drawMask(matte, mask, width, height);
  }
  ctx.save();
  ctx.globalCompositeOperation = "destination-in";
  ctx.drawImage(matte.canvas, 0, 0);
  ctx.restore();
}

function drawMask(matte: OffscreenCanvasRenderingContext2D, raw: MaskParams, width: number, height: number): void {
  const mask = { ...MASK_DEFAULTS, ...raw };
  const short = Math.min(width, height);
  const blur = (mask.feather * short) / 4;
  const grow = mask.expansion * short;
  // Room around the frame, or the soft edge of a shape that touches the border
  // would fade the picture's own edge.
  const pad = Math.ceil(blur * 3);
  const shape = new OffscreenCanvas(width + pad * 2, height + pad * 2).getContext("2d")!;
  shape.translate(pad + mask.x * width, pad + mask.y * height);
  shape.rotate((mask.rotation * Math.PI) / 180);
  const w = mask.width * width;
  const h = mask.height * height;
  shape.beginPath();
  if (mask.shape === "ellipse") {
    shape.ellipse(0, 0, w / 2, h / 2, 0, 0, Math.PI * 2);
  } else if (mask.shape === "polygon" && mask.points?.length) {
    for (const p of mask.points) shape.lineTo((p.x - 0.5) * w, (p.y - 0.5) * h);
    shape.closePath();
  } else {
    shape.rect(-w / 2, -h / 2, w, h);
  }
  shape.fill();
  if (grow !== 0) {
    if (grow < 0) shape.globalCompositeOperation = "destination-out";
    shape.lineWidth = Math.abs(grow) * 2;
    shape.lineJoin = mask.shape === "rectangle" ? "miter" : "round";
    shape.stroke();
  }
  matte.globalAlpha = mask.opacity;
  matte.filter = blur > 0 ? `blur(${blur}px)` : "none";
  matte.drawImage(shape.canvas, -pad, -pad);
  matte.filter = "none";
  matte.globalAlpha = 1;
}
