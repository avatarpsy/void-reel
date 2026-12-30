/**
 * How far apart two recordings of the same moment are, from their sound: the
 * rise and fall of the loudness finds a few places where they could meet, and
 * the waves themselves decide between those. No clear winner, no answer.
 */
import { decodeAudio, FFT } from "@openreel/core";
import { mediaBytes } from "./timeline-sound";

export const OFFSET_RATE = 8000;
const STEP = 80; // 10 ms of sound
const PER_SECOND = OFFSET_RATE / STEP;
/** Two recordings have to share at least this much. */
const SHARED_SEC = 2;

/** Loudness every 10 ms, without its level or its slow drift. */
function envelope(x: Float32Array): Float32Array {
  const n = Math.floor(x.length / STEP), loud = new Float32Array(n), sum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    let e = 0;
    for (let k = i * STEP; k < (i + 1) * STEP; k++) e += x[k] * x[k];
    loud[i] = Math.log(1e-3 + Math.sqrt(e / STEP));
    sum[i + 1] = sum[i] + loud[i];
  }
  return loud.map((v, i) => {
    const from = Math.max(0, i - PER_SECOND), to = Math.min(n, i + PER_SECOND);
    return v - (sum[to] - sum[from]) / (to - from);
  });
}

/** Per lag (b later than a by lag - b.length + 1 steps): how alike the shared part is, -1 to 1. */
function alike(a: Float32Array, b: Float32Array): (lag: number) => number {
  const size = 2 ** Math.ceil(Math.log2(a.length + b.length));
  const fft = new FFT(size);
  const pad = (x: Float32Array, turned: boolean) => {
    const out = new Float32Array(size);
    out.set(turned ? x.slice().reverse() : x);
    return fft.forward(out);
  };
  const A = pad(a, false), B = pad(b, true);
  const real = new Float32Array(size), imag = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    real[i] = A.real[i] * B.real[i] - A.imag[i] * B.imag[i];
    imag[i] = A.real[i] * B.imag[i] + A.imag[i] * B.real[i];
  }
  const cross = fft.inverse(real, imag);
  const power = (x: Float32Array) => {
    const s = new Float64Array(x.length + 1);
    for (let i = 0; i < x.length; i++) s[i + 1] = s[i] + x[i] * x[i];
    return (from: number, to: number) => s[to] - s[from];
  };
  const pa = power(a), pb = power(b);
  return (lag) => {
    const from = Math.max(0, lag), to = Math.min(a.length, b.length + lag);
    if (to - from < SHARED_SEC * PER_SECOND) return 0;
    // Little shared sound makes a good match by chance: count it for less.
    const share = Math.min(1, (to - from) / (10 * PER_SECOND));
    return (cross[lag + b.length - 1] / (Math.sqrt(pa(from, to) * pb(from - lag, to - lag)) || 1)) * Math.sqrt(share);
  };
}

/** The waves around one lag: where they fit best, and how far that stands out. */
function fine(a: Float32Array, b: Float32Array, near: number): { lag: number; stands: number; shared: number } {
  const reach = OFFSET_RATE * 0.04;
  let from = Math.max(reach, near), to = Math.min(a.length - reach, b.length + near);
  // The loudest 20 seconds they share are enough.
  const most = 20 * OFFSET_RATE;
  if (to - from > most) {
    let best = -1, at = from;
    for (let s = from; s + most <= to; s += OFFSET_RATE) {
      let e = 0;
      for (let i = s; i < s + most; i += 16) e += Math.min(a[i] * a[i], 0.01);
      if (e > best) { best = e; at = s; }
    }
    from = at;
    to = at + most;
  }
  // Every pitch counts the same (phase only): the same sound gives one sharp
  // peak, however loud, noisy or tuneful it is.
  const size = 2 ** Math.ceil(Math.log2(to - from + 2 * reach));
  const fft = new FFT(size), pad = (x: Float32Array) => {
    const out = new Float32Array(size);
    out.set(x);
    return fft.forward(out);
  };
  const A = pad(a.subarray(from - reach, to + reach)), B = pad(b.subarray(from - near, to - near));
  const real = new Float32Array(size), imag = new Float32Array(size);
  const plain = new Float32Array(size), plainI = new Float32Array(size);
  let ea = 0, eb = 0;
  for (let i = 0; i < size; i++) {
    const hz = (Math.min(i, size - i) * OFFSET_RATE) / size;
    if (hz < 100 || hz > 3600) continue;
    const re = A.real[i] * B.real[i] + A.imag[i] * B.imag[i], im = A.imag[i] * B.real[i] - A.real[i] * B.imag[i];
    const both = Math.hypot(re, im) || 1;
    real[i] = re / both;
    imag[i] = im / both;
    plain[i] = re;
    plainI[i] = im;
    ea += A.real[i] ** 2 + A.imag[i] ** 2;
    eb += B.real[i] ** 2 + B.imag[i] ** 2;
  }
  const score = fft.inverse(real, imag);
  let top = 0, sum = 0;
  for (let i = 0; i < size; i++) sum += score[i] * score[i];
  for (let i = 1; i <= 2 * reach; i++) if (Math.abs(score[i]) > Math.abs(score[top])) top = i;
  // The part of the sound itself that is the same. A shared hum or a codec's
  // trace gives a peak too, with next to nothing behind it.
  const shared = (Math.abs(fft.inverse(plain, plainI)[top]) * size) / (Math.sqrt(ea * eb) || 1);
  return { lag: near + top - reach, stands: Math.abs(score[top]) / (Math.sqrt(sum / size) || 1), shared };
}

export interface SoundOffset { seconds: number; clear: boolean; stands: number; next: number; shared: number }

/** `seconds`: what is heard at t in `b` is heard at t + seconds in `a`. */
export function soundOffset(a: Float32Array, b: Float32Array): SoundOffset {
  const none = { seconds: 0, clear: false, stands: 0, next: 0, shared: 0 };
  if (Math.min(a.length, b.length) < SHARED_SEC * OFFSET_RATE) return none;
  const ea = envelope(a), eb = envelope(b), score = alike(ea, eb);
  const lags = Array.from({ length: ea.length + eb.length - 1 }, (_, i) => i - eb.length + 1);
  const values = lags.map(score);
  const places: number[] = [];
  for (const i of lags.map((_, k) => k).sort((x, y) => values[y] - values[x])) {
    if (places.length === 6 || values[i] <= 0) break;
    if (places.every((p) => Math.abs(p - i) > 5)) places.push(i);
  }
  const found = places.map((i) => fine(a, b, lags[i] * STEP)).sort((x, y) => y.stands - x.stands);
  if (!found.length) return none;
  const [best] = found;
  const next = found.find((f) => Math.abs(f.lag - best.lag) > OFFSET_RATE * 0.05)?.stands ?? 0;
  return { seconds: best.lag / OFFSET_RATE, clear: best.stands > 12 && best.shared > 0.025 && best.stands > next * 1.8, stands: best.stands, next, shared: best.shared };
}

/** The whole recording, mono, small enough for hours of it. */
export async function soundForOffset(media: { blob?: Blob | null; originalUrl?: string }, track = 0): Promise<Float32Array | null> {
  const blob = await mediaBytes(media);
  const heard = blob && (await decodeAudio(blob, new OfflineAudioContext(1, 1, OFFSET_RATE), track));
  if (!heard) return null;
  const out = heard.getChannelData(0).slice();
  for (let c = 1; c < heard.numberOfChannels; c++) {
    const x = heard.getChannelData(c);
    for (let i = 0; i < out.length; i++) out[i] += x[i];
  }
  return out;
}
