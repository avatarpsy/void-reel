/**
 * Where a clip's picture lands on the frame. The preview and the export both
 * draw through here, in PROJECT pixels: at another output size the caller
 * scales the context, so nothing in here depends on the size of the file.
 */
import type { IrisShape, Keyframe, Transform } from "../types/timeline";
import { animationEngine } from "./animation-engine";
import { headingAt, positionAt } from "./motion-path";
import { blurred } from "./picture-looks";

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type Picture = ImageBitmap | OffscreenCanvas | HTMLCanvasElement | HTMLVideoElement;
export type PictureTransform = Partial<Transform>;

const RAD = Math.PI / 180;

export function pictureSize(picture: Picture): { width: number; height: number } {
  const video = picture as HTMLVideoElement;
  return video.videoWidth ? { width: video.videoWidth, height: video.videoHeight } : { width: picture.width, height: picture.height };
}

/**
 * The size to decode a video at for a frame this big: enough to fill the frame
 * when it is scaled up to cover it, never more than the file has. Always the
 * picture's own shape. Bars painted into it would hide the track below.
 */
export function decodeSize(width: number, height: number, frame: { width: number; height: number }): { width: number; height: number } {
  const s = Math.min(1, Math.max(frame.width / width, frame.height / height));
  return { width: Math.max(1, Math.round(width * s)), height: Math.max(1, Math.round(height * s)) };
}

const ANIMATED: Record<string, (t: Transform, v: number) => Partial<Transform>> = {
  "position.x": (t, x) => ({ position: { ...t.position, x } }),
  "position.y": (t, y) => ({ position: { ...t.position, y } }),
  "scale.x": (t, x) => ({ scale: { ...t.scale, x } }),
  "scale.y": (t, y) => ({ scale: { ...t.scale, y } }),
  rotation: (_, rotation) => ({ rotation }),
  opacity: (_, opacity) => ({ opacity }),
  borderRadius: (_, borderRadius) => ({ borderRadius }),
  blur: (_, blur) => ({ blur: Math.max(0, blur) }),
  "iris.circle": (_, open) => ({ iris: { shape: "circle", open } }),
  "iris.rectangle": (_, open) => ({ iris: { shape: "rectangle", open } }),
  "iris.diamond": (_, open) => ({ iris: { shape: "diamond", open } }),
  "iris.star": (_, open) => ({ iris: { shape: "star", open } }),
  perspective: (_, perspective) => ({ perspective }),
  "rotate3d.x": (t, x) => ({ rotate3d: { y: 0, z: 0, ...t.rotate3d, x }, depth: true }),
  "rotate3d.y": (t, y) => ({ rotate3d: { x: 0, z: 0, ...t.rotate3d, y }, depth: true }),
  "rotate3d.z": (t, z) => ({ rotate3d: { x: 0, y: 0, ...t.rotate3d, z }, depth: true }),
};

/** Every property of a picture that a keyframe moves. */
export const ANIMATED_PROPERTIES: readonly string[] = Object.keys(ANIMATED);

/**
 * The transform at a moment of the clip, its keyframes worked in. `frame` for titles and graphics, whose position
 * is a share of it.
 */
export function animateTransform<T extends PictureTransform>(
  base: T, keyframes: readonly Keyframe[] | undefined, localTime: number, frame?: { width: number; height: number },
): T {
  if (!keyframes?.length) return base;
  let out = base;
  const moves = keyframes.some((k) => k.property.startsWith("position."));
  const rest = base.position ?? { x: 0, y: 0 }, unit = frame && { x: frame.width, y: frame.height };
  if (moves) out = { ...out, position: positionAt(rest, keyframes, localTime, unit) };
  for (const property in ANIMATED) {
    if (property.startsWith("position.")) continue;
    const own = keyframes.filter((k) => k.property === property);
    if (!own.length) continue;
    const { value } = animationEngine.getValueAtTime(own, localTime);
    if (typeof value === "number") out = { ...out, ...ANIMATED[property](out as unknown as Transform, value) };
  }
  if (moves && base.followPath) out = { ...out, rotation: (out.rotation ?? 0) + headingAt(rest, keyframes, localTime, unit) };
  return out;
}

/** Shapes this close count as the same. */
const FILL_WITHIN = 0.03;

/**
 * The size a picture is shown at, at scale 1. An explicit mode always wins.
 * Unset means contain, or cover when the shapes are within 3%: a 416x752 clip
 * fills a 9:16 frame rather than showing a hairline bar at each side.
 */
