/**
 * A CLIP'S SOUND EFFECTS, FOR PREVIEW AND EXPORT.
 *
 * There used to be two implementations: this one for the export and a second
 * one built from live nodes for the preview. They disagreed (noise reduction
 * and gain did nothing in the preview, a compressed voice was 3 dB louder
 * there, two clips on one track shared one chain). Now the chain is run once
 * over the media's sound, and both play the result.
 *
 * The WHOLE media file is processed, not the trimmed part, so a split, a trim
 * or a move never changes how a moment sounds.
 */
import type { Effect } from "../types/timeline";
import type { AudioEffectParams } from "../types/effects";
import { gate, limit } from "./dynamics";
import { reduceNoise } from "./noise-reduction";

const clamp = (v: number | undefined, fallback: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, Number.isFinite(v) ? (v as number) : fallback));

/** The browser's compressor looks this far ahead, and is this late. */
const COMPRESSOR_DELAY_SEC = 0.006;

interface NodePair { input: AudioNode; output: AudioNode }

function eqNodes(context: BaseAudioContext, params: Partial<AudioEffectParams["eq"]>): NodePair | null {
  const filters = (params.bands ?? []).map((band) => {
    const f = context.createBiquadFilter();
    f.type = band.type;
    f.frequency.value = clamp(band.frequency, 1000, 20, 20000);
    f.gain.value = clamp(band.gain, 0, -24, 24);
    f.Q.value = clamp(band.q, 1, 0.1, 18);
    return f;
  });
  if (filters.length === 0) return null;
  for (let i = 1; i < filters.length; i++) filters[i - 1].connect(filters[i]);
  return { input: filters[0], output: filters[filters.length - 1] };
}

function compressorNode(context: BaseAudioContext, params: Partial<AudioEffectParams["compressor"]>): NodePair {
  const c = context.createDynamicsCompressor();
  c.threshold.value = clamp(params.threshold, -24, -60, 0);
  c.ratio.value = clamp(params.ratio, 4, 1, 20);
  c.attack.value = clamp(params.attack, 0.003, 0.001, 1);
  c.release.value = clamp(params.release, 0.25, 0.01, 1);
  c.knee.value = clamp(params.knee, 30, 0, 40);
  return { input: c, output: c };
}

/** The room as decaying noise. Seeded, so a render is the same every time. */
function impulseResponse(context: BaseAudioContext, roomSize: number, damping: number): AudioBuffer {
  const rate = context.sampleRate;
  const duration = 0.5 + roomSize * 3.5;
  const length = Math.floor(rate * duration);
  const buffer = context.createBuffer(2, length, rate);
  let seed = 20260101;
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      seed = (seed * 16807) % 2147483647;
      const t = i / length;
      // The last part runs out to nothing, or the room stops with a cut.
      const end = Math.min(1, (1 - t) / 0.2);
      data[i] = ((seed / 2147483647) * 2 - 1) * Math.exp(-3 * t) * (1 - damping * t) * end;
    }
  }
  return buffer;
}

function reverbNodes(context: BaseAudioContext, params: Partial<AudioEffectParams["reverb"]>): NodePair {
  const input = context.createGain();
  const output = context.createGain();
  const dry = context.createGain();
  const wet = context.createGain();
  const wait = context.createDelay(0.1);
  const room = context.createConvolver();
  dry.gain.value = clamp(params.dryLevel, 0.7, 0, 1);
  wet.gain.value = clamp(params.wetLevel, 0.5, 0, 1);
  wait.delayTime.value = clamp(params.preDelay, 0, 0, 100) / 1000;
  room.buffer = impulseResponse(context, clamp(params.roomSize, 0.5, 0, 1), clamp(params.damping, 0.5, 0, 1));
  input.connect(dry).connect(output);
  input.connect(wait).connect(room).connect(wet).connect(output);
  return { input, output };
}

function delayNodes(context: BaseAudioContext, params: Partial<AudioEffectParams["delay"]>): NodePair {
  const input = context.createGain();
  const output = context.createGain();
  const dry = context.createGain();
  const wet = context.createGain();
  const echo = context.createDelay(2);
  const feedback = context.createGain();
  const amount = clamp(params.wetLevel, 0.5, 0, 1);
  echo.delayTime.value = clamp(params.time, 0.5, 0, 2);
  feedback.gain.value = clamp(params.feedback, 0.3, 0, 0.95);
  wet.gain.value = amount;
  dry.gain.value = 1 - amount;
  input.connect(dry).connect(output);
  input.connect(echo).connect(wet).connect(output);
  echo.connect(feedback).connect(echo);
  return { input, output };
}

function gainNode(context: BaseAudioContext, params: Partial<AudioEffectParams["gain"]>): NodePair {
  const g = context.createGain();
  g.gain.value = clamp(params.value, 1, 0, 4);
  return { input: g, output: g };
}

const NODES: Record<string, (context: BaseAudioContext, params: never) => NodePair | null> = {
  eq: eqNodes, compressor: compressorNode, reverb: reverbNodes, delay: delayNodes, gain: gainNode,
};

