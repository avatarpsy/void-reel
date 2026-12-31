/**
 * WHERE A CLIP GOES, SAID ONE WAY. Footage is stored in pixels from the middle
 * of the frame, titles and graphics in shares of it. The agent always speaks in
 * pixels from the middle; the conversion happens here.
 */
import { animateTransform, fitPicture, titleEngine, type Clip, type Keyframe, type PathPoint, type ShapeClip, type SVGClip, type TextClip, type Transform } from "@openreel/core";
import type { ApplyContext, InspectorSurfaceClip } from "./types";

export const POSITION_WORDS =
  "Every kind of clip: pixels of the project frame from its middle, x right, y down. 0,0 = centred; in a 1080x1920 frame y 600 is low. It says where the clip's middle goes (a left or right aligned title: that edge).";

/** Live clip, wherever its kind is kept. */
export function liveClip(clip: InspectorSurfaceClip, ctx: ApplyContext): any {
  const s = ctx.store as any;
  return clip.kind === "text" ? s.getTextClip?.(clip.id) ?? clip.raw : s.getClip?.(clip.id) ?? clip.raw;
}

type XY = { x?: number; y?: number };
type Frame = { width: number; height: number };
const round = (v: number, digits: number) => Number(v.toFixed(digits));
const inShares = (kind: string) => kind !== "video" && kind !== "image";
const frameOf = (ctx: ApplyContext): Frame => ctx.project.settings;

export const storedAxis = (kind: string, axis: "x" | "y", value: number, frame: Frame): number =>
  inShares(kind) ? 0.5 + value / (axis === "x" ? frame.width : frame.height) : value;
export const saidAxis = (kind: string, axis: "x" | "y", value: number, frame: Frame): number =>
  inShares(kind) ? round((value - 0.5) * (axis === "x" ? frame.width : frame.height), 3) : value;

const both = (f: typeof storedAxis) => (kind: string, p: XY, ctx: ApplyContext): XY => ({
  ...(p.x === undefined ? {} : { x: f(kind, "x", p.x, frameOf(ctx)) }),
  ...(p.y === undefined ? {} : { y: f(kind, "y", p.y, frameOf(ctx)) }),
});
export const storedPosition = both(storedAxis);
export const saidPosition = both(saidAxis);

/** A whole motion path, its handles too. */
const pathWith = (f: typeof storedAxis, share: (size: number) => number) => (kind: string, path: readonly PathPoint[], frame: Frame): PathPoint[] => {
  const kx = inShares(kind) ? share(frame.width) : 1, ky = inShares(kind) ? share(frame.height) : 1;
  const handle = (h: PathPoint["in"]) => h && { x: h.x * kx, y: h.y * ky };
  return path.map((p) => ({
    ...p, x: f(kind, "x", p.x, frame), y: f(kind, "y", p.y, frame),
    ...(p.in ? { in: handle(p.in) } : {}), ...(p.out ? { out: handle(p.out) } : {}),
  }));
};
export const storedPath = pathWith(storedAxis, (size) => 1 / size);
export const saidPath = pathWith(saidAxis, (size) => size);

/** Said the old way (0.5, 0.85) for a title or a graphic: it works, and is worth a word. */
export const sharesNote = (kind: string, p: XY | undefined): string | undefined => {
  const given = [p?.x, p?.y].filter((v): v is number => v !== undefined);
  return inShares(kind) && given.some((v) => v % 1 !== 0) && given.every((v) => Math.abs(v) <= 1)
    ? "position is in pixels from the middle of the frame, not a share of it, so this is the middle"
    : undefined;
};

interface Box { left: number; top: number; width: number; height: number }

