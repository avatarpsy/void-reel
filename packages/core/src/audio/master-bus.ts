/**
 * THE LAST STAGE OF THE MIX, FOR PREVIEW AND EXPORT: the master fader, then a
 * limiter. Several loud clips at once used to clip in the file; now the sum
 * stays under the ceiling, and a mix that never reaches it is not touched.
 */
import type { Project } from "../types/project";
import type { AudioEngine } from "./audio-engine";
import { createLimiter } from "./dynamics";
import { gatedLoudness, loudnessBlocks } from "./loudness";

/** The highest the finished sound may peak, dB. The usual delivery limit is
 *  -1; the rest is room for what AAC encoding adds. */
export const MASTER_CEILING_DB = -1.5;
/** Export renders the sound in pieces of this many seconds. */
const PIECE_SEC = 15;

/** Saved master fader, 1 = unchanged. */
export const masterVolumeOf = (project: Pick<Project, "settings">): number => project.settings.masterVolume ?? 1;

/** The most a quiet video is raised, dB: past this its hiss is raised more than its voice is helped. */
const MOST_RAISE_DB = 12;

/** What brings the mix to the loudness the video asks for: 1 when it asks for none, or is silent. A master fader somebody
 *  moved is their answer about how loud it is, so it is left alone. */
async function loudnessGain(
  engine: Pick<AudioEngine, "renderAudio">, project: Project, duration: number, pieceSec: number,
): Promise<number> {
  const target = project.settings.loudness;
  if (typeof target !== "number" || !Number.isFinite(target) || masterVolumeOf(project) !== 1) return 1;
  const blocks: number[] = [];
  for (let start = 0; start < duration; start += pieceSec) {
    const { buffer } = await engine.renderAudio(project, start, Math.min(pieceSec, duration - start));
    if (buffer) for (const z of loudnessBlocks(channelsOf(buffer), buffer.sampleRate)) blocks.push(z);
  }
  const now = gatedLoudness(blocks);
  return Number.isFinite(now) ? 10 ** (Math.min(MOST_RAISE_DB, target - now) / 20) : 1;
}

const channelsOf = (b: AudioBuffer) => Array.from({ length: b.numberOfChannels }, (_, c) => b.getChannelData(c));

/** The finished mix, piece after piece, gapless and in time. */
export async function* renderMaster(
  engine: Pick<AudioEngine, "renderAudio">,
  project: Project,
  duration: number,
  pieceSec = PIECE_SEC,
): AsyncGenerator<AudioBuffer> {
  // The preview plays the mix as it is; only the finished file is brought to its loudness.
  const volume = masterVolumeOf(project) * await loudnessGain(engine, project, duration, Math.min(pieceSec, PIECE_SEC));
  let limiter: ReturnType<typeof createLimiter> | null = null;
  let waiting: AudioBuffer | null = null;

  // The limiter is late by a few samples, so a piece is finished by the start
  // of the next one.
  const finish = (buffer: AudioBuffer, rest: Float32Array[]) => {
    const late = limiter!.latency;
    channelsOf(buffer).forEach((data, c) => {
      data.copyWithin(0, late);
      data.set(rest[c].subarray(0, Math.min(late, data.length)), Math.max(0, data.length - late));
    });
    return buffer;
  };

  for (let start = 0; start < duration; start += pieceSec) {
    const { buffer } = await engine.renderAudio(project, start, Math.min(pieceSec, duration - start));
    if (!buffer) continue;
    const channels = channelsOf(buffer);
    if (volume !== 1) for (const data of channels) for (let i = 0; i < data.length; i++) data[i] *= volume;
    limiter ??= createLimiter(buffer.sampleRate, channels.length, MASTER_CEILING_DB);
    limiter.process(channels, channels);
    if (waiting) yield finish(waiting, channels);
    waiting = buffer;
  }
  if (waiting && limiter) {
    const rest = channelsOf(waiting).map(() => new Float32Array(limiter!.latency));
    limiter.process(rest, rest);
    yield finish(waiting, rest);
  }
}

/** The same limiter for the live preview. Null where worklets are missing. */
export async function createLimiterNode(context: AudioContext): Promise<AudioNode | null> {
  if (!context.audioWorklet) return null;
  const source = `const createLimiter = ${createLimiter.toString()};
registerProcessor("master-limiter", class extends AudioWorkletProcessor {
  constructor() { super(); this.limiter = createLimiter(sampleRate, 2, ${MASTER_CEILING_DB}); }
  process([input], [output]) {
    const left = input[0] ?? new Float32Array(output[0].length);
    this.limiter.process([left, input[1] ?? left], output);
    return true;
  }
});`;
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  try {
    await context.audioWorklet.addModule(url);
    return new AudioWorkletNode(context, "master-limiter", { outputChannelCount: [2] });
  } catch (error) {
    console.warn("[audio] no live limiter:", error);
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** A whole mix at another master volume, as the export would write it. */
export function finishMix(mix: Float32Array[], sampleRate: number, volume: number): Float32Array[] {
  const limiter = createLimiter(sampleRate, mix.length, MASTER_CEILING_DB);
  const longer = mix.map((data) => {
    const input = new Float32Array(data.length + limiter.latency);
    for (let i = 0; i < data.length; i++) input[i] = data[i] * volume;
    return input;
  });
  limiter.process(longer, longer);
  return longer.map((data) => data.subarray(limiter.latency));
}