async function throughNodes(buffer: AudioBuffer, effects: ReadonlyArray<Effect>): Promise<AudioBuffer> {
  const rate = buffer.sampleRate;
  const late = Math.floor(COMPRESSOR_DELAY_SEC * rate) * effects.filter((e) => e.type === "compressor").length;
  const context = new OfflineAudioContext(buffer.numberOfChannels, buffer.length + late, rate);
  const source = context.createBufferSource();
  source.buffer = buffer;
  let last: AudioNode = source;
  for (const effect of effects) {
    const pair = NODES[effect.type](context, effect.params as never);
    if (!pair) continue;
    last.connect(pair.input);
    last = pair.output;
  }
  last.connect(context.destination);
  source.start(0);
  const rendered = await context.startRendering();
  if (late === 0) return rendered;
  return toBuffer(channelsOf(rendered).map((c) => c.subarray(late)), rate);
}

const channelsOf = (b: AudioBuffer) => Array.from({ length: b.numberOfChannels }, (_, c) => b.getChannelData(c));

function toBuffer(channels: Float32Array[], sampleRate: number): AudioBuffer {
  const out = new AudioBuffer({ numberOfChannels: channels.length, length: channels[0].length, sampleRate });
  channels.forEach((c, i) => out.copyToChannel(c as Float32Array<ArrayBuffer>, i));
  return out;
}

/** The chain over a whole recording, in order. */
export async function applyAudioEffects(buffer: AudioBuffer, effects: ReadonlyArray<Effect>): Promise<AudioBuffer> {
  let out = buffer;
  let nodes: Effect[] = [];
  const flush = async () => {
    if (nodes.length > 0) out = await throughNodes(out, nodes);
    nodes = [];
  };
  for (const effect of effects) {
    if (effect.type in NODES) { nodes.push(effect); continue; }
    await flush();
    const p = effect.params as Record<string, number>;
    const channels = channelsOf(out);
    if (effect.type === "noiseReduction") {
      out = toBuffer(await reduceNoise(channels, out.sampleRate, clamp(p.reduction, 0.5, 0, 1)), out.sampleRate);
    } else if (effect.type === "limiter") {
      out = toBuffer(limit(channels, out.sampleRate, clamp(p.ceiling, -1, -24, 0)), out.sampleRate);
    } else if (effect.type === "gate") {
      out = toBuffer(gate(channels, out.sampleRate, {
        threshold: clamp(p.threshold, -45, -80, 0),
        reduction: clamp(p.reduction, 20, 0, 80),
        attack: clamp(p.attack, 0.005, 0.001, 0.1),
        release: clamp(p.release, 0.15, 0.01, 2),
      }), out.sampleRate);
    }
  }
  await flush();
  return out;
}

/** The effects of a clip that are switched on. */
export function activeAudioEffects(clip: { audioEffects?: ReadonlyArray<Effect> }): Effect[] {
  return (clip.audioEffects ?? []).filter((e) => e.enabled !== false);
}

interface Processed {
  done: Map<string, AudioBuffer>;
  running: Map<string, Promise<AudioBuffer>>;
  /** The chain each clip was last heard with. */
  heard: Map<string, string>;
}
/** Processed sound lives as long as the media sound it came from. */
const processed = new WeakMap<AudioBuffer, Processed>();
/** Chains kept per media file: a few clips of one take, and the last undo. */
const KEEP = 6;

const chainKey = (effects: ReadonlyArray<Effect>) => JSON.stringify(effects.map((e) => [e.type, e.params]));

/** The media's sound with the chain applied, made once per chain. */
export function processedAudio(buffer: AudioBuffer, effects: ReadonlyArray<Effect>): Promise<AudioBuffer> {
  if (effects.length === 0) return Promise.resolve(buffer);
  let entry = processed.get(buffer);
  if (!entry) processed.set(buffer, (entry = { done: new Map(), running: new Map(), heard: new Map() }));
  const key = chainKey(effects);
  const have = entry.done.get(key);
  if (have) return Promise.resolve(have);
  const busy = entry.running.get(key);
  if (busy) return busy;
  const { done, running } = entry;
  const job = applyAudioEffects(buffer, effects)
    .catch((error) => {
      // A failed reverb should cost the reverb, not the sound.
      console.warn("[audio effects] chain failed, playing the clip without it:", error);
      return buffer;
    })
    .then((out) => {
      if (done.size >= KEEP) done.delete(done.keys().next().value as string);
      done.set(key, out);
      running.delete(key);
      return out;
    });
  running.set(key, job);
  return job;
}

/**
 * What a clip can play right now. Until a new chain is ready this is what the
 * clip played before, so turning a knob never leaves a hole. One chain runs at
 * a time per media file; a drag ends on its last value.
 */
export function playableAudio(clipId: string, buffer: AudioBuffer, effects: ReadonlyArray<Effect>): AudioBuffer {
  const entry = processed.get(buffer);
  if (effects.length === 0) { entry?.heard.delete(clipId); return buffer; }
  const key = chainKey(effects);
  const have = entry?.done.get(key);
  if (have) { entry!.heard.set(clipId, key); return have; }
  if (!entry?.running.size) void processedAudio(buffer, effects);
  return entry?.done.get(entry.heard.get(clipId) ?? "") ?? buffer;
}
