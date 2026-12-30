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
}

export function isRetimed(clip: Pick<RetimedClip, "clipId" | "speed" | "reversed">): boolean {
  if ((clip.speed || 1) !== 1 || clip.reversed) return true;
  const data = getSpeedEngine().getClipSpeedData(clip.clipId);
  return !!data && (data.keyframes.length > 0 || data.freezeFrames.length > 0);
}

/** Playback time inside the clip → seconds into the clip's source span. */
function sourceMap(clip: RetimedClip): (t: number) => number {
  const engine = getSpeedEngine();
  if (engine.getClipSpeedData(clip.clipId)) return (t) => engine.getSourceTimeAtPlaybackTime(clip.clipId, t);
  // No engine entry (a copy inside a nested sequence): the clip's own fields.
  const speed = clip.speed || 1;
  const span = clip.duration * speed;
  return (t) => Math.max(0, Math.min(span, clip.reversed ? span - t * speed : t * speed));
}

/**
 * `buffer` holds the whole media file. Returns the clip as it is heard, from
 * `from` seconds into the clip, `length` seconds long, to play at normal rate.
 */
export function renderRetimedAudio(
  context: BaseAudioContext,
  buffer: AudioBuffer,
  clip: RetimedClip,
  from = 0,
  length = clip.duration - from,
): AudioBuffer {
  const rate = buffer.sampleRate;
  const frames = Math.max(1, Math.round(length * rate));
  const out = context.createBuffer(buffer.numberOfChannels, frames, rate);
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
export function cachedRetimedAudio(context: BaseAudioContext, buffer: AudioBuffer, clip: RetimedClip): AudioBuffer {
  const key = JSON.stringify([clip, getSpeedEngine().getClipSpeedData(clip.clipId) ?? null]);
  let byKey = cache.get(buffer);
  if (!byKey) cache.set(buffer, (byKey = new Map()));
  let hit = byKey.get(key);
  if (!hit) {
    if (byKey.size >= 8) byKey.delete(byKey.keys().next().value as string);
    byKey.set(key, (hit = renderRetimedAudio(context, buffer, clip)));
  }
  return hit;
}
