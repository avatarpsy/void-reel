/**
 * MOTION PATH. A clip's path is its position keyframes: a point is an x and a y at the same moment, and `curve` on
 * them bends the way in and out of it. So trim, split, copy and undo treat a path like any other movement. Along a
 * curve the clip keeps an even speed between two points, shaped by the first point's easing.
 */
import type { Keyframe } from "../types/timeline";
import { animationEngine } from "./animation-engine";

interface XY { x: number; y: number }
/** `in` and `out` are the handles, counted from the point itself. */
export interface PathPoint extends XY { time: number; easing: Keyframe["easing"]; in?: XY; out?: XY }
/** The kind of line. */
export type PathLine = "straight" | "smooth" | "curves";

const X = "position.x", Y = "position.y";
const near = (a: number, b: number) => Math.abs(a - b) < 1e-4;
const mix = (a: XY, b: XY, t: number): XY => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
const add = (a: XY, b: XY): XY => ({ x: a.x + b.x, y: a.y + b.y });
const less = (a: XY, b: XY): XY => ({ x: a.x - b.x, y: a.y - b.y });
const times = (a: XY, k: number): XY => ({ x: a.x * k, y: a.y * k });
const size = (a: XY) => Math.hypot(a.x, a.y);

type Curve = readonly [XY, XY, XY, XY];
export const curveOf = (a: PathPoint, b: PathPoint): Curve | null =>
  a.out || b.in ? [a, a.out ? add(a, a.out) : mix(a, b, 1 / 3), b.in ? add(b, b.in) : mix(b, a, 1 / 3), b] : null;

/** The curve cut in two at `t`. */
function cut([a, b, c, d]: Curve, t: number): [Curve, Curve] {
  const ab = mix(a, b, t), bc = mix(b, c, t), cd = mix(c, d, t);
  const abc = mix(ab, bc, t), bcd = mix(bc, cd, t), at = mix(abc, bcd, t);
  return [[a, ab, abc, at], [at, bcd, cd, d]];
}

/** Where on the curve a share of its length is reached. `unit` is what 1 across and 1 down are worth. */
function atLength(curve: Curve, share: number, unit: XY): number {
  if (share <= 0 || share >= 1) return share;
  const STEPS = 48;
  const reached = [0];
  let from: XY = curve[0];
  for (let i = 1; i <= STEPS; i++) {
    const to = cut(curve, i / STEPS)[0][3];
    reached.push(reached[i - 1] + Math.hypot((to.x - from.x) * unit.x, (to.y - from.y) * unit.y));
    from = to;
  }
  const want = share * reached[STEPS];
  const i = Math.max(1, reached.findIndex((r) => r >= want));
  return (i - 1 + (want - reached[i - 1]) / (reached[i] - reached[i - 1] || 1)) / STEPS;
}

/** One axis on its own. */
function axis(keyframes: readonly Keyframe[], property: string, time: number): number | undefined {
  const own = keyframes.filter((k) => k.property === property);
  const { value } = animationEngine.getValueAtTime(own, time);
  return typeof value === "number" ? value : undefined;
}

/** The points of the path, in the units the clip is stored in. `rest`: where it is without them. */
export function pathOf(keyframes: readonly Keyframe[] | undefined, rest: XY): PathPoint[] {
  const own = (keyframes ?? []).filter((k) => k.property === X || k.property === Y).sort((a, b) => a.time - b.time);
  const moments = own.map((k) => k.time).filter((t, i, all) => !i || !near(t, all[i - 1]));
  return moments.map((time) => {
    const [x, y] = [X, Y].map((property) => own.find((k) => k.property === property && near(k.time, time)));
    const handle = (side: "in" | "out") => {
      const h = { x: x?.curve?.[side], y: y?.curve?.[side] };
      return h.x === undefined && h.y === undefined ? {} : { [side]: { x: h.x ?? 0, y: h.y ?? 0 } };
    };
    return { time, x: axis(own, X, time) ?? rest.x, y: axis(own, Y, time) ?? rest.y, easing: (x ?? y)!.easing, ...handle("in"), ...handle("out") };
  });
}

/** The clip's keyframes with this path in place of the one it had. */
export function withPath(keyframes: readonly Keyframe[] | undefined, path: readonly PathPoint[]): Keyframe[] {
  const before = keyframes ?? [];
  const key = (side: "x" | "y", p: PathPoint): Keyframe => {
    const property = `position.${side}`;
    const same = before.find((k) => k.property === property && near(k.time, p.time));
    return {
      id: same?.id ?? `kf-path-${property}-${p.time.toFixed(4)}`, time: p.time, property, value: p[side], easing: p.easing,
      ...(p.in || p.out ? { curve: { ...(p.in ? { in: p.in[side] } : {}), ...(p.out ? { out: p.out[side] } : {}) } } : {}),
    };
  };
  return [...before.filter((k) => k.property !== X && k.property !== Y), ...path.flatMap((p) => [key("x", p), key("y", p)])];
}

