/**
 * NOISE REDUCTION: lowers a steady background (hiss, fan, traffic hum) under
 * speech, without a sample of the noise.
 *
 * The noise level of every frequency is read from the quietest moments around
 * each point, so no step where the person marks "only noise" is needed and a
 * background that changes slowly is followed. Each frequency is then turned
 * down by how likely it is to be noise there (log-MMSE, Ephraim and Malah
 * 1985), which avoids the ringing of plain spectral subtraction. Where nothing
 * around a frequency stands out from the noise, all of it goes down alike, so
 * the pauses keep a quiet even background instead of a warble.
 *
 * Both channels share one gain, so the stereo picture does not move. Output
 * is sample-aligned with the input.
 */
import { FFT } from "./fft";

/** How far noise is turned down, dB: 12 at 0.5, 18 at 1. Deeper takes the soft
 *  consonants of a noisy recording with it. */
const reductionDb = (amount: number) => 18 * Math.pow(amount, 0.6);
/** Frames averaged into one reading of the noise. */
const BLOCK = 8;
/** Seconds either side that count as "around here". */
const REACH_SEC = 6;
/** Share of the readings taken as noise only. */
const QUANTILE = 0.1;
/** The quiet tenth of steady noise lies about 1.6x below its average; a little
 *  more leaves the pauses without a warble. */
const QUANTILE_BIAS = 2;
const SMOOTHING = 0.92;
/** Frequencies on each side that are asked whether something speaks here. */
const NEAR = 16;
/** Below this a frame is digital silence and says nothing about the noise. */
const EMPTY = 1e-10;

/** Exponential integral E1 (Abramowitz and Stegun 5.1.53, 5.1.56). */
function expint(x: number): number {
  if (x < 1) {
    return -Math.log(x) - 0.57721566 + x * (0.99999193 + x * (-0.24991055 + x * (0.05519968 + x * (-0.00976004 + x * 0.00107857))));
  }
  const a = x * (x * (x * (x + 8.5733287401) + 18.059016973) + 8.6347608925) + 0.2677737343;
  const b = x * (x * (x * (x + 9.5733223454) + 25.6329561486) + 21.0996530827) + 3.9584969228;
  return (a / b) * (Math.exp(-x) / x);
}

const pause = () => new Promise<void>((r) => setTimeout(r));