export function fitPicture(
  width: number, height: number, frameWidth: number, frameHeight: number, mode?: Transform["fitMode"],
): { width: number; height: number } {
  if (mode === "stretch") return { width: frameWidth, height: frameHeight };
  if (mode === "none" || !(width > 0 && height > 0)) return { width, height };
  const x = frameWidth / width, y = frameHeight / height;
  const cover = mode ? mode === "cover" : Math.abs(y / x - 1) <= FILL_WITHIN;
  const s = cover ? Math.max(x, y) : Math.min(x, y);
  return { width: width * s, height: height * s };
}

/** Does the frame show beside this picture? */
export function leavesBars(
  width: number, height: number, frameWidth: number, frameHeight: number, mode?: Transform["fitMode"],
): boolean {
  const shown = fitPicture(width, height, frameWidth, frameHeight, mode);
  return shown.width < frameWidth - 1 || shown.height < frameHeight - 1;
}

export function isTilted(t: PictureTransform | undefined): boolean {
  return !!t?.rotate3d && (t.rotate3d.x !== 0 || t.rotate3d.y !== 0 || t.rotate3d.z !== 0);
}

export interface Shadow { offsetX?: number; offsetY?: number; blur?: number; opacity?: number; color?: string }

/**
 * The shadow falls outside the picture, on whatever is under it, so it can only
 * be drawn here. The effects pass leaves it with the picture it made.
 */
const shadows = new WeakMap<object, Shadow>();
export const castShadow = (picture: object, shadow: Shadow): void => void shadows.set(picture, shadow);
/** For a pass that answers with a new picture. */
export const carryShadow = (from: object, to: object): void => {
  const shadow = shadows.get(from);
  if (shadow) shadows.set(to, shadow);
};

function underShadow(ctx: Ctx, { offsetX = 5, offsetY = 5, blur = 10, opacity = 0.8, color = "#000000" }: Shadow, paint: (to: Ctx) => void): void {
  const m = ctx.getTransform();
  const density = Math.hypot(m.a, m.b);
  const layer = new OffscreenCanvas(ctx.canvas.width, ctx.canvas.height);
  const on = layer.getContext("2d")!;
  on.setTransform(m);
  paint(on);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  // Canvas shadows ignore the transform.
  ctx.shadowOffsetX = offsetX * density;
  ctx.shadowOffsetY = offsetY * density;
  ctx.shadowBlur = blur * density;
  ctx.shadowColor = color + Math.round(Math.min(1, Math.max(0, opacity)) * 255).toString(16).padStart(2, "0");
  ctx.drawImage(layer, 0, 0);
  ctx.restore();
}

/** Cuts the hole of an iris round the middle of the box; fully open it covers it. */
function throughIris(to: Ctx, shape: IrisShape, open: number, x: number, y: number, width: number, height: number): void {
  const across = Math.hypot(width, height) / 2;
  to.beginPath();
  if (shape === "rectangle") to.rect(x - (width / 2) * open, y - (height / 2) * open, width * open, height * open);
  else if (shape === "circle") to.arc(x, y, across * open, 0, Math.PI * 2);
  else {
    const points = shape === "star" ? 10 : 4;
    // The star's inner corners sit at 45% and must clear the box too.
    const reach = shape === "star" ? across / 0.42 : (width + height) / 2;
    for (let i = 0; i < points; i++) {
      const r = reach * open * (shape === "star" && i % 2 ? 0.45 : 1);
      const angle = (i * 2 * Math.PI) / points - Math.PI / 2;
      to.lineTo(x + Math.cos(angle) * r, y + Math.sin(angle) * r);
    }
    to.closePath();
  }
  to.clip();
}

/** The picture softened, `radius` in its own pixels, its edges kept. */
function softened(picture: Picture, radius: number): Picture {
  if (radius < 0.3) return picture;
  const { width, height } = pictureSize(picture);
  const still = new OffscreenCanvas(width, height);
  still.getContext("2d")!.drawImage(picture, 0, 0);
  return blurred(still, radius);
}

