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
 * or a move never changes how a moment sounds. What reverb and delay still have
 * to say when a clip ends is its ring (heard-timeline.ts places it).
 */
import type { Clip, Effect } from "../types/timeline";
import type { AudioEffectParams } from "../types/effects";
import { gate, limit } from "./dynamics";
import { reduceNoise } from "./noise-reduction";
import type { HeardClip } from "./heard-timeline";
import { isRetimed, renderRetimedAudio } from "./retimed-audio";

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

const roomSeconds = (roomSize: number) => 0.5 + roomSize * 3.5;

/** The room as decaying noise. Seeded, so a render is the same every time. */
function impulseResponse(context: BaseAudioContext, roomSize: number, damping: number): AudioBuffer {
  const rate = context.sampleRate;
  const duration = roomSeconds(roomSize);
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

export const chainKey = (effects: ReadonlyArray<Effect>) => JSON.stringify(effects.map((e) => [e.type, e.params]));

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

/**
 * Reverb and delay added since they ring on after their clip carry this
 * version. One saved without it stops with the clip, as it did when it was
 * saved, also when its settings are changed later.
 */
const RING_VERSION = 2;
const RINGING = new Set(["reverb", "delay"]);
/** What to add to the settings of an effect that is added now. */
export const currentSound = (type: string): { v?: number } => (RINGING.has(type) ? { v: RING_VERSION } : {});
/** True for a reverb or delay that stops with its clip. */
export const endsWithClip = ({ type, params }: Pick<Effect, "type" | "params">): boolean =>
  RINGING.has(type) && !(Number(params.v) >= RING_VERSION);

const LONGEST_RING_SEC = 10;

/** How long a chain is still heard after the sound stops: to the end of the
 *  room, and until the echoes are 60 dB down. */
export function ringOf(effects: ReadonlyArray<Effect>): { seconds: number; fadeOut: number } {
  let seconds = 0;
  for (const effect of effects) {
    if (endsWithClip(effect)) continue;
    const { type, params } = effect;
    const p = params as Record<string, number>;
    if (type === "reverb" && clamp(p.wetLevel, 0.5, 0, 1) > 0) {
      seconds += roomSeconds(clamp(p.roomSize, 0.5, 0, 1)) + clamp(p.preDelay, 0, 0, 100) / 1000;
    } else if (type === "delay" && clamp(p.wetLevel, 0.5, 0, 1) > 0) {
      const feedback = clamp(p.feedback, 0.3, 0, 0.95);
      seconds += clamp(p.time, 0.5, 0, 2) * (1 + (feedback > 0 ? Math.ceil(Math.log(0.001) / Math.log(feedback)) : 0));
    }
  }
  if (seconds > LONGEST_RING_SEC) return { seconds: LONGEST_RING_SEC, fadeOut: LONGEST_RING_SEC / 2 };
  return { seconds, fadeOut: Math.min(0.02, seconds) };
}

/** What rings after `clip` ends: its last seconds and then silence through the
 *  chain, from the moment it ends. */
async function renderRing(buffer: AudioBuffer, clip: Clip): Promise<AudioBuffer> {
  const effects = activeAudioEffects(clip);
  const first = effects.findIndex((e) => RINGING.has(e.type) && !endsWithClip(e));
  const { seconds } = ringOf(effects);
  let heard = await processedAudio(buffer, effects.slice(0, first));
  const rate = heard.sampleRate;
  let last = Math.round(((clip.inPoint ?? 0) + clip.duration) * rate);
  if (isRetimed({ ...clip, clipId: clip.id })) {
    const from = Math.max(0, clip.duration - seconds - 1);
    heard = renderRetimedAudio(heard, { ...clip, clipId: clip.id, inPoint: clip.inPoint ?? 0 }, from);
    last = heard.length;
  }
  const lead = Math.min(last, Math.ceil((seconds + 1) * rate));
  const cut = channelsOf(heard).map((c) => {
    const x = new Float32Array(lead + Math.ceil(seconds * rate));
    x.set(c.subarray(last - lead, last));
    return x;
  });
  const rung = await applyAudioEffects(toBuffer(cut, rate), effects.slice(first));
  return toBuffer(channelsOf(rung).map((c) => c.subarray(lead)), rate);
}

interface Rings { done: Map<string, AudioBuffer>; running: Map<string, Promise<AudioBuffer | null>> }
const rings = new WeakMap<AudioBuffer, Rings>();
const KEEP_RINGS = 40;

const ringKey = (clip: Clip) => JSON.stringify([
  chainKey(activeAudioEffects(clip)), clip.inPoint, clip.duration, clip.speed, clip.reversed, (clip as HeardClip).skip,
  isRetimed({ ...clip, clipId: clip.id }) ? clip.id : "",
]);

function ringAudio(buffer: AudioBuffer, clip: Clip): Promise<AudioBuffer | null> {
  let entry = rings.get(buffer);
  if (!entry) rings.set(buffer, (entry = { done: new Map(), running: new Map() }));
  const { done, running } = entry;
  const key = ringKey(clip);
  const have = done.get(key);
  if (have) return Promise.resolve(have);
  const busy = running.get(key);
  if (busy) return busy;
  const job = renderRing(buffer, clip)
    .then((out) => {
      if (done.size >= KEEP_RINGS) done.delete(done.keys().next().value as string);
      done.set(key, out);
      return out;
    })
    .catch((error) => {
      console.warn("[audio effects] no ring after the clip:", error);
      return null;
    })
    .finally(() => running.delete(key));
  running.set(key, job);
  return job;
}

type Sounding = Clip & { readonly rings?: Clip };

/** The sound to play for a clip of the heard timeline: the media with its chain
 *  in it, or what rings after a clip. */
export function clipAudio(buffer: AudioBuffer, clip: Sounding): Promise<AudioBuffer | null> {
  return clip.rings ? ringAudio(buffer, clip.rings) : processedAudio(buffer, activeAudioEffects(clip));
}

/** The same, for the live scheduler: what is ready now. */
export function clipAudioNow(buffer: AudioBuffer, clip: Sounding): AudioBuffer | null {
  if (!clip.rings) return playableAudio(clip.id, buffer, activeAudioEffects(clip));
  const have = rings.get(buffer)?.done.get(ringKey(clip.rings));
  if (!have) void ringAudio(buffer, clip.rings);
  return have ?? null;
}