/** The clip's own box around its position, at scale 1. */
export function boxOf(kind: string, clip: any, t: Transform, ctx: ApplyContext): Box {
  const frame = frameOf(ctx);
  const around = (width: number, height: number, ax = 0.5, ay = 0.5) => ({ left: -width * ax, top: -height * ay, width, height });
  if (kind === "video" || kind === "image") {
    const size = ctx.project.mediaLibrary.items.find((m) => m.id === (clip as Clip).mediaId)?.metadata;
    const shown = fitPicture(
      (size?.width || frame.width) * (t.crop?.width ?? 1), (size?.height || frame.height) * (t.crop?.height ?? 1),
      frame.width, frame.height, t.fitMode);
    return around(shown.width, shown.height, t.anchor?.x, t.anchor?.y);
  }
  if (kind === "text") {
    const { text, style } = clip as TextClip;
    let width = 0, height = 0;
    try {
      ({ width, height } = titleEngine.measureText(text, style, (frame.width * 0.9) / Math.max(0.01, Math.abs(t.scale?.x ?? 1))));
    } catch { /* no canvas to measure on */ }
    if (!(width > 0)) {
      const lines = text.split("\n");
      width = Math.min(frame.width * 0.9, Math.max(...lines.map((l) => l.length)) * style.fontSize * 0.5);
      height = lines.length * style.fontSize * (style.lineHeight || 1.2);
    }
    return around(width, height, style.textAlign === "left" ? 0 : style.textAlign === "right" ? 1 : 0.5,
      style.verticalAlign === "top" ? 0 : style.verticalAlign === "bottom" ? 1 : 0.5);
  }
  if ((clip as ShapeClip).shapeType) {
    const size = Math.min(frame.width, frame.height) * 0.15;
    return around(size, size);
  }
  const drawn = (clip as SVGClip).viewBox;
  return drawn ? around(drawn.width, drawn.height) : around(128, 128);
}

/** Is nothing of the clip on the frame with this transform (as stored)? */
function isOff(kind: string, clip: unknown, t: Transform, ctx: ApplyContext): boolean {
  const frame = frameOf(ctx), box = boxOf(kind, clip, t, ctx), turn = ((t.rotation ?? 0) * Math.PI) / 180;
  const cx = saidAxis(kind, "x", t.position.x, frame), cy = saidAxis(kind, "y", t.position.y, frame);
  const xs: number[] = [], ys: number[] = [];
  for (const u of [0, 1]) for (const v of [0, 1]) {
    const x = (box.left + u * box.width) * (t.scale?.x ?? 1), y = (box.top + v * box.height) * (t.scale?.y ?? 1);
    xs.push(cx + x * Math.cos(turn) - y * Math.sin(turn));
    ys.push(cy + x * Math.sin(turn) + y * Math.cos(turn));
  }
  return Math.max(...xs) <= 1 - frame.width / 2 || Math.min(...xs) >= frame.width / 2 - 1
    || Math.max(...ys) <= 1 - frame.height / 2 || Math.min(...ys) >= frame.height / 2 - 1;
}

const refusal = (kind: string, t: Transform, ctx: ApplyContext, when = "") => {
  const { width, height } = frameOf(ctx), at = saidPosition(kind, t.position, ctx);
  return `position${when} is x ${at.x}, y ${at.y}, which puts the whole clip off the frame. It counts pixels from the middle, and the ${width}x${height} frame reaches ${width / 2} to each side and ${height / 2} up and down.`;
};

/** Why a clip may not rest here, or null. `t` as it would be stored. */
export const restingProblem = (kind: string, clip: unknown, t: Transform, ctx: ApplyContext): string | null =>
  isOff(kind, clip, t, ctx) ? refusal(kind, t, ctx) : null;

/** The same for a moving clip: off the frame only before it comes in and after it leaves. */
export function movingProblem(kind: string, clip: { transform: Transform; duration: number }, keyframes: Keyframe[], ctx: ApplyContext): string | null {
  const points = keyframes.filter((k) => k.property.startsWith("position.")).map((k) => k.time);
  if (!points.length) return null;
  const times = [...new Set([...points, ...Array.from({ length: 61 }, (_, i) => (i * clip.duration) / 60)])].sort((a, b) => a - b);
  const seen = times.map((time) => {
    const t = animateTransform(clip.transform, keyframes, time, inShares(kind) ? frameOf(ctx) : undefined);
    return { time, t, off: isOff(kind, clip, t, ctx) };
  });
  const first = seen.findIndex((s) => !s.off), last = seen.map((s) => s.off).lastIndexOf(false);
  const wrong = first < 0 ? seen.find((s) => points.includes(s.time)) : seen.find((s, i) => s.off && i > first && i < last);
  return wrong
    ? `${refusal(kind, wrong.t, ctx, ` at ${round(wrong.time, 2)}s`)} A clip may only be outside before it comes in or after it leaves.`
    : null;
}