export function drawPicture(
  ctx: Ctx, picture: Picture, transform: PictureTransform | undefined,
  frameWidth: number, frameHeight: number, blend: GlobalCompositeOperation = "source-over",
): void {
  const t = transform ?? {};
  const source = pictureSize(picture);
  if (!(source.width > 0 && source.height > 0)) return;
  const crop = t.crop ?? { x: 0, y: 0, width: 1, height: 1 };
  const from = { x: crop.x * source.width, y: crop.y * source.height, width: crop.width * source.width, height: crop.height * source.height };
  const box = fitPicture(from.width, from.height, frameWidth, frameHeight, t.fitMode);
  const anchor = t.anchor ?? { x: 0.5, y: 0.5 };
  const left = -box.width * anchor.x, top = -box.height * anchor.y;

  const shown = t.blur ? softened(picture, (t.blur * from.width) / box.width) : picture;
  const flat = (to: Ctx) => {
    if (t.iris && t.iris.open < 1) {
      throughIris(to, t.iris.shape, Math.max(0, t.iris.open), left + box.width / 2, top + box.height / 2, box.width, box.height);
    }
    const radius = Math.min(t.borderRadius ?? 0, box.width / 2, box.height / 2);
    if (radius > 0) {
      to.beginPath();
      to.roundRect(left, top, box.width, box.height, radius);
      to.clip();
    }
    to.drawImage(shown, from.x, from.y, from.width, from.height, left, top, box.width, box.height);
  };

  ctx.save();
  ctx.globalAlpha = t.opacity ?? 1;
  ctx.globalCompositeOperation = blend;
  ctx.translate(frameWidth / 2 + (t.position?.x ?? 0), frameHeight / 2 + (t.position?.y ?? 0));
  const scale = t.scale ?? { x: 1, y: 1 };
  const pose = (to: Ctx) => {
    to.rotate((t.rotation ?? 0) * RAD);
    if (isTilted(t)) drawTilted(to, t, { left, top, ...box }, scale, flat);
    else {
      to.scale(scale.x, scale.y);
      flat(to);
    }
  };
  const shadow = shadows.get(picture);
  if (shadow) underShadow(ctx, shadow, pose);
  else pose(ctx);
  ctx.restore();
}

// ── Tilting in 3D ──────────────────────────────────────────────────────────

interface Box { left: number; top: number; width: number; height: number }

/**
 * Paints a flat box turned in 3D around the context's origin: rotateX, then Y,
 * then Z, seen from `perspective` pixels away, the way CSS does it.
 */
export function drawTilted(
  ctx: Ctx, t: PictureTransform, box: Box, scale: { x: number; y: number }, paint: (to: Ctx) => void,
): void {
  const m = ctx.getTransform();
  const density = Math.hypot(m.a, m.b) || 1;
  const { x: rx, y: ry, z: rz } = t.rotate3d!;
  const [sx, cx, sy, cy, sz, cz] = [rx, ry, rz].flatMap((d) => [Math.sin(d * RAD), Math.cos(d * RAD)]);
  const distance = Math.max(1, t.perspective || 1000);
  // Each corner as x, y, w: the GPU divides by w, and drops what is behind the eye.
  const corners = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([u, v]) => {
    const x0 = (box.left + u * box.width) * scale.x, y0 = (box.top + v * box.height) * scale.y;
    const x1 = x0 * cz - y0 * sz, y1 = x0 * sz + y0 * cz;
    const x2 = x1 * cy, z2 = -x1 * sy;
    const y3 = y1 * cx - z2 * sx, z3 = y1 * sx + z2 * cx;
    return { u, v, x: x2, y: y3, w: 1 - z3 / distance };
  });
  // The square the result is drawn into, big enough for the whole canvas.
  const reach = Math.hypot(ctx.canvas.width, ctx.canvas.height) + Math.hypot(m.e - ctx.canvas.width / 2, m.f - ctx.canvas.height / 2);
  const nearest = Math.min(...corners.map((c) => c.w));
  const spread = nearest > 0.01 ? Math.max(...corners.map((c) => Math.max(Math.abs(c.x), Math.abs(c.y)) / c.w)) * density + 2 : reach;
  const half = Math.min(4096, Math.ceil(Math.min(reach, spread)));

  const detail = density * Math.min(4, Math.max(0.05, Math.abs(scale.x), Math.abs(scale.y)));
  const shrink = Math.min(1, 4096 / (box.width * detail), 4096 / (box.height * detail));
  const flat = new OffscreenCanvas(Math.max(1, Math.round(box.width * detail * shrink)), Math.max(1, Math.round(box.height * detail * shrink)));
  const flatCtx = flat.getContext("2d")!;
  flatCtx.imageSmoothingQuality = "high";
  flatCtx.scale(flat.width / box.width, flat.height / box.height);
  flatCtx.translate(-box.left, -box.top);
  paint(flatCtx);

  const turned = tilter().draw(flat, corners, half, density);
  ctx.drawImage(turned, 0, 0, half * 2, half * 2, -half / density, -half / density, (half * 2) / density, (half * 2) / density);
}

