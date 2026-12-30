/** Beats, bars and tempo of a piece of music (see tempo-tracker.ts). */
import { trackBeats } from "./tempo-tracker";

export interface BeatAnalysisResult {
  /** 0 when no pulse was found. */
  readonly bpm: number;
  /** 0 for noise or speech, 1 for a clear pulse. */
  readonly confidence: number;
  readonly beats: ReadonlyArray<{ time: number; strength: number }>;
  readonly downbeats: number[];
}

/** Below this there is no beat a listener would tap to. */
export const MIN_BEAT_CONFIDENCE = 0.35;

export function detectBeats(channels: Float32Array[], sampleRate: number): BeatAnalysisResult {
  const mono = new Float32Array(channels[0]?.length ?? 0);
  for (const c of channels) for (let i = 0; i < mono.length; i++) mono[i] += c[i] / channels.length;
  const { bpm, confidence, beatTimes, strengths, bass } = trackBeats(mono, sampleRate);
  const beats = beatTimes.map((time, i) => ({ time, strength: strengths[i] }));
  // Bar lines, assuming 4/4: the phase with the most bass starting on it.
  const sum = [0, 0, 0, 0];
  bass.forEach((v, i) => { sum[i % 4] += v; });
  const phase = sum.indexOf(Math.max(...sum));
  return { bpm, confidence, beats, downbeats: beats.filter((_, i) => i % 4 === phase).map((b) => b.time) };
}