export async function reduceNoise(
  channels: Float32Array[],
  sampleRate: number,
  reduction: number,
): Promise<Float32Array[]> {
  const length = channels[0]?.length ?? 0;
  const amount = Math.max(0, Math.min(1, reduction));
  if (length === 0 || amount === 0) return channels;

  const size = sampleRate > 32000 ? 2048 : sampleRate > 16000 ? 1024 : 512;
  const hop = size / 4;
  const bins = size / 2 + 1;
  const fft = new FFT(size);
  const window = Float32Array.from({ length: size }, (_, i) => Math.sin((Math.PI * (i + 0.5)) / size));
  const frames = Math.ceil((length + size) / hop);
  const left = channels[0];
  // A stereo pair goes through one transform as real and imaginary part.
  const right = channels[1];
  const re = new Float32Array(size);
  const im = new Float32Array(size);
  const power = new Float32Array(bins);

  const analyse = (frame: number) => {
    const at = frame * hop - size + hop;
    for (let i = 0; i < size; i++) {
      const s = at + i;
      const inside = s >= 0 && s < length;
      re[i] = inside ? left[s] * window[i] : 0;
      im[i] = inside && right ? right[s] * window[i] : 0;
    }
    fft.transform(re, im);
    for (let k = 0; k < bins; k++) {
      const m = (size - k) % size;
      power[k] = (re[k] * re[k] + im[k] * im[k] + re[m] * re[m] + im[m] * im[m]) / 2;
    }
  };

  // First pass: how loud each frequency is, one reading per block.
  const blocks = Math.ceil(frames / BLOCK);
  const readings = new Float32Array(blocks * bins);
  const heard: boolean[] = [];
  for (let b = 0; b < blocks; b++) {
    const row = readings.subarray(b * bins, (b + 1) * bins);
    let all = true;
    for (let f = b * BLOCK; f < (b + 1) * BLOCK; f++) {
      analyse(f);
      let sum = 0;
      for (let k = 0; k < bins; k++) { row[k] += power[k] / BLOCK; sum += power[k]; }
      if (sum / (size * size) < EMPTY) all = false;
    }
    heard[b] = all;
    if (b % 32 === 31) await pause();
  }

  // The noise around a moment: the quiet end of the readings near it.
  const perSecond = sampleRate / (hop * BLOCK);
  const step = Math.max(1, Math.round(perSecond));
  const reach = Math.round(REACH_SEC * perSecond);
  const noiseAround = (block: number): Float32Array => {
    // At the ends of the file the same length of sound is used, shifted in.
    const from = Math.max(0, Math.min(block - reach, blocks - 2 * reach));
    const rows: number[] = [];
    for (let b = from; b < Math.min(blocks, from + 2 * reach + 1); b++) if (heard[b]) rows.push(b);
    const out = new Float32Array(bins);
    if (rows.length === 0) return out;
    const values = new Float32Array(rows.length);
    const rank = Math.floor(QUANTILE * (rows.length - 1));
    for (let k = 0; k < bins; k++) {
      for (let i = 0; i < rows.length; i++) values[i] = readings[rows[i] * bins + k];
      out[k] = values.sort()[rank] * QUANTILE_BIAS;
    }
    return out.map((v, k) => (out[Math.max(0, k - 1)] + v + out[Math.min(bins - 1, k + 1)]) / 3);
  };

  // Second pass: turn every frequency down by how much of it is noise.
  const lowest = Math.pow(10, -reductionDb(amount) / 20);
  const out = channels.slice(0, 2).map(() => new Float32Array(length));
  const kept = new Float32Array(bins);
  const over = new Float32Array(bins);
  const sums = new Float64Array(bins + 1);
  const level = new Float32Array(bins);
  let noise = noiseAround(0);
  let next = noise;
  let anchor = 0;
  for (let f = 0; f < frames; f++) {
    const block = f / BLOCK;
    if (f === 0 || block >= anchor + step) {
      if (f > 0) { anchor += step; noise = next; }
      next = anchor + step < blocks ? noiseAround(anchor + step) : noise;
      await pause();
    }
    const mix = Math.min(1, (block - anchor) / step);
    analyse(f);
    for (let k = 0; k < bins; k++) {
      level[k] = noise[k] + (next[k] - noise[k]) * mix;
      // How far this moment stands out from the noise, over the last few frames.
      over[k] = 0.7 * over[k] + 0.3 * (level[k] > 0 ? Math.min(8, power[k] / level[k]) : 8);
      sums[k + 1] = sums[k] + over[k];
    }
    for (let k = 0; k < bins; k++) {
      let gain = 1;
      if (level[k] > 0) {
        const post = Math.min(1e4, power[k] / level[k]);
        const prior = Math.max(0.003, SMOOTHING * (kept[k] / level[k]) + (1 - SMOOTHING) * Math.max(0, post - 1));
        const wiener = prior / (1 + prior);
        gain = Math.min(1, wiener * Math.exp(0.5 * expint(Math.max(1e-6, wiener * post))));
      }
      kept[k] = gain * gain * power[k];
      const from = Math.max(0, k - NEAR);
      const to = Math.min(bins, k + NEAR + 1);
      const speaks = Math.max(0, Math.min(1, ((sums[to] - sums[from]) / (to - from) - 1.3) / 0.7));
      gain = lowest * Math.pow(Math.max(lowest, gain) / lowest, speaks);
      re[k] *= gain; im[k] *= gain;
      if (k > 0 && k < size / 2) { re[size - k] *= gain; im[size - k] *= gain; }
    }
    fft.transform(im, re);
    const at = f * hop - size + hop;
    for (let i = Math.max(0, -at); i < size && at + i < length; i++) {
      const w = window[i] / (2 * size);
      out[0][at + i] += re[i] * w;
      if (right) out[1][at + i] += im[i] * w;
    }
  }
  return out;
}
