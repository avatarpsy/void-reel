/**
 * HEAR PART OF THE TIMELINE: chosen clips through the export's own mixer, in
 * timeline time, so trims, speed, effects and nested sequences are right by
 * themselves. Ducking, beats and loudness all listen here.
 */
import { flattenCompoundAudio, getAudioEngine, type Clip, type Project } from "@openreel/core";

/** The bytes of a media file, fetched when only its address is here. */
export async function mediaBytes(media: { blob?: Blob | null; originalUrl?: string }): Promise<Blob | null> {
  if (media.blob || !media.originalUrl) return media.blob ?? null;
  return (await import("./voidspace-loader")).fetchMediaBlob(media.originalUrl);
}

const PIECE_SEC = 30;

/** Sound clips by id, with those inside nested sequences as `sequence::clip`. */
export const soundClips = (project: Project): Clip[] =>
  flattenCompoundAudio(project).tracks.filter((t) => t.type === "audio" || t.type === "video").flatMap((t) => t.clips);

/** The project with the bytes of every used file at hand. */
async function withMedia(project: Project, clips: Clip[]): Promise<Project> {
  const used = new Set(clips.map((c) => c.mediaId));
  const items = await Promise.all(project.mediaLibrary.items.map(async (m) =>
    used.has(m.id) ? { ...m, blob: await mediaBytes(m) } : m));
  const silent = items.find((m) => used.has(m.id) && !m.blob);
  if (silent) throw new Error(`the file of "${silent.name}" could not be read`);
  return { ...project, mediaLibrary: { ...project.mediaLibrary, items } };
}

/**
 * Some clips on their own, as one channel, from `from` to `to` seconds.
 * It hears them at the file's own level: no volume, line, fade, mute or track
 * fader. A sequence's id hears everything in it.
 */
export async function hearClips(project: Project, clipIds: string[], from: number, to: number): Promise<{ samples: Float32Array; sampleRate: number }> {
  const flat = flattenCompoundAudio(project);
  const wanted = (id: string) => clipIds.some((w) => id === w || id.startsWith(`${w}::`));
  const tracks = flat.tracks.map((t) => ({
    ...t,
    muted: false, solo: false, volume: 1, pan: 0,
    clips: t.clips.filter((c) => wanted(c.id)).map((c) => ({ ...c, muted: false, volume: 1, fade: undefined, keyframes: [] })),
  })).filter((t) => t.clips.length > 0);
  const ready = await withMedia({ ...project, timeline: { ...flat, tracks } }, tracks.flatMap((t) => t.clips));
  const engine = getAudioEngine();
  await engine.initialize();
  const rate = project.settings.sampleRate || 48000;
  // Half the rate is plenty to listen for words and beats in.
  const every = rate >= 44000 ? 2 : 1;
  const sampleRate = rate / every;
  const samples = new Float32Array(Math.max(1, Math.ceil((to - from) * sampleRate)));
  for (let at = from; at < to; at += PIECE_SEC) {
    const { buffer } = await engine.renderAudio(ready, at, Math.min(PIECE_SEC, to - at));
    const offset = Math.round((at - from) * sampleRate);
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const data = buffer.getChannelData(c);
      for (let i = 0; i < data.length; i++) {
        const k = offset + Math.floor(i / every);
        if (k < samples.length) samples[k] += data[i] / buffer.numberOfChannels / every;
      }
    }
  }
  return { samples, sampleRate };
}

/** Everything together, before the master volume and the limiter. */
export async function hearMix(project: Project): Promise<{ channels: Float32Array[]; sampleRate: number }> {
  const clips = soundClips(project).filter((c) => !c.muted);
  const ready = await withMedia(project, clips);
  const engine = getAudioEngine();
  await engine.initialize();
  const sampleRate = project.settings.sampleRate || 48000;
  const duration = Math.max(0, ...clips.map((c) => c.startTime + c.duration));
  const channels = Array.from({ length: project.settings.channels || 2 }, () => new Float32Array(Math.ceil(duration * sampleRate)));
  for (let at = 0; at < duration; at += PIECE_SEC) {
    const { buffer } = await engine.renderAudio(ready, at, Math.min(PIECE_SEC, duration - at));
    const offset = Math.round(at * sampleRate);
    channels.forEach((c, i) => c.set(buffer.getChannelData(i).subarray(0, c.length - offset), offset));
  }
  return { channels, sampleRate };
}
