/**
 * A title, graphic or clip pinned to something in footage. The pin is saved with it: where the thing went, in seconds
 * of the source. Its keyframes are made from that and from how the footage lies on the timeline, so when the footage is
 * trimmed, moved, split or sped up they are made again in the same edit. They need no undo step of their own: undoing
 * the edit puts the footage back, and the keyframes with it. Moved by hand, the clip keeps the person's keyframes.
 */
import { animateTransform, clipSourceTime, getSpeedEngine, withPath, type Clip, type Keyframe, type PathPoint, type Pin } from "@openreel/core";
import { storedPath } from "../agent/inspector-surfaces/position";
import { useEngineStore } from "../stores/engine-store";
import { useProjectStore } from "../stores/project-store";
import { allGraphicClips, applyClipEngineState, captureClipEngineState } from "./clip-engine-state";
import { findClip } from "./motion-path";
import { toFramePixels } from "./picture-tools";
import { placeAt, thinned } from "./track-path";

type Pinned = Pick<Clip, "id" | "startTime" | "duration" | "transform" | "keyframes"> & { pin?: Pin };

const project = () => useProjectStore.getState().project;
const isWay = (k: Keyframe) => /^(position|scale)\./.test(k.property);
export const wayOf = (keyframes: readonly Keyframe[]) => keyframes.filter(isWay);

/** The clips that show the footage the pin was made on: that clip, and its other parts after a split. */
const showing = (pin: Pick<Pin, "clipId" | "mediaId">): Clip[] => project().timeline.tracks
  .flatMap((t) => (t.type === "audio" ? [] : t.clips))
  .filter((c) => c.mediaId === pin.mediaId)
  .sort((a, b) => Number(b.id === pin.clipId) - Number(a.id === pin.clipId));

/** Where the thing is in the frame at a moment of a clip, and how wide in shares of the clip's box. */
export function thingAt(footage: Clip, points: Pin["points"], time: number) {
  const { width, height } = project().settings, local = time - footage.startTime;
  const now = { ...footage, transform: animateTransform(footage.transform, footage.keyframes, local) };
  const p = placeAt(points, clipSourceTime(footage, local));
  return { ...toFramePixels(now, p, width, height), size: p.width * now.transform.scale.x };
}

const SIZE = "kf-track-size-";

/** The keyframes a pinned clip has now that the footage lies as it does. Null: the two never show together. */
export function pinnedKeyframes(clip: Pinned, kind: string, pin: Pin): Keyframe[] | null {
  const { settings } = project(), from = clip.startTime, to = from + clip.duration;
  const shots = showing(pin), first = pin.points[0].t - 0.05, last = pin.points[pin.points.length - 1].t + 0.05;
  const shotAt = (time: number) => shots.find((c) => {
    if (time < c.startTime || time >= c.startTime + c.duration) return false;
    const source = clipSourceTime(c, time - c.startTime);
    return c.id === pin.clipId || (source >= first && source <= last);
  });
  const count = Math.max(1, Math.round(clip.duration * (settings.frameRate || 30)));
  const times = [
    ...Array.from({ length: count + 1 }, (_, i) => from + (clip.duration * i) / count),
    // Just before the end of a shot: at the end itself the next one shows.
    ...shots.flatMap((c) => [c.startTime, c.startTime + c.duration - 1e-3]),
  ].filter((t) => t >= from && t <= to).sort((a, b) => a - b).filter((t, i, all) => !i || t > all[i - 1] + 1e-6);
  const way = times.flatMap((time) => {
    const shot = shotAt(time);
    if (!shot) return [];
    const at = thingAt(shot, pin.points, time), s = pin.followSize ? at.size / pin.size : 1;
    return [{
      time: time - from, s,
      x: at.x + (pin.beside.x * s + pin.offset.x) * settings.width, y: at.y + (pin.beside.y * s + pin.offset.y) * settings.height,
    }];
  });
  if (!way.length) return null;
  const fine = thinned(way, (p) => p.time, { x: 0.5, y: 0.5, ...(pin.followSize ? { s: 0.004 } : {}) });
  const path: PathPoint[] = fine.map(({ time, x, y }) => ({ time, x, y, easing: "linear" }));
  const sizes: Keyframe[] = pin.followSize ? (["x", "y"] as const).flatMap((axis) => fine.map(({ time, s }) => ({
    id: `${SIZE}${axis}-${time.toFixed(4)}`, time, property: `scale.${axis}`, value: pin.scale[axis] * s, easing: "linear" as const,
  }))) : [];
  // The sizes of an earlier run go; ones of its own stay unless it follows the size.
  const rest = clip.keyframes.filter((k) => !k.id.startsWith(SIZE) && !(pin.followSize && k.property.startsWith("scale.")));
  return [...withPath(rest, storedPath(kind, path, settings)), ...sizes];
}

