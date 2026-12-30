/**
 * A clip's motion path for the panel and the handles on the preview, in pixels from the middle of the frame. The path
 * is the clip's position keyframes (core motion-path.ts), so the Keyframes panel and the agent see the same points.
 */
import { insertPathPoint, pathLine, pathOf, smoothPath, straightPath, withPath, type Clip, type PathLine, type PathPoint } from "@openreel/core";
import { saidPath, storedPath } from "../agent/inspector-surfaces/position";
import { useEngineStore } from "../stores/engine-store";
import { useProjectStore } from "../stores/project-store";

type AnyClip = Pick<Clip, "id" | "startTime" | "duration" | "transform" | "keyframes">;

export function findClip(clipId: string): { clip: AnyClip; kind: string } | null {
  const footage = useProjectStore.getState().getClip(clipId);
  if (footage) return { clip: footage, kind: "video" };
  const { getGraphicsEngine, getTitleEngine } = useEngineStore.getState();
  const graphics = getGraphicsEngine();
  const other = getTitleEngine()?.getTextClip(clipId) ?? graphics?.getShapeClip(clipId) ?? graphics?.getSVGClip(clipId) ?? graphics?.getStickerClip(clipId);
  return other ? { clip: other as AnyClip, kind: "graphic" } : null;
}

export interface MotionPath { clip: AnyClip; rest: { x: number; y: number }; points: PathPoint[]; line: PathLine }

/** Fewer than two points is a clip that stands still. */
export function readMotionPath(clipId: string): MotionPath | null {
  const found = findClip(clipId);
  if (!found) return null;
  const { clip, kind } = found, frame = useProjectStore.getState().project.settings;
  const all = saidPath(kind, pathOf(clip.keyframes, clip.transform.position), frame);
  const points = all.length > 1 ? all : [];
  const [rest] = saidPath(kind, [{ time: 0, ...clip.transform.position, easing: "linear" }], frame);
  return { clip, rest, points, line: pathLine(points) };
}

export function writeMotionPath(clipId: string, points: readonly PathPoint[]): void {
  const found = findClip(clipId);
  if (!found) return;
  const { project, updateClipKeyframes } = useProjectStore.getState();
  updateClipKeyframes(clipId, withPath(found.clip.keyframes, storedPath(found.kind, points, project.settings)));
}

/** A smooth line stays smooth when its points change. */
const change = (path: MotionPath, points: readonly PathPoint[]) =>
  writeMotionPath(path.clip.id, path.line === "smooth" ? smoothPath(points) : points);

export function setPathLine(clipId: string, line: PathLine): void {
  const path = readMotionPath(clipId);
  if (!path || line === path.line) return;
  // Handles of one's own start a little shorter than the smooth ones, so the line barely moves.
  const own = (h?: { x: number; y: number }) => h && { x: h.x * 0.9, y: h.y * 0.9 };
  writeMotionPath(clipId, line === "straight" ? straightPath(path.points)
    : line === "smooth" ? smoothPath(path.points)
      : (path.line === "smooth" ? path.points : smoothPath(path.points)).map((p) => ({ ...p, in: own(p.in), out: own(p.out) })));
}

/** The path a clip had before it was switched off, for this sitting. */
const switchedOff = new Map<string, PathPoint[]>();

export function switchPath(clipId: string, on: boolean): void {
  const path = readMotionPath(clipId);
  if (!path || on === path.points.length > 0) return;
  if (!on) {
    switchedOff.set(clipId, path.points);
    writeMotionPath(clipId, []);
    return;
  }
  const { rest, clip } = path;
  writeMotionPath(clipId, switchedOff.get(clipId) ?? smoothPath([
    { time: 0, ...rest, easing: "linear" },
    { time: clip.duration, x: rest.x + 100, y: rest.y, easing: "linear" },
  ]));
}

export function clearPath(clipId: string): void {
  switchedOff.delete(clipId);
  writeMotionPath(clipId, []);
}

/** One more point: on after the last one, or, when the path already runs to the end, in the middle of its longest stretch. */
export function addPathPoint(clipId: string): void {
  const path = readMotionPath(clipId);
  if (!path?.points.length) return;
  const { points, clip } = path, last = points[points.length - 1];
  if (last.time < clip.duration - 0.02) {
    return change(path, [...points, { time: Math.min(clip.duration, last.time + clip.duration * 0.2), x: last.x + 50, y: last.y, easing: last.easing }]);
  }
  const gaps = points.slice(1).map((p, i) => p.time - points[i].time), i = gaps.indexOf(Math.max(...gaps));
  insertAt(clipId, points[i].time + gaps[i] / 2);
}

export function insertAt(clipId: string, time: number): void {
  const path = readMotionPath(clipId), points = path && insertPathPoint(path.points, time);
  if (points) change(path, points);
}

export function movePathPoint(clipId: string, index: number, to: { x: number; y: number }): void {
  const path = readMotionPath(clipId);
  if (path) change(path, path.points.map((p, i) => (i === index ? { ...p, ...to } : p)));
}

export function movePathHandle(clipId: string, index: number, side: "in" | "out", to: { x: number; y: number }): void {
  const path = readMotionPath(clipId);
  if (path) writeMotionPath(clipId, path.points.map((p, i) => (i === index ? { ...p, [side]: { x: to.x - p.x, y: to.y - p.y } } : p)));
}

export function removePathPoint(clipId: string, index: number): void {
  const path = readMotionPath(clipId);
  if (path && path.points.length > 2) change(path, path.points.filter((_, i) => i !== index));
}