/**
 * A title or a graphic, turned in 3D around its own place like footage is. `paint` draws it on the frame the usual
 * way, with the transform it is handed; its position is a share of the frame.
 */
export function drawTurned<T extends PictureTransform>(
  ctx: Ctx, t: T, frameWidth: number, frameHeight: number, paint: (to: Ctx, t: T) => void,
): void {
  if (!isTilted(t)) return paint(ctx, t);
  const flat = { ...t, rotation: 0, rotate3d: undefined };
  const x = (t.position?.x ?? 0) * frameWidth, y = (t.position?.y ?? 0) * frameHeight;
  // How far it reaches is read off a tiny copy, so whatever it is, only that much is turned, at full sharpness.
  const cell = Math.ceil(Math.max(frameWidth, frameHeight) / 128);
  const probe = new OffscreenCanvas(Math.ceil((2 * frameWidth) / cell), Math.ceil((2 * frameHeight) / cell));
  const small = probe.getContext("2d", { willReadFrequently: true })!;
  small.scale(1 / cell, 1 / cell);
  small.translate(frameWidth - x, frameHeight - y);
  paint(small, flat);
  const { data } = small.getImageData(0, 0, probe.width, probe.height);
  let left = Infinity, top = Infinity, right = -1, bottom = -1;
  for (let i = 3; i < data.length; i += 4) if (data[i]) {
    const column = ((i - 3) / 4) % probe.width, row = Math.floor((i - 3) / 4 / probe.width);
    left = Math.min(left, column); right = Math.max(right, column); top = Math.min(top, row); bottom = Math.max(bottom, row);
  }
  if (right < 0) return;
  const box = {
    left: (left - 1) * cell - frameWidth, top: (top - 1) * cell - frameHeight,
    width: (right - left + 3) * cell, height: (bottom - top + 3) * cell,
  };
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate((t.rotation ?? 0) * RAD);
  drawTilted(ctx, t.depth ? t : { ...t, perspective: Infinity }, box, { x: 1, y: 1 }, (to) => {
    to.translate(-x, -y);
    paint(to, flat);
  });
  ctx.restore();
}

const VERTEX = `#version 300 es
in vec2 uv; in vec3 at; out vec2 v;
void main(){ v = uv; gl_Position = vec4(at.x, -at.y, 0.0, at.z); }`;
const FRAGMENT = `#version 300 es
precision highp float; in vec2 v; uniform sampler2D picture; out vec4 color;
void main(){ color = texture(picture, v); }`;

class Tilter {
  readonly canvas = new OffscreenCanvas(2, 2);
  readonly gl: WebGL2RenderingContext;

  constructor() {
    const gl = this.canvas.getContext("webgl2", { antialias: true, premultipliedAlpha: true, preserveDrawingBuffer: true }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error("3D needs WebGL2, which this device does not offer");
    this.gl = gl;
    const program = gl.createProgram()!;
    for (const [kind, text] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
      const shader = gl.createShader(kind)!;
      gl.shaderSource(shader, text);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    for (const [name, size, offset] of [["uv", 2, 0], ["at", 3, 8]] as const) {
      const at = gl.getAttribLocation(program, name);
      gl.enableVertexAttribArray(at);
      gl.vertexAttribPointer(at, size, gl.FLOAT, false, 20, offset);
    }
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    const sharp = gl.getExtension("EXT_texture_filter_anisotropic");
    if (sharp) gl.texParameterf(gl.TEXTURE_2D, sharp.TEXTURE_MAX_ANISOTROPY_EXT, 8);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  }

  draw(flat: OffscreenCanvas, corners: Array<{ u: number; v: number; x: number; y: number; w: number }>, half: number, density: number): OffscreenCanvas {
    const { gl, canvas } = this;
    if (canvas.width !== half * 2) canvas.width = canvas.height = half * 2;
    gl.viewport(0, 0, half * 2, half * 2);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, flat);
    gl.generateMipmap(gl.TEXTURE_2D);
    const k = density / half;
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(corners.flatMap((c) => [c.u, c.v, c.x * k, c.y * k, c.w])), gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return canvas;
  }
}

let shared: Tilter | null = null;
const tilter = (): Tilter => (shared && !shared.gl.isContextLost() ? shared : (shared = new Tilter()));