/** The same way to the eye, whatever its points: a split or a saved project may hold it differently. */
function sameWay(clip: Pinned, kind: string, a: readonly Keyframe[], b: readonly Keyframe[]): boolean {
  const { width, height } = project().settings, frame = kind === "video" ? undefined : { width, height };
  const px = kind === "video" ? { x: 1, y: 1 } : { x: width, y: height };
  const times = [...new Set([...a, ...b].filter(isWay).map((k) => k.time))].sort((p, q) => p - q);
  return times.flatMap((t, i) => (i ? [(t + times[i - 1]) / 2, t] : [t])).filter((t) => t >= 0 && t <= clip.duration).every((t) => {
    const p = animateTransform(clip.transform, a as Keyframe[], t, frame), q = animateTransform(clip.transform, b as Keyframe[], t, frame);
    return Math.abs(p.position.x - q.position.x) * px.x < 1.5 && Math.abs(p.position.y - q.position.y) * px.y < 1.5
      && Math.abs(p.scale.x - q.scale.x) < 0.02 && Math.abs(p.scale.y - q.scale.y) < 0.02;
  });
}

/** The pin of a clip that still goes with it, moved by nobody since. */
export function pinOf(clipId: string): Pin | null {
  const found = findClip(clipId), clip = found?.clip as Pinned | undefined;
  if (!found || !clip?.pin) return null;
  const made = pinnedKeyframes(clip, found.kind, clip.pin);
  return made && sameWay(clip, found.kind, clip.keyframes, made) ? clip.pin : null;
}

/** Keyframes and pin of any kind of clip, with no undo step. */
export function setPinned(clipId: string, keyframes: Keyframe[], pin: Pin | undefined): void {
  const { getClip } = useProjectStore.getState(), now = project();
  const put = <T extends object>(clip: T): T => {
    const { pin: _, ...rest } = clip as T & { pin?: Pin };
    return { ...rest, keyframes, ...(pin ? { pin } : {}) } as unknown as T;
  };
  const titles = useEngineStore.getState().getTitleEngine();
  if (getClip(clipId)) {
    const tracks = now.timeline.tracks.map((t) => (t.clips.some((c) => c.id === clipId) ? { ...t, clips: t.clips.map((c) => (c.id === clipId ? put(c) : c)) } : t));
    return useProjectStore.setState({ project: { ...now, timeline: { ...now.timeline, tracks }, modifiedAt: Date.now() } });
  }
  if (titles?.getTextClip(clipId)) {
    titles.loadTextClips(titles.getAllTextClips().map((c) => (c.id === clipId ? put(c) : c)));
    return useProjectStore.setState({ project: { ...now, textClips: titles.getAllTextClips(), modifiedAt: Date.now() } });
  }
  const engine = captureClipEngineState(clipId);
  if (!engine.graphic) return;
  applyClipEngineState(clipId, { ...engine, graphic: put(engine.graphic) });
  useProjectStore.setState({ project: { ...now, modifiedAt: Date.now() } });
}

/** What was last seen of each pinned clip: how everything lay, the way made for that, and whether the clip still had it. */
type Seen = { key: string; made: Keyframe[] | null; had: readonly Keyframe[]; live: boolean };
let seen = new Map<string, Seen>();

function follow(): void {
  const titles = useEngineStore.getState().getTitleEngine();
  const all: Pinned[] = [...project().timeline.tracks.flatMap((t) => t.clips), ...(titles?.getAllTextClips() ?? []), ...(allGraphicClips() as unknown as Pinned[])];
  const next = new Map<string, Seen>();
  const write: Array<[Pinned, Keyframe[]]> = [];
  for (const clip of all) {
    const { pin } = clip;
    if (!pin) continue;
    const { width, height, frameRate } = project().settings;
    const key = JSON.stringify([
      clip.startTime, clip.duration, width, height, frameRate, pin,
      showing(pin).map((c) => [c.id, c.startTime, c.duration, c.inPoint, c.outPoint, c.transform, c.keyframes, getSpeedEngine().getClipSpeedData(c.id)]),
    ]);
    const was = seen.get(clip.id), { kind } = findClip(clip.id)!;
    if (was?.key === key) {
      next.set(clip.id, was.had === clip.keyframes ? was : { ...was, had: clip.keyframes, live: !!was.made && sameWay(clip, kind, clip.keyframes, was.made) });
      continue;
    }
    const made = pinnedKeyframes(clip, kind, pin);
    // While a project loads, the footage and its speed may come after the pinned clip: it counts once they fit.
    const live = !!was?.live || (!!made && sameWay(clip, kind, clip.keyframes, made));
    // Apart for now, it keeps what it had and goes on when they meet again.
    next.set(clip.id, { key, made: made ?? was?.made ?? null, had: clip.keyframes, live });
    if (was?.live && made) write.push([clip, made]);
  }
  seen = next;
  for (const [clip, made] of write) setPinned(clip.id, made, clip.pin);
}

let started = false;
/** After the speed sync, which it reads. */
export function startPins(): void {
  if (started) return;
  started = true;
  follow();
  useProjectStore.subscribe((s) => s.project, follow);
}
