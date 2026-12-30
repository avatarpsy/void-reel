/**
 * THE SOUND OF A RETIMED CLIP, FOR PREVIEW AND EXPORT.
 *
 * Both used `playbackRate`, with three faults, measured on exported files:
 * a 2x clip went silent halfway (`start()`'s duration counts buffer seconds,
 * not heard seconds), a reversed clip was silent throughout (Web Audio has no
 * negative rate), and a speed ramp left the sound at normal speed under a
 * picture that ramped.
 *
 * Here the sound is resampled along the SpeedEngine's own map from playback
 * time to source time, the one the picture is drawn from, so the two cannot
 * drift. Pitch moves with speed, as it did before. A freeze frame is silent.
 */
import { getSpeedEngine } from "../video/speed-engine";

export interface RetimedClip {
  clipId: string;
  inPoint: number;
  /** Seconds the clip lasts on the timeline. */
  duration: number;
  speed?: number;
  reversed?: boolean;
  /** The sequences it is heard through, outermost first. */
  via?: readonly Via[];
}

/**
 * A clip in a sequence that has its own speed, or a ramped clip its sequence
 * cuts: seconds into the piece → seconds into the clip's own playback, by way
 * of the speed of the sequence clip.
 */
export interface Via {
  sequence: Pick<RetimedClip, "clipId" | "duration" | "speed" | "reversed">;
  /** Where the piece starts, in seconds of the sequence clip's playback. */
  from: number;
  /** Where the clip starts, in seconds of what the sequence clip plays. */
  start: number;
  /** How long the clip is, before the sequence cuts or retimes it. */
  length: number;
}

/** A ramp or a freeze frame: more than one speed for the whole clip. */
export function hasSpeedChanges(clipId: string): boolean {
  const data = getSpeedEngine().getClipSpeedData(speedIdOf(clipId));
  return !!data && (data.keyframes.length > 0 || data.freezeFrames.length > 0);
}

export function isRetimed(clip: Pick<RetimedClip, "clipId" | "speed" | "reversed" | "via">): boolean {
  return !!clip.via || (clip.speed || 1) !== 1 || !!clip.reversed || hasSpeedChanges(clip.clipId);
}

/** A clip inside a nested sequence is `sequence::clip`; its speed is the clip's. */
const speedIdOf = (clipId: string) => clipId.split("::").pop() as string;

/** Playback time inside the clip → seconds into the clip's source span. */
export function sourceMap({ via, ...clip }: Omit<RetimedClip, "inPoint">): (t: number) => number {
  if (via?.length) {
    const [{ sequence, from, start, length }, ...inner] = via;
    const outer = sourceMap(sequence);
    const own = sourceMap({ ...clip, duration: length, via: inner });
    return (t) => own(Math.max(0, Math.min(length, outer(from + t) - start)));
  }
  const engine = getSpeedEngine();
  const id = speedIdOf(clip.clipId);
  const fits = () => Math.abs(engine.getEffectiveDuration(id) - clip.duration) < 0.01;
  if (hasSpeedChanges(id) || (engine.getClipSpeedData(id) && fits())) {
    return (t) => engine.getSourceTimeAtPlaybackTime(id, t);
  }
  // No engine entry, or a copy of another length (cut shorter by its sequence,
  // longer under a crossfade): the clip's own fields.
  const speed = clip.speed || 1;
  const span = clip.duration * speed;
  return (t) => Math.max(0, Math.min(span, clip.reversed ? span - t * speed : t * speed));
}

/**
 * `buffer` holds the whole media file. Returns the clip as it is heard, from
 * `from` seconds into the clip, `length` seconds long, to play at normal rate.
 */
export function renderRetimedAudio(
  buffer: AudioBuffer,
  clip: RetimedClip,
  from = 0,
  length = clip.duration - from,
): AudioBuffer {
  const rate = buffer.sampleRate;
  const frames = Math.max(1, Math.round(length * rate));
  const out = new AudioBuffer({ numberOfChannels: buffer.numberOfChannels, length: frames, sampleRate: rate });
  const at = sourceMap(clip);
  const step = Math.max(1, Math.round(rate / 100));
  const blocks = Math.ceil(frames / step);
  const knots = new Float64Array(blocks + 1);
  for (let b = 0; b <= blocks; b++) knots[b] = (clip.inPoint + at(from + (b * step) / rate)) * rate;

  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const src = buffer.getChannelData(ch);
    const dst = out.getChannelData(ch);
    for (let b = 0; b < blocks; b++) {
      const slope = (knots[b + 1] - knots[b]) / step;
      if (Math.abs(slope) < 1e-3) continue;
      const end = Math.min(frames, (b + 1) * step);
      for (let i = b * step, p = knots[b]; i < end; i++, p += slope) {
        const k = Math.floor(p);
        if (k < 0 || k + 1 >= src.length) continue;
        dst[i] = src[k] + (src[k + 1] - src[k]) * (p - k);
      }
    }
  }
  return out;
}

const cache = new WeakMap<AudioBuffer, Map<string, AudioBuffer>>();

/** The whole retimed clip, kept per media buffer; for the live scheduler, which
 *  asks again on every tick. */
export function cachedRetimedAudio(buffer: AudioBuffer, clip: RetimedClip): AudioBuffer {
  const key = JSON.stringify([clip, getSpeedEngine().getClipSpeedData(speedIdOf(clip.clipId)) ?? null]);
  let byKey = cache.get(buffer);
  if (!byKey) cache.set(buffer, (byKey = new Map()));
  let hit = byKey.get(key);
  if (!hit) {
    if (byKey.size >= 8) byKey.delete(byKey.keys().next().value as string);
    byKey.set(key, (hit = renderRetimedAudio(buffer, clip)));
  }
  return hit;
}
