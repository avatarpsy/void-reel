/**
 * THE TIMELINE AS IT IS HEARD, FOR PREVIEW AND EXPORT.
 *
 * Nested sequences become the clips inside them, two clips under a crossfade
 * with sound reach past their cut, and a clip with reverb or delay is followed
 * by what still rings when it ends. The mixers only place clips in time.
 */
import type { Clip, Project, Timeline, Track, Transition } from "../types";
import { compoundIdOfClip } from "../types/timeline";
import { flattenCompoundAudio } from "../timeline/flatten-compounds";
import { activeAudioEffects, chainKey, ringOf } from "./audio-effects-engine";
import { clipLevels, clipPan, gainAt, panAt, withLine, withPan } from "./clip-levels";
import { hasSpeedChanges, type Via } from "./retimed-audio";

/** `rings`: this is not the clip itself but what rings on after it.
 *  `via`: see RetimedClip. */
export type HeardClip = Clip & { readonly rings?: Clip; readonly via?: readonly Via[] };

const end = (c: Clip) => c.startTime + c.duration;
/** A cut is only a cut between neighbours; the picture uses the same distance. */
const meet = (a: Clip, b: Clip) => Math.abs(end(a) - b.startTime) <= 0.05;

/** `b` goes on exactly where `a` stops, in the same recording: a split. */
const goesOn = (a: Clip, b: Clip) =>
  a.mediaId === b.mediaId &&
  (a.audioTrackIndex ?? 0) === (b.audioTrackIndex ?? 0) &&
  (a.speed || 1) === (b.speed || 1) && !a.reversed && !b.reversed &&
  Math.abs(end(a) - b.startTime) < 0.002 &&
  Math.abs((a.inPoint ?? 0) + a.duration * (a.speed || 1) - (b.inPoint ?? 0)) < 0.002;

/** Does this crossfade take the sound with it? Those made before it could do
 *  not say so, and keep their hard cut. */
export const fadesSound = (t: Transition): boolean => t.params?.sound === true;

/** Seconds of recording left before and after what the clip plays. */
function spare(clip: Clip, project: Project): { before: number; after: number } {
  if (hasSpeedChanges(clip.id)) return { before: 0, after: 0 };
  const nest = compoundIdOfClip(clip);
  const media = project.mediaLibrary.items.find((m) => m.id === clip.mediaId);
  const length = nest
    ? project.compoundClips?.find((c) => c.id === nest)?.content.duration ?? 0
    : media?.metadata?.duration ?? 0;
  const speed = clip.speed || 1;
  const first = (clip.inPoint ?? 0) / speed;
  const last = Math.max(0, (length - (clip.inPoint ?? 0)) / speed - clip.duration);
  return clip.reversed ? { before: last, after: first } : { before: first, after: last };
}

/** Where the sound of two neighbours can lie over each other in a crossfade of
 *  `duration`: around the cut, as far as their recordings go. Null when both
 *  end there. */
export function soundOverlap(a: Clip, b: Clip, duration: number, project: Project): { early: number; late: number } | null {
  const early = Math.min(duration / 2, spare(b, project).before, a.duration);
  const late = Math.min(duration / 2, spare(a, project).after, b.duration);
  return early + late < 0.01 ? null : { early, late };
}

/** The clip started `before` seconds earlier and stopped `after` seconds later,
 *  as loud as `curve` (seconds from its cut on the timeline) lets it. */
function reach(clip: Clip, before: number, after: number, over: [number, number], curve: (t: number) => number): Clip {
  const levels = clipLevels(clip);
  const speed = clip.speed || 1;
  const length = clip.duration + before + after;
  const start = clip.startTime - before;
  const inPoint = (clip.inPoint ?? 0) - (clip.reversed ? after : before) * speed;
  const stops = [0, length, ...(levels.automationVolume ?? []).map((p) => p.time + before)];
  for (let i = 0; i <= 10; i++) {
    stops.push(over[0] + ((over[1] - over[0]) * i) / 10 - start);
    stops.push(before + ((levels.fadeIn ?? 0) * i) / 10, before + clip.duration - ((levels.fadeOut ?? 0) * i) / 10);
  }
  const place = clipPan(clip);
  const placed = withPan(clip, (place.panLine ?? []).map((p) => p.time + before), (t) => panAt(place, t - before));
  return {
    ...withLine(placed, stops.filter((t) => t >= 0 && t <= length), (t) =>
      gainAt(levels, clip.duration, Math.max(0, Math.min(clip.duration, t - before))) * curve(start + t)),
    startTime: start,
    duration: length,
    inPoint,
    outPoint: inPoint + length * speed,
  };
}

function crossfadeTrack(track: Track, project: Project): Track {
  const fades = (track.transitions ?? []).filter(fadesSound);
  if (fades.length === 0) return track;
  const clips = [...track.clips];
  for (const t of fades) {
    const i = clips.findIndex((c) => c.id === t.clipAId);
    const j = clips.findIndex((c) => c.id === t.clipBId);
    const a = track.clips.find((c) => c.id === t.clipAId);
    const b = track.clips.find((c) => c.id === t.clipBId);
    if (!a || !b || !meet(a, b) || a.muted || b.muted) continue;
    const overlap = soundOverlap(a, b, t.duration, project);
    if (!overlap) continue;
    const { early, late } = overlap;
    const from = b.startTime - early;
    const to = end(a) + late;
    const done = (at: number) => Math.max(0, Math.min(1, (at - from) / (to - from)));
    // One recording over itself adds up as it is; two different ones need more
    // of each in the middle, or the sound dips.
    const same = goesOn(a, b);
    const falling = (p: number) => (same ? 1 - p : Math.cos((p * Math.PI) / 2));
    clips[i] = reach(clips[i], 0, late, [from, to], (at) => falling(done(at)));
    clips[j] = reach(clips[j], early, 0, [from, to], (at) => falling(1 - done(at)));
  }
  return { ...track, clips };
}

function withCrossfades(project: Project): Project {
  const tracks = (list: Track[]) => list.map((t) => crossfadeTrack(t, project));
  return {
    ...project,
    timeline: { ...project.timeline, tracks: tracks(project.timeline.tracks) },
    compoundClips: project.compoundClips?.map((c) => ({ ...c, content: { ...c.content, tracks: tracks(c.content.tracks) } })),
  };
}

function withRings(track: Track): Track {
  if (track.type !== "audio" && track.type !== "video") return track;
  const rings: HeardClip[] = [];
  for (const clip of track.clips) {
    const effects = activeAudioEffects(clip);
    const ring = ringOf(effects);
    const level = gainAt(clipLevels(clip), clip.duration, clip.duration);
    if (ring.seconds === 0 || level < 1e-4) continue;
    // The next piece of a split already has the ring in it.
    if (track.clips.some((c) => c !== clip && !c.muted && goesOn(clip, c) && chainKey(activeAudioEffects(c)) === chainKey(effects))) continue;
    const place = clipPan(clip);
    rings.push({
      ...(place.panLine?.length ? withPan(clip, [], () => panAt(place, clip.duration)) : clip), id: `${clip.id}|ring`, rings: clip,
      startTime: end(clip), duration: ring.seconds, inPoint: 0, outPoint: ring.seconds, speed: 1, reversed: false,
      volume: level, keyframes: [], fade: { fadeIn: 0, fadeOut: ring.fadeOut },
    });
  }
  return rings.length > 0 ? { ...track, clips: [...track.clips, ...rings] } : track;
}

export function heardTimeline(project: Project): Timeline {
  const flat = flattenCompoundAudio(withCrossfades(project));
  return { ...flat, tracks: flat.tracks.map(withRings) };
}