const lengthShare = (a: PathPoint, b: PathPoint, time: number) =>
  animationEngine.applyEasing((time - a.time) / Math.max(1e-9, b.time - a.time), a.easing);

/** Where the clip is at a moment of it. */
export function positionAt(rest: XY, keyframes: readonly Keyframe[], time: number, unit: XY = { x: 1, y: 1 }): XY {
  if (keyframes.some((k) => k.curve)) {
    const path = pathOf(keyframes, rest);
    const i = path.findIndex((p, n) => n > 0 && time >= path[n - 1].time && time <= p.time);
    const curve = i > 0 && curveOf(path[i - 1], path[i]);
    if (curve) return cut(curve, atLength(curve, lengthShare(path[i - 1], path[i], time), unit))[0][3];
  }
  return { x: axis(keyframes, X, time) ?? rest.x, y: axis(keyframes, Y, time) ?? rest.y };
}

/** Which way the clip moves, in degrees from "to the right". While it stands still, the way it last went. */
export function headingAt(rest: XY, keyframes: readonly Keyframe[], time: number, unit: XY = { x: 1, y: 1 }): number {
  const moments = pathOf(keyframes, rest).map((p) => p.time);
  if (moments.length < 2) return 0;
  const STEP = 0.02;
  const first = moments[0], last = moments[moments.length - 1];
  const earlier = moments.filter((t) => t < time).reverse(), later = moments.filter((t) => t >= time);
  for (const t of [Math.min(last, Math.max(first, time)), ...earlier, ...later]) {
    const a = positionAt(rest, keyframes, Math.max(first, t - STEP), unit), b = positionAt(rest, keyframes, Math.min(last, t + STEP), unit);
    const x = (b.x - a.x) * unit.x, y = (b.y - a.y) * unit.y;
    if (Math.hypot(x, y) > 0.01) return (Math.atan2(y, x) * 180) / Math.PI;
  }
  return 0;
}

export const straightPath = (path: readonly PathPoint[]): PathPoint[] =>
  path.map(({ time, x, y, easing }) => ({ time, x, y, easing }));

/** Handles that lead one flowing line through every point; the ends of a closed one meet smoothly. In pixels. */
export function smoothPath(path: readonly PathPoint[]): PathPoint[] {
  const n = path.length;
  const plain = straightPath(path);
  if (n < 2) return plain;
  const closed = n > 2 && size(less(path[0], path[n - 1])) < 1;
  // A quarter turn between two points comes out as a quarter circle.
  const REACH = 0.39;
  const out = plain.map((p, i): PathPoint => {
    const before = plain[i - 1] ?? (closed ? plain[n - 2] : undefined), after = plain[i + 1] ?? (closed ? plain[1] : undefined);
    if (!before || !after) return p;
    const along = less(after, before), length = size(along);
    if (!length) return p;
    const way = times(along, REACH / length);
    return { ...p, in: times(way, -size(less(p, before))), out: times(way, size(less(after, p))) };
  });
  if (closed) return out;
  // An open end looks at its neighbour's handle.
  const toward = (p: PathPoint, q: PathPoint, handle?: XY): XY => times(less(handle ? add(q, handle) : q, p), 0.5);
  out[0] = { ...out[0], out: toward(out[0], out[1], out[1].in) };
  out[n - 1] = { ...out[n - 1], in: toward(out[n - 1], out[n - 2], out[n - 2].out) };
  return out;
}

/** What kind of line it is. In pixels. */
export function pathLine(path: readonly PathPoint[]): PathLine {
  if (!path.some((p) => p.in || p.out)) return "straight";
  const flat = (all: readonly PathPoint[]) => all.flatMap((p) => [p.in?.x ?? 0, p.in?.y ?? 0, p.out?.x ?? 0, p.out?.y ?? 0]);
  const smooth = flat(smoothPath(path));
  return flat(path).every((v, i) => Math.abs(v - smooth[i]) < 0.5) ? "smooth" : "curves";
}

/** One more point on the path at `time`, its line unchanged. Null where there is a point already, or no path. In pixels. */
export function insertPathPoint(path: readonly PathPoint[], time: number): PathPoint[] | null {
  const i = path.findIndex((p) => p.time > time);
  if (i < 1 || path.some((p) => Math.abs(p.time - time) < 0.02)) return null;
  const a = path[i - 1], b = path[i], curve = curveOf(a, b), share = lengthShare(a, b, time);
  if (!curve) return [...path.slice(0, i), { ...mix(a, b, share), time, easing: a.easing }, ...path.slice(i)];
  const [first, second] = cut(curve, atLength(curve, share, { x: 1, y: 1 }));
  const at = first[3];
  return [
    ...path.slice(0, i - 1),
    { ...a, out: less(first[1], a) },
    { ...at, time, easing: a.easing, in: less(first[2], at), out: less(second[1], at) },
    { ...b, in: less(second[2], b) },
    ...path.slice(i + 1),
  ];
}
