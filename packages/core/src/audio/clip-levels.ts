/**
 * HOW LOUD A CLIP IS AT EACH MOMENT: its volume or volume line, times its
 * fades. The preview and the export both schedule this one curve, in time
 * counted from the start of the clip, so it does not matter in which pieces
 * the clip is played or rendered.
 */
import type { Clip } from "../types/timeline";

export interface ClipLevels {
  /** Gain, 1 = unchanged. Used where there is no volume line. */
  volume: number;
  /** The volume line: seconds into the clip, gain. Replaces `volume`. */
  automationVolume?: ReadonlyArray<{ time: number; value: number }>;
  fadeIn?: number;
  fadeOut?: number;
}

type LevelledClip = Pick<Clip, "volume" | "effects" | "duration"> & Partial<Pick<Clip, "muted" | "keyframes" | "fade">>;

/** `muted` clips are silent, with no line that would bring them back. */
export function clipLevels(clip: LevelledClip): ClipLevels {
  if (clip.muted) return { volume: 0 };
  return {
    volume: clip.volume ?? 1,
    automationVolume: (clip.keyframes ?? [])
      .filter((k) => k.property === "volume" && typeof k.value === "number" && Number.isFinite(k.value))
      .map((k) => ({ time: k.time, value: k.value as number }))
      .sort((a, b) => a.time - b.time),
    fadeIn: clip.fade?.fadeIn,
    fadeOut: clip.fade?.fadeOut,
  };
}

/**
 * The clip at another volume. A volume line takes the place of `volume`, so it
 * moves with it: "half as loud" is half as loud with or without a line.
 */
export function withVolume<T extends Pick<Clip, "volume" | "keyframes">>(clip: T, volume: number): T {
  const ratio = Math.max(volume, 1e-4) / Math.max(clip.volume ?? 1, 1e-4);
  return {
    ...clip,
    volume,
    keyframes: (clip.keyframes ?? []).map((k) =>
      (k.property === "volume" || k.property === VOLUME_BEFORE_DUCK) && typeof k.value === "number"
        ? { ...k, value: k.value * ratio }
        : k),
  };
}

/** Where a ducked clip keeps the volume line it had before. */
export const VOLUME_BEFORE_DUCK = "volumeBeforeDuck";

/**
 * A clip inside a nested sequence, heard through the sequence's own volume,
 * line and fades. `offset` is where the clip starts inside the sequence clip.
 */
export function throughGroup(clip: Clip, group: Clip, offset: number): Clip {
  const outer = clipLevels(group);
  const line = outer.automationVolume ?? [];
  if (!line.length && !outer.fadeIn && !outer.fadeOut) return withVolume(clip, (clip.volume ?? 1) * outer.volume);
  const inner = clipLevels(clip);
  const { fadeIn = 0, fadeOut = 0 } = outer;
  const stops = [0, clip.duration, ...(inner.automationVolume ?? []).map((p) => p.time)];
  const own = [inner.fadeIn ?? 0, clip.duration - (inner.fadeOut ?? 0)];
  for (const t of [...line.map((p) => p.time), fadeIn, group.duration - fadeOut]) stops.push(t - offset);
  for (let i = 0; i <= 10; i++) {
    stops.push((fadeIn * i) / 10 - offset, group.duration - (fadeOut * i) / 10 - offset, (own[0] * i) / 10, clip.duration - ((clip.duration - own[1]) * i) / 10);
  }
  return withLine(clip, stops.filter((t) => t >= 0 && t <= clip.duration), (time) =>
    gainAt(inner, clip.duration, time) * gainAt(outer, group.duration, time + offset));
}

/** The clip with its whole loudness, fades included, as one volume line. */
export function withLine(clip: Clip, stops: number[], value: (t: number) => number): Clip {
  return {
    ...clip,
    fade: undefined,
    keyframes: [
      ...(clip.keyframes ?? []).filter((k) => k.property !== "volume"),
      ...[...new Set(stops)].sort((a, b) => a - b).map((time) => ({
        id: `line-${time}`, time, property: "volume", easing: "linear" as const, value: value(time),
      })),
    ],
  };
}

/** The clip's own left/right position, -1 to 1. The track's is added to it. */
export function clipPan(clip: Pick<Clip, "effects">): number {
  const value = (clip.effects ?? []).find((e) => e.type === "pan")?.params.value;
  return typeof value === "number" ? value : 0;
}

export function gainAt(levels: ClipLevels, duration: number, t: number): number {
  const line = levels.automationVolume ?? [];
  let g = levels.volume;
  if (line.length > 0) {
    const after = line.findIndex((p) => p.time >= t);
    if (after === 0) g = line[0].value;
    else if (after < 0) g = line[line.length - 1].value;
    else {
      const a = line[after - 1];
      const b = line[after];
      g = b.time > a.time ? a.value + ((b.value - a.value) * (t - a.time)) / (b.time - a.time) : b.value;
    }
  }
  const { fadeIn = 0, fadeOut = 0 } = levels;
  if (fadeIn > 0 && t < fadeIn) g *= Math.max(0, t / fadeIn);
  if (fadeOut > 0 && t > duration - fadeOut) g *= Math.max(0, (duration - t) / fadeOut);
  return Number.isFinite(g) ? Math.max(0, g) : 0;
}

/**
 * Put the curve on a gain, for the part of the clip from `from` to `to`
 * seconds, heard from context time `at`.
 */
export function scheduleGain(param: AudioParam, levels: ClipLevels, duration: number, from: number, to: number, at: number): void {
  const line = levels.automationVolume ?? [];
  const { fadeIn = 0, fadeOut = 0 } = levels;
  param.cancelScheduledValues(0);
  param.setValueAtTime(gainAt(levels, duration, from), at);
  if (line.length === 0 && !fadeIn && !fadeOut) return;
  const stops = [...line.map((p) => p.time), fadeIn, duration - fadeOut, duration];
  // A line under a fade is a curve, not a straight ramp.
  if (line.length > 0 || fadeIn + fadeOut > duration) {
    for (let i = 1; i < 10; i++) stops.push((fadeIn * i) / 10, duration - (fadeOut * i) / 10);
  }
  for (const t of [...new Set([...stops.filter((s) => s > from && s < to), to])].sort((a, b) => a - b)) {
    param.linearRampToValueAtTime(gainAt(levels, duration, t), at + (t - from));
  }
}
