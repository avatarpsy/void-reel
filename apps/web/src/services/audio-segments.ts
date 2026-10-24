import { streamSourceFor } from "./media-ranges";
import type { JobHint } from "./media-fetch-scheduler";

/**
 * SOUND FROM THE FIRST BYTES.
 *
 * A remote clip's audio used to be decoded only after its whole file had
 * arrived. Now it is decoded in short SEGMENTs straight from the byte ranges
 * that hold them (mediabunny demuxes the container and reads only the audio
 * samples it needs), so a clip is audible as soon as its first segment is
 * decoded, and the rest follows ahead of the playhead.
 *
 * Segments are cut on exact sample positions, so playing them back to back is
 * gapless; Preview schedules them as consecutive pieces of the clip.
 */
export const SEG = 6;
const MAX_SEGMENTS = 48; // ≈ 5 min of stereo at 48 kHz

interface Opened {
  input: { [Symbol.dispose]?: () => void };
  track: unknown;
  duration: number;
  at: number;
}

const opened = new Map<string, Promise<Opened | null>>();
const segments = new Map<string, AudioBuffer>();
const inFlight = new Map<string, Promise<AudioBuffer | null>>();
const silent = new Set<string>();

const skey = (id: string, track: number, k: number) => `${id}:${track}:${k}`;

function keep(key: string, buf: AudioBuffer) {
  segments.delete(key);
  segments.set(key, buf);
  while (segments.size > MAX_SEGMENTS) segments.delete(segments.keys().next().value as string);
}

async function open(item: { id: string; originalUrl?: string | null }, trackIndex: number, at = 0): Promise<Opened | null> {
  const key = `${item.id}:${trackIndex}`;
  let p = opened.get(key);
  if (!p) {
    p = (async () => {
      const state: Opened = { input: {}, track: null, duration: 0, at };
      const source = await streamSourceFor(item, () => ({ kind: "play", at: state.at, audible: true }));
      if (!source) return null;
      const { Input, ALL_FORMATS } = await import("mediabunny");
      const input = new Input({ source: source as never, formats: ALL_FORMATS });
      const tracks = await input.getAudioTracks();
      const track = tracks[trackIndex] ?? (await input.getPrimaryAudioTrack()) ?? tracks[0] ?? null;
      if (!track || !(await track.canDecode())) {
        input[Symbol.dispose]?.();
        return null;
      }
      state.input = input as never;
      state.track = track;
      state.duration = await track.computeDuration();
      return state;
    })().catch((e) => { console.warn(`[audio-segments] cannot open ${item.id}:`, e); return null; });
    opened.set(key, p);
    void p.then((o) => { if (!o) { opened.delete(key); silent.add(key); } });
  }
  return p;
}

/** The decoded segment if it is already here (never waits). */
export function peekSegment(mediaId: string, trackIndex: number, k: number): AudioBuffer | null {
  const b = segments.get(skey(mediaId, trackIndex, k));
  return b ?? null;
}

/** True once the media is known to have no decodable audio. */
export function isSilentMedia(mediaId: string, trackIndex: number): boolean {
  return silent.has(`${mediaId}:${trackIndex}`);
}

/**
 * Decode segment `k` (media seconds [k·SEG, (k+1)·SEG)). `hint.at` is the
 * timeline second it will be heard at, which ranks its byte reads.
 */
export function loadSegment(
  item: { id: string; originalUrl?: string | null },
  trackIndex: number,
  k: number,
  hint: JobHint,
): Promise<AudioBuffer | null> {
  const key = skey(item.id, trackIndex, k);
  const have = segments.get(key);
  if (have) return Promise.resolve(have);
  const running = inFlight.get(key);
  if (running) return running;
  const job = (async () => {
    const o = await open(item, trackIndex, hint.at ?? 0);
    if (!o) return null;
    const s0 = k * SEG;
    const s1 = Math.min(o.duration, s0 + SEG);
    if (s1 <= s0) return null;
    o.at = hint.at ?? o.at;
    const { AudioBufferSink } = await import("mediabunny");
    const sink = new AudioBufferSink(o.track as never);
    let out: AudioBuffer | null = null;
    let frames = 0;
    for await (const w of sink.buffers(s0, s1)) {
      const src = w.buffer;
      const sr = src.sampleRate;
      if (!out) {
        frames = Math.max(1, Math.round((s1 - s0) * sr));
        out = new AudioBuffer({ numberOfChannels: src.numberOfChannels, length: frames, sampleRate: sr });
      }
      const at = Math.round((w.timestamp - s0) * sr);
      const from = Math.max(0, -at);
      const to = Math.min(src.length, frames - at);
      if (to <= from) continue;
      for (let ch = 0; ch < out.numberOfChannels; ch++) {
        const data = src.getChannelData(Math.min(ch, src.numberOfChannels - 1));
        out.copyToChannel(data.subarray(from, to), ch, at + from);
      }
    }
    if (out) keep(key, out);
    return out;
  })().catch((e) => { console.warn(`[audio-segments] segment ${key} failed:`, e); return null; }).finally(() => inFlight.delete(key));
  inFlight.set(key, job);
  return job;
}

/** Media duration in seconds once the file is open (null before). */
export async function streamedDuration(item: { id: string; originalUrl?: string | null }, trackIndex: number): Promise<number | null> {
  const o = await open(item, trackIndex);
  return o ? o.duration : null;
}

export function _resetSegments(): void { opened.clear(); segments.clear(); inFlight.clear(); silent.clear(); }
